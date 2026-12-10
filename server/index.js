// Server start-up: Express app on 0.0.0.0, serves the phone client, prints LAN IP + QR.
const path = require('path');
const http = require('http');
const express = require('express');
const { printJoinInfo } = require('./net/lan');
const { openDb } = require('./db/db');
const { createAuth } = require('./auth/auth');
const { authRoutes } = require('./auth/routes');
const { createRouter } = require('./core/router');
const { attachWs } = require('./transport/ws');
const { attachPoll } = require('./transport/poll');
const { createGroups } = require('./groups/groups');
const { createMetrics } = require('./metrics/metrics');

const PORT = Number(process.env.PORT) || 3000;
const CLIENT_DIR = path.join(__dirname, '..', 'client');
const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'chat.db');

function createApp({ dbFile = DB_FILE, heartbeatMs, pollTimeoutMs } = {}) {
  const db = openDb(dbFile);
  const auth = createAuth(db);
  const router = createRouter(db);
  const groups = createGroups(db, router);
  const metrics = createMetrics(router);
  const poll = attachPoll(auth, router, { pollTimeoutMs });

  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(CLIENT_DIR));
  app.get('/js/message.js', (req, res) => res.sendFile(path.join(__dirname, 'protocol', 'message.js')));
  app.get('/api/health', (req, res) => res.json({ ok: true, time: Date.now() }));
  app.use(authRoutes(auth, db));
  app.use(groups.routes(auth));
  app.use(metrics.routes());
  app.use(poll.routes);

  const server = http.createServer(app);
  const ws = attachWs(server, { auth, router, heartbeatMs });

  app.use('/api', (req, res) => res.status(404).json({ type: 'error', body: 'not found' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || 500;
    res.status(status).json({ type: 'error', body: status < 500 ? err.message : 'server error' });
  });

  function close() {
    metrics.stop();
    poll.close();
    ws.close();
    server.close();
    db.close();
  }

  return { app, server, db, auth, router, metrics, close };
}

function start(port = PORT) {
  const chat = createApp();
  chat.server.listen(port, '0.0.0.0', () => printJoinInfo(chat.server.address().port));
  const stop = () => {
    chat.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return chat;
}

if (require.main === module) start();

module.exports = { createApp, start };
