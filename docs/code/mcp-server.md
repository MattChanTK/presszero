# `src/mcp_server.js`

Zero-dependency stdio MCP server (JSON-RPC 2.0 over stdin/stdout) for Antigravity, Claude Code, Cursor, and other MCP clients.

## Tools
- `place_phone_call` — Spawns `src/call.js` with `to`, `goal`, optional `context`, `context_file`, `caller_name`, `voice`, `max_minutes`, `dry_run`, and `wait` (defaults to `false`: starts detached with stdout/stderr redirected to `logs/launcher-<timestamp>-<pid>.out` instead of pipes so the live call never hits `EPIPE` after returning, polls that file for Twilio `Call SID`, and returns `callId`, `mdPath`, and `launcherOutputPath` immediately; supports `PRESSZERO_CALL_SCRIPT` override for tests).
- `list_call_logs` — Returns recent `logs/*.json` summaries (status, target, goal, summary, turn count, error messages).
- `read_call_log` — Returns the full Markdown transcript (`logs/*.md`) matching a `call_id` or filename.
