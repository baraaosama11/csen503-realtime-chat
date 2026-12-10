'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../protocol/message');
const { openDb } = require('../db/db');
const { createRouter } = require('./router');

function setup(...users) {
  const db = openDb(':memory:');
  for (const u of users) db.createUser(u, 'h');
  return { db, router: createRouter(db) };
}

function fakeConn() {
  const got = [];
  return { got, send: (m) => got.push(m), of: (type) => got.filter((m) => m.type === type) };
}

const chat = (from, to, body, extra) => M.createMessage('chat', { from, to, body, ...extra });

test('chat is stored, acked to the sender with its seq, and delivered with the receiver seq', () => {
  const { db, router } = setup('a', 'b');
  const a = fakeConn();
  const b = fakeConn();
  router.attach('a', a);
  router.attach('b', b);
  const m = chat('a', 'b', 'hi');
  router.handle('a', m, a);

  assert.deepEqual(a.of('ack').map((x) => [x.id, x.seq]), [[m.id, 1]]);
  assert.equal(a.of('chat').length, 0, 'the sending connection only gets the ack');
  assert.equal(b.of('chat').length, 1);
  assert.equal(b.of('chat')[0].seq, 1);
  assert.equal(b.of('chat')[0].body, 'hi');
  assert.equal(db.messagesSince('b', 0).length, 1);
});

test('message is in the DB before the ack is sent', () => {
  const { db, router } = setup('a', 'b');
  const m = chat('a', 'b', 'durable');
  const conn = { send: (x) => { if (x.type === 'ack') assert.equal(db.messagesSince('b', 0)[0].id, m.id); } };
  router.handle('a', m, conn);
});

test('a retransmitted id is acked again but not delivered twice', () => {
  const { db, router } = setup('a', 'b');
  const a = fakeConn();
  const b = fakeConn();
  router.attach('b', b);
  const m = chat('a', 'b', 'once');
  router.handle('a', m, a);
  router.handle('a', { ...m }, a);
  assert.equal(a.of('ack').length, 2);
  assert.equal(a.of('ack')[0].seq, a.of('ack')[1].seq);
  assert.equal(b.of('chat').length, 1);
  assert.equal(db.messagesSince('b', 0).length, 1);
});

test('offline receiver gets missed messages exactly once with sync', () => {
  const { router } = setup('a', 'b');
  const a = fakeConn();
  for (let i = 1; i <= 3; i++) router.handle('a', chat('a', 'b', 'm' + i), a);
  const b = fakeConn();
  router.attach('b', b);
  router.handle('b', M.createMessage('sync', { since: 1 }), b);
  assert.deepEqual(b.of('chat').map((x) => [x.seq, x.body]), [[2, 'm2'], [3, 'm3']]);
});

test('second device of the same user also receives the messages it sent', () => {
  const { router } = setup('a', 'b');
  const phone = fakeConn();
  const laptop = fakeConn();
  router.attach('a', phone);
  router.attach('a', laptop);
  router.handle('a', chat('a', 'b', 'from phone'), phone);
  assert.equal(phone.of('chat').length, 0);
  assert.equal(laptop.of('chat')[0].body, 'from phone');
});

test('rejects spoofed sender and unknown receiver, nothing stored', () => {
  const { db, router } = setup('a', 'b');
  const a = fakeConn();
  router.handle('a', chat('b', 'a', 'fake'), a);
  router.handle('a', chat('a', 'ghost', 'hello?'), a);
  assert.equal(a.of('error').length, 2);
  assert.equal(db.messagesSince('a', 0).length, 0);
});

test('group message goes to every member once, never to non-members', () => {
  const { db, router } = setup('a', 'b', 'c', 'd');
  const gid = db.createGroup('Team', 'a', ['b', 'c']);
  const conns = { a: fakeConn(), b: fakeConn(), c: fakeConn(), d: fakeConn() };
  for (const [u, c] of Object.entries(conns)) router.attach(u, c);
  router.handle('a', chat('a', null, 'hello team', { groupId: gid }), conns.a);
  assert.equal(conns.b.of('chat').length, 1);
  assert.equal(conns.c.of('chat').length, 1);
  assert.equal(conns.b.of('chat')[0].groupId, gid);
  assert.equal(conns.d.got.length, 0);
  router.handle('d', chat('d', null, 'let me in', { groupId: gid }), conns.d);
  assert.match(conns.d.of('error')[0].body, /not a member/);
});

test('cumulative ack measures delivery latency and marks rows delivered', () => {
  const { db, router } = setup('a', 'b');
  const a = fakeConn();
  const b = fakeConn();
  router.attach('b', b);
  const samples = [];
  router.on('delivered', (e) => samples.push(e));
  router.handle('a', chat('a', 'b', '1'), a);
  router.handle('a', chat('a', 'b', '2'), a);
  router.handle('b', M.createMessage('ack', { id: b.got[1].id, seq: 2 }), b);
  assert.deepEqual(samples.map((s) => s.seq), [1, 2]);
  assert.ok(samples.every((s) => s.latencyMs >= 0));
  const undelivered = db.raw.prepare("SELECT COUNT(*) n FROM deliveries WHERE username='b' AND delivered_at IS NULL").get().n;
  assert.equal(undelivered, 0);
});

test('connection count follows attach/detach, extra handlers can be plugged in', () => {
  const { router } = setup('a');
  const c1 = fakeConn();
  const c2 = fakeConn();
  router.attach('a', c1);
  router.attach('a', c2);
  assert.equal(router.connectionCount(), 2);
  router.detach('a', c1);
  router.detach('a', c1);
  assert.equal(router.connectionCount(), 1);
  assert.deepEqual(router.onlineUsers(), ['a']);

  router.handle('a', M.createMessage('group_create', { from: 'a', body: 'x', members: ['b'] }), c2);
  assert.equal(c2.of('error').length, 1);
  router.onType('group_create', (u, m, conn) => conn.send(M.makeAck(m.id, null)));
  router.handle('a', M.createMessage('group_create', { from: 'a', body: 'x', members: ['b'] }), c2);
  assert.equal(c2.of('ack').length, 1);
});
