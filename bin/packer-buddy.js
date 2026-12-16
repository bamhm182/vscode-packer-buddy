#!/usr/bin/env node
// packer-buddy: list running Packer builds and open their VNC/serial tabs in code-server.
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { findBuilds: findVms, matchVm } = require('../src/discovery');
const { SOCKET_DIR } = require('../src/ipc');
const { StageTracker } = require('../src/stages');
const { resolve: resolveConfig } = require('../src/config');
const { resolveTemplate } = require('../src/templates');
const runs = require('../src/runs');

const USAGE = `Usage: packer-buddy <command> [options]

Watch Packer VM builds (noVNC + serial console) in code-server tabs.

Commands:
  build [<template>]            Start a build that keeps running if the editor closes. <template> is a
                                path (folder or any file in it), its path below a template root, or
                                part of one; default: the template at or above the current directory
       [--follow]               Stream the output and exit with the build's exit code
       [--no-open]              Don't open the build's tab in the editor
  validate [<template>]         Run packer init and validate in the foreground (exit code = result)
  stop [<name>]                 Stop a build Packer Buddy started, like Ctrl+C (twice: quit now)
  runs [--json]                 Recent builds Packer Buddy started, running or not
  list [--json]                 Running builds, their VNC port, serial log and tab state
  open [<name>] [--all]         Open the build's tab (name: full name or any unique part of it;
                                may be left out when only one build is running)
       [--wait <seconds>]       Wait up to <seconds> for a matching build to start first
       [--focus]                Move focus to the tab (default: keep focus in the terminal)
  close [<name>] [--all]        Close build tabs
  terminal --name <title> [--cwd <dir>] [--focus] -- <command...>
                                Run a command in a new editor terminal with that title
  log <name> [-n <lines>]       Print the end of the serial log as plain text (ANSI removed)
       [--packer]               Packer's output instead (when it goes to a file)
       [--raw]                  Print the raw bytes instead
  skill                         Print the agent skill that describes this CLI (SKILL.md)
  skill install [--dir <dir>]   Copy it to <dir>/packer-buddy/SKILL.md; <dir> defaults to
                                .claude/skills in the current directory (.agents/skills with --agents)
  help                          Show this help

Examples:
  packer-buddy open debian-13 --wait 120
  packer-buddy log debian-13 -n 50
`;

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts.rest = argv.slice(i + 1);
      break;
    }
    if (a === '--name') {
      opts.name = argv[++i];
      continue;
    }
    if (a === '--cwd') {
      opts.cwd = argv[++i];
      continue;
    }
    if (a === '--dir') {
      opts.dir = argv[++i];
      continue;
    }
    if (a === '--agents') {
      opts.agents = true;
      continue;
    }
    if (a === '--json' || a === '--all' || a === '--follow' || a === '--no-open' || a === '--focus' || a === '--raw' || a === '--packer') opts[a.slice(2)] = true;
    else if (a === '--wait') opts.wait = Number(argv[++i]);
    else if (a === '-n' || a === '--lines') opts.lines = Number(argv[++i]);
    else if (a === '-h' || a === '--help') opts._.unshift('help');
    else opts._.push(a);
  }
  return opts;
}

function fail(msg, code = 1) {
  process.stderr.write(`packer-buddy: ${msg}\n`);
  process.exit(code);
}

// ~~~~~ Talking to the extension ~~~~~

function request(sock, payload, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(sock);
    let buf = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('timed out waiting for code-server'));
    }, timeoutMs);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify(payload) + '\n'));
    conn.on('data', (d) => (buf += d));
    conn.on('end', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf));
      } catch (e) {
        reject(e);
      }
    });
    conn.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

// This terminal's own window first, then the most recently started code-server window.
async function findSocket() {
  const candidates = [];
  if (process.env.PACKER_BUDDY_SOCKET) candidates.push(process.env.PACKER_BUDDY_SOCKET);
  try {
    const others = fs
      .readdirSync(SOCKET_DIR)
      .filter((f) => f.endsWith('.sock'))
      .map((f) => path.join(SOCKET_DIR, f))
      .map((p) => ({ p, t: fs.statSync(p).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .map((x) => x.p);
    candidates.push(...others);
  } catch {
    /* no dir */
  }
  for (const sock of [...new Set(candidates)]) {
    try {
      const res = await request(sock, { cmd: 'ping' }, 2000);
      if (res.ok) return sock;
    } catch {
      /* stale */
    }
  }
  return null;
}

async function requireSocket() {
  const sock = await findSocket();
  if (!sock) {
    fail('cannot reach the Packer Buddy extension. Is code-server open in a browser with the extension installed?');
  }
  return sock;
}

// ~~~~~ Commands ~~~~~

function fmtAge(iso) {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m${String(s % 60).padStart(2, '0')}s`;
}

async function cmdList(opts) {
  const sock = await findSocket();
  let list;
  if (sock) {
    list = (await request(sock, { cmd: 'list' })).vms;
  } else {
    const vms = findVms();
    const tracker = new StageTracker({ find: () => null });
    tracker.update(vms);
    list = vms.map((vm) => ({
      id: vm.id,
      name: vm.name,
      shortName: vm.shortName,
      kind: vm.kind,
      pid: vm.pid,
      container: vm.docker?.containerId ?? null,
      startedAt: new Date(vm.startedAt).toISOString(),
      vncPort: vm.vnc?.port ?? null,
      serialLog: vm.serialLog,
      packerOutput: vm.packer?.output?.file ?? null,
      stage: tracker.get(vm.id)?.label ?? null,
      stageEstimated: tracker.get(vm.id)?.estimated ?? null,
      template: vm.packer?.template?.dir ?? vm.packer?.cwd ?? null,
      tabOpen: null,
      novncUrl: null,
    }));
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(list, null, 2) + '\n');
    return;
  }
  if (!list.length) {
    console.log('No Packer builds are running.');
    return;
  }
  for (const vm of list) {
    console.log(`${vm.id}${vm.stage ? `  [${vm.stage}${vm.stageEstimated ? ', estimated' : ''}]` : ''}`);
    const kind = { qemu: 'QEMU', proxmox: 'Proxmox', vsphere: 'vSphere/ESXi', vmware: 'VMware', docker: 'Docker' }[vm.kind] || 'Packer';
    const where =
      vm.kind === 'qemu'
        ? `VNC ${vm.vncPort ? `:${vm.vncPort}` : 'not started'}`
        : vm.kind === 'proxmox'
          ? vm.proxmoxVm
            ? `Proxmox VM ${vm.proxmoxVm.vmid} on ${vm.proxmoxVm.node} (${vm.proxmoxVm.status})`
            : 'Proxmox VM not found yet'
          : vm.kind === 'vsphere'
            ? vm.vsphereVm
              ? `vSphere VM ${vm.vsphereVm.name} on ${vm.vsphereVm.server} (${vm.vsphereVm.powerState})`
              : 'vSphere VM not found yet'
            : vm.kind === 'docker'
            ? `container ${vm.container ? vm.container.slice(0, 12) : 'not started'}`
            : '';
    const tab = vm.tabOpen === null ? 'unknown (extension not reachable)' : vm.tabOpen ? 'open' : 'closed';
    console.log(`  ${kind} build, up ${fmtAge(vm.startedAt)}, packer pid ${vm.pid}${where ? `, ${where}` : ''}, tab ${tab}`);
    if (vm.template) console.log(`  template: ${vm.template}`);
    if (vm.serialLog) console.log(`  serial:   ${vm.serialLog}`);
    if (vm.packerOutput) console.log(`  packer:   ${vm.packerOutput}`);
    if (vm.novncUrl) console.log(`  noVNC:    ${vm.novncUrl}`);
  }
}

async function cmdOpen(opts) {
  const sock = await requireSocket();
  const target = opts._[1];
  if (opts.wait > 0) {
    const end = Date.now() + opts.wait * 1000;
    process.stderr.write(`Waiting up to ${opts.wait}s for ${target ? `"${target}"` : 'a build'} to start...\n`);
    for (;;) {
      const vms = findVms();
      if (opts.all ? vms.length : matchVm(vms, target).vm) break;
      if (Date.now() > end) fail(`no matching build started within ${opts.wait}s`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const res = await request(sock, { cmd: 'open', target, all: !!opts.all, focus: !!opts.focus });
  if (!res.ok) {
    fail(`${res.error}${res.candidates?.length ? `\nRunning builds:\n  ${res.candidates.join('\n  ')}` : ''}`);
  }
  if (opts.json) return console.log(JSON.stringify(res.opened, null, 2));
  for (const vm of res.opened) {
    console.log(`Opened tab for ${vm.id}`);
    if (vm.novncUrl) console.log(`  noVNC:  ${vm.novncUrl}`);
    if (vm.serialLog) console.log(`  serial: ${vm.serialLog}`);
  }
}

const shellQuote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`);

async function cmdTerminal(opts) {
  if (!opts.rest?.length) fail('give the command after --, e.g. packer-buddy terminal --name build -- make');
  const sock = await requireSocket();
  const res = await request(sock, {
    cmd: 'terminal',
    name: opts.name,
    cwd: opts.cwd ? path.resolve(opts.cwd) : process.cwd(),
    command: opts.rest.map(shellQuote).join(' '),
    focus: !!opts.focus,
  });
  if (!res.ok) fail(res.error);
  console.log(`Started in terminal "${res.name}"`);
}

async function cmdClose(opts) {
  const sock = await requireSocket();
  if (!opts.all && !opts._[1]) fail('give a build name or --all');
  const res = await request(sock, { cmd: 'close', target: opts._[1], all: !!opts.all });
  if (!res.ok) fail(res.error);
  console.log(res.closed.length ? `Closed: ${res.closed.join(', ')}` : 'No matching tabs were open.');
}

// Removes terminal control sequences and redraw noise so an LLM can read installer output.
function stripAnsi(text) {
  return text
    .replace(/\x1b\[[0-9;?=]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '') // OSC
    .replace(/\x1b[()][0-9A-Za-z]/g, '') // charset
    .replace(/\x1b[=>78DEHMNOZc]/g, '')
    .replace(/\r+\n/g, '\n')
    .replace(/[^\n]*\r(?!\n)/g, '') // carriage-return overwrites: keep the last write
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

async function cmdLog(opts) {
  const vms = findVms();
  const { vm, matches } = matchVm(vms, opts._[1]);
  if (!vm) {
    fail(
      !vms.length
        ? 'No Packer builds are running.'
        : `${opts._[1] ? `"${opts._[1]}" does not match exactly one build` : 'several builds are running; name one'}.\nRunning builds:\n  ${(matches.length ? matches : vms).map((v) => v.id).join('\n  ')}`
    );
  }
  const file = opts.packer ? vm.packer?.output?.file : vm.serialLog;
  if (!file) {
    fail(opts.packer ? `${vm.id}: Packer's output goes to a terminal, not a file` : `${vm.id} has no serial log file`);
  }
  const lines = opts.lines > 0 ? opts.lines : 40;
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const want = Math.min(size, Math.max(64 * 1024, lines * 400));
  const buf = Buffer.alloc(want);
  fs.readSync(fd, buf, 0, want, size - want);
  fs.closeSync(fd);
  if (opts.raw) {
    process.stdout.write(buf);
    return;
  }
  const text = stripAnsi(buf.toString('utf8'))
    .split('\n')
    .filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
  process.stdout.write(text.slice(-lines).join('\n') + '\n');
}

// ~~~~~ Starting builds ~~~~~

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENDED_WORD = { finished: 'finished', failed: 'failed', stopped: 'stopped', lost: 'lost (its supervisor disappeared)' };

// Finds the template named on the command line and the configuration that applies to it.
function templateAndConfig(arg) {
  const asPath = arg && fs.existsSync(path.resolve(arg)) ? path.resolve(arg) : process.cwd();
  const cfg0 = resolveConfig(asPath);
  const res = resolveTemplate(arg, cfg0.roots, { marker: cfg0.marker });
  if (res.candidates) {
    fail(`"${arg}" matches ${res.candidates.length} templates; be more specific:\n  ${res.candidates.slice(0, 15).map((t) => t.rel).join('\n  ')}${res.candidates.length > 15 ? '\n  ...' : ''}`);
  }
  if (res.error) fail(res.error);
  const cfg = resolveConfig(res.template.dir);
  if (cfg.error) process.stderr.write(`packer-buddy: ignoring ${cfg.error}\n`);
  return { template: res.template, cfg };
}

async function followRun(run) {
  let pos = 0;
  const drain = () => {
    const size = fs.statSync(run.logFile).size;
    if (size <= pos) return;
    const fd = fs.openSync(run.logFile, 'r');
    const buf = Buffer.alloc(size - pos);
    fs.readSync(fd, buf, 0, buf.length, pos);
    fs.closeSync(fd);
    pos = size;
    process.stdout.write(buf);
  };
  let cur = run;
  for (;;) {
    cur = runs.readRun(run.dir) || cur;
    drain();
    if (!runs.ACTIVE.has(cur.status)) break;
    if (cur.status === 'running' && !runs.isAlive(cur.supervisorPid)) cur = runs.listRuns().find((r) => r.id === run.id) || cur;
    await sleep(500);
  }
  drain();
  process.exitCode = cur.status === 'finished' ? 0 : cur.exitCode || 1;
}

async function cmdBuild(opts) {
  const { template, cfg } = templateAndConfig(opts._[1]);
  let run;
  try {
    run = runs.startRun(template, cfg, { node: process.env.PACKER_BUDDY_NODE || process.execPath });
  } catch (e) {
    fail(e.message);
  }
  // Have the editor open the build's tab as soon as Packer starts (it keeps running either way)
  let tab = false;
  if (!opts['no-open']) {
    const sock = await findSocket();
    if (sock) tab = !!(await request(sock, { cmd: 'expect', templateDir: template.dir }).catch(() => ({}))).ok;
  }
  if (opts.json) {
    const { spec, ...info } = run;
    console.log(JSON.stringify({ ...info, tabWillOpen: tab }, null, 2));
  } else {
    console.log(`Started ${template.rel} (run ${run.id})`);
    console.log(`  output: ${run.logFile}`);
    console.log(`  ${tab ? 'its tab opens in the editor when Packer starts' : 'no editor reachable (or --no-open); it keeps running on its own'}`);
    console.log(`  stop:   packer-buddy stop ${run.id}`);
  }
  if (opts.follow) {
    console.log('');
    await followRun(run);
  }
}

async function cmdValidate(opts) {
  const { template, cfg } = templateAndConfig(opts._[1]);
  const { env, problems } = runs.buildEnv(cfg.build);
  problems.forEach((p) => process.stderr.write(`warning: ${p}\n`));
  const { spawnSync } = require('child_process');
  console.log(`Validating ${template.rel}`);
  for (const command of [cfg.build.initCommand, cfg.build.validateCommand].filter(Boolean)) {
    const r = spawnSync('sh', ['-c', command], { cwd: template.dir, env, stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
}

function cmdStop(opts) {
  const active = runs.activeRuns();
  const hits = runs.matchRuns(active, opts._[1]);
  if (!active.length) fail('no builds started by Packer Buddy are running.');
  if (hits.length !== 1) {
    fail(`${opts._[1] ? `"${opts._[1]}" does not match exactly one build` : 'several builds are running; name one'}.\nRunning:\n  ${(hits.length ? hits : active).map((r) => `${r.id}  (${r.templateRel})`).join('\n  ')}`);
  }
  try {
    runs.stopRun(hits[0]);
  } catch (e) {
    fail(e.message);
  }
  console.log(`Sent Ctrl+C to ${hits[0].id}; Packer is cleaning up. Run stop again to make it quit immediately.`);
}

function cmdRuns(opts) {
  const list = runs.listRuns().slice(0, 30);
  if (opts.json) return console.log(JSON.stringify(list.map(({ spec, ...r }) => r), null, 2));
  if (!list.length) return console.log('No builds have been started by Packer Buddy.');
  for (const r of list) {
    const state = runs.ACTIVE.has(r.status) ? `running ${fmtAge(new Date(r.startedAt).toISOString())}` : `${ENDED_WORD[r.status] || r.status} ${fmtAge(new Date(r.endedAt || r.startedAt).toISOString())} ago`;
    console.log(`${r.id}  [${state}]${r.exitCode ? ` exit ${r.exitCode}` : ''}`);
    console.log(`  template: ${r.templateRel}`);
    console.log(`  output:   ${r.logFile}`);
  }
}

const SKILL = path.join(__dirname, '..', 'skills', 'packer-buddy', 'SKILL.md');

function cmdSkill(opts) {
  const text = fs.readFileSync(SKILL, 'utf8');
  if (opts._[1] === undefined) return process.stdout.write(text);
  if (opts._[1] !== 'install') fail(`unknown skill command "${opts._[1]}" (try "skill" or "skill install")`, 2);
  const dir = path.resolve(opts.dir || (opts.agents ? '.agents/skills' : '.claude/skills'), 'packer-buddy');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  const same = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text;
  fs.writeFileSync(file, text);
  console.log(`${same ? 'Already up to date' : 'Installed'}: ${file}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0] || 'help';
  switch (cmd) {
    case 'build':
      return cmdBuild(opts);
    case 'validate':
      return cmdValidate(opts);
    case 'stop':
      return cmdStop(opts);
    case 'runs':
      return cmdRuns(opts);
    case 'list':
    case 'ls':
      return cmdList(opts);
    case 'open':
      return cmdOpen(opts);
    case 'terminal':
      return cmdTerminal(opts);
    case 'close':
      return cmdClose(opts);
    case 'log':
    case 'tail':
      return cmdLog(opts);
    case 'skill':
      return cmdSkill(opts);
    case 'help':
      return process.stdout.write(USAGE);
    default:
      fail(`unknown command "${cmd}"\n\n${USAGE}`, 2);
  }
}

main().catch((e) => fail(e.message || String(e)));
