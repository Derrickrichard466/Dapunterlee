import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { findPair, findMarket, MARKETS, normalizeMarketType } from '../config/symbols.js';
import { state, runAnalysis, setCurrentPair, isBusy as appBusy, getActiveTimeframes } from '../app.js';
import * as browserMod from '../browser/tradingview.js';
import { captureAllTimeframes } from '../capture/captureCharts.js';
import * as telegramMod from '../telegram/telegram.js';
import { attachPanel, readSymbolFromDom } from '../panel/panel.js';
import { getSignals, getStats, deleteSignal as dbDeleteSignal } from '../database/store.js';
import { formatSignal } from '../telegram/telegram.js';
import * as autoTraderMod from '../trading/autoTrader.js';

const listeners = new Set();
function emit(event, payload) {
  for (const fn of listeners) {
    try {
      fn(event, payload);
    } catch (e) {
      logger.warn({ error: e.message }, 'controller listener error');
    }
  }
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const logs = [];
function log(message, data = {}) {
  const entry = { time: new Date().toISOString(), message, ...data };
  logs.push(entry);
  if (logs.length > 500) logs.shift();
  logger.info(data, message);
  emit('log', entry);
}

const history = [];
function pushHistory(outcome) {
  if (!outcome || !outcome.outcome) return;
  history.unshift(outcome);
  if (history.length > 200) history.pop();
  emit('history', history.slice(0, 20));
  emit('outcome', outcome);
  if (outcome.outcome === 'trade') {
    emit('signals', listSignals());
  }
}

export function listSignals() {
  return getSignals({ limit: 100 });
}

export function getSignalsStats() {
  return getStats();
}

export function getState() {
  return {
    symbol: state.symbol,
    pairName: state.pairName,
    marketType: state.marketType,
    mode: state.mode,
    busy: isBusy(),
    browserRunning: browserMod.isRunning(),
    telegramRunning: telegramMod.isRunning(),
    timeframes: getActiveTimeframes(),
    markets: MARKETS.map((m) => ({ id: m.id, label: m.label, count: m.symbols.length })),
  };
}

export function isBusy() {
  return appBusy();
}

export function getHistory() {
  return history.slice(0, 20);
}

export function getLogs() {
  return logs.slice(-300);
}

export function getMarkets() {
  return MARKETS.map((m) => ({
    id: m.id,
    label: m.label,
    count: m.symbols.length,
    symbols: m.symbols.map((s) => ({ id: s.id, name: s.name, symbol: s.symbol })),
  }));
}

export async function startBrowser() {
  try {
    if (browserMod.isRunning()) {
      log('browser already running', { running: true });
      return { ok: true, already: true };
    }
    log('starting browser');
    await browserMod.start();
    await browserMod.gotoChart(state.symbol);
    attachPanel({
      onRunOnce,
      onStartLoop: startAutoLoop,
      onStopLoop: stopAutoLoop,
      getStatus: getPanelStatus,
    });
    log('browser started', { symbol: state.symbol });
    emit('browser', { running: true });
    return { ok: true };
  } catch (e) {
    log('browser start failed', { error: e.message });
    return { ok: false, error: e.message };
  }
}

export async function stopBrowser() {
  try {
    await browserMod.stop();
    log('browser stopped');
    emit('browser', { running: false });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export async function setPair(pairIdOrSymbol, marketType, mode) {
  let entry;
  if (pairIdOrSymbol && pairIdOrSymbol.includes(':')) {
    entry = { id: pairIdOrSymbol, name: pairIdOrSymbol, symbol: pairIdOrSymbol };
    marketType = marketType || 'forex';
  } else {
    const found = findPair(pairIdOrSymbol);
    if (!found) return { ok: false, error: `unknown pair: ${pairIdOrSymbol}` };
    entry = found.entry;
    marketType = marketType || normalizeMarketType(found.market.id);
  }
  await setCurrentPair(entry, marketType, mode);
  log('pair selected', { symbol: state.symbol, name: state.pairName, marketType: state.marketType, mode: state.mode });
  emit('pair', getState());
  return { ok: true };
}

const lastScreens = [];

async function runWithImages(images) {
  emit('analysis', { running: true });
  const outcome = await runAnalysis(images);
  emit('analysis', { running: false });
  pushHistory(outcome);
  if (outcome && outcome.outcome === 'trade' && outcome.signal) {
    emit('telegram.signal', {
      ...outcome.signal,
      pairName: state.pairName,
      sentAt: new Date().toISOString(),
      message: formatSignal(outcome.signal),
    });
    if (config.autoTrade.enabled) {
      autoTraderMod
        .onSignal(outcome.signal, { pairName: state.pairName, marketType: state.marketType })
        .then((result) => {
          if (result && result.status) {
            log(`auto-trade ${result.status}`, {
              signalId: outcome.signal.id,
              pair: outcome.signal.pair,
              tickets: result.tickets || [],
              reason: result.reason || null,
            });
          }
        })
        .catch((err) => {
          log('auto-trade error', { signalId: outcome.signal.id, error: err.message });
        });
    }
  }
  return outcome;
}

export async function capture(returnBuffers = false, autoAnalyze = true) {
  if (!browserMod.isRunning()) {
    log('browser not running, starting it');
    const started = await startBrowser();
    if (!started.ok) return started;
  }
  if (autoAnalyze && isBusy()) {
    log('capture skipped: analysis running');
    return { ok: false, error: 'analysis already running' };
  }
  log('capture requested', { symbol: state.symbol });
  try {
    await browserMod.setSymbol(state.symbol);
    const images = await captureAllTimeframes(getActiveTimeframes());
    lastScreens.length = 0;
    const now = Date.now();
    for (const img of images) {
      lastScreens.push({
        name: `${img.tf}.jpg`,
        tf: img.tf,
        size: img.buffer.length,
        mtime: now,
        url: `data:image/jpeg;base64,${img.buffer.toString('base64')}`,
      });
    }
    const files = images.map((i) => ({ tf: i.tf, kb: Math.round(i.buffer.length / 1024) }));
    log('capture done', { count: files.length });
    emit('capture', files);
    emit('screens', listScreens());
    let outcome = null;
    if (autoAnalyze) {
      log('auto-analyzing captured images', { symbol: state.symbol, count: images.length });
      outcome = await runWithImages(images);
    }
    return { ok: true, files: returnBuffers ? images : files, outcome };
  } catch (e) {
    log('capture failed', { error: e.message });
    return { ok: false, error: e.message };
  }
}

export async function analyze() {
  if (isBusy()) {
    log('analysis already running', { symbol: state.symbol });
    return { ok: false, error: 'analysis already running' };
  }
  if (!browserMod.isRunning()) {
    log('analysis failed: browser not running, starting it');
    const started = await startBrowser();
    if (!started.ok) return started;
  }
  log('analysis requested', { symbol: state.symbol, pair: state.pairName });
  const outcome = await runWithImages(undefined);
  return { ok: true, outcome };
}

export async function selectAndAnalyze(pairIdOrSymbol, marketType, mode) {
  const r = await setPair(pairIdOrSymbol, marketType, mode);
  if (!r.ok) return r;
  return analyze();
}

export async function startSession(pairIdOrSymbol, marketType, mode) {
  const r = await setPair(pairIdOrSymbol, marketType, mode);
  if (!r.ok) return r;
  log('starting session (browser + telegram)', { symbol: state.symbol, mode: state.mode });
  if (!browserMod.isRunning()) {
    const started = await startBrowser();
    if (!started.ok) return started;
  }
  if (!telegramMod.isRunning()) {
    await toggleTelegram(true);
  }
  const result = await analyze();
  if (!result.ok) return result;
  return { ok: true, outcome: result.outcome };
}

export function removeSignal(id) {
  const ok = dbDeleteSignal(id);
  if (ok) emit('signals', listSignals());
  log('signal deleted', { id, ok });
  return { ok };
}

export function listScreens() {
  return lastScreens.slice();
}

export function readScreen(name) {
  const s = lastScreens.find((x) => x.name === name || x.tf === name);
  return s ? s.url : null;
}

export async function toggleTelegram(force) {
  const want = force !== undefined ? !!force : !telegramMod.isRunning();
  if (want) {
    const handlers = {
      onPairSelected: ({ entry, marketType, mode }) => selectAndAnalyze(entry.symbol, marketType, mode),
      getCurrentPair: () => ({ name: state.pairName, symbol: state.symbol }),
    };
    telegramMod.start(handlers);
    log('telegram started');
  } else {
    telegramMod.stop();
    log('telegram stopped');
  }
  emit('telegram', { running: telegramMod.isRunning() });
  return { ok: true, running: telegramMod.isRunning() };
}

let loopTimer = null;
let loopArgs = null;
let lastRunAt = null;

export async function onRunOnce({ symbol, marketType, mode } = {}) {
  if (!browserMod.isRunning()) {
    log('run failed: browser not running, starting it');
    const started = await startBrowser();
    if (!started.ok) return started;
  }
  const target = symbol || state.symbol;
  const r = await setPair(target, marketType, mode);
  if (!r.ok) return r;
  const outcome = await analyze();
  lastRunAt = Date.now();
  emit('panel', getPanelStatus());
  return outcome;
}

export function getPanelStatus() {
  return {
    busy: isBusy(),
    browserRunning: browserMod.isRunning(),
    symbol: state.symbol,
    pairName: state.pairName,
    marketType: state.marketType,
    mode: state.mode,
    looping: !!loopTimer,
    intervalMs: loopArgs ? loopArgs.intervalMs : null,
    lastRunAt,
  };
}

export async function startAutoLoop({ symbol, marketType, mode, intervalMs } = {}) {
  stopAutoLoop();
  loopArgs = { symbol, marketType, mode, intervalMs: Number(intervalMs) || Number(process.env.AUTO_CAPTURE_INTERVAL_MS || 900000) };
  const first = await onRunOnce(loopArgs);
  if (first && first.ok === false) {
    loopArgs = null;
    emit('panel', getPanelStatus());
    return { ok: false, ...first };
  }
  loopTimer = setInterval(async () => {
    try {
      const liveSymbol = (await readSymbolFromDom()) || loopArgs.symbol;
      await onRunOnce({ symbol: liveSymbol, marketType: loopArgs.marketType, mode: loopArgs.mode });
    } catch (e) {
      logger.error({ error: e.message }, 'auto capture cycle failed');
    }
  }, loopArgs.intervalMs);
  emit('panel', getPanelStatus());
  return { ok: true, ...getPanelStatus() };
}

export function stopAutoLoop() {
  if (loopTimer) clearInterval(loopTimer);
  loopTimer = null;
  loopArgs = null;
  emit('panel', getPanelStatus());
  return { ok: true, ...getPanelStatus() };
}