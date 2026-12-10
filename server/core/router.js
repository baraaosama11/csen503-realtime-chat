// Delivery core, independent of the transport: store before ack, per-recipient seq, dedup, fan-out, sync.
const EventEmitter = require('events');
const M = require('../protocol/message');

const MAX_PENDING_PER_USER = 1000;

class Router extends EventEmitter {
  constructor(db) {
    super();
    this.db = db;
    this.conns = new Map();
    this.pending = new Map();
    this.handlers = new Map();
  }

  attach(username, conn) {
    if (!this.conns.has(username)) this.conns.set(username, new Set());
    this.conns.get(username).add(conn);
    this.emit('connections', this.connectionCount());
  }

  detach(username, conn) {
    const set = this.conns.get(username);
    if (!set || !set.delete(conn)) return;
    if (set.size === 0) {
      this.conns.delete(username);
      this.pending.delete(username);
    }
    this.emit('connections', this.connectionCount());
  }

  connectionCount() {
    let n = 0;
    for (const set of this.conns.values()) n += set.size;
    return n;
  }

  onlineUsers() {
    return [...this.conns.keys()];
  }

  onType(type, handler) {
    this.handlers.set(type, handler);
  }

  handle(username, msg, conn) {
    if (msg.type === 'chat') return this.handleChat(username, msg, conn);
    if (msg.type === 'ack') return this.handleAck(username, msg);
    if (msg.type === 'sync') return this.handleSync(username, msg, conn);
    const extra = this.handlers.get(msg.type);
    if (extra) return extra(username, msg, conn);
    conn.send(M.makeError(`${msg.type} is not accepted here`, msg.id));
  }

  handleChat(username, msg, conn) {
    if (msg.from !== username) return conn.send(M.makeError('from must be your own username', msg.id));

    const message = { id: msg.id, from: username, to: null, groupId: null, body: msg.body, ts: msg.ts ?? Date.now() };
    let recipients;
    if (msg.groupId != null) {
      message.groupId = Number(msg.groupId);
      if (!Number.isInteger(message.groupId) || !this.db.isMember(message.groupId, username)) {
        return conn.send(M.makeError('you are not a member of this group', msg.id));
      }
      recipients = this.db.groupMembers(message.groupId);
    } else {
      if (!this.db.getUser(msg.to)) return conn.send(M.makeError(`no user called ${msg.to}`, msg.id));
      message.to = msg.to;
      recipients = [username, msg.to];
    }

    const result = this.db.storeMessage(message, recipients);
    const own = result.deliveries.find((d) => d.username === username);
    conn.send(M.makeAck(msg.id, own ? own.seq : null));

    if (result.duplicate) {
      this.emit('duplicate', message);
      return;
    }
    this.emit('chat', message);
    for (const d of result.deliveries) {
      this.deliver(d.username, { type: 'chat', ...message, seq: d.seq }, conn, d.username !== username);
    }
  }

  deliver(username, message, except, trackLatency) {
    const set = this.conns.get(username);
    if (!set) return;
    let sent = false;
    for (const c of set) {
      if (c === except) continue;
      c.send(message);
      sent = true;
    }
    if (!sent || !trackLatency) return;
    if (!this.pending.has(username)) this.pending.set(username, new Map());
    const p = this.pending.get(username);
    p.set(message.seq, Date.now());
    if (p.size > MAX_PENDING_PER_USER) p.delete(p.keys().next().value);
  }

  handleAck(username, msg) {
    if (Number.isInteger(msg.seq)) this.ackUpTo(username, msg.seq);
  }

  ackUpTo(username, seq) {
    this.db.markDeliveredUpTo(username, seq);
    const p = this.pending.get(username);
    if (!p) return;
    const now = Date.now();
    for (const [s, sentAt] of p) {
      if (s > seq) continue;
      p.delete(s);
      this.emit('delivered', { username, seq: s, latencyMs: now - sentAt });
    }
  }

  backlog(username, since, limit) {
    return this.db.messagesSince(username, since, limit);
  }

  handleSync(username, msg, conn) {
    let since = msg.since;
    for (;;) {
      const batch = this.backlog(username, since, 500);
      for (const m of batch) conn.send(m);
      if (batch.length < 500) return;
      since = batch[batch.length - 1].seq;
    }
  }
}

function createRouter(db) {
  return new Router(db);
}

module.exports = { createRouter, Router };
