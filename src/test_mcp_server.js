import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = path.join(__dirname, 'mcp_server.js');

function startMcp(logsDir, extraEnv = {}) {
  const proc = spawn(process.execPath, [MCP_SCRIPT], {
    env: { ...process.env, PRESSZERO_LOGS_DIR: logsDir, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d.toString()));

  let nextId = 1;
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id}). stderr: ${stderr}`));
      }, 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const sendRaw = (line) => proc.stdin.write(line + '\n');

  const close = () =>
    new Promise((resolve) => {
      rl.close();
      proc.on('close', (code) => resolve({ code, stderr }));
      proc.stdin.end();
    });

  return { call, sendRaw, close };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'presszero-mcp-test-'));
const missingLogsDir = path.join(tmpRoot, 'does-not-exist');

try {
  // 1. Protocol & empty/missing logsDir checks
  {
    const mcp = startMcp(missingLogsDir);

    const init = await mcp.call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'presszero');
    assert.ok(init.result.capabilities.tools);

    // Malformed JSON and notification (no id) must not crash or break framing
    mcp.sendRaw('not-json{{{');
    mcp.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

    const ping = await mcp.call('ping');
    assert.deepEqual(ping.result, {});

    const listed = await mcp.call('tools/list');
    assert.deepEqual(
      listed.result.tools.map((t) => t.name),
      ['place_phone_call', 'list_call_logs', 'read_call_log']
    );

    const unknownMethod = await mcp.call('bogus/method');
    assert.equal(unknownMethod.error.code, -32601);

    const emptyLogs = await mcp.call('tools/call', { name: 'list_call_logs', arguments: {} });
    assert.deepEqual(JSON.parse(emptyLogs.result.content[0].text), []);

    const missingDirRead = await mcp.call('tools/call', {
      name: 'read_call_log',
      arguments: { call_id: 'abc' },
    });
    assert.equal(missingDirRead.error.code, -32603);

    const { code } = await mcp.close();
    assert.equal(code, 0);
  }

  // 2. Populated logsDir + tool validation checks
  {
    const logsDir = path.join(tmpRoot, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    fs.writeFileSync(
      path.join(logsDir, '2026-12-01T08-00-00Z_aaa111.json'),
      JSON.stringify({
        callId: 'aaa111',
        startedAt: '2026-12-01T08:00:00Z',
        endedAt: '2026-12-01T08:02:00Z',
        to: '+15550001111',
        goal: 'Older call',
        endReason: 'completed',
        transcript: [{ speaker: 'AI', text: 'Hi' }],
      })
    );
    fs.writeFileSync(
      path.join(logsDir, '2026-12-01T08-00-00Z_aaa111.md'),
      '# Call aaa111\n\n**AI:** Hi\n'
    );

    fs.writeFileSync(
      path.join(logsDir, '2026-12-01T09-00-00Z_bbb222.json'),
      JSON.stringify({
        callId: 'bbb222',
        startedAt: '2026-12-01T09:00:00Z',
        to: '+15550002222',
        goal: 'Newer call',
        transcript: [],
      })
    );
    fs.writeFileSync(
      path.join(logsDir, '2026-12-01T09-00-00Z_bbb222.md'),
      '# Call bbb222\n\nIn progress\n'
    );

    fs.writeFileSync(path.join(logsDir, '2026-12-01T07-00-00Z_corrupt.json'), '{bad json');

    const mcp = startMcp(logsDir);

    const listAll = await mcp.call('tools/call', {
      name: 'list_call_logs',
      arguments: { limit: 10 },
    });
    const entries = JSON.parse(listAll.result.content[0].text);
    assert.equal(entries.length, 3);
    assert.equal(entries[0].callId, 'bbb222');
    assert.equal(entries[0].status, 'in_progress');
    assert.equal(entries[1].callId, 'aaa111');
    assert.equal(entries[1].status, 'completed');
    assert.equal(entries[1].transcriptTurns, 1);
    assert.equal(entries[2].error, 'Failed to parse JSON');

    const listLimited = await mcp.call('tools/call', {
      name: 'list_call_logs',
      arguments: { limit: 1 },
    });
    assert.equal(JSON.parse(listLimited.result.content[0].text).length, 1);

    const readById = await mcp.call('tools/call', {
      name: 'read_call_log',
      arguments: { call_id: 'aaa111' },
    });
    assert.match(readById.result.content[0].text, /\*\*AI:\*\* Hi/);

    const readMissingParam = await mcp.call('tools/call', {
      name: 'read_call_log',
      arguments: {},
    });
    assert.equal(readMissingParam.result.isError, true);

    const readNotFound = await mcp.call('tools/call', {
      name: 'read_call_log',
      arguments: { call_id: 'zzz999' },
    });
    assert.equal(readNotFound.error.code, -32603);

    const missingCallArgs = await mcp.call('tools/call', {
      name: 'place_phone_call',
      arguments: { to: '+15551234567' },
    });
    assert.equal(missingCallArgs.result.isError, true);

    const unknownTool = await mcp.call('tools/call', {
      name: 'nope',
      arguments: {},
    });
    assert.equal(unknownTool.result.isError, true);

    const { code } = await mcp.close();
    assert.equal(code, 0);
  }

  // 3. A detached call keeps running (and logging) after the tool returns and the MCP server exits
  {
    const logsDir = path.join(tmpRoot, 'detached-logs');
    const survivedMarkerPath = path.join(tmpRoot, 'fake-call-survived');
    const fakeCallScriptPath = path.join(tmpRoot, 'fake_call.js');
    fs.writeFileSync(
      fakeCallScriptPath,
      `import fs from 'node:fs';
console.log('callId=abc123');
console.log('Twilio Call SID: CA0123456789abcdef');
console.log('Live transcript: /tmp/fake_abc123.md');
const ticker = setInterval(() => console.log('still on the call'), 50);
setTimeout(() => {
  clearInterval(ticker);
  fs.writeFileSync(${JSON.stringify(survivedMarkerPath)}, 'yes');
}, 1500);
`
    );

    const mcp = startMcp(logsDir, { PRESSZERO_CALL_SCRIPT: fakeCallScriptPath });
    const placed = await mcp.call('tools/call', {
      name: 'place_phone_call',
      arguments: { to: '+15551234567', goal: 'Test' },
    });
    assert.notEqual(placed.result.isError, true, placed.result.content[0].text);
    const placedBody = JSON.parse(placed.result.content[0].text);
    assert.equal(placedBody.status, 'in_progress');
    assert.equal(placedBody.callId, 'abc123');
    assert.equal(placedBody.callSid, 'CA0123456789abcdef');
    await mcp.close();

    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.ok(
      fs.existsSync(survivedMarkerPath),
      'fake call process died after the tool returned'
    );
  }

  console.log('All MCP server tests passed!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
