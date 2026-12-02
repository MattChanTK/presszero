# `src/audio.js`

Pure-JS audio utilities (zero dependencies) bridging Twilio Media Streams (`8 kHz` G.711 μ-law) and Gemini Live API (`16 kHz` PCM16 input, `24 kHz` PCM16 output), plus in-band DTMF tone synthesis.

Package entry: `presszero/audio`.

## Exports
- `linearToMulawSample(sample)` — Encodes one signed 16-bit PCM sample to 8-bit G.711 μ-law. Returns `0..255`.
- `mulawToLinearSample(mulawByte)` — Decodes one μ-law byte to a signed PCM16 sample.
- `encodeMulaw(pcm16le)` — Encodes a little-endian PCM16 buffer to μ-law bytes.
- `decodeMulaw(mulaw)` — Decodes μ-law bytes to little-endian PCM16.
- `resampleLinear(pcm16le, factor)` — Upsamples PCM16 by linear interpolation. `factor` must be `2` (`8 kHz` → `16 kHz`). Last sample's midpoint repeats itself: `(s0 + s1) >> 1`.
- `resampleBox(pcm16le, factor)` — Box-filter downsample. `factor` must be `3` (`24 kHz` → `8 kHz`). Returns PCM16. Leftover samples are dropped.
- `twilioMulaw8kToGeminiPcm16k(base64Mulaw)` — `decodeMulaw` then `resampleLinear(..., 2)`. Base64 μ-law (`8 kHz`) to base64 `PCM16 LE` (`16 kHz`).
- `geminiPcm24kToTwilioMulaw8k(base64Pcm24k)` — `resampleBox(..., 3)` then `encodeMulaw`. Base64 PCM16 (`24 kHz`) to base64 μ-law (`8 kHz`).
- `synthesizeDtmfMulawChunks(digits, opts)` — Generates `20 ms` (`160`-byte) base64 μ-law frames for `0–9`, `*`, `#`, `A–D`, and `w` (`500 ms` silence pause). Defaults: `toneMs=180`, `gapMs=80`, `pauseMs=500`.

## Tests
- Verified by `src/test_audio.js` (`npm run test-audio` / `kit/tools/check.sh`).
