const params = new URLSearchParams(location.search);
const LOCAL_API = 'http://localhost:3100/v1';
const API_KEY = 'uko_dispatch_api';
let apiBase = (params.get('api') || localStorage.getItem(API_KEY) || (['localhost', '127.0.0.1'].includes(location.hostname) ? LOCAL_API : 'https://uko-pilot-api.onrender.com/v1')).replace(/\/$/, '');
const TOKEN_KEY = 'uko_dispatch_token';
const REFRESH_KEY = 'uko_dispatch_refresh';
let token = params.get('token') || localStorage.getItem(TOKEN_KEY) || '';
let refreshToken = localStorage.getItem(REFRESH_KEY) || '';
let currentView = params.get('view') || 'overview';
let refreshTimer = null;
let state = { metrics: null, rides: [], incidents: [], scheduled: [], series: [], audit: [], documents: [], ready: null, system: null, alerts: null, reconciliation: null, drivers: [], accounts: [] };

const $ = (id) => document.getElementById(id);
// Safe binder: a missing element must never abort the whole console script.
const on = (id, handler) => { const el = $(id); if (el) el.onclick = handler; };

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtWhen(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('en-GB', { timeZone: 'Africa/Nairobi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}

// Single-flight refresh. The API ROTATES the refresh token on every use, so concurrent
// refreshes (12 parallel API calls after the 15-minute access-token expiry) would make
// every call after the first fail with REFRESH_EXPIRED_OR_ROTATED and log the user out.
let refreshInFlight = null;

function refreshAccessToken() {
  if (!refreshToken) return Promise.resolve(false);
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${apiBase}/auth/token/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (!res.ok) return false;
      const body = await res.json();
      // The API returns the token pair at the top level: {accessToken, refreshToken, ...}
      const pair = body?.tokens || body || {};
      const next = pair.accessToken;
      if (!next) return false;
      token = next;
      if (pair.refreshToken) refreshToken = pair.refreshToken;
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(REFRESH_KEY, refreshToken);
      return true;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function api(path, options = {}) {
  if (!apiBase) throw new Error('Set the API URL first');
  const send = () => fetch(`${apiBase}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  let response = await send();
  // Access tokens last 15 minutes; refresh and retry once instead of dropping the session.
  if (response.status === 401 && refreshToken && await refreshAccessToken()) {
    response = await send();
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body.message || body.error || `HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return body;
}

function showLogin() {
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  const baseEl = $('api-base'); if (baseEl) baseEl.textContent = apiBase || 'not set';
  if ($('api-input') && !$('api-input').value) $('api-input').value = apiBase;
}

function showApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  setView(currentView);
  refresh();
  refreshTimer = setInterval(refresh, 5000);
}

function setView(view) {
  currentView = view;
  document.querySelectorAll('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  document.querySelectorAll('.view').forEach((el) => el.classList.add('hidden'));
  $('view-' + view).classList.remove('hidden');
  $('view-title').textContent = { overview: 'Overview', rides: 'Rides', incidents: 'Incidents', scheduled: 'Scheduled', audit: 'Audit', system: 'System', documents: 'Documents', money: 'Money', drivers: 'Drivers', accounts: 'Accounts' }[view] || 'Overview';
}

function renderMetrics(metrics) {
  const cards = [
    { label: 'Active rides', value: metrics.activeRides, hint: 'searching, assigned or on trip' },
    { label: 'Completed today', value: metrics.completedToday, hint: `KES ${metrics.grossToday} gross` },
    { label: 'Open incidents', value: metrics.openIncidents, hint: 'SOS needing attention' },
    { label: 'Drivers online', value: metrics.driversOnline, hint: 'available now' },
    { label: 'Scheduled upcoming', value: metrics.scheduledUpcoming, hint: 'single + series occurrences' },
    { label: 'Pilot zone', value: 'Thika', hint: 'Boda only' },
  ];
  $('metrics').innerHTML = cards.map((c) => `
    <div class="metric">
      <div class="label">${escapeHtml(c.label)}</div>
      <div class="value">${escapeHtml(c.value)}</div>
      <div class="hint">${escapeHtml(c.hint)}</div>
    </div>`).join('');
}

function rideRows(rides) {
  if (!rides.length) return '<div class="empty">No rides yet.</div>';
  return `<table><thead><tr><th>When</th><th>Rider</th><th>Route</th><th>Fare</th><th>State</th><th></th></tr></thead><tbody>
    ${rides.map((r) => `<tr>
      <td>${escapeHtml(fmtWhen(r.createdAt))}</td>
      <td>${escapeHtml(r.riderPhone || '—')}</td>
      <td class="route">${escapeHtml(r.pickup?.address || '—')} → ${escapeHtml(r.dropoff?.address || '—')}</td>
      <td>KES ${escapeHtml(r.fare)}</td>
      <td><span class="chip ${escapeHtml(r.state)}">${escapeHtml(r.state)}</span>
        ${r.cancellation?.label ? `<div class="muted small">${escapeHtml(r.cancellation.label)}</div>` : ''}
      </td>
      <td>${['SEARCHING','ASSIGNED','ARRIVING','ARRIVED','IN_PROGRESS'].includes(r.state)
        ? `<button class="link-button" data-cancel-ride="${escapeHtml(r.id)}">Cancel</button>` : ''}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

function incidentRows(incidents) {
  if (!incidents.length) return '<div class="empty">No incidents.</div>';
  return `<table><thead><tr><th>When</th><th>Rider</th><th>Note</th><th>State</th><th></th></tr></thead><tbody>
    ${incidents.map((i) => `<tr>
      <td>${escapeHtml(fmtWhen(i.createdAt))}</td>
      <td>${escapeHtml(i.riderId ? i.riderId.slice(0, 8) : '—')}</td>
      <td>${escapeHtml(i.note || i.type || 'SOS')}</td>
      <td><span class="chip ${escapeHtml(i.state)}">${escapeHtml(i.state)}</span></td>
      <td>${['OPEN','ACKED'].includes(i.state)
        ? `<button class="link-button" data-resolve-incident="${escapeHtml(i.id)}">Resolve</button>` : ''}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

function scheduledRows(rides) {
  if (!rides.length) return '<div class="empty">No scheduled rides.</div>';
  return `<table><thead><tr><th>When</th><th>Rider</th><th>Route</th><th>Fare</th><th>State</th></tr></thead><tbody>
    ${rides.map((r) => `<tr>
      <td>${escapeHtml(fmtWhen(r.scheduledAt))}</td>
      <td>${escapeHtml(r.riderPhone || '—')}</td>
      <td class="route">${escapeHtml(r.pickup?.address || '—')} → ${escapeHtml(r.dropoff?.address || '—')}</td>
      <td>KES ${escapeHtml(r.fare)}</td>
      <td><span class="chip ${escapeHtml(r.status)}">${escapeHtml(r.status)}</span></td>
    </tr>`).join('')}
  </tbody></table>`;
}

function auditRows(entries) {
  if (!entries.length) return '<div class="empty">No audit entries yet.</div>';
  return `<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Detail</th></tr></thead><tbody>
    ${entries.map((e) => `<tr>
      <td>${escapeHtml(fmtWhen(e.createdAt))}</td>
      <td>${escapeHtml(e.actorPhone || '—')}</td>
      <td><span class="chip IN_PROGRESS">${escapeHtml(e.action)}</span></td>
      <td>${escapeHtml(e.entity)} ${escapeHtml((e.entityId || '').slice(0, 10))}</td>
      <td>${escapeHtml(JSON.stringify(e.detail || {}))}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

function seriesRows(series) {
  if (!series.length) return '<div class="empty">No weekly series.</div>';
  return `<table><thead><tr><th>Days</th><th>Time</th><th>Window</th><th>Occurrences</th><th>State</th></tr></thead><tbody>
    ${series.map((s) => `<tr>
      <td>${escapeHtml((s.weekdays || []).map((d) => ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'][d - 1]).join(' & '))}</td>
      <td>${escapeHtml(s.timeOfDay)}</td>
      <td>${escapeHtml(s.startDate)} → ${escapeHtml(s.endDate)}</td>
      <td>${escapeHtml((s.occurrences || []).length)}</td>
      <td><span class="chip ${escapeHtml(s.status)}">${escapeHtml(s.status)}</span></td>
    </tr>`).join('')}
  </tbody></table>`;
}

function renderMoney() {
  const rec = state.reconciliation || {};
  const cards = [
    { label: 'Completed rides', value: rec.completedRides ?? 0, hint: rec.date || '' },
    { label: 'Gross fare', value: `KES ${rec.grossFare ?? 0}`, hint: 'completed today' },
    { label: 'Paid', value: `KES ${rec.paidAmount ?? 0}`, hint: `${rec.paidCount ?? 0} rides` },
    { label: 'Unpaid', value: `KES ${rec.unpaidAmount ?? 0}`, hint: `${rec.unpaidCount ?? 0} rides` },
    { label: 'Commission', value: `KES ${rec.commission?.commission ?? 0}`, hint: `${rec.commission?.rate ?? 20}% of paid gross` },
    { label: 'Driver payout', value: `KES ${rec.commission?.net ?? 0}`, hint: 'net for paid rides' },
  ];
  $('money-metrics').innerHTML = cards.map((c) => `
    <div class="metric"><div class="label">${escapeHtml(c.label)}</div><div class="value">${escapeHtml(c.value)}</div><div class="hint">${escapeHtml(c.hint)}</div></div>`).join('');
  const byMethod = rec.byMethod || {};
  $('money-methods').innerHTML = Object.keys(byMethod).length
    ? `<table><thead><tr><th>Method</th><th>Rides</th><th>Paid</th><th>Amount</th></tr></thead><tbody>${Object.entries(byMethod).map(([m, v]) => `<tr><td>${escapeHtml(m.toUpperCase())}</td><td>${v.rides}</td><td>${v.paid}</td><td>KES ${v.amount}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No completed rides today.</div>';
  const c = rec.commission || {};
  $('money-commission').innerHTML = `<table><tbody>
    <tr><th>Paid gross</th><td>KES ${c.gross ?? 0}</td></tr>
    <tr><th>Commission (${c.rate ?? 20}%)</th><td>KES ${c.commission ?? 0}</td></tr>
    <tr><th>Driver payout</th><td>KES ${c.net ?? 0}</td></tr>
  </tbody></table>`;
  const mismatches = rec.mismatches || [];
  $('money-mismatches').innerHTML = mismatches.length
    ? `<table><thead><tr><th>Ride</th><th>Reason</th><th>Fare</th><th>Detail</th></tr></thead><tbody>${mismatches.map((m) => `<tr><td>${escapeHtml((m.rideId || '').slice(0, 14))}</td><td><span class="chip ACKED">${escapeHtml(m.reason)}</span></td><td>KES ${escapeHtml(m.fare ?? '')}</td><td>${escapeHtml(m.paymentStatus || m.paymentAmount || m.count || '')}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No mismatches — all completed rides have a matching successful payment.</div>';
}

function documentRows(documents) {
  if (!documents.length) return '<div class="empty">No driver documents yet.</div>';
  return `<table><thead><tr><th>Uploaded</th><th>Driver</th><th>Type</th><th>File</th><th>Status</th><th></th></tr></thead><tbody>
    ${documents.map((d) => `<tr>
      <td>${escapeHtml(fmtWhen(d.createdAt))}</td>
      <td>${escapeHtml((d.driverId || '').slice(0, 8))}</td>
      <td>${escapeHtml((d.type || '').replaceAll('_', ' ').toUpperCase())}</td>
      <td>${escapeHtml(d.fileName || '—')}</td>
      <td><span class="chip ${d.status === 'APPROVED' ? 'COMPLETED' : d.status === 'REJECTED' ? 'CANCELLED' : 'ACKED'}">${escapeHtml(d.status)}</span></td>
      <td>${d.status === 'PENDING' ? `<div class="row-actions"><button class="link-button" data-approve-doc="${escapeHtml(d.id)}">Approve</button><button class="link-button" data-reject-doc="${escapeHtml(d.id)}">Reject</button></div>` : ''}</td>
    </tr>`).join('')}
  </tbody></table>`;
}


function driverRows(drivers) {
  const list = drivers || [];
  if (!list.length) return '<div class="empty">No drivers yet. Use “Create driver” to add one.</div>';
  return `<table><thead><tr><th>Name</th><th>Phone</th><th>Vehicle</th><th>Plate</th><th>Rating</th><th>Status</th><th></th></tr></thead><tbody>
    ${list.map((d) => `<tr>
      <td>${escapeHtml(d.name)}</td>
      <td>${escapeHtml(d.phone || '—')}</td>
      <td>${escapeHtml(d.vehicle || '—')}</td>
      <td>${escapeHtml(d.plate || '—')}</td>
      <td>${escapeHtml(d.rating ?? '—')} ★</td>
      <td><span class="chip ${d.active ? 'COMPLETED' : 'CANCELLED'}">${d.active ? 'Active' : 'Inactive'}</span>
        ${d.userId ? '<div class="muted small">login linked</div>' : '<div class="muted small">no login</div>'}</td>
      <td><div class="row-actions">
        <button class="link-button" data-edit-driver="${escapeHtml(d.driverId)}">Edit</button>
        <button class="link-button" data-toggle-driver="${escapeHtml(d.driverId)}" data-active="${d.active ? '1' : '0'}">${d.active ? 'Deactivate' : 'Activate'}</button>
        <button class="link-button danger" data-delete-driver="${escapeHtml(d.driverId)}" data-name="${escapeHtml(d.name)}">Delete</button>
      </div></td>
    </tr>`).join('')}
  </tbody></table>`;
}

function driverFormModal(driver) {
  const d = driver || {};
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'driver-modal';
  overlay.innerHTML = `
    <div class="modal">
      <h3>${driver ? 'Edit driver' : 'Create driver'}</h3>
      <div class="field"><label>Name</label><input type="text" id="df-name" value="${escapeHtml(d.name || '')}"></div>
      <div class="field"><label>Phone</label><input type="tel" id="df-phone" value="${escapeHtml(d.phone || '')}" placeholder="+2547XXXXXXXXX"></div>
      <div class="field"><label>Vehicle</label><input type="text" id="df-vehicle" value="${escapeHtml(d.vehicle || 'Bajaj Boxer')}"></div>
      <div class="field"><label>Plate</label><input type="text" id="df-plate" value="${escapeHtml(d.plate || '')}"></div>
      <div class="field"><label>Rating</label><input type="number" id="df-rating" min="1" max="5" step="0.1" value="${escapeHtml(d.rating ?? 4.5)}"></div>
      <div class="field"><label>ETA (min)</label><input type="number" id="df-eta" min="1" max="120" value="${escapeHtml(d.etaMin ?? 2)}"></div>
      <div class="field"><label>Driver app PIN ${driver ? '(reset)' : ''}</label><input type="text" id="df-pin" inputmode="numeric" maxlength="6" value="${driver ? '' : '1234'}" placeholder="4–6 digits"></div>
      <p class="error" id="df-error"></p>
      <div class="modal-actions">
        <button class="btn btn-ghost" data-close-driver-modal>Cancel</button>
        <button class="btn btn-primary" id="df-save" style="width:auto;margin:0;">${driver ? 'Save changes' : 'Create driver'}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-close-driver-modal]').onclick = () => overlay.remove();
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.querySelector('#df-save').onclick = async () => {
    const err = overlay.querySelector('#df-error');
    err.textContent = '';
    const body = {
      name: overlay.querySelector('#df-name').value.trim(),
      phone: overlay.querySelector('#df-phone').value.trim(),
      vehicle: overlay.querySelector('#df-vehicle').value.trim(),
      plate: overlay.querySelector('#df-plate').value.trim(),
      rating: parseFloat(overlay.querySelector('#df-rating').value) || 4.5,
      etaMin: parseInt(overlay.querySelector('#df-eta').value, 10) || 2,
    };
    if (!body.name || !body.phone || !body.plate) {
      err.textContent = 'Name, phone and plate are required.';
      return;
    }
    try {
      const pin = overlay.querySelector('#df-pin').value.trim();
      if (pin && !/^\d{4,6}$/.test(pin)) {
        err.textContent = 'PIN must be 4–6 digits.';
        return;
      }
      if (driver) {
        await api(`/dispatch/drivers/${encodeURIComponent(driver.driverId)}`, { method: 'PATCH', body: JSON.stringify(body) });
        if (pin) {
          await api(`/dispatch/drivers/${encodeURIComponent(driver.driverId)}/pin`, { method: 'POST', body: JSON.stringify({ pin }) });
        }
      } else {
        await api('/dispatch/drivers', { method: 'POST', body: JSON.stringify({ ...body, pin: pin || '1234' }) });
      }
      overlay.remove();
      refresh();
    } catch (e) {
      err.textContent = e.message;
    }
  };
}

function bindDriverActions() {
  const create = $('btn-create-driver');
  if (create) create.onclick = () => driverFormModal(null);

  document.querySelectorAll('[data-edit-driver]').forEach((el) => {
    el.onclick = () => {
      const driver = (state.drivers || []).find((d) => d.driverId === el.dataset.editDriver);
      if (driver) driverFormModal(driver);
    };
  });

  document.querySelectorAll('[data-delete-driver]').forEach((el) => {
    el.onclick = async () => {
      if (!confirm(`Permanently delete driver ${el.dataset.name}?\n\nThey will no longer be able to sign in. Trip history is kept.`)) return;
      try {
        await api(`/dispatch/drivers/${encodeURIComponent(el.dataset.deleteDriver)}`, { method: 'DELETE' });
        refresh();
      } catch (e) { alert(e.message); }
    };
  });
  document.querySelectorAll('[data-toggle-driver]').forEach((el) => {
    el.onclick = async () => {
      const active = el.dataset.active === '1';
      if (!confirm(active ? 'Deactivate this driver?' : 'Activate this driver?')) return;
      try {
        await api(`/dispatch/drivers/${encodeURIComponent(el.dataset.toggleDriver)}/active`, {
          method: 'POST',
          body: JSON.stringify({ active: !active }),
        });
        refresh();
      } catch (e) {
        alert(e.message);
      }
    };
  });
}

function renderDrivers() {
  const box = $('drivers-table');
  if (box) box.innerHTML = driverRows(state.drivers);
  bindDriverActions();
}


function accountRows(accounts) {
  const list = accounts || [];
  if (!list.length) return '<div class="empty">No rider accounts yet.</div>';
  return `<table><thead><tr><th>Joined</th><th>Name</th><th>Phone</th><th>Source</th><th>Status</th><th></th></tr></thead><tbody>
    ${list.map((a) => `<tr>
      <td>${escapeHtml(fmtWhen(a.createdAt))}</td>
      <td>${escapeHtml(a.name)}</td>
      <td>${escapeHtml(a.phone)}</td>
      <td>${escapeHtml(a.signupSource === 'self_signup' ? 'Self sign-up' : 'Booking')}</td>
      <td><span class="chip ${a.status === 'active' ? 'COMPLETED' : 'CANCELLED'}">${escapeHtml(a.status)}</span>
        ${a.pinResetRequired ? '<div class="muted small">PIN change requested</div>' : ''}</td>
      <td><div class="row-actions">
        <button class="link-button" data-toggle-account="${escapeHtml(a.id)}" data-status="${escapeHtml(a.status)}">${a.status === 'active' ? 'Suspend' : 'Reactivate'}</button>
        <button class="link-button" data-set-rider-pin="${escapeHtml(a.id)}" data-name="${escapeHtml(a.name)}" data-phone="${escapeHtml(a.phone)}">Change PIN</button>
        <button class="link-button" data-request-rider-pin="${escapeHtml(a.id)}" data-name="${escapeHtml(a.name)}">Ask to reset PIN</button>
        <button class="link-button danger" data-delete-account="${escapeHtml(a.id)}" data-name="${escapeHtml(a.name)}" data-phone="${escapeHtml(a.phone)}">Delete</button>
      </div></td>
    </tr>`).join('')}
  </tbody></table>`;
}

function renderAccounts() {
  const box = $('accounts-table');
  if (box) box.innerHTML = accountRows(state.accounts);
  document.querySelectorAll('[data-toggle-account]').forEach((el) => {
    el.onclick = async () => {
      const next = el.dataset.status === 'active' ? 'suspended' : 'active';
      if (!confirm(`Set this account to ${next}?`)) return;
      try {
        await api(`/dispatch/accounts/${encodeURIComponent(el.dataset.toggleAccount)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: next }),
        });
        refresh();
      } catch (e) { alert(e.message); }
    };
  });
  document.querySelectorAll('[data-set-rider-pin]').forEach((el) => {
    el.onclick = () => {
      $('rider-pin-error').textContent = '';
      $('rider-pin-new').value = '';
      $('rider-pin-confirm').value = '';
      $('rider-pin-who').textContent = `${el.dataset.name} · ${el.dataset.phone}`;
      $('rider-pin-modal').dataset.accountId = el.dataset.setRiderPin;
      $('rider-pin-modal').classList.remove('hidden');
      setTimeout(() => $('rider-pin-new')?.focus(), 50);
    };
  });
  document.querySelectorAll('[data-request-rider-pin]').forEach((el) => {
    el.onclick = async () => {
      if (!confirm(`Ask ${el.dataset.name} to choose a new PIN on their next sign-in?`)) return;
      try {
        await api(`/dispatch/accounts/${encodeURIComponent(el.dataset.requestRiderPin)}/request-pin-reset`, { method: 'POST' });
        alert('Requested. The rider will be asked to set a new PIN on their next sign-in.');
        refresh();
      } catch (e) { alert(e.message); }
    };
  });
  document.querySelectorAll('[data-delete-account]').forEach((el) => {
    el.onclick = async () => {
      if (!confirm(`Permanently delete the account for ${el.dataset.name} (${el.dataset.phone})?\n\nThey will no longer be able to sign in. Ride history is kept.`)) return;
      try {
        await api(`/dispatch/accounts/${encodeURIComponent(el.dataset.deleteAccount)}`, { method: 'DELETE' });
        refresh();
      } catch (e) { alert(e.message); }
    };
  });
  on('rider-pin-cancel', () => $('rider-pin-modal')?.classList.add('hidden'));
  on('rider-pin-save', async () => {
    const err = $('rider-pin-error');
    err.textContent = '';
    const pin = $('rider-pin-new').value.trim();
    const confirmPin = $('rider-pin-confirm').value.trim();
    if (!/^\d{4,6}$/.test(pin)) { err.textContent = 'PIN must be 4–6 digits.'; return; }
    if (pin !== confirmPin) { err.textContent = 'PINs do not match.'; return; }
    const accountId = $('rider-pin-modal').dataset.accountId;
    try {
      await api(`/dispatch/accounts/${encodeURIComponent(accountId)}/pin`, {
        method: 'POST',
        body: JSON.stringify({ pin }),
      });
      $('rider-pin-modal').classList.add('hidden');
      alert('Rider PIN updated. Share the new PIN with them securely.');
      refresh();
    } catch (e) { err.textContent = e.message; }
  });
}

function renderSystem() {
  const ready = state.ready || {};
  const system = state.system || {};
  const http = system.requests || {};
  const cards = [
    { label: 'Readiness', value: (ready.status || 'unknown').toUpperCase(), hint: ready.checks?.database?.ok ? `DB ok · ${ready.checks.database.latencyMs} ms` : 'database unavailable' },
    { label: 'API requests', value: http.total ?? 0, hint: `${http.failures ?? 0} failures` },
    { label: 'Average response', value: `${http.averageMs ?? 0} ms`, hint: 'since API start' },
    { label: 'Uptime', value: `${Math.floor((system.uptimeSeconds || 0) / 60)}m`, hint: `${system.uptimeSeconds ?? 0}s` },
    { label: 'Rides', value: system.database?.counts?.rides ?? 0, hint: 'stored rides' },
    { label: 'Notifications', value: system.database?.counts?.notifications ?? 0, hint: 'outbox rows' },
  ];
  $('system-metrics').innerHTML = cards.map((c) => `
    <div class="metric"><div class="label">${escapeHtml(c.label)}</div><div class="value">${escapeHtml(c.value)}</div><div class="hint">${escapeHtml(c.hint)}</div></div>`).join('');
  $('system-ready').innerHTML = ready.status
    ? `<table><tbody>
        <tr><th>Status</th><td>${escapeHtml(ready.status)}</td></tr>
        <tr><th>Database</th><td>${ready.checks?.database?.ok ? 'ok' : 'degraded'}${ready.checks?.database?.latencyMs != null ? ` · ${ready.checks.database.latencyMs} ms` : ''}</td></tr>
        ${Object.entries(ready.counts || {}).map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}
      </tbody></table>`
    : '<div class="empty">No readiness data.</div>';
  const events = system.events24h || [];
  const alerts = state.alerts || {};
  const alertList = alerts.alerts || [];
  $('system-alerts').innerHTML = alertList.length
    ? `<table><thead><tr><th>Level</th><th>Code</th><th>Message</th></tr></thead><tbody>${alertList.map((a) => `<tr><td><span class="chip ${a.level === 'critical' ? 'CANCELLED' : 'ACKED'}">${escapeHtml(a.level.toUpperCase())}</span></td><td>${escapeHtml(a.code)}</td><td>${escapeHtml(a.message)}</td></tr>`).join('')}</tbody></table>`
    : `<div class="empty">No alerts — system status: ${escapeHtml(alerts.status || 'unknown')}.</div>`;
  $('system-events').innerHTML = events.length
    ? `<table><thead><tr><th>Event</th><th>Count</th></tr></thead><tbody>${events.map((e) => `<tr><td>${escapeHtml(e.event)}</td><td>${escapeHtml(e.count)}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No events yet.</div>';
}

function render() {
  renderMetrics(state.metrics || { activeRides: 0, completedToday: 0, grossToday: 0, openIncidents: 0, driversOnline: 0, scheduledUpcoming: 0 });
  $('overview-rides').innerHTML = rideRows(state.rides.slice(0, 5));
  $('overview-incidents').innerHTML = incidentRows(state.incidents.slice(0, 5));
  $('rides-table').innerHTML = rideRows(state.rides);
  $('incidents-table').innerHTML = incidentRows(state.incidents);
  $('scheduled-table').innerHTML = scheduledRows(state.scheduled);
  $('series-table').innerHTML = seriesRows(state.series);
  $('audit-table').innerHTML = auditRows(state.audit);
  $('documents-table').innerHTML = documentRows(state.documents);
  renderDrivers();
  renderAccounts();
  renderMoney();
  renderSystem();
  $('last-updated').textContent = 'Updated ' + new Date().toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour12: false });
  bindActions();
}

function bindActions() {
  document.querySelectorAll('[data-cancel-ride]').forEach((el) => {
    el.onclick = async () => {
      if (!confirm('Cancel this ride?')) return;
      try { await api(`/dispatch/rides/${el.dataset.cancelRide}/cancel`, { method: 'POST' }); refresh(); }
      catch (err) { alert(err.message); }
    };
  });
  document.querySelectorAll('[data-approve-doc]').forEach((el) => {
    el.onclick = async () => {
      try { await api(`/dispatch/documents/${el.dataset.approveDoc}/approve`, { method: 'POST' }); refresh(); }
      catch (err) { alert(err.message); }
    };
  });
  document.querySelectorAll('[data-reject-doc]').forEach((el) => {
    el.onclick = async () => {
      try { await api(`/dispatch/documents/${el.dataset.rejectDoc}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'Document not clear' }) }); refresh(); }
      catch (err) { alert(err.message); }
    };
  });
  document.querySelectorAll('[data-resolve-incident]').forEach((el) => {
    el.onclick = async () => {
      try { await api(`/dispatch/incidents/${el.dataset.resolveIncident}/resolve`, { method: 'POST' }); refresh(); }
      catch (err) { alert(err.message); }
    };
  });
}

async function refresh() {
  if (!token) return;
  // Core auth-required calls: a failure here means the session/token is the problem.
  let overview;
  try {
    overview = await api('/dispatch/overview');
  } catch (err) {
    if (err.status === 401) {
      if (!(await refreshAccessToken())) { clearSession(); showLogin(); }
    }
    $('last-updated').textContent = 'Refresh failed: ' + err.message;
    return;
  }
  state.metrics = overview.metrics;
  state.rides = overview.rides || [];
  state.incidents = overview.incidents || [];

  // Secondary panels load independently: one failing panel must not break the console.
  const safe = async (path, fallback = {}) => {
    try { return await api(path); } catch { return fallback; }
  };
  const [rides, incidents, scheduled, audit, documents, reconciliation, ready, system, alerts, drivers, accounts] = await Promise.all([
    safe('/dispatch/rides'),
    safe('/dispatch/incidents'),
    safe('/dispatch/scheduled'),
    safe('/dispatch/audit'),
    safe('/dispatch/documents'),
    safe('/dispatch/reconciliation'),
    safe('/health/ready'),
    safe('/metrics'),
    safe('/health/alerts'),
    safe('/dispatch/drivers'),
    safe('/dispatch/accounts'),
  ]);
  if (rides.rides) state.rides = rides.rides;
  if (incidents.incidents) state.incidents = incidents.incidents;
  state.scheduled = scheduled.scheduledRides || [];
  state.series = scheduled.series || [];
  state.audit = audit.entries || [];
  state.documents = documents.documents || [];
  state.reconciliation = reconciliation;
  state.ready = ready;
  state.system = system;
  state.alerts = alerts;
  state.drivers = drivers.drivers || [];
  state.accounts = accounts.accounts || [];
  render();
}

// Keep the API field in sync with the resolved base so ?api= and the saved value win.
if ($('api-input')) $('api-input').value = apiBase;

on('admin-signin', async () => {
  $('login-error').textContent = '';
  const typed = ($('api-input')?.value || '').trim().replace(/\/$/, '');
  if (!typed) { $('login-error').textContent = 'Enter the API URL'; return; }
  apiBase = typed;
  localStorage.setItem(API_KEY, apiBase);
  const baseEl = $('api-base'); if (baseEl) baseEl.textContent = apiBase;
  try {
    const body = await api('/auth/admin-pin', {
      method: 'POST',
      body: JSON.stringify({ phone: $('admin-phone').value.trim(), pin: $('admin-pin').value.trim() }),
    });
    token = body.tokens.accessToken;
    refreshToken = body.tokens.refreshToken || '';
    localStorage.setItem(TOKEN_KEY, token);
    if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);
    $('ops-phone').textContent = `${body.user.phone} · admin`;
    showApp();
  } catch (err) { $('login-error').textContent = err.message; }
});

on('refresh', refresh);
on('change-pin', () => {
  $('pin-error').textContent = '';
  $('pin-current').value = '';
  $('pin-new').value = '';
  $('pin-confirm').value = '';
  $('pin-modal').classList.remove('hidden');
  setTimeout(() => $('pin-current')?.focus(), 50);
});
on('pin-cancel', () => $('pin-modal')?.classList.add('hidden'));
on('pin-save', async () => {
  const err = $('pin-error');
  err.textContent = '';
  const currentPin = $('pin-current').value.trim();
  const newPin = $('pin-new').value.trim();
  const confirmPin = $('pin-confirm').value.trim();
  if (!/^\d{4,6}$/.test(currentPin)) { err.textContent = 'Enter your current PIN.'; return; }
  if (!/^\d{4,6}$/.test(newPin)) { err.textContent = 'New PIN must be 4–6 digits.'; return; }
  if (newPin !== confirmPin) { err.textContent = 'New PINs do not match.'; return; }
  if (newPin === currentPin) { err.textContent = 'Choose a different PIN.'; return; }
  try {
    await api('/auth/admin/change-pin', {
      method: 'POST',
      body: JSON.stringify({ currentPin, newPin }),
    });
    $('pin-modal').classList.add('hidden');
    alert('PIN updated. Use the new PIN next time you sign in.');
  } catch (e) { err.textContent = e.message; }
});

on('signout', () => { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(REFRESH_KEY); token = ''; refreshToken = ''; clearInterval(refreshTimer); showLogin(); });
document.querySelectorAll('[data-view]').forEach((el) => { el.onclick = () => setView(el.dataset.view); });

async function boot() {
  if (!token || !apiBase) { showLogin(); return; }
  $('last-updated').textContent = 'Signing in…';
  try {
    // Confirm the stored token still works; refresh it if it has expired.
    const res = await fetch(`${apiBase}/dispatch/overview`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      if (!(await refreshAccessToken())) { clearSession(); showLogin(); return; }
    } else if (!res.ok) {
      // Cold start / network hiccup: keep the session and let the app retry.
      showApp();
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (body?.metrics) { state.metrics = body.metrics; state.rides = body.rides || []; state.incidents = body.incidents || []; }
    showApp();
  } catch (_) {
    // Network error: keep the session, show the console and let refresh() retry.
    showApp();
  }
}

function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(REFRESH_KEY);
  token = '';
  refreshToken = '';
}

boot();
