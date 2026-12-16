// Entry point: polls for Packer-built VMs, keeps one BuildPanel (editor tab) per VM, and serves
// the sidebar list, status bar item, commands and the packer-buddy control socket.
'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findVms, matchVm } = require('./discovery');
const { WebsockifyManager } = require('./websockify');
const { BuildPanel } = require('./panel');
const { TerminalCaptures } = require('./terminals');
const { StageTracker } = require('./stages');
const { ProxmoxWatcher } = require('./proxmox');
const docker = require('./docker');
const { CompletedBuilds } = require('./history');
const { ConsoleProxy } = require('./consoleproxy');
const { VsphereWatcher } = require('./vsphere');
const ipc = require('./ipc');
const { TemplatesTree } = require('./templatesview');
const { resolveRoot, findTemplateFor } = require('./templates');
const runs = require('./runs');
const buildConfig = require('./config');
const { VmNames } = require('./inspect');

/** @type {Map<string, BuildPanel>} */
const panels = new Map();
let vms = [];
let stages = null; // StageTracker
let proxmox = null; // ProxmoxWatcher
let vsphere = null; // VsphereWatcher
let history = null; // CompletedBuilds
let seenIds = null; // ids seen on the previous pass; null until the first pass (no auto-open then)

function config() {
  return vscode.workspace.getConfiguration('packerBuddy');
}

// A setting the user has set (in any scope) wins; otherwise the environment variable, then the
// setting's default.
function settingOrEnv(key, envName) {
  const i = config().inspect(key);
  const set = [i?.workspaceFolderValue, i?.workspaceValue, i?.globalValue].find((v) => v !== undefined && v !== '');
  return set ?? (process.env[envName] || i?.defaultValue);
}

function naming() {
  return {
    root: settingOrEnv('templateRoot', 'PACKER_BUDDY_TEMPLATE_ROOT') || 'auto',
    style: settingOrEnv('buildNameStyle', 'PACKER_BUDDY_NAME_STYLE') || 'path',
  };
}

// noVNC's web files: the setting, else the first of the usual install locations that exists.
const NOVNC_DIRS = ['/usr/share/novnc', '/usr/share/webapps/novnc', '/usr/local/share/novnc', '/opt/novnc', '/snap/novnc/current/usr/share/novnc'];
let storageDir = null; // the extension's global storage, for the patched noVNC copy
function novncPath() {
  const configured = config().get('novncPath') || process.env.NOVNC_PATH;
  const src = configured || NOVNC_DIRS.find((d) => fs.existsSync(path.join(d, 'vnc.html'))) || NOVNC_DIRS[0];
  return noFocusNovnc(src) || src;
}

// noVNC focuses its canvas every time it connects (UI.connectFinished), which pulls the keyboard
// out of the editor on every reconnect and refresh. So serve a copy without that one call; clicking
// the console still focuses it. Rebuilt when the original's ui.js changes; null (use the original)
// if anything about it is unexpected.
function noFocusNovnc(src) {
  try {
    if (!storageDir || config().get('vncGrabFocus')) return null;
    const ui = path.join(src, 'app', 'ui.js');
    const st = fs.statSync(ui);
    const stamp = `2|${src}|${st.size}|${st.mtimeMs}`; // 2: patch version
    const dest = path.join(storageDir, 'novnc');
    const stampFile = path.join(dest, '.stamp');
    if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp) return dest;
    const code = fs.readFileSync(ui, 'utf8');
    // The focus after connecting, and the one when the control bar auto-closes (2 seconds after connecting)
    const markers = [/(rendered elements\r?\n)(\s*)UI\.rfb\.focus\(\);/, /(\.classList\.remove\("noVNC_open"\);\r?\n)(\s*)UI\.rfb\.focus\(\);(\r?\n\s*\},\r?\n\r?\n\s*toggleControlbar)/];
    if (!markers.every((m) => m.test(code))) return null;
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true, dereference: true });
    fs.writeFileSync(path.join(dest, 'app', 'ui.js'), markers.reduce((c, m) => c.replace(m, '$1$2// (Packer Buddy: no UI.rfb.focus() here)$3'.replace('$3', m === markers[1] ? '$3' : '')), code));
    fs.writeFileSync(stampFile, stamp);
    return dest;
  } catch {
    return null;
  }
}

function activate(context) {
  storageDir = context.globalStorageUri.fsPath;
  fs.mkdirSync(storageDir, { recursive: true });
  const out = vscode.window.createOutputChannel('Packer Buddy');
  const log = (msg) => out.appendLine(`[${new Date().toISOString()}] ${msg}`);
  context.subscriptions.push(out);

  const websockify = new WebsockifyManager({
    websockifyPath: () => config().get('websockifyPath'),
    novncPath,
    log,
  });
  context.subscriptions.push({ dispose: () => websockify.dispose() });

  const captures = new TerminalCaptures(log);
  context.subscriptions.push(captures);
  stages = new StageTracker(captures);
  context.subscriptions.push(stages);
  // Connection settings for builds whose packer process doesn't carry them: the extension's
  // settings, then the extension's own environment.
  const setting = (key, ...envNames) => config().get(key) || envNames.map((n) => process.env[n]).find(Boolean) || '';
  proxmox = new ProxmoxWatcher(log, () => ({
    url: setting('proxmox.url', 'PROXMOX_URL'),
    username: setting('proxmox.username', 'PROXMOX_USERNAME'),
    token: setting('proxmox.token', 'PROXMOX_TOKEN'),
    insecure: config().get('proxmox.insecure') || process.env.PROXMOX_INSECURE_SKIP_TLS_VERIFY || '',
  }));
  history = new CompletedBuilds(context.globalState);
  vsphere = new VsphereWatcher(log, () => ({
    server: setting('vsphere.server', 'VSPHERE_SERVER'),
    username: setting('vsphere.username', 'VSPHERE_USERNAME', 'VSPHERE_USER'),
    password: setting('vsphere.password', 'VSPHERE_PASSWORD'),
    insecure: config().get('vsphere.insecure') || process.env.VSPHERE_INSECURE || '',
  }));
  context.subscriptions.push(vsphere);
  const consoleProxy = new ConsoleProxy({
    novncPath,
    log,
    target: (id) => vsphere.target(id) || proxmox.target(id),
    onScreen: (id, size) => panels.get(id)?.setScreen(size),
  });
  context.subscriptions.push(consoleProxy);
  context.subscriptions.push(proxmox);

  const panelCtx = {
    extensionUri: context.extensionUri,
    websockify,
    captures,
    proxmox,
    vsphere,
    consoleProxy,
    docker,
    log,
    state: context.globalState,
    onDispose: (p) => {
      if (panels.get(p.id) === p) panels.delete(p.id);
      tree.refresh();
    },
  };

  // ~~~~~ Sidebar list and status bar ~~~~~

  const tree = new BuildsTree();
  const treeView = vscode.window.createTreeView('packerBuddy.builds', { treeDataProvider: tree });
  context.subscriptions.push(treeView);

  // ~~~~~ Templates view ~~~~~

  const templateSettings = () => ({
    roots: (config().get('templates.roots') || []).filter((r) => typeof r === 'string' && r.trim()),
    marker: config().get('templates.marker') || 'main.pkr.hcl',
  });
  const templatesTree = new TemplatesTree({
    settings: templateSettings,
    running: () => vms,
    completed: () => history.list(),
    runs: () => runs.listRuns(),
    log,
  });
  context.subscriptions.push(vscode.window.createTreeView('packerBuddy.templates', { treeDataProvider: templatesTree }));

  // Rescan when a marker file appears or disappears under a root (debounced), or the settings change.
  let rescanTimer;
  let watchers = [];
  const rescanTemplates = () => {
    templatesTree.rescan();
    watchers.forEach((w) => w.dispose());
    watchers = templatesTree.scan.roots.map((root) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), `**/${templateSettings().marker}`));
      const later = () => {
        clearTimeout(rescanTimer);
        rescanTimer = setTimeout(() => templatesTree.rescan(), 500);
      };
      w.onDidCreate(later);
      w.onDidDelete(later);
      return w;
    });
  };
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(rescanTimer);
      watchers.forEach((w) => w.dispose());
    },
  });
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('packerBuddy.templates')) rescanTemplates();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(rescanTemplates)
  );
  rescanTemplates();

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'packerBuddy.openBuild';
  context.subscriptions.push(status);
  // The number bubble on the sidebar icon: running builds (0 hides it).
  const renderBadge = () => {
    const n = vms.length;
    const value = config().get('showBadge') ? n : 0;
    if (treeView.badge?.value === value) return;
    treeView.badge = value
      ? { value, tooltip: `${n} Packer build${n === 1 ? '' : 's'} running` }
      : undefined;
  };

  const renderStatus = () => {
    renderBadge();
    if (!vms.length) return status.hide();
    status.text = `$(vm-running) ${vms.length} build${vms.length === 1 ? '' : 's'}`;
    status.tooltip = `Packer builds running:\n${vms
      .map((v) => `${v.name}: ${stages.get(v.id)?.label ?? 'unknown'}`)
      .join('\n')}\n\nClick to open one`;
    status.show();
  };

  // ~~~~~ Starting builds ~~~~~

  const pendingOpen = new Map(); // template dir -> when to stop waiting for its build to appear

  // The settings the user has set, in the shape src/config.js merges over `.packer-buddy.json`.
  // Exported to terminals as PACKER_BUDDY_CONFIG so the CLI agrees with the editor.
  const userSet = (key) => {
    const i = config().inspect(key);
    return [i?.workspaceFolderValue, i?.workspaceValue, i?.globalValue].find((v) => v !== undefined);
  };
  const configOverrides = () => {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const o = { build: {} };
    const roots = userSet('templates.roots');
    if (Array.isArray(roots)) o.roots = roots.map((r) => resolveRoot(r, folder)).filter(Boolean);
    const marker = userSet('templates.marker');
    if (typeof marker === 'string' && marker) o.marker = marker;
    for (const k of ['command', 'initCommand', 'validateCommand', 'env', 'preBuild', 'vmNameLocals']) {
      const v = userSet(`build.${k}`);
      if (v !== undefined) o.build[k] = v;
    }
    const files = userSet('build.envFiles');
    if (Array.isArray(files)) o.build.envFiles = files.map((f) => resolveRoot(f, folder)).filter(Boolean);
    return o;
  };

  // What each template calls its VM (from `packer inspect`), for remote builders to find it by.
  const vmNames = new VmNames(log);
  const vmNameSettings = (dir) => {
    const cfg = buildConfig.resolve(dir, configOverrides());
    return { names: cfg.build.vmNameLocals, env: runs.buildEnv(cfg.build).env };
  };
  const warmVmName = (dir) => vmNames.ensure(dir, () => vmNameSettings(dir), () => refresh());

  /** The template for a command argument (tree item or template), the active editor's, or a pick. */
  async function pickTemplate(arg) {
    const direct = arg?.t || arg?.template || (arg?.file && arg.dir ? arg : null);
    if (direct) return direct;
    const roots = templatesTree.scan.roots;
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === 'file') {
      const t = findTemplateFor(active.fsPath, roots, { marker: templateSettings().marker });
      if (t) return t;
    }
    const all = templatesTree.scan.templates;
    if (!all.length) {
      const act = await vscode.window.showInformationMessage('No Packer templates found. Choose the folder that holds them.', 'Choose Folder');
      if (act) vscode.commands.executeCommand('packerBuddy.addTemplateRoot');
      return undefined;
    }
    const multi = roots.length > 1;
    return (await vscode.window.showQuickPick(all.map((x) => ({ label: x.rel, description: multi ? path.basename(x.root) : undefined, t: x })), { placeHolder: 'Which template?', matchOnDescription: true }))?.t;
  }

  // ~~~~~ Discovery loop ~~~~~

  const refresh = () => {
    const prev = vms;
    try {
      vms = findVms({ requirePacker: config().get('requirePacker'), naming: naming(), runs: runs.activeRuns() });
    } catch (e) {
      log(`discovery failed: ${e.message}`);
      return;
    }
    // Remote builders find the build VM by the template's vm_name; set before their watchers look
    for (const v of vms) {
      const dir = v.packer?.template?.dir ?? v.packer?.cwd;
      if (!dir || !['proxmox', 'vsphere', 'vmware'].includes(v.kind)) continue;
      v.hostNames = vmNames.get(dir);
      warmVmName(dir);
    }
    const runKey = (b) => `${b.id}@${b.pid}`;
    const now = new Set(vms.map(runKey));
    const finished = prev.filter((b) => !now.has(runKey(b)));
    // A rebuild under the same name replaces the stage entry, so take the old run's stage first.
    const stageBefore = new Map(finished.map((b) => [b.id, stages.get(b.id)]));
    stages.update(vms);
    proxmox.update(vms);
    vsphere.update(vms);
    // vmware-iso against an ESXi host (remote_type esx5) is a remote-host build, not Workstation
    for (const v of vms) if (v.kind === 'vmware' && vsphere.handles(v.id)) Object.assign(v, { kind: 'vsphere', esxi: true });
    for (const b of finished) {
      const rebuilt = vms.some((v) => v.id === b.id);
      const info = proxmox.get(b.id)?.info;
      history.record(b, rebuilt ? stageBefore.get(b.id) : stages.get(b.id) || stageBefore.get(b.id), {
        proxmoxVm: info ? { vmid: info.vmid, node: info.node } : null,
        run: runs.findForBuild(b),
      });
      log(`${b.id}: build finished (${stages.get(b.id)?.label ?? 'unknown'})`);
    }
    for (const [id, panel] of panels) panel.update(vms.find((v) => v.id === id) || null, stages.get(id));

    if (seenIds && config().get('autoOpen')) {
      for (const vm of vms) if (!seenIds.has(vm.id)) openBuild(vm, { preserveFocus: true });
    }
    // Builds started from here or `packer-buddy build` open their tab as soon as Packer is up
    for (const [dir, until] of pendingOpen) if (until < Date.now()) pendingOpen.delete(dir);
    for (const vm of vms) {
      const dir = vm.packer?.template?.dir ?? vm.packer?.cwd;
      if (dir && pendingOpen.has(dir) && !panels.has(vm.id)) {
        pendingOpen.delete(dir);
        openBuild(vm, { preserveFocus: true });
      }
    }
    seenIds = new Set(vms.map((v) => v.id));
    tree.refresh(finished.length > 0);
    templatesTree.refresh();
    renderStatus();
  };
  // Keeps "completed 5m ago" current.
  const ageTimer = setInterval(() => tree.refresh(true), 60000);
  context.subscriptions.push({ dispose: () => clearInterval(ageTimer) });

  let timer;
  const schedule = () => {
    clearInterval(timer);
    timer = setInterval(refresh, Math.max(500, config().get('pollIntervalMs')));
  };
  schedule();
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('packerBuddy.pollIntervalMs')) schedule();
      if (e.affectsConfiguration('packerBuddy.requirePacker')) refresh();
      if (e.affectsConfiguration('packerBuddy.showBadge')) renderStatus();
    })
  );

  /** Opens (or reveals) the tab for a VM. */
  function openBuild(vm, { preserveFocus = false } = {}) {
    const existing = panels.get(vm.id);
    if (existing) {
      existing.reveal(preserveFocus);
      return existing;
    }
    const column = config().get('openBeside') ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
    const panel = new BuildPanel(panelCtx, vm, column, preserveFocus);
    panels.set(vm.id, panel);
    tree.refresh();
    return panel;
  }

  async function pickVm(placeHolder) {
    refresh();
    if (!vms.length) {
      vscode.window.showInformationMessage('No Packer builds are running.');
      return undefined;
    }
    if (vms.length === 1) return vms[0];
    const item = await vscode.window.showQuickPick(
      vms.map((v) => ({
        label: v.shortName,
        description: v.name,
        detail: [KIND_LABEL[v.kind], stages.get(v.id)?.label, v.packer?.template?.dir ?? v.packer?.cwd].filter(Boolean).join(' · '),
        vm: v,
      })),
      { placeHolder }
    );
    return item?.vm;
  }

  // ~~~~~ Commands ~~~~~

  const resolveArg = (arg) => {
    if (!arg) return undefined;
    if (typeof arg === 'string') return matchVm(vms, arg).vm;
    if (arg.vm) return arg.vm; // tree item
    if (arg.build) return arg.build; // tree element
    if (arg.id) return vms.find((v) => v.id === arg.id);
    return undefined;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('packerBuddy.openBuild', async (arg) => {
      const vm = resolveArg(arg) || (await pickVm('Open which build?'));
      if (vm) openBuild(vm);
    }),
    vscode.commands.registerCommand('packerBuddy.openAllBuilds', () => {
      refresh();
      for (const vm of vms) openBuild(vm, { preserveFocus: true });
    }),
    vscode.commands.registerCommand('packerBuddy.refreshBuilds', refresh),
    vscode.commands.registerCommand('packerBuddy.closeEndedBuilds', () => {
      for (const p of [...panels.values()]) if (!p.running) p.close();
    }),
    vscode.commands.registerCommand('packerBuddy.showLog', () => out.show()),
    vscode.commands.registerCommand('packerBuddy.installAgentSkill', async () => {
      const folders = vscode.workspace.workspaceFolders || [];
      if (!folders.length) return vscode.window.showWarningMessage('Open a folder first: the skill is installed into it.');
      const folder =
        folders.length === 1
          ? folders[0]
          : (await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath, f })), { placeHolder: 'Install the skill into which folder?' }))?.f;
      if (!folder) return;
      const dir = (
        await vscode.window.showQuickPick(
          [
            { label: '.claude/skills', description: 'Claude Code' },
            { label: '.agents/skills', description: 'Other agents that read .agents/skills' },
          ],
          { placeHolder: 'Where should the agent skill go?' }
        )
      )?.label;
      if (!dir) return;
      const target = path.join(folder.uri.fsPath, dir, 'packer-buddy');
      try {
        fs.mkdirSync(target, { recursive: true });
        fs.copyFileSync(path.join(context.extensionPath, 'skills', 'packer-buddy', 'SKILL.md'), path.join(target, 'SKILL.md'));
      } catch (e) {
        return vscode.window.showErrorMessage(`Could not install the skill: ${e.message}`);
      }
      vscode.window.showInformationMessage(`Installed ${path.join(dir, 'packer-buddy', 'SKILL.md')}. Commit it so your agents (and teammates') find it; run this command again after updating the extension.`);
    }),
    vscode.commands.registerCommand('packerBuddy.openTemplate', async (arg) => {
      // A template (from the tree), or a pick among all templates
      let t = arg?.t || arg?.template || (arg?.file ? arg : null);
      if (!t) {
        const all = templatesTree.scan.templates;
        if (!all.length) {
          const act = await vscode.window.showInformationMessage('No Packer templates found. Choose the folder that holds them.', 'Choose Folder');
          if (act) vscode.commands.executeCommand('packerBuddy.addTemplateRoot');
          return;
        }
        const multi = templatesTree.scan.roots.length > 1;
        const pick = await vscode.window.showQuickPick(
          all.map((x) => ({ label: x.rel, description: multi ? path.basename(x.root) : undefined, t: x })),
          { placeHolder: 'Open which template?', matchOnDescription: true }
        );
        t = pick?.t;
      }
      if (t) vscode.window.showTextDocument(vscode.Uri.file(t.file), { preview: false });
    }),
    vscode.commands.registerCommand('packerBuddy.refreshTemplates', rescanTemplates),
    vscode.commands.registerCommand('packerBuddy.buildTemplate', async (arg) => {
      const t = await pickTemplate(arg);
      if (!t) return;
      const cfg = buildConfig.resolve(t.dir, configOverrides());
      if (cfg.error) log(`ignoring ${cfg.error}`);
      try {
        const run = runs.startRun(t, cfg, { node: process.execPath });
        pendingOpen.set(t.dir, Date.now() + 10 * 60 * 1000);
        log(`Started ${t.rel} (run ${run.id}, output ${run.logFile})`);
        templatesTree.refresh();
        vscode.window.setStatusBarMessage(`Packer Buddy: building ${t.rel}`, 5000);
      } catch (e) {
        vscode.window.showErrorMessage(`Packer Buddy: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand('packerBuddy.validateTemplate', async (arg) => {
      const t = await pickTemplate(arg);
      if (!t) return;
      const term = vscode.window.createTerminal({ name: `Packer validate: ${t.rel}`, cwd: t.dir, iconPath: new vscode.ThemeIcon('check') });
      term.show(false);
      term.sendText(`packer-buddy validate .`, true);
    }),
    vscode.commands.registerCommand('packerBuddy.stopBuild', async (arg) => {
      const vm = resolveArg(arg);
      const active = runs.activeRuns();
      let run = vm ? runs.findForBuild(vm) : null;
      if (!run && !vm) {
        if (!active.length) return vscode.window.showInformationMessage('No builds started by Packer Buddy are running.');
        run = active.length === 1 ? active[0] : (await vscode.window.showQuickPick(active.map((r) => ({ label: r.templateRel, description: r.id, r })), { placeHolder: 'Stop which build?' }))?.r;
      }
      if (!run) return vscode.window.showInformationMessage(vm ? `${vm.shortName} was not started by Packer Buddy; stop it where it runs.` : 'Nothing to stop.');
      try {
        runs.stopRun(run);
        log(`Sent Ctrl+C to ${run.id}`);
      } catch (e) {
        vscode.window.showErrorMessage(`Packer Buddy: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand('packerBuddy.removeTemplateRoot', async (node) => {
      const target = node?.type === 'root' ? node.root : null;
      if (!target) return;
      // The setting holds what the user typed ("~/x", a relative path), so compare resolved paths,
      // and remove the entry from every scope that has it.
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const i = config().inspect('templates.roots');
      const scopes = [
        [vscode.ConfigurationTarget.Global, i?.globalValue],
        [vscode.ConfigurationTarget.Workspace, i?.workspaceValue],
        [vscode.ConfigurationTarget.WorkspaceFolder, i?.workspaceFolderValue],
      ];
      let removed = 0;
      for (const [scope, value] of scopes) {
        if (!Array.isArray(value)) continue;
        const kept = value.filter((r) => resolveRoot(r, folder) !== target);
        if (kept.length === value.length) continue;
        removed += value.length - kept.length;
        await config().update('templates.roots', kept.length ? kept : undefined, scope);
      }
      if (!removed) vscode.window.showInformationMessage(`${target} is not set in packerBuddy.templates.roots.`);
    }),
    vscode.commands.registerCommand('packerBuddy.addTemplateRoot', async () => {
      const [uri] =
        (await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Use as Template Root',
          title: 'Folder that holds your Packer templates',
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        })) || [];
      if (!uri) return;
      const roots = config().get('templates.roots') || [];
      if (roots.includes(uri.fsPath)) return;
      await config().update('templates.roots', [...roots, uri.fsPath], vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand('packerBuddy.removeCompleted', async (item) => {
      if (!item?.entry) return;
      await history.remove(item.entry.key);
      tree.refresh(true);
    }),
    vscode.commands.registerCommand('packerBuddy.clearCompleted', async () => {
      const n = history.list().length;
      if (!n) return;
      const ok = await vscode.window.showWarningMessage(`Remove all ${n} completed build${n === 1 ? '' : 's'} from the list?`, { modal: true }, 'Remove');
      if (ok !== 'Remove') return;
      await history.clear();
      tree.refresh(true);
    }),
    vscode.commands.registerCommand('packerBuddy.clearCompletedGroup', async (item) => {
      const kind = item?.type === 'group' && item.which === 'completed' ? item.kind : null;
      if (!kind) return;
      const n = history.list().filter((e) => (e.kind || 'other') === kind).length;
      if (!n) return;
      const ok = await vscode.window.showWarningMessage(
        `Remove ${n} completed ${KIND_GROUP[kind][0]} build${n === 1 ? '' : 's'} from the list?`,
        { modal: true },
        'Remove'
      );
      if (ok !== 'Remove') return;
      await history.removeKind(kind);
      tree.refresh(true);
    }),
    vscode.commands.registerCommand('packerBuddy.openCompleted', (arg) => {
      const entry = arg?.entry || arg;
      if (!entry) return;
      const panel = panels.get(entry.id);
      if (panel && !panel.running) return panel.reveal(false);
      const file = [entry.packerOutput, entry.templateFile].find((f) => f && fs.existsSync(f));
      if (file) vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
      else vscode.window.showInformationMessage(`${entry.name}: its Packer output and template are no longer on disk.`);
    }),
    vscode.commands.registerCommand('packerBuddy.openCompletedOutput', (item) => {
      const f = item?.entry?.packerOutput;
      if (f && fs.existsSync(f)) vscode.window.showTextDocument(vscode.Uri.file(f), { preview: true });
      else vscode.window.showInformationMessage('That build’s Packer output file is no longer on disk.');
    }),
    vscode.commands.registerCommand('packerBuddy.openCompletedTemplate', (item) => {
      const f = item?.entry?.templateFile;
      if (f && fs.existsSync(f)) vscode.window.showTextDocument(vscode.Uri.file(f), { preview: false });
      else vscode.window.showInformationMessage('That build’s template is no longer on disk.');
    })
  );

  // ~~~~~ packer-buddy CLI ~~~~~

  const describe = (vm) => ({
    id: vm.id,
    name: vm.name,
    shortName: vm.shortName,
    vmNames: vm.hostNames ?? null,
    kind: vm.kind,
    pid: vm.pid,
    startedAt: new Date(vm.startedAt).toISOString(),
    vncPort: vm.vnc?.port ?? null,
    serialLog: vm.serialLog,
    proxmoxVm: proxmox.get(vm.id)?.info ? { vmid: proxmox.get(vm.id).info.vmid, node: proxmox.get(vm.id).info.node, status: proxmox.get(vm.id).info.status } : null,
    vsphereVm: vsphere.get(vm.id)?.info ? { moid: vsphere.get(vm.id).info.moid, name: vsphere.get(vm.id).info.name, server: vsphere.get(vm.id).info.server, powerState: vsphere.get(vm.id).info.powerState } : null,
    container: vm.docker?.containerId ?? null,
    packerOutput: vm.packer?.output?.file ?? (captures.find(vm) ? 'code-server terminal' : null),
    template: vm.packer?.template?.dir ?? vm.packer?.cwd ?? null,
    stage: stages.get(vm.id)?.label ?? null,
    stageEstimated: stages.get(vm.id)?.estimated ?? null,
    tabOpen: panels.has(vm.id),
    novncUrl: panels.get(vm.id)?.url ?? null,
  });

  // A new tab connects in the background; wait for that (bounded) so the URL can be reported.
  const waitForUrl = async (panel, ms) => {
    await Promise.race([panel.queue, new Promise((r) => setTimeout(r, ms))]);
    return panel.url;
  };

  const server = ipc.startServer(async (req) => {
    refresh();
    switch (req.cmd) {
      case 'ping':
        return { ok: true, pid: process.pid, workspace: vscode.workspace.name ?? null };
      case 'expect':
        // `packer-buddy build` started a run: open its tab once Packer is up
        if (!req.templateDir) return { ok: false, error: 'no template given' };
        pendingOpen.set(req.templateDir, Date.now() + 10 * 60 * 1000);
        return { ok: true };
      case 'list':
        return { ok: true, vms: vms.map(describe) };
      case 'open': {
        const targets = req.all ? vms : [matchVm(vms, req.target)].map((m) => m.vm);
        if (!targets.length || !targets[0]) {
          const { matches } = matchVm(vms, req.target);
          return {
            ok: false,
            error: !vms.length
              ? 'No Packer builds are running.'
              : matches.length
                ? `"${req.target ?? ''}" matches several builds; be more specific.`
                : `No running build matches "${req.target}".`,
            candidates: (matches.length ? matches : vms).map((v) => v.id),
          };
        }
        const opened = [];
        for (const vm of targets) {
          const panel = openBuild(vm, { preserveFocus: !req.focus });
          opened.push({ ...describe(vm), novncUrl: await waitForUrl(panel, 10000) });
        }
        return { ok: true, opened };
      }
      case 'close': {
        const closing = req.all ? [...panels.values()] : [...panels.values()].filter((p) => p.vm && matchVm([p.vm], req.target).vm);
        closing.forEach((p) => p.close());
        return { ok: true, closed: closing.map((p) => p.id) };
      }
      case 'terminal': {
        // Runs a command in a new editor terminal with the given name (e.g. a build started from a
        // task, which VS Code would otherwise name after the task and run only once at a time).
        if (!req.command) return { ok: false, error: 'no command given' };
        const term = vscode.window.createTerminal({
          name: req.name || 'Packer',
          cwd: req.cwd || undefined,
          env: req.env || undefined,
          iconPath: new vscode.ThemeIcon('vm'),
        });
        term.show(!req.focus);
        term.sendText(req.command, true);
        return { ok: true, name: term.name };
      }
      default:
        return { ok: false, error: `unknown command "${req.cmd}"` };
    }
  }, log);
  context.subscriptions.push(server);

  // Terminals opened in this window find the socket and the CLI through these.
  const binDir = vscode.Uri.joinPath(context.extensionUri, 'bin').fsPath;
  const env = context.environmentVariableCollection;
  env.persistent = false;
  env.description = 'Lets `packer-buddy` open Packer build tabs in this window';
  env.replace('PACKER_BUDDY_SOCKET', server.path);
  env.replace('PACKER_BUDDY_NODE', process.execPath);
  // So the CLI names builds the way this window does.
  const exportNaming = () => {
    env.replace('PACKER_BUDDY_TEMPLATE_ROOT', naming().root);
    env.replace('PACKER_BUDDY_NAME_STYLE', naming().style);
  };
  exportNaming();
  const exportConfig = () => env.replace('PACKER_BUDDY_CONFIG', JSON.stringify(configOverrides()));
  exportConfig();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('packerBuddy.templateRoot') || e.affectsConfiguration('packerBuddy.buildNameStyle')) {
        exportNaming();
        refresh();
      }
      if (e.affectsConfiguration('packerBuddy.templates') || e.affectsConfiguration('packerBuddy.build')) exportConfig();
    })
  );
  env.prepend('PATH', binDir + path.delimiter);
  // Packaging can drop the executable bit.
  try {
    fs.chmodSync(path.join(binDir, 'packer-buddy'), 0o755);
  } catch (e) {
    log(`chmod packer-buddy: ${e.message}`);
  }
  if (config().get('installCliSymlink')) installCliSymlink(path.join(binDir, 'packer-buddy'), log);

  refresh();
  log(`Activated (pid ${process.pid})`);
}

// Symlinks ~/.local/bin/packer-buddy to the bundled CLI so terminals that were already open (and
// shells outside code-server) can run it. Never replaces a file that isn't our symlink.
function installCliSymlink(target, log) {
  const link = path.join(os.homedir(), '.local', 'bin', 'packer-buddy');
  try {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    let st;
    try {
      st = fs.lstatSync(link);
    } catch {
      /* missing */
    }
    if (st && !st.isSymbolicLink()) {
      log(`Not touching ${link}: it is not a symlink`);
      return;
    }
    if (st && fs.readlinkSync(link) === target) return;
    if (st) fs.rmSync(link);
    fs.symlinkSync(target, link);
    log(`Linked ${link} -> ${target}`);
  } catch (e) {
    log(`Could not link ${link}: ${e.message}`);
  }
}

const KIND_LABEL = { qemu: 'QEMU', proxmox: 'Proxmox', vsphere: 'vSphere/ESXi', vmware: 'VMware', docker: 'Docker', other: 'Packer' };

const STAGE_THEME = {
  grey: ['circle-filled', 'disabledForeground'],
  red: ['circle-filled', 'charts.red'],
  yellow: ['circle-filled', 'charts.yellow'],
  green: ['circle-filled', 'charts.green'],
  blue: ['circle-filled', 'charts.blue'],
  done: ['pass', 'disabledForeground'],
  failed: ['error', 'errorForeground'],
};

function stageIcon(stage) {
  const [icon, color] = STAGE_THEME[stage?.color] || ['vm-running', undefined];
  return new vscode.ThemeIcon(icon, color && new vscode.ThemeColor(color));
}

const KIND_ORDER = ['qemu', 'proxmox', 'vsphere', 'vmware', 'docker', 'other'];
const KIND_GROUP = {
  qemu: ['QEMU (local)', 'vm'],
  proxmox: ['Proxmox', 'server-environment'],
  vsphere: ['vSphere / ESXi', 'cloud'],
  vmware: ['VMware Workstation', 'vm-outline'],
  docker: ['Docker', 'package'],
  other: ['Other', 'tools'],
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

function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

const OUTCOME = {
  finished: ['Finished', 'pass', 'testing.iconPassed'],
  failed: ['Failed', 'error', 'errorForeground'],
  ended: ['Ended', 'circle-slash', 'disabledForeground'],
};

/**
 * Sidebar: "Current" (running builds) and "Completed" (finished builds, kept until removed),
 * each grouped by where the build deploys.
 */
class BuildsTree {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    this._last = '';
  }

  refresh(force) {
    const key = JSON.stringify([
      vms.map((v) => [v.id, v.pid, v.kind, v.vnc?.port, stages.get(v.id), proxmox.get(v.id)?.info?.vmid]),
      [...panels.keys()],
      history.list().map((e) => e.key),
    ]);
    if (!force && key === this._last) return;
    this._last = key;
    this._emitter.fire();
  }

  getChildren(node) {
    if (!node) {
      const sections = [{ type: 'section', which: 'current' }];
      if (history.list().length) sections.push({ type: 'section', which: 'completed' });
      return sections;
    }
    if (node.type === 'section') {
      const items = node.which === 'current' ? vms : history.list();
      if (!items.length) return [{ type: 'empty' }];
      return KIND_ORDER.filter((k) => items.some((b) => (b.kind || 'other') === k)).map((kind) => ({
        type: 'group',
        which: node.which,
        kind,
        count: items.filter((b) => (b.kind || 'other') === kind).length,
      }));
    }
    if (node.type === 'group') {
      if (node.which === 'current') return vms.filter((b) => b.kind === node.kind).map((build) => ({ type: 'build', build }));
      return history
        .list()
        .filter((e) => (e.kind || 'other') === node.kind)
        .map((entry) => ({ type: 'completed', entry }));
    }
    return [];
  }

  getTreeItem(node) {
    const Expanded = vscode.TreeItemCollapsibleState.Expanded;
    if (node.type === 'section') {
      const current = node.which === 'current';
      const item = new vscode.TreeItem(current ? 'Current' : 'Completed', Expanded);
      item.id = `section:${node.which}`;
      item.description = String(current ? vms.length : history.list().length);
      item.contextValue = current ? 'currentSection' : 'completedSection';
      return item;
    }
    if (node.type === 'group') {
      const [label, icon] = KIND_GROUP[node.kind];
      const item = new vscode.TreeItem(label, Expanded);
      item.id = `group:${node.which}:${node.kind}`;
      item.iconPath = new vscode.ThemeIcon(icon);
      item.description = String(node.count);
      item.contextValue = node.which === 'completed' ? 'completedGroup' : 'currentGroup';
      return item;
    }
    if (node.type === 'empty') {
      const item = new vscode.TreeItem('No builds running');
      item.id = 'empty:current';
      item.description = 'packer-buddy open <name> --wait 300';
      item.tooltip = 'Builds show up here as soon as `packer build` starts.';
      return item;
    }
    if (node.type === 'completed') return this._completedItem(node.entry);
    return this._buildItem(node.build);
  }

  _buildItem(vm) {
    const item = new vscode.TreeItem(vm.shortName);
    item.id = `current:${vm.id}`;
    const stage = stages.get(vm.id);
    const pve = proxmox.get(vm.id)?.info;
    item.description = [stage && `${stage.label}${stage.estimated ? ' (est.)' : ''}`, panels.has(vm.id) && 'open']
      .filter(Boolean)
      .join(' · ');
    item.tooltip = new vscode.MarkdownString(
      [
        `**${vm.name}**`,
        stage && `Stage: ${stage.label}${stage.estimated ? ' (estimated from connections)' : ''}${stage.detail ? `  \n\`${stage.detail}\`` : ''}`,
        vm.hostNames?.length && `VM name: \`${vm.hostNames.join('`, `')}\``,
        `Started: ${new Date(vm.startedAt).toLocaleString()} (${duration(Date.now() - vm.startedAt)} ago)`,
        vm.packer?.template && `Template: \`${vm.packer.template.file || vm.packer.template.dir}\``,
        vm.vnc && `VNC: \`${vm.vnc.host}:${vm.vnc.port}\``,
        vm.serialLog && `Serial: \`${vm.serialLog}\``,
        vm.docker?.containerId && `Container: \`${vm.docker.containerId.slice(0, 12)}\`${vm.docker.image ? ` from \`${vm.docker.image}\`` : ''}`,
        pve && `Proxmox VM ${pve.vmid} on ${pve.node}`,
        vsphere.get(vm.id)?.info && `vSphere VM ${vsphere.get(vm.id).info.name} (${vsphere.get(vm.id).info.moid}) on ${vsphere.get(vm.id).info.server}`,
        `${KIND_LABEL[vm.kind]} build, ${vm.packer ? 'packer' : 'QEMU'} pid ${vm.pid}`,
      ]
        .filter(Boolean)
        .join('\n\n')
    );
    item.iconPath = stageIcon(stage);
    item.contextValue = runs.findForBuild(vm) ? 'buildManaged' : 'build'; // managed: started by Packer Buddy, so it can stop it
    item.command = { command: 'packerBuddy.openBuild', title: 'Open', arguments: [{ id: vm.id }] };
    return item;
  }

  _completedItem(e) {
    const item = new vscode.TreeItem(e.shortName || e.name);
    item.id = `completed:${e.key}`;
    item.entry = e;
    const [outcome, icon, color] = OUTCOME[e.outcome] || OUTCOME.ended;
    item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
    item.description = `${outcome.toLowerCase()} ${ago(e.endedAt)}`;
    item.tooltip = new vscode.MarkdownString(
      [
        `**${e.name}**`,
        `${outcome}${e.stage?.detail ? `  \n\`${e.stage.detail}\`` : ''}`,
        `Completed: ${new Date(e.endedAt).toLocaleString()} (${ago(e.endedAt)})`,
        `Started: ${new Date(e.startedAt).toLocaleString()} · took ${duration(e.endedAt - e.startedAt)}`,
        e.template && `Template: \`${e.templateFile || e.template}\``,
        e.packerOutput && `Packer output: \`${e.packerOutput}\`${fs.existsSync(e.packerOutput) ? '' : ' (no longer on disk)'}`,
        e.serialLog && `Serial log: \`${e.serialLog}\``,
        e.proxmoxVm && `Proxmox VM ${e.proxmoxVm.vmid} on ${e.proxmoxVm.node}`,
        e.container && `Container: \`${e.container.slice(0, 12)}\`${e.image ? ` from \`${e.image}\`` : ''}`,
      ]
        .filter(Boolean)
        .join('\n\n')
    );
    item.contextValue = 'completedBuild';
    item.command = { command: 'packerBuddy.openCompleted', title: 'Open', arguments: [e] };
    return item;
  }
}

function deactivate() {
  for (const p of panels.values()) p.close();
}

module.exports = { activate, deactivate };
