import { config } from './src/config/env.js';
import { logger } from './src/utils/logger.js';
import { runAnalysis, setCurrentPair } from './src/app.js';
import { start as startTelegram } from './src/telegram/telegram.js';
import { start as startBrowser, gotoChart, stop as stopBrowser } from './src/browser/tradingview.js';
import { findPair, normalizeMarketType } from './src/config/symbols.js';

const arg = process.argv[2];
let entry;
let marketType;
if (arg) {
  const found = findPair(arg);
  entry = found ? found.entry : { id: arg, name: arg, symbol: arg };
  marketType = found ? normalizeMarketType(found.market.id) : normalizeMarketType();
} else {
  entry = { id: config.tradingview.symbol, name: config.tradingview.symbolName, symbol: config.tradingview.symbol };
  marketType = 'forex';
}

async function main() {
  await setCurrentPair(entry, marketType);
  startTelegram();
  await startBrowser();
  await gotoChart(entry.symbol);
  await runAnalysis();
  await stopBrowser();
  process.exit(0);
}

main().catch((err) => {
  logger.error({ error: err.stack || err.message }, 'fatal');
  process.exit(1);
});
