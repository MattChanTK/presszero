# `src/gemini_bridge.js`

Real-time bridge between a Twilio Media Stream WebSocket and a Gemini Live API (`BidiGenerateContent`) session.

## Exports
- `buildSystemPrompt({ goal, context, callerName, resumeTranscript })` — Builds the instruction prompt with IVR, hold-silence, minimum-disclosure, no-SSN/no-binding guardrails, immediate `end_call` on goodbye, and optional `resumeTranscript` context on fresh reconnects.
- `classifyNonSpeech(text)` / `formatTranscriptForResume(transcript)` / `isFarewellText(text)` / `computePcm16Rms(pcmBuf)` — Pure helpers for non-speech filtering, transcript seeding, farewell detection, and PCM16 RMS speech energy.
- `createGeminiSession(opts)` / `attachGeminiBridge(opts)` — Connects to Gemini Live (`responseModalities: ['AUDIO']`, `thinkingConfig.thinkingBudget: -1`, `inputAudioTranscription`, `outputAudioTranscription`, `contextWindowCompression.slidingWindow`, `sessionResumption`):
  - **Pre-connect & speak-first:** `createGeminiSession` can start before Twilio answers (`attachTwilio(ws)`); buffers pre-ready audio (up to 4s) and sends a `clientContent` greeting trigger after `500ms` if no turn activity has started.
  - **Audio & tool gate:** Batches 5 × 20ms `twilioMulaw8kToGeminiPcm16k` frames into 100ms `realtimeInput.audio` chunks in (gated/buffered during `toolCall` execution) and streams `geminiPcm24kToTwilioMulaw8k` chunks out; clears Twilio's outbound queue on `sc.interrupted` (barge-in).
  - **Tools & cancellable goodbye:** Handles `send_dtmf` (in-band DTMF tones), `set_speaker_name` (labels rep turns as `Them (Name)`), and `end_call` (records `reason`/`summary` and schedules a `2s` hangup, cancelled if the other party speaks; also falls back to the `2s` hangup on AI farewell text if `end_call` was omitted).
  - **VAD:** Configures `realtimeInputConfig.automaticActivityDetection` (`450ms` silence, `200ms` prefix padding, high start/end sensitivity) for faster turn-taking.
  - **Hold collapsing:** `classifyNonSpeech` ignores `[silence]` / `<noise>` / punctuation-only fragments and merges consecutive `[hold music]` / `<music>` turns into `(Hold music)`.
  - **Reconnects & deaf watchdog:** Zero-gap `goAway` handoff keeps the old socket open until the replacement's `setupComplete`. Error closes (`1007`/`1011`) discard the poisoned `resumptionHandle`, log `gemini_ws_close`, and open a fresh transcript-seeded session (`MAX_TOTAL_RECONNECTS = 8`). An `8s` deaf-session watchdog triggers a fresh reconnect if active speech (`computePcm16Rms >= 350`) gets zero `serverContent`.
