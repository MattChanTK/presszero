// Stock mode (E0 A/B switch): Gemini's own activity detection, no engine hidden notes.
// Default mode must stay exactly as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { linearToMulawSample } from './audio.js';
import {
  buildRealtimeInputConfig,
  createGeminiSession,
  createGeminiBridge,
  stockModeFromEnv,
  stockVadFromEnv,
} from './gemini_bridge.js';
import { DEFAULT_GEMINI_LIVE_MODEL } from './config.js';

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

const loud = Buffer.alloc(160, linearToMulawSample(4000)).toString('base64');
const quiet = Buffer.alloc(160, 0xff).toString('base64');
const pcm24k = (() => {
  const b = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) b.writeInt16LE(1000, i * 2);
  return b.toString('base64');
})();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const record = () => ({ callId: 'stock', goal: 'ping', context: '', callerName: 'Alex', transcript: [], events: [], errors: [] });

// Short timers so the default path fires every engine note within a few hundred ms.
const FAST = {
  speakFirstDelayMs: 10,
  firstTurnBackstopMs: 40,
  backstopQuietMs: 20,
  probeAfterMs: 30,
  probeAckMs: 5000,
  probeMinGapMs: 0,
  callerEndQuietMs: 30,
  modelBusyWindowMs: 10,
  theirSilenceMs: 60,
};

function makeCall(opts = {}) {
  const callRecord = record();
  const lineAudio = [];
  const clears = [];
  const events = [];
  let ws = null;
  const sockets = [];
  const session = createGeminiBridge({
    callRecord,
    apiKey: 'test-key',
    model: DEFAULT_GEMINI_LIVE_MODEL,
    voice: 'Charon',
    logTranscripts: false,
    onEvent: (e) => events.push(e),
    transport: { sendAudio: (p) => lineAudio.push(p), clear: () => clears.push(1), isOpen: () => true },
    createWebSocket: () => {
      ws = new MockWS();
      sockets.push(ws);
      return ws;
    },
    ...opts,
  });
  session.start({ streamSid: 'local' });
  ws.open();
  const setup = ws.sent[0];
  ws.receive({ setupComplete: {} });
  const notes = () => sockets.flatMap((w) => w.sent).filter((m) => m.clientContent);
  const activity = () => ws.sent.filter((m) => m.realtimeInput?.activityStart || m.realtimeInput?.activityEnd);
  const audioSent = () => ws.sent.filter((m) => m.realtimeInput?.audio).length;
  const botSays = (text) => {
    ws.receive({ serverContent: { outputTranscription: { text }, modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k } }] } } });
  };
  return { session, callRecord, lineAudio, clears, events, sockets, ws: () => ws, setup, notes, activity, audioSent, botSays };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] == null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] == null) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const noStockEnv = { PRESSZERO_STOCK_MODE: null, PRESSZERO_STOCK_SILENCE_MS: null, PRESSZERO_STOCK_PREFIX_MS: null, PRESSZERO_STOCK_START_SENSITIVITY: null, PRESSZERO_STOCK_END_SENSITIVITY: null };

test('default realtimeInputConfig is exactly the engine-VAD one', () => {
  assert.equal(
    JSON.stringify(buildRealtimeInputConfig()),
    JSON.stringify({ activityHandling: 'START_OF_ACTIVITY_INTERRUPTS', automaticActivityDetection: { disabled: true } })
  );
  assert.deepEqual(buildRealtimeInputConfig({ stockMode: true }), {
    activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
    automaticActivityDetection: { disabled: false },
  });
  assert.deepEqual(
    buildRealtimeInputConfig({ stockMode: true, stockVad: { silenceDurationMs: 700, endOfSpeechSensitivity: 'END_SENSITIVITY_LOW', junk: 1 } }),
    { activityHandling: 'START_OF_ACTIVITY_INTERRUPTS', automaticActivityDetection: { disabled: false, endOfSpeechSensitivity: 'END_SENSITIVITY_LOW', silenceDurationMs: 700 } }
  );
});

test('env helpers', () => {
  assert.equal(stockModeFromEnv({}), false);
  assert.equal(stockModeFromEnv({ PRESSZERO_STOCK_MODE: '0' }), false);
  assert.equal(stockModeFromEnv({ PRESSZERO_STOCK_MODE: '1' }), true);
  assert.deepEqual(stockVadFromEnv({}), {});
  assert.deepEqual(
    stockVadFromEnv({ PRESSZERO_STOCK_SILENCE_MS: '800', PRESSZERO_STOCK_PREFIX_MS: '40', PRESSZERO_STOCK_START_SENSITIVITY: 'low', PRESSZERO_STOCK_END_SENSITIVITY: 'bogus' }),
    { startOfSpeechSensitivity: 'START_SENSITIVITY_LOW', prefixPaddingMs: 40, silenceDurationMs: 800 }
  );
});

test('setup: default unchanged, stock differs only in realtimeInputConfig', () => {
  withEnv(noStockEnv, () => {
    const a = makeCall({ speakFirstDelayMs: 60000 });
    const b = makeCall({ speakFirstDelayMs: 60000, stockMode: false });
    const s = makeCall({ speakFirstDelayMs: 60000, stockMode: true });
    assert.deepEqual(a.setup.setup.realtimeInputConfig, { activityHandling: 'START_OF_ACTIVITY_INTERRUPTS', automaticActivityDetection: { disabled: true } });
    assert.equal(JSON.stringify(a.setup), JSON.stringify(b.setup));
    assert.deepEqual(s.setup.setup.realtimeInputConfig.automaticActivityDetection, { disabled: false });
    const strip = (m) => JSON.stringify({ ...m.setup, realtimeInputConfig: null });
    assert.equal(strip(a.setup), strip(s.setup));
    assert.equal(a.callRecord.events.some((e) => e.type === 'stock_mode'), false, 'default logs no stock_mode event');
    assert.equal(a.events.some((e) => e.type === 'state' && 'stockMode' in e), false, 'default state shape unchanged');
    const ev = s.callRecord.events.find((e) => e.type === 'stock_mode');
    assert.ok(ev && ev.on === true);
    assert.ok(s.events.some((e) => e.type === 'state' && e.stockMode === true));
    for (const c of [a, b, s]) c.session.close();
  });
});

test('env switch and option override', () => {
  withEnv({ ...noStockEnv, PRESSZERO_STOCK_MODE: '1', PRESSZERO_STOCK_SILENCE_MS: '650' }, () => {
    const env = makeCall({ speakFirstDelayMs: 60000 });
    assert.deepEqual(env.setup.setup.realtimeInputConfig.automaticActivityDetection, { disabled: false, silenceDurationMs: 650 });
    const off = makeCall({ speakFirstDelayMs: 60000, stockMode: false });
    assert.deepEqual(off.setup.setup.realtimeInputConfig.automaticActivityDetection, { disabled: true }, 'option false beats env');
    const vad = makeCall({ speakFirstDelayMs: 60000, stockVad: { prefixPaddingMs: 30 } });
    assert.deepEqual(vad.setup.setup.realtimeInputConfig.automaticActivityDetection, { disabled: false, prefixPaddingMs: 30 }, 'stockVad option beats env');
    for (const c of [env, off, vad]) c.session.close();
  });
  withEnv(noStockEnv, () => {
    const on = makeCall({ speakFirstDelayMs: 60000, stockMode: true });
    assert.equal(on.setup.setup.realtimeInputConfig.automaticActivityDetection.disabled, false, 'option true with no env');
    on.session.close();
  });
});

test('stock: loud caller audio streams, no activityStart/End ever', () => {
  let t = 0;
  const c = makeCall({ stockMode: true, now: () => t, speakFirstDelayMs: 60000 });
  const push = (payload, frames) => {
    for (let i = 0; i < frames; i++) {
      t += 20;
      c.session.pushMulaw8k(payload);
    }
  };
  push(loud, 400); // 8 s: past the engine's 6 s activity cap and 4 s watchdog
  push(quiet, 50);
  c.botSays('Hello there.');
  push(loud, 100); // talk-over while the bot is audible
  push(quiet, 50);
  c.ws().receive({ serverContent: { turnComplete: true } });
  c.session.interrupt();
  c.session.setHearing(false);
  c.session.setHearing(true);
  assert.ok(c.audioSent() > 0, 'caller audio reaches Gemini');
  assert.equal(c.activity().length, 0, 'no activity signals in stock mode');
  assert.equal(c.notes().length, 0, 'no engine notes (no sorry-go-ahead)');
  c.session.close();
});

test('default control: same script sends activity signals', () => {
  let t = 0;
  const c = makeCall({ stockMode: false, now: () => t, speakFirstDelayMs: 60000 });
  for (let i = 0; i < 50; i++) {
    t += 20;
    c.session.pushMulaw8k(loud);
  }
  assert.ok(c.activity().length > 0);
  c.session.close();
});

test('stock: only Gemini interrupted clears playback', () => {
  let t = 0;
  const c = makeCall({ stockMode: true, now: () => t, speakFirstDelayMs: 60000 });
  c.botSays('Let me tell you about');
  for (let i = 0; i < 150; i++) {
    t += 20;
    c.session.pushMulaw8k(loud);
  }
  assert.equal(c.clears.length, 0, 'local talk-over does not clear');
  c.ws().receive({ serverContent: { interrupted: true } });
  assert.equal(c.clears.length, 1, 'serverContent.interrupted clears');
  c.session.close();
});

test('timers: default sends engine notes, stock sends none; app note still goes out', async () => {
  const run = async (stockMode) => {
    const c = makeCall({ stockMode, ...FAST });
    await wait(80); // greet kick
    // Caller turn, then quiet: backstop / reply probe.
    const until = Date.now() + 80;
    while (Date.now() < until) {
      c.session.pushMulaw8k(loud);
      await wait(10);
    }
    for (let i = 0; i < 10; i++) {
      c.session.pushMulaw8k(quiet);
      await wait(10);
    }
    await wait(250);
    // A spoken model turn, then long silence: check-ins.
    c.botSays('Are you there?');
    c.ws().receive({ serverContent: { turnComplete: true } });
    await wait(500);
    return c;
  };
  await withEnv(noStockEnv, async () => {
    const d = await run(false);
    assert.ok(d.notes().length > 0, 'control: default path sends engine notes with these timers');
    d.session.close();

    const s = await run(true);
    assert.equal(s.notes().length, 0, 'stock: no engine clientContent at all');
    assert.equal(s.sockets.length, 1, 'stock: liveness never reconnects');
    assert.equal(s.callRecord.events.some((e) => e.type === 'probe_timeout' || e.type === 'probe_sent' || e.type === 'check_in_sent'), false);
    assert.equal(s.session.sendHiddenTurn('App note: the member is on the line.'), true);
    const n = s.notes();
    assert.equal(n.length, 1, 'app note is sent');
    assert.equal(n[0].clientContent.turns[0].parts[0].text, 'App note: the member is on the line.');
    await wait(300);
    assert.equal(s.notes().length, 1, 'no reply probe follows the app note in stock mode');
    s.session.close();
  });
});

test('stock: deaf = zero caller audio to Gemini', () => {
  let t = 0;
  const c = makeCall({ stockMode: true, now: () => t, speakFirstDelayMs: 60000 });
  for (let i = 0; i < 20; i++) {
    t += 20;
    c.session.pushMulaw8k(loud);
  }
  assert.ok(c.audioSent() > 0);
  c.session.setHearing(false);
  const ws = c.ws();
  assert.deepEqual(ws.sent.at(-1), { realtimeInput: { audioStreamEnd: true } }, 'deafen flushes Gemini VAD');
  const before = ws.sent.length;
  for (let i = 0; i < 300; i++) {
    t += 20;
    c.session.pushMulaw8k(loud);
  }
  ws.receive({ serverContent: { inputTranscription: { text: 'my pin is 4 8 2 1' } } });
  assert.equal(ws.sent.length, before, 'deaf: nothing goes to Gemini');
  assert.equal(JSON.stringify(c.callRecord).includes('4 8 2 1'), false);
  assert.equal(c.session.sendHiddenTurn('note'), false, 'app note held while deaf');
  c.session.close();
});

test('stock: mute = zero model audio and no DTMF on the line', () => {
  const c = makeCall({ stockMode: true, speakFirstDelayMs: 60000 });
  c.session.setSpeaking(false);
  const before = c.lineAudio.length;
  c.botSays('Sure, one moment.');
  c.ws().receive({ toolCall: { functionCalls: [{ id: 'd1', name: 'send_dtmf', args: { digits: '1' } }] } });
  c.ws().receive({ serverContent: { turnComplete: true } });
  assert.equal(c.lineAudio.length, before, 'mute: nothing reaches the line');
  assert.ok(c.callRecord.events.some((e) => e.type === 'dtmf_blocked'));
  c.session.setSpeaking(true);
  c.botSays('Back now.');
  assert.ok(c.lineAudio.length > before, 'speaking again plays');
  c.session.close();
});

test('stock: reply-now after set_phase is logged as would_send, not sent', () => {
  let t = 0;
  const c = makeCall({ stockMode: true, now: () => t, speakFirstDelayMs: 60000 });
  c.ws().receive({ serverContent: { inputTranscription: { text: 'Hi, this is Sam at the front desk.', finished: true } } });
  c.ws().receive({ toolCall: { functionCalls: [{ id: 'p1', name: 'set_phase', args: { phase: 'human' } }] } });
  assert.ok(c.ws().sent.some((m) => m.toolResponse), 'tool still answered');
  assert.equal(c.notes().length, 0);
  assert.equal(c.session.phase(), 'human');
  assert.ok(c.callRecord.events.some((e) => e.type === 'would_send' && e.kind === 'reply_now'), 'kind logged');
  assert.equal(c.callRecord.events.some((e) => e.type === 'reply_now_note'), false);
  c.session.close();
});
