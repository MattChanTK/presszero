# `src/server.js`

Local HTTP + WebSocket bridge server and atomic call-log persistence.

## Exports
- `saveCallLog(callRecord)` — Atomically writes `logs/<timestamp>_<callId>.json` and `.md` (temp file + `renameSync`) so callers/MCP clients can inspect live transcripts mid-call. Collapses `hold_music` entries into `*(Hold music — HH:MM:SS–HH:MM:SS)*`.
- `startBridgeServer(opts)` — Starts `http.Server` + `ws.WebSocketServer` on `127.0.0.1:<port>`:
  - `GET /health` — Returns `{ ok: true, activeCalls }` (used for tunnel readiness checks).
  - `GET/POST /twiml/:callId` — Returns TwiML `<Connect><Stream url="wss://.../media-stream/:callId" /></Connect>`.
  - `POST /status/:callId` — Receives Twilio `CallStatus` webhooks and updates/finalizes call logs.
  - `WS /media-stream/:callId` — Upgrades Twilio Media Stream connections and attaches `attachGeminiBridge` from `presszero/gemini-bridge` (the same module the package exports).
