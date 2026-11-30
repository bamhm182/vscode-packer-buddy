// Proxies remote VM consoles through this machine, so the browser only needs to reach
// code-server: a local web server serves noVNC, and each noVNC connection is bridged to the VM's
// console websocket.
//  - Proxmox: the VM's vncwebsocket, opened with the build's API token. Proxmox protects it with
//    VNC password auth (the password is the per-connection ticket), which the bridge answers
//    itself while telling noVNC no password is needed.
//  - vSphere / ESXi: a WebMKS ticket URL (wss://<host>/ticket/<ticket>), which speaks VNC and is
//    authorized by the ticket alone, so the bridge just passes the bytes through.
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const { api } = require('./proxmox');
const { vncAuthResponse } = require('./vncauth');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.oga': 'audio/ogg',
  '.mp3': 'audio/mpeg',
};

const RFB_VERSION = Buffer.from('RFB 003.008\n');

class ConsoleProxy {
  /**
   * @param {{ novncPath: () => string, log: (m: string) => void,
   *   target: (buildId: string) => ({ type: 'proxmox', creds, info }
   *     | { type: 'vsphere', insecure: boolean, connect: () => Promise<string> } | null),
   *   onScreen: (buildId: string, size: { width: number, height: number }) => void }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.server = null;
    this.portPromise = null;
  }

  /** Local port of the proxy (started on first use). */
  port() {
    if (!this.portPromise) {
      this.portPromise = new Promise((resolve, reject) => {
        this.wss = new WebSocket.Server({
          noServer: true,
          handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
        });
        this.server = http.createServer((req, res) => this._static(req, res));
        this.server.on('upgrade', (req, socket, head) => {
          const m = /\/websockify\/([^/?]+)/.exec(req.url || '');
          if (!m) return socket.destroy();
          this.wss.handleUpgrade(req, socket, head, (ws) => this._bridge(ws, decodeURIComponent(m[1])));
        });
        this.server.on('error', reject);
        this.server.listen(0, '127.0.0.1', () => {
          const { port } = this.server.address();
          this.opts.log(`Console proxy listening on 127.0.0.1:${port}`);
          resolve(port);
        });
      });
    }
    return this.portPromise;
  }

  dispose() {
    this.wss?.clients.forEach((c) => c.terminate());
    this.server?.close();
  }

  _static(req, res) {
    const root = this.opts.novncPath();
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const file = path.normalize(path.join(root, urlPath === '/' ? 'vnc.html' : urlPath));
    if (!file.startsWith(path.normalize(root + path.sep))) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }

  async _bridge(client, buildId) {
    const log = (m) => this.opts.log(`${buildId}: console: ${m}`);
    const fail = (why) => {
      log(why);
      client.close(1011, why.slice(0, 120));
      upstream?.terminate();
    };
    let upstream = null;
    const pendingFromClient = [];
    let clientBuf = Buffer.alloc(0);
    let upBuf = Buffer.alloc(0);
    let upState = 'version';
    let clientState = 'waiting'; // until Proxmox has accepted us
    let sawServerInit = false;

    client.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (clientState === 'piping') upstream.send(buf);
      else pendingFromClient.push(buf);
      if (clientState !== 'piping' && clientState !== 'waiting') onClientData();
    });
    client.on('close', () => upstream?.close());

    const t = this.opts.target(buildId);
    if (t?.type === 'vsphere') return this._passThrough(client, buildId, t, log);
    if (!t?.info || t.info.status !== 'running') return fail('the VM is not running');
    const { creds, info } = t;
    let proxy;
    try {
      proxy = await api(creds, 'POST', `/nodes/${encodeURIComponent(info.node)}/qemu/${info.vmid}/vncproxy`, { websocket: 1 });
    } catch (e) {
      return fail(`vncproxy failed: ${e.message}`);
    }
    const wsUrl =
      creds.url.replace(/^http/, 'ws') +
      `/nodes/${encodeURIComponent(info.node)}/qemu/${info.vmid}/vncwebsocket?port=${proxy.port}&vncticket=${encodeURIComponent(proxy.ticket)}`;
    upstream = new WebSocket(wsUrl, ['binary'], {
      rejectUnauthorized: !creds.insecure,
      headers: { Authorization: `PVEAPIToken=${creds.username}=${creds.token}` },
    });
    upstream.on('error', (e) => fail(`Proxmox websocket: ${e.message}`));
    upstream.on('close', () => client.close());

    const take = (n) => {
      if (upBuf.length < n) return null;
      const out = upBuf.subarray(0, n);
      upBuf = upBuf.subarray(n);
      return out;
    };

    // Proxmox side: version, security type 2 (VNC auth) with the ticket as password.
    upstream.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (upState === 'piping') {
        if (!sawServerInit && buf.length >= 4) {
          sawServerInit = true;
          this.opts.onScreen(buildId, { width: buf.readUInt16BE(0), height: buf.readUInt16BE(2) });
        }
        client.send(buf);
        return;
      }
      upBuf = Buffer.concat([upBuf, buf]);
      for (;;) {
        if (upState === 'version') {
          if (!take(12)) return;
          upstream.send(RFB_VERSION);
          upState = 'types';
        } else if (upState === 'types') {
          if (upBuf.length < 1 || upBuf.length < 1 + upBuf[0]) return;
          const n = take(1)[0];
          if (n === 0) return fail('Proxmox refused the VNC connection');
          const types = [...take(n)];
          if (types.includes(2)) {
            upstream.send(Buffer.from([2]));
            upState = 'challenge';
          } else if (types.includes(1)) {
            upstream.send(Buffer.from([1]));
            upState = 'result';
          } else {
            return fail(`no supported VNC security type (offered ${types.join(',')})`);
          }
        } else if (upState === 'challenge') {
          const ch = take(16);
          if (!ch) return;
          upstream.send(vncAuthResponse(proxy.ticket, ch));
          upState = 'result';
        } else if (upState === 'result') {
          const r = take(4);
          if (!r) return;
          if (r.readUInt32BE(0) !== 0) return fail('Proxmox rejected the VNC ticket');
          upState = 'piping';
          // Now greet noVNC: same version, security type None.
          clientState = 'version';
          client.send(RFB_VERSION);
          onClientData();
          return;
        }
      }
    });

    // noVNC side: version, choose None, then everything (ClientInit onward) goes to Proxmox.
    const onClientData = () => {
      if (pendingFromClient.length) {
        clientBuf = Buffer.concat([clientBuf, ...pendingFromClient]);
        pendingFromClient.length = 0;
      }
      for (;;) {
        if (clientState === 'version') {
          if (clientBuf.length < 12) return;
          clientBuf = clientBuf.subarray(12);
          client.send(Buffer.from([1, 1])); // one security type: None
          clientState = 'choice';
        } else if (clientState === 'choice') {
          if (clientBuf.length < 1) return;
          clientBuf = clientBuf.subarray(1);
          client.send(Buffer.from([0, 0, 0, 0])); // SecurityResult: OK
          clientState = 'piping';
          if (clientBuf.length) upstream.send(clientBuf);
          clientBuf = Buffer.alloc(0);
          return;
        } else {
          return;
        }
      }
    };
  }
}

ConsoleProxy.prototype._passThrough = async function (client, buildId, t, log) {
  const pending = [];
  let upstream = null;
  client.on('message', (data) => (upstream?.readyState === WebSocket.OPEN ? upstream.send(data) : pending.push(data)));
  client.on('close', () => upstream?.close());
  let url;
  try {
    url = await t.connect();
  } catch (e) {
    log(`console: no console ticket: ${e.message}`);
    client.close(1011, 'no console ticket');
    return;
  }
  upstream = new WebSocket(url, ['binary'], { rejectUnauthorized: !t.insecure });
  upstream.on('open', () => pending.splice(0).forEach((d) => upstream.send(d)));
  upstream.on('message', (data) => client.readyState === WebSocket.OPEN && client.send(data));
  upstream.on('error', (e) => {
    log(`console: ${e.message}`);
    client.close(1011, 'console connection failed');
  });
  upstream.on('close', () => client.close());
};

module.exports = { ConsoleProxy };
