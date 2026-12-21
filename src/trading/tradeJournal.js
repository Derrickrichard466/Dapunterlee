import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import * as bridge from './mt5Bridge.js';

const JOURNAL_FILE = path.join(config.dataRoot, 'trade_journals.db.json');
const MAX_TRADES_PER_ACCOUNT = 2000;
const MAX_RETURN_TRADES = 250;
let store = loadStore();

function emptyStore() {
  return { version: 1, lastAccountKey: null, accounts: {} };
}

function loadStore() {
  try {
    if (!fs.existsSync(JOURNAL_FILE)) return emptyStore();
    const parsed = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    if (!parsed.accounts || typeof parsed.accounts !== 'object') parsed.accounts = {};
    return parsed;
  } catch (err) {
    logger.warn({ error: err.message }, 'failed to load trade journal');
    return emptyStore();
  }
}

function persistStore() {
  try {
    fs.mkdirSync(path.dirname(JOURNAL_FILE), { recursive: true });
    fs.writeFileSync(JOURNAL_FILE, JSON.stringify(store, null, 2), 'utf8');
  } catch (err) {
    logger.warn({ error: err.message }, 'failed to persist trade journal');
  }
}

function round(value, places = 2) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(places)) : 0;
}

function accountKey(account) {
  const server = String(account?.server || 'unknown').trim().toLowerCase();
  const login = String(account?.login ?? '0').trim();
  return `${server}:${login}`;
}

function isoFromEpoch(value) {
  if (value === null || value === undefined || value === '' || Number(value) === 0) return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) ? new Date(numeric < 1e12 ? numeric * 1000 : numeric) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeTrade(raw) {
  const ticket = String(raw.ticket ?? raw.positionId ?? raw.position_id ?? '');
  const net = Number(
    raw.netProfit ??
      raw.net_profit ??
      (Number(raw.profit) || 0) + (Number(raw.commission) || 0) + (Number(raw.swap) || 0) + (Number(raw.fee) || 0)
  );
  const outcome = ['win', 'loss', 'breakeven'].includes(raw.outcome)
    ? raw.outcome
    : net > 1e-9
      ? 'win'
      : net < -1e-9
        ? 'loss'
        : 'breakeven';
  return {
    ...raw,
    ticket,
    openTime: isoFromEpoch(raw.openTime ?? raw.open_time),
    closeTime: isoFromEpoch(raw.closeTime ?? raw.close_time),
    openPrice: Number(raw.openPrice ?? raw.open_price ?? 0) || 0,
    closePrice: Number(raw.closePrice ?? raw.close_price ?? 0) || 0,
    volume: Number(raw.volume ?? 0) || 0,
    profit: round(raw.profit, 2),
    commission: round(raw.commission, 2),
    swap: round(raw.swap, 2),
    fee: round(raw.fee, 2),
    netProfit: round(net, 2),
    magic: Number(raw.magic ?? 0) || 0,
    outcome,
  };
}

function mergeTrades(existing, fresh) {
  const map = new Map();
  for (const raw of existing || []) {
    const trade = normalizeTrade(raw);
    if (trade.ticket) map.set(trade.ticket, trade);
  }
  for (const raw of fresh || []) {
    const trade = normalizeTrade(raw);
    if (trade.ticket) map.set(trade.ticket, trade);
  }
  return [...map.values()]
    .sort((a, b) => String(b.closeTime || '').localeCompare(String(a.closeTime || '')))
    .slice(0, MAX_TRADES_PER_ACCOUNT);
}

function summarize(trades) {
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netProfit = 0;
  for (const trade of trades) {
    const net = Number(trade.netProfit) || 0;
    netProfit += net;
    if (net > 1e-9) {
      wins += 1;
      grossProfit += net;
    } else if (net < -1e-9) {
      losses += 1;
      grossLoss += net;
    } else {
      breakeven += 1;
    }
  }
  const total = wins + losses + breakeven;
  return {
    total,
    wins,
    losses,
    breakeven,
    winRate: total ? round((wins / total) * 100, 2) : 0,
    grossProfit: round(grossProfit),
    grossLoss: round(grossLoss),
    netProfit: round(netProfit),
    profitFactor: grossLoss < 0 ? round(grossProfit / Math.abs(grossLoss), 2) : null,
  };
}

function publicAccount(account) {
  if (!account) return null;
  return {
    login: account.login ?? null,
    server: account.server || '',
    name: account.name || '',
    company: account.company || '',
    currency: account.currency || '',
    leverage: Number(account.leverage ?? 0) || 0,
    balance: Number(account.balance ?? 0) || 0,
    equity: Number(account.equity ?? 0) || 0,
    margin_free: Number(account.margin_free ?? 0) || 0,
    margin_level: Number(account.margin_level ?? 0) || 0,
    trade_mode: account.trade_mode || '',
    trade_allowed: !!account.trade_allowed,
  };
}

function accountList(currentKey) {
  return Object.values(store.accounts)
    .map((entry) => ({
      key: entry.key,
      login: entry.account?.login ?? null,
      server: entry.account?.server || '',
      name: entry.account?.name || '',
      currency: entry.account?.currency || '',
      tradeMode: entry.account?.trade_mode || '',
      total: entry.summary?.total ?? 0,
      wins: entry.summary?.wins ?? 0,
      losses: entry.summary?.losses ?? 0,
      netProfit: entry.summary?.netProfit ?? 0,
      lastSeenAt: entry.lastSeenAt || null,
      updatedAt: entry.updatedAt || null,
      current: entry.key === currentKey,
    }))
    .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
}

function emptySummary() {
  return summarize([]);
}

function response(entry, { ok, code = null, error = null, source = 'cache' } = {}) {
  const key = entry?.key || store.lastAccountKey || null;
  return {
    ok: !!ok,
    ...(code ? { code } : {}),
    ...(error ? { error } : {}),
    source,
    accountKey: key,
    account: entry?.account ? publicAccount(entry.account) : null,
    summary: entry?.summary || emptySummary(),
    trades: Array.isArray(entry?.trades) ? entry.trades.slice(0, MAX_RETURN_TRADES) : [],
    openCount: Number(entry?.openCount ?? 0) || 0,
    floatingProfit: round(entry?.floatingProfit ?? 0),
    accounts: accountList(key),
    firstSeenAt: entry?.firstSeenAt || null,
    lastSeenAt: entry?.lastSeenAt || null,
    updatedAt: entry?.updatedAt || null,
    time: new Date().toISOString(),
  };
}

export async function getJournal({ refresh = true } = {}) {
  if (!refresh) {
    const entry = store.accounts[store.lastAccountKey] || null;
    if (!entry) return response(null, { ok: false, code: 'NO_JOURNAL', error: 'No saved MT5 account journal yet' });
    return response(entry, { ok: true, source: 'cache' });
  }

  let health;
  try {
    if (!bridge.isRunning()) await bridge.start();
    health = await bridge.health();
  } catch (err) {
    health = { ok: false, code: 'BRIDGE_START_FAILED', error: err.message };
  }

  if (!health?.ok) {
    const entry = store.accounts[store.lastAccountKey] || null;
    return response(entry, {
      ok: false,
      code: health?.code || 'MT5_NOT_CONNECTED',
      error: health?.error || 'MetaTrader 5 is not connected',
      source: 'cache',
    });
  }

  let fresh;
  try {
    fresh = await bridge.journal(3650);
  } catch (err) {
    const entry = store.accounts[store.lastAccountKey] || null;
    return response(entry, {
      ok: false,
      code: err.code || 'JOURNAL_REFRESH_FAILED',
      error: err.message || 'Could not read MT5 trade history',
      source: 'cache',
    });
  }

  if (!fresh?.ok || !fresh.account) {
    const entry = store.accounts[store.lastAccountKey] || null;
    return response(entry, {
      ok: false,
      code: fresh?.code || 'NO_ACCOUNT',
      error: fresh?.error || 'MT5 account info is unavailable',
      source: 'cache',
    });
  }

  const key = accountKey(fresh.account);
  const now = new Date().toISOString();
  const existing = store.accounts[key] || null;
  const trades = mergeTrades(existing?.trades, fresh.trades);
  const entry = {
    key,
    account: publicAccount(fresh.account),
    summary: summarize(trades),
    trades,
    openCount: Number(fresh.openCount ?? 0) || 0,
    floatingProfit: round(fresh.floatingProfit ?? 0),
    historyDays: Number(fresh.historyDays ?? 3650) || 3650,
    firstSeenAt: existing?.firstSeenAt || now,
    lastSeenAt: now,
    updatedAt: fresh.time || now,
  };
  store.accounts[key] = entry;
  store.lastAccountKey = key;
  persistStore();

  return {
    ...response(entry, { ok: true, source: 'mt5' }),
    accounts: accountList(key),
  };
}

export function getJournalPath() {
  return JOURNAL_FILE;
}
