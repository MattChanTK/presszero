# Changelog

Newest first. Each entry: date, what was built, decisions, lessons, commit hashes. Older entries: `docs/changelog/`.

## 2026-12-01 dev-kit v1.0.0
- Kit upgraded v0.7.5 -> v1.0.0. AGENTS.md stays the one rules file; CLAUDE.md links to it; `.gemini/settings.json` points Gemini CLI at it.
- Removed GEMINI.md link: Antigravity loads AGENTS.md and GEMINI.md both, so the rules were loaded twice.
- `KIT_SECRET_ENV_FILES=".env.local .env"`: secret scan and worktree copy now cover the app keys in `.env`.

## 2026-12-01 dev-kit v0.7.5 adopted
- Added `kit/` (core only, no iOS add-on), agent rules in AGENTS.md (CLAUDE.md and GEMINI.md symlink to it, so every agent reads one copy), kit.env, docs skeleton, `.claude/settings.json`, `tests` workflow.
- `KIT_CHECKS` runs `node src/test_audio.js` (no npm install needed: audio.js has no deps). `KIT_REQUIRED_CHECKS=tests`.
- Decision: app secrets stay in `.env` (README setup unchanged). Kit secret scan and worktree copy only know `.env.local`; follow-up in dev-kit.
- Earlier history (before the kit): see git log up to fe1029f.
