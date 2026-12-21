import path from 'path';
import { fileURLToPath } from 'url';
import { start as startDashboard, stop as stopDashboard } from '../dashboard/server.js';
import { broadcast } from '../dashboard/websocket.js';
import { subscribe } from '../control/controller.js';
import { subscribe as subscribeAutoTrade, startAutoRetry, stopAutoRetry } from '../trading/autoTrader.js';
import { stop as stopBridge } from '../trading/mt5Bridge.js';
import { startRelayAgent, stopRelayAgent } from '../relay/agentClient.js';
import { logger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const port = Number(process.env.DASHBOARD_PORT || 3199);

let shuttingDown = false;

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, 'shutting down dashboard server');
  try {
    stopAutoRetry();
  } catch {}
  try {
    stopRelayAgent();
  } catch {}
  try {
    stopBridge();
  } catch {}
  try {
    await stopDashboard();
  } catch (err) {
    logger.warn({ error: err.message }, 'error while stopping dashboard server');
  }
  process.exit(0);
}

async function main() {
  await startDashboard({
    port,
    staticDir: path.join(root, 'dashboard'),
  });

  subscribe((event, payload) => broadcast(event, payload));
  subscribeAutoTrade((event, payload) => broadcast(event, payload));
  startAutoRetry();

  const relay = startRelayAgent({ port });
  logger.info({ paired: relay.paired }, 'relay agent initialized');
  logger.info({ port }, `FX dashboard server ready on http://127.0.0.1:${port}`);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('message', (message) => {
  if (message === 'shutdown') shutdown('ipc');
});

const parentPid = Number(process.env.FX_PARENT_PID || 0);
if (Number.isInteger(parentPid) && parentPid > 0) {
  const parentWatch = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      clearInterval(parentWatch);
      shutdown('parent-exit');
    }
  }, 2000);
  parentWatch.unref();
}

main().catch((err) => {
  logger.error({ error: err.stack || err.message }, 'failed to start dashboard server');
  process.exit(1);
});
