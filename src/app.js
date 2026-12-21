import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import readline from 'readline';
import { pathToFileURL } from 'url';
import { config } from './config/env.js';
import { logger } from './utils/logger.js';
import { start as startBrowser, gotoChart, setSymbol, stop as stopBrowser, ensureBrowser } from './browser/tradingview.js';
import { captureAllTimeframes } from './capture/captureCharts.js';
import { chat } from './ai/claude.js';
import { parseJson, validateAnalysis, validateVerdict } from './analysis/validator.js';
import { combineConfidence } from './analysis/confidence.js';
import { decide } from './engine/signalEngine.js';
import { addSignal } from './database/store.js';
import { start as startTelegram, sendSignal, sendInfo } from './telegram/telegram.js';
import { MARKETS, findMarket, normalizeMarketType, normalizeMode } from './config/symbols.js';

process.on('unhandledRejection', (err) => {
  logger.error({ error: err && err.stack ? err.stack : String(err) }, 'unhandled rejection');
});
process.on('uncaughtException', (err) => {
  logger.error({ error: err && err.stack ? err.stack : String(err) }, 'uncaught exception');
});

function readPrompt(file) {
  return fs.readFileSync(path.join(config.dirs.prompts, file), 'utf8');
}

const ANALYST_PROMPT = readPrompt('analyst.txt');
const VALIDATOR_PROMPT = readPrompt('validator.txt');
let FUNDAMENTAL_FOREX_PROMPT = '';
try {
  FUNDAMENTAL_FOREX_PROMPT = readPrompt('fundamental_forex.txt');
} catch {}
let FUNDAMENTAL_STOCK_PROMPT = '';
try {
  FUNDAMENTAL_STOCK_PROMPT = readPrompt('fundamental_stock.txt');
} catch {}
const PROMPT_VARIANTS = {};
for (const market of ['crypto', 'stocks', 'synthetic', 'scalping', 'swing']) {
  try {
    PROMPT_VARIANTS[market] = {
      analyst: readPrompt(`analyst_${market}.txt`),
      validator: readPrompt(`validator_${market}.txt`),
    };
  } catch {}
}

function promptsFor(marketType, mode) {
  const key = mode === 'scalping' ? 'scalping' : mode === 'swing' ? 'swing' : marketType;
  if (PROMPT_VARIANTS[key]) return PROMPT_VARIANTS[key];
  return { analyst: ANALYST_PROMPT, validator: VALIDATOR_PROMPT };
}

const OUTPUT_RETRIES = 3;

const WAIT_REQUIRED = ['wait_for_price', 'wait_for_zone', 'wait_direction', 'trigger_condition', 'invalidation', 'valid_until'];

const FOLLOWUP_WAIT_PROMPT = `Your previous response was WAIT but did not include trigger levels. You MUST now answer: 1. Bias 2. Wait Price (exact price to monitor) 3. Wait Zone (OB/FVG/liquidity zone) 4. Setup Direction (BUY/SELL) 5. Trigger Condition (BOS/CHoCH/OB tap/sweep/M15 close) 6. Invalidation 7. Valid Until timestamp. Return ONLY valid JSON with: bias, wait_for_price, wait_for_zone, wait_direction, trigger_condition, invalidation, valid_until.`;

async function enforceWaitLevels(analysis, images) {
  if (!analysis || analysis.state !== 'WAIT') return analysis;
  if (WAIT_REQUIRED.every((f) => analysis[f] !== undefined && analysis[f] !== null && analysis[f] !== '')) return analysis;
  logger.warn('WAIT missing trigger levels, auto follow-up');
  try {
    const follow = await chat(config.ai.analystModel, `${FOLLOWUP_WAIT_PROMPT}\n\nPrevious response:\n${JSON.stringify(analysis).slice(0, 4000)}`, images, {});
    const levels = parseJson(follow.text);
    if (levels && typeof levels === 'object') Object.assign(analysis, levels);
  } catch (e) {
    logger.warn({ error: e.message }, 'wait follow-up failed');
  }
  return analysis;
}

async function chatForJson(model, prompt, images, validate, label) {
  let lastRaw = '';
  for (let attempt = 1; attempt <= OUTPUT_RETRIES; attempt++) {
    const promptText =
      attempt === 1
        ? prompt
        : `${prompt}\n\n⚠️ Your previous ${label} response was rejected because it was not valid JSON.\nPrevious output: ${lastRaw.slice(0, 4000)}\n\nReturn ONLY the JSON object required by the SYSTEM INSTRUCTIONS. No commentary, no markdown fences.`;
    logger.info({ model, label, attempt }, `calling ${label} model`);
    const res = await chat(model, promptText, images, {
      saveRaw: true,
      temperature: label === 'validator' ? config.ai.validatorTemperature : config.ai.temperature,
    });
    const parsed = parseJson(res.text);
    const check = validate(parsed);
    if (check.ok) {
      logger.info({ model, label, attempt }, `${label} output valid`);
      return { res, parsed, check };
    }
    lastRaw = String(res.text || '');
    logger.warn({ model, label, attempt, errors: check.errors, raw: lastRaw.slice(0, 200) }, `${label} output invalid, retrying`);
  }
  const parsed = parseJson(lastRaw);
  // If still null after all retries, try to extract JSON from text manually
  let fallbackParsed = parsed;
  if (!fallbackParsed) {
    const cleaned = String(lastRaw).replace(/```json/gi, '').replace(/```/g, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      try { fallbackParsed = JSON.parse(cleaned.slice(start, end + 1)); } catch {}
    }
  }
  return { res: { text: lastRaw }, parsed: fallbackParsed, check: validate(fallbackParsed) };
}

let running = false;
const state = {
  symbol: config.tradingview.symbol,
  pairName: config.tradingview.symbolName,
  marketType: 'forex',
  mode: 'intraday',
};

async function setCurrentPair(entry, marketType, mode) {
  state.symbol = entry.symbol;
  state.pairName = entry.name;
  const mt = String(marketType || '').toLowerCase();
  if (mt === 'scalping' || mt === 'scalp') {
    state.marketType = String(entry.symbol).startsWith('DERIV:') ? 'synthetic' : 'forex';
    state.mode = 'scalping';
  } else {
    state.marketType = normalizeMarketType(mt || (String(entry.symbol).startsWith('DERIV:') ? 'synthetic' : 'forex'));
    state.mode = normalizeMode(mode);
  }
  logger.info({ symbol: state.symbol, name: state.pairName, marketType: state.marketType, mode: state.mode }, 'pair selected');
  return state;
}

export { runAnalysis, setCurrentPair, state };

export function getActiveTimeframes() {
  if (state.mode === 'scalping') return config.tradingview.scalpTimeframes;
  if (state.mode === 'swing') return config.tradingview.swingTimeframes;
  return config.tradingview.timeframes;
}

export function isBusy() {
  return running;
}

export function listMarket(marketId) {
  const market = findMarket(marketId);
  if (!market) return null;
  return market.symbols.map((s, i) => `${i + 1}. ${s.name}  [${s.symbol}]`).join('\n');
}

async function runAnalysis(preCaptured = null) {
  if (running) {
    logger.warn('analysis already running');
    return { outcome: 'busy' };
  }
  running = true;
  const started = Date.now();
  const runId = crypto.randomUUID();
  let outcome = null;
  try {
    const { analyst: analystPrompt } = promptsFor(state.marketType, state.mode);
    const { validator: validatorPrompt } = promptsFor(state.marketType, state.mode);
    logger.info({ symbol: state.symbol, pair: state.pairName, market: state.marketType, mode: state.mode }, '=== analysis run started ===');
    await ensureBrowser();
    await setSymbol(state.symbol);
    const images = preCaptured || (await captureAllTimeframes(getActiveTimeframes()));
    logger.info({ count: images.length, bytes: images.reduce((a, i) => a + i.buffer.length, 0) }, 'charts captured');

    // Fundamental = forex + stocks only. Crypto/synthetics run SMC as before (untouched).
    const mt = String(state.marketType || '').toLowerCase();
    const fundTemplate = mt === 'forex' ? FUNDAMENTAL_FOREX_PROMPT : mt === 'stocks' ? FUNDAMENTAL_STOCK_PROMPT : '';
    const fundBlock = fundTemplate
      ? `\n\n=== FUNDAMENTAL CHECK (${mt.toUpperCase()} ONLY, do this first) ===\nToday: ${new Date().toISOString().slice(0, 10)}. Do LIVE web search for fresh news before deciding.\n${fundTemplate.replaceAll('{PAIR}', state.pairName).replaceAll('{SYMBOL}', state.symbol).replaceAll('{MODE}', state.mode)}\n`
      : '';
    // News FIRST, chart second: fundamental block prepended so the model reasons bias before SMC.
    // If some TFs failed to capture, tell the AI so it doesn't hallucinate them.
    const missingNote = images.failedTimeframes?.length
      ? `\n\nNOTE: these timeframes failed to capture and are NOT included: ${images.failedTimeframes.join(', ')}. Analyze only the charts provided.\n`
      : '';
    const analystPromptFull = fundBlock + analystPrompt + missingNote;

    const { parsed: analysis, check: aCheck } = await chatForJson(
      config.ai.analystModel,
      analystPromptFull,
      images,
      validateAnalysis,
      'analyst'
    );
    if (!aCheck.ok) {
      logger.warn({ errors: aCheck.errors }, 'analyst output failed local validation');
      await sendInfo(`⚠️ Analyst output rejected locally: ${aCheck.errors.join('; ')}`);
      outcome = { outcome: 'analyst_rejected', pair: state.pairName, errors: aCheck.errors, images: images.length };
      return outcome;
    }
    logger.info({ pair: analysis.pair, direction: analysis.direction, conf: analysis.confidence, grade: analysis.grade, noTrade: analysis.no_trade, state: analysis.state }, 'analyst ok');

    const base = {
      pair: analysis.pair || state.pairName,
      symbol: state.symbol,
      time: new Date().toISOString(),
      grade: analysis.grade,
      confidence: analysis.confidence,
      bias: analysis.direction || analysis.bias,
      analysis,
      images: images.length,
    };

    // WAIT path: enforce trigger levels, skip validator, return WAIT outcome.
    if (analysis.state === 'WAIT') {
      await enforceWaitLevels(analysis, images);
      const sessionLike = { id: runId, symbol: state.symbol, images: images.length };
      const waitDecision = decide(analysis, null, sessionLike);
      await sendInfo(`🟡 WAIT — ${analysis.pair || state.pairName} (bias ${analysis.bias || '?'})\nMonitor: ${analysis.wait_for_price} (${analysis.wait_for_zone})\nFire: ${analysis.wait_direction} on ${analysis.trigger_condition}\nInvalid: ${analysis.invalidation}\nValid until: ${analysis.valid_until}`);
      outcome = { outcome: 'wait', ...base, analysis, wait: waitDecision.signal };
      return outcome;
    }

    // Fundamental contradiction gate for TRADE (forex/stocks only).
    if ((mt === 'forex' || mt === 'stocks') && analysis.fundamental_bias) {
      const fb = String(analysis.fundamental_bias).toLowerCase();
      const expected = fb === 'bullish' ? 'BUY' : fb === 'bearish' ? 'SELL' : null;
      if (expected && analysis.direction && analysis.direction !== expected) {
        logger.info({ pair: analysis.pair, direction: analysis.direction, fb }, 'SMC contradicts fundamental bias');
        await sendInfo(`🔴 NO TRADE — ${analysis.pair || state.pairName}\nSMC ${analysis.direction} contradicts fundamental ${fb}`);
        outcome = { outcome: 'no_trade', ...base, reason: 'SMC contradicts fundamental bias' };
        return outcome;
      }
    }

    if (analysis.no_trade === true) {
      logger.info({ reason: analysis.reason }, 'analyst returned NO TRADE');
      await sendInfo(`🔍 NO TRADE — ${base.pair}\n${analysis.reason || 'Analyst found no setup'}`);
      outcome = { outcome: 'no_trade', ...base, reason: analysis.reason || 'analyst no_trade' };
      return outcome;
    }

    // SINGLE-SEND: charts + SMC prompt + fundamental prompt went in ONE AI call above.
    // Skip the second validator call, decide once, send once to Telegram + dashboard.
    // Set SINGLE_SHOT=0 to restore the old 2-call analyst+validator flow.
    if (process.env.SINGLE_SHOT !== '0') {
      const sessionLike = { id: runId, symbol: state.symbol, images: images.length };
      const decision = decide(analysis, null, sessionLike);
      base.decision = decision.action;
      base.confidence = decision.signal?.confidence ?? analysis.confidence;
      base.grade = decision.signal?.grade ?? analysis.grade;
      if (decision.action === 'TELEGRAM') {
        const signal = decision.signal;
        addSignal(signal);
        await sendSignal(signal);
        logger.info({ pair: signal.pair, ms: Date.now() - started }, 'signal sent (single-send)');
        outcome = { outcome: 'trade', ...base, signal };
        return outcome;
      }
      const reasons = {
        NO_TRADE: decision.reason || 'no trade',
        BLOCKED: decision.reason || 'blocked',
        REJECTED: decision.reason || 'below gate (A + ≥90% or B + ≥80% required)',
        WAIT: decision.reason || 'waiting for trigger',
      };
      await sendInfo(`🔍 NO TRADE — ${base.pair}\n${reasons[decision.action] || decision.reason}`);
      outcome = { outcome: 'no_trade', ...base, reason: decision.reason || reasons[decision.action] };
      return outcome;
    }

    const validatorFundBlock = fundTemplate
      ? `\n\n=== FUNDAMENTAL CHECK (${mt.toUpperCase()} ONLY) ===\nRe-check news/fundamentals for ${state.pairName} (${state.mode}). If analyst ignored news or SMC does not confirm fundamental bias, reject (approved=false).`
      : '';
    const { parsed: verdict, check: vCheck } = await chatForJson(
      config.ai.validatorModel,
      validatorPrompt + validatorFundBlock + '\n\nAnalyst analysis:\n' + JSON.stringify(analysis, null, 2),
      images,
      validateVerdict,
      'validator'
    );
    if (!vCheck.ok) {
      logger.warn({ errors: vCheck.errors }, 'validator output failed local validation');
      await sendInfo(`⚠️ Validator output rejected locally: ${vCheck.errors.join('; ')}`);
      outcome = { outcome: 'validator_rejected', pair: state.pairName, errors: vCheck.errors, analysis, images: images.length };
      return outcome;
    }

    const confidence = combineConfidence(analysis.confidence, verdict.confidence, verdict.approved);
    const grade = verdict.grade || analysis.grade;

    logger.info({ approved: verdict.approved, issues: verdict.issues, combinedConfidence: confidence, grade }, 'verdict received');

    base.grade = grade;
    base.confidence = confidence;
    base.verdict = verdict;

    const sessionLike = { id: runId, symbol: state.symbol, images: images.length };
    const decision = decide(analysis, verdict, sessionLike);
    base.decision = decision.action;

    if (decision.action === 'TELEGRAM') {
      const signal = decision.signal;
      addSignal(signal);
      await sendSignal(signal);
      logger.info({ pair: signal.pair, ms: Date.now() - started }, 'signal sent');
      outcome = { outcome: 'trade', ...base, signal };
      return outcome;
    }

    const reasons = {
      NO_TRADE: verdict.reason || 'no trade',
      BLOCKED: decision.reason || 'blocked',
      REJECTED: decision.reason || 'below gate (A + ≥90% or B + ≥80% required)',
      WAIT: decision.reason || 'waiting for trigger',
    };
    await sendInfo(`🔍 NO TRADE — ${base.pair}\n${reasons[decision.action]}`);
    outcome = { outcome: 'no_trade', ...base, reason: decision.reason || reasons[decision.action] };
    return outcome;
  } catch (err) {
    logger.error({ error: err.message }, 'analysis run failed');
    await sendInfo(`❌ Analysis failed: ${err.message}`).catch(() => {});
    outcome = { outcome: 'error', pair: state.pairName, error: err.message };
    return outcome;
  } finally {
    running = false;
    logger.info({ ms: Date.now() - started }, '=== analysis run finished ===');
  }
}

async function main() {
  const onPairSelected = async ({ entry, marketType, mode }) => {
    await setCurrentPair(entry, marketType, mode);
    if (running) {
      await sendInfo(`📊 Pair changed to ${state.pairName} — pending current run`);
      return;
    }
    await runAnalysis();
  };
  const getCurrentPair = () => ({ name: state.pairName, symbol: state.symbol });

  startTelegram({ onPairSelected, getCurrentPair });
  await startBrowser();
  await gotoChart(state.symbol);
  await sendInfo(`🤖 Bot online — currently analyzing ${state.pairName} (${state.symbol})`);
  await runAnalysis();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', async (line) => {
    const cmd = String(line).trim();
    const lower = cmd.toLowerCase();
    try {
      if (['run', 'r'].includes(lower)) {
        await runAnalysis();
      } else if (['exit', 'q'].includes(lower)) {
        await stopBrowser();
        process.exit(0);
      } else if (['markets', 'help'].includes(lower)) {
        console.log('Markets: ' + MARKETS.map((m) => `${m.id}`).join(', '));
        console.log('Commands: markets | <market> | sel <n> | set <symbol> | run | exit');
      } else if (lower.startsWith('sel ')) {
        const [mktId, idx] = getSelectedPair(cmd);
        if (!mktId) {
          console.log('Usage: sel <market> <n>  or  <market> <n>  (e.g. "forex 2")');
        } else {
          const market = findMarket(mktId);
          const entry = market && market.symbols[idx];
          if (!entry) {
            console.log(`Unknown selection in ${mktId}`);
          } else {
            await onPairSelected({ entry });
          }
        }
      } else if (lower.startsWith('set ')) {
        const symbol = cmd.slice(4).trim();
        if (!symbol.includes(':')) {
          console.log('Use EXCHANGE:SYMBOL format, e.g. set OANDA:EURUSD');
        } else {
          await onPairSelected({ entry: { id: symbol, name: symbol, symbol } });
        }
      } else if (lower.startsWith('list ')) {
        const mktId = lower.slice(5).trim();
        const out = listMarket(mktId);
        if (out) console.log(out);
        else console.log(`Unknown market. Available: ${MARKETS.map((m) => m.id).join(', ')}`);
      } else if (findMarket(lower) && !lower.startsWith('sel')) {
        console.log(`List ${lower} - type "list ${lower}" to see pairs`);
      }
    } catch (err) {
      logger.error({ error: err.message }, 'command error');
    }
  });
  console.log(`Market list — ${MARKETS.map((m) => m.id).join(', ')}`);

  function getSelectedPair(cmd) {
    const parts = cmd.split(/\s+/).filter(Boolean);
    if (parts[0].toLowerCase() === 'sel') return getSelectedPair(parts.slice(1).join(' '));
    if (parts.length !== 2) return [null, null];
    const idx = Number(parts[1]) - 1;
    if (!Number.isInteger(idx) || idx < 0) return [null, null];
    return [parts[0].toLowerCase(), idx];
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    logger.error({ error: err.stack || err.message }, 'fatal error');
    process.exit(1);
  });
}
