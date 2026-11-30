// Webview side of a build tab: noVNC on the left, serial console top right, Packer output bottom
// right. Applies messages from the extension (src/panel.js).
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const init = window.PACKER_BUDDY_INIT;
  const $ = (id) => document.getElementById(id);
  const iframe = $('vnc');

  const DEFAULT_LAYOUT = {
    show: { vnc: true, serial: true, packer: true },
    folded: { serial: false, packer: false },
    ratioX: 0.55,
    ratioY: 0.5,
    autoX: true,
  };
  // In auto width the VNC column is as wide as the VM's screen at the pane's height; each column
  // keeps at least this many pixels so neither disappears.
  const MIN_COLUMN_PX = 120;
  const savedLayout = vscode.getState()?.layout || init.layout;
  const layout = Object.assign({}, DEFAULT_LAYOUT, savedLayout && savedLayout.show ? savedLayout : {});
  layout.show = Object.assign({}, DEFAULT_LAYOUT.show, layout.show);
  layout.folded = Object.assign({}, DEFAULT_LAYOUT.folded, layout.folded);
  let maximized = null;
  let state = null;
  let screen = null; // { width, height } of the VM's display

  // ~~~~~ Consoles ~~~~~

  const css = getComputedStyle(document.body);
  const color = (name, fallback) => css.getPropertyValue(name).trim() || fallback;

  function makeConsole(name, convertEol) {
    const term = new Terminal({
      scrollback: init.scrollback,
      convertEol, // Packer prints bare "\n"; the serial console sends "\r\n"
      disableStdin: true,
      cursorStyle: 'underline',
      cursorInactiveStyle: 'none',
      fontFamily: color('--vscode-editor-font-family', 'monospace'),
      fontSize: parseInt(color('--vscode-editor-font-size', '13'), 10) || 13,
      theme: {
        background: color('--vscode-terminal-background', color('--vscode-panel-background', '#1e1e1e')),
        foreground: color('--vscode-terminal-foreground', '#cccccc'),
        selectionBackground: color('--vscode-terminal-selectionBackground', '#264f78'),
      },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($(`${name}-term`));
    const pane = $(`${name}-pane`);
    const refit = () => {
      if (pane.offsetWidth > 0 && pane.offsetHeight > 0) {
        try {
          fit.fit();
        } catch {
          /* not laid out yet */
        }
      }
    };
    new ResizeObserver(refit).observe(pane.querySelector('.pane-body'));
    return { term, refit, file: null };
  }

  const consoles = { serial: makeConsole('serial', false), packer: makeConsole('packer', true) };

  function overlay(name, text) {
    const el = $(`${name}-msg`);
    el.textContent = text || '';
    el.classList.toggle('show', !!text);
  }

  function decode(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function setInfo(name, info) {
    if (!info) return;
    const c = consoles[name];
    c.file = info.file;
    $(`${name}-sub`).textContent = info.label || '';
    $(`${name}-sub`).title = info.label || '';
    document.querySelector(`button[data-open="${name}"]`).disabled = !info.file;
  }

  function onStream(m) {
    const c = consoles[m.stream];
    switch (m.event) {
      case 'reset':
        c.term.reset();
        setInfo(m.stream, m.info);
        overlay(m.stream, '');
        break;
      case 'data':
        c.term.write(decode(m.data));
        break;
      case 'message':
        if (m.clear) c.term.reset();
        setInfo(m.stream, m.info);
        overlay(m.stream, m.text);
        break;
    }
  }

  // ~~~~~ Layout ~~~~~

  // Docker (and other non-VM) builds have no serial console, so that pane is left out.
  const hasSerial = () => !state || state.hasSerial !== false;

  function visible() {
    const v = maximized
      ? { vnc: maximized === 'vnc', serial: maximized === 'serial', packer: maximized === 'packer' }
      : Object.assign({}, layout.show);
    if (!hasSerial()) v.serial = false;
    if (!v.vnc && !v.serial && !v.packer) v.packer = true;
    return v;
  }

  /** VNC column share of the width that fits the VM's screen exactly, or null if unknown. */
  function autoRatio() {
    if (!screen || !state?.left?.autoWidth) return null;
    const main = $('main');
    const head = $('vnc-pane').querySelector('.pane-head').offsetHeight;
    const avail = main.clientWidth - $('divider-x').offsetWidth;
    const bodyHeight = main.clientHeight - head;
    if (avail <= 0 || bodyHeight <= 0) return null;
    const want = (bodyHeight * screen.width) / screen.height;
    const px = Math.min(avail - MIN_COLUMN_PX, Math.max(MIN_COLUMN_PX, want));
    return Math.max(0, px / avail);
  }

  function applyLayout() {
    const v = visible();
    const right = v.serial || v.packer;
    const clamp = (r) => Math.min(0.9, Math.max(0.1, r));
    const auto = layout.autoX && v.vnc && right ? autoRatio() : null;
    $('vnc-pane').classList.toggle('hidden', !v.vnc);
    $('right').classList.toggle('hidden', !right);
    $('divider-x').classList.toggle('hidden', !(v.vnc && right));
    $('serial-pane').classList.toggle('hidden', !v.serial);
    $('packer-pane').classList.toggle('hidden', !v.packer);
    // A folded console shrinks to its header and the other one takes the space.
    const fs = !!layout.folded.serial && !maximized;
    const fp = !!layout.folded.packer && !maximized;
    $('serial-pane').classList.toggle('folded', fs);
    $('packer-pane').classList.toggle('folded', fp);
    $('divider-y').classList.toggle('hidden', !(v.serial && v.packer) || fs || fp);
    const ratioX = auto ?? clamp(layout.ratioX);
    $('vnc-pane').style.flex = right ? `0 0 ${ratioX * 100}%` : '1 1 auto';
    $('auto-width').classList.toggle('on', !!layout.autoX);
    $('auto-width').title = layout.autoX
      ? `VNC column fits the VM's screen${screen ? ` (${screen.width}×${screen.height})` : ''}. Drag the divider to size it by hand.`
      : 'Size the VNC column to fit the VM\'s screen (or double-click the divider)';
    if (fs) $('serial-pane').style.flex = '0 0 auto';
    else if (v.packer && !fp) $('serial-pane').style.flex = `0 0 ${clamp(layout.ratioY) * 100}%`;
    else $('serial-pane').style.flex = '1 1 0';
    $('packer-pane').style.flex = fp ? '0 0 auto' : '1 1 0';

    for (const b of document.querySelectorAll('button[data-toggle]')) {
      b.classList.toggle('on', !!layout.show[b.dataset.toggle] && !maximized);
    }
    document.querySelector('button[data-toggle="serial"]').classList.toggle('hidden', !hasSerial());
    $('auto-width').classList.toggle('hidden', !state?.left?.autoWidth);
    for (const b of document.querySelectorAll('button[data-max]')) {
      b.textContent = maximized === b.dataset.max ? '⤡' : '⤢';
    }
    requestAnimationFrame(() => {
      consoles.serial.refit();
      consoles.packer.refit();
    });
  }

  function saveLayout() {
    vscode.setState({ layout });
    vscode.postMessage({ type: 'saveLayout', layout });
  }

  for (const b of document.querySelectorAll('button[data-toggle]')) {
    b.addEventListener('click', () => {
      const name = b.dataset.toggle;
      if (maximized) {
        maximized = null;
        layout.show[name] = true;
      } else {
        const others = Object.keys(layout.show).filter((k) => k !== name && layout.show[k]);
        if (layout.show[name] && !others.length) return; // keep at least one pane
        layout.show[name] = !layout.show[name];
      }
      applyLayout();
      saveLayout();
    });
  }

  const toggleMax = (name) => {
    maximized = maximized === name ? null : name;
    applyLayout();
  };
  for (const b of document.querySelectorAll('button[data-max]')) {
    b.addEventListener('click', () => toggleMax(b.dataset.max));
  }
  for (const head of document.querySelectorAll('.pane-head[data-fold]')) {
    head.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const name = head.dataset.fold;
      if (maximized) maximized = null;
      layout.folded[name] = !layout.folded[name];
      applyLayout();
      saveLayout();
    });
  }
  $('vnc-pane').querySelector('.pane-head').addEventListener('dblclick', (e) => {
    if (!e.target.closest('button')) toggleMax('vnc');
  });

  function makeDraggable(divider, axis) {
    divider.addEventListener('pointerdown', (e) => {
      divider.setPointerCapture(e.pointerId);
      document.body.classList.add('dragging');
      const box = (axis === 'x' ? $('main') : $('right')).getBoundingClientRect();
      const move = (ev) => {
        if (axis === 'x') {
          layout.ratioX = (ev.clientX - box.left) / box.width;
          layout.autoX = false;
        }
        else layout.ratioY = (ev.clientY - box.top) / box.height;
        applyLayout();
      };
      const up = () => {
        document.body.classList.remove('dragging');
        divider.removeEventListener('pointermove', move);
        divider.removeEventListener('pointerup', up);
        saveLayout();
      };
      divider.addEventListener('pointermove', move);
      divider.addEventListener('pointerup', up);
    });
  }
  makeDraggable($('divider-x'), 'x');
  const setAuto = (on) => {
    layout.autoX = on;
    applyLayout();
    saveLayout();
  };
  $('divider-x').addEventListener('dblclick', () => setAuto(true));
  $('auto-width').addEventListener('click', () => setAuto(!layout.autoX));
  new ResizeObserver(() => {
    if (layout.autoX) applyLayout();
  }).observe($('main'));
  makeDraggable($('divider-y'), 'y');

  // ~~~~~ Header and VNC ~~~~~

  function fmtTime(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
  }

  const STATUS_TEXT = {
    running: 'running',
    connecting: 'running',
    finishing: 'VM stopped, Packer still running',
    ended: 'ended',
    error: 'error',
  };

  let stage = null;
  function renderStage() {
    const el = $('stage');
    el.className = `stage ${stage ? stage.color : 'none'}`;
    $('stage-label').textContent = stage ? `${stage.label}${stage.estimated ? ' (est.)' : ''}` : '';
    el.title = stage
      ? `${stage.detail || stage.label}${stage.estimated ? '\n\nEstimated from Packer\'s connections (its output isn\'t readable)' : ''}`
      : '';
    renderHeader();
  }

  function renderHeader() {
    if (!state || !state.vm) return;
    const vm = state.vm;
    $('title').textContent = vm.name;
    $('title').title = vm.template ? `Template: ${vm.template}` : '';
    const tpl = $('template');
    tpl.textContent = vm.template ? vm.template.split('/').slice(-4).join('/') : '';
    tpl.title = vm.templateFile ? `Open ${vm.templateFile}` : vm.template ? `Show ${vm.template} in the Explorer` : '';
    tpl.classList.toggle('hidden', !vm.template);
    const status = $('status');
    status.textContent = STATUS_TEXT[state.status] || state.status;
    status.className = `badge ${state.status}`;
    // The stage says everything the running/ended badge did, except errors.
    status.classList.toggle('hidden', !!stage && state.status !== 'error');
    const bits = [];
    if (state.status === 'running' || state.status === 'connecting') bits.push(`up ${fmtTime(vm.startedAt)}`);
    $('meta').textContent = bits.join(' · ');

    const left = state.left || {};
    $('vnc-title').textContent = left.title || 'VNC';
    $('toggle-left').textContent = left.title === 'Container' ? 'Container' : left.title === 'VNC' ? 'VNC' : 'Console';
    $('vnc-sub').textContent = left.sub || '';
    $('vnc-sub').title = left.hint || left.sub || '';
    $('external').disabled = !(left.url || left.externalUrl);
    $('reload').disabled = left.mode !== 'iframe';
    $('reload').classList.toggle('hidden', left.mode === 'container');
    $('shell').classList.toggle('hidden', left.mode !== 'container');
  }

  function vncMessage(text) {
    overlay('vnc', text);
  }

  let iframeUrl = null;
  function applyState(s) {
    const prevKind = state && state.kind;
    state = s;
    const left = s.left || { mode: 'message', text: '' };
    renderHeader();
    if (left.mode === 'iframe') {
      vncMessage('');
      if (left.url !== iframeUrl) {
        iframeUrl = left.url;
        iframe.src = left.url;
      }
    } else {
      iframeUrl = null;
      if (iframe.getAttribute('src') !== 'about:blank') iframe.src = 'about:blank';
    }
    $('container-view').classList.toggle('hidden', left.mode !== 'container');
    if (left.mode === 'message') vncMessage(left.text);
    else if (left.mode === 'container') vncMessage(container ? '' : 'Reading the container’s status…');
    if (s.kind !== prevKind) applyLayout();
  }

  // ~~~~~ Docker container view ~~~~~

  let container = null;
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function renderContainer(info) {
    container = info;
    const el = $('container-view');
    if (info.error) {
      el.innerHTML = `<p class="error">${esc(info.error)}</p>`;
    } else {
      const rows = [
        ['Container', info.id ? info.id.slice(0, 12) : ''],
        ['Image', info.image],
        ['Status', info.status],
        ['CPU', info.cpu],
        ['Memory', info.mem],
        ['Network I/O', info.net],
        ['Block I/O', info.block],
        ['Processes', info.pids],
      ].filter(([, v]) => v);
      const procs = (info.processes || [])
        .map((p) => `<tr><td>${esc(p.pid)}</td><td>${esc(p.time)}</td><td class="cmd">${esc(p.cmd)}</td></tr>`)
        .join('');
      el.innerHTML =
        `<table class="facts">${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>` +
        `<h4>Running in the container</h4>` +
        `<table class="procs"><tr><th>PID</th><th>Time</th><th>Command</th></tr>${procs}</table>`;
    }
    if (state?.left?.mode === 'container') vncMessage('');
  }

  $('template').addEventListener('click', (e) => {
    e.preventDefault();
    vscode.postMessage({ type: 'openTemplate' });
  });
  $('reload').addEventListener('click', () => {
    if (iframeUrl) iframe.src = iframeUrl;
  });
  $('shell').addEventListener('click', () => vscode.postMessage({ type: 'containerShell' }));
  $('external').addEventListener('click', () => vscode.postMessage({ type: 'openExternal' }));
  for (const b of document.querySelectorAll('button[data-open]')) {
    b.disabled = true;
    b.addEventListener('click', () => vscode.postMessage({ type: 'openFile', stream: b.dataset.open }));
  }
  setInterval(renderHeader, 1000);

  // ~~~~~ Messages from the extension ~~~~~

  window.addEventListener('message', (event) => {
    const m = event.data;
    if (m.type === 'state') {
      applyState(m);
      renderStage();
    } else if (m.type === 'stage') {
      stage = m.stage;
      renderStage();
    } else if (m.type === 'container') {
      renderContainer(m.info);
    } else if (m.type === 'screen') {
      screen = { width: m.width, height: m.height };
      applyLayout();
      renderHeader();
    }
    else if (m.type === 'stream') onStream(m);
  });

  applyLayout();
  vscode.postMessage({ type: 'ready' });
})();
