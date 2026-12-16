#!/usr/bin/env node
// The supervisor for one build (started by src/runs.js, detached from the editor or terminal that
// asked for it): runs the pre-build commands, `packer init` and the build command in the template's
// directory with Packer's output going to the run's log file, and records how it ended in run.json.
// Ctrl+C semantics: SIGINT/SIGTERM sent to this process are forwarded to the build's process group,
// so Packer cancels and deletes its VM; a second one makes Packer quit, as in a terminal.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { readRun, writeJson, buildEnv } = require('../src/runs');

const runDir = path.resolve(process.argv[2] || '');
const runFile = path.join(runDir, 'run.json');
const run = readRun(runDir);
if (!run) {
  process.stderr.write(`packer-buddy-run: no run in ${runDir}\n`);
  process.exit(2);
}
delete run.dir;

const logFd = fs.openSync(run.logFile, 'a');
const say = (msg) => fs.writeSync(logFd, `==> packer-buddy: ${msg}\n`);
const save = (patch) => {
  Object.assign(run, patch);
  writeJson(runFile, run);
};

let stopping = false;
let child = null;
const forward = (signal) => {
  stopping = true;
  if (child?.pid) {
    try {
      process.kill(-child.pid, signal); // the whole process group, like Ctrl+C in a terminal
    } catch {
      /* already gone */
    }
  }
};
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => forward(sig));
process.on('SIGHUP', () => {});

/** Runs a shell command; resolves with its exit code (128+n when killed by a signal). */
function step(label, command, env, isBuild) {
  return new Promise((resolve) => {
    say(`${label}: ${command}`);
    child = spawn('sh', ['-c', command], { cwd: run.templateDir, env, stdio: ['ignore', logFd, logFd], detached: true });
    if (isBuild) save({ packerPid: child.pid });
    child.on('error', (e) => {
      say(`could not start: ${e.message}`);
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      child = null;
      resolve(code ?? 128 + ({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9 }[signal] || 1));
    });
  });
}

(async () => {
  save({ supervisorPid: process.pid, status: 'running' });
  say(`run ${run.id} in ${run.templateDir}`);

  const { env, problems } = buildEnv(run.spec, {
    PACKER_BUDDY_RUN: run.id,
    PACKER_BUDDY_TEMPLATE_DIR: run.templateDir,
    PACKER_BUDDY_TEMPLATE_REL: run.templateRel,
    PACKER_BUDDY_ROOT: run.root || '',
    PACKER_BUDDY_CONFIG_DIR: run.configFile ? path.dirname(run.configFile) : '',
  });
  for (const p of problems) say(`warning: ${p}`);
  if (run.spec.envFiles?.length) say(`environment from ${run.spec.envFiles.length} file(s)`);

  const steps = [
    ...(run.spec.preBuild || []).map((c, i) => [`pre-build ${i + 1}`, c, false]),
    ...(run.spec.initCommand ? [['init', run.spec.initCommand, false]] : []),
    ['build', run.spec.command, true],
  ];
  let code = 0;
  for (const [label, command, isBuild] of steps) {
    if (stopping) break;
    code = await step(label, command, env, isBuild);
    if (code !== 0) {
      say(`${label} ended with exit code ${code}`);
      break;
    }
  }
  const status = stopping ? 'stopped' : code === 0 ? 'finished' : 'failed';
  say(status === 'finished' ? 'build finished' : status === 'stopped' ? 'stopped' : `failed (exit code ${code})`);
  save({ status, exitCode: code, endedAt: Date.now() });
})().catch((e) => {
  try {
    say(`supervisor error: ${e.message}`);
    save({ status: 'failed', exitCode: 1, endedAt: Date.now() });
  } catch {
    /* nothing left to do */
  }
  process.exit(1);
});
