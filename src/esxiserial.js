// Follows a VM's serial port on a standalone ESXi host. The port is backed by a file on the
// datastore (vmx: serial0.fileType = "file", serial0.fileName = "[datastore] packer_cache/<vm>-serial.log"),
// which must exist, empty, before the VM powers on (ESXi will not connect the port otherwise;
// scripts/packer-deploy.sh in the templates' repo creates it). This reads through the host's datastore file browser (https://<host>/folder/...) with
// HTTP range requests, using the same credentials as the vSphere API.
'use strict';

const https = require('https');

const POLL_MS = 1000;
const MAX_BYTES = 2 * 1024 * 1024;

/** "[datastore1] vm/vm.vmx" -> "datastore1" */
function datastoreOf(vmPathName) {
  return /^\[([^\]]+)\]/.exec(vmPathName || '')?.[1] || null;
}

/** Serial output followed from a datastore file; same subscribe() shape as terminal captures. */
class DatastoreSerial {
  constructor(creds, vmPathName, path, log = () => {}) {
    this.creds = creds;
    this.log = log;
    this.ds = datastoreOf(vmPathName);
    this.path = this.ds ? path : null;
    this.id = `esxi-serial:${creds.server}:${this.ds}/${this.path}`;
    this.chunks = [];
    this.bytes = 0;
    this.offset = 0;
    this.listeners = new Set();
    this.state = 'waiting';
    this.timer = this.path ? setInterval(() => this._poll(), POLL_MS) : null;
    if (this.timer) this._poll();
  }

  subscribe(onData) {
    if (this.chunks.length) onData(Buffer.concat(this.chunks));
    this.listeners.add(onData);
    return () => this.listeners.delete(onData);
  }

  dispose() {
    clearInterval(this.timer);
  }

  _push(buf) {
    this.chunks.push(buf);
    this.bytes += buf.length;
    while (this.bytes > MAX_BYTES && this.chunks.length > 1) this.bytes -= this.chunks.shift().length;
    for (const l of this.listeners) l(buf);
  }

  _get() {
    const { server, username, password, insecure } = this.creds;
    const url =
      '/folder/' + this.path.split('/').map(encodeURIComponent).join('/') +
      `?dcPath=ha-datacenter&dsName=${encodeURIComponent(this.ds)}`;
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: server.replace(/:\d+$/, ''),
          port: Number((/:(\d+)$/.exec(server) || [])[1] || 443),
          path: url,
          rejectUnauthorized: !insecure,
          timeout: 10000,
          headers: {
            Authorization: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64'),
            Range: `bytes=${this.offset}-`,
          },
        },
        (res) => {
          const parts = [];
          res.on('data', (d) => parts.push(d));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
        }
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', reject);
      req.end();
    });
  }

  async _poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const r = await this._get();
      if (r.status === 206) {
        this.state = 'streaming';
        this.offset += r.body.length;
        if (r.body.length) this._push(r.body);
      } else if (r.status === 200) {
        // Range ignored: the whole file
        this.state = 'streaming';
        if (r.body.length > this.offset) this._push(r.body.subarray(this.offset));
        this.offset = r.body.length;
      } else if (r.status === 416) {
        const total = Number(/\/(\d+)$/.exec(r.headers['content-range'] || '')?.[1] ?? NaN);
        if (total < this.offset) {
          // Truncated: the VM was powered on again; start over
          this.offset = 0;
          this.chunks = [];
          this.bytes = 0;
        }
      } else if (r.status === 404) {
        this.state = 'waiting';
      } else {
        this._error(`HTTP ${r.status}`);
      }
    } catch (e) {
      this._error(e.message);
    } finally {
      this.busy = false;
    }
  }

  _error(msg) {
    if (this.state === `error: ${msg}`) return;
    this.state = `error: ${msg}`;
    this.log(`ESXi serial log ${this.ds}/${this.path}: ${msg}`);
  }
}

module.exports = { DatastoreSerial, datastoreOf };
