# Changelog

Newest first. Each entry: date, what was built, decisions, lessons, commit hashes. Older entries: `docs/changelog/`.

## 2026-12-01 dev-kit v0.7.5 adopted
- Added `kit/` (core only, no iOS add-on), agent rules in AGENTS.md (CLAUDE.md and GEMINI.md symlink to it, so every agent reads one copy), kit.env, docs skeleton, `.claude/settings.json`, `tests` workflow.
- `KIT_CHECKS` runs `node src/test_audio.js` (no npm install needed: audio.js has no deps). `KIT_REQUIRED_CHECKS=tests`.
- Decision: app secrets stay in `.env` (README setup unchanged). Kit secret scan and worktree copy only know `.env.local`; follow-up in dev-kit.
- Earlier history (before the kit): see git log up to fe1029f.
