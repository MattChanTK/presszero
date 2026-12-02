import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { createGeminiSession } from './gemini_bridge.js';
import { twilioMulaw8kToGeminiPcm16k } from './audio.js';
import { DEFAULT_GEMINI_LIVE_MODEL } from './config.js';

const pcm = Buffer.alloc(960);
for (let i = 0; i < 480; i++) pcm.writeInt16LE(1000, i * 2);

function frame(byte) {
  return Buffer.alloc(160, byte).toString('base64');
}

function fakeTwilio() {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.send = () => {};
  ws.close = () => ws.emit('close');
  ws.receive = (msg) => ws.emit('message', Buffer.from(JSON.stringify(msg)));
  return ws;
}

function startServer() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const conns = [];
  const pending = [];
  let holdNext = false;
  const ready = new Promise((resolve) => wss.on('listening', resolve));
  wss.on('connection', (ws) => {
    if (conns.length) assert.equal(conns.at(-1).closed, true, 'old socket closed before the new one connected');
    const conn = { ws, setup: null, audio: [], closed: false, wake: '' };
    conns.push(conn);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        conn.setup = msg.setup;
        if (holdNext) pending.push(conn);
        else complete(conn);
      }
      if (msg.realtimeInput?.audio) conn.audio.push(msg.realtimeInput.audio.data);
      if (msg.clientContent) conn.wake = msg.clientContent.turns[0].parts[0].text;
    });
    ws.on('close', () => {
      conn.closed = true;
    });
  });
  function complete(conn, handle = 'handle-1') {
    conn.ws.send(JSON.stringify({ setupComplete: {} }));
    conn.ws.send(JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: handle } }));
  }
  return {
    ready,
    wss,
    conns,
    url: () => `ws://127.0.0.1:${wss.address().port}`,
    holdNext() {
      holdNext = true;
    },
    release(handle) {
      const conn = pending.shift();
      assert.ok(conn, 'setup waiting');
      complete(conn, handle);
    },
    send(conn, msg) {
      conn.ws.send(JSON.stringify(msg));
    },
  };
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitFor(fn, ms = 800) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fn()) resolve();
      else if (Date.now() - start > ms) reject(new Error('timeout'));
      else setTimeout(tick, 5);
    };
    tick();
  });
}

function typesOf(events) {
  return events
    .filter((e) => e.type === 'gemini_go_away' || e.type === 'gemini_go_away_wait' || e.type === 'gemini_go_away_handover')
    .map((e) => e.type)
    .join(',');
}

async function run({ synthetic, deadline, handle }) {
  const server = startServer();
  await server.ready;
  const clients = [];
  const twilio = fakeTwilio();
  const callRecord = {
    callId: synthetic ? 'synth' : deadline ? 'deadline' : 'real',
    callSid: 'CA_GA',
    goal: 'Talk',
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
    goAwayTurnWaitMs: deadline ? 40 : 5000,
    testGoAwayAfterMs: synthetic ? 30 : 0,
    createWebSocket: () => {
      if (clients.length) {
        assert.equal(clients.at(-1).readyState, WebSocket.CLOSED, 'old socket closed before the new one is opened');
      }
      const ws = new WebSocket(server.url());
      clients.push(ws);
      return ws;
    },
  }).attachTwilio(twilio);

  twilio.receive({ event: 'start', start: { streamSid: 'MZ', callSid: 'CA_GA' } });
  await waitFor(() => server.conns[0]?.setup);
  server.holdNext();
  server.send(server.conns[0], {
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm.toString('base64') } }] },
    },
  });
  server.send(server.conns[0], { sessionResumptionUpdate: { resumable: true, newHandle: handle } });
  if (!synthetic) {
    server.send(server.conns[0], { goAway: { timeLeft: '60s' } });
    await delay(15);
    assert.equal(server.conns.length, 1, 'goAway mid-turn does not open a second socket yet');
    if (!deadline) server.send(server.conns[0], { serverContent: { turnComplete: true } });
  } else {
    server.send(server.conns[0], { serverContent: { turnComplete: true } });
  }
  await waitFor(() => server.conns[1]?.setup);
  const gap = [frame(0x10), frame(0x20), frame(0x30)];
  for (const payload of gap) twilio.receive({ event: 'media', media: { payload } });
  server.release(handle);
  await delay(40);
  assert.equal(callRecord.errors.length, 0);
  assert.equal(callRecord.events.filter((e) => e.type === 'gemini_ws_close' && e.code === 1008).length, 0);
  assert.equal(callRecord.stats.reconnects, 0);
  assert.equal(server.conns[1].setup.sessionResumption.handle, handle);
  const replay = Buffer.concat(server.conns[1].audio.map((data) => Buffer.from(data, 'base64')));
  const expected = Buffer.concat(gap.map((payload) => Buffer.from(twilioMulaw8kToGeminiPcm16k(payload), 'base64')));
  assert.ok(replay.subarray(0, expected.length).equals(expected), 'gap frames replayed in order');
  if (deadline) assert.match(server.conns[1].wake, /cut off mid-sentence/);
  else assert.equal(server.conns[1].wake, '');
  const goAway = callRecord.events.find((e) => e.type === 'gemini_go_away');
  const types = typesOf(callRecord.events);
  twilio.close();
  await delay(20);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) ws.close();
  }
  await new Promise((resolve) => server.wss.close(resolve));
  return { types, synthetic: Boolean(goAway?.synthetic) };
}

const real = await run({ synthetic: false, deadline: false, handle: 'handle-real' });
const synth = await run({ synthetic: true, deadline: false, handle: 'handle-synth' });
assert.equal(real.synthetic, false);
assert.equal(synth.synthetic, true);
assert.equal(real.types, synth.types);
await run({ synthetic: false, deadline: true, handle: 'handle-deadline' });

{
  const server = startServer();
  await server.ready;
  const clients = [];
  const twilio = fakeTwilio();
  const callRecord = {
    callId: 'repeat',
    callSid: 'CA_GA',
    goal: 'Talk',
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
    testGoAwayAfterMs: 20,
    testGoAwayEveryMs: 80,
    createWebSocket: () => {
      if (clients.length) assert.equal(clients.at(-1).readyState, WebSocket.CLOSED);
      const ws = new WebSocket(server.url());
      clients.push(ws);
      return ws;
    },
  }).attachTwilio(twilio);
  twilio.receive({ event: 'start', start: { streamSid: 'MZ', callSid: 'CA_GA' } });
  await waitFor(() => server.conns.length >= 3, 1500);
  assert.equal(callRecord.events.filter((e) => e.synthetic).length >= 2, true);
  assert.equal(callRecord.stats.reconnects, 0);
  twilio.close();
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) ws.close();
  }
  await new Promise((resolve) => server.wss.close(resolve));
}

console.log('All goAway server tests passed!');
