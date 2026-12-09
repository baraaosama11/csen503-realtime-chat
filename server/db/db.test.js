'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb } = require('./db');

function withUsers(db, ...names) {
  for (const n of names) db.createUser(n, 'hash-' + n);
}

const chat = (id, from, extra) => ({ id, from, to: null, groupId: null, body: `msg ${id}`, ts: 1000, ...extra });

test('users: create once, duplicates refused, list sorted', () => {
  const db = openDb(':memory:');
  assert.equal(db.createUser('zeina', 'h1'), true);
  assert.equal(db.createUser('zeina', 'h2'), false);
  db.createUser('baraa', 'h3');
  assert.equal(db.getUser('zeina').passwordHash, 'h1');
  assert.equal(db.getUser('nobody'), null);
  assert.deepEqual(db.listUsers(), ['baraa', 'zeina']);
});

test('sessions map a token to a user', () => {
  const db = openDb(':memory:');
  withUsers(db, 'zeina');
  db.createSession('tok', 'zeina');
  assert.equal(db.sessionUser('tok'), 'zeina');
  assert.equal(db.sessionUser('bad'), null);
  db.deleteSession('tok');
  assert.equal(db.sessionUser('tok'), null);
});

test('one-to-one message: one delivery row for sender and receiver, seq per user', () => {
  const db = openDb(':memory:');
  withUsers(db, 'a', 'b', 'c');
  db.storeMessage(chat('m0', 'c', { to: 'b' }), ['c', 'b']);
  const r = db.storeMessage(chat('m1', 'a', { to: 'b' }), ['a', 'b']);
  assert.equal(r.duplicate, false);
  assert.deepEqual(r.deliveries, [{ username: 'a', seq: 1 }, { username: 'b', seq: 2 }]);
  const forB = db.messagesSince('b', 0);
  assert.deepEqual(forB.map((m) => [m.id, m.seq]), [['m0', 1], ['m1', 2]]);
  assert.deepEqual(forB[1], { type: 'chat', id: 'm1', seq: 2, from: 'a', to: 'b', groupId: null, body: 'msg m1', ts: 1000 });
});

test('the same message id twice is stored once (dedup)', () => {
  const db = openDb(':memory:');
  withUsers(db, 'a', 'b');
  const first = db.storeMessage(chat('m1', 'a', { to: 'b' }), ['a', 'b']);
  const again = db.storeMessage(chat('m1', 'a', { to: 'b' }), ['a', 'b']);
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.deliveries, first.deliveries);
  assert.equal(db.messagesSince('b', 0).length, 1);
});

test('messagesSince returns only what the client has not seen', () => {
  const db = openDb(':memory:');
  withUsers(db, 'a', 'b');
  for (let i = 1; i <= 5; i++) db.storeMessage(chat('m' + i, 'a', { to: 'b' }), ['a', 'b']);
  assert.deepEqual(db.messagesSince('b', 3).map((m) => m.seq), [4, 5]);
  assert.deepEqual(db.messagesSince('b', 5), []);
});

test('groups: members include the creator, group message gets one row per member', () => {
  const db = openDb(':memory:');
  withUsers(db, 'a', 'b', 'c', 'd');
  const id = db.createGroup('Team', 'a', ['b', 'c', 'b']);
  assert.deepEqual(db.groupMembers(id), ['a', 'b', 'c']);
  assert.equal(db.isMember(id, 'c'), true);
  assert.equal(db.isMember(id, 'd'), false);
  assert.deepEqual(db.groupsFor('b'), [{ id, name: 'Team', createdBy: 'a', members: ['a', 'b', 'c'] }]);
  assert.deepEqual(db.groupsFor('d'), []);

  const r = db.storeMessage(chat('g1', 'a', { groupId: id }), db.groupMembers(id));
  assert.equal(r.deliveries.length, 3);
  for (const u of ['a', 'b', 'c']) assert.equal(db.messagesSince(u, 0)[0].groupId, id);
  assert.deepEqual(db.messagesSince('d', 0), []);
});

test('markDeliveredUpTo marks only undelivered rows up to seq', () => {
  const db = openDb(':memory:');
  withUsers(db, 'a', 'b');
  for (let i = 1; i <= 3; i++) db.storeMessage(chat('m' + i, 'a', { to: 'b' }), ['a', 'b']);
  assert.equal(db.markDeliveredUpTo('b', 2), 2);
  assert.equal(db.markDeliveredUpTo('b', 3), 1);
  assert.equal(db.markDeliveredUpTo('b', 3), 0);
});

test('data survives closing and reopening the file (server restart)', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chatdb-')), 'chat.db');
  let db = openDb(file);
  withUsers(db, 'a', 'b');
  db.storeMessage(chat('m1', 'a', { to: 'b' }), ['a', 'b']);
  db.close();

  db = openDb(file);
  assert.equal(db.messagesSince('b', 0)[0].id, 'm1');
  assert.equal(db.storeMessage(chat('m2', 'a', { to: 'b' }), ['a', 'b']).deliveries[1].seq, 2);
  db.close();
});
