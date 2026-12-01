import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { attachGeminiBridge, classifyNonSpeech, createGeminiSession } from './gemini_bridge.js';
import { linearToMulawSample } from './audio.js';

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
    model: 'gemini-live-test',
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
  const vad = geminiWs.sent[0].setup?.realtimeInputConfig?.automaticActivityDetection;
  assert.deepEqual(vad, {
    disabled: false,
    prefixPaddingMs: 200,
    silenceDurationMs: 450,
    endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
    startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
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
  assert.equal(updates, 2);

  // Real speech from 'them' is logged
  geminiWs.receive({ serverContent: { inputTranscription: { text: 'Thanks for holding.' } } });
  geminiWs.receive({ serverContent: { turnComplete: true } });
  assert.equal(callRecord.transcript.length, 2);
  assert.deepEqual(
    { speaker: callRecord.transcript[1].speaker, text: callRecord.transcript[1].text },
    { speaker: 'them', text: 'Thanks for holding.' }
  );
  assert.equal(updates, 3);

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
    model: 'gemini-live-test',
    voice: 'Charon',
    speakFirstDelayMs: 0,
    createWebSocket: (url) => {
      geminiWs = new MockWebSocket(url);
      return geminiWs;
    },
  });

  // Gemini opens and completes setup BEFORE Twilio even attaches
  geminiWs.open();
  assert.equal(geminiWs.sent[0].setup?.generationConfig?.thinkingConfig?.thinkingBudget, -1);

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

console.log('All Gemini bridge tests passed!');
