# `src/call.js`

CLI entry point (`npm run call` / `presszero` bin) that validates `.env`, starts a public tunnel + local bridge server, places an outbound Twilio call, and waits for completion.

## Key Flow
1. Parses flags (`--to`, `--goal`, `--context`, `--context-file`, `--caller-name`, `--voice`, `--language`, `--model`, `--max-minutes`, `--public-url`, `--dry-run`, `--test-goaway-after`, `--test-goaway-every`).
2. In `--dry-run`, prints config status and the generated system prompt (imported from `presszero/gemini-bridge`) without dialing. The live call path starts `src/server.js`, which imports that same module.
3. Starts `startBridgeServer` on `PORT` (default `8787`) and opens a public HTTPS tunnel through `startPublicTunnel` in [`src/tunnel.js`](tunnel.md):
   - `PUBLIC_URL` / `--public-url` if provided
   - Named Cloudflare Tunnel when that URL is set and `CLOUDFLARE_TUNNEL_TOKEN` is set
   - Free Cloudflare Quick Tunnel (`cloudflared tunnel --url`)
   - Automatic `localhost.run` SSH fallback if Quick Tunnel fails, followed by `/health` readiness verification.
4. Dials via `twilioClient.calls.create` with TwiML (`/twiml/:callId`), status callbacks (`/status/:callId`), and `timeLimit` (default `30` min).
5. Polls Twilio call status as a backup in case status webhooks are missed, then prints summary and saved log paths on completion.
