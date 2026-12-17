// "Upcoming training activities & meetings" on every dashboard now also
// lists the Meetings and Calendar notes from today on (trainee GET
// /profile/upcoming, ToT GET /supervisor/schedule, Master Trainer GET
// /master-trainer/schedule -> meetings + notes). Each person sees exactly
// what their own Meetings page and Calendar show them: nothing past,
// nothing from another Group, nothing meant for another trainee.
// Real HTTP API + DB on isolated ZZUP fixtures, removed at the end.
//
// Run: node tests/upcoming-extras.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const UpcomingExtras = require(path.join(__dirname, "..", "public", "scripts", "upcoming-extras.js"));

const BASE = "http://localhost:3000";
const P = "ZZUP";
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m || "assertion failed"); }
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
const tok = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

function api(method, urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + "/api" + urlPath, { method, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const fx = {};
const titles = (list) => (list || []).map((x) => x.title).sort();

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM calendar_events WHERE owner_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM meetings WHERE supervisor_id IN (?) OR student_id IN (?) OR target_supervisor_id IN (?)", [ids, ids, ids]);
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  const { rows: g } = await pool.query(`SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`);
  if (g.length) await pool.query("DELETE FROM meetings WHERE target_group_id IN (?)", [g.map((r) => r.id)]);
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function sup(code, name, type, primary, group) {
  const id = await cred(code, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?,?,?,?,?)", [id, name, type, primary, group]);
  return id;
}
async function trainee(code, name, group, tot) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id, lifecycle_status) VALUES (?,?,?, 'active')", [id, name, group]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?,?)", [tot, id]);
  return id;
}
async function meeting(by, title, at, extra = {}) {
  await pool.query(
    "INSERT INTO meetings (supervisor_id, student_id, target_group_id, target_supervisor_id, title, scheduled_at, duration_minutes) VALUES (?,?,?,?,?,?,60)",
    [by, extra.student || null, extra.group || null, extra.target || null, title, at]
  );
}
async function note(by, title, date, time, student) {
  await pool.query(
    "INSERT INTO calendar_events (owner_id, student_id, event_type, title, event_date, event_time) VALUES (?,?, 'custom', ?,?,?)",
    [by, student || null, title, date, time || null]
  );
}

async function setup() {
  await wipe();
  const { rows } = await pool.query("SELECT CURDATE() AS today, DATE_ADD(CURDATE(), INTERVAL 3 DAY) AS soon, DATE_SUB(CURDATE(), INTERVAL 2 DAY) AS past");
  fx.today = String(rows[0].today).slice(0, 10);
  fx.soon = String(rows[0].soon).slice(0, 10);
  fx.past = String(rows[0].past).slice(0, 10);

  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other')`)).insertId;
  fx.mt = await sup(`${P}MT`, "ZZUP Master", "primary", null, fx.g);
  fx.tot = await sup(`${P}TOT`, "ZZUP Rana", "in_training", fx.mt, fx.g);
  fx.tot2 = await sup(`${P}TOT2`, "ZZUP Karim", "in_training", fx.mt, fx.g);
  fx.mtX = await sup(`${P}MTX`, "ZZUP Other Master", "primary", null, fx.g2);
  fx.totX = await sup(`${P}TOTX`, "ZZUP Other ToT", "in_training", fx.mtX, fx.g2);
  fx.s = await trainee(`${P}S`, "ZZUP Lina", fx.g, fx.tot);
  fx.s2 = await trainee(`${P}S2`, "ZZUP Omar", fx.g, fx.tot);
  fx.sX = await trainee(`${P}SX`, "ZZUP Other Trainee", fx.g2, fx.totX);

  // Meetings
  await meeting(fx.tot, "M for Lina", `${fx.soon} 10:00:00`, { student: fx.s });
  await meeting(fx.tot, "M for whole caseload", `${fx.today} 23:59:00`);
  await meeting(fx.tot, "M for Omar only", `${fx.soon} 11:00:00`, { student: fx.s2 });
  await meeting(fx.tot, "M in the past", `${fx.past} 10:00:00`, { student: fx.s });
  await meeting(fx.totX, "M other group", `${fx.soon} 09:00:00`);
  await meeting(fx.mt, "M MT to Rana", `${fx.soon} 12:00:00`, { target: fx.tot });
  await meeting(fx.mt, "M MT whole group", `${fx.soon} 13:00:00`, { group: fx.g });
  // A Master Trainer meeting "for all ToTs" is one row per ToT.
  await meeting(fx.mt, "M MT all ToTs", `${fx.soon} 14:00:00`, { target: fx.tot });
  await meeting(fx.mt, "M MT all ToTs", `${fx.soon} 14:00:00`, { target: fx.tot2 });

  // Calendar notes
  await note(fx.tot, "N Rana caseload", fx.soon, "09:30");
  await note(fx.mt, "N MT group", fx.today, null);
  await note(fx.tot, "N for Omar only", fx.soon, null, fx.s2);
  await note(fx.tot, "N past", fx.past, null);
  await note(fx.totX, "N other group", fx.soon, null);
  await note(fx.tot2, "N Karim caseload", fx.soon, null);

  fx.tS = tok(fx.s, "trainee");
  fx.tTot = tok(fx.tot, "supervisor");
  fx.tMt = tok(fx.mt, "supervisor");
}

async function run() {
  await setup();
  const end = `${Number(fx.soon.slice(0, 4)) + 1}-12-31`;

  console.log("\nTrainee: GET /profile/upcoming");
  const tr = await api("GET", "/profile/upcoming", fx.tS);
  await test("200 with today's date from the server", async () => {
    eq(tr.status, 200, "status");
    eq(tr.body.today, fx.today, "today");
  });
  await test("meetings: hers and her whole caseload's, from today on; not Omar's, not past, not another Group's", async () => {
    eq(JSON.stringify(titles(tr.body.meetings)), JSON.stringify(["M for Lina", "M for whole caseload"]), "meetings");
  });
  await test("Calendar notes: her trainer's and her Group's, from today on; not Omar's, not past, not another Group's", async () => {
    eq(JSON.stringify(titles(tr.body.notes)), JSON.stringify(["N Karim caseload", "N MT group", "N Rana caseload"]), "notes");
  });
  await test("meeting date and time are the stored wall-clock values (no timezone shift)", async () => {
    const m = tr.body.meetings.find((x) => x.title === "M for Lina");
    eq(m.date, fx.soon, "date");
    eq(m.time, "10:00", "time");
    const today = tr.body.meetings.find((x) => x.title === "M for whole caseload");
    eq(today.date, fx.today, "today's meeting date");
    eq(today.time, "23:59", "late meeting stays on today");
    const n = tr.body.notes.find((x) => x.title === "N Rana caseload");
    eq(n.time, "09:30", "note time");
    eq(n.by, "ZZUP Rana", "note by");
  });
  await test("same items as her Meetings page and her Calendar show (never more)", async () => {
    const mp = await api("GET", "/profile/meetings", fx.tS);
    const visible = new Set(mp.body.meetings.map((m) => m.id));
    for (const m of tr.body.meetings) assert(visible.has(m.id), `meeting ${m.title} not on the Meetings page`);
    const cal = await api("GET", `/profile/calendar-events?start=${fx.today}&end=${end}`, fx.tS);
    const calIds = new Set(cal.body.events.map((e) => e.id));
    for (const n of tr.body.notes) assert(calIds.has(n.id), `note ${n.title} not on the Calendar`);
    eq(tr.body.notes.length, calIds.size, "every Calendar note from today on is listed");
  });
  await test("a trainer gets 403 on the trainee route", async () => {
    eq((await api("GET", "/profile/upcoming", fx.tTot)).status, 403, "status");
  });

  console.log("\nToT: GET /supervisor/schedule");
  const ts = await api("GET", "/supervisor/schedule", fx.tTot);
  await test("still returns today / upcoming activities, plus todayDate", async () => {
    eq(ts.status, 200, "status");
    assert(Array.isArray(ts.body.today) && Array.isArray(ts.body.upcoming), "today/upcoming arrays");
    eq(ts.body.todayDate, fx.today, "todayDate");
  });
  await test("meetings: own, sent to her, and to her whole Group; a meeting sent to every ToT listed once", async () => {
    eq(
      JSON.stringify(titles(ts.body.meetings)),
      JSON.stringify(["M MT all ToTs", "M MT to Rana", "M MT whole group", "M for Lina", "M for Omar only", "M for whole caseload"]),
      "meetings"
    );
  });
  await test("Calendar notes: her own and her Master Trainer's; not another ToT's, not another Group's, not past", async () => {
    eq(JSON.stringify(titles(ts.body.notes)), JSON.stringify(["N MT group", "N Rana caseload", "N for Omar only"]), "notes");
  });
  await test("same items as her Meetings page and her Calendar show (never more)", async () => {
    const mp = await api("GET", "/supervisor/meetings", fx.tTot);
    const visible = new Set(mp.body.meetings.map((m) => m.id));
    for (const m of ts.body.meetings) assert(visible.has(m.id), `meeting ${m.title} not on the Meetings page`);
    const cal = await api("GET", `/supervisor/calendar-events?start=${fx.today}&end=${end}`, fx.tTot);
    const calIds = new Set(cal.body.events.map((e) => e.id));
    for (const n of ts.body.notes) assert(calIds.has(n.id), `note ${n.title} not on the Calendar`);
    eq(ts.body.notes.length, calIds.size, "every Calendar note from today on is listed");
  });

  console.log("\nMaster Trainer: GET /master-trainer/schedule");
  const ms = await api("GET", "/master-trainer/schedule", fx.tMt);
  await test("still returns today / upcoming activities, plus todayDate", async () => {
    eq(ms.status, 200, "status");
    assert(Array.isArray(ms.body.today) && Array.isArray(ms.body.upcoming), "today/upcoming arrays");
    eq(ms.body.todayDate, fx.today, "todayDate");
  });
  await test("meetings: the whole Group's from today on, none from another Group", async () => {
    eq(
      JSON.stringify(titles(ms.body.meetings)),
      JSON.stringify(["M MT all ToTs", "M MT to Rana", "M MT whole group", "M for Lina", "M for Omar only", "M for whole caseload"]),
      "meetings"
    );
  });
  await test("Calendar notes: the whole Group's from today on, none from another Group", async () => {
    eq(JSON.stringify(titles(ms.body.notes)), JSON.stringify(["N Karim caseload", "N MT group", "N Rana caseload", "N for Omar only"]), "notes");
  });
  await test("same items as the Group's Meetings page and Calendar show (never more)", async () => {
    const mp = await api("GET", "/master-trainer/meetings", fx.tMt);
    const visible = new Set(mp.body.meetings.map((m) => m.id));
    for (const m of ms.body.meetings) assert(visible.has(m.id), `meeting ${m.title} not on the Meetings page`);
    const cal = await api("GET", `/master-trainer/calendar-events?start=${fx.today}&end=${end}`, fx.tMt);
    const calIds = new Set(cal.body.events.map((e) => e.id));
    for (const n of ms.body.notes) assert(calIds.has(n.id), `note ${n.title} not on the Calendar`);
    eq(ms.body.notes.length, calIds.size, "every Calendar note from today on is listed");
  });

  console.log("\nscripts/upcoming-extras.js");
  await test("rows: meetings and notes become labelled rows", async () => {
    const r = UpcomingExtras.rows({ meetings: [{ id: 1, title: "A", date: "2026-12-20", time: "10:00", by: "Rana" }], notes: [{ id: 2, title: "B", date: "2026-12-19", time: null, by: null }] });
    eq(r.length, 2, "rows");
    eq(r[0].badgeText, "Meeting", "meeting badge");
    eq(r[0].sub, "Meeting with Rana", "meeting sub");
    eq(r[1].badgeText, "Calendar", "note badge");
    eq(r[1].sub, "Calendar note", "note sub without author");
  });
  await test("sortRows: soonest day first; on one day timed items in time order, untimed last; max respected", async () => {
    const sorted = UpcomingExtras.sortRows([
      { date: "2026-12-21", time: null, title: "d" },
      { date: "2026-12-20", time: null, title: "c" },
      { date: "2026-12-20", time: "14:00", title: "b" },
      { date: "2026-12-20", time: "09:00:00", title: "a" },
    ]);
    eq(sorted.map((x) => x.title).join(""), "abcd", "order");
    eq(UpcomingExtras.sortRows(sorted, 2).length, 2, "max");
  });
  await test("rowHtml escapes text and says Today for today's date", async () => {
    const html = UpcomingExtras.rowHtml({ date: "2026-12-20", time: "10:00", title: "<b>x</b>", sub: "a & b", badgeClass: "meeting", badgeText: "Meeting" }, "2026-12-20");
    assert(html.includes("&lt;b&gt;x&lt;/b&gt;"), "title escaped");
    assert(html.includes("a &amp; b"), "sub escaped");
    assert(html.includes("<small>Today</small>"), "Today");
  });

  await wipe();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

run().catch(async (err) => {
  console.error(err);
  try { await wipe(); } catch {}
  process.exit(1);
});
