// Follows a log file (like `tail -F`), starting with the last `backlogBytes` bytes and
// starting over from the top when the file is truncated or replaced by a new build.
'use strict';

const fs = require('fs');

class FileTail {
  /**
   * @param {string} file
   * @param {{ backlogBytes: number, intervalMs: number,
   *   onReset: () => void, onData: (chunk: Buffer) => void, onMissing: () => void }} opts
   */
  constructor(file, opts) {
    this.file = file;
    this.opts = opts;
    this.offset = -1; // -1: not opened yet
    this.ino = null;
    this.missingReported = false;
    this.timer = setInterval(() => this._poll(), opts.intervalMs);
    this._poll();
  }

  /** Starts over (used when the webview reloads and needs the backlog again). */
  restart() {
    this.offset = -1;
    this.ino = null;
    this.missingReported = false;
    this._poll();
  }

  dispose() {
    clearInterval(this.timer);
  }

  _poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      let st;
      try {
        st = fs.statSync(this.file);
      } catch {
        if (!this.missingReported) {
          this.missingReported = true;
          this.offset = -1;
          this.opts.onMissing();
        }
        return;
      }
      this.missingReported = false;

      if (this.offset === -1 || st.ino !== this.ino || st.size < this.offset) {
        this.ino = st.ino;
        this.offset = this.offset === -1 ? Math.max(0, st.size - this.opts.backlogBytes) : 0;
        this.opts.onReset();
      }
      if (st.size <= this.offset) return;

      const fd = fs.openSync(this.file, 'r');
      try {
        const max = 1024 * 1024;
        while (this.offset < st.size) {
          const len = Math.min(max, st.size - this.offset);
          const buf = Buffer.alloc(len);
          const n = fs.readSync(fd, buf, 0, len, this.offset);
          if (n <= 0) break;
          this.offset += n;
          this.opts.onData(buf.subarray(0, n));
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      // Permission errors etc. are reported once through onMissing-like UI by the caller's log.
      if (!this.errorReported) {
        this.errorReported = true;
        this.opts.onError?.(e);
      }
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { FileTail };
