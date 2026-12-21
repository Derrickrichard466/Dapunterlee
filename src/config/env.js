import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const DATA_ROOT = process.env.FX_DATA_DIR || ROOT;

const envCandidates =
  DATA_ROOT !== ROOT
    ? [path.join(DATA_ROOT, '.env'), path.join(DATA_ROOT, '.env.json')]
    : [path.join(ROOT, '.env'), path.join(ROOT, '.env.json')];

let loadedEnv = false;
for (const candidate of envCandidates) {
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: candidate });
    loadedEnv = true;
  }
}
if (!loadedEnv) dotenv.config();

const geminiKeys = (process.env.GEMINI_API_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

function envBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

function envMap(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const autoGrades = (process.env.AUTOTRADE_GRADES || 'A,B')
  .split(/[\s,]+/)
  .map((g) => g.trim().toUpperCase())
  .filter((g) => ['A', 'B', 'C', 'D'].includes(g));

export const config = {
  root: ROOT,
  dataRoot: DATA_ROOT,
  ai: {
    apiKey: geminiKeys[0] || '',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
    analystModel: process.env.ANALYST_MODEL || 'gemini-3.5-flash-lite',
    validatorModel: process.env.VALIDATOR_MODEL || 'gemini-3.5-flash-lite',
    maxTokens: Number(process.env.AI_MAX_TOKENS || 8192),
    temperature: Number(process.env.TEMPERATURE || 0.1),
    validatorTemperature: Number(process.env.VALIDATOR_TEMPERATURE || 0),
    timeoutMs: Number(process.env.AI_TIMEOUT_MS || 240000),
    maxRetries: Number(process.env.AI_MAX_RETRIES || 3),
    geminiKeys: geminiKeys,
    geminiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  telegram: {
    token: process.env.TELEGRAM_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  },
  tradingview: {
    url: process.env.TRADINGVIEW_URL || 'https://www.tradingview.com/chart/?symbol=OANDA:GBPUSD',
    symbol: process.env.TRADINGVIEW_SYMBOL || 'OANDA:GBPUSD',
    symbolName: process.env.TRADINGVIEW_SYMBOL_NAME || 'GBP/USD',
    timeframes: (process.env.TIMEFRAMES || 'D,240,60,30,15,5,3,1')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    scalpTimeframes: (process.env.SCALP_TIMEFRAMES || '60,30,15,5,3,1')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    swingTimeframes: (process.env.SWING_TIMEFRAMES || '1M,1W,D,240,60,30,15,5,3,1')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    captureWaitMs: Number(process.env.CAPTURE_WAIT_MS || 800),
    captureReadyTimeoutMs: Number(process.env.CAPTURE_READY_TIMEOUT_MS || 30000),
  },
  account: {
    balance: Number(process.env.ACCOUNT_BALANCE || 100),
    riskPercent: 5,
  },
  autoTrade: {
    enabled: envBool(process.env.AUTOTRADE_ENABLED, false),
    dryRun: envBool(process.env.AUTOTRADE_DRY_RUN, true),
    demoOnly: false,
    grades: autoGrades.length ? autoGrades : ['A', 'B'],
    minConfidence: Number(process.env.AUTOTRADE_MIN_CONFIDENCE || 80),
    riskPerTradePct: 5,
    maxPortfolioRiskPct: Number(process.env.AUTOTRADE_MAX_PORTFOLIO_RISK_PCT || 25),
    maxPositionsPerSignal: Number(process.env.AUTOTRADE_MAX_POSITIONS_PER_SIGNAL || 1),
    positionsGradeA: Number(process.env.AUTOTRADE_POSITIONS_GRADE_A || 1),
    positionsGradeB: Number(process.env.AUTOTRADE_POSITIONS_GRADE_B || 1),
    maxPositionsPerSymbol: Number(process.env.AUTOTRADE_MAX_POSITIONS_PER_SYMBOL || 3),
    maxOpenPositions: Number(process.env.AUTOTRADE_MAX_OPEN_POSITIONS || 30),
    dailyLossPct: Number(process.env.AUTOTRADE_DAILY_LOSS_PCT || 8),
    marginLevelMin: Number(process.env.AUTOTRADE_MARGIN_LEVEL_MIN || 100),
    magic: Number(process.env.AUTOTRADE_MAGIC || 20261219),
    bridgePort: Number(process.env.MT5_BRIDGE_PORT || 3310),
    symbolMap: envMap(process.env.AUTOTRADE_SYMBOL_MAP),
  },
  image: {
    jpegQuality: Number(process.env.JPEG_QUALITY || 82),
  },
  dirs: {
    logs: path.join(DATA_ROOT, 'logs'),
    screenshots: path.join(DATA_ROOT, 'screenshots'),
    prompts: path.join(ROOT, 'prompts'),
  },
};
