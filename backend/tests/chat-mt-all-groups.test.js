// Chat for a Master Trainer leading several Groups (and every member of a Group).
//
// A Master Trainer is responsible for every member of every Group they lead.
// In chat they are ONE person, like one phone number: whichever of their
// accounts they are signed in with (the main one, or a linked Group account,
// migration 044), they see every trainee and ToT of all their Groups as
// contacts, every conversation of all their accounts in one list, and get
// live messages for all of them. Each conversation stays with the account of
// its Group (nothing is moved). Trainees see their Group's Master Trainer.
//
// Runs against the dev server (localhost:3000); fixtures ZZMC*, removed after.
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
const cid = () => `zzmc-${process.pid}-${Date.now()}-${++cidN}`;
const send = (token, key, content) => api("POST", `/chat/conversations/${key}/messages`, token, { content, clientMsgId: cid() });
const contacts = async (token) => (await api("GET", "/chat/contacts", token)).body.contacts.map((c) => c.id).sort((a, b) => a - b);
const convs = async (token) => (await api("GET", "/chat/conversations", token)).body;
const sorted = (a) => a.slice().sort((x, y) => x - y);

const PREFIX = "ZZMC";
const fx = {};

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
    await pool.query("DELETE FROM supervisors WHERE id IN (?) AND id NOT IN (SELECT owner_id FROM (SELECT owner_id FROM master_trainer_group_accounts) x)", [ids]);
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
  fx.gC = await g("C");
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
  // One Master Trainer, two Groups: main account (A) + linked account (B).
  fx.mt = await sup(`${PREFIX}MT`, `${PREFIX} Master`, "primary", fx.gA);
  fx.mtB = await sup(`${PREFIX}MTB`, `${PREFIX} Master`, "primary", fx.gB);
  await pool.query("INSERT INTO master_trainer_group_accounts (account_id, owner_id) VALUES (?, ?)", [fx.mtB, fx.mt]);
  // Another Group with its own Master Trainer (must stay out of reach).
  fx.mtC = await sup(`${PREFIX}MTC`, `${PREFIX} Other Master`, "primary", fx.gC);
  fx.totA = await sup(`${PREFIX}TOTA`, `${PREFIX} ToT A`, "in_training", fx.gA, fx.mt);
  fx.totB = await sup(`${PREFIX}TOTB`, `${PREFIX} ToT B`, "in_training", fx.gB, fx.mtB);
  fx.a1 = await stu(`${PREFIX}A1`, `${PREFIX} Trainee A1`, fx.gA); // linked to the MT
  fx.a2 = await stu(`${PREFIX}A2`, `${PREFIX} Trainee A2`, fx.gA); // NOT linked to anyone
  fx.b1 = await stu(`${PREFIX}B1`, `${PREFIX} Trainee B1`, fx.gB); // NOT linked
  fx.b2 = await stu(`${PREFIX}B2`, `${PREFIX} Trainee B2`, fx.gB); // linked to the B account
  fx.c1 = await stu(`${PREFIX}C1`, `${PREFIX} Trainee C1`, fx.gC);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, fx.a1, fx.mtB, fx.b2]);
  // A conversation that already existed on the B account before this change.
  fx.oldDm = (await pool.query("INSERT INTO chats (supervisor_id, student_id) VALUES (?, ?)", [fx.mtB, fx.b2])).insertId;
  await pool.query("INSERT INTO messages (chat_id, sender_id, content) VALUES (?, ?, 'old message from B2')", [fx.oldDm, fx.b2]);
  fx.t = {
    mt: tokenFor(fx.mt, "supervisor"), mtB: tokenFor(fx.mtB, "supervisor"), mtC: tokenFor(fx.mtC, "supervisor"),
    totB: tokenFor(fx.totB, "supervisor"), a2: tokenFor(fx.a2, "trainee"), b1: tokenFor(fx.b1, "trainee"),
    b2: tokenFor(fx.b2, "trainee"), c1: tokenFor(fx.c1, "trainee"),
  };
}

async function run() {
  console.log("Setting up ZZMC fixtures...");
  await setup();
  const sockets = [];
  try {
    console.log("\n[1] Contacts: every member of every Group the Master Trainer leads");
    const everyone = sorted([fx.totA, fx.totB, fx.a1, fx.a2, fx.b1, fx.b2]);
    await test("signed in with the main account: all trainees + ToTs of Group A AND Group B", async () => {
      eq(await contacts(fx.t.mt), everyone, "MT main account");
    });
    await test("signed in with the Group B account: the same full list", async () => {
      eq(await contacts(fx.t.mtB), everyone, "MT Group B account");
    });
    await test("never their own accounts, never another Group's people", async () => {
      const c = await contacts(fx.t.mt);
      ok(!c.includes(fx.mt) && !c.includes(fx.mtB), "own accounts listed");
      ok(!c.includes(fx.c1) && !c.includes(fx.mtC), "other Group listed");
    });
    await test("a trainee sees their Group's Master Trainer (even when not assigned to them)", async () => {
      ok((await contacts(fx.t.b1)).includes(fx.mtB), "B1 should see the Group B Master Trainer account");
      ok((await contacts(fx.t.a2)).includes(fx.mt), "A2 should see the Group A Master Trainer account");
      ok(!(await contacts(fx.t.c1)).includes(fx.mt), "C1 must not see this Master Trainer");
    });

    console.log("\n[2] Talking to a Group B trainee from the main account");
    const mtSock = await connect(fx.t.mt);
    sockets.push(mtSock);
    const live = [];
    mtSock.on("chat:message", (p) => live.push(p));
    await wait(300);
    await test("open + send: the conversation belongs to the Group B account (not moved)", async () => {
      const o = await api("POST", "/chat/open", fx.t.mt, { userId: fx.b1 });
      eq(o.status, 200, "open");
      fx.dmB1 = o.body.key;
      const id = Number(fx.dmB1.split(":")[1]);
      const { rows } = await pool.query("SELECT supervisor_id FROM chats WHERE id = ?", [id]);
      eq(Number(rows[0].supervisor_id), fx.mtB, "conversation owner account");
      const s = await send(fx.t.mt, fx.dmB1, "Hello B1");
      eq(s.status, 201, "send");
      eq([s.body.message.senderId, s.body.message.mine], [fx.mtB, true], "sent as the Group B account, mine");
    });
    await test("the trainee sees it and can reply", async () => {
      const list = await convs(fx.t.b1);
      const c = list.conversations.find((x) => x.key === fx.dmB1);
      ok(c && c.unread === 1 && c.peerId === fx.mtB, JSON.stringify(c));
      eq((await send(fx.t.b1, fx.dmB1, "Hi coach")).status, 201, "reply");
    });
    await test("the reply arrives live on the main-account socket", async () => {
      ok(await until(() => live.some((e) => e.conversation === fx.dmB1 && e.message.content === "Hi coach" && e.message.mine === false)), JSON.stringify(live));
    });
    await test("one list for every account: unread shows, reading clears it", async () => {
      const list = await convs(fx.t.mt);
      const c = list.conversations.find((x) => x.key === fx.dmB1);
      ok(c && c.unread === 1 && c.last && c.last.mine === false, JSON.stringify(c));
      const m = await api("GET", `/chat/conversations/${fx.dmB1}/messages`, fx.t.mt);
      eq(m.status, 200, "messages");
      eq(m.body.messages.map((x) => x.mine), [true, false], "mine flags");
      const last = m.body.messages[m.body.messages.length - 1].id;
      eq((await api("POST", `/chat/conversations/${fx.dmB1}/read`, fx.t.mt, { upTo: last })).status, 200, "read");
      eq((await convs(fx.t.mt)).conversations.find((x) => x.key === fx.dmB1).unread, 0, "unread after read");
    });
    await test("the conversation that already existed on the B account shows from the main account", async () => {
      const c = (await convs(fx.t.mt)).conversations.find((x) => x.key === `dm:${fx.oldDm}`);
      ok(c && c.unread === 1 && c.last.text === "old message from B2", JSON.stringify(c));
    });
    await test("...and the Group B account sees the main account's Group A conversations too", async () => {
      const o = await api("POST", "/chat/open", fx.t.mt, { userId: fx.a2 });
      eq(o.status, 200, "open A2 (not assigned, same Group)");
      eq((await send(fx.t.mt, o.body.key, "Hello A2")).status, 201, "send A2");
      ok((await convs(fx.t.mtB)).conversations.some((x) => x.key === o.body.key), "Group A conversation in Group B session");
      const { rows } = await pool.query("SELECT supervisor_id FROM chats WHERE id = ?", [Number(o.body.key.split(":")[1])]);
      eq(Number(rows[0].supervisor_id), fx.mt, "Group A conversation stays on the main account");
    });
    await test("ToT of Group B: direct room through the Group B account", async () => {
      const o = await api("POST", "/chat/open", fx.t.mt, { userId: fx.totB });
      eq(o.status, 200, "open");
      ok(o.body.key.startsWith("room:"), o.body.key);
      const { rows } = await pool.query("SELECT user_id FROM chat_room_members WHERE room_id = ? ORDER BY user_id", [Number(o.body.key.split(":")[1])]);
      eq(rows.map((r) => Number(r.user_id)), sorted([fx.mtB, fx.totB]), "room members");
      eq((await send(fx.t.mt, o.body.key, "Hi ToT B")).status, 201, "send");
      ok((await convs(fx.t.totB)).conversations.some((x) => x.key === o.body.key), "ToT B sees it");
    });

    console.log("\n[3] Still refused");
    await test("Master Trainer <-> another Group's trainee: 403 both ways", async () => {
      eq((await api("POST", "/chat/open", fx.t.mt, { userId: fx.c1 })).status, 403, "MT -> C1");
      eq((await api("POST", "/chat/open", fx.t.c1, { userId: fx.mt })).status, 403, "C1 -> MT");
      eq((await api("POST", "/chat/open", fx.t.c1, { userId: fx.mtB })).status, 403, "C1 -> MT (B)");
    });
    await test("another Master Trainer can't read these conversations (404)", async () => {
      eq((await api("GET", `/chat/conversations/${fx.dmB1}/messages`, fx.t.mtC)).status, 404, "read");
      eq((await send(fx.t.mtC, fx.dmB1, "x")).status, 404, "send");
    });
    await test("messaging one of your own accounts is refused", async () => {
      eq((await api("POST", "/chat/open", fx.t.mt, { userId: fx.mtB })).status, 400, "own account");
    });
    await test("a trainee who leaves the Group loses the unassigned thread (404), as before", async () => {
      await pool.query("UPDATE students SET group_id = ? WHERE id = ?", [fx.gC, fx.b1]);
      eq((await api("GET", `/chat/conversations/${fx.dmB1}/messages`, fx.t.mt)).status, 404, "after leaving");
      ok(!(await convs(fx.t.mt)).conversations.some((x) => x.key === fx.dmB1), "not listed");
      await pool.query("UPDATE students SET group_id = ? WHERE id = ?", [fx.gB, fx.b1]);
    });
  } finally {
    sockets.forEach((s) => s.close());
    await cleanup();
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${"=".repeat(60)}\n${passed}/${results.length} passed\n${"=".repeat(60)}`);
  process.exit(passed === results.length ? 0 : 1);
}

run().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
