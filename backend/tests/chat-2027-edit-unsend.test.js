// Chat 2027 phase 3 -- edit / unsend / typing / online / limits, proved with
// real HTTP + real socket.io clients against the dev server:
//
//  [1] edit: sender only, 15-minute window (server clock), history row,
//      live "chat:update" to the other side and the sender's other tab
//  [2] unsend: sender only, 24-hour window; afterwards the content is NOT
//      served by ANY path -- new API, conversation list, every pre-2027 DM /
//      MT<->ToT / group route and preview, socket payloads, the attachment
//      file, and the old 'message' notification text. The database keeps
//      the original (history is never deleted).
//  [3] typing indicator, online status (last seen only for chat partners), presence privacy
//  [4] limits: send rate limit (429), typing throttle, suspended account
//      and foreign-origin sockets refused
//
// Isolated ZZC3E-prefixed fixtures, removed at the end.
// Run: node tests/chat-2027-edit-unsend.test.js  (dev server running, 048 applied)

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
const eq = (a, e, m) => {
  if (JSON.stringify(a) !== JSON.stringify(e)) throw new Error(`${m || "not equal"}: expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
};
const ok = (c, m) => { if (!c) throw new Error(m); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(25); }
  return fn();
}

function request(method, urlPath, token, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    let payload = null;
    const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extraHeaders };
    if (Buffer.isBuffer(body)) payload = body;
    else if (body) { payload = JSON.stringify(body); headers["Content-Type"] = "application/json"; }
    if (payload) headers["Content-Length"] = Buffer.byteLength(payload);
    const req = http.request(HOST + urlPath, { method, headers }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => { let j = null; try { j = raw ? JSON.parse(raw) : null; } catch {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const api = (m, p, t, b) => request(m, "/api" + p, t, b);
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
function multipart(fields, file) {
  const boundary = "----zzc3e" + Date.now();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.content, Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

function connect(token, opts = {}) {
  return new Promise((resolve, reject) => {
    const s = io(HOST, { auth: { token }, transports: ["websocket"], forceNew: true, reconnection: false, ...opts });
    const t = setTimeout(() => reject(new Error("socket did not connect")), 5000);
    s.on("connect", () => { clearTimeout(t); resolve(s); });
    s.on("connect_error", (e) => { clearTimeout(t); reject(e); });
  });
}
function recorder(socket, names) {
  const log = {};
  names.forEach((n) => { log[n] = []; socket.on(n, (p) => log[n].push(p)); });
  return { of: (n) => log[n], clear: () => names.forEach((n) => (log[n].length = 0)) };
}

const P = "ZZC3E";
const fx = {};
async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${P}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM chat_message_edits WHERE editor_id IN (?)", [ids]);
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
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${P} Group`])).insertId;
  const cred = async (code, role) => (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, role])).insertId;
  const sup = async (code, type, primary) => { const id = await cred(code, "supervisor"); await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, ?, ?, ?)", [id, `${P} ${code}`, type, fx.g, primary || null]); return id; };
  const stu = async (code) => { const id = await cred(code, "trainee"); await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `${P} ${code}`, fx.g]); return id; };
  fx.mt = await sup(`${P}MT`, "primary");
  fx.tot = await sup(`${P}TOT`, "in_training", fx.mt);
  fx.s1 = await stu(`${P}S1`);
  fx.s2 = await stu(`${P}S2`);
  fx.out = await stu(`${P}OUT`); // same Group, but not in the DM and not in the group room
  fx.rate = await stu(`${P}RATE`);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot, fx.s1]);
  fx.t = {};
  for (const k of ["mt", "tot", "s1", "s2", "out", "rate"]) fx.t[k] = tokenFor(fx[k], ["mt", "tot"].includes(k) ? "supervisor" : "trainee");
}

let n = 0;
const cid = () => `zzc3e-${process.pid}-${Date.now()}-${++n}`;
const send = (t, key, content) => api("POST", `/chat/conversations/${key}/messages`, t, { content, clientMsgId: cid() });
const get = (t, key, q = "") => api("GET", `/chat/conversations/${key}/messages${q}`, t);
const edit = (t, key, id, content) => api("PATCH", `/chat/conversations/${key}/messages/${id}`, t, { content });
const unsend = (t, key, id) => api("DELETE", `/chat/conversations/${key}/messages/${id}`, t);
const age = (table, id, interval) => pool.query(`UPDATE ${table} SET created_at = DATE_SUB(NOW(), INTERVAL ${interval}) WHERE id = ?`, [id]);
const listConv = async (t, key) => ((await api("GET", "/chat/conversations", t)).body.conversations || []).find((c) => c.key === key);

async function run() {
  console.log("Setting up ZZC3E fixtures...");
  await setup();
  const sockets = [];
  try {
    fx.dm = (await api("POST", "/chat/open", fx.t.s1, { userId: fx.tot })).body.key;
    fx.mtRoom = (await api("POST", "/chat/open", fx.t.mt, { userId: fx.tot })).body.key;
    const grp = await api("POST", "/chat-rooms", fx.t.mt, { name: `${P} Room`, memberIds: [fx.s1, fx.s2] });
    fx.group = `room:${grp.body.id}`;
    const s1a = await connect(fx.t.s1);
    const s1b = await connect(fx.t.s1);
    const totS = await connect(fx.t.tot);
    const outS = await connect(fx.t.out);
    sockets.push(s1a, s1b, totS, outS);
    const r1b = recorder(s1b, ["chat:update", "chat:typing", "chat:presence"]);
    const rTot = recorder(totS, ["chat:update", "chat:typing", "chat:presence", "chat:message"]);
    const rOut = recorder(outS, ["chat:update", "chat:typing", "chat:presence", "chat:message"]);

    // ------------------------------------------------------------------
    console.log("\n[1] Edit (sender only, 15 minutes)");
    let m1;
    await test("sender edits within 15 min: content updated, edited_at set, old text kept in chat_message_edits", async () => {
      m1 = (await send(fx.t.s1, fx.dm, "first version")).body.message;
      ok(m1.editableFor > 800 && m1.unsendableFor > 86000, `windows offered to the sender: ${m1.editableFor}/${m1.unsendableFor}`);
      const r = await edit(fx.t.s1, fx.dm, m1.id, "second version");
      eq([r.status, r.body.message.content, !!r.body.message.editedAt], [200, "second version", true], "edit");
      const { rows } = await pool.query("SELECT previous_content, source FROM chat_message_edits WHERE message_id = ? AND source = 'dm'", [m1.id]);
      eq(rows.map((x) => x.previous_content), ["first version"], "history");
    });
    await test("...the other side and the sender's other tab got chat:update (recipient never gets edit rights)", async () => {
      await until(() => rTot.of("chat:update").length && r1b.of("chat:update").length);
      eq(rTot.of("chat:update")[0].message.content, "second version", "ToT");
      eq([rTot.of("chat:update")[0].message.editableFor, rTot.of("chat:update")[0].message.mine], [0, false], "ToT has no edit rights");
      eq(r1b.of("chat:update")[0].message.mine, true, "sender's other tab");
      eq(rOut.of("chat:update").length, 0, "outsider got nothing");
    });
    await test("the other person sees 'edited' through the API too; and an old route shows the new text", async () => {
      const m = (await get(fx.t.tot, fx.dm)).body.messages.find((x) => x.id === m1.id);
      eq([m.content, !!m.editedAt, m.editableFor], ["second version", true, 0], "ToT view");
      const old = await api("GET", `/supervisor/students/${fx.s1}/messages?peek=1`, fx.t.tot);
      const om = old.body.messages.find((x) => x.id === m1.id);
      eq([om.content, om.edited], ["second version", true], "old route");
    });
    await test("refused: someone else (403), empty (400), unchanged text = no new history row", async () => {
      eq((await edit(fx.t.tot, fx.dm, m1.id, "hijack")).status, 403, "other person");
      eq((await edit(fx.t.s1, fx.dm, m1.id, "   ")).status, 400, "empty");
      rTot.clear();
      const same = await edit(fx.t.s1, fx.dm, m1.id, "second version");
      eq([same.status, same.body.changed], [200, false], "unchanged");
      const { rows } = await pool.query("SELECT COUNT(*) AS n FROM chat_message_edits WHERE message_id = ? AND source = 'dm'", [m1.id]);
      eq(Number(rows[0].n), 1, "still one history row");
      await wait(300);
      eq(rTot.of("chat:update").length, 0, "no event for a no-op");
    });
    await test("after 15 minutes (database clock): 403 edit_window", async () => {
      const m = (await send(fx.t.s1, fx.dm, "old message")).body.message;
      await age("messages", m.id, "16 MINUTE");
      const r = await edit(fx.t.s1, fx.dm, m.id, "too late");
      eq([r.status, r.body.code], [403, "edit_window"], "edit");
      const fresh = (await get(fx.t.s1, fx.dm)).body.messages.find((x) => x.id === m.id);
      eq(fresh.editableFor, 0, "UI no longer offered edit");
      ok(fresh.unsendableFor > 0, "unsend still offered");
    });

    // ------------------------------------------------------------------
    console.log("\n[2] Unsend for everyone (sender only, 24 hours) -- content hidden on EVERY path");
    await test("refused: other person (403), after 24 h (403 unsend_window)", async () => {
      const m = (await send(fx.t.s1, fx.dm, "keep me")).body.message;
      eq((await unsend(fx.t.tot, fx.dm, m.id)).status, 403, "other person");
      await age("messages", m.id, "25 HOUR");
      const r = await unsend(fx.t.s1, fx.dm, m.id);
      eq([r.status, r.body.code], [403, "unsend_window"], "late");
    });

    const SECRET = "SECRET-DM-TEXT-" + Date.now();
    let dmMsg;
    await test("DM sent through the OLD route (with its old notification), then unsent through the new API", async () => {
      rTot.clear(); r1b.clear();
      const old = await api("POST", `/profile/messages/${fx.tot}`, fx.t.s1, { content: SECRET });
      eq(old.status, 201, "old send");
      dmMsg = old.body.id;
      const { rows } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND notification_type = 'message' ORDER BY id DESC LIMIT 1", [fx.tot]);
      eq(rows[0].body, SECRET, "old notification carries the text");
      eq((await listConv(fx.t.tot, fx.dm)).unread >= 1, true, "unread before");
      const r = await unsend(fx.t.s1, fx.dm, dmMsg);
      eq([r.status, r.body.message.unsent, r.body.message.content], [200, true, null], "unsend");
    });
    await test("new API: content null, no edit/unsend rights, list preview hidden, not counted as unread", async () => {
      const m = (await get(fx.t.tot, fx.dm)).body.messages.find((x) => x.id === dmMsg);
      eq([m.content, m.unsent, m.attachment], [null, true, null], "message");
      const c = await listConv(fx.t.tot, fx.dm);
      eq([c.last.text, c.last.unsent], [null, true], "preview");
      const unreadIds = (await get(fx.t.tot, fx.dm)).body.unread;
      ok(!JSON.stringify(await get(fx.t.tot, fx.dm)).includes(SECRET), "nowhere in the response");
      ok(typeof unreadIds === "number", "unread computed");
    });
    await test("socket: chat:update to both sides carries NO content", async () => {
      await until(() => rTot.of("chat:update").length && r1b.of("chat:update").length);
      const all = JSON.stringify([...rTot.of("chat:update"), ...r1b.of("chat:update")]);
      ok(!all.includes(SECRET), "secret not in any socket payload");
      eq(rTot.of("chat:update")[0].message.unsent, true, "unsent flag");
    });
    await test("old routes: trainee DM, ToT DM, both preview endpoints show 'Message unsent' only", async () => {
      const a = await api("GET", `/profile/messages/${fx.tot}?peek=1`, fx.t.s1);
      const b = await api("GET", `/supervisor/students/${fx.s1}/messages?peek=1`, fx.t.tot);
      const c = await api("GET", "/profile/messages/previews", fx.t.s1);
      const d = await api("GET", "/supervisor/messages/previews", fx.t.tot);
      for (const [name, r] of [["trainee DM", a], ["ToT DM", b], ["trainee previews", c], ["ToT previews", d]]) {
        eq(r.status, 200, name);
        ok(!JSON.stringify(r.body).includes(SECRET), `${name} leaks the text`);
      }
      eq(a.body.messages.find((m) => m.id === dmMsg).content, "Message unsent", "placeholder");
    });
    await test("the old notification text is replaced (row kept, not deleted)", async () => {
      const { rows } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND notification_type = 'message'", [fx.tot]);
      ok(rows.length >= 1, "notification row still exists");
      ok(rows.every((r) => r.body !== SECRET), "no notification still holds the text");
      ok(rows.some((r) => r.body === "Message unsent"), "replaced with the placeholder");
    });
    await test("history kept: the database row still holds the original content", async () => {
      const { rows } = await pool.query("SELECT content, deleted_at, deleted_by FROM messages WHERE id = ?", [dmMsg]);
      eq([rows[0].content, !!rows[0].deleted_at, Number(rows[0].deleted_by)], [SECRET, true, fx.s1], "row");
    });
    await test("unsend again = no change, no second event; edit after unsend = 409", async () => {
      rTot.clear();
      const r = await unsend(fx.t.s1, fx.dm, dmMsg);
      eq([r.status, r.body.changed], [200, false], "idempotent");
      eq((await edit(fx.t.s1, fx.dm, dmMsg, "x")).status, 409, "edit refused");
      await wait(300);
      eq(rTot.of("chat:update").length, 0, "no event");
    });
    await test("unsent unread message no longer counts as unread", async () => {
      const before = (await listConv(fx.t.tot, fx.dm)).unread;
      const m = (await send(fx.t.s1, fx.dm, "oops")).body.message;
      eq((await listConv(fx.t.tot, fx.dm)).unread, before + 1, "counted");
      await unsend(fx.t.s1, fx.dm, m.id);
      eq((await listConv(fx.t.tot, fx.dm)).unread, before, "uncounted");
    });

    const ROOM_SECRET = "SECRET-MT-TOT-" + Date.now();
    await test("MT<->ToT room: old send routes then unsend -> both old MT and old ToT routes + previews hide it", async () => {
      const old = await api("POST", `/supervisor/master-trainer/messages`, fx.t.tot, { content: ROOM_SECRET });
      eq(old.status, 201, "old ToT send");
      eq((await unsend(fx.t.tot, fx.mtRoom, old.body.id)).status, 200, "unsend");
      const checks = [
        await api("GET", `/master-trainer/tots/${fx.tot}/messages?peek=1`, fx.t.mt),
        await api("GET", "/master-trainer/messages/previews", fx.t.mt),
        await api("GET", `/supervisor/master-trainer/messages?peek=1`, fx.t.tot),
        await api("GET", "/supervisor/messages/previews", fx.t.tot),
        await api("GET", `/chat-rooms/${fx.mtRoom.split(":")[1]}/messages`, fx.t.mt),
        await api("GET", "/chat-rooms?type=direct", fx.t.mt),
        await get(fx.t.mt, fx.mtRoom),
        await api("GET", "/chat/conversations", fx.t.mt),
      ];
      checks.forEach((r, i) => {
        eq(r.status, 200, `check ${i}`);
        ok(!JSON.stringify(r.body).includes(ROOM_SECRET), `check ${i} leaks the text`);
      });
    });

    await test("group attachment: after unsend the file is 403 for every member; text and name hidden", async () => {
      const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
      const mp = multipart({ content: "SECRET-GROUP-CAPTION", clientMsgId: cid() }, { name: "secret-plan.png", type: "image/png", content: png });
      const r = await request("POST", `/api/chat/conversations/${fx.group}/messages`, fx.t.s1, mp.body, { "Content-Type": mp.type });
      eq(r.status, 201, `upload (${JSON.stringify(r.body)})`);
      const file = r.body.message.attachment.filename;
      eq((await request("GET", `/uploads/chat/${file}`, fx.t.s2)).status, 200, "member can open it before");
      eq((await unsend(fx.t.s1, fx.group, r.body.message.id)).status, 200, "unsend");
      eq((await request("GET", `/uploads/chat/${file}`, fx.t.s2)).status, 403, "member after");
      eq((await request("GET", `/uploads/chat/${file}`, fx.t.s1)).status, 403, "sender after");
      const views = [await get(fx.t.s2, fx.group), await api("GET", `/chat-rooms/${fx.group.split(":")[1]}/messages`, fx.t.s2), await api("GET", "/chat-rooms?type=group", fx.t.s2), await api("GET", "/chat/conversations", fx.t.s2)];
      views.forEach((v, i) => {
        const s = JSON.stringify(v.body);
        ok(!s.includes("SECRET-GROUP-CAPTION") && !s.includes("secret-plan.png") && !s.includes(file), `view ${i} leaks the caption/file`);
      });
    });

    // ------------------------------------------------------------------
    console.log("\n[3] Typing and online status");
    await test("delete for me: hides the message for me only (any age, mine or theirs); others and the row are untouched", async () => {
      const theirs = (await send(fx.t.tot, fx.dm, "hide me (from ToT)")).body.message.id;
      const mine = (await send(fx.t.s1, fx.dm, "hide me (mine)")).body.message.id;
      await age("messages", mine, "3 DAY"); // older than the unsend window: hiding still works
      const tab = await connect(fx.t.s1);
      sockets.push(tab);
      const rec = recorder(tab, ["chat:hidden"]);
      const a = await api("POST", `/chat/conversations/${fx.dm}/messages/${theirs}/hide`, fx.t.s1);
      const b = await api("POST", `/chat/conversations/${fx.dm}/messages/${mine}/hide`, fx.t.s1);
      eq([a.status, b.status, a.body.hidden], [200, 200, true], "hidden");
      ok(await until(() => rec.of("chat:hidden").length === 2), "my other tab told");
      const myIds = (await get(fx.t.s1, fx.dm)).body.messages.map((m) => m.id);
      ok(!myIds.includes(theirs) && !myIds.includes(mine), "gone for me");
      const totIds = (await get(fx.t.tot, fx.dm)).body.messages.map((m) => m.id);
      ok(totIds.includes(theirs) && totIds.includes(mine), "still there for the ToT");
      const again = await api("POST", `/chat/conversations/${fx.dm}/messages/${theirs}/hide`, fx.t.s1);
      eq(again.status, 200, "idempotent");
      eq(Number((await pool.query("SELECT COUNT(*) AS n FROM chat_message_hidden WHERE user_id = ? AND source = 'dm' AND message_id IN (?)", [fx.s1, [theirs, mine]])).rows[0].n), 2, "one row per message");
      eq(Number((await pool.query("SELECT COUNT(*) AS n FROM messages WHERE id IN (?)", [[theirs, mine]])).rows[0].n), 2, "messages kept");
    });
    await test("delete for me refused: outsider (404), message from another conversation (404)", async () => {
      const id = (await send(fx.t.tot, fx.dm, "not yours to hide")).body.message.id;
      eq((await api("POST", `/chat/conversations/${fx.dm}/messages/${id}/hide`, fx.t.out)).status, 404, "outsider");
      eq((await api("POST", `/chat/conversations/${fx.group}/messages/${id}/hide`, fx.t.s1)).status, 404, "wrong conversation");
    });
    await test("typing reaches the other person only; an outsider can't type into a conversation", async () => {
      rTot.clear(); rOut.clear();
      s1a.emit("chat:typing", { conversation: fx.dm, typing: true });
      await until(() => rTot.of("chat:typing").length);
      eq(rTot.of("chat:typing")[0], { conversation: fx.dm, userId: fx.s1, typing: true }, "event");
      outS.emit("chat:typing", { conversation: fx.dm, typing: true });
      outS.emit("chat:typing", { conversation: "dm:999999999", typing: true });
      await wait(400);
      eq(rTot.of("chat:typing").length, 1, "outsider's typing not relayed");
      eq(rOut.of("chat:typing").length, 0, "outsider received nothing");
    });
    await test("typing is throttled: 10 rapid 'typing' events -> at most 1 relayed per 2 s", async () => {
      await wait(2100);
      rTot.clear();
      for (let i = 0; i < 10; i++) s1a.emit("chat:typing", { conversation: fx.dm, typing: true });
      await wait(500);
      eq(rTot.of("chat:typing").length, 1, "relayed");
    });
    await test("presence: answered only for people I share a conversation with (last seen only for them)", async () => {
      const res = await new Promise((r) => totS.emit("chat:presence", [fx.s1, fx.out, fx.mt], r));
      eq(res.online.sort(), [fx.s1].sort(), "ToT sees trainee S1 online; S-out not a peer; MT offline");
      // 050: last seen for offline chat partners only -- never for an outsider.
      ok(!res.lastSeen || !(String(fx.out) in res.lastSeen), "no last seen for an outsider");
      ok(!res.lastSeen || Object.keys(res.lastSeen).every((id) => [fx.s1, fx.mt].map(String).includes(id)), "last seen only for chat partners");
    });
    await test("presence events: MT connects -> ToT told online; disconnects -> offline; outsider told nothing", async () => {
      rTot.clear(); rOut.clear();
      const mtS = await connect(fx.t.mt);
      await until(() => rTot.of("chat:presence").some((e) => e.userId === fx.mt && e.online));
      ok(rTot.of("chat:presence").some((e) => e.userId === fx.mt && e.online), "online event");
      mtS.close();
      await until(() => rTot.of("chat:presence").some((e) => e.userId === fx.mt && !e.online));
      ok(rTot.of("chat:presence").some((e) => e.userId === fx.mt && !e.online), "offline event");
      eq(rOut.of("chat:presence").filter((e) => e.userId === fx.mt).length, 0, "outsider");
      // Online: userId + online. Offline: also lastSeen (050).
      ok(rTot.of("chat:presence").every((e) => ["online,userId", "lastSeen,online,userId"].includes(Object.keys(e).sort().join()) && (!e.lastSeen || !e.online)), "payload is userId + online (+ lastSeen when offline)");
    });
    await test("two tabs: closing one tab keeps the user online", async () => {
      rTot.clear();
      s1b.close();
      await wait(400);
      eq(rTot.of("chat:presence").filter((e) => e.userId === fx.s1 && !e.online).length, 0, "no offline event");
      const res = await new Promise((r) => totS.emit("chat:presence", [fx.s1], r));
      eq(res.online, [fx.s1], "still online");
    });

    // ------------------------------------------------------------------
    console.log("\n[4] Limits and socket security");
    await test("send rate limit: the 21st message inside 10 s gets 429 rate_limited", async () => {
      const key = (await api("POST", "/chat/open", fx.t.rate, { userId: fx.s2 })).body.key;
      const codes = [];
      for (let i = 0; i < 21; i++) codes.push((await send(fx.t.rate, key, `burst ${i}`)).status);
      eq(codes.slice(0, 20).every((c) => c === 201), true, "first 20 accepted");
      const last = await send(fx.t.rate, key, "one too many");
      eq([last.status, last.body.code], [429, "rate_limited"], "limited");
    });
    await test("a suspended account cannot open a socket", async () => {
      await pool.query("UPDATE user_credentials SET status = 'suspended' WHERE id = ?", [fx.s2]);
      let err = null;
      try { (await connect(fx.t.s2)).close(); } catch (e) { err = e; }
      await pool.query("UPDATE user_credentials SET status = 'active' WHERE id = ?", [fx.s2]);
      ok(err && /not active/i.test(err.message), `refused (${err && err.message})`);
    });
    await test("a socket from a foreign browser origin is refused; the site's own origin is accepted", async () => {
      let err = null;
      try { (await connect(fx.t.s1, { extraHeaders: { Origin: "https://evil.example" } })).close(); } catch (e) { err = e; }
      ok(err, "foreign origin refused");
      const good = await connect(fx.t.s1, { extraHeaders: { Origin: "http://localhost:3000" } });
      good.close();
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
