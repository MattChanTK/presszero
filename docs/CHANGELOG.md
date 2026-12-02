# Changelog

Newest first. Each entry: date, what was built, decisions, lessons, commit hashes. Older entries: `docs/changelog/`.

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
