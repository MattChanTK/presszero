# Glossary

One name per thing, so a bug report, ticket or chat can point at it without a screenshot. Use these names in docs, tickets, commits and copy; add a row when something gets a name.

| Name | What it is | Code |
|---|---|---|
| IVR | Automated phone menu ("press 1 for…") the agent navigates | `send_dtmf` in src/gemini_bridge.js |
| DTMF | Keypad tones sent in-band as audio (`0-9 * #`, `w` = pause) | `synthesizeDtmfMulawChunks` in src/audio.js |
| Deaf / mute (AI) | App floor switches: deaf = no caller audio or transcript reaches Gemini; mute = nothing the AI says reaches the line. The session stays up | `setHearing` / `setSpeaking` in src/gemini_bridge.js |
| Goal / context | What the call must achieve / the brief the voice agent gets; nothing else is shared with it | src/call.js, src/mcp_server.js |
| Call log | Live Markdown + JSON transcript in `logs/<timestamp>_<callId>.*` | src/gemini_bridge.js |
| Hold music | Collapsed into one `*(Hold music)*` caption in call logs | src/gemini_bridge.js |
| Phase | `ivr`, `hold`, or `human`. The model sets it with `set_phase`. A phase ask reminds it when it forgets. Hold turns probes and check-ins off | src/liveness.js |
| Phase ask | Still in ivr after two back-and-forths, liveness sends a `phase_ask` probe asking the model whether it is talking with a person or a system; the model answers with `set_phase` (source `check`). The wait doubles after each ask; an unanswered ask is not a failure | `createPhaseAskTracker`, `tick()` in src/liveness.js |
| Engine rules | Prompt lines the engine depends on (stage directions, backchannel, silent tools, `set_phase`, hidden notes and `ack`). The built-in prompt has them; an app prompt always gets them all appended under `## Engine Rules` | `ENGINE_PHONE_RULES`, `withEngineRules` in src/gemini_bridge.js |
| Probe | Hidden text turn that asks Gemini to call `ack`. No answer reconnects. The caller does not hear it | src/liveness.js |
| Check-in | After a spoken model turn, in any phase except `hold`, a short varied check-in twice (12s quiet), then a polite `end_call` | src/liveness.js |
| Barge-in | Local VAD. Server activity detection is off. `activityStart` interrupts the model. A short "mhm" does not. A real talk-over lets the current sentence finish, or 500ms, then Twilio `clear`. `bargeIn: false` leaves that timing to the caller, which calls `interrupt()` | src/gemini_bridge.js |
| Cut off | An AI line stopped by a clear (barge-in, `send_dtmf`, bracket turn) before its audio finished. Only the played part is written, `cutOff: true`. Nothing played: no row (`ai_turn_unplayed`). The other end state is heard: audio finished, full row. No row until then | `trimUnplayedAi`, `drainHeard` in src/gemini_bridge.js |
| Stock mode | A/B test switch, off by default: Gemini drives. Gemini's automatic activity detection finds turns and barge-in; the engine sends no activity signals and no hidden notes of its own (logs `would_send` with the kind instead). Tools, app notes, deaf/mute and goodbye hangup unchanged | `stockMode` option or `PRESSZERO_STOCK_MODE=1`, `buildRealtimeInputConfig` in src/gemini_bridge.js |
| Bridge event | Live notice from the session: transcript chunk, phase/ready state, tool call, setup complete, scrubbed error, counters | `onEvent` in src/gemini_bridge.js |
| Bridge | The local relay between a phone line and Gemini Live. Twilio Media Streams is one transport. `createGeminiBridge` takes audio in/out callbacks | src/gemini_bridge.js |
| Playback mark | Twilio Media Streams `mark` the bridge sends after goodbye audio; hangup waits for Twilio to echo it, then a short pad | src/gemini_bridge.js |
| Tunnel | Public HTTPS route Twilio uses to reach the local server (Cloudflare or localhost.run) | src/call.js |
