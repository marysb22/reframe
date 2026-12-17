// The six Master Trainer dashboard decisions (2026-12-17):
//   1. Cancel / Restore / Reschedule a training activity (trainee activity,
//      Group Session day, ToT session, ToT Group Session day) and a meeting
//      (meetings.status, migration 057). Only the team that logged it; a
//      completed activity is never cancelled; never to a past date.
//   2. "Today & upcoming" lists ToT sessions too (a ToT Group Session day once).
//   3. Analytics: "Scheduled" stays the trainees' activities, and the
//      meetings and Calendar notes still ahead get their own number.
//   6. "Materials added this week": the Friday -> Thursday week, books included.
// Real HTTP API + DB on isolated ZZDEC fixtures, removed at the end.
//
// Run: node tests/mt-decisions.test.js (dev server running)
//
// Migration 057 (meetings.status): if the column is missing at the start,
// the test first checks that everything works without it, then adds it
// (the local dev database ends up as production will be once 057 is run)
// and waits for the server to notice (at most a minute).

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const meetingStatus = require(path.join(__dirname, "..", "src", "utils", "meetingStatus"));
const { statusOf, normalizeTime } = require(path.join(__dirname, "..", "src", "utils", "activityPlan"));
const { getCurrentWeekRange } = require(path.join(__dirname, "..", "src", "utils", "weekPeriod"));

const BASE = "http://localhost:3000";
const P = "ZZDEC";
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

function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Authorization: `Bearer ${token}` };
    if (data) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = data.length; }
    const req = http.request(BASE + "/api" + urlPath, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const plan = (base, token, kind, id, body) => api("PUT", `${base}/activities/${kind}/${id}/plan`, token, body);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fx = {};

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM attendance WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM sessions WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM session_occasions WHERE supervisor_id IN (?)", [ids]);
    await pool.query("DELETE FROM tot_training_sessions WHERE tot_id IN (?) OR master_trainer_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM tot_session_occasions WHERE master_trainer_id IN (?)", [ids]);
    await pool.query("DELETE FROM learning_materials WHERE supervisor_id IN (?)", [ids]);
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
async function single(by, student, title, date, status, time = "10:00:00") {
  return (await pool.query(
    "INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, session_time, duration_minutes, status) VALUES (?,?, 'training', ?,?,?, 60, ?)",
    [student, by, title, date, time, status]
  )).insertId;
}
async function occasion(by, students, title, date, status) {
  const occ = (await pool.query(
    "INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, session_time, duration_minutes) VALUES (?, 'training', ?,?, '11:00:00', 90)",
    [by, title, date]
  )).insertId;
  for (const st of students) {
    const sid = (await pool.query(
      "INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, session_time, duration_minutes, status, occasion_id) VALUES (?,?, 'training', ?,?, '11:00:00', 90, ?, ?)",
      [st, by, title, date, status, occ]
    )).insertId;
    await pool.query(
      "INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, recorded_by) VALUES (?,?,?,?, 'present', ?)",
      [st, by, sid, date, by]
    );
  }
  return occ;
}
async function totSession(mt, tot, title, date, status) {
  return (await pool.query(
    "INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, session_time, duration_minutes, status) VALUES (?,?,?,?, '09:00:00', 60, ?)",
    [tot, mt, title, date, status]
  )).insertId;
}
async function totOccasion(mt, tots, title, date, status) {
  const occ = (await pool.query(
    "INSERT INTO tot_session_occasions (master_trainer_id, title, session_date, session_time, duration_minutes) VALUES (?,?,?, '15:00:00', 120)",
    [mt, title, date]
  )).insertId;
  for (const t of tots) {
    await pool.query(
      "INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, session_time, duration_minutes, status, occasion_id) VALUES (?,?,?,?, '15:00:00', 120, ?, ?)",
      [t, mt, title, date, status, occ]
    );
  }
  return occ;
}
async function meeting(by, title, at, extra = {}) {
  return (await pool.query(
    "INSERT INTO meetings (supervisor_id, student_id, target_group_id, target_supervisor_id, title, scheduled_at, duration_minutes) VALUES (?,?,?,?,?,?,60)",
    [by, extra.student || null, extra.group || null, extra.target || null, title, at]
  )).insertId;
}
async function hasStatusColumn() {
  const { rows } = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meetings' AND COLUMN_NAME = 'status'"
  );
  return Number(rows[0].n) > 0;
}

async function setup() {
  await wipe();
  const { rows } = await pool.query(
    `SELECT CURDATE() AS today, DATE_ADD(CURDATE(), INTERVAL 3 DAY) AS soon, DATE_ADD(CURDATE(), INTERVAL 5 DAY) AS later,
            DATE_SUB(CURDATE(), INTERVAL 2 DAY) AS past, DATE_SUB(CURDATE(), INTERVAL 1 DAY) AS yesterday`
  );
  for (const k of ["today", "soon", "later", "past", "yesterday"]) fx[k] = String(rows[0][k]).slice(0, 10);

  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.gX = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other')`)).insertId;
  fx.mt = await sup(`${P}MT`, "ZZDEC Master", "primary", null, fx.g);
  fx.mt2 = await sup(`${P}MT2`, "ZZDEC Co Master", "primary", null, fx.g);
  fx.tot = await sup(`${P}TOT`, "ZZDEC Rana", "in_training", fx.mt, fx.g);
  fx.tot2 = await sup(`${P}TOT2`, "ZZDEC Karim", "in_training", fx.mt, fx.g);
  fx.mtX = await sup(`${P}MTX`, "ZZDEC Other Master", "primary", null, fx.gX);
  fx.s1 = await trainee(`${P}S1`, "ZZDEC Lina", fx.g, fx.tot);
  fx.s2 = await trainee(`${P}S2`, "ZZDEC Omar", fx.g, fx.tot);

  // Trainee activities
  fx.mtSingle = await single(fx.mt, fx.s1, "DEC MT single", fx.soon, "scheduled");
  fx.totSingle = await single(fx.tot, fx.s1, "DEC ToT single", fx.soon, "scheduled");
  fx.doneSingle = await single(fx.mt, fx.s2, "DEC MT done", fx.past, "completed");
  fx.notMarked = await single(fx.mt, fx.s2, "DEC MT not marked", fx.past, "scheduled");
  fx.occ = await occasion(fx.mt, [fx.s1, fx.s2], "DEC MT group day", fx.soon, "scheduled");
  const { rows: occRows } = await pool.query("SELECT id FROM sessions WHERE occasion_id = ? ORDER BY id", [fx.occ]);
  fx.occRowIds = occRows.map((r) => Number(r.id));
  fx.totOccOwn = await occasion(fx.tot, [fx.s1, fx.s2], "DEC ToT group day", fx.later, "scheduled");

  // ToT sessions
  fx.totSes = await totSession(fx.mt, fx.tot, "DEC ToT session", fx.soon, "scheduled");
  fx.totSesToday = await totSession(fx.mt, fx.tot2, "DEC ToT session today", fx.today, "scheduled");
  fx.totSesPastDone = await totSession(fx.mt, fx.tot, "DEC ToT session done", fx.past, "completed");
  fx.totOcc = await totOccasion(fx.mt, [fx.tot, fx.tot2], "DEC ToT group day", fx.later, "scheduled");
  fx.totSesX = await totSession(fx.mtX, fx.tot, "DEC other group ToT session", fx.soon, "scheduled");

  // Meetings and a Calendar note
  fx.mtgTot = await meeting(fx.tot, "DEC meeting Rana", `${fx.soon} 10:00:00`, { student: fx.s1 });
  fx.mtgAll1 = await meeting(fx.mt, "DEC meeting all ToTs", `${fx.later} 12:00:00`, { target: fx.tot });
  fx.mtgAll2 = await meeting(fx.mt, "DEC meeting all ToTs", `${fx.later} 12:00:00`, { target: fx.tot2 });
  fx.mtgPast = await meeting(fx.mt, "DEC meeting past", `${fx.past} 12:00:00`, { group: fx.g });
  await pool.query(
    "INSERT INTO calendar_events (owner_id, student_id, event_type, title, event_date, event_time) VALUES (?, NULL, 'custom', 'DEC note ahead', ?, NULL)",
    [fx.mt, fx.soon]
  );

  // Materials: this week (a book, a document), and one from before this week.
  const week = await getCurrentWeekRange(pool);
  fx.week = week;
  await pool.query("INSERT INTO learning_materials (supervisor_id, title, material_type, visibility, filename, created_at) VALUES (?, 'DEC book', 'book', 'trainees', 'zzdec.pdf', NOW())", [fx.tot]);
  await pool.query("INSERT INTO learning_materials (supervisor_id, title, material_type, visibility, filename, created_at) VALUES (?, 'DEC doc', 'document', 'trainees', 'zzdec.pdf', NOW())", [fx.mt]);
  await pool.query("INSERT INTO learning_materials (supervisor_id, title, material_type, visibility, filename, created_at) VALUES (?, 'DEC old doc', 'document', 'trainees', 'zzdec.pdf', DATE_SUB(?, INTERVAL 1 SECOND))", [fx.mt, `${week.weekStart} 00:00:00`]);
  await pool.query("INSERT INTO learning_materials (supervisor_id, title, material_type, visibility, filename, created_at) VALUES (?, 'DEC team only', 'document', 'training_team', 'zzdec.pdf', NOW())", [fx.mt]);

  fx.tMt = tok(fx.mt, "supervisor");
  fx.tMt2 = tok(fx.mt2, "supervisor");
  fx.tMtX = tok(fx.mtX, "supervisor");
  fx.tTot = tok(fx.tot, "supervisor");
  fx.tTot2 = tok(fx.tot2, "supervisor");
}

async function sessionStatus(id) {
  const { rows } = await pool.query("SELECT status, session_date, session_time FROM sessions WHERE id = ?", [id]);
  return rows[0];
}

async function main() {
  await setup();
  const startedWithColumn = await hasStatusColumn();

  console.log("Pure helpers");
  await test("statusOf: completed beats scheduled beats cancelled", async () => {
    eq(statusOf(["cancelled", "completed"]), "completed", "completed");
    eq(statusOf(["cancelled", "scheduled"]), "scheduled", "scheduled");
    eq(statusOf(["cancelled", "cancelled"]), "cancelled", "cancelled");
  });
  await test("normalizeTime: HH:MM -> HH:MM:00, bad input -> undefined", async () => {
    eq(normalizeTime("09:30"), "09:30:00", "09:30");
    eq(normalizeTime("23:59:59"), "23:59:59", "with seconds");
    eq(normalizeTime("24:00"), undefined, "24:00");
    eq(normalizeTime("9:30"), undefined, "one digit hour");
    eq(normalizeTime("09:30; DROP"), undefined, "junk");
  });
  await test("meetingStatus without the column: 'no status' and an always-true condition", async () => {
    meetingStatus.resetMeetingStatusCache();
    const fake = { query: async () => ({ rows: [{ n: 0 }] }) };
    eq(await meetingStatus.hasMeetingStatus(fake), false, "hasMeetingStatus");
    eq(await meetingStatus.notCancelledSql(fake, "m"), "1 = 1", "notCancelledSql");
    meetingStatus.resetMeetingStatusCache();
    const fake2 = { query: async () => ({ rows: [{ n: 1 }] }) };
    eq(await meetingStatus.notCancelledSql(fake2, "mm"), "mm.status <> 'cancelled'", "with the column");
    meetingStatus.resetMeetingStatusCache();
  });

  console.log("Decision 1: cancel / restore / reschedule activities");
  await test("MT cancels their own upcoming activity; it counts as cancelled, nothing deleted", async () => {
    const r = await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "cancel" });
    eq(r.status, 200, `status ${JSON.stringify(r.body)}`);
    eq(r.body.activity.status, "cancelled", "activity.status");
    eq((await sessionStatus(fx.mtSingle)).status, "cancelled", "row");
    const { rows } = await pool.query("SELECT old_values, new_values FROM audit_logs WHERE actor_id = ? AND action = 'activity cancelled' AND entity_id = ?", [fx.mt, fx.mtSingle]);
    eq(rows.length, 1, "audit row");
  });
  await test("Cancelling it again is refused (409)", async () => {
    eq((await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "cancel" })).status, 409, "status");
  });
  await test("Rescheduling a cancelled activity is refused until it is restored", async () => {
    eq((await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: fx.later })).status, 409, "status");
  });
  await test("A co-Master Trainer of the same Group may restore it", async () => {
    const r = await plan("/master-trainer", fx.tMt2, "session", fx.mtSingle, { action: "restore" });
    eq(r.status, 200, `status ${JSON.stringify(r.body)}`);
    eq((await sessionStatus(fx.mtSingle)).status, "scheduled", "row");
  });
  await test("Reschedule moves the date and time; the time can be cleared", async () => {
    let r = await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: fx.later, time: "14:15" });
    eq(r.status, 200, `status ${JSON.stringify(r.body)}`);
    eq(r.body.activity.date, fx.later, "date");
    eq(r.body.activity.time, "14:15", "time");
    let row = await sessionStatus(fx.mtSingle);
    eq(String(row.session_date).slice(0, 10), fx.later, "row date");
    eq(String(row.session_time), "14:15:00", "row time");
    r = await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: fx.later });
    eq(r.body.activity.time, "14:15", "time kept when left out");
    r = await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: fx.later, time: "" });
    eq(r.body.activity.time, null, "time cleared");
    eq((await sessionStatus(fx.mtSingle)).session_time, null, "row time cleared");
  });
  await test("Reschedule to a past day, a bad date or a bad time is refused", async () => {
    eq((await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: fx.yesterday })).status, 400, "past");
    eq((await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: "2026-02-30" })).status, 400, "bad date");
    eq((await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "reschedule", date: fx.later, time: "25:00" })).status, 400, "bad time");
    eq((await plan("/master-trainer", fx.tMt, "session", fx.mtSingle, { action: "delete" })).status, 400, "unknown action");
    eq((await plan("/master-trainer", fx.tMt, "series", fx.mtSingle, { action: "cancel" })).status, 400, "unknown kind");
  });
  await test("Reschedule to today is allowed", async () => {
    const r = await plan("/master-trainer", fx.tMt, "session", fx.notMarked, { action: "reschedule", date: fx.today });
    eq(r.status, 200, `status ${JSON.stringify(r.body)}`);
    eq((await sessionStatus(fx.notMarked)).status, "scheduled", "still scheduled");
  });
  await test("A completed activity can't be cancelled or rescheduled (hours and attendance stay)", async () => {
    eq((await plan("/master-trainer", fx.tMt, "session", fx.doneSingle, { action: "cancel" })).status, 409, "cancel");
    eq((await plan("/master-trainer", fx.tMt, "session", fx.doneSingle, { action: "reschedule", date: fx.later })).status, 409, "reschedule");
    eq((await sessionStatus(fx.doneSingle)).status, "completed", "row untouched");
  });
  await test("The MT can't change a ToT's own activity (oversight stays read-only): 404", async () => {
    eq((await plan("/master-trainer", fx.tMt, "session", fx.totSingle, { action: "cancel" })).status, 404, "single");
    eq((await plan("/master-trainer", fx.tMt, "occasion", fx.totOccOwn, { action: "cancel" })).status, 404, "occasion");
    eq((await sessionStatus(fx.totSingle)).status, "scheduled", "row untouched");
  });
  await test("Another Group's Master Trainer gets 404", async () => {
    eq((await plan("/master-trainer", fx.tMtX, "session", fx.mtSingle, { action: "cancel" })).status, 404, "session");
    eq((await plan("/master-trainer", fx.tMtX, "tot_session", fx.totSes, { action: "cancel" })).status, 404, "tot_session");
  });
  await test("A ToT changes their own activity from the ToT dashboard, not the MT's", async () => {
    let r = await plan("/supervisor", fx.tTot, "session", fx.totSingle, { action: "cancel" });
    eq(r.status, 200, `own ${JSON.stringify(r.body)}`);
    r = await plan("/supervisor", fx.tTot, "session", fx.totSingle, { action: "restore" });
    eq(r.status, 200, "restore own");
    eq((await plan("/supervisor", fx.tTot, "session", fx.mtSingle, { action: "cancel" })).status, 404, "MT's activity");
    eq((await plan("/supervisor", fx.tTot2, "session", fx.totSingle, { action: "cancel" })).status, 404, "another ToT's activity");
    eq((await plan("/supervisor", fx.tTot, "tot_session", fx.totSes, { action: "cancel" })).status, 400, "ToT sessions are not theirs to change");
  });
  await test("A Group Session day changes as one: every trainee row and its attendance date", async () => {
    let r = await plan("/master-trainer", fx.tMt, "occasion", fx.occ, { action: "reschedule", date: fx.later, time: "16:00" });
    eq(r.status, 200, `reschedule ${JSON.stringify(r.body)}`);
    const { rows: parent } = await pool.query("SELECT session_date, session_time FROM session_occasions WHERE id = ?", [fx.occ]);
    eq(String(parent[0].session_date).slice(0, 10), fx.later, "parent date");
    const { rows } = await pool.query("SELECT session_date, session_time FROM sessions WHERE occasion_id = ?", [fx.occ]);
    assert(rows.length === 2 && rows.every((x) => String(x.session_date).slice(0, 10) === fx.later && String(x.session_time) === "16:00:00"), "rows moved");
    const { rows: att } = await pool.query("SELECT attendance_date FROM attendance WHERE session_id IN (?)", [fx.occRowIds]);
    assert(att.length === 2 && att.every((x) => String(x.attendance_date).slice(0, 10) === fx.later), "attendance dates moved");
    r = await plan("/master-trainer", fx.tMt, "occasion", fx.occ, { action: "cancel" });
    eq(r.status, 200, "cancel");
    const { rows: st } = await pool.query("SELECT status FROM sessions WHERE occasion_id = ?", [fx.occ]);
    assert(st.every((x) => x.status === "cancelled"), "all rows cancelled");
  });
  await test("One trainee row of a Group Session day can't be changed on its own (400)", async () => {
    eq((await plan("/master-trainer", fx.tMt, "session", fx.occRowIds[0], { action: "restore" })).status, 400, "status");
  });
  await test("The cancelled Group Session day counts once in Cancelled training activities", async () => {
    const r = await api("GET", "/master-trainer/dashboard-summary", fx.tMt);
    eq(r.status, 200, "status");
    eq(r.body.sessionsCancelled, 1, "sessionsCancelled");
    await plan("/master-trainer", fx.tMt, "occasion", fx.occ, { action: "restore" });
    const r2 = await api("GET", "/master-trainer/dashboard-summary", fx.tMt);
    eq(r2.body.sessionsCancelled, 0, "after restore");
  });
  await test("ToT sessions: cancel, restore and reschedule a ToT Group Session day as one", async () => {
    let r = await plan("/master-trainer", fx.tMt, "tot_session", fx.totSes, { action: "cancel" });
    eq(r.status, 200, `tot_session cancel ${JSON.stringify(r.body)}`);
    r = await plan("/master-trainer", fx.tMt, "tot_session", fx.totSes, { action: "restore" });
    eq(r.status, 200, "tot_session restore");
    r = await plan("/master-trainer", fx.tMt, "tot_occasion", fx.totOcc, { action: "reschedule", date: fx.soon, time: "17:30" });
    eq(r.status, 200, `tot_occasion reschedule ${JSON.stringify(r.body)}`);
    const { rows } = await pool.query("SELECT session_date, session_time FROM tot_training_sessions WHERE occasion_id = ?", [fx.totOcc]);
    assert(rows.length === 2 && rows.every((x) => String(x.session_date).slice(0, 10) === fx.soon && String(x.session_time) === "17:30:00"), "both ToT rows moved");
    eq((await plan("/master-trainer", fx.tMt, "tot_session", fx.totSesPastDone, { action: "cancel" })).status, 409, "completed ToT session");
  });

  console.log("Decision 2: Today & upcoming includes ToT sessions");
  await test("Schedule lists ToT sessions (a ToT Group Session day once) beside trainee activities", async () => {
    const r = await api("GET", "/master-trainer/schedule", fx.tMt);
    eq(r.status, 200, "status");
    const today = r.body.today || [];
    const upcoming = r.body.upcoming || [];
    const t = today.find((x) => x.forTots && x.planKind === "tot_session" && x.planId === fx.totSesToday);
    assert(t, "today's ToT session in Today");
    eq(t.canPlan, true, "canPlan");
    const occ = upcoming.filter((x) => x.forTots && x.planKind === "tot_occasion" && x.planId === fx.totOcc);
    eq(occ.length, 1, "ToT Group Session day listed once");
    eq(occ[0].studentName, "2 ToTs", "who");
    assert(!upcoming.some((x) => x.forTots && x.planId === fx.totSesX), "another Group's ToT session not listed");
    const mine = upcoming.find((x) => !x.forTots && x.planKind === "session" && x.planId === fx.mtSingle);
    assert(mine && mine.canPlan === true, "MT's own trainee activity can be changed");
    const theirs = upcoming.find((x) => !x.forTots && x.planKind === "session" && x.planId === fx.totSingle);
    assert(theirs && theirs.canPlan === false, "ToT's activity listed but not changeable by the MT");
    for (let i = 1; i < upcoming.length; i++) {
      assert(upcoming[i - 1].date <= upcoming[i].date, "sorted by date");
    }
  });
  await test("A cancelled ToT session leaves Today & upcoming, and is counted beside Cancelled", async () => {
    eq((await plan("/master-trainer", fx.tMt, "tot_session", fx.totSes, { action: "cancel" })).status, 200, "cancel");
    const r = await api("GET", "/master-trainer/schedule", fx.tMt);
    assert(!(r.body.upcoming || []).some((x) => x.forTots && x.planId === fx.totSes), "not listed");
    const s = await api("GET", "/master-trainer/dashboard-summary", fx.tMt);
    eq(s.body.alsoCancelled.totSessions, 1, "alsoCancelled.totSessions");
    eq(s.body.sessionsCancelled, 0, "trainee number unchanged");
    await plan("/master-trainer", fx.tMt, "tot_session", fx.totSes, { action: "restore" });
  });
  await test("Training Activities list says which rows the MT may change", async () => {
    const r = await api("GET", "/master-trainer/sessions", fx.tMt);
    eq(r.status, 200, "status");
    const list = r.body.sessions || [];
    const own = list.find((x) => x.planKind === "session" && x.planId === fx.mtSingle);
    assert(own && own.canPlan === true, "own single");
    const occ = list.find((x) => x.planKind === "occasion" && x.planId === fx.occ);
    assert(occ && occ.canPlan === true, "own Group Session day");
    const tots = list.find((x) => x.planKind === "occasion" && x.planId === fx.totOccOwn);
    assert(tots && tots.canPlan === false, "ToT's Group Session day read-only");
  });
  await test("ToT Activities list carries each activity's status and kind", async () => {
    const r = await api("GET", "/supervisor/activities?pageSize=50", fx.tTot);
    eq(r.status, 200, "status");
    const list = r.body.activities || r.body.items || [];
    const one = list.find((x) => x.kind === "single" && x.id === fx.totSingle);
    assert(one, "own single listed");
    eq(one.status, "scheduled", "status");
    eq(one.planKind, "session", "planKind");
    const occ = list.find((x) => x.kind === "occasion" && x.id === fx.totOccOwn);
    assert(occ && occ.planKind === "occasion" && occ.status === "scheduled", "own Group Session day");
  });

  console.log("Decision 3: meetings and calendar notes beside Scheduled");
  await test("Analytics keeps Scheduled as trainee activities and counts meetings / notes ahead apart", async () => {
    const r = await api("GET", "/master-trainer/analytics?preset=year", fx.tMt);
    eq(r.status, 200, `status ${JSON.stringify(r.body && r.body.error)}`);
    assert(r.body.ahead, "ahead present");
    eq(r.body.ahead.from, fx.today, "from today");
    // Rana's meeting + the "all ToTs" meeting once (the past one not); 1 note.
    // Only meetings/notes within this calendar year count; both are a few days ahead.
    const inYear = (d) => d.slice(0, 4) === fx.today.slice(0, 4);
    const expectMeetings = [fx.soon, fx.later].filter(inYear).length;
    eq(r.body.ahead.meetings, expectMeetings, "meetings ahead");
    eq(r.body.ahead.notes, inYear(fx.soon) ? 1 : 0, "notes ahead");
    eq(r.body.sessionsScheduled, r.body.activities.upcoming + r.body.activities.notMarked, "Scheduled unchanged");
  });
  await test("A period that ended before today has nothing ahead", async () => {
    const r = await api("GET", `/master-trainer/analytics?from=${fx.past}&to=${fx.yesterday}`, fx.tMt);
    eq(r.status, 200, `status ${JSON.stringify(r.body && r.body.error)}`);
    eq(r.body.ahead.meetings, 0, "meetings");
    eq(r.body.ahead.notes, 0, "notes");
  });

  console.log("Decision 6: materials added this week (Friday -> Thursday, books included)");
  await test("Counts this week's book and document, not last week's, not training-team-only", async () => {
    const r = await api("GET", "/master-trainer/dashboard-summary", fx.tMt);
    eq(r.body.materialsAddedThisWeek, 2, "materialsAddedThisWeek");
  });
  await test("The week starts on a Friday and is 7 days", async () => {
    const d = new Date(`${fx.week.weekStart}T00:00:00Z`);
    eq(d.getUTCDay(), 5, "Friday");
    const e = new Date(`${fx.week.weekEnd}T00:00:00Z`);
    eq((e - d) / 86400000, 7, "days");
  });

  console.log("Decision 1: meetings (database update 057)");
  if (!startedWithColumn) {
    await test("Without 057: no Cancel, and every page keeps working", async () => {
      const r = await api("GET", "/supervisor/meetings", fx.tTot);
      eq(r.status, 200, "ToT meetings");
      eq(r.body.statusSupported, false, "statusSupported");
      const p = await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot, { status: "cancelled" });
      eq(p.status, 409, "status change refused");
      eq((await api("GET", "/master-trainer/meetings", fx.tMt)).body.statusSupported, false, "MT statusSupported");
      eq((await api("GET", "/master-trainer/schedule", fx.tMt)).status, 200, "MT schedule");
      eq((await api("GET", "/supervisor/schedule", fx.tTot)).status, 200, "ToT schedule");
      eq((await api("GET", "/master-trainer/dashboard-summary", fx.tMt)).body.alsoCancelled.meetings, 0, "no cancelled meetings");
    });
    await pool.query("ALTER TABLE meetings ADD COLUMN status VARCHAR(12) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'scheduled' COMMENT 'scheduled | cancelled (057)'");
    console.log("    (added meetings.status locally, as 057 does; waiting for the server to notice)");
  }
  let on = false;
  for (let i = 0; i < 70 && !on; i++) {
    on = (await api("GET", "/supervisor/meetings", fx.tTot)).body.statusSupported === true;
    if (!on) await sleep(1000);
  }
  await test("With 057: the server switches Cancel on by itself (no restart)", async () => {
    assert(on, "statusSupported never became true");
  });
  await test("Existing meetings are all 'scheduled' after 057", async () => {
    const { rows } = await pool.query("SELECT status FROM meetings WHERE id IN (?)", [[fx.mtgTot, fx.mtgAll1, fx.mtgAll2, fx.mtgPast]]);
    assert(rows.length === 4 && rows.every((x) => x.status === "scheduled"), "all scheduled");
  });
  await test("The organizer cancels a meeting: it stays listed, marked, and leaves Today & upcoming", async () => {
    const p = await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot, { status: "cancelled" });
    eq(p.status, 200, `status ${JSON.stringify(p.body)}`);
    eq(p.body.status, "cancelled", "returned status");
    const list = (await api("GET", "/supervisor/meetings", fx.tTot)).body.meetings;
    const m = list.find((x) => x.id === fx.mtgTot);
    assert(m && m.status === "cancelled", "still on the Meetings page, marked");
    const sched = (await api("GET", "/supervisor/schedule", fx.tTot)).body;
    assert(!(sched.meetings || []).some((x) => x.id === fx.mtgTot), "not in the ToT's upcoming box");
    const mtSched = (await api("GET", "/master-trainer/schedule", fx.tMt)).body;
    assert(!(mtSched.meetings || []).some((x) => x.title === "DEC meeting Rana"), "not in the MT's upcoming box");
    const trainee = await api("GET", "/profile/meetings", tok(fx.s1, "trainee"));
    const tm = (trainee.body.meetings || []).find((x) => x.id === fx.mtgTot);
    assert(tm && tm.status === "cancelled", "the trainee sees it marked Cancelled");
  });
  await test("Cancelling it again, a bad status, or someone else's meeting is refused", async () => {
    eq((await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot, { status: "cancelled" })).status, 409, "again");
    eq((await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot, { status: "deleted" })).status, 400, "bad status");
    eq((await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot2, { status: "scheduled" })).status, 404, "another ToT");
    eq((await api("PUT", `/supervisor/meetings/${fx.mtgAll1}/status`, fx.tTot, { status: "cancelled" })).status, 404, "the MT's meeting sent to this ToT");
  });
  await test("The MT cancels a meeting sent to every ToT: counted once beside Cancelled, out of Analytics ahead", async () => {
    for (const id of [fx.mtgAll1, fx.mtgAll2]) {
      eq((await api("PUT", `/supervisor/meetings/${id}/status`, fx.tMt, { status: "cancelled" })).status, 200, `copy ${id}`);
    }
    const s = (await api("GET", "/master-trainer/dashboard-summary", fx.tMt)).body;
    eq(s.alsoCancelled.meetings, 2, "Rana's + the all-ToTs meeting once");
    const a = (await api("GET", "/master-trainer/analytics?preset=year", fx.tMt)).body;
    eq(a.ahead.meetings, 0, "no meeting ahead once both are cancelled");
    const mt = (await api("GET", "/master-trainer/meetings", fx.tMt)).body;
    eq(mt.statusSupported, true, "MT statusSupported");
    assert(mt.meetings.filter((x) => x.title === "DEC meeting all ToTs").every((x) => x.status === "cancelled"), "both copies cancelled");
  });
  await test("Restore brings a meeting back everywhere", async () => {
    eq((await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot, { status: "scheduled" })).status, 200, "restore");
    const sched = (await api("GET", "/supervisor/schedule", fx.tTot)).body;
    assert((sched.meetings || []).some((x) => x.id === fx.mtgTot), "back in the upcoming box");
    const { rows } = await pool.query("SELECT action FROM audit_logs WHERE actor_id = ? AND entity_type = 'meetings' AND entity_id = ? ORDER BY id", [fx.tot, fx.mtgTot]);
    eq(rows.map((x) => x.action).join(","), "meeting cancelled,meeting restored", "audit");
  });
  await test("A cancelled meeting can still be deleted by its organizer", async () => {
    eq((await api("PUT", `/supervisor/meetings/${fx.mtgTot}/status`, fx.tTot, { status: "cancelled" })).status, 200, "cancel");
    eq((await api("DELETE", `/supervisor/meetings/${fx.mtgTot}`, fx.tTot)).status, 200, "delete");
  });

  await wipe();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try { await wipe(); } catch {}
  process.exit(1);
});
