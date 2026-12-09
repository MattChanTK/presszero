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

The session returns `start({ streamSid })`, `pushMulaw8k`, `pushPcm16k`, `playLineAudio`, `interrupt`, `replyTool`, `sendHiddenTurn`, `setPhase`, `phase`, `counters`, `markPlayed`, `stop`, `close`, `isReady`.

For an app that owns the call: `systemInstruction` may be a function `({ resumeTranscript, phase, resuming })` called on every connect, so the app has one prompt and a reconnect still carries the conversation. `phase` is always the live phase. If the function throws or returns no text, the engine emits an `error` event with source `app` and uses the built-in prompt for that connect. `silenceCheckIns: false` turns off the quiet-line check-ins and the polite end; the app decides when the call ends. `silenceCheckInPhases` (default `['ivr', 'human']`) limits where check-ins run; hold never checks in. `['human']` keeps a quiet menu or a silent transfer from being ended. The farewell fallback still calls `onHangupRequested` when the model says goodbye, so that app must treat `onHangupRequested` as advice, not as a hangup. `toolWaitNoteMs` (default 0, off): in phase human, while a deferred tool is pending and the other side has been quiet that long, the model gets one hidden note to say a short waiting line in its own words (at most 2 per tool); when a tool that was pending 1 s or more clears, the check-in clocks restart, so the answer is never cut off by a check-in. `logTranscripts: false` keeps spoken words out of the console. `sendHiddenTurn(text)` gives the model an app note (false when the session is not ready). The note enters the model's context, so it must never hold a hard-blocked field, a blind DTMF value or a local TTS value. `setPhase(name)` and `phase()` share ivr/hold/human with the app. `phaseAskExchanges` (default 2, 0 turns it off): still in ivr after that many back-and-forths, liveness sends a `phase_ask` probe (`PHASE_ASK_TEXT`) asking whether the model is talking with a person (or a conversational AI agent) or an automated system; the model answers with `set_phase` (source `check`). Liveness is the one owner of hidden notes, so the ask goes out only when the model is idle and no other probe or check-in went out; each ask doubles the wait for the next, and an unanswered ask is logged (`probe_unanswered`) but is not a session failure. An AI turn that starts with a stage direction (`[On hold]`, `(silence)`, `{pause}`, `<no speech>`) is muted, never shown as a partial, and kept out of the transcript; if it went on to real words, a `stage_direction_dropped` event (length only) records it and liveness sends the model one hidden note (`UNHEARD_TURN_TEXT`) once it is idle, so it repeats the words without brackets. `ENGINE_PHONE_RULES` exports the prompt lines the engine depends on (stage directions, backchannels, silent tools, `set_phase`, hidden notes and `ack`). The engine always appends the full block after an app prompt (`withEngineRules`, under `## Engine Rules`), so an app must not copy them and an engine fix reaches it with the pin bump.

Server VAD stays off. Local RMS still sends `activityStart` / `activityEnd` (`ACTIVITY_END_SILENCE_MS` 400). The 2s greet and liveness probes stay inside the bridge.

`bargeIn` defaults to `true` (the CLI). `false` means the client owns the 1 second sustain and 0.5 second grace. Talk-over does not clear playback. `interrupt()` with caller audio open cuts in. `interrupt()` with no local speech only clears playback and does not send a hidden turn.

`onEvent(event)`:

| `type` | When |
| :--- | :--- |
| `transcript` | Each live chunk (`partial: true`) and the finished line (`partial: false`) |
| `state` | `phase`, `geminiReady`, `reconnecting` |
| `tool_call` | Every tool, including `transfer_to_user` and `request_user_input` |
| `setup_complete` | Gemini setup finished (`mode`: `initial`, `resume`, or `fresh`) |
| `error` | `message.error`, socket errors, and non-1000 close codes. `message` and `code` are scrubbed |
| `counters` | `audioBatchesSent`, `inputTranscriptions`, `modelAudioFrames`, `turnComplete` |

`extraTools` adds function declarations. A name that matches a built-in throws at startup. `toolWording` (`{ end_call: { description, parameters? } }`) replaces a built-in tool's description, and its parameters if given, with the app's own (an app prompt that differs from the engine's default needs tools worded to match). The engine still runs the tool; new parameters must keep the ones the built-in reads (`send_dtmf` digits, `set_speaker_name` name, `set_phase` phase) and extra ones reach `onToolCall`. An unknown name throws. `onToolCall({ id, name, args })` returns `{ defer: true }` to answer later with `replyTool`, or `{ response, scheduling }` to answer now. Return nothing and a built-in tool (`send_dtmf`, `set_phase`, `ack`, `set_speaker_name`, `end_call`) runs as in the CLI. `replyTool` returns `true` when the result was written to the open socket. A resume reconnect queues it until `setupComplete`. A fresh session drops it and emits `tool_cancelled`. While a deferred call is open, liveness probes stay off. `counters` events are at most once a second, plus `turnComplete` and each input transcription. `counters()` always returns the current numbers.

## Secrets

`HARD_BLOCKED_FIELDS` cannot be enabled by `promptFields`, `askLiveKeys`, or `fieldOverrides`. When `blockedKeys` is passed it must list every hard-blocked field. Errors name the key, not the value.

`playLineAudio` clears queued model audio on the first chunk of a burst, then writes μ-law to the transport only. Later chunks in that burst extend the gate. They do not clear the audio already sent. Caller frames during the whole clip and its echo tail are not a turn and are not sent to Gemini. A deferred tool that is still open after 120s is cancelled (`reason: 'timeout'`) and Gemini gets an error result. A blind DTMF or local TTS value does not go to Gemini, the call log, or the transcript. `replyTool` throws if the response carries a hard-blocked key, or a `field_type` / `field` / `field_key` / `key` whose value is a hard-blocked name. It does not store that response on the call record.
