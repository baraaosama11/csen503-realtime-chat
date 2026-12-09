// HTTP endpoints for register/login (body = a normal register/login message) and the token check.
const express = require('express');
const M = require('../protocol/message');

function tokenFrom(req) {
  const header = req.get('authorization') || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  return typeof req.query.token === 'string' ? req.query.token : null;
}

function requireAuth(auth) {
  return (req, res, next) => {
    const username = auth.userForToken(tokenFrom(req));
    if (!username) return res.status(401).json(M.makeError('not logged in'));
    req.user = username;
    req.token = tokenFrom(req);
    next();
  };
}

function authRoutes(auth, db) {
  const router = express.Router();

  function handle(type, action, failStatus) {
    return async (req, res, next) => {
      try {
        const msg = req.body;
        const err = M.validate(msg) || (msg.type !== type ? `expected a ${type} message` : null);
        if (err) return res.status(400).json(M.makeError(err, msg && msg.id));
        const result = await action(msg.from, msg.password);
        if (!result.ok) return res.status(failStatus).json(M.makeError(result.error, msg.id));
        const ack = M.makeAck(msg.id, null);
        ack.to = result.username;
        ack.body = result.token;
        res.json(ack);
      } catch (e) {
        next(e);
      }
    };
  }

  router.post('/api/register', handle('register', auth.register, 409));
  router.post('/api/login', handle('login', auth.login, 401));

  const authed = requireAuth(auth);
  router.get('/api/me', authed, (req, res) => res.json({ username: req.user }));
  router.post('/api/logout', authed, (req, res) => {
    auth.logout(req.token);
    res.json({ ok: true });
  });
  router.get('/api/users', authed, (req, res) => res.json({ users: db.listUsers() }));

  return router;
}

module.exports = { authRoutes, requireAuth, tokenFrom };
