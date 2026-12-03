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
  // false: never check in on a quiet line and never ask the model to end the call.
  silenceCheckIns: true,
  // Phases where quiet-line check-ins run. Hold never checks in. An app can limit this to ['human'].
  silenceCheckInPhases: ['ivr', 'human'],
};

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

export const END_POLITELY_TEXT =
  'The other party is still silent after you checked in. Say a brief polite goodbye and call `end_call`.';

export const MID_SENTENCE_WAKE_TEXT =
  'You were cut off mid-sentence. The other party already heard the start. Finish that thought in one short line. Do not apologize. Do not re-introduce yourself. Do not call end_call because of the cut-off.';

const PHASES = new Set(['ivr', 'hold', 'human']);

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

// Words an automated menu or recording says and a person rarely does. One hit keeps the
// call in ivr. Conversational IVRs ("tell me in a few words") are listed on purpose.
const MENU_TEXT_PATTERN = new RegExp(
  [
    '\\bpress(ing)?\\s+(\\d|one|two|three|four|five|six|seven|eight|nine|zero|star|pound|the)\\b',
    '\\bfor\\s+[^.,;?!]{1,40},?\\s+(press|say|dial)\\b',
    '\\bsay\\s+["“\']?\\w+["”\']?\\s*(,|or)\\s',
    '\\b(main menu|menu options?|extension|pound key|star key|keypad|touch-?tone)\\b',
    '\\b(virtual|automated|digital) (assistant|agent|system)\\b',
    '\\bin (just )?a few words\\b',
    '\\b(this|your) call (may|will) be (recorded|monitored)\\b',
    '\\byour call is important\\b',
    "\\bi (didn't|did not) (get|catch|understand) that\\b",
    '\\bplease (stay on the line|hold)\\b',
  ].join('|'),
  'i'
);

/** True when a turn sounds like an automated menu or recording, not a person. */
export function looksLikeMenuText(text) {
  return MENU_TEXT_PATTERN.test(String(text || ''));
}

/**
 * Moves a call out of ivr when the model never calls `set_phase('human')`. Feed it each
 * finished transcript turn. After `exchanges` back-and-forths (an AI turn answered by a
 * turn with no menu words) while in ivr, `onTurn` returns true once: switch to human.
 * A menu-like turn starts the count again.
 */
export function createAutoHumanTracker({ exchanges = 2 } = {}) {
  let count = 0;
  let aiSpokeLast = false;
  return {
    onTurn(speaker, text, phase) {
      if (phase !== 'ivr') {
        count = 0;
        aiSpokeLast = false;
        return false;
      }
      if (speaker === 'ai') {
        if (!isBracketOnlyText(text) && String(text || '').trim()) aiSpokeLast = true;
        return false;
      }
      if (speaker !== 'them') return false;
      if (looksLikeMenuText(text)) {
        count = 0;
        aiSpokeLast = false;
        return false;
      }
      if (!aiSpokeLast) return false;
      aiSpokeLast = false;
      count += 1;
      if (count < exchanges) return false;
      count = 0;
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
  let failures = [];
  let consecutiveFailures = 0;

  const runtime = {
    toolPending: false,
    hangupPending: false,
    reconnecting: false,
    geminiReady: false,
  };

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
    if (status === 'probing') probing = null;
    if (status === 'gemini_owes' || status === 'probing') {
      geminiOwesSince = null;
      callerUnanswered = false;
      status = 'healthy';
    }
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

  function finishCallerTurn() {
    const hadSpeech = speechBurst || heardTranscriptSpeech;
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

    callerUnanswered: () => callerUnanswered,

    setRuntime(flags) {
      if (!flags) return;
      if (flags.toolPending != null) runtime.toolPending = Boolean(flags.toolPending);
      if (flags.hangupPending != null) runtime.hangupPending = Boolean(flags.hangupPending);
      if (flags.reconnecting != null) runtime.reconnecting = Boolean(flags.reconnecting);
      if (flags.geminiReady != null) runtime.geminiReady = Boolean(flags.geminiReady);
    },

    onCallerEnergy(rms) {
      if (typeof rms !== 'number' || !Number.isFinite(rms)) return;
      if (rms < cfg.speechRmsThreshold) return;
      const at = now();
      const started = !speechBurst;
      speechBurst = true;
      lastLoudAt = at;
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

    onModelActivity({ via, tool } = {}) {
      if (via === 'audio') {
        botHasSpoken = true;
        connectCheckIn = false;
      }
      const at = now();
      lastModelActivityAt = at;
      if (holdSpeechEndedAt != null && at >= holdSpeechEndedAt) holdSpeechEndedAt = null;
      const during = status === 'probing' ? 'probing' : status === 'gemini_owes' ? 'gemini_owes' : null;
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
      if (armedTheyOwe || status === 'check_in') {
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
      const at = now();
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
        if (lastModelActivityAt != null && lastModelActivityAt >= holdSpeechEndedAt) {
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

      if (status === 'gemini_owes' && phase !== 'hold' && canNudge() && geminiOwesSince != null) {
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

      if (cfg.silenceCheckIns && checkInPhaseAllowed() && status === 'they_owe' && canNudge() && theyOweSince != null) {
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
