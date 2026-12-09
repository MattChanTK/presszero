# Changelog

Newest first. Each entry: date, what was built, decisions, lessons, commit hashes. Older entries: `docs/changelog/`.

## 2026-12-09 App wording for built-in tools (`toolWording`)
- Why: an app with its own prompt could not word the built-in tools. Its `end_call` text never reached the model, which saw the engine's "Hang up after a clear goodbye, they say they are done, or the goal is truly complete" and hung up while still asking "Is there anything else" (app bug hunt run). The app's `set_speaker_name` `is_person` parameter never reached it either.
- `gemini_bridge.js`: option `toolWording` replaces a built-in tool's description, and its parameters if given (`withToolWording`). Checked at startup: built-in names only, non-empty description, parameters keep what the built-in reads. The engine still runs the tool.
- Tests: `test_bridge_events.js` (wording replaces the declaration once, others keep engine text; unknown name, dropped `digits`, blank description throw).

## 2026-12-09 AI line numbers on transcript events
- Why: with heard/cut, AI finals come late, so a second AI line (or a caller partial) can start while line 1 is still playing. The app kept one live AI row and mixed them up (Staff probe on presszero-app).
- `gemini_bridge.js`: every AI transcript event (partials, heard/cut final, empty final) carries `line` (int per session, +1 per new AI line). A cut open line that goes on after `send_dtmf` gets a new number. Event field only; record rows unchanged.
- Tests: `test_gemini_bridge.js` (two lines overlapping: different numbers on partials, each final its own; cut final and empty final keep theirs; new number after `send_dtmf`).

## 2026-12-09 AI transcript keeps only words that played (heard / cut off)
- Bug: AI rows were the text Gemini generated, not what the line heard. Real case: full "The card is under Alex Sample..." in the record, then `interrupted` cleared Twilio's queue; the line only heard "The card...".
- `gemini_bridge.js`: each AI line is speaking (no row) -> heard (audio played: row written) or cut (clear first: played part only, `cutOff: true`; nothing played: no row, empty final). Rows are never edited after they are written (no patch event). Ended lines wait in `pendingAi`; caller rows do not wait; AI row `time` = audio start. Playhead in `emitAudio` (mu-law 8 bytes/ms); kept share = played audio / sent audio, rounded out to the word being spoken. Events `ai_turn_cut`, `ai_turn_unplayed` (lengths only).
- Decision: heard = playhead timer, not Twilio marks: one clock with the cut math, works on every transport (local room). Send-side estimate, no jitter. Farewell fallback, liveness and logs run when the row is written; farewell hangup then marks an empty queue. A cut goodbye does not hang up (old flow: `interrupted` cancelled it).
- Tests: `test_gemini_bridge.js` (row only after audio end; cut mid-line; never-started line: no row, empty final; two cuts; caller row not blocked; `send_dtmf`; goodbye hangup), `test_bridge_events.js` waits for heard.

## 2026-12-08 Stock mode: A/B test switch, Gemini drives (E0)
- Why: the bug hunt asks whether the engine's own turn control causes the talk-over, early key presses and silences: local VAD `activityStart`/`activityEnd` (400 ms end silence, 4 s transcript watchdog, 6 s cap) and hidden notes (greet kick, first-turn backstop, liveness probes, check-ins, phase ask, unheard notes, reply-now, sorry-go-ahead). Stock mode lets the same app compare "we control Gemini" (default) with "Gemini drives".
- `gemini_bridge.js`: `stockMode` option, else `PRESSZERO_STOCK_MODE=1`. Off by default; default setup is byte-identical (tested). On: `automaticActivityDetection.disabled: false` (optional `stockVad` or `PRESSZERO_STOCK_*` tuning, else API defaults), no engine activity signals, no local barge-in, only `serverContent.interrupted` clears. Every engine note logs `would_send` (kind only) and is not sent; liveness does not tick (no probe, check-in, reconnect or hangup of its own). App notes, tools, deaf/mute, goodbye hangup and socket reconnects unchanged. Deafen sends `audioStreamEnd`. Event `stock_mode`; `state` carries `stockMode: true`.
- Setup fields checked against the Live API reference (ai.google.dev/api/live, AutomaticActivityDetection) and capabilities guide (VAD section).
- Not yet run on a live call. Watch: phone echo of the AI's own voice may trigger Gemini's barge-in (the engine's echo grace is off); hold music may count as activity; no greet means a silent line until someone speaks.
- Tests: `src/test_stock_mode.js` (added to `KIT_CHECKS`).

## 2026-12-07 AI owes a line after the member's turn; unheard caller recovery
- Bug (presszero-app call 10:31Z): after the member's answer the AI said nothing for 29 s. Input transcription had stopped (audio and activity marks still went out; a text note later woke it). No probe went out because the rep said "hello?" every 1-3 s and each burst restarted the owed clock.
- `liveness`: caller speech no longer pays a reply the model owes; the debt keeps its start time and the probe waits for a pause (never mid-burst). A tool result after a wait of 1 s or more, and an app note (`noteAppTurn`, called by the bridge's `sendHiddenTurn` for app notes), hand the model the turn: in `human` it owes a line, silence gets the reply probe. `ivr`, `hold` and paused: nothing.
- `gemini_bridge.js` (`recoverUnheardCaller`): from `transcript_gap`, only in `human` with no tool call open, the AI gets `UNHEARD_CALLER_TEXT` (sorry, please repeat) once. `TRANSCRIPT_GAP_RECONNECT_TURNS` (3) unheard turns after that note open one fresh session (`transcript_gap_reconnect`). Once per gap. Hold, menu or an open card get neither (a fresh session would cancel the member's card); the note always comes first (staff review E1).
- Tests: `test_liveness.js` (bursty rep still gets one probe, fails on the old code; answer after a long tool and app note owe a line; quick tool, ivr, hold, paused do not), `test_gemini_bridge.js` (ask-to-repeat only in human, one fresh session, no loop; hold and card open: no note, no reconnect, card kept; note first once unblocked).

## 2026-12-07 AI no longer goes quiet on a person; transcript-gap log
- Bug (two real presszero-app calls): the rep kept talking ("are you there?") and the AI stayed silent until the member took over and handed back. Gemini sent turn signals (`voiceActivity`, `turnComplete`, `generationComplete`, `waitingForInput`) with no words. Each one counted as model activity and cleared Gemini-owes, so no reply probe ever went out.
- `liveness.onModelActivity`: in phase `human`, `via: 'turn'` no longer clears a reply owed. It still starts the busy window and still answers an in-flight probe. `ivr` unchanged (a silent turn is the model waiting out a menu). In `hold` an empty turn no longer cancels a pending phase check.
- Hold: input transcription stopped mid-call on both calls, and the hold phase check only armed on a transcribed speech turn. A finished burst with no transcript now arms it too if it is voice length (400 ms to 8 s; hold music runs longer). `holdCheckMinGapMs` still limits it.
- `gemini_bridge.js`: `transcript_gap` event (`TRANSCRIPT_GAP_TURNS` 3) with audio-path counts only, to find why transcription stops. Cause still unknown: audio did reach the server (the member heard the rep).
- Decision: LIVENESS.md "a silent turnComplete is the model answering" now holds only outside phase `human`.
- Tests: `test_liveness.js` (empty turns then reply probe, fails on the old code; ivr unchanged; voice-only hold burst arms the check, click does not, model audio cancels it), `test_gemini_bridge.js` (transcript_gap once per gap, counts only, reset by a transcript).

## 2026-12-07 First-turn backstop: AI speaks within ~2s of answer
- Problem (presszero-app APP-008): when the caller spoke first, their sound cancelled the greet kick and nothing capped the wait. First AI audio came 3.3-8.3s after answer (median 5.6s).
- `gemini_bridge.js`: new first-turn backstop. `FIRST_TURN_BACKSTOP_MS` 1800 after the stream starts, waits `BACKSTOP_QUIET_MS` 700 of line quiet (longer than a pause inside an IVR prompt), then sends `FIRST_TURN_KICK_TEXT` once. It fires in any phase, and most calls start in an IVR, so the kick lets the model stay silent: live person -> one short line; recording, menu or hold -> say nothing. Event `first_turn_backstop` (`waitedMs`). Options `firstTurnBackstopMs` (0 = off), `backstopQuietMs`.
- Blocked while a tool call is pending. A reply-now note after a tool batch marks the backstop as fired, so the model never gets two hidden prompts for one owed reply.
- `REPLY_NOW_TEXT` exported for tests.
- Tests: backstop fires once when the caller speaks first; no kick inside an IVR prompt with 300 ms pauses; a silent answer to the kick trips no probe or reconnect; no stacked kick after a tool call with reply-now (fails if the guard is removed).
- Expected: first AI audio under 3s whether or not the caller speaks first. Not measured on a live call yet; the owner checks on a supervised call.


## 2026-12-07 Tool waits: no check-in on the answer, optional waiting line
- Bug (real presszero-app call): the AI said its stall line, the app asked the member (deferred `request_user_input`, ~10 s), and the 12 s they-owe clock kept running from the stall line. The moment the reply cleared `toolPending`, the check-in fired: once right after the answer ("Are you still there?"), once 0.75 s into it, cutting the answer off ("The date of birth…" then "Did I lose you?"; the value was never said).
- `liveness.setRuntime`: a tool pending 1 s or more, once cleared, restarts the they-owe and Gemini-owes clocks and resets `stillThereTries`. The next spoken turn (the answer) and turns spoken while a tool is pending (stall, waiting lines) arm the quiet count from zero, never as a check-in retry, so they never add up to `end_politely`.
- Check-ins now wait until the model is idle (`modelBusyWindowMs`) and the caller is not mid-burst: a hidden note never cuts off the model's turn.
- New `toolWaitNoteMs` (default 0 = off, bridge option): in phase human only, while a tool is pending and the other side has been quiet that long, liveness sends `TOOL_WAIT_NOTE_TEXT` (kind `tool_wait`, event `note_sent`): one short "still getting that" line in the model's words, not a check-in. At most `toolWaitNoteMaxTries` (2) per pending tool; caller speech restarts the count; none while paused.
- Tests: `test_liveness.js` replays the call's timing (fails on the old code: "no check-in right after the result arrives"), plus idle guard, waiting lines, no `end_politely` from tool turns, quick tools unchanged.

## 2026-12-07 Engine sets hold on hold music (APP-006, presszero-app)
- `flushTurn`: a hold-music turn now calls `requestPhase('hold', 'engine')`, updates `callRecord.phase` and emits a `state` event. Before, the app had to call `setPhase('hold')` from the transcript.
- Leaving hold is unchanged: the model calls `set_phase('human')` when a person speaks. Speech never sets hold.
- Tests: `test_bridge_events.js` (music sets hold once, source `engine`, speech does not); `test_gemini_bridge.js` counts the extra update.
- Decision: late time-bound app notes (APP-006 part 2) are not an engine fix. `sendHiddenTurn` already refuses while reconnecting; the app's own queue sends them late, so that fix goes in presszero-app.

## 2026-12-06 Adopter docs: pick your path, safety, CONTRIBUTING, SECURITY
- README: "Pick your path" table (MCP server, CLI, package), longer Safety & Compliance (AI disclosure, TCPA note, consent, cost limits, caller ID), repo layout note that `kit/`, `AGENTS.md`, `.claude/`, `.gemini/` are maintainer tooling.
- New `CONTRIBUTING.md` (setup, free tests, PR rules, layout) and `SECURITY.md` (private reporting, scope, safe running).
- CHEATSHEET title no longer names the old local folder. `kit.env`: unused iOS add-on block removed.
- Decision: keep `kit/` and `AGENTS.md` public and explain them, rather than hide them.

## 2026-12-06 Public repo scrub: role terms, no personal paths
- AGENTS.md, CHANGELOG, LIVENESS, TESTING: the owner's first name replaced with "the owner" (same term as `kit/roles/staff-engineer.md`).
- CHEATSHEET: Mac-specific absolute paths replaced with `<path-to-presszero>`.
- Airline name dropped from docs, test and comments ("airline hold call"). Call IDs kept: opaque local log IDs, they reveal nothing and keep notes traceable.
- History checked before going public: no keys, real phone numbers, logs or env files ever committed. No rewrite needed.

## 2026-12-05 dev-kit v1.6.2: Staff Engineer section
- kit/ updated v1.1.0 -> v1.6.2 (optional suites via `ci_suites.sh`, opt-in commit trailer now upstream so the local kit edit from #20 is dropped, select_xcode fix, new `kit/roles/staff-engineer.md` playbook). `KIT_ATTRIBUTION=""` still means no trailer.
- AGENTS.md: "Staff Engineer (optional)" section so any agent knows the term (lead session the owner names; approves plans, push and PRs, reviews code; the owner keeps merges, paid actions, accounts and keys, production) and offers it once on multi-session work.

## 2026-12-05 Floor switches: AI deaf / mute without closing the session (APP-004)
- `setHearing(bool)` / `setSpeaking(bool)` (+ `hearing()` / `speaking()`) on the bridge. Deaf: caller audio dropped before Gemini, the VAD and every buffer; open activity closed; late input transcripts dropped. Mute: queued line audio cleared; model audio, `send_dtmf` and `end_call` never act on the line; muted AI turns are not kept (`muted_turn_dropped`).
- While deaf or mute no engine hidden note goes out (`hidden_note_held`) and the app's `sendHiddenTurn` returns false. `liveness.setPaused` stops nudges and probe timeouts, and restarts every silence clock on resume.
- Decisions: `set_phase`, `ack` and `set_speaker_name` stay allowed while the app holds the floor (they change no line audio and keep the phase and names right for the hand back). No `audioStreamEnd`: automatic activity detection is off, so closing the activity is the equivalent. The app sends a fixed hand-back note on `setSpeaking(true)`.
- Commits: 408a127, 3583913.

## 2026-12-03 Dropped APP-002 live call transfer (PR 3 closed)
- PR 3 (`feat/live-call-transfer`, `9bd126e`, `30b6073`) closed unmerged. It shares no history with `main`, and the engine no longer transfers calls: the app passes `transfer_to_user` in `extraTools` and answers it in `onToolCall` with `defer` (see README and `docs/ARCHITECTURE.md`).
- Kept as references for the app's handoff (presszero-app APP-010): private whisper to the user before bridging (`HANDOFF_TO_NUMBER`), and "Press 1 to accept" so carrier voicemail can't take the call (`HANDOFF_REQUIRE_ACCEPT`).

## 2026-12-02 System diagram for call and package flow
- Added a runtime-accurate overview of CLI/MCP launch, Twilio and tunnel callbacks/media, Gemini audio/tool flow, local call logs, and the optional exported bridge API.

## 2026-12-02 Package exports for audio and the Gemini bridge
- `package.json` `exports`: `presszero/audio` and `presszero/gemini-bridge`. Install with `github:MattChanTK/presszero#<ref>` from a Node 20 ESM app.
- Audio helpers `encodeMulaw`, `decodeMulaw`, `mulawToLinearSample`, `resampleLinear` (factor 2), `resampleBox` (factor 3) are the same math the Twilio/Gemini converters already used.
- `createGeminiBridge({ transport, ... })` takes `sendAudio` / `clear` / `mark` / `isOpen` and caller audio via `pushMulaw8k` or `pushPcm16k`. `attachTwilio` calls those same functions and installs the Media Stream JSON transport. `src/call.js` and `src/server.js` import `presszero/gemini-bridge`. PR 16 constants unchanged (`ACTIVITY_END_SILENCE_MS` 400, `BARGE_SUSTAIN_MS` 1000, `BARGE_IN_MAX_GRACE_MS` 500). `src/test_package_exports.js` imports the package name.

## 2026-12-02 Caller turn ends at 400ms, and a test goAway flag
- `ACTIVITY_END_SILENCE_MS` is 400. The owner chose that after call `680c2f7d5e92` (6.5 min, fruits heard, 11 barge caps, turn latency p50 748ms).
- `--test-goaway-after <sec>` and `TEST_GOAWAY_AFTER` fire the real goAway handover with `timeLeft` `60s` and log `gemini_go_away` `{synthetic:true}`. Off by default. `--test-goaway-every <sec>` or `TEST_GOAWAY_EVERY` repeats it. The new socket opens only after the old one has closed. `node src/test_goaway_server.js` drives that path with a local fake Gemini socket, no network and no keys.

## 2026-12-02 Caller words during the story, and a cancelled hangup stayed mute
- `BARGE_IN_MAX_GRACE_MS` is 500. `BARGE_SUSTAIN_MS` stays 1000.
- Call `b2730aa10002`: "banana" during the story never reached the model. Manual VAD only hears audio between `activityStart` and `activityEnd`. A short overlap was thrown away when the bot turn ended, and a `turnComplete` during the grace wiped the buffer. On a barge, the order is `activityStart`, then every buffered caller frame since speech onset, then live audio. A backchannel of at least 200ms is delivered the same way when the bot turn completes. Shorter bursts are dropped as noise.
- Replies were 10–30s late, with 43 activity pairs. Inbound energy was the bot's own echo, so a caller turn stayed open. While bot audio is playing, and for `ECHO_TAIL_MS` (300) after, speech must clear `max(speech floor, outbound RMS * 0.45)`. Echo does not open a non-barge turn. An open activity is closed after `ACTIVITY_MAX_MS` (6000) or after echo-aware silence. `vad_state` is only logged for a burst of at least 200ms.
- `end_call` mid-story, then the caller spoke and the hangup was cancelled, and the bot never spoke again. `turnComplete` still set `hangupAudioClosed`, so later bot audio was dropped. Cancelling the hangup clears that flag and the other end_call gates, and a hidden note says the call continues.

## 2026-12-02 Barge cap left the activity machine stuck
- Call `1ee23b833dfa` heard two barge caps (`How come the tree...`, `orange apple`) and the bot said it could continue. After that, no caller transcripts at all. Check-in twice, then `end_call` `no_response`. `errors` was empty.
- Root cause: `commitBargeClear` on a caller who had already stopped sent `activityStart` and `activityEnd`, then left `bargeDetectedAt` set and `bargeCleared` true. The next utterance requires `!bargeDetectedAt` to open a turn, so every later word was ignored.
- The clear now drops those flags when it closes the turn. `turnComplete`, `interrupted`, and reconnect reset the machine and close an open activity first. Sustained local speech with no input transcript for 4s logs `vad_resync` and sends `activityEnd` then a new `activityStart`. `activity_start`, `activity_end`, and `vad_state` are on the call log.

## 2026-12-02 We own barge-in, and a silent pickup gets a greeting
- Call `b90f5599a28e`: phase went `human` at pickup, a probe `ack` masked the silence, and the bot did not greet for ~30s. `ack` is not speech. Stream start arms a check-in. If nobody speaks for `GREET_KICK_MS` (2000) the bridge says to greet now. Real speech or bot audio cancels that. `ack` does not.
- "Okay, stop the story" made the model call `end_call`. The prompt now says stopping a story is not hanging up. `end_call` is a clear goodbye, "I'm done", or a finished goal. If it is ambiguous, ask "anything else, or should I let you go?"
- Server VAD still cut the story on "Mhm" and the model restarted "Once upon a time". `automaticActivityDetection.disabled` is true. We send `activityStart` / `activityEnd`. Live API: those signals are required when detection is off, and `START_OF_ACTIVITY_INTERRUPTS` cuts the model at `activityStart`. Caller audio stays live. Speech while the bot is quiet opens a turn immediately and ends after 600ms of silence. Speech while the bot is talking must last `BARGE_SUSTAIN_MS` (1000) or it is a backchannel: no `activityStart`, no Twilio `clear`. After that, playback continues until sentence punctuation, a Twilio mark at that chunk, or `BARGE_IN_MAX_GRACE_MS` (1500), whichever first, then `clear` and `activityStart`. The pre-start audio is sent once more so the turn includes it. A burst under 1.5s gets a hidden "sorry, go ahead". A real interruption continues from where it stopped and does not restart. Commit `ac89ff9`.

## 2026-12-02 Check in after a greeting, pin English, stop the hangup narration
- Call `4234b3135d3a` (4.5 min, 0 errors, 0 reconnects, `goAway` not reached) sat quiet for 2.5 min after the greeting at 09:20:52. The phase stayed `ivr`, and check-ins were human-only, so they never fired. Four IVR probes were answered and the model just waited. A spoken turn now arms a check-in in every phase except `hold`.
- The caller's English was transcribed as Spanish and German (`Hallo`, `pagar mis cuentas`, `K-Pop`, `No lo pillo`). That bad text made the model misunderstand him and say "oh sorry, go ahead" at noise. Setup now sets `speechConfig.languageCode` and `inputAudioTranscription.languageCodes` to `en-US` (`--language`, `GEMINI_LANGUAGE`, `DEFAULT_GEMINI_LANGUAGE`). `languageCodes` is a hint: Google says `gemini-3.8-live` does not hard-lock recognition, and one reply says native-audio models ignore `speechConfig.languageCode`. The prompt also says the caller speaks English unless the goal or context says otherwise.
- Long content is one turn. Backchannels (`mhm`, `yeah`, `ok`) mean keep going. The model must not pause to check they are following, and must not claim it asked something it did not.
- After `end_call` the model said "The call has been successfully terminated." The tool reply is now silent ("Do not speak again."). If goodbye audio was already sent, or the one post-tool goodbye turn has finished, later model audio is not forwarded. Commit `4748180`.

## 2026-12-02 Barge-in stays, echo is harder to trigger, goAway closes first
- Call `fe24dbe15245` on the `NO_INTERRUPTION` build: the owner said "orange banana apple" over the bot. The model never heard it, kept talking, and never yielded. The prompt cannot fix a model that is not receiving the audio. `activityHandling` is `START_OF_ACTIVITY_INTERRUPTS` again. `serverContent.interrupted` sends Twilio `clear`. Caller media alone does not.
- Start-of-speech is `START_SENSITIVITY_LOW` and `prefixPaddingMs` 400 (was high / 200). The Live API says a lower prefix is more sensitive and raises false positives. 400ms is longer than the junk one-word echoes (`Aí`, `pick`) and still inside a real phrase. End of speech stays `END_SENSITIVITY_HIGH` and 450ms. Constants are `LIVE_ACTIVITY_DETECTION`. After an interrupt the prompt says not to repeat the cut-off sentence, and to say "oh sorry, go ahead" only if that ack is needed.
- Check-ins stay as already shipped: hidden note, varied wording, 12s, max 2, then `end_call`.
- `goAway` on that call (`timeLeft` 300s) opened a second socket with the resumption handle while the first was still up. Gemini closed it `1008` `BidiGenerateContent session is already connected to an existing client` (`recovery: standby_aborted`). The handover now waits for `turnComplete` or a deadline well before `timeLeft` (`GOAWAY_TURN_WAIT_MS` 8000, `GOAWAY_TIMELEFT_MARGIN_MS` 15000), closes the old socket, then opens the new one with the latest handle. Caller audio during the gap is replayed. No wake unless the bot was mid-sentence. `goAway` is not a reconnect failure. Commit `94eaa53`.

## 2026-12-02 No barge-in cut-off, natural check-ins
- Call `dcad8f81c437` on `gemini-3.8-live` had 0 errors, 0 reconnects, and good liveness, but the bot stopped mid-sentence. Caller transcripts were junk one-word bits (`Aí`, `pick`, `Oi`, `baila`): noise and echo. Default Live `ActivityHandling` is `START_OF_ACTIVITY_INTERRUPTS`, and the bridge sent Twilio `clear` on `interrupted`, so queued bot audio was dropped.
- Setup now sets `realtimeInputConfig.activityHandling` to `NO_INTERRUPTION`. `automaticActivityDetection` stays on, so caller turns still end. Caller media and `interrupted` do not send Twilio `clear`. `clear` stays for `send_dtmf` and bracket-only turns. Hangup still waits for the goodbye to play. The prompt says the model keeps hearing the caller while it talks: real talk-over gets a short finish or "oh, go ahead", then an answer; backchannels and noise do not stop it. Reply-owed probes and the mid-sentence wake do not need `interrupted`.
- Check-in silence is 12s (`theirSilenceMs`), still max 2, then a polite `end_call`. The bridge sends a hidden note telling the model to use its own short words and not repeat a prior check-in ("you still with me?", "hello?", "did I lose you?"). The fixed "Hello, are you still there?" line is gone. Both knobs stay in `LIVENESS_DEFAULTS`. Commit `aceec92`.

## 2026-12-02 Probe liveness replaces the deaf watchdog
- Airline hold call `c4876334e6b6` died on hold. The deaf watchdog fired 9 times in 4 minutes while the socket was open and Gemini was correctly quiet. After 8 reconnects `MAX_TOTAL_RECONNECTS` hung up (`gemini_unrecoverable`). Each fresh session was forced to speak, so the bot said `[On hold]` seven times and apologised once.
- One model-activity signal (audio forwarded to Twilio, output transcript, any tool including `ack` / `send_dtmf` / `set_phase`, or a server turn signal) clears a single reply-owed timer. A hidden `ack` probe runs only after the caller finishes a turn. No answer closes the socket and opens a fresh one. `hold` turns probes and check-ins off. A finished speech turn in hold gets one hidden phase check. In `human`, two spoken "are you still there?" nudges, then a polite `end_call`.
- Reconnects use a failure window (4 in 60s, backoff 0/0.5/1/2/4s). A finished model turn or an answered probe clears it. `goAway` is not a failure. Reconnect stays silent unless audio was already playing. Caller audio during the gap is replayed, up to 60s. Bracket-only lines are dropped. `RECONNECT_APOLOGY_MS` stays only as the post-tool hangup grace.
- `src/spike_liveness.js` is the Mac-only check that the live model calls `ack` without speaking (`NON_BLOCKING` + `SILENT`). Not run here. Design: `docs/design/LIVENESS.md`. Commits `f474393`, `63dd98e`.

## 2026-12-02 Fix EPIPE in detached MCP calls
- Updated `startCallDetached` in `src/mcp_server.js` to redirect detached `call.js` stdout/stderr to `logs/launcher-<timestamp>-<pid>.out` and poll that file instead of destroying `stdout`/`stderr` pipes (which previously caused `EPIPE` crashes on the child's next `console.log`).
- Added `PRESSZERO_CALL_SCRIPT` override and a regression test in `src/test_mcp_server.js` verifying a detached call survives and keeps logging after the tool returns and the MCP server closes; updated `docs/code/mcp-server.md`.

## 2026-12-02 Switch default model to gemini-3.8-live
- Switched default Gemini Live model from `gemini-2.5-flash-native-audio-latest` to stable GA `gemini-3.8-live` in `src/call.js`, `src/server.js`, `.env.example`, and `README.md` after a Gemini-only smoke test (`gemini-3.8-live`: `434ms` setup, 4 turns, `audio/pcm;rate=24000`, `end_call` invoked, zero `1007`).
- Added `buildThinkingConfig(model, thinkingBudget, thinkingLevel)` in `src/gemini_bridge.js` so `gemini-3*` models omit `thinkingBudget` (optionally accepting `GEMINI_THINKING_LEVEL`) while `gemini-2.5*` models keep `thinkingBudget`; added unit tests in `src/test_gemini_bridge.js`.
- Moved non-secret runtime defaults (`DEFAULT_GEMINI_LIVE_MODEL`, `DEFAULT_GEMINI_VOICE`, `DEFAULT_PORT`, `DEFAULT_MAX_MINUTES`) into tracked `src/config.js` (used by `src/call.js` and `src/server.js`) and commented out `GEMINI_LIVE_MODEL` / `GEMINI_VOICE` in `.env.example` so git-ignored `.env` files don't pin stale defaults across upgrades.

## 2026-12-02 Grace after a clean goodbye
- `end_call` held the playback mark until post-tool audio arrived. The normal sequence is goodbye audio, then `end_call`, then an empty `turnComplete` and nothing else (`fb256ec84b08`: tool at 01:59:08.483, last server content 08.723). `releaseHangupMarkHold` never ran, so the line sat until `hangup_playback_cap` (15s). A grace of `reconnectApologyThresholdMs` (4000, or p95+1000) now starts at `end_call`, including when no later `turnComplete` arrives. An empty post-tool `turnComplete` starts it if it is not already running. Audio inside the grace keeps the current wait for that turn. Otherwise the mark arms and covers the goodbye already in Twilio's queue.

## 2026-12-02 end_call waits for the post-tool goodbye
- `end_call` was arming the playback mark after 400ms of silence even when no goodbye audio had been sent. The tool reply "Ending call now." can start another line, and measured turn latency is 2.5–3.5s, so Twilio echoed the empty-queue mark and the hangup fired before that line. `end_call` now waits for a post-tool turn that actually sent audio and then `turnComplete`, plus the 400ms quiet, before the mark. An empty `turnComplete` (the tool turn closing) does not arm it. `HANGUP_PLAYBACK_MAX_MS` still hangs up if that turn never comes. Farewell text with no `end_call` is unchanged.
- `send_dtmf` and barge-in send `clear`. Twilio echoes a mark for audio that clear discarded. The bridge drops the outstanding mark name first, so that echo cannot hang up. DTMF re-arms a mark after the tones when a hangup is already waiting.
- Gemini socket closes other than `1000` are pushed to `callRecord.errors` (call `87bf21774d2e` had a `1007` and an empty `errors` array). `list_call_logs` includes those messages, and the markdown log has an Errors section.

## 2026-12-02 Hang up after playback, wider reconnect apology, repeat on fresh wake
- Goodbye was cut off on call `fb256ec84b08`. `end_call` at 01:59:08.483 started the fixed `2s` timer; Twilio hung up at `endedAt` 01:59:10.612. `lastServerContentAt` was 01:59:08.723, and the full goodbye line was only flushed in `cleanup()` (transcript time equals `endedAt`), so `turnComplete` never arrived. The caller heard "Sorry, I think we got cut off for a second. Well, it was fun chatting!" and not "Thanks for helping... Have a great day!". Gemini had already sent that audio; Twilio was still playing the queue. The `toolCall` gate only buffers inbound caller frames while the handler runs. It does not drop outbound bot audio.
- Hangup (`end_call` and the farewell-text fallback) now waits for a Twilio Media Streams playback mark. After bot audio is quiet for `HANGUP_AUDIO_IDLE_MS` (400), the bridge sends a mark. Twilio echoes it when queued audio has played. Then `HANGUP_PLAYBACK_PAD_MS` (400) and hangup. A later bot frame invalidates the mark and arms a new one. `HANGUP_PLAYBACK_MAX_MS` (15000) hangs up if the echo never arrives. Caller speech still cancels. `goodbyeHangupDelayMs: 0` still hangs up immediately.
- `RECONNECT_APOLOGY_MS` 2000 → 4000. The same call's `turn_latency` gapMs was 2900 and 3056, normal thinking time, so a fresh reconnect inside that pause said "Sorry, I think we got cut off". 4000 is above that p95 with about 1s of room and still under the 8s deaf watchdog, so a real deaf drop still apologizes. `reconnectApologyThresholdMs` uses `max(base, p95 + 1000)` when this call has a `turn_latency` p95.
- Fresh-session wake (and the resume system prompt) now says the caller may have spoken during the drop and that audio was lost. If the model was mid-question, it asks them to repeat and does not wrap up or call `end_call` unless the goal is already complete or goodbye was said. On `fb256ec84b08` the deaf watchdog (01:59:02, 8328ms) woke a session whose last line was a trivia question; the old wake let the model say goodbye and `end_call` instead of asking for the missed answer.
- Lesson: input transcription was not dropped by the bridge on that call. "Great!" (01:58:41) and "A classic choice!" (01:58:52) have no THEM row and no `turn_latency`. A real `inputTranscription` delta is appended and flushed on the next speaker change, so `classifyNonSpeech` / `flushTurn` did not eat those answers. Gemini understood the audio and replied without emitting transcription text. `inputTranscriptionCount` was 11; `lastInputTranscriptionAt` 01:58:43.823 produced no row, so that event was a non-speech fragment. The trivia answer landed in the deaf window (zero `serverContent`), so no transcription could arrive. `ینکال <noise>` was kept because letters remained after the noise tag was stripped. No bridge change.

## 2026-12-02 Flush partial Gemini turns and wake a fresh reconnect
- On Gemini socket close and on the deaf-session watchdog, `flushTurn()` runs before a fresh session is seeded or a hangup is decided. A buffered farewell (`isFarewellText`) schedules the goodbye hangup and does not open another session. `cleanup()` no longer cancels that timer while Twilio is still up. A socket that already closed ignores a later `turnComplete`, so the flushed line is not written twice. `scheduleHangup` still no-ops once the call is closed.
- Fresh reconnects (`1007` / `1011` / deaf watchdog) send a continuation `clientContent` after `setupComplete` so the new session speaks without waiting for a new utterance. That turn apologizes ("Sorry, I think we got cut off for a second") only when the caller would notice: the bot was mid-utterance (AI text or audio still open, no `turnComplete`), or the gap from the last bot audio frame sent to Twilio until this fresh `setupComplete` is over `RECONNECT_APOLOGY_MS` (2000). A seamless `goAway` swap and a quicker reconnect between turns continue with no apology. If the model already said goodbye, it calls `end_call` and does not apologize. The line is already up. Call `359d90ac1b08` kept forwarding audio after the drop (`lastAudioSentAt` through hangup) while `lastServerContentAt` froze at the `1007`. Speak-first does not run once the transcript exists. The watchdog did not fire again because every later frame stayed under RMS 350; that threshold does not block `sendPcmBatch`.
- When Gemini cannot reconnect (`MAX_TOTAL_RECONNECTS` on socket close, or the deaf watchdog's exhausted branch), `hangupNow('gemini_unrecoverable')` hangs up Twilio before `cleanup()`. `cleanup()` and `onFinished` do not hang up, so without this the line stayed open until `timeLimit`.
- Each caller-to-bot turn logs `turn_latency` (`callerEndAt`, `botFirstAudioAt`, `gapMs`). Caller end prefers a Gemini activity/VAD end (including `inputTranscription.finished`); otherwise it is the last real input transcription before the first bot audio frame sent to Twilio. `stats.turnLatency` stores count, p50, and p95.

## 2026-12-01 Gemini pre-connect, buffering, speak-first, and audio batching
- Added `createGeminiSession` in `src/gemini_bridge.js` + `bridge.preconnect(callId)` in `src/server.js` / `src/call.js` so Gemini Live connects while Twilio dials.
- Buffered pre-ready Twilio `media` frames (up to 4s) and flushed on `setupComplete`; switched from deprecated `realtimeInput.mediaChunks` to `realtimeInput.audio` with 100ms (5-frame) batching to prevent `1007` drops and reduce WS overhead.
- Added speak-first `clientContent` greeting trigger (`500ms` after stream start if no turn activity yet) and `thinkingConfig.thinkingBudget: -1` (dynamic thinking, overridable via `GEMINI_THINKING_BUDGET`).
- Added `8s` deaf-session watchdog (`computePcm16Rms`), fresh transcript-seeded reconnect on `1007`/`1011` (discarding poisoned `resumptionHandle`), zero-gap `goAway` socket swap, `toolCall` audio gate, `gemini_ws_close` event logging, and cancellable `2s` goodbye hangup (`end_call` + `isFarewellText` fallback) with unit tests in `src/test_gemini_bridge.js`.
- Added unit tests for pre-connect, buffering, batching, speak-first, and `thinkingBudget` in `src/test_gemini_bridge.js`.

## 2026-12-01 Silence filtering & faster VAD in Gemini bridge
- Replaced `isHoldMusicOrNoise()` with `classifyNonSpeech()` in `src/gemini_bridge.js` so `[silence]`, `<noise>`, and punctuation-only fragments are ignored rather than logged as `(Hold music)`.
- Added `realtimeInputConfig.automaticActivityDetection` (`silenceDurationMs: 450`, `prefixPaddingMs: 200`, `END_SENSITIVITY_HIGH`, `START_SENSITIVITY_HIGH`) to reduce turn-taking latency.
- Added `src/test_gemini_bridge.js` (mock WebSocket) covering `classifyNonSpeech`, VAD setup payload, silence filtering, and hold-music collapsing; wired `npm ci` in `.github/workflows/tests.yml` and added `test-gemini` to `KIT_CHECKS` and `package.json`.

## 2026-12-01 MCP server tests
- Added zero-dep stdio test suite `src/test_mcp_server.js` covering JSON-RPC framing (`initialize`, `ping`, `tools/list`, malformed JSON, notifications, unknown method), `list_call_logs`, `read_call_log`, and tool arg validation.
- Added `PRESSZERO_LOGS_DIR` env override in `src/mcp_server.js` so tests run against a temp directory; wired into `KIT_CHECKS`, `package.json` (`test-mcp`), `docs/TESTING.md`, and `docs/CODE_OVERVIEW.md`.

## 2026-12-01 dev-kit v1.1.0
- Upgraded `kit/` `v1.0.0` -> `v1.1.0` with `--no-ops` (no QA dashboard or self-hosted runner management in this repo; covers `v1.0.1` `kit_selftest.sh` skip when `kit/` is unchanged).
- Updated renamed references outside `kit/`: `lint_ops.py` -> `lint_repo.py` (`kit.env`, `kit.env.example`), `mac_runner.sh` -> `kit/ops/setup_mac_runner.sh` (`.github/workflows/tests.yml`), and marked QA dashboard as ops add-on in `AGENTS.md`.

## 2026-12-01 Docs backfill for dev-kit
- Added per-file module docs in `docs/code/` (`audio.md`, `call.md`, `server.md`, `gemini-bridge.md`, `mcp-server.md`) and linked them from `docs/CODE_OVERVIEW.md`.
- Backfilled `docs/CHANGELOG.md` for 2026-11-30 and recorded in-flight feature branches (`APP-001`, `APP-002`) in `docs/BACKLOG.md`.

## 2026-12-01 dev-kit v1.0.0
- Kit upgraded v0.7.5 -> v1.0.0. AGENTS.md stays the one rules file; CLAUDE.md links to it; `.gemini/settings.json` points Gemini CLI at it.
- Removed GEMINI.md link: Antigravity loads AGENTS.md and GEMINI.md both, so the rules were loaded twice.
- `KIT_SECRET_ENV_FILES=".env.local .env"`: secret scan and worktree copy now cover the app keys in `.env`.

## 2026-12-01 dev-kit v0.7.5 adopted
- Added `kit/` (core only, no iOS add-on), agent rules in AGENTS.md (CLAUDE.md and GEMINI.md symlink to it, so every agent reads one copy), kit.env, docs skeleton, `.claude/settings.json`, `tests` workflow.
- `KIT_CHECKS` runs `node src/test_audio.js` (no npm install needed: audio.js has no deps). `KIT_REQUIRED_CHECKS=tests`.
- Decision: app secrets stay in `.env` (README setup unchanged). Kit secret scan and worktree copy only know `.env.local`; follow-up in dev-kit.
- Earlier history (before the kit): see git log up to fe1029f.

## 2026-11-30 Live logs, tunnel resilience, and async MCP (PR #1)
- Added atomic live call logs (`saveCallLog`), hold-music caption collapsing, and `set_speaker_name` tool (`Them (Name)`). (`e57c838`, `1ba168d`, merged in `fe1029f`)
- Added Named Cloudflare Tunnel (`CLOUDFLARE_TUNNEL_TOKEN`), `localhost.run` SSH fallback, `/health` readiness check, and Twilio status polling backup to eliminate Cloudflare 502s. (`ab4d898`, `47b5d76`)
- Updated `place_phone_call` MCP tool to return immediately by default (`wait=false`) with `callId` and live log path so long holds do not hit MCP timeouts.

## 2026-11-30 Initial PressZero release
- Built Twilio Media Streams <-> Gemini Live API bridge (`src/audio.js`, `src/server.js`, `src/gemini_bridge.js`, `src/call.js`), zero-dep stdio MCP server (`src/mcp_server.js`), session resumption (`contextWindowCompression` + `sessionResumption`), and 30-minute default timeout. (`0e74bb9`, renamed to PressZero in `333f6b7`)
- Decision: kept single-file pure-JS μ-law/PCM resampler and zero-dep MCP server for easy self-hosting.
