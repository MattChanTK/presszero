/**
 * Tracked non-secret runtime defaults.
 * Override per-call via CLI flags (`--model`, `--voice`, `--max-minutes`) or env vars.
 */
export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-2.5-flash-native-audio-latest';
export const DEFAULT_GEMINI_VOICE = 'Charon';
export const DEFAULT_PORT = 8787;
export const DEFAULT_MAX_MINUTES = 30;
