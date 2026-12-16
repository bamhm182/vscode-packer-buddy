// Builds started by Packer Buddy. Each run is a directory in the per-user state directory with a
// `run.json` (what was started and how it ended) and `output.log` (Packer's output). A small
// supervisor process (bin/packer-buddy-run.js), detached from whoever started it, runs the commands,
// so a build keeps going when the editor closes, and the next editor to open finds it here.
// Plain Node with no VS Code imports.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { SOCKET_DIR: STATE_DIR } = require('./ipc');

const RUNS_DIR = path.join(STATE_DIR, 'runs');
const SUPERVISOR = path.join(__dirname, '..', 'bin', 'packer-buddy-run.js');
const KEEP_RUNS = 60;
const KEEP_MS = 30 * 24 * 3600 * 1000;
const ACTIVE = new Set(['starting', 'running']);

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readRun(dir) {
  try {
    const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
    run.dir = dir;
    return run;
  } catch {
    return null;
  }
}

/** A run whose supervisor is gone without having recorded an end (killed, machine restarted). */
function reconcile(run) {
  if (!ACTIVE.has(run.status)) return run;
  // 'starting' is brief: the supervisor records its pid within moments
  const young = run.status === 'starting' && Date.now() - run.startedAt < 15000;
  if (young || isAlive(run.supervisorPid)) return run;
  const lost = { ...run, status: 'lost', endedAt: run.endedAt || Date.now() };
  try {
    const { dir, ...rest } = lost;
    writeJson(path.join(dir, 'run.json'), rest);
  } catch {
    /* read-only: report it anyway */
  }
  return lost;
}

/** Recent runs, newest first, with stale 'running' ones marked 'lost'. */
function listRuns() {
  let names = [];
  try {
    names = fs.readdirSync(RUNS_DIR);
  } catch {
    return [];
  }
  return names
    .map((n) => readRun(path.join(RUNS_DIR, n)))
    .filter(Boolean)
    .map(reconcile)
    .sort((a, b) => b.startedAt - a.startedAt);
}

const activeRuns = () => listRuns().filter((r) => ACTIVE.has(r.status));

/** Removes old runs (keeps the newest KEEP_RUNS, and nothing older than KEEP_MS). Never an active one. */
function prune() {
  listRuns()
    .slice(KEEP_RUNS)
    .concat(listRuns().filter((r) => Date.now() - r.startedAt > KEEP_MS))
    .filter((r) => !ACTIVE.has(r.status))
    .forEach((r) => fs.rmSync(r.dir, { recursive: true, force: true }));
}

/**
 * Sources `file` with `sh` (every assignment exported, as in `set -a; . file`) and returns the
 * variables it set or changed relative to `base`.
 * @returns {{ vars: Record<string,string>, error?: string }}
 */
function loadEnvFile(file, base = process.env) {
  const r = spawnSync('sh', ['-c', '[ -r "$1" ] || exit 3; set -a; . "$1" >/dev/null 2>&1 </dev/null; env -0', 'sh', file], { env: base, maxBuffer: 16 * 1024 * 1024 });
  if (r.status === 3) return { vars: {}, error: `cannot read ${file}` };
  if (r.status !== 0 || !r.stdout) return { vars: {}, error: `${file} failed to load` };
  const vars = {};
  for (const entry of r.stdout.toString('utf8').split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const k = entry.slice(0, eq);
    const v = entry.slice(eq + 1);
    if (base[k] !== v && k !== '_' && k !== 'SHLVL' && k !== 'PWD' && k !== 'OLDPWD') vars[k] = v;
  }
  return { vars };
}

/** The environment a build's commands run in: this process's, env files, then explicit `env`. */
function buildEnv(spec, extra = {}) {
  const env = { ...process.env };
  const problems = [];
  for (const f of spec.envFiles || []) {
    const { vars, error } = loadEnvFile(f, env);
    if (error) problems.push(error);
    Object.assign(env, vars);
  }
  Object.assign(env, spec.env || {}, extra);
  return { env, problems };
}

const slug = (s) => String(s).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'build';
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

/**
 * Starts a build under a detached supervisor.
 * @param {{ dir, rel, file, root }} template from templates.js
 * @param {object} cfg from config.resolve()
 * @param {{ node?: string }} [opts] node: the executable that runs the supervisor
 * @returns {object} the run record; throws if the template is already being built
 */
function startRun(template, cfg, opts = {}) {
  const busy = activeRuns().find((r) => r.templateDir === template.dir);
  if (busy) throw new Error(`${template.rel} is already being built (run ${busy.id})`);
  if (!fs.existsSync(template.dir)) throw new Error(`${template.dir} does not exist`);
  prune();

  const now = new Date();
  const id = `${stamp(now)}-${slug(template.rel === '.' ? path.basename(template.dir) : template.rel)}`;
  const dir = path.join(RUNS_DIR, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const run = {
    id,
    kind: 'build',
    status: 'starting',
    startedAt: now.getTime(),
    templateDir: template.dir,
    templateRel: template.rel,
    templateFile: template.file,
    root: template.root,
    configFile: cfg.file,
    logFile: path.join(dir, 'output.log'),
    supervisorPid: null,
    packerPid: null,
    spec: { ...cfg.build },
  };
  const { dir: _d, ...record } = run;
  writeJson(path.join(dir, 'run.json'), record);
  fs.writeFileSync(run.logFile, '', { mode: 0o600 });

  const child = spawn(opts.node || process.execPath, [SUPERVISOR, dir], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', () => {});
  child.unref();
  return { ...run, dir };
}

/** Asks a running build to stop the way Ctrl+C does; a second call makes Packer quit without cleaning up. */
function stopRun(run) {
  if (!isAlive(run.supervisorPid)) throw new Error(`${run.id} is not running`);
  process.kill(run.supervisorPid, 'SIGINT');
}

/** The run behind a discovered `packer build` process, if Packer Buddy started it. */
function findForBuild(build) {
  const dir = build.packer?.template?.dir ?? build.packer?.cwd;
  const runs = listRuns();
  return (
    runs.find((r) => build.packer?.runId && r.id === build.packer.runId) ||
    runs.find((r) => r.packerPid && r.packerPid === build.pid) ||
    runs.find((r) => dir && r.templateDir === dir && Math.abs(r.startedAt - build.startedAt) < 10 * 60 * 1000) ||
    null
  );
}

/** Runs matching a name: the run id, or part of the template's relative path or directory. */
function matchRuns(runs, query) {
  if (!query) return runs;
  const q = query.toLowerCase();
  const exact = runs.filter((r) => r.id === query || r.templateRel === query || r.templateDir === path.resolve(query));
  if (exact.length) return exact;
  return runs.filter((r) => `${r.id} ${r.templateRel} ${r.templateDir}`.toLowerCase().includes(q));
}

module.exports = { STATE_DIR, RUNS_DIR, ACTIVE, isAlive, writeJson, readRun, listRuns, activeRuns, prune, loadEnvFile, buildEnv, startRun, stopRun, findForBuild, matchRuns };
