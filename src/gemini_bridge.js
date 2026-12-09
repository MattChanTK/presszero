import WebSocket from 'ws';
import {
  twilioMulaw8kToGeminiPcm16k,
  geminiPcm24kToTwilioMulaw8k,
  synthesizeDtmfMulawChunks,
  decodeMulaw,
} from './audio.js';
import { DEFAULT_GEMINI_LANGUAGE } from './config.js';
import {
  createLiveness,
  isBracketOnlyText,
  LIVENESS_DEFAULTS,
  MID_SENTENCE_WAKE_TEXT,
} from './liveness.js';

const BUILTIN_TOOL_NAMES = ['send_dtmf', 'set_speaker_name', 'ack', 'set_phase', 'end_call'];
const COUNTER_EMIT_MS = 1000;

/** Play length of a base64 mu-law 8 kHz payload: 8 bytes per ms. */
const mulawB64Ms = (b64) => {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return (Math.floor((b64.length * 3) / 4) - pad) / 8;
};
export const DEFER_MAX_MS = 120000;

const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// Same wall as the app vault. A prompt field, ask-live key, or enabled override cannot turn these on.
export const HARD_BLOCKED_FIELDS = Object.freeze([
  'full_ssn',
  'full_card_pan',
  'card_cvv',
  'pin',
  'password',
  'security_answer',
  'binding_consent',
]);

/** Canonical snake_case field key. `fullSsn`, `Full-SSN`, and `full_ssn` match. */
export function normalizeFieldKey(key) {
  if (typeof key !== 'string') return '';
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function isHardBlocked(key) {
  return HARD_BLOCKED_FIELDS.includes(normalizeFieldKey(key));
}

/**
 * Throws when a hard-blocked key is offered as a prompt field, an ask-live key,
 * or an enabled override. `blockedKeys`, when passed, must list every hard-blocked field.
 * The error names the key, never a value.
 */
export function assertNoHardBlockedOverride({
  promptFields,
  askLiveKeys,
  fieldOverrides,
  blockedKeys,
} = {}) {
  const blocked = [];
  const note = (key) => {
    if (isHardBlocked(key)) blocked.push(normalizeFieldKey(key));
  };
  if (promptFields != null) {
    if (typeof promptFields !== 'object' || Array.isArray(promptFields)) {
      throw new TypeError('promptFields must be an object');
    }
    for (const key of Object.keys(promptFields)) note(key);
  }
  if (askLiveKeys != null) {
    if (!Array.isArray(askLiveKeys)) throw new TypeError('askLiveKeys must be an array');
    for (const key of askLiveKeys) note(key);
  }
  if (fieldOverrides != null) {
    if (typeof fieldOverrides !== 'object' || Array.isArray(fieldOverrides)) {
      throw new TypeError('fieldOverrides must be an object');
    }
    for (const [key, enabled] of Object.entries(fieldOverrides)) {
      if (enabled) note(key);
    }
  }
  if (blocked.length) {
    throw new Error(`hard-blocked field cannot be overridden: ${[...new Set(blocked)].join(', ')}`);
  }
  if (blockedKeys != null) {
    if (!Array.isArray(blockedKeys)) throw new TypeError('blockedKeys must be an array');
    const present = new Set(blockedKeys.map((key) => normalizeFieldKey(key)));
    for (const field of HARD_BLOCKED_FIELDS) {
      if (!present.has(field)) throw new Error(`blockedKeys is missing hard-blocked field: ${field}`);
    }
  }
}

const FIELD_NAME_KEYS = new Set(['field_type', 'field', 'field_key', 'key']);

/** A tool result must not carry a hard-blocked value into Gemini. Names the key only. */
export function assertNoHardBlockedValues(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoHardBlockedValues(item, seen);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalized = normalizeFieldKey(key);
    if (isHardBlocked(key) && item != null && item !== '') {
      throw new Error(`hard-blocked field cannot be sent: ${normalized}`);
    }
    if (FIELD_NAME_KEYS.has(normalized) && typeof item === 'string' && isHardBlocked(item)) {
      throw new Error(`hard-blocked field cannot be sent: ${normalizeFieldKey(item)}`);
    }
    assertNoHardBlockedValues(item, seen);
  }
}

/** Drop API keys and credential query params before an error is logged or emitted. */
export function scrubSecretText(text) {
  return String(text ?? '')
    .replace(/(^|[^A-Za-z0-9_])((?:key|token|access_token|api_key)=)[^&\s"']+/gi, '$1$2[redacted]')
    .replace(/\bAIza[0-9A-Za-z\-_]{10,}\b/g, '[redacted]');
}

// Caller-noticeable silence: last bot audio frame sent to Twilio until the fresh session can speak.
// Call fb256ec84b08 turn_latency gapMs was 2900 and 3056. 2000 sits inside that normal pause,
// so a fresh reconnect during ordinary thinking apologized for a cut-off. 4000 is above that
// p95 with about 1s of room. Still used as the post-tool hangup grace, not as a reconnect trigger.
export const RECONNECT_APOLOGY_MS = 4000;
// Added to observed turn_latency p95 when that exceeds the base, so a slower call does not false-apologize.
export const RECONNECT_APOLOGY_P95_MARGIN_MS = 1000;
// Quiet after the last bot frame before the playback mark, so audio still arriving after end_call is included.
export const HANGUP_AUDIO_IDLE_MS = 400;
// After Twilio echoes the playback mark, wait so the last frame is not clipped.
export const HANGUP_PLAYBACK_PAD_MS = 400;
// Cap from scheduleHangup so a lost mark cannot leave the line up.
export const HANGUP_PLAYBACK_MAX_MS = 15000;

// Live API RealtimeInputConfig. One place. Enums from ActivityHandling, StartSensitivity, EndSensitivity.
// https://ai.google.dev/api/live
// NO_INTERRUPTION made the model ignore caller audio while it was talking (call fe24dbe15245).
// START_OF_ACTIVITY_INTERRUPTS is the API default and is set explicitly so a real talk-over cuts the turn.
// START_SENSITIVITY_LOW detects the start of speech less often. prefixPaddingMs is how long speech must
// last before that start is committed; a lower value is more sensitive and raises false positives.
// 400ms is the middle of 300–500: a one-word echo ('Aí', 'pick') is shorter, and "orange banana apple"
// still commits during the phrase. The committed audio includes the prefix, so the first syllable is kept.
// End stays HIGH with 450ms of silence so a real caller turn still ends promptly.
export const GOAWAY_TURN_WAIT_MS = 8000;
export const GOAWAY_TIMELEFT_MARGIN_MS = 15000;
// We own barge-in. Server VAD is off. START_OF_ACTIVITY_INTERRUPTS cuts the model
// when we send activityStart (Live API: activity signals are required when
// automaticActivityDetection.disabled is true, and start-of-activity interrupts).
export const LIVE_ACTIVITY_DETECTION = {
  activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
  disabled: true,
};
/**
 * Stock mode (A/B test switch, off by default): Gemini drives. Its own activity detection finds turns
 * and barge-in, and the engine sends no hidden notes of its own. `stockMode` option, else
 * PRESSZERO_STOCK_MODE=1. Optional VAD tuning: PRESSZERO_STOCK_SILENCE_MS, PRESSZERO_STOCK_PREFIX_MS,
 * PRESSZERO_STOCK_START_SENSITIVITY / PRESSZERO_STOCK_END_SENSITIVITY (HIGH or LOW). Unset = API default.
 * https://ai.google.dev/api/live (AutomaticActivityDetection)
 */
export function stockModeFromEnv(env = process.env) {
  const v = String(env?.PRESSZERO_STOCK_MODE ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/** Stock-mode VAD tuning from env. Only set fields are returned. */
export function stockVadFromEnv(env = process.env) {
  const out = {};
  const ms = (name) => {
    const raw = env?.[name];
    if (raw == null || String(raw).trim() === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const sens = (name, prefix) => {
    const raw = String(env?.[name] ?? '').trim().toUpperCase();
    return raw === 'HIGH' || raw === 'LOW' ? `${prefix}_SENSITIVITY_${raw}` : null;
  };
  const start = sens('PRESSZERO_STOCK_START_SENSITIVITY', 'START');
  const end = sens('PRESSZERO_STOCK_END_SENSITIVITY', 'END');
  const prefix = ms('PRESSZERO_STOCK_PREFIX_MS');
  const silence = ms('PRESSZERO_STOCK_SILENCE_MS');
  if (start) out.startOfSpeechSensitivity = start;
  if (end) out.endOfSpeechSensitivity = end;
  if (prefix != null) out.prefixPaddingMs = prefix;
  if (silence != null) out.silenceDurationMs = silence;
  return out;
}

/** Live API realtimeInputConfig. Default: engine VAD (unchanged). Stock: Gemini's automatic detection. */
export function buildRealtimeInputConfig({ stockMode = false, stockVad = {} } = {}) {
  if (!stockMode) {
    return {
      activityHandling: LIVE_ACTIVITY_DETECTION.activityHandling,
      automaticActivityDetection: {
        disabled: LIVE_ACTIVITY_DETECTION.disabled,
      },
    };
  }
  const vad = {};
  for (const key of ['startOfSpeechSensitivity', 'endOfSpeechSensitivity', 'prefixPaddingMs', 'silenceDurationMs']) {
    if (stockVad && stockVad[key] != null) vad[key] = stockVad[key];
  }
  return {
    activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
    automaticActivityDetection: { disabled: false, ...vad },
  };
}

export const GREET_KICK_MS = 2000;
export const BARGE_SUSTAIN_MS = 1000;
export const BARGE_IN_MAX_GRACE_MS = 500;
export const BARGE_MIN_CONTENT_MS = 1500;
export const ACTIVITY_END_SILENCE_MS = 400;
export const ECHO_TAIL_MS = 300;
export const ECHO_COUPLING = 0.45;
export const ACTIVITY_MAX_MS = 6000;
export const OVERLAP_MIN_MS = 200;
export const VAD_TRANSCRIPT_WATCHDOG_MS = 4000;
/** This many caller speech turns in a row with no input transcript log one transcript_gap event. */
export const TRANSCRIPT_GAP_TURNS = 3;
/** A caller burst shorter than this is not a turn for the transcript-gap count. */
export const TRANSCRIPT_GAP_MIN_SPEECH_MS = 400;
/**
 * Gemini stopped turning caller audio into words (calls 2026-12-07: audio and activity marks went
 * out, no input transcript and no reply came back; a text note still worked). At the gap the AI is
 * told to ask the person to repeat; this many more unheard turns open a fresh, transcript-seeded session.
 */
export const TRANSCRIPT_GAP_RECONNECT_TURNS = 3;
export const UNHEARD_CALLER_TEXT =
  'Hidden note, not from the caller. Do not mention it. The other person has spoken several times, but none of it reached you as words. ' +
  'Say sorry briefly and ask them to repeat what they said, in one short line.';
export const GREET_KICK_TEXT =
  'The call is connected. No one has spoken. Greet the other person now in one short line, then wait.';
/** First-turn backstop: if the model has not spoken this long after the call starts, prompt it once (caller spoke or not). */
export const FIRST_TURN_BACKSTOP_MS = 1800;
/** The backstop waits for this much line quiet, longer than a pause inside an IVR prompt, so it does not talk over a menu. */
export const BACKSTOP_QUIET_MS = 700;
/** Fires in any phase (most calls start in an IVR), so the model may stay silent. */
export const FIRST_TURN_KICK_TEXT =
  'System note, not from the other party. You have not spoken yet. If a live person spoke to you, reply now in one short line. If it was a recording, a menu or hold music, say nothing and wait.';
export const SORRY_GO_AHEAD_TEXT =
  'You were interrupted by a short noise and the caller stopped. Say a brief "sorry, go ahead" and wait. Do not restart. Do not continue yet.';

/** Protobuf JSON Duration ("300s", "300.5s") or { seconds, nanos } to milliseconds. Unknown is null. */
export function parseGoAwayTimeLeftMs(timeLeft) {
  if (timeLeft == null || timeLeft === '') return null;
  if (typeof timeLeft === 'number' && Number.isFinite(timeLeft)) return Math.max(0, Math.round(timeLeft * 1000));
  if (typeof timeLeft === 'object') {
    const seconds = Number(timeLeft.seconds ?? 0);
    const nanos = Number(timeLeft.nanos ?? 0);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.round(seconds * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0)));
  }
  const match = String(timeLeft).trim().match(/^(-?\d+(?:\.\d+)?)s$/);
  if (!match) return null;
  return Math.max(0, Math.round(Number(match[1]) * 1000));
}

/** Hidden note after set_phase('human') when the person is still owed a reply. */
export const REPLY_NOW_TEXT =
  'System note, not from the caller. A live person is on the line and is waiting for you. Reply to their last words now, out loud, in one short line.';

/** How long to wait for turnComplete after goAway. Idle turns wait 0. Open turns wait well before timeLeft. */
export function goAwayWaitMs(
  timeLeft,
  { turnOpen, turnWaitMs = GOAWAY_TURN_WAIT_MS, marginMs = GOAWAY_TIMELEFT_MARGIN_MS } = {}
) {
  if (!turnOpen) return 0;
  const left = parseGoAwayTimeLeftMs(timeLeft);
  if (left == null) return turnWaitMs;
  return Math.min(turnWaitMs, Math.max(0, left - marginMs));
}

/**
 * Apology threshold for a fresh reconnect. Base is RECONNECT_APOLOGY_MS unless this call's
 * turn_latency p95 is higher, in which case p95 plus RECONNECT_APOLOGY_P95_MARGIN_MS wins.
 */
export function reconnectApologyThresholdMs(baseMs, p95) {
  const base = Number.isFinite(baseMs) ? baseMs : RECONNECT_APOLOGY_MS;
  if (typeof p95 === 'number' && Number.isFinite(p95) && p95 > 0) {
    return Math.max(base, p95 + RECONNECT_APOLOGY_P95_MARGIN_MS);
  }
  return base;
}

/**
 * Format recent transcript turns into a compact text block for seeding a fresh
 * Gemini Live session after an unexpected 1007/1011 drop.
 */
export function formatTranscriptForResume(transcript = [], maxTurns = 20) {
  if (!Array.isArray(transcript) || transcript.length === 0) return '';
  return transcript
    .slice(-maxTurns)
    .filter((t) => !(t.speaker === 'ai' && isBracketOnlyText(t.text)))
    .map((t) => {
      if (t.type === 'hold_music') return '- (Hold music)';
      const who = t.speaker === 'ai' ? 'AI' : 'Them';
      return `- ${who}: ${t.text}`;
    })
    .join('\n');
}

/**
 * Detect whether a completed AI turn ends with a clear farewell (and not a question),
 * used as a fallback hangup trigger when the model says goodbye without calling `end_call`.
 */
export function isFarewellText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.endsWith('?')) return false;
  return /\b(goodbye|good bye|bye now|bye|talk later|have a (great|good|nice) (day|evening|night)|ending the call)\b[.!]*$/i.test(
    trimmed
  );
}

/**
 * Compute RMS amplitude of a 16-bit signed little-endian PCM buffer.
 */
export function computePcm16Rms(pcmBuf) {
  if (!pcmBuf || pcmBuf.length < 2) return 0;
  const sampleCount = Math.floor(pcmBuf.length / 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmBuf.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Rules the engine depends on: it mutes stage directions, treats backchannels as keep-going,
 * reads `set_phase` and answers hidden notes with `ack`. The built-in prompt has them all, and
 * an app's own `systemInstruction` gets them all appended (see withEngineRules), so an engine
 * fix reaches every app with the pin bump alone.
 */
export const ENGINE_PHONE_RULES = Object.freeze({
  STAGE_DIRECTIONS:
    '- Never write or say stage directions in brackets, braces or angle brackets, such as [On hold], (silence), {pause} or <no speech>. When there is nothing to say, stay silent.',
  BACKCHANNEL:
    '- A backchannel ("mhm", "yeah", "ok", "uh-huh") means keep going. It is not an interruption and not a request to stop.',
  TOOLS_SILENT:
    '- Tool calls are silent. Never say a tool name, a phase, or that you are calling a tool. Just call it.',
  SET_PHASE:
    '- Tell the bridge where the call is with `set_phase`: `hold` when you are put on hold or in a queue, or when a person says they are transferring you; `human` the moment a live person speaks to you; `ivr` when an automated menu returns.',
  HIDDEN_NOTES:
    '- A hidden note from the bridge is not the other party. If it asks for a liveness check, call `ack` and do not speak, then reply to the other party only if their last words still need a reply.',
});

const ENGINE_RULES_HEADING = '## Engine Rules';

/** What each built-in tool's handler reads: an app's wording must keep these parameters. */
const BUILTIN_TOOL_REQUIRED_PARAMS = Object.freeze({
  send_dtmf: ['digits'],
  set_speaker_name: ['name'],
  ack: [],
  set_phase: ['phase'],
  end_call: [],
});

function assertToolWording(toolWording) {
  if (toolWording == null) return;
  if (typeof toolWording !== 'object' || Array.isArray(toolWording)) throw new TypeError('toolWording must be an object');
  for (const [name, wording] of Object.entries(toolWording)) {
    if (!BUILTIN_TOOL_NAMES.includes(name)) throw new Error(`toolWording names no built-in tool: ${name}`);
    if (!wording || typeof wording !== 'object') throw new TypeError(`toolWording.${name} must be an object`);
    if (wording.description !== undefined && (typeof wording.description !== 'string' || !wording.description.trim())) {
      throw new TypeError(`toolWording.${name}.description must be a non-empty string`);
    }
    if (wording.parameters !== undefined) {
      const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
      if (!isObject(wording.parameters) || !isObject(wording.parameters.properties)) {
        throw new TypeError(`toolWording.${name}.parameters must be an object with an object "properties"`);
      }
      const { properties } = wording.parameters;
      for (const param of BUILTIN_TOOL_REQUIRED_PARAMS[name]) {
        if (!isObject(properties[param])) throw new Error(`toolWording.${name}.parameters must keep "${param}"`);
      }
    }
  }
}

/** Built-in declarations with an app's wording laid over them (name never changes). */
function withToolWording(toolWording, declarations) {
  if (!toolWording) return declarations;
  return declarations.map((declaration) => {
    const wording = toolWording[declaration.name];
    if (!wording) return declaration;
    return {
      ...declaration,
      ...(wording.description !== undefined ? { description: wording.description } : {}),
      ...(wording.parameters !== undefined ? { parameters: wording.parameters } : {}),
    };
  });
}

/**
 * An app prompt with the full ENGINE_PHONE_RULES block appended: the engine owns the end of
 * the prompt. Always the whole block, never a substring check, so a reworded rule can't sit
 * next to an app's stale copy. Apps should not copy these lines.
 * @param {string} text
 * @returns {string}
 */
export function withEngineRules(text) {
  const prompt = String(text || '').replace(/\s+$/, '');
  return `${prompt}\n\n${ENGINE_RULES_HEADING}\n${Object.values(ENGINE_PHONE_RULES).join('\n')}`;
}

/**
 * Build the default system prompt wrapping the user's call goal and context.
 */
export function buildSystemPrompt({
  goal,
  context,
  callerName = 'the caller',
  resumeTranscript = '',
  phase = '',
  resuming = false,
  language = DEFAULT_GEMINI_LANGUAGE,
}) {
  const speaksEnglish = String(language || DEFAULT_GEMINI_LANGUAGE).toLowerCase().startsWith('en');
  const languageRule = speaksEnglish
    ? '- The other person speaks English unless the goal or context says otherwise. Understand them as English. A transcript in another language is a bad guess, not a language switch. Answer in English.'
    : `- The other person speaks ${language} unless the goal or context says otherwise. Understand them as ${language}. Answer in ${language}.`;
  return [
    `You are a polite, concise, natural-sounding AI assistant making a phone call on behalf of ${callerName}.`,
    '',
    '## Call Goal',
    goal,
    '',
    context ? `## Facts & Reference Details (ONLY share what is specifically asked)\n${context}\n` : '',
    '## Phone Behavior & Guardrails',
    '- Sound natural, crisp, and direct — short sentences, no robotic filler.',
    '- Wait for the other party to speak first when the call connects (do not talk over greetings or automated menus).',
    '- If you reach an automated phone tree (IVR), listen for the right option and call the `send_dtmf` tool with the exact digits (or speak clearly if it asks for voice input).',
    ENGINE_PHONE_RULES.SET_PHASE,
    '- On hold or in a queue, say nothing at all.',
    ENGINE_PHONE_RULES.STAGE_DIRECTIONS,
    ENGINE_PHONE_RULES.TOOLS_SILENT,
    ENGINE_PHONE_RULES.HIDDEN_NOTES,
    languageRule,
    ENGINE_PHONE_RULES.BACKCHANNEL,
    '- If you are actually interrupted, stop and listen. Then continue from the exact place you stopped. Never restart from the beginning. If the bridge says to say "sorry, go ahead", say only that and wait.',
    '- A story, explanation, or other long answer is one continuous turn. Do not stop after each sentence. Do not pause to ask if they are following.',
    '- Never claim a power you do not have. Do not say you listen while you speak, or that you detect speech instantly. If you are not sure what you heard, say so.',
    '- Never call `end_call` in the middle of a story or an explanation. Call it only after a clear goodbye, they say they are done, or the goal is truly complete. Stopping a story or a topic is not ending the call. If it is ambiguous, ask "anything else, or should I let you go?"',
    '- Never say you asked or said something you did not. If you are unsure what was said, ask a plain question.',
    '- If a live person goes quiet, check in naturally in your own short words. Never repeat a check-in you already said. Vary it ("you still with me?", "hello?", "did I lose you?"). If the bridge asks you to check in, follow that note and say only the check-in. If it asks you to end the call, say a brief goodbye and call `end_call`. After `end_call`, say nothing. Do not announce that the call ended or was terminated.',
    '- Whenever a human representative introduces themselves or you are transferred to a new person, call `set_speaker_name` with their name (e.g. "David", "Nate (Umbrella)") so the transcript labels speakers clearly.',
    '- When a human answers, briefly state who you are calling for and your exact question.',
    '- ONLY share personal details that the rep explicitly asks for. Never volunteer extra info.',
    '- NEVER share Social Security Numbers, bank/credit card numbers, or authorize binding/purchasing any policy or service.',
    `- If the rep asks for information you do not have or asks to bind/pay, politely say you will confirm with ${callerName} and follow up later.`,
    '- Once you have all the requested numbers/answers (or hit a dead end), thank the rep, say goodbye, then call `end_call`. Do not call `end_call` until that goodbye has been said.',
    resuming
      ? `\n## Conversation So Far (Reconnected — continue naturally, do NOT re-introduce yourself)\nCurrent phase: ${phase || 'ivr'}.\nThe line is already up. Continue from the transcript. Do not re-introduce yourself. Do not mention a drop or apologize. Stay silent unless you still owe the caller a reply, or you are told you were cut off mid-sentence.\n${resumeTranscript}`
      : '',
  ].join('\n');
}

/**
 * Classify non-speech transcription fragments so only actual music logs as
 * "(Hold music)" while pure silence/noise/punctuation is ignored.
 */
export function classifyNonSpeech(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return 'silence';
  const withoutNoiseOrSilence = cleaned.replace(
    /[<\[(]\s*(?:noise|silence|inaudible|beep|tone|ringing)\s*[>\])]/gi,
    ''
  );
  if (withoutNoiseOrSilence.replace(/[\s.,!?…\-–—_~*]+/g, '').length === 0) return 'silence';
  const withoutMusic = withoutNoiseOrSilence.replace(
    /[<\[(]\s*(?:music|hold music|background music|singing|instrumental)\s*[>\])]/gi,
    ''
  );
  if (withoutMusic.replace(/[♪♫♬♩\s.,!?…\-–—_~*]+/g, '').length === 0) return 'music';
  return null;
}

/**
 * Build model-appropriate `thinkingConfig` for Gemini Live `generationConfig`.
 * Gemini 2.5 models use numeric `thinkingBudget`; Gemini 3+ models omit `thinkingBudget`
 * unless `thinkingLevel` is explicitly configured.
 */
export function buildThinkingConfig(model, thinkingBudget, thinkingLevel = '') {
  const isGemini25 = /^(?:models\/)?gemini-2\.5/i.test(String(model || ''));
  if (isGemini25) {
    return Number.isFinite(thinkingBudget) ? { thinkingConfig: { thinkingBudget } } : {};
  }
  const level = String(thinkingLevel || '').trim();
  return level ? { thinkingConfig: { thinkingLevel: level } } : {};
}

/**
 * Create a Gemini Live API session that can be pre-connected before the audio
 * line is up. Twilio Media Streams attach with `attachTwilio(ws)`. Any other
 * line uses `transport` and the same `start` / `pushMulaw8k` / `pushPcm16k` /
 * `markPlayed` / `stop` path (see `createGeminiBridge`).
 *
 * @param {object} opts
 * @param {{ sendAudio: (mulaw8kBase64: string) => void, clear?: () => void, mark?: (name: string) => void, isOpen?: () => boolean }} [opts.transport]
 *   Audio out. `sendAudio` gets 8 kHz mu-law base64 (bot audio and DTMF).
 *   `clear` drops queued playback. `mark` asks the line to echo `markPlayed(name)`
 *   after that audio has played. `isOpen` is whether the line is still up.
 * @param {boolean} [opts.bargeIn] Local 1s/0.5s talk-over clear. Default true (CLI).
 *   `false`: the caller owns that timing and calls `interrupt()`.
 * @param {(event: object) => void} [opts.onEvent] Live transcript, state, tool_call,
 *   setup_complete, error, counters. Errors are scrubbed of keys and credential URLs.
 * @param {object[]} [opts.extraTools] Function declarations appended to the built-in tools
 *   (`transfer_to_user`, `request_user_input`, …). Handle them with `onToolCall`.
 * @param {Record<string, {description?: string, parameters?: object}>} [opts.toolWording]
 *   An app's own wording for built-in tools (`send_dtmf`, `set_speaker_name`, `ack`,
 *   `set_phase`, `end_call`): it replaces the description, and the parameters if given. The
 *   engine still runs the tool. New parameters must keep every parameter the built-in requires;
 *   extra ones reach `onToolCall`. Unknown names throw.
 * @param {(call: {id: string, name: string, args: object}) => ({defer?: boolean, response?: object, scheduling?: string} | undefined)} [opts.onToolCall]
 *   Return `defer` to answer later with `replyTool`. Return `response` to answer now.
 *   Omit or return undefined and the built-in tool runs. A response must not contain a
 *   hard-blocked value. Blind DTMF / local TTS audio goes through `playLineAudio` only.
 * @param {string | ((info: {resumeTranscript: string, phase: string, resuming: boolean}) => string)} [opts.systemInstruction]
 *   Replaces the built-in prompt. The caller strips secrets first. A function is called on
 *   every connect, so a reconnect can carry the conversation so far. `phase` is always the
 *   live phase. A function that throws or returns no text is reported as an `error` event
 *   (source `app`) and the built-in prompt is used for that connect.
 * @param {boolean} [opts.silenceCheckIns] Default true (CLI): after the other side stays quiet the
 *   model checks in, then says goodbye and ends the call. `false`: the caller owns silence and
 *   end of call; reply-owed probes still run. The farewell fallback still calls
 *   `onHangupRequested` when the model says goodbye: an app that owns end of call treats that
 *   as advice.
 * @param {string[]} [opts.silenceCheckInPhases] Phases where check-ins run. Default `['ivr', 'human']`.
 *   Hold never checks in. `['human']` keeps a quiet menu or a silent transfer from being ended.
 *   `[]` works like `silenceCheckIns: false`. Unknown names give a `config_warning` liveness event.
 * @param {number} [opts.phaseAskExchanges] Default 2. Still in ivr after this many back-and-forths,
 *   liveness asks the model (a `phase_ask` probe) whether it is talking with a person or a system;
 *   the model answers with `set_phase` (source `check`). Each ask doubles the wait for the next.
 *   An unanswered ask is not a session failure. 0 turns it off.
 * @param {boolean} [opts.logTranscripts] Default true (CLI): print each final transcript line and
 *   speaker name to the console. `false`: spoken words stay out of the console.
 * @param {Record<string, string>} [opts.promptFields] Non-blocked facts added to the built-in prompt.
 *   A hard-blocked key throws. Ignored when `systemInstruction` is set.
 * @param {string[]} [opts.askLiveKeys]
 * @param {Record<string, boolean>} [opts.fieldOverrides] `true` on a hard-blocked key throws.
 * @param {string[]} [opts.blockedKeys] When set, must include every `HARD_BLOCKED_FIELDS` entry.
 */
export function createGeminiSession({
  callRecord,
  apiKey,
  model,
  voice,
  language = DEFAULT_GEMINI_LANGUAGE,
  thinkingBudget = Number(process.env.GEMINI_THINKING_BUDGET ?? -1),
  thinkingLevel = process.env.GEMINI_THINKING_LEVEL || '',
  speakFirstDelayMs = GREET_KICK_MS,
  firstTurnBackstopMs = FIRST_TURN_BACKSTOP_MS,
  backstopQuietMs = BACKSTOP_QUIET_MS,
  now = () => Date.now(),
  speechRmsThreshold = LIVENESS_DEFAULTS.speechRmsThreshold,
  probeAfterMs,
  probeAckMs,
  probeMinGapMs,
  callerEndQuietMs,
  modelBusyWindowMs,
  theirSilenceMs,
  toolWaitNoteMs,
  stillThereMaxTries,
  holdSpeechGraceMs,
  holdCheckMinGapMs,
  pendingAudioMaxMs,
  maxFailuresInWindow,
  failureWindowMs,
  connectTimeoutMs,
  initialPhase,
  callerTurnOpenMs,
  backoffMs,
  jitter,
  faultInjection = null,
  goodbyeHangupDelayMs = HANGUP_PLAYBACK_PAD_MS,
  hangupAudioIdleMs = HANGUP_AUDIO_IDLE_MS,
  hangupPlaybackMaxMs = HANGUP_PLAYBACK_MAX_MS,
  hangupPostToolGraceMs,
  reconnectApologyMs = RECONNECT_APOLOGY_MS,
  goAwayTurnWaitMs = GOAWAY_TURN_WAIT_MS,
  goAwayTimeLeftMarginMs = GOAWAY_TIMELEFT_MARGIN_MS,
  testGoAwayAfterMs = 0,
  testGoAwayEveryMs = 0,
  deferMaxMs = DEFER_MAX_MS,
  onHangupRequested,
  onUpdate,
  onFinished,
  onEvent,
  bargeIn = true,
  silenceCheckIns = true,
  silenceCheckInPhases,
  phaseAskExchanges = 2,
  logTranscripts = true,
  extraTools = [],
  toolWording = {},
  onToolCall,
  stockMode: stockModeOpt,
  stockVad: stockVadOpt,
  systemInstruction,
  promptFields,
  askLiveKeys,
  fieldOverrides,
  blockedKeys,
  transport = null,
  createWebSocket = (url) => new WebSocket(url),
}) {
  if (promptFields != null || askLiveKeys != null || fieldOverrides != null || blockedKeys != null) {
    assertNoHardBlockedOverride({ promptFields, askLiveKeys, fieldOverrides, blockedKeys });
  }
  const allowedPromptContext =
    promptFields && typeof systemInstruction !== 'string' && typeof systemInstruction !== 'function'
      ? Object.entries(promptFields)
          .filter(([key, value]) => value != null && value !== '' && !isHardBlocked(key))
          .map(([key, value]) => `- ${normalizeFieldKey(key)}: ${value}`)
          .join('\n')
      : '';
  const sessionContext = [callRecord.context || '', allowedPromptContext].filter(Boolean).join('\n\n');
  const extraToolDeclarations = Array.isArray(extraTools) ? extraTools.filter((tool) => tool && tool.name) : [];
  const toolNames = new Set(BUILTIN_TOOL_NAMES);
  for (const tool of extraToolDeclarations) {
    if (toolNames.has(tool.name)) {
      throw new Error(`extra tool name collides with a built-in: ${tool.name}`);
    }
    toolNames.add(tool.name);
  }
  assertToolWording(toolWording);
  callRecord.events = callRecord.events || [];
  callRecord.errors = callRecord.errors || [];
  callRecord.transcript = callRecord.transcript || [];
  // Stock mode: option wins, else env. Off by default (nothing below changes when off).
  const stockMode = stockModeOpt === undefined ? stockModeFromEnv() : Boolean(stockModeOpt);
  const stockVad = stockMode ? (stockVadOpt && typeof stockVadOpt === 'object' ? stockVadOpt : stockVadFromEnv()) : {};
  if (stockMode) {
    callRecord.stockMode = true;
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'stock_mode',
      on: true,
      vad: buildRealtimeInputConfig({ stockMode, stockVad }).automaticActivityDetection,
    });
  }

  let twilioWs = null;
  let streamSid = null;
  let callSid = callRecord.callSid || null;
  // One outbound path. Twilio's attachTwilio installs a transport that writes
  // Media Stream JSON. createGeminiBridge passes the caller's callbacks.
  let customTransport = null;
  const transportHooks = {
    sendAudio: null,
    clear: null,
    mark: null,
    isOpen: null,
  };

  const installTransport = (t) => {
    if (!t || typeof t.sendAudio !== 'function') {
      throw new Error('transport.sendAudio(mulaw8kBase64) is required');
    }
    customTransport = t;
    transportHooks.sendAudio = t.sendAudio;
    transportHooks.clear = typeof t.clear === 'function' ? t.clear : null;
    transportHooks.mark = typeof t.mark === 'function' ? t.mark : null;
    transportHooks.isOpen = typeof t.isOpen === 'function' ? t.isOpen : null;
  };

  if (transport) installTransport(transport);

  const twilioSocketOpen = () => Boolean(twilioWs && twilioWs.readyState === WebSocket.OPEN);

  // Twilio socket open, or a callback transport after start() whose isOpen() is not false.
  // False when nothing is attached yet (same as !twilioWs for hangup gates).
  const transportSocketOpen = () => {
    if (twilioWs) return twilioSocketOpen();
    if (customTransport && streamSid) {
      return transportHooks.isOpen ? transportHooks.isOpen() !== false : true;
    }
    return false;
  };

  // Reconnect is allowed before the line attaches, and while the line is still up.
  const peerStillThere = () => {
    if (twilioWs) return twilioSocketOpen();
    if (customTransport && streamSid) return transportSocketOpen();
    return true;
  };

  const lineOpen = () => Boolean(streamSid) && transportSocketOpen() && Boolean(transportHooks.sendAudio);

  // Playhead: when the audio already sent to the line ends (now() clock). The line plays its queue in
  // order, so audio past now() is still queued and a clear drops it. Every send counts (AI, DTMF, app).
  let playheadEndMs = 0;
  const emitAudio = (payload) => {
    if (!payload || !lineOpen()) return;
    transportHooks.sendAudio(payload);
    playheadEndMs = Math.max(now(), playheadEndMs) + mulawB64Ms(payload);
  };

  const emitClear = () => {
    if (!streamSid || !transportSocketOpen() || !transportHooks.clear) return;
    transportHooks.clear();
  };

  const emitMark = (name) => {
    if (!streamSid || !transportSocketOpen() || !transportHooks.mark) return;
    transportHooks.mark(name);
  };
  let geminiReady = false;
  let closed = false;
  let hangupPending = false;
  let hangupIdleTimer = null;
  let hangupPadTimer = null;
  let hangupMaxTimer = null;
  let hangupMarkWaiting = null;
  let hangupMarkSeq = 0;
  let hangupFired = false;
  // end_call's tool response can start another spoken turn. Do not mark an empty queue before that turn.
  let hangupDeferMark = false;
  let hangupPostToolAudio = false;
  // Goodbye already queued, or the one post-tool goodbye turn has finished.
  // Later model audio is narration ("the call has been terminated") and is not sent.
  let hangupCloseAudioAfterTurn = false;
  let hangupAwaitingGoodbye = false;
  let hangupAudioClosed = false;
  let hangupGraceTimer = null;
  let geminiWs = null;
  let goAwayTimer = null;
  let testGoAwayTimer = null;
  let goAwayArmed = false;
  let goAwayDone = false;
  // Sockets we have finished with. Later turnComplete / transcripts on them must not duplicate a flushed turn.
  const retiredSockets = new WeakSet();
  let resumptionHandle = null;
  let reconnecting = false;
  let connectTimer = null;
  let reconnectTimer = null;
  let pendingMidSentence = false;
  let dropAiAudio = false;
  // Floor switches the app sets (setHearing / setSpeaking). The session stays up either way.
  let aiHears = true;
  let aiSpeaks = true;
  let faultDropAt = null;
  let faultSocket = null;

  // 100ms audio batching (5 x 20ms Twilio frames). Caller audio during a gap is kept up to pendingAudioMaxMs.
  const BATCH_FRAMES = 5;
  const FRAME_MS = 20;
  let pcmBatch = [];
  let pendingPcmFrames = [];
  let toolCallInFlight = false;
  // Tool calls the client will answer later. Kept until replyTool sends, or cancelled on a fresh session.
  const deferredById = new Map();
  const queuedReplies = new Map();
  let sessionGeneration = 0;
  // 'resume' keeps deferred ids. 'fresh' drops them. null while a session is ready.
  let reconnectPlan = null;
  const toolPendingNow = () => toolCallInFlight || deferredById.size > 0;
  let speakFirstTimer = null;
  let speakFirstTriggered = false;
  let backstopTimer = null;
  let backstopFired = false;
  let greetArmedAt = null;
  let greetCancelled = false;
  let speechActive = false;
  let speechStartedAt = null;
  let lastSpeechAt = null;
  // Last loud caller frame, kept past speech end: the backstop's quiet clock.
  let lastLoudAt = null;
  let activityOpen = false;
  let bargeDetectedAt = null;
  let bargeCleared = false;
  let bargeSpeechDur = 0;
  let bargeMarkWaiting = null;
  let bargeMarkSeq = 0;
  let activityOpenedAt = null;
  let lastInputTranscriptAt = null;
  // Caller turns (our VAD) with no input transcript since the last one. TRANSCRIPT_GAP_TURNS in a row
  // logs one transcript_gap event with the audio path counters, to find why transcription stops.
  let turnsWithoutTranscript = 0;
  let transcriptGapLogged = false;
  let transcriptGapReconnected = false;
  let unheardNoteAtTurn = null;
  let transcriptMark = null;
  let vadResyncedForBurst = false;
  const bargeLeadIn = [];
  let sawAnyTurnActivity = false;
  let lastBotAudioAtMs = null;
  let aiTurnInProgress = false;
  let modelAudioThisTurn = false;
  let livenessTimer = null;
  let lastCallerInputAtMs = null;
  let explicitCallerEndAtMs = null;
  let turnLatencyRecorded = false;
  const turnLatencyGaps = [];
  const defined = (key, value) => (value != null ? { [key]: value } : {});
  const live = createLiveness({
    speechRmsThreshold,
    ...defined('probeAfterMs', probeAfterMs),
    ...defined('probeAckMs', probeAckMs),
    ...defined('probeMinGapMs', probeMinGapMs),
    ...defined('callerEndQuietMs', callerEndQuietMs),
    ...defined('modelBusyWindowMs', modelBusyWindowMs),
    ...defined('theirSilenceMs', theirSilenceMs),
    ...defined('toolWaitNoteMs', toolWaitNoteMs),
    ...defined('stillThereMaxTries', stillThereMaxTries),
    ...defined('holdSpeechGraceMs', holdSpeechGraceMs),
    ...defined('holdCheckMinGapMs', holdCheckMinGapMs),
    ...defined('pendingAudioMaxMs', pendingAudioMaxMs),
    ...defined('maxFailuresInWindow', maxFailuresInWindow),
    ...defined('failureWindowMs', failureWindowMs),
    ...defined('connectTimeoutMs', connectTimeoutMs),
    ...defined('initialPhase', initialPhase),
    ...defined('callerTurnOpenMs', callerTurnOpenMs),
    ...defined('backoffMs', backoffMs),
    ...defined('jitter', jitter),
    silenceCheckIns: silenceCheckIns !== false,
    ...defined('silenceCheckInPhases', silenceCheckInPhases),
    phaseAskExchanges,
  });
  const maxPendingFrames = Math.max(1, Math.ceil(live.config.pendingAudioMaxMs / FRAME_MS));
  callRecord.phase = live.phase();

  // Track streaming transcript buffers per turn
  let currentSpeaker = null;
  let currentText = '';
  let currentTurnMuted = false;
  let currentTurnFloorMuted = false;
  let currentOtherSpeakerName = null;
  // AI line states: speaking (generated or queued, no row) -> heard (its audio played: row written)
  // or cut (a clear came first: row of the played part, cutOff; nothing played, no row). A row is never
  // edited once written. Open line's audio on the line ({start, end}) and its start time (row time):
  let currentAiSegs = [];
  let currentAiTime = null;
  // Ended AI lines whose audio is still queued, in order: { text, segs, time }. Caller rows never wait.
  let pendingAi = [];
  let heardTimer = null;
  // AI line number: every AI transcript event (partials, final, empty final) carries `line`, so the app
  // keeps one live row per line even when two lines are speaking at once. New number per new line.
  let aiLineSeq = 0;
  let currentAiLine = null;
  const openAiLine = () => (currentAiLine ??= ++aiLineSeq);

  const stats = (callRecord.stats = callRecord.stats || {
    mediaFramesIn: 0,
    audioBatchesSent: 0,
    serverContentCount: 0,
    inputTranscriptionCount: 0,
    modelAudioFrames: 0,
    turnCompleteCount: 0,
    lastMediaAt: null,
    lastAudioSentAt: null,
    lastServerContentAt: null,
    lastInputTranscriptionAt: null,
    turnLatency: { count: 0, p50: null, p95: null },
  });
  if (stats.modelAudioFrames == null) stats.modelAudioFrames = 0;
  if (stats.turnCompleteCount == null) stats.turnCompleteCount = 0;

  const notifyUpdate = () => {
    if (onUpdate) {
      try {
        onUpdate(callRecord);
      } catch {}
    }
  };

  const emitEvent = (event) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(event);
    } catch {}
  };

  let lastCounterEmitAt = 0;
  const emitCounters = ({ force = false } = {}) => {
    const at = now();
    if (!force && lastCounterEmitAt !== 0 && at - lastCounterEmitAt < COUNTER_EMIT_MS) return;
    lastCounterEmitAt = at;
    emitEvent({
      type: 'counters',
      audioBatchesSent: stats.audioBatchesSent,
      inputTranscriptions: stats.inputTranscriptionCount,
      modelAudioFrames: stats.modelAudioFrames,
      turnComplete: stats.turnCompleteCount,
    });
  };

  let lastStateSig = '';
  const emitState = () => {
    const snapshot = {
      type: 'state',
      phase: callRecord.phase || live.phase(),
      geminiReady,
      reconnecting,
      ...(stockMode ? { stockMode: true } : {}),
    };
    const sig = `${snapshot.phase}|${snapshot.geminiReady}|${snapshot.reconnecting}`;
    if (sig === lastStateSig) return;
    lastStateSig = sig;
    emitEvent(snapshot);
  };

  const flushTurn = () => {
    const flushed = currentSpeaker;
    if (currentSpeaker && currentText.trim()) {
      const now = new Date().toISOString();
      const text = currentText.trim();
      const nonSpeechType = currentSpeaker === 'them' ? classifyNonSpeech(text) : null;
      if (nonSpeechType === 'silence') {
        // Ignore pure silence/noise/punctuation-only turns so they don't appear as hold music
      } else if (nonSpeechType === 'music') {
        const last = callRecord.transcript[callRecord.transcript.length - 1];
        if (last && last.type === 'hold_music') {
          last.endedAt = now;
          last.count = (last.count || 1) + 1;
        } else {
          callRecord.transcript.push({
            time: now,
            startedAt: now,
            endedAt: now,
            speaker: 'system',
            type: 'hold_music',
            text: '(Hold music)',
            count: 1,
          });
          emitEvent({ type: 'transcript', speaker: 'system', text: '(Hold music)', partial: false });
          if (logTranscripts) console.log('[THEM] (Hold music)');
        }
        // Hold music means hold: the engine sets the phase itself, so its hold rules apply
        // even if the model forgets set_phase. The model sets human when a person speaks.
        if (live.requestPhase('hold', 'engine').changed) {
          callRecord.phase = live.phase();
          drainLiveness();
          emitState();
        }
        notifyUpdate();
      } else if (currentSpeaker === 'ai' && isBracketOnlyText(text)) {
        // Stage directions such as [On hold] are not speech and not resume context.
      } else if (currentSpeaker === 'ai' && currentTurnMuted) {
        // Muted from its first words (e.g. "{pause} Yes, this is Alex"): the other side heard
        // none of it, so it must not count as said. Length only, never the words.
        if (currentTurnFloorMuted) {
          // Muted by the app: the app's hand-back note tells the model, not the unheard-turn note.
          callRecord.events.push({ time: now, type: 'muted_turn_dropped', chars: text.length });
        } else {
          callRecord.events.push({ time: now, type: 'stage_direction_dropped', chars: text.length });
          live.noteUnheardTurn();
        }
      } else if (currentSpeaker === 'ai') {
        pendingAi.push({ text, segs: currentAiSegs, time: currentAiTime || now, line: openAiLine() });
        drainHeard();
      } else {
        writeRow({ time: now, speaker: currentSpeaker, ...(currentOtherSpeakerName ? { speakerName: currentOtherSpeakerName } : {}), text });
      }
    }
    currentSpeaker = null;
    currentText = '';
    currentTurnMuted = false;
    currentTurnFloorMuted = false;
    currentAiLine = null;
    // A caller row is no AI line boundary: audio that came before the AI's first words stays with its line.
    if (flushed !== 'them') currentAiSegs = [];
    currentAiTime = null;
    aiTurnInProgress = false;
  };

  // The record row and its final event. AI rows go in by start time: a caller row may already be in.
  const writeRow = (entry, { talkedOver = false, line = null } = {}) => {
    const rows = callRecord.transcript;
    let i = rows.length;
    while (i > 0 && rows[i - 1].time > entry.time) i--;
    rows.splice(i, 0, entry);
    // startedAt (AI): when the line's audio began. The final comes when it was heard, so the app keeps
    // the row at its start, before caller rows that came during playback.
    emitEvent({ type: 'transcript', speaker: entry.speaker, text: entry.text, partial: false, ...(entry.cutOff ? { cutOff: true } : {}), ...(entry.speaker === 'ai' ? { startedAt: entry.time, ...(line != null ? { line } : {}) } : {}) });
    // Liveness owns hidden notes: it decides when a phase ask may go out (2026-12-03 20:31 call).
    live.onTranscriptTurn(entry.speaker, entry.text);
    const label = entry.speaker === 'ai' ? 'AI' : entry.speakerName ? `THEM (${entry.speakerName})` : 'THEM';
    if (logTranscripts) console.log(`[${label}]${entry.cutOff ? ' (cut off)' : ''} ${entry.text}`);
    notifyUpdate();
    // Heard goodbye: the hangup mark then covers an empty queue, so it fires after the pad. A cut
    // goodbye was talked over: the caller wants more, so no hangup.
    if (entry.speaker === 'ai' && !entry.cutOff && !talkedOver && !hangupPending && isFarewellText(entry.text)) {
      scheduleHangup({ reason: 'ai_goodbye', summary: callRecord.summary || '', source: 'farewell_fallback' });
    }
  };

  // Heard = the line's audio end (playhead clock) has passed. A timer, not Twilio marks: one clock with
  // splitPlayed, and it works on every transport (local room has no marks). No audio sent: heard at once.
  const lineEnd = (line) => (line.segs.length ? line.segs[line.segs.length - 1].end : 0);
  function drainHeard() {
    if (heardTimer) clearTimeout(heardTimer);
    heardTimer = null;
    while (pendingAi.length && lineEnd(pendingAi[0]) <= now()) {
      const { text, time, talkedOver, line } = pendingAi.shift();
      writeRow({ time, speaker: 'ai', text }, { talkedOver, line });
    }
    if (pendingAi.length) heardTimer = armTimer(drainHeard, Math.max(1, Math.ceil(lineEnd(pendingAi[0]) - now())));
  }

  // Words whose audio went out before a clear. Gemini sends audio faster than real time and its words
  // do not line up with chunks, so the kept share of the text = the played share of the turn's audio,
  // rounded out to the end of the word being spoken. segs: [{start, end}] of the turn's AI audio on the line.
  const splitPlayed = (text, segs, at) => {
    const sentMs = segs.reduce((sum, g) => sum + (g.end - g.start), 0);
    const playedMs = segs.reduce((sum, g) => sum + Math.max(0, Math.min(g.end, at) - g.start), 0);
    // No audio, or queued behind earlier audio and not started: nothing heard (no first-word round-out).
    if (playedMs <= 0) return { kept: '', dropped: text, playedMs: 0 };
    if (playedMs >= sentMs) return { kept: text, dropped: '', playedMs };
    const n = Math.round((text.length * playedMs) / sentMs);
    const space = text.slice(n).search(/\s/);
    const cut = space < 0 ? text.length : n + space;
    if (cut >= text.trimEnd().length) return { kept: text, dropped: '', playedMs };
    return { kept: text.slice(0, cut), dropped: text.slice(cut), playedMs };
  };

  // A clear drops queued audio: every AI line still speaking (pending, then the open one) is cut now.
  // Played part: row with cutOff. Nothing played: no row; an empty final drops the live partial.
  // Lengths only in events, never the words.
  const trimUnplayedAi = () => {
    const at = now();
    const time = new Date().toISOString();
    const droppedMs = Math.max(0, Math.round(playheadEndMs - at));
    playheadEndMs = 0;
    const lines = pendingAi.splice(0);
    if (currentSpeaker === 'ai' && !currentTurnMuted && currentText.trim()) {
      // Later words of this turn start a new line from the new playhead.
      lines.push({ text: currentText.trim(), segs: currentAiSegs, time: currentAiTime || time, line: openAiLine() });
      currentText = '';
      currentAiSegs = [];
      currentAiTime = null;
      currentAiLine = null;
    }
    for (const line of lines) {
      const { kept, dropped, playedMs } = splitPlayed(line.text, line.segs, at);
      const keptText = kept.trim();
      if (!keptText) {
        callRecord.events.push({ time, type: 'ai_turn_unplayed', chars: dropped.trim().length });
        emitEvent({ type: 'transcript', speaker: 'ai', text: '', partial: false, line: line.line });
        notifyUpdate();
        continue;
      }
      if (dropped) callRecord.events.push({ time, type: 'ai_turn_cut', playedMs: Math.round(playedMs), droppedMs, keptChars: keptText.length, droppedChars: dropped.length });
      writeRow({ time: line.time, speaker: 'ai', text: keptText, ...(dropped ? { cutOff: true } : {}) }, { line: line.line });
    }
    drainHeard();
  };

  const noteCallerInput = (atMs) => {
    if (turnLatencyRecorded) {
      explicitCallerEndAtMs = null;
      turnLatencyRecorded = false;
    }
    lastCallerInputAtMs = atMs;
  };

  const noteActivityEnd = (atMs) => {
    explicitCallerEndAtMs = atMs;
    if (turnLatencyRecorded) turnLatencyRecorded = false;
  };

  const latencyPercentile = (sorted, p) => {
    const rank = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
  };

  const recordTurnLatency = (callerEndMs, botFirstMs) => {
    if (turnLatencyRecorded || callerEndMs == null) return;
    const gapMs = botFirstMs - callerEndMs;
    turnLatencyGaps.push(gapMs);
    const sorted = [...turnLatencyGaps].sort((a, b) => a - b);
    stats.turnLatency = {
      count: sorted.length,
      p50: latencyPercentile(sorted, 50),
      p95: latencyPercentile(sorted, 95),
    };
    callRecord.events.push({
      time: new Date(botFirstMs).toISOString(),
      type: 'turn_latency',
      callerEndAt: new Date(callerEndMs).toISOString(),
      botFirstAudioAt: new Date(botFirstMs).toISOString(),
      gapMs,
    });
    notifyUpdate();
    turnLatencyRecorded = true;
    explicitCallerEndAtMs = null;
    lastCallerInputAtMs = null;
  };

  const callerActivityEnded = (sc) => {
    if (!sc || typeof sc !== 'object') return false;
    if (sc.activityEnd || sc.activity_end) return true;
    if (sc.inputTranscription?.finished === true) return true;
    const vad = sc.voiceActivityDetection || sc.vad;
    if (!vad || typeof vad !== 'object') return false;
    return Boolean(vad.activityEnd || vad.event === 'END' || vad.event === 'END_OF_SPEECH');
  };

  const appendTranscript = (speaker, delta, { muted = false } = {}) => {
    if (!delta) return;
    if (currentSpeaker && currentSpeaker !== speaker) {
      flushTurn();
    }
    currentSpeaker = speaker;
    currentText += delta;
    if (muted) currentTurnMuted = true;
    // A muted AI turn (starts with [..], (..), {..} or <..>) is never heard and never finalized:
    // showing its partial text would flash "<no speech>" on screen and then remove it.
    if (speaker === 'ai' && (currentTurnMuted || !currentText.trim())) return;
    emitEvent({ type: 'transcript', speaker, text: delta, partial: true, ...(speaker === 'ai' ? { line: openAiLine() } : {}) });
  };

  const wsUrl = `${GEMINI_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`;

  const sendToTwilio = (obj) => {
    if (twilioWs && twilioWs.readyState === WebSocket.OPEN) {
      twilioWs.send(JSON.stringify(obj));
    }
  };

  const sendOnWs = (targetWs, obj) => {
    if (targetWs && targetWs.readyState === WebSocket.OPEN) {
      targetWs.send(JSON.stringify(obj));
      return true;
    }
    return false;
  };

  const sendToGemini = (obj) => sendOnWs(geminiWs, obj);

  const silentToolResult = (fn, response) => ({
    id: fn.id,
    name: fn.name,
    response,
    scheduling: 'SILENT',
  });

  // Engine-originated note. Stock mode: never sent; logs `would_send` with the kind only.
  const sendHiddenTurn = (text, kind = 'engine') => {
    if (closed || !geminiReady) return;
    if (stockMode) {
      callRecord.events.push({ time: new Date().toISOString(), type: 'would_send', kind });
      return;
    }
    sendNoteNow(text);
  };

  const sendNoteNow = (text) => {
    // Deaf or mute: the app holds the line. No engine note (probe, check-in, reply-now,
    // mid-sentence wake, greet, sorry) goes out; the app's hand-back note follows the switch back.
    if (!aiHears || !aiSpeaks) {
      callRecord.events.push({ time: new Date().toISOString(), type: 'hidden_note_held' });
      return;
    }
    sendToGemini({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      },
    });
  };

  /**
   * The embedding app's own prompt, or '' to use the built-in one. This runs inside the
   * socket open handler, so a prompt function that throws or returns nothing must not
   * become an uncaught exception: the error is reported and the built-in prompt is used.
   */
  const customSystemInstruction = (info) => {
    if (typeof systemInstruction !== 'function') {
      return typeof systemInstruction === 'string' && systemInstruction ? withEngineRules(systemInstruction) : '';
    }
    let text = '';
    try {
      text = systemInstruction(info);
    } catch {
      text = '';
    }
    if (typeof text === 'string' && text) return withEngineRules(text);
    const message = 'systemInstruction() failed or returned no text; using the built-in prompt';
    console.error(`[CALL ${callRecord.callId}] ${message}`);
    callRecord.errors.push({ time: new Date().toISOString(), source: 'app', message });
    emitEvent({ type: 'error', source: 'app', message, code: null });
    return '';
  };

  /**
   * App note to the model, not caller speech. False when the session cannot take it now.
   * The text goes into the model's context: the app must never put a hard-blocked field,
   * a blind DTMF value or a local TTS value in it. It is sent at once, even mid-turn or
   * with a tool call open, because app notes are time-critical; it can cut the model off.
   */
  const sendAppHiddenTurn = (text) => {
    if (closed || !geminiReady || typeof text !== 'string' || !text) return false;
    // False while deaf or mute, so the app keeps the note until it hands the line back.
    if (!aiHears || !aiSpeaks) return false;
    // App notes go out in stock mode too: only engine notes are switched off.
    sendNoteNow(text);
    // An app note hands the model the turn: if it stays silent to a person, the reply probe follows.
    live.noteAppTurn();
    return true;
  };

  const applyFloorSwitch = () => {
    live.setPaused(!aiHears || !aiSpeaks);
    callRecord.events.push({ time: new Date().toISOString(), type: 'floor_switch', hears: aiHears, speaks: aiSpeaks });
    drainLiveness();
    notifyUpdate();
    emitEvent({ type: 'floor', hears: aiHears, speaks: aiSpeaks });
  };

  /**
   * The app's hearing switch. Off: caller audio is dropped before Gemini, the VAD and every
   * buffer; an open activity is closed; late input transcripts are dropped; liveness pauses
   * (no check-ins, probes or notes). The session, go-away and resumption stay up.
   * True when the switch changed.
   */
  const setHearing = (on) => {
    const next = Boolean(on);
    if (next === aiHears) return false;
    aiHears = next;
    if (!aiHears) {
      pcmBatch.length = 0;
      pendingPcmFrames.length = 0;
      resetVad('deaf');
      cancelGreet();
      // Stock mode has no activityEnd to close a turn: audioStreamEnd flushes Gemini's cached audio.
      if (stockMode && geminiReady) sendToGemini({ realtimeInput: { audioStreamEnd: true } });
    } else {
      resetVad('hearing');
    }
    applyFloorSwitch();
    return true;
  };

  /**
   * The app's speaking switch. Off: queued AI audio is cleared, later model audio and
   * send_dtmf never reach the line, and AI turns are not finalized into the transcript.
   * Liveness pauses. The session stays up. True when the switch changed.
   */
  const setSpeaking = (on) => {
    const next = Boolean(on);
    if (next === aiSpeaks) return false;
    aiSpeaks = next;
    if (!aiSpeaks) {
      sendTwilioClear();
      cancelGreet();
    }
    applyFloorSwitch();
    return true;
  };

  /** The app sets the phase (ivr, hold, human) from what it knows. False for an unknown name. */
  const setPhase = (name) => {
    const result = live.requestPhase(name, 'app');
    callRecord.phase = live.phase();
    if (result.changed) {
      drainLiveness();
      emitState();
    }
    return result.ok;
  };

  const publishLivenessStats = () => {
    Object.assign(stats, live.stats());
  };

  const drainLiveness = () => {
    const evs = live.takeEvents();
    const acts = live.takeActions();
    if (evs.length) {
      callRecord.events.push(...evs);
      notifyUpdate();
    }
    publishLivenessStats();
    for (const act of acts) {
      // Stock mode: liveness never acts (its tick does not run). Safety net: log the kind, send nothing.
      if (stockMode) {
        callRecord.events.push({ time: new Date().toISOString(), type: 'would_send', kind: act.kind || act.type });
        continue;
      }
      if (act.type === 'probe' || act.type === 'check_in' || act.type === 'end_politely') {
        const label = act.type === 'probe' ? `probe ${act.kind}` : act.type;
        console.log(`[CALL ${callRecord.callId}] ${label}`);
        sendHiddenTurn(act.text, act.kind || act.type);
      } else if (act.type === 'probe_timeout') {
        recoverFreshFromProbe(act.decision);
      }
    }
  };

  const clearConnectTimer = () => {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = null;
  };

  const armConnectTimeout = (ws) => {
    clearConnectTimer();
    const ms = live.config.connectTimeoutMs;
    if (!ms || ms <= 0) return;
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (closed) return;
      if (ws !== geminiWs) return;
      if (geminiReady && geminiWs === ws) return;
      ws._localClose = true;
      if (geminiWs === ws) geminiWs = null;
      retiredSockets.add(ws);
      try {
        ws.close(1000, 'connect_timeout');
      } catch {}
      beginReconnect('fresh', live.noteFailure('connect_timeout'));
    }, ms);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();
  };

  // decision comes from the liveness failure window. goAway does not come through here.
  const beginReconnect = (mode, decision) => {
    if (closed || !decision) return;
    const reconnectMode = mode === 'resume' ? 'resume' : 'fresh';
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'reconnect',
      cause: decision.cause,
      mode: decision.action === 'hangup' ? 'none' : reconnectMode,
      failuresInWindow: decision.failuresInWindow,
      backoffMs: decision.backoffMs,
    });
    notifyUpdate();
    if (decision.action === 'hangup') {
      reconnecting = false;
      if (transportSocketOpen()) hangupNow('gemini_unrecoverable');
      cleanup();
      return;
    }
    const start = () => {
      reconnectTimer = null;
      if (closed || hangupPending) return;
      reconnecting = true;
      geminiReady = false;
      if (reconnectMode === 'fresh') resumptionHandle = null;
      connectGemini({ mode: reconnectMode });
    };
    if (decision.backoffMs > 0) {
      reconnecting = true;
      geminiReady = false;
      live.setRuntime({ geminiReady: false, reconnecting: true, hangupPending, toolPending: toolPendingNow() });
      reconnectTimer = setTimeout(start, decision.backoffMs);
      if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
      return;
    }
    start();
  };

  // Probe timeout means the open socket is not answering. Close it ourselves
  // (1000) and open a fresh one. The close handler must not count that close.
  const recoverFreshFromProbe = (decision) => {
    const cutOff = modelAudioThisTurn;
    flushTurn();
    modelAudioThisTurn = false;
    dropAiAudio = false;
    if (closed) return;
    const hangingUp = hangupPending;
    console.warn(
      hangingUp
        ? `[CALL ${callRecord.callId}] Probe timed out — buffered farewell, hanging up`
        : `[CALL ${callRecord.callId}] Probe timed out — opening fresh session...`
    );
    const zombieWs = geminiWs;
    geminiWs = null;
    if (zombieWs) {
      zombieWs._localClose = true;
      retiredSockets.add(zombieWs);
      try {
        zombieWs.close(1000, 'probe_timeout');
      } catch {}
    }
    if (hangingUp) {
      if (!transportSocketOpen()) cleanup();
      return;
    }
    pendingMidSentence = cutOff;
    resumptionHandle = null;
    geminiReady = false;
    live.setRuntime({ geminiReady: false, reconnecting: true, hangupPending, toolPending: false });
    beginReconnect('fresh', decision);
  };

  const sendPcmBatch = (frames) => {
    if (!frames.length) return;
    const combined = Buffer.concat(frames);
    stats.audioBatchesSent++;
    stats.lastAudioSentAt = new Date().toISOString();
    emitCounters();
    sendToGemini({
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: combined.toString('base64'),
        },
      },
    });
  };

  const flushPendingAudio = () => {
    if (!geminiReady || toolCallInFlight || pendingPcmFrames.length === 0) return;
    while (pendingPcmFrames.length >= BATCH_FRAMES) {
      sendPcmBatch(pendingPcmFrames.splice(0, BATCH_FRAMES));
    }
    if (pendingPcmFrames.length > 0) {
      sendPcmBatch(pendingPcmFrames.splice(0, pendingPcmFrames.length));
    }
  };

  const cancelSpeakFirst = () => {
    if (speakFirstTimer) {
      clearTimeout(speakFirstTimer);
      speakFirstTimer = null;
    }
  };

  const maybeScheduleSpeakFirst = () => {
    if (stockMode) return; // Gemini drives: no greet kick.
    if (closed || speakFirstTriggered || greetCancelled || speakFirstTimer || callRecord.transcript.length > 0) {
      return;
    }
    if (!geminiReady || !streamSid) return;
    if (speakFirstDelayMs <= 0) maybeFireGreet();
    else speakFirstTimer = armTimer(() => { speakFirstTimer = null; maybeFireGreet(); }, speakFirstDelayMs);
  };

  const maybeFireGreet = () => {
    if (stockMode || greetArmedAt == null || greetCancelled || speakFirstTriggered || closed || !geminiReady || !streamSid) return;
    if (callRecord.transcript.length > 0) return;
    if (now() - greetArmedAt < speakFirstDelayMs) return;
    speakFirstTriggered = true;
    cancelSpeakFirst();
    sendHiddenTurn(GREET_KICK_TEXT, 'greet');
  };
  const cancelBackstop = () => {
    if (backstopTimer) { clearTimeout(backstopTimer); backstopTimer = null; }
  };
  // First-turn backstop. Caller sound cancels the greet kick, and then nothing caps the wait for the
  // model's first line. Once caller sound (or a transcript) has cancelled the greet, prompt the model
  // once at firstTurnBackstopMs after start, after a short quiet gap, if it has not spoken yet.
  const backstopBlocked = () =>
    stockMode || firstTurnBackstopMs <= 0 || backstopFired || speakFirstTriggered || closed || !geminiReady || !streamSid ||
    toolPendingNow() ||
    greetArmedAt == null || lastBotAudioAtMs != null || aiTurnInProgress ||
    !(greetCancelled || callRecord.transcript.length > 0);
  const maybeFireBackstop = () => {
    if (backstopBlocked()) return;
    const t = now();
    const waited = t - greetArmedAt;
    if (waited < firstTurnBackstopMs) { maybeArmBackstop(firstTurnBackstopMs - waited); return; }
    if (lastLoudAt != null && t - lastLoudAt < backstopQuietMs) {
      maybeArmBackstop(Math.max(50, backstopQuietMs - (t - lastLoudAt)));
      return;
    }
    if (!aiHears || !aiSpeaks) return;
    backstopFired = true;
    speakFirstTriggered = true;
    cancelSpeakFirst();
    cancelBackstop();
    callRecord.events.push({ time: new Date(t).toISOString(), type: 'first_turn_backstop', waitedMs: waited });
    sendHiddenTurn(FIRST_TURN_KICK_TEXT, 'first_turn_backstop');
  };
  const maybeArmBackstop = (ms) => {
    if (stockMode || backstopTimer || firstTurnBackstopMs <= 0 || backstopFired || closed) return;
    const delay = ms ?? (greetArmedAt == null ? firstTurnBackstopMs : Math.max(0, firstTurnBackstopMs - (now() - greetArmedAt)));
    backstopTimer = armTimer(() => { backstopTimer = null; maybeFireBackstop(); }, delay);
  };

  const armTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  };

  const clearHangupGrace = () => {
    if (hangupGraceTimer) clearTimeout(hangupGraceTimer);
    hangupGraceTimer = null;
  };

  const clearHangupWait = () => {
    if (hangupIdleTimer) clearTimeout(hangupIdleTimer);
    if (hangupPadTimer) clearTimeout(hangupPadTimer);
    if (hangupMaxTimer) clearTimeout(hangupMaxTimer);
    hangupIdleTimer = null;
    hangupPadTimer = null;
    hangupMaxTimer = null;
    hangupMarkWaiting = null;
    clearHangupGrace();
  };

  const fireHangup = () => {
    if (hangupFired || closed) return;
    hangupFired = true;
    hangupDeferMark = false;
    hangupPostToolAudio = false;
    clearHangupWait();
    if (onHangupRequested) onHangupRequested(callSid);
  };

  const cancelHangup = (cancelReason) => {
    if (!hangupPending || hangupFired) return;
    clearHangupWait();
    hangupPending = false;
    hangupDeferMark = false;
    hangupPostToolAudio = false;
    hangupAudioClosed = false;
    hangupCloseAudioAfterTurn = false;
    hangupAwaitingGoodbye = false;
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'hangup_cancelled',
      reason: cancelReason,
    });
    notifyUpdate();
    sendHiddenTurn('The call continues. The caller just spoke. Answer them now. Do not end the call.', 'hangup_cancelled');
  };

  // Twilio echoes a mark after every media frame queued before it has played.
  // https://www.twilio.com/docs/voice/twiml/stream#message-mark-to-twilio
  const armPlaybackMark = () => {
    hangupIdleTimer = null;
    if (!hangupPending || hangupFired || closed) return;
    if (!streamSid || !transportSocketOpen() || !transportHooks.mark) {
      if (goodbyeHangupDelayMs <= 0) fireHangup();
      else hangupPadTimer = armTimer(fireHangup, goodbyeHangupDelayMs);
      return;
    }
    hangupMarkSeq += 1;
    const name = `pz-hangup-${hangupMarkSeq}`;
    hangupMarkWaiting = name;
    emitMark(name);
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'hangup_wait_playback',
      mark: name,
    });
    notifyUpdate();
  };

  // A clear drops queued audio. Twilio still echoes the mark that was waiting on it, which would hang up early.
  const invalidatePlaybackMarks = () => {
    if (hangupIdleTimer) clearTimeout(hangupIdleTimer);
    if (hangupPadTimer) clearTimeout(hangupPadTimer);
    hangupIdleTimer = null;
    hangupPadTimer = null;
    hangupMarkWaiting = null;
  };

  // Playback clear: interrupted (barge-in), send_dtmf, and a bracket-only turn.
  // Caller media alone does not clear. Hangup waits for the goodbye to play.
  const sendTwilioClear = () => {
    if (!streamSid) return;
    trimUnplayedAi();
    invalidatePlaybackMarks();
    emitClear();
  };

  const schedulePlaybackMark = () => {
    if (!hangupPending || hangupFired || closed) return;
    if (hangupIdleTimer) clearTimeout(hangupIdleTimer);
    if (hangupPadTimer) {
      clearTimeout(hangupPadTimer);
      hangupPadTimer = null;
    }
    hangupMarkWaiting = null;
    // Post-tool goodbye has not finished. Audio here only records that it started.
    if (hangupDeferMark) return;
    if (hangupAudioIdleMs <= 0) {
      armPlaybackMark();
    } else {
      hangupIdleTimer = armTimer(armPlaybackMark, hangupAudioIdleMs);
    }
  };

  // No post-tool audio yet. Wait about one normal turn (above p95), then mark the goodbye already queued.
  const postToolGraceMs = () => {
    if (Number.isFinite(hangupPostToolGraceMs)) return hangupPostToolGraceMs;
    return reconnectApologyThresholdMs(reconnectApologyMs, stats.turnLatency?.p95);
  };

  const armHangupGrace = () => {
    if (!hangupPending || hangupFired || closed || !hangupDeferMark || hangupPostToolAudio) return;
    if (hangupGraceTimer) return;
    const release = () => {
      hangupGraceTimer = null;
      if (!hangupPending || hangupFired || closed || !hangupDeferMark || hangupPostToolAudio) return;
      hangupDeferMark = false;
      schedulePlaybackMark();
    };
    const ms = postToolGraceMs();
    if (ms <= 0) release();
    else hangupGraceTimer = armTimer(release, ms);
  };

  const releaseHangupMarkHold = () => {
    if (!hangupDeferMark || !hangupPostToolAudio || hangupFired || closed) return;
    clearHangupGrace();
    hangupDeferMark = false;
    schedulePlaybackMark();
  };

  let outboundRms = 0;
  let outboundRmsAt = 0;
  // Local line audio (blind DTMF / TTS) plus the echo tail. Caller frames in this window are not a turn.
  let lineAudioUntilMs = 0;

  const lineAudible = (at) => lineAudioUntilMs > at;

  const botIsAudible = (at) => {
    if (modelAudioThisTurn || lineAudible(at)) return true;
    if (lastBotAudioAtMs == null) return false;
    return at - lastBotAudioAtMs < ECHO_TAIL_MS;
  };

  const speechThreshold = (at) => {
    if (!botIsAudible(at) || outboundRms <= 0) return speechRmsThreshold;
    if (lineAudible(at)) return Math.max(speechRmsThreshold, outboundRms * ECHO_COUPLING);
    const level = modelAudioThisTurn
      ? outboundRms
      : Math.max(0, at - outboundRmsAt) >= ECHO_TAIL_MS
        ? 0
        : outboundRms * (1 - Math.max(0, at - outboundRmsAt) / ECHO_TAIL_MS);
    return Math.max(speechRmsThreshold, level * ECHO_COUPLING);
  };

  const logVad = (type, extra = {}) => {
    callRecord.events.push({
      time: new Date(now()).toISOString(),
      type,
      speech: speechActive,
      activity: activityOpen,
      barge: bargeDetectedAt != null,
      ...extra,
    });
    notifyUpdate();
  };

  const sendActivity = (kind, reason) => {
    if (stockMode) return; // Gemini's own activity detection: the engine never sends activity signals.
    sendToGemini({ realtimeInput: { [kind]: {} } });
    if (kind === 'activityStart') {
      activityOpen = true;
      activityOpenedAt = now();
      logVad('activity_start', { reason });
    } else if (kind === 'activityEnd') {
      activityOpen = false;
      activityOpenedAt = null;
      logVad('activity_end', { reason });
    }
  };

  const closeActivity = (reason) => {
    if (!activityOpen) return;
    sendActivity('activityEnd', reason);
  };

  const openActivity = (reason) => {
    if (activityOpen) closeActivity('before_' + reason);
    sendActivity('activityStart', reason);
    const copy = bargeLeadIn.splice(0, bargeLeadIn.length);
    while (copy.length) sendPcmBatch(copy.splice(0, BATCH_FRAMES));
  };

  const clearBargeFlags = () => {
    bargeDetectedAt = null;
    bargeCleared = false;
    bargeMarkWaiting = null;
    bargeSpeechDur = 0;
  };

  // Drop a stuck barge or an open turn. Every start already sent gets one end.
  const resetVad = (reason) => {
    const dirty = activityOpen || speechActive || bargeDetectedAt != null;
    closeActivity(reason);
    speechActive = false;
    speechStartedAt = null;
    lastSpeechAt = null;
    clearBargeFlags();
    bargeLeadIn.length = 0;
    vadResyncedForBurst = false;
    if (dirty) logVad('vad_reset', { reason });
  };

  const cancelGreet = () => {
    greetCancelled = true;
    cancelSpeakFirst();
  };

  const commitBargeClear = (reason) => {
    if (!bargeDetectedAt || bargeCleared || closed) return;
    bargeCleared = true;
    bargeMarkWaiting = null;
    sendTwilioClear();
    if (!activityOpen) openActivity('barge_' + reason);
    logVad('barge_clear', { reason });
    if (!speechActive) {
      closeActivity('barge_' + reason);
      if (bargeSpeechDur < BARGE_MIN_CONTENT_MS) sendHiddenTurn(SORRY_GO_AHEAD_TEXT, 'sorry_go_ahead');
      clearBargeFlags();
    }
  };

  const flushOverlap = () => {
    const durMs = bargeLeadIn.length * 20;
    if (activityOpen || durMs < OVERLAP_MIN_MS) {
      if (!activityOpen) bargeLeadIn.length = 0;
      return;
    }
    openActivity('after_bot_turn');
    closeActivity('after_bot_turn');
  };

  const maybeBargeGrace = (at) => {
    if (!bargeDetectedAt || bargeCleared) return;
    if (at - bargeDetectedAt >= BARGE_IN_MAX_GRACE_MS) commitBargeClear('cap');
  };

  const noteBargeSentence = (text) => {
    if (!bargeDetectedAt || bargeCleared) return;
    if (!/[.!?]/.test(String(text || ''))) return;
    if (streamSid && !bargeMarkWaiting) {
      bargeMarkSeq += 1;
      bargeMarkWaiting = `pz-barge-${bargeMarkSeq}`;
      emitMark(bargeMarkWaiting);
    }
    commitBargeClear('sentence');
  };

  const maybeVadWatchdog = (at) => {
    if (!speechActive || speechStartedAt == null || vadResyncedForBurst) return;
    if (at - speechStartedAt < VAD_TRANSCRIPT_WATCHDOG_MS) return;
    if (lastInputTranscriptAt != null && lastInputTranscriptAt >= speechStartedAt) return;
    vadResyncedForBurst = true;
    logVad('vad_resync', { speechMs: at - speechStartedAt });
    closeActivity('watchdog');
    clearBargeFlags();
    openActivity('watchdog');
  };

  const markTranscriptPath = () => {
    transcriptMark = {
      batches: stats.audioBatchesSent,
      frames: stats.mediaFramesIn,
      serverContent: stats.serverContentCount,
      modelAudio: stats.modelAudioFrames,
    };
  };

  const noteCallerTurnForTranscriptGap = (at, speechMs) => {
    if (speechMs < TRANSCRIPT_GAP_MIN_SPEECH_MS) return;
    if (lastInputTranscriptAt != null && speechStartedAt != null && lastInputTranscriptAt >= speechStartedAt) return;
    if (!transcriptMark) markTranscriptPath();
    turnsWithoutTranscript += 1;
    if (turnsWithoutTranscript < TRANSCRIPT_GAP_TURNS) return;
    if (!transcriptGapLogged) {
      transcriptGapLogged = true;
      // Counts only: no audio, no words.
      const event = {
        type: 'transcript_gap',
        callerTurns: turnsWithoutTranscript,
        sinceTranscriptMs: lastInputTranscriptAt == null ? null : Math.max(0, at - lastInputTranscriptAt),
        hears: aiHears,
        speaks: aiSpeaks,
        geminiReady,
        activityOpen,
        framesIn: stats.mediaFramesIn - transcriptMark.frames,
        batchesSent: stats.audioBatchesSent - transcriptMark.batches,
        serverContent: stats.serverContentCount - transcriptMark.serverContent,
        modelAudioFrames: stats.modelAudioFrames - transcriptMark.modelAudio,
        pendingFrames: pendingPcmFrames.length,
        phase: live.phase(),
      };
      callRecord.events.push({ time: new Date(at).toISOString(), ...event });
      emitEvent(event);
      notifyUpdate();
    }
    recoverUnheardCaller(at);
  };

  /**
   * A person keeps talking and the AI hears none of it. Only with a person on the line (phase human)
   * and no tool call open (a fresh session would cancel the member's card). Step 1: a hidden note asks
   * them to repeat (text still reaches the model). Step 2, only TRANSCRIPT_GAP_RECONNECT_TURNS unheard
   * turns after that note: the session's audio input is stuck, open a fresh one, once per gap.
   * Turns that pass while blocked (hold, menu, card open) never skip the note.
   */
  const recoverUnheardCaller = (at) => {
    if (live.phase() !== 'human' || toolPendingNow()) return;
    if (!aiHears || !aiSpeaks || !geminiReady || reconnecting || hangupPending || closed) return;
    if (unheardNoteAtTurn == null) {
      unheardNoteAtTurn = turnsWithoutTranscript;
      if (!stockMode) callRecord.events.push({ time: new Date(at).toISOString(), type: 'unheard_caller_note' });
      sendHiddenTurn(UNHEARD_CALLER_TEXT, 'unheard_caller');
      return;
    }
    // Stock mode: no engine-triggered reconnect.
    if (stockMode || transcriptGapReconnected) return;
    if (turnsWithoutTranscript - unheardNoteAtTurn < TRANSCRIPT_GAP_RECONNECT_TURNS) return;
    transcriptGapReconnected = true;
    const event = { type: 'transcript_gap_reconnect', callerTurns: turnsWithoutTranscript };
    callRecord.events.push({ time: new Date(at).toISOString(), ...event });
    emitEvent(event);
    recoverFreshFromProbe(live.noteFailure('transcript_gap'));
  };

  // Stock mode: observe only. Local RMS still feeds the transcript-gap log and liveness counters,
  // but opens no activity, does no barge-in, echo grace, watchdog or cap, and fires no kick.
  const onCallerFrameStock = (pcmBuf) => {
    const at = now();
    if (lineAudible(at)) {
      speechActive = false;
      speechStartedAt = null;
      lastSpeechAt = null;
      return;
    }
    const rms = computePcm16Rms(pcmBuf);
    if (rms >= speechThreshold(at)) {
      if (!speechActive) {
        speechActive = true;
        speechStartedAt = at;
      }
      lastSpeechAt = at;
      lastLoudAt = at;
      live.onCallerEnergy(rms);
    } else if (speechActive && lastSpeechAt != null && at - lastSpeechAt >= ACTIVITY_END_SILENCE_MS) {
      const speechMs = lastSpeechAt - speechStartedAt;
      speechActive = false;
      noteCallerTurnForTranscriptGap(at, speechMs);
      speechStartedAt = null;
      lastSpeechAt = null;
    }
  };

  const onCallerFrame = (pcmBuf) => {
    if (stockMode) {
      onCallerFrameStock(pcmBuf);
      return;
    }
    const at = now();
    if (lineAudible(at)) {
      speechActive = false;
      speechStartedAt = null;
      lastSpeechAt = null;
      bargeLeadIn.length = 0;
      if (activityOpen) closeActivity('line_audio');
      clearBargeFlags();
      return;
    }
    const rms = computePcm16Rms(pcmBuf);
    const loud = rms >= speechThreshold(at);
    const audible = botIsAudible(at);
    if (loud) {
      if (!speechActive) {
        speechActive = true;
        speechStartedAt = at;
        vadResyncedForBurst = false;
      }
      lastSpeechAt = at;
      lastLoudAt = at;
      if (!activityOpen && bargeLeadIn.length < 200) bargeLeadIn.push(pcmBuf);
      if (activityOpen) {
        live.onCallerEnergy(rms);
      } else if (!audible && !bargeDetectedAt) {
        cancelGreet();
        openActivity('caller');
        live.onCallerEnergy(rms);
      } else if (bargeIn && audible && !bargeDetectedAt && at - speechStartedAt >= BARGE_SUSTAIN_MS) {
        bargeDetectedAt = at;
        logVad('vad_state', { edge: 'barge_detected' });
      }
    } else if (speechActive && lastSpeechAt != null && at - lastSpeechAt >= ACTIVITY_END_SILENCE_MS) {
      bargeSpeechDur = lastSpeechAt - speechStartedAt;
      speechActive = false;
      if (bargeSpeechDur >= OVERLAP_MIN_MS) logVad('vad_state', { edge: 'speech_end', durMs: bargeSpeechDur });
      noteCallerTurnForTranscriptGap(at, bargeSpeechDur);
      if (activityOpen) {
        closeActivity('silence');
        live.onServerCallerTurnEnd();
        if (bargeDetectedAt && bargeCleared && bargeSpeechDur < BARGE_MIN_CONTENT_MS) {
          sendHiddenTurn(SORRY_GO_AHEAD_TEXT, 'sorry_go_ahead');
        }
        clearBargeFlags();
      }
      speechStartedAt = null;
      lastSpeechAt = null;
      if (!bargeDetectedAt && bargeSpeechDur < OVERLAP_MIN_MS) bargeLeadIn.length = 0;
    }
    maybeBargeGrace(at);
    maybeVadWatchdog(at);
    if (activityOpen && activityOpenedAt != null && at - activityOpenedAt >= ACTIVITY_MAX_MS) {
      closeActivity('max');
    }
    maybeFireGreet();
    maybeFireBackstop();
  };

  const onPlaybackMark = (name) => {
    if (name && name === bargeMarkWaiting) {
      commitBargeClear('mark');
      return;
    }
    if (!hangupPending || hangupFired || !name || name !== hangupMarkWaiting) return;
    hangupMarkWaiting = null;
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'hangup_playback_done',
      mark: name,
    });
    notifyUpdate();
    if (goodbyeHangupDelayMs <= 0) fireHangup();
    else hangupPadTimer = armTimer(fireHangup, goodbyeHangupDelayMs);
  };

  const scheduleHangup = ({ reason, summary, source }) => {
    if (closed || hangupFired) return;
    hangupPending = true;
    if (reason && (source === 'end_call' || !callRecord.endReason)) {
      callRecord.endReason = reason;
    }
    if (summary && (source === 'end_call' || !callRecord.summary)) {
      callRecord.summary = summary;
    }
    if (source === 'farewell_fallback') {
      callRecord.events.push({
        time: new Date().toISOString(),
        type: 'farewell_hangup_scheduled',
        reason,
      });
      notifyUpdate();
    }
    // 0 keeps the old "hang up now" path used when a test or caller asks for no pad.
    if (goodbyeHangupDelayMs <= 0) {
      fireHangup();
      return;
    }
    if (!hangupMaxTimer && hangupPlaybackMaxMs > 0) {
      hangupMaxTimer = armTimer(() => {
        hangupMaxTimer = null;
        if (!hangupPending || hangupFired || closed) return;
        callRecord.events.push({
          time: new Date().toISOString(),
          type: 'hangup_playback_cap',
        });
        notifyUpdate();
        console.warn(
          `[CALL ${callRecord.callId}] Playback mark not done within ${hangupPlaybackMaxMs}ms — hanging up`
        );
        fireHangup();
      }, hangupPlaybackMaxMs);
    }
    // The tool reply must not be a line the model reads out. A mark before that
    // turnComplete covers an empty queue, Twilio echoes it at once, and the goodbye is cut.
    if (source === 'end_call') {
      hangupDeferMark = true;
      hangupPostToolAudio = false;
      invalidatePlaybackMarks();
      // Grace from end_call covers a clean goodbye with no later turnComplete. An empty
      // post-tool turnComplete arms the same timer if it is not already running.
      clearHangupGrace();
      armHangupGrace();
      return;
    }
    if (hangupDeferMark) return;
    schedulePlaybackMark();
  };

  const noteAbnormalGeminiClose = (code, reasonStr) => {
    if (code === 1000) return;
    const message = scrubSecretText(`Gemini WS closed (${code}${reasonStr ? ` ${reasonStr}` : ''})`);
    const error = { time: new Date().toISOString(), source: 'gemini', message, code };
    callRecord.errors.push(error);
    emitEvent({ type: 'error', source: 'gemini', message, code });
  };

  const playLineAudio = (mulaw8kBase64) => {
    if (!mulaw8kBase64 || closed || !lineOpen()) return;
    const at = now();
    if (!lineAudible(at)) sendTwilioClear();
    const raw = Buffer.from(mulaw8kBase64, 'base64');
    const pcm = decodeMulaw(raw);
    outboundRms = Math.max(outboundRms, computePcm16Rms(pcm));
    outboundRmsAt = at;
    const durMs = Math.max(20, Math.ceil(raw.length / 8));
    const contentEnd = Math.max(lineAudioUntilMs - ECHO_TAIL_MS, at);
    lineAudioUntilMs = contentEnd + durMs + ECHO_TAIL_MS;
    lastBotAudioAtMs = at;
    speechActive = false;
    speechStartedAt = null;
    lastSpeechAt = null;
    bargeLeadIn.length = 0;
    if (activityOpen) closeActivity('line_audio');
    clearBargeFlags();
    emitAudio(mulaw8kBase64);
    cancelGreet();
  };

  const interrupt = () => {
    if (closed) return;
    cancelGreet();
    if (stockMode) {
      // No activityStart in stock mode: only clear what is queued on the line.
      sendTwilioClear();
      logVad('barge_clear', { reason: 'orchestrator' });
      return;
    }
    const hasCallerAudio = speechActive || bargeLeadIn.length > 0;
    if (!hasCallerAudio) {
      sendTwilioClear();
      logVad('barge_clear', { reason: 'orchestrator' });
      return;
    }
    if (!bargeDetectedAt) bargeDetectedAt = now();
    if (!speechActive && bargeSpeechDur <= 0) bargeSpeechDur = bargeLeadIn.length * 20;
    bargeCleared = false;
    commitBargeClear('orchestrator');
  };

  const syncToolRuntime = () => {
    live.setRuntime({
      toolPending: toolPendingNow(),
      hangupPending,
      reconnecting,
      geminiReady,
    });
  };

  const clearDeferredTimer = (pending) => {
    if (pending?.timer) clearTimeout(pending.timer);
  };

  const cancelDeferred = (reason) => {
    for (const [id, pending] of deferredById) {
      clearDeferredTimer(pending);
      emitEvent({ type: 'tool_cancelled', id, name: pending.name, reason });
    }
    deferredById.clear();
    queuedReplies.clear();
    syncToolRuntime();
  };

  const expireDeferred = (id) => {
    const pending = deferredById.get(id);
    if (!pending || closed) return;
    clearDeferredTimer(pending);
    deferredById.delete(id);
    queuedReplies.delete(id);
    emitEvent({ type: 'tool_cancelled', id, name: pending.name, reason: 'timeout' });
    if (pending.generation === sessionGeneration) {
      sendToolRow({ id, name: pending.name, response: { error: 'deferred tool timed out' } });
    }
    syncToolRuntime();
  };

  /** One call-log row per tool reply sent: name and scheduling only, never args or results. */
  const logToolReply = (row) => {
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'tool_reply',
      name: row.name,
      scheduling: row.scheduling ?? 'default',
      error: Boolean(row.response?.error),
    });
  };

  // Deferred replies (replyTool, expiry, queued after a reconnect) all go out here.
  const sendToolRow = (row) => {
    if (!geminiReady) return false;
    const sent = sendToGemini({ toolResponse: { functionResponses: [row] } });
    if (sent) logToolReply(row);
    return sent;
  };

  const flushQueuedReplies = () => {
    for (const [id, row] of queuedReplies) {
      const pending = deferredById.get(id);
      if (!pending || pending.generation !== sessionGeneration) {
        queuedReplies.delete(id);
        continue;
      }
      if (!sendToolRow(row)) continue;
      clearDeferredTimer(pending);
      queuedReplies.delete(id);
      deferredById.delete(id);
    }
    syncToolRuntime();
  };

  const replyTool = ({ id, name, response, scheduling } = {}) => {
    assertNoHardBlockedValues(response);
    const pending = deferredById.get(id);
    if (!pending) {
      emitEvent({ type: 'tool_cancelled', id, name: name || '', reason: 'unknown' });
      return false;
    }
    const row = { id, name: name || pending.name, response };
    if (scheduling) row.scheduling = scheduling;
    if (pending.generation !== sessionGeneration || reconnectPlan === 'fresh') {
      clearDeferredTimer(pending);
      deferredById.delete(id);
      queuedReplies.delete(id);
      emitEvent({ type: 'tool_cancelled', id, name: pending.name, reason: 'fresh_session' });
      syncToolRuntime();
      return false;
    }
    if (sendToolRow(row)) {
      clearDeferredTimer(pending);
      deferredById.delete(id);
      queuedReplies.delete(id);
      syncToolRuntime();
      return true;
    }
    queuedReplies.set(id, row);
    emitEvent({ type: 'tool_reply', id, name: row.name, sent: false, queued: true });
    return false;
  };

  // Twilio stays up across cleanup(). Call this before cleanup when Gemini cannot be brought back.
  const hangupNow = (reason) => {
    if (closed) return;
    if (!callRecord.endReason) callRecord.endReason = reason;
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'bridge_hangup',
      reason,
    });
    console.warn(`[CALL ${callRecord.callId}] Hanging up Twilio (${reason})`);
    if (callSid && onHangupRequested) onHangupRequested(callSid);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    cancelDeferred('session_closed');
    cancelSpeakFirst();
    cancelBackstop();
    clearHangupWait();
    clearConnectTimer();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (goAwayTimer) clearTimeout(goAwayTimer);
    goAwayTimer = null;
    if (testGoAwayTimer) clearTimeout(testGoAwayTimer);
    testGoAwayTimer = null;
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    pcmBatch = [];
    pendingPcmFrames = [];
    flushTurn();
    // The line is gone: audio not yet played was not heard.
    trimUnplayedAi();
    callRecord.endedAt = new Date().toISOString();
    const active = geminiWs;
    geminiWs = null;
    if (active) {
      active._localClose = true;
      if (active.readyState === WebSocket.OPEN || active.readyState === WebSocket.CONNECTING) {
        try {
          active.close();
        } catch {}
      }
    }
    if (onFinished) onFinished(callRecord);
  };

  function modelTurnOpen() {
    return modelAudioThisTurn || aiTurnInProgress || toolPendingNow();
  }

  function finishGoAwayHandover() {
    if (closed || !goAwayArmed || goAwayDone || hangupPending) return;
    goAwayDone = true;
    if (goAwayTimer) clearTimeout(goAwayTimer);
    goAwayTimer = null;
    const old = geminiWs;
    const cutOff = modelAudioThisTurn;
    flushTurn();
    modelAudioThisTurn = false;
    dropAiAudio = false;
    pendingMidSentence = cutOff;
    geminiReady = false;
    reconnecting = true;
    live.setRuntime({ geminiReady: false, reconnecting: true, hangupPending, toolPending: toolPendingNow() });
    if (pcmBatch.length) pendingPcmFrames.push(...pcmBatch.splice(0, pcmBatch.length));
    while (pendingPcmFrames.length > maxPendingFrames) pendingPcmFrames.shift();
    geminiWs = null;
    let openedNext = false;
    const openNext = () => {
      if (openedNext || closed) return;
      openedNext = true;
      callRecord.events.push({
        time: new Date().toISOString(),
        type: 'gemini_go_away_handover',
        mode: 'resume',
        midSentence: cutOff,
      });
      notifyUpdate();
      connectGemini({ mode: 'resume' });
    };
    if (old && old.readyState !== WebSocket.CLOSED) {
      old._localClose = true;
      retiredSockets.add(old);
      if (typeof old.once === 'function') old.once('close', openNext);
      try {
        old.close(1000, 'goAway_handoff');
      } catch {
        openNext();
      }
      if (!openedNext) {
        // A socket that never emits close must not leave the line without a session.
      }
    } else {
      if (old) {
        old._localClose = true;
        retiredSockets.add(old);
      }
      openNext();
    }
  }

  function noteGoAway(timeLeft, { synthetic = false } = {}) {
    console.log(
      `[CALL ${callRecord.callId}] Gemini ${synthetic ? 'synthetic ' : ''}goAway (timeLeft=${timeLeft || 'soon'}) — close this socket, then resume`
    );
    const event = {
      time: new Date().toISOString(),
      type: 'gemini_go_away',
      timeLeft: timeLeft || null,
    };
    if (synthetic) event.synthetic = true;
    callRecord.events.push(event);
    notifyUpdate();
  }

  const SYNTHETIC_GOAWAY_TIME_LEFT = '60s';

  function fireSyntheticGoAway() {
    testGoAwayTimer = null;
    if (closed || hangupPending) return;
    if (!resumptionHandle || goAwayArmed || goAwayDone) {
      testGoAwayTimer = armTimer(fireSyntheticGoAway, 50);
      return;
    }
    noteGoAway(SYNTHETIC_GOAWAY_TIME_LEFT, { synthetic: true });
    beginGoAwayHandover(SYNTHETIC_GOAWAY_TIME_LEFT);
    if (testGoAwayEveryMs > 0) testGoAwayTimer = armTimer(fireSyntheticGoAway, testGoAwayEveryMs);
  }

  function beginGoAwayHandover(timeLeft) {
    if (closed || hangupPending || goAwayArmed || goAwayDone) return;
    if (!resumptionHandle) {
      callRecord.events.push({
        time: new Date().toISOString(),
        type: 'gemini_go_away_skipped',
        reason: 'no_handle',
      });
      notifyUpdate();
      return;
    }
    goAwayArmed = true;
    const turnOpen = modelTurnOpen();
    const waitMs = goAwayWaitMs(timeLeft, {
      turnOpen,
      turnWaitMs: goAwayTurnWaitMs,
      marginMs: goAwayTimeLeftMarginMs,
    });
    callRecord.events.push({
      time: new Date().toISOString(),
      type: 'gemini_go_away_wait',
      waitMs,
      midTurn: turnOpen,
    });
    notifyUpdate();
    if (waitMs <= 0) {
      finishGoAwayHandover();
      return;
    }
    goAwayTimer = setTimeout(() => {
      goAwayTimer = null;
      finishGoAwayHandover();
    }, waitMs);
    if (typeof goAwayTimer.unref === 'function') goAwayTimer.unref();
  }

  function maybeFinishGoAway() {
    if (!goAwayArmed || goAwayDone || modelTurnOpen()) return;
    finishGoAwayHandover();
  }

  function connectGemini({ mode = 'initial' } = {}) {
    if (closed) return;
    if (mode === 'fresh') {
      sessionGeneration += 1;
      cancelDeferred('fresh_session');
    }
    if (mode !== 'initial') resetVad('reconnect');
    geminiReady = false;
    emitState();
    const ws = createWebSocket(wsUrl);
    geminiWs = ws;

    ws.on('open', () => {
      if (closed) return;
      const modelPath = model.startsWith('models/') ? model : `models/${model}`;
      const isResume = mode === 'resume' && Boolean(resumptionHandle);
      const resuming = mode === 'fresh';
      const resumeTranscript = resuming ? formatTranscriptForResume(callRecord.transcript) : '';
      const setupMsg = {
        setup: {
          model: modelPath,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voice,
                },
              },
              // Output accent. Live API SpeechConfig.languageCode (BCP-47).
              languageCode: language,
            },
            ...buildThinkingConfig(model, thinkingBudget, thinkingLevel),
          },
          realtimeInputConfig: buildRealtimeInputConfig({ stockMode, stockVad }),
          // languageCodes is a hint, not a hard lock. Empty means auto-detect, which
          // transcribed English as Spanish and German on call 4234b3135d3a.
          inputAudioTranscription: { languageCodes: [language] },
          outputAudioTranscription: {},
          contextWindowCompression: {
            slidingWindow: {},
          },
          sessionResumption: isResume ? { handle: resumptionHandle } : {},
          systemInstruction: {
            parts: [
              {
                text:
                  customSystemInstruction({ resumeTranscript, phase: live.phase(), resuming }) ||
                  buildSystemPrompt({
                        goal: callRecord.goal,
                        context: sessionContext,
                        callerName: callRecord.callerName,
                        resumeTranscript,
                        phase: resuming ? live.phase() : '',
                        resuming,
                        language,
                      }),
              },
            ],
          },
          tools: [
            {
              functionDeclarations: [
                ...withToolWording(toolWording, [
                {
                  name: 'send_dtmf',
                  description:
                    'Press telephone keypad digits (0-9, *, #) to navigate an automated phone menu (IVR). Use "w" for a 500ms pause.',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      digits: {
                        type: 'STRING',
                        description: 'Digits to press, e.g. "1" or "2w0#".',
                      },
                    },
                    required: ['digits'],
                  },
                },
                {
                  name: 'set_speaker_name',
                  description:
                    'Label the current person speaking on the other end of the line (e.g. "David", "Tony (Auto)", "Nate (Umbrella)", "IVR") whenever someone introduces themselves or a transfer connects.',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      name: {
                        type: 'STRING',
                        description: 'Name or role of the other speaker (e.g. "David" or "Nate (Umbrella)").',
                      },
                    },
                    required: ['name'],
                  },
                },
                  {
                    name: 'ack',
                    description:
                      'Confirm a hidden liveness check from the bridge. Call this and do not speak. Not for the caller.',
                    behavior: 'NON_BLOCKING',
                    parameters: { type: 'OBJECT', properties: {} },
                  },
                  {
                    name: 'set_phase',
                    description:
                      'Set the call phase. ivr: automated menu or recording. hold: queue, hold music, or please-hold. human: a live person is speaking. Call hold and then say nothing. Call human the moment a live person speaks. Call ivr when a menu returns.',
                    behavior: 'NON_BLOCKING',
                    parameters: {
                      type: 'OBJECT',
                      properties: {
                        phase: {
                          type: 'STRING',
                          description: 'One of ivr, hold, human.',
                        },
                      },
                      required: ['phase'],
                    },
                  },
                  {
                    name: 'end_call',
                    description:
                      'Hang up after a clear goodbye, they say they are done, or the goal is truly complete. Stopping a story is not ending the call. Say nothing after this call.',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      reason: {
                        type: 'STRING',
                        description: 'Short reason for ending the call (e.g. "got_quote", "voicemail", "blocked").',
                      },
                      summary: {
                        type: 'STRING',
                        description: 'Concise summary of all numbers, facts, names, reference numbers, or next steps collected.',
                      },
                    },
                    required: ['reason', 'summary'],
                  },
                },
                ]),
                ...extraToolDeclarations,
              ],
            },
          ],
        },
      };
      sendOnWs(ws, setupMsg);
    });

    ws.on('message', async (raw) => {
      if (retiredSockets.has(ws)) return;
      if (ws !== geminiWs) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.error) {
        const message = scrubSecretText(
          typeof msg.error === 'string' ? msg.error : msg.error.message || msg.error.status || 'gemini error'
        );
        const code = typeof msg.error === 'object' && msg.error ? (msg.error.code ?? null) : null;
        callRecord.errors.push({ time: new Date().toISOString(), source: 'gemini', message, code });
        emitEvent({ type: 'error', source: 'gemini', message, code });
        notifyUpdate();
      }

      if (msg.setupComplete) {
        clearConnectTimer();
        if (
          mode === 'initial' &&
          faultInjection &&
          Number.isFinite(faultInjection.dropGeminiOutputAfterMs) &&
          faultSocket == null
        ) {
          faultSocket = ws;
          faultDropAt = Date.now() + faultInjection.dropGeminiOutputAfterMs;
        }
        goAwayArmed = false;
        goAwayDone = false;
        geminiReady = true;
        reconnecting = false;
        reconnectPlan = null;
        if (mode === 'resume') flushQueuedReplies();
        live.setRuntime({ geminiReady: true, reconnecting: false, hangupPending, toolPending: toolPendingNow() });
        live.noteReady();
        drainLiveness();
        const label = mode === 'fresh' ? 'reconnected_fresh' : mode === 'resume' ? 'resumed' : 'ready';
        console.log(`[CALL ${callRecord.callId}] Gemini Live session ${label} (${model}, voice=${voice})`);
        emitEvent({ type: 'setup_complete', mode });
        emitState();
        flushPendingAudio();
        if (pendingMidSentence) {
          pendingMidSentence = false;
          sendHiddenTurn(MID_SENTENCE_WAKE_TEXT, 'mid_sentence_wake');
        } else {
          maybeScheduleSpeakFirst();
          maybeArmBackstop();
        }
        return;
      }

      if (msg.sessionResumptionUpdate) {
        const upd = msg.sessionResumptionUpdate;
        if (upd.resumable && upd.newHandle) {
          resumptionHandle = upd.newHandle;
        }
      }

      if (msg.goAway) noteGoAway(msg.goAway.timeLeft || null);

      if (ws === faultSocket && faultDropAt != null && Date.now() >= faultDropAt) return;

      if (msg.voiceActivity) live.onModelActivity({ via: 'turn' });

      // Handle audio & transcripts from Gemini
      const sc = msg.serverContent;
      if (sc) {
        stats.serverContentCount++;
        stats.lastServerContentAt = new Date().toISOString();
        if (sc.inputTranscription?.text || sc.outputTranscription?.text || sc.modelTurn?.parts?.length) {
          sawAnyTurnActivity = true;
        }
        if (sc.interrupted) {
          cancelHangup('interrupted');
          modelAudioThisTurn = false;
          sendTwilioClear();
          flushTurn();
          resetVad('interrupted');
          maybeFinishGoAway();
        }

        // Deaf: drop a late transcript too, so no caller words land in the record while the app holds the line.
        if (sc.inputTranscription?.text && aiHears) {
          stats.inputTranscriptionCount++;
          stats.lastInputTranscriptionAt = stats.lastServerContentAt;
          emitCounters({ force: true });
          lastInputTranscriptAt = now();
          turnsWithoutTranscript = 0;
          transcriptGapLogged = false;
          transcriptGapReconnected = false;
          unheardNoteAtTurn = null;
          markTranscriptPath();
          const themKind = classifyNonSpeech(sc.inputTranscription.text);
          if (hangupPending && themKind !== 'silence') {
            cancelHangup('user_spoke');
          }
          appendTranscript('them', sc.inputTranscription.text);
          // Caller words while an AI line still plays (no clear): a goodbye talked over does not hang up.
          if (themKind !== 'silence') for (const line of pendingAi) line.talkedOver = true;
          live.onCallerKind(themKind == null ? 'speech' : themKind);
          if (themKind == null) {
            noteCallerInput(now());
            cancelGreet();
          }
        }
        if (callerActivityEnded(sc)) {
          noteActivityEnd(Date.now());
          live.onServerCallerTurnEnd();
        }
        if (sc.outputTranscription?.text) {
          const delta = sc.outputTranscription.text;
          // Decided on the turn's first non-blank text, so a leading space does not let it through.
          const startsMuted = (currentSpeaker !== 'ai' || !currentText.trim()) && /^\s*[\[(<{]/.test(delta);
          if (startsMuted) {
            dropAiAudio = true;
            sendTwilioClear();
          }
          // Mute: the turn is never heard, so it is never finalized (same as a stage direction).
          appendTranscript('ai', delta, { muted: startsMuted || !aiSpeaks });
          if (!aiSpeaks) currentTurnFloorMuted = true; // after: appendTranscript may flush the previous turn
          aiTurnInProgress = true;
          live.onModelActivity({ via: 'transcript' });
          noteBargeSentence(delta);
        }

        const parts = sc.modelTurn?.parts || [];
        for (const part of parts) {
          if (part.inlineData?.data && part.inlineData?.mimeType?.startsWith('audio/pcm')) {
            stats.modelAudioFrames++;
            emitCounters();
            const mulawB64 = geminiPcm24kToTwilioMulaw8k(part.inlineData.data);
            if (!aiSpeaks) {
              // Muted by the app: the model may still talk, but nothing reaches the line.
            } else if (dropAiAudio) {
              // Stage-direction turn ([..], (..), {..}, <..>). Up to one chunk may already have played if audio beat the transcript.
            } else if (hangupAudioClosed) {
              // The goodbye turn is over. Do not play a later narration.
            } else if (mulawB64 && streamSid) {
              const rawPcm = Buffer.from(part.inlineData.data, 'base64');
              outboundRms = computePcm16Rms(rawPcm);
              outboundRmsAt = now();
              const segStart = Math.max(now(), playheadEndMs);
              emitAudio(mulawB64);
              if (playheadEndMs > segStart) {
                currentAiSegs.push({ start: segStart, end: playheadEndMs });
                currentAiTime ||= new Date(Date.now() + segStart - now()).toISOString();
              }
              const botFirstMs = now();
              lastBotAudioAtMs = botFirstMs;
              cancelGreet();
              aiTurnInProgress = true;
              modelAudioThisTurn = true;
              live.onModelActivity({ via: 'audio' });
              recordTurnLatency(explicitCallerEndAtMs ?? lastCallerInputAtMs, botFirstMs);
              if (hangupPending && hangupDeferMark) {
                hangupPostToolAudio = true;
                clearHangupGrace();
              }
              // Later goodbye audio invalidates a mark already sent for the previous tail.
              if (hangupPending) schedulePlaybackMark();
            }
          }
        }

        if (sc.generationComplete || sc.turnComplete || sc.interrupted || sc.waitingForInput) {
          live.onModelActivity({ via: 'turn' });
        }

        if (sc.turnComplete) {
          stats.turnCompleteCount++;
          emitCounters({ force: true });
          const spoken = modelAudioThisTurn;
          // A turn with no audio is a silent turn: the log shows when the model chose not to speak.
          callRecord.events.push({ time: new Date().toISOString(), type: 'model_turn', spoken });
          flushTurn();
          // Turn over: segments with no words (audio only) belong to no line.
          currentAiSegs = [];
          currentAiTime = null;
          modelAudioThisTurn = false;
          dropAiAudio = false;
          if (hangupPending && (hangupCloseAudioAfterTurn || (hangupAwaitingGoodbye && spoken))) {
            hangupAudioClosed = true;
            hangupAwaitingGoodbye = false;
            hangupCloseAudioAfterTurn = false;
          }
          live.onTurnComplete({ spoken });
          flushOverlap();
          resetVad('turn_complete');
          drainLiveness();
          if (hangupDeferMark && !hangupPostToolAudio) armHangupGrace();
          releaseHangupMarkHold();
          maybeFinishGoAway();
        }
      }

      // Handle function calls. Every tool, including ack, is model activity.
      if (msg.toolCall?.functionCalls?.length) {
        toolCallInFlight = true;
        live.setRuntime({ toolPending: true, hangupPending, reconnecting, geminiReady });
        try {
          const responses = [];
          let replyNowAfterTools = false;
          // Read once per batch: an earlier call in the batch (e.g. ack) counts as model
          // activity and would clear it before set_phase sees it.
          const unansweredBeforeTool = live.callerUnanswered();
          for (const fn of msg.toolCall.functionCalls) {
            const phaseSource = ['phase_check', 'phase_ask'].includes(live.probingKind()) ? 'check' : 'model';
            live.onModelActivity({ via: 'tool', tool: fn.name });
            const toolArgs = fn.args && typeof fn.args === 'object' ? fn.args : {};
            emitEvent({ type: 'tool_call', id: fn.id, name: fn.name, args: toolArgs });
            if (typeof onToolCall === 'function') {
              let decision;
              try {
                decision = onToolCall({ id: fn.id, name: fn.name, args: toolArgs });
              } catch {
                responses.push({ id: fn.id, name: fn.name, response: { error: 'tool handler failed' } });
                continue;
              }
              if (decision && decision.defer) {
                const timer = deferMaxMs > 0 ? armTimer(() => expireDeferred(fn.id), deferMaxMs) : null;
                deferredById.set(fn.id, { name: fn.name, generation: sessionGeneration, timer });
                continue;
              }
              if (decision && Object.prototype.hasOwnProperty.call(decision, 'response')) {
                try {
                  assertNoHardBlockedValues(decision.response);
                } catch {
                  responses.push({
                    id: fn.id,
                    name: fn.name,
                    response: { error: 'hard-blocked field cannot be sent' },
                  });
                  continue;
                }
                const row = { id: fn.id, name: fn.name, response: decision.response };
                if (decision.scheduling) row.scheduling = decision.scheduling;
                responses.push(row);
                continue;
              }
            }
            if (fn.name === 'ack') {
              responses.push(silentToolResult(fn, { result: 'ok' }));
            } else if (fn.name === 'set_phase') {
              const requested = String(fn.args?.phase || '').trim();
              const result = live.requestPhase(requested, phaseSource, {
                rearm: unansweredBeforeTool && requested === 'human',
              });
              callRecord.phase = live.phase();
              emitState();
              console.log(`[TOOL] set_phase("${requested}") -> ${live.phase()}`);
              const phaseRow = silentToolResult(
                fn,
                result.ok ? { result: `phase ${live.phase()}` } : { error: 'phase must be ivr, hold, or human' }
              );
              responses.push(phaseRow);
              // A person just spoke and the model only marked the phase. WHEN_IDLE was not enough:
              // on the 2026-12-03 12:32 call the model still stayed quiet for 16 s. Ask it directly.
              if (result.ok && requested === 'human' && unansweredBeforeTool) replyNowAfterTools = true;
            } else if (fn.name === 'send_dtmf' && !aiSpeaks) {
              callRecord.events.push({ time: new Date().toISOString(), type: 'dtmf_blocked', reason: 'muted' });
              notifyUpdate();
              responses.push({
                id: fn.id,
                name: fn.name,
                response: { result: 'Not sent: the app has the line right now. Wait until it hands the call back.' },
              });
            } else if (fn.name === 'send_dtmf') {
              const digits = fn.args?.digits || '';
              console.log(`[TOOL] send_dtmf("${digits}")`);
              callRecord.events.push({ time: new Date().toISOString(), type: 'dtmf', digits });
              notifyUpdate();
              if (streamSid && digits) {
                // Clear any queued AI speech, then stream in-band DTMF tones.
                // Ignore the mark echo Twilio sends for audio this clear discarded.
                sendTwilioClear();
                const chunks = synthesizeDtmfMulawChunks(digits);
                for (const payload of chunks) {
                  emitAudio(payload);
                }
                if (hangupPending && !hangupDeferMark) schedulePlaybackMark();
              }
              responses.push({
                id: fn.id,
                name: fn.name,
                response: { result: `Sent DTMF digits: ${digits}` },
              });
            } else if (fn.name === 'set_speaker_name') {
              const name = String(fn.args?.name || '').trim();
              if (name) {
                currentOtherSpeakerName = name;
                if (logTranscripts) console.log(`[TOOL] set_speaker_name("${name}")`);
                callRecord.events.push({ time: new Date().toISOString(), type: 'speaker_name', name });
                // Backfill the immediately preceding unlabeled "them" turn (typically their intro)
                const prev = callRecord.transcript[callRecord.transcript.length - 1];
                if (prev && prev.speaker === 'them' && !prev.speakerName) {
                  prev.speakerName = name;
                }
                notifyUpdate();
              }
              responses.push({
                id: fn.id,
                name: fn.name,
                response: { result: `Speaker labeled as: ${name || 'unknown'}` },
              });
            } else if (fn.name === 'end_call' && (!aiHears || !aiSpeaks)) {
              // The app holds the line (member talking, or a secret going out): never hang up on them.
              callRecord.events.push({ time: new Date().toISOString(), type: 'end_call_blocked', reason: aiHears ? 'muted' : 'deaf' });
              notifyUpdate();
              responses.push({
                id: fn.id,
                name: fn.name,
                response: { result: 'Not ended: the app has the line right now. Wait until it hands the call back.' },
              });
            } else if (fn.name === 'end_call') {
              const reason = fn.args?.reason || 'completed';
              const summary = fn.args?.summary || '';
              console.log(`[TOOL] end_call(reason="${reason}")`);
              callRecord.events.push({ time: new Date().toISOString(), type: 'end_call', reason, summary });
              notifyUpdate();
              if (modelAudioThisTurn || lastBotAudioAtMs != null) hangupCloseAudioAfterTurn = true;
              else hangupAwaitingGoodbye = true;
              responses.push(
                silentToolResult(fn, { result: 'Hangup noted. Do not speak again.' })
              );
              scheduleHangup({ reason, summary, source: 'end_call' });
            } else {
              responses.push({
                id: fn.id,
                name: fn.name,
                response: { error: `Unknown tool: ${fn.name}` },
              });
            }
          }
          if (responses.length > 0 && sendOnWs(ws, { toolResponse: { functionResponses: responses } })) {
            for (const row of responses) logToolReply(row);
          }
          // Never after a hangup: "reply now" would contradict "do not speak again".
          // The flags only: an end_call the app refused or deferred has not ended the call yet,
          // and the person is still waiting, so they still get the note.
          const endingCall = hangupPending || hangupAwaitingGoodbye || hangupCloseAudioAfterTurn;
          if (replyNowAfterTools && !endingCall) {
            // Stock mode: sendHiddenTurn logs would_send and sends nothing.
            if (!stockMode) callRecord.events.push({ time: new Date().toISOString(), type: 'reply_now_note' });
            // Reply-now already asks for the first reply: never stack a backstop kick on it.
            backstopFired = true;
            cancelBackstop();
            sendHiddenTurn(REPLY_NOW_TEXT, 'reply_now');
          }
        } finally {
          toolCallInFlight = false;
          live.setRuntime({ toolPending: toolPendingNow(), hangupPending, reconnecting, geminiReady });
          drainLiveness();
          flushPendingAudio();
        }
      }
      if (msg.goAway) beginGoAwayHandover(msg.goAway.timeLeft ?? null);
    });

    ws.on('error', (err) => {
      const message = scrubSecretText(err?.message || 'gemini websocket error');
      console.error(`[CALL ${callRecord.callId}] Gemini WS error:`, message);
      callRecord.errors.push({ time: new Date().toISOString(), source: 'gemini', message });
      emitEvent({ type: 'error', source: 'gemini', message, code: err?.code ?? null });
    });

    ws.on('close', (code, reason) => {
      const reasonStr = scrubSecretText(reason ? reason.toString() : '');
      console.log(`[CALL ${callRecord.callId}] Gemini WS closed (${code} ${reasonStr})`);
      // Replaced, probe-retired, or already torn down. Do not flush that socket's successor.
      if (ws !== geminiWs) return;
      retiredSockets.add(ws);
      const cutOff = modelAudioThisTurn;
      flushTurn();
      modelAudioThisTurn = false;
      dropAiAudio = false;
      // No further model audio is coming. Mark whatever post-tool goodbye already reached Twilio.
      if (hangupDeferMark && hangupPostToolAudio) releaseHangupMarkHold();
      if (geminiWs === ws) geminiWs = null;
      if (closed) return;
      geminiReady = false;
      reconnecting = false;
      emitState();
      const ours = Boolean(ws._localClose);
      if (!ours && code !== 1000) noteAbnormalGeminiClose(code, reasonStr);
      const canTry = !ours && !hangupPending && peerStillThere();
      if (canTry) {
        const mode = code === 1007 || code === 1011 || !resumptionHandle ? 'fresh' : 'resume';
        const decision = live.noteFailure('ws_close');
        const recovery = decision.action === 'hangup' ? 'none' : mode;
        callRecord.events.push({
          time: new Date().toISOString(),
          type: 'gemini_ws_close',
          code,
          reason: reasonStr,
          recovery,
        });
        notifyUpdate();
        if (decision.action === 'reconnect') pendingMidSentence = cutOff;
        reconnectPlan = mode === 'resume' ? 'resume' : 'fresh';
        if (mode === 'fresh') {
          resumptionHandle = null;
          cancelDeferred('fresh_session');
        }
        console.log(
          `[CALL ${callRecord.callId}] Gemini reconnect (${recovery}, failures ${decision.failuresInWindow})...`
        );
        beginReconnect(mode, decision);
        return;
      }
      callRecord.events.push({
        time: new Date().toISOString(),
        type: 'gemini_ws_close',
        code,
        reason: reasonStr,
        recovery: 'none',
      });
      notifyUpdate();
      // A buffered farewell already scheduled hangup. cleanup() would clear that timer.
      if (hangupPending && transportSocketOpen()) return;
      if (!ours && !hangupPending && transportSocketOpen()) {
        hangupNow('gemini_unrecoverable');
      }
      if (!ours) cleanup();
    });
    armConnectTimeout(ws);
  }

  connectGemini({ mode: 'initial' });
  if (testGoAwayAfterMs > 0) testGoAwayTimer = armTimer(fireSyntheticGoAway, testGoAwayAfterMs);

  const tickMs = Math.min(
    100,
    Math.max(
      10,
      Math.floor(
        Math.min(
          live.config.probeAfterMs,
          live.config.probeAckMs,
          live.config.callerEndQuietMs,
          live.config.theirSilenceMs,
          live.config.holdSpeechGraceMs
        ) / 4
      )
    )
  );
  livenessTimer = setInterval(() => {
    if (closed) return;
    live.setRuntime({
      toolPending: toolPendingNow(),
      hangupPending,
      reconnecting,
      geminiReady,
    });
    // Stock mode: liveness keeps state and counters but never ticks, so it sends no probe or
    // check-in and records no probe timeout (no reconnect or hangup of its own).
    if (!stockMode) live.tick();
    drainLiveness();
  }, tickMs);
  if (typeof livenessTimer.unref === 'function') livenessTimer.unref();

  // Caller audio after the empty-frame stat bump. Twilio media and pushPcm16k share this.
  const ingestCallerPcm = (pcmBuf) => {
    // Deaf: the frame goes nowhere. Not to Gemini, not to the VAD, not to a buffer for later.
    if (!aiHears) return;
    onCallerFrame(pcmBuf);
    if (lineAudible(now())) return;
    if (!geminiReady || toolCallInFlight) {
      if (pendingPcmFrames.length >= maxPendingFrames) {
        pendingPcmFrames.shift();
      }
      pendingPcmFrames.push(pcmBuf);
      return;
    }
    pcmBatch.push(pcmBuf);
    if (pcmBatch.length >= BATCH_FRAMES) {
      sendPcmBatch(pcmBatch.splice(0, BATCH_FRAMES));
    }
  };

  const pushMulaw8k = (base64Mulaw) => {
    stats.mediaFramesIn++;
    stats.lastMediaAt = new Date().toISOString();
    const pcm16kB64 = twilioMulaw8kToGeminiPcm16k(base64Mulaw || '');
    if (!pcm16kB64) return;
    ingestCallerPcm(Buffer.from(pcm16kB64, 'base64'));
  };

  const pushPcm16k = (pcm16le) => {
    const pcmBuf = Buffer.isBuffer(pcm16le) ? pcm16le : Buffer.from(pcm16le);
    stats.mediaFramesIn++;
    stats.lastMediaAt = new Date().toISOString();
    if (pcmBuf.length < 2) return;
    ingestCallerPcm(pcmBuf);
  };

  const start = ({ streamSid: nextSid, callSid: nextCallSid } = {}) => {
    streamSid = nextSid;
    callSid = nextCallSid || callSid;
    callRecord.streamSid = streamSid;
    callRecord.callSid = callSid;
    callRecord.connectedAt = new Date().toISOString();
    console.log(`[CALL ${callRecord.callId}] Twilio stream started (streamSid=${streamSid})`);
    greetArmedAt = now();
    live.noteConnect();
    maybeScheduleSpeakFirst();
    maybeArmBackstop();
  };

  const stop = () => {
    if (pcmBatch.length > 0 && geminiReady) {
      sendPcmBatch(pcmBatch.splice(0, pcmBatch.length));
    }
    console.log(`[CALL ${callRecord.callId}] Twilio stream stopped`);
    cleanup();
  };

  const attachTwilio = (ws) => {
    twilioWs = ws;
    installTransport({
      sendAudio(payload) {
        sendToTwilio({ event: 'media', streamSid, media: { payload } });
      },
      clear() {
        sendToTwilio({ event: 'clear', streamSid });
      },
      mark(name) {
        sendToTwilio({ event: 'mark', streamSid, mark: { name } });
      },
      isOpen() {
        return twilioSocketOpen();
      },
    });

    // Twilio Media Stream events. Same ingest the callback transport uses.
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.event === 'start') {
        start({ streamSid: msg.start?.streamSid, callSid: msg.start?.callSid });
      } else if (msg.event === 'media') {
        pushMulaw8k(msg.media?.payload || '');
      } else if (msg.event === 'mark') {
        onPlaybackMark(msg.mark?.name);
      } else if (msg.event === 'stop') {
        stop();
      }
    });

    ws.on('close', () => {
      cleanup();
    });

    ws.on('error', (err) => {
      const message = scrubSecretText(err?.message || 'twilio websocket error');
      console.error(`[CALL ${callRecord.callId}] Twilio WS error:`, message);
      callRecord.errors.push({ time: new Date().toISOString(), source: 'twilio', message });
      emitEvent({ type: 'error', source: 'twilio', message, code: err?.code ?? null });
    });
  };

  return {
    attachTwilio,
    start,
    stop,
    pushMulaw8k,
    pushPcm16k,
    markPlayed: onPlaybackMark,
    playLineAudio,
    interrupt,
    replyTool,
    sendHiddenTurn: sendAppHiddenTurn,
    setPhase,
    setHearing,
    setSpeaking,
    hearing: () => aiHears,
    speaking: () => aiSpeaks,
    phase: () => live.phase(),
    counters: () => ({
      audioBatchesSent: stats.audioBatchesSent,
      inputTranscriptions: stats.inputTranscriptionCount,
      modelAudioFrames: stats.modelAudioFrames,
      turnComplete: stats.turnCompleteCount,
    }),
    close: cleanup,
    isReady: () => geminiReady,
  };
}

/**
 * Bridge an active Twilio Media Stream WebSocket to a Gemini Live API session.
 */
export function attachGeminiBridge({ twilioWs, ...rest }) {
  const session = createGeminiSession(rest);
  session.attachTwilio(twilioWs);
  return session;
}

/**
 * Gemini Live session with audio in/out callbacks. Same session `src/call.js` uses.
 * `transport.sendAudio(mulaw8kBase64)` plays bot audio and DTMF. Push caller audio
 * with `pushMulaw8k` (8 kHz mu-law) or `pushPcm16k` (16 kHz PCM16 LE). Call `start`
 * when the line is up (`streamSid` any id) and `stop` when it drops. Echo playback
 * marks with `markPlayed(name)`. `bargeIn` defaults to true. `onEvent` receives live
 * transcripts, state, tool calls, setupComplete, scrubbed errors, and counters.
 * `playLineAudio` plays on the line only. `interrupt` is the caller's barge-in.
 * `replyTool` answers a deferred tool without writing the response into the log.
 * `sendHiddenTurn(text)` gives the model an app note. `setPhase(name)` and `phase()`
 * share the ivr/hold/human phase with the app. `setHearing(bool)` / `setSpeaking(bool)`
 * make the AI deaf or mute without closing the session (secret moment, Take Over).
 *
 * @param {object} opts `createGeminiSession` options, plus `transport`
 * @param {{ sendAudio: (mulaw8kBase64: string) => void, clear?: () => void, mark?: (name: string) => void, isOpen?: () => boolean }} opts.transport
 */
export function createGeminiBridge(opts) {
  if (!opts?.transport || typeof opts.transport.sendAudio !== 'function') {
    throw new Error('createGeminiBridge requires transport.sendAudio(mulaw8kBase64)');
  }
  return createGeminiSession(opts);
}
