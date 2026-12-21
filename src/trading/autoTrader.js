import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { getSignals, updateSignal } from '../database/store.js';
import * as bridge from './mt5Bridge.js';

const AUTO_RISK_PCT = 5;
const AUTO_RETRY_INTERVAL_MS = Number(process.env.AUTOTRADE_AUTO_RETRY_MS || 5000);
const AUTO_RETRY_WINDOW_MS = Number(process.env.AUTOTRADE_AUTO_RETRY_WINDOW_MS || 60 * 60 * 1000);
const AUTO_RETRY_BASE_COOLDOWN_MS = Number(process.env.AUTOTRADE_AUTO_RETRY_BASE_MS || 5000);
const AUTO_RETRY_MAX_COOLDOWN_MS = Number(process.env.AUTOTRADE_AUTO_RETRY_MAX_MS || 5 * 60 * 1000);
const AUTO_RETRY_MAX_ATTEMPTS = Number(process.env.AUTOTRADE_AUTO_RETRY_MAX_ATTEMPTS || 60);
const AUTO_RETRY_BATCH_LIMIT = 3;
const EXEC_FILE = path.join(config.dataRoot, 'auto_trades.db.json');
const listeners = new Set();
const inFlight = new Set();
const autoRetryState = new Map();
let autoRetryTimer = null;
let autoRetryRunning = false;
let executions = loadExecutions();

function loadExecutions() {
  try {
    if (!fs.existsSync(EXEC_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(EXEC_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed.slice(0, 200) : [];
  } catch {
    return [];
  }
}

function persistExecutions() {
  try {
    fs.mkdirSync(path.dirname(EXEC_FILE), { recursive: true });
    fs.writeFileSync(EXEC_FILE, JSON.stringify(executions.slice(0, 200), null, 2), 'utf8');
  } catch (err) {
    logger.warn({ error: err.message }, 'failed to persist auto-trade executions');
  }
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(event, payload) {
  for (const fn of listeners) {
    try {
      fn(event, payload);
    } catch {}
  }
}

function policy() {
  return config.autoTrade || {};
}

function publicPolicy() {
  const p = policy();
  return {
    enabled: !!p.enabled,
    dryRun: !!p.dryRun,
    demoOnly: false,
    grades: (p.grades || ['A', 'B']).join(','),
    minConfidence: p.minConfidence,
    riskPerTradePct: AUTO_RISK_PCT,
    maxPortfolioRiskPct: p.maxPortfolioRiskPct,
    maxPositionsPerSignal: p.maxPositionsPerSignal,
    positionsGradeA: p.positionsGradeA,
    positionsGradeB: p.positionsGradeB,
    maxPositionsPerSymbol: p.maxPositionsPerSymbol,
    maxOpenPositions: p.maxOpenPositions,
    dailyLossPct: p.dailyLossPct,
    marginLevelMin: p.marginLevelMin,
    magic: p.magic,
    bridgePort: p.bridgePort,
    symbolMap: p.symbolMap || {},
  };
}

function recordExecution(exec) {
  executions = [exec, ...executions.filter((item) => item.id !== exec.id || item.at !== exec.at)].slice(0, 200);
  persistExecutions();
  emit('autotrade.execution', exec);
}

function reject(signal, reason, code = 'FILTERED', extra = {}) {
  return {
    status: 'rejected',
    reason,
    code,
    ...extra,
  };
}

function directionOf(signal) {
  const d = String(signal?.direction || signal?.bias || '').trim().toUpperCase();
  return d === 'BUY' || d === 'SELL' ? d : null;
}

function publicSignal(signal) {
  return {
    id: signal.id,
    pair: signal.pair || null,
    symbol: signal.symbol || null,
    direction: signal.direction || null,
    grade: signal.grade || null,
    confidence: signal.confidence ?? null,
    entry: signal.entry ?? null,
    sl: signal.sl ?? null,
    tp1: signal.tp1 ?? null,
    tp2: signal.tp2 ?? null,
    tp3: signal.tp3 ?? null,
  };
}

function brokerMapLookup(signal) {
  const map = policy().symbolMap || {};
  const keys = [signal.symbol, signal.pair, String(signal.symbol || '').split(':').pop(), String(signal.pair || '').replace('/', '')]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  for (const [source, target] of Object.entries(map)) {
    const s = String(source || '').toUpperCase();
    if (keys.some((key) => key.toUpperCase() === s)) return String(target);
  }
  return null;
}

function positionRisk(position) {
  if (!position || !position.sl || !position.price_current || !position.tick_size || !position.tick_value) return 0;
  const distance = Math.abs(Number(position.price_current) - Number(position.sl));
  if (!Number.isFinite(distance) || distance <= 0) return 0;
  const perLot = (distance / Number(position.tick_size)) * Number(position.tick_value);
  const risk = perLot * Number(position.volume || 0);
  return Number.isFinite(risk) && risk > 0 ? risk : 0;
}

function resolveTakeProfit(signal, side, price) {
  const valid = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 && (side === 'buy' ? n > price : n < price);
  };
  const tp3 = Number(signal?.tp3);
  if (valid(tp3)) return tp3;
  const levels = [signal?.tp1, signal?.tp2, signal?.tp3]
    .map((value) => Number(value))
    .filter(valid);
  const sorted = [...new Set(levels)].sort((a, b) => (side === 'buy' ? a - b : b - a));
  return sorted[sorted.length - 1] || 0;
}

function volumeForRisk({ balance, price, sl, symbol, positions = 1, riskPct = AUTO_RISK_PCT }) {
  const tickSize = Number(symbol?.tick_size);
  const tickValue = Number(symbol?.tick_value);
  const volumeStep = Number(symbol?.volume_step);
  const volumeMin = Number(symbol?.volume_min);
  const volumeMax = Number(symbol?.volume_max) || Infinity;
  if (!(tickSize > 0) || !(tickValue > 0)) {
    return { ok: false, code: 'TICK_DATA_MISSING', error: `${symbol?.name || 'symbol'} tick size/value unavailable` };
  }
  if (!(volumeStep > 0) || !(volumeMin > 0)) {
    return { ok: false, code: 'VOLUME_SPEC_MISSING', error: `${symbol?.name || 'symbol'} volume specification unavailable` };
  }
  const lossPerLot = (Math.abs(Number(price) - Number(sl)) / tickSize) * tickValue;
  if (!(lossPerLot > 0)) {
    return { ok: false, code: 'LOT_CALC_FAILED', error: `could not calculate loss per lot for ${symbol?.name || 'symbol'}` };
  }
  const riskBudget = Number(balance) * (Number(riskPct) / 100);
  const perPositionRisk = riskBudget / Math.max(1, Number(positions) || 1);
  const minLotRisk = volumeMin * lossPerLot;
  if (minLotRisk > perPositionRisk * 1.001) {
    return {
      ok: false,
      code: 'MIN_LOT_RISK',
      error: `minimum lot ${volumeMin} risks ${minLotRisk.toFixed(2)} per position, allocated ${perPositionRisk.toFixed(2)}`,
      lossPerLot,
      riskBudget,
      perPositionRisk,
      minLotRisk,
    };
  }
  const rawLots = perPositionRisk / lossPerLot;
  const lots = Math.min(volumeMax, roundDownToStep(rawLots, volumeStep));
  if (!(lots >= volumeMin) || !(lots > 0)) {
    return {
      ok: false,
      code: 'LOT_BELOW_MINIMUM',
      error: `calculated lot ${rawLots.toFixed(4)} below broker minimum ${volumeMin}`,
      lossPerLot,
      riskBudget,
      perPositionRisk,
      minLotRisk,
      rawLots,
    };
  }
  return {
    ok: true,
    lots,
    rawLots,
    lossPerLot,
    riskBudget,
    perPositionRisk,
    minLotRisk,
    volumeMin,
    volumeStep,
    volumeMax,
  };
}

function accountProfileFor(symbol, account) {
  return {
    mode: 'broker-adaptive',
    label: 'Standard / Mini / Micro / Cent ready',
    currency: account?.currency || '',
    leverage: Number(account?.leverage) || 0,
    contractSize: Number(symbol?.contract_size) || 0,
    minLot: Number(symbol?.volume_min) || 0,
    maxLot: Number(symbol?.volume_max) || null,
    lotStep: Number(symbol?.volume_step) || 0,
    tickSize: Number(symbol?.tick_size) || 0,
    tickValue: Number(symbol?.tick_value) || 0,
  };
}

async function attemptOrder(payload) {
  try {
    const result = await bridge.order(payload);
    const ok = result.ok === true;
    return {
      ok,
      dry_run: result.dry_run === true,
      ticket: result.order || result.deal || 0,
      order: result.order || 0,
      deal: result.deal || 0,
      volume: result.volume ?? payload.volume,
      price: result.price ?? null,
      retcode: result.retcode ?? null,
      retcode_name: result.retcode_name || null,
      comment: result.comment || '',
      ...(ok ? {} : { error: result.error || 'order rejected' }),
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || 'order rejected',
      code: err.code || 'ORDER_ERROR',
      retcode: err.data?.retcode ?? null,
      retcode_name: err.data?.retcode_name || null,
      detail: err.data?.error || null,
      stage: err.data?.stage || null,
    };
  }
}

function decimalsForStep(step) {
  const s = String(step);
  if (s.includes('.')) return s.split('.')[1].replace(/0+$/, '').length;
  return 0;
}

function roundDownToStep(value, step) {
  if (!(step > 0)) return Number(value);
  const n = Math.floor((Number(value) + 1e-9) / step) * step;
  return Number(n.toFixed(Math.max(decimalsForStep(step), 8)));
}

function shortId(id) {
  const cleaned = String(id || 'signal').replace(/[^a-zA-Z0-9]/g, '');
  return (cleaned.slice(0, 8) || 'signal').toUpperCase();
}

async function resolveBrokerSymbol(signal) {
  const mapped = brokerMapLookup(signal);
  if (mapped) {
    try {
      return await bridge.resolve(mapped);
    } catch (err) {
      logger.warn({ mapped, error: err.message }, 'mapped MT5 symbol resolve failed');
    }
  }
  const candidates = [signal.symbol, signal.pair].filter(Boolean);
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return await bridge.resolve(candidate);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(lastError?.message || `no MT5 symbol for ${signal.symbol || signal.pair || 'unknown'}`);
}

export function autoPositionCapacity(allPositions, brokerSymbol, p) {
  const autoPositions = allPositions.filter((pos) => Number(pos.magic || 0) === Number(p.magic));
  const sameSymbol = autoPositions.filter((pos) => String(pos.symbol || '').toUpperCase() === brokerSymbol.toUpperCase()).length;
  const openSlots = Math.max(0, Number(p.maxOpenPositions) - allPositions.length);
  const symbolSlots = Math.max(0, Number(p.maxPositionsPerSymbol) - sameSymbol);
  return { autoPositions, sameSymbol, openSlots, symbolSlots };
}

async function processSignal(signal, baseRecord) {
  const p = policy();
  const record = { ...baseRecord };
  const precheck =
    signal.approved === false
      ? reject(signal, 'signal not approved', 'NOT_APPROVED')
      : signal.no_trade
        ? reject(signal, 'signal is no-trade', 'NO_TRADE')
        : !(String(signal.grade || '').toUpperCase() in { A: 1, B: 1, C: 1, D: 1 })
          ? reject(signal, 'signal has no grade', 'NO_GRADE')
          : !p.grades.includes(String(signal.grade || '').toUpperCase())
            ? reject(signal, `grade ${signal.grade} not enabled`, 'GRADE_FILTER')
            : Number(signal.confidence || 0) < Number(p.minConfidence || 0)
              ? reject(signal, `confidence ${signal.confidence ?? 0} below ${p.minConfidence}`, 'CONFIDENCE_FILTER')
              : !directionOf(signal)
                ? reject(signal, 'signal has no BUY/SELL direction', 'NO_DIRECTION')
                : !(Number(signal.sl) > 0)
                  ? reject(signal, 'signal has no stop loss', 'NO_STOP_LOSS')
                  : null;

  if (precheck) {
    record.status = precheck.status;
    record.reason = precheck.reason;
    record.code = precheck.code;
    return record;
  }

  const direction = directionOf(signal);
  if (!bridge.isRunning()) {
    const started = await bridge.start();
    if (!started || started.ok !== true) {
      record.status = 'error';
      record.code = started?.code || 'MT5_NOT_CONNECTED';
      record.reason = started?.error || 'MT5 bridge could not connect';
      return record;
    }
  }

  const health = await bridge.health();
  if (!health.ok) {
    record.status = 'error';
    record.code = health.code || 'MT5_NOT_CONNECTED';
    record.reason = health.error || 'MetaTrader 5 is not connected';
    return record;
  }
  const account = health.account;
  if (!account) {
    record.status = 'error';
    record.code = 'NO_ACCOUNT';
    record.reason = 'MT5 account info unavailable';
    return record;
  }
  record.account = {
    login: account.login,
    server: account.server,
    currency: account.currency,
    leverage: account.leverage,
    balance: account.balance,
    equity: account.equity,
    margin_free: account.margin_free,
    margin_level: account.margin_level,
    trade_mode: account.trade_mode,
  };
  if (!account.trade_allowed) {
    record.status = 'rejected';
    record.code = 'TRADING_DISABLED';
    record.reason = 'trading is not allowed on the MT5 account';
    return record;
  }
  if (account.margin > 0 && Number(p.marginLevelMin || 0) > 0 && Number(account.margin_level || 0) < Number(p.marginLevelMin)) {
    record.status = 'rejected';
    record.code = 'MARGIN_LEVEL_LOW';
    record.reason = `margin level ${Number(account.margin_level).toFixed(2)}% below floor ${p.marginLevelMin}%`;
    return record;
  }

  const resolved = await resolveBrokerSymbol(signal);
  const brokerSymbol = resolved?.resolved?.symbol || resolved?.symbol?.name;
  const symbol = resolved?.symbol;
  if (!brokerSymbol || !symbol) {
    record.status = 'rejected';
    record.code = 'SYMBOL_NOT_FOUND';
    record.reason = `broker symbol not found for ${signal.symbol || signal.pair}`;
    return record;
  }
  record.sourceSymbol = signal.symbol || signal.pair || null;
  record.brokerSymbol = brokerSymbol;
  if (symbol.trade_mode !== 'full') {
    record.status = 'rejected';
    record.code = 'SYMBOL_NOT_TRADABLE';
    record.reason = `${brokerSymbol} trade mode is ${symbol.trade_mode}`;
    return record;
  }
  if (!symbol.trade_allowed) {
    record.status = 'rejected';
    record.code = 'MARKET_CLOSED';
    record.reason = `${brokerSymbol} has no live bid/ask`;
    return record;
  }

  const side = direction.toLowerCase();
  const price = side === 'buy' ? Number(symbol.ask) : Number(symbol.bid);
  const sl = Number(signal.sl);
  if (!(price > 0) || !(sl > 0)) {
    record.status = 'rejected';
    record.code = 'INVALID_PRICE';
    record.reason = `${brokerSymbol} has invalid price or stop loss`;
    return record;
  }
  if ((side === 'buy' && sl >= price) || (side === 'sell' && sl <= price)) {
    record.status = 'rejected';
    record.code = 'INVALID_STOP_LOSS';
    record.reason = `stop loss ${sl} is on the wrong side of ${brokerSymbol} market price ${price}`;
    return record;
  }
  if (!(Number(symbol.tick_size) > 0) || !(Number(symbol.tick_value) > 0)) {
    record.status = 'rejected';
    record.code = 'TICK_DATA_MISSING';
    record.reason = `${brokerSymbol} tick size/value unavailable`;
    return record;
  }
  if (!(Number(symbol.volume_step) > 0) || !(Number(symbol.volume_min) > 0)) {
    record.status = 'rejected';
    record.code = 'VOLUME_SPEC_MISSING';
    record.reason = `${brokerSymbol} volume specification unavailable`;
    return record;
  }

  const finalTp = resolveTakeProfit(signal, side, price);
  const grade = String(signal.grade || '').toUpperCase();
  const requestedPositions = 1;

  const allPositions = await bridge.positions(0);
  const { autoPositions, sameSymbol, openSlots, symbolSlots } = autoPositionCapacity(allPositions, brokerSymbol, p);
  const positionsToOpen = Math.min(requestedPositions, openSlots, symbolSlots);
  if (positionsToOpen <= 0) {
    record.status = 'rejected';
    record.code = openSlots <= 0 ? 'MAX_OPEN_POSITIONS' : 'MAX_SYMBOL_POSITIONS';
    record.reason =
      openSlots <= 0
        ? `open position limit reached (${allPositions.length}/${p.maxOpenPositions})`
        : `auto-trade ${brokerSymbol} position limit reached (${sameSymbol}/${p.maxPositionsPerSymbol})`;
    return record;
  }

  const daily = await bridge.daily(p.magic);
  const dailyLossLimit = Number(account.balance) * (Number(p.dailyLossPct) / 100);
  if (Number(daily.daily_pnl || 0) <= -dailyLossLimit) {
    record.status = 'rejected';
    record.code = 'DAILY_LOSS_LIMIT';
    record.reason = `daily auto-trade P&L ${Number(daily.daily_pnl).toFixed(2)} hit limit -${dailyLossLimit.toFixed(2)}`;
    return record;
  }

  const riskAmount = Number(account.balance) * (AUTO_RISK_PCT / 100);
  const existingRisk = autoPositions.reduce((sum, pos) => sum + positionRisk(pos), 0);
  const portfolioRiskCap = Number(account.balance) * (Number(p.maxPortfolioRiskPct) / 100);
  const remainingPortfolioRisk = Math.max(0, portfolioRiskCap - existingRisk);
  const totalRisk = riskAmount;
  const portfolioRiskWarning =
    remainingPortfolioRisk < riskAmount
      ? `portfolio risk cap leaves ${remainingPortfolioRisk.toFixed(2)} ${account.currency || ''}, but this trade uses the full ${AUTO_RISK_PCT}% risk (${riskAmount.toFixed(2)} ${account.currency || ''})`
      : null;
  const perPositionRisk = totalRisk / positionsToOpen;
  const calc = volumeForRisk({ balance: account.balance, price, sl, symbol, positions: positionsToOpen });
  if (!calc.ok) {
    record.status = 'rejected';
    record.code = calc.code;
    record.reason = calc.error;
    return record;
  }
  const { lots, lossPerLot, minLotRisk } = calc;

  record.side = side;
  record.grade = grade;
  record.riskAmount = Number(totalRisk.toFixed(2));
  record.riskPerPosition = Number((lots * lossPerLot).toFixed(2));
  record.portfolioRiskCap = Number(portfolioRiskCap.toFixed(2));
  record.remainingPortfolioRisk = Number(remainingPortfolioRisk.toFixed(2));
  record.riskWarning = portfolioRiskWarning;
  record.lotsPerPosition = lots;
  record.positionsPlanned = positionsToOpen;
  record.entryPrice = price;
  record.stopLoss = sl;
  record.takeProfits = finalTp > 0 ? [finalTp] : [];

  const results = [];
  let autoLotRetry = null;
  let executedLots = lots;
  let executedRiskPerPosition = lots * lossPerLot;
  for (let i = 0; i < positionsToOpen; i++) {
    const comment = `DPT-${shortId(signal.id)}-${i + 1}`;
    let orderResult = await attemptOrder({
      symbol: brokerSymbol,
      side,
      volume: lots,
      sl,
      tp: finalTp,
      magic: Number(p.magic),
      comment,
      deviation: Number(process.env.AUTOTRADE_DEVIATION || 30),
      dryRun: !!p.dryRun,
    });
    results.push({
      index: i + 1,
      ...orderResult,
      lots,
      sl,
      tp: finalTp,
      price: orderResult.price ?? price,
    });

    if (!orderResult.ok) {
      try {
        const freshSymbol = await bridge.symbol(brokerSymbol);
        const freshAccount = (await bridge.account())?.account || account;
        const freshPrice = side === 'buy' ? Number(freshSymbol?.ask) : Number(freshSymbol?.bid);
        const retryCalc = volumeForRisk({
          balance: freshAccount.balance,
          price: freshPrice,
          sl,
          symbol: freshSymbol,
          positions: 1,
        });
        const retryReason = orderResult.error || orderResult.detail || 'order rejected';
        if (retryCalc.ok) {
          autoLotRetry = {
            attempted: true,
            at: new Date().toISOString(),
            reason: retryReason,
            lots: retryCalc.lots,
            riskPerPosition: Number((retryCalc.lots * retryCalc.lossPerLot).toFixed(2)),
            riskPct: AUTO_RISK_PCT,
            price: freshPrice,
          };
          orderResult = await attemptOrder({
            symbol: brokerSymbol,
            side,
            volume: retryCalc.lots,
            sl,
            tp: finalTp,
            magic: Number(p.magic),
            comment,
            deviation: Number(process.env.AUTOTRADE_DEVIATION || 30),
            dryRun: !!p.dryRun,
          });
          results.push({
            index: i + 1,
            retry: true,
            autoLotRetry: true,
            ...orderResult,
            lots: retryCalc.lots,
            sl,
            tp: finalTp,
            price: orderResult.price ?? freshPrice,
          });
          if (orderResult.ok) {
            executedLots = retryCalc.lots;
            executedRiskPerPosition = retryCalc.lots * retryCalc.lossPerLot;
          }
        } else {
          autoLotRetry = {
            attempted: true,
            at: new Date().toISOString(),
            reason: retryReason,
            error: retryCalc.error,
            code: retryCalc.code,
            lots: null,
            riskPct: AUTO_RISK_PCT,
          };
        }
      } catch (err) {
        autoLotRetry = {
          attempted: true,
          at: new Date().toISOString(),
          reason: orderResult.error || orderResult.detail || 'order rejected',
          error: err.message,
          code: err.code || 'AUTO_LOT_RETRY_FAILED',
          lots: null,
          riskPct: AUTO_RISK_PCT,
        };
      }
    }
    if (!orderResult.ok) break;
  }

  if (autoLotRetry?.attempted) {
    record.autoLotRetry = autoLotRetry;
    if (results.some((r) => r.retry && r.ok)) {
      record.lotsPerPosition = executedLots;
      record.riskPerPosition = Number(executedRiskPerPosition.toFixed(2));
    }
  }

  const okCount = results.filter((r) => r.ok).length;
  const failed = [...results].reverse().find((r) => !r.ok);
  record.orders = results;
  record.tickets = results.filter((r) => r.ok && r.ticket).map((r) => r.ticket);
  record.executedCount = okCount;
  record.dryRun = !!p.dryRun;
  if (okCount === positionsToOpen) {
    record.status = p.dryRun ? 'dry_run' : 'executed';
    record.reason = p.dryRun
      ? `dry run validated ${okCount} market ${side.toUpperCase()} order(s)`
      : `executed ${okCount} market ${side.toUpperCase()} order(s)`;
  } else if (okCount > 0) {
    record.status = 'partial';
    record.reason = `executed ${okCount}/${positionsToOpen}, stopped after: ${failed?.error || failed?.detail || 'order rejected'}`;
  } else {
    record.status = 'error';
    record.code = failed?.code || 'ORDER_FAILED';
    record.reason = failed?.error || failed?.detail || 'all orders failed';
  }
  return record;
}

export async function onSignal(signal, context = {}) {
  if (!signal) return { ok: false, skipped: 'no signal' };
  const p = policy();
  if (!p.enabled) return { ok: false, skipped: 'disabled' };
  const id = signal.id || null;
  if (!id) return { ok: false, skipped: 'missing signal id' };
  const inFlightKey = String(id);
  if (inFlight.has(inFlightKey)) return { ok: false, skipped: 'already processing' };

  const existing = getSignals({ limit: 500 }).find((s) => s.id === id || String(s.id || '').startsWith(String(id)));
  const existingStatus = existing?.execution?.status;
  const manualRetry = context.retry === true && (existingStatus === 'rejected' || existingStatus === 'dry_run');
  if (existing?.execution && existingStatus !== 'error' && !manualRetry) {
    return { ok: false, skipped: 'already handled', execution: existing.execution };
  }

  const at = new Date().toISOString();
  const baseRecord = {
    id,
    at,
    signal: publicSignal(signal),
    context: { pairName: context.pairName || null, marketType: context.marketType || null },
    dryRun: !!p.dryRun,
    trigger: context.trigger || 'auto',
    ...(context.retry ? { retry: true } : {}),
  };
  const processing = { ...baseRecord, status: 'processing' };
  inFlight.add(inFlightKey);
  emit('autotrade.execution', processing);
  logger.info({ signalId: id, pair: signal.pair, direction: signal.direction, grade: signal.grade }, 'auto-trade processing signal');
  let record;
  try {
    record = await processSignal(signal, baseRecord);
  } catch (err) {
    record = { ...baseRecord, status: 'error', code: err.code || 'AUTO_TRADE_ERROR', reason: err.message };
  } finally {
    inFlight.delete(inFlightKey);
  }
  if (record.status === 'processing') {
    record.status = 'error';
    record.reason = 'auto-trade did not complete';
  }
  record.completedAt = new Date().toISOString();
  recordPolicy(record);
  recordExecution(record);
  if (existing || signal) {
    try {
      updateSignal(id, {
        execution: {
          status: record.status,
          code: record.code || null,
          reason: record.reason || null,
          at: record.at,
          completedAt: record.completedAt,
          dryRun: !!record.dryRun,
          brokerSymbol: record.brokerSymbol || null,
          side: record.side || null,
          tickets: record.tickets || [],
          orders: record.orders || [],
          riskAmount: record.riskAmount ?? null,
          riskPerPosition: record.riskPerPosition ?? null,
          lotsPerPosition: record.lotsPerPosition ?? null,
          positionsPlanned: record.positionsPlanned ?? null,
          autoLotRetry: record.autoLotRetry || null,
          riskPct: AUTO_RISK_PCT,
          riskWarning: record.riskWarning || null,
          trigger: record.trigger || 'auto',
          currency: record.account?.currency || null,
        },
      });
    } catch (err) {
      logger.warn({ error: err.message, signalId: id }, 'failed to attach execution to signal');
    }
  }
  logger.info({ signalId: id, status: record.status, reason: record.reason, tickets: record.tickets || [] }, 'auto-trade finished');
  return { ok: record.status === 'executed' || record.status === 'dry_run', ...record };
}

function autoRetryCooldownMs(attempts) {
  const exponent = Math.max(0, Number(attempts || 1) - 1);
  return Math.min(AUTO_RETRY_MAX_COOLDOWN_MS, AUTO_RETRY_BASE_COOLDOWN_MS * 2 ** exponent);
}

function signalCreatedMs(signal) {
  const parsed = Date.parse(signal?.created_at || signal?.createdAt || signal?.created || '');
  return Number.isFinite(parsed) ? parsed : null;
}

function autoRetryEligible(signal) {
  if (!signal?.id || signal.approved === false || signal.no_trade) return false;
  const status = String(signal.execution?.status || '').toLowerCase();
  if (!['rejected', 'error'].includes(status)) return false;
  const createdMs = signalCreatedMs(signal);
  if (!createdMs || Date.now() - createdMs > AUTO_RETRY_WINDOW_MS) return false;
  const state = autoRetryState.get(String(signal.id));
  if (!state) return true;
  if (Number(state.attempts || 0) >= AUTO_RETRY_MAX_ATTEMPTS) return false;
  return Date.now() - Number(state.lastAttemptAt || 0) >= autoRetryCooldownMs(state.attempts);
}

async function autoRetryTick() {
  if (autoRetryRunning) return;
  const p = policy();
  if (!p.enabled) return;
  const candidates = getSignals({ limit: 100 }).filter(autoRetryEligible).slice(0, AUTO_RETRY_BATCH_LIMIT);
  if (!candidates.length) return;
  autoRetryRunning = true;
  try {
    for (const signal of candidates) {
      if (!autoRetryEligible(signal)) continue;
      const id = String(signal.id);
      const state = autoRetryState.get(id) || { attempts: 0, lastAttemptAt: 0 };
      state.attempts += 1;
      state.lastAttemptAt = Date.now();
      autoRetryState.set(id, state);
      logger.info({ signalId: id, pair: signal.pair, attempt: state.attempts, previousStatus: signal.execution?.status }, 'auto-retry processing rejected signal');
      const result = await onSignal(signal, {
        pairName: signal.pair,
        marketType: signal.market_type || null,
        trigger: 'auto-retry',
        retry: true,
      });
      if (result?.status && !['rejected', 'error'].includes(result.status)) {
        autoRetryState.delete(id);
        logger.info({ signalId: id, status: result.status, tickets: result.tickets || [] }, 'auto-retry completed signal');
      }
    }
  } catch (err) {
    logger.warn({ error: err.message }, 'auto-retry cycle failed');
  } finally {
    autoRetryRunning = false;
  }
}

export function startAutoRetry() {
  if (autoRetryTimer) return;
  autoRetryTimer = setInterval(() => {
    autoRetryTick().catch(() => {});
  }, Math.max(1000, AUTO_RETRY_INTERVAL_MS));
  logger.info({ intervalMs: AUTO_RETRY_INTERVAL_MS, windowMs: AUTO_RETRY_WINDOW_MS }, 'auto-trade automatic retry started');
  autoRetryTick().catch(() => {});
}

export function stopAutoRetry() {
  if (autoRetryTimer) clearInterval(autoRetryTimer);
  autoRetryTimer = null;
  autoRetryState.clear();
}

export async function placeTrade(id, context = {}) {
  const rawId = String(id || '').trim();
  const signal = rawId
    ? getSignals({ limit: 500 }).find((item) => item.id === rawId || String(item.id || '').startsWith(rawId))
    : null;
  if (!signal) return { ok: false, code: 'SIGNAL_NOT_FOUND', error: 'Signal not found' };

  const p = policy();
  if (!p.enabled) {
    return { ok: false, code: 'AUTOTRADE_DISABLED', error: 'Auto Trade is disabled. Enable it before placing trades.' };
  }

  if (inFlight.has(String(signal.id))) {
    return { ok: false, code: 'IN_PROGRESS', error: 'This signal is already being processed.' };
  }

  const existingStatus = signal.execution?.status;
  if (existingStatus && !['rejected', 'error', 'dry_run'].includes(existingStatus)) {
    const label = existingStatus === 'executed' ? 'already executed' : existingStatus === 'partial' ? 'partially executed' : `already ${existingStatus.replace(/_/g, ' ')}`;
    return {
      ok: false,
      code: existingStatus === 'processing' ? 'IN_PROGRESS' : 'ALREADY_HANDLED',
      error: `This signal was ${label}.`,
      execution: signal.execution,
    };
  }

  const result = await onSignal(signal, { ...context, trigger: 'manual', retry: true });
  if (result && !result.status && result.skipped) {
    return {
      ok: false,
      code: result.skipped === 'already processing' ? 'IN_PROGRESS' : 'PLACE_SKIPPED',
      error: result.skipped === 'disabled' ? 'Auto Trade is disabled. Enable it before placing trades.' : `Cannot place trade: ${result.skipped}`,
      execution: result.execution || null,
    };
  }
  return result;
}

function calcWarning(code, title, message, blocking = true) {
  return { code, title, message, blocking };
}

function addCalcWarning(list, warning) {
  if (!list.some((item) => item.code === warning.code)) list.push(warning);
}

function roundMetric(value, places = 4) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(places)) : null;
}

export async function calculateLotSize(input = {}) {
  const p = policy();
  const rawSignalId = String(input.signalId || '').trim();
  const signal = rawSignalId
    ? getSignals({ limit: 500 }).find((item) => item.id === rawSignalId || String(item.id || '').startsWith(rawSignalId))
    : null;
  if (rawSignalId && !signal) return { ok: false, code: 'SIGNAL_NOT_FOUND', error: 'Signal not found' };

  let health;
  try {
    health = bridge.isRunning() ? await bridge.health() : await bridge.start();
  } catch (err) {
    return { ok: false, code: err.code || 'MT5_NOT_CONNECTED', error: `Could not connect to MT5: ${err.message}` };
  }
  if (!health?.ok) {
    return {
      ok: false,
      code: health?.code || 'MT5_NOT_CONNECTED',
      error: health?.error || 'MetaTrader 5 is not connected. Connect MT5 first.',
    };
  }

  let account = health.account || null;
  if (!account) {
    try {
      account = (await bridge.account()).account || null;
    } catch {}
  }
  if (!account) return { ok: false, code: 'NO_ACCOUNT', error: 'MT5 account info is unavailable.' };

  const balanceInput = input.balance;
  const balance =
    balanceInput === undefined || balanceInput === null || String(balanceInput).trim() === ''
      ? Number(account.balance)
      : Number(balanceInput);
  if (!(Number.isFinite(balance) && balance > 0)) {
    return { ok: false, code: 'INVALID_BALANCE', error: 'Enter a positive account balance.' };
  }

  const riskPct = AUTO_RISK_PCT;

  const symbolInput = String(input.symbol || input.pair || '').trim();
  if (!signal && !symbolInput) return { ok: false, code: 'SYMBOL_REQUIRED', error: 'Enter a symbol or pair to calculate.' };
  const lookupSignal = signal || { symbol: symbolInput, pair: input.pair || symbolInput };

  let resolved;
  try {
    resolved = await resolveBrokerSymbol(lookupSignal);
  } catch (err) {
    return { ok: false, code: 'SYMBOL_NOT_FOUND', error: err.message || `No MT5 symbol found for ${symbolInput}` };
  }
  const brokerSymbol = resolved?.resolved?.symbol || resolved?.symbol?.name;
  const symbol = resolved?.symbol;
  if (!brokerSymbol || !symbol) {
    return { ok: false, code: 'SYMBOL_NOT_FOUND', error: `No MT5 symbol found for ${symbolInput}` };
  }

  const applyPortfolioCap = input.applyPortfolioCap === true || (input.applyPortfolioCap !== false && !!signal);
  const strictPolicy = !!signal || applyPortfolioCap;
  const warnings = [];
  const grades = (p.grades || ['A', 'B']).map((g) => String(g).toUpperCase());

  if (signal) {
    if (!p.enabled) {
      addCalcWarning(warnings, calcWarning('AUTOTRADE_DISABLED', 'Auto Trade is disabled', 'Enable Auto Trade in the Auto Trade page before placing this signal.'));
    }
    if (signal.approved === false) {
      addCalcWarning(warnings, calcWarning('NOT_APPROVED', 'Signal not approved', 'This signal is marked not approved and Auto Trade will not place it.'));
    } else if (signal.no_trade) {
      addCalcWarning(warnings, calcWarning('NO_TRADE', 'No-trade signal', 'This signal is marked no-trade and Auto Trade will not place it.'));
    } else {
      const gradeKey = String(signal.grade || '').toUpperCase();
      if (!(gradeKey in { A: 1, B: 1, C: 1, D: 1 })) {
        addCalcWarning(warnings, calcWarning('NO_GRADE', 'Signal has no grade', 'Auto Trade requires a graded signal.'));
      } else if (!grades.includes(gradeKey)) {
        addCalcWarning(warnings, calcWarning('GRADE_FILTER', 'Grade is disabled', `Grade ${gradeKey} is not enabled in the Auto Trade policy (${grades.join(', ')}).`));
      }
      if (Number(signal.confidence || 0) < Number(p.minConfidence || 0)) {
        addCalcWarning(warnings, calcWarning('CONFIDENCE_FILTER', 'Confidence too low', `Signal confidence ${signal.confidence ?? 0}% is below the ${p.minConfidence}% minimum.`));
      }
    }
    if (!directionOf(signal)) {
      addCalcWarning(warnings, calcWarning('NO_DIRECTION', 'Signal has no direction', 'Auto Trade can only place BUY or SELL signals.'));
    }
    if (!(Number(signal.sl ?? signal.stop_loss) > 0)) {
      addCalcWarning(warnings, calcWarning('NO_STOP_LOSS', 'Signal has no stop loss', 'Auto Trade requires a positive stop loss.'));
    }
    if (p.dryRun) {
      addCalcWarning(warnings, calcWarning('DRY_RUN', 'Dry run is enabled', 'Place Trade will validate orders without sending them while Dry Run is on.', false));
    }
  }

  if (strictPolicy) {
    if (!account.trade_allowed) {
      addCalcWarning(warnings, calcWarning('TRADING_DISABLED', 'Trading is disabled', 'Trading is not allowed on the MT5 account.'));
    }
    if (account.margin > 0 && Number(p.marginLevelMin || 0) > 0 && Number(account.margin_level || 0) < Number(p.marginLevelMin)) {
      addCalcWarning(warnings, calcWarning('MARGIN_LEVEL_LOW', 'Margin level too low', `Margin level ${Number(account.margin_level).toFixed(2)}% is below the ${p.marginLevelMin}% floor.`));
    }
    if (symbol.trade_mode !== 'full') {
      addCalcWarning(warnings, calcWarning('SYMBOL_NOT_TRADABLE', 'Symbol is not tradable', `${brokerSymbol} trade mode is ${symbol.trade_mode}.`));
    }
  }
  if (!symbol.trade_allowed) {
    addCalcWarning(warnings, calcWarning('MARKET_CLOSED', 'Market is closed', `${brokerSymbol} has no fresh live bid/ask.`, strictPolicy));
  }

  const tickSize = Number(symbol.tick_size);
  const tickValue = Number(symbol.tick_value);
  if (!(tickSize > 0) || !(tickValue > 0)) {
    return { ok: false, code: 'TICK_DATA_MISSING', error: `${brokerSymbol} tick size/value is unavailable.` };
  }
  const volumeStep = Number(symbol.volume_step);
  const volumeMin = Number(symbol.volume_min);
  const volumeMax = Number(symbol.volume_max) || Infinity;
  if (!(volumeStep > 0) || !(volumeMin > 0)) {
    return { ok: false, code: 'VOLUME_SPEC_MISSING', error: `${brokerSymbol} volume specification is unavailable.` };
  }

  const slRaw = input.sl !== undefined && input.sl !== null && String(input.sl).trim() !== ''
    ? input.sl
    : signal?.sl ?? signal?.stop_loss;
  const sl = Number(slRaw);
  if (!(Number.isFinite(sl) && sl > 0)) {
    return { ok: false, code: 'STOP_LOSS_REQUIRED', error: 'Enter a valid stop loss.' };
  }

  const hasEntryInput = input.entry !== undefined && input.entry !== null && String(input.entry).trim() !== '';
  let entry = 0;
  if (hasEntryInput) {
    entry = Number(input.entry);
    if (!(Number.isFinite(entry) && entry > 0)) {
      return { ok: false, code: 'INVALID_ENTRY', error: 'Enter a valid entry price or leave it blank for the live market price.' };
    }
  }

  let side = String(input.side || signal?.direction || signal?.bias || '').trim().toLowerCase();
  if (!['buy', 'sell'].includes(side) && entry > 0) side = sl < entry ? 'buy' : 'sell';
  if (!['buy', 'sell'].includes(side)) {
    return { ok: false, code: 'DIRECTION_REQUIRED', error: 'Select BUY or SELL.' };
  }

  let entrySource = 'input';
  if (!(entry > 0)) {
    const bid = Number(symbol.bid) || 0;
    const ask = Number(symbol.ask) || 0;
    const live = side === 'buy' ? ask || bid : bid || ask;
    if (live > 0) {
      entry = live;
      entrySource = 'live';
    } else if (signal && Number(signal.entry) > 0) {
      entry = Number(signal.entry);
      entrySource = 'signal';
    } else {
      return { ok: false, code: 'PRICE_UNAVAILABLE', error: `No live or fallback entry price is available for ${brokerSymbol}.` };
    }
  }

  if ((side === 'buy' && sl >= entry) || (side === 'sell' && sl <= entry)) {
    return {
      ok: false,
      code: 'INVALID_STOP_LOSS',
      error: `Stop loss ${sl} is on the wrong side of entry ${entry} for a ${side.toUpperCase()} trade.`,
    };
  }

  const requestedPositions = 1;
  let takeProfits = [];
  let grade = null;
  if (signal) {
    const finalTp = resolveTakeProfit(signal, side, entry);
    takeProfits = finalTp > 0 ? [finalTp] : [];
    grade = String(signal.grade || '').toUpperCase();
  }

  let allPositions = [];
  let capacity = null;
  let positionsUsed = requestedPositions;
  if (strictPolicy) {
    try {
      allPositions = await bridge.positions(0);
    } catch (err) {
      return { ok: false, code: 'MT5_READ_FAILED', error: `Could not read MT5 positions: ${err.message}` };
    }
    capacity = autoPositionCapacity(allPositions, brokerSymbol, p);
    if (signal) {
      const maxAvailable = Math.min(capacity.openSlots, capacity.symbolSlots);
      if (maxAvailable <= 0) {
        if (capacity.openSlots <= 0) {
          addCalcWarning(warnings, calcWarning(
            'MAX_OPEN_POSITIONS',
            'Open position limit reached',
            `Open position limit reached (${allPositions.length}/${p.maxOpenPositions}).`
          ));
        } else {
          addCalcWarning(warnings, calcWarning(
            'MAX_SYMBOL_POSITIONS',
            'Symbol position limit reached',
            `Auto Trade already has ${capacity.sameSymbol}/${p.maxPositionsPerSymbol} ${brokerSymbol} position(s).`
          ));
        }
        positionsUsed = 0;
      } else {
        positionsUsed = Math.min(requestedPositions, maxAvailable);
        if (positionsUsed < requestedPositions) {
          addCalcWarning(warnings, calcWarning(
            'POSITION_CAPACITY_REDUCED',
            'Position slots limited',
            `Only ${positionsUsed} of ${requestedPositions} planned position(s) can open; risk will be split across ${positionsUsed}.`,
            false
          ));
        }
      }
    }
  }

  const calcPositions = positionsUsed > 0 ? positionsUsed : requestedPositions;
  const riskBudget = balance * (riskPct / 100);
  let allocatedRisk = riskBudget;
  let existingRisk = null;
  let portfolioRiskCap = null;
  let remainingPortfolioRisk = null;

  if (strictPolicy && capacity) {
    existingRisk = capacity.autoPositions.reduce((sum, pos) => sum + positionRisk(pos), 0);
    portfolioRiskCap = balance * (Number(p.maxPortfolioRiskPct) / 100);
    remainingPortfolioRisk = Math.max(0, portfolioRiskCap - existingRisk);
    allocatedRisk = riskBudget;
    if (remainingPortfolioRisk < riskBudget) {
      addCalcWarning(warnings, calcWarning(
        'MAX_PORTFOLIO_RISK',
        'Portfolio cap exceeded',
        `Existing auto-trade risk ${existingRisk.toFixed(2)} ${account.currency || ''} leaves ${remainingPortfolioRisk.toFixed(2)} ${account.currency || ''} under the ${p.maxPortfolioRiskPct}% cap, but the suggested lot still uses the full ${AUTO_RISK_PCT}% risk (${riskBudget.toFixed(2)} ${account.currency || ''}).`,
        false
      ));
    }
  }

  if (signal && strictPolicy) {
    try {
      const daily = await bridge.daily(p.magic);
      const dailyLossLimit = balance * (Number(p.dailyLossPct || 0) / 100);
      if (dailyLossLimit > 0 && Number(daily.daily_pnl || 0) <= -dailyLossLimit) {
        addCalcWarning(warnings, calcWarning(
          'DAILY_LOSS_LIMIT',
          'Daily loss limit reached',
          `Daily auto-trade P&L ${Number(daily.daily_pnl).toFixed(2)} hit the -${dailyLossLimit.toFixed(2)} limit.`
        ));
      }
    } catch {}
  }

  const perPositionBudget = allocatedRisk / calcPositions;
  const lossPerLot = (Math.abs(entry - sl) / tickSize) * tickValue;
  if (!(lossPerLot > 0)) {
    return { ok: false, code: 'LOT_CALC_FAILED', error: `Could not calculate loss per lot for ${brokerSymbol}.` };
  }
  const minLotRisk = volumeMin * lossPerLot;

  let rawLots = 0;
  let lots = 0;
  let riskPerPosition = 0;
  let riskTotal = 0;
  if (perPositionBudget > 0) {
    if (minLotRisk > perPositionBudget * 1.001) {
      rawLots = perPositionBudget / lossPerLot;
      addCalcWarning(warnings, calcWarning(
        'MIN_LOT_RISK',
        'Minimum lot is too large for this risk',
        `Broker minimum ${volumeMin} lot risks ${minLotRisk.toFixed(2)} ${account.currency || ''} per position, but only ${perPositionBudget.toFixed(2)} ${account.currency || ''} is allocated.`
      ));
    } else {
      rawLots = perPositionBudget / lossPerLot;
      lots = Math.min(volumeMax, roundDownToStep(rawLots, volumeStep));
      if (!(lots >= volumeMin) || !(lots > 0)) {
        addCalcWarning(warnings, calcWarning(
          'LOT_BELOW_MINIMUM',
          'Calculated lot is below the broker minimum',
          `Calculated ${rawLots.toFixed(4)} lot(s) is below the broker minimum ${volumeMin}.`
        ));
        lots = 0;
        rawLots = 0;
      } else {
        riskPerPosition = lots * lossPerLot;
        riskTotal = riskPerPosition * calcPositions;
      }
    }
  }

  return {
    ok: true,
    signalId: signal?.id || null,
    pair: signal?.pair || input.pair || symbolInput,
    sourceSymbol: signal?.symbol || input.symbol || symbolInput,
    brokerSymbol,
    symbolDescription: symbol.description || '',
    side,
    entry,
    entrySource,
    sl,
    balance: roundMetric(balance, 2),
    currency: account.currency || '',
    riskPct,
    autoLot: true,
    riskFixed: true,
    riskBudget: roundMetric(riskBudget),
    allocatedRisk: roundMetric(allocatedRisk),
    existingRisk: existingRisk === null ? null : roundMetric(existingRisk),
    portfolioRiskCap: portfolioRiskCap === null ? null : roundMetric(portfolioRiskCap),
    remainingPortfolioRisk: remainingPortfolioRisk === null ? null : roundMetric(remainingPortfolioRisk),
    positionsRequested: requestedPositions,
    positionsUsed: positionsUsed > 0 ? positionsUsed : 0,
    positionsCalculated: calcPositions,
    perPositionBudget: roundMetric(perPositionBudget),
    lossPerLot: roundMetric(lossPerLot, 6),
    minLot: volumeMin,
    lotStep: volumeStep,
    maxLot: Number.isFinite(volumeMax) ? volumeMax : null,
    minLotRisk: roundMetric(minLotRisk),
    rawLots: roundMetric(rawLots, 6),
    lots,
    riskPerPosition: roundMetric(riskPerPosition),
    riskTotal: roundMetric(riskTotal),
    takeProfits,
    grade,
    accountProfile: accountProfileFor(symbol, account),
    account: {
      login: account.login,
      server: account.server,
      currency: account.currency,
      tradeMode: account.trade_mode,
      balance: account.balance,
      equity: account.equity,
    },
    policy: {
      enabled: !!p.enabled,
      dryRun: !!p.dryRun,
      demoOnly: false,
      riskPerTradePct: AUTO_RISK_PCT,
      maxPortfolioRiskPct: p.maxPortfolioRiskPct,
    },
    warnings,
    blocking: warnings.some((w) => w.blocking),
  };
}

function recordPolicy(record) {
  const p = policy();
  record.policy = {
    dryRun: !!p.dryRun,
    demoOnly: false,
    riskPerTradePct: AUTO_RISK_PCT,
    maxPortfolioRiskPct: p.maxPortfolioRiskPct,
    maxPositionsPerSignal: p.maxPositionsPerSignal,
    maxOpenPositions: p.maxOpenPositions,
    maxPositionsPerSymbol: p.maxPositionsPerSymbol,
    dailyLossPct: p.dailyLossPct,
    marginLevelMin: p.marginLevelMin,
    magic: p.magic,
  };
}

export async function connect() {
  try {
    const health = await bridge.start();
    return { ok: health?.ok === true, reachable: true, ...health };
  } catch (err) {
    return { ok: false, code: 'BRIDGE_START_FAILED', error: err.message, reachable: false };
  }
}

export async function loginMt5(input = {}) {
  const login = String(input.login ?? '').trim();
  const password = String(input.password ?? '');
  const server = String(input.server ?? '').trim();
  if (!/^\d+$/.test(login)) {
    return { ok: false, code: 'INVALID_LOGIN', error: 'MT5 account number must contain digits only.' };
  }
  if (!password) return { ok: false, code: 'INVALID_LOGIN', error: 'MT5 password is required.' };
  if (!server) return { ok: false, code: 'INVALID_LOGIN', error: 'MT5 server is required.' };
  try {
    await bridge.start();
    const data = await bridge.login({ login, password, server });
    logger.info({ login, server, ok: data?.ok === true }, 'MT5 login completed');
    return data;
  } catch (err) {
    const data = err.data || {};
    logger.warn({ login, server, code: data.code || err.code, error: data.error || err.message }, 'MT5 login failed');
    return {
      ok: false,
      code: data.code || err.code || 'MT5_LOGIN_FAILED',
      error: data.error || err.message || 'MT5 login failed',
      logged: data.logged,
      connected: data.connected,
      account: data.account || null,
      terminal: data.terminal || null,
    };
  }
}

export async function getStatus() {
  const p = policy();
  let health = await bridge.health();
  if (p.enabled && !bridge.isRunning()) {
    const connected = await connect();
    health = connected;
  }
  let account = health.account || null;
  let positions = [];
  let daily = null;
  let terminal = health.terminal || null;
  if (health.ok) {
    try {
      const acct = await bridge.account();
      account = acct.account || account;
      terminal = acct.terminal || terminal;
      positions = await bridge.positions(0);
      daily = await bridge.daily(p.magic);
    } catch (err) {
      health = { ...health, ok: false, code: err.code || 'MT5_READ_FAILED', error: err.message };
    }
  }
  return {
    ok: true,
    policy: publicPolicy(),
    bridge: health,
    account,
    terminal,
    positions,
    daily,
    executions: executions.slice(0, 100),
    inFlight: [...inFlight],
    autoPositions: positions.filter((pos) => Number(pos.magic || 0) === Number(p.magic)),
    time: new Date().toISOString(),
  };
}

export async function closePosition(ticket, volume) {
  if (!bridge.isRunning()) {
    const started = await bridge.start();
    if (!started || started.ok !== true) throw new Error(started?.error || 'MT5 bridge could not connect');
  }
  return bridge.closePosition(Number(ticket), volume);
}

export async function closeAllAuto() {
  if (!bridge.isRunning()) {
    const started = await bridge.start();
    if (!started || started.ok !== true) throw new Error(started?.error || 'MT5 bridge could not connect');
  }
  return bridge.closeAll(Number(policy().magic));
}

export { bridge as mt5 };
