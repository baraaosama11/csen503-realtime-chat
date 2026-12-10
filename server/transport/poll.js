// Protocol B: HTTP long-polling. POST /api/messages sends one message; GET /api/poll?since=N is held open
// until a new message for this user arrives or 25 s pass. `since` doubles as a cumulative ack.
const express = require('express');
const M = require('../protocol/message');
const { requireAuth } = require('../auth/routes');

const POLL_TIMEOUT_MS = 25000;
const STALE_MS = 35000;

function attachPoll(auth, router, { pollTimeoutMs = POLL_TIMEOUT_MS, staleMs = STALE_MS } = {}) {
  const clients = new Map();
  const r = express.Router();
  const authed = requireAuth(auth);

  function respond(res, messages, status = 200) {
    const text = JSON.stringify(messages);
    router.emit('bytes', { dir: 'out', n: Buffer.byteLength(text) });
    res.status(status).type('application/json').send(text);
  }

  function release(client, messages) {
    const res = client.waiter;
    if (!res) return;
    clearTimeout(client.timer);
    client.waiter = null;
    respond(res, messages);
  }

  function clientFor(username, clientId) {
    const key = `${username}:${clientId}`;
    let client = clients.get(key);
    if (!client) {
      client = { key, username, waiter: null, timer: null, lastSeen: Date.now() };
      client.conn = { kind: 'poll', send: (msg) => release(client, [msg]) };
      clients.set(key, client);
      router.attach(username, client.conn);
    }
    return client;
  }

  r.post('/api/messages', authed, (req, res) => {
    router.emit('bytes', { dir: 'in', n: Number(req.get('content-length')) || 0 });
    const err = M.validate(req.body);
    if (err) return respond(res, [M.makeError(err, req.body && req.body.id)], 400);
    const replies = [];
    const conn = { kind: 'poll-post', send: (msg) => replies.push(msg) };
    try {
      router.handle(req.user, req.body, conn);
    } catch (e) {
      console.error('poll handler error:', e);
      return respond(res, [M.makeError('server error', req.body.id)], 500);
    }
    respond(res, replies);
  });

  r.get('/api/poll', authed, (req, res) => {
    const since = Number(req.query.since ?? 0);
    if (!Number.isInteger(since) || since < 0) return respond(res, [M.makeError('since must be a non-negative integer')], 400);
    const clientId = String(req.query.client || 'default').slice(0, 64);
    const client = clientFor(req.user, clientId);
    client.lastSeen = Date.now();
    release(client, []);

    if (since > 0) router.ackUpTo(req.user, since);
    const backlog = router.backlog(req.user, since, 500);
    if (backlog.length > 0 || req.query.wait === '0') return respond(res, backlog);

    client.waiter = res;
    client.timer = setTimeout(() => release(client, []), pollTimeoutMs);
    res.on('close', () => {
      if (client.waiter !== res) return;
      clearTimeout(client.timer);
      client.waiter = null;
    });
  });

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const client of clients.values()) {
      if (client.waiter || now - client.lastSeen < staleMs) continue;
      clients.delete(client.key);
      router.detach(client.username, client.conn);
    }
  }, Math.min(staleMs, 5000));
  sweeper.unref();

  function close() {
    clearInterval(sweeper);
    for (const client of clients.values()) release(client, []);
  }

  return { routes: r, close };
}

module.exports = { attachPoll, POLL_TIMEOUT_MS };
