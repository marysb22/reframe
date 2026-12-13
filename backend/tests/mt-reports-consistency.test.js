// One dataset, the same period, every Master Trainer page that shows it:
// Analytics, Weekly Reports (+ its week picker), the Dashboard and Activity
// must agree, and match numbers worked out by hand from the records.
//
// Dates are relative to the database's own today, so this stays valid on
// any day: W = the Friday-to-Thursday week that started two weeks before
// this week's Friday (fully in the past).
//
// Group P: Master Trainers MTP and MTP2 (co-Master Trainers), ToT TP,
//          trainees p1 p2 p3.   Group Q: Master Trainer MTQ, trainee q1.
// Week W (Fri F .. Thu T):
//   A1  F    Group session by TP for p1 p2 p3, completed; attendance p1
//            present, p2 absent, p3 not recorded; trainers that day: TP, MTP
//            and Guest Trainer GP
//   A2  T    single by MTP2 for p1, completed, delivered by External EP
//   A3  F+2  single logged by TP for q1 (Group Q's trainee) -> Q, not P
//   A4  F+3  Group session by TP for p1 p2, cancelled
//   A7  F+1  Group session by MTQ for q1, completed (Group Q)
// Just outside W: A5 Thu before F (p1), A6 Fri after T (p2), both completed.
// History: A8 single for p1 on 2023-01-06 (about four years back), completed.
// Assignments due in W: batch by TP to p1 (completed) and p2 (handed in);
//                       one by TP to q1 (Group Q).
// Assignment with no due date, created 2023-01-06, to p3 (all time only).
// Audit log in W: TP "zz-own"; TP on q1; Admin on p1; MTQ on p2; MTQ on q1.
//                 Out of W: TP "zz-old".
//
// Expected, Group P, week W:
//   activities 3 = completed 2 (A1, A2) + cancelled 1 (A4)
//   attendance: expected 4 (A1 x3, A2), recorded 2, attended 1 -> 50%
//   assignments: 1 assignment, 2 trainees, 1 completed, 1 submitted
//   trainers (completed delivered): TP 1, MTP 1, MTP2 0, Guest 1, External 1
//   Activity feed: 4 (TP own, TP on q1, Admin on p1, MTQ on p2)
// Group Q, week W: activities 2 (A3, A7); Activity feed 3.
// Group P, all time: completed 5 (A1 A2 A5 A6 A8), cancelled 1.
//
// Run: node tests/mt-reports-consistency.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { fridayOf } = require(path.join(__dirname, "..", "src", "utils", "mtAnalytics"));
const { shiftDate } = require(path.join(__dirname, "..", "src", "utils", "weekPeriod"));

const BASE = `http://localhost:${process.env.PORT || 3000}`;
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
function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg || "not equal"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function get(urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + "/api" + urlPath, { headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on("error", reject);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZRC%'";
async function cleanup() {
  await pool.query(`DELETE FROM audit_logs WHERE action LIKE 'zz-rc%'`);
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})
                      OR occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${CODES}))
                      OR session_id IN (SELECT id FROM sessions WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_submissions WHERE assignment_id IN (SELECT id FROM assignments WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM assignments WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_batches WHERE created_by IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZRC%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZRC%'");
  await pool.query("DELETE FROM guest_trainers WHERE full_name LIKE 'ZZRC%'");
  await pool.query("DELETE FROM external_trainers WHERE full_name LIKE 'ZZRC%'");
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, role])).insertId;
}
async function sup(code, name, type, groupId, primaryId = null) {
  const id = await cred(code, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, ?, ?, ?)", [id, name, type, primaryId, groupId]);
  return id;
}
async function trainee(code, groupId) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZRC ${code}`, groupId]);
  return id;
}
async function occasion(by, date, students, status) {
  const id = (await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, 'training', 'ZZRC', ?, 60)", [by, date])).insertId;
  const rows = {};
  for (const st of students) {
    rows[st] = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, 'training', 'ZZRC', ?, 60, ?, ?)", [st, by, date, status, id])).insertId;
  }
  return { id, rows };
}
async function single(by, student, date, status) {
  return (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status) VALUES (?, ?, 'training', 'ZZRC', ?, 60, ?)", [student, by, date, status])).insertId;
}
async function audit(actor, action, entityType, entityId, at) {
  await pool.query("INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?, ?)", [actor, action, entityType, entityId, at]);
}

async function setup() {
  await cleanup();
  const { rows: t } = await pool.query("SELECT CURDATE() AS today");
  fx.today = String(t[0].today).slice(0, 10);
  fx.F = shiftDate(fridayOf(fx.today), -14);
  fx.T = shiftDate(fx.F, 6);
  const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
  fx.admin = adminRows[0].id;
  fx.p = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZRC Group P')")).insertId;
  fx.q = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZRC Group Q')")).insertId;
  fx.mtp = await sup("ZZRCMTP", "ZZRC MTP", "primary", fx.p);
  fx.mtp2 = await sup("ZZRCMTP2", "ZZRC MTP2", "primary", fx.p);
  fx.tp = await sup("ZZRCTP", "ZZRC TP", "in_training", fx.p, fx.mtp);
  fx.mtq = await sup("ZZRCMTQ", "ZZRC MTQ", "primary", fx.q);
  fx.p1 = await trainee("ZZRCP1", fx.p);
  fx.p2 = await trainee("ZZRCP2", fx.p);
  fx.p3 = await trainee("ZZRCP3", fx.p);
  fx.q1 = await trainee("ZZRCQ1", fx.q);
  fx.gp = (await pool.query("INSERT INTO guest_trainers (full_name, name_key) VALUES ('ZZRC Guest', 'zzrc guest')")).insertId;
  fx.ep = (await pool.query("INSERT INTO external_trainers (full_name, name_key) VALUES ('ZZRC External', 'zzrc external')")).insertId;

  const a1 = await occasion(fx.tp, fx.F, [fx.p1, fx.p2, fx.p3], "completed");
  for (const [st, status] of [[fx.p1, "present"], [fx.p2, "absent"]]) {
    await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, ?, ?)", [a1.rows[st], st, fx.tp, fx.F, status, fx.tp]);
  }
  await pool.query(
    "INSERT INTO session_contributions (occasion_id, supervisor_id, guest_trainer_id, minutes) VALUES (?, ?, NULL, 60), (?, ?, NULL, 60), (?, NULL, ?, 60)",
    [a1.id, fx.tp, a1.id, fx.mtp, a1.id, fx.gp]
  );
  const a2 = await single(fx.mtp2, fx.p1, fx.T, "completed");
  await pool.query("UPDATE sessions SET provided_by_external_trainer_id = ? WHERE id = ?", [fx.ep, a2]);
  await single(fx.tp, fx.q1, shiftDate(fx.F, 2), "completed");
  await occasion(fx.tp, shiftDate(fx.F, 3), [fx.p1, fx.p2], "cancelled");
  await occasion(fx.mtq, shiftDate(fx.F, 1), [fx.q1], "completed");
  await single(fx.tp, fx.p1, shiftDate(fx.F, -1), "completed");
  await single(fx.tp, fx.p2, shiftDate(fx.T, 1), "completed");
  await single(fx.tp, fx.p1, "2023-01-06", "completed");

  const b = (await pool.query("INSERT INTO assignment_batches (created_by, title, recipient_kind, due_date) VALUES (?, 'ZZRC', 'trainees', ?)", [fx.tp, shiftDate(fx.F, 4)])).insertId;
  await pool.query("INSERT INTO assignments (student_id, supervisor_id, batch_id, title, due_date, status) VALUES (?, ?, ?, 'ZZRC', ?, 'completed')", [fx.p1, fx.tp, b, shiftDate(fx.F, 4)]);
  const handed = (await pool.query("INSERT INTO assignments (student_id, supervisor_id, batch_id, title, due_date, status) VALUES (?, ?, ?, 'ZZRC', ?, 'pending')", [fx.p2, fx.tp, b, shiftDate(fx.F, 4)])).insertId;
  await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zzrc.pdf', 'zzrc.pdf')", [handed, fx.p2]);
  await pool.query("INSERT INTO assignments (student_id, supervisor_id, title, due_date, status) VALUES (?, ?, 'ZZRC', ?, 'pending')", [fx.q1, fx.tp, shiftDate(fx.F, 4)]);
  // No due date, created on A8's day (2023): outside W, inside "all time".
  await pool.query("INSERT INTO assignments (student_id, supervisor_id, title, due_date, status, created_at) VALUES (?, ?, 'ZZRC no due date', NULL, 'pending', '2023-01-06 09:00:00')", [fx.p3, fx.tp]);

  const at = (d, h) => `${d} ${h}:00:00`;
  await audit(fx.tp, "zz-rc own", "learning_materials", 1, at(shiftDate(fx.F, 1), "09"));
  await audit(fx.tp, "zz-rc on q1", "attendance", fx.q1, at(shiftDate(fx.F, 2), "10"));
  await audit(fx.admin, "zz-rc admin on p1", "training_session", fx.p1, at(shiftDate(fx.F, 3), "11"));
  await audit(fx.mtq, "zz-rc mtq on p2", "attendance", fx.p2, at(shiftDate(fx.F, 4), "12"));
  await audit(fx.mtq, "zz-rc mtq on q1", "attendance", fx.q1, at(shiftDate(fx.F, 5), "13"));
  await audit(fx.tp, "zz-rc old", "learning_materials", 1, at(shiftDate(fx.F, -2), "09"));
}

async function main() {
  console.log("Setting up isolated ZZRC fixtures...\n");
  await setup();
  const P = tokenFor(fx.mtp, "supervisor");
  const P2 = tokenFor(fx.mtp2, "supervisor");
  const Q = tokenFor(fx.mtq, "supervisor");
  const W = `from=${fx.F}&to=${fx.T}`;
  const an = (await get(`/master-trainer/analytics?${W}`, P)).body;
  // The Group report is monthly (since 2026-12-13): it covers the calendar
  // month of F and must agree with Analytics over that same month.
  const wr = (await get(`/master-trainer/reports/weekly?week=${fx.F}`, P)).body;
  const M0 = `${fx.F.slice(0, 7)}-01`;
  const M1 = (() => { const [y, m] = M0.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); })();
  const anM = (await get(`/master-trainer/analytics?from=${M0}&to=${M1}`, P)).body;
  console.log(`Week W = ${fx.F} (Fri) .. ${fx.T} (Thu); month ${M0} .. ${M1}; today ${fx.today}\n`);

  console.log("Group P, week W: Analytics = hand calculation; the month's Group report = Analytics for that month");
  await test("Activities: 3 = 2 completed + 1 cancelled on both pages (A1 with 3 trainees counts once)", async () => {
    assertEqual(an.activities.total, 3, "Analytics total");
    assertEqual(an.activities.completed, 2, "Analytics completed");
    assertEqual(an.activities.cancelled, 1, "Analytics cancelled");
    assertEqual(wr.range.start, M0, "the report covers the month of W");
    assertEqual(wr.range.end, M1, "to its last day");
    assertEqual(wr.executiveSummary.sessionsTotal, anM.activities.total, "Monthly total");
    assertEqual(wr.executiveSummary.sessionsCompleted, anM.activities.completed, "Monthly completed");
    assertEqual(wr.executiveSummary.sessionsCancelled, anM.activities.cancelled, "Monthly cancelled");
  });
  await test("The month's report lists exactly the activities dated inside the month", async () => {
    const dates = wr.sessions.map((s) => s.date).sort();
    const all = [shiftDate(fx.F, -1), fx.F, shiftDate(fx.F, 3), fx.T, shiftDate(fx.T, 1)];
    assertEqual(JSON.stringify(dates), JSON.stringify(all.filter((d) => d >= M0 && d <= M1).sort()), "listed days");
  });
  await test("The report lists each activity once: A1 as one Group session of 3 trainees", async () => {
    assertEqual(wr.sessions.length, anM.activities.total, "one item per activity, not one per trainee row");
    const a1 = wr.sessions.find((s) => s.date === fx.F);
    assertEqual(a1.kind, "group");
    assertEqual(a1.trainees, 3);
  });
  await test("Attendance 50% (1 of 2 recorded) on both pages", async () => {
    assertEqual(an.attendance.ratePct, 50, "Analytics");
    assertEqual(an.attendance.expected, 4, "expected places");
    assertEqual(wr.executiveSummary.attendanceRatePct, anM.attendance.ratePct, "Monthly = Analytics for the month");
  });
  await test("Assignments: 1 assignment to 2 trainees, 1 completed, 1 handed in -- on both pages", async () => {
    assertEqual(an.assignments.assignments, 1);
    assertEqual(an.assignments.recipients, 2);
    assertEqual(an.assignments.completed, 1);
    assertEqual(an.assignments.submitted, 1);
    assertEqual(wr.executiveSummary.assignmentsCompleted, anM.assignments.completed, "Monthly completed");
    assertEqual(wr.executiveSummary.assignmentRecipients, anM.assignments.recipients, "Monthly trainees");
  });
  await test("Trainer credit identical on both pages: TP 1, MTP 1 (co-trainer), MTP2 0 (External delivered A2)", async () => {
    const a = (id) => an.trainers.find((t) => t.key === `s:${id}`).activitiesDelivered;
    const w = (id) => wr.totPerformance.find((t) => t.id === id).sessionsCompleted;
    for (const [id, n] of [[fx.tp, 1], [fx.mtp, 1], [fx.mtp2, 0]]) {
      assertEqual(a(id), n, `Analytics ${id}`);
      const am = anM.trainers.find((t) => t.key === `s:${id}`);
      assertEqual(w(id), am ? am.activitiesDelivered : 0, `Monthly ${id}`);
    }
    assertEqual(an.trainers.find((t) => t.key === `g:${fx.gp}`).activitiesDelivered, 1, "Guest");
    assertEqual(an.trainers.find((t) => t.key === `e:${fx.ep}`).activitiesDelivered, 1, "External");
  });
  await test("Monthly Reports' month picker counts the month like the report itself", async () => {
    const h = (await get("/master-trainer/reports/weekly/history?count=8", P)).body;
    const w = h.weeks.find((x) => x.start === M0);
    assert(w, "the month is in the picker");
    assertEqual(w.end, M1, "last day");
    assertEqual(w.sessionsCount, wr.executiveSummary.sessionsTotal, "count");
  });
  await test("A co-Master Trainer of P sees the very same week", async () => {
    const an2 = (await get(`/master-trainer/analytics?${W}`, P2)).body;
    assertEqual(JSON.stringify(an2.activities), JSON.stringify(an.activities));
  });

  console.log("\nGroup Q, week W, and isolation");
  await test("Q: 2 activities (A3 logged by P's ToT for Q's trainee, and A7) on both pages", async () => {
    const qa = (await get(`/master-trainer/analytics?${W}`, Q)).body;
    const qw = (await get(`/master-trainer/reports/weekly?week=${fx.F}`, Q)).body;
    const qm = (await get(`/master-trainer/analytics?from=${M0}&to=${M1}`, Q)).body;
    assertEqual(qa.activities.total, 2, "Analytics");
    assertEqual(qw.executiveSummary.sessionsTotal, qm.activities.total, "Monthly");
    assertEqual(qm.activities.total, 2, "both of Q's activities are in that month too");
    assertEqual(qa.assignments.recipients, 1, "Q's one assignment");
  });
  await test("A ToT can't open any of these pages (403)", async () => {
    const tot = tokenFor(fx.tp, "supervisor");
    for (const u of [`/master-trainer/analytics?${W}`, `/master-trainer/reports/weekly?week=${fx.F}`, "/master-trainer/dashboard-summary", "/master-trainer/activity"]) {
      assertEqual((await get(u, tot)).status, 403, u);
    }
  });

  console.log("\nDashboard (all time) = Analytics over all records");
  await test("Dashboard: 5 completed (incl. the 2023 one), 1 cancelled -- equal to Analytics 'All Time'", async () => {
    const d = (await get("/master-trainer/dashboard-summary", P)).body;
    const all = (await get("/master-trainer/analytics?preset=all", P)).body;
    assertEqual(d.sessionsCompleted, 5, "Dashboard completed");
    assertEqual(d.sessionsCancelled, 1, "Dashboard cancelled");
    assertEqual(all.activities.completed, 5, "Analytics all-time completed");
    assertEqual(all.range.from, "2023-01-06", "all time starts at A8");
    assertEqual(d.assignmentsTotal, 3, "Dashboard: 3 trainee assignments, incl. the one with no due date");
    assertEqual(d.assignmentsTotal, all.assignments.recipients, "assignments");
    assertEqual(d.assignmentsCompleted, all.assignments.completed, "completed assignments");
    assertEqual(d.attendanceRatePct, all.attendance.ratePct, "attendance");
  });

  console.log("\nActivity (audit log)");
  await test("P's week W feed: 4 entries -- its trainers' actions + actions on its trainees by anyone", async () => {
    const r = (await get(`/master-trainer/activity?week=${fx.F}`, P)).body;
    const mine = r.activity.filter((a) => a.action.startsWith("zz-rc")).map((a) => a.action).sort();
    assertEqual(JSON.stringify(mine), JSON.stringify(["zz-rc admin on p1", "zz-rc mtq on p2", "zz-rc on q1", "zz-rc own"].sort()));
    assertEqual(r.total, r.activity.length, "total = what the list shows");
  });
  await test("Q's week W feed: 3 entries (P's ToT on q1, MTQ on q1, MTQ on p2)", async () => {
    const r = (await get(`/master-trainer/activity?week=${fx.F}`, Q)).body;
    const mine = r.activity.filter((a) => a.action.startsWith("zz-rc")).map((a) => a.action).sort();
    assertEqual(JSON.stringify(mine), JSON.stringify(["zz-rc mtq on p2", "zz-rc mtq on q1", "zz-rc on q1"].sort()));
  });
  await test("The week picker's count for W equals the list's total", async () => {
    const list = (await get(`/master-trainer/activity?week=${fx.F}`, P)).body;
    const weeks = (await get("/master-trainer/activity/weeks", P)).body.weeks;
    const w = weeks.find((x) => x.weekStart === fx.F);
    assertEqual(w.total, list.total);
  });
  await test("Paging: pages of 2 return every entry once, newest first, then stop", async () => {
    const all = [];
    let cursor = null;
    for (let i = 0; i < 5; i++) {
      const r = (await get(`/master-trainer/activity?week=${fx.F}&limit=2${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`, P)).body;
      all.push(...r.activity);
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    assertEqual(all.length, 4, "4 entries");
    assertEqual(new Set(all.map((a) => a.action)).size, 4, "no repeats");
    const times = all.map((a) => new Date(a.createdAt).getTime());
    assert(times.every((t, i) => i === 0 || t <= times[i - 1]), "newest first");
    assertEqual(cursor, null, "no more pages");
  });
  await test("A bad cursor -> 400; an empty week -> 0 entries", async () => {
    assertEqual((await get(`/master-trainer/activity?before=nonsense`, P)).status, 400);
    const r = (await get(`/master-trainer/activity?week=2019-01-04`, P)).body;
    assertEqual(r.total, 0);
    assertEqual(r.activity.length, 0);
  });

  console.log("\nEmpty period");
  await test("A period with nothing: zeros on Analytics and Monthly Reports, null rates on both", async () => {
    const e = (await get("/master-trainer/analytics?from=2019-01-04&to=2019-01-10", P)).body;
    const ew = (await get("/master-trainer/reports/weekly?week=2019-01-04", P)).body;
    assertEqual(e.activities.total, 0);
    assertEqual(ew.executiveSummary.sessionsTotal, 0);
    assertEqual(e.attendance.ratePct, null);
    assertEqual(ew.executiveSummary.attendanceRatePct, null);
  });

  if (process.env.KEEP_FIXTURES !== "1") await cleanup();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${"=".repeat(60)}\n${passed}/${results.length} passed\n${"=".repeat(60)}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
