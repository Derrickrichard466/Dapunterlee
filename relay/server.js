import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { RelayStore, StoreError, normalizeEmail } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DASHBOARD_DIR = path.join(ROOT, 'dashboard');
const COOKIE_NAME = 'dap_session';

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      out[key] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function sessionCookie(token, maxAgeMs, secure) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function bearerToken(header) {
  const match = String(header || '').match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function createLimiter() {
  const buckets = new Map();
  return function allow(key, limit, windowMs) {
    const now = Date.now();
    const timestamps = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (timestamps.length >= limit) {
      buckets.set(key, timestamps);
      return false;
    }
    timestamps.push(now);
    buckets.set(key, timestamps);
    if (buckets.size > 5000) {
      for (const [k, list] of buckets) {
        if (!list.some((t) => now - t < windowMs)) buckets.delete(k);
      }
    }
    return true;
  };
}

function jsonError(res, status, error, code) {
  return res.status(status).json({ error, ...(code ? { code } : {}) });
}

export function createRelayApp({ store, hub, dashboardDir = DASHBOARD_DIR, publicUrl = '' }) {
  const app = express();
  const allow = createLimiter();
  const secureCookies = () => publicUrl.startsWith('https://');
  app.disable('x-powered-by');
  if (process.env.RELAY_TRUST_PROXY === '1') app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (!origin) return next();
    try {
      const parsed = new URL(origin);
      if (parsed.host === req.headers.host) return next();
    } catch {}
    return jsonError(res, 403, 'Cross-origin request blocked', 'BAD_ORIGIN');
  });

  function authContext(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME] || '';
    const user = store.getUserBySessionToken(token);
    return { token, user };
  }

  function requireAuth(req, res, next) {
    const { token, user } = authContext(req);
    if (!user) return jsonError(res, 401, 'Authentication required', 'UNAUTHENTICATED');
    req.user = user;
    req.sessionToken = token;
    next();
  }

  function devicesFor(userId) {
    return store.listDevices(userId).map((device) => ({
      ...device,
      online: hub.agents.has(device.id),
    }));
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'dapunterlee-relay', time: new Date().toISOString() });
  });

  app.post('/api/auth/register', (req, res) => {
    if (!allow(`register:${req.ip}`, 10, 10 * 60 * 1000)) {
      return jsonError(res, 429, 'Too many registration attempts. Try again later.', 'RATE_LIMITED');
    }
    const { email, password } = req.body || {};
    const user = store.registerUser(email, password);
    const session = store.createSession(user.id);
    res.setHeader('Set-Cookie', sessionCookie(session.token, session.maxAgeMs, secureCookies() || req.secure));
    res.status(201).json({ ok: true, user, devices: [] });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = normalizeEmail(req.body?.email);
    if (!allow(`login:${req.ip}:${email}`, 10, 10 * 60 * 1000)) {
      return jsonError(res, 429, 'Too many login attempts. Try again later.', 'RATE_LIMITED');
    }
    const user = store.authenticate(email, req.body?.password);
    if (!user) return jsonError(res, 401, 'Invalid email or password', 'INVALID_CREDENTIALS');
    const session = store.createSession(user.id);
    res.setHeader('Set-Cookie', sessionCookie(session.token, session.maxAgeMs, secureCookies() || req.secure));
    res.json({ ok: true, user, devices: devicesFor(user.id) });
  });

  app.post('/api/auth/logout', (req, res) => {
    const { token } = authContext(req);
    if (token) store.deleteSession(token);
    res.setHeader('Set-Cookie', sessionCookie('', 0, secureCookies() || req.secure));
    res.json({ ok: true });
  });

  app.get('/api/auth/session', (req, res) => {
    const { user } = authContext(req);
    res.json({ ok: true, user: user || null, devices: user ? devicesFor(user.id) : [] });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ ok: true, user: req.user, devices: devicesFor(req.user.id) });
  });

  app.post('/api/pairing-codes', requireAuth, (req, res) => {
    if (!allow(`paircode:${req.user.id}`, 20, 10 * 60 * 1000)) {
      return jsonError(res, 429, 'Too many pairing codes requested. Try again later.', 'RATE_LIMITED');
    }
    const pair = store.createPairingCode(req.user.id);
    res.json({ ok: true, ...pair });
  });

  app.get('/api/devices', requireAuth, (req, res) => {
    res.json({ ok: true, devices: devicesFor(req.user.id) });
  });

  app.delete('/api/devices/:deviceId', requireAuth, (req, res) => {
    const device = store.getDeviceForUser(req.user.id, req.params.deviceId);
    if (!device) return jsonError(res, 404, 'Device not found', 'NOT_FOUND');
    const ws = hub.agents.get(device.id);
    if (ws) {
      try {
        ws.close(4001, 'Device removed');
      } catch {}
    }
    hub.agents.delete(device.id);
    store.removeDevice(req.user.id, device.id);
    for (const client of hub.clients) {
      if (client.userId === req.user.id && client.deviceId === device.id) {
        try {
          client.close(4004, 'Device removed');
        } catch {}
      }
    }
    res.json({ ok: true });
  });

  app.post('/api/agents/pair', (req, res) => {
    if (!allow(`agentpair:${req.ip}`, 20, 10 * 60 * 1000)) {
      return jsonError(res, 429, 'Too many pairing attempts. Try again later.', 'RATE_LIMITED');
    }
    const { code, name, platform, version } = req.body || {};
    const { device, token } = store.redeemPairingCode(code, { name, platform, version });
    res.json({ ok: true, deviceId: device.id, device: { id: device.id, name: device.name }, token, relayUrl: publicUrl || '' });
  });

  app.use('/api/proxy/:deviceId', requireAuth, async (req, res) => {
    const device = store.getDeviceForUser(req.user.id, req.params.deviceId);
    if (!device) return jsonError(res, 404, 'Device not found', 'NOT_FOUND');
    if (!req.url.startsWith('/api/')) return jsonError(res, 400, 'Only device API routes can be proxied', 'BAD_PATH');
    const agentWs = hub.agents.get(device.id);
    if (!agentWs || agentWs.readyState !== 1) {
      return jsonError(res, 503, 'Laptop is offline. Start the desktop app and check its internet connection.', 'DEVICE_OFFLINE');
    }
    try {
      const response = await hub.requestAgent(device.id, {
        method: req.method,
        path: req.url,
        headers: { 'content-type': req.headers['content-type'] || 'application/json' },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body ?? {},
      });
      if (response.contentType) res.type(response.contentType);
      res.status(response.status || 200).send(response.body ?? '');
    } catch (err) {
      if (err.code === 'DEVICE_OFFLINE' || err.code === 'DEVICE_TIMEOUT') {
        return jsonError(res, 503, err.message, err.code);
      }
      return jsonError(res, 502, err.message || 'Device request failed', 'BAD_GATEWAY');
    }
  });

  app.use('/api', (_req, res) => {
    jsonError(res, 404, 'Not found', 'NOT_FOUND');
  });

  app.get('/relay-config.js', (_req, res) => {
    res.type('application/javascript');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`window.__DAP_RELAY__ = true; window.__DAP_RELAY_PUBLIC_URL__ = ${JSON.stringify(publicUrl || '')};`);
  });

  app.use(express.static(dashboardDir, {
    index: 'index.html',
    setHeaders(res, filePath) {
      if (/(index\.html|sw\.js|manifest\.webmanifest)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));

  app.use((err, req, res, _next) => {
    if (err instanceof StoreError) return jsonError(res, err.status, err.message, err.code);
    if (err && err.type === 'entity.parse.failed') return jsonError(res, 400, 'Invalid JSON body', 'INVALID_JSON');
    if (err && err.type === 'entity.too.large') return jsonError(res, 413, 'Request body is too large', 'TOO_LARGE');
    if (err && err.status && err.status < 500) return jsonError(res, err.status, err.message || 'Bad request');
    console.error(JSON.stringify({ level: 'error', msg: 'relay request failed', path: req.originalUrl, error: err?.stack || String(err) }));
    if (req.originalUrl.startsWith('/api/')) return jsonError(res, 500, 'Internal server error', 'INTERNAL_ERROR');
    res.status(500).send('Internal server error');
  });

  return app;
}

export async function startRelay(options = {}) {
  const port = options.port ?? Number(process.env.RELAY_PORT || 3220);
  const host = options.host ?? (process.env.RELAY_HOST || '127.0.0.1');
  const dataDir = options.dataDir || process.env.RELAY_DATA_DIR || path.join(__dirname, 'data');
  const publicUrl = String(options.publicUrl ?? process.env.RELAY_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const dashboardDir = options.dashboardDir || DASHBOARD_DIR;
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new RelayStore(path.join(dataDir, 'relay.db.json'));
  const hub = {
    agents: new Map(),
    clients: new Set(),
    pending: new Map(),
    seq: 0,
    requestAgent(deviceId, payload, timeoutMs = 300000) {
      const ws = this.agents.get(deviceId);
      if (!ws || ws.readyState !== 1) {
        const err = new Error('Device offline');
        err.code = 'DEVICE_OFFLINE';
        return Promise.reject(err);
      }
      const id = ++this.seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          const err = new Error('Device request timed out');
          err.code = 'DEVICE_TIMEOUT';
          reject(err);
        }, timeoutMs);
        this.pending.set(id, { deviceId, resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ type: 'request', id, ...payload }), (err) => {
            if (!err) return;
            clearTimeout(timer);
            this.pending.delete(id);
            const sendErr = new Error(err.message || 'Failed to reach device');
            sendErr.code = 'BAD_GATEWAY';
            reject(sendErr);
          });
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    },
  };

  const app = createRelayApp({ store, hub, dashboardDir, publicUrl });
  const server = http.createServer(app);

  const wssAgent = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const wssClient = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  function broadcastToClients(deviceId, userId, message) {
    const payload = JSON.stringify({ ...message, timestamp: new Date().toISOString() });
    for (const client of wssClient.clients) {
      if (client.readyState !== 1 || client.deviceId !== deviceId || client.userId !== userId) continue;
      try {
        client.send(payload);
      } catch {}
    }
  }

  function rejectUpgrade(socket, statusCode, statusText) {
    try {
      socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {}
    socket.destroy();
  }

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://relay.local');
    } catch {
      return rejectUpgrade(socket, 400, 'Bad Request');
    }
    if (url.pathname === '/ws/agent') {
      const token = bearerToken(req.headers.authorization);
      const device = store.findDeviceByToken(token);
      if (!device) return rejectUpgrade(socket, 401, 'Unauthorized');
      wssAgent.handleUpgrade(req, socket, head, (ws) => {
        ws.deviceId = device.id;
        ws.userId = device.userId;
        ws.isAlive = true;
        wssAgent.emit('connection', ws, req, device);
      });
      return;
    }
    if (url.pathname === '/ws/client') {
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) return rejectUpgrade(socket, 403, 'Forbidden');
        } catch {
          return rejectUpgrade(socket, 403, 'Forbidden');
        }
      }
      const cookies = parseCookies(req.headers.cookie);
      const user = store.getUserBySessionToken(cookies[COOKIE_NAME]);
      if (!user) return rejectUpgrade(socket, 401, 'Unauthorized');
      const deviceId = url.searchParams.get('deviceId') || '';
      const device = store.getDeviceForUser(user.id, deviceId);
      if (!device) return rejectUpgrade(socket, 404, 'Not Found');
      wssClient.handleUpgrade(req, socket, head, (ws) => {
        ws.deviceId = device.id;
        ws.userId = user.id;
        ws.isAlive = true;
        wssClient.emit('connection', ws, req, device);
      });
      return;
    }
    rejectUpgrade(socket, 404, 'Not Found');
  });

  wssAgent.on('connection', (ws, _req, device) => {
    const previous = hub.agents.get(device.id);
    if (previous && previous !== ws) {
      try {
        previous.close(4000, 'Replaced by a new connection');
      } catch {}
    }
    hub.agents.set(device.id, ws);
    store.touchDevice(device.id);
    broadcastToClients(device.id, ws.userId, { event: 'device.status', data: { deviceId: device.id, online: true } });
    try {
      ws.send(JSON.stringify({ type: 'hello', deviceId: device.id, serverTime: new Date().toISOString() }));
    } catch {}

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'response') {
        const pending = hub.pending.get(msg.id);
        if (!pending || pending.deviceId !== ws.deviceId) return;
        hub.pending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve({
          status: Number(msg.status) || 200,
          contentType: msg.contentType || 'application/json',
          body: msg.body ?? '',
        });
        return;
      }
      if (msg.type === 'event' && typeof msg.event === 'string') {
        broadcastToClients(ws.deviceId, ws.userId, { event: msg.event, data: msg.data ?? {} });
      }
    });

    ws.on('close', () => {
      if (hub.agents.get(device.id) !== ws) return;
      hub.agents.delete(device.id);
      store.touchDevice(device.id);
      for (const [id, pending] of hub.pending) {
        if (pending.deviceId !== device.id) continue;
        hub.pending.delete(id);
        clearTimeout(pending.timer);
        const err = new Error('Laptop disconnected');
        err.code = 'DEVICE_OFFLINE';
        pending.reject(err);
      }
      broadcastToClients(device.id, ws.userId, { event: 'device.status', data: { deviceId: device.id, online: false } });
    });

    ws.on('error', () => {});
  });

  wssClient.on('connection', (ws) => {
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', () => {});
    ws.on('error', () => {});
    try {
      ws.send(JSON.stringify({ event: 'connected', data: { deviceId: ws.deviceId }, timestamp: new Date().toISOString() }));
      ws.send(JSON.stringify({
        event: 'device.status',
        data: { deviceId: ws.deviceId, online: hub.agents.has(ws.deviceId) },
        timestamp: new Date().toISOString(),
      }));
    } catch {}
  });

  const heartbeat = setInterval(() => {
    for (const ws of [...wssAgent.clients, ...wssClient.clients]) {
      if (ws.isAlive === false) {
        try {
          ws.terminate();
        } catch {}
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, 30000);
  heartbeat.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const actualPort = server.address().port;
  const relay = {
    server,
    store,
    hub,
    port: actualPort,
    host,
    publicUrl,
    async stop() {
      clearInterval(heartbeat);
      for (const [, pending] of hub.pending) {
        clearTimeout(pending.timer);
        const err = new Error('Relay shutting down');
        err.code = 'DEVICE_OFFLINE';
        pending.reject(err);
      }
      hub.pending.clear();
      for (const ws of [...wssAgent.clients, ...wssClient.clients]) {
        try {
          ws.close(1001, 'Relay shutting down');
        } catch {}
      }
      for (const serverWss of [wssAgent, wssClient]) {
        try {
          serverWss.close();
        } catch {}
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
  console.log(JSON.stringify({ level: 'info', msg: 'relay listening', host, port: actualPort, publicUrl: publicUrl || null }));
  return relay;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let instance = null;
  const shutdown = async () => {
    try {
      await instance?.stop();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  startRelay()
    .then((relay) => {
      instance = relay;
    })
    .catch((err) => {
      console.error(JSON.stringify({ level: 'fatal', msg: 'relay failed to start', error: err?.stack || String(err) }));
      process.exit(1);
    });
}
