# `src/gemini_bridge.js`

Real-time bridge between a Twilio Media Stream WebSocket and a Gemini Live API (`BidiGenerateContent`) session.

## Exports
- `buildSystemPrompt({ goal, context, callerName })` — Builds the instruction prompt with IVR, hold-silence, minimum-disclosure, and no-SSN/no-binding guardrails.
- `attachGeminiBridge(opts)` — Connects to Gemini Live (`responseModalities: ['AUDIO']`, `inputAudioTranscription`, `outputAudioTranscription`, `contextWindowCompression.slidingWindow`, `sessionResumption`):
  - **Audio:** Streams `twilioMulaw8kToGeminiPcm16k` chunks in and `geminiPcm24kToTwilioMulaw8k` chunks out; clears Twilio's outbound queue on `sc.interrupted` (barge-in).
  - **Tools:** Handles `send_dtmf` (in-band DTMF tones), `set_speaker_name` (labels rep turns as `Them (Name)`), and `end_call` (records `reason`/`summary` and triggers hangup after `1.5s`).
  - **Hold collapsing:** Detects `[hold music]` / `<music>` captions and merges consecutive hold turns.
  - **Session resumption:** Reconnects transparently on `goAway` or unexpected socket close using `resumptionHandle`.
