import { getPage } from '../browser/tradingview.js';
import { logger } from '../utils/logger.js';

const PANEL_ID = 'fxbot-panel';

const EXCHANGE_MAP = {
  binance: 'BINANCE',
  oanda: 'OANDA',
  nasdaq: 'NASDAQ',
  nyse: 'NYSE',
  amex: 'AMEX',
  cboe: 'CBOE',
  deriv: 'DERIV',
  fxcm: 'FXCM',
  forex: 'FX',
  's&p': 'SP',
  dow: 'DJ',
};

export async function readSymbolFromDom() {
  const page = getPage();
  if (!page) return null;
  try {
    const raw = await page.evaluate(() => {
      const el = document.querySelector('div[data-name="header-symbol-search"]') || document.querySelector('[data-name="header-symbol-search"] button');
      return el ? (el.innerText || '') : '';
    });
    return normalizeSymbol(raw);
  } catch {
    return null;
  }
}

export function normalizeSymbol(raw) {
  const lines = String(raw || '')
    .split(/[\n·|]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const ticker = lines[0] || '';
  if (!ticker) return null;
  if (ticker.includes(':')) return ticker.toUpperCase();
  const exchange = (lines[1] || '').toLowerCase();
  const prefix = EXCHANGE_MAP[exchange] || EXCHANGE_MAP[exchange.replace(/\s+/g, '')];
  return prefix ? `${prefix}:${ticker}` : ticker;
}

let handlers = null;

function injectPanel(page) {
  page
    .evaluate(({ panelId }) => {
      if (document.getElementById(panelId)) return;
      const root = document.createElement('div');
      root.id = panelId;
      root.innerHTML = `
<style id="${panelId}-style">
#${panelId}{position:fixed;right:10px;top:60px;width:250px;background:rgba(12,20,32,0.96);color:#e6eef8;font-family:Segoe UI,Arial;border:1px solid #2a3c5c;border-radius:10px;padding:12px;z-index:2147483646;box-shadow:0 8px 24px rgba(0,0,0,0.5);font-size:13px}
#${panelId} h4{margin:0 0 8px;font-size:14px;color:#4fd1c5;display:flex;justify-content:space-between;align-items:center}
#${panelId} label{display:flex;align-items:center;gap:5px;font-size:12px}
#${panelId} .mt{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin:6px 0}
#${panelId} .mt label{padding:5px;border:1px solid #223252;border-radius:6px;cursor:pointer;color:#c3d1e6}
#${panelId} .mt label.on{border-color:#4fd1c5;color:#4fd1c5;background:rgba(79,209,197,0.08)}
#${panelId} input[type=text]{width:100%;padding:7px;margin:6px 0;border-radius:6px;border:1px solid #223252;background:#0a111f;color:#e6eef8;box-sizing:border-box}
#${panelId} .btn{width:100%;padding:9px;margin-top:6px;border:none;border-radius:7px;cursor:pointer;font-size:13px;font-weight:600}
#${panelId} .run{background:#3b82f6;color:#fff}
#${panelId} .auto{background:#b45309;color:#fff}
#${panelId} .auto.stop{background:#ef4444}
#${panelId} .status{font-size:11px;color:#9fb0c8;margin-top:8px;white-space:pre-wrap;word-break:break-word}
</style>
<h4>🧠 DAPUNTERLEE <span class="close" style="cursor:pointer;color:#9fb0c8">✕</span></h4>
<div>Prompt market type:</div>
<div class="mt" id="${panelId}-mt">
<label><input type="radio" name="fx-mt" value="forex" checked> 💱 Forex</label>
<label><input type="radio" name="fx-mt" value="crypto"> 🪙 Crypto</label>
<label><input type="radio" name="fx-mt" value="stocks"> 📈 Stocks</label>
<label><input type="radio" name="fx-mt" value="synthetic"> 🧪 Synthetics</label>
<label><input type="radio" name="fx-mt" value="scalping"> ⚡ Scalping</label>
</div>
<input type="text" id="${panelId}-sym" placeholder="Symbol (auto from chart)" />
<button class="btn run" id="${panelId}-run">🚨 Run Once</button>
<button class="btn auto" id="${panelId}-auto">▶ Start Auto Capture</button>
<div class="status" id="${panelId}-status">Loading…</div>`;
      document.body.appendChild(root);

      const mt = document.getElementById(`${panelId}-mt`);
      const symInput = document.getElementById(`${panelId}-sym`);
      const statusEl = document.getElementById(`${panelId}-status`);
      const runBtn = document.getElementById(`${panelId}-run`);
      const autoBtn = document.getElementById(`${panelId}-auto`);

      mt.addEventListener('change', () => {
        mt.querySelectorAll('label').forEach((l) => l.classList.toggle('on', !!l.querySelector('input:checked')));
      });

      const collect = () => {
        const mtChecked = mt.querySelector('input[name="fx-mt"]:checked');
        const mtVal = mtChecked ? mtChecked.value : 'forex';
        const mode = mtVal === 'scalping' ? 'scalping' : 'intraday';
        const marketType = mtVal === 'scalping' ? 'forex' : mtVal;
        return { symbol: symInput.value.trim(), marketType, mode };
      };

      const setStatus = (text) => { statusEl.textContent = text; };

      runBtn.addEventListener('click', async () => {
        runBtn.disabled = true;
        setStatus('Running analysis…');
        try {
          const r = await window.fxbotRunOnce(collect());
          setStatus(JSON.stringify(r && r.outcome ? { result: r.outcome.outcome, pair: r.outcome.pair } : r));
        } catch (e) {
          setStatus('Error: ' + (e && e.message));
        }
        runBtn.disabled = false;
      });

      autoBtn.addEventListener('click', async () => {
        try {
          const s = await window.fxbotState();
          if (s && s.looping) {
            const r = await window.fxbotStopLoop();
            autoBtn.textContent = '▶ Start Auto Capture';
            autoBtn.classList.remove('stop');
            setStatus('Auto capture stopped');
          } else {
            const r = await window.fxbotStartLoop(collect());
            autoBtn.textContent = '⏹ Stop Auto Capture';
            autoBtn.classList.add('stop');
            setStatus('Auto capture running');
          }
        } catch (e) {
          setStatus('Error: ' + (e && e.message));
        }
      });

      root.querySelector('.close').addEventListener('click', () => root.remove());

      const headerEl = () =>
        document.querySelector('div[data-name="header-symbol-search"]') || document.querySelector('[data-name="header-symbol-search"] button');
      const syncSymbol = () => {
        if (document.activeElement === symInput) return;
        const el = headerEl();
        const raw = el ? (el.innerText || '') : '';
        const lines = raw.split(/[\n·|]/).map((x) => x.trim()).filter(Boolean);
        if (lines[0]) symInput.value = lines[0];
      };
      syncSymbol();
      setInterval(syncSymbol, 4000);

      setInterval(async () => {
        try {
          const s = await window.fxbotState();
          if (!s) return;
          autoBtn.textContent = s.looping ? '⏹ Stop Auto Capture' : '▶ Start Auto Capture';
          autoBtn.classList.toggle('stop', !!s.looping);
          if (statusEl.textContent === 'Loading…' || statusEl.textContent === 'Auto capture running' || statusEl.textContent === 'Auto capture stopped') {
            setStatus(
              (s.busy ? '⏳ Busy\n' : '') +
                'Pair: ' + (s.pairName || s.symbol || '—') + '\n' +
                'Loop: ' + (s.looping ? 'ON (' + Math.round((s.intervalMs || 0) / 60000) + ' min)' : 'OFF') + '\n' +
                'Last run: ' + (s.lastRunAt ? new Date(s.lastRunAt).toLocaleTimeString() : 'never')
            );
          }
        } catch {}
      }, 5000);
    }, { panelId: PANEL_ID })
    .catch((e) => logger.warn({ error: e.message }, 'panel inject failed'));
}

function refreshPanel() {
  const page = getPage();
  if (!page || !handlers) return;
  page
    .evaluate((s) => {
      const el = document.getElementById('fxbot-panel-status');
      if (!el) return;
      if (!s) return;
      el.textContent =
        (s.busy ? '⏳ Busy\n' : '') +
        'Pair: ' + (s.pairName || s.symbol || '—') + '\n' +
        'Loop: ' + (s.looping ? 'ON' : 'OFF') + '\n' +
        'Last run: ' + (s.lastRunAt ? new Date(s.lastRunAt).toLocaleTimeString() : 'never');
      const auto = document.getElementById('fxbot-panel-auto');
      if (auto) {
        auto.textContent = s.looping ? '⏹ Stop Auto Capture' : '▶ Start Auto Capture';
        auto.classList.toggle('stop', !!s.looping);
      }
    }, handlers.getStatus())
    .catch(() => {});
}

export function attachPanel(h) {
  handlers = h;
  const page = getPage();
  if (!page) return;
  page.exposeFunction('fxbotRunOnce', async (args) => {
    try {
      return await handlers.onRunOnce(args || {});
    } finally {
      refreshPanel();
    }
  });
  page.exposeFunction('fxbotStartLoop', async (args) => {
    try {
      return await handlers.onStartLoop(args || {});
    } finally {
      refreshPanel();
    }
  });
  page.exposeFunction('fxbotStopLoop', async () => {
    try {
      return await handlers.onStopLoop();
    } finally {
      refreshPanel();
    }
  });
  page.exposeFunction('fxbotState', async () => handlers.getStatus());
  injectPanel(page);
  page.on('load', () => injectPanel(page));
  page.on('domcontentloaded', () => injectPanel(page));
  refreshPanel();
}