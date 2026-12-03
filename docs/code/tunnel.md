# `src/tunnel.js`

Public HTTPS route for Twilio. Package entry: `presszero/tunnel`. `src/call.js` calls `startPublicTunnel` and then `waitForTunnelReady`.

## Exports
- `startPublicTunnel({ port, publicUrl, tunnelToken, spawnImpl, log, warn })` — `publicUrl` defaults to `PUBLIC_URL`. `tunnelToken` defaults to `CLOUDFLARE_TUNNEL_TOKEN`. URL plus token: named `cloudflared tunnel run --token`. No URL: Quick Tunnel, then localhost.run. URL and no token: return the URL and no process. The token is not logged.
- `startNamedCloudflaredTunnel(token, spawnImpl)` / `startCloudflaredTunnel(port, spawnImpl)` / `startLocalhostRunTunnel(port, spawnImpl)` — the three process starters. The named tunnel resolves on `spawn` and rejects if `cloudflared` cannot start. Stdout is drained and not logged.
- `waitForTunnelReady(publicUrl, { timeoutMs, fetchImpl })` — polls `{url}/health` until HTTP OK (default 25s).
