// Docker builds: container status, resource use and processes for the container Packer is
// provisioning. Runs the docker CLI directly, or through `sg docker` when this process predates
// the user's docker group membership (code-server keeps its old groups until restarted).
'use strict';

const { execFile } = require('child_process');

let viaSg = null; // null = not decided yet

function shellQuote(a) {
  return `'${String(a).replace(/'/g, `'\\''`)}'`;
}

function run(args, timeout = 8000) {
  const direct = () =>
    new Promise((resolve, reject) =>
      execFile('docker', args, { timeout }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)))
    );
  const sg = () =>
    new Promise((resolve, reject) =>
      execFile('sg', ['docker', '-c', ['docker', ...args].map(shellQuote).join(' ')], { timeout }, (err, stdout, stderr) =>
        err ? reject(Object.assign(err, { stderr })) : resolve(stdout)
      )
    );
  if (viaSg === true) return sg();
  return direct().then(
    (out) => {
      viaSg = false;
      return out;
    },
    async (err) => {
      if (viaSg === null && /permission denied/i.test(err.stderr || '')) {
        const out = await sg();
        viaSg = true;
        return out;
      }
      throw err;
    }
  );
}

/** The command that opens an interactive shell in the container, for a terminal. */
function shellCommand(containerId) {
  const inner = ['docker', 'exec', '-it', containerId, 'sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh'];
  return viaSg ? { shellPath: 'sg', shellArgs: ['docker', '-c', inner.map(shellQuote).join(' ')] } : { shellPath: inner[0], shellArgs: inner.slice(1) };
}

/**
 * @returns {Promise<{ id, image, status, startedAt, cpu, mem, net, block, pids,
 *   processes: Array<{pid:string, time:string, cmd:string}> } | { error: string }>}
 */
async function containerInfo(id) {
  try {
    const [inspectOut, statsOut, topOut] = await Promise.all([
      run(['inspect', '--format', '{{json .}}', id]),
      run(['stats', '--no-stream', '--format', '{{json .}}', id]).catch(() => ''),
      run(['top', id, '-eo', 'pid,etime,args']).catch(() => ''),
    ]);
    const ins = JSON.parse(inspectOut);
    const st = statsOut.trim() ? JSON.parse(statsOut.trim().split('\n')[0]) : {};
    const processes = topOut
      .trim()
      .split('\n')
      .slice(1)
      .map((l) => {
        const m = /^\s*(\S+)\s+(\S+)\s+(.*)$/.exec(l);
        return m ? { pid: m[1], time: m[2], cmd: m[3] } : null;
      })
      .filter(Boolean);
    return {
      id: ins.Id,
      image: ins.Config?.Image,
      status: ins.State?.Status,
      startedAt: ins.State?.StartedAt,
      cpu: st.CPUPerc || null,
      mem: st.MemUsage || null,
      net: st.NetIO || null,
      block: st.BlockIO || null,
      pids: st.PIDs || null,
      processes,
    };
  } catch (err) {
    const msg = (err.stderr || err.message || String(err)).trim();
    return { error: /permission denied/i.test(msg) ? 'No access to Docker (is your user in the docker group?)' : msg };
  }
}

module.exports = { containerInfo, shellCommand };
