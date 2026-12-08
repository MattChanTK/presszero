# Testing

Each suite: what it covers, when it runs, what it blocks. `kit/tools/check.sh` runs the fast ones (kit tests + `KIT_CHECKS` in kit.env).

| Suite | Covers | Runs | Blocks |
|---|---|---|---|
| `node src/test_audio.js` | μ-law/PCM sizing, DTMF synthesis | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_mcp_server.js` | stdio MCP JSON-RPC framing, `list_call_logs`, `read_call_log`, arg validation | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_gemini_bridge.js` | `classifyNonSpeech`, manual VAD, barge grace (sentence or 500ms), greet kick, goAway close-then-resume, silence, hold-music, probe, reconnect window, playback-mark hangup, silent reconnect, bracket filter | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_goaway_server.js` | Local fake Gemini `ws` server: real `goAway` and `--test-goaway-after` use the same handover. Old socket closed before the new one opens, handle replayed, gap audio in order, no `1008` | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_package_exports.js` | Package self-import: `presszero`, `presszero/audio`, `presszero/gemini-bridge`, `presszero/tunnel` | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_bridge_events.js` | `bargeIn: false` does not clear; `interrupt()` does; live transcript, state, tool, setup, scrubbed error, and counter events; hard-blocked fields; blind audio stays off Gemini | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_stock_mode.js` | Stock mode (`node:test`): automatic activity detection in setup, default setup unchanged, env switch and option override, no `activityStart`/`activityEnd`, no engine notes as timers run, app note still sent, deaf sends no audio, mute plays no audio or DTMF | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_tunnel.js` | `startPublicTunnel` with a fake spawn: named token not logged, Quick Tunnel URL, localhost.run fallback. No real cloudflared | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| kit self-tests | kit tools | `kit/tools/check.sh`, CI `tests` | merge |
| `node src/spike_liveness.js` | Live Gemini, no phone. S1–S5 in `docs/design/LIVENESS.md`. Needs `GEMINI_API_KEY` | by hand on a dev machine; a few cents of Gemini, no Twilio | — |
| Manual call | end-to-end call via `npm run call` | by hand only; bills Twilio + Gemini, ask first | — |
