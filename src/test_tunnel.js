import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startPublicTunnel } from './tunnel.js';

function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
  };
  return proc;
}

const token = 'tunnel-token-value';

{
  const logs = [];
  const proc = fakeProc();
  const tunnel = await startPublicTunnel({
    port: 8787,
    publicUrl: 'https://calls.example.test',
    tunnelToken: token,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    spawnImpl: (cmd, args) => {
      assert.equal(cmd, 'cloudflared');
      assert.ok(args.includes('--token'));
      assert.ok(args.includes(token));
      queueMicrotask(() => proc.emit('spawn'));
      return proc;
    },
  });
  assert.equal(tunnel.url, 'https://calls.example.test');
  assert.equal(tunnel.proc, proc);
  assert.equal(logs.join('\n').includes(token), false);
  assert.match(logs.join('\n'), /Named Cloudflare Tunnel/);

  const errors = [];
  const orig = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    proc.stderr.emit('data', Buffer.from(`ERR failed ${token}\n`));
  } finally {
    console.error = orig;
  }
  assert.equal(errors.join('\n').includes(token), false);
  assert.match(errors.join('\n'), /\[redacted\]/);
}

{
  const logs = [];
  let spawned = false;
  const tunnel = await startPublicTunnel({
    port: 8787,
    publicUrl: 'https://already.example.test',
    tunnelToken: '',
    log: (line) => logs.push(line),
    spawnImpl: () => {
      spawned = true;
      return fakeProc();
    },
  });
  assert.equal(spawned, false);
  assert.equal(tunnel.proc, null);
  assert.equal(tunnel.url, 'https://already.example.test');
  assert.equal(logs.length, 0);
}

{
  const proc = fakeProc();
  const pending = startPublicTunnel({
    port: 8787,
    publicUrl: '',
    tunnelToken: '',
    log: () => {},
    warn: () => {},
    spawnImpl: (cmd, args) => {
      assert.equal(cmd, 'cloudflared');
      assert.ok(args.includes('--url'));
      queueMicrotask(() => proc.stderr.emit('data', Buffer.from('https://demo.trycloudflare.com\n')));
      return proc;
    },
  });
  const tunnel = await pending;
  assert.equal(tunnel.url, 'https://demo.trycloudflare.com');
  assert.equal(tunnel.proc, proc);
}

{
  const warns = [];
  const ssh = fakeProc();
  const tunnel = await startPublicTunnel({
    port: 8787,
    publicUrl: '',
    tunnelToken: '',
    log: () => {},
    warn: (line) => warns.push(line),
    spawnImpl: (cmd) => {
      if (cmd === 'cloudflared') {
        const proc = fakeProc();
        queueMicrotask(() => proc.emit('error', new Error('not found')));
        return proc;
      }
      assert.equal(cmd, 'ssh');
      queueMicrotask(() => ssh.stdout.emit('data', Buffer.from('https://abc.lhr.life\n')));
      return ssh;
    },
  });
  assert.equal(tunnel.url, 'https://abc.lhr.life');
  assert.equal(tunnel.proc, ssh);
  assert.match(warns.join('\n'), /localhost\.run/);
}

{
  const proc = fakeProc();
  const pending = startPublicTunnel({
    port: 8787,
    publicUrl: 'https://calls.example.test',
    tunnelToken: token,
    log: () => {},
    warn: () => {},
    spawnImpl: () => {
      queueMicrotask(() => proc.emit('error', new Error('not found')));
      return proc;
    },
  });
  await assert.rejects(pending, /Failed to start cloudflared/);
}

console.log('Tunnel autostart passed.');
