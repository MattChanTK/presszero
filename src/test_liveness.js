import assert from 'node:assert/strict';
import {
  CHECK_IN_TEXT,
  checkInNote,
  createPhaseAskTracker,
  createLiveness,
  END_POLITELY_TEXT,
  isBracketOnlyText,
  LIVENESS_DEFAULTS,
  PHASE_ASK_TEXT,
  UNHEARD_TURN_TEXT,
  PROBE_PHASE_TEXT,
  PROBE_REPLY_TEXT,
  TOOL_WAIT_NOTE_TEXT,
} from './liveness.js';

function harness(overrides = {}) {
  let t = 0;
  const live = createLiveness({
    now: () => t,
    probeAfterMs: 5000,
    probeAckMs: 3000,
    probeMinGapMs: 20000,
    callerEndQuietMs: 800,
    modelBusyWindowMs: 2000,
    theirSilenceMs: 12000,
    stillThereMaxTries: 2,
    holdSpeechGraceMs: 12000,
    holdCheckMinGapMs: 60000,
    callerTurnOpenMs: 30000,
    speechRmsThreshold: 350,
    ...overrides,
  });
  live.setRuntime({ geminiReady: true, toolPending: false, hangupPending: false, reconnecting: false });
  const jump = (ms) => {
    t += ms;
    live.tick();
    return { events: live.takeEvents(), actions: live.takeActions() };
  };
  return { live, jump, at: () => t };
}

function finishCaller(live, jump, { loudMs = 100, quietMs = 800 } = {}) {
  live.onCallerEnergy(1000);
  if (loudMs) jump(loudMs);
  live.onCallerEnergy(1000);
  return jump(quietMs);
}

// 1. Finished caller turn, model silent: one reply probe, then no second until a new debt.
{
  const { live, jump } = harness();
  finishCaller(live, jump);
  let step = jump(4999);
  assert.equal(step.actions.length, 0);
  step = jump(1);
  assert.equal(step.actions.length, 1);
  assert.equal(step.actions[0].type, 'probe');
  assert.equal(step.actions[0].kind, 'reply_owed');
  assert.equal(step.actions[0].text, PROBE_REPLY_TEXT);
  assert.equal(step.events[0].type, 'probe_sent');
  step = jump(1000);
  assert.equal(step.actions.filter((a) => a.type === 'probe').length, 0, 'one probe per owed reply');
}

// 2. ack, audio, transcript, send_dtmf, set_phase during the probe window all clear the debt.
{
  for (const activity of [
    { via: 'tool', tool: 'ack' },
    { via: 'audio' },
    { via: 'transcript' },
    { via: 'turn' },
    { via: 'tool', tool: 'send_dtmf' },
    { via: 'tool', tool: 'set_phase' },
  ]) {
    const { live, jump } = harness();
    finishCaller(live, jump);
    const sent = jump(5000);
    assert.equal(sent.actions[0]?.type, 'probe');
    live.onModelActivity(activity);
    const ev = live.takeEvents();
    assert.equal(ev[0].type, 'model_activity');
    assert.equal(ev[0].during, 'probing');
    assert.equal(ev[0].via, activity.via);
    const after = jump(3000);
    assert.equal(after.actions.some((a) => a.type === 'probe_timeout'), false);
    assert.equal(live.status(), 'healthy');
    assert.equal(live.stats().probesAnswered, 1);
  }
}

// 3. Model activity before probeAfterMs resets the timer.
{
  const { live, jump } = harness();
  finishCaller(live, jump);
  jump(4000);
  live.onModelActivity({ via: 'tool', tool: 'send_dtmf' });
  live.takeEvents();
  const step = jump(5000);
  assert.equal(step.actions.some((a) => a.type === 'probe'), false);
  assert.equal(live.status(), 'healthy');
}

// 4. No activity in the probe window: probe_timeout, debt kept for the fresh session.
{
  const { live, jump } = harness();
  finishCaller(live, jump);
  jump(5000);
  const timed = jump(3000);
  assert.equal(timed.actions[0].type, 'probe_timeout');
  assert.equal(timed.events[0].type, 'probe_timeout');
  assert.equal(live.status(), 'recovering');
  live.noteReady();
  assert.equal(live.status(), 'gemini_owes');
  const again = jump(5000);
  assert.equal(again.actions[0]?.kind, 'reply_owed', 'fresh session is probed after probeAfterMs');
}

// 5. No probe while busy, tool pending, hangup pending, not ready, or on hold.
{
  const { live, jump } = harness({ probeAfterMs: 500, modelBusyWindowMs: 2000, probeMinGapMs: 0 });
  live.onModelActivity({ via: 'audio' });
  finishCaller(live, jump, { loudMs: 0, quietMs: 800 });
  let step = jump(500);
  assert.equal(step.actions.length, 0, 'model still inside the busy window');
  step = jump(1500);
  assert.equal(step.actions[0]?.type, 'probe');
  live.onModelActivity({ via: 'tool', tool: 'ack' });
  live.takeEvents();

  finishCaller(live, jump, { loudMs: 0, quietMs: 800 });
  live.setRuntime({ toolPending: true });
  step = jump(5000);
  assert.equal(step.actions.length, 0);
  live.setRuntime({ toolPending: false, hangupPending: true });
  step = jump(5000);
  assert.equal(step.actions.length, 0);
  live.setRuntime({ hangupPending: false, geminiReady: false });
  step = jump(5000);
  assert.equal(step.actions.length, 0);
  live.setRuntime({ geminiReady: true });

  live.requestPhase('hold', 'model');
  live.takeEvents();
  finishCaller(live, jump, { loudMs: 0, quietMs: 800 });
  step = jump(30000);
  assert.equal(step.actions.filter((a) => a.kind === 'reply_owed').length, 0);
}

// 6. Continuous loud audio never ends the caller turn: zero probes.
{
  const { live, jump } = harness({ callerTurnOpenMs: 1000 });
  for (let i = 0; i < 20; i++) {
    live.onCallerEnergy(2000);
    jump(500);
  }
  assert.equal(live.stats().probesSent, 0);
  assert.ok(live.stats().callerTurnsNeverEnded >= 1);
}

// 7. Phase transitions. Entering human re-arms the timer and does not ask the model to speak.
{
  const { live, jump } = harness();
  assert.equal(live.phase(), 'ivr');
  let changed = live.requestPhase('hold', 'model');
  assert.equal(changed.changed, true);
  changed = live.requestPhase('hold', 'model');
  assert.equal(changed.changed, false);
  assert.equal(live.takeEvents().filter((e) => e.type === 'phase_change').length, 1);

  finishCaller(live, jump);
  const unanswered = live.callerUnanswered();
  assert.equal(unanswered, false, 'hold does not owe a reply');
  live.requestPhase('ivr', 'model');
  live.takeEvents();
  finishCaller(live, jump);
  assert.equal(live.callerUnanswered(), true);
  live.onModelActivity({ via: 'tool', tool: 'set_phase' });
  live.takeEvents();
  const human = live.requestPhase('human', 'model', { rearm: true });
  assert.equal(human.changed, true);
  const ev = live.takeEvents();
  assert.equal(ev.some((e) => e.type === 'phase_change' && e.to === 'human' && e.source === 'model'), true);
  assert.equal(live.takeActions().length, 0, 'entering human does not send a speak prompt');
  const probe = jump(5000);
  assert.equal(probe.actions[0]?.kind, 'reply_owed');
}

// 8. Hold: music, quiet, and silence do nothing. A finished speech turn gets one phase check.
{
  const { live, jump } = harness({ holdCheckMinGapMs: 0 });
  live.requestPhase('hold', 'model');
  live.takeEvents();
  live.onCallerKind('music');
  live.onCallerEnergy(2000);
  jump(500);
  live.onCallerEnergy(0);
  jump(20000);
  live.onCallerKind('silence');
  jump(20000);
  assert.equal(live.stats().probesSent, 0);

  live.onCallerKind('speech');
  live.onCallerEnergy(2000);
  jump(100);
  jump(800);
  assert.equal(live.stats().probesSent, 0, 'grace has not elapsed');
  let step = jump(12000);
  assert.equal(step.actions[0]?.kind, 'phase_check');
  assert.equal(step.actions[0].text, PROBE_PHASE_TEXT);
  live.onModelActivity({ via: 'tool', tool: 'set_phase' });
  const answered = live.requestPhase('hold', 'check');
  assert.equal(answered.changed, false);
  live.takeEvents();
  live.takeActions();

  live.onCallerKind('music');
  live.onCallerEnergy(2000);
  jump(500);
  jump(30000);
  assert.equal(live.stats().probesSent, 1, 'music after the speech turn does not check again');

  live.onCallerKind('speech');
  live.onCallerEnergy(2000);
  jump(100);
  jump(800);
  const again = jump(12000);
  assert.equal(again.actions.some((a) => a.kind === 'phase_check'), true, 'a new speech turn can check again');
}

// 9. A spoken greeting checks in even in ivr. Hold does not. Human: two check-ins, then end.
{
  const note = checkInNote(LIVENESS_DEFAULTS.theirSilenceMs);
  assert.equal(note, CHECK_IN_TEXT);
  assert.match(note, /quiet for about 12 seconds/);
  assert.match(note, /your own short words/);
  assert.match(note, /you still with me\?/);
  assert.match(note, /did I lose you\?/);
  assert.doesNotMatch(note, /are you still there/i);

  const greeted = harness();
  greeted.live.onTurnComplete({ spoken: true });
  let step = greeted.jump(8000);
  assert.equal(step.actions.length, 0, '8s is not long enough to check in');
  step = greeted.jump(4000);
  assert.equal(step.actions[0].type, 'check_in', 'a greeting in ivr still checks in');
  assert.equal(step.actions[0].text, note);

  const held = harness();
  held.live.requestPhase('hold', 'model');
  held.live.takeEvents();
  held.live.onTurnComplete({ spoken: true });
  step = held.jump(12000);
  assert.equal(step.actions.filter((a) => a.type === 'check_in').length, 0, 'hold does not check in');

  const { live, jump } = harness();
  live.requestPhase('human', 'model');
  live.takeEvents();
  live.onModelActivity({ via: 'tool', tool: 'set_phase' });
  live.onTurnComplete({ spoken: false });
  step = jump(12000);
  assert.equal(step.actions.length, 0, 'a bare set_phase does not arm they-owe');

  live.onTurnComplete({ spoken: true });
  step = jump(8000);
  assert.equal(step.actions.length, 0, '8s is not long enough to check in');
  step = jump(3999);
  assert.equal(step.actions.length, 0);
  step = jump(1);
  assert.equal(step.actions[0].type, 'check_in');
  assert.equal(step.actions[0].try, 1);
  assert.equal(step.actions[0].text, note);
  live.onTurnComplete({ spoken: true });
  step = jump(12000);
  assert.equal(step.actions[0].type, 'check_in');
  assert.equal(step.actions[0].try, 2);
  assert.equal(step.actions[0].text, note);
  live.onTurnComplete({ spoken: true });
  step = jump(12000);
  assert.equal(step.actions[0].type, 'end_politely');
  assert.equal(step.actions[0].text, END_POLITELY_TEXT);
  assert.equal(step.events.some((e) => e.type === 'check_in_exhausted'), true);
}

// 10. Caller speech clears they-owe. A spontaneous spoken check-in counts as a try.
{
  const { live, jump } = harness();
  live.requestPhase('human', 'model');
  live.takeEvents();
  live.onTurnComplete({ spoken: true });
  jump(4000);
  live.onTurnComplete({ spoken: true });
  const early = jump(4000);
  assert.equal(early.actions.length, 0, 'spontaneous check-in restarts the silence timer');
  live.onCallerEnergy(1000);
  const cleared = jump(100);
  assert.equal(cleared.actions.some((a) => a.type === 'check_in' || a.type === 'end_politely'), false);
  assert.equal(live.status(), 'healthy');
}

// 11. Bracket-only stage directions.
{
  assert.equal(isBracketOnlyText('[On hold]'), true);
  assert.equal(isBracketOnlyText('(silence)'), true);
  assert.equal(isBracketOnlyText('[On hold] [silence]'), true);
  assert.equal(isBracketOnlyText('Hello [note]'), false);
  assert.equal(isBracketOnlyText('[On hold] hello'), false);
  assert.equal(isBracketOnlyText(''), false);
  // 2026-12-03 call: the model said "<no speech>{pause}" aloud.
  assert.equal(isBracketOnlyText('<no speech>{pause}'), true);
  assert.equal(isBracketOnlyText('{pause}'), true);
  assert.equal(isBracketOnlyText('<no speech> sure, go ahead'), false);
}

// 11b. Still in ivr after back-and-forths: ask the model, with backoff. The model decides.
{
  assert.match(PHASE_ASK_TEXT, /set_phase/);
  assert.match(PHASE_ASK_TEXT, /AI agent/);
  const tracker = createPhaseAskTracker({ exchanges: 2 });
  assert.equal(tracker.onTurn('them', 'Hi, how can I help?', 'ivr'), false, 'no AI turn yet');
  assert.equal(tracker.onTurn('ai', 'Hi, I am calling to book a flight.', 'ivr'), false);
  assert.equal(tracker.onTurn('them', 'Sure, where to?', 'ivr'), false, 'one exchange is not enough');
  assert.equal(tracker.onTurn('ai', '<no speech>', 'ivr'), false, 'stage directions are not an AI turn');
  assert.equal(tracker.onTurn('them', 'Hello?', 'ivr'), false);
  assert.equal(tracker.onTurn('ai', 'Japan, please.', 'ivr'), false);
  assert.equal(tracker.onTurn('them', 'Okay, what dates?', 'ivr'), true, 'second exchange asks');

  let asks = 0;
  for (let i = 0; i < 4; i++) {
    tracker.onTurn('ai', 'Agent.', 'ivr');
    if (tracker.onTurn('them', 'Okay.', 'ivr')) asks += 1;
  }
  assert.equal(asks, 1, 'next ask waits 4 exchanges, not 2');

  tracker.onTurn('ai', 'Hello.', 'human');
  for (let i = 0; i < 3; i++) {
    tracker.onTurn('ai', 'Hello.', 'human');
    assert.equal(tracker.onTurn('them', 'Hi.', 'human'), false, 'only asks in ivr');
  }
  tracker.onTurn('ai', 'Back to the menu.', 'ivr');
  tracker.onTurn('them', 'Main menu.', 'ivr');
  tracker.onTurn('ai', 'Agent.', 'ivr');
  assert.equal(tracker.onTurn('them', 'Okay.', 'ivr'), true, 'leaving ivr resets the backoff');
}

// 11c. The phase ask is a liveness probe: one owner, idle model only, never beside another
// note, and an unanswered ask is not a session failure.
{
  const { live, jump } = harness({ silenceCheckIns: false });
  live.onTranscriptTurn('ai', 'Hi, I am calling to book a flight.');
  live.onTranscriptTurn('them', 'Sure, where to?');
  live.onTranscriptTurn('ai', 'Japan.');
  live.onModelActivity({ via: 'audio' });
  live.onTranscriptTurn('them', 'What dates?');
  let step = jump(500);
  assert.equal(step.actions.length, 0, 'model just spoke: not idle yet');
  step = jump(2000);
  assert.equal(step.actions.length, 1);
  assert.equal(step.actions[0].kind, 'phase_ask');
  assert.equal(step.actions[0].text, PHASE_ASK_TEXT);
  assert.equal(live.probingKind(), 'phase_ask');
  step = jump(3000);
  assert.equal(step.actions.length, 0, 'unanswered ask: no reconnect or hangup');
  assert.ok(step.events.some((e) => e.type === 'probe_unanswered' && e.kind === 'phase_ask'));
  assert.equal(live.status(), 'healthy');
  assert.equal(live.stats().probeTimeouts ?? 0, 0, 'not counted as a probe timeout');

  // Answered: set_phase from the model clears the probe.
  const answered = harness({ silenceCheckIns: false });
  for (const [s1, s2] of [['Hi.', 'Hello?'], ['Booking.', 'Okay.']]) {
    answered.live.onTranscriptTurn('ai', s1);
    answered.live.onTranscriptTurn('them', s2);
  }
  assert.equal(answered.jump(2500).actions[0]?.kind, 'phase_ask');
  answered.live.onModelActivity({ via: 'tool', tool: 'set_phase' });
  answered.live.requestPhase('human', 'check');
  assert.equal(answered.live.probingKind(), null);
  assert.equal(answered.live.phase(), 'human');

  // Leaving ivr drops a due ask; a reply probe goes first and the ask waits.
  const left = harness({ silenceCheckIns: false });
  for (const [s1, s2] of [['Hi.', 'Hello?'], ['Booking.', 'Okay.']]) {
    left.live.onTranscriptTurn('ai', s1);
    left.live.onTranscriptTurn('them', s2);
  }
  left.live.requestPhase('hold', 'model');
  left.live.requestPhase('ivr', 'model');
  assert.equal(left.jump(2500).actions.length, 0, 'due ask dropped when the phase left ivr');

  const busy = harness({ silenceCheckIns: false });
  for (const [s1, s2] of [['Hi.', 'Hello?'], ['Booking.', 'Okay.']]) {
    busy.live.onTranscriptTurn('ai', s1);
    busy.live.onTranscriptTurn('them', s2);
  }
  finishCaller(busy.live, busy.jump);
  const acts = busy.jump(5000).actions;
  assert.deepEqual(acts.map((a) => a.kind), ['reply_owed'], 'one note at a time: the reply probe, not both');
  busy.live.onModelActivity({ via: 'tool', tool: 'ack' });
  const later = busy.jump(2500).actions;
  assert.deepEqual(later.map((a) => a.kind), ['phase_ask'], 'the due ask goes out after the reply probe is answered');

  // An unheard (muted) turn gets one note once the model is idle; it is not a probe with a timeout.
  const unheard = harness({ silenceCheckIns: false });
  unheard.live.onModelActivity({ via: 'transcript' });
  unheard.live.noteUnheardTurn();
  assert.equal(unheard.jump(500).actions.length, 0, 'waits for an idle model');
  const note = unheard.jump(2000).actions;
  assert.deepEqual(note.map((a) => a.kind), ['unheard_turn']);
  assert.equal(note[0].text, UNHEARD_TURN_TEXT);
  assert.equal(unheard.live.probingKind(), null, 'no ack timeout for this note');
  assert.equal(unheard.jump(5000).actions.length, 0, 'sent once');

  // A heard turn before the note goes out makes it stale.
  const stale = harness({ silenceCheckIns: false });
  stale.live.noteUnheardTurn();
  stale.live.onTranscriptTurn('ai', 'Yes, this is Alex.');
  assert.equal(stale.jump(3000).actions.some((a) => a.kind === 'unheard_turn'), false, 'no note about a turn that was heard');

  // At most two notes in a row: a model that keeps muting itself does not loop.
  const stubborn = harness({ silenceCheckIns: false });
  let notes = 0;
  const capped = [];
  for (let i = 0; i < 4; i++) {
    stubborn.live.noteUnheardTurn();
    const step = stubborn.jump(3000);
    notes += step.actions.filter((a) => a.kind === 'unheard_turn').length;
    capped.push(...step.events.filter((e) => e.type === 'note_capped'));
  }
  assert.equal(notes, 2, 'capped at two in a row');
  assert.equal(capped.length, 1, 'the cap is logged once per streak');
  assert.equal(capped[0].kind, 'unheard_turn');
  assert.equal(capped[0].sent, 2);
  stubborn.live.onTranscriptTurn('them', 'Hello?');
  stubborn.live.noteUnheardTurn();
  assert.equal(stubborn.jump(3000).actions.filter((a) => a.kind === 'unheard_turn').length, 1, 'a heard turn resets the cap');

  // The cap counts notes sent, not muted turns: two muted turns before one tick use up one note.
  const burst = harness({ silenceCheckIns: false });
  burst.live.noteUnheardTurn();
  burst.live.noteUnheardTurn();
  assert.equal(burst.jump(3000).actions.filter((a) => a.kind === 'unheard_turn').length, 1, 'one note for the burst');
  burst.live.noteUnheardTurn();
  const second = burst.jump(3000);
  assert.equal(second.actions.filter((a) => a.kind === 'unheard_turn').length, 1, 'a second note is still allowed');
  assert.equal(second.events.some((e) => e.type === 'note_capped'), false);
}

// Connect arms a check-in. ack is not speech and does not move that timer.
{
  const connected = harness();
  connected.live.noteConnect();
  let step = connected.jump(11999);
  assert.equal(step.actions.length, 0);
  step = connected.jump(1);
  assert.equal(step.actions[0].type, 'check_in');

  const masked = harness();
  masked.live.noteConnect();
  masked.live.requestPhase('human', 'model', { rearm: true });
  assert.equal(masked.live.status(), 'gemini_owes');
  masked.live.onModelActivity({ via: 'tool', tool: 'ack' });
  assert.equal(masked.live.status(), 'they_owe', 'ack does not count as having spoken');
  step = masked.jump(11999);
  assert.equal(step.actions.filter((a) => a.type === 'check_in').length, 0);
  step = masked.jump(1);
  assert.equal(step.actions[0].type, 'check_in');

  const held = harness();
  held.live.requestPhase('hold', 'model');
  held.live.noteConnect();
  assert.equal(held.jump(12000).actions.filter((a) => a.type === 'check_in').length, 0);
}

assert.equal(LIVENESS_DEFAULTS.probeAfterMs, 5000);
assert.equal(LIVENESS_DEFAULTS.theirSilenceMs, 12000);
assert.equal(LIVENESS_DEFAULTS.stillThereMaxTries, 2);
assert.equal(LIVENESS_DEFAULTS.pendingAudioMaxMs, 60000);
assert.equal(LIVENESS_DEFAULTS.maxFailuresInWindow, 4);

// 12. Three failures reconnect. The fourth hangs up. A healthy turn resets the streak.
{
  const { live, jump } = harness({
    maxFailuresInWindow: 4,
    failureWindowMs: 60000,
    backoffMs: [0, 500, 1000, 2000, 4000],
    jitter: () => 0,
  });
  assert.equal(live.noteFailure('ws_close').backoffMs, 0);
  assert.equal(live.noteFailure('ws_close').backoffMs, 500);
  const third = live.noteFailure('ws_close');
  assert.equal(third.action, 'reconnect');
  assert.equal(third.failuresInWindow, 3);
  assert.equal(third.backoffMs, 1000);
  const fourth = live.noteFailure('ws_close');
  assert.equal(fourth.action, 'hangup');
  assert.equal(fourth.failuresInWindow, 4);

  const reset = harness({
    maxFailuresInWindow: 4,
    failureWindowMs: 60000,
    backoffMs: [0, 500, 1000, 2000, 4000],
    jitter: () => 0,
  });
  reset.live.noteFailure('ws_close');
  reset.live.noteFailure('ws_close');
  reset.live.noteReady();
  reset.live.onTurnComplete({ spoken: false });
  const again = reset.live.noteFailure('ws_close');
  assert.equal(again.action, 'reconnect');
  assert.equal(again.backoffMs, 0);
  assert.equal(again.failuresInWindow, 1);

  const spread = harness({
    maxFailuresInWindow: 4,
    failureWindowMs: 60000,
    backoffMs: [0],
    jitter: () => 0,
  });
  for (let i = 0; i < 9; i++) {
    const decision = spread.live.noteFailure('probe_timeout');
    assert.equal(decision.action, 'reconnect', `failure ${i + 1} over 10 minutes must not hang up`);
    spread.live.noteReady();
    spread.live.onTurnComplete({ spoken: false });
    spread.jump(70000);
  }
}

// Airline hold call c4876334e6b6. Nine deaf-watchdog fires were hold audio with a live socket.
// Times are ms after connectedAt 2026-12-02T05:07:52.086Z. No phone numbers.
{
  const connected = Date.parse('2026-12-02T05:07:52.086Z');
  const at = (iso) => Date.parse(iso) - connected;
  const holdAt = at('2026-12-02T05:09:39.496Z');
  const speechAt = at('2026-12-02T05:10:16.383Z');
  const endAt = at('2026-12-02T05:11:52.625Z');
  const modelBeats = [
    { t: at('2026-12-02T05:07:58.967Z'), activity: { via: 'tool', tool: 'send_dtmf' } },
    { t: at('2026-12-02T05:08:10.856Z'), activity: { via: 'audio' } },
    { t: at('2026-12-02T05:08:12.621Z'), activity: { via: 'transcript' } },
  ];

  const replay = ({ withholdPhase }) => {
    let t = 0;
    const seen = new Set();
    let phaseSet = false;
    let speechNoted = false;
    const actions = [];
    const live = createLiveness({
      now: () => t,
      jitter: () => 0,
    });
    live.setRuntime({ geminiReady: true });
    while (t <= endAt) {
      const sinceHold = t - holdAt;
      const quiet = sinceHold >= 0 && sinceHold % 18000 >= 10000;
      if (!quiet) live.onCallerEnergy(2000);
      for (const beat of modelBeats) {
        if (!seen.has(beat.t) && beat.t >= t && beat.t < t + 100) {
          seen.add(beat.t);
          live.onModelActivity(beat.activity);
        }
      }
      if (!withholdPhase && !phaseSet && t >= holdAt) {
        live.onModelActivity({ via: 'tool', tool: 'set_phase' });
        live.requestPhase('hold', 'model');
        phaseSet = true;
      }
      if (!speechNoted && t >= speechAt) {
        live.onCallerKind('speech');
        speechNoted = true;
      }
      live.tick();
      const stepActions = live.takeActions();
      live.takeEvents();
      for (const action of stepActions) {
        actions.push({ t, ...action });
        if (action.type === 'probe' && action.kind === 'phase_check') {
          live.onModelActivity({ via: 'tool', tool: 'set_phase' });
          live.requestPhase('hold', 'check');
        } else if (action.type === 'probe') {
          live.onModelActivity({ via: 'tool', tool: 'ack' });
        }
      }
      t += 100;
    }
    return { actions, stats: live.stats() };
  };

  const held = replay({ withholdPhase: false });
  const replyProbes = held.actions.filter((a) => a.kind === 'reply_owed');
  const phaseChecks = held.actions.filter((a) => a.kind === 'phase_check');
  assert.equal(replyProbes.length, 0, 'hold must not probe the airline hold music gaps');
  assert.ok(phaseChecks.length <= 1, 'at most one phase check for the speech announcement');
  assert.equal(held.actions.filter((a) => a.type === 'check_in' || a.type === 'end_politely').length, 0);
  assert.equal(held.actions.filter((a) => a.type === 'probe_timeout').length, 0);
  assert.equal(held.stats.reconnects, 0);

  const open = replay({ withholdPhase: true });
  const owed = open.actions.filter((a) => a.kind === 'reply_owed');
  assert.ok(owed.length >= 1, 'without set_phase, a long quiet gap still probes');
  for (let i = 1; i < owed.length; i++) {
    assert.ok(owed[i].t - owed[i - 1].t >= 20000, 'probes stay at least probeMinGapMs apart');
  }
  assert.equal(open.actions.filter((a) => a.type === 'probe_timeout').length, 0);
  assert.equal(open.stats.reconnects, 0);
}

// silenceCheckIns off: the embedding app owns silence and end of call. Reply-owed probes still run.
{
  const quiet = harness({ silenceCheckIns: false });
  quiet.live.onTurnComplete({ spoken: true });
  let acted = [];
  for (let i = 0; i < 20; i++) acted = acted.concat(quiet.jump(6000).actions);
  assert.equal(acted.some((a) => a.type === 'check_in' || a.type === 'end_politely'), false, 'no check-in, no polite end');

  const owed = harness({ silenceCheckIns: false });
  finishCaller(owed.live, owed.jump);
  const step = owed.jump(6000);
  assert.equal(step.actions.some((a) => a.type === 'probe' && a.kind === 'reply_owed'), true, 'reply-owed probe still runs');
}

// silenceCheckInPhases ['human']: a quiet menu or silent transfer is never checked in on or ended.
{
  const menu = harness({ silenceCheckInPhases: ['human'] });
  menu.live.onTurnComplete({ spoken: true });
  let acted = [];
  for (let i = 0; i < 20; i++) acted = acted.concat(menu.jump(6000).actions);
  assert.equal(acted.some((a) => a.type === 'check_in' || a.type === 'end_politely'), false, 'ivr: no check-in, no polite end');

  const person = harness({ silenceCheckInPhases: ['human'] });
  person.live.requestPhase('human', 'model');
  person.live.takeEvents();
  person.live.onTurnComplete({ spoken: true });
  const step = person.jump(12000);
  assert.equal(step.actions[0]?.type, 'check_in', 'human: checks in');

  // A quiet menu, then a person answers: the quiet time starts at the transfer, not in the menu.
  const transfer = harness({ silenceCheckInPhases: ['human'] });
  transfer.live.onTurnComplete({ spoken: true });
  transfer.jump(30000);
  transfer.live.requestPhase('human', 'model');
  let afterTransfer = transfer.jump(500);
  assert.equal(afterTransfer.actions.some((a) => a.type === 'check_in'), false, 'no instant check-in after a transfer');
  afterTransfer = transfer.jump(11000);
  assert.equal(afterTransfer.actions.some((a) => a.type === 'check_in'), false, 'still inside the quiet time');
  afterTransfer = transfer.jump(1000);
  assert.equal(afterTransfer.actions[0]?.type, 'check_in', 'checks in after a full quiet time in human');

  const typo = harness({ silenceCheckInPhases: ['Human'] });
  assert.equal(typo.live.takeEvents().some((e) => e.type === 'config_warning' && e.unknown.includes('Human')), true, 'unknown phase is reported');

  const held = harness({ silenceCheckInPhases: ['human', 'hold'] });
  held.live.requestPhase('hold', 'model');
  held.live.onTurnComplete({ spoken: true });
  let heldActs = [];
  for (let i = 0; i < 20; i++) heldActs = heldActs.concat(held.jump(6000).actions);
  assert.equal(heldActs.some((a) => a.type === 'check_in'), false, 'hold never checks in, even if listed');
}

// setPaused: the app holds the floor. No nudge or probe timeout while paused; clocks restart on resume.
{
  const away = harness({ silenceCheckInPhases: ['human'] });
  away.live.requestPhase('human', 'model');
  away.live.onTurnComplete({ spoken: true });
  away.jump(6000);
  assert.equal(away.live.setPaused(true), true);
  assert.equal(away.live.setPaused(true), false, 'no change');
  assert.equal(away.live.isPaused(), true);
  let pausedActs = [];
  for (let i = 0; i < 10; i++) pausedActs = pausedActs.concat(away.jump(6000).actions);
  assert.deepEqual(pausedActs, [], 'paused: no check-in, probe or note');
  away.live.setPaused(false);
  assert.ok(away.live.takeEvents().some((e) => e.type === 'liveness_resumed'));
  let resumed = away.jump(11000);
  assert.equal(resumed.actions.some((a) => a.type === 'check_in'), false, 'resume restarts the quiet time');
  resumed = away.jump(1500);
  assert.equal(resumed.actions[0]?.type, 'check_in', 'a full quiet time after resume still checks in');

  // A check-in open when the app takes the floor never times out into a reconnect.
  const open = harness({ silenceCheckInPhases: ['human'] });
  open.live.requestPhase('human', 'model');
  open.live.onTurnComplete({ spoken: true });
  assert.equal(open.jump(12500).actions[0]?.type, 'check_in');
  open.live.setPaused(true);
  let openActs = [];
  for (let i = 0; i < 5; i++) openActs = openActs.concat(open.jump(4000).actions);
  assert.equal(openActs.some((a) => a.type === 'probe_timeout'), false, 'no probe timeout while paused');
  open.live.setPaused(false);
  assert.equal(open.jump(3500).actions.some((a) => a.type === 'probe_timeout'), false, 'nor right after resume');
}

// Tool waits (real call 2026-12-07): the AI says a stall line, then waits ~10 s on a deferred
// tool (the app asks its user). The check-in must not fire the moment the result arrives (it cut
// the model off mid-answer), and the wait must not count as the other side's silence.
{
  const spoken = (h) => {
    h.live.onModelActivity({ via: 'audio' });
    h.live.onTurnComplete({ spoken: true });
  };
  const all = (h, ms, step = 250) => {
    let acts = [];
    for (let i = 0; i < ms / step; i++) acts = acts.concat(h.jump(step).actions);
    return acts;
  };

  // Replay of the call's timing: tool at 0, stall at +2.25 s, result at +10.4 s, answer at +14.3 s.
  const h = harness();
  h.live.requestPhase('human', 'model');
  h.live.setRuntime({ toolPending: true });
  h.jump(2250);
  spoken(h); // "One moment, pulling that up."
  let acts = all(h, 8250);
  assert.equal(acts.some((a) => a.type === 'check_in'), false, 'no check-in while the tool is pending');
  h.live.setRuntime({ toolPending: false });
  acts = all(h, 3750);
  assert.equal(acts.some((a) => a.type === 'check_in'), false, 'no check-in right after the result arrives');
  spoken(h); // the answer
  acts = all(h, 11750);
  assert.equal(acts.some((a) => a.type === 'check_in'), false, 'the quiet time counts from the answer');
  acts = all(h, 500);
  assert.equal(acts.filter((a) => a.type === 'check_in').length, 1, 'a full quiet time after the answer checks in');
  assert.equal(acts.find((a) => a.type === 'check_in').try, 1, 'stall + answer are not counted as check-ins');

  // Stall, two waiting lines and the answer never add up to end_politely.
  const many = harness({ toolWaitNoteMs: 8000 });
  many.live.requestPhase('human', 'model');
  many.live.setRuntime({ toolPending: true });
  many.jump(1000);
  spoken(many);
  for (let i = 0; i < 2; i++) {
    const notes = all(many, 10000).filter((a) => a.kind === 'tool_wait');
    assert.equal(notes.length, 1);
    spoken(many);
  }
  many.live.setRuntime({ toolPending: false });
  many.jump(1500);
  spoken(many);
  acts = all(many, 12500);
  assert.equal(acts.some((a) => a.type === 'end_politely'), false, 'tool turns are not check-ins');
  assert.equal(acts.find((a) => a.type === 'check_in')?.try, 1);

  // A quick tool (ack, set_phase) does not restart the quiet time.
  const quick = harness();
  quick.live.requestPhase('human', 'model');
  spoken(quick);
  quick.jump(11000);
  quick.live.setRuntime({ toolPending: true });
  quick.live.setRuntime({ toolPending: false });
  assert.equal(all(quick, 1500).filter((a) => a.type === 'check_in').length, 1, 'quick tool: check-in on time');
}

// A check-in never goes out while the model is still speaking.
{
  const busy = harness();
  busy.live.requestPhase('human', 'model');
  busy.live.onTurnComplete({ spoken: true });
  busy.jump(11000);
  busy.live.onModelActivity({ via: 'audio' });
  let step = busy.jump(1500);
  assert.equal(step.actions.some((a) => a.type === 'check_in'), false, 'model busy: no check-in');
  step = busy.jump(600);
  assert.equal(step.actions[0]?.type, 'check_in', 'model idle again: check-in');
}

// Waiting line while a tool is pending: after toolWaitNoteMs of quiet, at most toolWaitNoteMaxTries.
{
  const off = harness();
  off.live.requestPhase('human', 'model');
  off.live.setRuntime({ toolPending: true });
  let acts = [];
  for (let i = 0; i < 40; i++) acts = acts.concat(off.jump(1000).actions);
  assert.equal(acts.length, 0, 'off by default: no note while a tool is pending');

  const w = harness({ toolWaitNoteMs: 8000 });
  w.live.requestPhase('human', 'model');
  w.live.setRuntime({ toolPending: true });
  w.jump(1000);
  w.live.onModelActivity({ via: 'audio' }); // the stall line
  w.live.onTurnComplete({ spoken: true });
  let step = w.jump(7999);
  assert.equal(step.actions.length, 0);
  step = w.jump(1);
  assert.equal(step.actions.length, 1);
  assert.equal(step.actions[0].type, 'probe');
  assert.equal(step.actions[0].kind, 'tool_wait');
  assert.equal(step.actions[0].text, TOOL_WAIT_NOTE_TEXT);
  assert.ok(step.events.some((e) => e.type === 'note_sent' && e.kind === 'tool_wait' && e.try === 1));
  // The other side talks: the quiet count starts over after them.
  w.jump(2000);
  finishCaller(w.live, w.jump);
  step = w.jump(6000);
  assert.equal(step.actions.length, 0, 'caller spoke: quiet count restarted');
  step = w.jump(2000);
  assert.equal(step.actions[0]?.kind, 'tool_wait');
  acts = [];
  for (let i = 0; i < 30; i++) acts = acts.concat(w.jump(1000).actions);
  assert.equal(acts.length, 0, 'at most two waiting lines per pending tool');
  // A new pending tool gets its own lines.
  w.live.setRuntime({ toolPending: false });
  w.live.setRuntime({ toolPending: true });
  step = w.jump(8000);
  assert.equal(step.actions[0]?.kind, 'tool_wait');
  // A menu (ivr) or hold never gets a waiting line: a voice menu would take it as an answer.
  for (const phase of ['ivr', 'hold']) {
    const menu = harness({ toolWaitNoteMs: 8000 });
    if (phase !== 'ivr') menu.live.requestPhase(phase, 'model');
    menu.live.setRuntime({ toolPending: true });
    let menuActs = [];
    for (let i = 0; i < 20; i++) menuActs = menuActs.concat(menu.jump(1000).actions);
    assert.equal(menuActs.some((a) => a.kind === 'tool_wait'), false, `${phase}: no waiting line`);
  }
  // Paused (app holds the floor): no waiting line.
  const p = harness({ toolWaitNoteMs: 8000 });
  p.live.setRuntime({ toolPending: true });
  p.live.setPaused(true);
  assert.equal(p.jump(20000).actions.length, 0, 'paused: no waiting line');
}

// Empty "turn done" (voiceActivity / turnComplete with no words) is not a reply: the debt stays and
// the reply probe still fires. Replay of a call where the AI went quiet while the rep kept talking.
{
  const { live, jump } = harness();
  live.requestPhase('human', 'model');
  live.takeEvents();
  live.takeActions();
  finishCaller(live, jump);
  assert.equal(live.status(), 'gemini_owes');
  live.onModelActivity({ via: 'turn' });
  live.onModelActivity({ via: 'turn' });
  assert.equal(live.takeEvents().some((e) => e.type === 'model_activity'), false, 'empty turn: no model_activity');
  assert.equal(live.status(), 'gemini_owes', 'empty turn keeps the debt');
  let acts = [];
  for (let i = 0; i < 8; i++) acts = acts.concat(jump(1000).actions);
  assert.equal(acts.filter((a) => a.type === 'probe' && a.kind === 'reply_owed').length, 1, 'reply probe fires after empty turns');
  // A spoken reply still clears it.
  const w = harness();
  w.live.requestPhase('human', 'model');
  finishCaller(w.live, w.jump);
  w.live.onModelActivity({ via: 'audio' });
  assert.equal(w.live.status(), 'healthy');
  // ivr: a silent turn is still the model waiting out a menu (unchanged).
  const m = harness();
  finishCaller(m.live, m.jump);
  m.live.onModelActivity({ via: 'turn' });
  assert.equal(m.live.status(), 'healthy', 'ivr: empty turn clears as before');
}

// Hold with no transcripts at all: a voice-length burst arms the phase check (grace from config).
// An empty turn does not cancel it; a click-length burst does not arm it.
{
  const { live, jump } = harness({ holdSpeechGraceMs: 3000 });
  live.requestPhase('hold', 'model');
  live.takeEvents();
  live.onCallerEnergy(2000);
  jump(100);
  live.onCallerEnergy(0);
  jump(5000);
  assert.equal(live.stats().probesSent, 0, 'click-length burst: no check');
  const speak = (l, j, ms) => {
    for (let i = 0; i < ms; i += 100) {
      l.onCallerEnergy(2000);
      j(100);
    }
    l.onCallerEnergy(2000);
    j(800);
  };
  speak(live, jump, 900);
  live.onModelActivity({ via: 'turn' });
  let acts = [];
  for (let i = 0; i < 4; i++) acts = acts.concat(jump(1000).actions);
  assert.equal(acts.filter((a) => a.kind === 'phase_check').length, 1, 'voice burst without transcript arms the hold check');
  // Real model activity after the burst cancels it, as before.
  const w = harness({ holdSpeechGraceMs: 3000 });
  w.live.requestPhase('hold', 'model');
  speak(w.live, w.jump, 900);
  w.live.onModelActivity({ via: 'audio' });
  let wa = [];
  for (let i = 0; i < 5; i++) wa = wa.concat(w.jump(1000).actions);
  assert.equal(wa.some((a) => a.kind === 'phase_check'), false, 'model spoke: no hold check');
}

// Call 2026-12-07 10:31Z: after the member's answer the rep said "hello?" every 1-3 s. Each new burst
// restarted the owed clock, so no probe ever went out. Now more caller speech keeps the debt's start;
// the probe goes out at the next pause once 5 s are owed, never mid-burst.
{
  const { live, jump } = harness();
  live.requestPhase('human', 'model');
  live.takeEvents();
  live.takeActions();
  const burst = (ms) => {
    let acts = [];
    for (let i = 0; i < ms; i += 100) {
      live.onCallerEnergy(2000);
      acts = acts.concat(jump(100).actions);
    }
    return acts;
  };
  let acts = burst(500);
  for (let round = 0; round < 6; round++) {
    acts = acts.concat(jump(1000).actions); // short pause, then more talking
    acts = acts.concat(burst(500));
  }
  const probes = acts.filter((a) => a.type === 'probe' && a.kind === 'reply_owed');
  assert.equal(probes.length, 1, 'a rep talking in short bursts still gets the probe');
  // Never mid-burst: a probe step always comes after the caller went quiet (callerEndQuietMs 800).
}

// The model is handed the turn: a long tool's result (the member's answer) or an app note (hand back).
// To a person it owes a spoken line, so silence gets the reply probe. ivr and hold: nothing.
{
  const w = harness();
  w.live.requestPhase('human', 'model');
  w.live.setRuntime({ toolPending: true });
  w.jump(5000);
  w.live.setRuntime({ toolPending: false });
  assert.equal(w.live.status(), 'gemini_owes', 'answer in after a long wait: the model owes a line');
  let acts = [];
  for (let i = 0; i < 7; i++) acts = acts.concat(w.jump(1000).actions);
  assert.equal(acts.filter((a) => a.type === 'probe' && a.kind === 'reply_owed').length, 1, 'silent after the answer: probe');
  // A quick tool (under 1 s) changes nothing.
  const q = harness();
  q.live.requestPhase('human', 'model');
  q.live.setRuntime({ toolPending: true });
  q.jump(200);
  q.live.setRuntime({ toolPending: false });
  assert.equal(q.live.status(), 'healthy');
  // App note.
  const n = harness();
  n.live.requestPhase('human', 'model');
  n.live.noteAppTurn();
  assert.equal(n.live.status(), 'gemini_owes');
  n.live.onModelActivity({ via: 'audio' });
  assert.equal(n.live.status(), 'healthy', 'the model spoke: paid');
  // Menu and hold never owe a line; paused ignores it.
  for (const phase of ['ivr', 'hold']) {
    const m = harness();
    if (phase !== 'ivr') m.live.requestPhase(phase, 'model');
    m.live.noteAppTurn();
    assert.notEqual(m.live.status(), 'gemini_owes', `${phase}: no debt`);
  }
  const p = harness();
  p.live.requestPhase('human', 'model');
  p.live.setPaused(true);
  p.live.noteAppTurn();
  assert.notEqual(p.live.status(), 'gemini_owes', 'paused: no debt');
}

console.log('All liveness tests passed!');
