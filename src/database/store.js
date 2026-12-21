import fs from 'fs';
import path from 'path';
import { config } from '../config/env.js';

const DB_FILE = path.join(config.dataRoot, process.env.SIGNALS_DB || 'signals.db.json');

let cache = null;
let persistTimer = null;

export function getDatabasePath() {
  return DB_FILE;
}

export function loadSignals() {
  try {
    if (!fs.existsSync(DB_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('Failed to load signals from disk:', err.message);
    return [];
  }
}

function persistNow() {
  if (!cache) return;
  try {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
    fs.writeFileSync(DB_FILE, JSON.stringify(cache, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save signals to disk:', err.message);
  }
}

function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistNow();
    persistTimer = null;
  }, 500);
}

export function getSignals(filters = {}) {
  if (!cache) cache = loadSignals();
  let list = [...cache];
  if (filters.pair) list = list.filter((s) => s.pair?.toUpperCase() === String(filters.pair).toUpperCase());
  if (filters.grade) list = list.filter((s) => s.grade === filters.grade);
  if (filters.result) list = list.filter((s) => s.result === filters.result);
  if (filters.direction) list = list.filter((s) => s.direction?.toUpperCase() === String(filters.direction).toUpperCase());
  if (filters.search) {
    const q = String(filters.search).toLowerCase();
    list = list.filter((s) => (s.pair || '').toLowerCase().includes(q) || (s.reason || '').toLowerCase().includes(q));
  }
  const limit = Math.min(Number(filters.limit) || 50, 500);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  return list.slice(offset, offset + limit);
}

export function getStats() {
  const list = cache || (cache = loadSignals());
  const total = list.length;
  const approved = list.filter((s) => s.approved).length;
  const wins = list.filter((s) => s.result === 'Win').length;
  const losses = list.filter((s) => s.result === 'Loss').length;
  const gradeA = list.filter((s) => s.grade === 'A').length;
  const gradeB = list.filter((s) => s.grade === 'B').length;
  return {
    total,
    approved,
    wins,
    losses,
    gradeA,
    gradeB,
    winRate: wins + losses > 0 ? Math.round((wins / (wins + losses)) * 100) : 0,
  };
}

export function addSignal(signal) {
  if (!cache) cache = loadSignals();
  const normalized = {
    ...signal,
    stop_loss: signal.stop_loss ?? signal.sl ?? null,
    sl: signal.sl ?? signal.stop_loss ?? null,
    status: signal.status || 'Pending',
    result: signal.result ?? null,
    created_at: signal.created_at || new Date().toISOString(),
    updated_at: signal.updated_at || new Date().toISOString(),
  };
  cache.unshift(normalized);
  if (cache.length > 500) cache.length = 500;
  schedulePersist();
  return normalized;
}

export function updateSignalResult(id, result) {
  if (!cache) cache = loadSignals();
  const s = cache.find((x) => x.id === id || x.id.startsWith(id));
  if (!s) return false;
  s.result = result;
  s.updated_at = new Date().toISOString();
  schedulePersist();
  return true;
}

export function updateSignal(id, patch) {
  if (!cache) cache = loadSignals();
  const s = cache.find((x) => x.id === id || x.id.startsWith(id));
  if (!s) return false;
  Object.assign(s, patch, { updated_at: new Date().toISOString() });
  schedulePersist();
  return true;
}

export function deleteSignal(id) {
  if (!cache) cache = loadSignals();
  const idx = cache.findIndex((x) => x.id === id || x.id.startsWith(id));
  if (idx === -1) return false;
  cache.splice(idx, 1);
  schedulePersist();
  return true;
}

export function flush() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistNow();
}
