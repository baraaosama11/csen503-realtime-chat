'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../protocol/message');
const { openDb } = require('../db/db');
const { createRouter } = require('../core/router');
const { createMetrics } = require('./metrics');

function setup() {
  const db = openDb(':memory:');
  for (const u of ['a', 'b']) db.createUser(u, 'h');
  const router = createRouter(db);
  const metrics = createMetrics(router, { tickMs: 60000 });
  return { router, metrics };
}

const conn = () => ({ got: [], send(m) { this.got.push(m); } });

test('connections go up when a phone joins and down when it leaves', () => {
  const { router, metrics } = setup();
  const c = conn();
  assert.equal(metrics.snapshot().connections, 0);
  router.attach('a', c);
  assert.equal(metrics.snapshot().connections, 1);
  assert.equal(metrics.snapshot().onlineUsers, 1);
  router.detach('a', c);
  assert.equal(metrics.snapshot().connections, 0);
});

test('messages/s and bytes/s are computed per tick from the counters', () => {
  const { router, metrics } = setup();
  const a = conn();
  for (let i = 0; i < 5; i++) router.handle('a', M.createMessage('chat', { from: 'a', to: 'b', body: 'x' }), a);
  router.emit('bytes', { dir: 'in', n: 600 });
  router.emit('bytes', { dir: 'out', n: 300 });
  metrics.tick();
  let s = metrics.snapshot();
  assert.equal(s.totals.messages, 5);
  assert.equal(s.messagesPerSec, 5 / 60);
  assert.equal(s.bytesInPerSec, 10);
  assert.equal(s.bytesOutPerSec, 5);
  assert.equal(s.history.length, 1);
  metrics.tick();
  s = metrics.snapshot();
  assert.equal(s.messagesPerSec, 0);
});

test('duplicates are counted separately and not as new messages', () => {
  const { router, metrics } = setup();
  const a = conn();
  const m = M.createMessage('chat', { from: 'a', to: 'b', body: 'x' });
  router.handle('a', m, a);
  router.handle('a', m, a);
  assert.equal(metrics.snapshot().totals.messages, 1);
  assert.equal(metrics.snapshot().totals.duplicates, 1);
});

test('average latency comes from receiver acks', () => {
  const { router, metrics } = setup();
  assert.equal(metrics.snapshot().avgLatencyMs, null);
  router.emit('delivered', { latencyMs: 10 });
  router.emit('delivered', { latencyMs: 30 });
  assert.equal(metrics.snapshot().avgLatencyMs, 20);
  assert.equal(metrics.snapshot().totals.delivered, 2);
});
