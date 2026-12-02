# Liveness: probe, phase, no reconnect cap

Status: implemented on this branch. Matthew approved the design. Diagrams: `d1` to `d7` mermaid files in this folder. The original proposal referenced PNGs; those files were not in the upload, so the mermaid sources are the diagrams.

Controller: `src/liveness.js`. Wiring: `src/gemini_bridge.js`.

## 1. Why

Air Canada call `c4876334e6b6` (9:07 to 9:11 PM PT, Dec 1) died on hold. The deaf watchdog fired 9 times in 4 minutes. Every fire was a false alarm: the socket was open and Gemini was correctly quiet. After 8 reconnects the fixed cap hung up (`gemini_unrecoverable`). Each reconnect forced the bot to speak. It said `[On hold]` seven times and apologised once.

| Piece | Flaw |
|---|---|
| Deaf watchdog | "Sound in, nothing out" counted as a freeze. Hold music, IVR, and long announcements look like that. |
| `MAX_TOTAL_RECONNECTS = 8` | Every reconnect counted forever. False alarms burned the cap. |
| Forced wake | After every fresh session the model was made to speak, including on hold. |

## 2. Goal

1. Reconnect only when the model is provably unresponsive, or the socket really closed.
2. Do not reconnect because the line is legitimately quiet (hold, IVR, caller still talking).
3. Do not stop the call because of how many reconnects happened. Stop on repeated, recent, real failures.
4. A reconnect is silent to the other party, except a half-spoken sentence.
5. Be clear about who owes the next turn. Prompt the other party only when a person has gone quiet.

Non-goals: live call transfer (APP-002), listen-in, changing the model or voice.

## 3. What the Live API gives us

No app-level ping exists. A frozen session can keep the socket open. The check has to go through the model.

`clientContent` can be sent during a session. For conversational models it interrupts generation, so a probe is sent only when the model is idle.

Function calls block until `toolResponse`. `ack` and `set_phase` are declared `NON_BLOCKING` and answered with `scheduling: SILENT`. The bridge always sends `toolResponse` immediately, so a model that ignores those fields still unblocks. Whether this model actually stays silent is an open spike (`src/spike_liveness.js`).

`goAway` is the ~10 minute connection limit. It stays a planned handoff, not a failure.

## 4. Design

### 4.1 One signal

`onModelActivity({ via, tool })`. Any of these is activity:

- Audio forwarded to Twilio
- Output transcript
- Any tool call, including `ack`, `send_dtmf`, `set_phase`, `set_speaker_name`, `end_call`
- A server turn signal: `turnComplete`, `generationComplete`, `interrupted`, `waitingForInput`, or top-level `voiceActivity` (`via: 'turn'`)

That signal clears the Gemini-owes timer, succeeds an in-flight probe, and starts `modelBusyWindowMs`. `model_activity` is logged only when this changes liveness state, not once per audio frame.

Liveness does not need `interrupted`. With `activityHandling: NO_INTERRUPTION` the server may never send it. Audio forwarded to Twilio, the output transcript, any tool, `turnComplete`, `generationComplete`, `waitingForInput`, and top-level `voiceActivity` still clear a reply-owed probe. A mid-sentence wake on reconnect is `modelAudioThisTurn` with no `turnComplete` yet. It does not look at `interrupted`. If `interrupted` does arrive, it still counts as activity. It does not clear Twilio playback and it does not clear `modelAudioThisTurn`.

### 4.2 Who owes the next turn

| Who owes | When | If they stay silent | Phase |
|---|---|---|---|
| Gemini | Caller finished a turn and there has been no model activity | Hidden probe | `ivr` or `human`. Off in `hold` |
| The other party | Model finished a spoken turn | a short varied check-in | `human` only |
| Nobody | Hold, or a turn is in progress | Nothing | `hold`, or mid-turn |

The timers are exclusive. Caller speech clears Gemini-owes until they finish.

Caller turn end: RMS at or above `speechRmsThreshold` (350), then `callerEndQuietMs` (800) of quiet. Gemini's own end-of-activity also counts. Continuous loud audio never ends the turn, so it never probes. That is the Air Canada bug: the old watchdog treated loud hold audio as a freeze.

### 4.3 Hidden probe

Text, `clientContent`, role `user`, `turnComplete: true`:

> System liveness check, not from the caller. Call the `ack` tool now. Do not speak. Afterwards, reply to the caller only if their last message still needs a reply. Otherwise stay silent.

Send only when all of these hold: caller turn ended, no model activity for `probeAfterMs` (5000), model idle (`modelBusyWindowMs` 2000), no tool response pending, no hangup, not reconnecting, Gemini ready, phase is not `hold`, and `probeMinGapMs` (20000) since the last reply probe.

Any model activity within `probeAckMs` (3000) is success. No activity is `probe_timeout`: close the old socket with 1000, open a fresh one, drop the resumption handle. The reply is still owed, and the token gap is cleared so the new session can be probed after `probeAfterMs` rather than 20s later.

Probe text and `ack` are not written to the transcript and not put in resume context.

A check-in nudge that gets no model activity within `probeAckMs` is the same kind of freeze.

### 4.4 Spoken check-in

Only in `human`, after audio was sent to Twilio and then `turnComplete`. A bare `set_phase` or `ack` does not arm it.

After `theirSilenceMs` (12000) with no caller speech, the bridge sends a hidden note. It says the other person has been quiet for about that many seconds, and tells the model to check in in its own short words, never repeating a prior check-in. Examples in the note: "you still with me?", "hello?", "did I lose you?". The note is not a line to read aloud. A spoken check-in, including one the model starts on its own, counts as a try and restarts the timer. After `stillThereMaxTries` (2), the bridge tells the model to say a brief goodbye and call `end_call`. That is a normal hangup, not `gemini_unrecoverable`. Both knobs live in `LIVENESS_DEFAULTS`. The note's seconds are `theirSilenceMs`, so a caller override stays in one place.

### 4.5 Phase

`set_phase({ phase: "ivr" | "hold" | "human" })`. Default `ivr`. Same-value calls are no-ops and still count as activity.

| Phase | Gemini-owes probe | They-owe check-in |
|---|---|---|
| `ivr` | On | Off |
| `hold` | Off | Off |
| `human` | On | On, after a spoken model turn |

Entering `human` re-arms timers if the caller is still unanswered. It does not tell the model to greet.

Hold music gaps, song changes, and silence do nothing. The only hold action is a phase check after a finished speech turn (`classifyNonSpeech` is neither music nor silence) plus `holdSpeechGraceMs` (12000) of model silence. At most one per `holdCheckMinGapMs` (60000). The question:

> System check, not from the caller. Is a live person speaking to you, or is it a recording? Call `set_phase` with `human` or `hold`. Do not speak.

No answer is a freeze. Music after that speech turn does not arm another check.

Prompt: on hold, call `set_phase` hold and say nothing. Never write `[On hold]`. Call `human` when a live person speaks, `ivr` when a menu returns. A fresh session's resume block states the current phase.

### 4.6 Reconnect policy

No fixed total cap.

A failure is a probe timeout, a close we did not initiate, or a new socket that misses `setupComplete` within `connectTimeoutMs` (8000). Not failures: our own close, `goAway`, and the polite `end_call` after check-ins.

Backoff for consecutive failures: 0, 0.5, 1, 2, 4s, plus small jitter. `maxFailuresInWindow` (4) inside `failureWindowMs` (60000) hangs up with `gemini_unrecoverable`. The list clears when a probe is answered or a model turn reaches `turnComplete`.

`1007`, `1011`, or no handle means fresh with transcript. Otherwise resume. A probe failure is always fresh.

Twilio `timeLimit` (`--max-minutes`, default 30) remains the absolute backstop.

### 4.7 Silent reconnect and the caller buffer

The fresh prompt gets the transcript and the phase. Caller audio during the gap is buffered and the whole buffer is replayed. Cap `pendingAudioMaxMs` 60000 (about 3000 frames of 20ms). Older frames drop off the front. Replay is a burst, same as today.

No wake on an idle drop. If `modelAudioThisTurn` is set (audio already sent to Twilio, no `turnComplete` yet), one wake says to finish the sentence and not apologise. That flag is not cleared by `interrupted`. A transcript-only partial is not mid-sentence: the other party did not hear it. It is still flushed into the resume prompt.

`RECONNECT_APOLOGY_MS` stays because the post-tool hangup grace uses it.

Bracket-only output (`[On hold]`, `(silence)`) is not transcript and not resume text. If the first output-transcript delta of a turn starts with `[` or `(`, the bridge sends Twilio `clear` and drops the rest of that turn's audio. A few hundred milliseconds can already have played if audio beat the transcript.

### 4.8 No barge-in

Call `dcad8f81c437` on `gemini-3.8-live` had 0 errors and 0 reconnects, and liveness was fine. The bot still stopped mid-sentence. Caller transcripts were junk one-word bits (`Aí`, `pick`, `Oi`, `baila`): noise and echo. Gemini's default `ActivityHandling` is `START_OF_ACTIVITY_INTERRUPTS`, which cuts the model turn, and the bridge then sent Twilio `clear`, which dropped the audio already queued.

Setup now sets `realtimeInputConfig.activityHandling` to `NO_INTERRUPTION` (Live API `RealtimeInputConfig.activityHandling`, enum `ActivityHandling`). `automaticActivityDetection` stays enabled (`disabled: false`, same 450ms silence and 200ms prefix), so a caller turn still ends. The bridge does not send Twilio `clear` for caller media or for `serverContent.interrupted`. `clear` remains for `send_dtmf` and for a bracket-only turn. Hangup does not clear: it still waits until the goodbye has played.

The system prompt says the model keeps hearing the other person while it talks. Real words over the bot: finish the current phrase briefly, or say a short "oh, go ahead" and stop, then answer. Backchannels (`yeah`, `mm-hm`, `ok`) and noise are ignored. Whether the model follows that is not something the bridge can force.

## 5. Diagrams

- [d1_liveness_states.mmd](d1_liveness_states.mmd) who owes, probe, check-in, reconnect
- [d2_phase_states.mmd](d2_phase_states.mmd) ivr, hold, human
- [d3_normal.mmd](d3_normal.mmd) normal turn and a slow-but-alive probe
- [d4_hold.mmd](d4_hold.mmd) music gaps do nothing, speech gets a phase check
- [d5_frozen.mmd](d5_frozen.mmd) probe timeout, silent fresh session
- [d6_socket_drop.mmd](d6_socket_drop.mmd) real close, buffer, mid-sentence wake
- [d7_still_there.mmd](d7_still_there.mmd) spoken check-in

## 6. Events and config

Events added: `model_activity`, `probe_sent`, `probe_timeout`, `phase_change`, `check_in_sent`, `check_in_exhausted`, `reconnect` (`cause`, `mode`, `failuresInWindow`, `backoffMs`).

Removed: `gemini_deaf_watchdog`, `fresh_resume_wake`.

Stats: `probesSent`, `probesAnswered`, `probeTimeouts`, `probeAnswerLatency` (p50, p95), `checkInsSent`, `reconnects`, `phaseChanges`, `callerTurnsNeverEnded`.

Knobs on `createGeminiSession`, defaults in `LIVENESS_DEFAULTS`: `probeAfterMs` 5000, `probeAckMs` 3000, `probeMinGapMs` 20000, `callerEndQuietMs` 800, `modelBusyWindowMs` 2000, `theirSilenceMs` 12000, `stillThereMaxTries` 2, `holdSpeechGraceMs` 12000, `holdCheckMinGapMs` 60000, `pendingAudioMaxMs` 60000, `maxFailuresInWindow` 4, `failureWindowMs` 60000, `backoffMs` `[0, 500, 1000, 2000, 4000]`, `connectTimeoutMs` 8000, `speechRmsThreshold` 350, `initialPhase` `ivr`, `callerTurnOpenMs` 30000.

`faultInjection: { dropGeminiOutputAfterMs }` ignores Gemini output on the first socket after that delay. Off by default. Not settable from the MCP server. For a live test Matthew runs himself.

Removed: `deafWatchdogMs`, `MAX_TOTAL_RECONNECTS`.

## 7. Tests

`node src/test_liveness.js` drives the controller with a fake clock, including a replay of `c4876334e6b6`: continuous loud audio, the real model beats (DTMF, the two early replies), `set_phase hold` at "one moment please", 8s quiet gaps, and the wait-time announcement as speech. With hold: 0 reply probes, 0 check-ins, 0 reconnects, at most one phase check. Without `set_phase`: probes at least `probeMinGapMs` apart, each answered, no reconnect.

`node src/test_gemini_bridge.js` covers the wiring with a fake Gemini socket: probe, ack, hold, failure window, silent reconnect, mid-sentence wake, 60s buffer cap, bracket filter.

`node src/spike_liveness.js` is manual. Do not run it in CI.

## 8. Implementation plan

Matthew asked for three phases, one PR, no merge.

1. **Liveness core.** Single model-activity signal, `ack` probe, `set_phase`, hold rules, they-owe check-in. Commit `f474393`.
2. **Recovery.** Failure window and backoff, healthy-turn reset, silent reconnect, 60s replay buffer, bracket strip. Commit `63dd98e`.
3. **Verify and docs.** Air Canada replay, spike script, this design, changelog. This commit.

Live calls (fun call, fault injection, another Air Canada hold) still need Matthew's yes. They are not part of this PR.

## 9. Deviations from the original proposal

- Default model is `gemini-3.8-live`, not `gemini-2.5-flash-native-audio-latest`. The spike uses `GEMINI_LIVE_MODEL` or that default. The original spike target was the native-audio preview.
- Server turn signals count as activity with `via: 'turn'`. An intentional silent `turnComplete` is the model answering, not a freeze. The proposal listed `via` as audio, transcript, or tool.
- After a probe timeout the `probeMinGapMs` token gap is cleared. The new session is probed after `probeAfterMs`. Otherwise a deaf fresh session would wait 20s. The gap still limits probes that the model is answering.
- A check-in nudge with no model activity for `probeAckMs` is a `probe_timeout`. The proposal left that wait unbounded.
- Mid-sentence wake requires audio already sent to Twilio. A transcript-only partial is resumed as text and does not wake. That matches the proposal's definition of mid-sentence.
- `callerTurnOpenMs` (30000) counts caller bursts that never go quiet, so a noisy line that never probes is visible in stats.
- Diagram PNGs were not in the upload. Mermaid sources are the diagrams.
- `RECONNECT_APOLOGY_MS` is unchanged and still only feeds the hangup grace.

## 10. Spike

On the Mac, from the repo:

```bash
node src/spike_liveness.js
```

Needs `GEMINI_API_KEY` in `.env`. No Twilio call.

- S1: does the probe get `ack` with no audio, and how fast is setup?
- S2: `NON_BLOCKING` + `SILENT` versus a blocking `ack`. Does audio follow?
- S3: after a caller line and a probe, does the model still answer the caller?
- S4: which message fields show up after a short caller tone?
- S5: with the hold prompt and no forced wake, does it say `[On hold]`?

If S2 shows the model often speaks after a probe, the fallback is to drop audio until the next `turnComplete`, with a 2s cap. Not built until that result is in.
