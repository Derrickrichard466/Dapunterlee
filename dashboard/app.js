const $ = (id) => document.getElementById(String(id).replace(/^#/, ''));

const state = {
  busy: false,
  browser: false,
  telegram: false,
  symbol: null,
  pairName: null,
  marketType: 'forex',
  mode: 'intraday',
  markets: [],
  signals: [],
  stats: {},
  settingsLoaded: false,
  autoTrade: null,
  autoTradeLoaded: false,
  journal: null,
  journalLoaded: false,
  page: 'overview',
  remoteMode: !!window.__DAP_RELAY__,
  user: null,
  devices: [],
  remoteDevice: null,
  remoteOnline: false,
  authMode: 'login',
  relayStatus: null,
};

let timerInt = null;
let timerStart = 0;
let ws = null;
let wsRetry = null;
let wsConnectedOnce = false;
let toastTimer = null;
let lotCalcInFlight = false;
let autoRefreshTimer = null;
let autoTradeRefreshInFlight = false;
let signalPreviewRefreshInFlight = false;
let journalRefreshInFlight = false;
let journalLastRefresh = 0;
const activityEntries = [];
const notifiedExecutions = new Set();
const signalModal = {
  id: null,
  preview: null,
  previewLoading: false,
  previewError: null,
  busy: false,
  seq: 0,
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtNum(v) {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : String(v);
}

function dirClass(direction) {
  const d = String(direction || '').toLowerCase();
  return d === 'buy' ? 'buy' : d === 'sell' ? 'sell' : 'other';
}

function gradeClass(grade) {
  const g = String(grade || '').toUpperCase();
  return ['A', 'B', 'C'].includes(g) ? g : 'X';
}

function fmtDate(value) {
  const d = new Date(value || Date.now());
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtFullDate(value) {
  const d = new Date(value || Date.now());
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function toast(message, type = '') {
  const el = $('toast');
  el.textContent = message;
  const tone = type === 'error' ? ' error' : type === 'warning' ? ' warning' : '';
  el.className = `toast${tone}`;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, type === 'error' || type === 'warning' ? 6500 : 3200);
}

async function call(name, ...args) {
  const map = {
    'state:get': ['/api/status', 'GET'],
    'markets:get': ['/api/markets', 'GET'],
    'signals:list': ['/api/signals?limit=200', 'GET'],
    'signals:delete': ['/api/signals/', 'DELETE'],
    'signals:placeTrade': ['/api/signals/', 'POST'],
    'autotrade:lotSize': ['/api/autotrade/lot-size', 'POST'],
    'stats:get': ['/api/stats', 'GET'],
    'logs:get': ['/api/logs', 'GET'],
    'settings:get': ['/api/settings', 'GET'],
    'settings:save': ['/api/settings', 'PUT'],
    'session:start': ['/api/operator/session', 'POST'],
    'browser:start': ['/api/operator/browser/start', 'POST'],
    'browser:stop': ['/api/operator/browser/stop', 'POST'],
    'telegram:toggle': ['/api/operator/telegram', 'POST'],
    'autotrade:status': ['/api/autotrade/status', 'GET'],
    'journal:get': ['/api/autotrade/journal', 'GET'],
    'autotrade:connect': ['/api/autotrade/connect', 'POST'],
    'autotrade:login': ['/api/autotrade/mt5-login', 'POST'],
    'autotrade:save': ['/api/autotrade/settings', 'PUT'],
    'autotrade:close': ['/api/autotrade/close', 'POST'],
    'autotrade:closeAll': ['/api/autotrade/close-all', 'POST'],
    'relay:status': ['/api/relay/status', 'GET'],
    'relay:pair': ['/api/relay/pair', 'POST'],
    'relay:unpair': ['/api/relay/unpair', 'POST'],
    'relay:reconnect': ['/api/relay/reconnect', 'POST'],
  };
  const [url, method] = map[name] || [];
  if (!url) return { ok: false, error: `unknown action: ${name}` };
  const opts = { method, headers: { 'Content-Type': 'application/json' } };

  if (name === 'signals:delete') {
    const res = await apiFetch(url + encodeURIComponent(args[0]), { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `delete failed (${res.status})`);
    return data;
  }
  if (name === 'signals:placeTrade') {
    const res = await apiFetch(url + encodeURIComponent(args[0]) + '/place-trade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `place trade failed (${res.status})`);
    return data;
  }
  if (name === 'autotrade:lotSize') {
    opts.body = JSON.stringify(args[0] || {});
  }
  if (name === 'session:start') {
    opts.body = JSON.stringify({ pair: args[0], marketType: args[1], mode: args[2] });
  }
  if (name === 'telegram:toggle') {
    opts.body = JSON.stringify({ on: args[0] });
  }
  if (name === 'settings:save') {
    opts.body = JSON.stringify(args[0] || {});
  }
  if (name === 'autotrade:save') {
    opts.body = JSON.stringify(args[0] || {});
  }
  if (name === 'autotrade:close') {
    opts.body = JSON.stringify({ ticket: args[0], volume: args[1] });
  }
  if (name === 'autotrade:login') {
    opts.body = JSON.stringify(args[0] || {});
  }
  if (name === 'relay:pair') {
    opts.body = JSON.stringify(args[0] || {});
  }

  const res = await apiFetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${name} failed (${res.status})`);
  return data;
}

function apiFetch(url, opts = {}) {
  if (!state.remoteMode) return fetch(url, opts);
  if (!state.remoteDevice) return Promise.reject(new Error('Select a paired laptop first'));
  const target = `/api/proxy/${encodeURIComponent(state.remoteDevice)}${url}`;
  return fetch(target, { credentials: 'same-origin', ...opts });
}

/* ---------- Navigation ---------- */

const PAGES = {
  overview: {
    title: 'Overview',
    subtitle: 'Monitor market analysis and generated signals',
  },
  signals: {
    title: 'Signals',
    subtitle: 'Browse and manage all generated trade signals',
  },
  journal: {
    title: 'Trade Journal',
    subtitle: 'Per-account wins, losses and closed trades — each MT5 login keeps its own journal',
  },
  settings: {
    title: 'Settings',
    subtitle: 'Manage API keys, AI models, Telegram and trading defaults',
  },
  autotrade: {
    title: 'Auto Trade',
    subtitle: 'MetaTrader 5 execution for approved Grade A+B signals on demo or live accounts',
  },
  setup: {
    title: 'Requirements & Installation',
    subtitle: 'Required tools and installation steps for full functionality',
  },
};

function showPage(page) {
  if (!PAGES[page]) return;
  state.page = page;
  document.querySelectorAll('.page').forEach((el) => {
    el.hidden = el.id !== `page-${page}`;
  });
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === page);
  });
  $('page-title').textContent = PAGES[page].title;
  $('page-subtitle').textContent = PAGES[page].subtitle;
  if (page === 'settings') {
    if (!state.settingsLoaded) loadSettings();
    loadRelayStatus({ silent: true });
  }
  if (page === 'autotrade') loadAutoTradeStatus({ fillForm: !state.autoTradeLoaded, silent: true });
  if (page === 'journal') loadJournal({ silent: true });
}

/* ---------- State & status rendering ---------- */

function updateRunBadge() {
  const badge = $('run-status');
  if (state.busy) {
    badge.textContent = 'Running';
    badge.className = 'soft-badge running';
  } else if (state.browser) {
    badge.textContent = 'Browser ready';
    badge.className = 'soft-badge good';
  } else {
    badge.textContent = 'Idle';
    badge.className = 'soft-badge';
  }
}

function updateBrowserUi() {
  const pill = $('pill-browser');
  pill.className = `pill ${state.browser ? 'on' : 'off'}`;
  pill.innerHTML = `<i></i>${state.browser ? 'Browser online' : 'Browser offline'}`;
  $('side-dot-browser').classList.toggle('on', state.browser);
  $('side-browser').textContent = state.browser ? 'Online' : 'Offline';
  $('btn-stop').disabled = !state.browser;
  $('btn-restart').disabled = !state.browser;
  updateRunBadge();
}

function updateTelegramUi() {
  const pill = $('pill-telegram');
  pill.className = `pill ${state.telegram ? 'on' : 'off'}`;
  pill.innerHTML = `<i></i>${state.telegram ? 'Telegram active' : 'Telegram stopped'}`;
  $('side-dot-telegram').classList.toggle('on', state.telegram);
  $('side-telegram').textContent = state.telegram ? 'Active' : 'Stopped';
  $('btn-telegram-toggle').textContent = state.telegram ? 'Disable Telegram' : 'Enable Telegram';
}

function updateCurrentPair() {
  const label = [state.pairName || state.symbol || '—'];
  if (state.symbol && state.pairName && state.symbol !== state.pairName) label.push(state.symbol);
  label.push((state.mode || 'intraday').toUpperCase());
  $('current-pair').textContent = label.join(' · ');
}

function setMode(mode) {
  const next = ['swing', 'intraday', 'scalping'].includes(mode) ? mode : 'intraday';
  state.mode = next;
  document.querySelectorAll('#mode-group .mode-option').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === next);
  });
  updateCurrentPair();
}

function updateTimer() {
  const elapsed = Date.now() - timerStart;
  const s = Math.floor(elapsed / 1000);
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  $('run-timer').textContent = `${h}:${m}:${ss}`;
}

function setBusy(busy) {
  state.busy = !!busy;
  const btn = $('btn-start');
  btn.disabled = state.busy;
  $('btn-start-label').textContent = state.busy ? 'Running…' : 'Start Analysis';
  if (state.busy) {
    timerStart = Date.now();
    $('run-timer').textContent = '00:00:00';
    if (timerInt) clearInterval(timerInt);
    timerInt = setInterval(updateTimer, 1000);
  } else if (timerInt) {
    clearInterval(timerInt);
    timerInt = null;
  }
  updateRunBadge();
}

function setProgress(text) {
  const box = $('progress-box');
  box.hidden = !text;
  if (text) $('progress-text').textContent = text;
}

function applyStats(stats) {
  if (!stats) return;
  state.stats = { ...state.stats, ...stats };
  const total = Number(state.stats.total) || 0;
  const wins = Number(state.stats.wins) || 0;
  const losses = Number(state.stats.losses) || 0;
  $('stat-total').textContent = String(total);
  $('stat-winrate').textContent = `${Number(state.stats.winRate) || 0}%`;
  $('stat-record').textContent = `${wins} wins · ${losses} losses`;
  $('stat-gradea').textContent = String(Number(state.stats.gradeA) || 0);
  $('stat-approved').textContent = String(Number(state.stats.approved) || 0);
  $('nav-signal-count').textContent = String(total);
  renderSignals();
}

function applyState(s) {
  if (!s) return;
  if (s.symbol !== undefined) state.symbol = s.symbol;
  if (s.pairName !== undefined) state.pairName = s.pairName;
  if (s.marketType !== undefined) state.marketType = s.marketType;
  if (s.mode !== undefined) setMode(s.mode);
  if (s.busy !== undefined) setBusy(s.busy);
  if (s.browserRunning !== undefined) {
    state.browser = !!s.browserRunning;
    updateBrowserUi();
  }
  if (s.telegramRunning !== undefined) {
    state.telegram = !!s.telegramRunning;
    updateTelegramUi();
  }
  if (s.stats) applyStats(s.stats);
  updateCurrentPair();
}

/* ---------- Markets & pair selectors ---------- */

function fillPairSelect(marketId) {
  const market = state.markets.find((m) => m.id === marketId) || state.markets[0];
  const sel = $('pair-select');
  if (!market) {
    sel.innerHTML = '';
    return;
  }
  sel.innerHTML = market.symbols
    .map((s) => `<option value="${esc(s.id)}" data-symbol="${esc(s.symbol)}">${esc(s.name)} — ${esc(s.symbol)}</option>`)
    .join('');
  if (state.symbol) {
    const match = [...sel.options].find((o) => o.dataset.symbol === state.symbol);
    if (match) sel.value = match.value;
  }
}

function populateMarketSelect() {
  const sel = $('market-select');
  const current = sel.value || state.marketType || 'forex';
  sel.innerHTML = state.markets
    .map((m) => `<option value="${esc(m.id)}">${esc(m.label)} (${m.count})</option>`)
    .join('');
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
  else if ([...sel.options].some((o) => o.value === state.marketType)) sel.value = state.marketType;
  fillPairSelect(sel.value);
}

function syncSelectsToState() {
  const msel = $('market-select');
  if (state.marketType && [...msel.options].some((o) => o.value === state.marketType)) {
    msel.value = state.marketType;
  }
  fillPairSelect(msel.value);
}

/* ---------- Signals rendering ---------- */

function signalExecutionMeta(exec) {
  const status = String(exec?.status || '').toLowerCase();
  const map = {
    executed: { label: 'Executed', cls: 'good' },
    dry_run: { label: 'Dry run', cls: 'good' },
    partial: { label: 'Partial', cls: 'running' },
    rejected: { label: 'Rejected', cls: 'bad' },
    error: { label: 'Error', cls: 'bad' },
    processing: { label: 'Processing', cls: 'running' },
  };
  return map[status] || { label: 'Not placed', cls: '' };
}

function canPlaceSignal(signal) {
  const status = String(signal?.execution?.status || '').toLowerCase();
  return !status || ['rejected', 'error', 'dry_run'].includes(status);
}

function executionTitle(exec) {
  if (!exec) return 'Not sent to Auto Trade yet';
  return [exec.code, exec.reason].filter(Boolean).join(' · ') || executionLabel(exec.status);
}

function executionLabel(status) {
  return signalExecutionMeta({ status }).label;
}

function filteredSignals() {
  const query = ($('signal-search')?.value || '').trim().toLowerCase();
  const grade = $('signal-grade-filter')?.value || '';
  return state.signals.filter((s) => {
    if (grade && String(s.grade || '').toUpperCase() !== grade) return false;
    if (!query) return true;
    return [s.pair, s.direction, s.reason, s.grade, s.execution?.status, s.execution?.reason, s.execution?.code]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(query));
  });
}

function renderRecentSignals() {
  const body = $('recent-signals-body');
  if (!body) return;
  const list = state.signals.slice(0, 7);
  if (!list.length) {
    body.innerHTML = '<tr><td colspan="7" class="table-empty">No signals yet — start an analysis.</td></tr>';
    return;
  }
  body.innerHTML = list
    .map((s) => {
      const dir = dirClass(s.direction);
      return `<tr class="signal-row" data-signal-id="${esc(s.id)}" title="Open signal details">
        <td class="pair-cell">${esc(s.pair)}</td>
        <td><span class="dir-badge ${dir}">${esc(s.direction || '—')}</span></td>
        <td>${fmtNum(s.entry)}</td>
        <td>${fmtNum(s.stop_loss ?? s.sl)}</td>
        <td>${fmtNum(s.tp1)}</td>
        <td><span class="grade-chip ${gradeClass(s.grade)}">${esc(s.grade || '—')}</span></td>
        <td class="cell-muted">${fmtDate(s.created_at)}</td>
      </tr>`;
    })
    .join('');
}

function renderFullSignals() {
  const body = $('signals-body');
  if (!body) return;
  const list = filteredSignals();
  $('signals-count').textContent = `${list.length} of ${state.signals.length} signals`;
  if (!list.length) {
    body.innerHTML = '<tr><td colspan="12" class="table-empty">No matching signals.</td></tr>';
    return;
  }
  body.innerHTML = list
    .map((s) => {
      const dir = dirClass(s.direction);
      const meta = signalExecutionMeta(s.execution);
      const execStatus = String(s.execution?.status || '').toLowerCase();
      const action = ['rejected', 'error'].includes(execStatus) ? 'View' : canPlaceSignal(s) ? 'Trade' : 'View';
      return `<tr class="signal-row" data-signal-id="${esc(s.id)}">
        <td class="pair-cell">${esc(s.pair)}</td>
        <td><span class="dir-badge ${dir}">${esc(s.direction || '—')}</span></td>
        <td>${fmtNum(s.entry)}</td>
        <td>${fmtNum(s.stop_loss ?? s.sl)}</td>
        <td>${fmtNum(s.tp1)}</td>
        <td>${fmtNum(s.tp2)}</td>
        <td>${fmtNum(s.tp3)}</td>
        <td>${fmtNum(s.confidence)}%</td>
        <td><span class="grade-chip ${gradeClass(s.grade)}">${esc(s.grade || '—')}</span></td>
        <td><span class="soft-badge ${meta.cls}" title="${esc(executionTitle(s.execution))}">${esc(meta.label)}</span></td>
        <td class="cell-muted" title="${esc(fmtFullDate(s.created_at))}">${fmtDate(s.created_at)}</td>
        <td class="signal-actions-cell">
          <button type="button" class="btn ghost small signal-open-btn" data-id="${esc(s.id)}">${action}</button>
          <button type="button" class="btn danger-soft del-btn" data-id="${esc(s.id)}">Delete</button>
        </td>
      </tr>`;
    })
    .join('');
}

function renderSignals() {
  renderRecentSignals();
  renderFullSignals();
  if (signalModal.id) renderSignalModal();
}

async function loadSignals() {
  const data = await call('signals:list');
  state.signals = Array.isArray(data) ? data : data.signals || [];
  renderSignals();
}

async function loadStats() {
  const stats = await call('stats:get');
  applyStats(stats);
}

/* ---------- Result rendering ---------- */

function renderResult(outcome) {
  const box = $('result');
  const badge = $('result-badge');
  if (!outcome) return;

  if (outcome.outcome === 'trade' && outcome.signal) {
    const s = outcome.signal;
    const dir = dirClass(s.direction);
    badge.textContent = 'Trade Signal';
    badge.className = 'soft-badge good';
    const notes = [];
    if (s.execute_tf) notes.push(`Execute timeframe: ${esc(s.execute_tf)}`);
    if (s.fundamental_bias) {
      const confirmed = s.fundamental_confirmed === true ? ' (confirmed)' : s.fundamental_confirmed === false ? ' (unconfirmed)' : '';
      notes.push(`Fundamental: ${esc(s.fundamental_bias)}${confirmed}${s.fundamental_note ? ` — ${esc(s.fundamental_note)}` : ''}`);
    } else if (s.fundamental_note) {
      notes.push(esc(s.fundamental_note));
    }
    box.innerHTML = `
      <div class="verdict-card">
        <div class="verdict-top">
          <span class="verdict-pair">${esc(s.pair)}</span>
          <span class="verdict-dir ${dir}">${esc(s.direction || '—')}</span>
          <span class="verdict-grade ${gradeClass(s.grade)}">Grade ${esc(s.grade || '—')}</span>
        </div>
        <div class="verdict-grid">
          <div class="verdict-cell"><label>Entry</label><b>${fmtNum(s.entry)}</b></div>
          <div class="verdict-cell"><label>Stop Loss</label><b>${fmtNum(s.sl)}</b></div>
          <div class="verdict-cell"><label>TP1</label><b>${fmtNum(s.tp1)}</b></div>
          <div class="verdict-cell"><label>TP2</label><b>${fmtNum(s.tp2)}</b></div>
          <div class="verdict-cell"><label>TP3</label><b>${fmtNum(s.tp3)}</b></div>
          <div class="verdict-cell"><label>R:R</label><b>${esc(s.riskReward || '—')}</b></div>
          <div class="verdict-cell"><label>Confidence</label><b>${fmtNum(s.confidence)}%</b></div>
          <div class="verdict-cell"><label>Execute TF</label><b>${esc(s.execute_tf || '—')}</b></div>
          <div class="verdict-cell"><label>Grade</label><b>${esc(s.grade || '—')}</b></div>
        </div>
        ${s.reason ? `<div class="verdict-note">${esc(s.reason)}</div>` : ''}
        ${notes.length ? `<div class="verdict-note">${notes.join('<br>')}</div>` : ''}
      </div>`;
    return;
  }

  if (outcome.outcome === 'wait' && outcome.wait) {
    const w = outcome.wait;
    badge.textContent = 'Wait';
    badge.className = 'soft-badge running';
    box.innerHTML = `
      <div class="verdict-wait">
        <b>WAIT — ${esc(w.pair || '')} (bias ${esc(w.bias || '?')})</b>
        <small>
          Monitor: <b>${fmtNum(w.wait_for_price)}</b> (${esc(w.wait_for_zone || '')})<br>
          Fire: ${esc(w.wait_direction || '')} on ${esc(w.trigger_condition || '')}<br>
          Invalid: ${esc(w.invalidation || '')}<br>
          Valid until: ${esc(w.valid_until || '')}
        </small>
      </div>`;
    return;
  }

  if (outcome.outcome === 'no_trade') {
    badge.textContent = 'No Trade';
    badge.className = 'soft-badge';
    box.innerHTML = `<div class="verdict-message no-trade">NO TRADE<small>${esc(outcome.reason || 'No valid setup found.')}</small></div>`;
    return;
  }

  if (outcome.outcome === 'error') {
    badge.textContent = 'Error';
    badge.className = 'soft-badge bad';
    box.innerHTML = `<div class="verdict-message error">Analysis failed<small>${esc(outcome.error || 'Unknown error')}</small></div>`;
    return;
  }

  badge.textContent = 'Done';
  badge.className = 'soft-badge';
  box.innerHTML = `<div class="verdict-message no-trade">${esc(outcome.outcome || 'Done')}</div>`;
}

/* ---------- Activity ---------- */

function renderActivity() {
  const list = $('activity-list');
  if (!activityEntries.length) {
    list.innerHTML = '<div class="activity-empty">No activity yet.</div>';
    return;
  }
  list.innerHTML = activityEntries
    .map(
      (item) => `<div class="activity-item">
        <span class="activity-dot"></span>
        <div class="activity-body">
          <div class="activity-msg">${esc(item.message)}</div>
          <div class="activity-time">${esc(fmtDate(item.time))}</div>
        </div>
      </div>`
    )
    .join('');
}

function pushActivity(entry) {
  if (!entry) return;
  const message = entry.message || entry.msg;
  if (!message) return;
  activityEntries.unshift({ message: String(message), time: entry.time || new Date().toISOString() });
  if (activityEntries.length > 40) activityEntries.pop();
  renderActivity();
}

async function loadActivity() {
  try {
    const logs = await call('logs:get');
    if (!Array.isArray(logs)) return;
    const items = logs.slice(-30).reverse().map((entry) => ({
      message: String(entry.message || entry.msg || ''),
      time: entry.time || new Date().toISOString(),
    }));
    activityEntries.length = 0;
    activityEntries.push(...items.filter((i) => i.message));
    renderActivity();
  } catch {}
}

/* ---------- Actions ---------- */

async function startAnalysis() {
  if (state.busy) return;
  const custom = $('custom-symbol').value.trim();
  const pairId = custom || $('pair-select').value;
  const marketType = $('market-select').value || state.marketType || 'forex';
  if (!pairId) {
    toast('Choose a pair first', 'error');
    return;
  }
  setBusy(true);
  setProgress('Starting browser and Telegram…');
  try {
    const r = await call('session:start', pairId, marketType, state.mode);
    if (r && r.ok === false) {
      setProgress('');
      setBusy(false);
      renderResult({ outcome: 'error', error: r.error || 'Failed to start' });
      toast(r.error || 'Failed to start', 'error');
    } else if (r && r.outcome) {
      let outcome = r.outcome;
      if (outcome && typeof outcome === 'object' && outcome.outcome && typeof outcome.outcome === 'object') {
        outcome = outcome.outcome;
      }
      handleOutcome(outcome);
    } else {
      setProgress('');
      setBusy(false);
    }
  } catch (e) {
    setProgress('');
    setBusy(false);
    renderResult({ outcome: 'error', error: e.message });
    toast(e.message, 'error');
  }
}

function handleOutcome(outcome) {
  setBusy(false);
  setProgress('');
  renderResult(outcome || { outcome: 'no_trade' });
  loadSignals()
    .then(loadStats)
    .catch(() => {});
}

async function stopBrowser() {
  try {
    const r = await call('browser:stop');
    if (r && r.ok === false) toast(r.error || 'Stop failed', 'error');
    applyState(await call('state:get'));
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function restartBrowser() {
  try {
    if (state.browser) await call('browser:stop');
    const r = await call('browser:start');
    if (r && r.ok === false) toast(r.error || 'Failed to start browser', 'error');
    applyState(await call('state:get'));
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function toggleTelegram() {
  try {
    const r = await call('telegram:toggle', !state.telegram);
    if (r && r.ok === false) toast(r.error || 'Telegram toggle failed', 'error');
    else if (r && r.running !== undefined) applyState({ telegramRunning: r.running });
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function refreshDashboard() {
  try {
    const status = await call('state:get');
    applyState(status);
    syncSelectsToState();
    await Promise.all([loadSignals(), loadStats(), loadActivity()]);
    if (state.page === 'journal') await loadJournal({ silent: true });
    if (state.page === 'autotrade') await loadAutoTradeStatus({ silent: true });
    toast('Dashboard refreshed');
  } catch (e) {
    toast(e.message, 'error');
  }
}

/* ---------- Settings ---------- */

const SETTINGS_FIELDS = {
  'ai-api-keys': ['ai', 'apiKeys'],
  'ai-analyst-model': ['ai', 'analystModel'],
  'ai-validator-model': ['ai', 'validatorModel'],
  'ai-fallback-models': ['ai', 'fallbackModels'],
  'ai-max-tokens': ['ai', 'maxTokens'],
  'ai-temperature': ['ai', 'temperature'],
  'ai-validator-temperature': ['ai', 'validatorTemperature'],
  'ai-timeout-ms': ['ai', 'timeoutMs'],
  'ai-max-retries': ['ai', 'maxRetries'],
  'tg-token': ['telegram', 'token'],
  'tg-chat-id': ['telegram', 'chatId'],
  'tr-url': ['trading', 'url'],
  'tr-symbol': ['trading', 'symbol'],
  'tr-account-balance': ['trading', 'accountBalance'],
  'tr-risk-percent': ['trading', 'riskPercent'],
  'tr-jpeg-quality': ['trading', 'jpegQuality'],
  'tr-capture-wait': ['trading', 'captureWaitMs'],
  'tr-timeframes': ['trading', 'timeframes'],
  'tr-scalp-timeframes': ['trading', 'scalpTimeframes'],
  'tr-swing-timeframes': ['trading', 'swingTimeframes'],
};

function fillSettings(settings) {
  if (!settings) return;
  for (const [id, [group, key]] of Object.entries(SETTINGS_FIELDS)) {
    const el = $(id);
    if (!el) continue;
    const value = settings[group] ? settings[group][key] : '';
    el.value = value ?? '';
  }
  const grounding = $('ai-grounding');
  if (grounding) grounding.checked = settings.ai ? settings.ai.grounding !== false : true;
}

function collectSettings() {
  const payload = { ai: {}, telegram: {}, trading: {} };
  for (const [id, [group, key]] of Object.entries(SETTINGS_FIELDS)) {
    const el = $(id);
    if (!el) continue;
    payload[group][key] = el.value.trim();
  }
  payload.ai.grounding = $('ai-grounding').checked;
  return payload;
}

async function loadSettings(showToast = false) {
  try {
    const settings = await call('settings:get');
    fillSettings(settings);
    state.settingsLoaded = true;
    if (showToast) toast('Settings reloaded');
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function saveSettings(event) {
  if (event) event.preventDefault();
  const btn = $('btn-save-settings');
  btn.disabled = true;
  try {
    const r = await call('settings:save', collectSettings());
    if (r && r.ok === false) throw new Error(r.error || 'Save failed');
    if (r && r.settings) fillSettings(r.settings);
    toast('Settings saved');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Auto Trade ---------- */

const AT_POLICY_FIELDS = [
  ['at-grades', 'grades', 'text'],
  ['at-min-confidence', 'minConfidence', 'number'],
  ['at-risk-per-trade', 'riskPerTradePct', 'number'],
  ['at-max-portfolio', 'maxPortfolioRiskPct', 'number'],
  ['at-max-positions-symbol', 'maxPositionsPerSymbol', 'number'],
  ['at-max-open', 'maxOpenPositions', 'number'],
  ['at-daily-loss', 'dailyLossPct', 'number'],
  ['at-margin-level', 'marginLevelMin', 'number'],
  ['at-magic', 'magic', 'number'],
  ['at-bridge-port', 'bridgePort', 'number'],
];

function fmtMoney(value, currency = '') {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${n.toLocaleString([], { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`;
}

function fmtSignedMoney(value, currency = '') {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${n > 0 ? '+' : ''}${fmtMoney(n, currency)}`;
}

function fmtPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return '—';
  const digits = n >= 1000 ? 2 : n >= 100 ? 3 : n >= 1 ? 5 : 6;
  return n.toFixed(digits).replace(/\.?0+$/, '');
}

function fmtLots(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return String(n);
}

function fillAutoTradePolicy(policy) {
  if (!policy) return;
  for (const [id, key, type] of AT_POLICY_FIELDS) {
    const el = $(id);
    if (!el) continue;
    let value = policy[key];
    if (key === 'grades' && Array.isArray(value)) value = value.join(',');
    el.value = value === undefined || value === null ? '' : String(value);
  }
  const map = policy.symbolMap;
  const mapEl = $('at-symbol-map');
  if (mapEl) {
    if (typeof map === 'string') mapEl.value = map || '{}';
    else mapEl.value = JSON.stringify(map || {}, null, 2);
  }
  $('at-enabled').checked = !!policy.enabled;
  $('at-dry-run').checked = !!policy.dryRun;
}

function collectAutoTradePolicy() {
  const payload = {
    enabled: $('at-enabled').checked,
    dryRun: $('at-dry-run').checked,
    symbolMap: ($('at-symbol-map').value || '').trim() || '{}',
  };
  for (const [id, key, type] of AT_POLICY_FIELDS) {
    const el = $(id);
    if (!el) continue;
    payload[key] = type === 'number' ? Number(el.value) : el.value.trim();
  }
  return payload;
}

function lotWarningsHtml(warnings) {
  const list = Array.isArray(warnings) ? warnings : [];
  if (!list.length) return '';
  return `<div class="calc-warnings">${list
    .map((w) => `<div class="calc-warning${w.blocking ? ' blocking' : ''}" role="alert">
      <strong>${esc(w.title || w.code || 'Warning')}</strong>
      <span>${esc(w.message || '')}</span>
    </div>`)
    .join('')}</div>`;
}

function renderLotResultHtml(result) {
  if (!result) return '<div class="calc-empty">No calculation available.</div>';
  if (result.ok === false) {
    return `<div class="calc-alert" role="alert">${esc(result.error || 'Calculation failed')}</div>${lotWarningsHtml(result.warnings)}`;
  }
  const currency = result.currency || '';
  const sourceLabel = result.entrySource === 'live' ? 'live market' : result.entrySource === 'signal' ? 'signal entry' : 'entered';
  const lotsText = Number(result.lots) > 0 ? fmtLots(result.lots) : '—';
  const actualRisk = Number(result.lots) > 0
    ? `${fmtMoney(result.riskPerPosition, currency)} <small>per position${Number(result.riskTotal) > 0 ? ` · ${fmtMoney(result.riskTotal, currency)} total` : ''}</small>`
    : '—';
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const profile = result.accountProfile;
  const profileText = profile
    ? `${profile.label || 'Broker-adaptive'} · contract ${fmtNum(profile.contractSize)} · min ${fmtLots(profile.minLot)} · step ${fmtLots(profile.lotStep)}`
    : 'Broker-adaptive';
  return `<div class="calc-result-grid">
    <div class="calc-hero">
      <span class="calc-label">Auto-calculated lots</span>
      <strong>${esc(lotsText)}</strong>
      <small>${esc(result.positionsCalculated)} position · ${esc(String(result.side || '').toUpperCase())} ${esc(result.brokerSymbol || '')} · fixed ${esc(fmtNum(result.riskPct))}% risk</small>
    </div>
    <dl class="calc-details">
      <div><dt>Entry used</dt><dd>${esc(fmtPrice(result.entry))} <small>(${esc(sourceLabel)})</small></dd></div>
      <div><dt>Stop loss</dt><dd>${esc(fmtPrice(result.sl))}</dd></div>
      <div><dt>Account profile</dt><dd>${esc(profileText)}</dd></div>
      <div><dt>Risk budget</dt><dd>${esc(fmtMoney(result.riskBudget, currency))} <small>(${esc(fmtNum(result.riskPct))}%)</small></dd></div>
      ${result.remainingPortfolioRisk !== null && result.remainingPortfolioRisk !== undefined ? `<div><dt>Existing auto risk</dt><dd>${esc(fmtMoney(result.existingRisk, currency))} <small>of ${esc(fmtMoney(result.portfolioRiskCap, currency))} cap</small></dd></div>
      <div><dt>Allocated risk</dt><dd>${esc(fmtMoney(result.allocatedRisk, currency))} <small>${esc(fmtMoney(result.remainingPortfolioRisk, currency))} remaining</small></dd></div>` : ''}
      <div><dt>Risk / position</dt><dd>${esc(fmtMoney(result.perPositionBudget, currency))}</dd></div>
      <div><dt>Minimum lot risk</dt><dd>${esc(fmtMoney(result.minLotRisk, currency))} <small>(${esc(fmtLots(result.minLot))} lot min)</small></dd></div>
      <div><dt>Actual risk</dt><dd>${actualRisk}</dd></div>
    </dl>
  </div>
  ${lotWarningsHtml(warnings)}
  ${!warnings.length && Number(result.lots) > 0 ? '<div class="calc-ok">Risk allocation fits the broker minimum lot.</div>' : ''}`;
}

function applyLotCalcDefaults(data) {
  const acct = data?.account;
  const balanceEl = $('lc-balance');
  const riskEl = $('lc-risk');
  if (acct && Number(acct.balance) > 0 && balanceEl && document.activeElement !== balanceEl) balanceEl.value = String(acct.balance);
  if (riskEl) riskEl.value = '5';
}

async function calculateLotFromForm(event, { silent = false } = {}) {
  if (event) event.preventDefault();
  if (lotCalcInFlight) return;
  lotCalcInFlight = true;
  const btn = $('btn-lc-calc');
  const out = $('lc-result');
  if (!silent) {
    if (btn) btn.disabled = true;
    if (out) out.innerHTML = '<div class="calc-empty">Calculating with live MT5 symbol specifications…</div>';
  }
  try {
    const result = await call('autotrade:lotSize', {
      symbol: ($('lc-symbol')?.value || '').trim(),
      side: $('lc-side')?.value || 'buy',
      entry: ($('lc-entry')?.value || '').trim(),
      sl: ($('lc-sl')?.value || '').trim(),
      balance: ($('lc-balance')?.value || '').trim(),
      applyPortfolioCap: false,
    });
    if (out) out.innerHTML = renderLotResultHtml(result);
  } catch (err) {
    if (out) out.innerHTML = `<div class="calc-alert" role="alert">${esc(err.message)}</div>`;
    if (!silent) toast(err.message, 'error');
  } finally {
    lotCalcInFlight = false;
    if (btn && !silent) btn.disabled = false;
  }
}

function autoRefreshLotCalc() {
  if (lotCalcInFlight) return;
  const symbol = ($('lc-symbol')?.value || '').trim();
  const sl = ($('lc-sl')?.value || '').trim();
  if (!symbol || !sl) return;
  calculateLotFromForm(null, { silent: true });
}

function startAutoRefresh() {
  if (autoRefreshTimer) return;
  autoRefreshTimer = setInterval(() => {
    if (document.hidden) return;
    if (state.page === 'autotrade') {
      if (!autoTradeRefreshInFlight) {
        autoTradeRefreshInFlight = true;
        loadAutoTradeStatus({ silent: true }).finally(() => {
          autoTradeRefreshInFlight = false;
        });
      }
      autoRefreshLotCalc();
    }
    if (state.page === 'journal' && !journalRefreshInFlight && Date.now() - journalLastRefresh >= 3000) {
      journalLastRefresh = Date.now();
      journalRefreshInFlight = true;
      loadJournal({ silent: true }).finally(() => {
        journalRefreshInFlight = false;
      });
    }
    if (signalModal.id && !signalModal.busy && !signalModal.previewLoading && !signalPreviewRefreshInFlight) {
      signalPreviewRefreshInFlight = true;
      loadSignalPreview(signalModal.id, { silent: true }).finally(() => {
        signalPreviewRefreshInFlight = false;
      });
    }
  }, 1000);
}

function renderAutoTradeWarning(data) {
  const el = $('at-warning');
  if (!el) return;
  const executions = Array.isArray(data?.executions) ? data.executions : [];
  const latest = executions[0];
  const status = String(latest?.status || '');
  if (!latest || !['rejected', 'error', 'partial'].includes(status)) {
    el.hidden = true;
    return;
  }
  const pair = latest.signal?.pair || latest.sourceSymbol || latest.brokerSymbol || 'Signal';
  const title = status === 'partial' ? 'Partial auto trade' : 'Auto Trade warning';
  $('at-warning-title').textContent = `${title}: ${pair}`;
  $('at-warning-text').textContent = `${latest.code ? `[${latest.code}] ` : ''}${latest.reason || 'Execution failed'} · ${fmtDate(latest.at)}`;
  el.hidden = false;
}

function renderAutoPositions(positions, policy, currency) {
  const body = $('at-positions-body');
  if (!body) return;
  if (!positions.length) {
    body.innerHTML = '<tr><td colspan="10" class="table-empty">No MT5 positions.</td></tr>';
    return;
  }
  const sorted = [...positions].sort((a, b) => {
    const aa = Number(a.magic || 0) === Number(policy.magic) ? 1 : 0;
    const bb = Number(b.magic || 0) === Number(policy.magic) ? 1 : 0;
    return bb - aa;
  });
  body.innerHTML = sorted
    .map((pos) => {
      const isAuto = Number(pos.magic || 0) === Number(policy.magic);
      const pnl = Number(pos.profit || 0) + Number(pos.swap || 0) + Number(pos.commission || 0);
      const side = String(pos.type || '').toLowerCase();
      const closeBtn = isAuto
        ? `<button type="button" class="btn danger-soft at-close-btn" data-ticket="${esc(pos.ticket)}" data-volume="${esc(pos.volume)}">Close</button>`
        : '<span class="at-muted">—</span>';
      return `<tr>
        <td class="at-ticket">${esc(pos.ticket)}</td>
        <td><strong>${esc(pos.symbol)}</strong>${isAuto ? ' <span class="soft-badge good">auto</span>' : ''}</td>
        <td><span class="dir-badge ${side === 'buy' ? 'buy' : 'sell'}">${esc(side.toUpperCase())}</span></td>
        <td>${esc(fmtNum(pos.volume))}</td>
        <td>${esc(fmtPrice(pos.price_open))}</td>
        <td>${esc(fmtPrice(pos.sl))}</td>
        <td>${esc(fmtPrice(pos.tp))}</td>
        <td class="${pnl >= 0 ? 'at-pos' : 'at-neg'}">${esc(fmtSignedMoney(pnl, currency))}</td>
        <td>${isAuto ? '<span class="soft-badge good">Auto</span>' : '<span class="at-muted">Manual</span>'}</td>
        <td>${closeBtn}</td>
      </tr>`;
    })
    .join('');
}

function renderAutoExecutions(executions) {
  const body = $('at-executions-body');
  if (!body) return;
  const list = Array.isArray(executions) ? executions : [];
  if (!list.length) {
    body.innerHTML = '<tr><td colspan="7" class="table-empty">No auto-trade executions yet.</td></tr>';
    return;
  }
  body.innerHTML = list
    .slice(0, 60)
    .map((ex) => {
      const signal = ex.signal || {};
      const status = String(ex.status || 'unknown');
      const badgeClass =
        status === 'executed' || status === 'dry_run'
          ? 'good'
          : status === 'partial' || status === 'processing'
            ? 'running'
            : 'bad';
      const side = String(ex.side || signal.direction || '').toLowerCase();
      const tickets = Array.isArray(ex.tickets) && ex.tickets.length ? ex.tickets.join(', ') : '';
      const reasonParts = [];
      if (tickets) reasonParts.push(`Tickets: ${tickets}`);
      if (ex.reason) reasonParts.push(ex.reason);
      const reason = reasonParts.join(' · ');
      const pair = signal.pair || ex.sourceSymbol || '—';
      const source = ex.sourceSymbol || signal.symbol || '';
      return `<tr>
        <td>${esc(fmtDate(ex.at))}</td>
        <td><strong>${esc(pair)}</strong>${source ? `<span class="at-exec-reason">${esc(source)}</span>` : ''}</td>
        <td>${ex.brokerSymbol ? `<strong>${esc(ex.brokerSymbol)}</strong>` : '<span class="at-muted">—</span>'}</td>
        <td>${ex.grade ? `<span class="grade-chip ${esc(String(ex.grade).toUpperCase())}">${esc(ex.grade)}</span>` : '<span class="at-muted">—</span>'}</td>
        <td>${side ? `<span class="dir-badge ${side === 'buy' ? 'buy' : 'sell'}">${esc(side.toUpperCase())}</span>` : '<span class="at-muted">—</span>'}</td>
        <td><span class="soft-badge ${badgeClass}">${esc(status.replace(/_/g, ' '))}</span></td>
        <td><span class="at-exec-reason">${esc(reason || '—')}</span></td>
      </tr>`;
    })
    .join('');
}

function prefillMt5Login(data) {
  const loginEl = $('mt5-login');
  const serverEl = $('mt5-server');
  if (!loginEl || !serverEl) return;
  const acct = data?.account;
  const login = String(acct?.login || '').trim();
  const server = String(acct?.server || '').trim();
  if (!loginEl.value && /^\d+$/.test(login) && login !== '0') loginEl.value = login;
  if (!serverEl.value && server && server.toLowerCase() !== 'unknown') serverEl.value = server;
}

function renderAutoTradeStatus(data) {
  if (!data || !data.policy) return;
  const p = data.policy;
  const acct = data.account;
  const bridge = data.bridge || {};
  const terminalOnline = !!(data.terminal && data.terminal.connected);
  const positions = Array.isArray(data.positions) ? data.positions : [];
  const autoPositions = Array.isArray(data.autoPositions) ? data.autoPositions : [];
  const currency = acct?.currency || '';

  $('at-policy-state').textContent = p.enabled ? 'ON' : 'OFF';
  $('at-mode-label').textContent = p.enabled
    ? p.dryRun
      ? 'Dry run — no orders sent'
      : 'Live execution'
    : 'Auto-trading disabled';

  $('at-account').textContent = acct ? `${String(acct.trade_mode || '').toUpperCase()} · ${acct.currency || ''}`.trim() : 'Disconnected';
  $('at-account-meta').textContent = acct ? `${acct.login} · ${acct.server}` : 'Start MT5 and connect';

  const badge = $('at-bridge-badge');
  if (bridge.ok && terminalOnline) {
    badge.textContent = 'Connected';
    badge.className = 'soft-badge good';
  } else if (bridge.ok || bridge.reachable) {
    badge.textContent = 'MT5 offline';
    badge.className = 'soft-badge bad';
  } else {
    badge.textContent = bridge.code === 'BRIDGE_START_FAILED' ? 'Start failed' : 'Stopped';
    badge.className = 'soft-badge';
  }
  $('at-bridge-code').textContent = bridge.ok ? (terminalOnline ? 'OK' : 'OFFLINE') : bridge.code || 'Not connected';

  $('at-server').textContent = acct?.server || '—';
  $('at-login').textContent = acct?.login || '—';
  $('at-trade-mode').textContent = acct ? `${acct.trade_mode}${acct.trade_allowed ? '' : ' · trading disabled'}` : '—';
  $('at-free-margin').textContent = acct ? fmtMoney(acct.margin_free, currency) : '—';
  $('at-margin-level').textContent =
    acct && Number(acct.margin || 0) > 0 ? `${Number(acct.margin_level || 0).toFixed(1)}%` : acct ? '—' : '—';
  $('at-leverage').textContent = acct?.leverage ? `1:${acct.leverage}` : '—';

  const dailyPnl = Number(data.daily?.daily_pnl);
  const dailyEl = $('at-daily-pnl');
  dailyEl.textContent = Number.isFinite(dailyPnl) ? fmtSignedMoney(dailyPnl, currency) : '—';
  dailyEl.className = Number.isFinite(dailyPnl) ? (dailyPnl >= 0 ? 'at-pos' : 'at-neg') : '';

  $('at-balance').textContent = acct ? fmtMoney(acct.balance, currency) : '—';
  $('at-equity').textContent = acct ? `Equity ${fmtMoney(acct.equity, currency)}` : 'Equity —';
  $('at-open-positions').textContent = String(positions.length);
  const autoEl = $('at-auto-positions');
  autoEl.textContent = `Auto ${autoPositions.length} · Daily P&L ${Number.isFinite(dailyPnl) ? fmtSignedMoney(dailyPnl, currency) : '—'}`;
  autoEl.className = Number.isFinite(dailyPnl) ? (dailyPnl >= 0 ? 'at-pos' : 'at-neg') : '';

  const note = $('at-bridge-message');
  if (bridge.ok && !terminalOnline) {
    note.textContent = 'MT5 terminal is offline or not signed in. Enter your MT5 account number, password and server above, then Sign In to MT5.';
  } else if (bridge.ok) {
    note.textContent = p.enabled
      ? p.dryRun
        ? 'Dry run is on: approved signals are validated against MT5 but no orders are sent.'
        : `Live execution is armed on ${acct?.trade_mode || 'MT5'} account. Auto-trade magic ${p.magic}.`
      : 'MT5 is connected. Auto-trading is off; enable it in the policy panel when ready.';
  } else if (p.enabled) {
    note.textContent = `Auto-trading is enabled but MT5 is unavailable: ${bridge.error || bridge.code || 'unknown error'}`;
  } else {
    note.textContent = 'Auto-trading is off. Configure the policy, start MT5, then connect.';
  }

  $('at-positions-subtitle').textContent = `${positions.length} open position(s) · ${autoPositions.length} auto (magic ${p.magic}) · max ${p.maxOpenPositions}`;
  renderAutoPositions(positions, p, currency);
  renderAutoExecutions(data.executions);
  renderAutoTradeWarning(data);
  applyLotCalcDefaults(data);
}

async function loadAutoTradeStatus({ fillForm = false, silent = false } = {}) {
  try {
    const data = await call('autotrade:status');
    state.autoTrade = data;
    if (fillForm || !state.autoTradeLoaded) {
      fillAutoTradePolicy(data.policy || {});
      state.autoTradeLoaded = true;
    }
    prefillMt5Login(data);
    renderAutoTradeStatus(data);
    return data;
  } catch (e) {
    if (!silent) toast(e.message, 'error');
    return null;
  }
}

async function saveAutoTradePolicy(event) {
  if (event) event.preventDefault();
  const btn = $('btn-at-save');
  btn.disabled = true;
  try {
    const r = await call('autotrade:save', { autoTrade: collectAutoTradePolicy() });
    if (r && r.ok === false) throw new Error(r.error || 'Save failed');
    if (r?.settings?.autoTrade) {
      fillAutoTradePolicy(r.settings.autoTrade);
      state.autoTradeLoaded = true;
    }
    if (r?.connected && r.connected.ok === false) {
      toast(`Policy saved; MT5: ${r.connected.error || r.connected.code || 'not connected'}`, 'error');
    } else {
      toast('Auto-trade policy saved');
    }
    await loadAutoTradeStatus({ silent: true });
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function connectAutoTrade() {
  const btn = $('btn-at-connect');
  btn.disabled = true;
  try {
    const r = await call('autotrade:connect');
    if (r && r.ok === false) toast(r.error || `MT5 unavailable (${r.code || 'error'})`, 'error');
    else toast('MT5 connected');
    await loadAutoTradeStatus({ silent: true });
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function closeAutoPosition(ticket, volume) {
  if (!window.confirm(`Close auto-trade position ${ticket}?`)) return;
  try {
    const r = await call('autotrade:close', ticket, volume);
    if (r && r.ok === false) throw new Error(r.error || 'Close failed');
    toast(`Position ${ticket} closed`);
    await loadAutoTradeStatus({ silent: true });
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function loginMt5(event) {
  if (event) event.preventDefault();
  const btn = $('btn-mt5-login');
  const statusEl = $('mt5-login-status');
  const login = ($('mt5-login')?.value || '').trim();
  const password = $('mt5-password')?.value || '';
  const server = ($('mt5-server')?.value || '').trim();
  if (!/^\d+$/.test(login)) {
    statusEl.textContent = 'Enter a numeric MT5 account number.';
    statusEl.className = 'mt5-login-status error';
    toast(statusEl.textContent, 'error');
    return;
  }
  if (!password) {
    statusEl.textContent = 'Enter the MT5 trading password.';
    statusEl.className = 'mt5-login-status error';
    toast(statusEl.textContent, 'error');
    return;
  }
  if (!server) {
    statusEl.textContent = 'Enter the MT5 server name or address.';
    statusEl.className = 'mt5-login-status error';
    toast(statusEl.textContent, 'error');
    return;
  }
  btn.disabled = true;
  statusEl.textContent = 'Signing in to MT5...';
  statusEl.className = 'mt5-login-status';
  try {
    const r = await call('autotrade:login', { login, password, server });
    if (r?.ok) {
      const acct = r.account || {};
      statusEl.textContent = `Connected to ${acct.login || login} - ${acct.server || server}`;
      statusEl.className = 'mt5-login-status ok';
      $('mt5-password').value = '';
      toast(`MT5 signed in to ${acct.login || login}`);
    } else {
      statusEl.textContent = r?.error || 'MT5 sign in failed';
      statusEl.className = 'mt5-login-status error';
      toast(statusEl.textContent, 'error');
    }
    await loadAutoTradeStatus({ silent: true });
    if (state.page === 'journal') loadJournal({ silent: true });
  } catch (e) {
    statusEl.textContent = e.message || 'MT5 sign in failed';
    statusEl.className = 'mt5-login-status error';
    toast(statusEl.textContent, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function closeAllAutoPositions() {
  const p = state.autoTrade?.policy;
  if (!window.confirm(`Close all Auto Trade positions for magic ${p?.magic ?? '—'}? Manual positions are not touched.`)) return;
  const btn = $('btn-at-close-all');
  btn.disabled = true;
  try {
    const r = await call('autotrade:closeAll');
    if (r && r.ok === false) throw new Error(r.error || 'Close-all failed');
    const count = r?.count ?? 0;
    toast(count ? `Closed ${count} auto position(s)` : 'No auto positions to close');
    await loadAutoTradeStatus({ silent: true });
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function renderJournal(data) {
  const acct = data?.account || null;
  const currency = acct?.currency || '';
  const summary = data?.summary || {
    total: 0,
    wins: 0,
    losses: 0,
    breakeven: 0,
    winRate: 0,
    grossProfit: 0,
    grossLoss: 0,
    netProfit: 0,
    profitFactor: null,
  };
  const trades = Array.isArray(data?.trades) ? data.trades : [];
  const accounts = Array.isArray(data?.accounts) ? data.accounts : [];

  const warning = $('journal-warning');
  if (warning) {
    if (data && data.ok === false) {
      warning.hidden = false;
      const detail = data.error || data.code || 'MetaTrader 5 is not connected';
      $('journal-warning-text').textContent = acct
        ? `${detail}. Showing the saved journal for ${acct.login} · ${acct.server}.`
        : `${detail}. Connect the MT5 account to load its trade journal.`;
    } else {
      warning.hidden = true;
    }
  }

  $('journal-account').textContent = acct
    ? `${String(acct.trade_mode || '').toUpperCase()} · ${acct.currency || ''}`.trim()
    : 'Disconnected';
  $('journal-account-meta').textContent = acct ? `${acct.login} · ${acct.server}` : 'Connect MetaTrader 5 to load the journal';
  $('journal-wins').textContent = String(Number(summary.wins) || 0);
  $('journal-wins-meta').textContent = `Win rate ${Number(summary.winRate) || 0}%`;
  $('journal-losses').textContent = String(Number(summary.losses) || 0);
  $('journal-losses-meta').textContent = `Breakeven ${Number(summary.breakeven) || 0}`;
  const netEl = $('journal-net');
  const net = Number(summary.netProfit) || 0;
  netEl.textContent = acct ? fmtSignedMoney(net, currency) : '—';
  netEl.className = acct ? (net >= 0 ? 'at-pos' : 'at-neg') : '';
  $('journal-net-meta').textContent = `${Number(summary.total) || 0} closed trade(s)`;

  $('journal-subtitle').textContent = acct
    ? `Wins and losses for ${acct.login} · ${acct.server}${acct.name || acct.company ? ` · ${acct.name || acct.company}` : ''}`
    : 'Wins, losses and closed trades for the MT5 account currently logged in';

  const openText = data?.ok
    ? `${Number(data.openCount) || 0} · ${fmtSignedMoney(data.floatingProfit, currency)}`
    : '—';
  const rows = [
    ['Status', data?.ok ? 'Live from MT5' : 'Offline / saved journal'],
    ['Account', acct ? `${acct.login} · ${acct.server}` : '—'],
    ['Name / Broker', [acct?.name, acct?.company].filter(Boolean).join(' · ') || '—'],
    ['Trade mode', acct ? `${String(acct.trade_mode || '').toUpperCase()}${acct.trade_allowed ? '' : ' · trading disabled'}` : '—'],
    ['Currency', acct?.currency || '—'],
    ['Balance', acct ? fmtMoney(acct.balance, currency) : '—'],
    ['Equity', acct ? fmtMoney(acct.equity, currency) : '—'],
    ['Open positions / floating', openText],
    ['Closed trades', String(Number(summary.total) || 0)],
    ['Wins / losses / breakeven', `${Number(summary.wins) || 0} / ${Number(summary.losses) || 0} / ${Number(summary.breakeven) || 0}`],
    ['Win rate', `${Number(summary.winRate) || 0}%`],
    ['Gross profit', fmtMoney(summary.grossProfit, currency)],
    ['Gross loss', fmtMoney(summary.grossLoss, currency)],
    ['Net P&L', fmtSignedMoney(summary.netProfit, currency)],
    ['Profit factor', summary.profitFactor === null || summary.profitFactor === undefined ? '—' : String(summary.profitFactor)],
    ['Journal updated', data?.updatedAt ? fmtDate(data.updatedAt) : '—'],
  ];
  $('journal-details').innerHTML = rows
    .map(([label, value]) => `<div class="at-kv-row"><span>${esc(label)}</span><b>${esc(value)}</b></div>`)
    .join('');

  const tradesBody = $('journal-trades-body');
  if (!trades.length) {
    tradesBody.innerHTML = '<tr><td colspan="10" class="table-empty">No closed trades in this account journal yet.</td></tr>';
  } else {
    tradesBody.innerHTML = trades
      .map((trade) => {
        const outcome = String(trade.outcome || '').toLowerCase();
        const netValue = Number(trade.netProfit) || 0;
        const side = String(trade.side || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
        const outcomeLabel = outcome === 'win' ? 'Win' : outcome === 'loss' ? 'Loss' : 'Breakeven';
        const outcomeClass = outcome === 'win' ? 'good' : outcome === 'loss' ? 'bad' : '';
        return `<tr>
          <td>${esc(trade.closeTime ? fmtDate(trade.closeTime) : '—')}</td>
          <td class="at-ticket">${esc(trade.ticket || '—')}</td>
          <td><strong>${esc(trade.symbol || '—')}</strong></td>
          <td><span class="dir-badge ${side}">${esc(side.toUpperCase())}</span></td>
          <td>${esc(fmtLots(trade.volume))}</td>
          <td>${esc(fmtPrice(trade.openPrice))}</td>
          <td>${esc(fmtPrice(trade.closePrice))}</td>
          <td class="${netValue >= 0 ? 'at-pos' : 'at-neg'}">${esc(fmtSignedMoney(netValue, currency))}</td>
          <td><span class="soft-badge ${outcomeClass}">${esc(outcomeLabel)}</span></td>
          <td>${esc(trade.magic ?? '—')}</td>
        </tr>`;
      })
      .join('');
  }

  const accountsBody = $('journal-accounts-body');
  if (!accounts.length) {
    accountsBody.innerHTML = '<tr><td colspan="8" class="table-empty">No saved account journals yet.</td></tr>';
  } else {
    accountsBody.innerHTML = accounts
      .map((item) => {
        const isCurrent = item.current === true || item.key === data?.accountKey;
        const itemNet = Number(item.netProfit) || 0;
        return `<tr>
          <td><strong>${esc(item.login || '—')}</strong>${item.name ? `<span class="at-exec-reason">${esc(item.name)}</span>` : ''}</td>
          <td>${esc(item.server || '—')}</td>
          <td>${esc(item.total ?? 0)}</td>
          <td class="at-pos">${esc(item.wins ?? 0)}</td>
          <td class="at-neg">${esc(item.losses ?? 0)}</td>
          <td class="${itemNet >= 0 ? 'at-pos' : 'at-neg'}">${esc(fmtSignedMoney(itemNet, item.currency || ''))}</td>
          <td>${esc(item.lastSeenAt || item.updatedAt ? fmtDate(item.lastSeenAt || item.updatedAt) : '—')}</td>
          <td>${isCurrent ? '<span class="soft-badge good">Current</span>' : '<span class="soft-badge">Saved</span>'}</td>
        </tr>`;
      })
      .join('');
  }
}

async function loadJournal({ silent = false } = {}) {
  journalLastRefresh = Date.now();
  try {
    const data = await call('journal:get');
    state.journal = data;
    state.journalLoaded = true;
    renderJournal(data);
    return data;
  } catch (err) {
    if (!silent) toast(err.message, 'error');
    const warning = $('journal-warning');
    if (warning) {
      warning.hidden = false;
      $('journal-warning-text').textContent = err.message || 'Could not load the trade journal.';
    }
    return null;
  }
}

function findSignalById(id) {
  if (!id) return null;
  return state.signals.find((s) => s.id === id || String(s.id || '').startsWith(String(id))) || null;
}

function renderSignalModal() {
  const modal = $('signal-modal');
  const body = $('signal-modal-body');
  if (!modal || !body || !signalModal.id) return;
  const sig = findSignalById(signalModal.id);
  if (!sig) {
    closeSignalModal();
    return;
  }

  const ex = sig.execution && typeof sig.execution === 'object' ? sig.execution : null;
  const status = String(ex?.status || '').toLowerCase();
  const meta = signalExecutionMeta(ex);
  const retryable = canPlaceSignal(sig);
  const busy = signalModal.busy;
  const currency = state.autoTrade?.account?.currency || '';
  const pair = sig.pair || sig.symbol || 'Signal';
  const side = sig.direction || '—';
  const dir = dirClass(side);

  const detailRows = [
    ['Entry', fmtNum(sig.entry)],
    ['Stop Loss', fmtNum(sig.stop_loss ?? sig.sl)],
    ['TP1', fmtNum(sig.tp1)],
    ['TP2', fmtNum(sig.tp2)],
    ['TP3', fmtNum(sig.tp3)],
    ['Created', fmtFullDate(sig.created_at)],
  ];

  const execClass = !ex
    ? 'muted'
    : ['executed', 'dry_run'].includes(status)
      ? 'success'
      : ['partial', 'processing'].includes(status)
        ? 'pending'
        : 'danger';

  const execLines = [];
  const tickets = Array.isArray(ex?.tickets) && ex.tickets.length ? ex.tickets.join(', ') : '';
  if (tickets) execLines.push(`<div><span>Tickets</span><b>${esc(tickets)}</b></div>`);
  if (ex?.brokerSymbol) execLines.push(`<div><span>Broker symbol</span><b>${esc(ex.brokerSymbol)}</b></div>`);
  if (ex?.lotsPerPosition !== null && ex?.lotsPerPosition !== undefined) {
    execLines.push(`<div><span>Lots per position</span><b>${esc(fmtLots(ex.lotsPerPosition))}</b></div>`);
  }
  if (ex?.riskAmount !== null && ex?.riskAmount !== undefined && Number.isFinite(Number(ex.riskAmount))) {
    const riskText = Number(ex.riskPerPosition) > 0
      ? `${fmtMoney(ex.riskPerPosition, ex.currency || currency)} per position · ${fmtMoney(ex.riskAmount, ex.currency || currency)} total`
      : fmtMoney(ex.riskAmount, ex.currency || currency);
    execLines.push(`<div><span>Risk</span><b>${esc(riskText)}</b></div>`);
  }
  if (ex?.riskWarning) execLines.push(`<div><span>Risk note</span><b>${esc(ex.riskWarning)}</b></div>`);
  if (ex?.autoLotRetry?.attempted) {
    const retryLots = Number(ex.autoLotRetry.lots) > 0 ? ` · recalculated ${fmtLots(ex.autoLotRetry.lots)} lot(s) at ${fmtNum(ex.autoLotRetry.riskPct)}% risk` : '';
    const retryNote = ex.autoLotRetry.error ? ` · ${ex.autoLotRetry.error}` : '';
    execLines.push(`<div><span>Auto-lot retry</span><b>${esc(`yes${retryLots}${retryNote}`)}</b></div>`);
  }
  if (ex?.trigger === 'auto-retry') {
    execLines.push('<div><span>Automatic retry</span><b>Yes — recalculated and placed automatically</b></div>');
  }

  let execHtml;
  if (!ex) {
    execHtml = `<div class="signal-exec muted"><strong>Not placed yet</strong><span>This signal has not been sent to Auto Trade. Review the lot preview and place it when ready.</span></div>`;
  } else {
    execHtml = `<div class="signal-exec ${execClass}">
      <div class="signal-exec-head">
        <span class="soft-badge ${meta.cls}">${esc(executionLabel(status))}</span>
        ${ex.code ? `<code>${esc(ex.code)}</code>` : ''}
        <span class="signal-exec-time">${esc(fmtDate(ex.completedAt || ex.at))}</span>
      </div>
      ${ex.reason ? `<p class="signal-exec-reason">${esc(ex.reason)}</p>` : ''}
      ${execLines.length ? `<div class="signal-exec-lines">${execLines.join('')}</div>` : ''}
    </div>`;
  }

  let previewHtml;
  if (signalModal.previewLoading) {
    previewHtml = '<div class="calc-empty">Calculating with live MT5 symbol specifications…</div>';
  } else if (signalModal.previewError) {
    previewHtml = `<div class="calc-alert" role="alert">${esc(signalModal.previewError)}</div>`;
  } else if (signalModal.preview) {
    previewHtml = renderLotResultHtml(signalModal.preview);
  } else {
    previewHtml = '<div class="calc-empty">Lot preview unavailable.</div>';
  }

  let placeLabel = 'Place Trade';
  if (busy) placeLabel = 'Placing Trade…';
  else if (status === 'executed') placeLabel = 'Executed';
  else if (status === 'partial') placeLabel = 'Partially Executed';
  else if (status === 'processing') placeLabel = 'Processing…';
  const placeDisabled = busy || !retryable;

  let actionNote;
  if (status === 'executed') actionNote = 'This signal has already been executed. Placing it again is blocked to prevent duplicate orders.';
  else if (status === 'partial') actionNote = 'This signal was partially executed. Review open positions before trading manually.';
  else if (status === 'processing') actionNote = 'Auto Trade is currently processing this signal.';
  else if (status === 'dry_run') actionNote = 'This signal was only validated in dry-run mode. Place Trade submits it using the current policy.';
  else if (status === 'rejected' || status === 'error') actionNote = 'Auto Trade retries this signal automatically using the current policy and live MT5 checks. Place Trade is still available for an immediate manual retry.';
  else actionNote = 'Place Trade runs this signal through the current Auto Trade policy, risk limits and live MT5 checks.';

  body.innerHTML = `<div class="signal-modal-kicker">${esc(pair)} · ${esc(fmtFullDate(sig.created_at))}</div>
    <h2 id="signal-modal-title">${esc(pair)} <span class="dir-badge ${dir}">${esc(String(side).toUpperCase())}</span></h2>
    <div class="signal-modal-tags">
      <span class="grade-chip ${gradeClass(sig.grade)}">Grade ${esc(sig.grade || '—')}</span>
      <span class="soft-badge">Confidence ${esc(fmtNum(sig.confidence))}%</span>
      <span class="soft-badge ${meta.cls}">${esc(meta.label)}</span>
    </div>
    <div class="signal-detail-grid">
      ${detailRows.map(([label, value]) => `<div class="signal-detail"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('')}
    </div>
    <h3 class="signal-section-title">Auto Trade status</h3>
    ${execHtml}
    <h3 class="signal-section-title">Auto lot size preview <span>Fixed 5% risk · broker-adaptive account specs · retries rejected orders once</span></h3>
    ${previewHtml}
    <div class="modal-actions signal-modal-actions">
      <button type="button" class="btn ghost signal-close-btn">Close</button>
      <button type="button" class="btn primary" id="btn-signal-place" ${placeDisabled ? 'disabled' : ''}>${esc(placeLabel)}</button>
    </div>
    <p class="modal-note signal-modal-note">${esc(actionNote)}</p>`;
}

async function loadSignalPreview(id, { silent = false } = {}) {
  if (!signalModal.id) return;
  const seq = ++signalModal.seq;
  if (!silent) {
    signalModal.preview = null;
    signalModal.previewError = null;
    signalModal.previewLoading = true;
    renderSignalModal();
  }
  try {
    const result = await call('autotrade:lotSize', { signalId: id, applyPortfolioCap: true });
    if (seq !== signalModal.seq || signalModal.id !== id) return;
    signalModal.preview = result;
    signalModal.previewError = null;
  } catch (err) {
    if (seq !== signalModal.seq || signalModal.id !== id) return;
    if (!silent || !signalModal.preview) signalModal.previewError = err.message || 'Could not load the lot preview';
  } finally {
    if (seq === signalModal.seq && signalModal.id === id) {
      signalModal.previewLoading = false;
      renderSignalModal();
    }
  }
}

function openSignalModal(id) {
  const sig = findSignalById(id);
  if (!sig) return;
  signalModal.id = sig.id;
  signalModal.preview = null;
  signalModal.previewError = null;
  signalModal.previewLoading = true;
  signalModal.busy = false;
  signalModal.seq += 1;
  $('signal-modal').hidden = false;
  renderSignalModal();
  loadSignalPreview(sig.id);
}

function closeSignalModal() {
  const modal = $('signal-modal');
  if (modal) modal.hidden = true;
  signalModal.id = null;
  signalModal.preview = null;
  signalModal.previewError = null;
  signalModal.previewLoading = false;
  signalModal.busy = false;
  signalModal.seq += 1;
}

function notifyExecutionOutcome(exec) {
  if (!exec || !exec.id) return;
  const status = String(exec.status || '').toLowerCase();
  if (!status || status === 'processing') return;
  const key = `${exec.id}|${exec.at || ''}|${exec.completedAt || ''}|${status}`;
  if (notifiedExecutions.has(key)) return;
  notifiedExecutions.add(key);
  if (notifiedExecutions.size > 400) {
    const first = notifiedExecutions.values().next().value;
    if (first) notifiedExecutions.delete(first);
  }
  const pair = exec.signal?.pair || exec.sourceSymbol || exec.brokerSymbol || 'Signal';
  if (['rejected', 'error', 'partial'].includes(status)) {
    const prefix = status === 'partial' ? 'Partial trade' : 'Trade not placed';
    const code = exec.code ? `[${exec.code}] ` : '';
    toast(`${prefix}: ${pair} — ${code}${exec.reason || 'Auto Trade rejected the signal'}`, 'warning');
  } else if (status === 'executed') {
    const count = Array.isArray(exec.tickets) ? exec.tickets.length : Number(exec.executedCount || 0);
    toast(`Trade placed: ${pair} — ${count} order(s) executed`);
  } else if (status === 'dry_run') {
    toast(`Dry run passed: ${pair} — no orders sent`);
  }
}

async function placeTradeFromSignal() {
  const id = signalModal.id;
  if (!id || signalModal.busy) return;
  signalModal.busy = true;
  renderSignalModal();
  try {
    const result = await call('signals:placeTrade', id);
    if (result?.status) notifyExecutionOutcome(result);
    else toast(result?.error || 'Trade was not placed', 'error');
    await loadSignals().catch(() => {});
    loadStats().catch(() => {});
    await loadAutoTradeStatus({ silent: true });
    if (signalModal.id === id) {
      renderSignalModal();
      loadSignalPreview(id);
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (signalModal.id === id) {
      signalModal.busy = false;
      renderSignalModal();
    }
  }
}

/* ---------- Realtime events ---------- */

function onEvent({ event, payload }) {
  switch (event) {
    case 'analysis':
      if (payload && payload.running && state.busy) setProgress('Analyzing charts and running AI…');
      break;
    case 'capture':
      if (payload && Array.isArray(payload) && state.busy) {
        setProgress(`Captured ${payload.map((f) => f.tf).join(', ')}`);
      }
      break;
    case 'log':
      if (payload) {
        if (state.busy && typeof payload.message === 'string') {
          const keep = ['capturing', 'calling', 'verdict', 'signal', 'charts captured', 'AI response', 'browser started', 'capture complete'];
          if (keep.some((k) => payload.message.toLowerCase().includes(k))) setProgress(payload.message);
        }
        pushActivity(payload);
      }
      break;
    case 'outcome':
      handleOutcome(payload);
      break;
    case 'signals':
      state.signals = Array.isArray(payload) ? payload : state.signals;
      renderSignals();
      loadStats().catch(() => {});
      break;
    case 'signal.updated':
    case 'signal.deleted':
      loadSignals()
        .then(() => {
          if (!signalModal.id) return;
          if (!findSignalById(signalModal.id)) closeSignalModal();
          else if (event === 'signal.updated') loadSignalPreview(signalModal.id);
        })
        .then(loadStats)
        .catch(() => {});
      break;
    case 'browser':
      applyState({ browserRunning: payload && payload.running });
      break;
    case 'telegram':
      applyState({ telegramRunning: payload && payload.running });
      break;
    case 'pair':
      if (payload && payload.symbol) applyState(payload);
      break;
    case 'autotrade.execution': {
      if (!payload) break;
      const status = String(payload.status || '').toLowerCase();
      if (!status || status === 'processing') break;
      notifyExecutionOutcome(payload);
      if (state.page === 'autotrade') loadAutoTradeStatus({ silent: true });
      if (state.page === 'journal') loadJournal({ silent: true });
      const relatedOpen =
        signalModal.id &&
        (payload.id === signalModal.id || String(payload.id || '').startsWith(String(signalModal.id)));
      if (state.page === 'signals' || relatedOpen) {
        loadSignals()
          .then(() => {
            if (!relatedOpen || !signalModal.id) return;
            if (!findSignalById(signalModal.id)) closeSignalModal();
            else loadSignalPreview(signalModal.id);
          })
          .catch(() => {});
      }
      break;
    }
    case 'device.status':
      if (payload && payload.deviceId) {
        const dev = state.devices.find((d) => d.id === payload.deviceId);
        if (dev) dev.online = !!payload.online;
        if (payload.deviceId === state.remoteDevice) {
          const wasOnline = state.remoteOnline;
          state.remoteOnline = !!payload.online;
          updateDeviceUi();
          renderDeviceSelect();
          if (!wasOnline && state.remoteOnline && state.user) loadDashboard().catch(() => {});
          if (wasOnline && !state.remoteOnline) toast('Laptop went offline', 'error');
        }
      }
      break;
  }
}

function closeEvents() {
  if (wsRetry) {
    clearTimeout(wsRetry);
    wsRetry = null;
  }
  const old = ws;
  ws = null;
  if (old) {
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close();
    } catch {}
  }
}

function connectEvents() {
  if (state.remoteMode && (!state.user || !state.remoteDevice)) return;
  closeEvents();
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const target = state.remoteMode
    ? `${proto}${location.host}/ws/client?deviceId=${encodeURIComponent(state.remoteDevice)}`
    : `${proto}${location.host}/ws`;
  const socket = new WebSocket(target);
  ws = socket;
  socket.onopen = () => {
    if (ws !== socket) return;
    if (wsConnectedOnce) {
      call('state:get').then(applyState).catch(() => {});
      loadSignals().catch(() => {});
      loadStats().catch(() => {});
    }
    wsConnectedOnce = true;
  };
  socket.onmessage = (e) => {
    if (ws !== socket) return;
    try {
      const msg = JSON.parse(e.data);
      onEvent({ event: msg.event, payload: msg.data });
    } catch {}
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    if (wsRetry) clearTimeout(wsRetry);
    if (state.remoteMode && (!state.user || !state.remoteDevice)) return;
    wsRetry = setTimeout(connectEvents, 1500);
  };
  socket.onerror = () => {
    try {
      socket.close();
    } catch {}
  };
}

/* ---------- Remote relay & PWA ---------- */

let devicePollTimer = null;
let pairPollTimer = null;
let pairKnownIds = new Set();
let pairExpiresAt = null;

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function setAuthError(message) {
  const el = $('auth-error');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = message;
}

function setAuthMode(mode) {
  state.authMode = mode === 'register' ? 'register' : 'login';
  const registering = state.authMode === 'register';
  $('auth-title').textContent = registering ? 'Create account' : 'Sign in';
  $('auth-subtitle').textContent = registering
    ? 'Create your private cloud account to pair this laptop with your phone.'
    : 'Access your paired laptop from your phone or another computer.';
  $('auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  $('auth-mode-toggle').textContent = registering ? 'I already have an account' : 'Create a new account';
  $('auth-password').autocomplete = registering ? 'new-password' : 'current-password';
  setAuthError('');
}

function showAuthScreen() {
  stopDevicePoll();
  closePairModal();
  closeEvents();
  state.user = null;
  state.devices = [];
  state.remoteDevice = null;
  state.remoteOnline = false;
  $('relay-bar').hidden = true;
  $('app-shell').hidden = true;
  $('relay-auth').hidden = false;
  $('auth-password').value = '';
  setAuthMode('login');
  $('auth-submit').disabled = false;
}

async function remoteJson(url, options = {}) {
  const opts = { credentials: 'same-origin', ...options };
  if (opts.body !== undefined && typeof opts.body !== 'string') {
    opts.headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function handleSessionExpired() {
  showAuthScreen();
  setAuthError('Your session expired. Sign in again.');
}

function updateDeviceUi() {
  const pill = $('pill-device');
  const label = $('device-pill-text');
  if (!pill || !label) return;
  const dev = state.devices.find((d) => d.id === state.remoteDevice);
  if (!dev) {
    pill.className = 'pill off';
    label.textContent = 'No laptop paired';
    return;
  }
  pill.className = `pill ${state.remoteOnline ? 'on' : 'off'}`;
  label.textContent = `${dev.name || 'Laptop'} ${state.remoteOnline ? 'online' : 'offline'}`;
}

function renderDeviceSelect() {
  const select = $('device-select');
  if (!select) return;
  select.innerHTML = '';
  if (!state.devices.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No paired laptop';
    select.appendChild(option);
    select.disabled = true;
    return;
  }
  select.disabled = false;
  for (const dev of state.devices) {
    const option = document.createElement('option');
    option.value = dev.id;
    option.textContent = `${dev.name || 'Laptop'} - ${dev.online ? 'online' : 'offline'}`;
    select.appendChild(option);
  }
  if (state.remoteDevice) select.value = state.remoteDevice;
}

function updatePairExpiry() {
  const el = $('pair-expiry');
  if (!el) return;
  if (!pairExpiresAt) {
    el.textContent = '';
    return;
  }
  const remaining = pairExpiresAt - Date.now();
  if (remaining <= 0) {
    el.textContent = 'Code expired. Generate a new code.';
    return;
  }
  const seconds = Math.ceil(remaining / 1000);
  el.textContent = `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

async function requestPairingCode() {
  $('pair-code').textContent = 'Generating...';
  pairExpiresAt = null;
  updatePairExpiry();
  try {
    const data = await remoteJson('/api/pairing-codes', { method: 'POST', body: {} });
    $('pair-code').textContent = data.code;
    pairExpiresAt = new Date(data.expiresAt).getTime();
    updatePairExpiry();
  } catch (err) {
    $('pair-code').textContent = '--------';
    if (err.status === 401) return handleSessionExpired();
    toast(err.message, 'error');
  }
}

async function pairPoll() {
  try {
    const data = await remoteJson('/api/devices');
    state.devices = data.devices || [];
    renderDeviceSelect();
    updateDeviceUi();
    updatePairExpiry();
    const newDevice = state.devices.find((d) => !pairKnownIds.has(d.id));
    if (newDevice) {
      closePairModal();
      toast('Laptop paired');
      await selectRemoteDevice(newDevice.id);
    }
  } catch (err) {
    if (err.status === 401) handleSessionExpired();
  }
}

function openPairModal() {
  $('pair-modal').hidden = false;
  pairKnownIds = new Set(state.devices.map((d) => d.id));
  requestPairingCode();
  if (pairPollTimer) clearInterval(pairPollTimer);
  pairPollTimer = setInterval(pairPoll, 2000);
}

function closePairModal() {
  const modal = $('pair-modal');
  if (modal) modal.hidden = true;
  if (pairPollTimer) {
    clearInterval(pairPollTimer);
    pairPollTimer = null;
  }
  pairExpiresAt = null;
}

function startDevicePoll() {
  if (devicePollTimer) return;
  devicePollTimer = setInterval(() => refreshDevices().catch(() => {}), 12000);
  devicePollTimer.unref?.();
}

function stopDevicePoll() {
  if (!devicePollTimer) return;
  clearInterval(devicePollTimer);
  devicePollTimer = null;
}

async function refreshDevices() {
  if (!state.remoteMode || !state.user) return;
  let data;
  try {
    data = await remoteJson('/api/devices');
  } catch (err) {
    if (err.status === 401) handleSessionExpired();
    return;
  }
  state.devices = data.devices || [];
  const current = state.devices.find((d) => d.id === state.remoteDevice);
  if (current) {
    const wasOnline = state.remoteOnline;
    state.remoteOnline = !!current.online;
    if (!wasOnline && state.remoteOnline) loadDashboard().catch(() => {});
  } else if (state.remoteDevice) {
    state.remoteDevice = null;
    state.remoteOnline = false;
    closeEvents();
  }
  renderDeviceSelect();
  updateDeviceUi();
}

async function selectRemoteDevice(deviceId) {
  const dev = state.devices.find((d) => d.id === deviceId);
  if (!dev) return;
  const changed = state.remoteDevice !== dev.id;
  state.remoteDevice = dev.id;
  state.remoteOnline = !!dev.online;
  if (changed) {
    state.settingsLoaded = false;
    state.autoTradeLoaded = false;
    state.autoTrade = null;
    state.signals = [];
    state.markets = [];
  }
  localStorage.setItem('dap_remote_device', dev.id);
  renderDeviceSelect();
  updateDeviceUi();
  closePairModal();
  closeEvents();
  wsConnectedOnce = false;
  if (!state.remoteOnline) {
    connectEvents();
    if (changed) toast(`${dev.name || 'Laptop'} is offline`, 'error');
    return;
  }
  try {
    await init();
  } catch (err) {
    connectEvents();
    toast(err.message, 'error');
  }
}

async function enterRemoteApp() {
  $('relay-auth').hidden = true;
  $('relay-bar').hidden = false;
  $('app-shell').hidden = false;
  renderDeviceSelect();
  updateDeviceUi();
  startDevicePoll();
  const saved = localStorage.getItem('dap_remote_device') || '';
  const current = state.devices.find((d) => d.id === state.remoteDevice);
  const chosen =
    current ||
    state.devices.find((d) => d.id === saved) ||
    state.devices.find((d) => d.online) ||
    state.devices[0] ||
    null;
  if (!chosen) {
    state.remoteDevice = null;
    state.remoteOnline = false;
    renderDeviceSelect();
    updateDeviceUi();
    openPairModal();
    return;
  }
  await selectRemoteDevice(chosen.id);
}

async function bootstrapRemote() {
  document.body.classList.add('remote-mode');
  $('app-shell').hidden = true;
  $('relay-bar').hidden = true;
  $('relay-auth').hidden = true;
  setAuthMode('login');
  try {
    const data = await remoteJson('/api/auth/session');
    if (!data.user) {
      showAuthScreen();
      return;
    }
    state.user = data.user;
    state.devices = data.devices || [];
    await enterRemoteApp();
  } catch (err) {
    showAuthScreen();
    setAuthError(err.message);
  }
}

async function submitAuth(event) {
  if (event) event.preventDefault();
  const email = $('auth-email').value.trim();
  const password = $('auth-password').value;
  if (!email || password.length < 8) {
    setAuthError('Enter your email and a password with at least 8 characters.');
    return;
  }
  const btn = $('auth-submit');
  btn.disabled = true;
  setAuthError('');
  try {
    const endpoint = state.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const data = await remoteJson(endpoint, { method: 'POST', body: { email, password } });
    state.user = data.user;
    state.devices = data.devices || [];
    $('auth-password').value = '';
    await enterRemoteApp();
  } catch (err) {
    setAuthError(err.message);
  } finally {
    btn.disabled = false;
  }
}

async function logout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' });
  } catch {}
  localStorage.removeItem('dap_remote_device');
  showAuthScreen();
}

function renderRelayStatus(status) {
  state.relayStatus = status || null;
  const paired = !!status?.paired;
  const connected = !!status?.connected;
  const badge = $('relay-status-badge');
  if (badge) {
    badge.textContent = paired ? (connected ? 'Connected' : 'Paired') : 'Not paired';
    badge.className = `soft-badge${connected ? ' good' : ''}`;
  }
  const text = $('relay-status-text');
  if (text) {
    if (!paired) {
      text.textContent = status?.lastError
        ? `Not paired. ${status.lastError}`
        : 'Generate a pairing code on your phone, then enter it here.';
    } else if (connected) {
      text.textContent = `Connected to ${status.url} as ${status.name || 'this laptop'}. Your phone can reach this dashboard while this laptop is online.`;
    } else {
      text.textContent = `Paired with ${status.url}, but not connected.${status.lastError ? ` ${status.lastError}` : ''}`;
    }
  }
  const urlInput = $('relay-url');
  const nameInput = $('relay-name');
  if (urlInput && !urlInput.value && status?.url) urlInput.value = status.url;
  if (nameInput && !nameInput.value && status?.name) nameInput.value = status.name;
  const unpairBtn = $('btn-relay-unpair');
  if (unpairBtn) unpairBtn.disabled = !paired;
}

async function loadRelayStatus({ silent = true } = {}) {
  try {
    const status = await call('relay:status');
    renderRelayStatus(status);
  } catch (err) {
    if (!silent) toast(err.message, 'error');
  }
}

async function pairRelayFromUi() {
  const btn = $('btn-relay-pair');
  btn.disabled = true;
  try {
    const result = await call('relay:pair', {
      url: $('relay-url').value.trim(),
      code: $('relay-code').value.trim(),
      name: $('relay-name').value.trim(),
    });
    if (result.relay) renderRelayStatus(result.relay);
    $('relay-code').value = '';
    toast('Laptop paired');
    setTimeout(() => loadRelayStatus({ silent: true }), 2000);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function unpairRelayFromUi() {
  if (!window.confirm('Unpair this laptop from your Dapunterlee Cloud account?')) return;
  const btn = $('btn-relay-unpair');
  btn.disabled = true;
  try {
    const result = await call('relay:unpair');
    if (result.relay) renderRelayStatus(result.relay);
    toast('Laptop unpaired');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Wire up ---------- */

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => showPage(btn.dataset.page));
});

document.querySelectorAll('[data-goto]').forEach((btn) => {
  btn.addEventListener('click', () => showPage(btn.dataset.goto));
});

$('market-select').addEventListener('change', (e) => {
  fillPairSelect(e.target.value);
});

document.querySelectorAll('#mode-group .mode-option').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

$('btn-start').addEventListener('click', startAnalysis);
$('btn-stop').addEventListener('click', stopBrowser);
$('btn-restart').addEventListener('click', restartBrowser);
$('btn-telegram-toggle').addEventListener('click', toggleTelegram);
$('btn-refresh').addEventListener('click', refreshDashboard);

document.querySelectorAll('.copy-cmd-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const target = $(btn.dataset.copy);
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.textContent);
      toast('Commands copied');
    } catch {
      toast('Could not copy automatically. Select the commands and copy manually.', 'error');
    }
  });
});
$('btn-theme').addEventListener('click', () => {
  window.DapTheme?.cycle();
});
window.DapTheme?.syncUI();

$('signal-search').addEventListener('input', renderFullSignals);
$('signal-grade-filter').addEventListener('change', renderFullSignals);
$('btn-refresh-signals').addEventListener('click', () => loadSignals().then(loadStats).catch((e) => toast(e.message, 'error')));

$('signals-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('.del-btn');
  if (btn) {
    const id = btn.dataset.id;
    btn.disabled = true;
    try {
      const r = await call('signals:delete', id);
      if (r && r.ok === false) throw new Error(r.error || 'Delete failed');
      await loadSignals();
      await loadStats();
      toast('Signal deleted');
    } catch (err) {
      btn.disabled = false;
      toast(err.message, 'error');
    }
    return;
  }
  const row = e.target.closest('tr.signal-row');
  if (row?.dataset.signalId) openSignalModal(row.dataset.signalId);
});

$('recent-signals-body')?.addEventListener('click', (e) => {
  const row = e.target.closest('tr.signal-row');
  if (row?.dataset.signalId) openSignalModal(row.dataset.signalId);
});

$('settings-form').addEventListener('submit', saveSettings);
$('btn-reload-settings').addEventListener('click', () => loadSettings(true));

$('auth-form').addEventListener('submit', submitAuth);
$('auth-mode-toggle').addEventListener('click', () => {
  setAuthMode(state.authMode === 'register' ? 'login' : 'register');
});
$('btn-logout').addEventListener('click', logout);
$('device-select').addEventListener('change', (e) => {
  if (e.target.value) selectRemoteDevice(e.target.value);
});
$('btn-pair-laptop').addEventListener('click', openPairModal);
$('btn-relay-devices').addEventListener('click', async () => {
  if (!state.remoteMode || !state.user) return;
  await refreshDevices();
  if (state.remoteDevice && state.remoteOnline) loadDashboard().catch(() => {});
});
$('btn-pair-close').addEventListener('click', closePairModal);
$('btn-pair-new').addEventListener('click', requestPairingCode);
$('btn-pair-copy').addEventListener('click', async () => {
  const code = $('pair-code').textContent.trim();
  if (!code || code === '--------' || code.includes('\u2022') || code === 'Generating...') return;
  try {
    await navigator.clipboard.writeText(code);
    toast('Pairing code copied');
  } catch {
    toast('Could not copy automatically. Select and copy the code manually.', 'error');
  }
});
$('pair-modal').addEventListener('click', (e) => {
  if (e.target === $('pair-modal')) closePairModal();
});
$('btn-relay-pair').addEventListener('click', pairRelayFromUi);
$('btn-relay-unpair').addEventListener('click', unpairRelayFromUi);

$('autotrade-form').addEventListener('submit', saveAutoTradePolicy);
$('mt5-login-form').addEventListener('submit', loginMt5);
$('btn-at-connect').addEventListener('click', connectAutoTrade);
$('btn-at-refresh').addEventListener('click', () => loadAutoTradeStatus({ silent: false }));
$('btn-at-refresh-exec').addEventListener('click', () => loadAutoTradeStatus({ silent: false }));
$('btn-journal-refresh').addEventListener('click', () => loadJournal({ silent: false }));
$('btn-at-reload').addEventListener('click', () => loadAutoTradeStatus({ fillForm: true, silent: false }));
$('btn-at-close-all').addEventListener('click', closeAllAutoPositions);
$('at-positions-body').addEventListener('click', (e) => {
  const btn = e.target.closest('.at-close-btn');
  if (!btn) return;
  closeAutoPosition(btn.dataset.ticket, btn.dataset.volume);
});

$('lot-calc-form').addEventListener('submit', calculateLotFromForm);
$('btn-at-warning-signals').addEventListener('click', () => showPage('signals'));

$('signal-modal').addEventListener('click', (e) => {
  if (e.target === $('signal-modal')) {
    closeSignalModal();
    return;
  }
  if (e.target.closest('#btn-signal-close') || e.target.closest('.signal-close-btn')) {
    closeSignalModal();
    return;
  }
  if (e.target.closest('#btn-signal-place')) placeTradeFromSignal();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('signal-modal').hidden) closeSignalModal();
});

document.addEventListener('click', (e) => {
  const btn = e.target.closest('.reveal-btn');
  if (!btn) return;
  const input = $(btn.dataset.target);
  if (!input) return;
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  btn.textContent = showing ? 'Show' : 'Hide';
});

async function loadDashboard() {
  const [status, markets, signalsData] = await Promise.all([
    call('state:get'),
    call('markets:get'),
    call('signals:list'),
  ]);
  state.markets = Array.isArray(markets) ? markets : [];
  state.signals = Array.isArray(signalsData) ? signalsData : signalsData.signals || [];
  applyState(status);
  populateMarketSelect();
  syncSelectsToState();
  renderSignals();
  if (status && status.stats) applyStats(status.stats);
  else loadStats().catch(() => {});
  await loadActivity();
}

async function init() {
  await loadDashboard();
  connectEvents();
}

async function boot() {
  registerServiceWorker();
  if (state.remoteMode) {
    await bootstrapRemote();
    return;
  }
  $('app-shell').hidden = false;
  try {
    await init();
  } catch (e) {
    toast(`Failed to load: ${e.message}`, 'error');
  }
}

boot();
startAutoRefresh();
