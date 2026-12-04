// One editor tab per Packer build. Left: the VM's screen (noVNC through websockify for local
// QEMU, Proxmox's own console for Proxmox) or the container's status (Docker). Right: the serial
// console (QEMU log file / Proxmox terminal proxy) above Packer's output, both in xterm.js.
'use strict';

const vscode = require('vscode');
const crypto = require('crypto');
const { FileTail } = require('./tail');
const { getScreenSize } = require('./vncsize');

/** Turns a local web port into a URL the browser can reach through code-server/Coder. */
async function externalBase(port) {
  const cfg = vscode.workspace.getConfiguration('packerBuddy').get('proxyUriTemplate');
  const template = cfg || process.env.VSCODE_PROXY_URI || '';
  if (/^https?:\/\//.test(template) && template.includes('{{port}}')) {
    return template.replace('{{port}}', String(port));
  }
  const uri = await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${port}/`));
  return uri.toString(true);
}

/** Full noVNC URL for a local web port serving noVNC, whose websocket is at `wsPath`. */
async function novncUrl(port, wsPath = 'websockify') {
  const u = new URL(await externalBase(port));
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  // noVNC resolves `path` against the page origin, so path-based proxies (/proxy/<port>/)
  // need their prefix repeated here.
  const fullWsPath = `${u.pathname.slice(1)}${wsPath}`;
  u.pathname += 'vnc.html';
  const params = {
    autoconnect: 'true',
    reconnect: 'true',
    reconnect_delay: '1000',
    resize: vscode.workspace.getConfiguration('packerBuddy').get('vncResize'),
    path: fullWsPath,
  };
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/**
 * Feeds one console pane (serial or packer) in the webview from a file or a terminal capture.
 * A source is { key, label, file?, capture?, message? }; switching to a source with a different
 * key clears the pane and starts over.
 */
class Stream {
  constructor(name, post, log) {
    this.name = name;
    this.post = (m) => post({ type: 'stream', stream: name, ...m });
    this.log = log;
    this.source = null;
    this.stop = null;
  }

  set(source) {
    if (this.source && this.source.key === source.key) return;
    this.source = source;
    this._start();
  }

  /** Re-sends everything (the webview was reloaded, or the log was replaced). */
  restart() {
    if (this.source) this._start();
  }

  dispose() {
    this.stop?.();
    this.stop = null;
  }

  _start() {
    this.dispose();
    const src = this.source;
    const info = { label: src.label, file: src.file || null };
    if (src.file) {
      const tail = new FileTail(src.file, {
        backlogBytes: vscode.workspace.getConfiguration('packerBuddy').get('backlogKiB') * 1024,
        intervalMs: 300,
        onReset: () => this.post({ event: 'reset', info }),
        onData: (buf) => this.post({ event: 'data', data: buf.toString('base64') }),
        onMissing: () => this.post({ event: 'message', clear: true, info, text: `Waiting for ${src.file}` }),
        onError: (e) => {
          this.log(`reading ${src.file}: ${e.message}`);
          this.post({ event: 'message', info, text: `Cannot read ${src.file}:\n${e.message}` });
        },
      });
      this.stop = () => tail.dispose();
    } else if (src.capture) {
      this.post({ event: 'reset', info });
      this.stop = src.capture.subscribe((buf) => this.post({ event: 'data', data: buf.toString('base64') }));
    } else {
      this.post({ event: 'message', clear: true, info, text: src.message });
    }
  }
}

class BuildPanel {
  /**
   * @param {object} ctx { extensionUri, websockify, captures, proxmox, log, state, onDispose }
   * @param {object} build from discovery.findBuilds()
   * @param {vscode.ViewColumn} column
   * @param {boolean} preserveFocus
   */
  constructor(ctx, build, column, preserveFocus) {
    this.ctx = ctx;
    this.id = build.id;
    this.vm = null; // the latest build object
    this.running = false;
    this.hadQemu = false;
    this.webPort = null;
    this.vncPort = null;
    this.url = null; // noVNC URL (qemu builds)
    this.vncError = null;
    this.holder = `panel:${build.id}:${crypto.randomUUID()}`;

    const mediaRoots = [
      vscode.Uri.joinPath(ctx.extensionUri, 'media'),
      vscode.Uri.joinPath(ctx.extensionUri, 'node_modules', '@xterm'),
    ];
    this.panel = vscode.window.createWebviewPanel(
      'packerBuddy.build',
      build.shortName,
      { viewColumn: column, preserveFocus },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: mediaRoots }
    );
    this.panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'stage', 'grey.svg');
    const post = (m) => this.panel.webview.postMessage(m);
    const log = (msg) => ctx.log(`${this.id}: ${msg}`);
    this.serial = new Stream('serial', post, log);
    this.packer = new Stream('packer', post, log);
    this.panel.webview.html = this._html();
    this.panel.webview.onDidReceiveMessage((m) => this._onMessage(m));
    this.panel.onDidDispose(() => this._dispose());

    this.update(build);
  }

  reveal(preserveFocus) {
    this.panel.reveal(undefined, preserveFocus);
  }

  close() {
    this.panel.dispose();
  }

  /**
   * Called on every discovery pass with the build's current state (null once Packer has exited)
   * and its stage from the StageTracker.
   */
  update(build, stage) {
    this._setStage(stage);
    // Serialized so a slow websockify start can't overlap the next discovery pass.
    this.queue = (this.queue || Promise.resolve())
      .then(() => this._update(build))
      .catch((e) => this.ctx.log(`${this.id}: ${e.stack || e}`));
    return this.queue;
  }

  async _update(build) {
    if (this.disposed) return;
    if (!build) {
      if (this.running) {
        this.running = false;
        this._releaseVnc();
        this.url = null;
        this.panel.title = `${this.vm.shortName} (ended)`;
      }
      this._postState();
      return;
    }

    const restarted = this.vm && this.vm.pid !== build.pid;
    if (restarted) this.hadQemu = false;
    this.vm = build;
    this.running = true;
    if (build.qemu) this.hadQemu = true;
    this.panel.title = build.shortName;

    this.packer.set(this._packerSource(build));
    this._updateSerial(build, restarted);

    if (build.kind === 'qemu') {
      this._probeScreenSize(build);
      await this._updateNoVnc(build);
    } else {
      this._releaseVnc();
      if (build.kind === 'docker') this._pollContainer(build);
      if (build.kind === 'proxmox' || this._isVsphere(build)) await this._updateConsole(build);
    }
    this._postState();
  }

  _updateSerial(build, restarted) {
    if (build.kind === 'qemu') {
      if (build.serialLog) {
        this.serial.set({ key: `file:${build.serialLog}`, label: build.serialLog, file: build.serialLog });
        if (restarted) this.serial.restart();
      } else if (!build.qemu) {
        this.serial.set({ key: 'none:waiting', label: '', message: 'Waiting for Packer to start the VM…' });
      } else {
        this.serial.set({ key: 'none', label: '', message: 'This VM has no serial log file (no "-serial file:..." argument).' });
      }
    } else if (build.esxi) {
      const vs = this.ctx.vsphere.get(build.id);
      if (vs?.serial) {
        this.serial.set({
          key: `esxi:${vs.serial.id}:${build.pid}`,
          label: `serial0 of ${vs.info.name} on ESXi ${vs.info.server}, read from [${vs.serial.ds}] ${vs.serial.path}`,
          capture: vs.serial,
        });
      } else {
        this.serial.set({
          key: `none:esxi-waiting:${vs?.error || ''}`,
          label: '',
          message: vs?.error ? `ESXi: ${vs.error}` : 'Waiting for Packer to create the VM on ESXi…',
        });
      }
    } else if (build.kind === 'proxmox') {
      const pve = this.ctx.proxmox.get(build.id);
      if (pve?.info) {
        this.serial.set({
          key: `pve:${pve.serial.id}:${build.pid}`,
          label: `serial0 of VM ${pve.info.vmid} on ${pve.info.node}, through the Proxmox API (recorded since the build was found)`,
          capture: pve.serial,
        });
      } else {
        this.serial.set({
          key: `none:pve-waiting:${pve?.error || ''}`,
          label: '',
          message: pve?.error ? `Proxmox: ${pve.error}` : 'Waiting for Packer to create the VM on Proxmox…',
        });
      }
    }
  }

  async _updateNoVnc(build) {
    const vncPort = build.vnc?.port ?? null;
    if (vncPort === this.vncPort) return;
    this._releaseVnc();
    this.vncPort = vncPort;
    this.url = null;
    this.vncError = null;
    if (!vncPort) return;
    this._postState();
    try {
      this.webPort = await this.ctx.websockify.acquire(vncPort, this.holder);
      if (this.disposed) {
        this.ctx.websockify.release(vncPort, this.holder);
        return;
      }
      this.url = await novncUrl(this.webPort);
      this.ctx.log(`${build.id}: noVNC at ${this.url}`);
    } catch (e) {
      this.ctx.log(`${build.id}: could not start websockify: ${e.message}`);
      this.vncError = String(e.message || e);
    }
  }

  // Remote consoles go through the extension's proxy (src/consoleproxy.js), so the browser never
  // talks to Proxmox directly.
  async _updateConsole(build) {
    const info = (this._isVsphere(build) ? this.ctx.vsphere : this.ctx.proxmox).get(build.id)?.info;
    const running = this._isVsphere(build) ? info?.powerState === 'poweredOn' : info?.status === 'running';
    if (!info || !running || info.template) {
      this.consoleUrl = null;
      return;
    }
    if (this.consoleUrl) return;
    try {
      const port = await this.ctx.consoleProxy.port();
      this.consoleUrl = await novncUrl(port, `websockify/${encodeURIComponent(build.id)}`);
      this.ctx.log(`${build.id}: Proxmox console at ${this.consoleUrl}`);
    } catch (e) {
      this.ctx.log(`${build.id}: console proxy: ${e.message}`);
    }
  }

  /** Screen size seen by the Proxmox console proxy. */
  setScreen(size) {
    if (size.width === this.screen?.width && size.height === this.screen?.height) return;
    this.screen = size;
    this.panel.webview.postMessage({ type: 'screen', ...size });
    this._postState();
  }

  async _pollContainer(build) {
    const id = build.docker?.containerId;
    if (!id || this.pollingContainer || Date.now() - (this.lastContainerPoll || 0) < 3000) return;
    this.pollingContainer = true;
    this.lastContainerPoll = Date.now();
    try {
      const info = await this.ctx.docker.containerInfo(id);
      this.container = info;
      if (!this.disposed) this.panel.webview.postMessage({ type: 'container', info });
    } finally {
      this.pollingContainer = false;
    }
  }

  /** vsphere-iso builds, and vmware-iso builds against a standalone ESXi host. */
  _isVsphere(b) {
    return b.kind === 'vsphere' || (b.kind === 'vmware' && this.ctx.vsphere.handles(b.id));
  }

  /** What the left pane shows: a console in an iframe, the container view, or a message. */
  _left() {
    const b = this.vm;
    if (!this.running) return { mode: 'message', title: 'Console', text: 'Build ended.' };
    if (b.kind === 'qemu') {
      if (this.vncError) return { mode: 'message', title: 'VNC', text: `Could not start noVNC:\n${this.vncError}` };
      if (!b.qemu) {
        return {
          mode: 'message',
          title: 'VNC',
          text: this.hadQemu
            ? 'The VM has shut down.\nPacker is still running (post-processors); see its output.'
            : 'Waiting for Packer to start the VM…',
        };
      }
      if (!b.vnc) return { mode: 'message', title: 'VNC', text: 'This VM has no VNC display.' };
      if (!this.url) return { mode: 'message', title: 'VNC', text: 'Starting websockify…' };
      const sub = [this.screen && `${this.screen.width}×${this.screen.height}`, `:${b.vnc.port}`, `via websockify :${this.webPort}`];
      return { mode: 'iframe', title: 'VNC', url: this.url, sub: sub.filter(Boolean).join(' '), autoWidth: true };
    }
    if (b.kind === 'proxmox') {
      const pve = this.ctx.proxmox.get(b.id);
      const info = pve?.info;
      if (!info) {
        return {
          mode: 'message',
          title: 'Proxmox console',
          text: pve?.error ? `Proxmox: ${pve.error}` : 'Waiting for Packer to create the VM on Proxmox…',
        };
      }
      const sub = `VM ${info.vmid} on ${info.node} · ${info.status}${info.template ? ' (template)' : ''}`;
      if (info.status !== 'running' || info.template) {
        return {
          mode: 'message',
          title: 'Proxmox console',
          sub,
          externalUrl: info.uiUrl,
          text: info.template
            ? 'The VM has been converted to a template.'
            : info.status === 'stopped'
              ? 'The VM is stopped.'
              : 'Proxmox is still setting up the VM…',
        };
      }
      if (!this.consoleUrl) return { mode: 'message', title: 'Proxmox console', sub, text: 'Starting the console proxy…' };
      const size = this.screen ? `${this.screen.width}×${this.screen.height} · ` : '';
      return {
        mode: 'iframe',
        title: 'Proxmox console',
        url: this.consoleUrl,
        sub: `${size}${sub}`,
        hint: 'Proxied through this workspace with the build’s API token',
        autoWidth: true,
      };
    }
    if (this._isVsphere(b)) {
      const vs = this.ctx.vsphere.get(b.id);
      const info = vs?.info;
      const esxi = b.esxi || info?.apiType === 'HostAgent';
      const title = esxi ? 'ESXi console' : 'vSphere console';
      const where = esxi ? 'ESXi' : 'vCenter';
      if (!info) {
        return {
          mode: 'message',
          title,
          text: vs?.error ? `${where}: ${vs.error}` : `Waiting for Packer to create the VM on ${where}…`,
        };
      }
      const sub = `${info.name} (${info.moid}) on ${where} ${info.server} · ${info.powerState}${info.template ? ' (template)' : ''}`;
      if (info.powerState !== 'poweredOn' || info.template) {
        return {
          mode: 'message',
          title,
          sub,
          externalUrl: info.uiUrl,
          text: info.template ? 'The VM has been converted to a template.' : `The VM is ${info.powerState === 'poweredOff' ? 'powered off' : info.powerState}.`,
        };
      }
      if (!this.consoleUrl) return { mode: 'message', title, sub, text: 'Starting the console proxy…' };
      return { mode: 'iframe', title, url: this.consoleUrl, sub, hint: 'WebMKS console, proxied through this workspace', autoWidth: false };
    }
    if (b.kind === 'docker') {
      if (!b.docker?.containerId) return { mode: 'message', title: 'Container', text: 'Waiting for Packer to start the container…' };
      return { mode: 'container', title: 'Container', sub: b.docker.containerId.slice(0, 12) };
    }
    return { mode: 'message', title: 'Console', text: 'This builder has no console the extension can show.' };
  }

  _setStage(stage) {
    const key = JSON.stringify(stage);
    if (key === this.stageKey) return;
    this.stageKey = key;
    this.stage = stage;
    if (stage) {
      this.panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'stage', `${stage.color}.svg`);
    }
    this.panel.webview.postMessage({ type: 'stage', stage });
  }

  // The webview sizes the VNC column to the VM's screen; resolution changes during installs, so
  // this re-reads it every few seconds (piggybacking on the discovery loop).
  async _probeScreenSize(vm) {
    if (!vm.vnc || this.probing || Date.now() - (this.lastProbe || 0) < 3000) return;
    this.probing = true;
    this.lastProbe = Date.now();
    try {
      const size = await getScreenSize(vm.vnc.host, vm.vnc.port);
      if (size && (size.width !== this.screen?.width || size.height !== this.screen?.height)) {
        this.screen = size;
        this.panel.webview.postMessage({ type: 'screen', ...size });
      }
    } finally {
      this.probing = false;
    }
  }

  _packerSource(vm) {
    if (!vm.packer) {
      return { key: 'none:not-packer', label: '', message: 'This VM was not started by Packer.' };
    }
    if (!vm.packer.cwd) {
      return {
        key: `none:opaque:${vm.packer.pid}`,
        label: '',
        message:
          `Packer (pid ${vm.packer.pid}) is running under a different group (e.g. started with \`sg docker\` or \`sg kvm\`), ` +
          "so Linux doesn't let this extension read its output or working directory.\n\n" +
          'Start builds without sg (log in again after being added to the group), or send the output to a file and open it.',
      };
    }
    const out = vm.packer.output;
    if (out) return { key: `file:${out.file}`, label: `${out.file} (${out.via})`, file: out.file };
    const cap = this.ctx.captures.find(vm);
    if (cap) return { key: `capture:${cap.id}`, label: `terminal: ${cap.commandLine}`, capture: cap };
    return {
      key: `none:${vm.packer.pid}`,
      label: '',
      message:
        `Packer (pid ${vm.packer.pid}) is writing to a terminal this extension can't read.\n\n` +
        'Builds started in a code-server terminal after this extension loaded are picked up ' +
        'automatically. Otherwise, send the output to a file:\n\npacker build . 2>&1 | tee build.log',
    };
  }

  _releaseVnc() {
    if (this.vncPort) this.ctx.websockify.release(this.vncPort, this.holder);
    this.vncPort = null;
    this.webPort = null;
  }

  _postState(force) {
    const b = this.vm;
    const msg = {
      type: 'state',
      status: this.running ? 'running' : 'ended',
      kind: b?.kind,
      left: b ? this._left() : null,
      hasSerial: b ? b.kind === 'qemu' || b.kind === 'proxmox' || !!b.esxi : true,
      vm: b && {
        id: b.id,
        name: b.name,
        pid: b.pid,
        template: b.packer?.template?.dir ?? b.packer?.cwd ?? null,
        templateFile: b.packer?.template?.file ?? null,
        packerPid: b.packer?.pid ?? null,
        startedAt: b.startedAt,
      },
    };
    const key = JSON.stringify(msg);
    if (!force && key === this.lastState) return;
    this.lastState = key;
    this.panel.webview.postMessage(msg);
  }

  _onMessage(m) {
    switch (m.type) {
      case 'ready':
        // Fresh webview (first load or reload): resend everything.
        this._postState(true);
        if (this.screen) this.panel.webview.postMessage({ type: 'screen', ...this.screen });
        if (this.container) this.panel.webview.postMessage({ type: 'container', info: this.container });
        this.panel.webview.postMessage({ type: 'stage', stage: this.stage ?? null });
        this.serial.restart();
        this.packer.restart();
        break;
      case 'openExternal': {
        const left = this.vm && this._left();
        const url = left?.externalUrl || left?.url;
        if (url) vscode.env.openExternal(vscode.Uri.parse(url));
        break;
      }
      case 'containerShell': {
        const id = this.vm?.docker?.containerId;
        if (!id) break;
        const term = vscode.window.createTerminal({ name: `${this.vm.shortName} (container)`, ...this.ctx.docker.shellCommand(id) });
        term.show();
        break;
      }
      case 'openTemplate': {
        // Opens the template next to the build tab, as a permanent (non-preview) tab.
        const t = this.vm?.packer?.template;
        if (t?.file) {
          vscode.window.showTextDocument(vscode.Uri.file(t.file), { preview: false });
        } else if (t?.dir) {
          vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(t.dir));
        }
        break;
      }
      case 'openFile': {
        const file = (m.stream === 'packer' ? this.packer : this.serial).source?.file;
        if (file) vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
        break;
      }
      case 'saveLayout':
        this.ctx.state.update('layout', m.layout);
        break;
    }
  }

  _dispose() {
    this.disposed = true;
    this.serial.dispose();
    this.packer.dispose();
    this._releaseVnc();
    this.ctx.onDispose(this);
  }

  _html() {
    const wv = this.panel.webview;
    const res = (...p) => wv.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, ...p));
    const nonce = crypto.randomBytes(16).toString('base64');
    const saved = this.ctx.state.get('layout');
    const layout = saved && saved.show ? saved : null; // ignore the old single-split format
    const scrollback = vscode.workspace.getConfiguration('packerBuddy').get('scrollback');
    const pane = (id, title, actions) => `
    <section id="${id}-pane" class="pane ${id}">
      <div class="pane-head"${id === 'vnc' ? '' : ` data-fold="${id}" title="Click to fold or unfold"`}>
        ${id === 'vnc' ? '' : '<span class="chevron">▾</span>'}
        <span class="pane-title" id="${id}-title">${title}</span>
        <span class="pane-sub" id="${id}-sub"></span>
        <span class="spacer"></span>
        ${actions}
        <button class="icon max" data-max="${id}" title="Maximize or restore this pane">⤢</button>
      </div>
      <div class="pane-body">
        ${id === 'vnc' ? '<iframe id="vnc" allow="clipboard-read; clipboard-write; fullscreen"></iframe><div id="container-view" class="container-view hidden"></div>' : `<div class="term" id="${id}-term"></div>`}
        <div class="overlay" id="${id}-msg"></div>
      </div>
    </section>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http: https:; img-src ${wv.cspSource} data:; style-src ${wv.cspSource} 'unsafe-inline'; font-src ${wv.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${res('node_modules', '@xterm', 'xterm', 'css', 'xterm.css')}">
<link rel="stylesheet" href="${res('media', 'panel.css')}">
</head>
<body>
<header>
  <span class="title" id="title"></span>
  <span class="stage" id="stage"><span class="dot"></span><span id="stage-label"></span></span>
  <span class="badge" id="status"></span>
  <a class="template" id="template" href="#"></a>
  <span class="meta" id="meta"></span>
  <span class="spacer"></span>
  <div class="buttons" title="Show or hide panes">
    <button class="toggle vnc" data-toggle="vnc" id="toggle-left">VNC</button>
    <button class="toggle serial" data-toggle="serial">Serial</button>
    <button class="toggle packer" data-toggle="packer">Packer</button>
    <span class="sep"></span>
    <button class="toggle" id="auto-width">Auto width</button>
  </div>
</header>
<main id="main">
  ${pane('vnc', 'VNC', '<button id="shell" class="hidden" title="Open a shell in the container in a terminal">Open shell</button><button id="reload" title="Reload the console">Reconnect</button><button id="external" title="Open the console in a browser tab">Pop out</button>')}
  <div class="divider" id="divider-x" title="Drag to resize; double-click to fit the VM's screen"></div>
  <div id="right">
    ${pane('serial', 'Serial console', '<button data-open="serial" title="Open the serial log in an editor">Open file</button>')}
    <div class="divider" id="divider-y"></div>
    ${pane('packer', 'Packer output', '<button data-open="packer" title="Open Packer\'s output file in an editor">Open file</button>')}
  </div>
</main>
<script nonce="${nonce}">window.PACKER_BUDDY_INIT = ${JSON.stringify({ layout, scrollback })};</script>
<script nonce="${nonce}" src="${res('node_modules', '@xterm', 'xterm', 'lib', 'xterm.js')}"></script>
<script nonce="${nonce}" src="${res('node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js')}"></script>
<script nonce="${nonce}" src="${res('media', 'panel.js')}"></script>
</body>
</html>`;
  }
}

module.exports = { BuildPanel, novncUrl };
