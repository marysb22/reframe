// Chat 2027 load test -- N concurrent users against the LOCAL dev server.
// Not part of the regular suite (tests/run-all.js); run by hand:
//
//   node tests/perf/chat-load.js --users 50  [--messages 10] [--interval 2000] [--out report.json]
//
// Scenario per user (all at once, real HTTP + real socket.io websockets):
//   1. connect a socket, GET /api/chat/conversations, open the partner chat
//      and GET its first page of history;
//   2. send --messages messages, one every --interval ms (random jitter),
//      each with a clientMsgId; 1 in 10 goes to the shared group room
//      (min(users, 50) members), the rest to the user's 1:1 partner;
//   3. on every received "chat:message", POST /read for that conversation
//      (as an open chat window would);
//   4. at the end, GET /api/chat/conversations again.
// Pairs alternate between System A (ToT <-> trainee, chats/messages) and
// System B (trainee <-> trainee direct room), so both stores are loaded.
//
// Measured: HTTP latency per endpoint, end-to-end delivery latency (send
// start -> recipient socket event), lost / duplicated deliveries, errors.
// Fixtures use the ZZPF prefix and are deleted at the end.

const http = require("http");
const os = require("os");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");
const cfg = require(path.join(__dirname, "..", "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "..", "src", "db"));

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const USERS = Number(arg("users", 50));
const MESSAGES = Number(arg("messages", 10));
const INTERVAL = Number(arg("interval", 2000));
const OUT = arg("out", null);
const HOST = "http://localhost:3000";
const P = "ZZPF";
const agent = new http.Agent({ keepAlive: true, maxSockets: 1024 });

function request(method, p, token, body) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const t0 = process.hrtime.bigint();
    const req = http.request(HOST + "/api" + p, {
      method, agent,
      headers: { Authorization: `Bearer ${token}`, ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        let j = null;
        try { j = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, body: j, ms });
      });
    });
    req.on("error", (e) => resolve({ status: 0, body: { error: e.message }, ms: Number(process.hrtime.bigint() - t0) / 1e6 }));
    if (payload) req.write(payload);
    req.end();
  });
}

const samples = {};
const record = (name, ms) => (samples[name] = samples[name] || []).push(ms);
const errors = {};
const err = (name) => (errors[name] = (errors[name] || 0) + 1);
function pct(list, p) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] * 10) / 10;
}
const stats = (list) => ({ n: list.length, p50: pct(list, 50), p95: pct(list, 95), p99: pct(list, 99), max: list.length ? Math.round(Math.max(...list) * 10) / 10 : null });

async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${P}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM chats WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM chat_rooms WHERE created_by IN (?)", [ids]);
    await pool.query("DELETE FROM chat_rooms WHERE id IN (SELECT room_id FROM (SELECT room_id FROM chat_room_members WHERE user_id IN (?)) x)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?) AND supervisor_type = 'in_training'", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE ?", [`${P}%`]);
}

async function setup() {
  await cleanup();
  const g = (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${P} Load Group`])).insertId;
  const mtCred = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', 'supervisor', 'active')", [`${P}MT`])).insertId;
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [mtCred, `${P} Master`, g]);
  const users = [];
  for (let i = 0; i < USERS; i++) {
    // Pair k = users 2k and 2k+1. Even pairs: ToT <-> trainee (System A). Odd pairs: trainee <-> trainee (System B).
    const pair = Math.floor(i / 2);
    const isTot = pair % 2 === 0 && i % 2 === 0;
    const code = `${P}${String(i).padStart(4, "0")}`;
    const id = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, isTot ? "supervisor" : "trainee"])).insertId;
    if (isTot) await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, 'in_training', ?, ?)", [id, `${P} User ${i}`, g, mtCred]);
    else await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `${P} User ${i}`, g]);
    users.push({ i, id, role: isTot ? "supervisor" : "trainee", token: jwt.sign({ id, role: isTot ? "supervisor" : "trainee" }, cfg.jwtSecret, { expiresIn: "2h" }) });
  }
  for (let k = 0; k + 1 < users.length; k += 2) {
    users[k].partner = users[k + 1];
    users[k + 1].partner = users[k];
    if (users[k].role === "supervisor") await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [users[k].id, users[k + 1].id]);
  }
  // Shared group room: the Master Trainer + the first min(USERS, 50) users.
  const mtToken = jwt.sign({ id: mtCred, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "2h" });
  const groupMembers = users.slice(0, Math.min(USERS, 50));
  const room = await request("POST", "/chat-rooms", mtToken, { name: `${P} Cohort`, memberIds: groupMembers.map((u) => u.id) });
  if (room.status !== 201) throw new Error("group create failed: " + JSON.stringify(room.body));
  groupMembers.forEach((u) => (u.group = `room:${room.body.id}`));
  // Resolve each pair's conversation key once (as the first "open" would).
  for (const u of users) {
    if (!u.partner || u.key) continue;
    const r = await request("POST", "/chat/open", u.token, { userId: u.partner.id });
    if (r.status !== 200) throw new Error("open failed: " + JSON.stringify(r.body));
    u.key = r.body.key;
    u.partner.key = r.body.key;
  }
  return { users, groupSize: groupMembers.length };
}

function connect(u) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const s = io(HOST, { auth: { token: u.token }, transports: ["websocket"], forceNew: true, reconnection: false });
    const timer = setTimeout(() => reject(new Error("connect timeout")), 20000);
    s.on("connect", () => { clearTimeout(timer); record("socket connect", Date.now() - t0); resolve(s); });
    s.on("connect_error", (e) => { clearTimeout(timer); reject(e); });
  });
}

async function main() {
  console.log(`Setting up ${USERS} users (ZZPF)...`);
  const { users, groupSize } = await setup();
  const expected = new Map(); // clientMsgId -> number of recipients expected
  const received = new Map(); // `${userId}|${clientMsgId}` -> count
  const sentAt = new Map(); // clientMsgId -> ms timestamp at send start
  let sockets = [];
  const started = Date.now();
  try {
    sockets = await Promise.all(users.map(connect));
    users.forEach((u, idx) => {
      const s = sockets[idx];
      s.on("chat:message", ({ conversation, message }) => {
        if (message.mine) return;
        const k = `${u.id}|${message.clientMsgId}`;
        received.set(k, (received.get(k) || 0) + 1);
        const t = sentAt.get(message.clientMsgId);
        if (t) record("delivery (send -> recipient socket)", Date.now() - t);
        // Like scripts/chat.js: reads for one conversation are combined (250 ms).
        u.readUpTo = u.readUpTo || {};
        u.readTimers = u.readTimers || {};
        u.readUpTo[conversation] = Math.max(u.readUpTo[conversation] || 0, message.id);
        clearTimeout(u.readTimers[conversation]);
        u.readTimers[conversation] = setTimeout(() => {
          request("POST", `/chat/conversations/${conversation}/read`, u.token, { upTo: u.readUpTo[conversation] }).then((r) => {
            record("POST read", r.ms);
            if (r.status !== 200) err(`read ${r.status}`);
          });
        }, 250);
      });
    });
    console.log("All sockets connected. Running scenario...");
    await Promise.all(users.map(async (u) => {
      const list = await request("GET", "/chat/conversations", u.token);
      record("GET conversations", list.ms);
      if (list.status !== 200) err(`list ${list.status}`);
      const hist = await request("GET", `/chat/conversations/${u.key}/messages?limit=40`, u.token);
      record("GET messages (page)", hist.ms);
      if (hist.status !== 200) err(`history ${hist.status}`);
      for (let m = 0; m < MESSAGES; m++) {
        await new Promise((r) => setTimeout(r, INTERVAL * (0.5 + Math.random())));
        const toGroup = u.group && m % 10 === 9;
        const key = toGroup ? u.group : u.key;
        const clientMsgId = `zzpf-${u.id}-${m}-${Date.now()}`;
        expected.set(clientMsgId, toGroup ? groupSize : 1); // group: every other member + the MT (offline) -> members online
        sentAt.set(clientMsgId, Date.now());
        const r = await request("POST", `/chat/conversations/${key}/messages`, u.token, { content: `load ${u.i}/${m} at ${Date.now()}`, clientMsgId });
        record(toGroup ? "POST message (group)" : "POST message (1:1)", r.ms);
        if (r.status !== 201) { err(`send ${r.status}`); expected.delete(clientMsgId); }
      }
      const end = await request("GET", "/chat/conversations", u.token);
      record("GET conversations", end.ms);
    }));
    // Let the last deliveries arrive: wait until nothing new for 3 s (max 30 s).
    let last = -1;
    for (let t = 0; t < 30 && last !== received.size; t += 3) {
      last = received.size;
      await new Promise((r) => setTimeout(r, 3000));
    }
  } finally {
    sockets.forEach((s) => s.close());
  }
  // Deliveries: 1:1 -> exactly 1 recipient; group -> every other ONLINE member (all group members are online here).
  let lost = 0;
  let dupes = 0;
  let deliveredTotal = 0;
  for (const [cid, n] of expected) {
    const sender = Number(cid.split("-")[1]);
    const targets = n === 1
      ? [users.find((u) => u.id === sender).partner.id]
      : users.filter((u) => u.group && u.id !== sender).map((u) => u.id);
    for (const t of targets) {
      const c = received.get(`${t}|${cid}`) || 0;
      deliveredTotal += c ? 1 : 0;
      if (!c) lost++;
      if (c > 1) dupes += c - 1;
    }
  }
  const { rows: dbRows } = await pool.query(
    `SELECT (SELECT COUNT(*) FROM messages WHERE client_msg_id LIKE 'zzpf-%') + (SELECT COUNT(*) FROM chat_room_messages WHERE client_msg_id LIKE 'zzpf-%') AS n`
  );
  const report = {
    when: new Date().toISOString(),
    conditions: {
      users: USERS, messagesPerUser: MESSAGES, intervalMs: `${INTERVAL} x random(0.5..1.5)`, groupRoomMembers: groupSize + 1,
      transport: "socket.io websocket + HTTP keep-alive", server: "local dev server, one Node process, mysql2 pool connectionLimit 10",
      machine: `${os.cpus()[0].model} x${os.cpus().length}, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.platform()} ${os.release()}`,
      node: process.version, durationSeconds: Math.round((Date.now() - started) / 100) / 10,
      note: "Load generator and server run on the same machine; latencies include that contention.",
    },
    latencyMs: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, stats(v)])),
    messages: { sendFailures: Object.entries(errors).filter(([k]) => k.startsWith("send")).reduce((a, [, v]) => a + v, 0), stored: expected.size, storedInDb: Number(dbRows[0].n), expectedDeliveries: [...expected.values()].reduce((a, b) => a + (b === 1 ? 1 : b - 1), 0), delivered: deliveredTotal, lost, duplicates: dupes },
    errors,
  };
  console.log(JSON.stringify(report, null, 2));
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  await cleanup();
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  try { await cleanup(); } catch {}
  process.exit(1);
});
