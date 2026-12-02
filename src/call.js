#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import twilio from 'twilio';
import { startBridgeServer, saveCallLog } from './server.js';
import {
  DEFAULT_GEMINI_LANGUAGE,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_VOICE,
  DEFAULT_MAX_MINUTES,
  DEFAULT_PORT,
} from './config.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function usage() {
  console.log(`Usage:
  node src/call.js --to "+15551234567" --goal "Check business hours and appointment availability" [options]

Options:
  --to <E.164>          Destination phone number (required, e.g. +15551234567)
  --goal <text>         Clear objective for the AI caller (required)
  --context <text>      Inline reference facts to answer rep questions
  --context-file <path> File containing reference facts (only shared if asked)
  --caller-name <name>  Name the AI is calling on behalf of (default: env CALLER_NAME or "the caller")
  --voice <name>        Gemini Live voice (default: env GEMINI_VOICE or Charon)
  --language <bcp47>    Caller language (default: env GEMINI_LANGUAGE or en-US)
  --model <name>        Gemini Live model (default: env GEMINI_LIVE_MODEL)
  --max-minutes <num>   Safety hangup timeout in minutes (default: 30)
  --public-url <url>    Override PUBLIC_URL (skips auto cloudflared tunnel)
  --dry-run             Validate config and print system prompt without calling
  --test-goaway-after <sec>  Test only. Fire the goAway handover after this many seconds (off if omitted)
  --test-goaway-every <sec>  Test only. Repeat that handover every N seconds
`);
}

async function waitForTunnelReady(publicUrl, timeoutMs = 25000) {
  const healthUrl = `${publicUrl.replace(/\/$/, '')}/health`;
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err.message;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Tunnel ${healthUrl} did not become healthy within ${timeoutMs / 1000}s (last error: ${lastErr})`);
}

function startNamedCloudflaredTunnel(token) {
  const proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', 'run', '--token', token], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => {
    const line = d.toString().trim();
    if (line.includes('ERR') || line.includes('failed')) {
      console.error(`[cloudflared] ${line}`);
    }
  });
  return { proc };
}

function startLocalhostRunTunnel(port) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'ssh',
      [
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ExitOnForwardFailure=yes',
        '-R', `80:127.0.0.1:${port}`,
        'nokey@localhost.run',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        proc.kill();
        reject(new Error('Timed out waiting for localhost.run tunnel URL (20s).'));
      }
    }, 20000);

    const onOutput = (data) => {
      const text = data.toString();
      const match = text.match(/https:\/\/[a-z0-9-]+\.lhr\.life/i);
      if (match && !resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({ url: match[0], proc });
      }
    };

    proc.stdout.on('data', onOutput);
    proc.stderr.on('data', onOutput);
    proc.on('error', (err) => {
      if (!resolved) {
        clearTimeout(timeout);
        reject(new Error(`Failed to start localhost.run ssh tunnel (${err.message}).`));
      }
    });
  });
}

function startCloudflaredTunnel(port) {
  return new Promise((resolve, reject) => {
    const proc = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        proc.kill();
        reject(new Error('Timed out waiting for cloudflared tunnel URL (20s).'));
      }
    }, 20000);

    const onOutput = (data) => {
      const text = data.toString();
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({ url: match[0], proc });
      }
    };

    proc.stdout.on('data', onOutput);
    proc.stderr.on('data', onOutput);
    proc.on('error', (err) => {
      if (!resolved) {
        clearTimeout(timeout);
        reject(
          new Error(
            `Failed to start cloudflared (${err.message}). Install cloudflared or set PUBLIC_URL in .env.`
          )
        );
      }
    });
  });
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.to || !args.goal) {
    usage();
    process.exit(args.help ? 0 : 1);
  }

  let context = args.context || '';
  if (args['context-file']) {
    const fileText = fs.readFileSync(args['context-file'], 'utf8');
    context = context ? `${context}\n\n${fileText}` : fileText;
  }

  const geminiApiKey = process.env.GEMINI_API_KEY;
  const twilioSid = process.env.TWILIO_ACCOUNT_SID;
  const twilioToken = process.env.TWILIO_AUTH_TOKEN;
  const twilioFrom = process.env.TWILIO_FROM_NUMBER;
  const model = args.model || process.env.GEMINI_LIVE_MODEL || DEFAULT_GEMINI_LIVE_MODEL;
  const voice = args.voice || process.env.GEMINI_VOICE || DEFAULT_GEMINI_VOICE;
  const language = args.language || process.env.GEMINI_LANGUAGE || DEFAULT_GEMINI_LANGUAGE;
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const maxMinutes = Number(args['max-minutes'] || DEFAULT_MAX_MINUTES);
  const callerName = args['caller-name'] || process.env.CALLER_NAME || 'the caller';
  const testGoAwayAfterSec = Number(args['test-goaway-after'] || process.env.TEST_GOAWAY_AFTER || 0);
  const testGoAwayEverySec = Number(args['test-goaway-every'] || process.env.TEST_GOAWAY_EVERY || 0);
  const testGoAwayAfterMs = testGoAwayAfterSec > 0 ? testGoAwayAfterSec * 1000 : testGoAwayEverySec > 0 ? testGoAwayEverySec * 1000 : 0;
  const testGoAwayEveryMs = testGoAwayEverySec > 0 ? testGoAwayEverySec * 1000 : 0;

  if (args['dry-run']) {
    const { buildSystemPrompt } = await import('presszero/gemini-bridge');
    console.log('=== DRY RUN ===');
    console.log(`To: ${args.to}`);
    console.log(`From: ${twilioFrom || '(not set)'}`);
    console.log(`Model: ${model} | Voice: ${voice} | Language: ${language}`);
    console.log(`GEMINI_API_KEY: ${geminiApiKey ? 'set' : 'MISSING'}`);
    console.log(`TWILIO_ACCOUNT_SID: ${twilioSid ? 'set' : 'MISSING'}`);
    console.log(`TWILIO_AUTH_TOKEN: ${twilioToken ? 'set' : 'MISSING'}`);
    console.log('\n--- System Prompt ---\n');
    console.log(buildSystemPrompt({ goal: args.goal, context, callerName, language }));
    return;
  }

  const missing = [];
  if (!geminiApiKey) missing.push('GEMINI_API_KEY');
  if (!twilioSid) missing.push('TWILIO_ACCOUNT_SID');
  if (!twilioToken) missing.push('TWILIO_AUTH_TOKEN');
  if (!twilioFrom) missing.push('TWILIO_FROM_NUMBER');
  if (missing.length) {
    console.error(`Missing required environment variables in .env: ${missing.join(', ')}`);
    process.exit(1);
  }

  const twilioClient = twilio(twilioSid, twilioToken);
  const callsMap = new Map();
  const callId = crypto.randomBytes(6).toString('hex');

  let tunnelProc = null;
  let publicUrl = args['public-url'] || process.env.PUBLIC_URL || '';

  let resolveDone;
  let doneFired = false;
  const donePromise = new Promise((r) => (resolveDone = r));

  const callRecord = {
    callId,
    to: args.to,
    from: twilioFrom,
    callerName,
    goal: args.goal,
    context,
    model,
    voice,
    language,
    startedAt: new Date().toISOString(),
    connectedAt: null,
    endedAt: null,
    callSid: null,
    streamSid: null,
    twilioStatus: 'initiating',
    endReason: null,
    summary: null,
    transcript: [],
    events: [],
    errors: [],
  };
  callsMap.set(callId, callRecord);

  // Start local bridge ONCE (never close/restart while cloudflared is attached)
  const bridge = await startBridgeServer({
    port,
    getPublicUrl: () => publicUrl,
    geminiApiKey,
    model,
    voice,
    language,
    testGoAwayAfterMs,
    testGoAwayEveryMs,
    twilioClient,
    callsMap,
    onCallDone: (record, paths) => {
      if (!doneFired) {
        doneFired = true;
        resolveDone({ record, paths });
      }
    },
  });

  const cfTunnelToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || '';

  if (publicUrl && cfTunnelToken) {
    console.log(`Starting local server on port ${port} + Named Cloudflare Tunnel (${publicUrl})...`);
    const tunnel = startNamedCloudflaredTunnel(cfTunnelToken);
    tunnelProc = tunnel.proc;
  } else if (!publicUrl) {
    console.log(`Starting local server on port ${port} + Cloudflare Quick Tunnel...`);
    try {
      const tunnel = await startCloudflaredTunnel(port);
      publicUrl = tunnel.url;
      tunnelProc = tunnel.proc;
    } catch (cfErr) {
      console.warn(`Cloudflare Quick Tunnel failed (${cfErr.message}). Falling back to localhost.run SSH tunnel...`);
      const fallback = await startLocalhostRunTunnel(port);
      publicUrl = fallback.url;
      tunnelProc = fallback.proc;
    }
  }

  console.log(`Bridge live at ${publicUrl} (verifying tunnel reachability...)`);
  try {
    await waitForTunnelReady(publicUrl);
  } catch (err) {
    if (tunnelProc) tunnelProc.kill();
    await bridge.close();
    throw err;
  }
  console.log(`Tunnel healthy! Dialing ${args.to} from ${twilioFrom} (callId=${callId})...`);

  // Pre-connect Gemini Live while Twilio dials/rings so it's ready before answer
  bridge.preconnect(callId);

  const cleanPublic = publicUrl.replace(/\/$/, '');
  const call = await twilioClient.calls.create({
    to: args.to,
    from: twilioFrom,
    url: `${cleanPublic}/twiml/${callId}`,
    statusCallback: `${cleanPublic}/status/${callId}`,
    statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    statusCallbackMethod: 'POST',
    timeLimit: Math.max(60, Math.round(maxMinutes * 60)),
  });

  callRecord.callSid = call.sid;
  const initialPaths = saveCallLog(callRecord);
  console.log(`Twilio Call SID: ${call.sid} (press Ctrl+C to hang up immediately)`);
  console.log(`Live transcript: ${initialPaths.mdPath}`);

  // Safety net: poll Twilio every 20s in case a webhook failed so call.js never hangs forever
  const statusPoll = setInterval(async () => {
    if (doneFired || !callRecord.callSid) return;
    try {
      const latest = await twilioClient.calls(callRecord.callSid).fetch();
      if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(latest.status)) {
        callRecord.twilioStatus = latest.status;
        if (!callRecord.endedAt) callRecord.endedAt = new Date().toISOString();
        const paths = saveCallLog(callRecord);
        if (!doneFired) {
          doneFired = true;
          resolveDone({ record: callRecord, paths });
        }
      }
    } catch {}
  }, 20000);
  statusPoll.unref();

  const shutdown = async () => {
    if (callRecord.callSid && !callRecord.endedAt) {
      console.log('\nHanging up call...');
      try {
        await twilioClient.calls(callRecord.callSid).update({ status: 'completed' });
      } catch {}
    }
    if (tunnelProc) tunnelProc.kill();
    await bridge.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const { record, paths } = await donePromise;
  console.log('\n=== CALL FINISHED ===');
  if (record.summary) {
    console.log('\nSummary:\n' + record.summary);
  }
  console.log(`\nSaved transcript: ${paths.mdPath}`);
  console.log(`Saved JSON log:   ${paths.jsonPath}`);

  if (tunnelProc) tunnelProc.kill();
  await bridge.close();
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
