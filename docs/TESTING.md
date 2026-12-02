# Testing

Each suite: what it covers, when it runs, what it blocks. `kit/tools/check.sh` runs the fast ones (kit tests + `KIT_CHECKS` in kit.env).

| Suite | Covers | Runs | Blocks |
|---|---|---|---|
| `node src/test_audio.js` | μ-law/PCM sizing, DTMF synthesis | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_mcp_server.js` | stdio MCP JSON-RPC framing, `list_call_logs`, `read_call_log`, arg validation | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| `node src/test_gemini_bridge.js` | `classifyNonSpeech`, VAD, silence filtering, hold-music, reconnect, partial-turn flush, playback-mark hangup, fresh-session continuation, apology threshold | `kit/tools/check.sh` (via `KIT_CHECKS`), CI `tests` | merge (`tests` required) |
| kit self-tests | kit tools | `kit/tools/check.sh`, CI `tests` | merge |
| Manual call | end-to-end call via `npm run call` | by hand only; bills Twilio + Gemini, ask first | — |
