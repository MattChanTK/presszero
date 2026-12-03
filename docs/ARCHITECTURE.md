# Package API

Node 20 ESM. Install with `github:MattChanTK/presszero#<tag or sha>`. No npm publish. `node src/call.js` keeps barge-in on and does not need these hooks.

## Imports

| Import | Use |
| :--- | :--- |
| `presszero` | Same module as `presszero/gemini-bridge` |
| `presszero/gemini-bridge` | `createGeminiBridge`, `createGeminiSession`, `HARD_BLOCKED_FIELDS`, `assertNoHardBlockedOverride`, `scrubSecretText` |
| `presszero/audio` | `twilioMulaw8kToGeminiPcm16k`, `geminiPcm24kToTwilioMulaw8k`, `synthesizeDtmfMulawChunks`, resample and μ-law helpers |
| `presszero/tunnel` | `startPublicTunnel({ port, publicUrl, tunnelToken })`, `waitForTunnelReady(url)` |

`startPublicTunnel` reads `PUBLIC_URL` and `CLOUDFLARE_TUNNEL_TOKEN` when those arguments are omitted. A URL plus a token starts named `cloudflared`. No URL starts a Quick Tunnel, then localhost.run. The token is not logged.

## Bridge

`createGeminiBridge({ transport, ... })` needs `transport.sendAudio(mulaw8kBase64)`. Optional: `clear`, `mark(name)`, `isOpen`.

The session returns `start({ streamSid })`, `pushMulaw8k`, `pushPcm16k`, `playLineAudio`, `interrupt`, `replyTool`, `counters`, `markPlayed`, `stop`, `close`, `isReady`.

Server VAD stays off. Local RMS still sends `activityStart` / `activityEnd` (`ACTIVITY_END_SILENCE_MS` 400). The 2s greet and liveness probes stay inside the bridge.

`bargeIn` defaults to `true` (the CLI). `false` means the caller owns the 1 second sustain and 0.5 second grace. Talk-over does not clear playback. Call `interrupt()` when the caller decides to cut in.

`onEvent(event)`:

| `type` | When |
| :--- | :--- |
| `transcript` | Each live chunk (`partial: true`) and the finished line (`partial: false`) |
| `state` | `phase`, `geminiReady`, `reconnecting` |
| `tool_call` | Every tool, including `transfer_to_user` and `request_user_input` |
| `setup_complete` | Gemini setup finished (`mode`: `initial`, `resume`, or `fresh`) |
| `error` | `message.error`, socket errors, and non-1000 close codes. `message` and `code` are scrubbed |
| `counters` | `audioBatchesSent`, `inputTranscriptions`, `modelAudioFrames`, `turnComplete` |

`extraTools` adds function declarations. `onToolCall({ id, name, args })` returns `{ defer: true }` to answer later with `replyTool`, or `{ response, scheduling }` to answer now. Return nothing and a built-in tool (`send_dtmf`, `set_phase`, `ack`, `set_speaker_name`, `end_call`) runs as in the CLI.

## Secrets

`HARD_BLOCKED_FIELDS` cannot be enabled by `promptFields`, `askLiveKeys`, or `fieldOverrides`. When `blockedKeys` is passed it must list every hard-blocked field. Errors name the key, not the value.

`playLineAudio` writes μ-law to the transport only. A blind DTMF or local TTS value does not go to Gemini, the call log, or the transcript. `replyTool` throws if the response object contains a hard-blocked value, and it does not store that response on the call record.
