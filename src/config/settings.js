import fs from 'fs';
import path from 'path';
import { config } from './env.js';
import { MARKETS } from './symbols.js';
import { logger } from '../utils/logger.js';

const ENV_FILE = path.join(config.dataRoot, '.env');

const DEFAULTS = {
  analystModel: 'gemini-3.5-flash-lite',
  validatorModel: 'gemini-3.5-flash-lite',
  maxTokens: 8192,
  temperature: 0.1,
  validatorTemperature: 0,
  timeoutMs: 240000,
  maxRetries: 3,
  captureWaitMs: 800,
  accountBalance: 100,
  riskPercent: 5,
  jpegQuality: 82,
  tradingviewUrl: 'https://www.tradingview.com/chart/?symbol=OANDA:GBPUSD',
  tradingviewSymbol: 'OANDA:GBPUSD',
  tradingviewSymbolName: 'GBP/USD',
  timeframes: 'D,240,60,30,15,5,3,1',
  scalpTimeframes: '60,30,15,5,3,1',
  swingTimeframes: '1M,1W,D,240,60,30,15,5,3,1',
  autoTrade: {
    enabled: false,
    dryRun: true,
    demoOnly: false,
    grades: 'A,B',
    minConfidence: 80,
    riskPerTradePct: 5,
    maxPortfolioRiskPct: 25,
    maxPositionsPerSignal: 1,
    positionsGradeA: 1,
    positionsGradeB: 1,
    maxPositionsPerSymbol: 3,
    maxOpenPositions: 30,
    dailyLossPct: 8,
    marginLevelMin: 100,
    magic: 20261219,
    bridgePort: 3310,
    symbolMap: '{}',
  },
};

function asBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['0', 'false', 'no', 'off'].includes(str(value).toLowerCase());
}

function str(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function splitList(value) {
  return str(value)
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatEnvValue(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ');
  if (text === '' || /[\s#"'`]/.test(text)) {
    return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return text;
}

function writeEnvUpdates(updates) {
  let lines = [];
  if (fs.existsSync(ENV_FILE)) {
    lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
  }
  const pending = new Map(Object.entries(updates));
  const output = [];
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match && pending.has(match[1])) {
      const key = match[1];
      output.push(`${key}=${formatEnvValue(pending.get(key))}`);
      pending.delete(key);
    } else {
      output.push(line);
    }
  }
  for (const [key, value] of pending) {
    output.push(`${key}=${formatEnvValue(value)}`);
  }
  fs.mkdirSync(path.dirname(ENV_FILE), { recursive: true });
  fs.writeFileSync(ENV_FILE, `${output.join('\n')}\n`, 'utf8');
}

export function getSettings() {
  return {
    ai: {
      apiKeys: (config.ai.geminiKeys || []).join(','),
      analystModel: config.ai.analystModel,
      validatorModel: config.ai.validatorModel,
      fallbackModels: process.env.AI_FALLBACK_MODELS || '',
      grounding: process.env.GROUNDING !== '0',
      maxTokens: config.ai.maxTokens,
      temperature: config.ai.temperature,
      validatorTemperature: config.ai.validatorTemperature,
      timeoutMs: config.ai.timeoutMs,
      maxRetries: config.ai.maxRetries,
    },
    telegram: {
      token: config.telegram.token,
      chatId: config.telegram.chatId,
    },
    trading: {
      url: config.tradingview.url,
      symbol: config.tradingview.symbol,
      symbolName: config.tradingview.symbolName,
      timeframes: config.tradingview.timeframes.join(','),
      scalpTimeframes: config.tradingview.scalpTimeframes.join(','),
      swingTimeframes: config.tradingview.swingTimeframes.join(','),
      captureWaitMs: config.tradingview.captureWaitMs,
      accountBalance: config.account.balance,
      riskPercent: config.account.riskPercent,
      jpegQuality: config.image.jpegQuality,
    },
    autoTrade: {
      enabled: !!config.autoTrade.enabled,
      dryRun: !!config.autoTrade.dryRun,
      demoOnly: !!config.autoTrade.demoOnly,
      grades: (config.autoTrade.grades || ['A', 'B']).join(','),
      minConfidence: config.autoTrade.minConfidence,
      riskPerTradePct: config.autoTrade.riskPerTradePct,
      maxPortfolioRiskPct: config.autoTrade.maxPortfolioRiskPct,
      maxPositionsPerSignal: config.autoTrade.maxPositionsPerSignal,
      positionsGradeA: config.autoTrade.positionsGradeA,
      positionsGradeB: config.autoTrade.positionsGradeB,
      maxPositionsPerSymbol: config.autoTrade.maxPositionsPerSymbol,
      maxOpenPositions: config.autoTrade.maxOpenPositions,
      dailyLossPct: config.autoTrade.dailyLossPct,
      marginLevelMin: config.autoTrade.marginLevelMin,
      magic: config.autoTrade.magic,
      bridgePort: config.autoTrade.bridgePort,
      symbolMap: JSON.stringify(config.autoTrade.symbolMap || {}),
    },
  };
}

export function saveSettings(payload = {}) {
  const ai = payload.ai || {};
  const telegram = payload.telegram || {};
  const trading = payload.trading || {};
  const autoTrade = payload.autoTrade || {};
  const updates = {};

  if ('apiKeys' in ai) {
    const keys = Array.isArray(ai.apiKeys) ? ai.apiKeys : splitList(ai.apiKeys);
    const cleaned = keys.map((key) => str(key)).filter(Boolean);
    config.ai.geminiKeys = cleaned;
    config.ai.apiKey = cleaned[0] || '';
    updates.GEMINI_API_KEYS = cleaned.join(',');
  }
  if ('analystModel' in ai) {
    config.ai.analystModel = str(ai.analystModel) || DEFAULTS.analystModel;
    updates.ANALYST_MODEL = config.ai.analystModel;
  }
  if ('validatorModel' in ai) {
    config.ai.validatorModel = str(ai.validatorModel) || DEFAULTS.validatorModel;
    updates.VALIDATOR_MODEL = config.ai.validatorModel;
  }
  if ('fallbackModels' in ai) {
    const fallback = splitList(ai.fallbackModels).join(',');
    process.env.AI_FALLBACK_MODELS = fallback;
    updates.AI_FALLBACK_MODELS = fallback;
  }
  if ('grounding' in ai) {
    const on = ai.grounding === true || ai.grounding === 'true' || ai.grounding === 1 || ai.grounding === '1';
    process.env.GROUNDING = on ? '1' : '0';
    updates.GROUNDING = on ? '1' : '0';
  }
  if ('maxTokens' in ai) {
    config.ai.maxTokens = Math.round(num(ai.maxTokens, DEFAULTS.maxTokens, 1, 100000));
    updates.AI_MAX_TOKENS = String(config.ai.maxTokens);
  }
  if ('temperature' in ai) {
    config.ai.temperature = num(ai.temperature, DEFAULTS.temperature, 0, 2);
    updates.TEMPERATURE = String(config.ai.temperature);
  }
  if ('validatorTemperature' in ai) {
    config.ai.validatorTemperature = num(ai.validatorTemperature, DEFAULTS.validatorTemperature, 0, 2);
    updates.VALIDATOR_TEMPERATURE = String(config.ai.validatorTemperature);
  }
  if ('timeoutMs' in ai) {
    config.ai.timeoutMs = Math.round(num(ai.timeoutMs, DEFAULTS.timeoutMs, 1000, 600000));
    updates.AI_TIMEOUT_MS = String(config.ai.timeoutMs);
  }
  if ('maxRetries' in ai) {
    config.ai.maxRetries = Math.round(num(ai.maxRetries, DEFAULTS.maxRetries, 0, 10));
    updates.AI_MAX_RETRIES = String(config.ai.maxRetries);
  }

  if ('token' in telegram) {
    config.telegram.token = str(telegram.token);
    process.env.TELEGRAM_TOKEN = config.telegram.token;
    updates.TELEGRAM_TOKEN = config.telegram.token;
  }
  if ('chatId' in telegram) {
    config.telegram.chatId = str(telegram.chatId);
    process.env.TELEGRAM_CHAT_ID = config.telegram.chatId;
    updates.TELEGRAM_CHAT_ID = config.telegram.chatId;
  }

  if ('url' in trading) {
    const url = str(trading.url) || DEFAULTS.tradingviewUrl;
    config.tradingview.url = url;
    updates.TRADINGVIEW_URL = url;
  }
  if ('symbol' in trading) {
    const previousSymbol = config.tradingview.symbol;
    const symbol = str(trading.symbol) || DEFAULTS.tradingviewSymbol;
    const known = MARKETS.flatMap((market) => market.symbols).find(
      (entry) => entry.symbol.toUpperCase() === symbol.toUpperCase()
    );
    const sameSymbol = str(previousSymbol).toUpperCase() === symbol.toUpperCase();
    config.tradingview.symbol = symbol;
    config.tradingview.symbolName =
      str(trading.symbolName) ||
      (sameSymbol ? config.tradingview.symbolName : '') ||
      known?.name ||
      symbol;
    updates.TRADINGVIEW_SYMBOL = symbol;
    updates.TRADINGVIEW_SYMBOL_NAME = config.tradingview.symbolName;
  }
  for (const [key, field, fallback] of [
    ['timeframes', 'TIMEFRAMES', DEFAULTS.timeframes],
    ['scalpTimeframes', 'SCALP_TIMEFRAMES', DEFAULTS.scalpTimeframes],
    ['swingTimeframes', 'SWING_TIMEFRAMES', DEFAULTS.swingTimeframes],
  ]) {
    if (key in trading) {
      const list = splitList(trading[key]);
      const value = (list.length ? list : splitList(fallback)).join(',');
      config.tradingview[key] = value.split(',');
      updates[field] = value;
    }
  }
  if ('captureWaitMs' in trading) {
    config.tradingview.captureWaitMs = Math.round(num(trading.captureWaitMs, DEFAULTS.captureWaitMs, 0, 60000));
    updates.CAPTURE_WAIT_MS = String(config.tradingview.captureWaitMs);
  }
  if ('accountBalance' in trading) {
    config.account.balance = num(trading.accountBalance, DEFAULTS.accountBalance, 0, 1e9);
    updates.ACCOUNT_BALANCE = String(config.account.balance);
  }
  if ('riskPercent' in trading) {
    config.account.riskPercent = 5;
    updates.RISK_PERCENT = '5';
  }
  if ('jpegQuality' in trading) {
    config.image.jpegQuality = Math.round(num(trading.jpegQuality, DEFAULTS.jpegQuality, 1, 100));
    updates.JPEG_QUALITY = String(config.image.jpegQuality);
  }

  const atDefaults = DEFAULTS.autoTrade;
  if ('enabled' in autoTrade) {
    config.autoTrade.enabled = asBool(autoTrade.enabled, atDefaults.enabled);
    updates.AUTOTRADE_ENABLED = config.autoTrade.enabled ? '1' : '0';
  }
  if ('dryRun' in autoTrade) {
    config.autoTrade.dryRun = asBool(autoTrade.dryRun, atDefaults.dryRun);
    updates.AUTOTRADE_DRY_RUN = config.autoTrade.dryRun ? '1' : '0';
  }
  if ('demoOnly' in autoTrade) {
    config.autoTrade.demoOnly = false;
    updates.AUTOTRADE_DEMO_ONLY = '0';
  }
  if ('grades' in autoTrade) {
    const list = (Array.isArray(autoTrade.grades) ? autoTrade.grades : splitList(autoTrade.grades))
      .map((g) => str(g).toUpperCase())
      .filter((g) => ['A', 'B', 'C', 'D'].includes(g));
    const unique = [...new Set(list)];
    config.autoTrade.grades = unique.length ? unique : atDefaults.grades.split(',');
    updates.AUTOTRADE_GRADES = config.autoTrade.grades.join(',');
  }
  if ('minConfidence' in autoTrade) {
    config.autoTrade.minConfidence = Math.round(num(autoTrade.minConfidence, atDefaults.minConfidence, 0, 100));
    updates.AUTOTRADE_MIN_CONFIDENCE = String(config.autoTrade.minConfidence);
  }
  if ('riskPerTradePct' in autoTrade) {
    config.autoTrade.riskPerTradePct = 5;
    updates.AUTOTRADE_RISK_PER_TRADE_PCT = '5';
  }
  if ('maxPortfolioRiskPct' in autoTrade) {
    config.autoTrade.maxPortfolioRiskPct = num(autoTrade.maxPortfolioRiskPct, atDefaults.maxPortfolioRiskPct, 0.01, 100);
    updates.AUTOTRADE_MAX_PORTFOLIO_RISK_PCT = String(config.autoTrade.maxPortfolioRiskPct);
  }
  for (const [key, envKey, fallback, min, max] of [
    ['maxPositionsPerSignal', 'AUTOTRADE_MAX_POSITIONS_PER_SIGNAL', atDefaults.maxPositionsPerSignal, 1, 20],
    ['positionsGradeA', 'AUTOTRADE_POSITIONS_GRADE_A', atDefaults.positionsGradeA, 1, 20],
    ['positionsGradeB', 'AUTOTRADE_POSITIONS_GRADE_B', atDefaults.positionsGradeB, 1, 20],
    ['maxPositionsPerSymbol', 'AUTOTRADE_MAX_POSITIONS_PER_SYMBOL', atDefaults.maxPositionsPerSymbol, 1, 50],
    ['maxOpenPositions', 'AUTOTRADE_MAX_OPEN_POSITIONS', atDefaults.maxOpenPositions, 1, 500],
    ['dailyLossPct', 'AUTOTRADE_DAILY_LOSS_PCT', atDefaults.dailyLossPct, 0, 100],
    ['marginLevelMin', 'AUTOTRADE_MARGIN_LEVEL_MIN', atDefaults.marginLevelMin, 0, 10000],
    ['magic', 'AUTOTRADE_MAGIC', atDefaults.magic, 1, 2147483647],
    ['bridgePort', 'MT5_BRIDGE_PORT', atDefaults.bridgePort, 1024, 65535],
  ]) {
    if (key in autoTrade) {
      config.autoTrade[key] = Math.round(num(autoTrade[key], fallback, min, max));
      updates[envKey] = String(config.autoTrade[key]);
    }
  }
  if ('symbolMap' in autoTrade) {
    let map = autoTrade.symbolMap;
    if (typeof map === 'string') {
      const raw = map.trim();
      try {
        map = raw ? JSON.parse(raw) : {};
      } catch {
        throw new Error('symbolMap must be valid JSON mapping source symbols to broker symbols');
      }
    }
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('symbolMap must be a JSON object');
    }
    const cleaned = {};
    for (const [source, target] of Object.entries(map)) {
      const from = str(source);
      const to = str(target);
      if (from && to) cleaned[from] = to;
    }
    config.autoTrade.symbolMap = cleaned;
    updates.AUTOTRADE_SYMBOL_MAP = JSON.stringify(cleaned);
  }

  if (Object.keys(updates).length) {
    for (const [key, value] of Object.entries(updates)) {
      process.env[key] = String(value);
    }
    writeEnvUpdates(updates);
    logger.info({ keys: Object.keys(updates) }, 'settings updated');
  }
  return getSettings();
}
