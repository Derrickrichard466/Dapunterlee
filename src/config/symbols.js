export const MARKETS = [
  {
    id: 'forex',
    label: '💱 Forex',
    symbols: [
      { id: 'EURUSD', name: 'EUR/USD', symbol: 'OANDA:EURUSD' },
      { id: 'GBPUSD', name: 'GBP/USD', symbol: 'OANDA:GBPUSD' },
      { id: 'USDJPY', name: 'USD/JPY', symbol: 'OANDA:USDJPY' },
      { id: 'USDCHF', name: 'USD/CHF', symbol: 'OANDA:USDCHF' },
      { id: 'AUDUSD', name: 'AUD/USD', symbol: 'OANDA:AUDUSD' },
      { id: 'NZDUSD', name: 'NZD/USD', symbol: 'OANDA:NZDUSD' },
      { id: 'USDCAD', name: 'USD/CAD', symbol: 'OANDA:USDCAD' },
      { id: 'EURGBP', name: 'EUR/GBP', symbol: 'OANDA:EURGBP' },
      { id: 'EURJPY', name: 'EUR/JPY', symbol: 'OANDA:EURJPY' },
      { id: 'EURCHF', name: 'EUR/CHF', symbol: 'OANDA:EURCHF' },
      { id: 'GBPJPY', name: 'GBP/JPY', symbol: 'OANDA:GBPJPY' },
      { id: 'GBPCHF', name: 'GBP/CHF', symbol: 'OANDA:GBPCHF' },
      { id: 'AUDJPY', name: 'AUD/JPY', symbol: 'OANDA:AUDJPY' },
      { id: 'NZDJPY', name: 'NZD/JPY', symbol: 'OANDA:NZDJPY' },
      { id: 'CHFJPY', name: 'CHF/JPY', symbol: 'OANDA:CHFJPY' },
      { id: 'CADJPY', name: 'CAD/JPY', symbol: 'OANDA:CADJPY' },
      { id: 'EURAUD', name: 'EUR/AUD', symbol: 'OANDA:EURAUD' },
      { id: 'EURCAD', name: 'EUR/CAD', symbol: 'OANDA:EURCAD' },
      { id: 'GBPCAD', name: 'GBP/CAD', symbol: 'OANDA:GBPCAD' },
      { id: 'GBPAUD', name: 'GBP/AUD', symbol: 'OANDA:GBPAUD' },
      { id: 'AUDCAD', name: 'AUD/CAD', symbol: 'OANDA:AUDCAD' },
      { id: 'AUDNZD', name: 'AUD/NZD', symbol: 'OANDA:AUDNZD' },
      { id: 'CADCHF', name: 'CAD/CHF', symbol: 'OANDA:CADCHF' },
      { id: 'XAUUSD', name: 'Gold XAU/USD', symbol: 'OANDA:XAUUSD' },
      { id: 'XAGUSD', name: 'Silver XAG/USD', symbol: 'OANDA:XAGUSD' },
    ],
  },
  {
    id: 'crypto',
    label: '🪙 Crypto',
    symbols: [
      { id: 'BTCUSDT', name: 'Bitcoin BTC/USDT', symbol: 'BINANCE:BTCUSDT' },
      { id: 'ETHUSDT', name: 'Ethereum ETH/USDT', symbol: 'BINANCE:ETHUSDT' },
      { id: 'BNBUSDT', name: 'BNB/USDT', symbol: 'BINANCE:BNBUSDT' },
      { id: 'SOLUSDT', name: 'Solana SOL/USDT', symbol: 'BINANCE:SOLUSDT' },
      { id: 'XRPUSDT', name: 'XRP/USDT', symbol: 'BINANCE:XRPUSDT' },
      { id: 'ADAUSDT', name: 'Cardano ADA/USDT', symbol: 'BINANCE:ADAUSDT' },
      { id: 'DOGEUSDT', name: 'Dogecoin DOGE/USDT', symbol: 'BINANCE:DOGEUSDT' },
      { id: 'AVAXUSDT', name: 'Avalanche AVAX/USDT', symbol: 'BINANCE:AVAXUSDT' },
      { id: 'LINKUSDT', name: 'Chainlink LINK/USDT', symbol: 'BINANCE:LINKUSDT' },
      { id: 'DOTUSDT', name: 'Polkadot DOT/USDT', symbol: 'BINANCE:DOTUSDT' },
      { id: 'LTCUSDT', name: 'Litecoin LTC/USDT', symbol: 'BINANCE:LTCUSDT' },
      { id: 'XLMUSDT', name: 'Stellar XLM/USDT', symbol: 'BINANCE:XLMUSDT' },
      { id: 'TRXUSDT', name: 'Tron TRX/USDT', symbol: 'BINANCE:TRXUSDT' },
      { id: 'TONUSDT', name: 'Toncoin TON/USDT', symbol: 'BINANCE:TONUSDT' },
      { id: 'MATICUSDT', name: 'Polygon MATIC/USDT', symbol: 'BINANCE:MATICUSDT' },
      { id: 'PEPEUSDT', name: 'Pepe PEPE/USDT', symbol: 'BINANCE:PEPEUSDT' },
      { id: 'SHIBUSDT', name: 'Shiba SHIB/USDT', symbol: 'BINANCE:SHIBUSDT' },
      { id: 'NEARUSDT', name: 'NEAR/USDT', symbol: 'BINANCE:NEARUSDT' },
      { id: 'UNIUSDT', name: 'Uniswap UNI/USDT', symbol: 'BINANCE:UNIUSDT' },
      { id: 'AAVEUSDT', name: 'Aave AAVE/USDT', symbol: 'BINANCE:AAVEUSDT' },
    ],
  },
  {
    id: 'stocks',
    label: '📈 Stocks',
    symbols: [
      { id: 'AAPL', name: 'Apple', symbol: 'NASDAQ:AAPL' },
      { id: 'MSFT', name: 'Microsoft', symbol: 'NASDAQ:MSFT' },
      { id: 'GOOGL', name: 'Alphabet', symbol: 'NASDAQ:GOOGL' },
      { id: 'AMZN', name: 'Amazon', symbol: 'NASDAQ:AMZN' },
      { id: 'TSLA', name: 'Tesla', symbol: 'NASDAQ:TSLA' },
      { id: 'NVDA', name: 'Nvidia', symbol: 'NASDAQ:NVDA' },
      { id: 'META', name: 'Meta', symbol: 'NASDAQ:META' },
      { id: 'NFLX', name: 'Netflix', symbol: 'NASDAQ:NFLX' },
      { id: 'AMD', name: 'AMD', symbol: 'NASDAQ:AMD' },
      { id: 'INTC', name: 'Intel', symbol: 'NASDAQ:INTC' },
      { id: 'JPM', name: 'JPMorgan', symbol: 'NYSE:JPM' },
      { id: 'BAC', name: 'Bank of America', symbol: 'NYSE:BAC' },
      { id: 'KO', name: 'Coca-Cola', symbol: 'NYSE:KO' },
      { id: 'DIS', name: 'Disney', symbol: 'NYSE:DIS' },
      { id: 'XOM', name: 'Exxon Mobil', symbol: 'NYSE:XOM' },
      { id: 'PYPL', name: 'PayPal', symbol: 'NASDAQ:PYPL' },
      { id: 'UBER', name: 'Uber', symbol: 'NYSE:UBER' },
      { id: 'SPY', name: 'S&P 500 ETF SPY', symbol: 'AMEX:SPY' },
      { id: 'SSPX', name: 'S&P 500 Index', symbol: 'SP:SPX' },
      { id: 'DJI', name: 'Dow Jones Index', symbol: 'DJ:DJI' },
      { id: 'IXIC', name: 'Nasdaq Composite', symbol: 'NASDAQ:IXIC' },
      { id: 'VIX', name: 'VIX Volatility', symbol: 'CBOE:VIX' },
    ],
  },
  {
    id: 'synthetics',
    label: '🧪 Deriv Synthetics',
    symbols: [
      { id: 'V10', name: 'Volatility 10 Index', symbol: 'DERIV:VOLATILITY_10_INDEX' },
      { id: 'V25', name: 'Volatility 25 Index', symbol: 'DERIV:VOLATILITY_25_INDEX' },
      { id: 'V50', name: 'Volatility 50 Index', symbol: 'DERIV:VOLATILITY_50_INDEX' },
      { id: 'V75', name: 'Volatility 75 Index', symbol: 'DERIV:VOLATILITY_75_INDEX' },
      { id: 'V100', name: 'Volatility 100 Index', symbol: 'DERIV:VOLATILITY_100_INDEX' },
      { id: 'B300', name: 'Boom 300 Index', symbol: 'DERIV:BOOM_300_INDEX' },
      { id: 'B500', name: 'Boom 500 Index', symbol: 'DERIV:BOOM_500_INDEX' },
      { id: 'B1000', name: 'Boom 1000 Index', symbol: 'DERIV:BOOM_1000_INDEX' },
      { id: 'C300', name: 'Crash 300 Index', symbol: 'DERIV:CRASH_300_INDEX' },
      { id: 'C500', name: 'Crash 500 Index', symbol: 'DERIV:CRASH_500_INDEX' },
      { id: 'C1000', name: 'Crash 1000 Index', symbol: 'DERIV:CRASH_1000_INDEX' },
      { id: 'J10', name: 'Jump 10 Index', symbol: 'DERIV:JUMP_10_INDEX' },
      { id: 'J25', name: 'Jump 25 Index', symbol: 'DERIV:JUMP_25_INDEX' },
      { id: 'J50', name: 'Jump 50 Index', symbol: 'DERIV:JUMP_50_INDEX' },
      { id: 'J75', name: 'Jump 75 Index', symbol: 'DERIV:JUMP_75_INDEX' },
      { id: 'J100', name: 'Jump 100 Index', symbol: 'DERIV:JUMP_100_INDEX' },
      { id: 'STEP', name: 'Step Index', symbol: 'DERIV:STEP_INDEX' },
      { id: 'RBR100', name: 'Range Break 100 Index', symbol: 'DERIV:RANGE_BREAK_100_INDEX' },
      { id: 'RBR200', name: 'Range Break 200 Index', symbol: 'DERIV:RANGE_BREAK_200_INDEX' },
    ],
  },
];

export function findMarket(id) {
  return MARKETS.find((m) => m.id === id) || null;
}

export function findPair(pairId) {
  for (const market of MARKETS) {
    const entry = market.symbols.find((s) => s.id === pairId);
    if (entry) return { market, entry };
  }
  return null;
}

export function normalizeMarketType(id) {
  const k = String(id || '').toLowerCase();
  if (k === 'synthetics' || k === 'synthetic') return 'synthetic';
  if (k === 'crypto' || k === 'stocks' || k === 'forex') return k;
  return 'forex';
}

export function normalizeMode(mode) {
  const k = String(mode || '').toLowerCase();
  if (k === 'swing') return 'swing';
  if (k === 'scalping' || k === 'scalp') return 'scalping';
  return 'intraday';
}