// Registration and login: bcrypt-hashed passwords, random session tokens stored in the DB.
const crypto = require('crypto');
const bcrypt = require('bcrypt');

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,20}$/;
const MIN_PASSWORD = 4;
const BCRYPT_ROUNDS = 10;

function createAuth(db) {
  function newSession(username) {
    const token = crypto.randomBytes(24).toString('hex');
    db.createSession(token, username);
    return token;
  }

  async function register(username, password) {
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
      return { ok: false, error: 'username must be 3-20 letters, digits, _ . or -' };
    }
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
      return { ok: false, error: `password must be at least ${MIN_PASSWORD} characters` };
    }
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    if (!db.createUser(username, hash)) return { ok: false, error: 'username already taken' };
    return { ok: true, username, token: newSession(username) };
  }

  async function login(username, password) {
    const user = typeof username === 'string' ? db.getUser(username) : null;
    const match = user && typeof password === 'string' && (await bcrypt.compare(password, user.passwordHash));
    if (!match) return { ok: false, error: 'wrong username or password' };
    return { ok: true, username: user.username, token: newSession(user.username) };
  }

  function userForToken(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    return db.sessionUser(token);
  }

  function logout(token) {
    db.deleteSession(token);
  }

  return { register, login, userForToken, logout };
}

module.exports = { createAuth, USERNAME_RE };
