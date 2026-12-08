# Code overview

How it is built and where to change things. File-by-file detail in `docs/code/`. Keep updated when files change.

Node.js 20+, ESM, no build step. Deps: `dotenv`, `twilio`, `ws`. Entry points in package.json scripts. Package exports: `presszero` and `presszero/gemini-bridge` (`src/gemini_bridge.js`), `presszero/audio` (`src/audio.js`), `presszero/tunnel` (`src/tunnel.js`). The CLI imports that bridge and tunnel. Hook list: [ARCHITECTURE.md](ARCHITECTURE.md).

## System architecture and data flow

```mermaid
flowchart LR
  User["User"]
  McpClient["MCP client"]

  subgraph Local["Your computer"]
    Mcp["src/mcp_server.js"]
    Call["src/call.js<br/>call controller"]
    User -->|CLI| Call
    McpClient <-->|"JSON-RPC over stdio"| Mcp
    Mcp -->|"spawns call.js"| Call
    Call -->|"starts"| Server["src/server.js<br/>HTTP + WebSocket :8787"]
    Server -->|"upgrades /media-stream/:callId"| Bridge["src/gemini_bridge.js<br/>live session, tools, transcript"]
    Audio["src/audio.js<br/>codec conversion + DTMF"]
    Bridge -->|"record updates"| Persist["saveCallLog"]
    Call -->|"initial / polled status updates"| Persist
    Server -->|"status callback updates"| Persist
    Persist --> Logs[("logs/<timestamp>_<callId>.json<br/>logs/<timestamp>_<callId>.md")]
    Mcp <-->|"list / read requests + records"| Logs
    Call -->|"starts or uses public route"| Tunnel["HTTPS/WSS tunnel<br/>Cloudflare, localhost.run, or configured URL"]
  end

  Call <-->|"Twilio REST: create call, status poll / hangup"| Twilio["Twilio Voice<br/>+ Media Streams"]
  Twilio -->|"HTTPS: fetch TwiML, post status"| Tunnel
  Twilio <-->|"WSS: bidirectional 8 kHz μ-law media"| Tunnel
  Tunnel <-->|"forward to 127.0.0.1:8787"| Server
  Twilio <-->|"PSTN voice"| Phone["Destination phone<br/>IVR / human"]

  Bridge <-->|"input: 16 kHz PCM<br/>output: 24 kHz PCM, transcripts, tool calls"| Gemini["Gemini Live API"]
  Audio -.->|"8 kHz μ-law ↔ PCM conversion;<br/>synthesized DTMF frames"| Bridge
```

The call controller starts the local bridge and a public tunnel (or uses a configured `PUBLIC_URL`), then asks Twilio to dial. When the call is answered, Twilio fetches `/twiml/:callId`; the returned TwiML opens `/media-stream/:callId` through the tunnel. `/status/:callId` callbacks and a Twilio status poll update the call record.

During the call, the bridge relays phone audio to Gemini and Gemini audio back through Twilio. `src/audio.js` converts Twilio's 8 kHz μ-law to Gemini's 16 kHz PCM input and Gemini's 24 kHz PCM output back to 8 kHz μ-law. Gemini tool calls can request synthesized DTMF, change the call phase, label a speaker, or end the call; DTMF is sent as audio on the Twilio media stream.

The bridge and call controller persist the call record atomically as JSON and Markdown under `logs/`. The JSON record includes the supplied goal and context as well as call metadata; the Markdown log contains the goal, transcript, summary, and events. The MCP server starts calls through `src/call.js` and reads these local logs; it does not carry call audio.

For other Node.js apps, `presszero` / `presszero/gemini-bridge` export `createGeminiBridge` with a caller-provided audio transport, `presszero/audio` exports the codec and DTMF helpers, and `presszero/tunnel` exports `startPublicTunnel`. `bargeIn` defaults on. The app sets it off and uses `onEvent`. See [ARCHITECTURE.md](ARCHITECTURE.md).

| File | What | Change here for |
|---|---|---|
| [`src/call.js`](code/call.md) | CLI (`npm run call`): reads .env, starts tunnel via `src/tunnel.js`, starts server, places Twilio call, polls status | call flags, Twilio dial |
| [`src/tunnel.js`](code/tunnel.md) | `startPublicTunnel`: named cloudflared (`CLOUDFLARE_TUNNEL_TOKEN` + `PUBLIC_URL`), else Quick Tunnel, else localhost.run. Package entry `presszero/tunnel` | tunnel autostart |
| `src/config.js` | Tracked non-secret defaults (`DEFAULT_GEMINI_LIVE_MODEL`, `DEFAULT_GEMINI_VOICE`, `DEFAULT_GEMINI_LANGUAGE`, `DEFAULT_PORT`, `DEFAULT_MAX_MINUTES`) | default model, voice, language, port, timeout |
| [`src/server.js`](code/server.md) | HTTP + WebSocket server on `PORT` (8787): TwiML webhook, Twilio Media Stream socket, hands audio to the bridge | webhook routes, stream handling |
| [`src/liveness.js`](design/LIVENESS.md) | Probe/phase/check-in timers, the one owner of hidden notes (reply probe, hold phase check, ivr phase ask, check-ins, not-heard note); `setPaused` while the app holds the floor. No sockets. | when to probe, hold, check-in wording, reconnect streak |
| [`src/gemini_bridge.js`](code/gemini-bridge.md) | Gemini Live session: system prompt, tools `send_dtmf`, `set_phase`, `ack`, `set_speaker_name`, `end_call`, barge-in, goAway close-then-resume, callback `transport` or Twilio `attachTwilio` (one ingest path), live transcript logs to `logs/` | agent behaviour, prompts, tools, log format, package API |
| [`src/audio.js`](code/audio.md) | pure-JS μ-law 8k <-> PCM 16k/24k transcoding, resample helpers, DTMF tone synthesis. Package entry `presszero/audio` | audio formats, DTMF |
| [`src/mcp_server.js`](code/mcp-server.md) | zero-dep stdio MCP server: `place_phone_call` (async), `list_call_logs`, `read_call_log` | MCP tools |
| `src/test_audio.js` | assert-based audio + DTMF tests (run by `kit/tools/check.sh`) | |
| `src/test_mcp_server.js` | zero-dep stdio MCP JSON-RPC + log tool tests (run by `kit/tools/check.sh`) | |
| `src/test_gemini_bridge.js` | Gemini bridge VAD, silence, hold-music, probe, reconnect, playback-mark hangup (run by `kit/tools/check.sh`) | |
| `src/test_liveness.js` | Liveness timers and the airline hold replay (run by `kit/tools/check.sh`) | |
| `src/test_package_exports.js` | Self-import of `presszero`, `presszero/audio`, `presszero/gemini-bridge`, `presszero/tunnel` (run by `kit/tools/check.sh`) | |
| `src/test_bridge_events.js` | `bargeIn: false`, `interrupt()`, live `onEvent`, hard-blocked fields, blind line audio, `setHearing` / `setSpeaking` (run by `kit/tools/check.sh`) | |
| `src/test_stock_mode.js` | Stock mode: setup fields, env vs option, no activity signals, no engine notes, app note sent, deaf/mute walls; default setup unchanged (run by `kit/tools/check.sh`) | |
| `src/test_tunnel.js` | Named, quick, and fallback tunnel start with a fake spawn (run by `kit/tools/check.sh`) | |
