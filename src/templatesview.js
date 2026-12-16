// Sidebar "Templates" view: the Packer templates found under the configured roots, laid out by
// their path below the root, each with the outcome of its latest build.
'use strict';

const vscode = require('vscode');
const path = require('path');
const { resolveRoot, scanRoots } = require('./templates');

const RUN_OUTCOME = { finished: 'finished', failed: 'failed', stopped: 'stopped' };
const OUTCOME_ICON = {
  stopped: ['circle-slash', 'disabledForeground'],
  finished: ['pass', 'testing.iconPassed'],
  failed: ['error', 'errorForeground'],
  ended: ['circle-slash', 'disabledForeground'],
};

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * Builds the folder tree below one root. Folders that only contain one other folder are merged
 * into a single node ("a/b/c"), so a deep layout doesn't need a click per level.
 * @returns {{ folders: Map, templates: object[] }}
 */
function buildTree(templates) {
  const top = { name: '', rel: '', folders: new Map(), templates: [] };
  for (const t of templates) {
    let node = top;
    const parts = t.rel === '.' ? [] : t.rel.split('/');
    for (const part of parts) {
      if (!node.folders.has(part)) node.folders.set(part, { name: part, rel: node.rel ? `${node.rel}/${part}` : part, folders: new Map(), templates: [] });
      node = node.folders.get(part);
    }
    node.templates.push(t);
  }
  const merge = (node) => {
    for (const [key, child] of [...node.folders]) {
      let c = child;
      while (c.folders.size === 1 && !c.templates.length) {
        const [only] = c.folders.values();
        c = { name: `${c.name}/${only.name}`, rel: only.rel, folders: only.folders, templates: only.templates };
      }
      merge(c);
      node.folders.delete(key);
      node.folders.set(c.name, c);
    }
  };
  merge(top);
  return top;
}

const count = (node) => node.templates.length + [...node.folders.values()].reduce((n, f) => n + count(f), 0);

class TemplatesTree {
  /**
   * @param {object} deps
   * @param {() => { roots: string[], marker: string }} deps.settings configured roots (unresolved) and marker
   * @param {() => object[]} deps.running discovery's current builds
   * @param {() => object[]} deps.completed completed builds, newest first
   * @param {() => object[]} deps.runs builds Packer Buddy started, newest first
   * @param {(msg: string) => void} deps.log
   */
  constructor(deps) {
    this.deps = deps;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    this.scan = { roots: [], templates: [], missing: [] };
    this._trees = new Map(); // root -> buildTree
    this._last = '';
    this._runs = [];
  }

  /** Looks at the disk again. */
  rescan() {
    const { roots, marker } = this.deps.settings();
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const resolved = roots.map((r) => resolveRoot(r, folder)).filter(Boolean);
    const { templates, missing } = scanRoots(resolved, { marker });
    this.scan = { roots: [...new Set(resolved)], templates, missing };
    this._trees = new Map(this.scan.roots.map((r) => [r, buildTree(templates.filter((t) => t.root === r))]));
    vscode.commands.executeCommand('setContext', 'packerBuddy.hasTemplateRoots', roots.length > 0);
    this.deps.log(`Templates: ${templates.length} under ${resolved.length} root(s)${missing.length ? `; missing: ${missing.join(', ')}` : ''}`);
    this._emitter.fire();
  }

  /** Re-renders when a build's state changed (running / outcome shown on the leaves). */
  refresh() {
    this._runs = this.deps.runs();
    const key = JSON.stringify([
      this.deps.running().map((b) => [b.id, b.packer?.template?.dir ?? b.packer?.cwd]),
      this.deps.completed().map((e) => e.key),
      this._runs.map((r) => [r.id, r.status]),
    ]);
    if (key === this._last) return;
    this._last = key;
    this._emitter.fire();
  }

  /** The state of a template's latest build: { running } or { outcome, at } or null. */
  _state(t) {
    const same = (d) => d && path.resolve(d) === t.dir;
    const running = this.deps.running().find((b) => same(b.packer?.template?.dir ?? b.packer?.cwd));
    if (running) return { running };
    const run = this._runs.find((r) => r.templateDir === t.dir);
    // Started, but Packer isn't up yet (pre-build commands, init)
    if (run && (run.status === 'starting' || run.status === 'running')) return { running: run };
    const entry = this.deps.completed().find((e) => same(e.template));
    // A run that ended before Packer started (a failed hook) has no history entry, so look at both
    const candidates = [
      entry && { outcome: entry.outcome, at: entry.endedAt },
      run && { outcome: RUN_OUTCOME[run.status] || 'ended', at: run.endedAt || run.startedAt },
    ].filter(Boolean);
    return candidates.sort((a, b) => b.at - a.at)[0] || null;
  }

  getChildren(node) {
    if (!node) {
      if (!this.scan.roots.length && !this.scan.missing.length) return []; // the welcome view explains
      const roots = [...this.scan.roots, ...this.scan.missing.filter((m) => !this.scan.roots.includes(m))];
      return roots.map((root) => ({ type: 'root', root, missing: !this._trees.has(root) }));
    }
    if (node.type === 'root') return this._trees.has(node.root) ? this._children(node.root, this._trees.get(node.root)) : [];
    if (node.type === 'folder') return this._children(node.root, node.node);
    return [];
  }

  _children(root, node) {
    // A folder that only holds its own template is shown as that template, labelled with the
    // merged folder path, rather than as a folder with one child.
    const single = (f) => !f.folders.size && f.templates.length === 1 && f.templates[0].rel === f.rel;
    const folders = [...node.folders.values()].filter((f) => !single(f)).map((f) => ({ type: 'folder', root, node: f }));
    const collapsed = [...node.folders.values()].filter(single).map((f) => ({ type: 'template', t: f.templates[0], label: f.name }));
    const templates = node.templates.map((t) => ({ type: 'template', t }));
    if (!folders.length && !templates.length && !collapsed.length) return [{ type: 'empty', root }];
    return [...folders, ...collapsed, ...templates];
  }

  getTreeItem(node) {
    const Collapsed = vscode.TreeItemCollapsibleState.Collapsed;
    if (node.type === 'root') {
      const only = this.scan.roots.length + this.scan.missing.length === 1;
      const item = new vscode.TreeItem(
        path.basename(node.root) || node.root,
        node.missing ? vscode.TreeItemCollapsibleState.None : only ? vscode.TreeItemCollapsibleState.Expanded : Collapsed
      );
      item.contextValue = 'templateRoot';
      item.id = `troot:${node.root}`;
      item.iconPath = new vscode.ThemeIcon(node.missing ? 'warning' : 'root-folder');
      item.description = node.missing ? 'not found' : String(count(this._trees.get(node.root)));
      item.tooltip = node.root;
      return item;
    }
    if (node.type === 'folder') {
      const item = new vscode.TreeItem(node.node.name, Collapsed);
      item.id = `tfolder:${node.root}:${node.node.rel}`;
      item.iconPath = vscode.ThemeIcon.Folder;
      item.description = String(count(node.node));
      return item;
    }
    if (node.type === 'empty') {
      const item = new vscode.TreeItem('No templates found');
      item.id = `tempty:${node.root}`;
      item.description = `no ${this.deps.settings().marker || 'main.pkr.hcl'} here`;
      item.tooltip = `Nothing under ${node.root} holds the marker file. Change it with packerBuddy.templates.marker.`;
      return item;
    }
    return this._templateItem(node.t, node.label);
  }

  _templateItem(t, label) {
    const leaf = label || (t.rel === '.' ? path.basename(t.root) : t.rel.split('/').pop());
    const item = new vscode.TreeItem(leaf);
    item.id = `template:${t.dir}`;
    item.template = t;
    const state = this._state(t);
    let icon = ['file-code'];
    let description = '';
    if (state?.running) {
      icon = ['sync~spin', 'charts.blue'];
      description = 'building';
    } else if (state) {
      const [i, color] = OUTCOME_ICON[state.outcome] || OUTCOME_ICON.ended;
      icon = [i, color];
      description = `${state.outcome} ${ago(state.at)}`;
    }
    item.iconPath = new vscode.ThemeIcon(icon[0], icon[1] && new vscode.ThemeColor(icon[1]));
    item.description = description;
    item.tooltip = new vscode.MarkdownString([`**${t.rel}**`, `\`${t.dir}\``, state?.outcome && `Last build ${state.outcome} ${ago(state.at)}`].filter(Boolean).join('\n\n'));
    item.contextValue = 'template';
    item.command = { command: 'packerBuddy.openTemplate', title: 'Open Template', arguments: [t] };
    return item;
  }
}

module.exports = { TemplatesTree };
