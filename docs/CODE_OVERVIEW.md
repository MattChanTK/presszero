# Code overview

How it is built and where to change things. File-by-file detail in `docs/code/`. Keep updated when files change.

Node.js 20+, ESM, no build step. Deps: `dotenv`, `twilio`, `ws`. Entry points in package.json scripts. Package exports: `presszero/audio` (`src/audio.js`), `presszero/gemini-bridge` (`src/gemini_bridge.js`). The CLI imports that bridge.

| File | What | Change here for |
|---|---|---|
| [`src/call.js`](code/call.md) | CLI (`npm run call`): reads .env, starts tunnel (Quick Tunnel, named tunnel, or localhost.run fallback), starts server, places Twilio call, polls status | call flags, tunnel logic, Twilio dial |
| `src/config.js` | Tracked non-secret defaults (`DEFAULT_GEMINI_LIVE_MODEL`, `DEFAULT_GEMINI_VOICE`, `DEFAULT_GEMINI_LANGUAGE`, `DEFAULT_PORT`, `DEFAULT_MAX_MINUTES`) | default model, voice, language, port, timeout |
| [`src/server.js`](code/server.md) | HTTP + WebSocket server on `PORT` (8787): TwiML webhook, Twilio Media Stream socket, hands audio to the bridge | webhook routes, stream handling |
| [`src/liveness.js`](design/LIVENESS.md) | Probe/phase/check-in timers. No sockets. | when to probe, hold, check-in wording, reconnect streak |
| [`src/gemini_bridge.js`](code/gemini-bridge.md) | Gemini Live session: system prompt, tools `send_dtmf`, `set_phase`, `ack`, `set_speaker_name`, `end_call`, barge-in, goAway close-then-resume, callback `transport` or Twilio `attachTwilio` (one ingest path), live transcript logs to `logs/` | agent behaviour, prompts, tools, log format, package API |
| [`src/audio.js`](code/audio.md) | pure-JS μ-law 8k <-> PCM 16k/24k transcoding, resample helpers, DTMF tone synthesis. Package entry `presszero/audio` | audio formats, DTMF |
| [`src/mcp_server.js`](code/mcp-server.md) | zero-dep stdio MCP server: `place_phone_call` (async), `list_call_logs`, `read_call_log` | MCP tools |
| `src/test_audio.js` | assert-based audio + DTMF tests (run by `kit/tools/check.sh`) | |
| `src/test_mcp_server.js` | zero-dep stdio MCP JSON-RPC + log tool tests (run by `kit/tools/check.sh`) | |
| `src/test_gemini_bridge.js` | Gemini bridge VAD, silence, hold-music, probe, reconnect, playback-mark hangup (run by `kit/tools/check.sh`) | |
| `src/test_liveness.js` | Liveness timers and the Air Canada hold replay (run by `kit/tools/check.sh`) | |
| `src/test_package_exports.js` | Self-import of `presszero/audio` and `presszero/gemini-bridge` (run by `kit/tools/check.sh`) | |
