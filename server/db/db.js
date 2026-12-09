// SQLite storage: users, sessions, groups, messages and one delivery row (with seq) per recipient.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  username      TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES chat_groups(id),
  username TEXT NOT NULL REFERENCES users(username),
  PRIMARY KEY (group_id, username)
);
CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  from_user   TEXT NOT NULL,
  to_user     TEXT,
  group_id    INTEGER,
  body        TEXT NOT NULL,
  ts          INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  username     TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  message_id   TEXT NOT NULL REFERENCES messages(id),
  delivered_at INTEGER,
  PRIMARY KEY (username, seq),
  UNIQUE (username, message_id)
);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);

  const q = {
    insertUser: db.prepare('INSERT OR IGNORE INTO users (username, password_hash, created_at) VALUES (?, ?, ?)'),
    getUser: db.prepare('SELECT username, password_hash AS passwordHash FROM users WHERE username = ?'),
    listUsers: db.prepare('SELECT username FROM users ORDER BY username'),
    insertSession: db.prepare('INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)'),
    sessionUser: db.prepare('SELECT username FROM sessions WHERE token = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
    insertGroup: db.prepare('INSERT INTO chat_groups (name, created_by, created_at) VALUES (?, ?, ?)'),
    insertMember: db.prepare('INSERT OR IGNORE INTO group_members (group_id, username) VALUES (?, ?)'),
    groupMembers: db.prepare('SELECT username FROM group_members WHERE group_id = ? ORDER BY username'),
    isMember: db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND username = ?'),
    groupsFor: db.prepare(`SELECT g.id, g.name, g.created_by AS createdBy FROM chat_groups g
                           JOIN group_members m ON m.group_id = g.id WHERE m.username = ? ORDER BY g.id`),
    findMessage: db.prepare('SELECT id FROM messages WHERE id = ?'),
    insertMessage: db.prepare(`INSERT INTO messages (id, from_user, to_user, group_id, body, ts, received_at)
                               VALUES (?, ?, ?, ?, ?, ?, ?)`),
    nextSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM deliveries WHERE username = ?'),
    insertDelivery: db.prepare('INSERT INTO deliveries (username, seq, message_id) VALUES (?, ?, ?)'),
    deliveriesOf: db.prepare('SELECT username, seq FROM deliveries WHERE message_id = ? ORDER BY username'),
    markDeliveredUpTo: db.prepare('UPDATE deliveries SET delivered_at = ? WHERE username = ? AND seq <= ? AND delivered_at IS NULL'),
    since: db.prepare(`SELECT d.seq, m.id, m.from_user, m.to_user, m.group_id, m.body, m.ts
                       FROM deliveries d JOIN messages m ON m.id = d.message_id
                       WHERE d.username = ? AND d.seq > ? ORDER BY d.seq LIMIT ?`),
  };

  const toChat = (row) => ({
    type: 'chat',
    id: row.id,
    seq: row.seq,
    from: row.from_user,
    to: row.to_user,
    groupId: row.group_id,
    body: row.body,
    ts: row.ts,
  });

  const createGroupTx = db.transaction((name, createdBy, members) => {
    const id = Number(q.insertGroup.run(name, createdBy, Date.now()).lastInsertRowid);
    for (const u of new Set([createdBy, ...members])) q.insertMember.run(id, u);
    return id;
  });

  const storeMessageTx = db.transaction((msg, recipients) => {
    if (q.findMessage.get(msg.id)) return { duplicate: true, deliveries: q.deliveriesOf.all(msg.id) };
    q.insertMessage.run(msg.id, msg.from, msg.to ?? null, msg.groupId ?? null, msg.body, msg.ts, Date.now());
    const deliveries = [];
    for (const username of new Set(recipients)) {
      const { seq } = q.nextSeq.get(username);
      q.insertDelivery.run(username, seq, msg.id);
      deliveries.push({ username, seq });
    }
    return { duplicate: false, deliveries };
  });

  return {
    raw: db,
    createUser: (username, passwordHash) => q.insertUser.run(username, passwordHash, Date.now()).changes === 1,
    getUser: (username) => q.getUser.get(username) || null,
    listUsers: () => q.listUsers.all().map((r) => r.username),
    createSession: (token, username) => q.insertSession.run(token, username, Date.now()),
    sessionUser: (token) => q.sessionUser.get(token)?.username || null,
    deleteSession: (token) => q.deleteSession.run(token),
    createGroup: (name, createdBy, members) => createGroupTx(name, createdBy, members),
    groupMembers: (groupId) => q.groupMembers.all(groupId).map((r) => r.username),
    isMember: (groupId, username) => !!q.isMember.get(groupId, username),
    groupsFor: (username) => q.groupsFor.all(username).map((g) => ({ ...g, members: q.groupMembers.all(g.id).map((r) => r.username) })),
    storeMessage: (msg, recipients) => storeMessageTx(msg, recipients),
    markDeliveredUpTo: (username, seq) => q.markDeliveredUpTo.run(Date.now(), username, seq).changes,
    messagesSince: (username, since, limit = 1000) => q.since.all(username, since, limit).map(toChat),
    close: () => db.close(),
  };
}

module.exports = { openDb };
