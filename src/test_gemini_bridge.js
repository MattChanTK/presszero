import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  attachGeminiBridge,
  buildThinkingConfig,
  classifyNonSpeech,
  computePcm16Rms,
  createGeminiSession,
  formatTranscriptForResume,
  isFarewellText,
  BARGE_IN_MAX_GRACE_MS,
  GREET_KICK_MS,
  GREET_KICK_TEXT,
  FIRST_TURN_BACKSTOP_MS,
  TRANSCRIPT_GAP_TURNS,
  TRANSCRIPT_GAP_RECONNECT_TURNS,
  UNHEARD_CALLER_TEXT,
  BACKSTOP_QUIET_MS,
  FIRST_TURN_KICK_TEXT,
  REPLY_NOW_TEXT,
  GOAWAY_TIMELEFT_MARGIN_MS,
  GOAWAY_TURN_WAIT_MS,
  goAwayWaitMs,
  LIVE_ACTIVITY_DETECTION,
  parseGoAwayTimeLeftMs,
  RECONNECT_APOLOGY_MS,
  reconnectApologyThresholdMs,
} from './gemini_bridge.js';
import { linearToMulawSample } from './audio.js';
import { DEFAULT_GEMINI_LIVE_MODEL } from './config.js';

class MockWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = WebSocket.CONNECTING;
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close(code = 1000, reason = Buffer.alloc(0)) {
    this.readyState = WebSocket.CLOSED;
    this.emit('close', code, reason);
  }

  open() {
    this.readyState = WebSocket.OPEN;
    this.emit('open');
  }

  receive(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }
}

// 1. classifyNonSpeech: silence / noise / punctuation
for (const sample of [
  '',
  '   ',
  null,
  undefined,
  '...',
  '—?!',
  '<noise>',
  '[silence]',
  '(inaudible)',
  '[beep]',
  '[tone]',
  '[ringing]',
  '<noise> ... [silence]',
]) {
  assert.equal(classifyNonSpeech(sample), 'silence', `Expected silence for ${JSON.stringify(sample)}`);
}

// 2. classifyNonSpeech: hold music
for (const sample of [
  '[music]',
  '<hold music>',
  '(background music)',
  '[singing]',
  '[instrumental]',
  '♪♫♬♩',
  '[music] ♪',
]) {
  assert.equal(classifyNonSpeech(sample), 'music', `Expected music for ${JSON.stringify(sample)}`);
}

// 3. classifyNonSpeech: real speech (including mixed tags + speech)
for (const sample of [
  'Hello, how can I help?',
  '<noise> Hello there',
  '[music] Press 1 for billing',
  '1',
]) {
  assert.equal(classifyNonSpeech(sample), null, `Expected speech (null) for ${JSON.stringify(sample)}`);
}

// 4. attachGeminiBridge: VAD setup config + silence filtering + hold-music collapsing
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  let geminiWs = null;
  let updates = 0;
  let finished = false;

  const callRecord = {
    callId: 'test123',
    callSid: 'CA0001',
    goal: 'Check hours',
    context: '',
    callerName: 'Alex',
    transcript: [],
  };

  attachGeminiBridge({
    twilioWs,
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    onUpdate: () => {
      updates++;
    },
    onFinished: () => {
      finished = true;
    },
    createWebSocket: (url) => {
      geminiWs = new MockWebSocket(url);
      return geminiWs;
    },
  });

  assert.ok(geminiWs, 'Expected createWebSocket to be called');
  geminiWs.open();

  assert.equal(geminiWs.sent.length, 1, 'Expected setup message on open');
  const realtime = geminiWs.sent[0].setup?.realtimeInputConfig;
  assert.equal(LIVE_ACTIVITY_DETECTION.activityHandling, 'START_OF_ACTIVITY_INTERRUPTS');
  assert.equal(LIVE_ACTIVITY_DETECTION.disabled, true);
  assert.equal(BARGE_IN_MAX_GRACE_MS, 500);
  assert.equal(GREET_KICK_MS, 2000);
  assert.equal(realtime?.activityHandling, LIVE_ACTIVITY_DETECTION.activityHandling);
  assert.deepEqual(realtime?.automaticActivityDetection, {
    disabled: true,
  });

  // Pure silence / noise / punctuation turns from 'them' must be ignored
  geminiWs.receive({ serverContent: { inputTranscription: { text: '<noise> [silence]' } } });
  geminiWs.receive({ serverContent: { turnComplete: true } });
  geminiWs.receive({ serverContent: { inputTranscription: { text: '...' } } });
  geminiWs.receive({ serverContent: { turnComplete: true } });
  assert.equal(callRecord.transcript.length, 0);
  assert.equal(updates, 0);

  // Consecutive hold-music turns collapse into one entry with count=2
  geminiWs.receive({ serverContent: { inputTranscription: { text: '[hold music]' } } });
  geminiWs.receive({ serverContent: { turnComplete: true } });
  geminiWs.receive({ serverContent: { inputTranscription: { text: '♪' } } });
  geminiWs.receive({ serverContent: { turnComplete: true } });
  assert.equal(callRecord.transcript.length, 1);
  assert.equal(callRecord.transcript[0].type, 'hold_music');
  assert.equal(callRecord.transcript[0].text, '(Hold music)');
  assert.equal(callRecord.transcript[0].count, 2);
  // Two music turns plus the engine's own move to hold (APP-006).
  assert.equal(callRecord.phase, 'hold');
  assert.equal(updates, 3);

  // Real speech from 'them' is logged
  geminiWs.receive({ serverContent: { inputTranscription: { text: 'Thanks for holding.' } } });
  geminiWs.receive({ serverContent: { turnComplete: true } });
  assert.equal(callRecord.transcript.length, 2);
  assert.deepEqual(
    { speaker: callRecord.transcript[1].speaker, text: callRecord.transcript[1].text },
    { speaker: 'them', text: 'Thanks for holding.' }
  );
  assert.equal(updates, 4);

  twilioWs.emit('close');
  assert.equal(finished, true);
}

// 5. Pre-connect + pre-ready audio buffering + 100ms batching + realtimeInput.audio + speak-first + thinkingBudget
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  let geminiWs = null;
  const callRecord = {
    callId: 'pre123',
    callSid: 'CA0002',
    goal: 'Ask about dinner',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 0,
    createWebSocket: (url) => {
      geminiWs = new MockWebSocket(url);
      return geminiWs;
    },
  });

  // Gemini opens and completes setup BEFORE Twilio even attaches
  geminiWs.open();
  assert.equal(geminiWs.sent[0].setup?.generationConfig?.thinkingConfig, undefined);

  // Attach Twilio; send 2 frames before setupComplete, then setupComplete, then 5 frames for 100ms batch
  session.attachTwilio(twilioWs);
  const frameB64 = Buffer.alloc(160, linearToMulawSample(100)).toString('base64');

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ1', callSid: 'CA0002' } });
  twilioWs.receive({ event: 'media', media: { payload: frameB64 } });
  twilioWs.receive({ event: 'media', media: { payload: frameB64 } });

  // Not ready yet: no realtimeInput or clientContent sent
  assert.equal(geminiWs.sent.length, 1);

  geminiWs.receive({ setupComplete: {} });

  // Expect: 1 flushed pending audio batch (2 frames = 1280 bytes) + 1 speak-first clientContent
  const audioMsgs = geminiWs.sent.filter((m) => m.realtimeInput?.audio);
  assert.equal(audioMsgs.length, 1);
  assert.equal(audioMsgs[0].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.equal(Buffer.from(audioMsgs[0].realtimeInput.audio.data, 'base64').length, 1280);
  assert.equal(geminiWs.sent.filter((m) => m.mediaChunks).length, 0);

  const clientMsgs = geminiWs.sent.filter((m) => m.clientContent);
  assert.equal(clientMsgs.length, 1);
  assert.equal(clientMsgs[0].clientContent.turnComplete, true);

  // Send 5 x 20ms frames -> batched into 1 x 100ms (3200 bytes) realtimeInput.audio
  for (let i = 0; i < 4; i++) {
    twilioWs.receive({ event: 'media', media: { payload: frameB64 } });
  }
  assert.equal(geminiWs.sent.filter((m) => m.realtimeInput?.audio).length, 1);
  twilioWs.receive({ event: 'media', media: { payload: frameB64 } });

  const allAudio = geminiWs.sent.filter((m) => m.realtimeInput?.audio);
  assert.equal(allAudio.length, 2);
  assert.equal(Buffer.from(allAudio[1].realtimeInput.audio.data, 'base64').length, 3200);
  assert.equal(callRecord.stats.mediaFramesIn, 7);
  assert.equal(callRecord.stats.audioBatchesSent, 2);

  twilioWs.emit('close');
}

// 6. Helper unit tests: formatTranscriptForResume, isFarewellText, computePcm16Rms
{
  const formatted = formatTranscriptForResume([
    { speaker: 'ai', text: 'Hi' },
    { type: 'hold_music', text: '(Hold music)' },
    { speaker: 'them', text: 'Hello' },
  ]);
  assert.equal(formatted, '- AI: Hi\n- (Hold music)\n- Them: Hello');
  assert.equal(formatTranscriptForResume([]), '');

  assert.equal(isFarewellText('Thank you, goodbye.'), true);
  assert.equal(isFarewellText('Talk later!'), true);
  assert.equal(isFarewellText('Should I say goodbye?'), false);
  assert.equal(isFarewellText('What do you want for dinner?'), false);

  assert.equal(computePcm16Rms(Buffer.alloc(0)), 0);
  const loud = Buffer.alloc(4);
  loud.writeInt16LE(4000, 0);
  loud.writeInt16LE(-4000, 2);
  assert.equal(computePcm16Rms(loud), 4000);
  assert.equal(RECONNECT_APOLOGY_MS, 4000);
  // fb256ec84b08 gaps were 2900 and 3056. Threshold must sit above that p95.
  assert.equal(reconnectApologyThresholdMs(4000, null), 4000);
  assert.equal(reconnectApologyThresholdMs(4000, 0), 4000);
  assert.equal(reconnectApologyThresholdMs(4000, 3056), 4056);
  assert.equal(reconnectApologyThresholdMs(4000, 5000), 6000);
  assert.equal(reconnectApologyThresholdMs(7000, 3056), 7000);
}

// 7. 1007 close -> logs gemini_ws_close, discards resumptionHandle, opens fresh transcript-seeded session, continuation prompt (not speak-first)
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  const callRecord = {
    callId: 'err1007',
    callSid: 'CA1007',
    goal: 'Ask about dinner',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 0,
    deafWatchdogMs: 0,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ1007', callSid: 'CA1007' } });

  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-poisoned' } });
  ws1.receive({ serverContent: { inputTranscription: { text: 'Pizza please' }, turnComplete: true } });

  // Simulate 1007 drop
  ws1.close(1007, Buffer.from('CONTENT_TYPE_AUDIO'));

  assert.equal(sockets.length, 2);
  const closeEv = callRecord.events.find((e) => e.type === 'gemini_ws_close');
  assert.ok(closeEv);
  assert.equal(closeEv.code, 1007);
  assert.equal(closeEv.recovery, 'fresh');
  assert.ok(
    callRecord.errors.some((e) => e.source === 'gemini' && e.message.includes('1007')),
    'Abnormal Gemini close is recorded on the call'
  );

  const ws2 = sockets[1];
  ws2.open();
  assert.deepEqual(ws2.sent[0].setup.sessionResumption, {});
  const sysText = ws2.sent[0].setup.systemInstruction.parts[0].text;
  assert.match(sysText, /## Conversation So Far/);
  assert.match(sysText, /Current phase: ivr/);
  assert.match(sysText, /- Them: Pizza please/);
  assert.match(sysText, /Do not mention a drop or apologize/);
  assert.doesNotMatch(sysText, /Sorry, I think we got cut off for a second/);

  const greet = ws1.sent.filter((m) => m.clientContent);
  assert.equal(greet.length, 1);
  assert.match(greet[0].clientContent.turns[0].parts[0].text, /Greet the other person now/);

  assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0);
  ws2.receive({ setupComplete: {} });
  // Idle drop: replay buffered audio, do not force the model to speak.
  assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0);
  assert.ok(callRecord.events.some((e) => e.type === 'reconnect' && e.cause === 'ws_close' && e.mode === 'fresh'));

  twilioWs.emit('close');
}

// 8. goAway closes the old socket before opening the new one. No overlapping resume (that 1008s).
//    Caller audio during the gap is replayed. An idle handover does not wake. A handle that
//    arrives while a turn is still open is the one used. A deadline with no turnComplete wakes
//    only if audio was already playing.
{
  assert.equal(parseGoAwayTimeLeftMs('300s'), 300000);
  assert.equal(parseGoAwayTimeLeftMs('30.5s'), 30500);
  assert.equal(parseGoAwayTimeLeftMs({ seconds: '300', nanos: 0 }), 300000);
  assert.equal(parseGoAwayTimeLeftMs('soon'), null);
  assert.equal(GOAWAY_TURN_WAIT_MS, 8000);
  assert.equal(GOAWAY_TIMELEFT_MARGIN_MS, 15000);
  assert.equal(goAwayWaitMs('300s', { turnOpen: false }), 0);
  assert.equal(goAwayWaitMs('300s', { turnOpen: true }), 8000);
  assert.equal(goAwayWaitMs('10s', { turnOpen: true }), 0);
  assert.equal(goAwayWaitMs('20s', { turnOpen: true }), 5000);
  assert.equal(goAwayWaitMs(null, { turnOpen: true }), 8000);

  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const frame = Buffer.alloc(160, linearToMulawSample(400)).toString('base64');

  const startSession = (callId, extra = {}) => {
    const twilioWs = new MockWebSocket('wss://twilio.test/stream');
    twilioWs.readyState = WebSocket.OPEN;
    const sockets = [];
    const callRecord = {
      callId,
      callSid: 'CA_GA',
      goal: 'Test goAway',
      context: '',
      callerName: 'Alex',
      transcript: [],
      events: [],
      errors: [],
    };
    createGeminiSession({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      deafWatchdogMs: 0,
      createWebSocket: () => {
        if (sockets.length >= 1) {
          assert.equal(
            sockets[0].readyState,
            WebSocket.CLOSED,
            'old socket must already be closed before the new one is created'
          );
        }
        const ws = new MockWebSocket('wss://gemini.test');
        sockets.push(ws);
        return ws;
      },
      ...extra,
    }).attachTwilio(twilioWs);
    twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_GA', callSid: 'CA_GA' } });
    const ws1 = sockets[0];
    ws1.open();
    ws1.receive({ setupComplete: {} });
    return { twilioWs, sockets, callRecord, ws1 };
  };

  const noOverlapFailure = (callRecord) => {
    assert.equal(callRecord.errors.length, 0);
    assert.equal(
      callRecord.events.filter((e) => e.type === 'gemini_ws_close' || e.recovery === 'standby_aborted' || e.code === 1008)
        .length,
      0
    );
    assert.equal(callRecord.stats?.reconnects || 0, 0);
  };

  // Idle goAway: switch at once, replay audio that arrived while the new socket was not ready, no wake.
  {
    const { twilioWs, sockets, callRecord, ws1 } = startSession('goaway-idle');
    ws1.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-healthy' } });
    ws1.receive({ goAway: { timeLeft: '300s' } });
    assert.equal(ws1.readyState, WebSocket.CLOSED);
    assert.equal(sockets.length, 2);
    for (let i = 0; i < 5; i++) twilioWs.receive({ event: 'media', media: { payload: frame } });
    const ws2 = sockets[1];
    assert.equal(ws2.readyState, WebSocket.CONNECTING);
    ws2.open();
    assert.deepEqual(ws2.sent[0].setup.sessionResumption, { handle: 'handle-healthy' });
    ws2.receive({ setupComplete: {} });
    const replayBytes = ws2.sent
      .filter((m) => m.realtimeInput?.audio)
      .reduce((sum, msg) => sum + Buffer.from(msg.realtimeInput.audio.data, 'base64').length, 0);
    assert.equal(replayBytes, 5 * 640);
    assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0, 'idle goAway does not wake');
    noOverlapFailure(callRecord);
    twilioWs.emit('close');
  }

  // Mid-turn: wait for turnComplete. A newer handle wins. Completed turn does not wake.
  {
    const { twilioWs, sockets, callRecord, ws1 } = startSession('goaway-turn');
    ws1.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-old' } });
    ws1.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
        },
      },
    });
    ws1.receive({ goAway: { timeLeft: '300s' } });
    assert.equal(sockets.length, 1, 'open turn waits; the new socket is not opened yet');
    assert.equal(ws1.readyState, WebSocket.OPEN);
    ws1.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-new' } });
    ws1.receive({ serverContent: { turnComplete: true } });
    assert.equal(ws1.readyState, WebSocket.CLOSED);
    const ws2 = sockets[1];
    ws2.open();
    assert.deepEqual(ws2.sent[0].setup.sessionResumption, { handle: 'handle-new' });
    ws2.receive({ setupComplete: {} });
    assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0);
    noOverlapFailure(callRecord);
    twilioWs.emit('close');
  }

  // Deadline with no turnComplete: still close-then-open, and the cut-off line gets one wake.
  {
    const { twilioWs, sockets, callRecord, ws1 } = startSession('goaway-deadline', { goAwayTurnWaitMs: 40 });
    ws1.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-mid' } });
    ws1.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
        },
      },
    });
    ws1.receive({ goAway: { timeLeft: '300s' } });
    assert.equal(sockets.length, 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(ws1.readyState, WebSocket.CLOSED);
    assert.equal(sockets.length, 2);
    const ws2 = sockets[1];
    ws2.open();
    ws2.receive({ setupComplete: {} });
    const wake = ws2.sent.find((m) => m.clientContent);
    assert.ok(wake);
    assert.match(wake.clientContent.turns[0].parts[0].text, /cut off mid-sentence/);
    noOverlapFailure(callRecord);
    twilioWs.emit('close');
  }
}

// 9. Continuous loud audio is not a freeze. A finished caller turn with no model activity gets one hidden probe. ack clears it.
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  const callRecord = {
    callId: 'probe1',
    callSid: 'CA_PROBE',
    goal: 'Test probe',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    probeAfterMs: 40,
    probeAckMs: 400,
    probeMinGapMs: 0,
    callerEndQuietMs: 30,
    modelBusyWindowMs: 10,
    speechRmsThreshold: 350,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_PROBE', callSid: 'CA_PROBE' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });

  const silentB64 = Buffer.alloc(160, linearToMulawSample(0)).toString('base64');
  const loudB64 = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  twilioWs.receive({ event: 'media', media: { payload: silentB64 } });
  const loudUntil = Date.now() + 80;
  while (Date.now() < loudUntil) {
    twilioWs.receive({ event: 'media', media: { payload: loudB64 } });
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(sockets.length, 1, 'Loud audio with no quiet gap must not reconnect');
  assert.equal(
    ws1.sent.filter((m) => m.clientContent).length,
    0,
    'Loud audio must not send a probe'
  );

  await new Promise((r) => setTimeout(r, 100));
  const probes = ws1.sent.filter((m) => m.clientContent);
  assert.equal(probes.length, 1, 'Finished caller turn sends one hidden probe');
  assert.equal(probes[0].clientContent.turnComplete, true);
  assert.match(probes[0].clientContent.turns[0].parts[0].text, /Call the `ack` tool now/);
  assert.equal(sockets.length, 1);
  assert.ok(callRecord.events.some((e) => e.type === 'probe_sent' && e.kind === 'reply_owed'));

  ws1.receive({
    toolCall: { functionCalls: [{ id: 'ack1', name: 'ack', args: {} }] },
  });
  const ackResp = ws1.sent.find((m) => m.toolResponse);
  assert.equal(ackResp.toolResponse.functionResponses[0].name, 'ack');
  assert.equal(ackResp.toolResponse.functionResponses[0].scheduling, 'SILENT');
  assert.equal(sockets.length, 1, 'ack is model activity and must not reconnect');
  assert.ok(callRecord.events.some((e) => e.type === 'model_activity' && e.tool === 'ack' && e.during === 'probing'));
  assert.equal(callRecord.transcript.some((t) => /liveness check/.test(t.text)), false);

  twilioWs.emit('close');
}

// 10. toolCall audio gate + goodbye hangup waits for a Twilio playback mark (end_call + farewell fallback)
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'bye1',
    callSid: 'CA_BYE',
    goal: 'Test goodbye',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 5000,
    deafWatchdogMs: 0,
    goodbyeHangupDelayMs: 40,
    hangupAudioIdleMs: 0,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_BYE', callSid: 'CA_BYE' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });

  // toolCall sends toolResponse cleanly
  ws1.receive({
    toolCall: {
      functionCalls: [{ id: 'f1', name: 'set_speaker_name', args: { name: 'Sam' } }],
    },
  });
  const toolResp = ws1.sent.find((m) => m.toolResponse);
  assert.ok(toolResp);
  assert.equal(toolResp.toolResponse.functionResponses[0].name, 'set_speaker_name');

  // end_call does not mark until the post-tool turn finishes. User speech cancels.
  ws1.receive({
    toolCall: {
      functionCalls: [{ id: 'f2', name: 'end_call', args: { reason: 'done', summary: 'All set' } }],
    },
  });
  assert.equal(
    twilioWs.sent.filter((m) => m.event === 'mark').length,
    0,
    'end_call must not mark an empty queue'
  );
  ws1.receive({ serverContent: { inputTranscription: { text: 'Wait, not yet' } } });
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_BYE', mark: { name: 'pz-hangup-1' } });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hangups, 0, 'Expected end_call hangup to be cancelled by user speech');
  assert.ok(callRecord.events.some((e) => e.type === 'hangup_cancelled'));

  // AI farewell without end_call. A DTMF clear echoes the outstanding mark; that echo must not hang up.
  ws1.receive({ serverContent: { outputTranscription: { text: 'Okay, goodbye.' }, turnComplete: true } });
  const farewellMark = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.ok(farewellMark);
  ws1.receive({
    toolCall: {
      functionCalls: [{ id: 'f3', name: 'send_dtmf', args: { digits: '1' } }],
    },
  });
  const afterClear = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.notEqual(afterClear.mark.name, farewellMark.mark.name);
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_BYE', mark: { name: farewellMark.mark.name } });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hangups, 0, 'Mark echoed for a cleared buffer must not hang up');
  ws1.receive({ serverContent: { inputTranscription: { text: 'Hold on' } } });
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_BYE', mark: { name: afterClear.mark.name } });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hangups, 0, 'Expected farewell fallback hangup to be cancelled by user speech');

  // AI farewell with no interruption hangs up only after Twilio echoes the playback mark, plus pad.
  ws1.receive({ serverContent: { outputTranscription: { text: 'Talk later!' }, turnComplete: true } });
  const played = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.equal(hangups, 0, 'Farewell must not hang up before the playback mark');
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_BYE', mark: { name: played.mark.name } });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hangups, 1, 'Expected farewell fallback to hang up after playback');
  assert.ok(callRecord.events.some((e) => e.type === 'hangup_playback_done' && e.mark === played.mark.name));

  twilioWs.emit('close');
}

const FAREWELL = 'I understand. Thank you for your time. Goodbye.';

// 11. 1007 with a partial AI turn: flush before resume context, ignore a later turnComplete, wake the fresh session
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  const callRecord = {
    callId: 'partial1007',
    callSid: 'CA_PART',
    goal: 'Get a quote',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 5000,
    deafWatchdogMs: 0,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_PART', callSid: 'CA_PART' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ serverContent: { outputTranscription: { text: 'The premium is fifty' } } });
  assert.equal(callRecord.transcript.length, 0);

  ws1.close(1007, Buffer.from('CONTENT_TYPE_AUDIO'));
  assert.equal(callRecord.transcript.length, 1);
  assert.equal(callRecord.transcript[0].text, 'The premium is fifty');
  assert.equal(callRecord.transcript[0].speaker, 'ai');

  // Same text arriving with turnComplete after the drop must not duplicate the turn.
  ws1.receive({
    serverContent: { outputTranscription: { text: 'The premium is fifty' }, turnComplete: true },
  });
  assert.equal(callRecord.transcript.length, 1);

  assert.equal(sockets.length, 2);
  const ws2 = sockets[1];
  ws2.open();
  const sysText = ws2.sent[0].setup.systemInstruction.parts[0].text;
  assert.match(sysText, /AI: The premium is fifty/);
  assert.match(sysText, /Current phase: ivr/);
  assert.doesNotMatch(sysText, /Sorry, I think we got cut off for a second/);

  const frameB64 = Buffer.alloc(160, linearToMulawSample(100)).toString('base64');
  twilioWs.receive({ event: 'media', media: { payload: frameB64 } });
  assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0);
  ws2.receive({ setupComplete: {} });
  const kinds = ws2.sent.map((m) =>
    m.realtimeInput?.audio ? 'audio' : m.clientContent ? 'wake' : m.setup ? 'setup' : 'other'
  );
  assert.deepEqual(kinds, ['setup', 'audio'], 'transcript-only partial is not a mid-sentence wake');

  twilioWs.emit('close');
}

// 12. Partial farewell on drop hangs up and does not reconnect. Already-closed call does not schedule hangup.
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'bye-partial',
    callSid: 'CA_BYE_PART',
    goal: 'End politely',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 5000,
    deafWatchdogMs: 0,
    goodbyeHangupDelayMs: 40,
    hangupAudioIdleMs: 0,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_BYE_PART', callSid: 'CA_BYE_PART' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ serverContent: { outputTranscription: { text: FAREWELL } } });
  ws1.close(1007, Buffer.from('CONTENT_TYPE_AUDIO'));

  assert.equal(sockets.length, 1, 'Farewell partial must not open a fresh session');
  assert.equal(callRecord.transcript.length, 1);
  assert.equal(callRecord.transcript[0].text, FAREWELL);
  assert.equal(callRecord.endReason, 'ai_goodbye');
  const closeEv = callRecord.events.find((e) => e.type === 'gemini_ws_close');
  assert.equal(closeEv.recovery, 'none');
  assert.ok(callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'));
  assert.equal(hangups, 0);

  ws1.receive({
    serverContent: { outputTranscription: { text: FAREWELL }, turnComplete: true },
  });
  assert.equal(callRecord.transcript.length, 1);

  const played = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.ok(played, 'Farewell hangup waits for a playback mark');
  assert.equal(hangups, 0);
  twilioWs.receive({
    event: 'mark',
    streamSid: 'MZ_BYE_PART',
    mark: { name: played.mark.name },
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hangups, 1, 'Farewell on drop must hang up after playback');

  twilioWs.emit('close');
}

{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'bye-closed',
    callSid: 'CA_BYE_CLOSED',
    goal: 'End politely',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 5000,
    deafWatchdogMs: 0,
    goodbyeHangupDelayMs: 0,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_BYE_CLOSED', callSid: 'CA_BYE_CLOSED' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ serverContent: { outputTranscription: { text: FAREWELL } } });
  twilioWs.emit('close');

  assert.equal(hangups, 0, 'Closed call must not schedule a farewell hangup');
  assert.equal(callRecord.transcript.length, 1);
  assert.equal(callRecord.transcript[0].text, FAREWELL);
  assert.ok(!callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'));
}

// 13. Probe timeout flushes a partial turn into the fresh prompt, and a farewell partial hangs up instead
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  const callRecord = {
    callId: 'deaf-partial',
    callSid: 'CA_DEAF_PART',
    goal: 'Get a quote',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    probeAfterMs: 30,
    probeAckMs: 30,
    probeMinGapMs: 0,
    callerEndQuietMs: 20,
    modelBusyWindowMs: 10,
    speechRmsThreshold: 350,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_DEAF_PART', callSid: 'CA_DEAF_PART' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ serverContent: { outputTranscription: { text: 'Still working on the quote' } } });
  await new Promise((r) => setTimeout(r, 15));

  const loudB64 = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  twilioWs.receive({ event: 'media', media: { payload: loudB64 } });
  await new Promise((r) => setTimeout(r, 160));

  assert.equal(sockets.length, 2);
  assert.equal(callRecord.transcript.length, 1);
  assert.equal(callRecord.transcript[0].text, 'Still working on the quote');
  const ws2 = sockets[1];
  ws2.open();
  assert.match(ws2.sent[0].setup.systemInstruction.parts[0].text, /AI: Still working on the quote/);
  ws2.receive({ setupComplete: {} });
  assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0, 'probe reconnect stays silent without audio already played');

  ws1.receive({
    serverContent: { outputTranscription: { text: 'Still working on the quote' }, turnComplete: true },
  });
  assert.equal(callRecord.transcript.length, 1);

  twilioWs.emit('close');
}

{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'deaf-bye',
    callSid: 'CA_DEAF_BYE',
    goal: 'End politely',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    probeAfterMs: 30,
    probeAckMs: 30,
    probeMinGapMs: 0,
    callerEndQuietMs: 20,
    modelBusyWindowMs: 10,
    speechRmsThreshold: 350,
    goodbyeHangupDelayMs: 0,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_DEAF_BYE', callSid: 'CA_DEAF_BYE' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ serverContent: { outputTranscription: { text: FAREWELL } } });
  await new Promise((r) => setTimeout(r, 15));

  const loudB64 = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  twilioWs.receive({ event: 'media', media: { payload: loudB64 } });
  await new Promise((r) => setTimeout(r, 160));

  assert.equal(sockets.length, 1, 'Farewell on probe timeout must not open a fresh session');
  assert.equal(callRecord.transcript.length, 1);
  assert.equal(callRecord.transcript[0].text, FAREWELL);
  assert.equal(hangups, 1);
  assert.ok(callRecord.events.some((e) => e.type === 'probe_timeout'));
  assert.ok(callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'));

  ws1.receive({
    serverContent: { outputTranscription: { text: FAREWELL }, turnComplete: true },
  });
  assert.equal(callRecord.transcript.length, 1);

  twilioWs.emit('close');
}

// 14. Nine 1011 drops exhaust reconnects and hang up Twilio once
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  let hangups = 0;
  let finished = 0;
  const callRecord = {
    callId: 'unrec1011',
    callSid: 'CA_UNREC',
    goal: 'Stay on the line',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 5000,
    deafWatchdogMs: 0,
    backoffMs: [0, 0, 0, 0],
    jitter: () => 0,
    maxFailuresInWindow: 4,
    failureWindowMs: 60000,
    onHangupRequested: () => {
      hangups++;
    },
    onFinished: () => {
      finished++;
    },
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_UNREC', callSid: 'CA_UNREC' } });

  for (let i = 0; i < 4; i++) {
    const ws = sockets[i];
    ws.open();
    ws.close(1011, Buffer.from('unavailable'));
    if (i < 3) assert.equal(hangups, 0, `Hangup too early on close ${i + 1}`);
  }

  assert.equal(sockets.length, 4);
  assert.equal(hangups, 1);
  assert.equal(finished, 1);
  assert.equal(callRecord.endReason, 'gemini_unrecoverable');
  const bridgeHangups = callRecord.events.filter((e) => e.type === 'bridge_hangup');
  assert.equal(bridgeHangups.length, 1);
  assert.equal(bridgeHangups[0].reason, 'gemini_unrecoverable');
  const lastClose = callRecord.events.filter((e) => e.type === 'gemini_ws_close').at(-1);
  assert.equal(lastClose.recovery, 'none');
  assert.equal(lastClose.code, 1011);
}

// 15. Probe timeouts hang up Twilio once the reconnect cap is exhausted
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;

  const sockets = [];
  let hangups = 0;
  let finished = 0;
  const callRecord = {
    callId: 'unrec-deaf',
    callSid: 'CA_UNREC_DEAF',
    goal: 'Stay on the line',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    probeAfterMs: 25,
    probeAckMs: 25,
    probeMinGapMs: 0,
    callerEndQuietMs: 15,
    modelBusyWindowMs: 5,
    backoffMs: [0, 0, 0, 0],
    jitter: () => 0,
    speechRmsThreshold: 350,
    onHangupRequested: () => {
      hangups++;
    },
    onFinished: () => {
      finished++;
    },
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_UNREC_DEAF', callSid: 'CA_UNREC_DEAF' } });
  const loudB64 = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');

  for (let i = 0; i < 4; i++) {
    const ws = sockets[i];
    ws.open();
    ws.receive({ setupComplete: {} });
    await new Promise((r) => setTimeout(r, 10));
    twilioWs.receive({ event: 'media', media: { payload: loudB64 } });
    await new Promise((r) => setTimeout(r, 140));
    if (i < 3) {
      assert.equal(sockets.length, i + 2, `Expected a fresh socket after probe timeout ${i + 1}`);
      assert.equal(hangups, 0);
    }
  }

  assert.equal(sockets.length, 4);
  assert.equal(hangups, 1);
  assert.equal(finished, 1);
  assert.equal(callRecord.endReason, 'gemini_unrecoverable');
  assert.equal(callRecord.events.filter((e) => e.type === 'bridge_hangup').length, 1);
  assert.equal(callRecord.events.filter((e) => e.type === 'probe_timeout').length, 4);
}

// 16. A finished turn reconnects silently. Audio already played, with no turnComplete, gets one mid-sentence wake.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const botAudio = {
    serverContent: {
      outputTranscription: { text: 'The premium is fifty.' },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
      turnComplete: true,
    },
  };

  const run = async ({ reconnectApologyMs, waitMs, p95 = null }) => {
    const twilioWs = new MockWebSocket('wss://twilio.test/stream');
    twilioWs.readyState = WebSocket.OPEN;
    const sockets = [];
    const callRecord = {
      callId: `apology-${waitMs}`,
      callSid: 'CA_APOL',
      goal: 'Get a quote',
      context: '',
      callerName: 'Alex',
      transcript: [],
      events: [],
      errors: [],
    };
    createGeminiSession({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      deafWatchdogMs: 0,
      reconnectApologyMs,
      createWebSocket: () => {
        const ws = new MockWebSocket('wss://gemini.test');
        sockets.push(ws);
        return ws;
      },
    }).attachTwilio(twilioWs);

    twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_APOL', callSid: 'CA_APOL' } });
    const ws1 = sockets[0];
    ws1.open();
    ws1.receive({ setupComplete: {} });
    ws1.receive(botAudio);
    assert.equal(callRecord.transcript.length, 0, 'AI row waits for its 20 ms of audio to play');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(callRecord.transcript.length, 1);
    const heard = twilioWs.sent.filter((m) => m.event === 'media');
    assert.equal(heard.length, 1, 'Bot audio must reach Twilio to start the gap clock');

    ws1.close(1007, Buffer.from('CONTENT_TYPE_AUDIO'));
    const ws2 = sockets[1];
    ws2.open();
    if (p95 != null) callRecord.stats.turnLatency.p95 = p95;
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    ws2.receive({ setupComplete: {} });
    const wake = ws2.sent.find((m) => m.clientContent);
    twilioWs.emit('close');
    return wake;
  };

  const finished = await run({ reconnectApologyMs: RECONNECT_APOLOGY_MS, waitMs: 50 });
  assert.equal(finished, undefined, 'a turn that already reached turnComplete does not wake');

  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = {
    callId: 'mid-sentence',
    callSid: 'CA_MID',
    goal: 'Get a quote',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_MID', callSid: 'CA_MID' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
    },
  });
  assert.equal(twilioWs.sent.filter((m) => m.event === 'media').length, 1);
  ws1.close(1011, Buffer.from('unavailable'));
  const ws2 = sockets[1];
  ws2.open();
  ws2.receive({ setupComplete: {} });
  const wake = ws2.sent.find((m) => m.clientContent);
  assert.ok(wake);
  assert.match(wake.clientContent.turns[0].parts[0].text, /cut off mid-sentence/);
  assert.doesNotMatch(wake.clientContent.turns[0].parts[0].text, /Sorry, I think we got cut off for a second/);
  twilioWs.emit('close');
}

// 17. turn_latency: last input transcription, activityEnd wins, one event per bot turn, p50/p95
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const audioMsg = {
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
    },
  };

  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = {
    callId: 'latency1',
    callSid: 'CA_LAT',
    goal: 'Time the reply',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    deafWatchdogMs: 0,
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_LAT', callSid: 'CA_LAT' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });

  ws.receive(audioMsg);
  assert.equal(callRecord.events.filter((e) => e.type === 'turn_latency').length, 0);

  ws.receive({ serverContent: { inputTranscription: { text: 'hello' } } });
  await new Promise((r) => setTimeout(r, 30));
  ws.receive(audioMsg);
  ws.receive(audioMsg);
  const first = callRecord.events.filter((e) => e.type === 'turn_latency');
  assert.equal(first.length, 1);
  assert.ok(first[0].gapMs >= 20, `gapMs ${first[0].gapMs} should cover the wait`);
  assert.equal(Date.parse(first[0].botFirstAudioAt) - Date.parse(first[0].callerEndAt), first[0].gapMs);

  ws.receive({ serverContent: { inputTranscription: { text: 'again' } } });
  await new Promise((r) => setTimeout(r, 80));
  ws.receive(audioMsg);
  const two = callRecord.events.filter((e) => e.type === 'turn_latency');
  assert.equal(two.length, 2);
  const gaps = two.map((e) => e.gapMs).sort((a, b) => a - b);
  assert.equal(callRecord.stats.turnLatency.count, 2);
  assert.equal(callRecord.stats.turnLatency.p50, gaps[0]);
  assert.equal(callRecord.stats.turnLatency.p95, gaps[1]);
  assert.ok(two[1].gapMs > two[0].gapMs);

  ws.receive({ serverContent: { inputTranscription: { text: 'start' } } });
  await new Promise((r) => setTimeout(r, 15));
  ws.receive({ serverContent: { activityEnd: {} } });
  const endAt = Date.now();
  await new Promise((r) => setTimeout(r, 40));
  ws.receive({ serverContent: { inputTranscription: { text: ' late fragment' } } });
  const lateAt = Date.now();
  ws.receive(audioMsg);
  const third = callRecord.events.filter((e) => e.type === 'turn_latency').at(-1);
  const callerEnd = Date.parse(third.callerEndAt);
  assert.ok(Math.abs(callerEnd - endAt) < 25, `callerEnd ${third.callerEndAt} should be the activityEnd`);
  assert.ok(Math.abs(callerEnd - endAt) < Math.abs(callerEnd - lateAt));
  assert.equal(callRecord.stats.turnLatency.count, 3);
  const sorted = callRecord.events
    .filter((e) => e.type === 'turn_latency')
    .map((e) => e.gapMs)
    .sort((a, b) => a - b);
  assert.equal(callRecord.stats.turnLatency.p50, sorted[Math.ceil(0.5 * 3) - 1]);
  assert.equal(callRecord.stats.turnLatency.p95, sorted[Math.ceil(0.95 * 3) - 1]);

  twilioWs.emit('close');
}

// 18. Hangup follows Twilio playback, not a fixed timer. Later audio invalidates the mark. Cap if no echo.
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'mark1',
    callSid: 'CA_MARK',
    goal: 'Say goodbye',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const audioMsg = {
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
    },
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    deafWatchdogMs: 0,
    goodbyeHangupDelayMs: 25,
    hangupAudioIdleMs: 80,
    hangupPlaybackMaxMs: 5000,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_MARK', callSid: 'CA_MARK' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({
    toolCall: {
      functionCalls: [{ id: 'f', name: 'end_call', args: { reason: 'done', summary: 'All set' } }],
    },
  });
  const mediaBefore = twilioWs.sent.filter((m) => m.event === 'media').length;
  ws.receive(audioMsg);
  assert.equal(
    twilioWs.sent.filter((m) => m.event === 'media').length,
    mediaBefore + 1,
    'end_call must not drop later bot audio'
  );

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(twilioWs.sent.filter((m) => m.event === 'mark').length, 0, 'Idle waits out trailing audio');
  assert.equal(hangups, 0, 'Pad alone must not hang up before playback');

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    twilioWs.sent.filter((m) => m.event === 'mark').length,
    0,
    'No mark before the post-tool turnComplete'
  );
  ws.receive({ serverContent: { turnComplete: true } });

  await new Promise((r) => setTimeout(r, 110));
  const first = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.ok(first, 'Playback mark is sent after the post-tool turn goes quiet');

  const mediaAtMark = twilioWs.sent.filter((m) => m.event === 'media').length;
  ws.receive(audioMsg);
  assert.equal(
    twilioWs.sent.filter((m) => m.event === 'media').length,
    mediaAtMark,
    'audio after the goodbye turn is not sent'
  );
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_MARK', mark: { name: first.mark.name } });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hangups, 1, 'The goodbye mark hangs up. Later narration does not replace it');
  assert.ok(callRecord.events.some((e) => e.type === 'hangup_playback_done' && e.mark === first.mark.name));

  twilioWs.emit('close');
}

{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'mark-cap',
    callSid: 'CA_MARK_CAP',
    goal: 'Say goodbye',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    deafWatchdogMs: 0,
    goodbyeHangupDelayMs: 5000,
    hangupAudioIdleMs: 5000,
    hangupPlaybackMaxMs: 40,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_CAP', callSid: 'CA_MARK_CAP' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({
    toolCall: {
      functionCalls: [{ id: 'f', name: 'end_call', args: { reason: 'done', summary: 'All set' } }],
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hangups, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hangups, 1, 'Playback cap hangs up when the mark never returns');
  assert.ok(callRecord.events.some((e) => e.type === 'hangup_playback_cap'));
  assert.ok(!callRecord.events.some((e) => e.type === 'hangup_playback_done'));

  twilioWs.emit('close');
}

// 19. Goodbye audio about 1s after end_call still plays. An early mark echo must not hang up.
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  let hangups = 0;
  const callRecord = {
    callId: 'mark-late',
    callSid: 'CA_MARK_LATE',
    goal: 'Say goodbye',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const audioMsg = {
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
    },
  };

  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    deafWatchdogMs: 0,
    goodbyeHangupDelayMs: 30,
    hangupAudioIdleMs: 40,
    hangupPlaybackMaxMs: 8000,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);

  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_LATE', callSid: 'CA_MARK_LATE' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({
    toolCall: {
      functionCalls: [{ id: 'f', name: 'end_call', args: { reason: 'done', summary: 'All set' } }],
    },
  });
  const endReply = ws.sent.find((m) => m.toolResponse).toolResponse.functionResponses[0];
  assert.equal(endReply.scheduling, 'SILENT');
  assert.match(endReply.response.result, /Do not speak/);
  // Tool turn closes with no audio. That must not arm a mark.
  ws.receive({ serverContent: { turnComplete: true } });
  await new Promise((r) => setTimeout(r, 120));
  const early = twilioWs.sent.filter((m) => m.event === 'mark');
  for (const mark of early) {
    twilioWs.receive({ event: 'mark', streamSid: 'MZ_LATE', mark: { name: mark.mark.name } });
  }
  assert.equal(early.length, 0, 'Empty post-tool turnComplete must not mark');
  assert.equal(hangups, 0);

  await new Promise((r) => setTimeout(r, 1000));
  const mediaBefore = twilioWs.sent.filter((m) => m.event === 'media').length;
  ws.receive(audioMsg);
  assert.equal(
    twilioWs.sent.filter((m) => m.event === 'media').length,
    mediaBefore + 1,
    'Goodbye audio after end_call must reach Twilio'
  );
  assert.equal(hangups, 0, 'Hangup must wait for the goodbye turn, not the idle after end_call');
  for (const mark of twilioWs.sent.filter((m) => m.event === 'mark')) {
    twilioWs.receive({ event: 'mark', streamSid: 'MZ_LATE', mark: { name: mark.mark.name } });
  }
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(hangups, 0, 'Mark before turnComplete must not hang up');

  ws.receive({ serverContent: { turnComplete: true } });
  await new Promise((r) => setTimeout(r, 70));
  const played = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.ok(played, 'Mark is armed after the goodbye turn completes and goes quiet');
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_LATE', mark: { name: played.mark.name } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hangups, 1, 'Hang up after the goodbye playback mark');

  twilioWs.emit('close');
}

// 20. Goodbye, then end_call, then nothing: grace arms the mark. No 15s cap. Late audio still waits.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const goodbyeAudio = {
    serverContent: {
      outputTranscription: { text: 'Thanks for helping. Have a great day!' },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
      turnComplete: true,
    },
  };

  const run = async ({ turnCompleteAfter, audioAfterMs }) => {
    const twilioWs = new MockWebSocket('wss://twilio.test/stream');
    twilioWs.readyState = WebSocket.OPEN;
    const sockets = [];
    let hangups = 0;
    let hungAt = 0;
    const callRecord = {
      callId: `grace-${turnCompleteAfter}-${audioAfterMs || 0}`,
      callSid: 'CA_GRACE',
      goal: 'Say goodbye',
      context: '',
      callerName: 'Alex',
      transcript: [],
      events: [],
      errors: [],
    };
    const started = Date.now();
    createGeminiSession({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      deafWatchdogMs: 0,
      goodbyeHangupDelayMs: 20,
      hangupAudioIdleMs: 20,
      hangupPlaybackMaxMs: 1500,
      hangupPostToolGraceMs: 80,
      onHangupRequested: () => {
        hangups++;
        hungAt = Date.now() - started;
      },
      createWebSocket: () => {
        const ws = new MockWebSocket('wss://gemini.test');
        sockets.push(ws);
        return ws;
      },
    }).attachTwilio(twilioWs);

    twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_GRACE', callSid: 'CA_GRACE' } });
    const ws = sockets[0];
    ws.open();
    ws.receive({ setupComplete: {} });
    ws.receive(goodbyeAudio);
    ws.receive({
      toolCall: {
        functionCalls: [{ id: 'f', name: 'end_call', args: { reason: 'done', summary: 'All set' } }],
      },
    });
    if (turnCompleteAfter) ws.receive({ serverContent: { turnComplete: true } });

    if (audioAfterMs) {
      await new Promise((r) => setTimeout(r, audioAfterMs));
      assert.equal(twilioWs.sent.filter((m) => m.event === 'mark').length, 0, 'Grace must still be open');
      const before = twilioWs.sent.filter((m) => m.event === 'media').length;
      ws.receive({
        serverContent: {
          outputTranscription: { text: 'The call has been successfully terminated.' },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
          },
        },
      });
      assert.equal(
        twilioWs.sent.filter((m) => m.event === 'media').length,
        before,
        'narration after the goodbye turn is not sent'
      );
    }

    await new Promise((r) => setTimeout(r, 150));
    const mark = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
    assert.ok(mark, 'Grace arms a playback mark for the queued goodbye');
    twilioWs.receive({ event: 'mark', streamSid: 'MZ_GRACE', mark: { name: mark.mark.name } });
    await new Promise((r) => setTimeout(r, 50));
    twilioWs.emit('close');
    return { hangups, hungAt, callRecord };
  };

  const clean = await run({ turnCompleteAfter: true, audioAfterMs: 0 });
  assert.equal(clean.hangups, 1, 'Clean goodbye hangs up after the grace mark');
  assert.ok(clean.hungAt < 500, `hangup at ${clean.hungAt}ms should be the grace, not the 1500ms cap`);
  assert.equal(clean.callRecord.events.some((e) => e.type === 'hangup_playback_cap'), false);
  assert.ok(clean.callRecord.events.some((e) => e.type === 'hangup_playback_done'));

  const noTurn = await run({ turnCompleteAfter: false, audioAfterMs: 0 });
  assert.equal(noTurn.hangups, 1, 'end_call with no later turnComplete still marks after the grace');
  assert.ok(noTurn.hungAt < 500, `hangup at ${noTurn.hungAt}ms should be the grace, not the cap`);
  assert.equal(noTurn.callRecord.events.some((e) => e.type === 'hangup_playback_cap'), false);

  const late = await run({ turnCompleteAfter: true, audioAfterMs: 40 });
  assert.equal(late.hangups, 1, 'Narration after goodbye is dropped and the grace mark still hangs up');
  assert.equal(late.callRecord.events.some((e) => e.type === 'hangup_playback_cap'), false);
}

// buildThinkingConfig + gemini-3.8-live setup payload
{
  assert.deepEqual(buildThinkingConfig('gemini-2.5-flash-native-audio-latest', -1), {
    thinkingConfig: { thinkingBudget: -1 },
  });
  assert.deepEqual(buildThinkingConfig('models/gemini-2.5-flash-native-audio-preview-12-2025', 0), {
    thinkingConfig: { thinkingBudget: 0 },
  });
  assert.deepEqual(buildThinkingConfig('gemini-3.8-live', -1), {});
  assert.deepEqual(buildThinkingConfig('models/gemini-3.8-live', -1, 'LOW'), {
    thinkingConfig: { thinkingLevel: 'LOW' },
  });

  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  let geminiWs = null;
  const session = createGeminiSession({
    callRecord: { callId: 'g38', goal: 'Test', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    deafWatchdogMs: 0,
    createWebSocket: (url) => {
      geminiWs = new MockWebSocket(url);
      return geminiWs;
    },
  });
  session.attachTwilio(twilioWs);
  geminiWs.open();
  assert.equal(geminiWs.sent[0].setup.model, `models/${DEFAULT_GEMINI_LIVE_MODEL}`);
  assert.equal(geminiWs.sent[0].setup.generationConfig.thinkingConfig, undefined);
  twilioWs.emit('close');

  const twilio25 = new MockWebSocket('wss://twilio.test/stream');
  twilio25.readyState = WebSocket.OPEN;
  let gemini25 = null;
  const session25 = createGeminiSession({
    callRecord: { callId: 'g25', goal: 'Test', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: 'gemini-2.5-flash-native-audio-latest',
    voice: 'Charon',
    deafWatchdogMs: 0,
    createWebSocket: (url) => {
      gemini25 = new MockWebSocket(url);
      return gemini25;
    },
  });
  session25.attachTwilio(twilio25);
  gemini25.open();
  assert.equal(gemini25.sent[0].setup.model, 'models/gemini-2.5-flash-native-audio-latest');
  assert.equal(gemini25.sent[0].setup.generationConfig.thinkingConfig.thinkingBudget, -1);
  twilio25.emit('close');
}

// 22. Caller audio during a gap is kept up to the cap and the whole buffer is replayed. Bracket-only output is dropped.
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = {
    callId: 'buffer1',
    callSid: 'CA_BUF',
    goal: 'Hold the line',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    pendingAudioMaxMs: 100,
    backoffMs: [0],
    jitter: () => 0,
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_BUF', callSid: 'CA_BUF' } });
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ setupComplete: {} });
  ws1.receive({ serverContent: { outputTranscription: { text: '[On hold]' } } });
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  ws1.receive({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
      turnComplete: true,
    },
  });
  assert.equal(callRecord.transcript.some((t) => t.text === '[On hold]'), false);
  assert.equal(twilioWs.sent.filter((m) => m.event === 'media').length, 0, 'bracket audio is not played');
  assert.ok(twilioWs.sent.some((m) => m.event === 'clear'));

  ws1.close(1007, Buffer.from('down'));
  const frame = Buffer.alloc(160, linearToMulawSample(400)).toString('base64');
  for (let i = 0; i < 8; i++) twilioWs.receive({ event: 'media', media: { payload: frame } });
  const ws2 = sockets[1];
  ws2.open();
  ws2.receive({ setupComplete: {} });
  const replay = ws2.sent.filter((m) => m.realtimeInput?.audio);
  const replayBytes = replay.reduce(
    (sum, msg) => sum + Buffer.from(msg.realtimeInput.audio.data, 'base64').length,
    0
  );
  // 100ms cap is 5 frames. Each 20ms mulaw frame becomes 640 bytes of 16k PCM.
  assert.equal(replayBytes, 5 * 640);
  assert.equal(ws2.sent.filter((m) => m.clientContent).length, 0);
  const resumed = formatTranscriptForResume([{ speaker: 'ai', text: '[On hold]' }, { speaker: 'them', text: 'Hello' }]);
  assert.equal(resumed, '- Them: Hello');
  twilioWs.emit('close');
}

// 23. Setup that never completes is a failure. Fault injection drops model output and the probe reconnects.
{
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = {
    callId: 'ctime',
    callSid: 'CA_CT',
    goal: 'Stay up',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    connectTimeoutMs: 40,
    backoffMs: [0],
    jitter: () => 0,
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);
  const ws1 = sockets[0];
  ws1.open();
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(sockets.length >= 2, 'connect timeout opens another socket');
  assert.ok(callRecord.events.some((e) => e.type === 'reconnect' && e.cause === 'connect_timeout'));
  sockets.at(-1).open();
  sockets.at(-1).receive({ setupComplete: {} });
  twilioWs.emit('close');

  const sockets2 = [];
  const dropped = {
    callId: 'fault1',
    callSid: 'CA_FAULT',
    goal: 'Stay up',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  const twilio2 = new MockWebSocket('wss://twilio.test/stream');
  twilio2.readyState = WebSocket.OPEN;
  createGeminiSession({
    callRecord: dropped,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    probeAfterMs: 30,
    probeAckMs: 30,
    probeMinGapMs: 0,
    callerEndQuietMs: 20,
    modelBusyWindowMs: 5,
    backoffMs: [0],
    jitter: () => 0,
    faultInjection: { dropGeminiOutputAfterMs: 20 },
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets2.push(ws);
      return ws;
    },
  }).attachTwilio(twilio2);
  twilio2.receive({ event: 'start', start: { streamSid: 'MZ_FAULT', callSid: 'CA_FAULT' } });
  const stuck = sockets2[0];
  stuck.open();
  stuck.receive({ setupComplete: {} });
  await new Promise((r) => setTimeout(r, 30));
  stuck.receive({ toolCall: { functionCalls: [{ id: 'hidden', name: 'ack', args: {} }] } });
  assert.equal(stuck.sent.filter((m) => m.toolResponse).length, 0, 'fault injection ignores model output');
  const loudB64 = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  twilio2.receive({ event: 'media', media: { payload: loudB64 } });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(sockets2.length >= 2, 'ignored output still probe-timeouts into a fresh socket');
  assert.ok(dropped.events.some((e) => e.type === 'probe_timeout'));
  twilio2.emit('close');
}

// 24. Real barge-in clears Twilio. Caller media alone does not. The prompt acks an interrupt and does not replay the line.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = {
    callId: 'barge1',
    callSid: 'CA_BARGE',
    goal: 'Keep talking',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_BARGE', callSid: 'CA_BARGE' } });
  const ws1 = sockets[0];
  ws1.open();
  const prompt = ws1.sent[0].setup.systemInstruction.parts[0].text;
  const setup = ws1.sent[0].setup.realtimeInputConfig;
  assert.equal(setup.activityHandling, 'START_OF_ACTIVITY_INTERRUPTS');
  assert.equal(setup.automaticActivityDetection.disabled, true);
  assert.match(prompt, /sorry, go ahead/);
  assert.match(prompt, /continue from the exact place you stopped/);
  assert.match(prompt, /did I lose you\?/);
  assert.match(prompt, /speaks English/);
  assert.match(prompt, /one continuous turn/);
  assert.match(prompt, /mhm/);
  assert.match(prompt, /Never say you asked or said something you did not/);
  assert.match(prompt, /After `end_call`, say nothing/);
  assert.match(prompt, /Never call `end_call` in the middle of a story/);
  assert.match(prompt, /detect speech instantly/);
  assert.match(prompt, /anything else, or should I let you go\?/);
  assert.match(prompt, /Never restart/);
  assert.doesNotMatch(prompt, /keep hearing the other person while you talk/);
  assert.equal(ws1.sent[0].setup.generationConfig.speechConfig.languageCode, 'en-US');
  assert.deepEqual(ws1.sent[0].setup.inputAudioTranscription.languageCodes, ['en-US']);
  ws1.receive({ setupComplete: {} });
  ws1.receive({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
      },
    },
  });
  assert.equal(twilioWs.sent.filter((m) => m.event === 'media').length, 1);
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  for (let i = 0; i < 5; i++) twilioWs.receive({ event: 'media', media: { payload: loud } });
  assert.equal(twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'caller media alone does not clear');
  ws1.receive({ serverContent: { interrupted: true } });
  assert.equal(twilioWs.sent.filter((m) => m.event === 'clear').length, 1, 'interrupted clears queued bot audio');
  ws1.close(1011, Buffer.from('unavailable'));
  const ws2 = sockets[1];
  ws2.open();
  ws2.receive({ setupComplete: {} });
  assert.equal(
    ws2.sent.filter((m) => m.clientContent).length,
    0,
    'a barge-in is not a mid-sentence wake'
  );
  twilioWs.emit('close');

  const twilioEs = new MockWebSocket('wss://twilio.test/stream');
  twilioEs.readyState = WebSocket.OPEN;
  let geminiEs = null;
  createGeminiSession({
    callRecord: { callId: 'lang-es', goal: 'Hablar', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    language: 'es-MX',
    speakFirstDelayMs: 60000,
    createWebSocket: () => {
      geminiEs = new MockWebSocket('wss://gemini.test');
      return geminiEs;
    },
  }).attachTwilio(twilioEs);
  geminiEs.open();
  assert.equal(geminiEs.sent[0].setup.generationConfig.speechConfig.languageCode, 'es-MX');
  assert.deepEqual(geminiEs.sent[0].setup.inputAudioTranscription.languageCodes, ['es-MX']);
  assert.match(geminiEs.sent[0].setup.systemInstruction.parts[0].text, /speaks es-MX/);
  twilioEs.emit('close');
}

// 25. Manual barge-in and the connect greet. mhm does not clear. Sentence boundary clears at 0.8s. No boundary clears at 1.5s.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');

  const boot = (callId) => {
    let t = 0;
    const twilioWs = new MockWebSocket('wss://twilio.test/stream');
    twilioWs.readyState = WebSocket.OPEN;
    const sockets = [];
    const callRecord = { callId, callSid: 'CA_VAD', goal: 'Tell a story', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] };
    createGeminiSession({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      now: () => t,
      createWebSocket: () => {
        const ws = new MockWebSocket('wss://gemini.test');
        sockets.push(ws);
        return ws;
      },
    }).attachTwilio(twilioWs);
    twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_VAD', callSid: 'CA_VAD' } });
    const ws = sockets[0];
    ws.open();
    ws.receive({ setupComplete: {} });
    const push = (payload, ms) => {
      const steps = Math.max(1, Math.round(ms / 20));
      for (let i = 0; i < steps; i++) {
        t += 20;
        twilioWs.receive({ event: 'media', media: { payload } });
      }
    };
    const bot = () => {
      ws.receive({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
        },
      });
    };
    return { twilioWs, ws, callRecord, push, bot, at: () => t, set: (n) => { t = n; } };
  };

  const mhm = boot('vad-mhm');
  mhm.bot();
  mhm.push(loud, 400);
  mhm.push(quiet, 700);
  assert.equal(mhm.twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'mhm during bot audio does not clear');
  assert.equal(mhm.ws.sent.filter((m) => m.realtimeInput?.activityStart).length, 0);
  assert.ok(mhm.ws.sent.some((m) => m.realtimeInput?.audio), 'caller audio is still streamed');
  mhm.twilioWs.emit('close');

  const sentence = boot('vad-sentence');
  sentence.bot();
  sentence.push(loud, 1040);
  assert.equal(sentence.twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'barge-in detected, grace still open');
  sentence.push(quiet, 200);
  assert.equal(sentence.twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'under 500ms with no sentence end does not clear');
  sentence.ws.receive({ serverContent: { outputTranscription: { text: 'end.' } } });
  assert.equal(sentence.twilioWs.sent.filter((m) => m.event === 'clear').length, 1, 'sentence end at 0.8s clears');
  assert.ok(sentence.callRecord.events.some((e) => e.type === 'barge_clear' && e.reason === 'sentence'));
  sentence.twilioWs.emit('close');

  const cap = boot('vad-cap');
  cap.bot();
  cap.push(loud, 1040);
  assert.equal(cap.twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'barge detected, grace still open');
  cap.push(loud, 400);
  assert.equal(cap.twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'under 500ms does not clear');
  cap.push(loud, 150);
  assert.equal(cap.twilioWs.sent.filter((m) => m.event === 'clear').length, 1, 'no boundary clears at 500ms');
  const startAt = cap.ws.sent.findIndex((m) => m.realtimeInput?.activityStart);
  assert.ok(startAt >= 0);
  let inside = 0;
  for (let i = startAt + 1; i < cap.ws.sent.length; i++) {
    const audio = cap.ws.sent[i].realtimeInput?.audio;
    if (audio) inside += Buffer.from(audio.data, 'base64').length;
    else if (cap.ws.sent[i].realtimeInput?.activityEnd) break;
  }
  assert.ok(inside >= 50 * 640, 'onset audio is inside the activity window');
  assert.ok(cap.callRecord.events.some((e) => e.type === 'barge_clear' && e.reason === 'cap'));
  cap.twilioWs.emit('close');

  let gt = 0;
  const gTwilio = new MockWebSocket('wss://twilio.test/stream');
  gTwilio.readyState = WebSocket.OPEN;
  let gWs = null;
  createGeminiSession({
    callRecord: { callId: 'greet-kick', goal: 'Hi', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    now: () => gt,
    createWebSocket: () => {
      gWs = new MockWebSocket('wss://gemini.test');
      return gWs;
    },
  }).attachTwilio(gTwilio);
  gWs.open();
  gWs.receive({ setupComplete: {} });
  gTwilio.receive({ event: 'start', start: { streamSid: 'MZ_G', callSid: 'CA_G' } });
  gWs.receive({ toolCall: { functionCalls: [{ id: 'a', name: 'ack', args: {} }] } });
  gt = GREET_KICK_MS - 1;
  gTwilio.receive({ event: 'media', media: { payload: quiet } });
  assert.equal(gWs.sent.filter((m) => m.clientContent && /Greet the other person now/.test(m.clientContent.turns[0].parts[0].text)).length, 0);
  gt = GREET_KICK_MS;
  gTwilio.receive({ event: 'media', media: { payload: quiet } });
  const kicks = gWs.sent.filter((m) => m.clientContent && /call is connected/i.test(m.clientContent.turns[0].parts[0].text));
  assert.equal(kicks.length, 1, 'greet kick at 2s, ack did not count as speech');
  gTwilio.emit('close');
}

// 26. A barge cap that fires after the caller already stopped must not stick the VAD.
//     Replay: cap -> bot reply -> caller speaks while the bot is quiet -> one start and one end.
//     Two caps in a row, then a normal turn, still pair.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  let t = 0;
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = {
    callId: 'vad-stuck',
    callSid: 'CA_STUCK',
    goal: 'Tell a story',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  };
  createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    now: () => t,
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  }).attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_STUCK', callSid: 'CA_STUCK' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  const push = (payload, ms) => {
    const steps = Math.max(1, Math.round(ms / 20));
    for (let i = 0; i < steps; i++) {
      t += 20;
      twilioWs.receive({ event: 'media', media: { payload } });
    }
  };
  const bot = () => {
    ws.receive({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
      },
    });
  };
  const marks = () => ({
    start: ws.sent.filter((m) => m.realtimeInput?.activityStart).length,
    end: ws.sent.filter((m) => m.realtimeInput?.activityEnd).length,
  });

  const bargeThenStop = () => {
    bot();
    push(loud, 1040);
    push(quiet, 800);
    push(quiet, 800);
    assert.ok(callRecord.events.some((e) => e.type === 'barge_clear' && e.reason === 'cap'));
  };
  bargeThenStop();
  bargeThenStop();
  let paired = marks();
  assert.equal(paired.start, paired.end, 'two barge caps each close their activity');
  assert.ok(paired.start >= 2);

  ws.receive({ serverContent: { outputTranscription: { text: "I can continue whenever you're ready" } } });
  ws.receive({ serverContent: { turnComplete: true } });
  push(quiet, 1500);
  paired = marks();
  push(loud, 400);
  push(quiet, 700);
  const after = marks();
  assert.equal(after.start, paired.start + 1, 'caller speech while the bot is quiet opens one activity');
  assert.equal(after.end, paired.end + 1, 'that activity gets one activityEnd');
  assert.equal(after.start, after.end);
  assert.ok(callRecord.events.some((e) => e.type === 'activity_start'));
  assert.ok(callRecord.events.some((e) => e.type === 'activity_end'));
  assert.ok(callRecord.events.some((e) => e.type === 'vad_state'));
  twilioWs.emit('close');
}

// 27. Overlap audio is delivered inside an activity window. Echo does not open a turn. A cancelled hangup can speak again.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const loudPcm = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) loudPcm.writeInt16LE(20000, i * 2);
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const mid = Buffer.alloc(160, linearToMulawSample(800)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');

  let t = 0;
  const backTw = new MockWebSocket('wss://twilio.test/stream');
  backTw.readyState = WebSocket.OPEN;
  let backWs = null;
  createGeminiSession({
    callRecord: { callId: 'overlap', goal: 'Story', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    now: () => t,
    createWebSocket: () => {
      backWs = new MockWebSocket('wss://gemini.test');
      return backWs;
    },
  }).attachTwilio(backTw);
  backTw.receive({ event: 'start', start: { streamSid: 'MZ_OV', callSid: 'CA_OV' } });
  backWs.open();
  backWs.receive({ setupComplete: {} });
  const push = (payload, ms) => {
    for (let i = 0; i < ms / 20; i++) {
      t += 20;
      backTw.receive({ event: 'media', media: { payload } });
    }
  };
  backWs.receive({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  push(loud, 400);
  push(quiet, 700);
  assert.equal(backWs.sent.filter((m) => m.realtimeInput?.activityStart).length, 0, 'short overlap waits for the bot turn');
  backWs.receive({ serverContent: { turnComplete: true } });
  const starts = backWs.sent.filter((m) => m.realtimeInput?.activityStart);
  const ends = backWs.sent.filter((m) => m.realtimeInput?.activityEnd);
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  const startIdx = backWs.sent.findIndex((m) => m.realtimeInput?.activityStart);
  const endIdx = backWs.sent.findIndex((m) => m.realtimeInput?.activityEnd);
  assert.ok(startIdx < endIdx);
  const between = backWs.sent.slice(startIdx + 1, endIdx).some((m) => m.realtimeInput?.audio);
  assert.equal(between, true, 'backchannel audio is inside the activity window');
  backTw.emit('close');

  t = 0;
  const echoTw = new MockWebSocket('wss://twilio.test/stream');
  echoTw.readyState = WebSocket.OPEN;
  let echoWs = null;
  createGeminiSession({
    callRecord: { callId: 'echo', goal: 'Story', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    now: () => t,
    createWebSocket: () => {
      echoWs = new MockWebSocket('wss://gemini.test');
      return echoWs;
    },
  }).attachTwilio(echoTw);
  echoTw.receive({ event: 'start', start: { streamSid: 'MZ_EC', callSid: 'CA_EC' } });
  echoWs.open();
  echoWs.receive({ setupComplete: {} });
  echoWs.receive({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: loudPcm.toString('base64') } }] },
    },
  });
  pushEcho: {
    for (let i = 0; i < 20; i++) {
      t += 20;
      echoTw.receive({ event: 'media', media: { payload: mid } });
    }
  }
  assert.equal(echoWs.sent.filter((m) => m.realtimeInput?.activityStart).length, 0, 'echo during bot audio is not a caller turn');
  echoWs.receive({ serverContent: { turnComplete: true } });
  for (let i = 0; i < 20; i++) {
    t += 20;
    echoTw.receive({ event: 'media', media: { payload: quiet } });
  }
  echoTw.receive({ event: 'media', media: { payload: mid } });
  t += 20;
  echoTw.receive({ event: 'media', media: { payload: mid } });
  assert.ok(echoWs.sent.some((m) => m.realtimeInput?.activityStart), 'after the echo tail, real speech opens a turn');
  echoTw.emit('close');

  t = 0;
  const hangTw = new MockWebSocket('wss://twilio.test/stream');
  hangTw.readyState = WebSocket.OPEN;
  let hangWs = null;
  let hangups = 0;
  createGeminiSession({
    callRecord: { callId: 'unhang', goal: 'Story', transcript: [], events: [], errors: [] },
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    goodbyeHangupDelayMs: 5000,
    hangupAudioIdleMs: 5000,
    now: () => t,
    onHangupRequested: () => {
      hangups++;
    },
    createWebSocket: () => {
      hangWs = new MockWebSocket('wss://gemini.test');
      return hangWs;
    },
  }).attachTwilio(hangTw);
  hangTw.receive({ event: 'start', start: { streamSid: 'MZ_UH', callSid: 'CA_UH' } });
  hangWs.open();
  hangWs.receive({ setupComplete: {} });
  hangWs.receive({
    serverContent: {
      outputTranscription: { text: 'Once upon a time' },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  hangWs.receive({
    toolCall: { functionCalls: [{ id: 'e', name: 'end_call', args: { reason: 'completed_call', summary: 'story' } }] },
  });
  hangWs.receive({ serverContent: { turnComplete: true } });
  const mediaBefore = hangTw.sent.filter((m) => m.event === 'media').length;
  hangWs.receive({ serverContent: { inputTranscription: { text: 'No, keep going' } } });
  assert.ok(hangWs.sent.some((m) => m.clientContent && /call continues/i.test(m.clientContent.turns[0].parts[0].text)));
  hangWs.receive({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  assert.ok(hangTw.sent.filter((m) => m.event === 'media').length > mediaBefore, 'bot audio plays after hangup cancel');
  assert.equal(hangups, 0);
  hangTw.emit('close');
}

// 2026-12-03 21:12 call: "<no speech>" and "{pause}" were still heard. Their audio is dropped like [..].
for (const direction of ['<no speech>', '{pause}']) {
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const callRecord = { callId: 'stage', callSid: 'CA_STAGE', goal: 'x', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] };
  const events = [];
  const session = createGeminiSession({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    onEvent: (event) => events.push(event),
    createWebSocket: () => {
      const ws = new MockWebSocket('wss://gemini.test');
      sockets.push(ws);
      return ws;
    },
  });
  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_STAGE', callSid: 'CA_STAGE' } });
  sockets[0].open();
  sockets[0].receive({ setupComplete: {} });
  sockets[0].receive({ serverContent: { outputTranscription: { text: direction } } });
  const pcm = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm.writeInt16LE(1000, i * 2);
  sockets[0].receive({
    serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm.toString('base64') } }] }, turnComplete: true },
  });
  assert.equal(twilioWs.sent.filter((m) => m.event === 'media').length, 0, `${direction} audio is not played`);
  assert.equal(callRecord.transcript.some((t) => t.speaker === 'ai'), false, `${direction} stays out of the transcript`);
  assert.equal(events.some((e) => e.type === 'transcript' && e.speaker === 'ai'), false, `${direction} never shows on screen, not even as a partial`);
  twilioWs.emit('close');
}

// First-turn backstop (APP-008): caller speech cancels the greet kick; the backstop caps the wait.
{
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  const makeCall = (opts = {}) => {
    const st = { t: 0 };
    const twilioWs = new MockWebSocket('wss://twilio.test/stream');
    twilioWs.readyState = WebSocket.OPEN;
    const sockets = [];
    const callRecord = { callId: 'bs', callSid: 'CA_BS', goal: 'Ask about hours', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] };
    createGeminiSession({
      callRecord, apiKey: 'test-key', model: DEFAULT_GEMINI_LIVE_MODEL, voice: 'Charon', speakFirstDelayMs: 60000,
      now: () => st.t, ...opts,
      createWebSocket: () => { const ws = new MockWebSocket('wss://gemini.test'); sockets.push(ws); return ws; },
    }).attachTwilio(twilioWs);
    twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_BS', callSid: 'CA_BS' } });
    const ws = sockets[0];
    ws.open();
    ws.receive({ setupComplete: {} });
    const push = (payload, ms) => {
      const steps = Math.max(1, Math.round(ms / 20));
      for (let i = 0; i < steps; i++) { st.t += 20; twilioWs.receive({ event: 'media', media: { payload } }); }
    };
    const hidden = (text) => ws.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === text).length;
    const anyHidden = () => ws.sent.filter((m) => typeof m.clientContent?.turns?.[0]?.parts?.[0]?.text === 'string').length;
    const botAudio = () => {
      const pcm = Buffer.alloc(960);
      for (let i = 0; i < 480; i++) pcm.writeInt16LE(1000, i * 2);
      ws.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm.toString('base64') } }] } } });
    };
    return { st, twilioWs, ws, sockets, callRecord, push, hidden, anyHidden, botAudio, close: () => twilioWs.emit('close') };
  };

  assert.ok(FIRST_TURN_BACKSTOP_MS + BACKSTOP_QUIET_MS < 3000, 'backstop plus quiet gap fits under 3 s');
  assert.ok(BACKSTOP_QUIET_MS >= 600, 'quiet gap longer than a pause inside an IVR prompt');

  // Caller says hello first, then goes quiet: the model is prompted before 3 s.
  {
    const c = makeCall();
    c.push(loud, 400);
    let firedAt = null;
    while (c.st.t < 3000 && firedAt == null) { c.push(quiet, 20); if (c.hidden(FIRST_TURN_KICK_TEXT)) firedAt = c.st.t; }
    assert.ok(firedAt != null && firedAt < 3000, 'backstop kick sent before 3 s after hello');
    assert.ok(firedAt >= FIRST_TURN_BACKSTOP_MS, 'backstop waits its delay');
    const ev = c.callRecord.events.find((e) => e.type === 'first_turn_backstop');
    assert.ok(ev && typeof ev.waitedMs === 'number' && typeof ev.time === 'string', 'backstop event logged');
    assert.equal(c.hidden(GREET_KICK_TEXT), 0, 'greet stays cancelled');
    c.push(quiet, 2000);
    assert.equal(c.anyHidden(), 1, 'one hidden turn only');
    c.close();
  }

  // Caller keeps talking: no backstop while speech is active.
  {
    const c = makeCall();
    c.push(loud, 2600);
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'no backstop mid-speech');
    c.push(quiet, BACKSTOP_QUIET_MS - 100);
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'no backstop in a short pause');
    c.push(quiet, 300);
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 1, 'backstop fires once the caller pauses');
    c.close();
  }

  // IVR prompt: speech with 300 ms pauses between phrases never gets a kick.
  {
    const c = makeCall();
    for (let i = 0; i < 12; i++) { c.push(loud, 700); c.push(quiet, 300); }
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'no backstop inside an IVR prompt');
    assert.equal(c.callRecord.events.some((e) => e.type === 'first_turn_backstop'), false, 'no backstop event inside an IVR prompt');
    c.close();
  }

  // The kick lets the model stay silent (recording or menu): a silent answer trips no probe or reconnect.
  {
    const c = makeCall();
    c.push(loud, 400);
    c.push(quiet, 2600);
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 1, 'kick sent');
    c.ws.receive({ serverContent: { turnComplete: true } });
    c.push(quiet, 15000);
    assert.equal(c.anyHidden(), 1, 'no probe or other note after a silent answer');
    assert.equal(c.sockets.length, 1, 'no fresh session after a silent answer');
    c.close();
  }

  // Model already spoke: no backstop.
  {
    const c = makeCall();
    c.push(loud, 400);
    c.botAudio();
    c.push(quiet, 2500);
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'no backstop after bot audio');
    c.close();
  }

  // Pure silence: the greet does the job, never the backstop.
  {
    const c = makeCall({ speakFirstDelayMs: 0 });
    c.push(quiet, 3000);
    assert.equal(c.hidden(GREET_KICK_TEXT), 1, 'greet sent on silence');
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'no backstop on silence');
    c.close();
  }

  // First model reply is a silent set_phase tool call: the reply-now note asks for speech,
  // so the backstop must not stack a second hidden turn on it.
  {
    const c = makeCall();
    c.push(loud, 400);
    c.ws.receive({ serverContent: { inputTranscription: { text: 'Hello, front desk speaking' } } });
    c.push(quiet, 1000);
    c.ws.receive({ toolCall: { functionCalls: [{ id: 'p1', name: 'set_phase', args: { phase: 'human' } }] } });
    c.push(quiet, 3000);
    assert.equal(c.hidden(REPLY_NOW_TEXT), 1, 'the owed reply is asked for once');
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'no backstop kick after a tool call');
    assert.equal(c.callRecord.events.some((e) => e.type === 'first_turn_backstop'), false, 'no backstop event after a tool call');
    assert.ok(c.anyHidden() <= 1, 'at most one hidden turn after a tool call');
    c.close();
  }

  // firstTurnBackstopMs: 0 turns it off.
  {
    const c = makeCall({ firstTurnBackstopMs: 0 });
    c.push(loud, 400);
    c.push(quiet, 3000);
    assert.equal(c.hidden(FIRST_TURN_KICK_TEXT), 0, 'backstop disabled');
    assert.equal(c.callRecord.events.some((e) => e.type === 'first_turn_backstop'), false, 'no backstop event when disabled');
    c.close();
  }
}

// Transcript gap: caller speech turns keep coming but Gemini sends no input transcript. After
// TRANSCRIPT_GAP_TURNS turns, one transcript_gap event with counters only; a transcript resets it.
{
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  const st = { t: 0 };
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const events = [];
  const callRecord = { callId: 'gap', callSid: 'CA_GAP', goal: 'Ask about hours', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] };
  const gapSession = createGeminiSession({
    callRecord, apiKey: 'test-key', model: DEFAULT_GEMINI_LIVE_MODEL, voice: 'Charon', speakFirstDelayMs: 60000,
    firstTurnBackstopMs: 0, now: () => st.t, onEvent: (e) => events.push(e),
    createWebSocket: () => { const ws = new MockWebSocket('wss://gemini.test'); sockets.push(ws); return ws; },
  });
  gapSession.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_GAP', callSid: 'CA_GAP' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  const push = (payload, ms) => {
    for (let i = 0; i < Math.max(1, Math.round(ms / 20)); i++) { st.t += 20; twilioWs.receive({ event: 'media', media: { payload } }); }
  };
  const turn = () => { push(loud, 600); push(quiet, 900); };
  const gaps = () => callRecord.events.filter((e) => e.type === 'transcript_gap');
  ws.receive({ serverContent: { inputTranscription: { text: 'Hello?' } } });
  for (let i = 0; i < TRANSCRIPT_GAP_TURNS - 1; i++) turn();
  assert.equal(gaps().length, 0, 'no event before the threshold');
  turn();
  assert.equal(gaps().length, 1, 'one transcript_gap at the threshold');
  const gap = gaps()[0];
  assert.equal(gap.callerTurns, TRANSCRIPT_GAP_TURNS);
  assert.equal(gap.hears, true);
  assert.ok(gap.framesIn > 0 && gap.batchesSent > 0, 'audio path counters present');
  assert.equal(typeof gap.sinceTranscriptMs, 'number');
  assert.equal(JSON.stringify(gap).includes('Hello'), false, 'no words in the event');
  assert.ok(events.some((e) => e.type === 'transcript_gap'), 'emitted to the app');
  const unheardNotes = (socket) => socket.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === UNHEARD_CALLER_TEXT).length;
  assert.equal(unheardNotes(ws), 0, 'ivr: no note (a menu is not asked to repeat)');
  turn();
  turn();
  assert.equal(gaps().length, 1, 'once per gap');
  ws.receive({ serverContent: { inputTranscription: { text: 'Are you there?' } } });
  for (let i = 0; i < TRANSCRIPT_GAP_TURNS; i++) turn();
  assert.equal(gaps().length, 2, 'a transcript resets the count');

  // A person: at the gap the AI is asked to have them repeat; still nothing after
  // TRANSCRIPT_GAP_RECONNECT_TURNS more turns opens one fresh session.
  gapSession.setPhase('human');
  ws.receive({ serverContent: { inputTranscription: { text: 'Hello?' } } });
  for (let i = 0; i < TRANSCRIPT_GAP_TURNS; i++) turn();
  assert.equal(unheardNotes(ws), 1, 'human: one ask-to-repeat note at the gap');
  for (let i = 0; i < TRANSCRIPT_GAP_RECONNECT_TURNS - 1; i++) turn();
  assert.equal(sockets.length, 1, 'no reconnect yet');
  turn();
  assert.ok(callRecord.events.some((e) => e.type === 'transcript_gap_reconnect'), 'reconnect logged');
  assert.equal(sockets.length, 2, 'one fresh session');
  sockets[1].open();
  sockets[1].receive({ setupComplete: {} });
  for (let i = 0; i < 6; i++) turn();
  assert.equal(sockets.length, 2, 'once per gap: no reconnect loop');
  twilioWs.emit('close');
}

// Transcript gap recovery is for a person only, and never with a tool call open: a card open (deferred
// tool) or hold sees no ask-to-repeat and no fresh session (which would cancel the member's card).
// Once unblocked, the note comes first; the reconnect needs TRANSCRIPT_GAP_RECONNECT_TURNS more.
{
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  const st = { t: 0 };
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const events = [];
  const callRecord = { callId: 'gap2', callSid: 'CA_GAP2', goal: 'Ask about hours', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] };
  const s2 = createGeminiSession({
    callRecord, apiKey: 'test-key', model: DEFAULT_GEMINI_LIVE_MODEL, voice: 'Charon', speakFirstDelayMs: 60000,
    firstTurnBackstopMs: 0, now: () => st.t, onEvent: (e) => events.push(e),
    onToolCall: ({ name }) => (name === 'request_user_input' ? { defer: true } : { response: { ok: true } }),
    createWebSocket: () => { const ws = new MockWebSocket('wss://gemini.test'); sockets.push(ws); return ws; },
  });
  s2.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_GAP2', callSid: 'CA_GAP2' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  const push = (payload, ms) => {
    for (let i = 0; i < Math.max(1, Math.round(ms / 20)); i++) { st.t += 20; twilioWs.receive({ event: 'media', media: { payload } }); }
  };
  const turn = () => { push(loud, 600); push(quiet, 900); };
  const notes = () => ws.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === UNHEARD_CALLER_TEXT).length;
  const reconnects = () => callRecord.events.filter((e) => e.type === 'transcript_gap_reconnect').length;
  const blocked = 2 * (TRANSCRIPT_GAP_TURNS + TRANSCRIPT_GAP_RECONNECT_TURNS);

  // Hold: music or voice bursts with no transcript never reconnect.
  s2.setPhase('hold');
  ws.receive({ serverContent: { inputTranscription: { text: 'Hello?' } } });
  for (let i = 0; i < blocked; i++) turn();
  assert.equal(notes(), 0, 'hold: no note');
  assert.equal(reconnects(), 0, 'hold: no reconnect');
  assert.equal(sockets.length, 1);

  // A person, card open: no note, no reconnect, no tool_cancelled.
  s2.setPhase('human');
  ws.receive({ serverContent: { inputTranscription: { text: 'Hello?' } } });
  ws.receive({ toolCall: { functionCalls: [{ id: 'card1', name: 'request_user_input', args: { field_type: 'dob' } }] } });
  for (let i = 0; i < blocked; i++) turn();
  assert.equal(notes(), 0, 'card open: no note');
  assert.equal(reconnects(), 0, 'card open: no reconnect');
  assert.equal(sockets.length, 1, 'card open: same session');
  assert.equal(events.some((e) => e.type === 'tool_cancelled'), false, 'card not cancelled');

  // Card answered: the next unheard turn gets the note first; reconnect only after more turns.
  s2.replyTool({ id: 'card1', name: 'request_user_input', response: { status: 'skipped' } });
  turn();
  assert.equal(notes(), 1, 'note first once unblocked');
  assert.equal(reconnects(), 0, 'no reconnect with the note');
  for (let i = 0; i < TRANSCRIPT_GAP_RECONNECT_TURNS - 1; i++) turn();
  assert.equal(reconnects(), 0, 'not yet');
  turn();
  assert.equal(reconnects(), 1, 'reconnect after the note and more unheard turns');
  twilioWs.emit('close');
}

// Heard words: an AI line is written when its audio has played (heard), or at a clear with only the
// played part (cut off). Fake clock for the playhead; the heard timer is real, so tests sleep. 100 ms chunks.
{
  const st = { t: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const events = [];
  let hangups = 0;
  const callRecord = { callId: 'cut', callSid: 'CA_CUT', goal: 'Ask about a card', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] };
  const s = createGeminiSession({
    callRecord, apiKey: 'test-key', model: DEFAULT_GEMINI_LIVE_MODEL, voice: 'Charon', speakFirstDelayMs: 60000,
    firstTurnBackstopMs: 0, goodbyeHangupDelayMs: 10, hangupAudioIdleMs: 0, now: () => st.t, onEvent: (e) => events.push(e),
    onHangupRequested: () => { hangups++; },
    createWebSocket: () => { const ws = new MockWebSocket('wss://gemini.test'); sockets.push(ws); return ws; },
  });
  s.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_CUT', callSid: 'CA_CUT' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  const chunk = Buffer.alloc(4800).toString('base64'); // 2400 samples at 24 kHz = 100 ms
  const audio = () => ws.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk } }] } } });
  const say = (text) => ws.receive({ serverContent: { outputTranscription: { text } } });
  const done = () => ws.receive({ serverContent: { turnComplete: true } });
  const aiRows = () => callRecord.transcript.filter((r) => r.speaker === 'ai');
  const finals = () => events.filter((e) => e.type === 'transcript' && e.speaker === 'ai' && e.partial === false);
  const cuts = () => callRecord.events.filter((e) => e.type === 'ai_turn_cut');
  const unplayed = () => callRecord.events.filter((e) => e.type === 'ai_turn_unplayed');

  // Heard: no row at turnComplete while the audio is queued; written once it has played.
  st.t = 1000;
  say('Hello there.');
  audio(); // 1000-1100
  done();
  assert.equal(aiRows().length, 0, 'still speaking: no row at turnComplete');
  assert.equal(finals().length, 0);
  st.t = 1100;
  await sleep(220);
  assert.deepEqual(aiRows().map((r) => [r.text, r.cutOff]), [['Hello there.', undefined]]);
  assert.equal(typeof finals().at(-1).startedAt, 'string', 'AI final carries its start time');
  assert.deepEqual({ ...finals().at(-1), startedAt: undefined }, { type: 'transcript', speaker: 'ai', text: 'Hello there.', partial: false, startedAt: undefined, line: 1 });
  st.t = 2000;
  ws.receive({ serverContent: { interrupted: true } });
  assert.equal(aiRows().length, 1, 'a clear after the line played changes nothing');
  assert.equal(cuts().length + unplayed().length, 0);

  // Cut mid-line: keep the words whose audio started; the queued rest is dropped.
  st.t = 3000;
  say('The card ');
  audio(); // 3000-3100
  say('is under Alex Sample.');
  audio(); // queued to 3200
  st.t = 3050;
  ws.receive({ serverContent: { interrupted: true } });
  assert.equal(aiRows().at(-1).text, 'The card');
  assert.equal(aiRows().at(-1).cutOff, true);
  assert.deepEqual({ ...finals().at(-1), startedAt: undefined, line: undefined }, { type: 'transcript', speaker: 'ai', text: 'The card', partial: false, cutOff: true, startedAt: undefined, line: undefined });
  assert.deepEqual(
    { ...cuts().at(-1), time: undefined },
    { time: undefined, type: 'ai_turn_cut', playedMs: 50, droppedMs: 150, keptChars: 8, droppedChars: 22 }
  );
  assert.doesNotMatch(JSON.stringify(callRecord.events), /Alex|Sample|card/, 'events carry lengths, never words');

  // Two lines pending; a clear cuts the playing one and the never-started one leaves no row, empty final.
  st.t = 5000;
  say('First sentence goes here.');
  audio(); audio(); audio(); audio(); // 5000-5400
  done();
  say('Second sentence here.');
  audio(); // queued 5400-5500
  done();
  const rowsBefore = aiRows().length;
  st.t = 5100;
  ws.receive({ serverContent: { interrupted: true } });
  assert.deepEqual(aiRows().slice(rowsBefore).map((r) => [r.text, r.cutOff]), [['First sentence', true]]);
  assert.equal(unplayed().at(-1).chars, 21);
  assert.deepEqual({ ...finals().at(-1), line: undefined }, { type: 'transcript', speaker: 'ai', text: '', partial: false, line: undefined });

  // Two cuts in a row keep both rows (rows are never edited once written).
  st.t = 6000;
  say('The card ');
  audio();
  say('is under Alex Sample.');
  audio();
  st.t = 6050;
  ws.receive({ serverContent: { interrupted: true } });
  st.t = 7000;
  say('As I was ');
  audio();
  say('saying, the card.');
  audio();
  st.t = 7050;
  ws.receive({ serverContent: { interrupted: true } });
  assert.deepEqual(aiRows().slice(-2).map((r) => [r.text, r.cutOff]), [['The card', true], ['As I was', true]]);

  // Caller row does not wait behind a pending AI line; the AI row goes in by its audio start time.
  st.t = 8000;
  say('Let me check that for you.');
  audio(); audio(); // 8000-8200
  done();
  await sleep(5);
  ws.receive({ serverContent: { inputTranscription: { text: 'Okay.' }, turnComplete: true } });
  assert.deepEqual(callRecord.transcript.at(-1).text, 'Okay.', 'caller row written now');
  st.t = 8200;
  await sleep(320);
  assert.deepEqual(callRecord.transcript.slice(-2).map((r) => r.text), ['Let me check that for you.', 'Okay.']);

  // send_dtmf clear mid-line: the played part is written at the clear, not at turnComplete.
  st.t = 10000;
  say('Pressing one ');
  audio(); // 10000-10100
  say('now, and then I will wait.');
  audio();
  st.t = 10020;
  ws.receive({ toolCall: { functionCalls: [{ id: 'd1', name: 'send_dtmf', args: { digits: '1' } }] } });
  assert.equal(aiRows().at(-1).text, 'Pressing');
  assert.equal(aiRows().at(-1).cutOff, true);
  assert.equal(cuts().at(-1).keptChars, 8);
  const afterDtmf = aiRows().length;
  done();
  assert.equal(aiRows().length, afterDtmf, 'turnComplete adds nothing after the cut');

  // A goodbye cut by a barge-in does not hang up.
  st.t = 11000;
  say('Okay, goodbye. One more thing then.');
  audio(); audio(); // 11000-11200
  st.t = 11080;
  ws.receive({ serverContent: { interrupted: true } });
  assert.deepEqual([aiRows().at(-1).text, aiRows().at(-1).cutOff], ['Okay, goodbye.', true]);
  assert.equal(callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'), false, 'cut goodbye: no hangup');

  // Audio before the AI's first words while a caller row is open keeps its place in the line (Staff review).
  st.t = 11300;
  ws.receive({ serverContent: { inputTranscription: { text: 'Can you check the card please?' } } });
  audio(); audio(); audio(); // 11300-11600, before the words
  say('Sure, the card is under Alex Sample.');
  audio(); audio(); // to 11800
  st.t = 11550;
  ws.receive({ serverContent: { interrupted: true } });
  const early = aiRows().at(-1);
  assert.equal(early.cutOff, true);
  assert.ok(early.text.startsWith('Sure, the card') && early.text.length < 'Sure, the card is under Alex Sample.'.length, `about half kept: ${early.text}`);
  assert.equal(cuts().at(-1).playedMs, 250);
  const rowsNow = callRecord.transcript.filter((r) => r.speaker !== 'system');
  assert.deepEqual(rowsNow.slice(-2).map((r) => r.speaker), ['them', 'ai'], 'AI row after the caller row');

  // A goodbye the caller talks over with no clear does not hang up once heard (Staff review).
  st.t = 11850;
  say('Alright, goodbye!');
  audio(); // 11850-11950
  done();
  st.t = 11900;
  ws.receive({ serverContent: { inputTranscription: { text: 'Wait, one more thing.' } } });
  st.t = 11960;
  await sleep(400); // real time past the earlier row's start offset (row times use the real clock)
  assert.ok(aiRows().some((r) => r.text === 'Alright, goodbye!' && !r.cutOff), 'talked-over goodbye is still heard');
  assert.equal(callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'), false, 'talked-over goodbye: no hangup');

  // Goodbye: the farewell hangup is scheduled when the line is heard, then waits for the mark.
  st.t = 12000;
  say('Thanks, goodbye!');
  audio(); // 12000-12100 (DTMF tones queue ahead of it)
  done();
  assert.equal(callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'), false, 'goodbye not heard yet');
  st.t = 13000;
  await sleep(250);
  assert.equal(aiRows().at(-1).text, 'Thanks, goodbye!');
  assert.ok(callRecord.events.some((e) => e.type === 'farewell_hangup_scheduled'));
  const mark = twilioWs.sent.filter((m) => m.event === 'mark').at(-1);
  assert.ok(mark, 'hangup waits for a playback mark');
  twilioWs.receive({ event: 'mark', streamSid: 'MZ_CUT', mark: { name: mark.mark.name } });
  await sleep(40);
  assert.equal(hangups, 1);
  twilioWs.emit('close');
}

// AI line numbers: every AI transcript event carries `line`, so the app keeps one live row per line,
// even with two lines speaking at once. Partials, heard/cut finals and the empty final carry it.
{
  const st = { t: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const twilioWs = new MockWebSocket('wss://twilio.test/stream');
  twilioWs.readyState = WebSocket.OPEN;
  const sockets = [];
  const events = [];
  const callRecord = { callId: 'lines', callSid: 'CA_LINES', goal: 'Ask about a card', context: '', callerName: 'Alex Sample', transcript: [], events: [], errors: [] };
  const s = createGeminiSession({
    callRecord, apiKey: 'test-key', model: DEFAULT_GEMINI_LIVE_MODEL, voice: 'Charon', speakFirstDelayMs: 60000,
    firstTurnBackstopMs: 0, hangupAudioIdleMs: 0, now: () => st.t, onEvent: (e) => events.push(e),
    createWebSocket: () => { const ws = new MockWebSocket('wss://gemini.test'); sockets.push(ws); return ws; },
  });
  s.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_LINES', callSid: 'CA_LINES' } });
  const ws = sockets[0];
  ws.open();
  ws.receive({ setupComplete: {} });
  const chunk = Buffer.alloc(4800).toString('base64'); // 100 ms
  const audio = () => ws.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk } }] } } });
  const say = (text) => ws.receive({ serverContent: { outputTranscription: { text } } });
  const done = () => ws.receive({ serverContent: { turnComplete: true } });
  const ai = () => events.filter((e) => e.type === 'transcript' && e.speaker === 'ai');
  const since = (n) => ai().slice(n).map((e) => [e.partial, e.text, e.line]);

  // Line 1 still playing (pending) while line 2 speaks: different numbers; each final carries its own.
  st.t = 1000;
  say('First line ');
  say('here.');
  audio(); audio(); audio(); // 1000-1300
  done();
  say('Second line.');
  audio(); // queued 1300-1400
  assert.deepEqual(since(0), [[true, 'First line ', 1], [true, 'here.', 1], [true, 'Second line.', 2]]);
  done();
  st.t = 1400;
  await sleep(400); // heard timer was armed for 300 ms real time
  assert.deepEqual(since(3), [[false, 'First line here.', 1], [false, 'Second line.', 2]]);

  // Cut: the playing line's cut final and the never-started line's empty final keep their numbers.
  const n = ai().length;
  st.t = 2000;
  say('Third line goes on.');
  audio(); audio(); // 2000-2200
  done();
  say('Fourth.');
  audio(); // queued 2200-2300
  done();
  st.t = 2100;
  ws.receive({ serverContent: { interrupted: true } });
  assert.deepEqual(since(n).filter((e) => !e[0]), [[false, 'Third line', 3], [false, '', 4]]);

  // A cut open line that goes on after send_dtmf: later words are a new line with a new number.
  const m = ai().length;
  st.t = 3000;
  say('Pressing one ');
  audio(); // 3000-3100
  say('now, then wait.');
  audio();
  st.t = 3020;
  ws.receive({ toolCall: { functionCalls: [{ id: 'd1', name: 'send_dtmf', args: { digits: '1' } }] } });
  say('Waiting now.');
  audio();
  done();
  st.t = 4000;
  await sleep(700); // heard timer waits for the DTMF tones queued ahead of the line
  const after = since(m);
  assert.deepEqual(after.filter((e) => e[0]).map((e) => e[2]), [5, 5, 6], 'partials: line 5, then 6 after the cut');
  assert.deepEqual(after.filter((e) => !e[0]), [[false, 'Pressing', 5], [false, 'Waiting now.', 6]]);
  assert.equal(callRecord.transcript.some((r) => 'line' in r), false, 'line is an event field, not a record field');
  twilioWs.emit('close');
}

console.log('All Gemini bridge tests passed!');
