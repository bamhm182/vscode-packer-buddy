// Gives each VM's VNC port a websockify + noVNC web server. Reuses a websockify that is
// already running for that port (started by hand, by an LLM, or by another code-server
// window); otherwise starts one on a free loopback port and stops it when it is released.
'use strict';

const net = require('net');
const { spawn } = require('child_process');
const { findWebsockifies } = require('./discovery');

const LOOPBACK = new Set(['', 'localhost', '127.0.0.1', '0.0.0.0', '::', '::1', '[::]', '[::1]']);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setTimeout(500);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
  });
}

async function waitForPort(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await canConnect(port)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

class WebsockifyManager {
  /**
   * @param {{ websockifyPath: () => string, novncPath: () => string, log: (msg: string) => void }} opts
   */
  constructor(opts) {
    this.opts = opts;
    /** vncPort -> { port, pid, child?, owned, refs:Set<string> } */
    this.proxies = new Map();
  }

  /** Returns the local web port serving noVNC for this VNC port, starting websockify if needed. */
  async acquire(vncPort, holder) {
    let entry = this.proxies.get(vncPort);
    if (entry && !isAlive(entry.pid)) {
      this.opts.log(`websockify for VNC ${vncPort} (pid ${entry.pid}) is gone; replacing it`);
      this.proxies.delete(vncPort);
      entry = undefined;
    }
    if (!entry) {
      entry = this._findExisting(vncPort) || (await this._start(vncPort));
      this.proxies.set(vncPort, entry);
    }
    entry.refs.add(holder);
    return entry.port;
  }

  /** Drops a holder's claim; websockify processes this window started are stopped when unused. */
  release(vncPort, holder) {
    const entry = this.proxies.get(vncPort);
    if (!entry) return;
    entry.refs.delete(holder);
    if (entry.refs.size === 0) {
      this.proxies.delete(vncPort);
      if (entry.owned) this._stop(entry, 'no longer viewed');
    }
  }

  dispose() {
    for (const entry of this.proxies.values()) if (entry.owned) this._stop(entry, 'extension shutting down');
    this.proxies.clear();
  }

  _findExisting(vncPort) {
    const found = findWebsockifies().find(
      (w) => w.targetPort === vncPort && LOOPBACK.has(w.targetHost) && LOOPBACK.has(w.listenHost)
    );
    if (!found) return null;
    this.opts.log(`Reusing websockify pid ${found.pid} on port ${found.listenPort} for VNC ${vncPort}`);
    return { port: found.listenPort, pid: found.pid, owned: false, refs: new Set() };
  }

  async _start(vncPort) {
    const port = await freePort();
    const bin = this.opts.websockifyPath();
    const args = ['--web', this.opts.novncPath(), `127.0.0.1:${port}`, `127.0.0.1:${vncPort}`];
    this.opts.log(`Starting: ${bin} ${args.join(' ')}`);
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const spawnError = new Promise((_, reject) => child.once('error', reject));
    const onOutput = (buf) => {
      for (const line of buf.toString().split('\n')) if (line.trim()) this.opts.log(`[websockify ${port}] ${line}`);
    };
    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);
    child.once('exit', (code, sig) => this.opts.log(`websockify on port ${port} exited (${sig || code})`));

    const ready = await Promise.race([waitForPort(port, 8000), spawnError]);
    if (!ready) {
      child.kill();
      throw new Error(`websockify did not start listening on 127.0.0.1:${port}`);
    }
    return { port, pid: child.pid, child, owned: true, refs: new Set() };
  }

  _stop(entry, why) {
    this.opts.log(`Stopping websockify on port ${entry.port} (${why})`);
    try {
      entry.child ? entry.child.kill() : process.kill(entry.pid);
    } catch {
      /* already gone */
    }
  }
}

module.exports = { WebsockifyManager };
