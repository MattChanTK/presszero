# `src/gemini_bridge.js`

Real-time bridge between a Twilio Media Stream WebSocket and a Gemini Live API (`BidiGenerateContent`) session.

## Exports
- `buildSystemPrompt({ goal, context, callerName })` — Builds the instruction prompt with IVR, hold-silence, minimum-disclosure, and no-SSN/no-binding guardrails.
- `createGeminiSession(opts)` / `attachGeminiBridge(opts)` — Connects to Gemini Live (`responseModalities: ['AUDIO']`, `thinkingConfig.thinkingBudget: -1`, `inputAudioTranscription`, `outputAudioTranscription`, `contextWindowCompression.slidingWindow`, `sessionResumption`):
  - **Pre-connect & speak-first:** `createGeminiSession` can start before Twilio answers (`attachTwilio(ws)`); buffers pre-ready audio (up to 4s) and sends a `clientContent` greeting trigger after `500ms` if no turn activity has started.
  - **Audio:** Batches 5 × 20ms `twilioMulaw8kToGeminiPcm16k` frames into 100ms `realtimeInput.audio` chunks in and streams `geminiPcm24kToTwilioMulaw8k` chunks out; clears Twilio's outbound queue on `sc.interrupted` (barge-in).
  - **Tools:** Handles `send_dtmf` (in-band DTMF tones), `set_speaker_name` (labels rep turns as `Them (Name)`), and `end_call` (records `reason`/`summary` and triggers hangup after `1.5s`).
  - **VAD:** Configures `realtimeInputConfig.automaticActivityDetection` (`450ms` silence, `200ms` prefix padding, high start/end sensitivity) for faster turn-taking.
  - **Hold collapsing:** `classifyNonSpeech` ignores `[silence]` / `<noise>` / punctuation-only fragments and merges consecutive `[hold music]` / `<music>` turns into `(Hold music)`.
  - **Session resumption:** Reconnects transparently on `goAway` or unexpected socket close using `resumptionHandle`.
