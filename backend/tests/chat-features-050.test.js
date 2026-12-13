// Chat features of migration 050, end to end through the API + sockets:
// reply, reactions, message info ("seen at"), voice notes and files in a
// trainer <-> trainee direct chat, forward, search, pin, mute, last seen.
// Who may see / do what is checked for each one.
//
// Runs against the dev server (localhost:3000); fixtures ZZCF*, removed after.
// Skipped (passes) when 050 is not applied.
const path = require("path");
const fs = require("fs");
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const HOST = "http://localhost:3000";
const PREFIX = "ZZCF";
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
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(20); }
  return fn();
}
async function api(method, p, token, body) {
  const isForm = body instanceof FormData;
  const res = await fetch(HOST + "/api" + p, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && !isForm ? { "Content-Type": "application/json" } : {}) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}
const fileGet = async (name, token) => (await fetch(`${HOST}/uploads/chat/${encodeURIComponent(name)}`, { headers: { Authorization: `Bearer ${token}` } })).status;
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
function connect(token) {
  return new Promise((resolve, reject) => {
    const s = io(HOST, { auth: { token }, transports: ["websocket"], forceNew: true });
    const t = setTimeout(() => reject(new Error("socket did not connect")), 5000);
    s.on("connect", () => { clearTimeout(t); resolve(s); });
    s.on("connect_error", (e) => { clearTimeout(t); reject(e); });
  });
}
let n = 0;
const cid = () => `zzcf-${process.pid}-${Date.now()}-${++n}`;
const send = (tok, key, content, extra = {}) => api("POST", `/chat/conversations/${key}/messages`, tok, { content, clientMsgId: cid(), ...extra });
// A tiny "recording": real WebM (EBML) header bytes, then filler.
const webm = () => new Blob([Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(400, 7)])], { type: "audio/webm" });
function voiceForm(duration, content) {
  const f = new FormData();
  f.append("clientMsgId", cid());
  if (content) f.append("content", content);
  f.append("duration", String(duration));
  f.append("attachment", webm(), "voice.webm");
  return f;
}

const fx = {};
async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    for (const t of ["chat_message_reactions", "chat_read_events", "chat_conversation_prefs", "chat_last_seen"]) {
      await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids]).catch(() => {});
    }
    // files these fixtures uploaded
    const { rows: files } = await pool.query(
      `SELECT attachment_filename AS f FROM messages WHERE sender_id IN (?) AND attachment_filename IS NOT NULL
       UNION SELECT attachment_filename FROM chat_room_messages WHERE sender_id IN (?) AND attachment_filename IS NOT NULL`, [ids, ids]
    ).catch(() => ({ rows: [] }));
    files.forEach((r) => { try { fs.unlinkSync(path.join(cfg.uploadsDir, "chat", r.f)); } catch {} });
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM chat_message_hidden WHERE user_id IN (?)", [ids]);
    await pool.query("DELETE FROM chats WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM chat_rooms WHERE created_by IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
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
  const g = async (nm) => (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${PREFIX} ${nm}`])).insertId;
  fx.g = await g("Group");
  fx.g2 = await g("Other");
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
  const sup = async (code, type, group, primary) => {
    const id = await cred(`${PREFIX}${code}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, ?, ?, ?)", [id, `${PREFIX} ${code}`, type, group, primary || null]);
    return id;
  };
  const stu = async (code, group) => {
    const id = await cred(`${PREFIX}${code}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `${PREFIX} ${code}`, group]);
    return id;
  };
  fx.mt = await sup("MT", "primary", fx.g);
  fx.tot = await sup("TOT", "in_training", fx.g, fx.mt);
  fx.t1 = await stu("T1", fx.g);
  fx.t2 = await stu("T2", fx.g);
  fx.out = await stu("OUT", fx.g2); // another Group
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.tot, fx.t1, fx.tot, fx.t2]);
  fx.tok = Object.fromEntries(["mt", "tot", "t1", "t2", "out"].map((k) => [k, tokenFor(fx[k], ["t1", "t2", "out"].includes(k) ? "trainee" : "supervisor")]));
}

async function run() {
  const { rows: has } = await pool.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'messages' AND COLUMN_NAME = 'reply_to_id'");
  if (!Number(has[0].n)) { console.log("skipped: migration 050 not applied"); return true; }
  await setup();
  const ev = { tot: [], t1: [], t2: [], mt: [] };
  const sockets = {};
  for (const who of Object.keys(ev)) {
    const s = await connect(fx.tok[who]);
    ["chat:message", "chat:reaction", "chat:prefs", "chat:presence", "chat:read"].forEach((e) => s.on(e, (p) => ev[who].push({ e, at: Date.now(), ...p })));
    sockets[who] = s;
  }
  try {
    const dm = (await api("POST", "/chat/open", fx.tok.tot, { userId: fx.t1 })).body.key; // ToT <-> trainee (messages table)
    const g = await api("POST", "/chat-rooms", fx.tok.mt, { name: `${PREFIX} Room`, memberIds: [fx.tot, fx.t1, fx.t2] });
    const room = `room:${g.body.id}`;
    const feat = (await api("GET", "/chat/conversations", fx.tok.tot)).body.features;

    console.log("\nfeatures");
    await test("the server says 050 is installed, with the reaction list", async () => {
      eq(feat.v050, true, "v050");
      eq(feat.reactions.length, 6, "reactions");
    });

    console.log("\n1. Reply");
    let a1, r1;
    await test("trainee replies to the ToT's message: the reply carries the quote (sender + text)", async () => {
      a1 = (await send(fx.tok.tot, dm, "Can you send the report?")).body.message;
      const r = await send(fx.tok.t1, dm, "Sure, tonight", { replyToId: a1.id });
      eq(r.status, 201, `send ${JSON.stringify(r.body)}`);
      r1 = r.body.message;
      eq([r1.replyTo.id, r1.replyTo.senderId, r1.replyTo.text], [a1.id, fx.tot, "Can you send the report?"], "quote");
      const page = (await api("GET", `/chat/conversations/${dm}/messages?limit=10`, fx.tok.tot)).body.messages;
      eq(page.find((m) => m.id === r1.id).replyTo.text, "Can you send the report?", "quote in history");
    });
    await test("reply to a message of ANOTHER chat is refused", async () => {
      const other = (await send(fx.tok.mt, room, "room message")).body.message;
      eq((await send(fx.tok.t1, dm, "x", { replyToId: other.id })).status, 400, "status");
    });
    await test("the original is unsent: the quote says unsent, its text is gone", async () => {
      eq((await api("DELETE", `/chat/conversations/${dm}/messages/${a1.id}`, fx.tok.tot)).status, 200, "unsend");
      const page = (await api("GET", `/chat/conversations/${dm}/messages?limit=10`, fx.tok.t1)).body.messages;
      const q = page.find((m) => m.id === r1.id).replyTo;
      eq([q.unsent, q.text], [true, null], "quote");
    });

    console.log("\n2. Reactions");
    let m2;
    await test("trainee reacts 👍: saved, and the ToT gets it live", async () => {
      m2 = (await send(fx.tok.tot, dm, "Well done today")).body.message;
      const before = ev.tot.length;
      const r = await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t1, { emoji: "👍" });
      eq(r.status, 200, JSON.stringify(r.body));
      eq(r.body.reactions.map((x) => ({ userId: x.userId, emoji: x.emoji })), [{ userId: fx.t1, emoji: "👍" }], "reactions");
      ok(typeof r.body.reactions[0].name === "string" && r.body.reactions[0].name.startsWith(PREFIX), "reactor name");
      ok(await until(() => ev.tot.slice(before).some((e) => e.e === "chat:reaction" && e.id === m2.id && e.reactions.length === 1)), "no live reaction");
      // WhatsApp-style notice data: who, which emoji, whose message, a preview.
      const live = ev.tot.slice(before).find((e) => e.e === "chat:reaction" && e.id === m2.id);
      eq([live.by, live.emoji, live.senderId, live.preview], [fx.t1, "👍", fx.tot, "Well done today"], "notice data");
    });
    await test("changing it to ❤️ replaces it (one per person); the ToT adds 😂", async () => {
      await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t1, { emoji: "❤️" });
      const r = await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.tot, { emoji: "😂" });
      eq(r.body.reactions.map((x) => x.emoji).sort(), ["❤️", "😂"].sort(), "two reactions");
      const page = (await api("GET", `/chat/conversations/${dm}/messages?limit=10`, fx.tok.t1)).body.messages;
      eq(page.find((m) => m.id === m2.id).reactions.length, 2, "in history");
    });
    await test("removing my reaction; an emoji outside the list is refused; an outsider can't react", async () => {
      eq((await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t1, { emoji: null })).body.reactions.map((x) => ({ userId: x.userId, emoji: x.emoji })), [{ userId: fx.tot, emoji: "😂" }], "removed");
      // Any single emoji (the "+" panel), like WhatsApp -- not text, not two emojis.
      for (const e of ["🔥", "👍🏽", "🇱🇧", "👨‍👩‍👧"]) eq((await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t1, { emoji: e })).status, 200, "emoji " + e);
      for (const e of ["ok", "👍👍", "#", "<b>x</b>", "1"]) eq((await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t1, { emoji: e })).status, 400, "not one emoji: " + e);
      await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t1, { emoji: null });
      eq((await api("POST", `/chat/conversations/${dm}/messages/${m2.id}/react`, fx.tok.t2, { emoji: "👍" })).status, 404, "outsider");
    });
    await test("group: reactions reach every member live", async () => {
      const gm = (await send(fx.tok.mt, room, "Session at 5")).body.message;
      const marks = { tot: ev.tot.length, t2: ev.t2.length };
      await api("POST", `/chat/conversations/${room}/messages/${gm.id}/react`, fx.tok.t1, { emoji: "🙏" });
      ok(await until(() => ev.tot.slice(marks.tot).some((e) => e.e === "chat:reaction" && e.id === gm.id)), "tot");
      ok(await until(() => ev.t2.slice(marks.t2).some((e) => e.e === "chat:reaction" && e.id === gm.id)), "t2");
    });

    console.log("\n3. Message info (seen at)");
    await test("DM: before reading -> not read; after the trainee reads -> read, with the time", async () => {
      const m = (await send(fx.tok.tot, dm, "Info test")).body.message;
      let info = (await api("GET", `/chat/conversations/${dm}/messages/${m.id}/info`, fx.tok.tot)).body;
      eq([info.people.length, info.people[0].read, info.people[0].readAt], [1, false, null], "unread");
      await api("POST", `/chat/conversations/${dm}/read`, fx.tok.t1, { upTo: m.id });
      info = (await api("GET", `/chat/conversations/${dm}/messages/${m.id}/info`, fx.tok.tot)).body;
      ok(info.people[0].read && info.people[0].readAt, `read with time ${JSON.stringify(info.people)}`);
      eq(info.people[0].userId, fx.t1, "who");
      eq((await api("GET", `/chat/conversations/${dm}/messages/${m.id}/info`, fx.tok.t1)).status, 403, "only the sender");
    });
    await test("answering without opening /read first: the ToT's tick turns blue live, info has the time", async () => {
      const m = (await send(fx.tok.tot, dm, "Quick question")).body.message;
      const before = ev.tot.length;
      const r = await send(fx.tok.t1, dm, "Quick answer", { replyToId: m.id });
      eq(r.status, 201, JSON.stringify(r.body));
      ok(await until(() => ev.tot.slice(before).some((e) => e.e === "chat:read" && e.userId === fx.t1 && e.upTo >= m.id)), "no live chat:read to the ToT");
      const info = (await api("GET", `/chat/conversations/${dm}/messages/${m.id}/info`, fx.tok.tot)).body;
      ok(info.people[0].read && info.people[0].readAt, `read with time ${JSON.stringify(info.people)}`);
      // Sending again with nothing new from the ToT: no extra read event.
      const mark = ev.tot.length;
      await send(fx.tok.t1, dm, "And one more thing");
      await wait(400);
      ok(!ev.tot.slice(mark).some((e) => e.e === "chat:read"), "a send over only my own messages announced a read");
    });
    await test("group: lists each member; read by the ones who read", async () => {
      const m = (await send(fx.tok.mt, room, "Group info test")).body.message;
      await api("POST", `/chat/conversations/${room}/read`, fx.tok.t2, { upTo: m.id });
      const info = (await api("GET", `/chat/conversations/${room}/messages/${m.id}/info`, fx.tok.mt)).body;
      eq(info.people.map((p) => p.userId).sort(), [fx.tot, fx.t1, fx.t2].sort(), "members");
      eq(info.people.filter((p) => p.read).map((p) => p.userId), [fx.t2], "read by t2 only");
    });

    console.log("\n4. Voice notes + files in a ToT <-> trainee direct chat");
    let voice;
    await test("trainee sends a 7 s voice note to the ToT: stored, ToT gets it live with the length", async () => {
      const before = ev.tot.length;
      const r = await api("POST", `/chat/conversations/${dm}/messages`, fx.tok.t1, voiceForm(7));
      eq(r.status, 201, JSON.stringify(r.body));
      voice = r.body.message;
      eq([voice.attachment.mime, voice.attachment.duration, voice.content], ["audio/webm", 7, null], "voice");
      ok(await until(() => ev.tot.slice(before).some((e) => e.e === "chat:message" && e.message.id === voice.id)), "not live");
      const list = (await api("GET", "/chat/conversations", fx.tok.tot)).body.conversations;
      eq(list.find((c) => c.key === dm).last.text, "🎤 Voice message", "list preview");
    });
    await test("the file: the ToT and the trainee can open it; another trainee / another Group can't", async () => {
      const f = voice.attachment.filename;
      eq(await fileGet(f, fx.tok.tot), 200, "tot");
      eq(await fileGet(f, fx.tok.t1), 200, "sender");
      ok([403, 404].includes(await fileGet(f, fx.tok.t2)), "t2 blocked");
      ok([403, 404].includes(await fileGet(f, fx.tok.out)), "other group blocked");
    });
    await test("a fake 'voice note' (HTML inside) is refused", async () => {
      const f = new FormData();
      f.append("clientMsgId", cid());
      f.append("attachment", new Blob(["<html><script>alert(1)</script></html>"], { type: "audio/webm" }), "voice.webm");
      eq((await api("POST", `/chat/conversations/${dm}/messages`, fx.tok.t1, f)).status, 400, "status");
    });
    await test("unsent voice note: its file can no longer be opened", async () => {
      const r = await api("POST", `/chat/conversations/${dm}/messages`, fx.tok.t1, voiceForm(3));
      await api("DELETE", `/chat/conversations/${dm}/messages/${r.body.message.id}`, fx.tok.t1);
      ok([403, 404].includes(await fileGet(r.body.message.attachment.filename, fx.tok.tot)), "still opens");
    });

    console.log("\n5. Forward");
    await test("the ToT forwards the trainee's voice note to the group: members get it live, marked forwarded, and can open the file", async () => {
      const before = ev.t2.length;
      const r = await api("POST", `/chat/conversations/${dm}/messages/${voice.id}/forward`, fx.tok.tot, { to: [room] });
      eq(r.status, 201, JSON.stringify(r.body));
      const fm = r.body.forwarded[0].message;
      eq([fm.forwarded, fm.attachment.duration, fm.senderId], [true, 7, fx.tot], "forwarded copy");
      ok(await until(() => ev.t2.slice(before).some((e) => e.e === "chat:message" && e.message.id === fm.id && e.message.forwarded)), "t2 not live");
      eq(await fileGet(fm.attachment.filename, fx.tok.t2), 200, "t2 can open the forwarded file");
    });
    await test("forward refused: to a chat that isn't mine (404), to more than 5 chats (400), an unsent message (409)", async () => {
      const m = (await send(fx.tok.tot, dm, "fw")).body.message;
      const outsiderDm = (await api("POST", "/chat/open", fx.tok.t2, { userId: fx.t1 })).body.key;
      eq((await api("POST", `/chat/conversations/${dm}/messages/${m.id}/forward`, fx.tok.tot, { to: [outsiderDm] })).status, 404, "not mine");
      eq((await api("POST", `/chat/conversations/${dm}/messages/${m.id}/forward`, fx.tok.tot, { to: ["room:1", "room:2", "room:3", "room:4", "room:5", "room:6"] })).status, 400, "too many");
      await api("DELETE", `/chat/conversations/${dm}/messages/${m.id}`, fx.tok.tot);
      eq((await api("POST", `/chat/conversations/${dm}/messages/${m.id}/forward`, fx.tok.tot, { to: [room] })).status, 409, "unsent");
    });

    console.log("\n6. Search");
    await test("finds words in this chat only; not unsent, not 'deleted for me'", async () => {
      const a = (await send(fx.tok.tot, dm, "the BLUE folder is ready")).body.message;
      const b = (await send(fx.tok.t1, dm, "blue or red?")).body.message;
      const c = (await send(fx.tok.tot, dm, "blue again")).body.message;
      await api("DELETE", `/chat/conversations/${dm}/messages/${c.id}`, fx.tok.tot);
      await api("POST", `/chat/conversations/${dm}/messages/${b.id}/hide`, fx.tok.tot);
      await send(fx.tok.mt, room, "blue in the group");
      const r = await api("GET", `/chat/conversations/${dm}/search?q=blue`, fx.tok.tot);
      eq(r.body.results.map((x) => x.id), [a.id], "ToT results");
      eq((await api("GET", `/chat/conversations/${dm}/search?q=blue`, fx.tok.t1)).body.results.map((x) => x.id), [b.id, a.id], "trainee results");
      eq((await api("GET", `/chat/conversations/${dm}/search?q=b`, fx.tok.tot)).status, 400, "too short");
      eq((await api("GET", `/chat/conversations/${dm}/search?q=%25%25`, fx.tok.tot)).body.results.length, 0, "% is literal");
    });

    console.log("\n7-8. Pin + mute");
    await test("pin: shown pinned in my list only; my other tabs are told", async () => {
      const before = ev.tot.length;
      const r = await api("POST", `/chat/conversations/${dm}/prefs`, fx.tok.tot, { pinned: true });
      eq(r.body.pinned, true, "pinned");
      eq((await api("GET", "/chat/conversations", fx.tok.tot)).body.conversations.find((c) => c.key === dm).pinned, true, "list");
      eq((await api("GET", "/chat/conversations", fx.tok.t1)).body.conversations.find((c) => c.key === dm).pinned, false, "not for the other person");
      ok(await until(() => ev.tot.slice(before).some((e) => e.e === "chat:prefs" && e.conversation === dm && e.pinned)), "no live prefs");
    });
    await test("at most 5 pinned chats", async () => {
      const keys = [];
      for (let i = 0; i < 5; i++) keys.push((await api("POST", "/chat-rooms", fx.tok.tot, { name: `${PREFIX} P${i}`, memberIds: [fx.t1] })).body.id);
      for (let i = 0; i < 4; i++) eq((await api("POST", `/chat/conversations/room:${keys[i]}/prefs`, fx.tok.tot, { pinned: true })).status, 200, `pin ${i}`);
      const sixth = await api("POST", `/chat/conversations/room:${keys[4]}/prefs`, fx.tok.tot, { pinned: true });
      eq([sixth.status, sixth.body.code], [400, "pin_limit"], "6th");
      eq((await api("POST", `/chat/conversations/${dm}/prefs`, fx.tok.tot, { pinned: false })).body.pinned, false, "unpin");
    });
    await test("mute 8 hours / always / off; bad value refused", async () => {
      let r = await api("POST", `/chat/conversations/${room}/prefs`, fx.tok.t1, { mute: "8h" });
      ok(r.body.muted && r.body.mutedUntil, JSON.stringify(r.body));
      eq((await api("GET", "/chat/conversations", fx.tok.t1)).body.conversations.find((c) => c.key === room).muted, true, "list");
      eq((await api("GET", "/chat/conversations", fx.tok.t2)).body.conversations.find((c) => c.key === room).muted, false, "others unaffected");
      r = await api("POST", `/chat/conversations/${room}/prefs`, fx.tok.t1, { mute: "always" });
      eq(r.body.muted, true, "always");
      r = await api("POST", `/chat/conversations/${room}/prefs`, fx.tok.t1, { mute: "off" });
      eq(r.body.muted, false, "off");
      eq((await api("POST", `/chat/conversations/${room}/prefs`, fx.tok.t1, { mute: "forever-ish" })).status, 400, "bad");
    });

    console.log("\n10. Last seen");
    await test("the trainee goes offline: the ToT gets 'offline' with last seen; asking also returns it", async () => {
      const before = ev.tot.length;
      sockets.t1.close();
      ok(await until(() => ev.tot.slice(before).some((e) => e.e === "chat:presence" && e.userId === fx.t1 && !e.online && e.lastSeen)), "no lastSeen in event");
      const ans = await new Promise((r) => sockets.tot.emit("chat:presence", [fx.t1], r));
      ok(!ans.online.includes(fx.t1) && ans.lastSeen && ans.lastSeen[fx.t1], `ask ${JSON.stringify(ans)}`);
      sockets.t1 = await connect(fx.tok.t1);
    });
    await test("last seen is never given about someone I share no chat with", async () => {
      const ans = await new Promise((r) => sockets.t2.emit("chat:presence", [fx.out], r));
      eq([ans.online, ans.lastSeen || {}], [[], {}], "nothing");
    });
  } finally {
    Object.values(sockets).forEach((s) => s.close());
    await wait(300);
    await cleanup();
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
    console.log(`\nleftover fixtures: ${rows[0].n}`);
  }
  return results.every((r) => r.ok);
}

run()
  .then((pass) => {
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${"=".repeat(60)}\n${results.length - failed}/${results.length} passed\n${"=".repeat(60)}`);
    process.exit(pass ? 0 : 1);
  })
  .catch(async (err) => {
    console.error(err);
    try { await cleanup(); } catch {}
    process.exit(1);
  });
