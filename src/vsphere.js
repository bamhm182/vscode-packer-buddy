// vSphere builds (the vsphere-iso builder, or vmware-iso with remote_type esx5; against a vCenter or a standalone ESXi host): finds
// the VM Packer is building through the vSphere SOAP API (vim25, which ESXi and vCenter both
// speak; ESXi has no REST API), follows its power state, and hands out WebMKS console tickets
// for the console proxy (src/consoleproxy.js).
//
// Connection settings come from the `packer build` process, like Proxmox's: `-var` on its command
// line, then PKR_VAR_*, then the environment. See VARS below for the names.
'use strict';

const fs = require('fs');
const https = require('https');
const { DatastoreSerial } = require('./esxiserial');

const POLL_MS = 5000;

// First match wins, per setting: -var name / PKR_VAR_name for each of `vars`, then each of `env`.
const VARS = {
  server: { vars: ['vsphere_server', 'vcenter_server', 'esxi_host', 'esxi_server'], env: ['VSPHERE_SERVER', 'GOVC_URL', 'ESXI_HOST'] },
  username: { vars: ['vsphere_username', 'vcenter_username', 'esxi_username'], env: ['VSPHERE_USERNAME', 'VSPHERE_USER', 'GOVC_USERNAME', 'ESXI_USERNAME'] },
  password: { vars: ['vsphere_password', 'vcenter_password', 'esxi_password'], env: ['VSPHERE_PASSWORD', 'GOVC_PASSWORD', 'ESXI_PASSWORD'] },
  insecure: {
    vars: ['vsphere_insecure', 'vsphere_insecure_connection', 'insecure_connection', 'esxi_insecure_skip_tls_verify'],
    env: ['VSPHERE_INSECURE', 'VSPHERE_ALLOW_UNVERIFIED_SSL', 'GOVC_INSECURE', 'ESXI_INSECURE_SKIP_TLS_VERIFY'],
  },
};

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

function credentials(packer, fallback = {}) {
  const env = readEnviron(packer.pid);
  const argv = packer.command.split(' ');
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i] === '-var' ? argv[i + 1] : argv[i].startsWith('-var=') ? argv[i].slice(5) : null;
    const m = v && /^(\w+)=(.*)$/.exec(v);
    if (m) args[m[1]] = m[2];
  }
  const get = ({ vars, env: envNames }, fb) => {
    for (const v of vars) if (args[v] != null) return args[v];
    for (const v of vars) if (env[`PKR_VAR_${v}`] != null) return env[`PKR_VAR_${v}`];
    for (const e of envNames) if (env[e] != null) return env[e];
    return fb ?? '';
  };
  let server = get(VARS.server, fallback.server);
  let username = get(VARS.username, fallback.username);
  let password = get(VARS.password, fallback.password);
  // GOVC_URL may carry the credentials: https://user:pass@host/sdk
  try {
    const u = new URL(/^https?:\/\//.test(server) ? server : `https://${server}`);
    if (u.username && !username) username = decodeURIComponent(u.username);
    if (u.password && !password) password = decodeURIComponent(u.password);
    server = u.host;
  } catch {
    /* not a URL */
  }
  if (!server || !username || !password) return null;
  return { server, username, password, insecure: /^(1|true|yes)$/i.test(String(get(VARS.insecure, fallback.insecure))) };
}

// ~~~~~ Minimal vim25 SOAP client ~~~~~

const xmlEscape = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
const xmlUnescape = (s) => s.replace(/&(lt|gt|amp|apos|quot);/g, (_, e) => ({ lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' })[e]);

/** First <tag>…</tag> text in xml (namespace prefixes ignored). */
function tag(xml, name) {
  const m = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml);
  return m ? xmlUnescape(m[1]) : null;
}

function tags(xml, name) {
  const re = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g');
  return [...xml.matchAll(re)].map((m) => m[1]);
}

class VimClient {
  constructor(creds) {
    this.creds = creds;
    this.cookie = null;
    this.sc = null;
  }

  _post(body) {
    const envelope =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="urn:vim25">' +
      `<soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: this.creds.server.replace(/:\d+$/, ''),
          port: Number((/:(\d+)$/.exec(this.creds.server) || [])[1] || 443),
          path: '/sdk',
          method: 'POST',
          rejectUnauthorized: !this.creds.insecure,
          timeout: 15000,
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: 'urn:vim25/7.0',
            'Content-Length': Buffer.byteLength(envelope),
            ...(this.cookie ? { Cookie: this.cookie } : {}),
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (data += d));
          res.on('end', () => {
            const setCookie = (res.headers['set-cookie'] || []).find((c) => c.startsWith('vmware_soap_session='));
            if (setCookie) this.cookie = setCookie.split(';')[0];
            const fault = tag(data, 'faultstring');
            if (fault || res.statusCode >= 400) {
              const err = new Error(fault || `HTTP ${res.statusCode}`);
              err.notAuthenticated = /NotAuthenticated|not authenticated/i.test(data);
              return reject(err);
            }
            resolve(data);
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('vSphere API timed out')));
      req.on('error', reject);
      req.end(envelope);
    });
  }

  async connect() {
    if (this.sc && this.cookie) return;
    const sc = await this._post('<RetrieveServiceContent><_this type="ServiceInstance">ServiceInstance</_this></RetrieveServiceContent>');
    this.sc = {
      rootFolder: tag(sc, 'rootFolder'),
      propertyCollector: tag(sc, 'propertyCollector'),
      viewManager: tag(sc, 'viewManager'),
      sessionManager: tag(sc, 'sessionManager'),
      apiType: tag(sc, 'apiType'), // "VirtualCenter" or "HostAgent" (standalone ESXi)
      fullName: tag(sc, 'fullName'),
    };
    await this._post(
      `<Login><_this type="SessionManager">${this.sc.sessionManager}</_this>` +
        `<userName>${xmlEscape(this.creds.username)}</userName><password>${xmlEscape(this.creds.password)}</password></Login>`
    );
    const view = await this._post(
      `<CreateContainerView><_this type="ViewManager">${this.sc.viewManager}</_this>` +
        `<container type="Folder">${this.sc.rootFolder}</container><type>VirtualMachine</type><recursive>true</recursive></CreateContainerView>`
    );
    this.view = tag(view, 'returnval');
  }

  /** Runs fn, logging in again once if the session has expired. */
  async call(fn) {
    await this.connect();
    try {
      return await fn();
    } catch (e) {
      if (!e.notAuthenticated) throw e;
      this.cookie = null;
      await this.connect();
      return fn();
    }
  }

  /** All VMs: { moid, name, powerState, template, createDate, host } */
  async listVms() {
    return this.call(async () => {
      const xml = await this._post(
        `<RetrievePropertiesEx><_this type="PropertyCollector">${this.sc.propertyCollector}</_this><specSet>` +
          '<propSet><type>VirtualMachine</type><pathSet>name</pathSet><pathSet>runtime.powerState</pathSet>' +
          '<pathSet>config.template</pathSet><pathSet>config.createDate</pathSet><pathSet>runtime.host</pathSet><pathSet>config.files.vmPathName</pathSet></propSet>' +
          `<objectSet><obj type="ContainerView">${this.view}</obj><skip>true</skip>` +
          '<selectSet xsi:type="TraversalSpec"><name>view</name><type>ContainerView</type><path>view</path><skip>false</skip></selectSet>' +
          '</objectSet></specSet><options/></RetrievePropertiesEx>'
      );
      return tags(xml, 'objects').map((o) => {
        const props = {};
        for (const p of tags(o, 'propSet')) props[tag(p, 'name')] = tag(p, 'val');
        return {
          moid: tag(o, 'obj'),
          name: props.name,
          powerState: props['runtime.powerState'],
          template: props['config.template'] === 'true',
          createDate: props['config.createDate'] ? Date.parse(props['config.createDate']) : null,
          host: props['runtime.host'],
          vmPath: props['config.files.vmPathName'],
        };
      });
    });
  }

  /** A WebMKS console ticket: wss://<host>:<port>/ticket/<ticket> speaks VNC (RFB). */
  async webmksUrl(moid) {
    return this.call(async () => {
      const xml = await this._post(`<AcquireTicket><_this type="VirtualMachine">${moid}</_this><ticketType>webmks</ticketType></AcquireTicket>`);
      const ticket = tag(xml, 'ticket');
      if (!ticket) throw new Error('vSphere returned no console ticket');
      const host = tag(xml, 'host') || this.creds.server.replace(/:\d+$/, '');
      const port = tag(xml, 'port') || '443';
      return `wss://${host}:${port}/ticket/${ticket}`;
    });
  }

  async logout() {
    if (!this.cookie || !this.sc) return;
    await this._post(`<Logout><_this type="SessionManager">${this.sc.sessionManager}</_this></Logout>`).catch(() => {});
    this.cookie = null;
  }
}

// ~~~~~ Watcher ~~~~~

class VsphereWatcher {
  /**
   * @param {(msg: string) => void} log
   * @param {() => object} fallback connection settings used when the packer process has none
   */
  constructor(log, fallback = () => ({})) {
    this.log = log;
    this.fallback = fallback;
    this.entries = new Map();
    this.clients = new Map(); // server+user -> VimClient, shared by builds against the same server
  }

  update(builds) {
    const live = new Set();
    for (const b of builds) {
      if ((b.kind !== 'vsphere' && b.kind !== 'vmware') || !b.packer) continue;
      let e = this.entries.get(b.id);
      if (!e || e.packerPid !== b.packer.pid) {
        // vmware-iso builds against a remote ESXi host (remote_type = "esx5") look like desktop VMware
        // builds; they count as ESXi when Packer was given ESXi/vSphere connection settings
        if (b.kind === 'vmware' && !credentials(b.packer)) continue;
        e = { packerPid: b.packer.pid, build: b, info: null, error: null, lastPoll: 0 };
        this.entries.set(b.id, e);
      }
      live.add(b.id);
      e.build = b;
      if (!e.polling && Date.now() - e.lastPoll >= POLL_MS) this._poll(e);
    }
    for (const [id, e] of this.entries) {
      if (live.has(id)) continue;
      e.endedAt = e.endedAt || Date.now();
      e.serial?.dispose(); // the log is kept for the panel, it just stops being polled
      if (Date.now() - e.endedAt > 30 * 60 * 1000) this.entries.delete(id);
    }
  }

  /** True when the build is on vCenter/ESXi, so the vSphere console applies to it. */
  handles(id) {
    return this.entries.has(id) && !this.entries.get(id).endedAt;
  }

  get(id) {
    const e = this.entries.get(id);
    return e ? { info: e.info, error: e.error, serial: e.serial || null } : null;
  }

  /** For the console proxy: a fresh WebMKS URL per connection. */
  target(id) {
    const e = this.entries.get(id);
    if (!e?.info || !e.client) return null;
    return { type: 'vsphere', info: e.info, insecure: e.creds.insecure, connect: () => e.client.webmksUrl(e.info.moid) };
  }

  dispose() {
    for (const e of this.entries.values()) e.serial?.dispose();
    for (const c of this.clients.values()) c.logout();
    this.clients.clear();
  }

  async _poll(e) {
    e.polling = true;
    e.lastPoll = Date.now();
    try {
      e.creds = e.creds || credentials(e.build.packer, this.fallback());
      if (!e.creds) {
        e.error =
          'No ESXi/vSphere connection settings: set ESXI_HOST, ESXI_USERNAME and ESXI_PASSWORD (or VSPHERE_*) for packer, ' +
          'or the packerBuddy.vsphere.* settings';
        return;
      }
      const key = `${e.creds.server}|${e.creds.username}`;
      if (!this.clients.has(key)) this.clients.set(key, new VimClient(e.creds));
      e.client = this.clients.get(key);
      const vms = await e.client.listVms();
      const vm = (e.info && vms.find((v) => v.moid === e.info.moid)) || identify(e.build, vms);
      e.info = vm
        ? {
            ...vm,
            server: e.creds.server,
            apiType: e.client.sc.apiType,
            product: e.client.sc.fullName,
            uiUrl: `https://${e.creds.server}/ui/`,
          }
        : null;
      e.error = null;
      // Standalone ESXi: the serial port is a file on the datastore (serial0.fileName in the template)
      if (e.info && e.info.apiType === 'HostAgent' && e.info.vmPath && !e.serial) {
        e.serial = new DatastoreSerial(e.creds, e.info.vmPath, `packer_cache/${e.info.name}-serial.log`, this.log);
      }
    } catch (err) {
      e.error = String(err.message || err);
    } finally {
      e.polling = false;
    }
  }
}

// The build VM is the one named like the template's vm_name (build.hostNames, resolved by
  // inspect.js; nothing is guessed from the path), created after Packer started.
function identify(build, vms) {
  const since = build.startedAt - 60 * 1000;
  const names = new Set(build.hostNames || []);
  const named = vms.filter((v) => names.has(v.name) && !v.template);
  const fresh = named.filter((v) => !v.createDate || v.createDate >= since);
  return (fresh.length ? fresh : []).sort((a, b) => (b.createDate || 0) - (a.createDate || 0))[0] || null;
}

module.exports = { VsphereWatcher, VimClient, credentials, identify };
