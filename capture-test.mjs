import { start as startBrowser, gotoChart, stop as stopBrowser } from './src/browser/tradingview.js';
import { captureAllTimeframes } from './src/capture/captureCharts.js';
import { logger } from './src/utils/logger.js';

async function main() {
  await startBrowser();
  await gotoChart();
  const images = await captureAllTimeframes();
  logger.info({ count: images.length, sizes: images.map((i) => `${i.tf}:${(i.buffer.length / 1024).toFixed(0)}kb`) }, 'capture test done');
  await stopBrowser();
}

main().catch((err) => {
  logger.error({ error: err.stack || err.message }, 'fatal');
});