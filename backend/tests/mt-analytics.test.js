// Master Trainer -> Insights -> Analytics (utils/mtAnalytics.js and
// GET /api/master-trainer/analytics).
//
// Every expected number below was worked out by hand from the fixture
// before running the code. "Today" is fixed at 2026-03-15 for the direct
// calculation tests, so they never depend on the real date.
//
// Fixture, Group G (trainees t1, t2, t3; Master Trainer MT; ToT):
//   O1  2026-03-05  Group session by MT, t1 t2 t3, completed
//                   attendance: t1 present, t2 partial, t3 absent
//   S1  2026-03-08  single session by ToT for t1, completed, t1 excused
//   S2  2026-03-09  single session by ToT for t2, cancelled
//   O3  2026-03-10  Group session by ToT, t1, still "scheduled" (date passed)
//   O4  2026-03-12  Group session by ToT, t3, completed; MT also trained
//                   that day (session_contributions)
//   O2  2026-03-20  Group session by ToT, t1 t2, scheduled (upcoming)
//   S3  2026-02-20  single session by ToT for t1, completed (outside March)
// Group H (trainee h1; Master Trainer MTH):
//   OH  2026-03-05  Group session by MTH, h1, completed
//   S4  2026-03-06  single session logged by G's ToT for h1 -> counts in H
//                   (the trainee's Group), never in G
// Assignments to trainees (today 2026-03-15):
//   B1  batch by MT, due 03-10, to t1 (completed), t2 (handed in), t3 (nothing)
//   A2  by ToT, due 03-25, to t1 (pending)
//   A3  by ToT, no due date, created 2026-03-02, to t2 (pending)
//   A4  by ToT, due 04-05, to t1 (outside March)
//   A5  by MTH, due 03-10, to h1 (Group H)
//
// Expected for G, March 2026 (2026-03-01 .. 2026-03-31):
//   activities: total 6 = completed 3 (O1, S1, O4), upcoming 1 (O2),
//               not marked 1 (O3), cancelled 1 (S2)   -- O1 counts ONCE
//   attendance (up to 03-15, non-cancelled): expected 6 (O1 x3, O3, S1, O4),
//               recorded 4, attended 2, absent 1, excused 1 -> 50%
//   assignments: recipients 5 (B1 x3, A2, A3), assignments 3, completed 1,
//               submitted 1, overdue 1, pending 2 -> 20%
//   trainers: MT delivered 2 (O1, O4 as co-trainer), ToT delivered 2 (S1, O4);
//             MT sent 3 (1 completed), ToT sent 2 (0 completed)
//
// Run: node tests/mt-analytics.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { resolveRange, groupAnalytics } = require(path.join(__dirname, "..", "src", "utils", "mtAnalytics"));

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
function assertSame(actual, expected, msg) {
  assertEqual(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function request(method, urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + "/api" + urlPath, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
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
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZAN%'";
async function cleanup() {
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})
                      OR occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_submissions WHERE assignment_id IN (SELECT id FROM assignments WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM assignments WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_batches WHERE created_by IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZAN%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZAN%'");
  await pool.query("DELETE FROM guest_trainers WHERE full_name LIKE 'ZZAN%'");
  await pool.query("DELETE FROM external_trainers WHERE full_name LIKE 'ZZAN%'");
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
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZAN ${code}`, groupId]);
  return id;
}
async function occasion(by, date, students, status) {
  const id = (await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, 'training', 'ZZAN', ?, 60)", [by, date])).insertId;
  const rows = {};
  for (const st of students) {
    rows[st] = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, 'training', 'ZZAN', ?, 60, ?, ?)", [st, by, date, status, id])).insertId;
  }
  return { id, rows };
}
async function single(by, student, date, status) {
  return (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status) VALUES (?, ?, 'training', 'ZZAN', ?, 60, ?)", [student, by, date, status])).insertId;
}
async function attend(sessionId, student, by, date, status) {
  await pool.query(
    "INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [sessionId, student, by, date, status, status === "partial" ? 30 : null, by]
  );
}
async function assignment(by, student, { due = null, created = null, status = "pending", batch = null }) {
  const id = (await pool.query("INSERT INTO assignments (student_id, supervisor_id, batch_id, title, due_date, status) VALUES (?, ?, ?, 'ZZAN', ?, ?)", [student, by, batch, due, status])).insertId;
  if (created) await pool.query("UPDATE assignments SET created_at = ? WHERE id = ?", [created, id]);
  return id;
}

async function setup() {
  await cleanup();
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZAN Group G')")).insertId;
  fx.h = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZAN Group H')")).insertId;
  fx.mt = await sup("ZZANMT", "ZZAN MT", "primary", fx.g);
  fx.tot = await sup("ZZANTOT", "ZZAN ToT", "in_training", fx.g, fx.mt);
  fx.mth = await sup("ZZANMTH", "ZZAN MT H", "primary", fx.h);
  fx.t1 = await trainee("ZZANT1", fx.g);
  fx.t2 = await trainee("ZZANT2", fx.g);
  fx.t3 = await trainee("ZZANT3", fx.g);
  fx.h1 = await trainee("ZZANH1", fx.h);

  const o1 = await occasion(fx.mt, "2026-03-05", [fx.t1, fx.t2, fx.t3], "completed");
  await attend(o1.rows[fx.t1], fx.t1, fx.mt, "2026-03-05", "present");
  await attend(o1.rows[fx.t2], fx.t2, fx.mt, "2026-03-05", "partial");
  await attend(o1.rows[fx.t3], fx.t3, fx.mt, "2026-03-05", "absent");
  const s1 = await single(fx.tot, fx.t1, "2026-03-08", "completed");
  await attend(s1, fx.t1, fx.tot, "2026-03-08", "excused");
  await single(fx.tot, fx.t2, "2026-03-09", "cancelled");
  await occasion(fx.tot, "2026-03-10", [fx.t1], "scheduled");
  const o4 = await occasion(fx.tot, "2026-03-12", [fx.t3], "completed");
  await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes) VALUES (?, ?, 60), (?, ?, 60)", [o4.id, fx.tot, o4.id, fx.mt]);
  await occasion(fx.tot, "2026-03-20", [fx.t1, fx.t2], "scheduled");
  await single(fx.tot, fx.t1, "2026-02-20", "completed");
  await occasion(fx.mth, "2026-03-05", [fx.h1], "completed");
  await single(fx.tot, fx.h1, "2026-03-06", "completed");

  const b1 = (await pool.query("INSERT INTO assignment_batches (created_by, title, recipient_kind, due_date) VALUES (?, 'ZZAN B1', 'trainees', '2026-03-10')", [fx.mt])).insertId;
  await assignment(fx.mt, fx.t1, { due: "2026-03-10", status: "completed", batch: b1 });
  const b1t2 = await assignment(fx.mt, fx.t2, { due: "2026-03-10", batch: b1 });
  await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zzan.pdf', 'zzan.pdf')", [b1t2, fx.t2]);
  await assignment(fx.mt, fx.t3, { due: "2026-03-10", batch: b1 });
  await assignment(fx.tot, fx.t1, { due: "2026-03-25" });
  await assignment(fx.tot, fx.t2, { created: "2026-03-02 10:00:00" });
  await assignment(fx.tot, fx.t1, { due: "2026-04-05" });
  await assignment(fx.mth, fx.h1, { due: "2026-03-10" });
}

async function main() {
  console.log("Setting up isolated ZZAN fixtures...\n");
  await setup();
  const TODAY = "2026-03-15";

  console.log("Periods (pure date rules, today fixed)");
  await test("This Week = Friday to Thursday, like Weekly Reports (Wed 2026-12-09 -> Fri 12-04 .. Thu 12-10)", async () => {
    assertSame(await resolveRange(pool, fx.g, { preset: "week" }, "2026-12-09"), { from: "2026-12-04", to: "2026-12-10", preset: "week" });
  });
  await test("On a Friday the week starts that day; on a Thursday it started the Friday before", async () => {
    assertEqual((await resolveRange(pool, fx.g, { preset: "week" }, "2026-12-11")).from, "2026-12-11", "Friday");
    assertEqual((await resolveRange(pool, fx.g, { preset: "week" }, "2026-12-10")).from, "2026-12-04", "Thursday");
  });
  await test("Last Week, This Month, Last Month, This Year", async () => {
    assertSame(await resolveRange(pool, fx.g, { preset: "lastweek" }, "2026-12-09"), { from: "2026-11-27", to: "2026-12-03", preset: "lastweek" });
    assertSame(await resolveRange(pool, fx.g, { preset: "month" }, "2026-12-01"), { from: "2026-12-01", to: "2026-12-31", preset: "month" });
    assertSame(await resolveRange(pool, fx.g, { preset: "lastmonth" }, "2026-03-01"), { from: "2026-02-01", to: "2026-02-28", preset: "lastmonth" });
    assertSame(await resolveRange(pool, fx.g, { preset: "lastmonth" }, "2028-03-31"), { from: "2028-02-01", to: "2028-02-29", preset: "lastmonth" });
    assertSame(await resolveRange(pool, fx.g, { preset: "year" }, "2026-12-09"), { from: "2026-01-01", to: "2026-12-31", preset: "year" });
  });
  await test("This Month on the 1st starts on the 1st (the old browser code started on the last day of the previous month)", async () => {
    assertEqual((await resolveRange(pool, fx.g, { preset: "month" }, "2026-12-01")).from, "2026-12-01");
  });
  await test("All Time starts at the Group's first record (S3, 2026-02-20)", async () => {
    assertSame(await resolveRange(pool, fx.g, { preset: "all" }, TODAY), { from: "2026-02-20", to: TODAY, preset: "all" });
  });
  await test("Invalid periods are refused with a clear message", async () => {
    assert(/valid dates/.test((await resolveRange(pool, fx.g, { from: "2026-02-30", to: "2026-03-01" }, TODAY)).error), "Feb 30");
    assert(/valid dates/.test((await resolveRange(pool, fx.g, { from: "2026-03-01" }, TODAY)).error), "missing end");
    assert(/valid dates/.test((await resolveRange(pool, fx.g, { from: "x' OR 1=1 --", to: "2026-03-01" }, TODAY)).error), "injection text");
    assert(/on or before/.test((await resolveRange(pool, fx.g, { from: "2026-03-10", to: "2026-03-01" }, TODAY)).error), "reversed");
    assert(/ten years/.test((await resolveRange(pool, fx.g, { from: "2010-01-01", to: "2026-03-01" }, TODAY)).error), "too long");
    assert((await resolveRange(pool, fx.g, { preset: "decade" }, TODAY)).error, "unknown preset");
  });

  console.log("\nGroup G, March 2026 -- every figure against the hand calculation");
  const m = await groupAnalytics(pool, { groupId: fx.g, from: "2026-03-01", to: "2026-03-31", today: TODAY });
  await test("Activities: 6 = 3 completed, 1 upcoming, 1 not marked, 1 cancelled (a 3-trainee Group session counts once)", async () => {
    assertSame(m.activities, { total: 6, completed: 3, upcoming: 1, notMarked: 1, cancelled: 1 });
  });
  await test("A session logged by G's ToT for a Group H trainee is not G's", async () => {
    const h = await groupAnalytics(pool, { groupId: fx.h, from: "2026-03-01", to: "2026-03-31", today: TODAY });
    assertSame(h.activities, { total: 2, completed: 2, upcoming: 0, notMarked: 0, cancelled: 0 }, "H has OH and S4");
  });
  await test("Attendance: 6 expected, 4 recorded, 2 attended, 1 absent, 1 excused -> 50%", async () => {
    assertSame(m.attendance, { expected: 6, recorded: 4, attended: 2, absent: 1, excused: 1, ratePct: 50 });
  });
  await test("Assignments: 3 assignments to 5 trainees; 1 completed, 1 submitted, 1 overdue, 2 pending -> 20%", async () => {
    assertSame(m.assignments, { assignments: 3, recipients: 5, completed: 1, submitted: 1, overdue: 1, pending: 2, completionRatePct: 20 });
  });
  await test("Trainers: MT 2 delivered (one as co-trainer), sent 3, 1 completed; ToT 2 delivered, sent 2, 0 completed", async () => {
    const mt = m.trainers.find((t) => t.id === fx.mt);
    const tot = m.trainers.find((t) => t.id === fx.tot);
    assertSame([mt.activitiesDelivered, mt.assignmentRecipients, mt.assignmentsCompleted, mt.assignmentCompletionPct], [2, 3, 1, 33.3], "MT");
    assertSame([tot.activitiesDelivered, tot.assignmentRecipients, tot.assignmentsCompleted, tot.assignmentCompletionPct], [2, 2, 0, 0], "ToT");
    assert(!m.trainers.some((t) => t.id === fx.mth), "no Group H trainer");
  });
  await test("Trend: 31 day buckets; each activity on its own day, and the buckets add up to the totals", async () => {
    assertEqual(m.trend.unit, "day");
    assertEqual(m.trend.buckets.length, 31);
    const day = (d) => m.trend.buckets.find((b) => b.start === d);
    assertSame(day("2026-03-05"), { start: "2026-03-05", completed: 1, scheduled: 0, cancelled: 0 }, "O1 once");
    assertSame(day("2026-03-09"), { start: "2026-03-09", completed: 0, scheduled: 0, cancelled: 1 }, "S2");
    assertSame(day("2026-03-10"), { start: "2026-03-10", completed: 0, scheduled: 1, cancelled: 0 }, "O3");
    const sum = (k) => m.trend.buckets.reduce((s, b) => s + b[k], 0);
    assertEqual(sum("completed"), m.activities.completed, "completed");
    assertEqual(sum("scheduled"), m.activities.upcoming + m.activities.notMarked, "scheduled");
    assertEqual(sum("cancelled"), m.activities.cancelled, "cancelled");
  });
  await test("A whole year uses Friday weeks (S3 lands in the week of Fri 2026-02-20); four years use months", async () => {
    const y = await groupAnalytics(pool, { groupId: fx.g, from: "2026-01-01", to: "2026-12-31", today: TODAY });
    assertEqual(y.trend.unit, "week");
    assertEqual(y.trend.buckets[0].start, "2025-12-26", "first Friday week covering Jan 1");
    assertEqual(y.trend.buckets.find((b) => b.start === "2026-02-20").completed, 1, "S3");
    assertEqual(y.activities.total, 7, "S3 joins the 6 March activities");
    const four = await groupAnalytics(pool, { groupId: fx.g, from: "2023-01-01", to: "2026-12-31", today: TODAY });
    assertEqual(four.trend.unit, "month");
    assertEqual(four.trend.buckets.length, 48, "48 months");
    assertEqual(four.activities.total, 7, "same activities");
  });
  await test("Range edges are inclusive: 2026-03-05 .. 2026-03-05 is exactly O1", async () => {
    const d = await groupAnalytics(pool, { groupId: fx.g, from: "2026-03-05", to: "2026-03-05", today: TODAY });
    assertSame(d.activities, { total: 1, completed: 1, upcoming: 0, notMarked: 0, cancelled: 0 });
    const d2 = await groupAnalytics(pool, { groupId: fx.g, from: "2026-03-06", to: "2026-03-07", today: TODAY });
    assertEqual(d2.activities.total, 0, "nothing on 03-06..07 for G");
  });
  await test("An empty period gives zeros with null rates (never a misleading 0%)", async () => {
    const e = await groupAnalytics(pool, { groupId: fx.g, from: "2025-06-01", to: "2025-06-30", today: TODAY });
    assertEqual(e.activities.total, 0);
    assertEqual(e.attendance.ratePct, null, "attendance rate");
    assertEqual(e.assignments.completionRatePct, null, "completion rate");
  });

  // ---- Trainer table audit: Group K, its own fixture -----------------------
  //   OK1 03-05  Group session logged by ToT_K; trainers that day: ToT_K, MT_K
  //              and Guest Trainer "ZZAN Guest"            -> each credited 1
  //   OK2 03-06  Group session by MT_K, MT_K also listed as that day's trainer
  //              (lead AND contributor)                     -> MT_K credited once
  //   SK1 03-07  single by ToT_K, delivered by External Trainer "ZZAN External"
  //              -> the External Trainer, not ToT_K
  //   SK2 03-08  single logged by ToT_K, delivered by MTH (Group H)
  //              -> MTH, listed as "not in this Group now"
  //   SK3 03-09  single by ToT_K, cancelled                 -> nobody
  //   AK  batch by ToT_K due 03-10 to k1 (completed) and k2 -> 1 sent, 2 trainees, 1 done
  // Expected: completed activities 4; MT_K 2, ToT_K 1, ToT2_K 0 (still
  // listed), Guest 1, External 1, MTH 1 -> 6 credits for 4 activities.
  console.log("\nTrainer table (Group K)");
  fx.k = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZAN Group K')")).insertId;
  fx.mtk = await sup("ZZANMTK", "ZZAN MT K", "primary", fx.k);
  fx.totk = await sup("ZZANTOTK", "ZZAN ToT K", "in_training", fx.k, fx.mtk);
  fx.tot2k = await sup("ZZANTOT2K", "ZZAN ToT2 K", "in_training", fx.k, fx.mtk);
  fx.k1 = await trainee("ZZANK1", fx.k);
  fx.k2 = await trainee("ZZANK2", fx.k);
  fx.guest = (await pool.query("INSERT INTO guest_trainers (full_name, name_key) VALUES ('ZZAN Guest', 'zzan guest')")).insertId;
  fx.ext = (await pool.query("INSERT INTO external_trainers (full_name, name_key) VALUES ('ZZAN External', 'zzan external')")).insertId;
  const ok1 = await occasion(fx.totk, "2026-03-05", [fx.k1, fx.k2], "completed");
  await pool.query(
    "INSERT INTO session_contributions (occasion_id, supervisor_id, guest_trainer_id, minutes) VALUES (?, ?, NULL, 60), (?, ?, NULL, 60), (?, NULL, ?, 60)",
    [ok1.id, fx.totk, ok1.id, fx.mtk, ok1.id, fx.guest]
  );
  const ok2 = await occasion(fx.mtk, "2026-03-06", [fx.k1], "completed");
  await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes) VALUES (?, ?, 60)", [ok2.id, fx.mtk]);
  const sk1 = await single(fx.totk, fx.k1, "2026-03-07", "completed");
  await pool.query("UPDATE sessions SET provided_by_external_trainer_id = ? WHERE id = ?", [fx.ext, sk1]);
  const sk2 = await single(fx.totk, fx.k2, "2026-03-08", "completed");
  await pool.query("UPDATE sessions SET provided_by_supervisor_id = ? WHERE id = ?", [fx.mth, sk2]);
  await single(fx.totk, fx.k1, "2026-03-09", "cancelled");
  const bk = (await pool.query("INSERT INTO assignment_batches (created_by, title, recipient_kind, due_date) VALUES (?, 'ZZAN BK', 'trainees', '2026-03-10')", [fx.totk])).insertId;
  await assignment(fx.totk, fx.k1, { due: "2026-03-10", status: "completed", batch: bk });
  await assignment(fx.totk, fx.k2, { due: "2026-03-10", batch: bk });
  const k = await groupAnalytics(pool, { groupId: fx.k, from: "2026-03-01", to: "2026-03-31", today: TODAY });
  const byKey = (key) => k.trainers.find((t) => t.key === key);
  await test("Every member is listed, even with nothing delivered (ToT2_K: 0)", async () => {
    for (const id of [fx.mtk, fx.totk, fx.tot2k]) assert(byKey(`s:${id}`), `member ${id} listed`);
    assertEqual(byKey(`s:${fx.tot2k}`).activitiesDelivered, 0, "ToT2_K");
  });
  await test("Several trainers on one day: each credited once; lead + contributor isn't doubled", async () => {
    assertEqual(k.activities.completed, 4, "Group K completed activities");
    assertEqual(byKey(`s:${fx.mtk}`).activitiesDelivered, 2, "MT_K: OK1 as co-trainer + OK2 once");
    assertEqual(byKey(`s:${fx.totk}`).activitiesDelivered, 1, "ToT_K: OK1 only (SK1/SK2 were delivered by others)");
  });
  await test("Guest, External and another Group's trainer who delivered K's activities are listed, tagged", async () => {
    const g = byKey(`g:${fx.guest}`), e = byKey(`e:${fx.ext}`), h = byKey(`s:${fx.mth}`);
    assertSame([g.kind, g.name, g.activitiesDelivered], ["guest", "ZZAN Guest", 1], "guest");
    assertSame([e.kind, e.name, e.activitiesDelivered], ["external", "ZZAN External", 1], "external");
    assertSame([h.kind, h.inGroup, h.activitiesDelivered], ["account", false, 1], "Group H's Master Trainer");
    assertEqual(k.trainers.reduce((sum, t) => sum + t.activitiesDelivered, 0), 6, "6 credits for 4 activities");
  });
  await test("The cancelled activity is credited to nobody; Group G's trainers never appear in K", async () => {
    assert(!k.trainers.some((t) => t.key === `s:${fx.mt}` || t.key === `s:${fx.tot}`), "no G trainer");
  });
  await test("Assignments: 1 sent, to 2 trainees, 1 completed -- assignments and trainees never mixed", async () => {
    const t = byKey(`s:${fx.totk}`);
    assertSame([t.assignmentsSent, t.assignmentRecipients, t.assignmentsCompleted, t.assignmentCompletionPct], [1, 2, 1, 50]);
    assertSame([k.assignments.assignments, k.assignments.recipients], [1, 2], "Group totals");
  });
  await test("Group G's table: members only (no outsider delivered G's activities)", async () => {
    assertSame(m.trainers.map((t) => t.key).sort(), [`s:${fx.mt}`, `s:${fx.tot}`].sort());
  });

  console.log("\nThe API: access, isolation, validation");
  const mt = tokenFor(fx.mt, "supervisor");
  await test("GET as G's Master Trainer -> 200 with the same figures", async () => {
    const r = await request("GET", "/master-trainer/analytics?from=2026-03-01&to=2026-03-31", mt);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.activities.total, 6, "activities");
    assertEqual(r.body.assignments.recipients, 5, "recipients");
    assertEqual(r.body.range.from, "2026-03-01");
  });
  await test("A groupId in the query is ignored -- G's Master Trainer can't read Group H", async () => {
    const r = await request("GET", `/master-trainer/analytics?from=2026-03-01&to=2026-03-31&groupId=${fx.h}`, mt);
    assertEqual(r.body.activities.total, 6, "still G");
    const rh = await request("GET", "/master-trainer/analytics?from=2026-03-01&to=2026-03-31", tokenFor(fx.mth, "supervisor"));
    assertEqual(rh.body.activities.total, 2, "H's own");
    // G's ToT logged S4 for H's trainee h1, so H lists him -- as an outsider,
    // credited with that one H activity only, nothing of G's. G's Master
    // Trainer delivered nothing to H and isn't listed.
    const totInH = rh.body.trainers.find((t) => t.key === `s:${fx.tot}`);
    assert(totInH && totInH.inGroup === false && totInH.activitiesDelivered === 1 && totInH.assignmentRecipients === 0, "G's ToT in H: outsider, 1 H activity");
    assert(!rh.body.trainers.some((t) => t.key === `s:${fx.mt}`), "G's Master Trainer not in H");
  });
  await test("A ToT -> 403; no token -> 401", async () => {
    assertEqual((await request("GET", "/master-trainer/analytics", tokenFor(fx.tot, "supervisor"))).status, 403, "ToT");
    assertEqual((await request("GET", "/master-trainer/analytics")).status, 401, "anonymous");
  });
  await test("Bad dates -> 400 with a plain message (no SQL or stack)", async () => {
    const r = await request("GET", "/master-trainer/analytics?from=2026-03-31&to=2026-03-01", mt);
    assertEqual(r.status, 400, r.raw);
    assertEqual(r.body.error, "The start date must be on or before the end date.");
    const r2 = await request("GET", `/master-trainer/analytics?from=${encodeURIComponent("2026-03-01' OR '1'='1")}&to=2026-03-31`, mt);
    assertEqual(r2.status, 400, r2.raw);
    assert(!/select|sql|stack|at /i.test(r2.raw), "nothing internal");
  });
  await test("Default (no period) = this Friday-to-Thursday week", async () => {
    const r = await request("GET", "/master-trainer/analytics", mt);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.range.preset, "week");
    assertEqual(r.body.range.days, 7);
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
