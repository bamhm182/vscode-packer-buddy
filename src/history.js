// Builds that have finished, kept in the extension's global state (so across reloads and
// windows) until they are removed from the sidebar.
'use strict';

const KEY = 'completedBuilds';
const MAX = 200;
// How a Packer Buddy run ended is known exactly (exit code), unlike a build found by scanning
const RUN_OUTCOME = { finished: 'finished', failed: 'failed', stopped: 'ended' };

class CompletedBuilds {
  /** @param {import('vscode').Memento} state */
  constructor(state) {
    this.state = state;
  }

  /** Newest first. */
  list() {
    return this.state.get(KEY) || [];
  }

  /**
   * Records a build that has just disappeared.
   * @param {object} build from discovery.findBuilds()
   * @param {{ label: string, color: string, stage: string, detail: string } | null} stage final stage
   * @param {object} extra { proxmoxVm, run } (run: the Packer Buddy run behind the build, if any)
   */
  record(build, stage, extra = {}) {
    const entry = {
      key: `${build.id}@${build.pid}@${Math.round(build.startedAt)}`,
      id: build.id,
      name: build.name,
      shortName: build.shortName,
      kind: build.kind,
      startedAt: build.startedAt,
      endedAt: Date.now(),
      outcome: RUN_OUTCOME[extra.run?.status] || (stage?.stage === 'failed' ? 'failed' : stage?.stage === 'done' && !stage.estimated ? 'finished' : 'ended'),
      runId: extra.run?.id ?? null,
      stage: stage ? { label: stage.label, color: stage.color, detail: stage.detail } : null,
      template: build.packer?.template?.dir ?? build.packer?.cwd ?? null,
      templateFile: build.packer?.template?.file ?? null,
      packerOutput: build.packer?.output?.file ?? null,
      serialLog: build.serialLog ?? null,
      proxmoxVm: extra.proxmoxVm ?? null,
      container: build.docker?.containerId ?? null,
      image: build.docker?.image ?? null,
    };
    const rest = this.list().filter((e) => e.key !== entry.key);
    return this.state.update(KEY, [entry, ...rest].slice(0, MAX));
  }

  remove(key) {
    return this.state.update(
      KEY,
      this.list().filter((e) => e.key !== key)
    );
  }

  removeKind(kind) {
    return this.state.update(
      KEY,
      this.list().filter((e) => (e.kind || 'other') !== kind)
    );
  }

  clear() {
    return this.state.update(KEY, []);
  }
}

module.exports = { CompletedBuilds };
