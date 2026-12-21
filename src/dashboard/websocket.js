import { WebSocketServer } from 'ws';

let wss = null;

export function attach(server) {
  wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ event: 'connected', data: {}, timestamp: new Date().toISOString() }));
    ws.on('close', () => {});
    ws.on('error', () => {});
  });
  return wss;
}

export function broadcast(event, data = {}) {
  if (!wss) return;
  const msg = JSON.stringify({ event, data, timestamp: new Date().toISOString() });
  for (const ws of wss.clients) {
    if (ws.readyState === 1) {
      try {
        ws.send(msg);
      } catch {}
    }
  }
}

export function stop() {
  if (!wss) return;
  for (const c of wss.clients) c.close();
  wss.close();
  wss = null;
}

export function getActive() {
  return !!wss;
}