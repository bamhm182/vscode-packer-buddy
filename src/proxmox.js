// Proxmox builds: finds the VM Packer is building through the Proxmox API (with the same
// PROXMOX_* credentials the `packer build` process was started with), follows its status, and
// records its serial console (serial0, "serials = ["socket"]") through the API's terminal proxy.
'use strict';

const fs = require('fs');
const https = require('https');
const WebSocket = require('ws');

const POLL_MS = 3000;
const MAX_SERIAL_BYTES = 8 * 1024 * 1024;

function readEnviron(pid) {
  try {
    const env = {};
    for (const kv of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      const i = kv.indexOf('=');
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return env;
  } catch {
    return {};
  }
}

// Per setting, first match wins: `-var proxmox_url=...` on the packer command line,
// PKR_VAR_proxmox_url and PROXMOX_URL in the packer process's environment, then `fallback`
// (the extension's settings, then the extension's own environment).
function credentials(packer, fallback = {}) {
  const env = readEnviron(packer.pid);
  const argv = packer.command.split(' ');
  const fromArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i] === '-var' ? argv[i + 1] : argv[i].startsWith('-var=') ? argv[i].slice(5) : null;
    const m = v && /^(proxmox_\w+)=(.*)$/.exec(v);
    if (m) fromArgs[m[1]] = m[2];
  }
  const get = (name, fb) => fromArgs[name] ?? env[`PKR_VAR_${name}`] ?? env[name.toUpperCase()] ?? fb ?? '';
  let url = get('proxmox_url', fallback.url).replace(/\/+$/, '');
  if (url && !/\/api2\/json$/.test(url)) url += '/api2/json';
  const username = get('proxmox_username', fallback.username);
  const token = get('proxmox_token', fallback.token);
  if (!url || !username || !token) return null;
  return {
    url, // https://host:8006/api2/json
    base: url.replace(/\/api2\/json$/, ''),
    username,
    token,
    insecure: /^(1|true|yes)$/i.test(String(get('proxmox_insecure_skip_tls_verify', fallback.insecure))),
    node: get('proxmox_node') || null,
  };
}

function api(creds, method, apiPath, form) {
  return new Promise((resolve, reject) => {
    const u = new URL(creds.url + apiPath);
    const body = form ? new URLSearchParams(form).toString() : null;
    const req = https.request(
      u,
      {
        method,
        rejectUnauthorized: !creds.insecure,
        timeout: 8000,
        headers: {
          Authorization: `PVEAPIToken=${creds.username}=${creds.token}`,
          ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (data += d));
        res.on('end', () => {
          if (res.statusCode >= 400) return reject(new Error(`${method} ${apiPath}: ${res.statusCode} ${res.statusMessage}`));
          try {
            resolve(JSON.parse(data).data);
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${apiPath}: timed out`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** Serial output recorded from the terminal proxy; same subscribe() shape as terminal captures. */
class SerialRecorder {
  constructor(label) {
    this.id = `pve-serial:${label}`;
    this.chunks = [];
    this.bytes = 0;
    this.listeners = new Set();
  }

  push(buf) {
    this.chunks.push(buf);
    this.bytes += buf.length;
    while (this.bytes > MAX_SERIAL_BYTES && this.chunks.length > 1) this.bytes -= this.chunks.shift().length;
    for (const l of this.listeners) l(buf);
  }

  subscribe(onData) {
    if (this.chunks.length) onData(Buffer.concat(this.chunks));
    this.listeners.add(onData);
    return () => this.listeners.delete(onData);
  }
}

class ProxmoxWatcher {
  /**
   * @param {(msg: string) => void} log
   * @param {() => object} fallback connection settings used when the packer process has none
   */
  constructor(log, fallback = () => ({})) {
    this.log = log;
    this.fallback = fallback;
    /** build id -> entry */
    this.entries = new Map();
  }

  /** Call every discovery pass with all builds; polls the API at most every POLL_MS per build. */
  update(builds) {
    const live = new Set();
    for (const b of builds) {
      if (b.kind !== 'proxmox' || !b.packer) continue;
      live.add(b.id);
      let e = this.entries.get(b.id);
      if (!e || e.packerPid !== b.packer.pid) {
        this._close(e);
        e = { packerPid: b.packer.pid, build: b, info: null, error: null, lastPoll: 0, serial: new SerialRecorder(b.id) };
        this.entries.set(b.id, e);
      }
      e.build = b;
      if (!e.polling && Date.now() - e.lastPoll >= POLL_MS) this._poll(e);
    }
    for (const [id, e] of this.entries) {
      if (live.has(id)) continue;
      // Build finished: keep what we have (the tab may still be open) but stop connecting.
      e.ended = true;
      this._closeSerial(e);
      if (!e.endedAt) e.endedAt = Date.now();
      if (Date.now() - e.endedAt > 30 * 60 * 1000) {
        this._close(e);
        this.entries.delete(id);
      }
    }
  }

  /**
   * @returns {{ vmid:number, node:string, name:string, status:string, template:boolean,
   *   consoleUrl:string, uiUrl:string, cpu:number, mem:number, maxmem:number, uptime:number } | null,
   *   error?: string, serial: SerialRecorder } | null}
   */
  get(id) {
    const e = this.entries.get(id);
    if (!e) return null;
    return { info: e.info, error: e.error, serial: e.serial, serialState: e.serialState || null };
  }

  /** Credentials and VM for the console proxy. */
  target(id) {
    const e = this.entries.get(id);
    return e?.creds && e.info ? { type: 'proxmox', creds: e.creds, info: e.info } : null;
  }

  dispose() {
    for (const e of this.entries.values()) this._close(e);
    this.entries.clear();
  }

  async _poll(e) {
    e.polling = true;
    e.lastPoll = Date.now();
    try {
      const creds = e.creds || (e.creds = credentials(e.build.packer, this.fallback()));
      if (!creds) {
        e.error =
          'No Proxmox connection settings: set PROXMOX_URL, PROXMOX_USERNAME and PROXMOX_TOKEN for packer, ' +
          'or the packerBuddy.proxmox.* settings';
        return;
      }
      const vms = await api(creds, 'GET', '/cluster/resources?type=vm');
      let vm = e.info && vms.find((v) => v.vmid === e.info.vmid && v.node === e.info.node);
      if (!vm) vm = this._identify(e.build, vms);
      if (!vm) {
        e.info = null;
        e.error = null; // not created yet
        return;
      }
      e.info = {
        vmid: vm.vmid,
        node: vm.node,
        name: vm.name,
        status: vm.status,
        template: !!vm.template,
        cpu: vm.cpu,
        mem: vm.mem,
        maxmem: vm.maxmem,
        uptime: vm.uptime,
        consoleUrl: `${creds.base}/?console=kvm&novnc=1&vmid=${vm.vmid}&vmname=${encodeURIComponent(vm.name || '')}&node=${encodeURIComponent(vm.node)}&resize=scale`,
        uiUrl: `${creds.base}/#v1:0:=qemu%2F${vm.vmid}:4:5`,
      };
      e.error = null;
      if (vm.status === 'running' && !vm.template) this._ensureSerial(e, creds);
      else this._closeSerial(e);
    } catch (err) {
      e.error = String(err.message || err);
    } finally {
      e.polling = false;
    }
  }

  // The build VM is the one named like the template's vm_name (build.hostNames, resolved by
  // inspect.js; nothing is guessed from the path). Packer creates it after it starts, so a running
  // VM with that name that has been up longer than the build is skipped; newest VM ID wins.
  _identify(build, vms) {
    const names = new Set(build.hostNames || []);
    if (!names.size) return null;
    const ageSec = (Date.now() - build.startedAt) / 1000 + 60;
    const candidates = vms.filter(
      (v) => v.type === 'qemu' && !v.template && names.has(v.name) && (v.status !== 'running' || (v.uptime ?? 0) <= ageSec)
    );
    candidates.sort((a, b) => b.vmid - a.vmid);
    return candidates[0] || null;
  }

  // Terminal proxy protocol (as used by Proxmox's own xterm.js console): POST termproxy, open
  // the vncwebsocket with the returned port/ticket, send "<user>:<ticket>\n", then the server
  // sends raw terminal output; "2" is a keepalive.
  async _ensureSerial(e, creds) {
    if (e.ws || e.serialConnecting || e.ended) return;
    if (e.serialRetryAt && Date.now() < e.serialRetryAt) return;
    e.serialConnecting = true;
    const { vmid, node } = e.info;
    try {
      const tp = await api(creds, 'POST', `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/termproxy`, { serial: 'serial0' });
      const wsUrl =
        creds.url.replace(/^http/, 'ws') +
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/vncwebsocket?port=${tp.port}&vncticket=${encodeURIComponent(tp.ticket)}`;
      const ws = new WebSocket(wsUrl, ['binary'], {
        rejectUnauthorized: !creds.insecure,
        headers: { Authorization: `PVEAPIToken=${creds.username}=${creds.token}` },
      });
      e.ws = ws;
      let authed = false;
      ws.on('open', () => {
        ws.send(`${tp.user}:${tp.ticket}\n`);
        e.keepalive = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('2'), 30000);
      });
      ws.on('message', (data) => {
        let buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (!authed) {
          if (buf.subarray(0, 2).toString() !== 'OK') {
            this.log(`${e.build.id}: serial console refused: ${buf.toString().slice(0, 200)}`);
            ws.close();
            return;
          }
          authed = true;
          e.serialState = 'connected';
          this.log(`${e.build.id}: serial console connected (VM ${vmid} on ${node})`);
          buf = buf.subarray(2);
          // Ask for a wide terminal so the guest's line wrapping matches the pane.
          ws.send('1:200:50:');
          if (!buf.length) return;
        }
        e.serial.push(buf);
      });
      ws.on('close', () => {
        clearInterval(e.keepalive);
        if (e.ws === ws) e.ws = null;
        e.serialState = 'disconnected';
        e.serialRetryAt = Date.now() + 5000;
      });
      ws.on('error', (err) => {
        this.log(`${e.build.id}: serial console: ${err.message}`);
      });
    } catch (err) {
      e.serialState = `error: ${err.message}`;
      e.serialRetryAt = Date.now() + 10000;
      this.log(`${e.build.id}: serial console: ${err.message}`);
    } finally {
      e.serialConnecting = false;
    }
  }

  _closeSerial(e) {
    if (!e?.ws) return;
    clearInterval(e.keepalive);
    try {
      e.ws.close();
    } catch {
      /* already closed */
    }
    e.ws = null;
  }

  _close(e) {
    if (!e) return;
    this._closeSerial(e);
  }
}

module.exports = { ProxmoxWatcher, credentials, api };
