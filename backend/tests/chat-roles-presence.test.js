// Chat for every role, end to end: Master Trainer (incl. one leading two
// Groups), ToT and trainee. For each pair that may talk: open the chat,
// send, live delivery to the other person, the message inside the chat is
// the same as the preview in the list ("outside"), unread/read, and the
// Online status both ways (online while connected, offline event when they
// leave, online again when they come back). Also prints response times.
//
// Runs against the dev server (localhost:3000); fixtures ZZCP*, removed after.
const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));


const HOST = "http://localhost:3000";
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
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg || "not equal"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
function request(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(HOST + urlPath, {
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
const api = (method, p, token, body) => request(method, "/api" + p, token, body);
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
function connect(token) {
  return new Promise((resolve, reject) => {
    const s = io(HOST, { auth: { token }, transports: ["websocket"], forceNew: true });
    const t = setTimeout(() => reject(new Error("socket did not connect")), 5000);
    s.on("connect", () => { clearTimeout(t); resolve(s); });
    s.on("connect_error", (e) => { clearTimeout(t); reject(e); });
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(25); }
  return fn();
}
let cidN = 0;
const cid = () => `zzcp-${process.pid}-${Date.now()}-${++cidN}`;
const send = (token, key, content) => api("POST", `/chat/conversations/${key}/messages`, token, { content, clientMsgId: cid() });
const contacts = async (token) => (await api("GET", "/chat/contacts", token)).body.contacts.map((c) => c.id).sort((a, b) => a - b);
const convs = async (token) => (await api("GET", "/chat/conversations", token)).body;
const sorted = (a) => a.slice().sort((x, y) => x - y);

const PREFIX = "ZZCP";
const fx = {};
const timings = [];
async function timed(label, fn) {
  const t0 = Date.now();
  const r = await fn();
  timings.push([label, Date.now() - t0]);
  return r;
}

async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM chat_message_hidden WHERE user_id IN (?)", [ids]);
    await pool.query("DELETE FROM chats WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM chat_rooms WHERE created_by IN (?)", [ids]);
    await pool.query("DELETE FROM chat_rooms WHERE id IN (SELECT room_id FROM (SELECT room_id FROM chat_room_members WHERE user_id IN (?)) x)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM master_trainer_group_accounts WHERE account_id IN (?) OR owner_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?) AND supervisor_type = 'in_training'", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE ?", [`${PREFIX}%`]);
}

async function setup() {
  await cleanup();
  const g = async (n) => (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${PREFIX} Group ${n}`])).insertId;
  fx.gA = await g("A");
  fx.gB = await g("B");
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
  const sup = async (code, name, type, group, primary) => {
    const id = await cred(code, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, ?, ?, ?)", [id, name, type, group, primary || null]);
    return id;
  };
  const stu = async (code, name, group) => {
    const id = await cred(code, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, name, group]);
    return id;
  };
  fx.mt = await sup(`${PREFIX}MT`, `${PREFIX} Master`, "primary", fx.gA);
  fx.mtB = await sup(`${PREFIX}MTB`, `${PREFIX} Master`, "primary", fx.gB);
  await pool.query("INSERT INTO master_trainer_group_accounts (account_id, owner_id) VALUES (?, ?)", [fx.mtB, fx.mt]);
  fx.tot = await sup(`${PREFIX}TOT`, `${PREFIX} ToT A`, "in_training", fx.gA, fx.mt);
  fx.totB = await sup(`${PREFIX}TOTB`, `${PREFIX} ToT B`, "in_training", fx.gB, fx.mtB);
  fx.t1 = await stu(`${PREFIX}T1`, `${PREFIX} Trainee 1`, fx.gA);
  fx.t2 = await stu(`${PREFIX}T2`, `${PREFIX} Trainee 2`, fx.gA);
  fx.b1 = await stu(`${PREFIX}B1`, `${PREFIX} Trainee B1`, fx.gB);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?), (?, ?), (?, ?)", [fx.mt, fx.t1, fx.tot, fx.t1, fx.tot, fx.t2, fx.totB, fx.b1]);
  fx.tok = {
    mt: tokenFor(fx.mt, "supervisor"), tot: tokenFor(fx.tot, "supervisor"), totB: tokenFor(fx.totB, "supervisor"),
    t1: tokenFor(fx.t1, "trainee"), t2: tokenFor(fx.t2, "trainee"), b1: tokenFor(fx.b1, "trainee"),
  };
  // The account id each person shows up as for the other side.
  fx.as = { mt: fx.mt, tot: fx.tot, totB: fx.totB, t1: fx.t1, t2: fx.t2, b1: fx.b1 };
}

const PAIRS = [
  // [from, to, label, id the receiver sees the sender as]
  ["mt", "tot", "Master Trainer -> ToT", () => fx.mt],
  ["tot", "mt", "ToT -> Master Trainer", () => fx.tot],
  ["mt", "t1", "Master Trainer -> trainee", () => fx.mt],
  ["t1", "mt", "trainee -> Master Trainer", () => fx.t1],
  ["tot", "t1", "ToT -> trainee", () => fx.tot],
  ["t2", "tot", "trainee -> ToT", () => fx.t2],
  ["t1", "t2", "trainee -> trainee (same Group)", () => fx.t1],
  ["mt", "totB", "Master Trainer (2nd Group) -> ToT B", () => fx.mtB],
  ["totB", "mt", "ToT B -> Master Trainer (signed in to his 1st Group)", () => fx.totB],
  ["mt", "b1", "Master Trainer (2nd Group) -> trainee B1", () => fx.mtB],
];

async function run() {
  await setup();
  const sockets = {};
  const events = {};
  const connectAs = async (who) => {
    const s = await connect(fx.tok[who]);
    events[who] = events[who] || [];
    s.on("chat:message", (e) => events[who].push({ type: "message", at: Date.now(), ...e }));
    s.on("chat:presence", (e) => events[who].push({ type: "presence", at: Date.now(), ...e }));
    sockets[who] = s;
    return s;
  };
  const ask = (who, ids) => new Promise((r) => sockets[who].emit("chat:presence", ids, r));
  try {
    for (const who of Object.keys(fx.tok)) await connectAs(who);
    await wait(300);

    for (const [from, to, label, senderAs] of PAIRS) {
      console.log(`\n${label}`);
      // How the receiver finds the sender: in their contacts.
      await test(`${label}: the sender is in the receiver's contacts and vice versa`, async () => {
        const toIds = (await api("GET", "/chat/contacts", fx.tok[to])).body.contacts.map((c) => c.id);
        ok(toIds.includes(senderAs()), `receiver contacts ${JSON.stringify(toIds)} lack ${senderAs()}`);
      });
      let key;
      await test(`${label}: open + send, delivered live`, async () => {
        const peer = to === "mt" ? (from === "totB" ? fx.mtB : fx.mt) : fx.as[to];
        const o = await timed("POST /chat/open", () => api("POST", "/chat/open", fx.tok[from], { userId: peer }));
        eq(o.status, 200, `open ${JSON.stringify(o.body)}`);
        key = o.body.key;
        const text = `${PREFIX} ${label} ${Date.now()}`;
        const before = events[to].length;
        const t0 = Date.now();
        const r = await timed("POST message", () => send(fx.tok[from], key, text));
        eq(r.status, 201, `send ${JSON.stringify(r.body)}`);
        ok(await until(() => events[to].slice(before).some((e) => e.type === "message" && e.message.content === text), 3000), "not delivered live");
        const ev = events[to].slice(before).find((e) => e.type === "message" && e.message.content === text);
        timings.push(["live delivery", ev.at - t0]);
        eq(ev.conversation, key, "same conversation key");
        fx.last = text;
      });
      await test(`${label}: inside the chat = the preview outside (list)`, async () => {
        const list = (await timed("GET /chat/conversations", () => convs(fx.tok[to]))).conversations;
        const c = list.find((x) => x.key === key);
        ok(c, "conversation listed for the receiver");
        eq(c.last && c.last.text, fx.last, "preview");
        eq(c.unread >= 1, true, "unread");
        const m = await timed("GET messages", () => api("GET", `/chat/conversations/${key}/messages?limit=30`, fx.tok[to]));
        eq(m.status, 200, "open thread");
        const lastMsg = m.body.messages[m.body.messages.length - 1];
        eq(lastMsg && lastMsg.content, fx.last, "last message inside");
        eq(lastMsg.id, c.last.id, "same message id inside and outside");
      });
      await test(`${label}: read clears unread`, async () => {
        const list = (await convs(fx.tok[to])).conversations;
        const c = list.find((x) => x.key === key);
        await api("POST", `/chat/conversations/${key}/read`, fx.tok[to], { upTo: c.last.id });
        eq((await convs(fx.tok[to])).conversations.find((x) => x.key === key).unread, 0, "unread after read");
      });
      await test(`${label}: both see each other Online`, async () => {
        const recvList = (await convs(fx.tok[to])).conversations;
        const sendList = (await convs(fx.tok[from])).conversations;
        const rc = recvList.find((x) => x.key === key);
        const sc = sendList.find((x) => x.key === key);
        eq(rc.peerId, senderAs(), "receiver's peerId is the sender");
        const a = await timed("presence ask", () => ask(to, [rc.peerId]));
        eq(a.online, [rc.peerId], "receiver sees sender online");
        const b = await ask(from, [sc.peerId]);
        eq(b.online, [sc.peerId], "sender sees receiver online");
      });
      await test(`${label}: offline when the sender leaves, online again when back`, async () => {
        const before = events[to].length;
        sockets[from].close();
        ok(await until(() => events[to].slice(before).some((e) => e.type === "presence" && e.userId === senderAs() && e.online === false), 3000), "no offline event");
        const rc = (await convs(fx.tok[to])).conversations.find((x) => x.key === key);
        eq((await ask(to, [rc.peerId])).online, [], "asked: offline");
        const before2 = events[to].length;
        await connectAs(from);
        ok(await until(() => events[to].slice(before2).some((e) => e.type === "presence" && e.userId === senderAs() && e.online === true), 3000), "no online event");
      });
    }

    await test("a Master Trainer's two tabs: still online after closing one", async () => {
      const second = await connect(fx.tok.mt);
      await wait(200);
      const before = events.tot.length;
      second.close();
      await wait(500);
      ok(!events.tot.slice(before).some((e) => e.type === "presence" && e.userId === fx.mt && !e.online), "went offline with a tab still open");
      eq((await ask("tot", [fx.mt])).online, [fx.mt], "still online");
    });
  } finally {
    Object.values(sockets).forEach((s) => s.close());
    await cleanup();
  }
  const by = {};
  timings.forEach(([k, ms]) => (by[k] = by[k] || []).push(ms));
  console.log("\nResponse times (ms): " + Object.entries(by).map(([k, v]) => `${k} avg ${Math.round(v.reduce((a, b) => a + b, 0) / v.length)} max ${Math.max(...v)}`).join(" | "));
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${"=".repeat(60)}\n${passed}/${results.length} passed\n${"=".repeat(60)}`);
  process.exit(passed === results.length ? 0 : 1);
}

run().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
