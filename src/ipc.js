// Unix-socket control channel for the `packer-buddy` CLI, so an LLM (or you) in a terminal can list
// builds and open tabs. Each code-server window listens on its own socket in SOCKET_DIR; the
// window's terminals get PACKER_BUDDY_SOCKET pointing at it.
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SOCKET_DIR = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'packer-buddy');

function removeStaleSockets() {
  let entries = [];
  try {
    entries = fs.readdirSync(SOCKET_DIR);
  } catch {
    return;
  }
  for (const f of entries) {
    const m = /^(\d+)\.sock$/.exec(f);
    if (!m) continue;
    try {
      process.kill(Number(m[1]), 0);
    } catch (e) {
      if (e.code === 'ESRCH') fs.rmSync(path.join(SOCKET_DIR, f), { force: true });
    }
  }
}

/**
 * @param {(req: object) => Promise<object>} handler returns the response object
 * @param {(msg: string) => void} log
 * @returns {{ path: string, dispose: () => void }}
 */
function startServer(handler, log) {
  fs.mkdirSync(SOCKET_DIR, { recursive: true, mode: 0o700 });
  removeStaleSockets();
  const sockPath = path.join(SOCKET_DIR, `${process.pid}.sock`);
  fs.rmSync(sockPath, { force: true });

  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', async (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = '';
      let res;
      try {
        res = await handler(JSON.parse(line));
      } catch (e) {
        res = { ok: false, error: String(e.message || e) };
      }
      conn.end(JSON.stringify(res) + '\n');
    });
    conn.on('error', () => {});
  });
  server.on('error', (e) => log(`control socket error: ${e.message}`));
  server.listen(sockPath, () => {
    fs.chmodSync(sockPath, 0o600);
    log(`Listening for packer-buddy on ${sockPath}`);
  });

  return {
    path: sockPath,
    dispose() {
      server.close();
      fs.rmSync(sockPath, { force: true });
    },
  };
}

module.exports = { startServer, SOCKET_DIR };
