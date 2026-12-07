/**
 * Probe liveness for one call. No sockets: the bridge feeds caller energy,
 * transcripts, and model activity, then performs the actions tick() queues.
 *
 * One signal, onModelActivity, clears a reply the model owes. Silence on hold
 * is not a freeze. A hidden ack probe is. In human, a finished spoken turn
 * arms a natural check-in, then a polite end_call.
 */

export const LIVENESS_DEFAULTS = {
  probeAfterMs: 5000,
  probeAckMs: 3000,
  probeMinGapMs: 20000,
  callerEndQuietMs: 800,
  modelBusyWindowMs: 2000,
  theirSilenceMs: 12000,
  stillThereMaxTries: 2,
  holdSpeechGraceMs: 12000,
  holdCheckMinGapMs: 60000,
  pendingAudioMaxMs: 60000,
  maxFailuresInWindow: 4,
  failureWindowMs: 60000,
  backoffMs: [0, 500, 1000, 2000, 4000],
  connectTimeoutMs: 8000,
  speechRmsThreshold: 350,
  initialPhase: 'ivr',
  // A caller burst this long never goes quiet, so Gemini-owes never starts.
  callerTurnOpenMs: 30000,
  // Phase human only. While a tool is pending (e.g. the app is asking its user), the other side has been quiet this
  // long: send TOOL_WAIT_NOTE so the model says one short "still getting that" line. 0 turns it off.
  toolWaitNoteMs: 0,
  // Waiting lines per pending tool, at most.
  toolWaitNoteMaxTries: 2,
  // false: never check in on a quiet line and never ask the model to end the call.
  silenceCheckIns: true,
  // Phases where quiet-line check-ins run. Hold never checks in. An app can limit this to ['human'].
  silenceCheckInPhases: ['ivr', 'human'],
  // Still in ivr after this many back-and-forths: ask the model (PHASE_ASK_TEXT). 0 turns it off.
  phaseAskExchanges: 2,
};

// Hold: a burst with no transcript arms the phase check only if it is voice length: longer than a
// click, shorter than a stretch of hold music.
const HOLD_VOICE_MIN_MS = 400;
const HOLD_VOICE_MAX_MS = 8000;

export const PROBE_REPLY_TEXT =
  'System liveness check, not from the caller. Call the `ack` tool now. Do not speak. Afterwards, reply to the caller only if their last message still needs a reply. Otherwise stay silent.';

export const PROBE_PHASE_TEXT =
  'System check, not from the caller. Is a live person speaking to you, or is it a recording? Call `set_phase` with `human` or `hold`. Do not speak.';

/** Hidden note. The model picks the words. Seconds come from theirSilenceMs. */
export function checkInNote(silenceMs = LIVENESS_DEFAULTS.theirSilenceMs) {
  const seconds = Math.max(1, Math.round(Number(silenceMs) / 1000));
  return (
    `Hidden note, not words to read aloud. The other person has been quiet for about ${seconds} seconds. ` +
    'Check in naturally in your own short words. Never repeat a check-in you already said. ' +
    'Vary it, for example "you still with me?", "hello?", or "did I lose you?". ' +
    'Say only that check-in.'
  );
}

export const CHECK_IN_TEXT = checkInNote();

/** Hidden note while a tool is pending: keep the other person on the line, no check-in. */
export const TOOL_WAIT_NOTE_TEXT =
  'Hidden note, not words to read aloud. You are still waiting for the result you asked for, and the other person is waiting on you. ' +
  'Say one short line in your own words so they know you are still there and working on it, for example "still getting that, thanks for waiting". ' +
  'Do not ask if they are still there. Do not repeat a line you already said. Then wait silently for the result.';

export const END_POLITELY_TEXT =
  'The other party is still silent after you checked in. Say a brief polite goodbye and call `end_call`.';

export const MID_SENTENCE_WAKE_TEXT =
  'You were cut off mid-sentence. The other party already heard the start. Finish that thought in one short line. Do not apologize. Do not re-introduce yourself. Do not call end_call because of the cut-off.';

const PHASES = new Set(['ivr', 'hold', 'human']);

/** A tool pending at least this long was a real wait (the app asked its user): clocks restart after it. */
const TOOL_WAIT_RESET_MIN_MS = 1000;

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

/**
 * Whole turn is only stage directions in brackets, parentheses, braces or angle brackets,
 * such as "[On hold]", "(silence)", "{pause}" or "<no speech>". Real speech before or
 * after them is not.
 */
export function isBracketOnlyText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || !/^[\[(<{]/.test(trimmed)) return false;
  const stripped = trimmed.replace(/[\[(<{][^\])>}]*[\])>}]/g, '');
  return stripped.replace(/[\s.,!?…\-–—_~*]+/g, '').length === 0;
}

/**
 * Hidden note: the engine asks, the model decides. Sent when a call is still in ivr after a
 * few back-and-forths. A person or an AI agent you talk with in full sentences is `human`;
 * a menu, recording or keyword system is `ivr`.
 */
export const PHASE_ASK_TEXT =
  'Hidden note, not from the caller. Do not mention it. You are still in phase ivr after several back-and-forths. ' +
  'Decide from what you heard: if you are talking with a live person, or with an AI agent that holds a normal conversation, ' +
  'call `set_phase` with `human`. If it is an automated menu, a recording, or a system that wants keypresses or keywords, ' +
  'call `set_phase` with `ivr`. Do not speak; just call the tool.';

/** Hidden note after a turn that was muted from its first words but went on to real words. */
export const UNHEARD_TURN_TEXT =
  'Hidden note, not from the caller. Do not mention it. Your last turn was not heard: it started with a stage direction in brackets, so it was muted. ' +
  'If it had words for the other person, say them again now, without any brackets. Otherwise stay silent.';

/**
 * Decides when to ask the model about the phase, never the phase itself. Feed it each
 * finished transcript turn. In ivr, after `exchanges` back-and-forths (a real AI turn
 * answered by the other side) with no phase change, `onTurn` returns true: send
 * PHASE_ASK_TEXT. Each ask doubles the wait for the next one, so a long menu is not
 * asked about every few turns. Leaving ivr starts over.
 */
export function createPhaseAskTracker({ exchanges = 2 } = {}) {
  let count = 0;
  let needed = exchanges;
  let aiSpokeLast = false;
  return {
    onTurn(speaker, text, phase) {
      if (phase !== 'ivr') {
        count = 0;
        needed = exchanges;
        aiSpokeLast = false;
        return false;
      }
      if (speaker === 'ai') {
        if (String(text || '').trim() && !isBracketOnlyText(text)) aiSpokeLast = true;
        return false;
      }
      if (speaker !== 'them' || !aiSpokeLast) return false;
      aiSpokeLast = false;
      count += 1;
      if (count < needed) return false;
      count = 0;
      needed *= 2;
      return true;
    },
  };
}

export function createLiveness(opts = {}) {
  const cfg = { ...LIVENESS_DEFAULTS, ...opts };
  const now = opts.now || (() => Date.now());
  const jitterOf =
    typeof opts.jitter === 'function'
      ? opts.jitter
      : (base) =>
          base > 0 ? Math.floor(Math.random() * Math.min(100, Math.max(1, Math.round(base * 0.1)))) : 0;

  let phase = PHASES.has(cfg.initialPhase) ? cfg.initialPhase : 'ivr';
  const requestedCheckInPhases = Array.isArray(cfg.silenceCheckInPhases)
    ? cfg.silenceCheckInPhases
    : LIVENESS_DEFAULTS.silenceCheckInPhases;
  // An empty list works like silenceCheckIns: false. Unknown names are reported, not silently dropped.
  const checkInPhases = new Set(requestedCheckInPhases.filter((name) => PHASES.has(name) && name !== 'hold'));
  const unknownCheckInPhases = requestedCheckInPhases.filter((name) => !PHASES.has(name));
  const checkInPhaseAllowed = () => checkInPhases.has(phase);
  // healthy | gemini_owes | probing | they_owe | check_in | ending | recovering | failed
  let status = 'healthy';
  let callerUnanswered = false;
  let geminiOwesSince = null;
  let lastThemKind = null;
  let holdCheckArmedForTurn = false;
  let speechBurst = false;
  let heardTranscriptSpeech = false;
  let lastLoudAt = null;
  let burstStartedAt = null;
  let burstCounted = false;
  let lastModelActivityAt = null;
  // Last audio, transcript or tool. An empty "turn done" signal is not here: it is not a reply.
  let lastModelActedAt = null;
  let probing = null;
  let lastReplyProbeAt = null;
  let lastHoldCheckAt = null;
  let holdSpeechEndedAt = null;
  let armedTheyOwe = false;
  let theyOweSince = null;
  let botHasSpoken = false;
  let connectCheckIn = false;
  let heldTheyOweSince = null;
  let stillThereTries = 0;
  let checkInSentAt = null;
  // A tool is pending since (runtime.toolPending); waiting lines sent for it; a spoken turn after
  // the tool cleared starts the they-owe count from zero (it is the result, not a check-in).
  let toolPendingSince = null;
  let toolWaitNotesSent = 0;
  let lastToolWaitNoteAt = null;
  let freshAfterTool = false;
  let lastCallerLoudAt = null;
  let failures = [];
  let consecutiveFailures = 0;
  const phaseAsk = Number(cfg.phaseAskExchanges) > 0 ? createPhaseAskTracker({ exchanges: Number(cfg.phaseAskExchanges) }) : null;
  let phaseAskDue = false;
  let unheardDue = false;
  let unheardInARow = 0; // notes actually sent since the last heard turn
  let unheardCapLogged = false;
  const MAX_UNHEARD_NOTES_IN_A_ROW = 2;

  const runtime = {
    toolPending: false,
    hangupPending: false,
    reconnecting: false,
    geminiReady: false,
  };
  // The app holds the floor (AI deaf or mute): no nudges, no probe timeouts, clocks restart on resume.
  let paused = false;

  const probeAnswerLatencies = [];
  const counters = {
    probesSent: 0,
    probesAnswered: 0,
    probeTimeouts: 0,
    checkInsSent: 0,
    reconnects: 0,
    phaseChanges: 0,
    callerTurnsNeverEnded: 0,
  };

  const pendingEvents = [];
  const pendingActions = [];

  const atIso = () => new Date(now()).toISOString();

  const pushEvent = (event) => {
    pendingEvents.push({ time: atIso(), ...event });
  };

  const pushAction = (action) => {
    pendingActions.push(action);
  };

  if (unknownCheckInPhases.length > 0) {
    pushEvent({ type: 'config_warning', option: 'silenceCheckInPhases', unknown: unknownCheckInPhases.map(String) });
  }

  const idle = () =>
    lastModelActivityAt == null || now() - lastModelActivityAt >= cfg.modelBusyWindowMs;

  const canNudgeExceptTool = () =>
    runtime.geminiReady &&
    !runtime.hangupPending &&
    !runtime.reconnecting &&
    status !== 'recovering' &&
    status !== 'failed' &&
    status !== 'ending';

  const canNudge = () =>
    runtime.geminiReady &&
    !runtime.toolPending &&
    !runtime.hangupPending &&
    !runtime.reconnecting &&
    status !== 'recovering' &&
    status !== 'failed' &&
    status !== 'ending';

  function clearTheyOwe() {
    connectCheckIn = false;
    armedTheyOwe = false;
    theyOweSince = null;
    stillThereTries = 0;
    checkInSentAt = null;
    if (status === 'they_owe' || status === 'check_in') status = 'healthy';
  }

  function onCallerStarted() {
    connectCheckIn = false;
    // More caller speech does not pay a reply the model still owes (call 2026-12-07 10:31Z: a rep
    // saying "hello?" every 1-3 s restarted the clock forever, so no probe ever went out). The debt
    // keeps its start time; the probe waits for the caller to pause. A probe in flight stays.
    if (armedTheyOwe || status === 'they_owe' || status === 'check_in' || status === 'ending') {
      clearTheyOwe();
    }
  }

  function beginGeminiOwes(at) {
    if (phase === 'hold') return;
    if (
      status === 'probing' ||
      status === 'recovering' ||
      status === 'ending' ||
      status === 'failed' ||
      status === 'check_in'
    ) {
      return;
    }
    callerUnanswered = true;
    if (status === 'gemini_owes') return;
    if (connectCheckIn && !botHasSpoken) heldTheyOweSince = theyOweSince ?? heldTheyOweSince;
    else heldTheyOweSince = null;
    armedTheyOwe = false;
    theyOweSince = null;
    stillThereTries = 0;
    geminiOwesSince = at;
    status = 'gemini_owes';
  }

  /**
   * The model has been handed the turn (a long tool's result, an app note such as hand back):
   * to a person it owes a spoken line, so silence gets the reply probe. ivr and hold: nothing.
   */
  function expectModelTurn(at) {
    if (phase !== 'human') return;
    beginGeminiOwes(at);
  }

  function finishCallerTurn() {
    const hadSpeech = speechBurst || heardTranscriptSpeech;
    // Energy-only burst of speech length: no transcript said music or silence for it.
    const burstMs = burstStartedAt != null && lastLoudAt != null ? lastLoudAt - burstStartedAt : 0;
    const voiceOnlyTurn = speechBurst && !heardTranscriptSpeech && burstMs >= HOLD_VOICE_MIN_MS && burstMs <= HOLD_VOICE_MAX_MS;
    speechBurst = false;
    heardTranscriptSpeech = false;
    lastLoudAt = null;
    burstStartedAt = null;
    burstCounted = false;
    const themKind = lastThemKind;
    lastThemKind = null;
    if (!hadSpeech) return;
    if (status === 'recovering' || status === 'failed') return;
    if (phase === 'hold') {
      // One phase check per finished speech turn. Later music gaps do not arm another.
      if (themKind === 'speech' && !holdCheckArmedForTurn) {
        holdSpeechEndedAt = now();
        holdCheckArmedForTurn = true;
      } else if (themKind == null && voiceOnlyTurn && holdSpeechEndedAt == null) {
        // No transcript at all (transcription can stop mid-call): a finished voice-length burst still
        // arms the phase check. holdCheckMinGapMs keeps it from repeating on every burst.
        holdSpeechEndedAt = now();
      }
      return;
    }
    beginGeminiOwes(now());
  }

  function clearOwedBecauseModelActed(during, tool) {
    if (during === 'probing' && probing) {
      counters.probesAnswered += 1;
      probeAnswerLatencies.push(Math.max(0, now() - probing.sentAt));
      probing = null;
    }
    geminiOwesSince = null;
    callerUnanswered = false;
    if (during === 'probing') clearFailures();
    // ack is not speech. A connect check-in stays armed.
    if (tool === 'ack' && connectCheckIn && !botHasSpoken) {
      armedTheyOwe = true;
      theyOweSince = heldTheyOweSince ?? theyOweSince ?? now();
      status = 'they_owe';
      return;
    }
    if (armedTheyOwe) status = 'they_owe';
    else if (status !== 'check_in' && status !== 'ending') status = 'healthy';
  }

  function clearFailures() {
    failures = [];
    consecutiveFailures = 0;
  }

  function recordFailure(cause) {
    const at = now();
    failures.push(at);
    const cutoff = at - cfg.failureWindowMs;
    failures = failures.filter((stamp) => stamp >= cutoff);
    consecutiveFailures += 1;
    if (failures.length >= cfg.maxFailuresInWindow) {
      status = 'failed';
      return {
        action: 'hangup',
        reason: 'gemini_unrecoverable',
        cause,
        failuresInWindow: failures.length,
        backoffMs: 0,
      };
    }
    const schedule = Array.isArray(cfg.backoffMs) && cfg.backoffMs.length ? cfg.backoffMs : [0];
    const base = schedule[Math.min(consecutiveFailures - 1, schedule.length - 1)];
    status = 'recovering';
    counters.reconnects += 1;
    return {
      action: 'reconnect',
      cause,
      failuresInWindow: failures.length,
      backoffMs: base + jitterOf(base),
    };
  }

  return {
    config: cfg,

    phase: () => phase,

    status: () => status,

    probingKind: () => probing?.kind || null,

    /** The model's last turn was muted from its first words but had real words: tell it. */
    noteUnheardTurn() {
      // A stubborn model answering the note with another muted turn must not loop on notes.
      // Counts notes sent, not muted turns: two muted turns before one tick send one note.
      if (unheardInARow >= MAX_UNHEARD_NOTES_IN_A_ROW) {
        if (!unheardCapLogged) {
          unheardCapLogged = true;
          pushEvent({ type: 'note_capped', kind: 'unheard_turn', sent: unheardInARow, phase });
        }
        return;
      }
      unheardDue = true;
    },

    /** A finished transcript turn (speaker ai or them). Arms a phase ask when one is due. */
    onTranscriptTurn(speaker, text) {
      // A heard turn (theirs or the model's) makes a pending "not heard" note stale.
      if (String(text || '').trim() && !isBracketOnlyText(text)) {
        unheardDue = false;
        unheardInARow = 0;
        unheardCapLogged = false;
      }
      if (phaseAsk?.onTurn(speaker, text, phase)) phaseAskDue = true;
    },

    callerUnanswered: () => callerUnanswered,

    setRuntime(flags) {
      if (!flags) return;
      if (flags.toolPending != null) {
        const was = runtime.toolPending;
        runtime.toolPending = Boolean(flags.toolPending);
        if (!was && runtime.toolPending) {
          toolPendingSince = now();
          toolWaitNotesSent = 0;
          lastToolWaitNoteAt = null;
        } else if (was && !runtime.toolPending) {
          // The result is in. The time spent waiting on it was nobody's silence: restart the
          // clocks so no check-in or probe fires the moment the tool clears (and cuts off the
          // model's answer).
          // A quick tool (ack, set_phase) answered in the same batch changes nothing.
          const at = now();
          const waitedMs = toolPendingSince == null ? 0 : at - toolPendingSince;
          toolPendingSince = null;
          if (waitedMs >= TOOL_WAIT_RESET_MIN_MS) {
            freshAfterTool = true;
            if (theyOweSince != null) theyOweSince = at;
            if (heldTheyOweSince != null) heldTheyOweSince = at;
            if (geminiOwesSince != null) geminiOwesSince = at;
            stillThereTries = 0;
            // The result of a long wait (the member's answer) is the model's turn to speak.
            expectModelTurn(at);
          }
        }
      }
      if (flags.hangupPending != null) runtime.hangupPending = Boolean(flags.hangupPending);
      if (flags.reconnecting != null) runtime.reconnecting = Boolean(flags.reconnecting);
      if (flags.geminiReady != null) runtime.geminiReady = Boolean(flags.geminiReady);
    },

    /**
     * Pause while the app holds the floor (secret moment, Take Over). Paused: tick sends no
     * probe, check-in or note and no probe times out. Resume restarts every silence clock,
     * so the time the AI was away never counts as the other side or the model owing a turn.
     */
    setPaused(next) {
      const want = Boolean(next);
      if (want === paused) return false;
      paused = want;
      if (paused) {
        pushEvent({ type: 'liveness_paused', phase });
        return true;
      }
      const at = now();
      if (probing || status === 'probing' || status === 'check_in') {
        probing = null;
        checkInSentAt = null;
        status = armedTheyOwe ? 'they_owe' : callerUnanswered ? 'gemini_owes' : 'healthy';
      }
      speechBurst = false;
      heardTranscriptSpeech = false;
      lastLoudAt = null;
      burstStartedAt = null;
      burstCounted = false;
      if (theyOweSince != null) theyOweSince = at;
      if (heldTheyOweSince != null) heldTheyOweSince = at;
      if (geminiOwesSince != null) geminiOwesSince = at;
      if (holdSpeechEndedAt != null) holdSpeechEndedAt = at;
      pushEvent({ type: 'liveness_resumed', phase });
      return true;
    },

    isPaused: () => paused,

    onCallerEnergy(rms) {
      if (typeof rms !== 'number' || !Number.isFinite(rms)) return;
      if (rms < cfg.speechRmsThreshold) return;
      const at = now();
      const started = !speechBurst;
      speechBurst = true;
      lastLoudAt = at;
      lastCallerLoudAt = at;
      if (!started) return;
      burstStartedAt = at;
      burstCounted = false;
      if (status === 'recovering' || status === 'failed') return;
      onCallerStarted();
    },

    /** kind is speech, music, or silence (classifyNonSpeech, null mapped to speech). */
    onCallerKind(kind) {
      if (kind !== 'speech') {
        if (!speechBurst) lastThemKind = kind;
        return;
      }
      lastThemKind = 'speech';
      holdCheckArmedForTurn = false;
      const at = now();
      const started = !speechBurst && !heardTranscriptSpeech;
      heardTranscriptSpeech = true;
      speechBurst = true;
      lastLoudAt = at;
      lastCallerLoudAt = at;
      if (!started) return;
      burstStartedAt = burstStartedAt ?? at;
      if (status === 'recovering' || status === 'failed') return;
      onCallerStarted();
    },

    onServerCallerTurnEnd() {
      if (!(speechBurst || heardTranscriptSpeech)) return;
      finishCallerTurn();
    },

    noteConnect() {
      if (phase === 'hold' || botHasSpoken) return;
      connectCheckIn = true;
      heldTheyOweSince = now();
      armedTheyOwe = true;
      stillThereTries = 0;
      theyOweSince = heldTheyOweSince;
      if (status === 'healthy' || status === 'gemini_owes') status = 'they_owe';
    },

    /** The app handed the model the turn with a hidden note (hand back, declined hand-off, ...). */
    noteAppTurn() {
      if (paused) return;
      expectModelTurn(now());
    },

    onModelActivity({ via, tool } = {}) {
      if (via === 'audio') {
        botHasSpoken = true;
        connectCheckIn = false;
      }
      const at = now();
      lastModelActivityAt = at;
      // A turn signal (voiceActivity, turnComplete, generationComplete, waitingForInput) can come with
      // no words at all. It shows the session is alive (busy window, probe answer). To a person it is
      // not a reply: the debt stays, so the reply probe still fires. In ivr a silent turn is still the
      // model choosing to wait out a menu. Hold keeps its phase check for the same reason.
      const emptyTurn = via === 'turn';
      const emptyTurnOwes = emptyTurn && phase === 'human';
      if (!emptyTurn) lastModelActedAt = at;
      if (!emptyTurn && holdSpeechEndedAt != null && at >= holdSpeechEndedAt) holdSpeechEndedAt = null;
      const during = status === 'probing' ? 'probing' : status === 'gemini_owes' && !emptyTurnOwes ? 'gemini_owes' : null;
      if (!during) return;
      const event = { type: 'model_activity', via, during };
      if (tool) event.tool = tool;
      pushEvent(event);
      clearOwedBecauseModelActed(during, tool);
    },

    onTurnComplete({ spoken } = {}) {
      // A finished model turn is a healthy session. Probe answers clear the same list.
      // A turnComplete racing a reconnect must not wipe the failure just counted.
      if (status !== 'recovering' && status !== 'failed') clearFailures();
      if (status === 'ending' || status === 'failed' || status === 'recovering') return;
      // Any phase except hold. A greeting while the phase is still ivr is still
      // the bot waiting on a reply. Hold must stay quiet.
      if (spoken) {
        botHasSpoken = true;
        connectCheckIn = false;
      }
      if (!(spoken && phase !== 'hold')) return;
      // A stall or waiting line while a tool is pending, or the result spoken right after it, is
      // not a check-in: the quiet count starts again from this turn.
      const toolTurn = runtime.toolPending || freshAfterTool;
      freshAfterTool = false;
      if (!toolTurn && (armedTheyOwe || status === 'check_in')) {
        stillThereTries += 1;
        armedTheyOwe = true;
        theyOweSince = now();
        status = 'they_owe';
        return;
      }
      armedTheyOwe = true;
      stillThereTries = 0;
      theyOweSince = now();
      status = 'they_owe';
      geminiOwesSince = null;
      callerUnanswered = false;
      probing = null;
    },

    requestPhase(next, source, { rearm = false } = {}) {
      const name = String(next || '').trim();
      if (!PHASES.has(name)) return { ok: false, changed: false };
      if (name === phase) return { ok: true, changed: false };
      const from = phase;
      phase = name;
      counters.phaseChanges += 1;
      pushEvent({ type: 'phase_change', from, to: name, source: source || 'model' });
      if (name !== 'ivr') phaseAskDue = false;
      if (name !== 'human') clearTheyOwe();
      // Into a phase with check-ins from one without: the quiet time starts now, not when the
      // bot last spoke in the menu. Otherwise a person who just answered is asked "still there?".
      if (!checkInPhases.has(from) && checkInPhases.has(name)) {
        if (status === 'they_owe' || armedTheyOwe) {
          theyOweSince = now();
          stillThereTries = 0;
        }
        // A held connect time from the menu must not come back later (after an ack) as the start.
        if (heldTheyOweSince != null) heldTheyOweSince = now();
      }
      if (name === 'hold') {
        if (probing?.kind === 'reply_owed') probing = null;
        geminiOwesSince = null;
        callerUnanswered = false;
        if (status === 'gemini_owes' || status === 'probing') status = 'healthy';
        return { ok: true, changed: true };
      }
      // Entering human re-arms an unanswered caller turn. It does not tell the
      // model to speak. `rearm` covers set_phase itself counting as activity.
      if (name === 'human' && (callerUnanswered || rearm)) beginGeminiOwes(now());
      return { ok: true, changed: true };
    },

    noteFailure(cause) {
      return recordFailure(cause || 'ws_close');
    },

    noteReady() {
      if (status === 'failed') return;
      if (status !== 'recovering') return;
      if (callerUnanswered && phase !== 'hold') {
        geminiOwesSince = now();
        status = 'gemini_owes';
        return;
      }
      if (armedTheyOwe && phase !== 'hold') {
        theyOweSince = now();
        status = 'they_owe';
        return;
      }
      status = 'healthy';
    },

    tick() {
      if (paused) return;
      const at = now();
      const actionsBefore = pendingActions.length;
      if (
        speechBurst &&
        !burstCounted &&
        burstStartedAt != null &&
        at - burstStartedAt >= cfg.callerTurnOpenMs
      ) {
        counters.callerTurnsNeverEnded += 1;
        burstCounted = true;
      }
      if (
        (speechBurst || heardTranscriptSpeech) &&
        lastLoudAt != null &&
        at - lastLoudAt >= cfg.callerEndQuietMs
      ) {
        finishCallerTurn();
      }

      if (
        status === 'check_in' &&
        checkInSentAt != null &&
        at - checkInSentAt >= cfg.probeAckMs &&
        (lastModelActivityAt == null || lastModelActivityAt < checkInSentAt)
      ) {
        const waitedMs = at - checkInSentAt;
        checkInSentAt = null;
        const decision = recordFailure('probe_timeout');
        pushEvent({ type: 'probe_timeout', waitedMs, phase, kind: 'check_in' });
        pushAction({ type: 'probe_timeout', waitedMs, phase, kind: 'check_in', decision });
        return;
      }

      if (status === 'probing' && probing?.kind === 'phase_ask' && at - probing.sentAt >= cfg.probeAckMs) {
        // The model may simply keep talking to the person. Not a broken session: no reconnect.
        const waitedMs = at - probing.sentAt;
        probing = null;
        status = armedTheyOwe ? 'they_owe' : callerUnanswered ? 'gemini_owes' : 'healthy';
        pushEvent({ type: 'probe_unanswered', waitedMs, phase, kind: 'phase_ask' });
        return;
      }

      if (status === 'probing' && probing && at - probing.sentAt >= cfg.probeAckMs) {
        counters.probeTimeouts += 1;
        const waitedMs = at - probing.sentAt;
        const kind = probing.kind;
        probing = null;
        // A failed reply probe is still the same debt. Drop the token gap so
        // the fresh session can be checked after probeAfterMs, not 20s later.
        if (kind === 'reply_owed') {
          callerUnanswered = true;
          lastReplyProbeAt = null;
        }
        const decision = recordFailure('probe_timeout');
        pushEvent({ type: 'probe_timeout', waitedMs, phase, kind });
        pushAction({ type: 'probe_timeout', waitedMs, phase, kind, decision });
        return;
      }

      if (phase === 'hold' && holdSpeechEndedAt != null && canNudge() && status !== 'probing') {
        if (lastModelActedAt != null && lastModelActedAt >= holdSpeechEndedAt) {
          holdSpeechEndedAt = null;
        } else if (at - holdSpeechEndedAt >= cfg.holdSpeechGraceMs) {
          const gapOk = lastHoldCheckAt == null || at - lastHoldCheckAt >= cfg.holdCheckMinGapMs;
          if (gapOk && idle()) {
            const owedMs = at - holdSpeechEndedAt;
            holdSpeechEndedAt = null;
            lastHoldCheckAt = at;
            probing = { kind: 'phase_check', sentAt: at };
            status = 'probing';
            counters.probesSent += 1;
            pushEvent({ type: 'probe_sent', kind: 'phase_check', phase, owedMs });
            pushAction({ type: 'probe', kind: 'phase_check', text: PROBE_PHASE_TEXT, phase, owedMs });
          }
        }
      }

      if (status === 'gemini_owes' && phase !== 'hold' && canNudge() && geminiOwesSince != null && !speechBurst && !heardTranscriptSpeech) {
        const owedMs = at - geminiOwesSince;
        const gapOk = lastReplyProbeAt == null || at - lastReplyProbeAt >= cfg.probeMinGapMs;
        if (owedMs >= cfg.probeAfterMs && gapOk && idle()) {
          probing = { kind: 'reply_owed', sentAt: at };
          status = 'probing';
          lastReplyProbeAt = at;
          counters.probesSent += 1;
          pushEvent({ type: 'probe_sent', kind: 'reply_owed', phase, owedMs });
          pushAction({ type: 'probe', kind: 'reply_owed', text: PROBE_REPLY_TEXT, phase, owedMs });
        }
      }

      // While a tool is pending: one short waiting line after toolWaitNoteMs of quiet (not a check-in).
      if (
        runtime.toolPending &&
        Number(cfg.toolWaitNoteMs) > 0 &&
        toolPendingSince != null &&
        toolWaitNotesSent < cfg.toolWaitNoteMaxTries &&
        // Only to a person: a menu would take "still getting that" as an answer.
        phase === 'human' &&
        canNudgeExceptTool() &&
        status !== 'probing' &&
        status !== 'check_in' &&
        !speechBurst &&
        !heardTranscriptSpeech &&
        idle()
      ) {
        const quietFrom = Math.max(toolPendingSince, lastModelActivityAt ?? 0, lastToolWaitNoteAt ?? 0, lastCallerLoudAt ?? 0);
        if (at - quietFrom >= cfg.toolWaitNoteMs) {
          toolWaitNotesSent += 1;
          lastToolWaitNoteAt = at;
          pushEvent({ type: 'note_sent', kind: 'tool_wait', try: toolWaitNotesSent, phase });
          pushAction({ type: 'probe', kind: 'tool_wait', text: TOOL_WAIT_NOTE_TEXT, phase });
        }
      }

      if (
        cfg.silenceCheckIns &&
        checkInPhaseAllowed() &&
        status === 'they_owe' &&
        canNudge() &&
        theyOweSince != null &&
        // Never on top of the model's own turn: a hidden note cuts it off mid-sentence.
        idle() &&
        !speechBurst
      ) {
        if (at - theyOweSince >= cfg.theirSilenceMs) {
          if (stillThereTries >= cfg.stillThereMaxTries) {
            status = 'ending';
            pushEvent({ type: 'check_in_exhausted', tries: stillThereTries });
            pushAction({ type: 'end_politely', text: END_POLITELY_TEXT, tries: stillThereTries });
          } else {
            const tryN = stillThereTries + 1;
            status = 'check_in';
            checkInSentAt = at;
            counters.checkInsSent += 1;
            pushEvent({ type: 'check_in_sent', try: tryN, phase });
            pushAction({ type: 'check_in', try: tryN, text: checkInNote(cfg.theirSilenceMs), phase });
          }
        }
      }

      // An unheard turn first: the other side may be waiting for words they never got.
      if (
        unheardDue &&
        canNudge() &&
        pendingActions.length === actionsBefore &&
        status !== 'probing' &&
        status !== 'check_in' &&
        status !== 'ending' &&
        !speechBurst &&
        !heardTranscriptSpeech &&
        idle()
      ) {
        unheardDue = false;
        unheardInARow += 1;
        pushEvent({ type: 'note_sent', kind: 'unheard_turn', phase });
        pushAction({ type: 'probe', kind: 'unheard_turn', text: UNHEARD_TURN_TEXT, phase });
      }

      // One owner for hidden notes: the phase ask goes out only when nothing else did this tick,
      // no probe or check-in is open, the model is idle and the other side is not mid-turn.
      if (
        phaseAskDue &&
        phase === 'ivr' &&
        canNudge() &&
        pendingActions.length === actionsBefore &&
        (status === 'healthy' || status === 'they_owe') &&
        !speechBurst &&
        !heardTranscriptSpeech &&
        idle()
      ) {
        phaseAskDue = false;
        probing = { kind: 'phase_ask', sentAt: at };
        status = 'probing';
        counters.probesSent += 1;
        pushEvent({ type: 'probe_sent', kind: 'phase_ask', phase });
        pushAction({ type: 'probe', kind: 'phase_ask', text: PHASE_ASK_TEXT, phase });
      }
    },

    takeEvents() {
      return pendingEvents.splice(0, pendingEvents.length);
    },

    takeActions() {
      return pendingActions.splice(0, pendingActions.length);
    },

    stats() {
      return {
        probesSent: counters.probesSent,
        probesAnswered: counters.probesAnswered,
        probeTimeouts: counters.probeTimeouts,
        probeAnswerLatency: {
          p50: percentile(probeAnswerLatencies, 50),
          p95: percentile(probeAnswerLatencies, 95),
        },
        checkInsSent: counters.checkInsSent,
        reconnects: counters.reconnects,
        phaseChanges: counters.phaseChanges,
        callerTurnsNeverEnded: counters.callerTurnsNeverEnded,
      };
    },
  };
}
