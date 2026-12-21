const recentSignals = new Map();

const COOLDOWN_DEFAULT_MIN = Number(process.env.SIGNAL_COOLDOWN_MIN || 30);
const PURGE_MS = 3600000;

setInterval(() => {
  const cutoff = Date.now() - PURGE_MS;
  for (const [key, ts] of recentSignals) {
    if (ts < cutoff) recentSignals.delete(key);
  }
}, 60000).unref();

export function isDuplicate(pair, direction, cooldownMinutes = COOLDOWN_DEFAULT_MIN) {
  if (!pair) return false;
  const key = `${pair}:${direction}`.toUpperCase();
  const last = recentSignals.get(key);
  if (!last) return false;
  return Date.now() - last < cooldownMinutes * 60 * 1000;
}

export function markSent(pair, direction) {
  if (!pair) return;
  recentSignals.set(`${pair}:${direction}`.toUpperCase(), Date.now());
}

export function clearHistory() {
  recentSignals.clear();
}

export function getCooldownStatus(pair, direction, cooldownMinutes = COOLDOWN_DEFAULT_MIN) {
  if (!pair) return { active: false, remaining: 0 };
  const key = `${pair}:${direction}`.toUpperCase();
  const last = recentSignals.get(key);
  if (!last) return { active: false, remaining: 0 };
  const elapsed = Date.now() - last;
  const remaining = Math.max(0, cooldownMinutes * 60 * 1000 - elapsed);
  return {
    active: remaining > 0,
    remainingMinutes: Math.ceil(remaining / 60000),
  };
}
