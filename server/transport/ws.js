// Protocol A: one JSON message per WebSocket frame over one persistent TCP connection, with ping/pong heartbeat.
const { WebSocketServer } = require('ws');
const M = require('../protocol/message');

const HEARTBEAT_MS = 5000;

function attachWs(server, { auth, router, heartbeatMs = HEARTBEAT_MS }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: M.MAX_RAW_BYTES });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') return socket.destroy();
    const username = auth.userForToken(url.searchParams.get('token'));
    if (!username) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, username));
  });

  function onConnection(ws, username) {
    ws.isAlive = true;
    const conn = {
      kind: 'ws',
      send(msg) {
        if (ws.readyState !== ws.OPEN) return;
        const text = M.encode(msg);
        ws.send(text);
        router.emit('bytes', { dir: 'out', n: M.byteLength(text) });
      },
    };
    router.attach(username, conn);

    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (data) => {
      ws.isAlive = true;
      router.emit('bytes', { dir: 'in', n: data.length });
      const r = M.decode(data);
      if (!r.ok) return conn.send(M.makeError(r.error));
      try {
        router.handle(username, r.msg, conn);
      } catch (e) {
        console.error('ws handler error:', e);
        conn.send(M.makeError('server error', r.msg.id));
      }
    });
    ws.on('close', () => router.detach(username, conn));
    ws.on('error', () => ws.terminate());
  }

  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, heartbeatMs);
  timer.unref();

  function close() {
    clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  }

  return { wss, close };
}

module.exports = { attachWs, HEARTBEAT_MS };
