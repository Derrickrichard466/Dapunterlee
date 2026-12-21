import path from 'path';
import express from 'express';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { getSignals, getStats, updateSignal, deleteSignal, flush } from '../database/store.js';
import { getSettings, saveSettings } from '../config/settings.js';
import { attach, broadcast, stop as stopWs } from './websocket.js';

let httpServer = null;

function controller() {
  return import('../control/controller.js');
}

function createApp({ staticDir }) {
  const app = express();
  app.use(express.json());

  app.get('/api/status', async (_req, res) => {
    try {
      const c = await controller();
      const s = c.getState();
      res.json({
        ...s,
        stats: getStats(),
        database: {
          file: path.join(config.dataRoot, 'signals.db.json'),
          url: '/api/signals',
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/signals', (req, res) => {
    const signals = getSignals(req.query);
    res.json({ signals, count: signals.length, total: getStats().total });
  });

  app.get('/api/signals/:id', (req, res) => {
    const s = getSignals({ limit: 500 }).find((x) => x.id === req.params.id || x.id.startsWith(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(s);
  });

  app.post('/api/signals/:id/place-trade', async (req, res) => {
    try {
      const signal = getSignals({ limit: 500 }).find((x) => x.id === req.params.id || String(x.id || '').startsWith(req.params.id));
      if (!signal) return res.status(404).json({ ok: false, code: 'SIGNAL_NOT_FOUND', error: 'Signal not found' });
      const autoTrader = await import('../trading/autoTrader.js');
      const result = await autoTrader.placeTrade(signal.id, {
        pairName: signal.pair,
        marketType: req.body?.marketType || null,
      });
      if (result?.at || result?.status) {
        broadcast('signal.updated', { id: signal.id });
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, code: 'PLACE_TRADE_FAILED', error: err.message });
    }
  });

  app.put('/api/signals/:id', (req, res) => {
    const ok = updateSignal(req.params.id, req.body || {});
    if (!ok) return res.status(404).json({ error: 'Not found' });
    broadcast('signal.updated', { id: req.params.id, ...(req.body || {}) });
    res.json({ ok: true });
  });

  app.delete('/api/signals/:id', (req, res) => {
    const ok = deleteSignal(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Not found' });
    broadcast('signal.deleted', { id: req.params.id });
    res.json({ ok: true });
  });

  app.get('/api/stats', (_req, res) => {
    res.json(getStats());
  });

  app.get('/api/markets', async (_req, res) => {
    try {
      const c = await controller();
      res.json(c.getMarkets());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/history', async (_req, res) => {
    try {
      const c = await controller();
      res.json(c.getHistory());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/logs', async (_req, res) => {
    try {
      const c = await controller();
      res.json(c.getLogs());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/screens', async (_req, res) => {
    try {
      const c = await controller();
      res.json(c.listScreens());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/operator/browser/start', async (_req, res) => {
    try {
      const c = await controller();
      res.json(await c.startBrowser());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/operator/browser/stop', async (_req, res) => {
    try {
      const c = await controller();
      res.json(await c.stopBrowser());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/operator/capture', async (_req, res) => {
    try {
      const c = await controller();
      res.json(await c.capture(false));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/operator/analyze', async (_req, res) => {
    try {
      const c = await controller();
      res.json(await c.analyze());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/operator/pair', async (req, res) => {
    try {
      const c = await controller();
      res.json(await c.setPair(req.body?.pair, req.body?.marketType, req.body?.mode));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/operator/session', async (req, res) => {
    try {
      const c = await controller();
      res.json(await c.startSession(req.body?.pair, req.body?.marketType, req.body?.mode));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/operator/telegram', async (req, res) => {
    try {
      const c = await controller();
      res.json(await c.toggleTelegram(req.body?.on));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/settings', (_req, res) => {
    res.json(getSettings());
  });

  app.put('/api/settings', async (req, res) => {
    try {
      const settings = saveSettings(req.body || {});
      try {
        const telegram = await import('../telegram/telegram.js');
        telegram.refreshBotCredentials();
      } catch {}
      res.json({ ok: true, settings });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/autotrade/status', async (_req, res) => {
    try {
      const autoTrader = await import('../trading/autoTrader.js');
      res.json(await autoTrader.getStatus());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/autotrade/journal', async (req, res) => {
    try {
      const journal = await import('../trading/tradeJournal.js');
      const refresh = String(req.query.refresh ?? '1') !== '0';
      res.json(await journal.getJournal({ refresh }));
    } catch (err) {
      res.status(500).json({ ok: false, code: 'JOURNAL_FAILED', error: err.message });
    }
  });

  app.post('/api/autotrade/lot-size', async (req, res) => {
    try {
      const autoTrader = await import('../trading/autoTrader.js');
      res.json(await autoTrader.calculateLotSize(req.body || {}));
    } catch (err) {
      res.json({ ok: false, code: 'LOT_SIZE_FAILED', error: err.message });
    }
  });

  app.put('/api/autotrade/settings', async (req, res) => {
    try {
      const body = req.body || {};
      const settings = saveSettings({ autoTrade: body.autoTrade || body });
      let connected = null;
      if (settings.autoTrade.enabled) {
        const autoTrader = await import('../trading/autoTrader.js');
        connected = await autoTrader.connect();
      }
      res.json({ ok: true, settings, connected });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/autotrade/connect', async (_req, res) => {
    try {
      const autoTrader = await import('../trading/autoTrader.js');
      res.json(await autoTrader.connect());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/autotrade/mt5-login', async (req, res) => {
    try {
      const autoTrader = await import('../trading/autoTrader.js');
      res.json(await autoTrader.loginMt5(req.body || {}));
    } catch (err) {
      res.json({ ok: false, code: 'MT5_LOGIN_FAILED', error: err.message });
    }
  });

  app.post('/api/autotrade/close', async (req, res) => {
    try {
      const autoTrader = await import('../trading/autoTrader.js');
      res.json(await autoTrader.closePosition(req.body?.ticket, req.body?.volume));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/autotrade/close-all', async (_req, res) => {
    try {
      const autoTrader = await import('../trading/autoTrader.js');
      res.json(await autoTrader.closeAllAuto());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/relay/status', async (_req, res) => {
    try {
      const relay = await import('../relay/agentClient.js');
      res.json(relay.getRelayStatus());
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/relay/pair', async (req, res) => {
    try {
      const relay = await import('../relay/agentClient.js');
      const status = await relay.pairRelay({
        url: req.body?.url,
        code: req.body?.code,
        name: req.body?.name,
      });
      res.json({ ok: true, relay: status });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/relay/unpair', async (_req, res) => {
    try {
      const relay = await import('../relay/agentClient.js');
      res.json({ ok: true, relay: relay.unpairRelay() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/relay/reconnect', async (_req, res) => {
    try {
      const relay = await import('../relay/agentClient.js');
      res.json({ ok: true, relay: relay.reconnectRelay() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/relay-config.js', (_req, res) => {
    res.type('application/javascript');
    res.setHeader('Cache-Control', 'no-store');
    res.send('window.__DAP_RELAY__ = false; window.__DAP_RELAY_PUBLIC_URL__ = "";');
  });

  if (staticDir) {
    app.use(express.static(staticDir, {
      setHeaders(res, filePath) {
        if (/(index\.html|sw\.js|manifest\.webmanifest)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }));
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  return app;
}

export async function start({ port = Number(process.env.DASHBOARD_PORT || 3199), staticDir = null } = {}) {
  if (httpServer) return httpServer;
  const app = createApp({ staticDir });
  return new Promise((resolve, reject) => {
    httpServer = app.listen(port, '127.0.0.1', () => {
      attach(httpServer);
      logger.info(`dashboard server on http://127.0.0.1:${port}`);
      resolve(httpServer);
    });
    httpServer.on('error', (err) => {
      reject(err);
    });
  });
}

export async function stop() {
  if (!httpServer) return;
  stopWs();
  flush();
  await new Promise((resolve) => httpServer.close(resolve));
  httpServer = null;
}