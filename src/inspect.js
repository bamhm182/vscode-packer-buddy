// Works out what a template calls its VM on the hypervisor, which remote builders (Proxmox,
// vSphere) use to find it. Two sources, no guessing from folder names:
//   1. `vm_name = ...` in the template's `source` blocks (found with a plain text scan, so it works
//      without Packer), where a reference like `local.hostname`, `"${local.x}-${var.y}"` or
//      `coalesce(...)` is evaluated with the values `packer inspect` reports;
//   2. the locals/variables the user names in build.vmNameLocals, read from `packer inspect`.
// Only the values a name needs are used: the rest of `packer inspect`'s output can contain
// passwords, and is never kept or logged.
// Plain Node with no VS Code imports.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const TIMEOUT_MS = 10000;
const RETRY_FAILED_MS = 60000;
const MAX_AGE_MS = 10 * 60 * 1000;

/** Every `local.x: "v"` / `var.x: "v"` line of `packer inspect` as a Map ('local.x' -> 'v'). */
function parseValues(output) {
  const values = new Map();
  for (const line of output.split('\n')) {
    const m = /^(local|var)\.([A-Za-z0-9_-]+): (.*)$/.exec(line.trim());
    if (!m) continue;
    let v = m[3].trim();
    try {
      v = JSON.parse(v);
    } catch {
      v = v.replace(/^"|"$/g, '');
    }
    if (typeof v === 'string') values.set(`${m[1]}.${m[2]}`, v);
  }
  return values;
}

function inspectValues(dir, env) {
  return new Promise((resolve) => {
    execFile('packer', ['inspect', '.'], { cwd: dir, env, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve(err && !stdout ? new Map() : parseValues(String(stdout)));
    });
  });
}

/** `vm_name` right-hand sides from the `source` blocks (a line starting `source` to the next `}` in column 0). */
function sourceVmNameExprs(dir) {
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.pkr.hcl')).sort();
  } catch {
    return out;
  }
  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, f), 'utf8'); // follows symlinks
    } catch {
      continue;
    }
    let inSource = false;
    for (const line of text.split('\n')) {
      if (/^source\b/.test(line)) inSource = true;
      else if (/^\}/.test(line)) inSource = false;
      else if (inSource) {
        const m = /^\s*vm_name\s*=\s*(.*)$/.exec(line);
        if (m) out.push(m[1]);
      }
    }
  }
  return out;
}

// Cuts a trailing `# ...` or `// ...` comment that isn't inside a string.
function stripComment(s) {
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && quoted) i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '#' || (c === '/' && s[i + 1] === '/'))) return s.slice(0, i);
  }
  return s;
}

function splitTopLevel(s) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && quoted) cur += c + s[++i];
    else {
      if (c === '"') quoted = !quoted;
      else if (!quoted && '([{'.includes(c)) depth++;
      else if (!quoted && ')]}'.includes(c)) depth--;
      if (c === ',' && !quoted && depth === 0) {
        parts.push(cur);
        cur = '';
      } else cur += c;
    }
  }
  parts.push(cur);
  return parts;
}

/**
 * Evaluates a vm_name expression: a string (with `${local.x}` / `${var.x}` parts), a bare
 * `local.x` / `var.x`, or `coalesce(...)` of those. Null for anything else or an empty/unknown value.
 */
function evalExpr(expr, values) {
  const e = stripComment(expr).trim();
  if (!e) return null;
  let m = /^coalesce\(([\s\S]*)\)$/.exec(e);
  if (m) {
    for (const arg of splitTopLevel(m[1])) {
      const v = evalExpr(arg, values);
      if (v) return v;
    }
    return null;
  }
  m = /^(local|var)\.([A-Za-z0-9_-]+)$/.exec(e);
  if (m) return values.get(`${m[1]}.${m[2]}`) || null;
  if (e.length >= 2 && e.startsWith('"') && e.endsWith('"')) {
    let ok = true;
    const out = e.slice(1, -1).replace(/\$\$\{|\$\{\s*(local|var)\.([A-Za-z0-9_-]+)\s*\}|\$\{[^}]*\}|%\{[^}]*\}|\\(["\\])/g, (all, kind, name, esc) => {
      if (all === '$${') return '${';
      if (esc) return esc;
      const v = kind ? values.get(`${kind}.${name}`) : undefined;
      if (v === undefined || v === '') ok = false;
      return v ?? '';
    });
    return ok && out ? out : null;
  }
  return null;
}

/**
 * The names a template gives its VM: its `source` blocks' `vm_name`s, plus the first of `names`
 * (locals or variables, bare or `var.x`/`local.x`) that is set. Possibly empty.
 */
async function resolveVmNames(dir, names = [], env = process.env) {
  const exprs = sourceVmNameExprs(dir);
  const needInspect = names.length > 0 || exprs.some((x) => /\b(local|var)\./.test(x));
  const values = needInspect ? await inspectValues(dir, env) : new Map();
  const out = [];
  for (const n of names) {
    const keys = /^(local|var)\./.test(n) ? [n] : [`local.${n}`, `var.${n}`];
    const hit = keys.map((k) => values.get(k)).find(Boolean);
    if (hit) {
      out.push(hit);
      break;
    }
  }
  for (const x of exprs) {
    const v = evalExpr(x, values);
    if (v) out.push(v);
  }
  return [...new Set(out)];
}

// A fingerprint of the template's files, so a cached name is dropped when they change.
function signature(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /\.(pkr|pkrvars)\.(hcl|json)$/.test(f))
      .sort()
      .map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`)
      .join('|');
  } catch {
    return '';
  }
}

/** Resolves and caches templates' VM names without blocking: `get` is instant, `ensure` fetches. */
class VmNames {
  constructor(log = () => {}) {
    this.log = log;
    this.cache = new Map(); // dir -> { sig, value: string[], at }
    this.pending = new Set();
  }

  /** The cached names for a template folder (empty if unknown or none found). */
  get(dir) {
    return this.cache.get(dir)?.value ?? [];
  }

  /**
   * Starts resolving `dir` if it isn't cached (or is stale). `getSettings` is called only then:
   * () => { names: string[], env: object }. Calls `onChange` when the names change.
   */
  ensure(dir, getSettings, onChange) {
    if (!dir || this.pending.has(dir)) return;
    const hit = this.cache.get(dir);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (hit && hit.sig === signature(dir) && age < (hit.value.length ? MAX_AGE_MS : RETRY_FAILED_MS)) return;
    const { names, env } = getSettings();
    this.pending.add(dir);
    const sig = signature(dir);
    resolveVmNames(dir, names, env).then((value) => {
      this.pending.delete(dir);
      const changed = JSON.stringify(value) !== JSON.stringify(hit?.value ?? []);
      this.cache.set(dir, { sig, value, at: Date.now() });
      if (changed) {
        this.log(value.length ? `VM name of ${dir}: ${value.join(', ')}` : `No VM name found for ${dir}: its source blocks have no vm_name that can be evaluated; name a local in packerBuddy.build.vmNameLocals`);
        onChange?.();
      }
    });
  }
}

module.exports = { resolveVmNames, parseValues, evalExpr, sourceVmNameExprs, VmNames };
