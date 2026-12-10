'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../protocol/message');
const { openDb } = require('../db/db');
const { createRouter } = require('../core/router');
const { createGroups } = require('./groups');

function setup() {
  const db = openDb(':memory:');
  for (const u of ['a', 'b', 'c', 'd']) db.createUser(u, 'h');
  const router = createRouter(db);
  const groups = createGroups(db, router);
  return { db, router, groups };
}

function fakeConn() {
  const got = [];
  return { got, send: (m) => got.push(m), of: (type) => got.filter((m) => m.type === type) };
}

test('create checks the name and members', () => {
  const { groups } = setup();
  assert.equal(groups.create('a', 'Team', ['b', 'c']).ok, true);
  assert.match(groups.create('a', '  ', ['b']).error, /name/);
  assert.match(groups.create('a', 'Solo', ['a']).error, /other member/);
  assert.match(groups.create('a', 'Ghosts', ['b', 'ghost']).error, /ghost/);
});

test('group_create message is answered with an ack carrying the new groupId', () => {
  const { db, router } = setup();
  const a = fakeConn();
  const msg = M.createMessage('group_create', { from: 'a', body: 'Team', members: ['b', 'c'] });
  router.handle('a', msg, a);
  const ack = a.of('ack')[0];
  assert.equal(ack.id, msg.id);
  assert.equal(ack.body, 'Team');
  assert.deepEqual(db.groupMembers(ack.groupId), ['a', 'b', 'c']);
});

test('group of 3: everyone online receives, an offline member gets it exactly once on sync', () => {
  const { router, groups } = setup();
  const { group } = groups.create('a', 'Team', ['b', 'c']);
  const a = fakeConn();
  const b = fakeConn();
  router.attach('a', a);
  router.attach('b', b);

  router.handle('a', M.createMessage('chat', { from: 'a', groupId: group.id, body: 'hi team' }), a);
  router.handle('b', M.createMessage('chat', { from: 'b', groupId: group.id, body: 'hi a' }), b);
  assert.deepEqual(b.of('chat').map((m) => m.body), ['hi team']);
  assert.deepEqual(a.of('chat').map((m) => m.body), ['hi a']);

  const c = fakeConn();
  router.attach('c', c);
  router.handle('c', M.createMessage('sync', { since: 0 }), c);
  router.handle('c', M.createMessage('sync', { since: 2 }), c);
  assert.deepEqual(c.of('chat').map((m) => m.body), ['hi team', 'hi a']);
});

test('group messages never show up as one-to-one messages', () => {
  const { db, router, groups } = setup();
  const { group } = groups.create('a', 'Team', ['b', 'c']);
  const a = fakeConn();
  router.handle('a', M.createMessage('chat', { from: 'a', groupId: group.id, body: 'group' }), a);
  router.handle('a', M.createMessage('chat', { from: 'a', to: 'b', body: 'direct' }), a);
  const forB = db.messagesSince('b', 0);
  assert.deepEqual(forB.map((m) => [m.body, m.groupId, m.to]), [['group', group.id, null], ['direct', null, 'b']]);
  assert.deepEqual(db.messagesSince('d', 0), []);
});

test('GET /api/groups lists only my groups', async (t) => {
  const { createApp } = require('../index');
  const chat = createApp({ dbFile: ':memory:' });
  t.after(() => chat.close());
  await new Promise((r) => chat.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${chat.server.address().port}`;
  const tokens = {};
  for (const u of ['amr', 'mona', 'omar']) {
    const res = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: M.encode(M.createMessage('register', { from: u, password: 'pass1234' })),
    });
    tokens[u] = (await res.json()).body;
  }
  const id = chat.db.createGroup('Pair', 'amr', ['mona']);
  const get = async (u) => (await (await fetch(`${base}/api/groups`, { headers: { Authorization: `Bearer ${tokens[u]}` } })).json()).groups;
  assert.deepEqual((await get('mona')).map((g) => g.id), [id]);
  assert.deepEqual(await get('omar'), []);
});
