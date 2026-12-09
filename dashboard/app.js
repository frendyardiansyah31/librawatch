'use strict';

// ── State ──────────────────────────────────────────────────────────────────
let allAgents     = [];
let selectedAgents = new Set();
let deployTargets = new Set();
let uploadedFile  = null;
let expandedRows  = new Set();
let allProcs      = new Set(); // detail panels showing more than the top 6
let deployPollers = {};
let refreshTimer  = null;
let meshBaseURL   = '';
let allCategories = [];
let appFilterStatus = 'pending_review';
let allSoftware = [];
let softwareSearch = '';
let softwareFilterInstallType = '';
let softwareFilterUpdateStatus = '';
let softwareFilterPlatform = '';
let swUninstallIdentityKey = '';
let swUninstallTargets = [];

// ── Auth ───────────────────────────────────────────────────────────────────
function getToken() { return localStorage.getItem('auth_token') || ''; }
function setToken(t) { localStorage.setItem('auth_token', t); }
function clearToken() { localStorage.removeItem('auth_token'); }

function showLogin() {
  const el = document.getElementById('login-overlay');
  if (el) { el.style.display = 'flex'; }
  const btn = document.getElementById('btn-logout');
  if (btn) btn.style.display = 'none';
}
function hideLogin() {
  const el = document.getElementById('login-overlay');
  if (el) { el.style.display = 'none'; }
  const btn = document.getElementById('btn-logout');
  if (btn) btn.style.display = '';
}

async function doLogout() {
  try { await api('POST', '/logout'); } catch (_) { /* ignore */ }
  clearToken();
  showLogin();
}

async function doLogin() {
  const user  = document.getElementById('login-user').value.trim();
  const pass  = document.getElementById('login-pass').value;
  const errEl = document.getElementById('login-error');
  errEl.textContent = '';
  const btn = document.getElementById('login-btn');
  btn.disabled = true;
  try {
    const r = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      errEl.textContent = data.error || 'Login gagal';
      return;
    }
    setToken(data.token);
    hideLogin();
    await loadAgents();
    refreshTimer = setInterval(loadAgents, 10000);
  } catch (e) {
    errEl.textContent = 'Koneksi gagal: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

// ── API ────────────────────────────────────────────────────────────────────
async function api(method, path, body) {
  const token = getToken();
  const opts = { method, headers: {} };
  if (token) opts.headers['Authorization'] = 'Bearer ' + token;
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch('/api' + path, opts);
  if (r.status === 401) {
    clearToken();
    clearInterval(refreshTimer);
    refreshTimer = null;
    Object.values(deployPollers).forEach(clearInterval);
    deployPollers = {};
    showLogin();
    throw new Error('Session berakhir, silakan login kembali');
  }
  const data = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

// ── Helpers ────────────────────────────────────────────────────────────────
function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function timeSince(str) {
  if (!str) return '—';
  const d = new Date(str);
  if (isNaN(d)) return str;
  const s = Math.floor((Date.now() - d) / 1000);
  if (s <  5)   return 'baru saja';
  if (s < 60)   return s + ' dtk lalu';
  if (s < 3600) return Math.floor(s / 60) + ' mnt lalu';
  if (s < 86400) return Math.floor(s / 3600) + ' jam lalu';
  return Math.floor(s / 86400) + ' hari lalu';
}

// 09/12/2026 12:52:30 — date and clock down to the second, Jakarta time.
function fmtDateTime(str) {
  const d = new Date(str);
  if (!str || isNaN(d)) return '—';
  return d.toLocaleString('en-GB', {
    timeZone: 'Asia/Jakarta', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).replace(',', '');
}

function fmtTime(str) {
  if (!str) return '—';
  const d = new Date(str);
  if (isNaN(d)) return str;
  return d.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  });
}

function barHtml(pct) {
  const p = Math.min(100, Math.max(0, pct || 0));
  const cls = p >= 85 ? 'high' : p >= 60 ? 'mid' : 'low';
  return `<div class="bar-wrap">
    <div class="bar-track"><div class="bar-fill ${cls}" style="width:${p.toFixed(1)}%"></div></div>
    <span class="bar-pct">${p.toFixed(1)}%</span>
  </div>`;
}

function alertLabel(type) {
  return { cpu_high:'CPU Tinggi', ram_high:'RAM Tinggi', offline:'Offline',
           recovery:'Online Kembali', blacklisted_app:'Aplikasi Terlarang',
           peripheral_removed:'Perangkat Terlepas', deploy_failed:'Deploy Gagal',
           auto_shutdown_failed:'Auto Shutdown Gagal',
           after_hours_online:'Nyala di Luar Jam' }[type] || type;
}

function agentName(id) {
  const ag = allAgents.find(a => a.id === id);
  return ag ? ag.hostname : id.slice(0, 8) + '…';
}

// ── Tab Navigation ─────────────────────────────────────────────────────────
function showTab(name) {
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  document.querySelector(`.tab-btn[data-tab="${name}"]`).classList.add('active');

  clearInterval(refreshTimer);
  refreshTimer = null;

  if (name === 'agents') {
    loadAgents();
    refreshTimer = setInterval(loadAgents, 10000);
  } else if (name === 'deploy') {
    if (!allAgents.length) loadAgents().then(renderDeployAgentList);
    else renderDeployAgentList();
    loadDeployHistory();
    refreshTimer = setInterval(loadDeployHistory, 15000);
  } else if (name === 'alerts') {
    loadAlerts();
    refreshTimer = setInterval(loadAlerts, 10000);
  } else if (name === 'logs') {
    loadLogs();
  } else if (name === 'applications') {
    loadApplications();
  } else if (name === 'software') {
    loadSoftware();
  } else if (name === 'events') {
    loadEvents();
    refreshTimer = setInterval(loadEvents, 15000);
  } else if (name === 'floormap') {
    loadFloorMap();
    refreshTimer = setInterval(loadFloorMap, 10000);
  }
}

// ── Sidebar ────────────────────────────────────────────────────────────────
function toggleRail() {
  const open = document.body.classList.toggle('rail-open');
  localStorage.setItem('rail_open', open ? '1' : '0');
}

// ── Agents Tab ─────────────────────────────────────────────────────────────
async function loadAgents() {
  try {
    const [agents, stats] = await Promise.all([
      api('GET', '/agents'),
      api('GET', '/stats'),
    ]);
    allAgents = agents || [];
    const online  = allAgents.filter(a => a.status === 'online').length;
    const offline = allAgents.length - online;
    document.getElementById('stat-online').textContent  = online;
    document.getElementById('stat-offline').textContent = offline;
    document.getElementById('stat-alerts').textContent  = stats.today_alerts ?? '—';
    renderAgents(allAgents);
  } catch (e) {
    console.error('loadAgents:', e);
    const tbody = document.getElementById('agents-tbody');
    if (tbody) tbody.innerHTML = `<tr><td colspan="14" class="empty" style="color:#dc2626">Gagal memuat data: ${esc(e.message)}</td></tr>`;
  }
}

function renderAgents(agents) {
  const tbody = document.getElementById('agents-tbody');
  if (!agents.length) {
    tbody.innerHTML = '<tr><td colspan="14" class="empty">Belum ada agent yang terhubung</td></tr>';
    updateAgentSelectionToolbar();
    return;
  }

  // The 10s refresh rebuilds the table; don't wipe an unsaved exception form.
  if (tbody.querySelector('.exempt-control.dirty')) return;
  if (document.activeElement && document.activeElement.matches('.agents-table .device-group-input')) return;

  // Keep open detail rows across the rebuild so they refresh in place instead
  // of flashing "Memuat…" every time.
  const openDetails = new Map([...tbody.querySelectorAll('.detail-row')].map(tr => [tr.id, tr]));
  tbody.innerHTML = '';

  agents.forEach(ag => {
    const tr = document.createElement('tr');
    tr.className = 'agent-row';
    tr.dataset.id = ag.id;

    const meshLink = (meshBaseURL && ag.mesh_id)
      ? `<a class="btn-sm" href="${esc(meshBaseURL)}" target="_blank" rel="noopener">MeshCentral</a>`
      : `<button class="btn-sm" disabled>MeshCentral</button>`;

    const online = ag.status === 'online';
    const id = esc(ag.id);
    const remote = (meshBaseURL && ag.mesh_id)
      ? `<a class="qa qa-primary" href="${esc(meshBaseURL)}" target="_blank" rel="noopener">Remote</a>`
      : `<button class="qa qa-primary" disabled title="MeshCentral belum diset">Remote</button>`;

    tr.innerHTML = `
      <td class="pc-chevron">${expandedRows.has(ag.id) ? '▾' : '▸'}</td>
      <td onclick="event.stopPropagation()">
        <input type="checkbox" class="agent-select-checkbox" ${selectedAgents.has(ag.id) ? 'checked' : ''}
          onchange="toggleAgentSelected('${id}', this.checked)">
      </td>
      <td><strong>${esc(ag.hostname)}</strong>${exemptBadge(ag)}</td>
      <td><span class="pc-status ${online ? 'online' : 'offline'}">${online ? 'Online' : 'Offline'}</span></td>
      <td class="pc-muted">—</td>
      <td class="pc-mono">${esc(ag.ip || '—')}</td>
      <td>${ag.floor ? `<span class="pc-tag">${esc(ag.floor)}</span>` : '<span class="pc-muted">—</span>'}</td>
      <td onclick="event.stopPropagation()">
        <input type="text" class="device-group-input" value="${esc(ag.device_group || '')}" placeholder="—"
          aria-label="Group" onchange="updateDeviceGroup('${id}', this.value)">
      </td>
      <td class="pc-muted" title="${esc(ag.windows_version || '')}">${esc(shortOS(ag.windows_version))}</td>
      <td>${barHtml(ag.cpu)}</td>
      <td class="pc-mono">${(ag.ram || 0).toFixed(0)}%</td>
      <td class="pc-muted">—</td>
      <td class="pc-muted">${timeSince(ag.last_seen)}</td>
      <td onclick="event.stopPropagation()">
        <div class="qa-row">
          <button class="qa" onclick="quickDeepFreeze('${id}', 'freeze')">Freeze</button>
          <button class="qa" onclick="quickDeepFreeze('${id}', 'thaw')">Thaw</button>
          ${remote}
          <button class="qa qa-more" aria-label="Detail dan aksi lain" onclick="toggleAgentRow('${id}')">⋯</button>
        </div>
      </td>`;

    tr.addEventListener('click', e => {
      if (e.target.tagName === 'BUTTON' || e.target.tagName === 'A') return;
      toggleAgentRow(ag.id);
    });
    tbody.appendChild(tr);

    if (expandedRows.has(ag.id)) {
      const detTr = openDetails.get('detail-' + ag.id) || makeDetailRow(ag.id);
      tbody.appendChild(detTr);
      loadAgentDetail(ag.id, detTr);
    }
  });

  renderFloorOptions(agents);
  applyAgentFilters();
}

function renderFloorOptions(agents) {
  const current = document.getElementById('pc-filter-floor').value;
  const floors = [...new Set(agents.map(a => a.floor).filter(Boolean).concat(current || []))].sort();
  [['pc-filter-floor', 'Floor: All', ''], ['header-floor', 'Library Central - All Floors', 'Library Central - ']]
    .forEach(([elID, all, prefix]) => {
      const select = document.getElementById(elID);
      select.innerHTML = `<option value="">${all}</option>` +
        floors.map(f => `<option value="${esc(f)}">${prefix}${esc(f)}</option>`).join('');
      select.value = current;
    });
}

function pickFloor(floor) {
  document.getElementById('pc-filter-floor').value = floor;
  showTab('agents');
  applyAgentFilters();
}

function searchPCs(text) {
  document.getElementById('pc-search').value = text;
  if (!document.getElementById('tab-agents').classList.contains('active')) showTab('agents');
  applyAgentFilters();
}

document.addEventListener('keydown', e => {
  if (e.ctrlKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    document.getElementById('global-search').focus();
  }
});

// "Microsoft Windows 11 Pro 10.0.26300 Build …" is too long for a table cell.
function shortOS(version) {
  return (version || '—').replace(/^Microsoft /, '').replace('Windows', 'Win').replace(/ \d+\.\d+\.\d+.*$/, '');
}

function toggleColumn(n, show) {
  let style = document.getElementById('col-style-' + n);
  if (show) { if (style) style.remove(); return; }
  if (!style) {
    style = document.head.appendChild(document.createElement('style'));
    style.id = 'col-style-' + n;
  }
  style.textContent = `.agents-table > * > tr:not(.detail-row) > :nth-child(${n}) { display: none; }`;
}

function exportAgentsCSV() {
  const shown = new Set([...document.querySelectorAll('tr.agent-row:not([hidden])')].map(tr => tr.dataset.id));
  // A leading =+-@ would run as a formula when the file is opened in Excel.
  const cell = v => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [['Hostname', 'Status', 'IP', 'MAC', 'Floor', 'Group', 'OS', 'CPU %', 'RAM %', 'Last Seen']]
    .concat(allAgents.filter(a => shown.has(a.id)).map(a =>
      [a.hostname, a.status, a.ip, a.mac_address, a.floor, a.device_group, a.windows_version, a.cpu, a.ram, a.last_seen]));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  link.download = 'computers.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

async function quickDeepFreeze(agentID, action) {
  const ag = allAgents.find(a => a.id === agentID);
  const label = action === 'thaw' ? 'THAW (cair)' : 'FREEZE (beku)';
  if (!ag || !confirm(`Yakin ingin ${label} ${ag.hostname}?\nPC akan restart segera.`)) return;
  try {
    const job = await api('POST', '/deploy', { type: 'deepfreeze', payload: action, args: '', targets: [agentID] });
    startJobPoller(job.id);
    alert('Perintah terkirim. Hasilnya ada di tab Deploy, Riwayat Deploy.');
  } catch (e) {
    alert('Gagal: ' + e.message);
  }
}

// Hides rows rather than rebuilding, so open details and unsaved forms stay.
// Hidden PCs are also unselected: Wake/Shutdown must only hit what is visible.
function applyAgentFilters() {
  const q      = document.getElementById('pc-search').value.trim().toLowerCase();
  const status = document.getElementById('pc-filter-status').value;
  const floor  = document.getElementById('pc-filter-floor').value;
  const freeze = document.getElementById('pc-filter-freeze').value;
  document.getElementById('header-floor').value = floor;
  let shown = 0;

  allAgents.forEach(ag => {
    const row = document.querySelector(`tr.agent-row[data-id="${ag.id}"]`);
    if (!row) return;
    const match =
      (!q || [ag.hostname, ag.ip, ag.mac_address, ag.floor, ag.device_group].join(' ').toLowerCase().includes(q)) &&
      (!status || (ag.status === 'online' ? 'online' : 'offline') === status) &&
      (!floor || ag.floor === floor) &&
      (!freeze || ag.freeze_state === freeze); // not reported yet, so nothing matches
    row.hidden = !match;
    const detail = document.getElementById('detail-' + ag.id);
    if (detail) detail.hidden = !match;
    if (match) { shown++; return; }
    selectedAgents.delete(ag.id);
    row.querySelector('.agent-select-checkbox').checked = false;
  });

  document.getElementById('pc-count').textContent =
    shown === allAgents.length ? `${shown} Endpoints` : `${shown} of ${allAgents.length} Endpoints`;
  updateAgentSelectionToolbar();
}

function selectAllVisibleAgents(checked) {
  document.querySelectorAll('tr.agent-row:not([hidden]) .agent-select-checkbox').forEach(box => {
    box.checked = checked;
    toggleAgentSelected(box.closest('tr').dataset.id, checked);
  });
}

function toggleAgentRow(id) {
  const existing = document.getElementById('detail-' + id);
  const chevron = document.querySelector(`tr.agent-row[data-id="${id}"] .pc-chevron`);
  if (existing) {
    existing.remove();
    expandedRows.delete(id);
    if (chevron) chevron.textContent = '▸';
    return;
  }
  if (chevron) chevron.textContent = '▾';
  expandedRows.add(id);
  const agRow = document.querySelector(`tr.agent-row[data-id="${id}"]`);
  if (!agRow) return;
  const detTr = makeDetailRow(id);
  agRow.insertAdjacentElement('afterend', detTr);
  loadAgentDetail(id, detTr);
}

function makeDetailRow(id) {
  const tr = document.createElement('tr');
  tr.className = 'detail-row';
  tr.id = 'detail-' + id;
  tr.innerHTML = `<td colspan="14"><div class="detail-content"><p class="no-data">Memuat…</p></div></td>`;
  return tr;
}

// ── Wake toolbar (PC/Agents tab) ─────────────────────────────────────────────
function toggleAgentSelected(id, checked) {
  if (checked) selectedAgents.add(id);
  else         selectedAgents.delete(id);
  updateAgentSelectionToolbar();
}

function updateAgentSelectionToolbar() {
  const countEl    = document.getElementById('wake-select-count');
  const wakeBtn    = document.getElementById('btn-wake-selected');
  const shutdownBtn = document.getElementById('btn-shutdown-selected');
  if (!countEl || !wakeBtn || !shutdownBtn) return;
  countEl.textContent = `${selectedAgents.size} selected`;
  const visible = document.querySelectorAll('tr.agent-row:not([hidden])').length;
  document.getElementById('pc-select-all').checked = visible > 0 && selectedAgents.size >= visible;
  wakeBtn.disabled     = selectedAgents.size === 0;
  shutdownBtn.disabled = selectedAgents.size === 0;
}

async function wakeSelectedAgents() {
  const targets = Array.from(selectedAgents)
    .map(id => allAgents.find(a => a.id === id))
    .filter(Boolean);
  if (!targets.length) return;

  const names = targets.map(a => a.hostname).join(', ');
  if (!confirm(`Kirim Wake-on-LAN ke ${targets.length} PC (${names})?\n\nHanya berfungsi untuk PC dengan MAC address yang sudah tercatat.`)) return;

  const btn = document.getElementById('btn-wake-selected');
  btn.disabled = true;
  try {
    const outcomes = await Promise.allSettled(
      targets.map(ag => api('POST', '/v1/commands', { target: ag.id, action: 'wake' }))
    );
    const failed = [];
    outcomes.forEach((res, i) => {
      if (res.status === 'rejected') failed.push(`${targets[i].hostname} (${res.reason.message})`);
    });
    const okCount = targets.length - failed.length;
    let msg = `✓ Wake terkirim ke ${okCount} PC.`;
    if (failed.length) msg += `\nGagal: ${failed.join(', ')}`;
    alert(msg);
  } finally {
    updateAgentSelectionToolbar();
  }
}

async function shutdownSelectedAgents() {
  const targets = Array.from(selectedAgents)
    .map(id => allAgents.find(a => a.id === id))
    .filter(Boolean);
  if (!targets.length) return;

  const names = targets.map(a => a.hostname).join(', ');
  if (!confirm(`Shutdown ${targets.length} PC (${names})?\n\nPC akan benar-benar mati, bukan sekadar simulasi.`)) return;

  const btn = document.getElementById('btn-shutdown-selected');
  btn.disabled = true;
  try {
    const outcomes = await Promise.allSettled(
      targets.map(ag => api('POST', '/v1/commands', { target: ag.id, action: 'shutdown' }))
    );
    const failed = [];
    outcomes.forEach((res, i) => {
      if (res.status === 'rejected') failed.push(`${targets[i].hostname} (${res.reason.message})`);
    });
    const okCount = targets.length - failed.length;
    let msg = `✓ Shutdown terkirim ke ${okCount} PC.`;
    if (failed.length) msg += `\nGagal: ${failed.join(', ')}`;
    alert(msg);
  } finally {
    updateAgentSelectionToolbar();
  }
}

function buildDeviceProfile(ag) {
  if (!ag) return '<p class="no-data">Data perangkat belum tersedia</p>';
  const id = esc(ag.id);
  const rows = [
    ['Agent Version', ag.agent_version || '—'],
    ['OS Build', ag.windows_version || '—'],
    ['MAC Address', ag.mac_address || '—'],
    ['Disk Capacity', ag.disk_capacity_gb ? `${ag.disk_capacity_gb.toFixed(0)} GB` : '—'],
    ['Detected Apps', ag.installed_software_count ?? '—'],
    ['Running Processes', ag.running_process_count ?? '—'],
  ].map(([label, val]) => `<dt>${label}</dt><dd>${esc(String(val))}</dd>`).join('');
  const edit = (label, value, handler) => `<dt>${label}</dt><dd>
    <input type="text" class="pc-edit" value="${esc(value || '')}" placeholder="—" onchange="${handler}('${id}', this.value)"></dd>`;
  return `<dl class="pc-profile">${rows}${edit('Floor', ag.floor, 'updateFloor')}${edit('Group', ag.device_group, 'updateDeviceGroup')}</dl>
    <div class="pc-profile-actions">
      <button class="qa" onclick="openAgentLogs('${id}','${esc(ag.hostname)}')">Logs</button>
      <button class="qa qa-delete" onclick="deleteAgent('${id}','${esc(ag.hostname)}')">Delete agent</button>
    </div>`;
}

const NETWORK_MODE_LABELS = { ethernet: 'Ethernet', wifi: 'WiFi', both: 'Keduanya' };

function buildNetworkModeControl(ag) {
  if (!ag) return '';
  const desired = ag.desired_network_mode || 'both';
  const buttons = Object.entries(NETWORK_MODE_LABELS).map(([mode, label]) => `
    <button class="btn-sm ${mode === desired ? 'btn-network-mode-active' : ''}"
      onclick="setNetworkMode('${esc(ag.id)}', '${mode}', this)">${label}</button>`).join('');
  const statusText = ag.current_network_mode
    ? `Status: ${esc(NETWORK_MODE_LABELS[ag.current_network_mode] || ag.current_network_mode)}`
      + (ag.network_mode_status && ag.network_mode_status !== 'ok' ? ` (${esc(ag.network_mode_status)})` : '')
    : 'Status: belum ada laporan dari agent';
  return `<div class="network-mode-control">${buttons}</div>
    <p class="no-data" style="margin-top:6px">${statusText}</p>`;
}

async function setNetworkMode(agentID, mode, btn) {
  if (!confirm(`Set mode jaringan PC ini ke "${NETWORK_MODE_LABELS[mode]}"?`)) return;
  btn.disabled = true;
  try {
    const res = await api('POST', `/agents/${agentID}/network-mode`, { mode });
    const ag = allAgents.find(a => a.id === agentID);
    if (ag) {
      ag.desired_network_mode = mode;
      if (res.result) {
        ag.current_network_mode = res.result.network_mode;
        ag.network_mode_status = res.result.status;
      }
    }
    const tr = document.getElementById('detail-' + agentID);
    if (tr) loadAgentDetail(agentID, tr);
  } catch (e) {
    alert('Gagal set mode jaringan: ' + e.message);
  } finally {
    btn.disabled = false;
  }
}

// ── Auto shutdown exception (per PC) ───────────────────────────────────────
// Same rule as server/autoshutdown.go isExempt: empty "until" is permanent.
function isExemptNow(ag) {
  if (!ag || !ag.auto_shutdown_exempt) return false;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  return !ag.auto_shutdown_exempt_until || ag.auto_shutdown_exempt_until >= today;
}

function exemptBadge(ag) {
  if (!isExemptNow(ag)) return '';
  const until = ag.auto_shutdown_exempt_until ? ` (s/d ${ag.auto_shutdown_exempt_until})` : '';
  const title = (ag.auto_shutdown_exempt_reason || 'Tanpa alasan') + until;
  return ` <span class="badge badge-priority" title="${esc(title)}">No shutdown</span>`;
}

function buildExemptControl(ag) {
  if (!ag) return '<p class="no-data">Data perangkat belum tersedia</p>';
  const id = esc(ag.id);
  return `<div class="exempt-control" oninput="this.classList.add('dirty')">
    <label><input type="checkbox" id="ex-on-${id}" ${ag.auto_shutdown_exempt ? 'checked' : ''}>
      Kecualikan PC ini dari auto shutdown</label>
    <div class="exempt-fields">
      <input type="text" id="ex-reason-${id}" maxlength="200" placeholder="Alasan (opsional)"
        value="${esc(ag.auto_shutdown_exempt_reason || '')}">
      <input type="date" id="ex-until-${id}" title="Berlaku sampai (kosong = permanen)"
        value="${esc(ag.auto_shutdown_exempt_until || '')}">
      <button class="btn-sm" onclick="saveExempt('${id}')">Simpan</button>
    </div>
    <p class="no-data">Hanya berlaku untuk jadwal. Tombol Shutdown manual tetap mematikan PC ini.</p>
  </div>`;
}

async function saveExempt(agentID) {
  try {
    await api('PATCH', `/agents/${agentID}`, {
      auto_shutdown_exempt:        document.getElementById('ex-on-' + agentID).checked,
      auto_shutdown_exempt_reason: document.getElementById('ex-reason-' + agentID).value.trim(),
      auto_shutdown_exempt_until:  document.getElementById('ex-until-' + agentID).value,
    });
    document.getElementById('ex-on-' + agentID).closest('.exempt-control').classList.remove('dirty');
    await loadAgents();
  } catch (e) {
    alert('Gagal menyimpan exception: ' + e.message);
  }
}

function buildEventList(events) {
  if (!events || !events.length) return '<p class="no-data pc-pad">Belum ada event tercatat</p>';
  const rows = events.slice(0, 10).map(e => `
    <tr>
      <td>${fmtTime(e.created_at)}</td>
      <td><span class="pc-tag">${esc(eventTypeLabel(e.type))}</span></td>
      <td class="pc-link">${esc(e.action)}</td>
    </tr>`).join('');
  return `<table class="proc-table pc-events">
    <thead><tr><th>Time</th><th>Type</th><th>Action</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

async function loadAgentDetail(id, tr) {
  try {
    const [procs, metrics, events] = await Promise.all([
      api('GET', `/agents/${id}/processes`),
      api('GET', `/agents/${id}/metrics`),
      api('GET', `/agents/${id}/events?limit=10`).catch(() => []),
    ]);
    const ag = allAgents.find(a => a.id === id);
    // The 10s refresh must not wipe a field somebody is typing in.
    if (tr.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    const card = (title, body) => `<section class="detail-card"><h4>${title}</h4>${body}</section>`;
    tr.querySelector('.detail-content').innerHTML = `
      <div class="detail-grid">
        <div>
          ${card(`CPU &amp; RAM — Last 24 Hours (${esc(ag ? ag.hostname : '')})`, buildSparklines(metrics))}
          ${card('Device Profile', buildDeviceProfile(ag))}
          <section class="detail-card">
            <h4>Network Mode</h4>
            ${buildNetworkModeControl(ag)}
            <h4 class="pc-divider">Auto Shutdown</h4>
            ${buildExemptControl(ag)}
          </section>
        </div>
        <div>
          <section class="detail-card pc-flush">
            <header>
              <h4>Active Processes (${(procs || []).length})</h4>
              <button class="pc-tag" onclick="toggleAllProcs('${esc(id)}')">${allProcs.has(id) ? 'Top 25 by CPU' : 'Top 6 by CPU'}</button>
            </header>
            ${buildProcTable(procs, id)}
          </section>
          <section class="detail-card pc-flush">
            <header><h4>Recent Events</h4></header>
            ${buildEventList(events)}
          </section>
        </div>
      </div>`;
  } catch (e) {
    tr.querySelector('.detail-content').innerHTML =
      `<p class="no-data" style="color:var(--red)">${esc(e.message)}</p>`;
  }
}

async function updateDeviceGroup(agentID, group) {
  try {
    await api('PATCH', `/agents/${agentID}`, { device_group: group });
    const ag = allAgents.find(a => a.id === agentID);
    if (ag) ag.device_group = group;
  } catch (e) {
    alert('Gagal update device group: ' + e.message);
  }
}

async function updateFloor(agentID, floor) {
  try {
    await api('PATCH', `/agents/${agentID}`, { floor: floor });
    const ag = allAgents.find(a => a.id === agentID);
    if (ag) ag.floor = floor;
  } catch (e) {
    alert('Gagal update floor: ' + e.message);
  }
}

async function deleteAgent(id, hostname) {
  if (!confirm(`Hapus agent "${hostname}"?\n\nSemua data (metrics, proses, alerts) akan dihapus permanen.`)) return;
  try {
    await api('DELETE', `/agents/${id}`);
    const row = document.querySelector(`tr.agent-row[data-id="${id}"]`);
    const detail = document.getElementById('detail-' + id);
    if (detail) detail.remove();
    if (row) row.remove();
    expandedRows.delete(id);
    allAgents = allAgents.filter(a => a.id !== id);
  } catch (e) {
    alert('Gagal hapus agent: ' + e.message);
  }
}

async function killProcess(agentID, pid, name, btn) {
  if (!confirm(`Kill proses "${name}" (PID ${pid}) di PC ini?`)) return;
  btn.disabled = true;
  btn.classList.add('killing');
  try {
    const res = await api('POST', `/agents/${agentID}/kill`, { pid, name });
    const row = document.getElementById('proc-row-' + pid);
    if (row) {
      row.classList.add('proc-killed');
      setTimeout(() => row.remove(), 600);
    }
  } catch (e) {
    alert('Gagal kill proses: ' + e.message);
    btn.disabled = false;
    btn.classList.remove('killing');
  }
}

function buildSparklines(metrics) {
  if (!metrics || metrics.length < 2)
    return '<p class="no-data">Data metrik belum tersedia</p>';

  const W = 360, H = 64, n = metrics.length;
  const line = (key, color, width) => `<polyline fill="none" stroke="${color}" stroke-width="${width}"
    vector-effect="non-scaling-stroke" points="${metrics.map((m, i) =>
      `${(i / (n - 1) * W).toFixed(1)},${(H - Math.min(100, m[key]) / 100 * H).toFixed(1)}`).join(' ')}"/>`;
  const grid = [21, 42].map(y => `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#e0e0e0"/>`).join('');
  const last = metrics[n - 1];
  return `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="pc-chart">
      ${grid}${line('ram', '#003b5c', 2)}${line('cpu', '#da1e28', 1.5)}
    </svg>
    <div class="pc-legend">
      <span class="cpu">● CPU: ${last.cpu.toFixed(1)}%</span>
      <span class="ram">● RAM: ${last.ram.toFixed(1)}%</span>
    </div>`;
}

const KILL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`;

function buildProcTable(procs, agentID) {
  if (!procs || !procs.length) return '<p class="no-data pc-pad">Tidak ada proses aktif</p>';
  const rows = procs.slice(0, allProcs.has(agentID) ? 25 : 6).map(p => `
    <tr class="proc-row" id="proc-row-${p.pid}">
      <td>${esc(p.name)}</td>
      <td>${p.pid}</td>
      <td>${(p.cpu || 0).toFixed(1)}%</td>
      <td>${(p.ram || 0).toFixed(1)}%</td>
      <td>
        <button class="kill-btn" title="Kill ${esc(p.name)} (PID ${p.pid})"
          onclick="killProcess('${agentID}', ${p.pid}, '${esc(p.name)}', this)">
          ${KILL_SVG}
        </button>
      </td>
    </tr>`).join('');
  return `<table class="proc-table">
    <thead><tr><th>Process</th><th>PID</th><th>CPU</th><th>RAM</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function toggleAllProcs(agentID) {
  if (!allProcs.delete(agentID)) allProcs.add(agentID);
  const tr = document.getElementById('detail-' + agentID);
  if (tr) loadAgentDetail(agentID, tr);
}

// ── Deploy Tab ─────────────────────────────────────────────────────────────
function showDTab(name) {
  document.querySelectorAll('.deploy-tab').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.inner-tab').forEach(el => el.classList.remove('active'));
  document.getElementById('dtab-' + name).classList.add('active');
  document.querySelector(`.inner-tab[data-dtab="${name}"]`).classList.add('active');
  if (name === 'update') loadAgentBuild();
}

// ── Update Agent ───────────────────────────────────────────────────────────
let agentBuild = null; // the agent.exe currently on the server

// Agents that report "version+hash" understand agent_update.
const canSelfUpdate = ag => (ag.agent_version || '').includes('+');

function buildState(ag) {
  if (!agentBuild) return '';
  if (!canSelfUpdate(ag)) return 'update manual dulu';
  return ag.agent_version.endsWith('+' + agentBuild.sha) ? 'terbaru' : 'versi lama';
}

// The native file input is hidden behind a styled button, so the name is shown by hand.
function showPickedFile(input) {
  input.closest('.dp-file').querySelector('.dp-file-name').textContent =
    input.files[0] ? input.files[0].name : 'No file chosen';
}
document.addEventListener('change', e => { if (e.target.matches('.dp-file input')) showPickedFile(e.target); });

async function loadAgentBuild() {
  const info   = document.getElementById('agent-build-info');
  const button = document.getElementById('btn-agent-update');
  try {
    const r = await api('GET', '/agent-build');
    agentBuild = r.exists ? r : null;
    info.innerHTML = r.exists
      ? `<span><strong>agent.exe di server:</strong> <code>${esc(r.sha)}</code> · ${(r.size / 1048576).toFixed(1)} MB ·
          <span class="pc-muted">diupload ${esc(new Date(r.uploaded_at).toLocaleString('id-ID'))}</span></span>
         <span class="dp-latest">Latest Build</span>`
      : 'Belum ada agent.exe di server.';
  } catch (e) {
    agentBuild = null;
    info.textContent = 'Gagal membaca agent.exe di server: ' + e.message;
  }
  button.disabled = !agentBuild;
  renderDeployAgentList();
}

async function uploadAgentBuild() {
  const input = document.getElementById('agent-build-input');
  const info  = document.getElementById('agent-build-info');
  const file  = input.files[0];
  if (!file) return;
  if (file.name.toLowerCase() !== 'agent.exe') {
    input.value = '';
    showPickedFile(input);
    info.textContent = `✗ Nama file harus agent.exe, bukan ${file.name}.`;
    return;
  }
  document.getElementById('btn-agent-update').disabled = true;
  info.textContent = 'Mengupload agent.exe…';
  try {
    const fd = new FormData();
    fd.append('file', file, 'agent.exe');
    await api('POST', '/upload', fd);
    await loadAgentBuild();
  } catch (e) {
    input.value = '';
    showPickedFile(input);
    info.textContent = `✗ Gagal upload: ${e.message}`;
  }
}

async function submitAgentUpdate() {
  const selected = allAgents.filter(a => deployTargets.has(a.id));
  if (!selected.length) { alert('Pilih minimal satu PC terlebih dahulu.'); return; }
  const targets = selected.filter(canSelfUpdate).map(a => a.id);
  const skipped = selected.length - targets.length;
  if (!targets.length) { alert('PC terpilih masih agent lama. Update manual sekali dulu.'); return; }
  const note = skipped ? `\n${skipped} PC dilewati karena agent-nya masih lama.` : '';
  if (!confirm(`Update agent di ${targets.length} PC?${note}`)) return;

  try {
    const job = await api('POST', '/deploy', {
      type: 'agent_update', payload: 'agent.exe', targets, ...deployAdvancedFields(),
    });
    loadDeployHistory();
    startJobPoller(job.id);
  } catch (e) {
    alert('Gagal: ' + e.message);
  }
}

function updateDeploySelected() {
  document.getElementById('deploy-selected-badge').textContent = `${deployTargets.size} PC dipilih`;
}

function renderDeployAgentList() {
  const el = document.getElementById('deploy-agent-list');
  document.getElementById('deploy-target-count').textContent = `${allAgents.length} Target PCs`;
  updateDeploySelected();
  if (!allAgents.length) {
    el.innerHTML = '<p class="no-data" style="padding:12px">Tidak ada agent</p>';
    return;
  }
  const q = document.getElementById('deploy-pc-filter').value.toLowerCase().trim();
  const shown = allAgents.filter(a => !q || a.hostname.toLowerCase().includes(q) || (a.ip || '').includes(q));
  document.getElementById('deploy-shown-pill').textContent = `${shown.length} ditampilkan`;
  el.innerHTML = shown.map(ag => {
    const state = buildState(ag);
    return `
    <label class="agent-check-item ${deployTargets.has(ag.id) ? 'checked' : ''}">
      <input type="checkbox" value="${esc(ag.id)}"
        ${deployTargets.has(ag.id) ? 'checked' : ''}
        onchange="toggleTarget('${esc(ag.id)}', this.checked); this.parentElement.classList.toggle('checked', this.checked)">
      <span class="dot ${ag.status === 'online' ? 'online' : 'offline'}"></span>
      <span class="dp-pc"><strong>${esc(ag.hostname)}</strong><span class="ip">${esc(ag.ip)}</span></span>
      ${state ? `<span class="dp-note ${state === 'terbaru' ? 'ok' : ''}">${esc(state)}</span>` : ''}
    </label>`;
  }).join('');
}

function toggleTarget(id, on) {
  if (on) deployTargets.add(id);
  else    deployTargets.delete(id);
  updateDeploySelected();
}

function selectTargets(mode) {
  if      (mode === 'all')    allAgents.forEach(a => deployTargets.add(a.id));
  else if (mode === 'online') allAgents.forEach(a => { if (a.status === 'online') deployTargets.add(a.id); else deployTargets.delete(a.id); });
  else                        deployTargets.clear();
  renderDeployAgentList();
}

// deployAdvancedFields reads the priority/expire/max-retry inputs shared by
// every deploy type — generic to all of them, so it lives once here instead
// of being duplicated into each dtab-* panel.
function deployAdvancedFields() {
  const priority = parseInt(document.getElementById('deploy-priority').value, 10) || 0;
  const expireLocal = document.getElementById('deploy-expire').value;
  const expire_at = expireLocal ? new Date(expireLocal).toISOString() : '';
  const mr = parseInt(document.getElementById('deploy-maxretry').value, 10);
  const fields = { priority, expire_at };
  if (Number.isFinite(mr)) fields.max_retry = mr;
  return fields;
}

async function submitDeploy(mode) {
  const targets = Array.from(deployTargets);
  if (!targets.length) { alert('Pilih minimal satu PC terlebih dahulu.'); return; }

  let type = 'exec', payload = '', args = '';

  if (mode === 'ps') {
    payload = document.getElementById('ps-cmd').value.trim();
    if (!payload) { alert('Masukkan perintah PowerShell.'); return; }

  } else if (mode === 'winget') {
    const pkg    = document.getElementById('wg-pkg').value.trim();
    const action = document.querySelector('input[name="wg-action"]:checked').value;
    if (!pkg) { alert('Masukkan Package ID Winget.'); return; }
    type = 'winget';
    payload = action === 'install'
      ? `winget install --id ${pkg} --silent --accept-source-agreements --accept-package-agreements`
      : `winget uninstall --id ${pkg} --silent`;

  } else if (mode === 'file') {
    if (!uploadedFile) { alert('Upload file terlebih dahulu.'); return; }
    type    = 'file_deploy';
    payload = uploadedFile;
    args    = document.getElementById('file-args').value.trim();
  }

  try {
    const job = await api('POST', '/deploy', { type, payload, args, targets, ...deployAdvancedFields() });
    loadDeployHistory();
    startJobPoller(job.id);
  } catch (e) {
    alert('Gagal deploy: ' + e.message);
  }
}

async function submitDeepFreeze() {
  const targets = Array.from(deployTargets);
  if (!targets.length) { alert('Pilih minimal satu PC terlebih dahulu.'); return; }

  const action   = document.getElementById('df-action').value;
  const password = document.getElementById('df-password').value.trim();

  if (action === 'thaw' || action === 'freeze') {
    const label = action === 'thaw' ? 'THAW (cair)' : 'FREEZE (beku)';
    if (!confirm(`Yakin ingin ${label} ${targets.length} PC?\nPC akan restart segera.`)) return;
  }

  try {
    const job = await api('POST', '/deploy', {
      type: 'deepfreeze',
      payload: action,
      args: password,
      targets,
      ...deployAdvancedFields(),
    });
    loadDeployHistory();
    startJobPoller(job.id);
  } catch (e) {
    alert('Gagal: ' + e.message);
  }
}

async function submitInstallSSH() {
  const targets = Array.from(deployTargets);
  if (!targets.length) { alert('Pilih minimal satu PC terlebih dahulu.'); return; }

  const adminIP = document.getElementById('ssh-admin-ip').value.trim();
  const ipNote  = adminIP ? ` (SSH dibatasi ke ${adminIP})` : ' (SSH terbuka untuk semua IP)';

  if (!confirm(`Install OpenSSH Server ke ${targets.length} PC?${ipNote}`)) return;

  try {
    const job = await api('POST', '/deploy', {
      type: 'install_ssh',
      payload: 'install_ssh',
      args: adminIP,
      targets,
      ...deployAdvancedFields(),
    });
    loadDeployHistory();
    startJobPoller(job.id);
  } catch (e) {
    alert('Gagal: ' + e.message);
  }
}

// Runs as soon as a file is picked, so there is no separate upload step.
async function uploadFile() {
  const input  = document.getElementById('file-input');
  const status = document.getElementById('upload-status');
  const button = document.getElementById('btn-deploy-file');
  const file   = input.files[0];

  // Drop the previous upload first so Deploy can never send the old file.
  uploadedFile = null;
  button.disabled = true;
  status.className = '';
  if (!file) { status.textContent = 'File diupload otomatis setelah dipilih.'; return; }

  status.textContent = `Mengupload ${file.name}…`;
  try {
    const fd = new FormData();
    fd.append('file', file);
    const r = await api('POST', '/upload', fd);
    if (input.files[0] !== file) return; // another file was picked meanwhile
    uploadedFile = r.filename;
    status.className = 'ok';
    status.textContent = `✓ ${r.filename} siap di-deploy`;
    button.disabled = false;
  } catch (e) {
    if (input.files[0] !== file) return;
    input.value = ''; // lets the same file be picked again to retry
    showPickedFile(input);
    status.className = 'err';
    status.textContent = `✗ Gagal upload ${file.name}: ${e.message}. Pilih file lagi.`;
  }
}

async function loadDeployHistory() {
  try {
    const jobs = await api('GET', '/deploy');
    renderDeployHistory(jobs || []);
  } catch (e) { console.error(e); }
}

const DEPLOY_STATE_LABELS = [
  ['success', 'sukses'], ['error', 'error'], ['failed', 'gagal'], ['running', 'berjalan'],
  ['pending', 'antre'], ['offline', 'menunggu PC offline'], ['expired', 'kedaluwarsa'],
  ['cancelled', 'dibatalkan'], ['skipped_offline', 'dilewati (offline)'], ['skipped_exempt', 'dikecualikan'],
];

function deploySummary(summary = {}) {
  return DEPLOY_STATE_LABELS
    .filter(([state]) => summary[state])
    .map(([state, label]) => `${summary[state]} ${label}`)
    .join(' · ');
}

// Why a still-pending target has not received its command yet.
function pendingReason(agentID) {
  const agent = allAgents.find(a => a.id === agentID);
  return agent && agent.status === 'offline'
    ? 'Menunggu: PC offline'
    : 'Antre: menunggu giliran di PC ini';
}

let deployJobs = [];
const jobType = j => (j.created_by === 'auto-shutdown' ? 'auto shutdown' : j.type);

// Rebuilding a <select> closes it, so only touch the options when they changed.
function fillFilter(id, allLabel, values) {
  const select = document.getElementById(id);
  const options = [''].concat([...new Set(values)].sort());
  if (select.dataset.options === options.join('|')) return select.value;
  const current = select.value;
  select.dataset.options = options.join('|');
  select.innerHTML = options.map(v => `<option value="${esc(v)}">${esc(v || allLabel)}</option>`).join('');
  select.value = options.includes(current) ? current : '';
  return select.value;
}

function renderDeployHistory(jobs) {
  deployJobs = jobs;
  const el = document.getElementById('deploy-history');
  const type = fillFilter('history-type-filter', 'Semua Tipe', jobs.map(jobType));
  const status = fillFilter('history-status-filter', 'Semua Status', jobs.map(j => j.status));
  const shown = jobs.slice(0, 30).filter(j => (!type || jobType(j) === type) && (!status || j.status === status));
  document.getElementById('deploy-history-count').textContent = `${shown.length} job terakhir`;

  // Rows opened by the user must survive the periodic rebuild.
  const openResults = [...el.querySelectorAll('.job-results.open')];
  const openIds = new Set(openResults.map(o => o.id));
  const rows = shown.map(j => {
    const shortPayload = j.payload.length > 90 ? j.payload.slice(0, 90) + '…' : j.payload;
    const canCancel = j.status === 'pending' || j.status === 'dispatched';
    const cancelBtn = canCancel
      ? `<button class="dp-cancel" onclick="cancelDeployJob('${esc(j.id)}',event)" title="Batalkan job ini">× Batalkan</button>`
      : '';
    const priorityBadge = j.priority ? ` <span class="badge badge-priority" title="Priority">P${j.priority}</span>` : '';
    return `
      <tr class="job-row" tabindex="0" role="button" aria-label="Buka log job" aria-expanded="${openIds.has('jresults-' + j.id)}" onclick="toggleJobCard('${esc(j.id)}')"
          onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleJobCard('${esc(j.id)}'); }">
        <td class="pc-chevron">${openIds.has('jresults-' + j.id) ? '▾' : '▸'}</td>
        <td><span class="dp-type dp-type-${esc(jobType(j).replace(' ', '-'))}">${esc(jobType(j))}</span></td>
        <td class="dp-payload" title="${esc(j.payload)}">${esc(shortPayload)}${priorityBadge}</td>
        <td class="pc-muted">${esc(deploySummary(j.summary))}</td>
        <td><span class="dp-status dp-st-${esc(j.status)}">${esc(j.status)}</span></td>
        <td class="pc-mono dp-time">${fmtDateTime(j.created_at)}<small>${timeSince(j.created_at)}</small></td>
        <td class="dp-right">${cancelBtn}</td>
      </tr>
      <tr class="job-detail-row"><td colspan="7"><div id="jresults-${esc(j.id)}" class="job-results"></div></td></tr>`;
  }).join('');
  el.innerHTML = `
    <table class="agents-table dp-table">
      <thead><tr><th style="width: 40px"></th><th>Tipe</th><th>Perintah / Payload</th><th>Ringkasan Target</th><th>Status</th><th>Waktu</th><th class="dp-right">Aksi</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7" class="empty">Belum ada job deploy</td></tr>'}</tbody>
    </table>`;

  openResults.forEach(old => {
    const fresh = document.getElementById(old.id);
    if (!fresh) return;
    fresh.replaceWith(old);
    loadJobResults(old.id.slice('jresults-'.length));
  });
}

function toggleJobCard(id) {
  const el = document.getElementById('jresults-' + id);
  if (!el) return;
  const isOpen = el.classList.toggle('open');
  const row = el.closest('tr').previousElementSibling;
  row.setAttribute('aria-expanded', isOpen);
  row.querySelector('.pc-chevron').textContent = isOpen ? '▾' : '▸';
  if (isOpen && !el.innerHTML.trim()) loadJobResults(id);
}

async function cancelDeployJob(id, event) {
  event.stopPropagation();
  if (!confirm('Batalkan job ini? Semua target yang masih pending akan dibatalkan.')) return;
  try {
    await api('DELETE', '/deploy/' + id);
    await loadDeployHistory();
  } catch (e) {
    alert('Gagal batalkan job: ' + e.message);
  }
}

async function loadJobResults(id) {
  const el = document.getElementById('jresults-' + id);
  if (!el) return;
  try {
    const data    = await api('GET', '/deploy/' + id);
    const results = data.results || [];
    if (!results.length) {
      el.innerHTML = '<p class="no-data" style="padding:10px">Belum ada hasil</p>';
      return;
    }
    el.innerHTML = results.map(r => {
      const meta = [];
      if (r.retry_count)             meta.push(`retry ${r.retry_count}`);
      if (r.exit_code !== undefined && r.exit_code !== null) meta.push(`exit ${r.exit_code}`);
      if (r.duration_ms !== undefined && r.duration_ms !== null) meta.push(`${r.duration_ms}ms`);
      const metaStr = meta.length ? `<span class="result-meta">${esc(meta.join(' · '))}</span>` : '';
      return `
      <div class="result-row">
        <span class="result-status ${r.status}">${r.status}</span>
        <span class="result-agent">${esc(agentName(r.agent_id))}</span>
        <span class="result-output">${esc(r.status === 'pending' ? pendingReason(r.agent_id) : r.output || '(menunggu…)')}</span>
        ${metaStr}
      </div>`;
    }).join('');
  } catch (e) {
    if (el) el.innerHTML = `<p class="no-data" style="padding:10px;color:var(--red)">${esc(e.message)}</p>`;
  }
}

function startJobPoller(jobId) {
  if (deployPollers[jobId]) clearInterval(deployPollers[jobId]);
  let ticks = 0;
  deployPollers[jobId] = setInterval(async () => {
    ticks++;
    const data = await api('GET', '/deploy/' + jobId).catch(() => null);
    if (!data) return;
    await loadDeployHistory();
    const allDone = (data.results || []).every(r => !['pending', 'running'].includes(r.status));
    if (allDone || ticks > 120) {
      clearInterval(deployPollers[jobId]);
      delete deployPollers[jobId];
    }
  }, 2000);
}

// ── Alerts Tab ─────────────────────────────────────────────────────────────
async function loadAlerts() {
  try {
    const alerts = await api('GET', '/alerts?limit=50');
    const el = document.getElementById('alerts-list');
    if (!alerts.length) {
      el.innerHTML = '<p class="no-data" style="padding:24px;text-align:center">Tidak ada alert</p>';
      return;
    }
    el.innerHTML = alerts.map(a => `
      <div class="alert-item">
        <span class="alert-badge ${esc(a.type)}">${alertLabel(a.type)}</span>
        <span class="alert-msg">${esc(a.message)}</span>
        <span class="alert-time" title="${fmtTime(a.sent_at)}">${timeSince(a.sent_at)}</span>
      </div>`).join('');
  } catch (e) { console.error(e); }
}

// ── Logs Tab ───────────────────────────────────────────────────────────────
async function loadLogs() {
  const el = document.getElementById('logs-content');
  try {
    const data = await api('GET', '/logs?lines=100');
    el.textContent = data.lines || '(log kosong)';
  } catch (e) {
    el.textContent = 'Error: ' + e.message;
  }
}

// ── Settings Modal ─────────────────────────────────────────────────────────
function openSettings() {
  document.getElementById('modal-settings').classList.add('open');
  loadSettings();
}

function closeSettings(e) {
  if (e instanceof Event && e.target !== document.getElementById('modal-settings')) return;
  document.getElementById('modal-settings').classList.remove('open');
}

// ── Wake-on-LAN network profiles (Settings > Wake-on-LAN) ───────────────────
// Broadcast is always derived from the CIDR subnet, never entered directly —
// mirrors server/wolpacket.go's parseWoLSubnet/cidrBroadcast so the dashboard
// shows the same value the backend will actually use.
let wolNetworksDraft = [];

function ipv4ToInt(ip) {
  const m = (ip || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some(x => x > 255)) return null;
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}
function intToIpv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}
// wolSubnetInfo returns {network, broadcast, aligned} for a "a.b.c.d/nn"
// string, or null if it isn't syntactically a valid IPv4 CIDR.
function wolSubnetInfo(cidr) {
  const m = (cidr || '').trim().match(/^(.+)\/(\d{1,2})$/);
  if (!m) return null;
  const ipInt = ipv4ToInt(m[1]);
  const prefix = Number(m[2]);
  if (ipInt === null || prefix < 0 || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : (0xFFFFFFFF << (32 - prefix)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return { network: intToIpv4(network), broadcast: intToIpv4(broadcast), aligned: network === ipInt };
}

function renderWolNetworks() {
  const list = document.getElementById('wol-networks-list');
  if (!list) return;
  if (!wolNetworksDraft.length) {
    list.innerHTML = '<div class="empty" style="padding:8px 0">Belum ada network — klik "+ Add Network".</div>';
    return;
  }
  list.innerHTML = wolNetworksDraft.map((n, i) => {
    const info = wolSubnetInfo(n.subnet);
    let broadcastHtml;
    if (!n.subnet) {
      broadcastHtml = '—';
    } else if (!info) {
      broadcastHtml = '<span style="color:#dc2626">CIDR tidak valid</span>';
    } else if (!info.aligned) {
      broadcastHtml = `<span style="color:#dc2626">bukan network boundary — maksud Anda ${esc(info.network)}/${esc(n.subnet.split('/')[1] || '')}?</span>`;
    } else {
      broadcastHtml = `<strong>${esc(info.broadcast)}</strong> (calculated)`;
    }
    return `
      <div class="wol-network-row">
        <div class="form-row">
          <label>Name</label>
          <input type="text" value="${esc(n.name)}" placeholder="library"
                 oninput="wolNetworksDraft[${i}].name = this.value" />
        </div>
        <div class="form-row">
          <label>Subnet (CIDR)</label>
          <input type="text" value="${esc(n.subnet)}" placeholder="10.5.39.0/25"
                 oninput="wolNetworksDraft[${i}].subnet = this.value; renderWolNetworks()" />
        </div>
        <div class="wol-network-broadcast">Broadcast: ${broadcastHtml}</div>
        <button type="button" class="btn-sm" onclick="removeWolNetwork(${i})">Remove</button>
      </div>`;
  }).join('');
}

function addWolNetwork() {
  wolNetworksDraft.push({ name: '', subnet: '' });
  renderWolNetworks();
}

function removeWolNetwork(i) {
  wolNetworksDraft.splice(i, 1);
  renderWolNetworks();
}

// Index = time.Weekday on the server (0 = Sunday); listed Monday first.
const AS_DAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function renderSchedule(schedule) {
  document.getElementById('as-days').innerHTML = [1, 2, 3, 4, 5, 6, 0].map(day => {
    const d = schedule.find(x => x.day === day);
    return `
      <div class="as-day">
        <label><input type="checkbox" id="as-on-${day}" ${d ? 'checked' : ''}> ${AS_DAYS[day]}</label>
        <input type="time" id="as-open-${day}" value="${esc(d ? d.open : '09:00')}">
        <input type="time" id="as-close-${day}" value="${esc(d ? d.close : '21:00')}">
      </div>`;
  }).join('');
}

function readSchedule() {
  return [0, 1, 2, 3, 4, 5, 6]
    .filter(day => document.getElementById('as-on-' + day).checked)
    .map(day => ({
      day,
      open:  document.getElementById('as-open-' + day).value,
      close: document.getElementById('as-close-' + day).value,
    }));
}

async function loadSettings() {
  try {
    const s = await api('GET', '/settings');
    document.getElementById('s-cpu').value       = s.cpu_threshold          || '85';
    document.getElementById('s-ram').value       = s.ram_threshold          || '85';
    document.getElementById('s-offline').value   = s.offline_after_minutes  || '5';
    document.getElementById('s-tg-token').value  = s.telegram_token         || '';
    document.getElementById('s-tg-chat').value   = s.telegram_chat_id       || '';
    document.getElementById('s-smtp-host').value = s.smtp_host              || '';
    document.getElementById('s-smtp-port').value = s.smtp_port              || '587';
    document.getElementById('s-smtp-tls').value  = s.smtp_tls               || 'starttls';
    document.getElementById('s-smtp-user').value = s.smtp_user              || '';
    document.getElementById('s-smtp-pass').value = s.smtp_pass              || '';
    document.getElementById('s-smtp-to').value   = s.smtp_to                || '';
    document.getElementById('s-mesh-url').value  = s.mesh_url               || '';
    document.getElementById('s-auto-kill').checked = s.auto_kill_enabled === 'true';
    document.getElementById('s-wol-enabled').checked = s.wol_enabled !== 'false';
    document.getElementById('s-wol-port').value      = s.wol_port              || '9';
    meshBaseURL = s.mesh_url || '';
    document.getElementById('s-as-enabled').checked = s.auto_shutdown_enabled === 'true';
    document.getElementById('s-as-report').checked  = s.after_hours_report_enabled === 'true';
    document.getElementById('s-as-mute').checked    = s.mute_alerts_open_hours === 'true';
    document.getElementById('s-as-grace').value     = s.auto_shutdown_open_grace_minutes || '30';
    try {
      renderSchedule(JSON.parse(s.auto_shutdown_schedule || '[]'));
    } catch (_) { renderSchedule([]); }
    try {
      const bl = JSON.parse(s.blacklist || '[]');
      document.getElementById('s-blacklist').value = bl.join('\n');
    } catch (_) {}
    try {
      wolNetworksDraft = JSON.parse(s.wol_networks || '[]');
    } catch (_) { wolNetworksDraft = []; }
    renderWolNetworks();
  } catch (e) { console.error(e); }
}

async function saveSettings() {
  const blRaw = document.getElementById('s-blacklist').value.trim();
  const blacklist = blRaw ? blRaw.split('\n').map(s => s.trim()).filter(Boolean) : [];

  const wolPort = document.getElementById('s-wol-port').value.trim();
  const wolPortNum = Number(wolPort);
  if (!Number.isInteger(wolPortNum) || wolPortNum < 1 || wolPortNum > 65535) {
    alert('Wake-on-LAN UDP Port tidak valid — harus angka 1-65535');
    return;
  }

  const wolNetworks = wolNetworksDraft.map(n => ({ name: (n.name || '').trim(), subnet: (n.subnet || '').trim() }));
  for (const n of wolNetworks) {
    if (!n.name) { alert('Wake-on-LAN: nama network tidak boleh kosong'); return; }
    const info = wolSubnetInfo(n.subnet);
    if (!info) { alert(`Wake-on-LAN: subnet "${n.subnet}" bukan CIDR IPv4 yang valid, contoh: 10.5.39.0/25`); return; }
    if (!info.aligned) {
      alert(`Wake-on-LAN: "${n.subnet}" bukan network boundary yang valid — maksud Anda ${info.network}/${n.subnet.split('/')[1]}?`);
      return;
    }
  }

  try {
    await api('POST', '/settings', {
      cpu_threshold:         document.getElementById('s-cpu').value,
      ram_threshold:         document.getElementById('s-ram').value,
      offline_after_minutes: document.getElementById('s-offline').value,
      blacklist,
      auto_kill_enabled:     document.getElementById('s-auto-kill').checked,
      telegram_token:        document.getElementById('s-tg-token').value,
      telegram_chat_id:      document.getElementById('s-tg-chat').value,
      smtp_host:             document.getElementById('s-smtp-host').value,
      smtp_port:             document.getElementById('s-smtp-port').value,
      smtp_tls:              document.getElementById('s-smtp-tls').value,
      smtp_user:             document.getElementById('s-smtp-user').value,
      smtp_pass:             document.getElementById('s-smtp-pass').value,
      smtp_to:               document.getElementById('s-smtp-to').value,
      mesh_url:              document.getElementById('s-mesh-url').value,
      wol_enabled:           document.getElementById('s-wol-enabled').checked,
      wol_port:              wolPort,
      wol_networks:          wolNetworks,
      auto_shutdown_enabled:            document.getElementById('s-as-enabled').checked,
      after_hours_report_enabled:       document.getElementById('s-as-report').checked,
      mute_alerts_open_hours:           document.getElementById('s-as-mute').checked,
      auto_shutdown_open_grace_minutes: document.getElementById('s-as-grace').value,
      auto_shutdown_schedule:           readSchedule(),
    });
    meshBaseURL = document.getElementById('s-mesh-url').value;
    alert('✓ Pengaturan berhasil disimpan.');
    document.getElementById('modal-settings').classList.remove('open');
  } catch (e) {
    alert('Gagal menyimpan: ' + e.message);
  }
}

async function testTelegram() {
  try {
    await api('POST', '/test/telegram');
    alert('✓ Pesan Telegram berhasil dikirim.');
  } catch (e) { alert('Gagal: ' + e.message); }
}

async function testEmail() {
  try {
    await api('POST', '/test/email');
    alert('✓ Email berhasil dikirim.');
  } catch (e) { alert('Gagal: ' + e.message); }
}

// ── Applications Tab ─────────────────────────────────────────────────────────
const APP_STATUS_LABEL = {
  pending_review: 'Pending Review', allowed: 'Allowed', blocked: 'Blocked', ignored: 'Ignored',
};

async function loadApplications() {
  const tbody = document.getElementById('applications-tbody');
  try {
    if (!allCategories.length) {
      allCategories = await api('GET', '/categories') || [];
    }
    const qs = appFilterStatus ? `?status=${encodeURIComponent(appFilterStatus)}` : '';
    const apps = await api('GET', '/applications' + qs);
    loadedApps = apps || [];
    renderApplications();

    // Pending-review badge always reflects the true count, regardless of the
    // currently selected filter.
    const pending = appFilterStatus === 'pending_review'
      ? (apps || [])
      : await api('GET', '/applications?status=pending_review');
    document.getElementById('app-pending-count').textContent = (pending || []).length;
    document.getElementById('app-pending-pill').textContent = `${(pending || []).length} Pending Review`;
  } catch (e) {
    console.error('loadApplications:', e);
    if (tbody) tbody.innerHTML = `<tr><td colspan="8" class="empty" style="color:#dc2626">Gagal memuat data: ${esc(e.message)}</td></tr>`;
  }
}

function setAppFilter(status) {
  appFilterStatus = status;
  document.querySelectorAll('#app-filter-tabs .inner-tab').forEach(el => {
    el.classList.toggle('active', el.dataset.status === status);
  });
  loadApplications();
}

function categoryOptionsHtml(selectedID) {
  const opts = ['<option value="">— Tanpa kategori —</option>']
    .concat(allCategories.map(c =>
      `<option value="${c.id}" ${selectedID === c.id ? 'selected' : ''}>${esc(c.name)}</option>`));
  return opts.join('');
}

function statusOptionsHtml(selected) {
  return Object.entries(APP_STATUS_LABEL)
    .map(([val, label]) => `<option value="${val}" ${selected === val ? 'selected' : ''}>${esc(label)}</option>`)
    .join('');
}

let loadedApps = [];

function visibleApplications() {
  const q = document.getElementById('app-search').value.toLowerCase().trim();
  const cat = document.getElementById('app-category-filter').value;
  return loadedApps.filter(a =>
    (!cat || (cat === 'none' ? !a.category_id : String(a.category_id) === cat)) &&
    (!q || [a.product_name, a.company, a.exe_name].some(v => (v || '').toLowerCase().includes(q))));
}

function renderApplications() {
  const tbody = document.getElementById('applications-tbody');
  const filter = document.getElementById('app-category-filter');
  if (filter.options.length !== allCategories.length + 2) {
    const current = filter.value;
    filter.innerHTML = '<option value="">Kategori: Semua</option>' +
      allCategories.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('') +
      '<option value="none">Tanpa kategori</option>';
    filter.value = current;
  }
  const apps = visibleApplications();
  if (!apps.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">Tidak ada aplikasi pada filter ini</td></tr>';
    return;
  }
  tbody.innerHTML = apps.map(app => `
    <tr data-app-id="${app.id}">
      <td class="app-name" title="${esc(app.product_name || app.exe_name)}"><strong>${esc(app.product_name || app.exe_name)}</strong></td>
      <td class="pc-muted app-company" title="${esc(app.company || '')}">${esc(app.company || '—')}</td>
      <td class="pc-mono">${esc(app.exe_name)}</td>
      <td>
        <select class="app-select" aria-label="Kategori untuk ${esc(app.product_name || app.exe_name)}" onchange="updateApplication(${app.id}, this.value, null)">
          ${categoryOptionsHtml(app.category_id)}
        </select>
      </td>
      <td class="pc-mono dp-right">${app.device_count}</td>
      <td class="pc-mono dp-right">${(app.total_executions || 0).toLocaleString('id-ID')}</td>
      <td class="pc-mono">${timeSince(app.last_seen)}</td>
      <td>
        <select class="app-status app-status-${esc(app.status)}" aria-label="Status" onchange="updateApplication(${app.id}, null, this.value)">
          ${statusOptionsHtml(app.status)}
        </select>
      </td>
    </tr>`).join('');
}

function exportApplicationsCSV() {
  // A leading =+-@ would run as a formula when the file is opened in Excel.
  const cell = v => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [['Aplikasi', 'Company', 'Executable', 'Kategori', 'Devices', 'Eksekusi', 'Terakhir Terlihat', 'Status']]
    .concat(visibleApplications().map(a => [
      a.product_name || a.exe_name, a.company, a.exe_name,
      (allCategories.find(c => c.id === a.category_id) || {}).name, a.device_count, a.total_executions, a.last_seen, a.status]));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  link.download = 'applications.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

async function updateApplication(id, categoryValue, statusValue) {
  const row = document.querySelector(`tr[data-app-id="${id}"]`);
  const current = row ? {
    category_id: row.querySelector('td:nth-child(4) select').value || null,
    status: row.querySelector('td:nth-child(8) select').value,
  } : {};
  const body = {
    status: statusValue !== null ? statusValue : current.status,
    category_id: categoryValue !== null ? (categoryValue || null) : current.category_id,
  };
  if (body.category_id !== null) body.category_id = Number(body.category_id);
  try {
    await api('PATCH', `/applications/${id}`, body);
    loadApplications();
  } catch (e) {
    alert('Gagal update aplikasi: ' + e.message);
    loadApplications();
  }
}

// ── Software Tab ─────────────────────────────────────────────────────────────
const UPDATE_STATUS_LABEL = { up_to_date: 'Terbaru', update_available: 'Ada Update', unknown: 'Tidak Diketahui' };
const UPDATE_STATUS_BADGE = { up_to_date: 'badge-ok', update_available: 'badge-pending', unknown: 'badge-expired' };
const INSTALL_TYPE_LABEL = { msi: 'MSI', exe: 'EXE', mixed: 'Campuran' };

async function loadSoftware() {
  const tbody = document.getElementById('software-tbody');
  try {
    const params = new URLSearchParams();
    if (softwareSearch) params.set('search', softwareSearch);
    if (softwareFilterInstallType) params.set('install_type', softwareFilterInstallType);
    if (softwareFilterUpdateStatus) params.set('update_status', softwareFilterUpdateStatus);
    if (softwareFilterPlatform) params.set('platform', softwareFilterPlatform);
    const qs = params.toString() ? '?' + params.toString() : '';
    allSoftware = await api('GET', '/v1/software' + qs) || [];
    renderSoftware(allSoftware);
    document.getElementById('sw-total-pill').textContent = `${allSoftware.length.toLocaleString('id-ID')} Packages`;
    document.getElementById('sw-visible-count').textContent = `${allSoftware.length.toLocaleString('id-ID')} ditampilkan`;
  } catch (e) {
    console.error('loadSoftware:', e);
    if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="empty" style="color:#dc2626">Gagal memuat data: ${esc(e.message)}</td></tr>`;
  }
}

let softwareSearchTimer;
function applySoftwareSearch() {
  softwareSearch = document.getElementById('software-search').value.trim();
  loadSoftware();
}

function setSoftwareFilter(kind, value) {
  if (kind === 'installType') softwareFilterInstallType = value;
  else if (kind === 'updateStatus') softwareFilterUpdateStatus = value;
  else if (kind === 'platform') softwareFilterPlatform = value;

  const groupId = kind === 'installType' ? 'software-filter-install-type'
                : kind === 'updateStatus' ? 'software-filter-update-status'
                : 'software-filter-platform';
  document.querySelectorAll(`#${groupId} .filter-chip`).forEach(el => {
    el.classList.toggle('active', el.dataset.value === value);
  });
  loadSoftware();
}

function renderSoftware(items) {
  const tbody = document.getElementById('software-tbody');
  if (!items.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty">Tidak ada software pada filter ini</td></tr>';
    return;
  }
  tbody.innerHTML = items.map(sw => {
    const statusLabel = UPDATE_STATUS_LABEL[sw.update_status] || sw.update_status || '—';
    const installType = INSTALL_TYPE_LABEL[sw.install_type] || sw.install_type || '—';
    const actionBtn = sw.any_uninstall_supported
      ? `<button class="dp-log" onclick="confirmUninstall('${esc(sw.identity_key)}')">Uninstall</button>`
      : `<button class="dp-log" disabled title="Tidak ada mekanisme uninstall yang aman untuk software ini pada satu pun endpoint">Uninstall</button>`;
    return `
    <tr data-identity-key="${esc(sw.identity_key)}">
      <td class="sw-name" title="${esc(sw.name)}"><strong>${esc(sw.name)}</strong></td>
      <td class="pc-muted">${esc(sw.vendor || '—')}</td>
      <td class="pc-mono">${esc(sw.version || '—')}</td>
      <td class="pc-mono">${esc(sw.newest_update || '—')}</td>
      <td><span class="sw-pill sw-type-${esc(sw.install_type)}">${esc(installType)}</span></td>
      <td><span class="sw-pill sw-up-${esc(sw.update_status)}">${esc(statusLabel)}</span></td>
      <td class="pc-mono">${esc(sw.platform || '—')}</td>
      <td class="pc-mono dp-right"><a href="#" onclick="openSoftwareEndpoints('${esc(sw.identity_key)}');return false">${sw.endpoint_count}</a></td>
      <td class="dp-right">${actionBtn}</td>
    </tr>`;
  }).join('');
}

function exportSoftwareCSV() {
  // A leading =+-@ would run as a formula when the file is opened in Excel.
  const cell = v => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [['Name', 'Vendor', 'Version', 'Newest Update', 'Install Type', 'Update Status', 'Platform', 'Endpoints']]
    .concat(allSoftware.map(s => [s.name, s.vendor, s.version, s.newest_update, s.install_type, s.update_status, s.platform, s.endpoint_count]));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  link.download = 'software-inventory.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

// ── Software Endpoints Drill-down ───────────────────────────────────────────
async function openSoftwareEndpoints(identityKey) {
  const sw = allSoftware.find(s => s.identity_key === identityKey);
  document.getElementById('sw-endpoints-title').textContent = sw ? sw.name : 'Endpoints';
  const tbody = document.getElementById('sw-endpoints-tbody');
  tbody.innerHTML = '<tr><td colspan="6" class="empty">Memuat data…</td></tr>';
  document.getElementById('modal-software-endpoints').classList.add('open');
  try {
    const rows = await api('GET', `/v1/software/${encodeURIComponent(identityKey)}/endpoints`) || [];
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">Tidak ada endpoint</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(r => {
      const statusBadge = UPDATE_STATUS_BADGE[r.update_status] || 'badge-expired';
      const statusLabel = UPDATE_STATUS_LABEL[r.update_status] || r.update_status || '—';
      const actionBtn = r.uninstall_supported
        ? `<button class="btn-sm" onclick="confirmUninstall('${esc(identityKey)}', ['${esc(r.agent_id)}'])">Uninstall</button>`
        : `<button class="btn-sm" disabled title="${esc(r.uninstall_reason || 'Tidak didukung')}">Uninstall</button>`;
      return `
      <tr>
        <td>${esc(r.hostname)}</td>
        <td>${esc(r.display_version || '—')}</td>
        <td>${esc(r.arch || '—')}</td>
        <td>${esc(r.scope || '—')}</td>
        <td><span class="badge ${statusBadge}">${esc(statusLabel)}</span></td>
        <td>${actionBtn}</td>
      </tr>`;
    }).join('');
  } catch (e) {
    console.error('openSoftwareEndpoints:', e);
    tbody.innerHTML = `<tr><td colspan="6" class="empty" style="color:#dc2626">Gagal memuat data: ${esc(e.message)}</td></tr>`;
  }
}

function closeSoftwareEndpoints(event) {
  if (event && event.target.id !== 'modal-software-endpoints') return;
  document.getElementById('modal-software-endpoints').classList.remove('open');
}

// ── Software Uninstall ──────────────────────────────────────────────────────
// confirmUninstall(identityKey) from an aggregate row defaults the target
// list to every endpoint currently reporting this software that supports
// uninstall (fetched fresh, not from the possibly-stale aggregate row).
// confirmUninstall(identityKey, agentIds) from the endpoint drill-down modal
// targets exactly the one endpoint the admin clicked.
function confirmUninstall(identityKey, agentIdsOverride) {
  const sw = allSoftware.find(s => s.identity_key === identityKey);
  const title = 'Uninstall ' + (sw ? sw.name : identityKey);

  if (!agentIdsOverride) {
    document.getElementById('sw-uninstall-title').textContent = title;
    document.getElementById('sw-uninstall-target-list').innerHTML = '<li>Memuat daftar endpoint…</li>';
    swUninstallIdentityKey = identityKey;
    swUninstallTargets = [];
    document.getElementById('modal-software-uninstall-confirm').classList.add('open');

    api('GET', `/v1/software/${encodeURIComponent(identityKey)}/endpoints`).then(rows => {
      const supported = (rows || []).filter(r => r.uninstall_supported);
      swUninstallTargets = supported.map(r => r.agent_id);
      const list = document.getElementById('sw-uninstall-target-list');
      if (!supported.length) {
        list.innerHTML = '<li>Tidak ada endpoint dengan mekanisme uninstall yang didukung</li>';
        return;
      }
      list.innerHTML = supported.map(r => `<li>${esc(r.hostname)}</li>`).join('');
    }).catch(e => {
      document.getElementById('sw-uninstall-target-list').innerHTML =
        `<li style="color:#dc2626">Gagal memuat endpoint: ${esc(e.message)}</li>`;
    });
    return;
  }

  swUninstallIdentityKey = identityKey;
  swUninstallTargets = agentIdsOverride;
  document.getElementById('sw-uninstall-title').textContent = title;
  document.getElementById('sw-uninstall-target-list').innerHTML =
    agentIdsOverride.map(id => `<li>${esc(agentName(id))}</li>`).join('');
  document.getElementById('modal-software-uninstall-confirm').classList.add('open');
}

function closeSoftwareUninstallConfirm(event) {
  if (event && event.target.id !== 'modal-software-uninstall-confirm') return;
  document.getElementById('modal-software-uninstall-confirm').classList.remove('open');
}

async function executeUninstall() {
  if (!swUninstallIdentityKey || !swUninstallTargets.length) {
    alert('Tidak ada endpoint target.');
    return;
  }
  try {
    const result = await api('POST', '/v1/software/uninstall', {
      identity_key: swUninstallIdentityKey,
      agent_ids: swUninstallTargets,
    });
    closeSoftwareUninstallConfirm();
    const jobCount = (result.jobs || []).length;
    const skipCount = (result.skipped || []).length;
    let msg = `${jobCount} job uninstall dikirim.`;
    if (skipCount) {
      msg += ` ${skipCount} endpoint dilewati (lihat console untuk detail).`;
      console.warn('software uninstall skipped:', result.skipped);
    }
    alert(msg);
    loadSoftware();
  } catch (e) {
    alert('Gagal uninstall: ' + e.message);
  }
}

// ── Events Tab (Phase 2 — Module 7 Event Timeline) ───────────────────────────
let eventFilterType = '';

const EVENT_TYPE_LABEL = {
  usb_inserted: 'USB Terpasang', usb_removed: 'USB Dilepas',
  download_created: 'File Baru', download_deleted: 'File Dihapus',
  wallpaper_changed: 'Wallpaper Diubah', theme_changed: 'Tema Diubah',
  config_changed: 'Konfigurasi Berubah', software_installed: 'Software Terinstall',
  software_removed: 'Software Dihapus', software_updated: 'Software Diperbarui',
  exec_policy: 'Kebijakan Eksekusi',
  peripheral_connected: 'Perangkat Terpasang', peripheral_removed: 'Perangkat Terlepas',
};
function eventTypeLabel(type) { return EVENT_TYPE_LABEL[type] || type; }

// The design groups raw event types into a few categories. Anything not
// listed here (wifi_ssid_action and similar agent notes) counts as Konfigurasi.
const EVENT_CATEGORY = {
  usb_inserted: 'USB', usb_removed: 'USB', peripheral_connected: 'USB', peripheral_removed: 'USB',
  download_created: 'Download', download_deleted: 'Download',
  wallpaper_changed: 'Desktop', theme_changed: 'Desktop',
  software_installed: 'Instalasi', software_removed: 'Instalasi', software_updated: 'Instalasi',
  exec_policy: 'Eksekusi',
};
const eventCategory = type => EVENT_CATEGORY[type] || 'Konfigurasi';
let loadedEvents = [];

function eventDetail(e) {
  try { return JSON.stringify(JSON.parse(e.metadata)); } catch (_) { return e.metadata || ''; }
}

function visibleEvents() {
  const q = document.getElementById('events-search').value.trim().toLowerCase();
  return loadedEvents.filter(e =>
    (!eventFilterType || eventCategory(e.type) === eventFilterType) &&
    (!q || `${e.hostname || e.agent_id} ${eventTypeLabel(e.type)} ${eventDetail(e)}`.toLowerCase().includes(q)));
}

async function loadEvents() {
  const tbody = document.getElementById('events-tbody');
  try {
    loadedEvents = await api('GET', '/events?limit=200') || [];
    renderEvents();
  } catch (e) {
    console.error('loadEvents:', e);
    if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="empty" style="color:#dc2626">Gagal memuat data: ${esc(e.message)}</td></tr>`;
  }
}

function setEventFilter(cat) {
  eventFilterType = cat;
  document.querySelectorAll('#event-filter-tabs .filter-chip').forEach(el => {
    el.classList.toggle('active', el.dataset.cat === cat);
  });
  renderEvents();
}

function renderEvents() {
  const tbody = document.getElementById('events-tbody');
  const events = visibleEvents();
  document.getElementById('events-total-pill').textContent = `${loadedEvents.length} Events`;
  document.getElementById('events-count').textContent = `${events.length} ditampilkan`;
  if (!events.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">Belum ada event pada filter ini</td></tr>';
    return;
  }
  tbody.innerHTML = events.map(e => {
    const detail = eventDetail(e);
    return `
    <tr>
      <td class="pc-mono">${fmtTime(e.created_at)}</td>
      <td class="ev-host">${esc(e.hostname || e.agent_id)}</td>
      <td><strong class="ev-type">${esc(eventTypeLabel(e.type))}</strong></td>
      <td class="pc-mono ev-detail" title="${esc(detail)}">${esc(detail)}</td>
      <td><span class="ev-action ev-action-${esc(e.action)}">${esc(e.action)}</span></td>
    </tr>`;
  }).join('');
}

function exportEventsCSV() {
  // A leading =+-@ would run as a formula when the file is opened in Excel.
  const cell = v => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [['Waktu', 'PC', 'Tipe', 'Detail', 'Aksi']]
    .concat(visibleEvents().map(e => [e.created_at, e.hostname || e.agent_id, eventTypeLabel(e.type), eventDetail(e), e.action]));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  link.download = 'events.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

// ── Floor Map Tab (Layout Editor) ─────────────────────────────────────────
// Ported from the standalone prototype `index layout floor monitoring pc.html`
// as literally as possible (same drag-and-drop mechanics, multi-canvas/floor
// tabs, decorative object palette, edit mode, toast, generic confirm dialog).
// Only two things are adapted from the prototype:
//   1. The sidebar "Nodes" palette is populated from real registered agents
//      (allAgents, from GET /api/agents) instead of a generic dummy "PC"
//      template — see lmRenderPalette()/lmUnplacedAgents().
//   2. Clicking a placed PC reuses the dashboard's existing
//      openComputerModal()/#modal-computer-detail below (unchanged) instead
//      of the prototype's own dummy-telemetry modal.
// Layout (agent placements per floor) is persisted via the existing generic
// settings mechanism (GET/POST /api/settings, key "floor_map_layout"), the
// same pattern already used for wol_networks/blacklist — see lmSaveLayout()/
// lmLoadLayout().

let computers = [];
let currentComputerId = null;

const STATUS_META = {
  ONLINE_ACTIVE:  { label: 'Aktif' },
  ONLINE_IDLE:    { label: 'Idle' },
  ONLINE_UNUSED:  { label: 'Online (Tidak Dipakai)' },
  OFFLINE:        { label: 'Offline' },
  UNKNOWN:        { label: 'Tidak Diketahui' },
};

const CONNECTION_LABELS = { ethernet: 'LAN', wifi: 'WiFi' };

// The backend has no idle/session tracking, only online/offline + a live
// cpu reading, so activity level is approximated from CPU load rather than
// real usage telemetry.
function deriveStatus(agent) {
  if (agent.status !== 'online') return 'OFFLINE';
  if (agent.cpu === null || agent.cpu === undefined) return 'UNKNOWN';
  if (agent.cpu >= 8) return 'ONLINE_ACTIVE';
  if (agent.cpu > 0)  return 'ONLINE_IDLE';
  return 'ONLINE_UNUSED';
}

// Reshapes the real /api/agents list into the shape the computer-detail
// modal expects. Grid x/y placement is no longer computed here — real
// positions now come from the saved/dragged layout (see lmLayout below).
function mapAgentsToComputers(agents) {
  const sorted = [...agents].sort((a, b) => (a.hostname || '').localeCompare(b.hostname || ''));
  return sorted.map(ag => ({
    id: ag.id,
    name: ag.hostname || ag.id,
    status: deriveStatus(ag),
    hostname: ag.hostname,
    ip: ag.ip,
    cpu: ag.cpu,
    ram: ag.ram,
    session: null,
    idle: null,
    lastSeen: ag.last_seen,
    agentVersion: ag.agent_version,
    os: ag.windows_version || ag.os,
    connection: CONNECTION_LABELS[ag.current_network_mode] || '—',
  }));
}

function openComputerModal(id) {
  const c = computers.find(x => x.id === id);
  if (!c) return;
  currentComputerId = c.id;
  const cpuTxt = typeof c.cpu === 'number' ? c.cpu.toFixed(1) + '%' : '—';
  const ramTxt = typeof c.ram === 'number' ? c.ram.toFixed(1) + '%' : '—';
  document.getElementById('cd-title').textContent         = c.name;
  document.getElementById('cd-name').textContent          = c.name;
  document.getElementById('cd-hostname').textContent      = c.hostname || '—';
  document.getElementById('cd-status').textContent        = (STATUS_META[c.status] || {}).label || c.status;
  document.getElementById('cd-session').textContent       = c.session || 'Tidak tersedia';
  document.getElementById('cd-idle').textContent          = c.idle || 'Tidak tersedia';
  document.getElementById('cd-lastseen').textContent      = fmtTime(c.lastSeen);
  document.getElementById('cd-cpu').textContent            = cpuTxt;
  document.getElementById('cd-ram').textContent             = ramTxt;
  document.getElementById('cd-ip').textContent             = c.ip || '—';
  document.getElementById('cd-agent-version').textContent  = c.agentVersion || '—';
  document.getElementById('cd-os').textContent             = c.os || '—';
  document.getElementById('cd-connection').textContent     = c.connection || '—';
  document.getElementById('modal-computer-detail').classList.add('open');
}

function closeComputerModal(e) {
  if (e instanceof Event && e.target !== document.getElementById('modal-computer-detail')) return;
  document.getElementById('modal-computer-detail').classList.remove('open');
  currentComputerId = null;
}

async function sendComputerCommand(action, label) {
  if (!currentComputerId) return;
  const c = computers.find(x => x.id === currentComputerId);
  const name = c ? c.name : currentComputerId;
  if (!confirm(`Yakin ingin ${label} "${name}"?`)) return;
  try {
    await api('POST', '/v1/commands', { target: currentComputerId, action });
    closeComputerModal();
  } catch (e) {
    alert(`Gagal ${label}: ` + e.message);
  }
}

function restartComputer() {
  sendComputerCommand('restart', 'restart');
}

function shutdownComputer() {
  sendComputerCommand('shutdown', 'shutdown');
}

// ── Layout editor state (ported from the prototype's OBJECT_TYPES/canvases) ──
const LM_OBJECT_TYPES = {
  pc:        { icon: '🖥️', label: 'PC',              decorative: false },
  door:      { icon: '🚪', label: 'Entrance',         decorative: true  },
  stair:     { icon: '🪜', label: 'Stair',            decorative: true  },
  window:    { icon: '🪟', label: 'Window',           decorative: true  },
  printer:   { icon: '🖨️', label: 'Printer',          decorative: true  },
  bookshelf: { icon: '📚', label: 'Bookshelf',        decorative: true  },
  reception: { icon: '🛎️', label: 'Reception Desk',   decorative: true  },
  exit:      { icon: '🚨', label: 'Emergency Exit',   decorative: true  },
};
const LM_PALETTE_DECOR_TYPES = ['door', 'window', 'stair', 'printer', 'bookshelf', 'reception', 'exit'];

function lmDeepClone(x) { return JSON.parse(JSON.stringify(x)); }

let lmCanvasIdCounter = 0;
function lmMakeCanvas(name, layout) {
  lmCanvasIdCounter += 1;
  return { id: 'canvas-' + lmCanvasIdCounter, name, layout: layout || [] };
}

let lmCanvases = [ lmMakeCanvas('Ground Floor', []) ];
let lmActiveCanvasIndex = 0;
let lmLayout = lmCanvases[0].layout; // alias, always points at the active canvas's layout
let lmEditMode = false;
let lmDragState = null;      // { id, el, moved, offsetX, offsetY }
let lmSavedSnapshot = null;  // last successfully saved/loaded canvases, used by Reset
let lmLoaded = false;        // guards lmLoadLayout() from re-fetching every tab open
let lmConfirmResolve = null;

const fmMapEl         = document.getElementById('fm-map');
const fmSummaryEl     = document.getElementById('fm-summary');
const fmBtnEdit       = document.getElementById('fm-btn-edit');
const fmBtnSave       = document.getElementById('fm-btn-save');
const fmBtnReset      = document.getElementById('fm-btn-reset');
const fmSidebarEl     = document.getElementById('fm-sidebar');
const fmSidebarHintEl = document.getElementById('fm-sidebar-hint');
const fmPaletteListEl = document.getElementById('fm-palette-list');
const fmTabsListEl    = document.getElementById('fm-tabs-list');
const fmBtnAddCanvas  = document.getElementById('fm-btn-add-canvas');
const fmToastEl       = document.getElementById('fm-toast');
const fmConfirmOverlay   = document.getElementById('fm-confirm-overlay');
const fmConfirmMsgEl     = document.getElementById('fm-confirm-msg');
const fmConfirmOkBtn     = document.getElementById('fm-confirm-ok');
const fmConfirmCancelBtn = document.getElementById('fm-confirm-cancel');

// ── Cross-canvas PC uniqueness: an agent placed on any floor disappears
//    from the sidebar of every canvas until it's removed from the map. ──────
function lmPlacedAgentIds() {
  const set = new Set();
  lmCanvases.forEach(c => c.layout.forEach(o => { if (o.type === 'pc') set.add(o.refId); }));
  return set;
}
function lmUnplacedAgents() {
  const placed = lmPlacedAgentIds();
  return allAgents.filter(a => !placed.has(a.id));
}

// deriveStatus() can return UNKNOWN (agent online, no cpu sample yet), which
// has no slot in the layout editor's 4-state dot vocabulary. Bucketed into
// 'unused' since the agent is still online, just without an activity signal.
function lmStatusFromAgent(agent) {
  const s = deriveStatus(agent);
  if (s === 'ONLINE_ACTIVE') return 'online';
  if (s === 'ONLINE_IDLE')   return 'idle';
  if (s === 'OFFLINE')       return 'offline';
  return 'unused'; // ONLINE_UNUSED or UNKNOWN
}

// Generates the next free id for a decorative type, e.g. door-2, printer-3.
function lmGenerateId(type) {
  const nums = lmLayout
    .filter(o => o.type === type)
    .map(o => parseInt(String(o.id).replace(/^\D+-?/, ''), 10))
    .filter(n => !isNaN(n));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return type + '-' + next;
}

function lmRemoveObject(id) {
  const idx = lmLayout.findIndex(o => o.id === id);
  if (idx === -1) return;
  const obj = lmLayout[idx];
  const label = obj.type === 'pc' ? 'PC' : ((LM_OBJECT_TYPES[obj.type] || {}).label || obj.type);
  lmLayout.splice(idx, 1);
  lmRenderMap();
  lmRenderSummary();
  lmRenderPalette();
  lmShowToast(`${label} dihapus dari denah`);
}

// ── Render — map objects (data-driven, same as the prototype) ──────────────
function lmBuildObjectEl(obj) {
  const el = document.createElement('div');
  el.className = 'lm-map-object';
  el.dataset.id = obj.id;
  el.style.left = obj.x + 'px';
  el.style.top  = obj.y + 'px';
  if (obj.w) el.style.width  = obj.w + 'px';
  if (obj.h) el.style.height = obj.h + 'px';

  if (obj.type === 'pc') {
    const agent = allAgents.find(a => a.id === obj.refId);
    const status = agent ? lmStatusFromAgent(agent) : 'offline';
    const facing = obj.facing || 'up';
    el.classList.add('lm-pc', 'lm-status-' + status, 'lm-facing-' + facing);
    const label = agent ? esc(agent.hostname || agent.id) : '⚠ removed';
    el.title = agent ? agent.hostname : `Agent ${obj.refId} sudah tidak terdaftar`;
    el.innerHTML = `<span class="lm-id">${label}</span><span class="lm-light"><svg viewBox="0 0 677 369"><use href="#fm-pc-icon"></use></svg></span>
      <div class="lm-facing-controls">
        <button type="button" class="lm-facing-arrow lm-facing-arrow-up" data-dir="up" title="Hadap atas" aria-label="Hadap atas">▲</button>
        <button type="button" class="lm-facing-arrow lm-facing-arrow-right" data-dir="right" title="Hadap kanan" aria-label="Hadap kanan">▶</button>
        <button type="button" class="lm-facing-arrow lm-facing-arrow-down" data-dir="down" title="Hadap bawah" aria-label="Hadap bawah">▼</button>
        <button type="button" class="lm-facing-arrow lm-facing-arrow-left" data-dir="left" title="Hadap kiri" aria-label="Hadap kiri">◀</button>
      </div>`;
    el.addEventListener('click', () => {
      // A click that happens right after a drag shouldn't open the modal.
      if (lmDragState && lmDragState.moved) return;
      if (!lmEditMode && agent) openComputerModal(obj.refId);
    });

    // Facing arrows — appear on hover (CSS), rotate the icon to point the
    // way it was clicked. stopPropagation on pointerdown/click so this
    // never starts a drag or opens the detail modal underneath it. Facing
    // is local state (like x/y) until "Save Layout" is clicked, and works
    // whether edit mode is on or off — same as the prototype.
    el.querySelectorAll('.lm-facing-arrow').forEach(btn => {
      btn.addEventListener('pointerdown', e => e.stopPropagation());
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const dir = btn.dataset.dir;
        obj.facing = dir;
        el.classList.remove('lm-facing-up', 'lm-facing-down', 'lm-facing-left', 'lm-facing-right');
        el.classList.add('lm-facing-' + dir);
      });
    });
  } else {
    const meta = LM_OBJECT_TYPES[obj.type] || { icon: '❓', label: obj.type };
    el.classList.add('lm-deco', 'lm-type-' + obj.type);
    el.innerHTML = `<span class="lm-ico">${meta.icon}</span><span>${esc(meta.label)}</span>`;
  }

  // Delete badge — hidden by CSS outside edit mode.
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'lm-obj-delete';
  delBtn.title = 'Hapus';
  delBtn.setAttribute('aria-label', 'Hapus');
  delBtn.textContent = '×';
  delBtn.addEventListener('pointerdown', e => e.stopPropagation());
  delBtn.addEventListener('click', e => { e.stopPropagation(); lmRemoveObject(obj.id); });
  el.appendChild(delBtn);

  lmAttachDragHandlers(el, obj);
  return el;
}

function lmRenderMap() {
  fmMapEl.innerHTML = '';
  lmLayout.forEach(obj => fmMapEl.appendChild(lmBuildObjectEl(obj)));
}

// ── Summary dashboard — counts derived live from lmLayout + allAgents ──────
function lmRenderSummary() {
  const pcs = lmLayout.filter(o => o.type === 'pc');
  const counts = { online: 0, idle: 0, unused: 0, offline: 0 };
  pcs.forEach(o => {
    const agent = allAgents.find(a => a.id === o.refId);
    const status = agent ? lmStatusFromAgent(agent) : 'offline';
    counts[status] = (counts[status] || 0) + 1;
  });
  const onlineTotal = counts.online + counts.idle + counts.unused;

  const stats = [
    { cls: '',        num: pcs.length,     lbl: 'Total PC' },
    { cls: 'online',  num: onlineTotal,    lbl: 'Online' },
    { cls: 'active',  num: counts.online,  lbl: 'Aktif' },
    { cls: 'idle',    num: counts.idle,    lbl: 'Idle' },
    { cls: 'offline', num: counts.offline, lbl: 'Offline' },
  ];

  fmSummaryEl.innerHTML = stats.map(s => `
    <div class="lm-stat${s.cls ? ' lm-stat-' + s.cls : ''}">
      <div class="lm-num">${s.num}</div>
      <div class="lm-lbl">${s.lbl}</div>
    </div>
  `).join('');
}

// ── Canvases (multiple floor plans: switch, add, rename, delete) ───────────
function lmSwitchCanvas(index) {
  if (index === lmActiveCanvasIndex || index < 0 || index >= lmCanvases.length) return;
  lmActiveCanvasIndex = index;
  lmLayout = lmCanvases[lmActiveCanvasIndex].layout;
  lmRenderMap();
  lmRenderSummary();
  lmRenderPalette();
  lmRenderCanvasTabs();
}

function lmAddCanvas() {
  const canvas = lmMakeCanvas(`Lantai ${lmCanvases.length + 1}`, []);
  lmCanvases.push(canvas);
  lmActiveCanvasIndex = lmCanvases.length - 1;
  lmLayout = canvas.layout;
  lmRenderMap();
  lmRenderSummary();
  lmRenderPalette();
  lmRenderCanvasTabs();
  lmShowToast(`"${canvas.name}" dibuat — geser objek dari sidebar untuk mulai`);
}

function lmDeleteCanvas(index) {
  if (lmCanvases.length <= 1) return; // always keep at least one canvas
  const removed = lmCanvases[index];
  lmCanvases.splice(index, 1);
  if (lmActiveCanvasIndex >= lmCanvases.length) lmActiveCanvasIndex = lmCanvases.length - 1;
  else if (index < lmActiveCanvasIndex) lmActiveCanvasIndex -= 1;
  lmLayout = lmCanvases[lmActiveCanvasIndex].layout;
  lmRenderMap();
  lmRenderSummary();
  lmRenderPalette();
  lmRenderCanvasTabs();
  lmShowToast(`"${removed.name}" dihapus`);
}

function lmRenameCanvas(index, name) {
  const clean = name.trim();
  lmCanvases[index].name = clean || lmCanvases[index].name;
}

function lmRenderCanvasTabs() {
  fmTabsListEl.innerHTML = lmCanvases.map((c, i) => `
    <div class="lm-canvas-tab ${i === lmActiveCanvasIndex ? 'lm-active' : ''}" data-index="${i}">
      <span class="lm-tab-name" data-index="${i}">${esc(c.name)}</span>
      <button class="lm-tab-rename" data-index="${i}" title="Ganti nama canvas" aria-label="Ganti nama canvas">✎</button>
      ${lmCanvases.length > 1 ? `<button class="lm-tab-close" data-index="${i}" title="Hapus canvas" aria-label="Hapus canvas">×</button>` : ''}
    </div>
  `).join('');

  fmTabsListEl.querySelectorAll('.lm-canvas-tab').forEach(tabEl => {
    const idx = parseInt(tabEl.dataset.index, 10);
    tabEl.addEventListener('click', (e) => {
      if (e.target.closest('.lm-tab-close') || e.target.closest('.lm-tab-rename')) return;
      if (e.target.classList.contains('lm-tab-name') && e.target.isContentEditable) return;
      lmSwitchCanvas(idx);
    });
  });

  function startRenaming(nameEl) {
    nameEl.contentEditable = 'true';
    nameEl.focus();
    document.execCommand('selectAll', false, null);
  }

  fmTabsListEl.querySelectorAll('.lm-tab-name').forEach(nameEl => {
    const idx = parseInt(nameEl.dataset.index, 10);
    nameEl.addEventListener('dblclick', (e) => { e.stopPropagation(); startRenaming(nameEl); });
    nameEl.addEventListener('blur', () => {
      nameEl.contentEditable = 'false';
      lmRenameCanvas(idx, nameEl.textContent);
      nameEl.textContent = lmCanvases[idx].name;
    });
    nameEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); nameEl.blur(); }
      if (e.key === 'Escape') { nameEl.textContent = lmCanvases[idx].name; nameEl.blur(); }
    });
  });

  fmTabsListEl.querySelectorAll('.lm-tab-rename').forEach(btn => {
    const idx = parseInt(btn.dataset.index, 10);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (idx !== lmActiveCanvasIndex) lmSwitchCanvas(idx);
      const nameEl = fmTabsListEl.querySelector(`.lm-tab-name[data-index="${idx}"]`);
      if (nameEl) startRenaming(nameEl);
    });
  });

  fmTabsListEl.querySelectorAll('.lm-tab-close').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = parseInt(btn.dataset.index, 10);
      const ok = await lmAskConfirm(`Hapus "${lmCanvases[idx].name}"? Tindakan ini tidak bisa dibatalkan.`);
      if (ok) lmDeleteCanvas(idx);
    });
  });
}

// ── Drag & drop (manual, Pointer Events — no library). Only active in edit
//    mode: repositioning placed objects (lmAttachDragHandlers) and dragging
//    new items in from the sidebar palette (lmAttachPaletteDragHandlers). ──
function lmAttachDragHandlers(el, obj) {
  el.addEventListener('pointerdown', (e) => {
    if (!lmEditMode) return;
    e.preventDefault();

    const mapRect = fmMapEl.getBoundingClientRect();
    lmDragState = {
      id: obj.id,
      el,
      moved: false,
      offsetX: e.clientX - mapRect.left - obj.x,
      offsetY: e.clientY - mapRect.top  - obj.y,
    };
    el.setPointerCapture(e.pointerId);
    el.classList.add('lm-dragging');
  });

  el.addEventListener('pointermove', (e) => {
    if (!lmDragState || lmDragState.id !== obj.id) return;
    lmDragState.moved = true;

    const mapRect = fmMapEl.getBoundingClientRect();
    let newX = e.clientX - mapRect.left - lmDragState.offsetX;
    let newY = e.clientY - mapRect.top  - lmDragState.offsetY;

    const elW = el.offsetWidth, elH = el.offsetHeight;
    newX = Math.max(0, Math.min(newX, fmMapEl.clientWidth  - elW));
    newY = Math.max(0, Math.min(newY, fmMapEl.clientHeight - elH));

    obj.x = Math.round(newX);
    obj.y = Math.round(newY);
    el.style.left = obj.x + 'px';
    el.style.top  = obj.y + 'px';
  });

  const endDrag = (e) => {
    if (!lmDragState || lmDragState.id !== obj.id) return;
    el.classList.remove('lm-dragging');
    try { el.releasePointerCapture(e.pointerId); } catch (_) {}
    setTimeout(() => { lmDragState = null; }, 0);
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
}

function lmAddAgentAt(agentId, dropX, dropY) {
  const agent = allAgents.find(a => a.id === agentId);
  const defaultSize = 74; // matches CSS .lm-map-object.lm-pc sizing
  let x = Math.round(dropX - defaultSize / 2);
  let y = Math.round(dropY - defaultSize / 2);
  x = Math.max(0, Math.min(x, fmMapEl.clientWidth  - defaultSize));
  y = Math.max(0, Math.min(y, fmMapEl.clientHeight - defaultSize));

  lmLayout.push({ id: 'pc-' + agentId, type: 'pc', refId: agentId, x, y, facing: 'up' });
  lmRenderMap();
  lmRenderSummary();
  lmRenderPalette();
  lmShowToast(`${(agent && agent.hostname) || agentId} ditambahkan — geser untuk merapikan posisi, lalu Save Layout`);
}

function lmAddObjectAt(type, dropX, dropY) {
  const meta = LM_OBJECT_TYPES[type];
  const obj = { id: lmGenerateId(type), type, x: 0, y: 0 };
  if (type === 'window') { obj.w = 120; obj.h = 16; }

  const defaultSize = 70; // matches CSS .lm-map-object sizing
  const elW = obj.w || defaultSize;
  const elH = obj.h || defaultSize;
  let x = Math.round(dropX - elW / 2);
  let y = Math.round(dropY - elH / 2);
  x = Math.max(0, Math.min(x, fmMapEl.clientWidth  - elW));
  y = Math.max(0, Math.min(y, fmMapEl.clientHeight - elH));
  obj.x = x; obj.y = y;

  lmLayout.push(obj);
  lmRenderMap();
  lmRenderSummary();
  lmShowToast(`${meta.label} ditambahkan — geser untuk merapikan posisi, lalu Save Layout`);
}

function lmAttachPaletteDragHandlers(el, type, agentId) {
  el.addEventListener('pointerdown', (e) => {
    if (!lmEditMode) return;
    e.preventDefault();

    const meta = type === 'pc'
      ? { icon: '🖥️', label: (el.querySelector('.lm-lbl') || {}).textContent || 'PC' }
      : LM_OBJECT_TYPES[type];
    const ghost = document.createElement('div');
    ghost.className = 'lm-drag-ghost';
    ghost.innerHTML = `<span class="lm-ico">${meta.icon}</span><span>${esc(meta.label)}</span>`;
    ghost.style.left = e.clientX + 'px';
    ghost.style.top  = e.clientY + 'px';
    document.body.appendChild(ghost);
    el.classList.add('lm-dragging-source');

    const isOverMap = (ev) => {
      const r = fmMapEl.getBoundingClientRect();
      return ev.clientX >= r.left && ev.clientX <= r.right &&
             ev.clientY >= r.top  && ev.clientY <= r.bottom;
    };

    const onMove = (ev) => {
      ghost.style.left = ev.clientX + 'px';
      ghost.style.top  = ev.clientY + 'px';
      fmMapEl.classList.toggle('lm-drop-ready', isOverMap(ev));
    };

    const onUp = (ev) => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
      ghost.remove();
      el.classList.remove('lm-dragging-source');
      fmMapEl.classList.remove('lm-drop-ready');

      if (isOverMap(ev)) {
        const r = fmMapEl.getBoundingClientRect();
        if (type === 'pc') lmAddAgentAt(agentId, ev.clientX - r.left, ev.clientY - r.top);
        else lmAddObjectAt(type, ev.clientX - r.left, ev.clientY - r.top);
      }
    };

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
  });
}

// ── Sidebar palette — "Nodes" (real unplaced agents) + "Room Objects"
//    (generic decorative templates, unlimited, not DB-backed). ─────────────
function lmRenderPalette() {
  const unplaced = lmUnplacedAgents();
  const nodesHtml = unplaced.length
    ? unplaced.map(agent => `
        <div class="lm-palette-item" data-type="pc" data-agent-id="${esc(agent.id)}">
          <span class="lm-node-dot lm-dot-${lmStatusFromAgent(agent)}"></span>
          <span class="lm-lbl">${esc(agent.hostname || agent.id)}</span>
        </div>
      `).join('')
    : `<p class="lm-palette-empty">Semua PC sudah ditaruh di denah</p>`;

  const decorHtml = LM_PALETTE_DECOR_TYPES.map(type => {
    const meta = LM_OBJECT_TYPES[type];
    return `<div class="lm-palette-item" data-type="${type}">
      <span class="lm-ico">${meta.icon}</span><span class="lm-lbl">${meta.label}</span>
    </div>`;
  }).join('');

  fmPaletteListEl.innerHTML = `
    <div class="lm-palette-group">
      <p class="lm-group-lbl">Nodes</p>
      ${nodesHtml}
    </div>
    <div class="lm-palette-group">
      <p class="lm-group-lbl">Room Objects</p>
      ${decorHtml}
    </div>
  `;

  fmPaletteListEl.querySelectorAll('.lm-palette-item').forEach(el => {
    lmAttachPaletteDragHandlers(el, el.dataset.type, el.dataset.agentId || null);
  });
}

// ── Edit mode toggle ─────────────────────────────────────────────────────
function lmSetEditMode(on) {
  lmEditMode = on;
  fmMapEl.classList.toggle('lm-edit-mode', lmEditMode);
  fmBtnEdit.classList.toggle('lm-active', lmEditMode);
  fmBtnEdit.textContent = lmEditMode ? 'Keluar Mode Edit' : 'Edit Layout';
  fmSidebarEl.classList.toggle('lm-disabled', !lmEditMode);
  fmSidebarHintEl.textContent = lmEditMode
    ? 'Geser item ke denah'
    : 'Aktifkan Edit Layout untuk menambah objek';
}
fmBtnEdit.addEventListener('click', () => lmSetEditMode(!lmEditMode));
fmBtnAddCanvas.addEventListener('click', lmAddCanvas);

// ── Save / Load / Reset — persisted via the existing generic settings
//    mechanism (GET/POST /api/settings), same pattern as wol_networks. ─────
async function lmSaveLayout() {
  // IMPORTANT: must be a top-level JSON array (not { canvases: [...] }) —
  // POST /api/settings only properly re-serializes string/array values;
  // anything else falls back to Go's fmt.Sprintf("%v", ...), which is not
  // valid JSON. This mirrors the existing wol_networks convention exactly.
  const payload = lmCanvases.map(c => ({
    id: c.id,
    name: c.name,
    layout: c.layout.map(o => o.type === 'pc'
      ? { id: o.id, type: 'pc', refId: o.refId, x: o.x, y: o.y, facing: o.facing || 'up' }
      : o),
  }));
  try {
    await api('POST', '/settings', { floor_map_layout: payload });
    lmSavedSnapshot = lmDeepClone(payload);
    lmShowToast('Layout disimpan');
  } catch (e) {
    lmShowToast('Gagal menyimpan layout: ' + e.message);
  }
}

// The prototype's hardcoded sample layout (dummy PC-01..PC-20) isn't
// meaningful here since PCs are real registered agents, so "Reset" now means
// "revert the active canvas to its state at the last successful save/load"
// instead of a fixed sample.
function lmResetLayout() {
  const current = lmCanvases[lmActiveCanvasIndex];
  const saved = (lmSavedSnapshot || []).find(c => c.id === current.id);
  current.layout = lmDeepClone(saved ? saved.layout : []);
  lmLayout = current.layout;
  lmRenderMap();
  lmRenderSummary();
  lmRenderPalette();
  lmShowToast(`"${current.name}" dikembalikan ke kondisi tersimpan terakhir`);
}
fmBtnSave.addEventListener('click', lmSaveLayout);
fmBtnReset.addEventListener('click', lmResetLayout);

async function lmLoadLayout() {
  try {
    const s = await api('GET', '/settings');
    let saved = [];
    try { saved = JSON.parse(s.floor_map_layout || '[]'); } catch (_) { saved = []; }
    if (!Array.isArray(saved) || !saved.length) {
      saved = [{ id: 'canvas-1', name: 'Ground Floor', layout: [] }];
    }
    lmCanvases = saved.map(c => ({ id: c.id, name: c.name, layout: Array.isArray(c.layout) ? c.layout : [] }));
    lmCanvasIdCounter = lmCanvases.reduce((max, c) => {
      const n = parseInt(String(c.id).replace(/^\D+-?/, ''), 10);
      return isNaN(n) ? max : Math.max(max, n);
    }, 0);
    lmActiveCanvasIndex = 0;
    lmLayout = lmCanvases[0].layout;
    lmSavedSnapshot = lmDeepClone(lmCanvases.map(c => ({ id: c.id, name: c.name, layout: c.layout })));
  } catch (e) {
    console.error('lmLoadLayout:', e);
    lmCanvases = [ lmMakeCanvas('Ground Floor', []) ];
    lmActiveCanvasIndex = 0;
    lmLayout = lmCanvases[0].layout;
    lmSavedSnapshot = [];
  }
  lmLoaded = true;
}

function lmShowToast(msg) {
  fmToastEl.textContent = msg;
  fmToastEl.classList.add('lm-show');
  clearTimeout(lmShowToast._t);
  lmShowToast._t = setTimeout(() => fmToastEl.classList.remove('lm-show'), 2200);
}

// ---- Generic confirm dialog (Promise-based, replaces window.confirm —
// used for destructive actions like deleting a canvas). ----
function lmAskConfirm(message) {
  fmConfirmMsgEl.textContent = message;
  fmConfirmOverlay.classList.add('lm-show');
  return new Promise(resolve => { lmConfirmResolve = resolve; });
}
function lmCloseConfirm(result) {
  if (!fmConfirmOverlay.classList.contains('lm-show')) return;
  fmConfirmOverlay.classList.remove('lm-show');
  if (lmConfirmResolve) { lmConfirmResolve(result); lmConfirmResolve = null; }
}
fmConfirmOkBtn.addEventListener('click', () => lmCloseConfirm(true));
fmConfirmCancelBtn.addEventListener('click', () => lmCloseConfirm(false));
fmConfirmOverlay.addEventListener('click', (e) => { if (e.target === fmConfirmOverlay) lmCloseConfirm(false); });

// ── Poll-cycle refresh — patches only the already-rendered placed-PC cards
//    in place (status dot + hostname/removed label), no full re-render, so
//    100+ cards aren't recreated every 10s tick (mirrors the old
//    updateComputer() pattern) and an in-progress drag isn't disrupted. ────
function lmRefreshPlacedPcVisuals() {
  fmMapEl.querySelectorAll('.lm-map-object.lm-pc').forEach(el => {
    const obj = lmLayout.find(o => o.id === el.dataset.id);
    if (!obj) return;
    const agent = allAgents.find(a => a.id === obj.refId);
    const status = agent ? lmStatusFromAgent(agent) : 'offline';
    el.className = el.className.replace(/\blm-status-\S+/, '').trim() + ' lm-status-' + status;
    const idEl = el.querySelector('.lm-id');
    if (idEl) idEl.textContent = agent ? (agent.hostname || agent.id) : '⚠ removed';
    el.title = agent ? agent.hostname : `Agent ${obj.refId} sudah tidak terdaftar`;
  });
}

async function loadFloorMap() {
  try {
    await loadAgents();
    computers = mapAgentsToComputers(allAgents);
    if (!lmLoaded) {
      await lmLoadLayout();
      lmRenderCanvasTabs();
      lmRenderMap();
    }
    lmRefreshPlacedPcVisuals();
    lmRenderPalette();
    lmRenderSummary();
  } catch (e) {
    console.error('loadFloorMap:', e);
    lmShowToast('Gagal memuat denah: ' + e.message);
  }
}

// ── Policy Rules Modal (Phase 2 — Module 8 Policy Engine) ────────────────────

async function openPolicyRules() {
  document.getElementById('modal-policy-rules').classList.add('open');
  if (!allCategories.length) {
    try { allCategories = await api('GET', '/categories') || []; } catch (_) { /* ignore */ }
  }
  const catSelect = document.getElementById('pr-category');
  catSelect.innerHTML = '<option value="">— Semua kategori —</option>' +
    allCategories.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  document.getElementById('pr-app-status').innerHTML =
    '<option value="">— Semua status —</option>' + statusOptionsHtml('');
  loadPolicyRules();
}

function closePolicyRules(e) {
  if (e instanceof Event && e.target !== document.getElementById('modal-policy-rules')) return;
  document.getElementById('modal-policy-rules').classList.remove('open');
}

async function loadPolicyRules() {
  const tbody = document.getElementById('policy-rules-tbody');
  try {
    const rules = await api('GET', '/policy-rules');
    renderPolicyRules(rules || []);
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty" style="color:#dc2626">${esc(e.message)}</td></tr>`;
  }
}

function resetPolicyForm() {
  ['pr-name', 'pr-event-type', 'pr-extension', 'pr-location', 'pr-device-group', 'pr-category', 'pr-app-status', 'pr-action']
    .forEach(id => { document.getElementById(id).value = id === 'pr-action' ? 'log' : ''; });
}

function renderPolicyRules(rules) {
  const tbody = document.getElementById('policy-rules-tbody');
  document.getElementById('pr-count').textContent = `${rules.length} ${rules.length === 1 ? 'Rule' : 'Rules'}`;
  if (!rules.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="empty">Belum ada policy rule</td></tr>';
    return;
  }
  const catName = id => (allCategories.find(c => c.id === id) || {}).name || '—';
  tbody.innerHTML = rules.map(r => `
    <tr>
      <td><strong>${esc(r.name)}</strong></td>
      <td class="pc-mono">${esc(r.event_type || '—')}</td>
      <td class="pc-muted">${r.category_id ? esc(catName(r.category_id)) : '—'}</td>
      <td class="pc-muted">${r.app_status ? esc(APP_STATUS_LABEL[r.app_status] || r.app_status) : '—'}</td>
      <td class="pc-mono">${esc(r.file_extension || '—')}</td>
      <td class="pc-mono">${esc(r.execution_location || '—')}</td>
      <td class="pc-muted">${esc(r.device_group || '—')}</td>
      <td><span class="ev-action pr-act-${esc(r.action)}">${esc(r.action)}</span></td>
      <td class="dp-right">
        <input type="checkbox" ${r.enabled ? 'checked' : ''}
          onchange="togglePolicyRuleEnabled(${r.id}, this.checked, ${JSON.stringify(r).replace(/"/g,'&quot;')})">
      </td>
      <td class="dp-right"><button class="pr-del" onclick="deletePolicyRule(${r.id})">Hapus</button></td>
    </tr>`).join('');
}

async function createPolicyRule() {
  const name = document.getElementById('pr-name').value.trim();
  if (!name) { alert('Nama rule wajib diisi'); return; }
  const categoryVal = document.getElementById('pr-category').value;
  const body = {
    name,
    event_type: document.getElementById('pr-event-type').value.trim(),
    category_id: categoryVal ? Number(categoryVal) : null,
    app_status: document.getElementById('pr-app-status').value,
    file_extension: document.getElementById('pr-extension').value.trim(),
    execution_location: document.getElementById('pr-location').value.trim(),
    device_group: document.getElementById('pr-device-group').value.trim(),
    action: document.getElementById('pr-action').value,
    enabled: true,
  };
  try {
    await api('POST', '/policy-rules', body);
    document.getElementById('pr-name').value = '';
    document.getElementById('pr-event-type').value = '';
    document.getElementById('pr-extension').value = '';
    document.getElementById('pr-location').value = '';
    document.getElementById('pr-device-group').value = '';
    loadPolicyRules();
  } catch (e) {
    alert('Gagal tambah rule: ' + e.message);
  }
}

async function togglePolicyRuleEnabled(id, enabled, rule) {
  try {
    await api('PATCH', `/policy-rules/${id}`, { ...rule, enabled });
  } catch (e) {
    alert('Gagal update rule: ' + e.message);
    loadPolicyRules();
  }
}

async function deletePolicyRule(id) {
  if (!confirm('Hapus policy rule ini?')) return;
  try {
    await api('DELETE', `/policy-rules/${id}`);
    loadPolicyRules();
  } catch (e) {
    alert('Gagal hapus rule: ' + e.message);
  }
}

// ── Agent Logs Modal ────────────────────────────────────────────────────────
async function openAgentLogs(id, hostname) {
  document.getElementById('agent-logs-title').textContent = 'Log Agent — ' + hostname;
  document.getElementById('modal-agent-logs').classList.add('open');
  const el = document.getElementById('agent-logs-content');
  el.textContent = 'Memuat…';
  try {
    const data = await api('GET', '/agents/' + id + '/logs');
    el.textContent = data.lines || '(log kosong)';
  } catch (e) {
    el.textContent = 'Error: ' + e.message;
  }
}

function closeAgentLogs(e) {
  if (e instanceof Event && e.target !== document.getElementById('modal-agent-logs')) return;
  document.getElementById('modal-agent-logs').classList.remove('open');
}

// ── Keyboard shortcuts ──────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeSettings();
    closeAgentLogs();
    closePolicyRules();
    closeComputerModal();
    lmCloseConfirm(false);
  }
});

// ── Init ───────────────────────────────────────────────────────────────────
(async function init() {
  document.body.classList.toggle('rail-open', localStorage.getItem('rail_open') === '1');

  // support Enter key on login form
  ['login-user', 'login-pass'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  });

  if (!getToken()) {
    showLogin();
    return;
  }
  const btn = document.getElementById('btn-logout');
  if (btn) btn.style.display = '';
  await loadAgents();
  refreshTimer = setInterval(loadAgents, 10000);
})();
