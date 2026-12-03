import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  decodeMulaw,
  encodeMulaw,
  geminiPcm24kToTwilioMulaw8k,
  linearToMulawSample,
  mulawToLinearSample,
  resampleBox,
  resampleLinear,
  synthesizeDtmfMulawChunks,
  twilioMulaw8kToGeminiPcm16k,
} from 'presszero/audio';
import {
  ACTIVITY_END_SILENCE_MS,
  BARGE_IN_MAX_GRACE_MS,
  BARGE_SUSTAIN_MS,
  HARD_BLOCKED_FIELDS,
  assertNoHardBlockedOverride,
  createGeminiBridge,
  createGeminiSession,
} from 'presszero/gemini-bridge';
import { createGeminiBridge as createFromRoot, ENGINE_PHONE_RULES, buildSystemPrompt as buildFromRoot, withEngineRules } from 'presszero';
import { startPublicTunnel } from 'presszero/tunnel';

assert.equal(createFromRoot, createGeminiBridge);
// Apps include these lines in their own prompt; the built-in prompt carries the same ones.
assert.match(ENGINE_PHONE_RULES.STAGE_DIRECTIONS, /<no speech>/);
assert.match(ENGINE_PHONE_RULES.BACKCHANNEL, /backchannel/);
assert.ok(Object.keys(ENGINE_PHONE_RULES).length >= 5);
assert.match(ENGINE_PHONE_RULES.SET_PHASE, /`set_phase`/);
assert.match(ENGINE_PHONE_RULES.HIDDEN_NOTES, /`ack`/);
assert.equal(Object.isFrozen(ENGINE_PHONE_RULES), true);
{
  // An app prompt gets only the rules it left out, once.
  const rules = Object.values(ENGINE_PHONE_RULES);
  const full = `APP\n${rules.join('\n')}`;
  assert.equal(withEngineRules(full), full, 'nothing added when every rule is there');
  const partial = withEngineRules(`APP\n${ENGINE_PHONE_RULES.BACKCHANNEL}\n`);
  assert.equal(partial.split(ENGINE_PHONE_RULES.BACKCHANNEL).length, 2, 'a kept rule is not repeated');
  assert.match(partial, /^APP\n.*\n\n## Engine Rules\n/);
  for (const rule of rules) assert.ok(partial.includes(rule));
  assert.equal(withEngineRules(withEngineRules('APP')), withEngineRules('APP'), 'idempotent');
}
{
  const builtIn = buildFromRoot({ goal: 'x', context: '', callerName: 'Alex' });
  for (const line of Object.values(ENGINE_PHONE_RULES)) assert.ok(builtIn.includes(line), 'built-in prompt uses the shared line');
}
assert.equal(typeof startPublicTunnel, 'function');
assert.ok(HARD_BLOCKED_FIELDS.includes('pin'));
assert.throws(() => assertNoHardBlockedOverride({ fieldOverrides: { fullSsn: true } }), /full_ssn/);
assert.equal(ACTIVITY_END_SILENCE_MS, 400);
assert.equal(BARGE_SUSTAIN_MS, 1000);
assert.equal(BARGE_IN_MAX_GRACE_MS, 500);
assert.equal(typeof createGeminiSession, 'function');
assert.throws(() => createGeminiBridge({}), /transport\.sendAudio/);

assert.equal(mulawToLinearSample(linearToMulawSample(0)), 0);
const pcm = Buffer.alloc(4);
pcm.writeInt16LE(0, 0);
pcm.writeInt16LE(100, 2);
const up = resampleLinear(pcm, 2);
assert.equal(up.length, 8);
assert.equal(up.readInt16LE(0), 0);
assert.equal(up.readInt16LE(2), 50);
assert.equal(up.readInt16LE(4), 100);
assert.equal(up.readInt16LE(6), 100);
assert.throws(() => resampleLinear(pcm, 4), RangeError);

const three = Buffer.alloc(6);
three.writeInt16LE(3, 0);
three.writeInt16LE(6, 2);
three.writeInt16LE(9, 4);
const down = resampleBox(three, 3);
assert.equal(down.readInt16LE(0), 6);
assert.equal(encodeMulaw(down)[0], linearToMulawSample(6));
assert.equal(
  geminiPcm24kToTwilioMulaw8k(three.toString('base64')),
  Buffer.from([linearToMulawSample(6)]).toString('base64')
);
assert.throws(() => resampleBox(three, 2), RangeError);

const mulawFrame = Buffer.alloc(160, linearToMulawSample(1000));
const pcm16 = Buffer.from(twilioMulaw8kToGeminiPcm16k(mulawFrame.toString('base64')), 'base64');
assert.equal(pcm16.length, 640);
assert.ok(synthesizeDtmfMulawChunks('1').length > 0);

// The even samples of a 2x upsample are the original PCM16.
assert.ok(resampleLinear(decodeMulaw(mulawFrame), 2).equals(pcm16));

class MockWS extends EventEmitter {
  constructor() {
    super();
    this.readyState = WebSocket.CONNECTING;
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit('close', 1000, Buffer.alloc(0));
  }

  open() {
    this.readyState = WebSocket.OPEN;
    this.emit('open');
  }

  receive(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }
}

const played = [];
let gemini;
const session = createGeminiBridge({
  callRecord: {
    callId: 'pkg',
    goal: 'ping',
    context: '',
    callerName: 'Alex',
    transcript: [],
    events: [],
    errors: [],
  },
  apiKey: 'test-key',
  model: 'gemini-3.8-live',
  voice: 'Charon',
  speakFirstDelayMs: 60000,
  createWebSocket: () => {
    gemini = new MockWS();
    return gemini;
  },
  transport: {
    sendAudio(payload) {
      played.push(payload);
    },
    clear() {},
    mark() {},
    isOpen: () => true,
  },
});

session.start({ streamSid: 'local', callSid: 'CA_PKG' });
gemini.open();
gemini.receive({ setupComplete: {} });
// Silence stays under the speech floor, so five frames are one 100ms batch and nothing else.
const silent = Buffer.alloc(160, linearToMulawSample(0)).toString('base64');
const silentPcm = Buffer.from(twilioMulaw8kToGeminiPcm16k(silent), 'base64');
for (let i = 0; i < 5; i++) session.pushMulaw8k(silent);
assert.equal(gemini.sent.filter((m) => m.realtimeInput?.audio).length, 1);

for (let i = 0; i < 5; i++) session.pushPcm16k(silentPcm);
assert.equal(gemini.sent.filter((m) => m.realtimeInput?.audio).length, 2);

const pcm24 = Buffer.alloc(960);
for (let i = 0; i < 480; i++) pcm24.writeInt16LE(1000, i * 2);
gemini.receive({
  serverContent: {
    modelTurn: {
      parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24.toString('base64') } }],
    },
  },
});
assert.deepEqual(played, [geminiPcm24kToTwilioMulaw8k(pcm24.toString('base64'))]);
session.close();

console.log('Package exports resolve (presszero/audio, presszero/gemini-bridge).');
