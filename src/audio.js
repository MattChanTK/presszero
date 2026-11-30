/**
 * Pure-JS audio utilities for Twilio Media Streams (8 kHz G.711 mu-law)
 * <-> Gemini Live API (16 kHz PCM16 input, 24 kHz PCM16 output)
 * plus in-band DTMF tone synthesis for navigating phone trees (IVR).
 */

const MULAW_BIAS = 0x84;
const MULAW_MAX = 32635;

// Precompute mu-law (0..255) -> linear PCM16 (-32768..32767) lookup table
const MULAW_DECODE_TABLE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  MULAW_DECODE_TABLE[i] = sign ? -sample : sample;
}

/**
 * Encode a single 16-bit linear PCM sample to 8-bit G.711 mu-law.
 */
export function linearToMulawSample(sample) {
  let sign = 0;
  let s = sample;
  if (s < 0) {
    sign = 0x80;
    s = -s;
  }
  if (s > MULAW_MAX) s = MULAW_MAX;
  s += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find highest bit
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * Convert Twilio base64 mu-law 8 kHz -> base64 PCM16 little-endian 16 kHz for Gemini Live API.
 * Uses 2x linear interpolation (8 kHz -> 16 kHz).
 */
export function twilioMulaw8kToGeminiPcm16k(base64Mulaw) {
  const mulawBuf = Buffer.from(base64Mulaw, 'base64');
  const n = mulawBuf.length;
  if (n === 0) return '';

  const pcm16k = Buffer.allocUnsafe(n * 2 * 2); // 2x samples, 2 bytes each
  for (let i = 0; i < n; i++) {
    const s0 = MULAW_DECODE_TABLE[mulawBuf[i]];
    const s1 = i + 1 < n ? MULAW_DECODE_TABLE[mulawBuf[i + 1]] : s0;
    const mid = (s0 + s1) >> 1;

    const offset = i * 4;
    pcm16k.writeInt16LE(s0, offset);
    pcm16k.writeInt16LE(mid, offset + 2);
  }
  return pcm16k.toString('base64');
}

/**
 * Convert Gemini base64 PCM16 little-endian 24 kHz -> base64 mu-law 8 kHz for Twilio Media Streams.
 * Uses 3:1 box-filter averaging (24 kHz -> 8 kHz) to reduce aliasing.
 */
export function geminiPcm24kToTwilioMulaw8k(base64Pcm24k) {
  const pcmBuf = Buffer.from(base64Pcm24k, 'base64');
  const totalSamples = Math.floor(pcmBuf.length / 2);
  const outSamples = Math.floor(totalSamples / 3);
  if (outSamples === 0) return '';

  const mulawOut = Buffer.allocUnsafe(outSamples);
  for (let i = 0; i < outSamples; i++) {
    const base = i * 6; // 3 samples * 2 bytes
    const s0 = pcmBuf.readInt16LE(base);
    const s1 = pcmBuf.readInt16LE(base + 2);
    const s2 = pcmBuf.readInt16LE(base + 4);
    const avg = Math.round((s0 + s1 + s2) / 3);
    mulawOut[i] = linearToMulawSample(avg);
  }
  return mulawOut.toString('base64');
}

// Standard ITU-T Q.23 DTMF dual-tone frequencies (Hz)
const DTMF_FREQS = {
  '1': [697, 1209], '2': [697, 1336], '3': [697, 1477], 'A': [697, 1633],
  '4': [770, 1209], '5': [770, 1336], '6': [770, 1477], 'B': [770, 1633],
  '7': [852, 1209], '8': [852, 1336], '9': [852, 1477], 'C': [852, 1633],
  '*': [941, 1209], '0': [941, 1336], '#': [941, 1477], 'D': [941, 1633],
};

/**
 * Synthesize in-band DTMF tones as 20ms chunks of base64 mu-law 8 kHz audio.
 * Supports digits 0-9, *, #, A-D, and 'w' (500ms pause).
 */
export function synthesizeDtmfMulawChunks(digits, { toneMs = 180, gapMs = 80, pauseMs = 500 } = {}) {
  const sampleRate = 8000;
  const silenceByte = linearToMulawSample(0);
  const parts = [];

  for (const ch of String(digits).toUpperCase()) {
    if (ch === 'W' || ch === ',') {
      const pauseSamples = Math.floor((pauseMs / 1000) * sampleRate);
      parts.push(Buffer.alloc(pauseSamples, silenceByte));
      continue;
    }
    const freqs = DTMF_FREQS[ch];
    if (!freqs) continue;

    const [f1, f2] = freqs;
    const toneSamples = Math.floor((toneMs / 1000) * sampleRate);
    const toneBuf = Buffer.allocUnsafe(toneSamples);
    const amp = 10000; // ~-10 dBFS per tone, clean for IVR detectors

    for (let i = 0; i < toneSamples; i++) {
      const t = i / sampleRate;
      const sample = Math.round(amp * (Math.sin(2 * Math.PI * f1 * t) + Math.sin(2 * Math.PI * f2 * t)));
      toneBuf[i] = linearToMulawSample(sample);
    }
    parts.push(toneBuf);

    const gapSamples = Math.floor((gapMs / 1000) * sampleRate);
    parts.push(Buffer.alloc(gapSamples, silenceByte));
  }

  const combined = Buffer.concat(parts);
  // Split into 20ms frames (160 bytes at 8 kHz mu-law) for smooth Twilio streaming
  const chunks = [];
  for (let offset = 0; offset < combined.length; offset += 160) {
    chunks.push(combined.subarray(offset, offset + 160).toString('base64'));
  }
  return chunks;
}
