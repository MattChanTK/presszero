# Contributing

Thanks for helping. Issues and PRs are welcome.

## Setup

```bash
git clone https://github.com/MattChanTK/presszero.git
cd presszero
npm install
cp .env.example .env   # only needed for real calls
```

## Tests

Fast tests need no keys, place no calls, and cost nothing:

```bash
touch CLAUDE.local.md   # the secret scan expects it; it stays git-ignored
kit/tools/check.sh      # every test in KIT_CHECKS (kit.env) plus repo lint
```

Or run one file, for example `node src/test_gemini_bridge.js`. `docs/TESTING.md` lists every test and what it needs.

A real call (`node src/call.js` without `--dry-run`) bills Twilio and Gemini. `node src/spike_liveness.js` talks to Gemini only and costs a few cents. Don't add either to CI.

## Pull requests

- One change per PR. CI runs the `tests` check; it must be green.
- Add a test that fails if your change breaks, unless it's docs or tooling.
- Add an entry at the top of `docs/CHANGELOG.md` (newest first).
- Update `docs/CODE_OVERVIEW.md` when you add, move or remove a file in `src/`.
- Never commit `.env`, `.env.local`, `CLAUDE.local.md`, logs, or recordings. `kit/tools/commit.sh` scans for secrets.

## Repo layout

| Path | What |
| :--- | :--- |
| `src/` | The caller, MCP server, Gemini bridge, audio, tunnel, and their tests |
| `docs/` | Architecture, code map, design notes, changelog, backlog |
| `kit/` | Shared dev tooling, a copy of [MattChanTK/dev-kit](https://github.com/MattChanTK/dev-kit) at the tag in `kit/VERSION`. Change it upstream, not here |
| `kit.env` | Settings the kit tools read |
| `AGENTS.md` | Rules for coding agents (Claude Code, Cursor, Gemini CLI, Codex…). `CLAUDE.md` is a symlink to it; `.gemini/settings.json` points Gemini CLI at it |

`AGENTS.md` describes how the maintainer runs agents on this repo (merge gate, worktrees, short replies). You don't need to follow it as a human contributor, but agents you point at the repo will read it.
