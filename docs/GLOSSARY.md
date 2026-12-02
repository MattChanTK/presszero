# Glossary

One name per thing, so a bug report, ticket or chat can point at it without a screenshot. Use these names in docs, tickets, commits and copy; add a row when something gets a name.

| Name | What it is | Code |
|---|---|---|
| IVR | Automated phone menu ("press 1 for…") the agent navigates | `send_dtmf` in src/gemini_bridge.js |
| DTMF | Keypad tones sent in-band as audio (`0-9 * #`, `w` = pause) | `synthesizeDtmfMulawChunks` in src/audio.js |
| Goal / context | What the call must achieve / the brief the voice agent gets; nothing else is shared with it | src/call.js, src/mcp_server.js |
| Call log | Live Markdown + JSON transcript in `logs/<timestamp>_<callId>.*` | src/gemini_bridge.js |
| Hold music | Collapsed into one `*(Hold music)*` caption in call logs | src/gemini_bridge.js |
| Phase | `ivr`, `hold`, or `human`. The model sets it with `set_phase`. Hold turns probes and check-ins off | src/liveness.js |
| Probe | Hidden text turn that asks Gemini to call `ack`. No answer reconnects. The caller does not hear it | src/liveness.js |
| Check-in | After a spoken model turn, in any phase except `hold`, a short varied check-in twice (12s quiet), then a polite `end_call` | src/liveness.js |
| Barge-in | `START_OF_ACTIVITY_INTERRUPTS`. A real start of speech cuts the model and the bridge sends Twilio `clear`. Start detection is `START_SENSITIVITY_LOW` with a 400ms prefix so a short echo does not | src/gemini_bridge.js |
| Bridge | The local relay between Twilio Media Streams and Gemini Live | src/gemini_bridge.js |
| Playback mark | Twilio Media Streams `mark` the bridge sends after goodbye audio; hangup waits for Twilio to echo it, then a short pad | src/gemini_bridge.js |
| Tunnel | Public HTTPS route Twilio uses to reach the local server (Cloudflare or localhost.run) | src/call.js |
