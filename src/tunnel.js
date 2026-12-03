import { spawn } from 'node:child_process';

/**
 * Public HTTPS route for Twilio. Named cloudflared when CLOUDFLARE_TUNNEL_TOKEN
 * is set (URL is PUBLIC_URL). Otherwise a Cloudflare Quick Tunnel, then localhost.run.
 * The token is passed to cloudflared and is not written to the returned object or logs.
 */

export async function waitForTunnelReady(publicUrl, { timeoutMs = 25000, fetchImpl = fetch } = {}) {
  const healthUrl = `${publicUrl.replace(/\/$/, '')}/health`;
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(healthUrl);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err.message;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Tunnel ${healthUrl} did not become healthy within ${timeoutMs / 1000}s (last error: ${lastErr})`);
}

export function startNamedCloudflaredTunnel(token, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawnImpl('cloudflared', ['tunnel', '--no-autoupdate', 'run', '--token', token], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new Error(`Failed to start cloudflared (${err.message}). Install cloudflared or set PUBLIC_URL in .env.`));
      return;
    }
    const scrub = (chunk) => chunk.toString().split(token).join('[redacted]').trim();
    if (proc.stdout) proc.stdout.on('data', () => {});
    if (proc.stderr) {
      proc.stderr.on('data', (d) => {
        const line = scrub(d);
        if (line.includes('ERR') || line.includes('failed')) {
          console.error(`[cloudflared] ${line}`);
        }
      });
    }
    let settled = false;
    proc.on('error', (err) => {
      if (settled) {
        console.error(`[cloudflared] ${scrub(err.message || 'tunnel process error')}`);
        return;
      }
      settled = true;
      reject(new Error(`Failed to start cloudflared (${err.message}). Install cloudflared or set PUBLIC_URL in .env.`));
    });
    proc.on('spawn', () => {
      if (settled) return;
      settled = true;
      resolve({ proc });
    });
  });
}

export function startLocalhostRunTunnel(port, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    const proc = spawnImpl(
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

export function startCloudflaredTunnel(port, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    const proc = spawnImpl('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${port}`], {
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

/**
 * Start the tunnel the CLI uses.
 * `publicUrl` + `tunnelToken`: named cloudflared, URL stays `publicUrl`.
 * No URL: Quick Tunnel, then localhost.run.
 * URL and no token: use the URL, no process.
 * @returns {Promise<{ url: string, proc: import('node:child_process').ChildProcess | null }>}
 */
export async function startPublicTunnel({
  port,
  publicUrl = process.env.PUBLIC_URL || '',
  tunnelToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || '',
  spawnImpl = spawn,
  log = console.log,
  warn = console.warn,
} = {}) {
  let url = publicUrl || '';
  let proc = null;
  if (url && tunnelToken) {
    log(`Starting local server on port ${port} + Named Cloudflare Tunnel (${url})...`);
    const named = await startNamedCloudflaredTunnel(tunnelToken, spawnImpl);
    proc = named.proc;
  } else if (!url) {
    log(`Starting local server on port ${port} + Cloudflare Quick Tunnel...`);
    try {
      const tunnel = await startCloudflaredTunnel(port, spawnImpl);
      url = tunnel.url;
      proc = tunnel.proc;
    } catch (cfErr) {
      warn(`Cloudflare Quick Tunnel failed (${cfErr.message}). Falling back to localhost.run SSH tunnel...`);
      const fallback = await startLocalhostRunTunnel(port, spawnImpl);
      url = fallback.url;
      proc = fallback.proc;
    }
  }
  return { url, proc };
}
