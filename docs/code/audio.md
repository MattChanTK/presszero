# `src/audio.js`

Pure-JS audio utilities (zero dependencies) bridging Twilio Media Streams (`8 kHz` G.711 μ-law) and Gemini Live API (`16 kHz` PCM16 input, `24 kHz` PCM16 output), plus in-band DTMF tone synthesis.

## Exports
- `linearToMulawSample(sample)` — Encodes one signed 16-bit PCM sample to 8-bit G.711 μ-law.
- `twilioMulaw8kToGeminiPcm16k(base64Mulaw)` — Decodes base64 μ-law (`8 kHz`) and upsamples `2x` via linear interpolation to base64 `PCM16 LE` (`16 kHz`).
- `geminiPcm24kToTwilioMulaw8k(base64Pcm24k)` — Downsamples `3:1` via box-filter averaging (`24 kHz` → `8 kHz`) and encodes to base64 μ-law.
- `synthesizeDtmfMulawChunks(digits, opts)` — Generates `20 ms` (`160`-byte) base64 μ-law frames for `0–9`, `*`, `#`, `A–D`, and `w` (`500 ms` silence pause). Defaults: `toneMs=180`, `gapMs=80`, `pauseMs=500`.

## Tests
- Verified by `src/test_audio.js` (`npm run test-audio` / `kit/tools/check.sh`).
