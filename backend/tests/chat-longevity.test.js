// Chat after years of use -- a direct chat and a Group chat each holding
// years of history (tens of thousands of messages, Arabic, emoji, mixed
// text) must still open fast, page back to the very first message without
// losing or repeating one, count unread exactly, search old messages, and
// keep every character exactly as it was sent. Every message here belongs to
// isolated ZZCL fixtures and is deleted at the end.
const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = `http://localhost:${process.env.PORT || 3000}`;
const PREFIX = "ZZCL";
const DM_COUNT = 20000; // ~11 a day for 5 years
const ROOM_COUNT = 50000; // ~27 a day for 5 years
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${err.message}`);
  }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg || "not equal"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const started = Date.now();
    const req = http.request(
      BASE + "/api" + urlPath,
      { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) } },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch {}
          resolve({ status: res.statusCode, body: json, raw, ms: Date.now() - started });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

const fx = {};
async function cleanup() {
  const { rows } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    for (const t of ["chat_message_reactions", "chat_read_events", "chat_conversation_prefs", "chat_last_seen", "chat_message_hidden"]) {
      await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids]).catch(() => {});
    }
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    // Messages go with their chat / room (ON DELETE CASCADE); delete them in
    // chunks first anyway so one huge cascade never holds a long lock.
    const { rows: chats } = await pool.query("SELECT id FROM chats WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    for (const c of chats) while ((await pool.query("DELETE FROM messages WHERE chat_id = ? LIMIT 10000", [c.id])).affectedRows > 0);
    const { rows: rooms } = await pool.query("SELECT id FROM chat_rooms WHERE created_by IN (?)", [ids]);
    for (const r of rooms) while ((await pool.query("DELETE FROM chat_room_messages WHERE room_id = ? LIMIT 10000", [r.id])).affectedRows > 0);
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

// Real-life text: Arabic, English, mixed, emoji (incl. skin tones / ZWJ families).
const TEXTS = [
  "مرحبا، كيفك اليوم؟", "Session moved to 4pm", "تمام 👍🏽", "شكراً كتير ❤️",
  "Can you send the file?", "بكرا الساعة ٣ إن شاء الله", "👨‍👩‍👧‍👦 family day", "ok",
  "الواجب لازم يتسلّم قبل الجمعة", "Good morning ☀️", "😂😂😂", "سؤال: شو المطلوب بالتقرير؟",
];
async function bulk(table, convCol, convId, senders, count, startDate) {
  const spanMs = 5 * 365 * 24 * 3600 * 1000;
  const start = new Date(startDate).getTime();
  const BATCH = 2000;
  for (let i = 0; i < count; i += BATCH) {
    const vals = [];
    const params = [];
    for (let j = i; j < Math.min(count, i + BATCH); j++) {
      const at = new Date(start + Math.floor((spanMs * j) / count));
      let text = `${TEXTS[j % TEXTS.length]} #${j}`;
      if (j === 0) text = "ZZCL first message ever — أول رسالة";
      if (j === 7) text = "Year-one needle: ZZCLOLDNEEDLE";
      if (j === 11) text = "Sale 50%_off ZZCL";
      vals.push("(?, ?, ?, ?)");
      params.push(convId, senders[j % senders.length], text, at.toISOString().slice(0, 19).replace("T", " "));
    }
    await pool.query(`INSERT INTO ${table} (${convCol}, sender_id, content, created_at) VALUES ${vals.join(",")}`, params);
  }
}

async function setup() {
  await cleanup();
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${PREFIX} Group`])).insertId;
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [`${PREFIX}${code}`, role])).insertId;
  const sup = async (code, type, primary) => {
    const id = await cred(code, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, ?, ?, ?)", [id, `${PREFIX} ${code}`, type, fx.g, primary || null]);
    return id;
  };
  const stu = async (code) => {
    const id = await cred(code, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `${PREFIX} ${code}`, fx.g]);
    return id;
  };
  fx.mt = await sup("MT", "primary");
  fx.tot = await sup("TOT", "in_training", fx.mt);
  fx.t1 = await stu("T1");
  fx.t2 = await stu("T2");
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.tot, fx.t1, fx.tot, fx.t2]);
  fx.tok = { mt: tokenFor(fx.mt, "supervisor"), tot: tokenFor(fx.tot, "supervisor"), t1: tokenFor(fx.t1, "trainee"), t2: tokenFor(fx.t2, "trainee") };

  const open = await api("POST", "/chat/open", fx.tok.tot, { userId: fx.t1 });
  if (!open.body || !open.body.key) throw new Error("open DM: " + open.raw);
  fx.dm = open.body.key;
  fx.dmId = Number(fx.dm.split(":")[1]);
  const room = await api("POST", "/chat-rooms", fx.tok.mt, { name: `${PREFIX} Room`, memberIds: [fx.tot, fx.t1, fx.t2] });
  if (!room.body || !room.body.id) throw new Error("create room: " + room.raw);
  fx.roomId = Number(room.body.id);
  fx.room = `room:${fx.roomId}`;

  console.log(`  filling ${DM_COUNT.toLocaleString()} direct + ${ROOM_COUNT.toLocaleString()} Group messages over 5 years...`);
  const t0 = Date.now();
  await bulk("messages", "chat_id", fx.dmId, [fx.tot, fx.t1], DM_COUNT, "2021-12-01T08:00:00Z");
  await bulk("chat_room_messages", "room_id", fx.roomId, [fx.mt, fx.tot, fx.t1, fx.t2], ROOM_COUNT, "2021-12-01T08:00:00Z");
  console.log(`  filled in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);
  await pool.query("UPDATE chats SET last_message_at = NOW() WHERE id = ?", [fx.dmId]);
}

/** Pages back from the newest message to the first, 100 at a time. */
async function walkAll(key, token) {
  const ids = [];
  let before = 0;
  let pages = 0;
  let slowest = 0;
  for (;;) {
    const r = await api("GET", `/chat/conversations/${encodeURIComponent(key)}/messages?limit=100${before ? `&before=${before}` : ""}`, token);
    if (r.status !== 200) throw new Error(`page ${pages}: ${r.status} ${r.raw.slice(0, 200)}`);
    slowest = Math.max(slowest, r.ms);
    const page = r.body.messages.map((m) => Number(m.id));
    for (let i = 1; i < page.length; i++) if (!(page[i] > page[i - 1])) throw new Error(`page ${pages} not oldest-first`);
    if (before && page.length && page[page.length - 1] >= before) throw new Error(`page ${pages} overlaps the previous one`);
    ids.unshift(...page);
    pages++;
    if (!r.body.hasMore) break;
    before = page[0];
  }
  return { ids, pages, slowest };
}

async function main() {
  const { rows: has } = await pool.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'messages' AND COLUMN_NAME = 'reply_to_id'");
  if (!Number(has[0].n)) { console.log("skipped: migration 050 not applied"); return true; }
  console.log("Setting up isolated ZZCL fixtures...");
  await setup();

  console.log("Opening and listing after 5 years");
  // Years unread: counted inside the newest UNREAD_WINDOW (1,000) messages
  // only -- the page shows anything over 99 as "99+" anyway. The trainee
  // wrote half of the direct chat's window and a quarter of the Group's.
  await test("chat list: years of unread show as 99+ (counted in the newest 1,000), still fast", async () => {
    const r = await api("GET", "/chat/conversations", fx.tok.t1);
    eq(r.status, 200, r.raw);
    const dm = r.body.conversations.find((c) => c.key === fx.dm);
    const room = r.body.conversations.find((c) => c.key === fx.room);
    ok(dm && room, "both listed");
    eq(dm.unread, 500, "direct: the ToT's half of the newest 1,000");
    eq(room.unread, 750, "group: the others' three quarters of the newest 1,000");
    eq(r.body.totalUnread, 1250, "total badge (shown as 99+)");
    const old = await api("GET", "/chat-rooms?type=group", fx.tok.t1);
    eq(old.status, 200, old.raw);
    eq(Number(old.body.rooms.find((x) => Number(x.id) === fx.roomId).unread_count ?? old.body.rooms.find((x) => Number(x.id) === fx.roomId).unreadCount), 750, "older Group Chats list agrees");
    eq(dm.last.text, `${TEXTS[(DM_COUNT - 1) % TEXTS.length]} #${DM_COUNT - 1}`, "direct preview = newest message");
    ok(r.ms < 1500, `list took ${r.ms} ms`);
    console.log(`      list: ${r.ms} ms`);
  });
  await test("opening a chat: newest 50, in order, fast", async () => {
    for (const key of [fx.dm, fx.room]) {
      const r = await api("GET", `/chat/conversations/${encodeURIComponent(key)}/messages`, fx.tok.t1);
      eq(r.status, 200, r.raw);
      eq(r.body.messages.length, 50, "50 newest");
      eq(r.body.hasMore, true, "older ones exist");
      const total = key === fx.dm ? DM_COUNT : ROOM_COUNT;
      eq(r.body.messages[49].content, `${TEXTS[(total - 1) % TEXTS.length]} #${total - 1}`, "last one is the newest");
      ok(r.ms < 800, `open took ${r.ms} ms`);
      console.log(`      open ${key.split(":")[0]}: ${r.ms} ms`);
    }
  });

  console.log("\nScrolling all the way back");
  for (const [key, total, label] of [[fx.dm, DM_COUNT, "direct"], [fx.room, ROOM_COUNT, "Group"]]) {
    await test(`${label}: every one of ${total.toLocaleString()} messages reached once, none lost, none repeated`, async () => {
      const w = await walkAll(key, fx.tok.t1);
      eq(w.ids.length, total, "count");
      eq(new Set(w.ids).size, total, "no duplicates");
      const table = key === fx.dm ? "messages" : "chat_room_messages";
      const col = key === fx.dm ? "chat_id" : "room_id";
      const { rows } = await pool.query(`SELECT MIN(id) AS lo, MAX(id) AS hi FROM ${table} WHERE ${col} = ?`, [key === fx.dm ? fx.dmId : fx.roomId]);
      eq(w.ids[0], Number(rows[0].lo), "reaches the very first message");
      eq(w.ids[w.ids.length - 1], Number(rows[0].hi), "ends at the newest");
      ok(w.slowest < 800, `slowest page ${w.slowest} ms`);
      console.log(`      ${w.pages} pages, slowest ${w.slowest} ms`);
    });
  }
  await test("the first message ever still reads exactly as sent (Arabic + dash)", async () => {
    const r = await api("GET", `/chat/conversations/${encodeURIComponent(fx.dm)}/messages?limit=100&before=${(await pool.query("SELECT MIN(id) + 3 AS x FROM messages WHERE chat_id = ?", [fx.dmId])).rows[0].x}`, fx.tok.t1);
    eq(r.body.messages[0].content, "ZZCL first message ever — أول رسالة", "first message");
    eq(r.body.hasMore, false, "nothing before it");
  });

  console.log("\nSearch over years of history");
  await test("a word from year one is found; % and _ are searched literally", async () => {
    let r = await api("GET", `/chat/conversations/${encodeURIComponent(fx.room)}/search?q=ZZCLOLDNEEDLE`, fx.tok.t2);
    eq(r.status, 200, r.raw);
    eq(r.body.results.length, 1, "one hit");
    eq(r.body.results[0].text, "Year-one needle: ZZCLOLDNEEDLE", "the old message");
    ok(r.ms < 1500, `search took ${r.ms} ms`);
    console.log(`      search ${ROOM_COUNT.toLocaleString()} messages: ${r.ms} ms`);
    r = await api("GET", `/chat/conversations/${encodeURIComponent(fx.dm)}/search?q=${encodeURIComponent("50%_")}`, fx.tok.t1);
    eq(r.body.results.length, 1, "literal 50%_");
    r = await api("GET", `/chat/conversations/${encodeURIComponent(fx.dm)}/search?q=${encodeURIComponent("أول رسالة")}`, fx.tok.t1);
    eq(r.body.results.length, 1, "Arabic search");
  });

  console.log("\nSending and reading on top of the history");
  const exact = "اختبار ✔️ عربي + English + 👩🏽‍⚕️👨‍👩‍👧 + ﷽ + \"quotes\" <b>not html</b> & tab\there\nnew line";
  let sent;
  await test("Arabic, emoji, symbols and new lines come back exactly as sent", async () => {
    const r = await api("POST", `/chat/conversations/${encodeURIComponent(fx.dm)}/messages`, fx.tok.tot, { content: exact, clientMsgId: "zzcl-exact-0001" });
    eq(r.status, 201, r.raw);
    sent = r.body.message;
    const back = await api("GET", `/chat/conversations/${encodeURIComponent(fx.dm)}/messages?limit=1`, fx.tok.t1);
    eq(back.body.messages[0].content, exact, "read back");
    const { rows } = await pool.query("SELECT content FROM messages WHERE id = ?", [sent.id]);
    eq(rows[0].content, exact, "stored");
  });
  await test("the longest allowed message (4,000 characters, Arabic) is kept whole; 4,001 is refused", async () => {
    const long = "ب".repeat(3990) + "🙂".repeat(5); // 3990 + 5 emoji (2 UTF-16 units each) = 4000
    let r = await api("POST", `/chat/conversations/${encodeURIComponent(fx.room)}/messages`, fx.tok.t2, { content: long, clientMsgId: "zzcl-long-00001" });
    eq(r.status, 201, r.raw);
    const { rows } = await pool.query("SELECT content FROM chat_room_messages WHERE id = ?", [r.body.message.id]);
    eq(rows[0].content, long, "stored whole");
    r = await api("POST", `/chat/conversations/${encodeURIComponent(fx.room)}/messages`, fx.tok.t2, { content: long + "x", clientMsgId: "zzcl-long-00002" });
    eq(r.status, 400, "too long");
  });
  await test("new message after years: newest in the chat, newest in the list, still 99+", async () => {
    const list = await api("GET", "/chat/conversations", fx.tok.t1);
    const dm = list.body.conversations.find((c) => c.key === fx.dm);
    eq(dm.last.id, Number(sent.id), "list preview");
    ok(dm.unread === 500 || dm.unread === 501, "still shown as 99+, got " + dm.unread);
    eq(list.body.conversations[0].key === fx.dm || list.body.conversations[0].key === fx.room, true, "at the top of the list");
  });
  await test("a normal number of unread messages is exact (list, chat, older list)", async () => {
    const { rows } = await pool.query("SELECT id FROM chat_room_messages WHERE room_id = ? ORDER BY id DESC LIMIT 1 OFFSET 40", [fx.roomId]);
    const upTo = Number(rows[0].id);
    // The Master Trainer has sent nothing (sending moves your own pointer to the end).
    const r = await api("POST", `/chat/conversations/${encodeURIComponent(fx.room)}/read`, fx.tok.mt, { upTo });
    eq(r.status, 200, r.raw);
    const { rows: exactRows } = await pool.query("SELECT COUNT(*) AS n FROM chat_room_messages WHERE room_id = ? AND id > ? AND sender_id <> ? AND deleted_at IS NULL", [fx.roomId, upTo, fx.mt]);
    const exact = Number(exactRows[0].n);
    ok(exact > 20 && exact < 40, "fixture: " + exact);
    eq(r.body.unread, exact, "after reading");
    const list = await api("GET", "/chat/conversations", fx.tok.mt);
    eq(list.body.conversations.find((c) => c.key === fx.room).unread, exact, "chat list");
    const page = await api("GET", `/chat/conversations/${encodeURIComponent(fx.room)}/messages`, fx.tok.mt);
    eq(page.body.unread, exact, "opening the chat");
    const old = await api("GET", "/chat-rooms?type=group", fx.tok.mt);
    const o = old.body.rooms.find((x) => Number(x.id) === fx.roomId);
    eq(Number(o.unread_count ?? o.unreadCount), exact, "older Group Chats list");
  });
  await test("reading everything: unread 0 in both chats, and stays 0", async () => {
    for (const key of [fx.dm, fx.room]) {
      const last = await api("GET", `/chat/conversations/${encodeURIComponent(key)}/messages?limit=1`, fx.tok.t1);
      const r = await api("POST", `/chat/conversations/${encodeURIComponent(key)}/read`, fx.tok.t1, { upTo: last.body.messages[0].id });
      eq(r.status, 200, r.raw);
      eq(r.body.unread, 0, key);
    }
    const list = await api("GET", "/chat/conversations", fx.tok.t1);
    eq(list.body.totalUnread, 0, "badge");
    const u = await api("GET", "/chat/unread", fx.tok.t1);
    eq(u.body.total, 0, "unread endpoint");
  });

  console.log("\nDatabase");
  await test("the busy queries use indexes (no full-table read of the message tables)", async () => {
    const plans = [
      ["page", "SELECT id FROM chat_room_messages m WHERE m.room_id = ? AND m.id > 0 AND m.id < ? ORDER BY m.id DESC LIMIT 101", [fx.roomId, 1e15]],
      ["unread", "SELECT COUNT(*) FROM chat_room_messages u WHERE u.room_id = ? AND u.sender_id <> ? AND u.id > 0 AND u.deleted_at IS NULL", [fx.roomId, fx.t1]],
      ["last", "SELECT MAX(x.id) FROM messages x WHERE x.chat_id = ?", [fx.dmId]],
      ["dm unread", "SELECT COUNT(*) FROM messages u WHERE u.chat_id = ? AND u.sender_id <> ? AND u.id > 0", [fx.dmId, fx.t1]],
    ];
    for (const [name, sql, params] of plans) {
      const { rows } = await pool.query("EXPLAIN " + sql, params);
      const scan = rows.find((p) => /messages$/.test(p.table || "") && p.type === "ALL");
      ok(!scan, `${name}: full table scan`);
    }
  });
  await test("every fixture removed (users, chats, rooms, all messages)", async () => {
    const dmId = fx.dmId;
    const roomId = fx.roomId;
    await cleanup();
    const n = async (sql, p) => Number((await pool.query(sql, p)).rows[0].n);
    eq(await n("SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE ?", [`${PREFIX}%`]), 0, "users");
    eq(await n("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?", [dmId]), 0, "direct messages");
    eq(await n("SELECT COUNT(*) AS n FROM chat_room_messages WHERE room_id = ?", [roomId]), 0, "Group messages");
    eq(await n("SELECT COUNT(*) AS n FROM chat_rooms WHERE id = ?", [roomId]), 0, "room");
  });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  return failed === 0;
}

main()
  .then((good) => process.exit(good ? 0 : 1))
  .catch(async (e) => {
    console.error(e);
    try { await cleanup(); } catch {}
    process.exit(1);
  });
