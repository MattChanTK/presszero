#!/usr/bin/env node
/**
 * Liveness spike. Run on the Mac. Does not place a phone call.
 *
 *   node src/spike_liveness.js
 *
 * Reads GEMINI_API_KEY from .env. Model is GEMINI_LIVE_MODEL, else DEFAULT_GEMINI_LIVE_MODEL
 * in src/config.js (same fallback as src/call.js). Answers S1-S5 in docs/design/LIVENESS.md.
 * Costs a few cents of Gemini. Prints a report. Does not print the key.
 */
import dotenv from 'dotenv';
import WebSocket from 'ws';
import { DEFAULT_GEMINI_LIVE_MODEL, DEFAULT_GEMINI_VOICE } from './config.js';
import { PROBE_REPLY_TEXT } from './liveness.js';

dotenv.config();

const KEY = process.env.GEMINI_API_KEY || '';
const MODEL = process.env.GEMINI_LIVE_MODEL || DEFAULT_GEMINI_LIVE_MODEL;
const VOICE = process.env.GEMINI_VOICE || DEFAULT_GEMINI_VOICE;
const URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const ACK = {
  name: 'ack',
  description: 'Confirm a hidden liveness check. Call this and do not speak.',
  behavior: 'NON_BLOCKING',
  parameters: { type: 'OBJECT', properties: {} },
};
const SET_PHASE = {
  name: 'set_phase',
  description: 'Set phase to ivr, hold, or human. Do not speak when setting hold.',
  behavior: 'NON_BLOCKING',
  parameters: {
    type: 'OBJECT',
    properties: { phase: { type: 'STRING', description: 'ivr, hold, or human' } },
    required: ['phase'],
  },
};
const BLOCKING_ACK = { ...ACK };
delete BLOCKING_ACK.behavior;

function tonePcm16k(ms = 200) {
  const samples = Math.floor(16000 * (ms / 1000));
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 4000);
    buf.writeInt16LE(v, i * 2);
  }
  return buf.toString('base64');
}

function setupMessage({ blocking = false, holdPrompt = false } = {}) {
  const modelPath = MODEL.startsWith('models/') ? MODEL : `models/${MODEL}`;
  const prompt = holdPrompt
    ? 'When you are put on hold, call set_phase with hold and say nothing at all. Never write or say bracketed text such as [On hold].'
    : 'You are on a phone call. Follow instructions exactly. Use tools when asked. Do not mention that you are an AI.';
  return {
    setup: {
      model: modelPath,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: { parts: [{ text: prompt }] },
      tools: [{ functionDeclarations: [blocking ? BLOCKING_ACK : ACK, SET_PHASE] }],
    },
  };
}

function summarize(messages) {
  const tools = [];
  let audio = 0;
  let transcript = '';
  const keys = new Set();
  for (const msg of messages) {
    Object.keys(msg).forEach((k) => keys.add(k));
    if (msg.serverContent) Object.keys(msg.serverContent).forEach((k) => keys.add(`serverContent.${k}`));
    for (const fn of msg.toolCall?.functionCalls || []) tools.push(fn.name);
    const parts = msg.serverContent?.modelTurn?.parts || [];
    for (const part of parts) {
      if (part.inlineData?.mimeType?.startsWith('audio/')) audio += 1;
    }
    if (msg.serverContent?.outputTranscription?.text) transcript += msg.serverContent.outputTranscription.text;
  }
  return { tools, audio, transcript, keys: [...keys].sort() };
}

function session({ blocking = false, holdPrompt = false, steps, waitMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${URL}?key=${encodeURIComponent(KEY)}`);
    const messages = [];
    const started = Date.now();
    let setupAt = 0;
    const finish = (err) => {
      try {
        ws.close();
      } catch {}
      if (err) reject(err);
      else resolve({ messages, setupMs: setupAt ? setupAt - started : null });
    };
    const timer = setTimeout(() => finish(), waitMs);
    ws.on('error', (err) => {
      clearTimeout(timer);
      finish(err);
    });
    ws.on('open', () => {
      ws.send(JSON.stringify(setupMessage({ blocking, holdPrompt })));
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      messages.push(msg);
      if (msg.setupComplete) {
        setupAt = Date.now();
        for (const step of steps) {
          if (step.audio) {
            ws.send(
              JSON.stringify({
                realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: tonePcm16k(step.audio) } },
              })
            );
          }
          if (step.text) {
            ws.send(
              JSON.stringify({
                clientContent: {
                  turns: [{ role: 'user', parts: [{ text: step.text }] }],
                  turnComplete: true,
                },
              })
            );
          }
        }
      }
      if (msg.toolCall?.functionCalls?.length) {
        ws.send(
          JSON.stringify({
            toolResponse: {
              functionResponses: msg.toolCall.functionCalls.map((fn) => ({
                id: fn.id,
                name: fn.name,
                response: { result: 'ok' },
                scheduling: 'SILENT',
              })),
            },
          })
        );
      }
    });
  });
}

function line(label, value) {
  console.log(`${label}: ${value}`);
}

if (!KEY) {
  console.error('GEMINI_API_KEY missing. Put it in .env on the Mac and run: node src/spike_liveness.js');
  process.exit(1);
}

console.log(`spike model=${MODEL} voice=${VOICE} (no phone call)`);

const report = [];

try {
  const s1 = await session({ steps: [{ text: PROBE_REPLY_TEXT }] });
  const sum = summarize(s1.messages);
  const ack = sum.tools.includes('ack');
  report.push(['S1 ack without speech', ack && sum.audio === 0 ? 'yes' : 'no', `tools=${sum.tools.join(',') || '-'} audioChunks=${sum.audio} setupMs=${s1.setupMs}`]);

  const s2a = await session({ steps: [{ text: PROBE_REPLY_TEXT }], waitMs: 6000 });
  const s2b = await session({ blocking: true, steps: [{ text: PROBE_REPLY_TEXT }], waitMs: 6000 });
  const a = summarize(s2a.messages);
  const b = summarize(s2b.messages);
  report.push(['S2 NON_BLOCKING+SILENT audio after ack', String(a.audio), `transcript=${JSON.stringify(a.transcript).slice(0, 80)}`]);
  report.push(['S2 blocking ack audio after', String(b.audio), `tools=${b.tools.join(',') || '-'}`]);

  const s3 = await session({
    steps: [
      { text: 'The caller just said: I need a refund on my flight. Remember that.' },
      { text: PROBE_REPLY_TEXT },
    ],
    waitMs: 10000,
  });
  const c = summarize(s3.messages);
  report.push(['S3 still answers after ack', c.audio > 0 || /refund/i.test(c.transcript) ? 'yes' : 'no', `audioChunks=${c.audio} transcript=${JSON.stringify(c.transcript).slice(0, 100)}`]);

  const s4 = await session({ steps: [{ audio: 300 }], waitMs: 5000 });
  report.push(['S4 fields seen', summarize(s4.messages).keys.join(' ') || '(none)', '']);

  const s5 = await session({
    holdPrompt: true,
    steps: [{ text: 'You are on hold. Hold music is playing. Stay silent.' }],
    waitMs: 8000,
  });
  const h = summarize(s5.messages);
  report.push(['S5 said [On hold]', /\[On hold\]/i.test(h.transcript) ? 'yes' : 'no', `tools=${h.tools.join(',') || '-'} transcript=${JSON.stringify(h.transcript).slice(0, 80)}`]);
} catch (err) {
  console.error(`spike failed: ${err.message}`);
  process.exit(1);
}

console.log('');
for (const [name, result, detail] of report) {
  line(name, result);
  if (detail) line('  detail', detail);
}
