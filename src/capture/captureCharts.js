import { getPage, setTimeframe } from '../browser/tradingview.js';
import { logger } from '../utils/logger.js';
import { toJpeg } from '../image/optimize.js';
import { config } from '../config/env.js';

export function timeframeLabel(interval) {
  const map = {
    '1M': '1MO',
    '1W': '1W',
    D: '1D',
    W: '1W',
    240: '4H',
    120: '2H',
    60: '1H',
    30: '30M',
    15: '15M',
    5: '5M',
    3: '3M',
    1: '1M',
  };
  return map[interval] || String(interval);
}

export async function captureTimeframe(interval) {
  const page = getPage();
  if (!page || page.isClosed()) {
    throw new Error('browser not running');
  }
  await setTimeframe(interval);
  await waitForChartReady(page);
  await page.waitForTimeout(config.tradingview.captureWaitMs);
  const png = await page.screenshot({ type: 'png' });
  return await toJpeg(png);
}

function sampleCanvas(page) {
  return page.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c) return null;
    const w = Math.min(c.width, 200);
    const h = Math.min(c.height, 120);
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const ctx = off.getContext('2d');
    ctx.drawImage(c, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    let hash = 0;
    let nonzero = 0;
    for (let i = 0; i < data.length; i += 97) {
      const v = data[i];
      if (v !== 0) nonzero++;
      hash = (hash * 31 + v) | 0;
    }
    return { hash, nonzero };
  });
}

async function waitForChartReady(page, { timeout = config.tradingview.captureReadyTimeoutMs, interval = 400, minSamples = 2 } = {}) {
  const started = Date.now();
  let good = 0;
  while (Date.now() - started < timeout) {
    let s = null;
    try {
      s = await sampleCanvas(page);
    } catch {
      return;
    }
    if (s && s.nonzero > 100) {
      good++;
      if (good >= minSamples) return;
    } else {
      good = 0;
    }
    await page.waitForTimeout(interval);
  }
  logger.warn('chart did not become ready within timeout');
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function captureAllTimeframes(timeframes) {
  const images = [];
  const failed = [];
  for (const tf of timeframes || config.tradingview.timeframes) {
    logger.info({ tf }, 'capturing timeframe');
    let buffer = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        buffer = await captureTimeframe(tf);
        break;
      } catch (err) {
        lastErr = err;
        logger.warn({ tf, attempt, error: err.message }, 'timeframe capture failed, retrying');
        await sleep(2000 * attempt);
      }
    }
    if (!buffer) {
      // One flaky TF (e.g. font-load stall) must not kill the whole run.
      failed.push(tf);
      logger.warn({ tf, error: lastErr?.message }, 'timeframe skipped, continuing with rest');
      continue;
    }
    images.push({ tf: timeframeLabel(tf), buffer });
  }
  if (!images.length) throw new Error(`all timeframes failed: ${failed.join(',')}`);
  if (failed.length) logger.warn({ failed, kept: images.length }, 'capture complete with gaps');
  else logger.info({ count: images.length }, 'capture complete');
  images.failedTimeframes = failed;
  return images;
}