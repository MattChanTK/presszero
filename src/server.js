import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { attachGeminiBridge, createGeminiSession } from 'presszero/gemini-bridge';
import { DEFAULT_GEMINI_LANGUAGE, DEFAULT_GEMINI_LIVE_MODEL, DEFAULT_GEMINI_VOICE, DEFAULT_PORT } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGS_DIR = path.resolve(__dirname, '..', 'logs');

function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}

function formatShortTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

/**
 * Persist call record atomically as both JSON and readable Markdown.
 * Safe to call repeatedly during a live call for real-time log inspection.
 */
export function saveCallLog(callRecord) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const stamp = (callRecord.startedAt || new Date().toISOString()).replace(/[:.]/g, '-');
  const baseName = `${stamp}_${callRecord.callId}`;
  const jsonPath = path.join(LOGS_DIR, `${baseName}.json`);
  const mdPath = path.join(LOGS_DIR, `${baseName}.md`);

  const status = callRecord.endedAt ? 'completed' : 'in_progress';
  const snapshot = { ...callRecord, status, updatedAt: new Date().toISOString() };
  writeFileAtomic(jsonPath, JSON.stringify(snapshot, null, 2));

  const lines = [
    `# Phone Call Log — ${callRecord.to}`,
    '',
    `- **Status:** \`${status}\``,
    `- **Call ID:** \`${callRecord.callId}\``,
    `- **Twilio Call SID:** \`${callRecord.callSid || 'N/A'}\``,
    `- **Started:** ${callRecord.startedAt}`,
    `- **Ended:** ${callRecord.endedAt || '*(in progress)*'}`,
    `- **End Reason:** ${callRecord.endReason || callRecord.twilioStatus || 'in_progress'}`,
    `- **Goal:** ${callRecord.goal}`,
    '',
  ];

  if (callRecord.summary) {
    lines.push('## Summary', callRecord.summary, '');
  }

  lines.push('## Transcript', '');
  if (callRecord.transcript.length === 0) {
    lines.push(status === 'in_progress' ? '*(Call in progress — waiting for first turn)*' : '*(No transcript captured)*');
  } else {
    for (const turn of callRecord.transcript) {
      if (turn.type === 'hold_music') {
        const startT = formatShortTime(turn.startedAt || turn.time);
        const endT = formatShortTime(turn.endedAt || turn.time);
        const range = startT && endT && startT !== endT ? `${startT}–${endT}` : startT;
        lines.push(`- *(Hold music${range ? ` — ${range}` : ''})*`);
      } else {
        const who =
          turn.speaker === 'ai'
            ? '**AI**'
            : turn.speakerName
              ? `**Them (${turn.speakerName})**`
              : '**Them**';
        lines.push(`- ${who}: ${turn.text}`);
      }
    }
  }

  if (callRecord.events.length > 0) {
    lines.push('', '## Events', '');
    for (const ev of callRecord.events) {
      lines.push(`- \`${ev.time}\` — \`${ev.type}\` ${JSON.stringify(ev)}`);
    }
  }

  if (Array.isArray(callRecord.errors) && callRecord.errors.length > 0) {
    lines.push('', '## Errors', '');
    for (const err of callRecord.errors) {
      lines.push(`- \`${err.time || ''}\` — ${err.source || 'error'}: ${err.message}`);
    }
  }

  writeFileAtomic(mdPath, lines.join('\n') + '\n');
  return { jsonPath, mdPath };
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Start the HTTP + WebSocket bridge server.
 */
export function startBridgeServer({
  port = DEFAULT_PORT,
  publicUrl,
  getPublicUrl,
  geminiApiKey,
  model = DEFAULT_GEMINI_LIVE_MODEL,
  voice = DEFAULT_GEMINI_VOICE,
  language = DEFAULT_GEMINI_LANGUAGE,
  testGoAwayAfterMs = 0,
  testGoAwayEveryMs = 0,
  twilioClient,
  callsMap = new Map(),
  onCallDone,
}) {
  const getWsBaseUrl = () => {
    const raw = typeof getPublicUrl === 'function' ? getPublicUrl() : publicUrl;
    const clean = (raw || '').replace(/\/$/, '');
    return clean.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, activeCalls: callsMap.size }));
      return;
    }

    // Twilio fetches TwiML here when the outbound call answers
    const twimlMatch = url.pathname.match(/^\/twiml\/([^/]+)$/);
    if (twimlMatch) {
      const callId = twimlMatch[1];
      const streamUrl = `${getWsBaseUrl()}/media-stream/${encodeURIComponent(callId)}`;
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${xmlEscape(streamUrl)}" />
  </Connect>
</Response>`;
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(twiml);
      return;
    }

    // Twilio status callback webhook
    const statusMatch = url.pathname.match(/^\/status\/([^/]+)$/);
    if (statusMatch && req.method === 'POST') {
      const callId = statusMatch[1];
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const callStatus = params.get('CallStatus');
        const record = callsMap.get(callId);
        if (record) {
          record.twilioStatus = callStatus;
          console.log(`[CALL ${callId}] Twilio status: ${callStatus}`);
          if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(callStatus)) {
            if (!record.endedAt) record.endedAt = new Date().toISOString();
            const preSession = preconnectedSessions.get(callId);
            if (preSession && !record.streamSid) {
              preconnectedSessions.delete(callId);
              preSession.close();
            }
            const paths = saveCallLog(record);
            if (onCallDone) onCallDone(record, paths);
          } else {
            saveCallLog(record);
          }
        }
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  const wss = new WebSocketServer({ noServer: true });

  const preconnectedSessions = new Map();

  const makeSessionOpts = (callId, callRecord) => ({
    callRecord,
    apiKey: geminiApiKey,
    model: callRecord.model || model,
    voice: callRecord.voice || voice,
    language: callRecord.language || language,
    testGoAwayAfterMs,
    testGoAwayEveryMs,
    onHangupRequested: async (callSid) => {
      if (twilioClient && callSid) {
        try {
          await twilioClient.calls(callSid).update({ status: 'completed' });
        } catch (err) {
          console.error(`[CALL ${callId}] Hangup error:`, err.message);
        }
      }
    },
    onUpdate: (record) => {
      saveCallLog(record);
    },
    onFinished: (record) => {
      const paths = saveCallLog(record);
      if (onCallDone) onCallDone(record, paths);
    },
  });

  const preconnect = (callId) => {
    const callRecord = callsMap.get(callId);
    if (!callRecord || preconnectedSessions.has(callId)) return null;
    const session = createGeminiSession(makeSessionOpts(callId, callRecord));
    preconnectedSessions.set(callId, session);
    return session;
  };

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const match = url.pathname.match(/^\/media-stream\/([^/]+)$/);
    if (!match) {
      socket.destroy();
      return;
    }
    const callId = decodeURIComponent(match[1]);
    const callRecord = callsMap.get(callId);
    if (!callRecord) {
      console.error(`[WS] Unknown callId: ${callId}`);
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const preSession = preconnectedSessions.get(callId);
      if (preSession) {
        preconnectedSessions.delete(callId);
        preSession.attachTwilio(ws);
      } else {
        attachGeminiBridge({
          twilioWs: ws,
          ...makeSessionOpts(callId, callRecord),
        });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        wss,
        port,
        preconnect,
        close: () =>
          new Promise((r) => {
            wss.close(() => server.close(() => r()));
          }),
      });
    });
  });
}
