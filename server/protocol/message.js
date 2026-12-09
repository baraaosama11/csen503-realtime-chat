/*
 * protocol/message.js — the shared message format (R3, Baraa Osama).
 *
 * This is our APPLICATION-LAYER PROTOCOL (Lectures 1–4): it defines the message
 * types, the fields, their meaning, and what a valid message looks like. Both
 * transports carry exactly the same JSON text:
 *   - Protocol A: one JSON message per WebSocket frame (over one persistent TCP connection)
 *   - Protocol B: the same JSON as the body of an HTTP request/response (long-polling)
 * So this file knows nothing about sockets or HTTP. The transport layer just moves
 * the bytes; this layer gives them meaning. That separation is ENCAPSULATION: our
 * JSON is the payload inside a WS frame / HTTP body, inside TCP, inside IP.
 *
 * The same file runs on the server (Node, via require) and in the phone browser
 * (plain <script>, exposed as window.ChatMessage), so both sides share one contract.
 *
 * Contract (agreed in CLAUDE.md — do not change without the team):
 *   { type, id, seq, from, to, groupId, body, ts }   (+ `since` on sync messages)
 */
(function (root) {
  'use strict';

  const TYPES = ['chat', 'ack', 'sync', 'login', 'register', 'group_create', 'error'];

  // Limits protect the server: a huge or garbage frame is rejected, never crashes it.
  const MAX_RAW_BYTES = 16 * 1024; // whole encoded message
  const MAX_BODY_CHARS = 2000;     // chat text

  // ---- ids ---------------------------------------------------------------
  // The SENDER's client makes the id. If the network loses the ACK and the client
  // retransmits, the server sees the same id again and drops the duplicate
  // (reliable delivery idea from the transport lectures, done at app level).
  //
  // Why not crypto.randomUUID()? Browsers only offer it in "secure contexts"
  // (HTTPS or localhost). Phones open http://192.168.x.x, which is NOT secure,
  // so randomUUID is undefined there. getRandomValues works everywhere.
  function getCrypto() {
    if (root.crypto && root.crypto.getRandomValues) return root.crypto;
    return require('crypto').webcrypto; // older Node without global crypto
  }

  function newId() {
    const b = getCrypto().getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; // version 4 (random)
    b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  // ---- build -------------------------------------------------------------
  // Always produce every contract field in the same order (missing ones = null),
  // so every message on the wire has the same shape.
  function createMessage(type, fields = {}) {
    const msg = {
      type,
      id: fields.id || newId(),
      seq: fields.seq ?? null,      // assigned by the SERVER per recipient, not the client
      from: fields.from ?? null,
      to: fields.to ?? null,
      groupId: fields.groupId ?? null,
      body: fields.body ?? null,
      ts: fields.ts ?? Date.now(),
    };
    if (type === 'sync') msg.since = fields.since ?? 0; // "give me everything after seq N"
    return msg;
  }

  // ---- validate ----------------------------------------------------------
  // Returns an error string, or null if the message is valid.
  // Never throws: the server calls this on untrusted input from the network.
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
        // Exactly one destination: a person OR a group. This keeps group messages
        // out of one-to-one chats (rubric check).
        const hasTo = isNonEmptyString(msg.to);
        const hasGroup = msg.groupId != null && msg.groupId !== '';
        if (hasTo === hasGroup) return 'chat needs exactly one of to / groupId';
        return null;
      }
      case 'ack':
        // id = the id of the message being acknowledged.
        return null;
      case 'sync':
        if (!isSeq(msg.since)) return 'sync needs since (last seq the client has)';
        return null;
      case 'login':
      case 'register':
      case 'group_create':
        if (!isNonEmptyString(msg.from)) return `${msg.type} needs from`;
        return null;
      case 'error':
        if (typeof msg.body !== 'string') return 'error needs a body';
        return null;
    }
    return null;
  }

  // ---- wire format -------------------------------------------------------
  // encode: object -> JSON text (what goes into a WS frame or an HTTP body).
  function encode(msg) {
    return JSON.stringify(msg);
  }

  // decode: raw bytes/text from the network -> { ok: true, msg } or { ok: false, error }.
  // Accepts a string or a Buffer/Uint8Array (the `ws` library hands us Buffers).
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

  // Size on the wire in bytes (UTF-8). Not the same as string length:
  // Arabic letters or emoji take 2–4 bytes each. Used by the bytes/s metric.
  function byteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  // ---- helpers for common replies ---------------------------------------
  const makeAck = (id, seq) => createMessage('ack', { id, seq, from: 'server' });
  const makeError = (text, id) => createMessage('error', { id, from: 'server', body: text });

  const api = {
    TYPES, MAX_RAW_BYTES, MAX_BODY_CHARS,
    newId, createMessage, validate, encode, decode, byteLength, makeAck, makeError,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api; // Node
  else root.ChatMessage = api;                                                // browser
})(typeof globalThis !== 'undefined' ? globalThis : this);
