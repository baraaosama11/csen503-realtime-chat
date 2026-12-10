'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const M = require('../protocol/message');
const { createApp } = require('../index');

async function startServer(options = {}) {
  const chat = createApp({ dbFile: ':memory:', ...options });
  await new Promise((r) => chat.server.listen(0, '127.0.0.1', r));
  return { chat, base: `http://127.0.0.1:${chat.server.address().port}` };
}

async function register(base, username) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: M.encode(M.createMessage('register', { from: username, password: 'pass1234' })),
  });
  return (await res.json()).body;
}

function client(base, token) {
  const headers = { Authorization: `Bearer ${token}` };
  return {
    send: async (msg) => {
      const res = await fetch(`${base}/api/messages`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: M.encode(msg) });
      return { status: res.status, replies: await res.json() };
    },
    poll: async (since, clientId = 'c1') => (await fetch(`${base}/api/poll?since=${since}&client=${clientId}`, { headers })).json(),
  };
}

test('POST /api/messages takes the same JSON as a WebSocket frame and answers with the ack', async (t) => {
  const { chat, base } = await startServer();
  t.after(() => chat.close());
  const alice = client(base, await register(base, 'alice'));
  await register(base, 'bob');
  const m = M.createMessage('chat', { from: 'alice', to: 'bob', body: 'over http' });
  const { status, replies } = await alice.send(m);
  assert.equal(status, 200);
  assert.deepEqual(replies.map((r) => [r.type, r.id, r.seq]), [['ack', m.id, 1]]);
  const bad = await alice.send({ type: 'chat', id: 'x' });
  assert.equal(bad.status, 400);
  assert.equal(bad.replies[0].type, 'error');
});

test('poll returns waiting messages at once, otherwise holds the request until one arrives', async (t) => {
  const { chat, base } = await startServer();
  t.after(() => chat.close());
  const alice = client(base, await register(base, 'alice'));
  const bob = client(base, await register(base, 'bob'));

  await alice.send(M.createMessage('chat', { from: 'alice', to: 'bob', body: 'first' }));
  assert.deepEqual((await bob.poll(0)).map((m) => [m.seq, m.body]), [[1, 'first']]);

  const started = Date.now();
  const held = bob.poll(1);
  await new Promise((r) => setTimeout(r, 150));
  await alice.send(M.createMessage('chat', { from: 'alice', to: 'bob', body: 'second' }));
  const got = await held;
  assert.deepEqual(got.map((m) => [m.seq, m.body]), [[2, 'second']]);
  assert.ok(Date.now() - started >= 150, 'the poll was held open');
});

test('poll times out with an empty list when nothing arrives', async (t) => {
  const { chat, base } = await startServer({ pollTimeoutMs: 200 });
  t.after(() => chat.close());
  const bob = client(base, await register(base, 'bob'));
  const started = Date.now();
  assert.deepEqual(await bob.poll(0), []);
  assert.ok(Date.now() - started >= 190);
});

test('the since value acts as a cumulative ack and gives a latency sample', async (t) => {
  const { chat, base } = await startServer({ pollTimeoutMs: 200 });
  t.after(() => chat.close());
  const alice = client(base, await register(base, 'alice'));
  const bob = client(base, await register(base, 'bob'));
  const held = bob.poll(0);
  await new Promise((r) => setTimeout(r, 50));
  await alice.send(M.createMessage('chat', { from: 'alice', to: 'bob', body: 'x' }));
  await held;
  await bob.poll(1);
  assert.equal(chat.metrics.snapshot().totals.delivered, 1);
  assert.ok(chat.metrics.snapshot().avgLatencyMs >= 0);
});

test('WebSocket user and long-polling user can talk to each other', async (t) => {
  const { chat, base } = await startServer();
  t.after(() => chat.close());
  const wsToken = await register(base, 'wsuser');
  const poller = client(base, await register(base, 'polluser'));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${wsToken}`);
  const got = [];
  ws.on('message', (d) => got.push(JSON.parse(d)));
  await new Promise((r) => ws.on('open', r));
  t.after(() => ws.close());

  await poller.send(M.createMessage('chat', { from: 'polluser', to: 'wsuser', body: 'from poll' }));
  ws.send(M.encode(M.createMessage('chat', { from: 'wsuser', to: 'polluser', body: 'from ws' })));
  const polled = await poller.poll(1);
  assert.equal(polled[0].body, 'from ws');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(got.some((m) => m.type === 'chat' && m.body === 'from poll'));
});

test('wait=0 answers at once even when there is nothing new (connectivity check)', async (t) => {
  const { chat, base } = await startServer();
  t.after(() => chat.close());
  const token = await register(base, 'bob');
  const started = Date.now();
  const res = await fetch(`${base}/api/poll?since=0&wait=0`, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual(await res.json(), []);
  assert.ok(Date.now() - started < 1000);
});

test('poll needs a token and a valid since', async (t) => {
  const { chat, base } = await startServer();
  t.after(() => chat.close());
  assert.equal((await fetch(`${base}/api/poll?since=0`)).status, 401);
  const token = await register(base, 'bob');
  const res = await fetch(`${base}/api/poll?since=-4`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 400);
});
