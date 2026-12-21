import crypto from 'node:crypto';
import { logger } from '../utils/logger.js';
import { isDuplicate, markSent } from './duplicateDetector.js';
import { computeScore } from './scoring.js';

export function decide(analystResult, validatorResult, sessionLike = {}) {
  if (!analystResult || analystResult.no_trade || analystResult.state === 'NO_TRADE') {
    logger.info({ pair: analystResult?.pair || null }, 'analyst returned NO TRADE');
    return { action: 'NO_TRADE', reason: analystResult?.reason || 'Analyst found no setup', signal: null };
  }

  // WAIT: bias valid, no live entry. Pass through for alert/watch, never TELEGRAM signal.
  if (analystResult.state === 'WAIT') {
    return {
      action: 'WAIT',
      reason: analystResult.trigger_condition || 'Waiting for trigger',
      signal: {
        id: sessionLike.id || crypto.randomUUID(),
        pair: analystResult.pair || sessionLike.symbol || 'UNKNOWN',
        symbol: sessionLike.symbol || analystResult.pair || null,
        bias: analystResult.bias || null,
        wait_for_price: analystResult.wait_for_price ?? null,
        wait_for_zone: analystResult.wait_for_zone ?? null,
        wait_direction: analystResult.wait_direction ?? null,
        trigger_condition: analystResult.trigger_condition ?? null,
        invalidation: analystResult.invalidation ?? null,
        valid_until: analystResult.valid_until ?? null,
        confidence: Number(analystResult.confidence) || 0,
        grade: analystResult.grade || null,
        fundamental_bias: analystResult.fundamental_bias ?? null,
        fundamental_note: analystResult.fundamental_note ?? analystResult.reason ?? '',
        reason: analystResult.reason || '',
        created_at: new Date().toISOString(),
      },
    };
  }

  const pair = analystResult.pair || sessionLike.symbol || 'UNKNOWN';
  const direction = analystResult.direction || 'UNKNOWN';

  if (isDuplicate(pair, direction)) {
    logger.info({ pair, direction }, 'duplicate blocked — cooldown active');
    return { action: 'BLOCKED', reason: 'Duplicate — cooldown active', signal: null };
  }

  if (validatorResult && validatorResult.approved === false) {
    const issues = validatorResult.issues || [];
    logger.info({ pair, issues }, 'validator rejected');
    return { action: 'BLOCKED', reason: validatorResult.reason || 'Validator found issues', signal: null };
  }

  const signal = buildSignal(analystResult, validatorResult, sessionLike);

  const score = computeScore(analystResult, validatorResult);
  signal.confidence = score.final;
  signal.grade = score.grade;

  if (!score.passed) {
    logger.info({ pair, grade: score.grade, conf: score.final, reason: score.reason }, 'signal rejected');
    return { action: 'REJECTED', reason: score.reason, signal };
  }

  markSent(pair, direction);
  logger.info({ pair, direction, grade: score.grade, conf: score.final }, 'signal approved — sending to Telegram');
  return { action: 'TELEGRAM', reason: `Grade ${score.grade} — confidence ${score.final}`, signal };
}

function buildSignal(analyst, validator, sessionLike) {
  const adj = validator && validator.approved !== false && validator.adjustments ? validator.adjustments : {};
  const pick = (key) => (adj[key] != null && adj[key] !== '' ? adj[key] : analyst[key] ?? null);

  return {
    id: sessionLike.id || crypto.randomUUID(),
    no_trade: false,
    approved: true,
    pair: analyst.pair || null,
    symbol: sessionLike.symbol || analyst.pair || null,
    direction: analyst.direction || null,
    entry: pick('entry'),
    sl: pick('sl'),
    tp1: pick('tp1'),
    tp2: pick('tp2'),
    tp3: pick('tp3'),
    entryModel: validator?.entryModel || analyst.entryModel || null,
    confidence: Number(validator?.confidence) || Number(analyst.confidence) || 0,
    grade: validator?.grade || analyst.grade || null,
    bias: analyst.bias || null,
    execute_tf: analyst.execute_tf || analyst.executeTF || null,
    fundamental_bias: analyst.fundamental_bias ?? null,
    fundamental_note: analyst.fundamental_note ?? analyst.news_note ?? null,
    fundamental_confirmed: analyst.fundamental_confirmed ?? null,
    marketStructure: analyst.marketStructure || null,
    liquidity: analyst.liquidity || null,
    orderBlock: analyst.orderBlock || null,
    fvg: analyst.fvg || null,
    riskReward: analyst.riskReward || null,
    reason: validator?.reason || analyst.reason || '',
    warnings: [
      ...(analyst.warnings || []),
      ...(validator?.warnings || []),
      ...(validator?.issues || []),
    ],
    created_at: new Date().toISOString(),
    images: sessionLike.images || 0,
  };
}
