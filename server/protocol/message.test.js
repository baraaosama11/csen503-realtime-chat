'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('./message');

const chat = (extra = {}) => M.createMessage('chat', { from: 'mostafa', to: 'zeina', body: 'hi', ...extra });

test('createMessage fills every contract field, in a fixed shape', () => {
  const m = chat();
  assert.deepEqual(Object.keys(m), ['type', 'id', 'seq', 'from', 'to', 'groupId', 'body', 'ts']);
  assert.equal(m.seq, null, 'seq is left for the server to assign');
  assert.equal(m.groupId, null);
  assert.equal(typeof m.ts, 'number');
});

test('ids are v4 UUIDs and unique', () => {
  const ids = new Set();
  for (let i = 0; i < 1000; i++) {
    const id = M.newId();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 1000);
});

test('a client-supplied id is kept (needed for dedup on retransmit)', () => {
  assert.equal(chat({ id: 'abc-123' }).id, 'abc-123');
});

test('encode -> decode round trip gives back the same message', () => {
  const m = chat({ body: 'مرحبا 👋' });
  const r = M.decode(M.encode(m));
  assert.equal(r.ok, true);
  assert.deepEqual(r.msg, m);
});

test('decode accepts a Buffer, as the ws library delivers frames', () => {
  const m = chat();
  const r = M.decode(Buffer.from(M.encode(m), 'utf8'));
  assert.equal(r.ok, true);
  assert.deepEqual(r.msg, m);
});

test('encapsulation: the same payload is carried unchanged by WS and HTTP', () => {
  const m = chat();
  const wsFrameText = M.encode(m);
  const httpBody = JSON.stringify(JSON.parse(wsFrameText));
  assert.equal(httpBody, wsFrameText);
});

test('byteLength counts UTF-8 bytes, not characters', () => {
  assert.equal(M.byteLength('abc'), 3);
  assert.equal(M.byteLength('م'), 2);
  assert.equal(M.byteLength('👋'), 4);
});

test('decode never throws on garbage, it returns an error', () => {
  for (const bad of ['', 'not json', '{', 'null', '42', '[]', '"str"', undefined, null, 123, {}]) {
    let r;
    assert.doesNotThrow(() => { r = M.decode(bad); });
    assert.equal(r.ok, false, `should reject ${JSON.stringify(bad)}`);
    assert.equal(typeof r.error, 'string');
  }
});

test('decode rejects messages over the size limit', () => {
  const huge = JSON.stringify({ ...chat(), body: 'x'.repeat(M.MAX_RAW_BYTES) });
  assert.deepEqual(M.decode(huge), { ok: false, error: 'message too large' });
});

test('validate: unknown type and missing id are rejected', () => {
  assert.match(M.validate({ ...chat(), type: 'hack' }), /unknown type/);
  assert.match(M.validate({ ...chat(), id: '' }), /id is required/);
});

test('validate: seq must be a non-negative integer when present', () => {
  assert.equal(M.validate(chat({ seq: 0 })), null);
  assert.equal(M.validate(chat({ seq: 42 })), null);
  assert.match(M.validate(chat({ seq: -1 })), /seq/);
  assert.match(M.validate(chat({ seq: 1.5 })), /seq/);
  assert.match(M.validate(chat({ seq: '3' })), /seq/);
});

test('validate chat: needs from and a non-empty body within the limit', () => {
  assert.match(M.validate(chat({ from: '' })), /from/);
  assert.match(M.validate({ ...chat(), body: '' }), /body/);
  assert.match(M.validate({ ...chat(), body: 5 }), /body/);
  assert.equal(M.validate(chat({ body: 'x'.repeat(M.MAX_BODY_CHARS) })), null);
  assert.match(M.validate(chat({ body: 'x'.repeat(M.MAX_BODY_CHARS + 1) })), /longer/);
});

test('validate chat: exactly one of to / groupId (group never leaks into 1:1)', () => {
  assert.equal(M.validate(chat()), null);
  assert.equal(M.validate(chat({ to: null, groupId: 7 })), null);
  assert.match(M.validate(chat({ to: 'zeina', groupId: 7 })), /exactly one/);
  assert.match(M.validate(chat({ to: null })), /exactly one/);
});

test('validate sync: needs a since seq', () => {
  const s = M.createMessage('sync', { from: 'zeina', since: 41 });
  assert.equal(s.since, 41);
  assert.equal(M.validate(s), null);
  assert.match(M.validate({ ...s, since: -1 }), /since/);
  assert.equal(M.createMessage('sync', { from: 'zeina' }).since, 0, 'defaults to 0 = full history');
});

test('login / register carry a password field', () => {
  for (const t of ['login', 'register']) {
    const m = M.createMessage(t, { from: 'baraa', password: 'secret123' });
    assert.equal(m.password, 'secret123');
    assert.equal(M.validate(m), null);
  }
});

test('login / register: need from and a non-empty password', () => {
  for (const t of ['login', 'register']) {
    assert.match(M.validate(M.createMessage(t, { password: 'secret123' })), /needs from/);
    assert.match(M.validate(M.createMessage(t, { from: 'baraa' })), /needs a password/);
    assert.match(M.validate(M.createMessage(t, { from: 'baraa', password: '' })), /needs a password/);
    assert.match(M.validate(M.createMessage(t, { from: 'baraa', password: 123 })), /needs a password/);
  }
});

test('password appears only on login / register messages', () => {
  assert.equal('password' in chat(), false);
  assert.equal('password' in M.createMessage('sync', { from: 'zeina' }), false);
  assert.equal('password' in M.createMessage('group_create', { from: 'baraa' }), false);
});

test('group_create carries a members list, only on group_create', () => {
  const g = M.createMessage('group_create', { from: 'baraa', body: 'Team', members: ['zeina', 'mostafa'] });
  assert.deepEqual(g.members, ['zeina', 'mostafa']);
  assert.equal(M.validate(g), null);
  assert.equal('members' in chat(), false);
  assert.deepEqual(M.createMessage('group_create', { from: 'baraa' }).members, []);
});

test('validate group_create: needs from, a name and valid members', () => {
  const ok = { from: 'baraa', body: 'Team', members: ['zeina'] };
  assert.equal(M.validate(M.createMessage('group_create', ok)), null);
  assert.match(M.validate(M.createMessage('group_create', { ...ok, from: null })), /needs from/);
  assert.match(M.validate(M.createMessage('group_create', { ...ok, body: '' })), /group name/);
  assert.match(M.validate(M.createMessage('group_create', { ...ok, members: [] })), /needs members/);
  assert.match(M.validate({ ...M.createMessage('group_create', ok), members: 'zeina' }), /needs members/);
  assert.match(M.validate(M.createMessage('group_create', { ...ok, members: ['zeina', ''] })), /usernames/);
  const many = Array.from({ length: M.MAX_GROUP_MEMBERS + 1 }, (_, i) => `u${i}`);
  assert.match(M.validate(M.createMessage('group_create', { ...ok, members: many })), /at most/);
});

test('makeAck echoes the original id and the assigned seq', () => {
  const m = chat();
  const a = M.makeAck(m.id, 17);
  assert.equal(a.type, 'ack');
  assert.equal(a.id, m.id);
  assert.equal(a.seq, 17);
  assert.equal(M.validate(a), null);
});

test('makeError produces a valid error message', () => {
  const e = M.makeError('bad password');
  assert.equal(e.type, 'error');
  assert.equal(e.body, 'bad password');
  assert.equal(M.validate(e), null);
});
