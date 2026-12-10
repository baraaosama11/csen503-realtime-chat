'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, stats, Watermark } = require('./load');

test('parseArgs reads options and rejects unknown ones', () => {
  const o = parseArgs(['--clients', '5', '--proto', 'poll']);
  assert.equal(o.clients, 5);
  assert.equal(o.proto, 'poll');
  assert.throws(() => parseArgs(['--nope', '1']));
  assert.throws(() => parseArgs(['--proto', 'udp']));
});

test('stats gives avg, p50, p95, max', () => {
  const s = stats([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(s.avg, 55);
  assert.equal(s.p50, 60);
  assert.equal(s.p95, 100);
  assert.equal(s.max, 100);
  assert.equal(stats([]).avg, null);
});

test('watermark only moves over contiguous seqs (like a TCP cumulative ack)', () => {
  const w = new Watermark();
  w.mark(1);
  w.mark(3);
  assert.equal(w.last, 1);
  w.mark(2);
  assert.equal(w.last, 3);
});

test('a small WebSocket and long-polling run against a real server loses nothing', async (t) => {
  const { createApp } = require('../server/index');
  const { run } = require('./load');
  const chat = createApp({ dbFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'perf-')), 'chat.db') });
  await new Promise((r) => chat.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${chat.server.address().port}`;
  const resultsBefore = fs.existsSync(path.join(__dirname, 'results')) ? fs.readdirSync(path.join(__dirname, 'results')) : null;
  t.after(() => {
    chat.close();
    const dir = path.join(__dirname, 'results');
    if (resultsBefore === null) fs.rmSync(dir, { recursive: true, force: true });
    else for (const f of fs.readdirSync(dir)) if (!resultsBefore.includes(f)) fs.rmSync(path.join(dir, f));
  });
  const log = console.log;
  const table = console.table;
  console.log = () => {};
  console.table = () => {};
  try {
    for (const proto of ['ws', 'poll']) {
      const s = await run({ url, proto, clients: 3, messages: 5, interval: 10, timeout: 10000 });
      assert.equal(s.sent, 15);
      assert.equal(s.lost, 0, `${proto} lost messages`);
      assert.equal(s.duplicates, 0, `${proto} duplicated messages`);
      assert.equal(s.acked, 15);
    }
  } finally {
    console.log = log;
    console.table = table;
  }
});
