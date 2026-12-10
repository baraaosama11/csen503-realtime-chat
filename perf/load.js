// Performance harness: N simulated clients send messages in a ring over WebSocket or long-polling,
// then report ack round-trip time, end-to-end latency, throughput, loss and duplicates (CSV + summary).
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const M = require('../server/protocol/message');

function parseArgs(argv) {
  const opts = { url: 'http://localhost:3000', proto: 'ws', clients: 10, messages: 20, interval: 50, timeout: 30000 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in opts)) throw new Error(`unknown option --${key}`);
    opts[key] = typeof opts[key] === 'number' ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!['ws', 'poll'].includes(opts.proto)) throw new Error('--proto must be ws or poll');
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Watermark {
  constructor() {
    this.last = 0;
    this.seen = new Set();
  }
  mark(seq) {
    if (!Number.isInteger(seq) || seq <= this.last) return;
    this.seen.add(seq);
    while (this.seen.delete(this.last + 1)) this.last++;
  }
}

async function register(base, username) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: M.encode(M.createMessage('register', { from: username, password: 'perf-pass' })),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`register ${username}: ${data.body}`);
  return data.body;
}

function makeClient(opts, username, token, records) {
  const wm = new Watermark();
  const client = { username, received: 0, duplicates: 0, seenIds: new Set() };

  function onMessage(msg, now) {
    if (msg.type === 'ack') {
      wm.mark(msg.seq);
      const r = records.get(msg.id);
      if (r && !r.ackedAt) r.ackedAt = now;
    } else if (msg.type === 'chat') {
      wm.mark(msg.seq);
      if (msg.from === username) return;
      if (client.seenIds.has(msg.id)) {
        client.duplicates++;
        return;
      }
      client.seenIds.add(msg.id);
      client.received++;
      const r = records.get(msg.id);
      if (r) r.receivedAt = now;
    }
  }

  if (opts.proto === 'ws') {
    const wsUrl = `${opts.url.replace(/^http/, 'ws')}/ws?token=${token}`;
    let ackTimer = null;
    client.start = () =>
      new Promise((resolve, reject) => {
        client.ws = new WebSocket(wsUrl);
        client.ws.on('open', resolve);
        client.ws.on('error', reject);
        client.ws.on('message', (data) => {
          const now = Date.now();
          const r = M.decode(data);
          if (!r.ok) return;
          onMessage(r.msg, now);
          if (r.msg.type === 'chat' && !ackTimer) {
            ackTimer = setTimeout(() => {
              ackTimer = null;
              client.ws.send(M.encode(M.createMessage('ack', { seq: wm.last })));
            }, 50);
          }
        });
      });
    client.send = (msg) => client.ws.send(M.encode(msg));
    client.stop = () => client.ws.close();
  } else {
    const headers = { Authorization: `Bearer ${token}` };
    const clientId = M.newId();
    let running = true;
    client.start = async () => {
      let wait = 0;
      (async () => {
        while (running) {
          try {
            const res = await fetch(`${opts.url}/api/poll?since=${wm.last}&client=${clientId}&wait=${wait}`, { headers });
            const list = await res.json();
            const now = Date.now();
            for (const m of list) onMessage(m, now);
            wait = 1;
          } catch {
            await sleep(200);
          }
        }
      })();
    };
    client.send = async (msg) => {
      const res = await fetch(`${opts.url}/api/messages`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: M.encode(msg),
      });
      const now = Date.now();
      for (const m of await res.json()) onMessage(m, now);
    };
    client.stop = () => {
      running = false;
    };
  }
  return client;
}

function stats(values) {
  if (values.length === 0) return { avg: null, p50: null, p95: null, max: null };
  const s = [...values].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { avg: s.reduce((x, y) => x + y, 0) / s.length, p50: at(0.5), p95: at(0.95), max: s[s.length - 1] };
}

const round = (x) => (x == null ? '' : Math.round(x * 10) / 10);

async function run(opts) {
  const runId = Date.now().toString(36);
  const records = new Map();
  console.log(`perf: ${opts.clients} clients x ${opts.messages} messages, every ${opts.interval} ms, protocol ${opts.proto}, server ${opts.url}`);

  const clients = [];
  for (let i = 0; i < opts.clients; i++) {
    const username = `perf_${runId}_${i}`;
    clients.push(makeClient(opts, username, await register(opts.url, username), records));
  }
  await Promise.all(clients.map((c) => c.start()));
  await sleep(300);

  const startedAt = Date.now();
  await Promise.all(
    clients.map(async (c, i) => {
      const to = clients[(i + 1) % clients.length].username;
      for (let k = 0; k < opts.messages; k++) {
        const msg = M.createMessage('chat', { from: c.username, to, body: `perf message ${k} from ${c.username}` });
        records.set(msg.id, { id: msg.id, from: c.username, to, sentAt: msg.ts, bytes: M.byteLength(M.encode(msg)) });
        c.send(msg);
        await sleep(opts.interval);
      }
    }),
  );

  const expected = opts.clients * opts.messages;
  const deadline = Date.now() + opts.timeout;
  const done = () => [...records.values()].filter((r) => r.receivedAt && r.ackedAt).length === expected;
  while (!done() && Date.now() < deadline) await sleep(50);
  clients.forEach((c) => c.stop());

  const rows = [...records.values()];
  const acked = rows.filter((r) => r.ackedAt);
  const received = rows.filter((r) => r.receivedAt);
  const ackRtt = stats(acked.map((r) => r.ackedAt - r.sentAt));
  const e2e = stats(received.map((r) => r.receivedAt - r.sentAt));
  const lastReceive = Math.max(startedAt, ...received.map((r) => r.receivedAt));
  const seconds = Math.max(0.001, (lastReceive - startedAt) / 1000);
  const duplicates = clients.reduce((s, c) => s + c.duplicates, 0);
  const summary = {
    run: runId,
    date: new Date().toISOString(),
    proto: opts.proto,
    clients: opts.clients,
    messages_per_client: opts.messages,
    interval_ms: opts.interval,
    sent: rows.length,
    acked: acked.length,
    received: received.length,
    lost: rows.length - received.length,
    duplicates,
    throughput_msg_s: round(received.length / seconds),
    ack_rtt_avg_ms: round(ackRtt.avg),
    ack_rtt_p95_ms: round(ackRtt.p95),
    e2e_avg_ms: round(e2e.avg),
    e2e_p50_ms: round(e2e.p50),
    e2e_p95_ms: round(e2e.p95),
    e2e_max_ms: round(e2e.max),
  };

  const dir = path.join(__dirname, 'results');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${opts.proto}-${opts.clients}c-${opts.messages}m-${runId}.csv`);
  const lines = ['id,from,to,bytes,sent_at,acked_at,received_at,ack_rtt_ms,e2e_ms'];
  for (const r of rows) {
    lines.push([r.id, r.from, r.to, r.bytes, r.sentAt, r.ackedAt ?? '', r.receivedAt ?? '', r.ackedAt ? r.ackedAt - r.sentAt : '', r.receivedAt ? r.receivedAt - r.sentAt : ''].join(','));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const summaryFile = path.join(dir, 'summary.csv');
  if (!fs.existsSync(summaryFile)) fs.writeFileSync(summaryFile, Object.keys(summary).join(',') + '\n');
  fs.appendFileSync(summaryFile, Object.values(summary).join(',') + '\n');

  console.table(summary);
  console.log(`per-message CSV: ${path.relative(process.cwd(), file)}`);
  console.log(`summary row appended to: ${path.relative(process.cwd(), summaryFile)}`);
  return summary;
}

if (require.main === module) {
  run(parseArgs(process.argv.slice(2))).then(
    (s) => process.exit(s.lost === 0 ? 0 : 1),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}

module.exports = { run, parseArgs, stats, Watermark };
