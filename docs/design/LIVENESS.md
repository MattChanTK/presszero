# Liveness: probe, phase, no reconnect cap

Status: implemented on this branch. The owner approved the design. Diagrams: `d1` to `d7` mermaid files in this folder. The original proposal referenced PNGs; those files were not in the upload, so the mermaid sources are the diagrams.

Controller: `src/liveness.js`. Wiring: `src/gemini_bridge.js`.

## 1. Why

Airline hold call `c4876334e6b6` (4 minutes on hold) died on hold. The deaf watchdog fired 9 times in 4 minutes. Every fire was a false alarm: the socket was open and Gemini was correctly quiet. After 8 reconnects the fixed cap hung up (`gemini_unrecoverable`). Each reconnect forced the bot to speak. It said `[On hold]` seven times and apologised once.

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

Non-goals: live call transfer (handoff to the user is the app's job, presszero-app), listen-in, changing the model or voice.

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

That signal clears the Gemini-owes timer, succeeds an in-flight probe, and starts `modelBusyWindowMs`. One exception (2026-12-07): in phase `human`, a turn signal (`via: 'turn'`) does not clear the Gemini-owes timer. Those signals can arrive with no words at all, and on two real calls the AI went silent while the rep kept talking, because each empty turn cancelled the debt and no reply probe was sent. It still starts the busy window and still answers an in-flight probe. In `ivr` a silent turn is still the model waiting out a menu, so it clears as before. In `hold` it does not cancel a pending phase check. `model_activity` is logged only when this changes liveness state, not once per audio frame.

`interrupted` is model activity, and it also clears Twilio playback. A reply-owed probe in flight still clears without it: forwarded audio, the output transcript, any tool, `turnComplete`, `generationComplete`, `waitingForInput`, or top-level `voiceActivity`. A mid-sentence wake is `modelAudioThisTurn` with no `turnComplete` yet. `interrupted` clears that flag, so a barge-in is not a wake and the model does not repeat the cut-off line.

### 4.2 Who owes the next turn

| Who owes | When | If they stay silent | Phase |
|---|---|---|---|
| Gemini | Caller finished a turn and there has been no model activity | Hidden probe | `ivr` or `human`. Off in `hold` |
| Gemini | It was handed the turn: a tool's result after a wait of 1 s or more (the member's answer), or an app note (`noteAppTurn`: hand back, declined hand-off) | Hidden probe | `human` only |
| The other party | Model finished a spoken turn | a short varied check-in | any phase except `hold` |
| Nobody | Hold, or a turn is in progress | Nothing | `hold`, or mid-turn |

The timers are exclusive. Caller speech does not pay a reply Gemini owes (changed 2026-12-07: a rep saying "hello?" every 1-3 s used to restart the clock forever, so no probe went out). The debt keeps its start time and the probe waits for the caller to pause; it is never sent mid-burst.

Transcript gap (bridge): `TRANSCRIPT_GAP_TURNS` (3) caller turns with no input transcript log `transcript_gap`; only in `human` with no tool call open, the AI gets `UNHEARD_CALLER_TEXT` (ask them to repeat) once, since a text note still reaches it when audio does not. `TRANSCRIPT_GAP_RECONNECT_TURNS` (3) unheard turns after that note open one fresh, transcript-seeded session (`transcript_gap_reconnect`, counts as one failure in the window). Once per gap; a transcript resets it. Hold, menu or an open card (a fresh session would cancel it) get neither, and the note always comes before the reconnect.

Caller turn end: RMS at or above `speechRmsThreshold` (350), then `callerEndQuietMs` (800) of quiet. Gemini's own end-of-activity also counts. Continuous loud audio never ends the turn, so it never probes. That is the airline hold bug: the old watchdog treated loud hold audio as a freeze.

### 4.3 Hidden probe

Text, `clientContent`, role `user`, `turnComplete: true`:

> System liveness check, not from the caller. Call the `ack` tool now. Do not speak. Afterwards, reply to the caller only if their last message still needs a reply. Otherwise stay silent.

Send only when all of these hold: caller turn ended, no model activity for `probeAfterMs` (5000), model idle (`modelBusyWindowMs` 2000), no tool response pending, no hangup, not reconnecting, Gemini ready, phase is not `hold`, and `probeMinGapMs` (20000) since the last reply probe.

Any model activity within `probeAckMs` (3000) is success. No activity is `probe_timeout`: close the old socket with 1000, open a fresh one, drop the resumption handle. The reply is still owed, and the token gap is cleared so the new session can be probed after `probeAfterMs` rather than 20s later.

Probe text and `ack` are not written to the transcript and not put in resume context.

A check-in nudge that gets no model activity within `probeAckMs` is the same kind of freeze.

### 4.4 Spoken check-in

After audio was sent to Twilio and then `turnComplete`, in any phase except `hold`. Stream start also arms it, so a silent pickup is not stuck waiting for the bot to have spoken. `ack` does not count as speech and does not move that timer. A bare `set_phase` does not arm a new one. `hold` stays quiet.

After `theirSilenceMs` (12000) with no caller speech, the bridge sends a hidden note. It says the other person has been quiet for about that many seconds, and tells the model to check in in its own short words, never repeating a prior check-in. Examples in the note: "you still with me?", "hello?", "did I lose you?". The note is not a line to read aloud. A spoken check-in, including one the model starts on its own, counts as a try and restarts the timer. After `stillThereMaxTries` (2), the bridge tells the model to say a brief goodbye and call `end_call`. That is a normal hangup, not `gemini_unrecoverable`. Both knobs live in `LIVENESS_DEFAULTS`. The note's seconds are `theirSilenceMs`, so a caller override stays in one place.

### 4.5 Phase

`set_phase({ phase: "ivr" | "hold" | "human" })`. Default `ivr`. Same-value calls are no-ops and still count as activity.

| Phase | Gemini-owes probe | They-owe check-in |
|---|---|---|
| `ivr` | On | On, after a spoken model turn |
| `hold` | Off | Off |
| `human` | On | On, after a spoken model turn |

Entering `human` re-arms timers if the caller is still unanswered. It does not tell the model to greet.

Hold music gaps, song changes, and silence do nothing. The only hold action is a phase check after a finished speech turn (`classifyNonSpeech` is neither music nor silence) plus `holdSpeechGraceMs` (12000) of model silence. Input transcription can stop mid-call, so a finished burst with no transcript at all also arms it if it is voice length (400 ms to 8 s; hold music runs longer). An app can shorten the grace for a person saying "are you there?". At most one per `holdCheckMinGapMs` (60000). The question:

> System check, not from the caller. Is a live person speaking to you, or is it a recording? Call `set_phase` with `human` or `hold`. Do not speak.

No answer is a freeze. Music after that speech turn does not arm another check.

In `ivr`, the model can forget to call `human` while a person talks (2026-12-03 20:31 call). The bridge feeds each finished transcript turn to `onTranscriptTurn`. After `phaseAskExchanges` (2) back-and-forths still in `ivr`, a `phase_ask` probe is due. `tick()` sends it only when the model is idle (`modelBusyWindowMs`), the other side is not mid-turn, status is `healthy` or `they_owe`, and no other note went out that tick, so liveness stays the one owner of hidden notes. The question (`PHASE_ASK_TEXT`): a live person or a conversational AI agent is `human`; a menu, recording or keyword system is `ivr`; do not speak. The answer is tagged source `check`. Each ask doubles the wait for the next (2, 4, 8 exchanges); leaving `ivr` resets it. Unlike the hold check, no answer is not a freeze: it logs `probe_unanswered` and restores the status, with no reconnect.

Prompt: `ENGINE_PHONE_RULES.SET_PHASE` (hold on hold, queue or a stated transfer; `human` when a live person speaks; `ivr` when a menu returns), then say nothing on hold. Never write or say stage directions (`STAGE_DIRECTIONS`). Hidden notes get `ack` (`HIDDEN_NOTES`). An app prompt always gets the full block appended under `## Engine Rules`. A fresh session's resume block states the current phase.

### 4.6 Reconnect policy

No fixed total cap.

A failure is a probe timeout, a close we did not initiate, or a new socket that misses `setupComplete` within `connectTimeoutMs` (8000). Not failures: our own close, a `goAway` handover, and the polite `end_call` after check-ins.

Backoff for consecutive failures: 0, 0.5, 1, 2, 4s, plus small jitter. `maxFailuresInWindow` (4) inside `failureWindowMs` (60000) hangs up with `gemini_unrecoverable`. The list clears when a probe is answered or a model turn reaches `turnComplete`.

`1007`, `1011`, or no handle means fresh with transcript. Otherwise resume. A probe failure is always fresh.

Twilio `timeLimit` (`--max-minutes`, default 30) remains the absolute backstop.

### 4.7 Silent reconnect and the caller buffer

The fresh prompt gets the transcript and the phase. Caller audio during the gap is buffered and the whole buffer is replayed. Cap `pendingAudioMaxMs` 60000 (about 3000 frames of 20ms). Older frames drop off the front. Replay is a burst, same as today.

No wake on an idle drop. If `modelAudioThisTurn` is set (audio already sent to Twilio, no `turnComplete` yet), one wake says to finish the sentence and not apologise. `interrupted` clears that flag, so a barge-in does not wake. A transcript-only partial is not mid-sentence: the other party did not hear it. It is still flushed into the resume prompt.

`RECONNECT_APOLOGY_MS` stays because the post-tool hangup grace uses it.

Stage-direction output (`[On hold]`, `(silence)`, `{pause}`, `<no speech>`) is not transcript and not resume text. If a turn's first non-blank output-transcript text starts with `[`, `(`, `{` or `<`, the bridge sends Twilio `clear`, drops the rest of that turn's audio, and emits no partials for it (so it never flashes on screen). A few hundred milliseconds can already have played if audio beat the transcript. If that muted turn went on to real words (`{pause} Yes, this is Alex`), it stays out of the transcript, `stage_direction_dropped` logs its length only, and `noteUnheardTurn()` makes liveness send one hidden note (`UNHEARD_TURN_TEXT`) once the model is idle: the turn was not heard, say it again without brackets. A heard turn makes the note stale. At most two notes sent in a row (counted when sent, so a burst of muted turns before one tick uses one); a muted turn past the cap logs `note_capped` once per streak.

### 4.8 Barge-in is ours

Server VAD kept cutting the story on "mhm". `automaticActivityDetection.disabled` is true. The client sends `activityStart` and `activityEnd`. Live API: those signals are allowed only when automatic detection is off, and `START_OF_ACTIVITY_INTERRUPTS` cuts the model at `activityStart`. Caller audio is always streamed live. It is not withheld.

While the bot is quiet, speech opens `activityStart` immediately and `activityEnd` after `ACTIVITY_END_SILENCE_MS` (400). While the bot is audible, speech under `BARGE_SUSTAIN_MS` (1000) is a backchannel: no `activityStart`, no Twilio `clear`. At 1000ms it is a barge-in. Playback continues until output transcription hits `.` `!` or `?`, a Twilio mark at that chunk, or `BARGE_IN_MAX_GRACE_MS` (500), whichever first. Then Twilio `clear` and `activityStart`. Audio from before `activityStart` is sent again once, because a manual-VAD turn is the audio after `activityStart`. If the caller stops and the burst was under `BARGE_MIN_CONTENT_MS` (1500), a hidden note tells the model to say "sorry, go ahead" and wait. Otherwise the prompt says continue from the exact place it stopped, and never restart.

Call `1ee23b833dfa` went deaf after a cap that fired once the caller had already stopped. That path sent `activityStart` and `activityEnd` but left `bargeDetectedAt` set, so later speech never opened a turn. Closing the turn now clears the barge flags. `turnComplete`, `interrupted`, and a reconnect do the same, and an open activity is closed first so every start has one end. If local speech lasts `VAD_TRANSCRIPT_WATCHDOG_MS` (4000) with no input transcript, the bridge logs `vad_resync`, sends `activityEnd`, then a fresh `activityStart`. The log also gets `activity_start`, `activity_end`, and `vad_state`.

### 4.10 Greeting kick

Call `b90f5599a28e` went `human` at pickup, a probe `ack` counted as the model having answered, and the bot stayed silent for about 30s. `ack` is not speech. On stream start the bridge arms a check-in, and if nobody speaks for `GREET_KICK_MS` (2000) it sends "The call is connected. No one has spoken. Greet the other person now". Real caller speech or bot audio cancels that kick. `ack` does not.

### 4.9 goAway handover

`goAway` is the server saying this socket will be aborted (`timeLeft`, on `fe24dbe15245` that was `300s`). Opening a second socket with the same resumption handle while the first is still open gets `1008` `BidiGenerateContent session is already connected to an existing client`, logged as `gemini_ws_close` with `recovery: standby_aborted`. That handover is not a failure and does not count toward the reconnect limit.

On `goAway`, if a model turn is open, wait for `turnComplete` or a deadline, whichever comes first. The deadline is `min(GOAWAY_TURN_WAIT_MS, timeLeft - GOAWAY_TIMELEFT_MARGIN_MS)` (8000 and 15000). An idle turn waits 0. Unknown `timeLeft` uses the 8s cap. The old socket is closed, and the new one is opened only after that close. Caller audio during that gap uses the existing replay buffer. No wake unless audio was already sent and `turnComplete` had not arrived. A barge-in clears that flag, so it does not wake.

Test only, off by default: `--test-goaway-after <sec>` or `TEST_GOAWAY_AFTER` runs this same handler with `timeLeft` `60s` and logs `gemini_go_away` `{synthetic:true}`. `--test-goaway-every <sec>` or `TEST_GOAWAY_EVERY` repeats it. Example: `node src/call.js --to +15551234567 --goal "..." --test-goaway-after 45 --test-goaway-every 45`.

## 5. Diagrams

- [d1_liveness_states.mmd](d1_liveness_states.mmd) who owes, probe, check-in, reconnect
- [d2_phase_states.mmd](d2_phase_states.mmd) ivr, hold, human
- [d3_normal.mmd](d3_normal.mmd) normal turn and a slow-but-alive probe
- [d4_hold.mmd](d4_hold.mmd) music gaps do nothing, speech gets a phase check
- [d5_frozen.mmd](d5_frozen.mmd) probe timeout, silent fresh session
- [d6_socket_drop.mmd](d6_socket_drop.mmd) real close, buffer, mid-sentence wake
- [d7_still_there.mmd](d7_still_there.mmd) spoken check-in

## 6. Events and config

Events added: `model_activity`, `probe_sent`, `probe_timeout`, `phase_change`, `check_in_sent`, `check_in_exhausted`, `reconnect` (`cause`, `mode`, `failuresInWindow`, `backoffMs`), `probe_unanswered` (phase ask), `note_sent` (`unheard_turn`, `tool_wait` with `try`), `note_capped` (`unheard_turn`, `sent`), `stage_direction_dropped` (bridge, `chars` only).

Removed: `gemini_deaf_watchdog`, `fresh_resume_wake`.

Stats: `probesSent`, `probesAnswered`, `probeTimeouts`, `probeAnswerLatency` (p50, p95), `checkInsSent`, `reconnects`, `phaseChanges`, `callerTurnsNeverEnded`.

Knobs on `createGeminiSession`, defaults in `LIVENESS_DEFAULTS`: `probeAfterMs` 5000, `probeAckMs` 3000, `probeMinGapMs` 20000, `callerEndQuietMs` 800, `modelBusyWindowMs` 2000, `theirSilenceMs` 12000, `stillThereMaxTries` 2, `holdSpeechGraceMs` 12000, `holdCheckMinGapMs` 60000, `pendingAudioMaxMs` 60000, `maxFailuresInWindow` 4, `failureWindowMs` 60000, `backoffMs` `[0, 500, 1000, 2000, 4000]`, `connectTimeoutMs` 8000, `speechRmsThreshold` 350, `initialPhase` `ivr`, `callerTurnOpenMs` 30000, `phaseAskExchanges` 2, `toolWaitNoteMs` 0 (off), `toolWaitNoteMaxTries` 2.

Tool waits: nudges stay off while a tool is pending. A tool pending 1 s or more restarts the they-owe and Gemini-owes clocks when it clears, and the next spoken turn (the result) arms the quiet count from zero. Check-ins also wait for the model to be idle, so a note never cuts off its answer. With `toolWaitNoteMs` set, a quiet wait in phase human gets `TOOL_WAIT_NOTE_TEXT` (a short waiting line, not a check-in).

`faultInjection: { dropGeminiOutputAfterMs }` ignores Gemini output on the first socket after that delay. Off by default. Not settable from the MCP server. For a live test the owner runs by hand.

Removed: `deafWatchdogMs`, `MAX_TOTAL_RECONNECTS`.

## 7. Tests

`node src/test_liveness.js` drives the controller with a fake clock, including a replay of `c4876334e6b6`: continuous loud audio, the real model beats (DTMF, the two early replies), `set_phase hold` at "one moment please", 8s quiet gaps, and the wait-time announcement as speech. With hold: 0 reply probes, 0 check-ins, 0 reconnects, at most one phase check. Without `set_phase`: probes at least `probeMinGapMs` apart, each answered, no reconnect.

`node src/test_gemini_bridge.js` covers the wiring with a fake Gemini socket: probe, ack, hold, failure window, silent reconnect, mid-sentence wake, 60s buffer cap, bracket filter.

`node src/spike_liveness.js` is manual. Do not run it in CI.

## 8. Implementation plan

The owner asked for three phases, one PR, no merge.

1. **Liveness core.** Single model-activity signal, `ack` probe, `set_phase`, hold rules, they-owe check-in. Commit `f474393`.
2. **Recovery.** Failure window and backoff, healthy-turn reset, silent reconnect, 60s replay buffer, bracket strip. Commit `63dd98e`.
3. **Verify and docs.** Airline hold replay, spike script, this design, changelog. This commit.

Live calls (fun call, fault injection, another airline hold) still need the owner's yes. They are not part of this PR.

## 9. Deviations from the original proposal

- Default model is `gemini-3.8-live`, not `gemini-2.5-flash-native-audio-latest`. The spike uses `GEMINI_LIVE_MODEL` or that default. The original spike target was the native-audio preview.
- Server turn signals count as activity with `via: 'turn'`. An intentional silent `turnComplete` is the model answering, not a freeze. Changed 2026-12-07 for phase `human`: it keeps the session healthy but no longer clears a reply owed to a person (see 4.1). The proposal listed `via` as audio, transcript, or tool.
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
