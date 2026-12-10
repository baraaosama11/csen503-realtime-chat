// Live server metrics: active connections, messages/s, bytes/s in and out, average delivery latency.
const express = require('express');

const HISTORY_SECONDS = 60;
const LATENCY_SAMPLES = 100;

function createMetrics(router, { tickMs = 1000 } = {}) {
  const startedAt = Date.now();
  const totals = { messages: 0, duplicates: 0, bytesIn: 0, bytesOut: 0, delivered: 0 };
  let last = { ...totals };
  let rates = { messagesPerSec: 0, bytesInPerSec: 0, bytesOutPerSec: 0 };
  const latencies = [];
  const history = [];

  router.on('chat', () => totals.messages++);
  router.on('duplicate', () => totals.duplicates++);
  router.on('bytes', ({ dir, n }) => {
    if (dir === 'in') totals.bytesIn += n;
    else totals.bytesOut += n;
  });
  router.on('delivered', ({ latencyMs }) => {
    totals.delivered++;
    latencies.push(latencyMs);
    if (latencies.length > LATENCY_SAMPLES) latencies.shift();
  });

  function tick() {
    const seconds = tickMs / 1000;
    rates = {
      messagesPerSec: (totals.messages - last.messages) / seconds,
      bytesInPerSec: (totals.bytesIn - last.bytesIn) / seconds,
      bytesOutPerSec: (totals.bytesOut - last.bytesOut) / seconds,
    };
    last = { ...totals };
    history.push({ t: Date.now(), connections: router.connectionCount(), ...rates });
    if (history.length > HISTORY_SECONDS) history.shift();
  }
  const timer = setInterval(tick, tickMs);
  timer.unref();

  function averageLatency() {
    if (latencies.length === 0) return null;
    return latencies.reduce((s, x) => s + x, 0) / latencies.length;
  }

  function snapshot() {
    return {
      connections: router.connectionCount(),
      onlineUsers: router.onlineUsers().length,
      ...rates,
      avgLatencyMs: averageLatency(),
      totals: { ...totals },
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      history: [...history],
    };
  }

  function routes() {
    const r = express.Router();
    r.get('/api/metrics', (req, res) => res.json(snapshot()));
    return r;
  }

  function stop() {
    clearInterval(timer);
  }

  return { snapshot, routes, tick, stop };
}

module.exports = { createMetrics };
