import fs from 'fs';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

const RELAY_FILE = path.join(config.dataRoot, 'relay.json');
const APP_VERSION = '0.3.0';

let dashboardPort = Number(process.env.DASHBOARD_PORT || 3199);
let info = loadInfo();
let agentWs = null;
let localWs = null;
let retryTimer = null;
let localRetryTimer = null;
let stopped = true;
let attempts = 0;
let connectedAt = null;
let lastError = null;

function normalizeRelayUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new Error('Enter a valid relay URL, for example https://relay.example.com');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.host) {
    throw new Error('Relay URL must start with http:// or https://');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

function loadInfo() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RELAY_FILE, 'utf8'));
    return {
      url: typeof parsed.url === 'string' ? parsed.url.replace(/\/+$/, '') : '',
      deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
      token: typeof parsed.token === 'string' ? parsed.token : '',
      name: typeof parsed.name === 'string' ? parsed.name : '',
      enabled: parsed.enabled !== false,
    };
  } catch {
    return { url: '', deviceId: '', token: '', name: '', enabled: false };
  }
}

function saveInfo() {
  fs.mkdirSync(path.dirname(RELAY_FILE), { recursive: true });
  fs.writeFileSync(RELAY_FILE, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function isPaired() {
  return !!(info.url && info.token && info.deviceId);
}

export function getRelayStatus() {
  return {
    ok: true,
    paired: isPaired(),
    enabled: info.enabled !== false,
    connected: !!agentWs && agentWs.readyState === WebSocket.OPEN,
    url: info.url || '',
    deviceId: info.deviceId || '',
    name: info.name || '',
    connectedAt,
    lastError,
    attempts,
  };
}

function clearRetry() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function closeLocalEvents() {
  if (localRetryTimer) {
    clearTimeout(localRetryTimer);
    localRetryTimer = null;
  }
  const ws = localWs;
  localWs = null;
  if (ws) {
    ws.removeAllListeners();
    try {
      ws.close();
    } catch {}
  }
}

function connectLocalEvents() {
  if (stopped || !getRelayStatus().connected || (localWs && localWs.readyState <= WebSocket.OPEN)) return;
  const ws = new WebSocket(`ws://127.0.0.1:${dashboardPort}/ws`);
  localWs = ws;
  ws.on('message', (raw) => {
    if (!agentWs || agentWs.readyState !== WebSocket.OPEN) return;
    try {
      const msg = JSON.parse(raw.toString('utf8'));
      if (!msg || typeof msg.event !== 'string') return;
      agentWs.send(JSON.stringify({ type: 'event', event: msg.event, data: msg.data ?? {} }));
    } catch {}
  });
  ws.on('close', () => {
    if (localWs !== ws) return;
    localWs = null;
    if (!stopped && getRelayStatus().connected) {
      localRetryTimer = setTimeout(connectLocalEvents, 2000);
      localRetryTimer.unref?.();
    }
  });
  ws.on('error', () => {});
}

function sendResponse(ws, id, status, body, contentType) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  if (text.length > 7_500_000) {
    try {
      ws.send(JSON.stringify({
        type: 'response',
        id,
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Response is too large for the relay' }),
      }));
    } catch {}
    return;
  }
  try {
    ws.send(JSON.stringify({ type: 'response', id, status, contentType, body: text }));
  } catch {}
}

async function handleRequest(ws, msg) {
  const id = msg.id;
  const method = String(msg.method || 'GET').toUpperCase();
  const target = String(msg.path || '');
  if (!id || !target.startsWith('/api/') || target.includes('..') || target.length > 3000) {
    return sendResponse(ws, id, 400, JSON.stringify({ error: 'Invalid device API path' }), 'application/json');
  }
  if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'].includes(method)) {
    return sendResponse(ws, id, 405, JSON.stringify({ error: 'Method not allowed' }), 'application/json');
  }
  const headers = {};
  const contentType = msg.headers?.['content-type'];
  if (contentType) headers['content-type'] = String(contentType);
  const init = { method, headers, signal: AbortSignal.timeout(300000) };
  if (!['GET', 'HEAD'].includes(method) && msg.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(msg.body);
  }
  try {
    const response = await fetch(`http://127.0.0.1:${dashboardPort}${target}`, init);
    const text = await response.text();
    sendResponse(ws, id, response.status, text, response.headers.get('content-type') || 'application/json');
  } catch (err) {
    const message = err?.name === 'TimeoutError' ? 'Laptop request timed out' : (err?.message || 'Laptop request failed');
    sendResponse(ws, id, 502, JSON.stringify({ error: message }), 'application/json');
  }
}

function scheduleReconnect(reason) {
  if (stopped || retryTimer || !isPaired() || info.enabled === false) return;
  lastError = reason || lastError || 'Relay connection closed';
  const delay = Math.min(30000, 1000 * 2 ** Math.min(attempts, 5));
  attempts += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connectAgent();
  }, delay);
  retryTimer.unref?.();
}

function connectAgent() {
  if (stopped || agentWs || !isPaired() || info.enabled === false) return;
  const wsUrl = `${info.url.replace(/^http/, 'ws')}/ws/agent`;
  let ws;
  try {
    ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${info.token}` },
      handshakeTimeout: 20000,
      maxPayload: 8 * 1024 * 1024,
    });
  } catch (err) {
    scheduleReconnect(err.message);
    return;
  }
  agentWs = ws;
  let noRetry = false;
  ws.on('open', () => {
    if (ws !== agentWs) return;
    attempts = 0;
    connectedAt = new Date().toISOString();
    lastError = null;
    logger.info({ url: info.url, deviceId: info.deviceId }, 'relay agent connected');
    connectLocalEvents();
    try {
      ws.send(JSON.stringify({ type: 'hello', name: info.name || os.hostname(), platform: process.platform, version: APP_VERSION }));
    } catch {}
  });
  ws.on('unexpected-response', (_req, res) => {
    noRetry = res.statusCode >= 400 && res.statusCode < 500;
    lastError = res.statusCode === 401
      ? 'Relay rejected this laptop pairing. Pair it again.'
      : `Relay rejected the connection (${res.statusCode})`;
    try {
      res.resume();
    } catch {}
    try {
      ws.terminate();
    } catch {}
  });
  ws.on('message', (raw) => {
    if (ws !== agentWs) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (msg?.type === 'request') handleRequest(ws, msg);
  });
  ws.on('close', (code) => {
    if (ws !== agentWs) return;
    agentWs = null;
    connectedAt = null;
    closeLocalEvents();
    if (stopped) return;
    if (noRetry) {
      logger.warn({ reason: lastError }, 'relay agent stopped after pairing rejection');
      return;
    }
    scheduleReconnect(code ? `Relay connection closed (${code})` : 'Relay connection closed');
  });
  ws.on('error', (err) => {
    if (ws !== agentWs) return;
    lastError = err?.message || 'Relay connection error';
  });
}

function disconnectAgent() {
  stopped = true;
  clearRetry();
  const ws = agentWs;
  agentWs = null;
  connectedAt = null;
  if (ws) {
    ws.removeAllListeners();
    ws.on('error', () => {});
    try {
      ws.close(1000, 'Agent stopped');
    } catch {}
  }
  closeLocalEvents();
}

export function startRelayAgent(options = {}) {
  if (options.port) dashboardPort = Number(options.port);
  info = loadInfo();
  stopped = false;
  if (isPaired() && info.enabled !== false) {
    connectAgent();
  } else {
    lastError = null;
  }
  return getRelayStatus();
}

export function stopRelayAgent() {
  stopped = true;
  clearRetry();
  const ws = agentWs;
  agentWs = null;
  connectedAt = null;
  if (ws) {
    ws.removeAllListeners();
    ws.on('error', () => {});
    try {
      ws.close(1000, 'Agent stopped');
    } catch {}
  }
  closeLocalEvents();
  return getRelayStatus();
}

export async function pairRelay(payload = {}) {
  const url = normalizeRelayUrl(payload.url);
  const code = String(payload.code || '').trim();
  if (code.replace(/[^A-Za-z0-9]/g, '').length < 6) throw new Error('Enter the pairing code shown in the mobile app');
  const name = String(payload.name || '').trim().slice(0, 80) || os.hostname() || 'My Laptop';
  let res;
  try {
    res = await fetch(`${url}/api/agents/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name, platform: process.platform, version: APP_VERSION }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new Error(`Could not reach relay: ${err.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token || !data.deviceId) {
    throw new Error(data.error || `Pairing failed (${res.status})`);
  }
  disconnectAgent();
  info = { url, deviceId: data.deviceId, token: data.token, name, enabled: true };
  saveInfo();
  stopped = false;
  attempts = 0;
  lastError = null;
  connectAgent();
  return getRelayStatus();
}

export function unpairRelay() {
  disconnectAgent();
  info = { url: info.url, deviceId: '', token: '', name: info.name || '', enabled: false };
  saveInfo();
  lastError = null;
  attempts = 0;
  return getRelayStatus();
}

export function reconnectRelay() {
  if (!isPaired()) throw new Error('This laptop is not paired with a relay');
  disconnectAgent();
  stopped = false;
  attempts = 0;
  lastError = null;
  connectAgent();
  return getRelayStatus();
}

export function getRelayFile() {
  return RELAY_FILE;
}
