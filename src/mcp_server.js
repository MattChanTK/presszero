#!/usr/bin/env node
/**
 * Stdio MCP Server for ai-phone-caller.
 * Zero extra dependencies — speaks MCP JSON-RPC 2.0 over stdin/stdout so any
 * MCP-compatible agent (Antigravity, Claude Code, Cursor, Codex, etc.) can
 * place outbound AI phone calls and inspect call transcripts as native tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DIR = path.resolve(__dirname, '..');
const LOGS_DIR = process.env.PRESSZERO_LOGS_DIR || path.join(PROJECT_DIR, 'logs');
const CALL_SCRIPT = process.env.PRESSZERO_CALL_SCRIPT || path.join(PROJECT_DIR, 'src', 'call.js');

const SERVER_INFO = {
  name: 'presszero',
  version: '0.1.0',
};

const TOOLS = [
  {
    name: 'place_phone_call',
    description:
      'Place a real outbound AI phone call using Twilio Media Streams + Gemini Live API (with automatic IVR DTMF navigation, hold patience, and saved transcripts). SAFETY: Always show the user the exact `to` number, `goal`, and context facts and obtain explicit approval before calling with dry_run=false. Never include SSNs, full card/bank numbers, or passwords.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Destination phone number in E.164 format (e.g. "+15551234567").',
        },
        goal: {
          type: 'string',
          description: 'Clear objective for the AI caller.',
        },
        context: {
          type: 'string',
          description: 'Optional inline reference facts to share ONLY if explicitly asked.',
        },
        context_file: {
          type: 'string',
          description: 'Optional absolute path to a markdown/text brief file.',
        },
        caller_name: {
          type: 'string',
          description: 'Name the AI is calling on behalf of (defaults to env CALLER_NAME or "the caller").',
        },
        voice: {
          type: 'string',
          description: 'Gemini Live voice override (e.g. "Charon", "Kore", "Aoede"). Defaults to .env GEMINI_VOICE.',
        },
        language: {
          type: 'string',
          description: 'BCP-47 language the other person speaks (default en-US). Passed as --language.',
        },
        max_minutes: {
          type: 'number',
          description: 'Safety hangup timeout in minutes (default: 30).',
        },
        wait: {
          type: 'boolean',
          description:
            'If true, wait for the call to finish before returning (only for short calls < 2 min). Defaults to false: starts the call in the background, waits for Twilio to dial, and returns callId + live log path immediately so long holds never hit MCP timeouts.',
        },
        dry_run: {
          type: 'boolean',
          description: 'If true, validate config and print the system prompt without dialing.',
        },
      },
      required: ['to', 'goal'],
    },
  },
  {
    name: 'list_call_logs',
    description: 'List recent outbound AI phone call logs with timestamps, target numbers, goals, and summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum number of recent calls to return (default: 10).',
        },
      },
    },
  },
  {
    name: 'read_call_log',
    description: 'Read the full speaker-labeled Markdown transcript and metadata for a past call by call_id or filename.',
    inputSchema: {
      type: 'object',
      properties: {
        call_id: {
          type: 'string',
          description: 'Call ID (e.g. "8742e7cb57d2") or log filename.',
        },
      },
      required: ['call_id'],
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

function buildCliArgsAndEnv(args) {
  const cliArgs = [CALL_SCRIPT, '--to', String(args.to), '--goal', String(args.goal)];
  if (args.context) cliArgs.push('--context', String(args.context));
  if (args.context_file) cliArgs.push('--context-file', String(args.context_file));
  if (args.caller_name) cliArgs.push('--caller-name', String(args.caller_name));
  if (args.voice) cliArgs.push('--voice', String(args.voice));
  if (args.language) cliArgs.push('--language', String(args.language));
  if (args.max_minutes) cliArgs.push('--max-minutes', String(args.max_minutes));
  if (args.dry_run) cliArgs.push('--dry-run');

  const localBin = process.env.HOME ? path.join(process.env.HOME, '.local', 'bin') : '';
  const env = {
    ...process.env,
    PATH: [localBin, process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].filter(Boolean).join(':'),
  };
  return { cliArgs, env };
}

function runCallCli(args) {
  return new Promise((resolve) => {
    const { cliArgs, env } = buildCliArgsAndEnv(args);
    const proc = spawn(process.execPath, cliArgs, {
      cwd: PROJECT_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));

    proc.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    proc.on('error', (err) => {
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}` });
    });
  });
}

// The call process outlives this request (and possibly this MCP server), so its
// stdout/stderr go to a file, never to pipes we own: once a pipe's reader closes,
// the child's next console.log fails with EPIPE and kills the live call.
function startCallDetached(args) {
  return new Promise((resolve) => {
    const { cliArgs, env } = buildCliArgsAndEnv(args);
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const launcherOutputPath = path.join(
      LOGS_DIR,
      `launcher-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.out`,
    );
    const launcherOutputFd = fs.openSync(launcherOutputPath, 'a');
    const proc = spawn(process.execPath, cliArgs, {
      cwd: PROJECT_DIR,
      env,
      detached: true,
      stdio: ['ignore', launcherOutputFd, launcherOutputFd],
    });
    fs.closeSync(launcherOutputFd);

    const readLauncherOutput = () => {
      try {
        return fs.readFileSync(launcherOutputPath, 'utf8');
      } catch {
        return '';
      }
    };

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(readinessPoller);
      clearTimeout(timer);
      proc.unref();
      resolve({ launcherOutputPath, ...result });
    };

    const timer = setTimeout(() => {
      finish({
        started: true,
        pid: proc.pid,
        stdout: readLauncherOutput().trim(),
        note: 'Call process launched; still initializing tunnel/Twilio. Check list_call_logs shortly.',
      });
    }, 30000);

    const readinessPoller = setInterval(() => {
      const output = readLauncherOutput();
      const callIdMatch = output.match(/callId=([a-f0-9]+)/i);
      const sidMatch = output.match(/Twilio Call SID:\s*(CA[a-f0-9]+)/i);
      const logMatch = output.match(/Live transcript:\s*(.+\.md)/);
      if (sidMatch && logMatch) {
        finish({
          started: true,
          pid: proc.pid,
          callId: callIdMatch ? callIdMatch[1] : null,
          callSid: sidMatch[1],
          mdPath: logMatch[1].trim(),
          stdout: output.trim(),
        });
      }
    }, 250);

    proc.on('exit', (code) => {
      finish({ started: false, code, stdout: readLauncherOutput().trim(), stderr: '' });
    });
    proc.on('error', (err) => {
      finish({ started: false, code: 1, stdout: readLauncherOutput().trim(), stderr: err.message });
    });
  });
}

function listLogs(limit = 10) {
  if (!fs.existsSync(LOGS_DIR)) return [];
  const files = fs
    .readdirSync(LOGS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, Math.max(1, Number(limit) || 10));

  return files.map((file) => {
    const fullPath = path.join(LOGS_DIR, file);
    try {
      const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      return {
        callId: data.callId,
        status: data.status || (data.endedAt ? 'completed' : 'in_progress'),
        startedAt: data.startedAt,
        endedAt: data.endedAt,
        to: data.to,
        goal: data.goal,
        endReason: data.endReason || data.twilioStatus,
        summary: data.summary || null,
        transcriptTurns: Array.isArray(data.transcript) ? data.transcript.length : 0,
        errors: Array.isArray(data.errors) ? data.errors.map((e) => (e && e.message) || String(e)) : [],
        mdPath: fullPath.replace(/\.json$/, '.md'),
        jsonPath: fullPath,
      };
    } catch {
      return { file, error: 'Failed to parse JSON' };
    }
  });
}

function readLog(callId) {
  if (!fs.existsSync(LOGS_DIR)) {
    throw new Error('No call logs directory found yet.');
  }
  const needle = String(callId).trim();
  const files = fs.readdirSync(LOGS_DIR).filter((f) => f.endsWith('.md')).sort().reverse();
  const match = files.find((f) => f === needle || f.includes(needle));
  if (!match) {
    throw new Error(`No call log found matching "${needle}".`);
  }
  const mdPath = path.join(LOGS_DIR, match);
  return {
    mdPath,
    content: fs.readFileSync(mdPath, 'utf8'),
  };
}

async function handleToolCall(name, args = {}) {
  if (name === 'place_phone_call') {
    if (!args.to || !args.goal) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Both `to` and `goal` are required.' }],
      };
    }

    // Dry runs or explicit wait=true run synchronously
    if (args.dry_run || args.wait === true) {
      const { code, stdout, stderr } = await runCallCli(args);
      const mdMatch = stdout.match(/Saved transcript:\s*(.+\.md)/);
      let outputText = stdout.trim();
      if (mdMatch && fs.existsSync(mdMatch[1].trim())) {
        const mdContent = fs.readFileSync(mdMatch[1].trim(), 'utf8');
        outputText += `\n\n--- SAVED TRANSCRIPT (${mdMatch[1].trim()}) ---\n${mdContent}`;
      }
      if (stderr.trim()) {
        outputText += `\n\n--- STDERR ---\n${stderr.trim()}`;
      }
      return {
        isError: code !== 0,
        content: [{ type: 'text', text: outputText || `Process exited with code ${code}` }],
      };
    }

    // Default for live calls: start detached so long holds never hit MCP tool timeouts
    const started = await startCallDetached(args);
    if (!started.started) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Failed to start call (exit ${started.code}):\n${started.stderr || started.stdout}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              status: 'in_progress',
              callId: started.callId || null,
              callSid: started.callSid || null,
              pid: started.pid,
              mdPath: started.mdPath || null,
              launcherOutputPath: started.launcherOutputPath,
              note:
                started.note ||
                'Call is live in the background. Use `read_call_log` with `call_id` (or `list_call_logs`) at any time to check live progress and final results.',
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'list_call_logs') {
    const logs = listLogs(args.limit);
    return {
      content: [{ type: 'text', text: JSON.stringify(logs, null, 2) }],
    };
  }

  if (name === 'read_call_log') {
    if (!args.call_id) {
      return {
        isError: true,
        content: [{ type: 'text', text: '`call_id` is required.' }],
      };
    }
    const { mdPath, content } = readLog(args.call_id);
    return {
      content: [{ type: 'text', text: `File: ${mdPath}\n\n${content}` }],
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    } else if (method === 'ping') {
      sendResult(id, {});
    } else if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments);
      sendResult(id, result);
    } else {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err.message || 'Internal error');
  }
});
