# csen503-realtime-chat

Real-time client-server messaging for GUC CSEN503 (Communication Networks), Winter 2026.
One laptop runs the server; each phone opens the chat page served by the laptop over the same Wi-Fi
or the laptop's hotspot. No app install on the phones.

## Features

- **Two protocols, same JSON message format**
  - **A: WebSocket.** One persistent full-duplex TCP connection, one JSON message per frame.
  - **B: HTTP long-polling.** `POST /api/messages` sends; `GET /api/poll?since=<seq>` stays open until a new message arrives or 25 s pass.
  - Switch on the login screen, by adding `?proto=poll` / `?proto=ws` to the URL, or by tapping the protocol label while logged in.
- **Reliable delivery**
  - The sender's client gives every message an id, and the server drops repeated ids, so there are no duplicates.
  - The server stores each message in SQLite *before* acknowledging it, so a restart loses no accepted message.
  - Every recipient has its own sequence number (`seq`). On reconnect the client asks for everything after its last contiguous `seq`, so nothing is lost and nothing arrives twice.
  - Messages without an ACK are retransmitted every 3 s.
  - Heartbeat: a WebSocket ping every 5 s; dead sockets are dropped within 10 s.
- **Accounts:** register and log in. Passwords are bcrypt-hashed; sessions are tokens stored in the database. Logging in on a second device shows the full history.
- **Group chat:** groups of 3 or more. Every member gets each message once, including members who were offline. Group messages never appear in one-to-one chats.
- **Live metrics** at `/metrics.html`: active connections, users online, messages/s, bytes in and out per second, and average delivery latency.

## Requirements

- Node.js 20 or newer (tested on Node 26): <https://nodejs.org>
- Windows, macOS or Linux laptop; phones with any modern browser

## Run it

```bash
npm install
npm start
```

The server listens on `0.0.0.0:3000` and prints the laptop's LAN address and a QR code. Scan the
QR code with each phone, register an account and start chatting.

On Windows, allow the port through the firewall once (PowerShell **as Administrator**):

```powershell
New-NetFirewallRule -DisplayName "CSEN503 Chat" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow
```

Use the laptop's own hotspot if the phones cannot reach it: many Wi-Fi networks (e.g. campus Wi-Fi)
block devices from talking to each other (client isolation).

| Setting | How |
|---|---|
| Port | `PORT=3001 npm start` (PowerShell: `$env:PORT=3001; npm start`) |
| Database file | `DB_FILE=path/to/chat.db npm start` (default `data/chat.db`) |
| Start from an empty database | stop the server and delete the `data/` folder |

## Tests

```bash
npm test
```

Runs every `*.test.js` with Node's built-in test runner. The tests cover:
- the message format
- the database
- login
- the router: seq numbers, ACKs, duplicate removal and sync
- both transports, end to end over real sockets, including heartbeat, reconnect sync and server restart
- groups, metrics and the performance harness

## Performance tests

With the server running:

```bash
npm run perf -- --clients 10 --messages 50 --interval 20 --proto ws
npm run perf -- --clients 10 --messages 50 --interval 20 --proto poll
```

Each run writes a per-message CSV to `perf/results/` and adds one line to `perf/results/summary.csv`.
That line records messages sent, acked and received, loss, duplicates, throughput, ACK round-trip time,
and end-to-end latency (average, p50, p95, max). Point `--url http://<laptop-ip>:3000` at the
laptop to measure over Wi-Fi.

## Message format

```json
{ "type": "chat|ack|sync|login|register|group_create|error",
  "id": "<uuid made by the sender's client>",
  "seq": 42,
  "from": "mostafa", "to": "zeina", "groupId": null,
  "body": "text",
  "ts": 1765280000000 }
```

Extra fields: `since` on `sync`, `password` on `login`/`register`, `members` on `group_create`.

## Project layout

```
server/
  index.js            start-up: Express app, LAN IP + QR
  net/lan.js          finds the LAN address, prints the QR code
  protocol/message.js shared message format (also served to the browser)
  core/router.js      delivery: store before ack, seq per recipient, dedup, fan-out, sync
  transport/ws.js     Protocol A: WebSocket + heartbeat
  transport/poll.js   Protocol B: HTTP long-polling
  db/db.js            SQLite schema and queries
  auth/               register/login (bcrypt), session tokens
  groups/groups.js    group creation and listing
  metrics/metrics.js  live counters and rates
client/
  index.html, css/, js/ui.js, js/net-ws.js, js/net-poll.js, metrics.html
perf/load.js          load generator, CSV results
docs/report.pdf       design document
```

## Team

| Role | Member | Parts |
|---|---|---|
| R1 | Mostafa | database, registration/login, history, group chat, metrics |
| R2 | Baraa Samy | server core, WebSocket transport, delivery/ACK/dedup/sync, heartbeat, network setup |
| R3 | Baraa Osama | message format, Protocol B (long-polling), protocol switch |
| R4 | Zeina | phone client UI, reconnect logic, performance harness, README and report |
