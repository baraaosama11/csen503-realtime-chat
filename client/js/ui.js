// Phone client: login/register, conversation list, chat view, outbox with retransmit, seq watermark for sync.
(function () {
  'use strict';
  const C = window.ChatMessage;
  const $ = (id) => document.getElementById(id);
  const RETRY_MS = 3000;
  const VIEWS = ['login-view', 'list-view', 'chat-view', 'group-view'];

  const state = {
    me: localStorage.getItem('chat.user'),
    token: localStorage.getItem('chat.token'),
    users: [],
    groups: [],
    messages: new Map(),
    pending: new Map(),
    received: new Set(),
    lastSeq: 0,
    open: null,
    unread: new Map(),
    groupRequest: null,
    net: null,
    ackTimer: null,
    lastRefresh: 0,
    refreshTimer: null,
  };

  function show(view) {
    for (const v of VIEWS) $(v).hidden = v !== view;
    $('topbar').hidden = view === 'login-view';
  }

  async function api(path, options = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    try {
      const res = await fetch(path, { ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && state.token) logout();
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: { body: 'cannot reach the server' } };
    }
  }

  function protocol() {
    const fromUrl = new URLSearchParams(location.search).get('proto');
    if (fromUrl === 'poll' || fromUrl === 'ws') localStorage.setItem('chat.proto', fromUrl);
    return localStorage.getItem('chat.proto') === 'poll' ? 'poll' : 'ws';
  }

  function chooseNet() {
    return protocol() === 'poll' ? window.NetPoll : window.NetWS;
  }

  function switchProtocol() {
    const next = protocol() === 'poll' ? 'ws' : 'poll';
    localStorage.setItem('chat.proto', next);
    $('proto').value = next;
    if (location.search.includes('proto=')) history.replaceState(null, '', location.pathname);
    if (state.token) startSession();
  }

  async function login(action) {
    $('login-error').textContent = '';
    const msg = C.createMessage(action, { from: $('username').value.trim(), password: $('password').value });
    const err = C.validate(msg);
    if (err) {
      $('login-error').textContent = err;
      return;
    }
    const { ok, data } = await api(`/api/${action}`, { method: 'POST', body: C.encode(msg) });
    if (!ok) {
      $('login-error').textContent = data.body || 'failed';
      return;
    }
    state.me = data.to;
    state.token = data.body;
    localStorage.setItem('chat.user', state.me);
    localStorage.setItem('chat.token', state.token);
    $('password').value = '';
    startSession();
  }

  async function startSession() {
    const me = await api('/api/me');
    if (!me.ok) {
      if (me.status !== 401) setTimeout(startSession, 2000);
      return;
    }
    resetChats();
    $('me').textContent = state.me;
    show('list-view');
    await refreshDirectory(true);
    const Net = chooseNet();
    $('proto-label').textContent = Net.label;
    state.net = Net.create({ token: state.token, getSince: () => state.lastSeq, onMessage, onStatus });
    state.net.start();
  }

  function resetChats() {
    if (state.net) state.net.stop();
    state.net = null;
    state.messages.clear();
    state.pending.clear();
    state.received.clear();
    state.unread.clear();
    state.lastSeq = 0;
    state.open = null;
  }

  function logout() {
    if (state.token) fetch('/api/logout', { method: 'POST', headers: { Authorization: `Bearer ${state.token}` } }).catch(() => {});
    resetChats();
    state.token = null;
    state.me = null;
    localStorage.removeItem('chat.token');
    localStorage.removeItem('chat.user');
    show('login-view');
  }

  async function refreshDirectory(force) {
    const wait = state.lastRefresh + 2000 - Date.now();
    if (!force && wait > 0) {
      if (!state.refreshTimer) {
        state.refreshTimer = setTimeout(() => {
          state.refreshTimer = null;
          refreshDirectory(true);
        }, wait);
      }
      return;
    }
    state.lastRefresh = Date.now();
    const [users, groups] = await Promise.all([api('/api/users'), api('/api/groups')]);
    if (users.ok) state.users = users.data.users.filter((u) => u !== state.me);
    if (groups.ok) state.groups = groups.data.groups;
    render();
  }

  function onStatus(status) {
    const el = $('status');
    el.textContent = status;
    el.className = `status ${status}`;
    if (status === 'online') resendPending(true);
  }

  function onMessage(msg) {
    if (msg.type === 'chat') onChat(msg);
    else if (msg.type === 'ack') onAck(msg);
    else if (msg.type === 'error') onError(msg);
  }

  function markSeq(seq) {
    if (!Number.isInteger(seq) || seq <= state.lastSeq) return;
    state.received.add(seq);
    while (state.received.delete(state.lastSeq + 1)) state.lastSeq++;
  }

  function scheduleAck() {
    if (state.ackTimer) return;
    state.ackTimer = setTimeout(() => {
      state.ackTimer = null;
      if (state.net) state.net.ack(state.lastSeq);
    }, 50);
  }

  function convKey(msg) {
    if (msg.groupId != null) return `g:${msg.groupId}`;
    return `u:${msg.from === state.me ? msg.to : msg.from}`;
  }

  function onChat(msg) {
    markSeq(msg.seq);
    const known = state.messages.has(msg.id);
    state.pending.delete(msg.id);
    state.messages.set(msg.id, { ...msg, status: 'sent' });
    scheduleAck();
    if (!known && msg.from !== state.me && (!state.open || state.open.key !== convKey(msg))) {
      state.unread.set(convKey(msg), (state.unread.get(convKey(msg)) || 0) + 1);
    }
    const unknownGroup = msg.groupId != null && !state.groups.some((g) => g.id === msg.groupId);
    const unknownUser = msg.from !== state.me && !state.users.includes(msg.from);
    if (unknownGroup || unknownUser) refreshDirectory();
    render();
  }

  function onAck(msg) {
    if (msg.id === state.groupRequest) {
      state.groupRequest = null;
      refreshDirectory(true).then(() => {
        const g = state.groups.find((x) => x.id === msg.groupId);
        if (g) openChat({ key: `g:${g.id}`, kind: 'group', id: g.id, title: g.name });
      });
      return;
    }
    const p = state.pending.get(msg.id);
    if (!p) return;
    state.pending.delete(msg.id);
    markSeq(msg.seq);
    const m = state.messages.get(msg.id);
    if (m) {
      m.status = 'sent';
      m.seq = msg.seq;
    }
    render();
  }

  function onError(msg) {
    if (msg.id === state.groupRequest) {
      state.groupRequest = null;
      $('group-error').textContent = msg.body;
      return;
    }
    if (state.pending.delete(msg.id)) {
      const m = state.messages.get(msg.id);
      if (m) {
        m.status = 'failed';
        m.error = msg.body;
      }
      render();
    }
  }

  function sendChat(body) {
    const o = state.open;
    const target = o.kind === 'group' ? { groupId: o.id } : { to: o.id };
    const msg = C.createMessage('chat', { from: state.me, body, ...target });
    state.messages.set(msg.id, { ...msg, status: 'sending' });
    state.pending.set(msg.id, { msg, lastSent: Date.now() });
    state.net.send(msg);
    render();
  }

  function resendPending(force) {
    if (!state.net) return;
    const now = Date.now();
    for (const p of state.pending.values()) {
      if (force === true || now - p.lastSent >= RETRY_MS) {
        p.lastSent = now;
        state.net.send(p.msg);
      }
    }
  }

  function openChat(conv) {
    state.open = conv;
    state.unread.delete(conv.key);
    $('chat-title').textContent = conv.title;
    show('chat-view');
    render();
    const list = $('messages');
    list.scrollTop = list.scrollHeight;
  }

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }

  function lastMessageOf(key) {
    let last = null;
    for (const m of state.messages.values()) if (convKey(m) === key && (!last || m.ts >= last.ts)) last = m;
    return last;
  }

  function listItem(conv, list) {
    const last = lastMessageOf(conv.key);
    const li = el('li');
    li.append(el('span', 'name', conv.title));
    li.append(el('span', 'preview', last ? `${last.from === state.me ? 'You' : last.from}: ${last.body}` : ''));
    const n = state.unread.get(conv.key);
    if (n) li.append(el('span', 'badge', String(n)));
    li.addEventListener('click', () => openChat(conv));
    list.append(li);
    return last ? last.ts : 0;
  }

  function renderList(listId, convs, emptyText) {
    const list = $(listId);
    list.replaceChildren();
    const sorted = convs
      .map((c) => ({ c, ts: lastMessageOf(c.key)?.ts || 0 }))
      .sort((a, b) => b.ts - a.ts || a.c.title.localeCompare(b.c.title));
    for (const { c } of sorted) listItem(c, list);
    if (sorted.length === 0) list.append(el('li', 'empty', emptyText));
  }

  function renderChat() {
    if (!state.open) return;
    const list = $('messages');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const msgs = [...state.messages.values()]
      .filter((m) => convKey(m) === state.open.key)
      .sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.ts - b.ts);
    list.replaceChildren();
    for (const m of msgs) {
      const mine = m.from === state.me;
      const li = el('li', `msg${mine ? ' mine' : ''}${m.status === 'failed' ? ' failed' : ''}`);
      if (state.open.kind === 'group' && !mine) li.append(el('span', 'who', m.from));
      li.append(document.createTextNode(m.body));
      const time = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const mark = !mine ? '' : m.status === 'sending' ? ' …' : m.status === 'failed' ? ` ✗ ${m.error}` : ' ✓';
      li.append(el('span', 'meta', time + mark));
      list.append(li);
    }
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function render() {
    const groups = state.groups.map((g) => ({ key: `g:${g.id}`, kind: 'group', id: g.id, title: g.name }));
    const users = state.users.map((u) => ({ key: `u:${u}`, kind: 'user', id: u, title: u }));
    renderList('group-list', groups, 'No groups yet');
    renderList('user-list', users, 'Nobody else has registered yet');
    renderChat();
  }

  function openGroupForm() {
    $('group-error').textContent = '';
    $('group-name').value = '';
    const list = $('member-picks');
    list.replaceChildren();
    for (const u of state.users) {
      const li = el('li');
      const label = el('label');
      const box = el('input');
      box.type = 'checkbox';
      box.value = u;
      label.append(box, document.createTextNode(u));
      li.append(label);
      list.append(li);
    }
    show('group-view');
  }

  function createGroup() {
    const members = [...$('member-picks').querySelectorAll('input:checked')].map((b) => b.value);
    const msg = C.createMessage('group_create', { from: state.me, body: $('group-name').value.trim(), members });
    const err = C.validate(msg);
    if (err) {
      $('group-error').textContent = err;
      return;
    }
    if (!state.net || !state.net.isOnline()) {
      $('group-error').textContent = 'You are offline, try again when connected';
      return;
    }
    state.groupRequest = msg.id;
    state.net.send(msg);
  }

  $('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    login(e.submitter && e.submitter.dataset.action === 'register' ? 'register' : 'login');
  });
  $('send-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('message-input');
    const body = input.value.trim();
    if (!body || !state.open || !state.net) return;
    sendChat(body);
    input.value = '';
  });
  $('back-btn').addEventListener('click', () => {
    state.open = null;
    show('list-view');
    render();
  });
  $('logout-btn').addEventListener('click', logout);
  $('proto').value = protocol();
  $('proto').addEventListener('change', () => localStorage.setItem('chat.proto', $('proto').value));
  $('proto-label').addEventListener('click', switchProtocol);
  $('new-group-btn').addEventListener('click', openGroupForm);
  $('group-back').addEventListener('click', () => show('list-view'));
  $('group-form').addEventListener('submit', (e) => {
    e.preventDefault();
    createGroup();
  });

  setInterval(resendPending, 1000);
  setInterval(() => state.net && refreshDirectory(), 15000);

  if (state.token && state.me) startSession();
  else show('login-view');
})();
