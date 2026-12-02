# Testing

Each suite: what it covers, when it runs, what it blocks. `kit/tools/check.sh` runs the fast ones (kit tests + `KIT_CHECKS` in kit.env).

| Suite | Covers | Runs | Blocks |
|---|---|---|---|
| `node src/test_audio.js` | μ-law/PCM sizing, DTMF synthesis | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_mcp_server.js` | stdio MCP JSON-RPC framing, `list_call_logs`, `read_call_log`, arg validation | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_gemini_bridge.js` | `classifyNonSpeech`, VAD (`START_SENSITIVITY_LOW`, 400ms prefix), barge-in clear, goAway close-then-resume, silence, hold-music, probe, reconnect window, playback-mark hangup, silent reconnect, bracket filter | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_liveness.js` | probe, phase, hold, 12s check-in after an ivr greeting, failure window, Air Canada `c4876334e6b6` replay | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| kit self-tests | kit tools | `kit/tools/check.sh`, CI `tests` | merge |
| `node src/spike_liveness.js` | Live Gemini, no phone. S1–S5 in `docs/design/LIVENESS.md`. Needs `GEMINI_API_KEY` | by hand on Matthew's Mac; a few cents of Gemini, no Twilio | — |
| Manual call | end-to-end call via `npm run call` | by hand only; bills Twilio + Gemini, ask first | — |
