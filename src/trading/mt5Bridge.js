import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

let child = null;
let token = '';
let port = 0;
let starting = null;
let lastError = null;
let lastExit = null;

function bridgePort() {
  return Number(config.autoTrade?.bridgePort || process.env.MT5_BRIDGE_PORT || 3310);
}

function pythonBinary() {
  return process.env.PYTHON_BIN || 'python';
}

function bridgeScript() {
  return path.join(config.root, 'src', 'trading', 'mt5_bridge.py');
}

function logFile() {
  return path.join(config.dirs.logs, 'mt5_bridge.log');
}

function baseUrl() {
  return `http://127.0.0.1:${port}`;
}

async function request(method, urlPath, body, options = {}) {
  if (!child || child.exitCode !== null) {
    const err = new Error(lastExit || 'MT5 bridge is not running');
    err.code = 'BRIDGE_STOPPED';
    throw err;
  }
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 20000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl()}${urlPath}`, {
      method,
      headers: {
        'X-Bridge-Token': token,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `MT5 bridge request failed (${res.status})`);
      err.status = res.status;
      err.code = data.code || 'BRIDGE_ERROR';
      err.data = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error(`MT5 bridge timeout after ${timeoutMs}ms`);
      timeoutErr.code = 'BRIDGE_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForBridge(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (!child || child.exitCode !== null) {
      throw new Error(lastError || lastExit || 'MT5 bridge exited during startup');
    }
    try {
      last = await request('GET', '/health', undefined, { timeoutMs: 3000 });
      if (last && (last.ok === true || last.ok === false)) return last;
    } catch (err) {
      last = err;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw new Error(`MT5 bridge did not start within ${timeoutMs}ms${last ? `: ${last.message}` : ''}`);
}

export function isRunning() {
  return !!(child && child.exitCode === null);
}

export async function start() {
  if (starting) return starting;
  if (isRunning() && port === bridgePort()) {
    return ensureStartedStatus();
  }
  if (isRunning() && port !== bridgePort()) {
    stop();
  }
  starting = (async () => {
    lastError = null;
    lastExit = null;
    port = bridgePort();
    token = crypto.randomBytes(24).toString('hex');
    const args = [
      bridgeScript(),
      '--port',
      String(port),
      '--token',
      token,
      '--parent-pid',
      String(process.pid),
      '--log-file',
      logFile(),
    ];
    logger.info({ port, python: pythonBinary() }, 'starting MT5 bridge');
    const proc = spawn(pythonBinary(), args, {
      cwd: config.root,
      windowsHide: true,
      stdio: 'ignore',
    });
    child = proc;
    proc.on('error', (err) => {
      lastError = `failed to start python: ${err.message}`;
      logger.error({ error: err.message }, 'MT5 bridge spawn error');
    });
    proc.on('exit', (code, signal) => {
      lastExit = `MT5 bridge exited (code ${code}, signal ${signal || 'none'})`;
      if (child === proc) {
        child = null;
        starting = null;
      }
      logger.warn({ code, signal }, 'MT5 bridge exited');
    });
    const health = await waitForBridge(20000);
    logger.info({ ok: health.ok, code: health.code, error: health.error || null }, 'MT5 bridge ready');
    return health;
  })();
  try {
    return await starting;
  } catch (err) {
    stop();
    lastError = err.message;
    throw err;
  } finally {
    starting = null;
  }
}

async function ensureStartedStatus() {
  try {
    return await request('GET', '/health', undefined, { timeoutMs: 5000 });
  } catch (err) {
    if (err.code === 'BRIDGE_STOPPED') throw err;
    return { ok: false, code: err.code || 'MT5_HEALTH_FAILED', error: err.message };
  }
}

export async function health() {
  if (!isRunning()) {
    return {
      ok: false,
      code: 'BRIDGE_STOPPED',
      error: lastError || lastExit || 'MT5 bridge is not running',
      reachable: false,
    };
  }
  try {
    const data = await ensureStartedStatus();
    return { ...data, reachable: true };
  } catch (err) {
    return { ok: false, code: err.code || 'MT5_HEALTH_FAILED', error: err.message, reachable: isRunning() };
  }
}

export function stop() {
  if (child) {
    const proc = child;
    child = null;
    starting = null;
    try {
      proc.kill();
    } catch {}
  }
}

export async function account() {
  return request('GET', '/account');
}

export async function login({ login, password, server }) {
  return request('POST', '/login', { login, password, server }, { timeoutMs: 80000 });
}

export async function symbols(query = '') {
  const q = query ? `?query=${encodeURIComponent(query)}` : '';
  const data = await request('GET', `/symbols${q}`);
  return data.symbols || [];
}

export async function resolve(query) {
  const data = await request('POST', '/resolve', { query }, { timeoutMs: 30000 });
  return data;
}

export async function symbol(name) {
  const data = await request('GET', `/symbol?name=${encodeURIComponent(name)}`, undefined, { timeoutMs: 30000 });
  return data.symbol;
}

export async function positions(magic = 0) {
  const q = magic ? `?magic=${encodeURIComponent(magic)}` : '';
  const data = await request('GET', `/positions${q}`);
  return data.positions || [];
}

export async function daily(magic = 0) {
  const q = magic ? `?magic=${encodeURIComponent(magic)}` : '';
  return request('GET', `/daily${q}`);
}

export async function journal(days = 3650) {
  const q = days ? `?days=${encodeURIComponent(days)}` : '';
  return request('GET', `/journal${q}`, undefined, { timeoutMs: 30000 });
}

export async function calcMargin(payload) {
  return request('POST', '/calc', payload);
}

export async function order(payload) {
  return request('POST', '/order', payload, { timeoutMs: 30000 });
}

export async function closePosition(ticket, volume) {
  return request('POST', '/close', { ticket, volume });
}

export async function closeAll(magic = 0) {
  return request('POST', '/close-all', { magic }, { timeoutMs: 60000 });
}

export async function modifyPosition(ticket, sl, tp) {
  return request('POST', '/modify', { ticket, sl, tp });
}

process.on('exit', () => {
  stop();
});
