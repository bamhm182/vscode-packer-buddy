// Finds Packer templates under user-configured roots. A template is a directory that holds the
// marker file (`main.pkr.hcl` by default). Nothing here assumes how the folders below a root are
// organised: a template's place in the tree is only its path relative to its root. Plain Node with
// no VS Code imports, so the packer-buddy CLI can use it too.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_MARKER = 'main.pkr.hcl';
const MAX_DEPTH = 16;
const MAX_TEMPLATES = 5000;
// Never worth descending into; every other dot-directory is skipped as well.
const SKIP_DIRS = new Set(['node_modules']);

/** `main.pkr.hcl`, or a pattern such as `*.pkr.hcl` (`*` and `?` only) matched against file names. */
function markerMatcher(marker) {
  const m = (marker || DEFAULT_MARKER).trim() || DEFAULT_MARKER;
  if (!/[*?]/.test(m)) return (name) => name === m;
  const re = new RegExp('^' + m.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  return (name) => re.test(name);
}

/**
 * Turns a configured root into an absolute path: `~` is the home directory, `${workspaceFolder}`
 * the first workspace folder, and a relative path is relative to that folder.
 */
function resolveRoot(root, workspaceFolder) {
  let p = String(root || '').trim();
  if (!p) return null;
  if (workspaceFolder) p = p.replace(/\$\{workspaceFolder\}/g, workspaceFolder);
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) {
    if (!workspaceFolder) return null;
    p = path.join(workspaceFolder, p);
  }
  return path.resolve(p);
}

/**
 * Scans one root for templates.
 * @returns {{ dir: string, rel: string, file: string, root: string }[]} sorted by `rel`; `rel` is
 *   the template's directory relative to the root, with `/` separators ('.' for the root itself).
 */
function scanRoot(root, { marker } = {}) {
  const isMarker = markerMatcher(marker);
  const found = [];

  const walk = (dir, depth) => {
    if (found.length >= MAX_TEMPLATES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable: skip it
    }
    const markerEntry = entries.find((e) => (e.isFile() || e.isSymbolicLink()) && isMarker(e.name));
    if (markerEntry) {
      const rel = path.relative(root, dir).split(path.sep).join('/') || '.';
      found.push({ dir, rel, file: path.join(dir, markerEntry.name), root });
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      // isDirectory() is false for symlinks, which keeps a link back up the tree from looping
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };

  walk(root, 0);
  return found.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
}

/** Scans every root; roots that don't exist are reported, not fatal. */
function scanRoots(roots, opts = {}) {
  const templates = [];
  const missing = [];
  const seen = new Set();
  for (const root of roots) {
    if (seen.has(root)) continue;
    seen.add(root);
    let isDir = false;
    try {
      isDir = fs.statSync(root).isDirectory();
    } catch {
      /* missing */
    }
    if (!isDir) {
      missing.push(root);
      continue;
    }
    templates.push(...scanRoot(root, opts));
  }
  return { templates, missing };
}

/**
 * The template a file belongs to: the nearest directory at or above it that holds the marker,
 * never leaving the root. Works for a file or a directory.
 * @returns {{ dir, rel, file, root } | null}
 */
function findTemplateFor(target, roots, { marker, unbounded } = {}) {
  const isMarker = markerMatcher(marker);
  let start = path.resolve(target);
  try {
    if (!fs.statSync(start).isDirectory()) start = path.dirname(start);
  } catch {
    start = path.dirname(start);
  }
  // The deepest root containing the target, if several do
  const root = roots
    .filter((r) => start === r || start.startsWith(r + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  // Outside every root: only when asked to, search all the way up and call the folder's parent its root
  if (!root && !unbounded) return null;
  for (let dir = start; ; dir = path.dirname(dir)) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      /* unreadable */
    }
    const name = names.find(isMarker);
    if (name) {
      const base = root || path.dirname(dir);
      return { dir, rel: path.relative(base, dir).split(path.sep).join('/') || '.', file: path.join(dir, name), root: base };
    }
    if (dir === root || dir === path.dirname(dir)) return null;
  }
}

/**
 * What a user typed to name a template: a path (to the folder or any file in it), a path below a
 * root (`a/b/c`), or the tail or a unique part of one. No argument: the current directory.
 * @returns {{ template } | { candidates: object[] } | { error: string }}
 */
function resolveTemplate(arg, roots, { marker, cwd = process.cwd() } = {}) {
  const opts = { marker, unbounded: true };
  if (!arg) {
    const t = findTemplateFor(cwd, roots, opts);
    return t ? { template: t } : { error: `no template (a folder with ${marker || DEFAULT_MARKER}) at or above ${cwd}` };
  }
  const asPath = path.resolve(cwd, arg);
  if (fs.existsSync(asPath)) {
    const t = findTemplateFor(asPath, roots, opts);
    if (t) return { template: t };
    // A real path that isn't in a template: say so rather than treating it as a name to search for
    if (/^(\.{1,2}|~)?\/|^\.{1,2}$/.test(arg) || path.isAbsolute(arg)) {
      return { error: `no template (a folder with ${marker || DEFAULT_MARKER}) at or above ${asPath}` };
    }
  }
  const { templates } = scanRoots(roots, { marker });
  const norm = arg.replace(/^\.?\/+|\/+$/g, '');
  const exact = templates.filter((t) => t.rel === norm);
  if (exact.length === 1) return { template: exact[0] };
  const tail = templates.filter((t) => t.rel === norm || t.rel.endsWith('/' + norm));
  const hits = tail.length ? tail : templates.filter((t) => t.rel.toLowerCase().includes(norm.toLowerCase()));
  if (hits.length === 1) return { template: hits[0] };
  return hits.length ? { candidates: hits } : { error: `no template matches "${arg}"${roots.length ? '' : ' (no template roots are configured)'}` };
}

module.exports = { resolveTemplate, DEFAULT_MARKER, markerMatcher, resolveRoot, scanRoot, scanRoots, findTemplateFor };
