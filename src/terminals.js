// Captures the output of `packer build` commands run in code-server's integrated terminals
// (through shell integration), since a process writing to a terminal can't be read from /proc.
'use strict';

const vscode = require('vscode');

const MAX_BYTES = 8 * 1024 * 1024; // per capture; oldest output is dropped past this
const KEEP_ENDED_MS = 30 * 60 * 1000;
const MAX_CAPTURES = 20;

let nextId = 1;

class Capture {
  constructor(commandLine, cwd) {
    this.id = nextId++;
    this.commandLine = commandLine;
    this.cwd = cwd;
    this.startedAt = Date.now();
    this.endedAt = null;
    this.chunks = [];
    this.bytes = 0;
    this.listeners = new Set();
  }

  push(text) {
    const buf = Buffer.from(text, 'utf8');
    this.chunks.push(buf);
    this.bytes += buf.length;
    while (this.bytes > MAX_BYTES && this.chunks.length > 1) this.bytes -= this.chunks.shift().length;
    for (const l of this.listeners) l(buf);
  }

  /** Calls onData with everything so far, then with new output. Returns an unsubscribe function. */
  subscribe(onData) {
    if (this.chunks.length) onData(Buffer.concat(this.chunks));
    this.listeners.add(onData);
    return () => this.listeners.delete(onData);
  }
}

class TerminalCaptures {
  /** @param {(msg: string) => void} log */
  constructor(log) {
    this.log = log;
    /** @type {Capture[]} */
    this.captures = [];
    this.supported = typeof vscode.window.onDidStartTerminalShellExecution === 'function';
    this.disposables = [];
    if (!this.supported) {
      log('Terminal shell integration API unavailable; packer output from terminals will not be captured');
      return;
    }
    this.disposables.push(vscode.window.onDidStartTerminalShellExecution((e) => this._onStart(e)));
  }

  _pattern() {
    const src = vscode.workspace.getConfiguration('packerBuddy').get('packerCommandPattern') || '\\bpacker\\b[^|;&]*\\bbuild\\b';
    try {
      return new RegExp(src);
    } catch {
      return /\bpacker\b[^|;&]*\bbuild\b/;
    }
  }

  async _onStart(e) {
    const commandLine = e.execution.commandLine?.value || '';
    if (!this._pattern().test(commandLine)) return;
    const cwd = e.execution.cwd?.fsPath || e.shellIntegration?.cwd?.fsPath || null;
    const cap = new Capture(commandLine, cwd);
    this.log(`Capturing terminal command "${commandLine}"${cwd ? ` in ${cwd}` : ''}`);
    this.captures.push(cap);
    this._prune();
    try {
      for await (const data of e.execution.read()) cap.push(data);
    } catch (err) {
      this.log(`Terminal capture of "${commandLine}" stopped: ${err.message}`);
    }
    cap.endedAt = Date.now();
  }

  _prune() {
    const now = Date.now();
    this.captures = this.captures.filter((c) => !c.endedAt || now - c.endedAt < KEEP_ENDED_MS || c.listeners.size);
    while (this.captures.length > MAX_CAPTURES) this.captures.shift();
  }

  /**
   * The capture most likely to belong to a VM: a packer command that started before the VM
   * and was still running then, in the packer process's working directory when both are known.
   */
  find(vm) {
    const vmStart = vm.startedAt || Date.now();
    const cwd = vm.packer?.cwd;
    const candidates = this.captures.filter(
      (c) =>
        c.startedAt <= vmStart + 5000 &&
        (!c.endedAt || c.endedAt >= vmStart) &&
        (!cwd || !c.cwd || c.cwd === cwd)
    );
    return candidates.sort((a, b) => b.startedAt - a.startedAt)[0] || null;
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }
}

module.exports = { TerminalCaptures };
