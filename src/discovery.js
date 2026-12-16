// Finds Packer builds (and the QEMU VMs / Docker containers they run) by scanning /proc, and
// the websockify processes already proxying VNC ports. Plain Node with no VS Code imports, so the
// packer-buddy CLI can use it too.
'use strict';

const fs = require('fs');
const path = require('path');

const VNC_BASE_PORT = 5900;

function readArgv(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const argv = raw.split('\0');
    if (argv.length && argv[argv.length - 1] === '') argv.pop();
    return argv;
  } catch {
    return null;
  }
}

// Returns { comm, ppid, startTicks } from /proc/<pid>/stat. comm can contain spaces and
// parentheses, so the fields are read from after the last ')'.
function readStat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const open = raw.indexOf('(');
    const close = raw.lastIndexOf(')');
    const rest = raw.slice(close + 2).split(' ');
    return { comm: raw.slice(open + 1, close), ppid: Number(rest[1]), startTicks: Number(rest[19]) };
  } catch {
    return null;
  }
}

function readCwd(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

let bootTimeMs;
function bootTime() {
  if (bootTimeMs === undefined) {
    try {
      const m = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
      bootTimeMs = m ? Number(m[1]) * 1000 : 0;
    } catch {
      bootTimeMs = 0;
    }
  }
  return bootTimeMs;
}

function listPids() {
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);
}

// Value of the first occurrence of a QEMU flag, e.g. flag(argv, '-name').
function flagValues(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === flag || argv[i] === `-${flag}`) out.push(argv[i + 1]);
  }
  return out;
}

// QEMU option strings look like "value,key=v,key2=v2" or "key=v,...".
function parseOpts(str) {
  const parts = str.split(',');
  const opts = {};
  let positional;
  parts.forEach((p, i) => {
    const eq = p.indexOf('=');
    if (eq === -1) {
      if (i === 0) positional = p;
      else opts[p] = true;
    } else {
      opts[p.slice(0, eq)] = p.slice(eq + 1);
    }
  });
  return { positional, opts };
}

function parseName(argv) {
  const v = flagValues(argv, '-name')[0];
  if (!v) return null;
  const { positional, opts } = parseOpts(v);
  return opts.guest || positional || null;
}

// "-vnc 0.0.0.0:47" -> { host: '127.0.0.1', port: 5947 }. Unix-socket VNC is not supported.
function parseVnc(argv) {
  const v = flagValues(argv, '-vnc')[0];
  if (!v) return null;
  const { positional } = parseOpts(v);
  if (!positional || positional.startsWith('unix:') || positional === 'none') return null;
  const idx = positional.lastIndexOf(':');
  if (idx === -1) return null;
  const display = Number(positional.slice(idx + 1));
  if (!Number.isInteger(display)) return null;
  let host = positional.slice(0, idx).replace(/^\[|\]$/g, '');
  if (!host || host === '0.0.0.0' || host === '::') host = '127.0.0.1';
  return { host, port: VNC_BASE_PORT + display, display };
}

// Finds the file the guest's serial console is written to: "-serial file:<path>", or a
// "-chardev file,path=<path>" / "-chardev ...,logfile=<path>" wired to the serial port.
function parseSerial(argv, cwd) {
  const resolve = (p) => (path.isAbsolute(p) || !cwd ? p : path.join(cwd, p));
  for (const v of flagValues(argv, '-serial')) {
    if (v.startsWith('file:')) return resolve(v.slice(5));
  }
  for (const v of flagValues(argv, '-chardev')) {
    const { positional, opts } = parseOpts(v);
    if (opts.logfile) return resolve(opts.logfile);
    if (positional === 'file' && opts.path) return resolve(opts.path);
  }
  return null;
}

// packer options that take their value as a separate argument ("-var x=y").
const PACKER_VALUE_OPTS = new Set(['-var', '-var-file', '-only', '-except', '-on-error', '-parallel-builds']);

/**
 * The template `packer build` was given (its last non-option argument, "." by default),
 * resolved against packer's working directory, and the file to open for it: main.pkr.hcl, else
 * the first *.pkr.hcl in the directory, or the file itself when a single file was given.
 * @returns {{ dir: string, file: string | null } | null}
 */
function findPackerTemplate(argv, cwd) {
  const build = argv.indexOf('build');
  if (!cwd || build === -1) return cwd ? { dir: cwd, file: null } : null;
  let target = '.';
  for (let i = build + 1; i < argv.length; i++) {
    const a = argv[i];
    if (PACKER_VALUE_OPTS.has(a)) i++;
    else if (!a.startsWith('-')) target = a;
  }
  const full = path.resolve(cwd, target);
  try {
    if (fs.statSync(full).isFile()) return { dir: path.dirname(full), file: full };
    const files = fs.readdirSync(full).sort();
    const pick =
      files.find((f) => f === 'main.pkr.hcl') ||
      files.find((f) => f.endsWith('.pkr.hcl') && !f.endsWith('.auto.pkrvars.hcl')) ||
      files.find((f) => f.endsWith('.pkr.json'));
    return { dir: full, file: pick ? path.join(full, pick) : null };
  } catch {
    return { dir: full, file: null, missing: true };
  }
}

// Host ports QEMU forwards into the guest ("-netdev user,...,hostfwd=tcp::3586-:22"); Packer's
// communicator (SSH/WinRM) connects through one of them.
function parseForwardedPorts(argv) {
  const ports = [];
  for (const flag of ['-netdev', '-nic', '-net']) {
    for (const v of flagValues(argv, flag)) {
      for (const m of v.matchAll(/hostfwd=tcp:[^:,]*:(\d+)-/g)) ports.push(Number(m[1]));
    }
  }
  return ports;
}

function readFdTarget(pid, fd) {
  try {
    return fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
  } catch {
    return null;
  }
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isWritableFd(pid, fd) {
  try {
    const m = /^flags:\s+([0-7]+)$/m.exec(fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'));
    const mode = m ? parseInt(m[1], 8) & 3 : 0;
    return mode === 1 || mode === 2;
  } catch {
    return false;
  }
}

function readEnv(pid, name) {
  try {
    const prefix = `${name}=`;
    const hit = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((e) => e.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

// A process reading this pipe on stdin (e.g. `tee build.log`) that writes a regular file.
function findPipeFile(pipe, exceptPid) {
  for (const pid of listPids()) {
    if (pid === exceptPid || readFdTarget(pid, 0) !== pipe) continue;
    let fds = [];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      if (fd === '0') continue;
      const target = readFdTarget(pid, fd);
      if (target && target.startsWith('/') && !target.startsWith('/dev/') && isRegularFile(target) && isWritableFd(pid, fd)) {
        return { file: target, via: `${path.basename(readArgv(pid)?.[0] || 'pipe')} (pid ${pid})` };
      }
    }
  }
  return null;
}

/**
 * Where a packer process's output can be read from a file: its stdout/stderr when they are
 * files (`> build.log`, Claude Code's task output), a `| tee <file>` it pipes into, or its
 * PACKER_LOG_PATH debug log. Returns null when it only goes to a terminal.
 * @returns {{ file: string, via: string } | null}
 */
function findPackerOutput(packerPid) {
  for (const fd of [1, 2]) {
    const target = readFdTarget(packerPid, fd);
    if (!target) continue;
    if (target.startsWith('/') && !target.startsWith('/dev/') && isRegularFile(target)) {
      return { file: target, via: fd === 1 ? 'stdout' : 'stderr' };
    }
    if (target.startsWith('pipe:')) {
      const hit = findPipeFile(target, packerPid);
      if (hit) return hit;
    }
  }
  const logPath = readEnv(packerPid, 'PACKER_LOG_PATH');
  if (logPath && readEnv(packerPid, 'PACKER_LOG') && isRegularFile(logPath)) {
    return { file: logPath, via: 'PACKER_LOG_PATH' };
  }
  return null;
}

// "libvirt-linux_debian-13-base.new.qcow2" -> "libvirt-linux_debian-13-base"
function cleanName(name) {
  return name.replace(/(\.new)?\.(qcow2|img|raw|vmdk|vdi)$/i, '').replace(/\.new$/, '');
}

// Short label for tabs: the part after the last "_" ("debian-13-base").
function shortName(name) {
  const idx = name.lastIndexOf('_');
  return idx === -1 || idx === name.length - 1 ? name : name.slice(idx + 1);
}

// Template folders that usually sit above the templates; with templateRoot "auto", the path
// below the nearest one names the build.
const AUTO_ROOTS = ['src', 'templates', 'packer'];

function findRepoRoot(dir) {
  for (let d = dir; d && d !== path.dirname(d); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
  }
  return null;
}

/**
 * Names a build from its template folder.
 *  - The folder's path is taken below `root` (a folder name, e.g. "src"), or with root "auto"
 *    below the nearest of src/templates/packer, else the git repository root, else its last
 *    three folders.
 *  - style "path":     segments joined with "-"                     linux-ubuntu-24.04 -> linux-ubuntu-24-04
 *  - style "prefixed": "<seg1>-<seg2>_<rest joined with ->"           proxmox/linux/ubuntu/24.04/base
 *                      -> proxmox-linux_ubuntu-24-04-base (for layouts like
 *                      src/<provider>/<family>/<os>/<version>/<variant>)
 * shortName (tab titles) is the part after "_" for "prefixed", else the last three segments.
 * @returns {{ name: string, shortName: string } | null}
 */
function nameFromTemplate(dir, naming = {}) {
  if (!dir) return null;
  const root = naming.root || 'auto';
  const parts = dir.split(path.sep).filter(Boolean);
  let rest = null;
  const roots = root === 'auto' ? AUTO_ROOTS : [root];
  for (let i = parts.length - 2; i >= 0 && !rest; i--) if (roots.includes(parts[i])) rest = parts.slice(i + 1);
  if (!rest && root === 'auto') {
    const repo = findRepoRoot(dir);
    if (repo && repo !== dir) rest = path.relative(repo, dir).split(path.sep);
  }
  if (!rest || !rest.length) rest = parts.slice(-3);
  const clean = rest.map((p) => p.replace(/\./g, '-'));
  if (naming.style === 'prefixed' && clean.length >= 3) {
    const short = clean.slice(2).join('-');
    return { name: `${clean[0]}-${clean[1]}_${short}`, shortName: short };
  }
  return { name: clean.join('-'), shortName: clean.slice(-3).join('-') };
}

/** Naming settings: from the caller (the extension's settings), else the environment (the CLI). */
function namingFrom(options) {
  return {
    root: options.naming?.root || process.env.PACKER_BUDDY_TEMPLATE_ROOT || 'auto',
    style: options.naming?.style || process.env.PACKER_BUDDY_NAME_STYLE || 'path',
  };
}

// docker CLI options (for the subcommands Packer runs) that take a separate value.
const DOCKER_VALUE_OPTS = new Set(['-u', '--user', '-w', '--workdir', '-e', '--env', '--env-file', '--detach-keys', '-c', '--change', '-m', '--message', '-a', '--author']);

// A container ID from a `docker exec|cp|commit|kill|...` command Packer is running.
function containerFromDockerArgv(argv) {
  const sub = argv[1];
  if (!['exec', 'cp', 'commit', 'kill', 'wait', 'stop', 'rm', 'attach', 'start'].includes(sub)) return null;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (DOCKER_VALUE_OPTS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    const m = /^([0-9a-f]{12,64})(:|$)/.exec(a);
    if (m) return m[1];
    if (sub !== 'cp') return null; // first positional of exec/commit/... is the container
  }
  return null;
}

// Facts that only appear in Packer's output, scanned incrementally per packer process.
const outputFacts = new Map(); // packer pid -> { file, offset, partial, containerId, image }
const FACT_RULES = [
  [/Container ID: ([0-9a-f]{12,64})/, 'containerId'],
  [/Pulling Docker image: (\S+)/, 'image'],
];

function scanOutputFacts(packerPid, file) {
  let f = outputFacts.get(packerPid);
  if (!f || f.file !== file) {
    f = { file, offset: 0, partial: '' };
    outputFacts.set(packerPid, f);
  }
  if (!file) return f;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size < f.offset) f.offset = 0;
    while (f.offset < size) {
      const len = Math.min(1024 * 1024, size - f.offset);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, f.offset);
      if (n <= 0) break;
      f.offset += n;
      const lines = (f.partial + buf.subarray(0, n).toString('utf8')).split('\n');
      f.partial = lines.pop().slice(-4096);
      for (const line of lines) {
        for (const [re, key] of FACT_RULES) {
          const m = re.exec(line);
          if (m) f[key] = m[1];
        }
      }
    }
  } catch {
    /* unreadable */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return f;
}

// A build's QEMU VM name, kept after QEMU exits so the build keeps its name (and its tab)
// while Packer runs post-processors. packer pid -> name
const qemuNames = new Map();

const BUILDER_KINDS = [
  [/qemu/, 'qemu'],
  [/proxmox/, 'proxmox'],
  [/docker/, 'docker'],
  [/vsphere/, 'vsphere'], // vsphere-iso / vsphere-clone, against vCenter or a standalone ESXi host
  [/vmware/, 'vmware'], // vmware-iso / vmware-vmx: desktop hypervisors only since plugin v2
];

/**
 * Lists running Packer builds (one per `packer build` process), whatever their builder:
 *   kind "qemu"    - local QEMU VM (libvirt templates): vnc, serialLog, forwardedPorts, qemu
 *   kind "proxmox" - VM on a Proxmox node (the extension finds it through the API)
 *   kind "docker"  - container: docker.containerId / docker.image once known
 *   kind "vsphere" - VM on vCenter / ESXi (the extension finds it through the vSphere API)
 *   kind "vmware"  - VMware Workstation/Fusion VM (stage and Packer output only)
 *   kind "other"   - any other builder, or one whose plugin hasn't started yet
 * With requirePacker off, QEMU VMs not started by Packer are listed too (kind "qemu", no packer).
 * @param {{ requirePacker?: boolean, naming?: { root?: string, style?: 'path' | 'prefixed' } }} [options]
 */
function findBuilds(options = {}) {
  const requirePacker = options.requirePacker !== false;
  const naming = namingFrom(options);
  const procs = new Map();
  const kids = new Map();
  for (const pid of listPids()) {
    const argv = readArgv(pid);
    const st = readStat(pid);
    if (!argv || !st) continue;
    procs.set(pid, { pid, argv, st, exe: path.basename(argv[0] || st.comm) });
    if (!kids.has(st.ppid)) kids.set(st.ppid, []);
    kids.get(st.ppid).push(pid);
  }
  const isPacker = (p) => p && (p.exe === 'packer' || p.st.comm === 'packer');
  const startOf = (p) => bootTime() + (p.st.startTicks / 100) * 1000;
  const descendants = (pid) => {
    const out = [];
    const stack = [...(kids.get(pid) || [])];
    while (stack.length) {
      const c = stack.pop();
      const p = procs.get(c);
      if (!p) continue;
      out.push(p);
      stack.push(...(kids.get(c) || []));
    }
    return out;
  };

  const builds = [];
  const claimedQemu = new Set();

  for (const p of procs.values()) {
    if (!isPacker(p) || !p.argv.includes('build') || isPacker(procs.get(p.st.ppid))) continue;
    // A build Packer Buddy started: its supervisor's shell is an ancestor of packer (or is packer).
    // That gives the output file and template even when the process hides its own (sg, other groups).
    const ancestors = new Set([p.pid]);
    for (let q = procs.get(p.st.ppid); q && !ancestors.has(q.pid); q = procs.get(q.st.ppid)) ancestors.add(q.pid);
    const run = (options.runs || []).find((r) => r.packerPid && ancestors.has(r.packerPid)) || null;
    const cwd = readCwd(p.pid) || (run ? run.templateDir : null);
    const template = findPackerTemplate(p.argv, cwd) || (run ? { dir: run.templateDir, file: run.templateFile } : null);
    const output = findPackerOutput(p.pid) || (run?.logFile && isRegularFile(run.logFile) ? { file: run.logFile, via: 'packer-buddy' } : null);
    const desc = descendants(p.pid);

    let kind = 'other';
    for (const d of desc) {
      if (!d.exe.startsWith('packer-plugin-')) continue;
      const hit = BUILDER_KINDS.find(([re]) => re.test(d.exe));
      if (hit) {
        kind = hit[1];
        break;
      }
    }
    const qemuProc = desc.find((d) => /^qemu-system-/.test(d.exe));
    if (qemuProc) {
      kind = 'qemu';
      claimedQemu.add(qemuProc.pid);
    }

    let docker = null;
    if (kind === 'docker') {
      const facts = scanOutputFacts(p.pid, output?.file);
      let containerId = null;
      for (const d of desc) if (d.exe === 'docker') containerId = containerFromDockerArgv(d.argv) || containerId;
      if (containerId) facts.containerId = facts.containerId || containerId;
      docker = { containerId: facts.containerId || containerId || null, image: facts.image || null };
    }

    const qemu = qemuProc
      ? { pid: qemuProc.pid, name: cleanName(parseName(qemuProc.argv) || `qemu-${qemuProc.pid}`), startedAt: startOf(qemuProc) }
      : null;
    if (qemu) qemuNames.set(p.pid, qemu.name);
    const named = template && !template.missing ? nameFromTemplate(template.dir, naming) : null;
    const name = named?.name || qemuNames.get(p.pid) || `packer-${p.pid}`;
    if (qemuNames.has(p.pid) && !qemu && kind === 'other') kind = 'qemu';
    builds.push({
      id: name,
      name,
      shortName: named?.shortName || shortName(name),
      kind,
      pid: p.pid,
      startedAt: startOf(p),
      qemu,
      vnc: qemuProc ? parseVnc(qemuProc.argv) : null,
      forwardedPorts: qemuProc ? parseForwardedPorts(qemuProc.argv) : [],
      serialLog: qemuProc ? parseSerial(qemuProc.argv, readCwd(qemuProc.pid) || cwd) : null,
      docker,
      packer: { pid: p.pid, cwd, command: p.argv.join(' '), template, output, runId: run?.id ?? null },
    });
  }

  if (!requirePacker) {
    for (const p of procs.values()) {
      if (!/^qemu-system-/.test(p.exe) || claimedQemu.has(p.pid)) continue;
      const name = cleanName(parseName(p.argv) || `qemu-${p.pid}`);
      builds.push({
        id: name,
        name,
        shortName: shortName(name),
        kind: 'qemu',
        pid: p.pid,
        startedAt: startOf(p),
        qemu: { pid: p.pid, name, startedAt: startOf(p) },
        vnc: parseVnc(p.argv),
        forwardedPorts: parseForwardedPorts(p.argv),
        serialLog: parseSerial(p.argv, readCwd(p.pid)),
        docker: null,
        packer: null,
      });
    }
  }

  for (const pid of outputFacts.keys()) if (!procs.has(pid)) outputFacts.delete(pid);
  for (const pid of qemuNames.keys()) if (!procs.has(pid)) qemuNames.delete(pid);

  // Two builds of the same template at once get the pid appended so ids stay unique.
  const seen = new Map();
  for (const b of builds) seen.set(b.id, (seen.get(b.id) || 0) + 1);
  for (const b of builds) if (seen.get(b.id) > 1) b.id = `${b.name}#${b.pid}`;
  return builds.sort((a, b) => a.startedAt - b.startedAt);
}

// websockify options that take a separate value argument.
const WEBSOCKIFY_VALUE_OPTS = new Set([
  '--web', '--cert', '--key', '--key-password', '--ssl-ciphers', '--ssl-version',
  '--record', '--target-config', '--token-plugin', '--token-source', '--host-token',
  '--auth-plugin', '--auth-source', '--log-file', '--syslog', '--idle-timeout',
  '--timeout', '--heartbeat', '--cafile', '--file-only', '--wrap-mode', '--unix-target',
]);

/**
 * Lists running websockify processes that serve noVNC (--web) and forward to a TCP target.
 * @returns {Array<{pid:number, listenHost:string, listenPort:number, targetHost:string,
 *   targetPort:number, web:string}>}
 */
function findWebsockifies() {
  const out = [];
  for (const pid of listPids()) {
    const argv = readArgv(pid);
    if (!argv) continue;
    const scriptIdx = argv.findIndex((a, i) => i < 3 && /(^|\/)websockify(\.py)?$/.test(a));
    let start = scriptIdx;
    if (scriptIdx === -1) {
      // "python3 -m websockify ..."
      const m = argv.indexOf('-m');
      if (m !== -1 && argv[m + 1] === 'websockify') start = m + 1;
      else continue;
    }
    const positionals = [];
    let web = null;
    for (let i = start + 1; i < argv.length; i++) {
      const a = argv[i];
      if (a.startsWith('--') && a.includes('=')) {
        if (a.startsWith('--web=')) web = a.slice(6);
        continue;
      }
      if (WEBSOCKIFY_VALUE_OPTS.has(a)) {
        if (a === '--web') web = argv[i + 1];
        i++;
        continue;
      }
      if (a.startsWith('-')) continue;
      positionals.push(a);
    }
    if (!web || positionals.length < 2) continue;
    const split = (s) => {
      const idx = s.lastIndexOf(':');
      return idx === -1 ? { host: '', port: Number(s) } : { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
    };
    const listen = split(positionals[0]);
    const target = split(positionals[1]);
    if (!listen.port || !target.port) continue;
    out.push({
      pid,
      listenHost: listen.host,
      listenPort: listen.port,
      targetHost: target.host || 'localhost',
      targetPort: target.port,
      web,
    });
  }
  return out;
}

/**
 * Picks the VM a user/LLM meant: exact id/name/shortName first, then a unique substring match.
 * @returns {{ vm?: object, matches: object[] }}
 */
function matchVm(vms, query) {
  if (!query) return { vm: vms.length === 1 ? vms[0] : undefined, matches: vms };
  // "-", "_" and "." are interchangeable, so names from either naming style match.
  const norm = (s) => String(s).toLowerCase().replace(/[_.]/g, '-');
  const q = norm(query);
  const exact = vms.filter((v) => [v.id, v.name, v.shortName, ...(v.hostNames || [])].some((s) => s && norm(s) === q));
  if (exact.length === 1) return { vm: exact[0], matches: exact };
  const partial = vms.filter((v) => norm(v.id).includes(q));
  return { vm: partial.length === 1 ? partial[0] : undefined, matches: partial };
}

module.exports = { findBuilds, findVms: findBuilds, nameFromTemplate, findWebsockifies, findPackerOutput, matchVm, shortName };
