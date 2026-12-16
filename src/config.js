// Build configuration shared by the extension and the CLI, merged from (lowest first):
//   1. the defaults below,
//   2. a `.packer-buddy.json` found by walking up from the template (committed with the templates,
//      so the setup travels with them),
//   3. the editor's `packerBuddy.*` settings that the user has set, which the extension exports to
//      its terminals as PACKER_BUDDY_CONFIG (a JSON object of the same shape, absolute paths).
// Plain Node with no VS Code imports.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULT_MARKER } = require('./templates');

const FILE_NAME = '.packer-buddy.json';

const DEFAULTS = {
  roots: [],
  marker: DEFAULT_MARKER,
  build: {
    // Shell commands, run with `sh -c` in the template's directory. Wrap or replace them for
    // anything your setup needs, e.g. `sg kvm -c "packer build -force ."`.
    command: 'packer build .',
    initCommand: 'packer init .',
    validateCommand: 'packer validate .',
    // Files sourced by `sh` (set -a) before the commands run, and extra variables.
    envFiles: [],
    env: {},
    // Commands run, in order, before init and build; one that fails stops the build.
    preBuild: [],
    // Remote builders (Proxmox, vSphere) find the build VM by the `vm_name` in the template's source
    // blocks, evaluated with `packer inspect`. Names a local or variable to try as well (a bare
    // name is a local, then a variable; `var.x` / `local.x` are explicit) for templates whose
    // source has no vm_name of its own.
    vmNameLocals: [],
  },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : undefined);

function expand(p, base) {
  let s = String(p).trim();
  if (s === '~' || s.startsWith('~/')) s = path.join(os.homedir(), s.slice(1));
  return path.isAbsolute(s) ? path.normalize(s) : path.resolve(base, s);
}

/** Cleans one layer: keeps known keys of the right type, turns paths absolute against `base`. */
function normalize(raw, base) {
  const out = {};
  if (!isObj(raw)) return out;
  if (strings(raw.roots)) out.roots = strings(raw.roots).map((r) => expand(r, base));
  if (typeof raw.marker === 'string' && raw.marker.trim()) out.marker = raw.marker.trim();
  if (isObj(raw.build)) {
    const b = raw.build;
    const build = {};
    if (typeof b.command === 'string' && b.command.trim()) build.command = b.command.trim();
    // An empty init or validate command means "skip that step"
    for (const k of ['initCommand', 'validateCommand']) if (typeof b[k] === 'string') build[k] = b[k].trim();
    if (strings(b.envFiles)) build.envFiles = strings(b.envFiles).map((f) => expand(f, base));
    if (strings(b.preBuild)) build.preBuild = strings(b.preBuild);
    if (strings(b.vmNameLocals)) build.vmNameLocals = strings(b.vmNameLocals);
    if (isObj(b.env)) build.env = Object.fromEntries(Object.entries(b.env).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => [k, String(v)]));
    out.build = build;
  }
  return out;
}

/** Every `.packer-buddy.json` at or above `startDir`, nearest first. */
function findConfigFiles(startDir) {
  const found = [];
  for (let dir = path.resolve(startDir); ; dir = path.dirname(dir)) {
    const f = path.join(dir, FILE_NAME);
    try {
      if (fs.statSync(f).isFile()) found.push(f);
    } catch {
      /* none here */
    }
    if (dir === path.dirname(dir)) return found;
  }
}

/** The nearest `.packer-buddy.json` at or above `startDir`, or null. */
const findConfigFile = (startDir) => findConfigFiles(startDir)[0] ?? null;

/**
 * The files above `startDir` merged, a nearer file's keys winning over a farther one's (so a
 * subfolder's file only needs what differs). `file` is the nearest.
 * @returns {{ file: string | null, files: string[], config: object, error?: string }}
 */
function loadFile(startDir) {
  const files = findConfigFiles(startDir);
  const errors = [];
  const layers = [];
  for (const file of [...files].reverse()) {
    try {
      layers.push(normalize(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(file)));
    } catch (e) {
      errors.push(`${file}: ${e.message}`);
    }
  }
  const merged = layers.reduce((acc, l) => {
    const out = { ...acc, ...l };
    if (acc.build || l.build) out.build = { ...acc.build, ...l.build };
    return out;
  }, {});
  return { file: files[0] ?? null, files, config: merged, ...(errors.length ? { error: errors.join('; ') } : {}) };
}

/** The layer the extension exports in PACKER_BUDDY_CONFIG, or {}. */
function fromEnv(env = process.env) {
  if (!env.PACKER_BUDDY_CONFIG) return {};
  try {
    return normalize(JSON.parse(env.PACKER_BUDDY_CONFIG), process.cwd());
  } catch {
    return {};
  }
}

function merge(...layers) {
  const out = { ...DEFAULTS, build: { ...DEFAULTS.build } };
  for (const l of layers) {
    if (!l) continue;
    if (l.roots) out.roots = l.roots;
    if (l.marker) out.marker = l.marker;
    Object.assign(out.build, l.build || {});
  }
  return out;
}

/**
 * The effective configuration for work in `startDir`.
 * @param {string} startDir where to start looking for `.packer-buddy.json`
 * @param {object} [overrides] settings layer, already in the exported shape (absolute paths)
 * @returns {{ roots, marker, build, file: string | null, dir: string | null, error?: string }}
 */
function resolve(startDir, overrides) {
  const f = loadFile(startDir);
  const cfg = merge(f.config, overrides ? normalize(overrides, process.cwd()) : fromEnv());
  return { ...cfg, file: f.file, dir: f.file ? path.dirname(f.file) : null, ...(f.error ? { error: f.error } : {}) };
}

module.exports = { FILE_NAME, DEFAULTS, normalize, findConfigFile, findConfigFiles, loadFile, fromEnv, merge, resolve };
