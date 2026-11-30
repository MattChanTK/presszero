import assert from 'node:assert/strict';
import {
  linearToMulawSample,
  twilioMulaw8kToGeminiPcm16k,
  geminiPcm24kToTwilioMulaw8k,
  synthesizeDtmfMulawChunks,
} from './audio.js';

// 1. Test 8kHz mu-law -> 16kHz PCM16 sizing (160 bytes = 20ms -> 640 bytes = 320 samples)
const dummyMulaw = Buffer.alloc(160, linearToMulawSample(0)).toString('base64');
const pcm16k = Buffer.from(twilioMulaw8kToGeminiPcm16k(dummyMulaw), 'base64');
assert.equal(pcm16k.length, 640, 'Expected 640 bytes of 16kHz PCM16 for 20ms frame');

// 2. Test 24kHz PCM16 -> 8kHz mu-law sizing (960 bytes = 480 samples = 20ms -> 160 bytes)
const dummyPcm24k = Buffer.alloc(960);
for (let i = 0; i < 480; i++) {
  dummyPcm24k.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2);
}
const mulaw8k = Buffer.from(geminiPcm24kToTwilioMulaw8k(dummyPcm24k.toString('base64')), 'base64');
assert.equal(mulaw8k.length, 160, 'Expected 160 bytes of 8kHz mu-law for 20ms frame');

// 3. Test DTMF synthesis
const chunks = synthesizeDtmfMulawChunks('1w2#');
assert.ok(chunks.length > 20, `Expected >20 DTMF chunks, got ${chunks.length}`);

console.log('All audio transcoding & DTMF tests passed!');
