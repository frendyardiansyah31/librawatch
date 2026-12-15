'use strict';

// LibraWatch Mobile Lite (served at /m). Layout follows the mockup in docs/;
// data comes from the same REST API and token as the desktop dashboard.
// Mockup parts the API cannot back (Deep Freeze state per PC, sending a file to
// a destination folder) are left out.

const POLL_MS = 10000;
const JOB_POLL_MS = 2000;
const JOB_POLL_TRIES = 45;
const LONG_PRESS_MS = 400;
const PARALLEL = 6;
const WEEK_MS = 7 * 86400000;
// A shutdown queued for a PC that just dropped off must not fire hours later.
const EXPIRE_MS = 10 * 60 * 1000;
const RECENT_MS = 24 * 60 * 60 * 1000;
const SHUTDOWN = 'Stop-Computer -Force';

const SNIPPETS = [
  ['gpupdate /force', 'gpupdate /force'],
  ['ipconfig /flushdns', 'flush DNS'],
  ['Get-Process | Sort CPU -Desc | Select -First 3', 'top processes'],
  ['Clear-RecycleBin -Force', 'empty recycle bin'],
];
const NET = { ethernet: 'Ethernet', wifi: 'Wi-Fi', both: 'Both' };
const NET_NAME = { ethernet: 'Ethernet', wifi: 'Wi-Fi', both: 'Ethernet + Wi-Fi' };
const NET_TAG = { ethernet: 'ETH', wifi: 'WIFI', both: 'BOTH' };
const NET_HINT = { ethernet: 'Wired only', wifi: 'Wireless only', both: 'Ethernet + Wi-Fi failover' };
const NET_HELP = {
  ethernet: 'Wired only. Wi-Fi adapters are disabled — best for fixed catalogue and study PCs.',
  wifi: 'Wireless only. Ethernet port is disabled on the next policy refresh.',
  both: 'Ethernet preferred, Wi-Fi as automatic failover.',
};
const LOG_CHIPS = [['all', 'All'], ['power', 'Power'], ['freeze', 'Deep Freeze'], ['net', 'Network'], ['remote', 'Remote'], ['sys', 'System']];
const SHEET_TITLE = { power: 'Power', freeze: 'Deep Freeze', net: 'Network Mode', deploy: 'Run & Deploy' };

// ── Icons (paths from the mockup) ──────────────────────────────────────────

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  desktop: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4M9 4v13"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  chevron: '<path d="M6 9l6 6 6-6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  box: '<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8M12 13v8"/>',
  pulse: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  power: '<path d="M12 3v8M6.3 7.2a7 7 0 1 0 11.4 0"/>',
  freeze: '<path d="M12 2v20M3.5 7l17 10M20.5 7l-17 10M9 3.5l3 2.5 3-2.5M9 20.5l3-2.5 3 2.5"/>',
  thaw: '<path d="M12 3c1 3 4.5 4.5 4.5 9a4.5 4.5 0 0 1-9 0c0-1.7.7-3 1.7-4 .2 1.6 1 2.5 2.1 2.7C11 8 11 5.5 12 3z"/>',
  net: '<path d="M2 9a15 15 0 0 1 20 0M5.5 12.5a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0"/>',
  netdot: '<path d="M2 9a15 15 0 0 1 20 0M5.5 12.5a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0"/><circle cx="12" cy="19.5" r="1"/>',
  remote: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  sys: '<path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/>',
  wake: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  clip: '<path d="M15.17 7l-6.58 6.59a2 2 0 1 0 2.82 2.82l6.42-6.58a4 4 0 0 0-5.66-5.66l-6.41 6.58a6 6 0 1 0 8.48 8.49L20.5 13"/>',
  folder: '<path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z"/>',
  file: '<path d="M9 12h6m-6 4h6m2 5H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5.6l6.4 6.4V19a2 2 0 0 1-2 2z"/>',
};
const svg = (name, size, width = 2, color = 'currentColor') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

// ── State ──────────────────────────────────────────────────────────────────

const state = {
  agents: [], jobs: [], logs: [],
  nav: 'devices', filter: 'all', logFilter: 'all',
  mode: false, sel: new Set(), menu: false,
  sheet: null,   // {type, target:[ids], id?, ...}
  confirm: null, busy: false, timer: null,
  tab: 'run', cmd: 'gpupdate /force', dCmd: 'gpupdate /force', file: null, args: '/qn /norestart',
  // Deploy File: 'new' uploads state.file, 'prev' reuses prevFile from the server.
  fileSrc: 'new', prevFile: null, uploads: null, uploadsError: '', dropOpen: false,
};

const $ = id => document.getElementById(id);

// ── Helpers ────────────────────────────────────────────────────────────────

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Skips unchanged markup so polling does not disturb what is on screen.
const painted = new Map();
function paint(id, html) {
  if (painted.get(id) === html) return;
  painted.set(id, html);
  $(id).innerHTML = html;
}

function toDate(str) {
  if (!str) return null;
  // Audit rows are "YYYY-MM-DD HH:MM:SS" in WIB; everything else is RFC3339.
  const d = new Date(str.includes('T') ? str : str.replace(' ', 'T') + '+07:00');
  return isNaN(d) || d.getFullYear() < 2000 ? null : d;
}

const clock = d => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const dayDiff = d => Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);

// "09:41", "Yesterday", "Mon", "12 Nov". With full: "Today, 08:12".
function when(str, full) {
  const d = toDate(str);
  if (!d) return '—';
  const days = dayDiff(d);
  const day = days === 0 ? 'Today' : days === 1 ? 'Yesterday'
    : days < 7 ? d.toLocaleDateString('en-GB', { weekday: 'short' })
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  if (full) return `${day}, ${clock(d)}`;
  return days === 0 ? clock(d) : day;
}

function lastSeen(str) {
  const d = toDate(str);
  if (!d) return 'never seen';
  const min = Math.max(0, Math.floor((Date.now() - d) / 60000));
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} min ago`;
  if (dayDiff(d) === 0) return `${Math.floor(min / 60)}h ago`;
  return dayDiff(d) === 1 ? when(str, true) : `${dayDiff(d)} days ago`;
}

const plural = n => n + (n === 1 ? ' PC' : ' PCs');
const byId = id => state.agents.find(a => a.id === id);
const hostOf = id => byId(id)?.hostname || id;
const isOnline = a => a?.status === 'online';
const onlineOnly = ids => ids.filter(id => isOnline(byId(id)));
const floorLabel = f => /^\d+$/.test(f) ? 'Floor ' + f : f;
const isOpen = s => ['pending', 'offline', 'dispatched', 'running'].includes(s);
const who = ids => ids.slice(0, 2).map(hostOf).join(', ') + (ids.length > 2 ? ` +${ids.length - 2} more` : '');
const disabled = yes => yes ? 'disabled' : '';

let toastTimer;
function toast(text, bad) {
  clearTimeout(toastTimer);
  $('toast').innerHTML = `<div class="toast ${bad ? 'bad' : ''}" role="status">${svg(bad ? 'sys' : 'check', 18, 2.6)}<span>${esc(text)}</span></div>`;
  toastTimer = setTimeout(() => { $('toast').innerHTML = ''; }, bad ? 5000 : 2600);
}

// ── API ────────────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const headers = {};
  const token = localStorage.getItem('auth_token');
  if (token) headers.Authorization = 'Bearer ' + token;
  const form = body instanceof FormData;
  if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
  const r = await fetch('/api' + path, { method, headers, body: form ? body : body && JSON.stringify(body) });
  if (r.status === 401 && path !== '/login') {
    showLogin();
    throw new Error('Session expired, log in again');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

const deploy = (type, payload, targets, extra) => api('POST', '/deploy', { type, payload, targets, ...extra });
const expireSoon = () => new Date(Date.now() + EXPIRE_MS).toISOString();

// Runs fn once per PC, a few at a time, and keeps going when one fails.
async function each(ids, fn) {
  const queue = [...ids], done = [], errors = [];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
    while (queue.length) {
      const id = queue.shift();
      try { done.push(await fn(id)); } catch (e) { errors.push(`${hostOf(id)}: ${e.message}`); }
    }
  }));
  return { done, errors };
}

// ── Login ──────────────────────────────────────────────────────────────────

function showLogin() {
  localStorage.removeItem('auth_token');
  clearInterval(state.timer);
  state.timer = null;
  state.sheet = state.confirm = null;
  state.mode = state.menu = false;
  state.sel.clear();
  $('app').hidden = true;
  $('login').hidden = false;
}

async function login(event) {
  event.preventDefault();
  $('login-error').textContent = '';
  $('login-btn').disabled = true;
  try {
    const data = await api('POST', '/login', {
      username: $('login-user').value.trim(),
      password: $('login-pass').value,
    });
    localStorage.setItem('auth_token', data.token);
    $('login-pass').value = '';
    start();
  } catch (e) {
    $('login-error').textContent = e.message;
  } finally {
    $('login-btn').disabled = false;
  }
}

function start() {
  $('login').hidden = true;
  $('app').hidden = false;
  clearInterval(state.timer);
  state.timer = setInterval(refresh, POLL_MS);
  render();
  renderSheet();
  renderConfirm();
  refresh();
}

// ── Loading ────────────────────────────────────────────────────────────────

async function refresh() {
  if (document.hidden) return;
  try {
    const before = sheetSnapshot();
    state.agents = await api('GET', '/agents') || [];
    if (state.nav === 'deploy') state.jobs = await api('GET', '/deploy') || [];
    if (state.nav === 'logs') await loadLogs();
    render();
    // Not while typing: redrawing would drop the keyboard.
    if (sheetSnapshot() !== before && !/TEXTAREA|INPUT/.test(document.activeElement?.tagName)) renderSheet();
    $('conn-error').hidden = true;
  } catch (e) {
    $('conn-error').textContent = 'Could not load data: ' + e.message;
    $('conn-error').hidden = false;
  }
}

function render() {
  renderChrome();
  for (const name of ['devices', 'deploy', 'logs']) $(name).hidden = name !== state.nav;
  if (state.nav === 'devices') renderDevices();
  if (state.nav === 'deploy') renderDeployTab();
  if (state.nav === 'logs') renderLogs();
}

// ── Header, bottom bar, menu ───────────────────────────────────────────────

function renderChrome() {
  const online = state.agents.filter(isOnline).length;
  const shown = visible();
  const allSel = shown.length > 0 && shown.every(a => state.sel.has(a.id));
  const none = disabled(!state.sel.size || state.busy);

  paint('head', state.mode
    ? `<header class="bar mode">
        <div class="bar-l"><button class="ib" aria-label="Exit selection mode" data-action="exit">${svg('close', 22, 2.2)}</button>
          <span class="selected">${state.sel.size} Selected</span></div>
        <div class="bar-r"><button class="txt" data-action="select-all">${allSel ? 'Deselect All' : 'Select All'}</button>
          <button class="btn actions-btn" data-action="menu" ${none}>Actions${svg('chevron', 16, 2.4)}</button></div>
      </header>`
    : `<header class="bar">
        <div class="bar-l"><h1 class="brand">LibraWatch</h1>
          <span class="count"><i></i>${online} Online · ${state.agents.length - online} Offline</span></div>
        <div class="bar-r">${state.nav === 'devices' ? '<button class="txt" data-action="select">Select</button>' : ''}
          <button class="ib dim" aria-label="Switch to Desktop View" data-action="desktop">${svg('desktop', 21)}</button></div>
      </header>`);

  const tab = (name, icon, label) =>
    `<button class="nb ${state.nav === name ? 'on' : ''}" data-nav="${name}"><span class="ni">${svg(icon, 21)}</span>${label}</button>`;
  const dock = (sheet, icon, label, color) =>
    `<button class="dk" data-open="${sheet}" ${none}>${svg(icon, 22, 2.2, `var(--${color})`)}${label}</button>`;

  paint('foot', state.mode
    ? `<nav class="dock" aria-label="Bulk actions">${dock('power', 'power', 'Power', 'red')}${dock('freeze', 'freeze', 'Freeze', 'cyan')}${
        dock('net', 'netdot', 'Network', 'blue')}${dock('deploy', 'remote', 'Deploy', 'violet')}</nav>`
    : `<nav class="tabs" aria-label="Main">${tab('devices', 'monitor', 'Devices')}${tab('deploy', 'box', 'Deploy')}${tab('logs', 'pulse', 'Logs')}</nav>`);

  const item = (sheet, icon, label, color) =>
    `<button class="mi" data-open="${sheet}">${svg(icon, 19, 2.2, `var(--${color})`)}${label}</button>`;
  paint('menu', state.menu
    ? `<button class="menu-close" aria-label="Close menu" data-action="menu"></button>
       <div class="menu" role="menu">${item('power', 'power', 'Power', 'red')}${item('freeze', 'freeze', 'Deep Freeze', 'cyan')}${
        item('net', 'net', 'Network mode', 'blue')}${item('deploy', 'remote', 'Run / Deploy', 'violet')}</div>`
    : '');
}

// ── Devices ────────────────────────────────────────────────────────────────

function visible() {
  const q = $('search').value.trim().toLowerCase();
  return state.agents.filter(a =>
    (!q || `${a.hostname} ${a.ip}`.toLowerCase().includes(q)) &&
    (state.filter !== 'offline' || !isOnline(a)) &&
    (!state.filter.startsWith('floor:') || a.floor === state.filter.slice(6)));
}

function renderDevices() {
  const floors = [...new Set(state.agents.map(a => a.floor).filter(Boolean))].sort();
  const chips = [['all', `All (${state.agents.length})`], ...floors.map(f => ['floor:' + f, floorLabel(f)]),
    ['offline', `Offline (${state.agents.filter(a => !isOnline(a)).length})`]];
  if (state.agents.length && !chips.some(([key]) => key === state.filter)) state.filter = 'all';
  paint('chips', chips.map(([key, label]) =>
    `<button class="chip ${key === state.filter ? 'on' : ''}" data-filter="${esc(key)}">${esc(label)}</button>`).join(''));

  $('list').classList.toggle('pad', state.mode);
  paint('list', visible().map(a => {
    const sel = state.sel.has(a.id);
    const avatar = state.mode
      ? `<span class="ck">${sel ? svg('check', 15, 3.4) : ''}</span>`
      : `<span class="avc ${isOnline(a) ? 'online' : ''}">${svg('monitor', 20)}</span>`;
    const detail = [a.ip, a.floor && floorLabel(a.floor)].filter(Boolean).join(' · ');
    return `<div class="card ${sel ? 'sel' : ''}">
      <button class="av" aria-label="${sel ? 'Deselect' : 'Select'} ${esc(a.hostname)}" data-pick="${esc(a.id)}">${avatar}</button>
      <button class="pc" data-pc="${esc(a.id)}" aria-label="${esc(a.hostname)}, ${isOnline(a) ? 'online' : 'offline'}">
        <span class="pc-text"><span class="host">${esc(a.hostname)}</span><span class="addr">${esc(detail)}</span></span>
        <span class="net">${NET_TAG[a.current_network_mode] || '—'}</span>
      </button>
    </div>`;
  }).join('') || '<p class="empty">No PCs match this filter.</p>');
}

// Checkbox/avatar swap animates only when the mode changes, not on every poll.
function setMode(on, ids = []) {
  state.mode = on;
  state.menu = false;
  state.sel = new Set(ids);
  $('list').classList.add('switched');
  setTimeout(() => $('list').classList.remove('switched'), 250);
  render();
}

function toggle(id) {
  if (!state.sel.delete(id)) state.sel.add(id);
  render();
}

function pick(id) {
  if (state.mode) toggle(id);
  else setMode(true, [id]);
}

let pressTimer, longPressed = false;
function pressStart(event) {
  clearTimeout(pressTimer);
  longPressed = false;
  const el = event.target.closest('[data-pc]');
  if (!el) return;
  pressTimer = setTimeout(() => {
    longPressed = true;
    navigator.vibrate?.(12);
    pick(el.dataset.pc);
  }, LONG_PRESS_MS);
}
const pressEnd = () => clearTimeout(pressTimer);

// ── Deploy tab ─────────────────────────────────────────────────────────────

// Never show job.args: for Deep Freeze jobs it holds the password.
function jobName(job) {
  if (job.type === 'deepfreeze') return { freeze: 'Freeze', thaw: 'Thaw' }[job.payload] || 'Deep Freeze status';
  if (job.type === 'wake') return 'Wake on LAN';
  if (job.payload === SHUTDOWN) return 'Shut down';
  if (job.payload === 'Restart-Computer -Force') return 'Restart';
  return job.payload || job.type;
}

function jobExt(job) {
  if (job.type === 'file_deploy') return (job.payload.split('.').pop() || 'FILE').toUpperCase().slice(0, 4);
  return { deepfreeze: 'DF', winget: 'WG', agent_update: 'EXE' }[job.type] || 'CMD';
}

function jobState(job) {
  const s = job.summary || {};
  const n = (...keys) => keys.reduce((sum, k) => sum + (s[k] || 0), 0);
  const total = Object.values(s).reduce((a, b) => a + b, 0);
  const ok = n('success', 'ok', 'done'), failed = n('error', 'failed', 'expired');
  const waiting = n('offline'), running = n('pending', 'running', 'dispatched'), cancelled = n('cancelled');
  const kind = running ? 'run' : failed ? 'fail' : waiting || cancelled ? 'warn' : 'ok';
  const label = running ? 'RUNNING' : failed ? failed + ' FAILED' : waiting ? waiting + ' PENDING' : cancelled ? 'CANCELLED' : 'DONE';
  const pct = total ? Math.round((ok + failed) / total * 100) : 0;
  const line = running && !ok && !failed ? `Sending to ${plural(total)}…`
    : `${ok} of ${total} succeeded` + (failed ? ` · ${failed} failed` : '') + (waiting ? ` · ${waiting} offline, will retry` : '');
  return { kind, label, total, line, pct: running ? Math.max(pct, 8) : pct, running, issue: !running && (failed || waiting) };
}

function renderDeployTab() {
  const since = Date.now() - WEEK_MS;
  const jobs = state.jobs.filter(j => (toDate(j.created_at) || 0) >= since).map(job => ({ job, ...jobState(job) }));
  const count = fn => jobs.filter(fn).length;
  const stat = (n, label) => `<div><b>${n}</b>${label}</div>`;

  paint('deploy', `
    <div class="page-head"><h2 class="page-title">Deployments</h2>
      <button class="new" data-action="new">${svg('plus', 16, 2.6)}New</button></div>
    <div class="stats">${stat(count(j => j.running), 'Running')}${stat(count(j => j.kind === 'ok'), 'Completed')}${stat(count(j => j.issue), 'Need attention')}</div>
    <div class="sh"><span>RECENT</span><span class="shr">Last 7 days</span></div>
    ${jobs.map(j => `<button class="job" data-job="${esc(j.job.id)}">
      <span class="job-top">
        <span class="ti ext">${esc(jobExt(j.job))}</span>
        <span class="tx"><span class="tl">${esc(jobName(j.job))}</span><span class="ts">${plural(j.total)} · ${esc(when(j.job.created_at, true))}</span></span>
        <span class="pill" style="background:var(--st-${j.kind}-bg);color:var(--st-${j.kind})">${j.label}</span>
      </span>
      <span class="track"><i style="width:${j.pct}%;background:var(--st-${j.kind}-bar)"></i></span>
      <span class="job-line">${esc(j.line)}</span>
    </button>`).join('') || '<p class="empty">No deployments in the last 7 days.</p>'}`);
}

// ── Logs tab ───────────────────────────────────────────────────────────────

const ALERT_TITLE = {
  offline: 'Agent offline', recovery: 'Back online', cpu_high: 'High CPU', ram_high: 'High RAM',
  blacklisted_app: 'Blocked app', peripheral_removed: 'Peripheral removed', deploy_failed: 'Deploy failed',
};

// One audit row as {kind, title, extra}. Audit targets are agent IDs.
function describe(x) {
  const action = x.action, detail = x.detail || '';
  const field = name => detail.match(new RegExp(name + '=([^ ]+)'))?.[1];
  if (action === 'set_network_mode') return { kind: 'net', title: 'Network → ' + (NET_NAME[detail] || detail) };
  if (action === 'deepfreeze_freeze') return { kind: 'freeze', title: 'Freeze' };
  if (action === 'deepfreeze_thaw') return { kind: 'thaw', title: 'Thaw' };
  if (action === 'deepfreeze_status') return { kind: 'freeze', title: 'Deep Freeze status' };
  if (action === 'auto_shutdown_run') return { kind: 'power', title: 'Auto shut down' };
  if (/^(restart|shutdown)_pc$/.test(action)) return { kind: 'power', title: action === 'restart_pc' ? 'Restart' : 'Shut down' };
  if (action === 'command') {
    const title = { wake: 'Wake on LAN', shutdown: 'Shut down', restart: 'Restart' }[field('action')];
    return { kind: title ? 'power' : 'remote', title: title || 'Command' };
  }
  if (action === 'deploy') {
    const type = field('type');
    const payload = detail.match(/payload=(.*) priority=/s)?.[1] || '';
    if (payload === SHUTDOWN) return { kind: 'power', title: 'Shut down' };
    if (payload === 'Restart-Computer -Force') return { kind: 'power', title: 'Restart' };
    if (type === 'deepfreeze') return { kind: payload === 'thaw' ? 'thaw' : 'freeze', title: jobName({ type, payload }) };
    return { kind: 'remote', title: type === 'file_deploy' ? 'Deploy file' : 'Run command', extra: payload };
  }
  const remote = { kill_process: 'Kill process', uninstall_software: 'Uninstall software', upload: 'Upload file', cancel_deploy: 'Cancel deploy' }[action];
  if (remote) return { kind: 'remote', title: remote, extra: action === 'upload' ? x.target : '' };
  return { kind: 'sys', title: action.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) };
}

async function loadLogs() {
  const [audit, alerts] = await Promise.all([api('GET', '/audit?limit=200'), api('GET', '/alerts?limit=100')]);
  state.logs = [
    ...(audit || []).filter(x => x.action !== 'login' && x.action !== 'logout').map(x => ({ at: x.ts, target: x.target, ...describe(x) })),
    ...(alerts || []).map(x => ({ at: x.sent_at, target: x.agent_id, kind: 'sys', title: ALERT_TITLE[x.type] || x.type, extra: x.message })),
  ].sort((a, b) => (toDate(b.at) || 0) - (toDate(a.at) || 0));
}

// Turns an audit target (one or more agent IDs) into readable text.
function targetText(target) {
  const ids = String(target || '').split(',').filter(Boolean);
  if (ids.length > 2) return plural(ids.length);
  return ids.map(id => byId(id)?.hostname || (id === '*' ? 'All PCs' : '')).filter(Boolean).join(', ');
}

function renderLogs() {
  paint('log-chips', LOG_CHIPS.map(([key, label]) =>
    `<button class="chip ${key === state.logFilter ? 'on' : ''}" data-log="${key}">${label}</button>`).join(''));
  const rows = state.logs.filter(x => state.logFilter === 'all' || x.kind === state.logFilter ||
    (state.logFilter === 'freeze' && x.kind === 'thaw')).slice(0, 80);
  paint('log-rows', rows.map(x => `<div class="lr">
      <span class="ti" style="background:var(--k-${x.kind}-bg);color:var(--k-${x.kind})">${svg(x.kind, 17, 2.2)}</span>
      <span class="tx"><span class="tl">${esc(x.title)}</span><span class="ts">${esc([x.extra, targetText(x.target)].filter(Boolean).join(' · '))}</span></span>
      <span class="when">${esc(when(x.at))}</span>
    </div>`).join('') || '<div class="empty">No activity in this category.</div>');
}

// ── Sheets ─────────────────────────────────────────────────────────────────

function openSheet(sheet) {
  state.sheet = sheet;
  state.dropOpen = false;
  state.menu = false;
  renderChrome();
  renderSheet();
  document.querySelector('.sheet').scrollTop = 0;
}

function closeSheet() {
  state.sheet = null;
  renderSheet();
}

// Fields whose change is worth redrawing an open sheet for.
function sheetSnapshot() {
  return (state.sheet?.target || []).map(id => {
    const a = byId(id);
    return a ? [a.status, a.desired_network_mode, a.current_network_mode].join() : '';
  }).join(';');
}

const closeButton = () => `<button class="ib round" aria-label="Close" data-action="close">${svg('close', 18, 2.4)}</button>`;
const bulkHead = (title, sub) =>
  `<div class="bulk-head"><div><h2>${esc(title)}</h2><p>${esc(sub)}</p></div>${closeButton()}</div>`;
const segs = (attr, options, on, off) => `<div class="segs">${options.map(([value, label]) =>
  `<button class="seg ${value === on ? 'on' : ''}" data-${attr}="${value}" ${disabled(off)}>${label}</button>`).join('')}</div>`;

const netOf = a => a?.desired_network_mode || a?.current_network_mode || 'both';

function detailHTML(sheet) {
  const a = byId(sheet.id);
  if (!a) return bulkHead('PC removed', '');
  const online = isOnline(a);
  const net = netOf(a);
  const netHint = a.current_network_mode && a.current_network_mode !== net
    ? 'Now: ' + NET_NAME[a.current_network_mode] : NET_HINT[net];
  const tile = (action, cls, icon, kind, label, sub, off) =>
    `<button class="tile ${cls}" data-action="${action}" ${disabled(off || state.busy)}>
      <span class="ti" style="background:var(--k-${kind}-bg);color:var(--k-${kind})">${svg(icon, 18, 2.2)}</span>
      <span class="tx"><span class="tl">${label}</span><span class="ts">${sub}</span></span></button>`;
  const out = sheet.out;

  return `<div class="stack">
    <div class="d-head">
      <span class="d-icon">${svg('monitor', 22)}<i style="background:${online ? '#10B981' : 'var(--dot-off)'}"></i></span>
      <div class="d-title"><h2>${esc(a.hostname)}</h2>
        <div class="d-sub">${esc([online ? 'Online' : 'Offline', a.floor && floorLabel(a.floor), online ? 'Just now' : lastSeen(a.last_seen)].filter(Boolean).join(' · '))}</div>
        <div class="d-mac mono">${esc([a.ip, (a.mac_address || '').replace(/-/g, ':')].filter(Boolean).join(' · '))}</div></div>
      ${closeButton()}
    </div>

    <section class="col">
      <div class="sh"><span>POWER</span><span class="shr">${online ? 'Online now' : 'Powered off'}</span></div>
      <div class="two">
        ${tile('wake', online ? 'cur' : '', 'wake', 'wake', 'Wake on LAN', online ? 'Running' : 'Send magic packet', online)}
        ${tile('shutdown', online ? '' : 'cur', 'power', 'power', 'Shut Down', online ? 'Ends session' : 'Off', !online)}
      </div>
    </section>

    <section class="col">
      <div class="sh"><span>DEEP FREEZE</span><span class="shr">PC will restart</span></div>
      <div class="two">
        ${tile('freeze', online ? '' : 'off', 'freeze', 'freeze', 'Freeze', 'Restore on reboot', !online)}
        ${tile('thaw', online ? '' : 'off', 'thaw', 'thaw', 'Thaw', 'Allow changes', !online)}
      </div>
    </section>

    <section class="col">
      <div class="sh"><span>NETWORK MODE</span><span class="shr">${netHint}</span></div>
      ${segs('mode', Object.entries(NET), net, state.busy)}
    </section>

    <section class="col g10">
      <div class="sh"><span>REMOTE EXECUTION</span><span class="shr">Runs as SYSTEM</span></div>
      ${online ? `
        <div class="chips snips">${SNIPPETS.map(([, label], i) => `<button class="snip" data-snip="${i}">${label}</button>`).join('')}</div>
        <div class="term">
          <label class="mono">PS&gt;<span class="sr">PowerShell command</span>
            <textarea id="d-cmd" rows="2" spellcheck="false" autocapitalize="none">${esc(state.dCmd)}</textarea></label>
          ${out ? `<div class="out mono">${esc(out.text)}</div><div class="meta mono ${out.bad ? 'bad' : ''}">${esc(out.meta)}</div>` : ''}
        </div>
        <button class="btn run" data-action="run-one" ${disabled(!state.dCmd.trim() || state.busy)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l12-7.5z"/></svg>Run on ${esc(a.hostname)}</button>`
      : `<div class="offline-box"><span>This PC is offline. Wake it to run commands.</span>
          <button data-action="wake">Wake</button></div>`}
    </section>
  </div>`;
}

function bulkHTML(sheet) {
  const ids = sheet.target;
  const online = onlineOnly(ids).length;
  const counts = `<div class="note">${online} online · ${ids.length - online} offline in selection</div>`;
  const big = (action, color, icon, label) =>
    `<button class="btn big" data-action="${action}" style="background:${color};color:#fff" ${disabled(state.busy)}>${svg(icon, 20, 2.2)}${label}</button>`;
  const head = bulkHead(SHEET_TITLE[sheet.type], `${plural(ids.length)} · ${who(ids)}`);

  if (sheet.type === 'power') {
    return head + `<div class="col g10">${counts}${big('wake', '#15803D', 'wake', 'Wake on LAN')}${big('shutdown', '#DC2626', 'power', 'Shut Down')}</div>`;
  }
  if (sheet.type === 'freeze') {
    return head + `<div class="col g10">${counts}${big('freeze', '#0E7490', 'freeze', 'Freeze — restore on reboot')}${
      big('thaw', '#C2410C', 'thaw', 'Thaw — keep changes')}</div>`;
  }
  if (sheet.type === 'net') {
    return head + `<div class="col g14">${segs('pick-mode', Object.entries(NET), sheet.mode)}
      <p class="note">${NET_HELP[sheet.mode]}</p>
      <button class="btn blue" data-action="apply-net" ${disabled(state.busy)}>Apply to ${plural(ids.length)}</button></div>`;
  }
  const body = state.tab === 'run'
    ? `<label class="field">POWERSHELL / CMD<textarea id="cmd" rows="4" spellcheck="false" autocapitalize="none">${esc(state.cmd)}</textarea></label>
       <button class="btn violet" data-action="run" ${disabled(!state.cmd.trim() || state.busy)}>Run on ${plural(ids.length)}</button>`
    : `${filePickerHTML()}
       <label class="field">SILENT INSTALL ARGUMENTS<input id="args" value="${esc(state.args)}" spellcheck="false" autocapitalize="none"></label>
       <button class="btn violet" data-action="deploy-file" ${disabled(!pickedFile() || state.busy)}>${
        !state.busy ? 'Deploy to ' + plural(ids.length) : state.fileSrc === 'new' ? 'Uploading…' : 'Sending…'}</button>`;
  return head + `<div class="col g14">${segs('tab', [['run', 'Run Command'], ['file', 'Deploy File']], state.tab)}${body}</div>`;
}

const pickedFile = () => state.fileSrc === 'new' ? state.file : state.prevFile;
const fileSize = bytes => bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
const extOf = name => name.split('.').pop().toLowerCase();

// Not in the mockup: upload a new installer or pick one already on the server.
function filePickerHTML() {
  const isNew = state.fileSrc === 'new';
  const tab = (src, icon, label) =>
    `<button class="src ${state.fileSrc === src ? 'on' : ''}" data-src="${src}" aria-pressed="${state.fileSrc === src}">${svg(icon, 14)}${label}</button>`;
  const file = state.file;

  const panel = isNew
    ? `<div class="pick">
         <label class="pick-btn">${svg('clip', 14)}Choose File<input id="file" type="file" accept=".msi,.exe,.ps1,.bat"></label>
         <span class="pick-name ${file ? 'set' : ''}">${file ? esc(`${file.name} (${fileSize(file.size)})`) : 'No file chosen'}</span>
         ${file ? `<button class="pick-clear" data-action="clear-file" aria-label="Remove file">${svg('close', 16)}</button>` : ''}
         ${svg('upload', 16)}
       </div>`
    : `<div class="dd">
         <button class="pick dd-btn" data-action="toggle-files" aria-expanded="${state.dropOpen}">
           ${svg('file', 16)}
           <span class="pick-name ${state.prevFile ? 'set' : ''}">${state.prevFile
             ? esc(`${state.prevFile.name} (${fileSize(state.prevFile.size)})`) : 'Select a previously uploaded file...'}</span>
           ${svg('chevron', 16)}
         </button>
         ${state.dropOpen ? fileListHTML() : ''}
       </div>`;

  return `<div class="col">
    <div class="src-head"><span>INSTALLER FILE</span>
      <div class="src-tabs">${tab('new', 'upload', 'Upload New')}${tab('prev', 'folder', 'Previously Added')}</div></div>
    ${panel}
    <p class="src-help">.msi · .exe · .ps1 · .bat (max. 500MB)${isNew
      ? ' • Or <button data-src="prev">Previously Added</button> to select from your library' : ''}</p>
  </div>`;
}

function fileListHTML() {
  const message = text => `<li class="dd-msg">${esc(text)}</li>`;
  const recent = f => Date.now() - new Date(f.modified) < RECENT_MS;
  const items = state.uploadsError ? message('Could not load files: ' + state.uploadsError)
    : !state.uploads ? message('Loading…')
    : !state.uploads.length ? message('No uploaded files yet')
    : state.uploads.map(f => `<li><button class="dd-item" data-prev="${esc(f.name)}">
        <span class="ext ext-${esc(extOf(f.name))}">${esc(extOf(f.name).toUpperCase())}</span>
        <span class="tx"><span class="tl">${esc(f.name)}</span><span class="ts">${esc(fileSize(f.size) + ' · ' + when(f.modified, true))}</span></span>
        ${recent(f) ? '<span class="recent">Recent</span>' : ''}</button></li>`).join('');
  return `<div class="dd-menu"><ul>${items}</ul>
    <div class="dd-foot">${svg('folder', 14)}<span>Reading from <code>/uploads</code></span></div></div>`;
}

// The list is read again each time it opens, so a file uploaded elsewhere shows up.
async function loadUploads() {
  state.uploadsError = '';
  try {
    state.uploads = await api('GET', '/uploads');
    if (state.prevFile) state.prevFile = state.uploads.find(f => f.name === state.prevFile.name) || null;
  } catch (e) {
    state.uploadsError = e.message;
  }
  // Not while typing: redrawing would drop the keyboard.
  if (state.sheet && !/TEXTAREA|INPUT/.test(document.activeElement?.tagName)) renderSheet();
}

function toggleFiles() {
  state.dropOpen = !state.dropOpen;
  renderSheet();
  if (state.dropOpen) loadUploads();
}

// Removes only the menu: a full redraw would drop focus from the field just tapped.
function closeFiles() {
  state.dropOpen = false;
  document.querySelector('.dd-menu')?.remove();
  document.querySelector('.dd-btn')?.setAttribute('aria-expanded', 'false');
}

// Per-PC results of one job. Not in the mockup, but without it a failed
// command cannot be read from the phone.
function jobHTML(sheet) {
  if (!sheet.job) return bulkHead(sheet.error ? 'Could not load' : 'Loading…', sheet.error || '');
  const kind = s => ['success', 'ok'].includes(s) ? 'ok' : ['error', 'failed', 'expired'].includes(s) ? 'fail' : isOpen(s) ? 'run' : 'warn';
  const rows = sheet.results.map(r => `<div class="lr">
      <span class="tx"><span class="tl">${esc(hostOf(r.agent_id))}</span><span class="ts">${esc([
        r.exit_code != null && 'Exit ' + r.exit_code,
        r.duration_ms != null && (r.duration_ms / 1000).toFixed(1) + ' s',
      ].filter(Boolean).join(' · '))}</span></span>
      <span class="pill" style="background:var(--st-${kind(r.status)}-bg);color:var(--st-${kind(r.status)})">${esc(r.status.toUpperCase())}</span>
    </div>${r.output ? `<div class="term"><div class="out mono">${esc(r.output)}</div></div>` : ''}`).join('');
  const open = sheet.results.some(r => isOpen(r.status));
  return bulkHead(jobName(sheet.job), `${plural(sheet.results.length)} · ${when(sheet.job.created_at, true)}`) +
    `<div class="col">${rows}${open ? '<button class="btn plain" data-action="cancel-job">Cancel job</button>' : ''}</div>`;
}

function renderSheet() {
  const sheet = state.sheet;
  $('layer').hidden = !sheet;
  if (!sheet) { $('sheet').innerHTML = ''; return; }
  $('sheet').innerHTML = sheet.type === 'detail' ? detailHTML(sheet) : sheet.type === 'job' ? jobHTML(sheet) : bulkHTML(sheet);
}

async function openJob(id) {
  const sheet = { type: 'job', id, target: [] };
  openSheet(sheet);
  try {
    const { job, results } = await api('GET', '/deploy/' + encodeURIComponent(id));
    Object.assign(sheet, { job, results: results || [] });
  } catch (e) {
    sheet.error = e.message;
  }
  if (state.sheet === sheet) renderSheet();
}

// ── Confirm dialog ─────────────────────────────────────────────────────────

function ask(title, body, button, color, run) {
  state.confirm = { title, body, button, color, run };
  renderConfirm();
}

function renderConfirm() {
  const c = state.confirm;
  $('confirm').innerHTML = c ? `<div class="dialog-wrap"><div class="dialog" role="alertdialog" aria-modal="true">
      <h2>${esc(c.title)}</h2><p>${esc(c.body)}</p>
      <button class="btn" data-action="confirm-ok" style="background:${c.color};color:#fff">${esc(c.button)}</button>
      <button class="btn plain" data-action="confirm-cancel">Cancel</button>
    </div></div>` : '';
}

// ── Actions ────────────────────────────────────────────────────────────────

// One request at a time; bulk sheets close on success, the PC drawer stays open.
async function perform(work) {
  if (state.busy) return;
  const sheet = state.sheet;
  state.busy = true;
  renderSheet();
  renderChrome();
  try {
    await work();
    if (state.sheet === sheet && sheet?.type !== 'detail') state.sheet = null;
  } catch (e) {
    toast(e.message, true);
  } finally {
    state.busy = false;
    renderSheet();
    renderChrome();
    refresh();
  }
}

function report(success, { errors }) {
  if (errors.length) toast(`${errors.length} failed. ${errors[0]}`, true);
  else toast(success);
}

function wake(ids) {
  const targets = ids.filter(id => !isOnline(byId(id)));
  if (!targets.length) return toast('Already online', true);
  perform(async () => report(`Magic packet sent to ${plural(targets.length)}`,
    await each(targets, id => api('POST', '/v1/commands', { target: id, action: 'wake' }))));
}

function shutdown(ids) {
  const targets = onlineOnly(ids);
  if (!targets.length) return toast('No online PC selected', true);
  const one = targets.length === 1;
  ask(`Shut down ${one ? hostOf(targets[0]) : targets.length + ' selected PCs'}?`,
    `Patron sessions on ${one ? 'this PC' : 'these PCs'} will end and unsaved work will be lost. You can bring them back with Wake on LAN.`,
    `Shut down ${plural(targets.length)}`, '#DC2626',
    () => perform(async () => {
      await deploy('exec', SHUTDOWN, targets, { expire_at: expireSoon() });
      toast(`Shutdown sent to ${plural(targets.length)}`);
    }));
}

function deepFreeze(action, ids) {
  const targets = onlineOnly(ids);
  if (!targets.length) return toast('No online PC selected', true);
  const one = targets.length === 1;
  const name = one ? hostOf(targets[0]) : targets.length + ' selected PCs';
  const these = one ? 'this PC' : 'these PCs';
  const freeze = action === 'freeze';
  ask(`${freeze ? 'Freeze' : 'Thaw'} ${name}?`,
    (freeze ? `Deep Freeze will restore ${these} on every reboot.`
      : `Deep Freeze will stop restoring ${these} on reboot. Every change patrons make will stay until you freeze again.`) +
      ` ${one ? 'The PC restarts' : 'The PCs restart'} now.`,
    `${freeze ? 'Freeze' : 'Thaw'} ${plural(targets.length)}`, freeze ? '#0E7490' : '#C2410C',
    () => perform(async () => report(`${freeze ? 'Freezing' : 'Thawing'} ${plural(targets.length)}`,
      await each(targets, id => api('POST', `/agents/${encodeURIComponent(id)}/deepfreeze`, { action })))));
}

// Offline PCs keep the setting and apply it when they reconnect.
function setNetwork(mode, ids) {
  const one = ids.length === 1;
  ask(`Switch ${one ? hostOf(ids[0]) : ids.length + ' selected PCs'} to ${NET_NAME[mode]}?`,
    `${NET_HELP[mode]} A PC without that connection drops off the network.`,
    `Apply to ${plural(ids.length)}`, '#2563EB',
    () => perform(async () => {
      const res = await each(ids, async id => {
        const r = await api('POST', `/agents/${encodeURIComponent(id)}/network-mode`, { mode });
        const a = byId(id);
        if (a) a.desired_network_mode = mode;
        if (!r.applied_live) return 'saved';
        if (r.result.status !== 'ok') throw new Error(r.result.output || r.result.status);
        if (a) a.current_network_mode = r.result.network_mode;
        return 'applied';
      });
      const saved = res.done.filter(x => x === 'saved').length;
      report(saved ? `Saved. ${plural(saved)} will switch to ${NET_NAME[mode]} on reconnect`
        : `${NET_NAME[mode]} applied to ${plural(res.done.length)}`, res);
    }));
}

function runBulk(ids) {
  const command = state.cmd.trim();
  if (!command) return;
  perform(async () => {
    await deploy('exec', command, ids);
    toast(`Command queued on ${plural(ids.length)}`);
  });
}

function deployFile(ids) {
  const file = pickedFile(), isNew = state.fileSrc === 'new';
  if (!file) return;
  state.dropOpen = false;
  perform(async () => {
    let filename = file.name;
    if (isNew) {
      const form = new FormData();
      form.append('file', file);
      ({ filename } = await api('POST', '/upload', form));
    }
    await deploy('file_deploy', filename, ids, { args: state.args.trim() });
    if (isNew) state.file = null;
    else state.prevFile = null;
    toast(`Deploying ${filename} to ${plural(ids.length)}`);
  });
}

// Command from the PC drawer: the output is shown under the prompt.
async function runOne() {
  const sheet = state.sheet, command = state.dCmd.trim(), host = hostOf(sheet.id);
  if (!command || state.busy) return;
  // A newer run on the same drawer takes over the output box.
  const run = sheet.run = (sheet.run || 0) + 1;
  const current = () => state.sheet === sheet && sheet.run === run;
  const show = (text, meta, bad) => {
    sheet.out = { text, meta, bad };
    if (state.sheet === sheet) renderSheet();
  };

  state.busy = true;
  show('Sending…', host);
  let job;
  try {
    job = await deploy('exec', command, [sheet.id], { expire_at: expireSoon() });
  } catch (e) {
    show(e.message, 'Failed · ' + host, true);
    return;
  } finally {
    state.busy = false;
  }

  try {
    for (let i = 0; i < JOB_POLL_TRIES && current(); i++) {
      const { results } = await api('GET', '/deploy/' + encodeURIComponent(job.id));
      const r = (results || [])[0];
      if (!current()) return;
      if (r && !isOpen(r.status)) {
        const took = r.duration_ms != null ? ` · ${(r.duration_ms / 1000).toFixed(1)} s` : '';
        const exit = r.exit_code != null ? 'Exit ' + r.exit_code : r.status;
        return show(r.output || '(no output)', `${exit}${took} · ${host}`, !['success', 'ok'].includes(r.status));
      }
      show(r?.status === 'running' ? 'Running…' : 'Queued…', host);
      await new Promise(resolve => setTimeout(resolve, JOB_POLL_MS));
    }
    if (current()) show('Still running. Check the Deploy tab.', host);
  } catch (e) {
    if (current()) show('Status could not be read: ' + e.message, host, true);
  }
}

function cancelJob() {
  const id = state.sheet.id;
  ask('Cancel this job?', 'PCs that have not run it yet will skip it.', 'Cancel job', '#DC2626',
    () => perform(async () => {
      await api('DELETE', '/deploy/' + encodeURIComponent(id));
      toast('Job cancelled');
    }));
}

const ACTIONS = {
  select: () => setMode(true),
  exit: () => setMode(false),
  desktop: () => { location.href = '/'; },
  'select-all': () => {
    const shown = visible().map(a => a.id);
    const all = shown.length > 0 && shown.every(id => state.sel.has(id));
    state.sel = new Set(all ? [] : [...state.sel, ...shown]);
    render();
  },
  menu: () => { state.menu = !state.menu; renderChrome(); },
  new: () => {
    state.nav = 'devices';
    state.filter = 'all';
    setMode(true);
    toast('Select target PCs, then tap Deploy');
  },
  close: closeSheet,
  wake: () => wake(state.sheet.target),
  shutdown: () => shutdown(state.sheet.target),
  freeze: () => deepFreeze('freeze', state.sheet.target),
  thaw: () => deepFreeze('thaw', state.sheet.target),
  'apply-net': () => setNetwork(state.sheet.mode, state.sheet.target),
  run: () => runBulk(state.sheet.target),
  'run-one': runOne,
  'deploy-file': () => deployFile(state.sheet.target),
  'clear-file': () => { state.file = null; renderSheet(); },
  'toggle-files': toggleFiles,
  'cancel-job': cancelJob,
  'confirm-cancel': () => { state.confirm = null; renderConfirm(); },
  'confirm-ok': () => {
    const { run } = state.confirm;
    state.confirm = null;
    renderConfirm();
    run();
  },
};

// ── Events ─────────────────────────────────────────────────────────────────

document.addEventListener('click', event => {
  const el = event.target.closest('button');
  if (!el || el.disabled || !el.closest('#app')) return;
  const d = el.dataset;

  if (d.action) ACTIONS[d.action]();
  else if (d.nav) { state.nav = d.nav; render(); refresh(); }
  else if (d.filter) { state.filter = d.filter; render(); }
  else if (d.log) { state.logFilter = d.log; renderLogs(); }
  else if (d.pick) pick(d.pick);
  else if (d.pc) {
    // The click that ends a long press must not also act on the PC.
    if (longPressed) longPressed = false;
    else if (state.mode) toggle(d.pc);
    else openSheet({ type: 'detail', id: d.pc, target: [d.pc] });
  }
  else if (d.open) openSheet({ type: d.open, target: [...state.sel], mode: 'ethernet' });
  else if (d.job) openJob(d.job);
  else if (d.mode) { if (d.mode !== netOf(byId(state.sheet.id))) setNetwork(d.mode, state.sheet.target); }
  else if (d.pickMode) { state.sheet.mode = d.pickMode; renderSheet(); }
  else if (d.tab) { state.tab = d.tab; renderSheet(); }
  else if (d.src) { state.fileSrc = d.src; state.dropOpen = false; renderSheet(); }
  else if (d.prev) {
    state.prevFile = state.uploads.find(f => f.name === d.prev) || null;
    state.dropOpen = false;
    renderSheet();
  }
  else if (d.snip) { state.dCmd = SNIPPETS[d.snip][0]; state.sheet.out = null; renderSheet(); }
});

// A tap outside the file list closes it. closest() still works if the handler
// above already redrew the sheet, because the old subtree keeps its parents.
document.addEventListener('click', event => {
  if (state.dropOpen && !event.target.closest('.dd')) closeFiles();
});

// Typing updates state and the button only, so the field keeps focus.
document.addEventListener('input', event => {
  const { id, value } = event.target;
  if (id === 'search') render();
  else if (id === 'args') state.args = value;
  else if (id === 'cmd' || id === 'd-cmd') {
    state[id === 'cmd' ? 'cmd' : 'dCmd'] = value;
    const button = document.querySelector(`[data-action="${id === 'cmd' ? 'run' : 'run-one'}"]`);
    if (button) button.disabled = !value.trim() || state.busy;
  }
});
document.addEventListener('change', event => {
  if (event.target.id !== 'file') return;
  state.file = event.target.files[0] || null;
  renderSheet();
});

$('list').addEventListener('pointerdown', pressStart);
for (const name of ['pointerup', 'pointercancel', 'pointerleave', 'scroll']) $('list').addEventListener(name, pressEnd);
$('list').addEventListener('contextmenu', event => event.preventDefault());
$('login').addEventListener('submit', login);
document.addEventListener('visibilitychange', () => { if (state.timer) refresh(); });
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = svg(el.dataset.icon, 18); });

if (localStorage.getItem('auth_token')) start();
else showLogin();
