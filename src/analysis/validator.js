export function parseJson(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function hasValue(v) {
  return v !== undefined && v !== null && v !== '';
}

export function validateAnalysis(data) {
  const errors = [];
  if (!data || typeof data !== 'object') return { ok: false, errors: ['response is not an object'] };

  if (data.no_trade === true || data.state === 'NO_TRADE') {
    return { ok: true, errors: [] };
  }

  // WAIT state: bias + trigger levels required, entry/SL/TP must be null.
  if (data.state === 'WAIT') {
    if (!data.pair) errors.push('missing pair');
    if (!data.bias) errors.push('missing bias');
    for (const k of ['wait_for_price', 'wait_for_zone', 'wait_direction', 'trigger_condition', 'invalidation', 'valid_until']) {
      if (!hasValue(data[k])) errors.push(`missing ${k} for WAIT state`);
    }
    if (data.wait_direction && !['BUY', 'SELL'].includes(data.wait_direction)) errors.push('invalid wait_direction (BUY/SELL)');
    if (typeof data.confidence !== 'number' || data.confidence < 0 || data.confidence > 100)
      errors.push('confidence must be 0-100');
    if (data.grade !== undefined && data.grade !== null && !/^[AB]$/.test(data.grade)) errors.push('invalid grade (A/B only)');
    return { ok: errors.length === 0, errors };
  }

  // TRADE state (default, backward compatible when state is missing).
  if (data.state !== undefined && data.state !== null && data.state !== 'TRADE') errors.push('invalid state (TRADE/WAIT/NO_TRADE)');
  if (!data.pair) errors.push('missing pair');
  if (!['BUY', 'SELL'].includes(data.direction)) errors.push('invalid direction (BUY/SELL)');
  if (!data.bias) errors.push('missing bias');
  if (!hasValue(data.entry)) errors.push('missing entry');
  if (!hasValue(data.sl)) errors.push('missing sl');
  for (const k of ['tp1', 'tp2', 'tp3']) {
    if (!hasValue(data[k])) errors.push(`missing ${k}`);
  }
  if (typeof data.confidence !== 'number' || data.confidence < 0 || data.confidence > 100)
    errors.push('confidence must be 0-100');
  if (typeof data.grade !== 'string' || !/^[AB]$/.test(data.grade)) errors.push('invalid grade (A/B only)');
  return { ok: errors.length === 0, errors };
}

export function validateVerdict(data) {
  const errors = [];
  if (!data || typeof data !== 'object') return { ok: false, errors: ['verdict is not an object'] };
  if (typeof data.approved !== 'boolean') errors.push('approved must be boolean');
  if (typeof data.confidence !== 'number' || data.confidence < 0 || data.confidence > 100)
    errors.push('confidence must be 0-100');
  if (data.grade !== undefined && data.grade !== null && !/^[AB]$/.test(data.grade))
    errors.push('invalid grade (A/B only)');
  return { ok: errors.length === 0, errors };
}
