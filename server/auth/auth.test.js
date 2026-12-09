'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../protocol/message');
const { openDb } = require('../db/db');
const { createAuth } = require('./auth');
const { createApp } = require('../index');

test('register stores a bcrypt hash, never the plain password', async () => {
  const db = openDb(':memory:');
  const auth = createAuth(db);
  const r = await auth.register('mostafa', 'secret123');
  assert.equal(r.ok, true);
  const stored = db.getUser('mostafa').passwordHash;
  assert.notEqual(stored, 'secret123');
  assert.match(stored, /^\$2[aby]\$10\$/);
  const row = db.raw.prepare('SELECT * FROM users').get();
  assert.equal(JSON.stringify(row).includes('secret123'), false);
});

test('login: right password works, wrong password and unknown user are rejected the same way', async () => {
  const auth = createAuth(openDb(':memory:'));
  await auth.register('zeina', 'pass1234');
  const good = await auth.login('zeina', 'pass1234');
  assert.equal(good.ok, true);
  assert.equal(auth.userForToken(good.token), 'zeina');
  const wrong = await auth.login('zeina', 'nope');
  const unknown = await auth.login('ghost', 'pass1234');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, unknown.error);
});

test('register rejects taken names, bad names and short passwords', async () => {
  const auth = createAuth(openDb(':memory:'));
  assert.equal((await auth.register('baraa', 'pass1234')).ok, true);
  assert.match((await auth.register('baraa', 'other123')).error, /taken/);
  assert.match((await auth.register('a b', 'pass1234')).error, /username/);
  assert.match((await auth.register('ok_name', '12')).error, /password/);
});

test('tokens: unknown token gives no user, logout ends the session', async () => {
  const auth = createAuth(openDb(':memory:'));
  const { token } = await auth.register('samy', 'pass1234');
  assert.equal(auth.userForToken('nope'), null);
  assert.equal(auth.userForToken(undefined), null);
  auth.logout(token);
  assert.equal(auth.userForToken(token), null);
});

test('HTTP: register and login use the normal message format and return a token in an ack', async (t) => {
  const chat = createApp({ dbFile: ':memory:' });
  t.after(() => chat.close());
  await new Promise((r) => chat.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${chat.server.address().port}`;
  const post = (path, msg) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: M.encode(msg) });

  const reg = M.createMessage('register', { from: 'mostafa', password: 'secret123' });
  const regRes = await post('/api/register', reg);
  assert.equal(regRes.status, 200);
  const ack = await regRes.json();
  assert.equal(ack.type, 'ack');
  assert.equal(ack.id, reg.id);
  assert.equal(ack.to, 'mostafa');
  assert.match(ack.body, /^[0-9a-f]{48}$/);

  assert.equal((await post('/api/register', M.createMessage('register', { from: 'mostafa', password: 'x1234' }))).status, 409);
  const bad = await post('/api/login', M.createMessage('login', { from: 'mostafa', password: 'wrong' }));
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).type, 'error');
  assert.equal((await post('/api/login', { type: 'login' })).status, 400);

  const login = await (await post('/api/login', M.createMessage('login', { from: 'mostafa', password: 'secret123' }))).json();
  const me = await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${login.body}` } });
  assert.deepEqual(await me.json(), { username: 'mostafa' });
  assert.equal((await fetch(`${base}/api/users`)).status, 401);
  const users = await fetch(`${base}/api/users?token=${login.body}`);
  assert.deepEqual(await users.json(), { users: ['mostafa'] });
});
