// Protocol A client: WebSocket, reconnect with exponential backoff, sync since the last seq on every (re)connect.
(function () {
  'use strict';
  const C = window.ChatMessage;
  const FIRST_DELAY_MS = 500;
  const MAX_DELAY_MS = 8000;

  function create({ token, getSince, onMessage, onStatus }) {
    let ws = null;
    let stopped = false;
    let online = false;
    let delay = FIRST_DELAY_MS;
    let timer = null;

    function setStatus(status) {
      online = status === 'online';
      onStatus(status);
    }

    function connect() {
      clearTimeout(timer);
      timer = null;
      if (stopped || ws) return;
      setStatus('connecting');
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const sock = new WebSocket(`${scheme}://${location.host}/ws?token=${encodeURIComponent(token)}`);
      ws = sock;

      sock.onopen = () => {
        delay = FIRST_DELAY_MS;
        sock.send(C.encode(C.createMessage('sync', { since: getSince() })));
        setStatus('online');
      };
      sock.onmessage = (ev) => {
        const r = C.decode(ev.data);
        if (r.ok) onMessage(r.msg);
      };
      sock.onclose = () => {
        if (ws === sock) ws = null;
        if (stopped) return;
        setStatus('offline');
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, MAX_DELAY_MS);
      };
      sock.onerror = () => sock.close();
    }

    function reconnectNow() {
      if (stopped || ws) return;
      delay = FIRST_DELAY_MS;
      connect();
    }

    window.addEventListener('online', reconnectNow);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reconnectNow();
    });

    function send(msg) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(C.encode(msg));
    }

    function ack(seq) {
      if (seq > 0) send(C.createMessage('ack', { seq }));
    }

    function stop() {
      stopped = true;
      clearTimeout(timer);
      if (ws) ws.close();
      ws = null;
      online = false;
    }

    return { start: connect, stop, send, ack, isOnline: () => online };
  }

  window.NetWS = { label: 'WebSocket', create };
})();
