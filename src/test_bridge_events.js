import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { linearToMulawSample } from './audio.js';
import {
  createGeminiBridge,
  createGeminiSession,
  scrubSecretText,
} from './gemini_bridge.js';
import { DEFAULT_GEMINI_LIVE_MODEL } from './config.js';

const secret = 'abc123secret';
const keyUrl = `wss://example.test/ws?key=${secret}`;
const blinded = Buffer.from('blind-value').toString('base64');
const pinValue = 'do-not-send';

assert.equal(scrubSecretText(`failed ${keyUrl}`).includes(secret), false);
assert.match(scrubSecretText(`failed ${keyUrl}`), /key=\[redacted\]/);
const aiza = 'AI' + 'za' + 'abcdefghij1234567890';
assert.equal(scrubSecretText(`bad ${aiza}`).includes(aiza), false);

class MockWS extends EventEmitter {
  constructor() {
    super();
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

const record = () => ({
  callId: 'events',
  goal: 'ping',
  context: '',
  callerName: 'Alex',
  transcript: [],
  events: [],
  errors: [],
});

assert.throws(
  () =>
    createGeminiSession({
      callRecord: record(),
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      promptFields: { pin: pinValue },
      createWebSocket: () => {
        throw new Error('socket should not open');
      },
    }),
  (err) => {
    assert.match(err.message, /pin/);
    assert.equal(err.message.includes(pinValue), false);
    return true;
  }
);

assert.throws(
  () =>
    createGeminiSession({
      callRecord: record(),
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      fieldOverrides: { fullSsn: true },
      createWebSocket: () => {
        throw new Error('socket should not open');
      },
    }),
  /full_ssn/
);

// bargeIn off: talk-over does not clear. interrupt() does. Later caller speech still opens activity.
{
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  let t = 0;
  const twilioWs = new MockWS();
  twilioWs.readyState = WebSocket.OPEN;
  let ws = null;
  const session = createGeminiSession({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    bargeIn: false,
    now: () => t,
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_OFF', callSid: 'CA_OFF' } });
  ws.open();
  assert.equal(ws.sent[0].setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
  ws.receive({ setupComplete: {} });
  const push = (payload, ms) => {
    const steps = Math.max(1, Math.round(ms / 20));
    for (let i = 0; i < steps; i++) {
      t += 20;
      twilioWs.receive({ event: 'media', media: { payload } });
    }
  };
  ws.receive({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  push(loud, 1600);
  assert.equal(twilioWs.sent.filter((m) => m.event === 'clear').length, 0, 'barge-in off does not clear');
  assert.equal(ws.sent.filter((m) => m.realtimeInput?.activityStart).length, 0, 'barge-in off does not open activity');
  session.interrupt();
  assert.equal(twilioWs.sent.filter((m) => m.event === 'clear').length, 1, 'interrupt clears playback');
  assert.ok(ws.sent.some((m) => m.realtimeInput?.activityStart), 'interrupt opens the caller activity');
  ws.receive({ serverContent: { turnComplete: true } });
  t += 1000;
  push(quiet, 200);
  const starts = ws.sent.filter((m) => m.realtimeInput?.activityStart).length;
  push(loud, 200);
  assert.ok(
    ws.sent.filter((m) => m.realtimeInput?.activityStart).length > starts,
    'local VAD still sends activityStart when the bot is quiet'
  );
  session.close();
}

// Events: live transcript, state, tools, setup, scrubbed errors, counters. Blind audio stays off Gemini.
{
  const events = [];
  const played = [];
  let ws = null;
  const callRecord = record();
  const session = createGeminiBridge({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    bargeIn: false,
    onEvent: (event) => events.push(event),
    extraTools: [
      {
        name: 'transfer_to_user',
        description: 'Hand the call to the user.',
        parameters: { type: 'OBJECT', properties: { rep_name: { type: 'STRING' } } },
      },
      {
        name: 'request_user_input',
        description: 'Ask the user for a missing fact.',
        parameters: { type: 'OBJECT', properties: { field_type: { type: 'STRING' } } },
      },
    ],
    onToolCall: (call) => {
      if (call.name === 'transfer_to_user' || call.name === 'request_user_input') return { defer: true };
    },
    transport: {
      sendAudio(payload) {
        played.push(payload);
      },
      clear() {},
      isOpen: () => true,
    },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  const names = ws.sent[0].setup.tools[0].functionDeclarations.map((tool) => tool.name);
  assert.ok(names.includes('transfer_to_user'));
  assert.ok(names.includes('request_user_input'));
  ws.receive({ setupComplete: {} });
  assert.ok(events.some((event) => event.type === 'setup_complete'));
  assert.ok(events.some((event) => event.type === 'state' && event.geminiReady === true));

  const silent = Buffer.alloc(160, linearToMulawSample(0)).toString('base64');
  for (let i = 0; i < 5; i++) session.pushMulaw8k(silent);
  assert.ok(events.some((event) => event.type === 'counters' && event.audioBatchesSent >= 1));

  ws.receive({ serverContent: { inputTranscription: { text: 'hello' } } });
  const partialAt = events.findIndex((event) => event.type === 'transcript' && event.partial && event.text === 'hello');
  assert.ok(partialAt >= 0, 'transcript partial is emitted before the turn ends');
  assert.equal(callRecord.transcript.length, 0, 'the call log still waits for the turn');

  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(800, i * 2);
  ws.receive({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  assert.ok(events.some((event) => event.type === 'counters' && event.modelAudioFrames >= 1));
  assert.equal(played.length, 1);

  ws.receive({ serverContent: { turnComplete: true } });
  const doneAt = events.findIndex((event) => event.type === 'counters' && event.turnComplete >= 1);
  assert.ok(doneAt > partialAt, 'turnComplete counter comes after the live transcript');
  assert.ok(events.some((event) => event.type === 'transcript' && event.partial === false && event.text === 'hello'));
  assert.equal(session.counters().inputTranscriptions, 1);
  assert.equal(session.counters().turnComplete, 1);

  ws.receive({
    toolCall: { functionCalls: [{ id: 'phase1', name: 'set_phase', args: { phase: 'human' } }] },
  });
  assert.ok(events.some((event) => event.type === 'state' && event.phase === 'human'));
  assert.ok(events.some((event) => event.type === 'tool_call' && event.name === 'set_phase'));

  ws.receive({
    toolCall: {
      functionCalls: [{ id: 'hand1', name: 'transfer_to_user', args: { rep_name: 'Sam' } }],
    },
  });
  assert.ok(events.some((event) => event.type === 'tool_call' && event.name === 'transfer_to_user'));
  assert.equal(
    ws.sent.filter((message) => message.toolResponse?.functionResponses?.some((row) => row.id === 'hand1')).length,
    0,
    'a deferred tool waits for replyTool'
  );
  session.replyTool({ id: 'hand1', name: 'transfer_to_user', response: { status: 'alerting_user' } });
  assert.ok(ws.sent.some((message) => message.toolResponse?.functionResponses?.some((row) => row.id === 'hand1')));

  assert.throws(
    () => session.replyTool({ id: 'pin1', name: 'request_user_input', response: { pin: pinValue } }),
    (err) => {
      assert.match(err.message, /pin/);
      assert.equal(err.message.includes(pinValue), false);
      return true;
    }
  );
  assert.equal(JSON.stringify(ws.sent).includes(pinValue), false);
  assert.equal(JSON.stringify(callRecord).includes(pinValue), false);

  session.playLineAudio(blinded);
  assert.ok(played.includes(blinded), 'blind audio plays on the line');
  assert.equal(JSON.stringify(ws.sent).includes(blinded), false, 'blind audio is not sent to Gemini');
  assert.equal(JSON.stringify(callRecord.transcript).includes(blinded), false);
  assert.equal(JSON.stringify(callRecord.events).includes(blinded), false);
  assert.equal(JSON.stringify(events).includes(blinded), false);

  ws.receive({ error: { code: 400, message: `bad ${keyUrl}` } });
  ws.emit('error', new Error(`connect failed ${keyUrl}`));
  const logged = [...callRecord.errors.map((error) => error.message), ...events.filter((event) => event.type === 'error').map((event) => event.message)];
  assert.ok(logged.some((message) => message.includes('[redacted]')));
  assert.equal(logged.some((message) => message.includes(secret)), false);
  assert.ok(events.some((event) => event.type === 'error' && event.code === 400));

  ws.close(1007, Buffer.from(`key=${secret}`));
  assert.ok(callRecord.errors.some((error) => error.code === 1007 && !String(error.message).includes(secret)));
  assert.ok(events.some((event) => event.type === 'error' && event.code === 1007));
  session.close();
}

console.log('Bridge events and barge-in off passed.');
