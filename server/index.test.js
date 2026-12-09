'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./index');

function listen(chat) {
  return new Promise((resolve) => chat.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${chat.server.address().port}`)));
}

test('server answers health checks and serves the shared message module', async (t) => {
  const chat = createApp({ dbFile: ':memory:' });
  t.after(() => chat.close());
  const base = await listen(chat);

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const js = await fetch(`${base}/js/message.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /createMessage/);
});

test('unknown API paths return a JSON error, bad JSON does not crash the server', async (t) => {
  const chat = createApp({ dbFile: ':memory:' });
  t.after(() => chat.close());
  const base = await listen(chat);

  const missing = await fetch(`${base}/api/nope`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).type, 'error');

  const bad = await fetch(`${base}/api/health`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).type, 'error');

  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
