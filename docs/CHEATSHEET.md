# PressZero CLI cheatsheet (ai-phone-caller)

How to run the open-source phone caller yourself, without an AI in the loop.

This repo lives at `/Users/matt/Projects/ai-phone-caller` on your Mac (GitHub: `MattChanTK/presszero`).

**Real calls cost Twilio and Gemini credit.** A dry run and `kit/tools/check.sh` do not dial and do not bill Twilio. The liveness spike (`node src/spike_liveness.js`) talks to Gemini only and costs a few cents; skip it unless you mean to.

## 1. One-time setup

You need Node.js (20 or newer is what the shared-package work expects). Check with:

```bash
node --version
```

`node` is the JavaScript runtime. The number it prints is your installed version.

```bash
cd /Users/matt/Projects/ai-phone-caller
npm install
```

`npm install` reads `package.json` and downloads this project's libraries into `node_modules/`. You only need it again when `package.json` changes.

```bash
cp .env.example .env
```

This copies the template into a private `.env` file (git-ignored). Open `.env` in an editor and fill in real values. Do not paste those values into chat, tickets, or the terminal.

Names you may set (values stay in `.env` only):

- Required for a real call: `GEMINI_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
- Optional defaults: `CALLER_NAME`, `GEMINI_LIVE_MODEL`, `GEMINI_VOICE`, `GEMINI_LANGUAGE`, `PORT` (default `8787`)
- Optional tunnel: `PUBLIC_URL` (your own https URL; leave blank to auto-start a Cloudflare Quick Tunnel, with a localhost.run fallback), `CLOUDFLARE_TUNNEL_TOKEN` (named tunnel; used together with `PUBLIC_URL`)
- Test only, off when unset: `TEST_GOAWAY_AFTER`, `TEST_GOAWAY_EVERY` (seconds; see below)

## 2. Run all the fast tests

From the repo root:

```bash
kit/tools/check.sh
```

This is the project's "is everything OK?" script. It runs the kit's own checks, then the repo suites listed in `kit.env` as `KIT_CHECKS`. None of these place a phone call.

Those repo suites, which you can also run one at a time:

```bash
npm run test-audio
# same as: node src/test_audio.js
# Checks audio format conversion and keypad (DTMF) tones.

npm run test-mcp
# same as: node src/test_mcp_server.js
# Checks the MCP server talks the right protocol, without placing a call.

npm run test-gemini
# same as: node src/test_gemini_bridge.js
# Checks barge-in, hold, reconnect, and goAway handover logic against a fake Gemini.

npm run test-liveness
# same as: node src/test_liveness.js
# Checks the hold-music / silence liveness logic (no live network).

node src/test_goaway_server.js
# Starts a local fake Gemini WebSocket server and checks the goAway handover end-to-end.
```

`npm run <name>` runs the script of that name from `package.json`.

## 3. Dry run (no call, no Twilio)

Prints the system prompt and checks that config looks complete, then exits:

```bash
node src/call.js \
  --to "+15551234567" \
  --goal "Check Saturday business hours" \
  --dry-run
```

`--to` and `--goal` are required even for a dry run. Use a fake number here; nothing is dialed.

Equivalent: `npm run call -- --to "+15551234567" --goal "Check Saturday business hours" --dry-run`

The `--` after `npm run call` means "pass the rest of the arguments through to `node src/call.js`".

## 4. A real call (costs money)

```bash
node src/call.js \
  --to "+15551234567" \
  --goal "Ask for a price quote and next available appointment" \
  --context-file ./brief.md \
  --caller-name "Alex" \
  --voice Charon \
  --max-minutes 30
```

Replace the number, goal, and name with yours. This starts a local bridge on `PORT` (default 8787), opens a tunnel if needed, and dials with Twilio.

See every flag:

```bash
node src/call.js --help
```

| Flag | What it does |
| --- | --- |
| `--to <E.164>` | Destination phone number, required (`+15551234567`) |
| `--goal <text>` | What the AI should accomplish, required |
| `--context <text>` | Extra facts, only shared if the other party asks |
| `--context-file <path>` | Same, but from a file |
| `--caller-name <name>` | Name the AI is calling on behalf of (or env `CALLER_NAME`, else "the caller") |
| `--voice <name>` | Gemini voice (or env `GEMINI_VOICE`, else Charon) |
| `--language <bcp47>` | Caller language (or env `GEMINI_LANGUAGE`, else en-US) |
| `--model <name>` | Gemini Live model (or env `GEMINI_LIVE_MODEL`) |
| `--max-minutes <num>` | Safety hangup, in minutes (default 30) |
| `--public-url <url>` | Use this https URL and skip the auto tunnel (or env `PUBLIC_URL`) |
| `--dry-run` | Validate config and print the prompt; do not dial |
| `--test-goaway-after <sec>` | Test only. Fire the goAway handover after this many seconds (off if omitted) |
| `--test-goaway-every <sec>` | Test only. Repeat that handover every N seconds |

The two test flags can also be set as env vars, same units (seconds):

```bash
TEST_GOAWAY_AFTER=45 TEST_GOAWAY_EVERY=45 node src/call.js --to "+15551234567" --goal "..."
```

`TEST_GOAWAY_AFTER` / `--test-goaway-after` wins for the first firing time when both are set. If you only set "every", the first handover also waits that many seconds.

Press Ctrl-C to hang up immediately. The command prints the live transcript path as soon as Twilio accepts the call.

## 5. MCP server

This lets an AI editor (Cursor, Claude Code, and others) place calls and read transcripts as tools. It speaks MCP over stdin/stdout; leave it running only from that editor's config.

```bash
npm run mcp
# same as: node src/mcp_server.js
```

Add it to a client with the absolute path to this file, for example:

```bash
claude mcp add --scope user presszero -- node /Users/matt/Projects/ai-phone-caller/src/mcp_server.js
```

Or in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "presszero": {
      "command": "node",
      "args": ["/Users/matt/Projects/ai-phone-caller/src/mcp_server.js"]
    }
  }
}
```

If the GUI client cannot find `node`, use the full path to `node` as `command`. Tools: `place_phone_call`, `list_call_logs`, `read_call_log`. Always require a yes before a real call (`dry_run=false`).

The MCP server reads logs from `PRESSZERO_LOGS_DIR` if set, otherwise this repo's `logs/` folder. `PRESSZERO_CALL_SCRIPT` can point it at a different `call.js`.

## 6. Where logs go

The CLI always writes to this repo's `logs/` folder (created automatically):

```
logs/<startedAt>_<callId>.md
logs/<startedAt>_<callId>.json
```

`startedAt` is the call's start time in UTC, with `:` and `.` turned into `-` (for example `2026-12-02T11-04-46-894Z_ac7ee82c29be`). The `.md` file is the readable transcript; the `.json` file is the same record for tools. Both are updated live while the call is in progress (`status: in_progress`), then marked completed. The CLI prints both paths when the call finishes.

## 7. Using this repo as a package (PR 17)

On branch `cursor/npm-package-exports-974e` (GitHub PR 17), this package is named `presszero` and exports two entry points the app can import, so audio conversion and the Gemini connection live in one place:

- `presszero/audio` → `src/audio.js`
- `presszero/gemini-bridge` → `src/gemini_bridge.js`

The CLI (`node src/call.js`) uses that same `presszero/gemini-bridge` code. This is not on `main` until PR 17 is merged.

From another Node 20 ESM app, after the branch is available:

```bash
npm install github:MattChanTK/presszero#<ref>
```

`<ref>` is a commit, tag, or branch name. That line adds this GitHub repo as a dependency and downloads that exact version.

```js
import {
  linearToMulawSample,
  mulawToLinearSample,
  encodeMulaw,
  decodeMulaw,
  resampleLinear,
  resampleBox,
  twilioMulaw8kToGeminiPcm16k,
  geminiPcm24kToTwilioMulaw8k,
  synthesizeDtmfMulawChunks,
} from 'presszero/audio';

import { createGeminiBridge } from 'presszero/gemini-bridge';
```

That PR also adds `npm run test-package` (`node src/test_package_exports.js`), which checks those import paths work. It is not on `main` yet.

## 8. Stop

Ctrl-C in the terminal running `call.js` hangs up the Twilio call, stops the auto-started tunnel, and exits. If you started your own `cloudflared` process, stop that with Ctrl-C too.
