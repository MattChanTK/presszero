import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { linearToMulawSample, synthesizeDtmfMulawChunks } from './audio.js';
import {
  createGeminiBridge,
  ENGINE_PHONE_RULES,
  createGeminiSession,
  REPLY_NOW_TEXT,
  scrubSecretText,
} from './gemini_bridge.js';
import { DEFAULT_GEMINI_LIVE_MODEL } from './config.js';
import { PHASE_ASK_TEXT, UNHEARD_TURN_TEXT } from './liveness.js';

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

// set_phase human right after a person spoke sends a reply-now note; otherwise nothing.
{
  const record0 = record();
  let refuseEnd = false;
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const quiet = Buffer.alloc(160, 0xff).toString('base64');
  let t = 0;
  const twilioWs = new MockWS();
  twilioWs.readyState = WebSocket.OPEN;
  let ws = null;
  const session = createGeminiSession({
    callRecord: record0,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    bargeIn: false,
    now: () => t,
    onToolCall: ({ name }) => (name === 'end_call' && refuseEnd ? { response: { error: 'not now' } } : undefined),
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_PH', callSid: 'CA_PH' } });
  ws.open();
  ws.receive({ setupComplete: {} });
  const push = (payload, ms) => {
    for (let i = 0; i < Math.max(1, Math.round(ms / 20)); i++) {
      t += 20;
      twilioWs.receive({ event: 'media', media: { payload } });
    }
  };
  const phaseReply = (id) =>
    ws.sent.flatMap((m) => m.toolResponse?.functionResponses ?? []).find((row) => row.id === id);
  const replyNotes = () =>
    ws.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === REPLY_NOW_TEXT).length;

  ws.receive({ toolCall: { functionCalls: [{ id: 'ph0', name: 'set_phase', args: { phase: 'human' } }] } });
  assert.equal(phaseReply('ph0').scheduling, 'SILENT', 'nobody spoke: nothing is owed, stay silent');
  assert.equal(replyNotes(), 0, 'no reply-now note when nothing is owed');
  ws.receive({ toolCall: { functionCalls: [{ id: 'ph0b', name: 'set_phase', args: { phase: 'ivr' } }] } });

  push(loud, 600);
  push(quiet, 1500);
  ws.receive({ toolCall: { functionCalls: [{ id: 'ph1', name: 'set_phase', args: { phase: 'human' } }] } });
  assert.equal(phaseReply('ph1').scheduling, 'SILENT');
  assert.equal(replyNotes(), 1, 'the person is owed a reply: the model is told to answer now');

  ws.receive({ toolCall: { functionCalls: [{ id: 'ph2', name: 'set_phase', args: { phase: 'hold' } }] } });
  assert.equal(phaseReply('ph2').scheduling, 'SILENT', 'hold stays silent');
  assert.equal(replyNotes(), 1, 'hold sends no note');

  ws.receive({ toolCall: { functionCalls: [{ id: 'ph2b', name: 'set_phase', args: { phase: 'ivr' } }] } });
  push(loud, 600);
  push(quiet, 1500);
  ws.receive({
    toolCall: {
      functionCalls: [
        { id: 'ack3', name: 'ack', args: {} },
        { id: 'ph3', name: 'set_phase', args: { phase: 'human' } },
      ],
    },
  });
  assert.equal(replyNotes(), 2, 'an ack earlier in the same batch does not hide the owed reply');
  assert.ok(record0.events.some((event) => event.type === 'reply_now_note'));
  assert.ok(record0.events.some((event) => event.type === 'tool_reply' && event.name === 'set_phase' && event.scheduling === 'SILENT'));
  ws.receive({ serverContent: { turnComplete: true } });
  assert.deepEqual(record0.events.filter((event) => event.type === 'model_turn').map((event) => event.spoken), [false]);

  // An end_call the app refused does not end the call: the note still goes.
  refuseEnd = true;
  ws.receive({ toolCall: { functionCalls: [{ id: 'ph3b', name: 'set_phase', args: { phase: 'ivr' } }] } });
  push(loud, 600);
  push(quiet, 1500);
  ws.receive({
    toolCall: {
      functionCalls: [
        { id: 'ph3c', name: 'set_phase', args: { phase: 'human' } },
        { id: 'end3c', name: 'end_call', args: { reason: 'done', summary: 'x' } },
      ],
    },
  });
  assert.equal(replyNotes(), 3, 'a refused end_call does not block the note');
  refuseEnd = false;

  // set_phase human and end_call in one batch: no "reply now" after "do not speak again".
  ws.receive({ toolCall: { functionCalls: [{ id: 'ph4', name: 'set_phase', args: { phase: 'ivr' } }] } });
  push(loud, 600);
  push(quiet, 1500);
  ws.receive({
    toolCall: {
      functionCalls: [
        { id: 'ph5', name: 'set_phase', args: { phase: 'human' } },
        { id: 'end5', name: 'end_call', args: { reason: 'done', summary: 'x' } },
      ],
    },
  });
  assert.equal(replyNotes(), 3, 'no reply-now note when the batch ends the call');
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
  assert.ok(session.counters().modelAudioFrames >= 1);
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

assert.throws(
  () =>
    createGeminiSession({
      callRecord: record(),
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      extraTools: [{ name: 'send_dtmf', description: 'nope' }],
      createWebSocket: () => {
        throw new Error('socket should not open');
      },
    }),
  /collides with a built-in/
);

// toolWording: an app's own wording for a built-in tool replaces the engine's; names stay, the engine still runs it.
{
  let ws = null;
  const session = createGeminiSession({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    toolWording: {
      end_call: { description: 'App wording for end_call.' },
      set_speaker_name: {
        description: 'App wording for set_speaker_name.',
        parameters: { type: 'OBJECT', properties: { name: { type: 'STRING' }, is_person: { type: 'BOOLEAN' } }, required: ['name', 'is_person'] },
      },
    },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start?.({ streamSid: 'local' });
  ws.open();
  const declarations = ws.sent[0].setup.tools[0].functionDeclarations;
  const byName = Object.fromEntries(declarations.map((tool) => [tool.name, tool]));
  assert.equal(byName.end_call.description, 'App wording for end_call.');
  assert.deepEqual(byName.end_call.parameters.required, ['reason', 'summary'], 'parameters kept when not given');
  assert.equal(byName.set_speaker_name.description, 'App wording for set_speaker_name.');
  assert.ok(byName.set_speaker_name.parameters.properties.is_person);
  assert.match(byName.send_dtmf.description, /keypad/, 'tools without wording keep the engine text');
  assert.equal(declarations.filter((tool) => tool.name === 'end_call').length, 1);
  session.close?.();
}

for (const [toolWording, error] of [
  [{ hang_up: { description: 'x' } }, /names no built-in tool: hang_up/],
  [{ send_dtmf: { parameters: { type: 'OBJECT', properties: {} } } }, /must keep "digits"/],
  [{ end_call: { description: '  ' } }, /non-empty string/],
  [{ end_call: { parameters: 'nope' } }, /must be an object/],
  [{ end_call: { parameters: null } }, /must be an object/],
  [{ send_dtmf: { parameters: { type: 'OBJECT', properties: { digits: 'yes' } } } }, /must keep "digits"/],
]) {
  assert.throws(
    () =>
      createGeminiSession({
        callRecord: record(),
        apiKey: 'test-key',
        model: DEFAULT_GEMINI_LIVE_MODEL,
        voice: 'Charon',
        toolWording,
        createWebSocket: () => {
          throw new Error('socket should not open');
        },
      }),
    error
  );
}

// A bare interrupt only clears playback. It does not open an empty activity or apologize.
{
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
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_INT', callSid: 'CA_INT' } });
  ws.open();
  ws.receive({ setupComplete: {} });
  session.interrupt();
  assert.equal(twilioWs.sent.filter((message) => message.event === 'clear').length, 1);
  assert.equal(ws.sent.filter((message) => message.realtimeInput?.activityStart).length, 0);
  assert.equal(ws.sent.filter((message) => message.clientContent).length, 0);
  session.close();
}

// field_type naming a hard-blocked field is rejected, value and all.
{
  let ws = null;
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    onToolCall: () => ({ defer: true }),
    extraTools: [{ name: 'request_user_input', description: 'ask', parameters: { type: 'OBJECT', properties: {} } }],
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({ toolCall: { functionCalls: [{ id: 'p1', name: 'request_user_input', args: { field_type: 'zip' } }] } });
  assert.throws(
    () => session.replyTool({ id: 'p1', name: 'request_user_input', response: { field_type: 'pin', value: pinValue } }),
    (err) => {
      assert.match(err.message, /pin/);
      assert.equal(err.message.includes(pinValue), false);
      return true;
    }
  );
  assert.equal(JSON.stringify(ws.sent).includes(pinValue), false);
  session.close();
}

// Fresh reconnect drops a deferred reply. Resume queues it until setupComplete.
{
  const fresh = [];
  let freshWs = null;
  const freshEvents = [];
  const freshSession = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    onEvent: (event) => freshEvents.push(event),
    onToolCall: (call) => (call.name === 'transfer_to_user' ? { defer: true } : undefined),
    extraTools: [{ name: 'transfer_to_user', description: 'hand off', parameters: { type: 'OBJECT', properties: {} } }],
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      freshWs = new MockWS();
      fresh.push(freshWs);
      return freshWs;
    },
  });
  freshSession.start({ streamSid: 'local' });
  freshWs.open();
  freshWs.receive({ setupComplete: {} });
  freshWs.receive({ toolCall: { functionCalls: [{ id: 't1', name: 'transfer_to_user', args: { rep_name: 'Sam' } }] } });
  freshWs.close(1011, Buffer.from('unavailable'));
  assert.equal(fresh.length, 2);
  assert.equal(
    freshSession.replyTool({ id: 't1', name: 'transfer_to_user', response: { status: 'alerting_user' } }),
    false
  );
  assert.ok(freshEvents.some((event) => event.type === 'tool_cancelled' && event.id === 't1'));
  assert.equal(JSON.stringify(fresh[0].sent).includes('alerting_user'), false);
  assert.equal(JSON.stringify(fresh[1].sent).includes('alerting_user'), false);
  freshSession.close();

  const resumed = [];
  let resumeWs = null;
  const resumeEvents = [];
  const resumeSession = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    onEvent: (event) => resumeEvents.push(event),
    onToolCall: (call) => (call.name === 'transfer_to_user' ? { defer: true } : undefined),
    extraTools: [{ name: 'transfer_to_user', description: 'hand off', parameters: { type: 'OBJECT', properties: {} } }],
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      resumeWs = new MockWS();
      resumed.push(resumeWs);
      return resumeWs;
    },
  });
  resumeSession.start({ streamSid: 'local' });
  resumeWs.open();
  resumeWs.receive({ setupComplete: {} });
  resumeWs.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'h1' } });
  resumeWs.receive({ toolCall: { functionCalls: [{ id: 't1', name: 'transfer_to_user', args: { rep_name: 'Sam' } }] } });
  resumeWs.close(1006, Buffer.from('away'));
  assert.equal(resumed.length, 2);
  assert.equal(
    resumeSession.replyTool({ id: 't1', name: 'transfer_to_user', response: { status: 'alerting_user' } }),
    false
  );
  assert.ok(resumeEvents.some((event) => event.type === 'tool_reply' && event.queued === true && event.id === 't1'));
  resumed[1].open();
  resumed[1].receive({ setupComplete: {} });
  assert.ok(
    resumed[1].sent.some((message) => message.toolResponse?.functionResponses?.some((row) => row.id === 't1')),
    'resume sends the queued tool result after setup'
  );
  resumeSession.close();
}

// Blind playback clears model audio and caller echo during the clip is not a Gemini turn.
{
  let t = 0;
  const trace = [];
  let ws = null;
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const clip = Buffer.alloc(3200, linearToMulawSample(5000)).toString('base64');
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    bargeIn: false,
    now: () => t,
    transport: {
      sendAudio(payload) {
        trace.push(['audio', payload]);
      },
      clear() {
        trace.push(['clear']);
      },
      isOpen: () => true,
    },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  ws.receive({ setupComplete: {} });
  const before = ws.sent.filter((message) => message.realtimeInput?.audio).length;
  session.playLineAudio(clip);
  assert.deepEqual(trace[0], ['clear']);
  assert.equal(trace[1][0], 'audio');
  for (let i = 0; i < 10; i++) {
    t += 20;
    session.pushMulaw8k(loud);
  }
  assert.equal(ws.sent.filter((message) => message.realtimeInput?.activityStart).length, 0);
  assert.equal(ws.sent.filter((message) => message.realtimeInput?.audio).length, before);
  session.close();
}

// A deferred tool holds off a check-in.
{
  let t = 0;
  let ws = null;
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const session = createGeminiSession({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    theirSilenceMs: 40,
    modelBusyWindowMs: 0,
    probeAfterMs: 60000,
    now: () => t,
    onToolCall: (call) => (call.name === 'transfer_to_user' ? { defer: true } : undefined),
    extraTools: [{ name: 'transfer_to_user', description: 'hand off', parameters: { type: 'OBJECT', properties: {} } }],
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  const twilioWs = new MockWS();
  twilioWs.readyState = WebSocket.OPEN;
  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_HOLD', callSid: 'CA_HOLD' } });
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  ws.receive({ serverContent: { turnComplete: true } });
  ws.receive({ toolCall: { functionCalls: [{ id: 't9', name: 'transfer_to_user', args: {} }] } });
  t += 500;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(ws.sent.filter((message) => message.clientContent).length, 0, 'deferred tool blocks the check-in');
  session.close();
}

// Chunked blind audio clears once and stays gated for the whole clip.
{
  let t = 0;
  const trace = [];
  let ws = null;
  const chunks = synthesizeDtmfMulawChunks('1234');
  assert.ok(chunks.length > 10);
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    bargeIn: false,
    now: () => t,
    transport: {
      sendAudio(payload) {
        trace.push(['audio', payload]);
      },
      clear() {
        trace.push(['clear']);
      },
      isOpen: () => true,
    },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  ws.receive({ setupComplete: {} });
  let totalMs = 0;
  for (const chunk of chunks) {
    session.playLineAudio(chunk);
    totalMs += Math.max(20, Math.ceil(Buffer.from(chunk, 'base64').length / 8));
  }
  assert.equal(trace.filter((row) => row[0] === 'clear').length, 1);
  assert.equal(trace.filter((row) => row[0] === 'audio').length, chunks.length);
  t = Math.floor(totalMs / 2);
  const before = ws.sent.filter((message) => message.realtimeInput?.audio).length;
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  for (let i = 0; i < 10; i++) {
    t += 20;
    session.pushMulaw8k(loud);
  }
  assert.equal(ws.sent.filter((message) => message.realtimeInput?.audio).length, before);
  assert.equal(ws.sent.filter((message) => message.realtimeInput?.activityStart).length, 0);
  session.close();
}

// A deferred tool times out instead of holding the line forever.
{
  const events = [];
  let ws = null;
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    deferMaxMs: 30,
    onEvent: (event) => events.push(event),
    onToolCall: () => ({ defer: true }),
    extraTools: [{ name: 'transfer_to_user', description: 'hand off', parameters: { type: 'OBJECT', properties: {} } }],
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({ toolCall: { functionCalls: [{ id: 'slow', name: 'transfer_to_user', args: {} }] } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(events.some((event) => event.type === 'tool_cancelled' && event.id === 'slow' && event.reason === 'timeout'));
  assert.ok(
    ws.sent.some((message) =>
      message.toolResponse?.functionResponses?.some((row) => row.id === 'slow' && row.response?.error)
    )
  );
  session.close();
}

// App hooks: a prompt function per connect, hidden turns, shared phase, quiet console.
{
  const events = [];
  const prompts = [];
  let ws = null;
  const printed = [];
  const realLog = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try {
    const session = createGeminiBridge({
      callRecord: record(),
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      logTranscripts: false,
      silenceCheckIns: false,
      systemInstruction: (info) => {
        prompts.push(info);
        return `APP PROMPT resuming=${info.resuming}`;
      },
      onEvent: (event) => events.push(event),
      transport: { sendAudio() {}, clear() {}, isOpen: () => true },
      createWebSocket: () => {
        ws = new MockWS();
        return ws;
      },
    });
    session.start({ streamSid: 'local' });
    assert.equal(session.sendHiddenTurn('too early'), false, 'not ready yet');
    ws.open();
    // The app prompt comes first, then the engine rules it left out.
    const sent = ws.sent[0].setup.systemInstruction.parts[0].text;
    assert.ok(sent.startsWith('APP PROMPT resuming=false\n\n## Engine Rules\n'), sent);
    for (const rule of Object.values(ENGINE_PHONE_RULES)) assert.ok(sent.includes(rule), rule);
    assert.ok(sent.endsWith(Object.values(ENGINE_PHONE_RULES).at(-1)), 'the rules end the prompt');
    assert.deepEqual(prompts[0], { resumeTranscript: '', phase: 'ivr', resuming: false });
    ws.receive({ setupComplete: {} });

    assert.equal(session.sendHiddenTurn('note from the app'), true);
    assert.equal(ws.sent.at(-1).clientContent.turns[0].parts[0].text, 'note from the app');
    assert.equal(session.sendHiddenTurn(''), false);

    assert.equal(session.phase(), 'ivr');
    assert.equal(session.setPhase('human'), true);
    assert.equal(session.phase(), 'human');
    assert.ok(events.some((event) => event.type === 'state' && event.phase === 'human'));
    assert.equal(session.setPhase('nonsense'), false);
    assert.equal(session.phase(), 'human');

    ws.receive({ serverContent: { inputTranscription: { text: 'my account number is spoken here' } } });
    ws.receive({ serverContent: { turnComplete: true } });
    assert.ok(events.some((event) => event.type === 'transcript' && !event.partial && /account number/.test(event.text)));
    assert.equal(printed.some((line) => /account number/.test(line)), false, 'spoken words stay out of the console');
    session.close();
  } finally {
    console.log = realLog;
  }
}

// Prompt function on a fresh reconnect: resuming, the live phase, and the conversation so far.
{
  const sockets = [];
  const prompts = [];
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    logTranscripts: false,
    systemInstruction: (info) => {
      prompts.push(info);
      return `APP PROMPT\n${info.resumeTranscript}`;
    },
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      const ws = new MockWS();
      sockets.push(ws);
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  sockets[0].open();
  sockets[0].receive({ setupComplete: {} });
  assert.equal(session.setPhase('human'), true);
  sockets[0].receive({ serverContent: { inputTranscription: { text: 'Pizza please' }, turnComplete: true } });
  sockets[0].close(1007, Buffer.from('CONTENT_TYPE_AUDIO'));
  assert.equal(sockets.length, 2, '1007 opens a fresh session');
  sockets[1].open();
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].resuming, true);
  assert.equal(prompts[1].phase, 'human');
  assert.match(prompts[1].resumeTranscript, /Pizza please/);
  assert.match(sockets[1].sent[0].setup.systemInstruction.parts[0].text, /^APP PROMPT\n[\s\S]*Pizza please/);
  session.close();
}

// A prompt function that returns '' or throws: no uncaught exception, an error event, the built-in prompt.
for (const broken of [() => '', () => { throw new Error('boom'); }]) {
  const events = [];
  let ws = null;
  const callRecord = record();
  const realError = console.error;
  console.error = () => {};
  try {
    const session = createGeminiBridge({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      systemInstruction: broken,
      onEvent: (event) => events.push(event),
      transport: { sendAudio() {}, clear() {}, isOpen: () => true },
      createWebSocket: () => {
        ws = new MockWS();
        return ws;
      },
    });
    session.start({ streamSid: 'local' });
    assert.doesNotThrow(() => ws.open());
    assert.match(ws.sent[0].setup.systemInstruction.parts[0].text, /## Call Goal/, 'built-in prompt is used');
    assert.ok(events.some((event) => event.type === 'error' && event.source === 'app'));
    assert.ok(callRecord.errors.some((row) => row.source === 'app'));
    assert.equal(JSON.stringify(events).includes('boom'), false, 'the thrown message is not passed on');
    session.close();
  } finally {
    console.error = realError;
  }
}

// A string systemInstruction gets the engine rules appended too.
{
  let ws = null;
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    logTranscripts: false,
    silenceCheckIns: false,
    systemInstruction: 'STRING PROMPT',
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  const text = ws.sent[0].setup.systemInstruction.parts[0].text;
  assert.ok(text.startsWith('STRING PROMPT\n\n## Engine Rules\n'), text);
  for (const rule of Object.values(ENGINE_PHONE_RULES)) assert.ok(text.includes(rule), rule);
  session.close();
}

// The model never calls set_phase('human'): after two back-and-forths in ivr, liveness sends a
// phase_ask probe once the model is idle; the model's set_phase answer is tagged `check`.
// Then a transfer back to a menu: the model sets ivr and the call is back in ivr.
// phaseAskExchanges: 0 never asks.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
for (const [label, options, asks] of [
  ['default', {}, 1],
  ['off', { phaseAskExchanges: 0 }, 0],
]) {
  let ws = null;
  const callRecord = record();
  const realLog = console.log;
  console.log = () => {};
  try {
    const session = createGeminiBridge({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      logTranscripts: false,
      silenceCheckIns: false,
      modelBusyWindowMs: 40,
      callerEndQuietMs: 40,
      transport: { sendAudio() {}, clear() {}, isOpen: () => true },
      createWebSocket: () => {
        ws = new MockWS();
        return ws;
      },
      ...options,
    });
    session.start({ streamSid: 'local' });
    ws.open();
    ws.receive({ setupComplete: {} });
    const askCount = () => ws.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === PHASE_ASK_TEXT).length;
    // Live-call order: their words arrive with no turnComplete; their turn flushes when the
    // model's answer starts; the model's turnComplete ends its answer.
    ws.receive({ serverContent: { outputTranscription: { text: 'I am calling to book a flight.' }, turnComplete: true } });
    ws.receive({ serverContent: { inputTranscription: { text: 'Hi, how can I help?' } } });
    await wait(100); // their turn ends (callerEndQuietMs) before the model answers, as on a call
    ws.receive({ serverContent: { outputTranscription: { text: 'Japan, please.' } } });
    ws.receive({ serverContent: { turnComplete: true } });
    ws.receive({ serverContent: { inputTranscription: { text: 'Sure, what dates?' } } });
    await wait(100);
    ws.receive({ serverContent: { outputTranscription: { text: 'Next Friday.' } } });
    assert.equal(askCount(), 0, `${label}: never asks while the model is answering`);
    ws.receive({ serverContent: { turnComplete: true } });
    assert.equal(askCount(), 0, `${label}: waits for liveness, not sent inline`);
    await wait(300);
    assert.equal(askCount(), asks, `${label}: phase ask sent once the model is idle`);
    assert.equal(callRecord.events.filter((e) => e.type === 'probe_sent' && e.kind === 'phase_ask').length, asks, `${label}: ask logged`);
    assert.equal(session.phase(), 'ivr', `${label}: the engine never sets the phase itself`);
    await wait(150);
    assert.equal(askCount(), asks, `${label}: asked once, not again`);
    if (asks) {
      ws.receive({ toolCall: { functionCalls: [{ id: 'p1', name: 'set_phase', args: { phase: 'human' } }] } });
      assert.equal(session.phase(), 'human');
      assert.ok(callRecord.events.some((e) => e.type === 'phase_change' && e.to === 'human' && e.source === 'check'), 'answer to the ask is tagged check');
      // Transferred back to a menu or queue: the model moves the call back to ivr.
      ws.receive({ serverContent: { inputTranscription: { text: 'Please hold while I transfer you. For billing, press 1.' } } });
      ws.receive({ toolCall: { functionCalls: [{ id: 'p2', name: 'set_phase', args: { phase: 'ivr' } }] } });
      assert.equal(session.phase(), 'ivr', 'human -> ivr after a transfer back to a menu');
      assert.ok(callRecord.events.some((e) => e.type === 'phase_change' && e.from === 'human' && e.to === 'ivr'), 'human -> ivr logged');
    }
    session.close();
  } finally {
    console.log = realLog;
  }
}

// A turn muted from its first words ("{pause} Yes, this is Alex") was never heard: not in the
// transcript, not shown, logged by length only. A leading blank delta does not let it through.
{
  const events = [];
  let ws = null;
  const callRecord = record();
  const realLog = console.log;
  console.log = () => {};
  try {
    const session = createGeminiBridge({
      callRecord,
      apiKey: 'test-key',
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voice: 'Charon',
      speakFirstDelayMs: 60000,
      logTranscripts: false,
      onEvent: (event) => events.push(event),
      transport: { sendAudio() {}, clear() {}, isOpen: () => true },
      createWebSocket: () => {
        ws = new MockWS();
        return ws;
      },
    });
    session.start({ streamSid: 'local' });
    ws.open();
    ws.receive({ setupComplete: {} });
    ws.receive({ serverContent: { outputTranscription: { text: ' ' } } });
    ws.receive({ serverContent: { outputTranscription: { text: '{pause} Yes, this is Alex' } } });
    ws.receive({ serverContent: { turnComplete: true } });
    assert.equal(callRecord.transcript.some((t) => t.speaker === 'ai'), false, 'muted mixed turn is not in the transcript');
    assert.equal(events.some((e) => e.type === 'transcript' && e.speaker === 'ai'), false, 'nor on screen');
    const dropped = callRecord.events.find((e) => e.type === 'stage_direction_dropped');
    assert.ok(dropped && dropped.chars > 0, 'dropped turn is logged');
    assert.equal(JSON.stringify(dropped).includes('Alex'), false, 'by length only');
    await wait(2300); // model idle: liveness tells it the muted turn was not heard
    assert.equal(ws.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === UNHEARD_TURN_TEXT).length, 1, 'model is told its turn was not heard');
    ws.receive({ serverContent: { outputTranscription: { text: 'Hello, this is Alex.' }, turnComplete: true } });
    assert.ok(callRecord.transcript.some((t) => t.speaker === 'ai' && t.text === 'Hello, this is Alex.'), 'the next turn is heard and kept');
    session.close();
  } finally {
    console.log = realLog;
  }
}

// setHearing / setSpeaking: the app's floor switches keep the session up.
{
  const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  const callRecord = record();
  const events = [];
  const lineAudio = [];
  let t = 0;
  let ws = null;
  const session = createGeminiBridge({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    logTranscripts: false,
    now: () => t,
    onEvent: (event) => events.push(event),
    transport: { sendAudio: (payload) => lineAudio.push(payload), clear() {}, isOpen: () => true },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  ws.receive({ setupComplete: {} });
  const audioSent = () => ws.sent.filter((m) => m.realtimeInput?.audio).length;
  const push = (frames) => {
    for (let i = 0; i < frames; i++) {
      t += 20;
      session.pushMulaw8k(loud);
    }
  };

  assert.equal(session.hearing(), true);
  assert.equal(session.speaking(), true);
  push(20);
  assert.ok(audioSent() > 0, 'hearing: caller audio reaches Gemini');
  assert.ok(ws.sent.some((m) => m.realtimeInput?.activityStart), 'caller activity opened');

  // Deaf
  assert.equal(session.setHearing(false), true);
  assert.equal(session.setHearing(false), false, 'no change, no event');
  assert.ok(ws.sent.at(-1).realtimeInput?.activityEnd, 'deafen closes the open activity');
  const sentBeforeDeaf = ws.sent.length;
  push(200);
  ws.receive({ serverContent: { inputTranscription: { text: 'your pin is 4 8 2 1' } } });
  ws.receive({ serverContent: { turnComplete: true } });
  assert.equal(ws.sent.length, sentBeforeDeaf, 'deaf: nothing at all goes to Gemini');
  assert.equal(JSON.stringify(callRecord).includes('4 8 2 1'), false, 'deaf: late transcript not in the record');
  assert.equal(JSON.stringify(events).includes('4 8 2 1'), false, 'deaf: nor on screen');
  assert.equal(ws.readyState, WebSocket.OPEN, 'session stays up');
  assert.deepEqual(events.filter((e) => e.type === 'floor').at(-1), { type: 'floor', hears: false, speaks: true });

  // Hearing again: new audio flows, nothing from the deaf window was buffered.
  const audioBefore = audioSent();
  session.setHearing(true);
  push(10);
  const newBatches = ws.sent.filter((m) => m.realtimeInput?.audio).slice(audioBefore);
  assert.ok(newBatches.length > 0, 'hearing again: audio flows');
  const framesAfter = newBatches.reduce((n, m) => n + Buffer.from(m.realtimeInput.audio.data, 'base64').length / 640, 0);
  // 10 new frames (+1 barge lead-in replay); the 200 deaf frames would show here.
  assert.ok(framesAfter < 20, "no deaf-window frames were queued for later");

  // Mute
  t += 5000;
  assert.equal(session.setSpeaking(false), true);
  const lineBefore = lineAudio.length;
  ws.receive({
    serverContent: {
      outputTranscription: { text: 'Sure, one moment.' },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  ws.receive({ toolCall: { functionCalls: [{ id: 'd1', name: 'send_dtmf', args: { digits: '1' } }] } });
  ws.receive({ serverContent: { turnComplete: true } });
  assert.equal(lineAudio.length, lineBefore, 'mute: no model audio or tones on the line');
  assert.equal(callRecord.transcript.some((row) => row.text.includes('one moment')), false, 'mute: unheard AI turn not kept');
  const dtmfReply = ws.sent.flatMap((m) => m.toolResponse?.functionResponses ?? []).find((r) => r.id === 'd1');
  assert.match(dtmfReply.response.result, /Not sent/);
  assert.ok(callRecord.events.some((e) => e.type === 'dtmf_blocked'));

  session.setSpeaking(true);
  ws.receive({
    serverContent: {
      outputTranscription: { text: 'Back now.' },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  ws.receive({ serverContent: { turnComplete: true } });
  t += 100; // its 20 ms of audio has played: heard
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(lineAudio.length > lineBefore, 'speaking again: audio plays');
  assert.ok(callRecord.transcript.some((row) => row.speaker === 'ai' && row.text === 'Back now.'));
  assert.deepEqual(
    callRecord.events.filter((e) => e.type === 'floor_switch').map((e) => [e.hears, e.speaks]),
    [[false, true], [true, true], [true, false], [true, true]]
  );

  // end_call never hangs up on the member while the app holds the line, in either mode.
  for (const [mode, flip] of [['deaf', (on) => session.setHearing(on)], ['muted', (on) => session.setSpeaking(on)]]) {
    flip(false);
    ws.receive({ toolCall: { functionCalls: [{ id: `end-${mode}`, name: 'end_call', args: { reason: 'done' } }] } });
    const endReply = ws.sent.flatMap((m) => m.toolResponse?.functionResponses ?? []).find((r) => r.id === `end-${mode}`);
    assert.match(endReply.response.result, /Not ended/, `${mode}: end_call refused`);
    assert.ok(callRecord.events.some((e) => e.type === 'end_call_blocked' && e.reason === mode));
    assert.equal(callRecord.events.some((e) => e.type === 'end_call'), false, `${mode}: no hangup scheduled`);
    flip(true);
  }

  session.close();
}

// Deaf through a quiet stretch: the check-in that would fire never goes to Gemini; hearing again it can.
for (const deaf of [false, true]) {
  const pcm24k = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm24k.writeInt16LE(1000, i * 2);
  let ws = null;
  const session = createGeminiBridge({
    callRecord: record(),
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    logTranscripts: false,
    theirSilenceMs: 150,
    modelBusyWindowMs: 10,
    phaseAskExchanges: 0,
    transport: { sendAudio() {}, clear() {}, isOpen: () => true },
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.start({ streamSid: 'local' });
  ws.open();
  ws.receive({ setupComplete: {} });
  ws.receive({
    serverContent: {
      outputTranscription: { text: 'Is anyone there?' },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] },
    },
  });
  ws.receive({ serverContent: { turnComplete: true } });
  if (deaf) {
    session.setHearing(false);
    assert.equal(session.sendHiddenTurn('app note'), false, 'app note refused while deaf, so the app keeps it');
  }
  const before = ws.sent.length;
  await wait(600);
  const notes = ws.sent.slice(before).filter((m) => m.clientContent);
  if (deaf) {
    assert.equal(ws.sent.length, before, 'deaf: zero messages to Gemini through the quiet stretch');
    session.setHearing(true);
    assert.equal(session.sendHiddenTurn('hand back'), true, 'hand-back note goes once the AI hears');
  } else {
    assert.ok(notes.length > 0, 'control: hearing, the same quiet stretch sends a check-in');
  }
  session.close();
}

// APP-006: hold music moves the engine to hold by itself, once, with a state event.
{
  const rec = record();
  const twilioWs = new MockWS();
  twilioWs.readyState = WebSocket.OPEN;
  let ws = null;
  const events = [];
  const session = createGeminiSession({
    callRecord: rec,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    speakFirstDelayMs: 60000,
    bargeIn: false,
    onEvent: (event) => events.push(event),
    createWebSocket: () => {
      ws = new MockWS();
      return ws;
    },
  });
  session.attachTwilio(twilioWs);
  twilioWs.receive({ event: 'start', start: { streamSid: 'MZ_HM', callSid: 'CA_HM' } });
  ws.open();
  ws.receive({ setupComplete: {} });
  const holdStates = () => events.filter((e) => e.type === 'state' && e.phase === 'hold').length;
  assert.notEqual(rec.phase, 'hold');
  ws.receive({ serverContent: { inputTranscription: { text: '[hold music]' } } });
  ws.receive({ serverContent: { turnComplete: true } });
  assert.equal(rec.phase, 'hold', 'hold music sets hold without set_phase');
  assert.equal(holdStates(), 1, 'one state event for the app');
  const change = rec.events.find((e) => e.type === 'phase_change' && e.to === 'hold');
  assert.equal(change?.source, 'engine');
  ws.receive({ serverContent: { inputTranscription: { text: '\u266a' } } });
  ws.receive({ serverContent: { turnComplete: true } });
  assert.equal(holdStates(), 1, 'more music: no second change');
  // A person comes back: the model sets human as before.
  ws.receive({ toolCall: { functionCalls: [{ id: 'hm1', name: 'set_phase', args: { phase: 'human' } }] } });
  assert.equal(rec.phase, 'human');
  // Plain speech never sets hold.
  ws.receive({ serverContent: { inputTranscription: { text: 'Thanks for holding.' } } });
  ws.receive({ serverContent: { turnComplete: true } });
  assert.equal(rec.phase, 'human', 'speech does not move to hold');
  session.close();
}

console.log('Bridge events and barge-in off passed.');
