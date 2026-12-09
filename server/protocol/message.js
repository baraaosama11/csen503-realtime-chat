(function (root) {
  'use strict';

  const TYPES = ['chat', 'ack', 'sync', 'login', 'register', 'group_create', 'error'];

  const MAX_RAW_BYTES = 16 * 1024;
  const MAX_BODY_CHARS = 2000;
  const MAX_GROUP_MEMBERS = 50;

  function getCrypto() {
    if (root.crypto && root.crypto.getRandomValues) return root.crypto;
    return require('crypto').webcrypto;
  }

  function newId() {
    const b = getCrypto().getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function createMessage(type, fields = {}) {
    const msg = {
      type,
      id: fields.id || newId(),
      seq: fields.seq ?? null,
      from: fields.from ?? null,
      to: fields.to ?? null,
      groupId: fields.groupId ?? null,
      body: fields.body ?? null,
      ts: fields.ts ?? Date.now(),
    };
    if (type === 'sync') msg.since = fields.since ?? 0;
    if (type === 'login' || type === 'register') msg.password = fields.password ?? null;
    if (type === 'group_create') msg.members = fields.members ?? [];
    return msg;
  }

  const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
  const isSeq = (v) => Number.isInteger(v) && v >= 0;

  function validate(msg) {
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return 'message must be a JSON object';
    if (!TYPES.includes(msg.type)) return `unknown type: ${msg.type}`;
    if (!isNonEmptyString(msg.id)) return 'id is required';
    if (msg.seq != null && !isSeq(msg.seq)) return 'seq must be a non-negative integer';
    if (msg.ts != null && !Number.isFinite(msg.ts)) return 'ts must be a number (ms since epoch)';

    switch (msg.type) {
      case 'chat': {
        if (!isNonEmptyString(msg.from)) return 'chat needs from';
        if (typeof msg.body !== 'string' || msg.body.length === 0) return 'chat needs a body';
        if (msg.body.length > MAX_BODY_CHARS) return `body longer than ${MAX_BODY_CHARS} characters`;
        const hasTo = isNonEmptyString(msg.to);
        const hasGroup = msg.groupId != null && msg.groupId !== '';
        if (hasTo === hasGroup) return 'chat needs exactly one of to / groupId';
        return null;
      }
      case 'ack':
        return null;
      case 'sync':
        if (!isSeq(msg.since)) return 'sync needs since (last seq the client has)';
        return null;
      case 'login':
      case 'register':
        if (!isNonEmptyString(msg.from)) return `${msg.type} needs from`;
        if (typeof msg.password !== 'string' || msg.password.length === 0) return `${msg.type} needs a password`;
        return null;
      case 'group_create':
        if (!isNonEmptyString(msg.from)) return `${msg.type} needs from`;
        if (!isNonEmptyString(msg.body)) return 'group_create needs a group name in body';
        if (!Array.isArray(msg.members) || msg.members.length === 0) return 'group_create needs members';
        if (msg.members.length > MAX_GROUP_MEMBERS) return `at most ${MAX_GROUP_MEMBERS} members`;
        if (!msg.members.every(isNonEmptyString)) return 'members must be usernames';
        return null;
      case 'error':
        if (typeof msg.body !== 'string') return 'error needs a body';
        return null;
    }
    return null;
  }

  function encode(msg) {
    return JSON.stringify(msg);
  }

  function decode(raw) {
    let text;
    if (typeof raw === 'string') text = raw;
    else if (raw instanceof Uint8Array) text = new TextDecoder().decode(raw);
    else return { ok: false, error: 'expected text or bytes' };

    if (byteLength(text) > MAX_RAW_BYTES) return { ok: false, error: 'message too large' };

    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return { ok: false, error: 'invalid JSON' };
    }
    const err = validate(msg);
    return err ? { ok: false, error: err } : { ok: true, msg };
  }

  function byteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  const makeAck = (id, seq) => createMessage('ack', { id, seq, from: 'server' });
  const makeError = (text, id) => createMessage('error', { id, from: 'server', body: text });

  const api = {
    TYPES, MAX_RAW_BYTES, MAX_BODY_CHARS, MAX_GROUP_MEMBERS,
    newId, createMessage, validate, encode, decode, byteLength, makeAck, makeError,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ChatMessage = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
