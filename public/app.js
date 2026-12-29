// Game Server Manager dashboard.
// Vanilla JS, no framework. All server-supplied text is inserted with
// textContent only — never innerHTML — so nothing from the API can
// inject markup.

const $ = (s) => document.querySelector(s);

let me = null; // {id, username, role} when logged in, else null
let oauthEnabled = false;
let cloudNotConfigured = false;

const TZ = 'America/Chicago';
// Docker container names may be mixed-case (e.g. My_Server);
// the manager's own server slug is derived lowercase server-side.
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

// ---------- small DOM helpers ----------

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function showNotice(msg, isError) {
  const n = $('#notice');
  n.textContent = msg;
  n.classList.remove('hidden');
  n.classList.toggle('error', !!isError);
}

function hideNotice() {
  $('#notice').classList.add('hidden');
}

function showFieldError(node, msg) {
  node.textContent = msg;
  node.classList.remove('hidden');
}

function hideFieldError(node) {
  node.textContent = '';
  node.classList.add('hidden');
}

// ---------- formatting (America/Chicago) ----------

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-US', {
    timeZone: TZ, month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

function fmtBytes(n) {
  if (n === null || n === undefined || n === '') return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n);
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1024 * 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
  return (v / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function fmtUptime(u) {
  if (u === null || u === undefined || u === '') return '—';
  if (typeof u === 'number') {
    const s = Math.floor(u);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h ' + m + 'm';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  }
  return String(u);
}

function fmtPct(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') return v.toFixed(1) + '%';
  return String(v);
}

// ---------- API ----------

class ApiError extends Error {
  constructor(status, message) {
    super(message || ('HTTP ' + status));
    this.status = status;
  }
}

async function api(path, opts = {}) {
  // Every mutating call is sent as JSON: the server refuses non-JSON
  // mutations (cross-site request protection), even ones with no body.
  const method = String(opts.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    opts = { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } };
  }
  let r;
  try {
    r = await fetch(path, opts);
  } catch (e) {
    throw new ApiError(0, 'Network error reaching ' + path);
  }
  let data = null;
  const text = await r.text().catch(() => '');
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!r.ok) {
    const msg = (data && (data.error || data.message))
      || text || ('HTTP ' + r.status);
    throw new ApiError(r.status, msg);
  }
  return data;
}

// GET that returns null on any failure instead of throwing (for /api/me,
// /api/oauth/config, where 401 / 404 just means "not available").
async function apiOrNull(path) {
  try {
    return await api(path);
  } catch {
    return null;
  }
}

// ---------- roles ----------
// Not logged in (401, or OAuth disabled): show every button, per the
// contract — a click that needs login will 401 and we show "Login required".
function can(action) {
  if (!me) return true;
  const role = me.role || 'viewer';
  if (role === 'admin') return true;
  if (role === 'operator') {
    return ['start', 'stop', 'pause', 'resume', 'restart', 'backup', 'cloud-sync'].includes(action);
  }
  return false; // viewer: read-only
}

function roleLabel() {
  return me ? (me.role || 'viewer') : null;
}

// ---------- status ----------

function statusInfo(s) {
  const failures = Number(s.consecutive_failures) || 0;
  if (s.enabled === false) return { dot: 'disabled', label: 'Disabled' };
  if (s.state === 'failed' || failures >= 6) return { dot: 'failed', label: 'Failing' };
  if (s.state === 'starting' || (s.state === 'running' && failures > 0)) {
    return { dot: 'warn', label: s.state === 'starting' ? 'Starting' : 'Health failing' };
  }
  if (s.state === 'running') return { dot: 'ok', label: 'Running' };
  if (s.state === 'paused') return { dot: 'stopped', label: 'Paused' };
  if (s.state === 'stopped') return { dot: 'stopped', label: 'Stopped' };
  return { dot: 'stopped', label: s.state ? String(s.state) : 'Unknown' };
}

function lastBackupText(s) {
  // The API sends last_backup_at (a string); older code read last_backup.
  // Accept both so the card actually shows the time after a backup.
  const b = s.last_backup || s.last_backup_at;
  if (!b) return '—';
  let time = '—';
  let size = '';
  let cloud = null;
  if (typeof b === 'string') {
    time = fmtTime(b);
  } else if (typeof b === 'object') {
    time = fmtTime(b.created_at || b.time || b.at);
    if (b.size_bytes !== undefined && b.size_bytes !== null) size = ' · ' + fmtBytes(b.size_bytes);
    else if (b.size) size = ' · ' + String(b.size);
    cloud = b.cloud_synced || b.cloud_synced_at ? true : (b.cloud_path ? true : false);
  }
  if (cloud === null) cloud = s.last_backup_cloud ?? !!s.cloud_synced;
  // Plain words, not a symbol: 'cloud —' read as ambiguous (no cloud?
  // unknown? not synced?). The backup is either on this box only or
  // also in the cloud.
  return time + size + ' · ' + (cloud ? 'backed up to cloud' : 'local only');
}

// ---------- actions ----------

async function doServerAction(server, action, btn, body) {
  const name = server.name;
  const paths = {
    start: 'start', stop: 'stop', pause: 'pause', resume: 'resume',
    restart: 'restart', update: 'update', 'update-check': 'update/check',
    backup: 'backup', 'cloud-sync': 'cloud-sync',
  };
  const path = '/api/servers/' + encodeURIComponent(name) + '/' + paths[action];
  if (btn) { btn.disabled = true; }
  try {
    const res = await api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const msg = (res && (res.message || res.summary || res.note || res.text))
      || (action + ' requested for ' + (server.title || name));
    showNotice(msg, false);
    await loadServersOnly();
  } catch (e) {
    if (e.status === 401) {
      showNotice('Login required — log in to ' + action + ' this server.', true);
    } else if ((e.status === 403 || e.status === 503) && action === 'cloud-sync') {
      cloudNotConfigured = true;
      $('#cloudNote').classList.remove('hidden');
      showNotice('Cloud backup is not configured — local backups only.', true);
      await loadServersOnly();
    } else {
      showNotice(action + ' failed: ' + e.message, true);
    }
  } finally {
    if (btn) { btn.disabled = false; }
  }
}

function actionButton(label, action, server, opts) {
  const btn = el('button', null, label);
  btn.type = 'button';
  const allowed = can(action === 'update-check' ? 'update' : action);
  if (!allowed) {
    btn.disabled = true;
    btn.title = 'Requires a higher role (' + (roleLabel() || 'not logged in') + ')';
  }
  if (opts && opts.danger) btn.classList.add('danger');
  if (opts && opts.title) btn.title = opts.title;
  btn.addEventListener('click', () => {
    if (opts && opts.onClick) { opts.onClick(btn); return; }
    if (action === 'update' && Number(server.players) > 0) {
      const ok = window.confirm(
        'A player is online on ' + (server.title || server.name) +
        '. Update anyway? A pre-update backup will be taken first.');
      if (!ok) return;
      // The server refuses an update with players online unless told the
      // user confirmed it.
      doServerAction(server, action, btn, { confirm: true });
      return;
    }
    doServerAction(server, action, btn);
  });
  return btn;
}

// ---------- server cards ----------

function metaItem(label, value) {
  const span = el('span');
  span.appendChild(document.createTextNode(label + ' '));
  span.appendChild(el('b', null, value));
  return span;
}

function renderServers(servers) {
  const wrap = $('#servers');
  wrap.textContent = '';
  if (!servers.length) {
    wrap.appendChild(el('p', 'muted', me ? 'No servers yet. Import an existing container or deploy a new one below.' : 'No servers yet.'));
    return;
  }
  for (const s of servers) {
    const card = el('div', 'card');
    const info = statusInfo(s);
    const failures = Number(s.consecutive_failures) || 0;

    const top = el('div', 'card-top');
    top.appendChild(el('span', 'dot ' + info.dot));
    top.appendChild(el('h2', null, s.title || s.name));
    if (s.game) top.appendChild(el('span', 'badge', s.game));
    top.appendChild(el('span', 'badge', info.label));
    if (failures > 0) top.appendChild(el('span', 'badge warn', 'failing ×' + failures));
    if (s.enabled === false) top.appendChild(el('span', 'badge', 'disabled'));
    card.appendChild(top);

    const meta = el('div', 'meta');
    const players = (s.players === null || s.players === undefined) ? '—' : String(s.players) + ' online';
    meta.appendChild(metaItem('Players', players));
    meta.appendChild(metaItem('Session', s.session ? String(s.session) : '—'));
    meta.appendChild(metaItem('Uptime', fmtUptime(s.uptime)));
    meta.appendChild(metaItem('CPU', fmtPct(s.cpu)));
    meta.appendChild(metaItem('RAM', s.mem !== null && s.mem !== undefined && s.mem !== '' ? String(s.mem) : '—'));
    meta.appendChild(metaItem('Version', s.version ? String(s.version) : '—'));
    meta.appendChild(metaItem('Last backup', lastBackupText(s)));
    meta.appendChild(metaItem('Next idle check', fmtTime(s.next_idle_check)));
    meta.appendChild(metaItem('Failures', String(failures)));
    meta.appendChild(metaItem('Idle timeout', (s.idle_timeout_hours !== null && s.idle_timeout_hours !== undefined)
      ? String(s.idle_timeout_hours) + 'h' : '—'));
    meta.appendChild(metaItem('Update mode', s.update_mode ? String(s.update_mode) : '—'));
    card.appendChild(meta);

    const actions = el('div', 'actions');
    actions.appendChild(actionButton('Start', 'start', s));
    actions.appendChild(actionButton('Stop — manager will restart it if it stays down', 'stop', s));
    if (s.state === 'paused') {
      actions.appendChild(actionButton('Resume', 'resume', s));
    } else {
      actions.appendChild(actionButton('Pause — stays down until you start it', 'pause', s));
    }
    actions.appendChild(actionButton('Restart', 'restart', s));
    actions.appendChild(actionButton('Update', 'update', s));
    actions.appendChild(actionButton('Check for update', 'update-check', s, {
      onClick: async (btn) => {
        btn.disabled = true;
        try {
          const res = await api('/api/servers/' + encodeURIComponent(s.name) + '/update/check', { method: 'POST' });
          const avail = res && (res.update_available !== undefined ? res.update_available : res.available);
          const ver = res && (res.version || res.latest_version || res.latest);
          let checkMsg;
          if (avail === true) {
            checkMsg = 'Update available' + (ver ? ': ' + ver : '') + '.';
            if (res.applies_automatically === false) {
              checkMsg += ' This container was imported: Update restarts it (game files update), and the new image is applied from Unraid\'s Docker page.';
            }
          }
          else if (avail === false) checkMsg = 'Up to date' + (ver ? ' (' + ver + ')' : '') + '.';
          else checkMsg = (res && (res.message || res.summary)) || 'Update check done.';
          showNotice(checkMsg, false);
        } catch (e) {
          showNotice(e.status === 401 ? 'Login required — log in to check for updates.' : 'Update check failed: ' + e.message, true);
        } finally { btn.disabled = false; }
      },
    }));
    actions.appendChild(actionButton('Backup now', 'backup', s));
    if (!cloudNotConfigured) {
      actions.appendChild(actionButton('Cloud sync now', 'cloud-sync', s));
    }
    actions.appendChild(actionButton('Restore', 'restore', s, { onClick: () => openRestoreDialog(s) }));
    const histBtn = el('button', null, 'Event history');
    histBtn.type = 'button';
    actions.appendChild(histBtn);
    if (can('settings')) {
      const setBtn = el('button', null, 'Settings');
      setBtn.type = 'button';
      actions.appendChild(setBtn);
      setBtn.addEventListener('click', () => settingsBox.classList.toggle('hidden'));
    }
    const enableBtn = el('button', null, s.enabled === false ? 'Enable' : 'Disable');
    enableBtn.type = 'button';
    if (!can('settings')) {
      enableBtn.disabled = true;
      enableBtn.title = 'Requires admin';
    }
    enableBtn.addEventListener('click', async () => {
      enableBtn.disabled = true;
      try {
        await api('/api/servers/' + encodeURIComponent(s.name) + '/enabled', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: s.enabled === false }),
        });
        await loadServersOnly();
      } catch (e) {
        showNotice(e.status === 401 ? 'Login required.' : 'Could not change enabled state: ' + e.message, true);
        enableBtn.disabled = false;
      }
    });
    actions.appendChild(enableBtn);
    if (can('delete')) {
      actions.appendChild(actionButton('Delete', 'delete', s, {
        danger: true,
        onClick: () => openDeleteDialog(s),
      }));
    }
    card.appendChild(actions);

    // Settings form (admin only): idle timeout + update mode.
    const settingsBox = el('div', 'settings-form hidden');
    if (can('settings')) {
      const row = el('div', 'row');
      const idleLabel = el('label', null, 'Idle timeout (hours)');
      const idleInput = document.createElement('input');
      idleInput.type = 'number';
      idleInput.min = '1';
      idleInput.step = '1';
      idleInput.value = (s.idle_timeout_hours !== null && s.idle_timeout_hours !== undefined)
        ? String(s.idle_timeout_hours) : '48';
      idleLabel.appendChild(idleInput);
      const modeLabel = el('label', null, 'Update mode');
      const modeSelect = document.createElement('select');
      for (const v of ['scheduled', 'manual']) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = v === 'scheduled' ? 'scheduled (weekly, only when empty)' : 'manual only';
        if (s.update_mode === v) opt.selected = true;
        modeSelect.appendChild(opt);
      }
      modeLabel.appendChild(modeSelect);
      row.appendChild(idleLabel);
      row.appendChild(modeLabel);
      settingsBox.appendChild(row);
      // Admin password row: set it here after deploy. The deploy form
      // only sends the password to the game container; the manager never
      // keeps it, so without this field it has nothing to log in with.
      // Blank keeps the current password; the checkbox removes it.
      const pwRow = el('div', 'row');
      const pwLabel = el('label', null, 'Admin password');
      const pwInput = document.createElement('input');
      pwInput.type = 'password';
      pwInput.autocomplete = 'new-password';
      pwInput.placeholder = s.admin_password_set ? 'Set — leave blank to keep' : 'Not set';
      pwLabel.appendChild(pwInput);
      const clearLabel = el('label', null, 'Clear admin password');
      const clearInput = document.createElement('input');
      clearInput.type = 'checkbox';
      clearLabel.appendChild(clearInput);
      pwRow.appendChild(pwLabel);
      pwRow.appendChild(clearLabel);
      settingsBox.appendChild(pwRow);
      settingsBox.appendChild(el('p', null, s.admin_password_set
        ? 'Admin password is set — the game saves before a stop, restart, update or restore. Backups copy its last save.'
        : 'No admin password set — the game is not asked to save before a stop, restart, update or restore, so the world relies on autosave.'));
      const setErr = el('p', 'error hidden');
      setErr.setAttribute('role', 'alert');
      settingsBox.appendChild(setErr);
      const saveBtn = el('button', null, 'Save settings');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', async () => {
        const hours = Number(idleInput.value);
        if (!Number.isFinite(hours) || hours < 1 || !Number.isInteger(hours)) {
          showFieldError(setErr, 'Idle timeout must be a whole number of hours, at least 1.');
          return;
        }
        hideFieldError(setErr);
        saveBtn.disabled = true;
        try {
          const body = { idle_timeout_hours: hours, update_mode: modeSelect.value };
          if (clearInput.checked) body.admin_password = '';
          else if (pwInput.value) body.admin_password = pwInput.value;
          await api('/api/servers/' + encodeURIComponent(s.name) + '/settings', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          showNotice('Settings saved for ' + (s.title || s.name) + '.', false);
          await loadServersOnly();
        } catch (e) {
          showNotice(e.status === 401 ? 'Login required.' : 'Could not save settings: ' + e.message, true);
          saveBtn.disabled = false;
        }
      });
      const saveRow = el('div', 'actions');
      saveRow.appendChild(saveBtn);
      settingsBox.appendChild(saveRow);
    }
    card.appendChild(settingsBox);

    // Expandable event history (last 25).
    const histBox = el('div', 'history hidden');
    card.appendChild(histBox);
    histBtn.addEventListener('click', async () => {
      if (!histBox.classList.contains('hidden')) { histBox.classList.add('hidden'); return; }
      histBtn.disabled = true;
      histBox.textContent = '';
      try {
        const data = await api('/api/servers/' + encodeURIComponent(s.name) + '/events?limit=25');
        const events = (data && data.events) || [];
        if (!events.length) {
          histBox.appendChild(el('p', 'muted', 'No events yet.'));
        } else {
          for (const ev of events) {
            const row = el('div', 'run');
            row.appendChild(el('span', 'st ' + (ev.status || 'ok'), ev.status || ''));
            row.appendChild(el('time', null, fmtTime(ev.started_at || ev.created_at || ev.time)));
            row.appendChild(el('p', null, ev.summary || ev.kind || ''));
            histBox.appendChild(row);
          }
        }
      } catch {
        histBox.appendChild(el('p', 'muted', 'Failed to load history.'));
      }
      histBox.classList.remove('hidden');
      histBtn.disabled = false;
    });

    wrap.appendChild(card);
  }
}

// ---------- restore dialog ----------

let restoreServer = null;
let selectedBackup = null;

function openRestoreDialog(server) {
  restoreServer = server;
  selectedBackup = null;
  $('#restoreIntro').textContent = 'Pick a backup to restore to ' + (server.title || server.name) + '.';
  $('#restoreSourceField').classList.add('hidden');
  hideFieldError($('#restoreError'));
  $('#restoreConfirm').disabled = true;
  const list = $('#backupList');
  list.textContent = '';
  list.appendChild(el('p', 'muted', 'Loading backups…'));
  const dlg = $('#restoreDialog');
  if (typeof dlg.showModal === 'function') dlg.showModal();
  api('/api/servers/' + encodeURIComponent(server.name) + '/backups?limit=25')
    .then((data) => {
      const backups = (data && data.backups) || [];
      list.textContent = '';
      if (!backups.length) {
        list.appendChild(el('p', 'muted', 'No backups yet for this server.'));
        return;
      }
      for (const b of backups) {
        const row = el('div', 'backup-row');
        const label = el('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'backup';
        radio.value = String(b.id);
        radio.addEventListener('change', () => {
          selectedBackup = b;
          $('#restoreConfirm').disabled = false;
          const hasLocal = !!(b.local_path || b.local);
          const hasCloud = !!(b.cloud_path || b.cloud_synced_at);
          const field = $('#restoreSourceField');
          if (hasLocal && hasCloud) {
            field.classList.remove('hidden');
          } else {
            field.classList.add('hidden');
          }
        });
        label.appendChild(radio);
        const kind = b.kind || 'backup';
        const when = fmtTime(b.created_at || b.time || b.at);
        const size = fmtBytes(b.size_bytes !== undefined ? b.size_bytes : b.size);
        const verified = b.verified_at ? 'verified' : 'unverified';
        const where = (b.cloud_path ? 'cloud' : '') + ((b.cloud_path && (b.local_path || b.local)) ? ' + ' : '') + ((b.local_path || b.local) ? 'local' : '');
        label.appendChild(el('span', null, kind + ' · ' + when + ' · ' + size + ' · ' + verified + (where ? ' · ' + where : '')));
        row.appendChild(label);
        list.appendChild(row);
      }
    })
    .catch(() => {
      list.textContent = '';
      list.appendChild(el('p', 'muted', 'Failed to load backups.'));
    });
}

$('#restoreCancel').addEventListener('click', () => {
  $('#restoreDialog').close();
});

$('#restoreConfirm').addEventListener('click', async () => {
  if (!restoreServer || !selectedBackup) return;
  const b = selectedBackup;
  const hasLocal = !!(b.local_path || b.local);
  const hasCloud = !!(b.cloud_path || b.cloud_synced_at);
  let source = hasLocal ? 'local' : 'cloud';
  if (hasLocal && hasCloud) {
    const checked = document.querySelector('input[name="restore-source"]:checked');
    source = checked ? checked.value : 'local';
  }
  const ok = window.confirm(
    'Restore this backup to ' + (restoreServer.title || restoreServer.name) + '?' +
    ' The current saves will be replaced. A pre-restore backup of the current' +
    ' saves will be taken first, and the server will be stopped first.');
  if (!ok) return;
  const btn = $('#restoreConfirm');
  btn.disabled = true;
  try {
    await api('/api/servers/' + encodeURIComponent(restoreServer.name) + '/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup_id: b.id, source }),
    });
    $('#restoreDialog').close();
    showNotice('Restore started for ' + (restoreServer.title || restoreServer.name) + '.', false);
    await loadServersOnly();
  } catch (e) {
    showFieldError($('#restoreError'),
      e.status === 401 ? 'Login required — log in to restore.' : 'Restore failed: ' + e.message);
    btn.disabled = false;
  }
});

// ---------- delete dialog ----------

let deleteServer = null;

function openDeleteDialog(server) {
  deleteServer = server;
  $('#deleteIntro').textContent = 'Delete ' + (server.title || server.name) + '? This removes the server from the manager.';
  $('#deleteContainer').checked = false;
  $('#deleteData').checked = false;
  $('#deleteConfirmName').value = '';
  $('#deleteConfirmName').placeholder = server.name;
  hideFieldError($('#deleteError'));
  updateDeleteConfirm();
  const dlg = $('#deleteDialog');
  if (typeof dlg.showModal === 'function') dlg.showModal();
}

function updateDeleteConfirm() {
  if (!deleteServer) return;
  const deleteData = $('#deleteData').checked;
  const typed = $('#deleteConfirmName').value;
  $('#deleteConfirm').disabled = deleteData && typed !== deleteServer.name;
}

$('#deleteData').addEventListener('change', updateDeleteConfirm);
$('#deleteConfirmName').addEventListener('input', updateDeleteConfirm);
$('#deleteCancel').addEventListener('click', () => {
  $('#deleteDialog').close();
});

$('#deleteConfirm').addEventListener('click', async () => {
  if (!deleteServer) return;
  const deleteData = $('#deleteData').checked;
  if (deleteData && $('#deleteConfirmName').value !== deleteServer.name) {
    showFieldError($('#deleteError'), 'Type the server name exactly to delete its game data.');
    return;
  }
  const btn = $('#deleteConfirm');
  btn.disabled = true;
  try {
    await api('/api/servers/' + encodeURIComponent(deleteServer.name), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        delete_container: $('#deleteContainer').checked,
        delete_data: deleteData,
        confirm_name: $('#deleteConfirmName').value,
      }),
    });
    $('#deleteDialog').close();
    showNotice('Deleted ' + (deleteServer.title || deleteServer.name) + '.', false);
    await loadServersOnly();
  } catch (e) {
    showFieldError($('#deleteError'),
      e.status === 401 ? 'Login required — log in to delete.' : 'Delete failed: ' + e.message);
    btn.disabled = false;
  }
});

// ---------- add server ----------

// Fill the deploy form's port field with the next free port on this
// host, checked against every container (running or stopped). Only fills
// a field that still holds its template default, so it never overwrites
// something the user typed. If the check fails, the defaults stay and the
// server still validates on submit.
async function fillSuggestedPorts() {
  const gameEl = $('#deployGamePort');
  const relEl = $('#deployReliablePort');
  if (!gameEl && !relEl) return;
  try {
    const s = await api('/api/ports/suggest');
    if (s.docker_available) {
      if (gameEl && gameEl.value === '7777' && s.game_port) gameEl.value = s.game_port;
      if (relEl && relEl.value === '8888' && s.reliable_port) relEl.value = s.reliable_port;
      const note = $('#deployPortNote');
      if (note) {
        note.textContent = 'Ports checked against every container on this host — they are free right now.';
        note.classList.remove('hidden');
      }
    }
    checkPortsLive();
  } catch {
    // Keep the defaults; the server validates on submit.
  }
}

// Live port check: as the user types a port, ask the server whether it is
// free right now. A taken port shows a plain-language warning naming the
// holder, and disables the Deploy button, so the form can't be submitted
// into a failure the user already knows about. Debounced so typing doesn't
// hammer the endpoint. When Docker can't be read the server reports
// everything free and the submit-time check is the backstop, so the button
// is never blocked by an unreadable check.
// Two guards, both learned Nov 28: only the newest check may update the
// note/button (the auto-fill check and a typed check can be in flight at
// once, and the slower one must not overwrite the newer one's answer),
// and a failed check must never look like "free".
let portCheckTimer = null;
let portCheckSeq = 0;
async function checkPortsLive() {
  const mySeq = ++portCheckSeq;
  const gameEl = $('#deployGamePort');
  const relEl = $('#deployReliablePort');
  const note = $('#deployPortNote');
  const btn = document.querySelector('#deployForm button[type="submit"]');
  if (!gameEl || !btn) return;
  const gamePort = gameEl.value === '' ? null : Number(gameEl.value);
  const reliablePort = !relEl || relEl.value === '' ? null : Number(relEl.value);
  if (gamePort == null && reliablePort == null) {
    if (note) { note.textContent = ''; note.classList.add('hidden'); }
    btn.disabled = false;
    return;
  }
  const problems = [];
  try {
    const params = new URLSearchParams();
    if (gamePort != null) params.set('port', String(gamePort));
    if (reliablePort != null) params.set('reliable', String(reliablePort));
    const r = await api(`/api/ports/check?${params}`);
    if (mySeq !== portCheckSeq) return; // a newer check started; this answer is stale
    if (!r.docker_available) {
      if (note) { note.textContent = ''; note.classList.add('hidden'); }
      btn.disabled = false;
      return;
    }
    if (r.port && !r.port.free) problems.push(r.port.holder ? `Port ${r.port.port} is already in use by ${r.port.holder}.` : `Port ${r.port.port}: ${r.port.reason}.`);
    if (r.reliable && !r.reliable.free) problems.push(r.reliable.holder ? `Reliable port ${r.reliable.port} is already in use by ${r.reliable.holder}.` : `Reliable port ${r.reliable.port}: ${r.reliable.reason}.`);
    if (gamePort != null && reliablePort != null && reliablePort === gamePort) problems.push('Reliable port must be different from the game port.');
  } catch (e) {
    if (mySeq !== portCheckSeq) return; // a newer check started; say nothing
    // Check failed (network, login) — say so plainly instead of showing
    // the green "free" note. Don't block the form; the server still
    // validates on submit. Log the real error: an opaque note cost us an
    // evening of debugging on Nov 28 (a shadowed variable threw here and
    // the message hid it).
    console.error('[ports] live check failed:', e);
    if (note) {
      note.textContent = 'Could not check ports right now — the server still validates them when you deploy.';
      note.className = 'error';
    }
    btn.disabled = false;
    return;
  }
  if (note) {
    if (problems.length) {
      note.textContent = problems.join(' ');
      note.className = 'error';
    } else {
      note.textContent = 'Ports checked against every container on this host — they are free right now.';
      note.className = 'muted';
    }
  }
  btn.disabled = problems.length > 0;
}

function watchPortFields() {
  const gameEl = $('#deployGamePort');
  const relEl = $('#deployReliablePort');
  if (!gameEl && !relEl) return;
  const onInput = () => {
    clearTimeout(portCheckTimer);
    portCheckTimer = setTimeout(checkPortsLive, 300);
  };
  if (gameEl) gameEl.addEventListener('input', onInput);
  if (relEl) relEl.addEventListener('input', onInput);
}

// Container-name auto-fill: the container is named after the server title,
// so the two don't drift apart. Characters Docker won't take become "-".
// A name typed by hand sticks; clearing it re-enables auto-fill.
const containerNameFor = (title) => String(title).trim()
  .replace(/[^A-Za-z0-9_.-]+/g, '-')
  .replace(/^[^A-Za-z0-9]+/, '')
  .slice(0, 64)
  .replace(/-+$/, '');
let containerManual = false;
function syncContainerFromTitle() {
  if (containerManual) return;
  $('#deployContainer').value = containerNameFor($('#deployTitle').value);
  syncConfigDirFromContainer();
}
function watchTitleField() {
  const titleEl = $('#deployTitle');
  const containerEl = $('#deployContainer');
  titleEl.addEventListener('input', syncContainerFromTitle);
  containerEl.addEventListener('input', () => {
    const value = containerEl.value.trim();
    containerManual = value !== '' && value !== containerNameFor(titleEl.value);
  });
}

// Config-dir auto-fill: as the user types a container name, fill the
// config-dir host path with /mnt/user/appdata/<container> (the server's
// own default). A manual edit to the config dir sticks — once the user
// types something different (e.g. /mnt/cache/appdata/... for a server
// that lives on cache), typing a new container name no longer overwrites
// it. Clearing the config dir re-enables auto-fill.
const configDirFor = (container) => '/mnt/user/appdata/' + container;
let configDirManual = false;
function syncConfigDirFromContainer() {
  if (configDirManual) return;
  const containerEl = $('#deployContainer');
  const configDirEl = $('#deployConfigDir');
  if (!containerEl || !configDirEl) return;
  const container = containerEl.value.trim();
  if (!container) return;
  configDirEl.value = configDirFor(container);
}
function watchConfigDirFields() {
  const containerEl = $('#deployContainer');
  const configDirEl = $('#deployConfigDir');
  if (!containerEl || !configDirEl) return;
  containerEl.addEventListener('input', syncConfigDirFromContainer);
  configDirEl.addEventListener('input', () => {
    const container = containerEl.value.trim();
    const value = configDirEl.value.trim();
    // Manual if the user typed something other than the auto value (or
    // the field is empty, which re-enables auto-fill on next keystroke).
    configDirManual = value !== '' && value !== configDirFor(container);
  });
}

function setupTabs() {
  const importTab = $('#tabImport');
  const deployTab = $('#tabDeploy');
  const importForm = $('#importForm');
  const deployForm = $('#deployForm');
  function select(which) {
    const isImport = which === 'import';
    importTab.classList.toggle('active', isImport);
    deployTab.classList.toggle('active', !isImport);
    importTab.setAttribute('aria-selected', String(isImport));
    deployTab.setAttribute('aria-selected', String(!isImport));
    importForm.classList.toggle('hidden', !isImport);
    deployForm.classList.toggle('hidden', isImport);
    if (!isImport) { fillSuggestedPorts(); syncConfigDirFromContainer(); }
  }
  importTab.addEventListener('click', () => select('import'));
  deployTab.addEventListener('click', () => select('deploy'));
  watchPortFields();
  watchTitleField();
  watchConfigDirFields();
}

$('#importForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('#importError');
  const name = $('#importContainer').value.trim();
  if (!CONTAINER_RE.test(name)) {
    showFieldError(err, 'Container name must start with a letter or digit and contain only letters, digits, - _ and . (max 64 characters).');
    return;
  }
  hideFieldError(err);
  const btn = ev.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const r = await api('/api/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'import', name: slugify(name), container: name, container_name: name }),
    });
    $('#addServerNote').textContent = 'Imported ' + name + ' (game data: ' + r.config_dir + '). '
      + (r.first_backup?.ok ? 'A first local backup was taken.'
        : 'WARNING: no backup was taken: ' + (r.first_backup?.error || 'unknown error') + '. Its saves are not protected yet.');
    $('#addServerNote').classList.remove('hidden');
    $('#importContainer').value = '';
    await loadServersOnly();
  } catch (e) {
    showFieldError(err, e.status === 401 ? 'Login required — log in to import.' : 'Import failed: ' + e.message);
  } finally {
    btn.disabled = false;
  }
});

$('#deployForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('#deployError');
  const title = $('#deployTitle').value.trim();
  const container = $('#deployContainer').value.trim();
  const gamePort = Number($('#deployGamePort').value);
  const reliablePort = Number($('#deployReliablePort').value);
  const configDir = $('#deployConfigDir').value.trim();
  const idleHours = Number($('#deployIdleTimeout').value);
  if (!title) {
    showFieldError(err, 'Server title is required.');
    return;
  }
  if (!CONTAINER_RE.test(container)) {
    showFieldError(err, 'Container name must start with a letter or digit and contain only letters, digits, - _ and . (max 64 characters).');
    return;
  }
  if (!Number.isInteger(gamePort) || gamePort < 1 || gamePort > 65535) {
    showFieldError(err, 'Game port must be a number from 1 to 65535.');
    return;
  }
  if (!Number.isInteger(reliablePort) || reliablePort < 1 || reliablePort > 65535) {
    showFieldError(err, 'Reliable port must be a number from 1 to 65535.');
    return;
  }
  if (reliablePort === gamePort) {
    showFieldError(err, 'Reliable port must be different from the game port.');
    return;
  }

  if (!configDir.startsWith('/')) {
    showFieldError(err, 'Config-dir path must be an absolute path (starting with /).');
    return;
  }
  if (!Number.isInteger(idleHours) || idleHours < 1) {
    showFieldError(err, 'Idle timeout must be a whole number of hours, at least 1.');
    return;
  }
  hideFieldError(err);
  const body = {
    mode: 'deploy',
    name: slugify(container),
    template: $('#deployTemplate').value,
    title,
    container,
    container_name: container,
    game_port: gamePort,
    reliable_port: reliablePort,
    config_dir: configDir,
    update_mode: $('#deployUpdateMode').value,
    idle_timeout_hours: idleHours,
  };
  const adminPw = $('#deployAdminPassword').value;
  const joinPw = $('#deployJoinPassword').value;
  const cpu = $('#deployCpu').value.trim();
  const memory = $('#deployMemory').value.trim();
  if (adminPw) body.admin_password = adminPw;
  if (joinPw) body.join_password = joinPw;
  if (cpu) body.cpu_limit = cpu;
  if (memory) body.memory_limit = memory;
  const btn = ev.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    await api('/api/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    $('#addServerNote').textContent = 'Deployed ' + title + '.';
    $('#addServerNote').classList.remove('hidden');
    // Clear the form: the new server now holds these ports, so leaving them
    // in place made the live check report a successful deploy as a clash.
    $('#deployForm').reset();
    containerManual = false;
    configDirManual = false;
    await fillSuggestedPorts();
    await loadServersOnly();
  } catch (e) {
    if (e.status === 409) {
      // Ports were taken (e.g. by a container that started after the form
      // loaded): fetch the next free pair, fill them in, and say so plainly
      // instead of leaving the user to hunt for a free port.
      try {
        const s = await api('/api/ports/suggest');
        if (s.docker_available && s.game_port) $('#deployGamePort').value = s.game_port;
        if (s.docker_available && s.reliable_port) $('#deployReliablePort').value = s.reliable_port;
        checkPortsLive();
      } catch {
        // Keep the user's values; the error message already names the holder.
      }
      showFieldError(err, e.message + ' Filled in the next free ports above — check them and try again.');
    } else {
      showFieldError(err, e.status === 401 ? 'Login required — log in to deploy.' : 'Deploy failed: ' + e.message);
    }
  } finally {
    btn.disabled = false;
    checkPortsLive();
  }
});

// ---------- Discord notification settings (admin) ----------

let appConfig = null;

function renderNotifySettings() {
  const box = $('#notifySettings');
  // Admins only. A logged-out visitor would only get 401s, so they don't
  // see the card at all.
  if (!appConfig || me?.role !== 'admin') {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const src = appConfig.discord_webhook_source;
  const status = $('#notifyStatus');
  if (src === 'dashboard') {
    status.textContent = 'On — webhook saved here in the dashboard.';
  } else if (src === 'env') {
    status.textContent = 'On — webhook set in .env (DISCORD_WEBHOOK_URL). Saving one here overrides it.';
  } else {
    status.textContent = 'Off — no webhook set, so nothing is sent to Discord.';
  }
  // Remove only clears the dashboard value; an .env value cannot be removed here.
  $('#notifyRemove').classList.toggle('hidden', src !== 'dashboard');
  $('#notifyTest').disabled = !src;
}

async function saveWebhook(url) {
  const res = await api('/api/settings/discord-webhook', {
    method: 'PUT',
    body: JSON.stringify({ url }),
  });
  appConfig = { ...(appConfig || {}), discord_webhook_configured: !!res.configured, discord_webhook_source: res.source };
  renderNotifySettings();
  return res;
}

function setupNotifySettings() {
  const err = $('#notifyError');
  $('#notifyForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    hideFieldError(err);
    const input = $('#notifyUrl');
    const url = input.value.trim();
    if (!url) {
      showFieldError(err, 'Paste a webhook URL first.');
      return;
    }
    try {
      await saveWebhook(url);
      input.value = '';
      showNotice('Discord webhook saved. Use "Send test message" to check it.', false);
    } catch (e) {
      showFieldError(err, e.status === 401 ? 'Login required.' : e.message);
    }
  });
  $('#notifyRemove').addEventListener('click', async () => {
    hideFieldError(err);
    if (!window.confirm('Remove the Discord webhook saved in the dashboard?')) return;
    try {
      const res = await saveWebhook('');
      showNotice(res.source === 'env'
        ? 'Removed. The webhook from .env is still in use.'
        : 'Removed. Discord notifications are off.', false);
    } catch (e) {
      showFieldError(err, e.message);
    }
  });
  $('#notifyTest').addEventListener('click', async (ev) => {
    hideFieldError(err);
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('/api/settings/discord-webhook/test', { method: 'POST', body: '{}' });
      showNotice((res && res.message) || 'Test message sent.', false);
    } catch (e) {
      showFieldError(err, e.message);
    } finally {
      btn.disabled = false;
    }
  });
}

// ---------- auth + load ----------

function renderAuth() {
  const btn = $('#loginBtn');
  $('#logoutBtn').classList.toggle('hidden', !me);
  const who = $('#whoami');
  const badge = $('#roleBadge');
  if (me) {
    who.textContent = me.username || me.id || 'Logged in';
    who.classList.remove('hidden');
    badge.textContent = me.role || 'viewer';
    badge.classList.remove('hidden');
    btn.classList.add('hidden');
  } else if (oauthEnabled) {
    btn.classList.remove('hidden');
    btn.onclick = () => { location.href = '/api/oauth/start'; };
    who.textContent = 'Not logged in';
    who.classList.remove('hidden');
    badge.classList.add('hidden');
  } else {
    btn.classList.add('hidden');
    who.textContent = appConfig && appConfig.password_set ? 'Not logged in' : 'No password set — read-only';
    who.classList.remove('hidden');
    badge.classList.add('hidden');
  }
}

// The password forms: set the first password, or log in with it. A GitHub
// admin who is already logged in can set it without the setup code.
function renderPasswordForms() {
  const unset = !!appConfig && appConfig.password_set === false;
  const needsCode = !me;
  $('#addServer').classList.toggle('hidden', !me);
  $('#setupPassword').classList.toggle('hidden', !(unset && (!me || me.role === 'admin')));
  $('#setupCodeRow').classList.toggle('hidden', !needsCode);
  $('#setupCodeHelp').classList.toggle('hidden', !needsCode);
  $('#passwordLogin').classList.toggle('hidden', !(!me && appConfig && appConfig.password_set));
}

function setupPasswordForms() {
  const submit = (form, errorBox, path, body) => {
    $(form).addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const error = $(errorBox);
      hideFieldError(error);
      try {
        const payload = body();
        if (!payload) return showFieldError(error, 'The two passwords do not match.');
        await api(path, { method: 'POST', body: JSON.stringify(payload) });
        $(form).reset();
        hideNotice();
        await load();
      } catch (e) {
        showFieldError(error, e.message);
      }
    });
  };
  submit('#setupForm', '#setupError', '/api/admin-password/setup', () => ($('#setupNew').value === $('#setupRepeat').value
    ? { code: $('#setupCode').value.trim(), password: $('#setupNew').value }
    : null));
  submit('#loginForm', '#loginError', '/api/login', () => ({ password: $('#loginPassword').value }));
  $('#logoutBtn').addEventListener('click', async () => {
    try {
      await api('/api/logout', { method: 'POST', body: '{}' });
      await load();
    } catch (e) {
      showNotice('Could not log out: ' + e.message, true);
    }
  });
}

async function loadServersOnly() {
  try {
    const data = await api('/api/servers');
    renderServers((data && data.servers) || []);
    $('#status').textContent = '';
  } catch (e) {
    if (e.status === 401) {
      // Logged out (or the session ended): show nothing that needs a login.
      $('#servers').textContent = '';
      $('#status').textContent = 'Log in to see your servers.';
      return;
    }
    $('#status').textContent = 'Could not reach the game server manager API' +
      (e.status ? ' (HTTP ' + e.status + ')' : '') + '.';
  }
}

async function load() {
  const statusEl = $('#status');
  statusEl.textContent = 'Loading servers…';
  const [cfg, meRes, appCfg] = await Promise.all([
    apiOrNull('/api/oauth/config'),
    apiOrNull('/api/me'),
    apiOrNull('/api/config'),
  ]);
  oauthEnabled = !!(cfg && cfg.enabled);
  if (appCfg) cloudNotConfigured = appCfg.cloud_configured === false;
  appConfig = appCfg;
  me = meRes;
  renderAuth();
  renderPasswordForms();
  renderNotifySettings();
  await loadServersOnly();
}

$('#refreshBtn').addEventListener('click', () => { hideNotice(); load(); });

if (new URLSearchParams(location.search).get('oauth') === 'error') {
  showNotice('GitHub login failed — try again.', true);
}

setupTabs();
setupNotifySettings();
setupPasswordForms();
load();

// Auto-refresh every 60 s, but never while a dialog is open or the user
// is typing in a form field, so a refresh cannot wipe in-progress input.
setInterval(() => {
  if (document.querySelector('dialog[open]')) return;
  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'SELECT' || active.tagName === 'TEXTAREA')) return;
  loadServersOnly();
}, 60000);
