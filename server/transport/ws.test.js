'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const M = require('../protocol/message');
const { createApp } = require('../index');

async function startServer(options = {}) {
  const chat = createApp({ dbFile: ':memory:', ...options });
  await new Promise((r) => chat.server.listen(0, '127.0.0.1', r));
  const port = chat.server.address().port;
  return { chat, base: `http://127.0.0.1:${port}`, wsBase: `ws://127.0.0.1:${port}/ws` };
}

async function account(base, username, type = 'register') {
  const res = await fetch(`${base}/api/${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: M.encode(M.createMessage(type, { from: username, password: 'pass1234' })),
  });
  return (await res.json()).body;
}

function connect(wsBase, token, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}?token=${token}`, options);
    ws.got = [];
    ws.on('message', (d) => ws.got.push(JSON.parse(d)));
    ws.waitFor = (pred, ms = 2000) =>
      new Promise((res, rej) => {
        const t0 = Date.now();
        const tick = () => {
          const hit = ws.got.find(pred);
          if (hit) return res(hit);
          if (Date.now() - t0 > ms) return rej(new Error('timeout waiting for message'));
          setTimeout(tick, 10);
        };
        tick();
      });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

test('live chat over WebSocket: sender gets an ack, receiver gets the message', async (t) => {
  const { chat, base, wsBase } = await startServer();
  t.after(() => chat.close());
  const a = await connect(wsBase, await account(base, 'alice'));
  const b = await connect(wsBase, await account(base, 'bob'));
  t.after(() => { a.close(); b.close(); });

  const m = M.createMessage('chat', { from: 'alice', to: 'bob', body: 'hello bob' });
  a.send(M.encode(m));
  const ack = await a.waitFor((x) => x.type === 'ack' && x.id === m.id);
  assert.equal(ack.seq, 1);
  const got = await b.waitFor((x) => x.type === 'chat');
  assert.equal(got.body, 'hello bob');
  assert.equal(got.from, 'alice');
});

test('reconnect + sync: messages sent while offline arrive exactly once', async (t) => {
  const { chat, base, wsBase } = await startServer();
  t.after(() => chat.close());
  const a = await connect(wsBase, await account(base, 'alice'));
  const bobToken = await account(base, 'bob');
  t.after(() => a.close());

  for (const body of ['one', 'two', 'three']) a.send(M.encode(M.createMessage('chat', { from: 'alice', to: 'bob', body })));
  await a.waitFor(() => a.got.filter((x) => x.type === 'ack').length === 3);

  const b = await connect(wsBase, bobToken);
  t.after(() => b.close());
  b.send(M.encode(M.createMessage('sync', { since: 0 })));
  await b.waitFor(() => b.got.length === 3);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(b.got.map((x) => x.body), ['one', 'two', 'three']);
});

test('bad token is refused, garbage frames get an error and the server keeps working', async (t) => {
  const { chat, base, wsBase } = await startServer();
  t.after(() => chat.close());
  await assert.rejects(connect(wsBase, 'not-a-token'));

  const a = await connect(wsBase, await account(base, 'alice'));
  t.after(() => a.close());
  a.send('this is not json');
  a.send(JSON.stringify({ type: 'chat' }));
  await a.waitFor(() => a.got.filter((x) => x.type === 'error').length === 2);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('heartbeat drops a socket that stops answering pings', async (t) => {
  const { chat, base, wsBase } = await startServer({ heartbeatMs: 100 });
  t.after(() => chat.close());
  const silent = await connect(wsBase, await account(base, 'alice'), { autoPong: false });
  assert.equal(chat.router.connectionCount(), 1);
  const closed = new Promise((r) => silent.on('close', r));
  const started = Date.now();
  await closed;
  assert.ok(Date.now() - started < 1000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chat.router.connectionCount(), 0);
});

test('server restart loses no accepted message', async (t) => {
  const dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-restart-')), 'chat.db');
  let s = await startServer({ dbFile });
  const a = await connect(s.wsBase, await account(s.base, 'alice'));
  await account(s.base, 'bob');
  const m = M.createMessage('chat', { from: 'alice', to: 'bob', body: 'survives restart' });
  a.send(M.encode(m));
  await a.waitFor((x) => x.type === 'ack');
  a.close();
  s.chat.close();

  s = await startServer({ dbFile });
  t.after(() => s.chat.close());
  const b = await connect(s.wsBase, await account(s.base, 'bob', 'login'));
  t.after(() => b.close());
  b.send(M.encode(M.createMessage('sync', { since: 0 })));
  const got = await b.waitFor((x) => x.type === 'chat');
  assert.equal(got.id, m.id);
  assert.equal(got.body, 'survives restart');
});
