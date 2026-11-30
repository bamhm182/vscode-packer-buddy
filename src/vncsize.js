// Reads a VNC server's current screen size by doing just the RFB handshake (as a shared client,
// so noVNC and Packer's own VNC connection are left alone) and disconnecting after ServerInit.
// Only servers without a password (security type None), like Packer's QEMU, are supported.
'use strict';

const net = require('net');

const SECURITY_NONE = 1;

/** @returns {Promise<{ width: number, height: number } | null>} */
function getScreenSize(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let step = 'version';
    let minor = 8;
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(result);
    };
    sock.setTimeout(timeoutMs, () => finish(null));
    sock.on('error', () => finish(null));
    sock.on('close', () => finish(null));

    const take = (n) => {
      if (buf.length < n) return null;
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    };

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (step === 'version') {
          const v = take(12);
          if (!v) return;
          const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(v.toString('latin1'));
          if (!m) return finish(null);
          minor = Number(m[1]) > 3 ? 8 : Math.min(Number(m[2]), 8);
          if (minor !== 3 && minor !== 7) minor = 8;
          sock.write(`RFB 003.00${minor}\n`);
          step = minor === 3 ? 'sec33' : 'secTypes';
        } else if (step === 'sec33') {
          const t = take(4);
          if (!t) return;
          if (t.readUInt32BE(0) !== SECURITY_NONE) return finish(null);
          sock.write(Buffer.from([1])); // ClientInit: shared
          step = 'serverInit';
        } else if (step === 'secTypes') {
          if (buf.length < 1 || buf.length < 1 + buf[0]) return;
          const n = take(1)[0];
          const types = [...take(n)];
          if (!types.includes(SECURITY_NONE)) return finish(null);
          sock.write(Buffer.from([SECURITY_NONE]));
          if (minor === 8) {
            step = 'secResult';
          } else {
            sock.write(Buffer.from([1]));
            step = 'serverInit';
          }
        } else if (step === 'secResult') {
          const r = take(4);
          if (!r) return;
          if (r.readUInt32BE(0) !== 0) return finish(null);
          sock.write(Buffer.from([1])); // ClientInit: shared
          step = 'serverInit';
        } else if (step === 'serverInit') {
          const s = take(4);
          if (!s) return;
          const width = s.readUInt16BE(0);
          const height = s.readUInt16BE(2);
          return finish(width && height ? { width, height } : null);
        }
      }
    });
  });
}

module.exports = { getScreenSize };
