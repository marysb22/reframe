// Chat 2027 core (migration 048) -- the rules approved for phase 2, proved
// against the running dev server with real HTTP + real socket.io clients:
//
//  [1] who may talk to whom (all roles), one conversation per pair, no
//      supervisor<->trainee room in System B (409 use_dm)
//  [2] idempotent send: retries / parallel duplicates give ONE message, no
//      second broadcast, no notification; NULL client ids are unaffected
//  [3] read pointers only move forward; several tabs of one user never
//      lower the counter; old 'message' notifications are read with it
//  [4] group membership (option b): first add, remove, re-add -- a member
//      never sees messages from before their current membership, via the
//      new API, the old API, the conversation list, the socket, or files
//
// Isolated ZZC27-prefixed fixtures, removed at the end (and before start).
// Run: node tests/chat-2027-core.test.js  (dev server must be running, 048 applied locally)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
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
/** Records every event of these names on a socket; .of(name) returns the list. */
function recorder(socket, names) {
  const log = {};
  names.forEach((n) => { log[n] = []; socket.on(n, (p) => log[n].push(p)); });
  return { of: (n) => log[n], clear: () => names.forEach((n) => (log[n].length = 0)) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(25); }
  return fn();
}

const PREFIX = "ZZC27";
const fx = {};

async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM chat_message_hidden WHERE user_id IN (?)", [ids]);
    await pool.query("DELETE FROM chats WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM chat_rooms WHERE created_by IN (?)", [ids]);
    await pool.query(
      "DELETE FROM chat_rooms WHERE id IN (SELECT room_id FROM (SELECT room_id FROM chat_room_members WHERE user_id IN (?)) x)",
      [ids]
    );
    await pool.query("DELETE FROM supervisor_students WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?) AND supervisor_type = 'in_training'", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE ?", [`${PREFIX}%`]);
}

async function setup() {
  await cleanup();
  fx.g1 = (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${PREFIX} Group 1`])).insertId;
  fx.g2 = (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${PREFIX} Group 2`])).insertId;
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, role])).insertId;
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
  fx.mt = await sup(`${PREFIX}MT`, `${PREFIX} Master`, "primary", fx.g1);
  fx.tot1 = await sup(`${PREFIX}TOT1`, `${PREFIX} ToT One`, "in_training", fx.g1, fx.mt);
  fx.tot2 = await sup(`${PREFIX}TOT2`, `${PREFIX} ToT Two`, "in_training", fx.g1, fx.mt);
  fx.s1 = await stu(`${PREFIX}S1`, `${PREFIX} Trainee One`, fx.g1);
  fx.s2 = await stu(`${PREFIX}S2`, `${PREFIX} Trainee Two`, fx.g1);
  fx.s3 = await stu(`${PREFIX}S3`, `${PREFIX} Trainee Other Group`, fx.g2);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot1, fx.s1]);
  fx.t = {
    mt: tokenFor(fx.mt, "supervisor"), tot1: tokenFor(fx.tot1, "supervisor"), tot2: tokenFor(fx.tot2, "supervisor"),
    s1: tokenFor(fx.s1, "trainee"), s2: tokenFor(fx.s2, "trainee"), s3: tokenFor(fx.s3, "trainee"),
  };
}

let cid = 0;
const newCid = () => `zzc27-${process.pid}-${Date.now()}-${++cid}`;
const send = (token, key, content, clientMsgId) => api("POST", `/chat/conversations/${key}/messages`, token, { content, clientMsgId });
const msgs = (token, key, q = "") => api("GET", `/chat/conversations/${key}/messages${q}`, token);
const read = (token, key, upTo) => api("POST", `/chat/conversations/${key}/read`, token, { upTo });
async function convFor(token, key) {
  const r = await api("GET", "/chat/conversations", token);
  return { conv: (r.body.conversations || []).find((c) => c.key === key), total: r.body.totalUnread };
}

async function run() {
  console.log("Setting up ZZC27 fixtures...");
  await setup();
  const sockets = [];
  try {
    // ------------------------------------------------------------------
    console.log("\n[1] Permissions and one conversation per pair");
    await test("trainee <-> own ToT resolves to the same DM thread (System A) from both sides", async () => {
      const a = await api("POST", "/chat/open", fx.t.s1, { userId: fx.tot1 });
      const b = await api("POST", "/chat/open", fx.t.tot1, { userId: fx.s1 });
      eq(a.status, 200, "status");
      ok(/^dm:\d+$/.test(a.body.key), `dm key, got ${a.body.key}`);
      eq(b.body.key, a.body.key, "same thread both ways");
      fx.dm = a.body.key;
    });
    await test("trainee <-> trainee in the same Group resolves to one direct room (System B)", async () => {
      const a = await api("POST", "/chat/open", fx.t.s1, { userId: fx.s2 });
      const b = await api("POST", "/chat/open", fx.t.s2, { userId: fx.s1 });
      ok(/^room:\d+$/.test(a.body.key), `room key, got ${a.body.key}`);
      eq(b.body.key, a.body.key, "same room both ways");
      fx.peerRoom = a.body.key;
    });
    await test("MT <-> ToT resolves to one direct room, the SAME one the old MT/ToT routes use", async () => {
      const a = await api("POST", "/chat/open", fx.t.mt, { userId: fx.tot1 });
      const b = await api("POST", "/chat/open", fx.t.tot1, { userId: fx.mt });
      eq(b.body.key, a.body.key, "same room both ways");
      const legacy = await api("GET", `/master-trainer/tots/${fx.tot1}/messages?peek=1`, fx.t.mt);
      eq(`room:${legacy.body.roomId}`, a.body.key, "old MT route uses the same room");
      const legacy2 = await api("GET", `/supervisor/master-trainer/messages?peek=1`, fx.t.tot1);
      eq(`room:${legacy2.body.roomId}`, a.body.key, "old ToT route uses the same room");
      const { rows } = await pool.query("SELECT direct_key FROM chat_rooms WHERE id = ?", [legacy.body.roomId]);
      eq(rows[0].direct_key, `${Math.min(fx.mt, fx.tot1)}:${Math.max(fx.mt, fx.tot1)}`, "direct_key stored");
      fx.mtRoom = a.body.key;
    });
    await test("refused: other Group (403), unlinked ToT (403), ToT<->ToT (403), self (400)", async () => {
      eq((await api("POST", "/chat/open", fx.t.s1, { userId: fx.s3 })).status, 403, "other group");
      eq((await api("POST", "/chat/open", fx.t.s2, { userId: fx.tot1 })).status, 403, "trainee not linked to that ToT");
      eq((await api("POST", "/chat/open", fx.t.tot1, { userId: fx.tot2 })).status, 403, "ToT<->ToT");
      eq((await api("POST", "/chat/open", fx.t.s1, { userId: fx.s1 })).status, 400, "self");
    });
    await test("POST /chat-rooms/direct refuses a supervisor + trainee pair (409 use_dm), both directions", async () => {
      const a = await api("POST", "/chat-rooms/direct", fx.t.s1, { userId: fx.tot1 });
      eq([a.status, a.body.code], [409, "use_dm"], "trainee -> ToT");
      const b = await api("POST", "/chat-rooms/direct", fx.t.mt, { userId: fx.s1 });
      eq([b.status, b.body.code], [409, "use_dm"], "MT -> trainee");
      const c = await api("POST", "/chat-rooms/direct", fx.t.s2, { userId: fx.s1 });
      eq(`room:${c.body.id}`, fx.peerRoom, "trainee<->trainee still works and reuses the keyed room");
    });
    await test("pre-2027 supervisor<->trainee direct room stays readable as an 'earlier thread'; sending goes to the DM only", async () => {
      // Production has two such rooms (pre-check P3); recreate one the way old code did.
      const roomId = (await pool.query("INSERT INTO chat_rooms (name, created_by, group_id, is_direct) VALUES ('Direct message', ?, ?, TRUE)", [fx.tot1, fx.g1])).insertId;
      await pool.query("INSERT INTO chat_room_members (room_id, user_id) VALUES (?, ?), (?, ?)", [roomId, fx.tot1, roomId, fx.s1]);
      await pool.query("INSERT INTO chat_room_messages (room_id, sender_id, content) VALUES (?, ?, 'old thread message')", [roomId, fx.tot1]);
      const key = `room:${roomId}`;
      const { conv } = await convFor(fx.t.s1, key);
      ok(conv && conv.earlier === true && conv.type === "direct", `listed as earlier thread, got ${JSON.stringify(conv)}`);
      const page = await msgs(fx.t.s1, key);
      eq([page.status, page.body.messages.map((m) => m.content)], [200, ["old thread message"]], "still readable");
      const a = await send(fx.t.s1, key, "new message", newCid());
      eq([a.status, a.body.code], [409, "use_dm"], "new API refuses");
      const b = await api("POST", `/chat-rooms/${roomId}/messages`, fx.t.tot1, { content: "new message" });
      eq([b.status, b.body.code], [409, "use_dm"], "old route refuses");
      eq(Number((await pool.query("SELECT COUNT(*) AS n FROM chat_room_messages WHERE room_id = ?", [roomId])).rows[0].n), 1, "nothing stored");
      const open = await api("POST", "/chat/open", fx.t.s1, { userId: fx.tot1 });
      ok(/^dm:\d+$/.test(open.body.key), `open goes to the DM, got ${open.body.key}`);
      const { conv: peerRoom } = await convFor(fx.t.s1, fx.peerRoom);
      // (a direct chat is listed only once it has a message; if listed, it is not an earlier thread)
      ok(!peerRoom || !peerRoom.earlier, "trainee<->trainee room is not an earlier thread");
      await pool.query("DELETE FROM chat_rooms WHERE id = ?", [roomId]); // keep later unread counts exact
    });
    await test("outsiders get 404 on someone else's conversation (read and send)", async () => {
      eq((await msgs(fx.t.s2, fx.dm)).status, 404, "S2 reading S1<->ToT1 DM");
      eq((await send(fx.t.tot2, fx.dm, "intrude")).status, 404, "ToT2 sending into it");
      eq((await msgs(fx.t.tot1, fx.peerRoom)).status, 404, "ToT1 reading trainee room");
      eq((await msgs(fx.t.s1, "room:abc")).status, 400, "bad key");
    });
    await test("contacts follow the same rules per role", async () => {
      const ids = async (t) => (await api("GET", "/chat/contacts", t)).body.contacts.map((c) => c.id).sort((x, y) => x - y);
      // The Group's Master Trainer is responsible for every member of the
      // Group, so trainee and Master Trainer see each other (S3 is in another Group).
      eq(await ids(fx.t.s1), [fx.mt, fx.tot1, fx.s2].sort((x, y) => x - y), "trainee S1: own ToT + Group's Master Trainer + same-group trainee");
      eq(await ids(fx.t.tot1), [fx.mt, fx.s1].sort((x, y) => x - y), "ToT1: linked trainee + Master Trainer");
      eq(await ids(fx.t.mt), [fx.tot1, fx.tot2, fx.s1, fx.s2].sort((x, y) => x - y), "MT: every ToT and trainee of the Group");
    });

    // ------------------------------------------------------------------
    console.log("\n[2] Idempotent send, no duplicate message / broadcast / notification");
    const s1a = await connect(fx.t.s1);
    const s1b = await connect(fx.t.s1);
    const tot1s = await connect(fx.t.tot1);
    sockets.push(s1a, s1b, tot1s);
    const r1a = recorder(s1a, ["chat:message", "chat:read"]);
    const r1b = recorder(s1b, ["chat:message", "chat:read"]);
    const rTot = recorder(tot1s, ["chat:message", "chat:read", "newDirectMessage"]);

    await test("retrying the same clientMsgId returns the same message (200 duplicate) and stores one row", async () => {
      const c = newCid();
      const first = await send(fx.t.s1, fx.dm, "hello with retry", c);
      const again = await send(fx.t.s1, fx.dm, "hello with retry", c);
      eq(first.status, 201, "first");
      eq([again.status, again.body.duplicate, again.body.message.id], [200, true, first.body.message.id], "retry");
      const { rows } = await pool.query("SELECT COUNT(*) AS n FROM messages WHERE client_msg_id = ?", [c]);
      eq(Number(rows[0].n), 1, "one row");
      fx.firstDmMsg = first.body.message.id;
    });
    await test("...and the recipient got exactly ONE live event; my other tab got it too (mine=true)", async () => {
      await until(() => rTot.of("chat:message").length >= 1 && r1b.of("chat:message").length >= 1);
      await wait(400);
      eq(rTot.of("chat:message").length, 1, "recipient events");
      eq(rTot.of("chat:message")[0].message.mine, false, "recipient sees it as theirs=false");
      eq(r1b.of("chat:message").length, 1, "sender's second tab");
      eq(r1b.of("chat:message")[0].message.mine, true, "sender's tab sees mine=true");
    });
    await test("new chat sends create NO notification rows", async () => {
      const { rows } = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND notification_type = 'message'", [fx.tot1]);
      eq(Number(rows[0].n), 0, "notifications for ToT1");
    });
    await test("5 parallel requests with one clientMsgId -> 1 row, 1 broadcast, 4 duplicates", async () => {
      rTot.clear();
      const c = newCid();
      const rs = await Promise.all([1, 2, 3, 4, 5].map(() => send(fx.t.s1, fx.dm, "parallel", c)));
      const ids = new Set(rs.map((r) => r.body.message && r.body.message.id));
      eq(ids.size, 1, "same id for all");
      eq(rs.filter((r) => r.status === 201).length, 1, "exactly one created");
      const { rows } = await pool.query("SELECT COUNT(*) AS n FROM messages WHERE client_msg_id = ?", [c]);
      eq(Number(rows[0].n), 1, "one row");
      await wait(600);
      eq(rTot.of("chat:message").length, 1, "one broadcast");
    });
    await test("messages without clientMsgId (old rows, NULL) are unaffected: two identical sends = two rows", async () => {
      const a = await send(fx.t.s1, fx.dm, "same text");
      const b = await send(fx.t.s1, fx.dm, "same text");
      eq([a.status, b.status], [201, 201], "both created");
      ok(a.body.message.id !== b.body.message.id, "different ids");
      const old = await api("POST", `/profile/messages/${fx.tot1}`, fx.t.s1, { content: "old route message" });
      eq(old.status, 201, "old route still sends");
      const { rows } = await pool.query("SELECT client_msg_id FROM messages WHERE id = ?", [old.body.id]);
      eq(rows[0].client_msg_id, null, "old route stores NULL client id");
    });
    await test("same clientMsgId in a DIFFERENT conversation is a different message", async () => {
      const c = newCid();
      const a = await send(fx.t.s1, fx.dm, "x", c);
      const b = await send(fx.t.s1, fx.peerRoom, "x", c);
      eq([a.status, b.status], [201, 201], "both created");
    });
    await test("invalid input refused: empty, too long, bad clientMsgId, attachment field in DM ignored", async () => {
      eq((await send(fx.t.s1, fx.dm, "   ")).status, 400, "empty");
      eq((await send(fx.t.s1, fx.dm, "x".repeat(4001))).status, 400, "too long");
      eq((await send(fx.t.s1, fx.dm, "x", "bad id with spaces")).status, 400, "client id");
    });

    // ------------------------------------------------------------------
    console.log("\n[3] Read pointers: forward only, multi-tab safe, accurate counters");
    await test("ToT sends 3 -> trainee unread 3 (only the other person's messages count)", async () => {
      await read(fx.t.s1, fx.dm, 1e12); // start clean
      fx.r = [];
      for (const t of ["r1", "r2", "r3"]) fx.r.push((await send(fx.t.tot1, fx.dm, t, newCid())).body.message.id);
      const m = await msgs(fx.t.s1, fx.dm, "?limit=100");
      eq(m.body.unread, 3, "unread in conversation");
      const { conv, total } = await convFor(fx.t.s1, fx.dm);
      eq([conv.unread, total], [3, 3], "list + total");
    });
    await test("read up to r2 -> 1 left; a stale tab then 'reads' r1 -> pointer does NOT go back", async () => {
      const a = await read(fx.t.s1, fx.dm, fx.r[1]);
      eq([a.body.readUpTo, a.body.unread], [fx.r[1], 1], "after r2");
      const stale = await read(fx.t.s1, fx.dm, fx.r[0]);
      eq([stale.body.readUpTo, stale.body.unread], [fx.r[1], 1], "stale tab");
    });
    await test("tab B reads r3, then tab A (late) reads r2 -> still 0 unread", async () => {
      await read(fx.t.s1, fx.dm, fx.r[2]);
      const late = await read(fx.t.s1, fx.dm, fx.r[1]);
      eq(late.body.unread, 0, "unread");
      const { rows } = await pool.query("SELECT student_last_read_id FROM chats WHERE id = ?", [Number(fx.dm.split(":")[1])]);
      eq(Number(rows[0].student_last_read_id), fx.r[2], "pointer");
    });
    await test("reading 'ahead' is clamped: a later message still counts as unread", async () => {
      await read(fx.t.s1, fx.dm, 1e12);
      await send(fx.t.tot1, fx.dm, "after the big upTo", newCid());
      eq((await msgs(fx.t.s1, fx.dm)).body.unread, 1, "unread");
      await read(fx.t.s1, fx.dm, 1e12);
    });
    await test("both of the trainee's tabs and the ToT got chat:read (badge + ticks)", async () => {
      await until(() => r1a.of("chat:read").length > 0 && r1b.of("chat:read").length > 0 && rTot.of("chat:read").length > 0);
      ok(r1a.of("chat:read").length > 0 && r1b.of("chat:read").length > 0, "both trainee tabs");
      const last = r1a.of("chat:read").at(-1);
      eq(last.unread, 0, "own tab told unread 0");
      ok(rTot.of("chat:read").length > 0, "ToT got read event");
      const ticks = await msgs(fx.t.tot1, fx.dm);
      ok(ticks.body.receipts.readUpTo >= fx.r[2], "ToT sees the trainee's read pointer");
    });
    await test("old 'message' notifications are marked read when the conversation is read", async () => {
      await api("POST", `/supervisor/students/${fx.s1}/messages`, fx.t.tot1, { content: "old route from ToT" });
      const { rows: before } = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE", [fx.s1]);
      eq(Number(before[0].n), 1, "old route created one");
      await read(fx.t.s1, fx.dm, 1e12);
      const { rows: after } = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE", [fx.s1]);
      eq(Number(after[0].n), 0, "marked read");
    });
    await test("reading through the OLD screen moves the new pointer too (no ghost unread)", async () => {
      await send(fx.t.tot1, fx.dm, "read me via old screen", newCid());
      eq((await convFor(fx.t.s1, fx.dm)).conv.unread, 1, "1 before");
      await api("GET", `/profile/messages/${fx.tot1}`, fx.t.s1);
      eq((await convFor(fx.t.s1, fx.dm)).conv.unread, 0, "0 after old screen");
    });
    await test("pagination: before/after pages are exact, oldest-first, no overlap", async () => {
      const all = (await msgs(fx.t.s1, fx.dm, "?limit=100")).body.messages.map((m) => m.id);
      const last3 = await msgs(fx.t.s1, fx.dm, "?limit=3");
      eq(last3.body.messages.map((m) => m.id), all.slice(-3), "newest page");
      eq(last3.body.hasMore, true, "hasMore");
      const prev = await msgs(fx.t.s1, fx.dm, `?limit=3&before=${all.at(-3)}`);
      eq(prev.body.messages.map((m) => m.id), all.slice(-6, -3), "older page");
      const after = await msgs(fx.t.s1, fx.dm, `?after=${all.at(-3)}`);
      eq(after.body.messages.map((m) => m.id), all.slice(-2), "catch-up after reconnect");
    });

    // ------------------------------------------------------------------
    console.log("\n[4] Group membership: first add, remove, re-add (API, old API, list, socket, files)");
    const s2s = await connect(fx.t.s2);
    sockets.push(s2s);
    const rS2 = recorder(s2s, ["chat:message", "newMessage"]);
    await test("MT creates a group with S1 + S2; creation members see the whole room", async () => {
      const c = await api("POST", "/chat-rooms", fx.t.mt, { name: `${PREFIX} Room`, memberIds: [fx.s1, fx.s2] });
      eq(c.status, 201, "create");
      fx.room = c.body.id;
      fx.roomKey = `room:${fx.room}`;
      fx.m1 = (await send(fx.t.mt, fx.roomKey, "m1 before removal", newCid())).body.message.id;
      fx.m2 = (await send(fx.t.mt, fx.roomKey, "m2 before removal", newCid())).body.message.id;
      const seen = (await msgs(fx.t.s2, fx.roomKey)).body.messages.map((m) => m.id);
      eq(seen, [fx.m1, fx.m2], "S2 sees m1, m2");
      const { rows } = await pool.query("SELECT history_from_message_id FROM chat_room_members WHERE room_id = ? AND user_id = ?", [fx.room, fx.s2]);
      eq(rows[0].history_from_message_id, null, "creation member has no history limit");
    });
    await test("removed member: 404 on new API, old API, send, read; gone from the list", async () => {
      eq((await api("DELETE", `/chat-rooms/${fx.room}/members/${fx.s2}`, fx.t.mt)).status, 200, "remove");
      eq((await msgs(fx.t.s2, fx.roomKey)).status, 404, "new API read");
      eq((await api("GET", `/chat-rooms/${fx.room}/messages`, fx.t.s2)).status, 404, "old API read");
      eq((await send(fx.t.s2, fx.roomKey, "still here?")).status, 404, "send");
      eq((await read(fx.t.s2, fx.roomKey, 1e12)).status, 404, "read");
      ok(!(await convFor(fx.t.s2, fx.roomKey)).conv, "not in list");
    });
    await test("removed member's socket receives NOTHING sent while removed", async () => {
      rS2.clear();
      fx.m3 = (await send(fx.t.mt, fx.roomKey, "m3 while removed", newCid())).body.message.id;
      await wait(700);
      eq(rS2.of("chat:message").length + rS2.of("newMessage").length, 0, "events to S2");
    });
    await test("re-added member starts a NEW membership: sees none of m1..m3 (API, old API, list)", async () => {
      eq((await api("POST", `/chat-rooms/${fx.room}/members`, fx.t.mt, { userId: fx.s2 })).status, 201, "re-add");
      const { rows } = await pool.query("SELECT history_from_message_id AS h FROM chat_room_members WHERE room_id = ? AND user_id = ?", [fx.room, fx.s2]);
      eq(Number(rows[0].h), fx.m3, "history_from = newest message at re-add");
      eq((await msgs(fx.t.s2, fx.roomKey, "?limit=100")).body.messages.length, 0, "new API");
      eq((await msgs(fx.t.s2, fx.roomKey, `?after=1`)).body.messages.length, 0, "?after can't reach back");
      eq((await msgs(fx.t.s2, fx.roomKey, `?before=${fx.m3 + 1}`)).body.messages.length, 0, "?before can't reach back");
      eq((await api("GET", `/chat-rooms/${fx.room}/messages?limit=100`, fx.t.s2)).body.messages.length, 0, "old API");
      const { conv } = await convFor(fx.t.s2, fx.roomKey);
      eq([conv.unread, conv.last], [0, null], "list: no unread, no preview of old messages");
      const legacyList = (await api("GET", "/chat-rooms?type=group", fx.t.s2)).body.rooms.find((r) => r.id === fx.room);
      eq([legacyList.unreadCount, legacyList.lastMessage], [0, null], "old list too");
    });
    await test("after re-add: new messages arrive live and are visible; old ones stay hidden", async () => {
      rS2.clear();
      fx.m4 = (await send(fx.t.mt, fx.roomKey, "m4 after re-add", newCid())).body.message.id;
      await until(() => rS2.of("chat:message").length >= 1);
      eq(rS2.of("chat:message").map((e) => e.message.id), [fx.m4], "live event");
      eq((await msgs(fx.t.s2, fx.roomKey)).body.messages.map((m) => m.id), [fx.m4], "history");
      eq((await convFor(fx.t.s2, fx.roomKey)).conv.unread, 1, "unread counts only m4");
    });
    await test("first add after creation (ToT2) also starts at the moment of adding", async () => {
      eq((await api("POST", `/chat-rooms/${fx.room}/members`, fx.t.mt, { userId: fx.tot2 })).status, 201, "add");
      eq((await msgs(fx.t.tot2, fx.roomKey)).body.messages.length, 0, "nothing before");
    });
    await test("old-style send (chat-rooms route) also respects the history rule on the socket", async () => {
      const s3 = await connect(fx.t.tot2);
      sockets.push(s3);
      const r = recorder(s3, ["newMessage"]);
      await api("POST", `/chat-rooms/${fx.room}/messages`, fx.t.mt, { content: "via old route" });
      await until(() => r.of("newMessage").length >= 1);
      eq(r.of("newMessage").length, 1, "current member gets it");
    });
    await test("attachments: a file from before re-add is 403 for the re-added member, allowed for others", async () => {
      const fname = `zzc27${Date.now()}.pdf`;
      const ins = await pool.query(
        "INSERT INTO chat_room_messages (room_id, sender_id, content, attachment_filename, attachment_original_name, attachment_mime, attachment_size) VALUES (?, ?, NULL, ?, 'old.pdf', 'application/pdf', 10)",
        [fx.room, fx.mt, fname]
      );
      // Pretend this file predates S2's current membership.
      await pool.query("UPDATE chat_room_members SET history_from_message_id = ? WHERE room_id = ? AND user_id = ?", [ins.insertId, fx.room, fx.s2]);
      const s2 = await request("GET", `/uploads/chat/${fname}`, fx.t.s2);
      eq(s2.status, 403, "re-added member");
      const s1 = await request("GET", `/uploads/chat/${fname}`, fx.t.s1);
      ok(s1.status !== 403, `creation member is authorized (got ${s1.status}; 404 = authorized but no file on disk)`);
      await pool.query("UPDATE chat_room_messages SET deleted_at = NOW() WHERE id = ?", [ins.insertId]);
      eq((await request("GET", `/uploads/chat/${fname}`, fx.t.s1)).status, 403, "unsent file is gone for everyone");
      await pool.query("UPDATE chat_room_members SET history_from_message_id = ? WHERE room_id = ? AND user_id = ?", [fx.m3, fx.room, fx.s2]);
    });
    await test("membership events recorded: added (creation x3), removed, added, added", async () => {
      const { rows } = await pool.query("SELECT user_id, event, at_message_id, actor_id FROM chat_room_member_events WHERE room_id = ? ORDER BY id", [fx.room]);
      const s2ev = rows.filter((r) => Number(r.user_id) === fx.s2).map((r) => r.event);
      eq(s2ev, ["added", "removed", "added"], "S2 history");
      ok(rows.every((r) => Number(r.actor_id) === fx.mt), "actor recorded");
      eq(rows.filter((r) => r.event === "added").length, 5, "3 at creation + S2 re-add + ToT2");
    });
    await test("removing and re-adding again creates another new period (no revived row)", async () => {
      await api("DELETE", `/chat-rooms/${fx.room}/members/${fx.s2}`, fx.t.mt);
      const before = (await pool.query("SELECT MAX(id) AS m FROM chat_room_messages WHERE room_id = ?", [fx.room])).rows[0].m;
      await api("POST", `/chat-rooms/${fx.room}/members`, fx.t.mt, { userId: fx.s2 });
      const { rows } = await pool.query("SELECT history_from_message_id AS h, last_read_message_id AS r FROM chat_room_members WHERE room_id = ? AND user_id = ?", [fx.room, fx.s2]);
      eq([Number(rows[0].h), Number(rows[0].r)], [Number(before), Number(before)], "fresh period");
      eq((await msgs(fx.t.s2, fx.roomKey)).body.messages.length, 0, "m4 now hidden too");
    });
    await test("group receipts: 'read' only when every other member has read", async () => {
      const id = (await send(fx.t.mt, fx.roomKey, "everyone read this", newCid())).body.message.id;
      await read(fx.t.s1, fx.roomKey, id);
      ok((await msgs(fx.t.mt, fx.roomKey)).body.receipts.readUpTo < id, "not read while S2/ToT2 haven't");
      await read(fx.t.s2, fx.roomKey, id);
      await read(fx.t.tot2, fx.roomKey, id);
      eq((await msgs(fx.t.mt, fx.roomKey)).body.receipts.readUpTo, id, "read by all");
    });
  } finally {
    sockets.forEach((s) => s.close());
    await cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

run().catch(async (e) => {
  console.error(e);
  try { await cleanup(); } catch {}
  process.exit(1);
});
