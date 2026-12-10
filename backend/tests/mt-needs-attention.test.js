// Master Trainer -> Insights -> Needs Attention, end to end against a
// fixture whose expected alerts are worked out by hand below. Dates are
// relative to the database's own today (d(-10) = ten days ago), so this
// stays valid on any day. Issues are resolved through the real API and the
// alert must disappear on the next load.
//
// Group A: Master Trainer MTA; trainees a1..a6; ToTs ta1..ta10.
// Group B: Master Trainer MTB, ToT tb, trainee b1.
//
// Overdue assignments (due before today, not completed, nothing handed in):
//   a1: due d(-40) stored 'overdue' + due d(-10) pending -> 1 alert, 2 overdue,
//       oldest d(-40). Not overdue: due d(-5) with a submission, due today,
//       no due date (created 100 days ago), due d(-1) completed.
//   a2, a3 (a3 withdrawn): one batch to both, due d(-3) -> 1 alert each.
//   a4: due d(-9) status 'submitted' -> none.
//   3 alerts; 4 overdue recipients in all (= Analytics all-time "overdue").
// Low attendance (last 30 days, recorded rows only, < 70%):
//   a1: present, absent, absent, excused + a completed one with no record
//       + 2 still scheduled (s1, O1) -> 1 of 4 = 25%, 3 not recorded.
//   a2: present, partial, absent -> 2 of 3 = 66.7%.
//   a3: present + an absence on a cancelled activity (ignored) -> 100%.
//       Also 3 absences 40 days ago (outside the window).
//   a4: two-day Group session, absent both days -> 0 of 2 = 0%.
//   a5: present both days of that Group session -> none.
//   a6: 7 present + 3 absent = 70% exactly -> not below -> none.
// Trainer inactivity (> 14 days since last real activity, active accounts):
//   ta1  delivered yesterday                       -> none
//   ta2  joined d(-30), nothing logged             -> 30 days, "joined"
//   ta3  last completed d(-50)                     -> 50 days
//   ta4  only a co-trainer on a Group day d(-60)   -> 60 days (credited)
//   ta5  account suspended, nothing logged         -> none
//   ta6  joined d(-5)                              -> none (just joined)
//   ta7  joined d(-100), training started d(-3)    -> none
//   ta8  completed d(-20), cancelled d(-2), scheduled d(+7) -> 20 days
//   ta9  joined d(-40), logged d(-3) but a Guest delivered it -> 40 days
//   ta10 joined d(-40), provider of ta1's session d(-4) -> none
//   MTA (Master Trainer) -> never a "Trainer inactivity" alert
// Unmarked activities (date passed, still scheduled), one per activity:
//   s1  single for a1 d(-8)                 -> 1 alert
//   O1  Group day d(-6) for a1 a2 a3        -> 1 alert, 3 trainees
//   O2  Group day d(-7): a4 scheduled, a5 completed -> completed, none
//   today / future scheduled, past cancelled -> none
//   sB  logged by ta1 (Group A) for b1 (Group B) d(-9) -> Group B's alert
// Group A total: 3 overdue + 3 low attendance + 5 inactive + 2 unmarked = 13
// Group B: tb delivered yesterday; its only alert is sB.
//
// Run: node tests/mt-needs-attention.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const mtNeedsAttention = require(path.join(__dirname, "..", "src", "utils", "mtNeedsAttention"));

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
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg || "not equal"}: expected ${e}, got ${a}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function request(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      BASE + "/api" + urlPath,
      { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch {}
          resolve({ status: res.statusCode, body: json, raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

const P = "ZZNA";
const CODES = `SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`;
async function cleanup() {
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE user_id IN (${CODES})`).catch(() => {});
  await pool.query(`DELETE FROM assignment_submissions WHERE student_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignments WHERE student_id IN (${CODES}) OR supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_batches WHERE created_by IN (${CODES})`);
  await pool.query(`DELETE FROM attendance WHERE student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervision_hours WHERE student_id IN (${CODES})`).catch(() => {});
  await pool.query(`DELETE FROM training_hours WHERE student_id IN (${CODES})`).catch(() => {});
  await pool.query(`DELETE FROM sessions WHERE student_id IN (${CODES}) OR supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM guest_trainers WHERE full_name LIKE '${P}%'`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

let TODAY;
const dayNum = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
const d = (n) => new Date((dayNum(TODAY) + n) * 86400000).toISOString().slice(0, 10);

async function cred(code, role, status = "active") {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, ?)", [code, role, status])).insertId;
}
async function sup(code, type, groupId, primaryId = null, { status = "active", joined = -200, start = null } = {}) {
  const id = await cred(P + code, "supervisor", status);
  await pool.query(
    "INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id, created_at, training_start_date) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, `${P} ${code}`, type, primaryId, groupId, `${d(joined)} 09:00:00`, start == null ? d(joined) : d(start)]
  );
  return id;
}
async function trainee(code, groupId, supIds, lifecycle = "active") {
  const id = await cred(P + code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id, lifecycle_status) VALUES (?, ?, ?, ?)", [id, `${P} ${code}`, groupId, lifecycle]);
  for (const s of supIds) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [s, id]);
  return id;
}
async function session(studentId, supervisorId, day, status, { occasionId = null, title = null, providedBy = null, guest = null } = {}) {
  return (
    await pool.query(
      `INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, provided_by_guest_trainer_id, session_type, title, session_date, duration_minutes, status, occasion_id)
       VALUES (?, ?, ?, ?, 'training', ?, ?, 60, ?, ?)`,
      [studentId, supervisorId, providedBy, guest, title, d(day), status, occasionId]
    )
  ).insertId;
}
async function attend(sessionId, studentId, supervisorId, day, status) {
  await pool.query(
    "INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [studentId, supervisorId, sessionId, d(day), status, status === "partial" ? 30 : null, supervisorId]
  );
}
async function attended(studentId, supervisorId, day, status, sessionStatus = "completed") {
  const sid = await session(studentId, supervisorId, day, sessionStatus);
  await attend(sid, studentId, supervisorId, day, status);
  return sid;
}
async function occasion(supervisorId, day, title) {
  return (
    await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, 'training', ?, ?, 60)", [supervisorId, title, d(day)])
  ).insertId;
}
async function assignment(studentId, supervisorId, title, dueDay, status = "pending", { batchId = null, createdDay = -1 } = {}) {
  return (
    await pool.query(
      "INSERT INTO assignments (student_id, supervisor_id, batch_id, title, due_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [studentId, supervisorId, batchId, title, dueDay == null ? null : d(dueDay), status, `${d(createdDay)} 10:00:00`]
    )
  ).insertId;
}

const fx = {};
async function seed() {
  fx.A = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group A')`)).insertId;
  fx.B = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group B')`)).insertId;
  fx.mta = await sup("MTA", "primary", fx.A);
  fx.mtb = await sup("MTB", "primary", fx.B);
  const t = (code, opts) => sup(code, "in_training", fx.A, fx.mta, opts);
  fx.ta1 = await t("TA1");
  fx.ta2 = await t("TA2", { joined: -30 });
  fx.ta3 = await t("TA3");
  fx.ta4 = await t("TA4");
  fx.ta5 = await t("TA5", { status: "suspended" });
  fx.ta6 = await t("TA6", { joined: -5 });
  fx.ta7 = await t("TA7", { joined: -100, start: -3 });
  fx.ta8 = await t("TA8");
  fx.ta9 = await t("TA9", { joined: -40 });
  fx.ta10 = await t("TA10", { joined: -40 });
  fx.tb = await sup("TB", "in_training", fx.B, fx.mtb);
  const crew = [fx.mta, fx.ta1, fx.ta3, fx.ta8, fx.ta9, fx.ta10];
  fx.a1 = await trainee("A1", fx.A, crew);
  fx.a2 = await trainee("A2", fx.A, crew);
  fx.a3 = await trainee("A3", fx.A, crew, "withdrawn");
  fx.a4 = await trainee("A4", fx.A, crew);
  fx.a5 = await trainee("A5", fx.A, crew);
  fx.a6 = await trainee("A6", fx.A, crew);
  fx.b1 = await trainee("B1", fx.B, [fx.mtb, fx.tb, fx.ta1]);

  // Assignments
  fx.asgA1old = await assignment(fx.a1, fx.ta1, "Reflective essay", -40, "overdue");
  fx.asgA1 = await assignment(fx.a1, fx.ta1, "Case notes", -10);
  const handed = await assignment(fx.a1, fx.ta1, "Handed in", -5);
  await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zz.pdf', 'zz.pdf')", [handed, fx.a1]);
  await assignment(fx.a1, fx.ta1, "Due today", 0);
  await assignment(fx.a1, fx.ta1, "No due date", null, "pending", { createdDay: -100 });
  await assignment(fx.a1, fx.ta1, "Done", -1, "completed");
  const batch = (await pool.query("INSERT INTO assignment_batches (created_by, title, due_date, recipient_kind) VALUES (?, 'Group reading', ?, 'trainees')", [fx.ta1, d(-3)])).insertId;
  fx.asgA2 = await assignment(fx.a2, fx.ta1, "Group reading", -3, "pending", { batchId: batch });
  fx.asgA3 = await assignment(fx.a3, fx.ta1, "Group reading", -3, "pending", { batchId: batch });
  await assignment(fx.a4, fx.ta1, "Submitted late", -9, "submitted");

  // Attendance
  await attended(fx.a1, fx.ta1, -2, "present");
  await attended(fx.a1, fx.ta1, -3, "absent");
  await attended(fx.a1, fx.ta1, -4, "absent");
  await attended(fx.a1, fx.ta1, -5, "excused");
  await session(fx.a1, fx.ta1, -11, "completed"); // no attendance record
  await attended(fx.a2, fx.ta1, -2, "present");
  await attended(fx.a2, fx.ta1, -3, "partial");
  fx.a2Absent = await attended(fx.a2, fx.ta1, -4, "absent");
  await attended(fx.a3, fx.ta1, -2, "present");
  await attended(fx.a3, fx.ta1, -3, "absent", "cancelled");
  for (const n of [-40, -41, -42]) await attended(fx.a3, fx.ta1, n, "absent");
  for (let i = 0; i < 10; i++) await attended(fx.a6, fx.ta1, -(i + 2), i < 7 ? "present" : "absent");
  // Two-day Group session (one occasion per day)
  for (const day of [-12, -13]) {
    const o = await occasion(fx.ta1, day, "Two-day workshop");
    await attend(await session(fx.a4, fx.ta1, day, "completed", { occasionId: o }), fx.a4, fx.ta1, day, "absent");
    await attend(await session(fx.a5, fx.ta1, day, "completed", { occasionId: o }), fx.a5, fx.ta1, day, "present");
  }

  // Trainers
  await session(fx.a5, fx.ta1, -1, "completed");
  await session(fx.b1, fx.tb, -1, "completed");
  await session(fx.a5, fx.ta3, -50, "completed");
  const o60 = await occasion(fx.ta1, -60, "Old workshop");
  await session(fx.a5, fx.ta1, -60, "completed", { occasionId: o60 });
  await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes) VALUES (?, ?, 60)", [o60, fx.ta4]);
  await session(fx.a5, fx.ta8, -20, "completed");
  await session(fx.a5, fx.ta8, -2, "cancelled");
  await session(fx.a5, fx.ta8, 7, "scheduled");
  const guest = (await pool.query(`INSERT INTO guest_trainers (full_name, name_key) VALUES ('${P} Guest', 'zzna guest')`)).insertId;
  await session(fx.a5, fx.ta9, -3, "completed", { guest });
  await session(fx.a5, fx.ta1, -4, "completed", { providedBy: fx.ta10 });

  // Unmarked
  fx.s1 = await session(fx.a1, fx.ta1, -8, "scheduled", { title: "Supervision check-in" });
  fx.o1 = await occasion(fx.ta1, -6, "Group practice");
  for (const s of [fx.a1, fx.a2, fx.a3]) await session(s, fx.ta1, -6, "scheduled", { occasionId: fx.o1 });
  const o2 = await occasion(fx.ta1, -7, "Half marked");
  await session(fx.a4, fx.ta1, -7, "scheduled", { occasionId: o2 });
  await session(fx.a5, fx.ta1, -7, "completed", { occasionId: o2 });
  await session(fx.a2, fx.ta1, 0, "scheduled");
  await session(fx.a2, fx.ta1, 3, "scheduled");
  await session(fx.a2, fx.ta1, -15, "cancelled");
  fx.sB = await session(fx.b1, fx.ta1, -9, "scheduled", { title: "Cross-group" });
}

async function main() {
  await cleanup();
  TODAY = String((await pool.query("SELECT CURDATE() AS t")).rows[0].t).slice(0, 10);
  await seed();
  const MTA = tokenFor(fx.mta, "supervisor"), MTB = tokenFor(fx.mtb, "supervisor");
  const TA1 = tokenFor(fx.ta1, "supervisor"), TA3 = tokenFor(fx.ta3, "supervisor");
  const get = async (tok = MTA, qs = "") => request("GET", `/master-trainer/needs-attention${qs}`, tok);
  const all = async (tok = MTA) => (await get(tok, "?pageSize=100")).body;
  const by = (data, rule) => data.items.filter((i) => i.ruleId === rule);
  const find = (data, rule, id) => data.items.find((i) => i.ruleId === rule && i.entityId === id);

  console.log("Group A, as seeded");
  const v = await all();
  await test("13 alerts: 3 overdue, 3 low attendance, 5 inactive Trainers, 2 unmarked; 3 high, 10 medium", async () => {
    assertEqual(v.allTotal, 13, "allTotal");
    assertEqual(v.total, 13, "total");
    assertEqual(v.byCategory, { overdue_assignment: 3, low_attendance: 3, tot_inactive: 5, unmarked_session: 2 }, "byCategory");
    assertEqual(v.counts, { high: 3, medium: 10, low: 0 }, "severity counts");
    assertEqual(v.today, TODAY, "today is the database's date");
  });
  await test("Overdue: a1 has 2 (oldest d-40, 'Reflective essay'); a2 and withdrawn a3 one each from the same batch; a4 none", async () => {
    const a1 = find(v, "overdue_assignment", fx.a1);
    assert(a1, "a1 alert");
    assertEqual([a1.count, a1.facts.oldestDue, a1.facts.oldestTitle, a1.facts.daysOverdue, a1.severity], [2, d(-40), "Reflective essay", 40, "high"], "a1");
    assertEqual(find(v, "overdue_assignment", fx.a2).count, 1, "a2");
    const a3 = find(v, "overdue_assignment", fx.a3);
    assertEqual([a3.count, a3.lifecycleStatus], [1, "withdrawn"], "a3 is labelled withdrawn");
    assert(!find(v, "overdue_assignment", fx.a4), "status 'submitted' is never overdue");
  });
  await test("Overdue count = Analytics' all-time overdue assignments", async () => {
    const an = (await request("GET", "/master-trainer/analytics?preset=all", MTA)).body;
    assertEqual(by(v, "overdue_assignment").reduce((n, i) => n + i.count, 0), an.assignments.overdue, "sum vs Analytics");
    assertEqual(an.assignments.overdue, 4, "Analytics");
  });
  await test("Low attendance: a1 25% (1 of 4, 3 not recorded), a2 66.7%, a4 0% (two-day session); a3, a5, a6 (exactly 70%) none", async () => {
    const a1 = find(v, "low_attendance", fx.a1);
    assertEqual([a1.facts.ratePct, a1.facts.attended, a1.facts.recorded, a1.facts.absent, a1.facts.excused, a1.facts.notRecorded], [25, 1, 4, 2, 1, 3], "a1");
    assertEqual(find(v, "low_attendance", fx.a2).facts.ratePct, 66.7, "a2");
    assertEqual([find(v, "low_attendance", fx.a4).facts.ratePct, find(v, "low_attendance", fx.a4).facts.recorded], [0, 2], "a4 one record per day");
    for (const s of [fx.a3, fx.a5, fx.a6]) assert(!find(v, "low_attendance", s), `no alert for ${s}`);
    assertEqual([find(v, "low_attendance", fx.a1).facts.from, find(v, "low_attendance", fx.a1).facts.to], [d(-30), TODAY], "window");
  });
  await test("Inactive Trainers: ta2 30 (never), ta3 50, ta4 60 (co-trainer), ta8 20 (next scheduled d+7), ta9 40 (Guest delivered)", async () => {
    const got = by(v, "tot_inactive").map((i) => [i.entityName, i.daysElapsed, i.facts.lastActivity]);
    assertEqual(got, [
      [`${P} TA4`, 60, d(-60)],
      [`${P} TA3`, 50, d(-50)],
      [`${P} TA9`, 40, null],
      [`${P} TA2`, 30, null],
      [`${P} TA8`, 20, d(-20)],
    ], "ordered most days first");
    assertEqual(find(v, "tot_inactive", fx.ta8).facts.nextScheduled, d(7), "next scheduled shown");
    assert(/joined/.test(find(v, "tot_inactive", fx.ta2).detail), "ta2 detail explains it counts from joining");
  });
  await test("Not flagged: ta1 (yesterday), ta5 (suspended), ta6 (joined 5 days ago), ta7 (training started 3 days ago), ta10 (provider), the Master Trainer", async () => {
    for (const id of [fx.ta1, fx.ta5, fx.ta6, fx.ta7, fx.ta10, fx.mta]) assert(!find(v, "tot_inactive", id), `trainer ${id}`);
  });
  await test("Unmarked: s1 (single, d-8) and O1 (Group day d-6) once with 3 trainees; O2, today, future, cancelled and Group B's sB not", async () => {
    const u = by(v, "unmarked_session");
    assertEqual(u.map((i) => [i.entityType, i.entityId, i.count, i.facts.date]), [
      ["session", fx.s1, 1, d(-8)],
      ["group_session", fx.o1, 3, d(-6)],
    ], "unmarked");
    assertEqual(u[0].facts.trainer, `${P} TA1`, "trainer named");
  });
  await test("Unmarked count = Analytics' all-time 'Not marked'", async () => {
    const an = (await request("GET", "/master-trainer/analytics?preset=all", MTA)).body;
    assertEqual(an.activities.notMarked, 2, "Analytics");
  });
  await test("No duplicates: every key unique; stable across reloads", async () => {
    const keys = v.items.map((i) => i.key);
    assertEqual(new Set(keys).size, keys.length, "unique");
    const again = await all();
    assertEqual(again.items.map((i) => i.key), keys, "same on reload");
  });
  await test("Sorted: high first, then rule order", async () => {
    const order = v.items.map((i) => i.ruleId);
    const firstMedium = v.items.findIndex((i) => i.severity === "medium");
    assert(v.items.slice(0, firstMedium).every((i) => i.severity === "high"), "high first");
    assertEqual([...new Set(order)], ["overdue_assignment", "low_attendance", "tot_inactive", "unmarked_session"], "rule order");
  });

  console.log("\nPaging, filters, validation");
  await test("Pages of 4 add up to the full list, no overlap", async () => {
    const keys = [];
    for (let p = 1; p <= 4; p++) {
      const r = (await get(MTA, `?pageSize=4&page=${p}`)).body;
      assertEqual([r.page, r.pages, r.total], [p, 4, 13], `page ${p}`);
      keys.push(...r.items.map((i) => i.key));
    }
    assertEqual(keys, v.items.map((i) => i.key), "concatenated pages");
  });
  await test("Category, severity and search filters; counts stay over everything", async () => {
    const c = (await get(MTA, "?category=tot_inactive")).body;
    assertEqual([c.total, c.allTotal, c.byCategory.tot_inactive], [5, 13, 5], "category");
    assert(c.items.every((i) => i.ruleId === "tot_inactive"), "only that category");
    const h = (await get(MTA, "?severity=high")).body;
    assertEqual([h.total, h.items.every((i) => i.severity === "high")], [3, true], "severity");
    const s = (await get(MTA, `?search=${encodeURIComponent(P + "A1")}`)).body;
    assertEqual(s.items.map((i) => i.ruleId), ["overdue_assignment", "low_attendance", "unmarked_session"], "search by member code (a1 and its single unmarked session)");
  });
  await test("Invalid parameters -> 400 with a plain message", async () => {
    for (const qs of ["?category=x", "?severity=urgent", "?page=0", "?pageSize=101", "?page=abc", "?category=overdue_assignment&category=low_attendance", "?search=" + "x".repeat(101)]) {
      const r = await get(MTA, qs);
      assertEqual(r.status, 400, qs);
      assert(r.body && typeof r.body.error === "string" && !/sql|stack|at /i.test(r.body.error), `${qs} message`);
    }
  });

  console.log("\nPermissions and Group isolation");
  await test("Group B's Master Trainer sees only Group B: the cross-group unmarked activity (sB)", async () => {
    const b = await all(MTB);
    assertEqual(b.items.map((i) => [i.ruleId, i.entityId]), [["unmarked_session", fx.sB]], "Group B");
  });
  await test("A groupId in the query can't point at another Group", async () => {
    const b = (await get(MTB, `?groupId=${fx.A}&group_id=${fx.A}&pageSize=100`)).body;
    assertEqual(b.allTotal, 1, "still Group B");
  });
  await test("A Trainer (ToT), a trainee and no token are refused", async () => {
    assertEqual((await get(TA1)).status, 403, "ToT");
    assertEqual((await get(tokenFor(fx.a1, "trainee"))).status, 403, "trainee");
    assertEqual((await get(null)).status, 401, "no token");
  });

  console.log("\nWeekly Report uses the same alerts");
  await test("Recommendations = the same 13 alerts; trainee buckets and Trainer outstanding items agree", async () => {
    const w = (await request("GET", "/master-trainer/reports/weekly", MTA)).body;
    assertEqual(w.recommendations.length, 13, "recommendations");
    const a1 = w.traineeProgress.find((t) => t.id === fx.a1);
    assertEqual(a1.bucket, "needs_attention", "a1 bucket");
    assert(/2 training activities were never marked/.test(a1.reason), `a1 reason: ${a1.reason}`);
    const a5 = w.traineeProgress.find((t) => t.id === fx.a5);
    assert(a5.bucket !== "needs_attention", "a5 has no alert");
    const ta3 = w.totPerformance.find((t) => t.id === fx.ta3);
    assertEqual(ta3.outstandingItems.length, 1, "ta3 outstanding");
  });

  console.log("\nResolving through the real API");
  await test("TA1 records a1's attendance for s1 -> s1 is no longer unmarked, a1's attendance becomes 2 of 5 (40%)", async () => {
    const r = await request("PUT", `/supervisor/records/training_session/${fx.s1}`, TA1, { attendanceStatus: "present" });
    assertEqual(r.status, 200, r.raw);
    const x = await all();
    assert(!find(x, "unmarked_session", fx.s1), "s1 gone");
    assertEqual([find(x, "low_attendance", fx.a1).facts.ratePct, find(x, "low_attendance", fx.a1).facts.recorded], [40, 5], "a1 recalculated");
  });
  await test("Correcting a2's absence to present -> 3 of 3, the low-attendance alert disappears", async () => {
    const r = await request("PUT", `/supervisor/records/training_session/${fx.a2Absent}`, TA1, { attendanceStatus: "present" });
    assertEqual(r.status, 200, r.raw);
    assert(!find(await all(), "low_attendance", fx.a2), "a2 gone");
  });
  await test("Completing a1's oldest assignment -> a1 has 1 overdue, oldest now d-10", async () => {
    const r = await request("PUT", `/supervisor/records/assignment/${fx.asgA1old}`, TA1, { status: "completed" });
    assertEqual(r.status, 200, r.raw);
    const a1 = find(await all(), "overdue_assignment", fx.a1);
    assertEqual([a1.count, a1.facts.oldestDue], [1, d(-10)], "a1");
  });
  await test("a3 hands in the batch assignment -> a3's overdue alert disappears, a2's stays", async () => {
    await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zz2.pdf', 'zz2.pdf')", [fx.asgA3, fx.a3]);
    const x = await all();
    assert(!find(x, "overdue_assignment", fx.a3), "a3 gone");
    assert(find(x, "overdue_assignment", fx.a2), "a2 stays");
  });
  await test("TA3 logs a session today through the API -> TA3 is no longer inactive", async () => {
    const r = await request("POST", `/supervisor/students/${fx.a5}/records`, TA3, { recordType: "training_session", date: TODAY, durationMinutes: 60, attendanceStatus: "present" });
    assert(r.status === 200 || r.status === 201, `${r.status} ${r.raw}`);
    assert(!find(await all(), "tot_inactive", fx.ta3), "ta3 gone");
  });
  await test("Suspending TA2 -> no alert; reactivating -> back", async () => {
    await pool.query("UPDATE user_credentials SET status = 'suspended' WHERE id = ?", [fx.ta2]);
    assert(!find(await all(), "tot_inactive", fx.ta2), "suspended");
    await pool.query("UPDATE user_credentials SET status = 'active' WHERE id = ?", [fx.ta2]);
    assert(find(await all(), "tot_inactive", fx.ta2), "active again");
  });
  await test("After the fixes: 9 alerts left (2 overdue, 2 low attendance, 4 inactive, 1 unmarked), counts match the list", async () => {
    const x = await all();
    assertEqual(x.byCategory, { overdue_assignment: 2, low_attendance: 2, tot_inactive: 4, unmarked_session: 1 }, "byCategory");
    assertEqual(x.allTotal, x.items.length, "count = list");
  });

  console.log("\nNo alerts, no Group, failures");
  await test("A Group with nothing to flag -> 0 items, a successful response (not an error)", async () => {
    await pool.query("UPDATE sessions SET status = 'completed' WHERE id = ?", [fx.sB]);
    const r = await get(MTB);
    assertEqual([r.status, r.body.allTotal, r.body.items.length, r.body.noGroup], [200, 0, 0, undefined], "empty");
  });
  await test("A Master Trainer without a Group -> noGroup, not an error", async () => {
    await pool.query("UPDATE supervisors SET group_id = NULL WHERE id = ?", [fx.mtb]);
    const r = await get(MTB);
    assertEqual([r.status, r.body.noGroup, r.body.items.length], [200, true, 0], "noGroup");
    await pool.query("UPDATE supervisors SET group_id = ? WHERE id = ?", [fx.B, fx.mtb]);
  });
  await test("A database failure is an error, never an empty list", async () => {
    const broken = { query: async () => { throw new Error("connection lost"); } };
    let threw = false;
    try { await mtNeedsAttention.computeNeedsAttention(broken, { groupId: fx.A, today: TODAY }); } catch { threw = true; }
    assert(threw, "rejects");
  });
}

main()
  .catch((err) => {
    console.error(err);
    results.push({ name: "setup", ok: false });
  })
  .finally(async () => {
    try { await cleanup(); } catch (e) { console.error("cleanup failed", e.message); }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed}/${results.length} passed`);
    process.exit(passed === results.length ? 0 : 1);
  });
