// Works out which step of the build each VM is at, preferably from Packer's own output (the
// same file or terminal capture the Packer pane shows), otherwise estimated from Packer's open
// connections to the VM's VNC and SSH/WinRM ports.
'use strict';

const fs = require('fs');

/** In build order; a VM only ever moves forward through these until the next rebuild. */
const STAGES = {
  creating: { order: 0, label: 'Creating VM', color: 'grey' },
  boot: { order: 1, label: 'Typing boot commands', color: 'red' },
  waiting: { order: 2, label: 'Waiting for SSH', color: 'yellow' },
  provisioning: { order: 3, label: 'Provisioning via SSH', color: 'green' },
  finishing: { order: 4, label: 'Shutting down', color: 'blue' },
  done: { order: 5, label: 'Finished', color: 'done' },
  failed: { order: 6, label: 'Failed', color: 'failed' },
};

// Lines Packer prints, with or without the "==> " / "    " prefix (Say vs Message, terminal vs file).
const RULES = [
  [/^Build '[^']+' errored/, 'failed'],
  [/^Build '[^']+' finished/, 'done'],
  [/^==> [\w.-]+ \([\w.-]+\): /, 'finishing'], // post-processor output, e.g. "==> qemu.vm (shell-local): ..."
  [
    /[\w.-]+: (Gracefully halting|Halting the virtual machine|Waiting for shutdown|Forcibly halting|Stopping VM|Converting VM to template|Deleting CD disk|Committing the container|Exporting the container|Killing the container|Running shutdown command|Powering off virtual machine|Stopping virtual machine|Converting virtual machine to template|Marking as a template|Exporting to Open Virtualization Format|Exporting virtual machine|Compacting all attached virtual disks|Closing sessions)/,
    'finishing',
  ],
  [/[\w.-]+: (Connected to (SSH|WinRM)!|Provisioning with )/, 'provisioning'],
  [/[\w.-]+: (Waiting for (SSH|WinRM) to become available|Using (SSH|WinRM) communicator|Waiting for IP)/, 'waiting'],
  [/[\w.-]+: (Connecting to VM via VNC|Connecting to VNC|Typing the boot command|Typing boot command)/, 'boot'],
  [
    /[\w.-]+: (Retrieving ISO|Creating |Starting VM|Waiting \d+\w* for boot|Pulling Docker image|Starting docker container|Mounting ISO images|Powering on virtual machine|Uploading ISO)/,
    'creating',
  ],
];

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;

function classify(line) {
  const clean = line.replace(ANSI, '').replace(/\r/g, '');
  for (const [re, stage] of RULES) if (re.test(clean)) return { stage, detail: clean.replace(/^(==>|\s+)\s*/, '') };
  return null;
}

// ~~~~~ Connection-based estimate ~~~~~

function readFds(pid) {
  try {
    return fs.readdirSync(`/proc/${pid}/fd`).map((fd) => {
      try {
        return fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        return '';
      }
    });
  } catch {
    return [];
  }
}

function childrenOf() {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const raw = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(raw.slice(raw.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(d));
    } catch {
      /* gone */
    }
  }
  return kids;
}

/** Remote ports of the ESTABLISHED TCP connections held by packer and its plugins. */
function packerConnections(packerPid, skipPid) {
  const kids = childrenOf();
  const inodes = new Set();
  const stack = [packerPid];
  while (stack.length) {
    const pid = stack.pop();
    if (pid === skipPid) continue; // QEMU's own sockets don't count
    for (const t of readFds(pid)) {
      const m = /^socket:\[(\d+)\]$/.exec(t);
      if (m) inodes.add(m[1]);
    }
    stack.push(...(kids.get(pid) || []));
  }
  const ports = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let rows = [];
    try {
      rows = fs.readFileSync(file, 'utf8').split('\n').slice(1);
    } catch {
      continue;
    }
    for (const row of rows) {
      const f = row.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== '01' || !inodes.has(f[9])) continue; // 01 = ESTABLISHED
      ports.add(parseInt(f[2].split(':')[1], 16));
    }
  }
  return ports;
}

// ~~~~~ Tracker ~~~~~

class StageTracker {
  /** @param {{ find: (vm: object) => object | null }} captures */
  constructor(captures) {
    this.captures = captures;
    /** vm.id -> entry */
    this.entries = new Map();
  }

  /**
   * Updates every VM's stage. Call once per discovery pass with the running VMs.
   * VMs that have exited keep being followed while their packer process runs.
   */
  update(vms) {
    const now = Date.now();
    const running = new Set(vms.map((v) => v.id));
    for (const vm of vms) {
      let e = this.entries.get(vm.id);
      if (!e || e.pid !== vm.pid) {
        this._close(e);
        e = { vm, pid: vm.pid, packerPid: vm.packer?.pid ?? null, stage: 'creating', detail: '', estimated: true };
        this.entries.set(vm.id, e);
      }
      e.vm = vm;
      e.kind = vm.kind;
      // A QEMU build whose VM has come and gone is shutting down / post-processing.
      if (vm.qemu) e.hadQemu = true;
      e.vmRunning = !!vm.qemu || vm.kind !== 'qemu';
      if (e.hadQemu && !vm.qemu) this._advance(e, 'finishing', '', true);
      e.seen = now;
      this._follow(e, vm);
    }
    for (const [id, e] of this.entries) {
      if (running.has(id)) continue;
      e.vmRunning = false;
      const packerAlive = e.packerPid && isAlive(e.packerPid);
      if (packerAlive) {
        this._read(e);
        this._advance(e, 'finishing', '', e.estimated);
      } else if (e.stage !== 'done' && e.stage !== 'failed') {
        this._read(e);
        if (e.stage !== 'done' && e.stage !== 'failed') this._advance(e, 'done', '', true);
      }
      if (!packerAlive && now - e.seen > 30 * 60 * 1000) {
        this._close(e);
        this.entries.delete(id);
      }
    }
  }

  /** @returns {{ stage: string, label: string, color: string, detail: string, estimated: boolean } | null} */
  get(id) {
    const e = this.entries.get(id);
    if (!e) return null;
    const def = STAGES[e.stage];
    let label = def.label;
    if (e.stage === 'finishing') {
      const d = e.detail || '';
      if (/^[\w.-]+ \([\w.-]+\):/.test(d) || !e.vmRunning) label = 'Post-processing';
      else if (/Converting VM to template/.test(d)) label = 'Converting to template';
      else if (/Committing|Exporting|Killing the container/.test(d)) label = 'Committing image';
      else label = 'Shutting down';
    }
    if (e.kind === 'docker' && e.stage === 'creating') label = 'Starting container';
    if (e.kind === 'docker' && e.stage === 'provisioning') label = 'Provisioning (docker exec)';
    if (e.stage === 'done' && e.estimated) label = 'Ended';
    if (e.stage === 'waiting' && /Waiting for IP/.test(e.detail || '')) label = 'Waiting for IP';
    if ((e.stage === 'waiting' || e.stage === 'provisioning') && /WinRM/.test(e.commLine || '')) {
      label = label.replace('SSH', 'WinRM');
    }
    return { stage: e.stage, label, color: def.color, detail: e.detail, estimated: e.estimated };
  }

  dispose() {
    for (const e of this.entries.values()) this._close(e);
  }

  _advance(e, stage, detail, estimated) {
    if (STAGES[stage].order < STAGES[e.stage].order) return;
    if (stage !== e.stage || !estimated) {
      e.stage = stage;
      if (detail) e.detail = detail;
      e.estimated = estimated;
    }
  }

  _onLine(e, line) {
    const hit = classify(line);
    if (!hit) return;
    if (/WinRM/.test(hit.detail)) e.commLine = hit.detail;
    this._advance(e, hit.stage, hit.detail, false);
  }

  _onText(e, text) {
    const lines = (e.partial + text).split(/\r?\n/);
    e.partial = lines.pop();
    if (e.partial.length > 64 * 1024) e.partial = '';
    for (const l of lines) this._onLine(e, l);
  }

  /** Attaches to Packer's output (file or terminal capture) or falls back to connections. */
  _follow(e, vm) {
    const file = vm.packer?.output?.file;
    const cap = !file && vm.packer ? this.captures.find(vm) : null;
    const key = file ? `file:${file}` : cap ? `cap:${cap.id}` : null;
    if (key !== e.sourceKey) {
      this._close(e);
      e.sourceKey = key;
      e.partial = '';
      if (file) {
        e.file = file;
        e.offset = 0;
      } else if (cap) {
        e.unsubscribe = cap.subscribe((buf) => this._onText(e, buf.toString('utf8')));
      }
    }
    if (e.file) this._read(e);
    if (!key && vm.packer && vm.qemu) this._estimate(e, vm);
  }

  _read(e) {
    if (!e.file) return;
    let fd;
    try {
      fd = fs.openSync(e.file, 'r');
      const size = fs.fstatSync(fd).size;
      if (size < e.offset) e.offset = 0;
      while (e.offset < size) {
        const len = Math.min(1024 * 1024, size - e.offset);
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, e.offset);
        if (n <= 0) break;
        e.offset += n;
        this._onText(e, buf.subarray(0, n).toString('utf8'));
      }
    } catch {
      /* unreadable or gone; keep the last stage */
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  // Without Packer's output: an open connection to the VNC port means it is typing the boot
  // command; one to a forwarded communicator port that stays up across two passes means it
  // is provisioning (QEMU's user networking accepts connections before the guest's sshd is up,
  // so brief ones while Packer retries are ignored).
  _estimate(e, vm) {
    let ports;
    try {
      ports = packerConnections(vm.packer.pid, vm.qemu.pid);
    } catch {
      return;
    }
    const comm = vm.forwardedPorts || [];
    const commUp = comm.some((p) => ports.has(p));
    if (commUp && e.commUpBefore) this._advance(e, 'provisioning', '', true);
    else if (vm.vnc && ports.has(vm.vnc.port)) this._advance(e, 'boot', '', true);
    else if (e.stage === 'boot') this._advance(e, 'waiting', '', true);
    e.commUpBefore = commUp;
  }

  _close(e) {
    if (!e) return;
    e.unsubscribe?.();
    e.unsubscribe = null;
    e.file = null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

module.exports = { StageTracker, STAGES, classify };
