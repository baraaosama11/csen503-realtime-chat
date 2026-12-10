// Protocol B client: HTTP long-polling. One GET /api/poll is always open; sends are separate POSTs.
(function () {
  'use strict';
  const C = window.ChatMessage;
  const FIRST_DELAY_MS = 500;
  const MAX_DELAY_MS = 8000;

  function create({ token, getSince, onMessage, onStatus }) {
    const clientId = C.newId();
    const auth = { Authorization: `Bearer ${token}` };
    let stopped = false;
    let online = false;
    let controller = null;

    function setStatus(status) {
      if (status === 'online' && online) return;
      online = status === 'online';
      onStatus(status);
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function loop() {
      let delay = FIRST_DELAY_MS;
      let wait = 0;
      setStatus('connecting');
      while (!stopped) {
        controller = new AbortController();
        try {
          const url = `/api/poll?since=${getSince()}&client=${clientId}&wait=${wait}`;
          const res = await fetch(url, { headers: auth, signal: controller.signal, cache: 'no-store' });
          if (res.status === 401) {
            setStatus('offline');
            return;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const list = await res.json();
          setStatus('online');
          delay = FIRST_DELAY_MS;
          wait = 1;
          for (const m of list) if (!C.validate(m)) onMessage(m);
        } catch {
          if (stopped) return;
          wait = 0;
          setStatus('offline');
          await sleep(delay);
          delay = Math.min(delay * 2, MAX_DELAY_MS);
        }
      }
    }

    async function send(msg) {
      if (!online) return;
      try {
        const res = await fetch('/api/messages', {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: C.encode(msg),
        });
        const replies = await res.json();
        for (const m of replies) onMessage(m);
      } catch {
        // The outbox in ui.js retries messages that were not acked.
      }
    }

    function stop() {
      stopped = true;
      online = false;
      if (controller) controller.abort();
    }

    return { start: loop, stop, send, ack: () => {}, isOnline: () => online };
  }

  window.NetPoll = { label: 'Long-polling', create };
})();
