// Live chat across two copies of the server (migration 049 realtime bus).
//
// Production (Hostinger lsnode) can run several copies of the app; people in
// different places can land on different copies. Before the bus, a message,
// "typing..." or "online" only reached people connected to the same copy.
// Here a ToT is connected to copy A and a trainee to copy B, and everything
// must still be live both ways.
//
// Needs the dev server on :3000 AND a second copy on :3001
// (PORT=3001 node src/server.js). Without the second copy, or without the
// 049 tables, the test reports "skipped" and passes. Fixtures ZZMI*, removed after.
const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const HOST_A = "http://localhost:3000";
const HOST_B = process.env.CHAT_SECOND_HOST || "http://localhost:3001";
const PREFIX = "ZZMI";
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
const ok = (c, m) => { if (!c) throw new Error(m); };
function request(host, method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(host + urlPath, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
function connect(host, token) {
  return new Promise((resolve, reject) => {
    const s = io(host, { auth: { token }, transports: ["websocket"], forceNew: true });
    const t = setTimeout(() => reject(new Error("socket did not connect")), 5000);
    s.on("connect", () => { clearTimeout(t); resolve(s); });
    s.on("connect_error", (e) => { clearTimeout(t); reject(e); });
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(20); }
  return fn();
}
let n = 0;
const cid = () => `zzmi-${process.pid}-${Date.now()}-${++n}`;

const fx = {};
let firstEventId = 0;
async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM realtime_presence WHERE user_id IN (?)", [ids]).catch(() => {});
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM chat_message_hidden WHERE user_id IN (?)", [ids]);
    await pool.query("DELETE FROM chats WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM chat_rooms WHERE created_by IN (?)", [ids]);
    await pool.query("DELETE FROM chat_rooms WHERE id IN (SELECT room_id FROM (SELECT room_id FROM chat_room_members WHERE user_id IN (?)) x)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?) AND supervisor_type = 'in_training'", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE ?", [`${PREFIX}%`]);
  // Bus rows written while this test ran (they would expire after 2 minutes anyway).
  if (firstEventId) await pool.query("DELETE FROM realtime_events WHERE id > ? AND payload LIKE ?", [firstEventId, `%${PREFIX}%`]).catch(() => {});
}

async function setup() {
  await cleanup();
  const { rows } = await pool.query("SELECT COALESCE(MAX(id), 0) AS top FROM realtime_events");
  firstEventId = Number(rows[0].top);
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${PREFIX} Group`])).insertId;
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
  fx.mt = await cred(`${PREFIX}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx.mt, `${PREFIX} Master`, fx.g]);
  fx.tot = await cred(`${PREFIX}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, 'in_training', ?, ?)", [fx.tot, `${PREFIX} ToT`, fx.g, fx.mt]);
  fx.t1 = await cred(`${PREFIX}T1`, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [fx.t1, `${PREFIX} Trainee`, fx.g]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot, fx.t1]);
  fx.tok = { tot: tokenFor(fx.tot, "supervisor"), t1: tokenFor(fx.t1, "trainee") };
}

async function run() {
  const health = await Promise.all([HOST_A, HOST_B].map((h) => request(h, "GET", "/api/health").catch(() => null)));
  if (!health[1] || health[1].status !== 200) {
    console.log(`skipped: no second server copy at ${HOST_B}`);
    return true;
  }
  try {
    await pool.query("SELECT 1 FROM realtime_events LIMIT 0");
  } catch {
    console.log("skipped: migration 049 not applied");
    return true;
  }
  ok(health[0].body.instance !== health[1].body.instance, "the two hosts are the same server copy");
  console.log(`copy A ${health[0].body.instance} (${HOST_A}), copy B ${health[1].body.instance} (${HOST_B})`);

  await setup();
  const ev = { tot: [], t1: [] };
  const listen = (who, s) => {
    ["chat:message", "chat:presence", "chat:typing", "chat:read"].forEach((name) =>
      s.on(name, (e) => ev[who].push({ name, at: Date.now(), ...e }))
    );
    return s;
  };
  const sockets = [];
  const open = async (who, host) => { const s = listen(who, await connect(host, fx.tok[who])); sockets.push(s); return s; };
  const ask = (s, ids) => new Promise((r) => s.emit("chat:presence", ids, r));
  const timings = [];
  try {
    const tot = await open("tot", HOST_A); // ToT at home, on copy A
    let t1 = await open("t1", HOST_B); // trainee elsewhere, on copy B
    const o = await request(HOST_A, "POST", "/api/chat/open", fx.tok.tot, { userId: fx.t1 });
    ok(o.status === 200, `open ${JSON.stringify(o.body)}`);
    const key = o.body.key;
    await wait(300);

    console.log("\nToT on copy A, trainee on copy B");
    await test("the ToT sees the trainee online (other copy)", async () => {
      const r = await ask(tot, [fx.t1]);
      ok(r.online.includes(fx.t1), `online ${JSON.stringify(r.online)}`);
    });
    await test("the trainee sees the ToT online (other copy)", async () => {
      const r = await ask(t1, [fx.tot]);
      ok(r.online.includes(fx.tot), `online ${JSON.stringify(r.online)}`);
    });
    const deliver = async (fromWho, host, toWho) => {
      const text = `${PREFIX} ${fromWho} ${Date.now()}`;
      const before = ev[toWho].length;
      const t0 = Date.now();
      const r = await request(host, "POST", `/api/chat/conversations/${key}/messages`, fx.tok[fromWho], { content: text, clientMsgId: cid() });
      ok(r.status === 201, `send ${r.status} ${JSON.stringify(r.body)}`);
      ok(await until(() => ev[toWho].slice(before).some((e) => e.name === "chat:message" && e.message.content === text), 3000), "not delivered live");
      const e = ev[toWho].slice(before).find((x) => x.name === "chat:message" && x.message.content === text);
      timings.push([`message ${fromWho} -> ${toWho}`, e.at - t0]);
      return Number(r.body.message.id);
    };
    await test("ToT -> trainee: message delivered live across copies", () => deliver("tot", HOST_A, "t1"));
    await test("trainee -> ToT: message delivered live across copies", () => deliver("t1", HOST_B, "tot"));

    await test("typing reaches the other copy, and so does 'stopped'", async () => {
      let before = ev.t1.length;
      let t0 = Date.now();
      tot.emit("chat:typing", { conversation: key, typing: true });
      ok(await until(() => ev.t1.slice(before).some((e) => e.name === "chat:typing" && e.typing === true && e.userId === fx.tot)), "typing not received");
      timings.push(["typing", ev.t1.slice(before).find((e) => e.name === "chat:typing").at - t0]);
      before = ev.t1.length;
      t0 = Date.now();
      tot.emit("chat:typing", { conversation: key, typing: false });
      ok(await until(() => ev.t1.slice(before).some((e) => e.name === "chat:typing" && e.typing === false)), "stop not received");
      timings.push(["typing stopped", ev.t1.slice(before).find((e) => e.name === "chat:typing").at - t0]);
    });

    await test("trainee leaves copy B: the ToT on copy A gets 'offline'", async () => {
      const before = ev.tot.length;
      t1.disconnect();
      ok(await until(() => ev.tot.slice(before).some((e) => e.name === "chat:presence" && e.userId === fx.t1 && e.online === false)), "no offline event");
      const r = await ask(tot, [fx.t1]);
      ok(!r.online.includes(fx.t1), `still online ${JSON.stringify(r.online)}`);
    });
    await test("trainee comes back on copy B: the ToT gets 'online'", async () => {
      const before = ev.tot.length;
      t1 = await open("t1", HOST_B);
      ok(await until(() => ev.tot.slice(before).some((e) => e.name === "chat:presence" && e.userId === fx.t1 && e.online === true)), "no online event");
    });
    await test("trainee on BOTH copies (two devices), closes one: stays online", async () => {
      const t1b = await open("t1", HOST_A);
      await wait(200);
      const before = ev.tot.length;
      t1.disconnect();
      await wait(800);
      ok(!ev.tot.slice(before).some((e) => e.name === "chat:presence" && e.userId === fx.t1 && e.online === false), "offline announced while still connected on copy A");
      const r = await ask(tot, [fx.t1]);
      ok(r.online.includes(fx.t1), "not online");
      t1 = t1b;
    });
    await test("ToT reads: the read receipt reaches the trainee's copy", async () => {
      const lastId = await deliver("t1", HOST_A, "tot");
      const before = ev.t1.length;
      // The ToT's read goes to copy B; the trainee is now only on copy A.
      const r2 = await request(HOST_B, "POST", `/api/chat/conversations/${key}/read`, fx.tok.tot, { upTo: lastId });
      ok(r2.status < 300, `read ${r2.status}`);
      ok(await until(() => ev.t1.slice(before).some((e) => e.name === "chat:read" && e.userId === fx.tot)), "read receipt not received");
    });

    console.log("\ntimings (ms):");
    timings.forEach(([l, ms]) => console.log(`  ${l}: ${ms}`));
  } finally {
    sockets.forEach((s) => s.disconnect());
    await wait(300);
    await cleanup();
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
    console.log(`leftover fixtures: ${rows[0].n}`);
  }
  return results.every((r) => r.ok);
}

run()
  .then((pass) => {
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(pass ? 0 : 1);
  })
  .catch(async (err) => {
    console.error(err);
    try { await cleanup(); } catch {}
    process.exit(1);
  });
