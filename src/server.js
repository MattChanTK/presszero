import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { attachGeminiBridge } from './gemini_bridge.js';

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
  port = 8787,
  publicUrl,
  getPublicUrl,
  geminiApiKey,
  model = 'gemini-2.5-flash-native-audio-latest',
  voice = 'Kore',
  twilioClient,
  callsMap = new Map(),
  onCallDone,
}) {
  const getHttpBaseUrl = () => {
    const raw = typeof getPublicUrl === 'function' ? getPublicUrl() : publicUrl;
    return (raw || '').replace(/\/$/, '');
  };

  const getWsBaseUrl = () => {
    return getHttpBaseUrl().replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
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

    // Twilio redirects here when AI triggers transfer_to_user
    const transferMatch = url.pathname.match(/^\/transfer\/([^/]+)$/);
    if (transferMatch) {
      const callId = decodeURIComponent(transferMatch[1]);
      const record = callsMap.get(callId);
      if (!record || !record.handoffTo) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say>Unable to transfer right now. Goodbye.</Say><Hangup/></Response>');
        return;
      }
      const base = getHttpBaseUrl();
      const whisperUrl = `${base}/whisper/${encodeURIComponent(callId)}`;
      const actionUrl = `${base}/transfer-result/${encodeURIComponent(callId)}`;
      const callerIdAttr = record.from ? ` callerId="${xmlEscape(record.from)}"` : '';
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Connecting you to ${xmlEscape(record.callerName || 'the caller')} now. Please hold.</Say>
  <Dial${callerIdAttr} timeout="25" action="${xmlEscape(actionUrl)}" method="POST">
    <Number url="${xmlEscape(whisperUrl)}" method="POST">${xmlEscape(record.handoffTo)}</Number>
  </Dial>
</Response>`;
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(twiml);
      return;
    }

    // Private whisper played ONLY to the user when they pick up, before bridging the rep
    const whisperMatch = url.pathname.match(/^\/whisper\/([^/]+)$/);
    if (whisperMatch) {
      const callId = decodeURIComponent(whisperMatch[1]);
      const record = callsMap.get(callId);
      const summary = record?.transferWhisper || 'Live call handoff from PressZero.';
      const requireAccept = record?.handoffRequireAccept !== false;
      let twiml;
      if (requireAccept) {
        const confirmUrl = `${getHttpBaseUrl()}/whisper-confirm/${encodeURIComponent(callId)}`;
        twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather numDigits="1" timeout="10" action="${xmlEscape(confirmUrl)}" method="POST">
    <Say>PressZero handoff. ${xmlEscape(summary)} Press 1 to accept this call.</Say>
  </Gather>
  <Say>No confirmation received. Goodbye.</Say>
  <Hangup/>
</Response>`;
      } else {
        twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>PressZero handoff. ${xmlEscape(summary)}</Say>
</Response>`;
      }
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(twiml);
      return;
    }

    // Handle user keypad confirmation ("Press 1 to accept") — prevents voicemail from bridging
    const whisperConfirmMatch = url.pathname.match(/^\/whisper-confirm\/([^/]+)$/);
    if (whisperConfirmMatch && req.method === 'POST') {
      const callId = decodeURIComponent(whisperConfirmMatch[1]);
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const digits = params.get('Digits') || '';
        const record = callsMap.get(callId);
        if (record) {
          record.events.push({ time: new Date().toISOString(), type: 'handoff_confirm', digits });
          saveCallLog(record);
        }
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        if (digits === '1') {
          // Empty <Response/> immediately bridges the user and the rep
          res.end('<?xml version="1.0" encoding="UTF-8"?><Response/>');
        } else {
          res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say>Call declined. Goodbye.</Say><Hangup/></Response>');
        }
      });
      return;
    }

    // Called by Twilio after the <Dial> transfer leg completes (or times out)
    const transferResultMatch = url.pathname.match(/^\/transfer-result\/([^/]+)$/);
    if (transferResultMatch && req.method === 'POST') {
      const callId = decodeURIComponent(transferResultMatch[1]);
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const dialStatus = params.get('DialCallStatus') || 'unknown';
        const record = callsMap.get(callId);
        let twiml = '<?xml version="1.0" encoding="UTF-8"?><Response/>';
        if (record) {
          record.transferStatus = dialStatus;
          record.transferPending = false;
          record.events.push({ time: new Date().toISOString(), type: 'transfer_result', dialStatus });
          console.log(`[CALL ${callId}] Transfer dial status: ${dialStatus}`);
          if (['no-answer', 'busy', 'failed', 'canceled'].includes(dialStatus)) {
            twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Sorry, ${xmlEscape(record.callerName || 'the caller')} is not available right now and will call back. Goodbye.</Say>
  <Hangup/>
</Response>`;
          }
          record.endedAt = new Date().toISOString();
          const paths = saveCallLog(record);
          if (onCallDone) onCallDone(record, paths);
        }
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(twiml);
      });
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
      attachGeminiBridge({
        twilioWs: ws,
        callRecord,
        apiKey: geminiApiKey,
        model: callRecord.model || model,
        voice: callRecord.voice || voice,
        handoffTo: callRecord.handoffTo || '',
        onHangupRequested: async (callSid) => {
          if (twilioClient && callSid) {
            try {
              await twilioClient.calls(callSid).update({ status: 'completed' });
            } catch (err) {
              console.error(`[CALL ${callId}] Hangup error:`, err.message);
            }
          }
        },
        onTransferRequested: async (callSid) => {
          if (twilioClient && callSid) {
            const transferUrl = `${getHttpBaseUrl()}/transfer/${encodeURIComponent(callId)}`;
            console.log(`[CALL ${callId}] Redirecting Twilio call ${callSid} -> ${transferUrl}`);
            try {
              await twilioClient.calls(callSid).update({ url: transferUrl, method: 'POST' });
            } catch (err) {
              console.error(`[CALL ${callId}] Transfer error:`, err.message);
              callRecord.transferPending = false;
              callRecord.errors.push({ time: new Date().toISOString(), source: 'transfer', message: err.message });
              const paths = saveCallLog(callRecord);
              if (onCallDone) onCallDone(callRecord, paths);
            }
          }
        },
        onUpdate: (record) => {
          saveCallLog(record);
        },
        onFinished: (record) => {
          const paths = saveCallLog(record);
          // Keep server + tunnel alive while Twilio handles /transfer, /whisper, and /transfer-result
          if (!record.transferPending && onCallDone) {
            onCallDone(record, paths);
          }
        },
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        wss,
        port,
        close: () =>
          new Promise((r) => {
            wss.close(() => server.close(() => r()));
          }),
      });
    });
  });
}
