// Group chat: create a group (group_create message), list my groups. Delivery itself is done by the router.
const express = require('express');
const M = require('../protocol/message');
const { requireAuth } = require('../auth/routes');

const MAX_NAME = 40;

function createGroups(db, router) {
  function create(creator, name, members) {
    const cleanName = String(name || '').trim();
    if (!cleanName || cleanName.length > MAX_NAME) return { ok: false, error: `group name must be 1-${MAX_NAME} characters` };
    const others = [...new Set(members)].filter((u) => u !== creator);
    if (others.length === 0) return { ok: false, error: 'add at least one other member' };
    const missing = others.filter((u) => !db.getUser(u));
    if (missing.length) return { ok: false, error: `no such user: ${missing.join(', ')}` };
    const id = db.createGroup(cleanName, creator, others);
    return { ok: true, group: { id, name: cleanName, members: db.groupMembers(id) } };
  }

  router.onType('group_create', (username, msg, conn) => {
    if (msg.from !== username) return conn.send(M.makeError('from must be your own username', msg.id));
    const result = create(username, msg.body, msg.members);
    if (!result.ok) return conn.send(M.makeError(result.error, msg.id));
    const ack = M.makeAck(msg.id, null);
    ack.groupId = result.group.id;
    ack.body = result.group.name;
    conn.send(ack);
    router.emit('group', result.group);
  });

  function routes(auth) {
    const r = express.Router();
    r.get('/api/groups', requireAuth(auth), (req, res) => res.json({ groups: db.groupsFor(req.user) }));
    return r;
  }

  return { create, routes };
}

module.exports = { createGroups };
