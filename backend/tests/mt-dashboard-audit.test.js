// Master Trainer DASHBOARD audit: every card and list on the Dashboard
// section, against numbers worked out by hand from the records below, plus
// the Admin statements as an independent second source.
//
// The rules applied are the app's own, already approved ones (see
// utils/mtAnalytics.js and utils/personHours.js headers):
//   - a record belongs to the Group of the TRAINEE it is for -- never to the
//     Group its trainer happens to be in today;
//   - a Group Session day counts as ONE activity, whatever its trainee count;
//   - each trainer of a multi-trainer day is credited their own minutes.
//
// Group P: Master Trainers MT1 (main account) and MT2 (co-Master Trainer);
//          ToTs T1 (active), T2 (suspended), T3 (moved here from Group R);
//          trainees p1, p2 (active), p3 (withdrawn).
// Group Q: ToT TQ, trainee q1; MT1 also leads Q (linked account MT1Q).
// Group R: trainee r1 (T3 trained r1 while in R, then was moved to P).
//
//  #  record (all 2026-03, past)                        credit (h)          activity
//  R1 Group day training 240, by MT1; trainers MT1 240,   MT1 4.00, T1 2.00   1 completed
//     T1 120; p1 present, p2 present, p3 absent
//  R2 standalone training 90 by T1, p1 present           T1 1.50             1 completed
//  R3 standalone supervision 60, logged by MT1, PROVIDED  T1 0.75 (supervision) 1 completed
//     by T1, p2 partial 45
//  R4 standalone training 60 by T1, CANCELLED (p1 "present")  0              1 cancelled
//  R5 Group day training 75 by MT2, p1 present            MT2 1.25            1 completed
//  R6 Group day training 15 by MT2, p1 present            MT2 0.25            1 completed
//  R7 legacy training_hours row by T1 for p1             2.00 (legacy)
//  R8 hour adjustment +0.50 supervision by MT1 for p2     0.50 (adjustment)
//  R9 standalone training, TOMORROW, by T1 for p1, scheduled          1 upcoming
//  R10 Group day training, TOMORROW, by MT1, p1 + p2, scheduled        1 upcoming (shown ONCE)
//  R11 standalone training, TOMORROW, by T1 for p2, CANCELLED          1 cancelled (never "upcoming")
//  Q1 standalone training 30 for q1, logged by TQ, provided by T1 -> T1 0.50 in Group Q (not P)
//  Q2 standalone training 120 by TQ for q1 present        TQ 2.00 (Q)
//  Q3 standalone training 45 by MT1Q for q1 present       MT1 0.75 (Q)
//  X1 standalone training 60 by T3 for r1 (while in R)    T3 1.00 in Group R (not P)
//  T  ToT session 90 by MT1 for T1, present               ToT training 1.50 (separate category)
//
// Expected, Group P:
//   Training Hours by Provider: MT1 4.00, MT2 1.50, T1 4.25, T2 0, T3 0 -> 9.75
//   "Training + supervision hours" = delivered 9.75 + legacy 2.00 + adjustment 0.50 = 12.25
//   activities: completed 5 (R1 R2 R3 R5 R6), cancelled 2 (R4 R11), upcoming 2 (R9 R10) -> logged 9
//   attendance: recorded 7 rows (R1 x3, R2, R3, R5, R6), attended 6 -> 85.7%
//   Trainers in Training 3 (T1 T2 T3 -- every ToT of the Group); Trainees 3
// Expected, MT1's own hours: P = 4.00 training + 0.50 supervision + 1.50 ToT training = 6.00;
//   Q = 0.75 -> total 6.75.
//
// Run: node tests/mt-dashboard-audit.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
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
          resolve({ status: res.statusCode, body: json, raw, headers: res.headers });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const get = (p, t) => request("GET", p, t);
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZMD%'";
async function cleanup() {
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE owner_id IN (${CODES}) OR account_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})
                      OR occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_attendance WHERE tot_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_sessions WHERE tot_id IN (${CODES}) OR master_trainer_id IN (${CODES})`);
  await pool.query(`DELETE FROM training_hours WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM trainee_hour_adjustments WHERE added_by IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type = 'user_credentials' AND entity_id IN (${CODES}))`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZMD%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZMD%'");
}
async function cred(code, role, status = "active") {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, ?, FALSE)", [code, role, status])).insertId;
}
async function sup(code, name, type, groupId, status = "active", primary = null) {
  const id = await cred(code, "supervisor", status);
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, ?, ?, ?)", [id, name, type, primary, groupId]);
  return id;
}
async function trainee(code, groupId, lifecycle = "active") {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id, lifecycle_status) VALUES (?, ?, ?, ?)", [id, `ZZMD ${code}`, groupId, lifecycle]);
  return id;
}
async function session({ by, student, type = "training", minutes, date = "2026-03-10", status = "completed", att = "present", partial = null, occasion = null, providedBy = null, title = "ZZMD" }) {
  const id = (
    await pool.query(
      "INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [student, by, providedBy, type, title, date, minutes, status, occasion]
    )
  ).insertId;
  if (att) {
    await pool.query(
      "INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, student, by, date, att, partial, by]
    );
  }
  return id;
}
async function groupDay({ by, type = "training", minutes, date = "2026-03-12", trainees, contributions = null, status = "completed", title = "ZZMD day" }) {
  const occ = (
    await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, ?, ?, ?, ?)", [by, type, title, date, minutes])
  ).insertId;
  for (const t of trainees) await session({ by, student: t.student, type, minutes, date, att: t.att, occasion: occ, status, title });
  for (const c of contributions || []) await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes) VALUES (?, ?, ?)", [occ, c.supervisor, c.minutes]);
  return occ;
}

async function setup() {
  await cleanup();
  const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
  fx.admin = adminRows[0].id;
  const { rows: t } = await pool.query("SELECT CURDATE() AS d");
  fx.today = String(t[0].d).slice(0, 10);
  fx.tomorrow = shiftDate(fx.today, 1);
  for (const g of ["P", "Q", "R"]) fx[`g${g}`] = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('ZZMD Group ${g}')`)).insertId;

  fx.mt1 = await sup("ZZMDMT1", "ZZMD MT One", "primary", fx.gP);
  fx.mt2 = await sup("ZZMDMT2", "ZZMD MT Two", "primary", fx.gP);
  fx.mtq = await sup("ZZMDMTQX", "ZZMD Other MT", "primary", fx.gQ); // a different person leading Q
  fx.t1 = await sup("ZZMDT1", "ZZMD ToT One", "in_training", fx.gP, "active", fx.mt1);
  fx.t2 = await sup("ZZMDT2", "ZZMD ToT Two", "in_training", fx.gP, "suspended", fx.mt1);
  fx.t3 = await sup("ZZMDT3", "ZZMD ToT Three", "in_training", fx.gR, "active", fx.mt1);
  fx.tq = await sup("ZZMDTQ", "ZZMD ToT Q", "in_training", fx.gQ, "active", fx.mtq);
  fx.p1 = await trainee("ZZMDP1", fx.gP);
  fx.p2 = await trainee("ZZMDP2", fx.gP);
  fx.p3 = await trainee("ZZMDP3", fx.gP, "withdrawn");
  fx.q1 = await trainee("ZZMDQ1", fx.gQ);
  fx.r1 = await trainee("ZZMDR1", fx.gR);

  // X1: T3 trains r1 while in Group R, then is moved to Group P.
  await session({ by: fx.t3, student: fx.r1, minutes: 60, date: "2026-03-02" });
  await pool.query("UPDATE supervisors SET group_id = ? WHERE id = ?", [fx.gP, fx.t3]);

  // Group P
  await groupDay({ by: fx.mt1, minutes: 240, date: "2026-03-12",
    trainees: [{ student: fx.p1, att: "present" }, { student: fx.p2, att: "present" }, { student: fx.p3, att: "absent" }],
    contributions: [{ supervisor: fx.mt1, minutes: 240 }, { supervisor: fx.t1, minutes: 120 }] }); // R1
  await session({ by: fx.t1, student: fx.p1, minutes: 90, date: "2026-03-13" }); // R2
  await session({ by: fx.mt1, providedBy: fx.t1, student: fx.p2, type: "supervision", minutes: 60, date: "2026-03-14", att: "partial", partial: 45 }); // R3
  await session({ by: fx.t1, student: fx.p1, minutes: 60, date: "2026-03-15", status: "cancelled" }); // R4
  await groupDay({ by: fx.mt2, minutes: 75, date: "2026-03-16", trainees: [{ student: fx.p1, att: "present" }] }); // R5
  await groupDay({ by: fx.mt2, minutes: 15, date: "2026-03-17", trainees: [{ student: fx.p1, att: "present" }] }); // R6
  await pool.query("INSERT INTO training_hours (student_id, supervisor_id, hours, hour_date) VALUES (?, ?, 2.00, '2026-03-18')", [fx.p1, fx.t1]); // R7
  await pool.query("INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, added_by, created_at) VALUES (?, 'supervision', 0.50, 'ZZMD', ?, '2026-03-19 10:00:00')", [fx.p2, fx.mt1]); // R8
  await session({ by: fx.t1, student: fx.p1, minutes: 60, date: fx.tomorrow, status: "scheduled", att: null, title: "ZZMD upcoming single" }); // R9
  fx.r10 = await groupDay({ by: fx.mt1, minutes: 120, date: fx.tomorrow, status: "scheduled", title: "ZZMD upcoming group day",
    trainees: [{ student: fx.p1, att: null }, { student: fx.p2, att: null }] }); // R10
  await session({ by: fx.t1, student: fx.p2, minutes: 60, date: fx.tomorrow, status: "cancelled", att: null, title: "ZZMD cancelled tomorrow" }); // R11

  // Group Q
  await session({ by: fx.tq, providedBy: fx.t1, student: fx.q1, minutes: 30, date: "2026-03-20" }); // Q1
  await session({ by: fx.tq, student: fx.q1, minutes: 120, date: "2026-03-21" }); // Q2

  // ToT training MT1 delivered to T1
  const ts = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status) VALUES (?, ?, 'ZZMD ToT', '2026-03-22', 90, 'completed')", [fx.t1, fx.mt1])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts, fx.t1, fx.mt1]);
}

async function main() {
  console.log("Setting up isolated ZZMD fixtures...\n");
  await setup();
  const admin = tokenFor(fx.admin, "admin");

  // MT1 also leads Group Q, through the real Admin endpoint (linked account).
  const add = await request("POST", `/admin/groups/${fx.gQ}/master-trainer`, admin, { masterTrainerId: fx.mt1 });
  if (add.status !== 201) throw new Error("could not add MT1 to Group Q: " + add.raw);
  fx.mt1q = add.body.accountId;
  await session({ by: fx.mt1q, student: fx.q1, minutes: 45, date: "2026-03-23" }); // Q3

  const P = tokenFor(fx.mt1, "supervisor");
  const P2 = tokenFor(fx.mt2, "supervisor");
  const Q = tokenFor(fx.mt1q, "supervisor");

  console.log("Header cards (Group P)");
  await test("Trainers in Training 3 (T1, suspended T2, T3) and Trainees in group 3", async () => {
    const r = await get("/master-trainer/me", P);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.groupLabel, "ZZMD Group P", "group");
    assertEqual(Number(r.body.totCount), 3, "ToTs");
    assertEqual(Number(r.body.traineeCount), 3, "trainees");
  });
  let dash;
  await test("'Training + supervision hours' = 12.25 (Group P's trainees: delivered 9.75 + legacy 2.00 + adjustment 0.50)", async () => {
    dash = (await get("/master-trainer/dashboard-summary", P)).body;
    assertEqual(r2(dash.trainingSupervisionHours), 12.25, "hours card");
  });
  await test("'Training activities logged' = 9 activities (a Group day once; T3's Group R session and Group Q not counted)", async () => {
    assertEqual(dash.activitiesLogged, 9, "logged");
    assertEqual(dash.sessionsCompleted + dash.sessionsUpcoming + dash.sessionsCancelled + dash.sessionsNotMarked, 9, "breakdown adds up");
  });

  console.log("\nTraining Hours by Provider (Group P)");
  let br;
  await test("MT1 4.00, MT2 1.50, T1 4.25, T2 0, T3 0 -> total 9.75", async () => {
    br = (await get("/supervisor/me/group-training-breakdown", P)).body;
    const h = (id) => r2((br.breakdown.find((x) => x.supervisorId === id) || {}).hours);
    assertEqual(h(fx.mt1), 4, "MT1 (240 min, not divided)");
    assertEqual(h(fx.mt2), 1.5, "MT2 75 + 15 min");
    assertEqual(h(fx.t1), 4.25, "T1 120 min of R1 + 90 + 45 (provided, not logged)");
    assertEqual(h(fx.t2), 0, "T2");
    assertEqual(h(fx.t3), 0, "T3's Group R hour stays in R");
    assertEqual(r2(br.totalHours), 9.75, "total");
    assertEqual(r2(br.breakdown.reduce((s, x) => s + x.hours, 0)), r2(br.totalHours), "rows add up to the total");
  });
  await test("Co-Master Trainer MT2 sees the identical Group P breakdown", async () => {
    const b2 = (await get("/supervisor/me/group-training-breakdown", P2)).body;
    assertEqual(JSON.stringify(b2), JSON.stringify(br), "same");
  });
  await test("Hours card = provider total (training + supervision types) + legacy 2.00 + adjustment 0.50", async () => {
    assertEqual(r2(dash.trainingSupervisionHours), r2(br.totalHours + 2 + 0.5), "reconciles");
  });

  console.log("\nAdmin statements (independent source) add up to the Group P card");
  await test("Sum over every Group P trainer of their Admin 'hours by group' line for P (training + supervision) = 12.25", async () => {
    let sum = 0;
    for (const id of [fx.mt1, fx.mt2, fx.t1, fx.t2, fx.t3]) {
      const s = (await get(`/admin/trainers/${id}/hours-by-group`, admin)).body;
      assertEqual(s.consistent, true, `statement ${id} reconciles`);
      const line = s.groups.find((g) => g.groupId === fx.gP);
      if (line) sum += (line.byType.training || 0) + (line.byType.supervision || 0);
    }
    assertEqual(r2(sum), 12.25, "admin sum");
    assertEqual(r2(sum), r2(dash.trainingSupervisionHours), "equals the Dashboard card");
  });

  console.log("\nMy Hours by Group (MT1, from either Group account)");
  await test("P: training 4.00, supervision 0.50, ToT training 1.50 = 6.00; Q: 0.75; total 6.75", async () => {
    for (const tok of [P, Q]) {
      const s = (await get("/master-trainer/my-hours-by-group", tok)).body;
      const p = s.groups.find((g) => g.groupId === fx.gP);
      const q = s.groups.find((g) => g.groupId === fx.gQ);
      assertEqual(p.byType.training, 4, "P training");
      assertEqual(p.byType.supervision, 0.5, "P supervision");
      assertEqual(p.totTrainingHours, 1.5, "P ToT training (separate category)");
      assertEqual(p.total, 6, "P total");
      assertEqual(q.total, 0.75, "Q total");
      assertEqual(s.totals.total, 6.75, "grand total");
      assertEqual(s.consistent, true, "reconciles");
      assertEqual(s.groups.some((g) => g.groupId === fx.gR), false, "Group R not hers");
    }
  });
  await test("Date range: 2026-03-12..2026-03-12 (one day) -> P = 4.00 (only R1)", async () => {
    const s = (await get("/master-trainer/my-hours-by-group?from=2026-03-12&to=2026-03-12", P)).body;
    assertEqual(s.groups.find((g) => g.groupId === fx.gP).total, 4, "P");
    assertEqual(s.groups.find((g) => g.groupId === fx.gQ).total, 0, "Q listed at 0 (she leads it)");
  });

  console.log("\nGroup Q is separate (MT1's Q account)");
  await test("Q breakdown: TQ 2.00, MT1Q 0.75, T1 0.50 as Other Trainer -> 3.25; none of P's hours", async () => {
    const b = (await get("/supervisor/me/group-training-breakdown", Q)).body;
    const h = (id) => r2((b.breakdown.find((x) => x.supervisorId === id) || {}).hours);
    assertEqual(h(fx.tq), 2, "TQ");
    assertEqual(h(fx.mt1q), 0.75, "MT1's Q account");
    assertEqual(h(fx.t1), 0.5, "T1 delivered 30 min to q1");
    assertEqual(r2(b.totalHours), 3.25, "Q total");
  });
  await test("Q hours card = 3.25; Q activities logged 3", async () => {
    const d = (await get("/master-trainer/dashboard-summary", Q)).body;
    assertEqual(r2(d.trainingSupervisionHours), 3.25, "Q hours");
    assertEqual(d.activitiesLogged, 3, "Q activities");
  });

  console.log("\nTraining performance (Group P)");
  await test("completed 5, upcoming 2, cancelled 2, not marked 0; attendance 6/7 = 85.7%", async () => {
    assertEqual(dash.sessionsCompleted, 5, "completed");
    assertEqual(dash.sessionsUpcoming, 2, "upcoming");
    assertEqual(dash.sessionsCancelled, 2, "cancelled");
    assertEqual(dash.sessionsNotMarked, 0, "not marked");
    assertEqual(dash.attendanceRatePct, 85.7, "attendance");
  });

  console.log("\nToday & upcoming (Group P)");
  await test("Tomorrow: the single session and the Group day ONCE (2 trainees); the cancelled one is not listed", async () => {
    const s = (await get("/master-trainer/schedule", P)).body;
    const mine = [...s.today, ...s.upcoming].filter((i) => /^ZZMD/.test(i.title || ""));
    const titles = mine.map((i) => i.title).sort();
    assertEqual(JSON.stringify(titles), JSON.stringify(["ZZMD upcoming group day", "ZZMD upcoming single"]), "items");
    const day = mine.find((i) => i.title === "ZZMD upcoming group day");
    assertEqual(day.traineeCount, 2, "trainee count on the Group day");
  });
  await test("Group Q's schedule has none of Group P's sessions", async () => {
    const s = (await get("/master-trainer/schedule", Q)).body;
    assertEqual([...s.today, ...s.upcoming].filter((i) => /^ZZMD/.test(i.title || "")).length, 0, "none");
  });

  console.log("\nSecurity");
  await test("Group cannot be chosen by the browser: ?groupId= of another Group is ignored", async () => {
    const a = (await get(`/master-trainer/dashboard-summary?groupId=${fx.gQ}`, P)).body;
    assertEqual(JSON.stringify(a), JSON.stringify(dash), "same as without the parameter");
    const b = (await get(`/supervisor/me/group-training-breakdown?groupId=${fx.gQ}`, P)).body;
    assertEqual(r2(b.totalHours), 9.75, "still Group P");
  });
  await test("Every Dashboard endpoint: no token 401; ToT 403; trainee 403; suspended account 403", async () => {
    const urls = ["/master-trainer/me", "/master-trainer/dashboard-summary", "/master-trainer/tots", "/master-trainer/schedule", "/master-trainer/activity", "/master-trainer/my-hours-by-group"];
    const susp = await sup("ZZMDMTS", "ZZMD Suspended MT", "primary", fx.gP, "suspended");
    for (const u of urls) {
      assertEqual((await get(u, null)).status, 401, `${u} no token`);
      assertEqual((await get(u, tokenFor(fx.t1, "supervisor"))).status, 403, `${u} ToT`);
      assertEqual((await get(u, tokenFor(fx.p1, "trainee"))).status, 403, `${u} trainee`);
      assertEqual((await get(u, tokenFor(susp, "supervisor"))).status, 403, `${u} suspended`);
      assertEqual((await get(u, "garbage.token.value")).status, 401, `${u} forged token`);
    }
    assertEqual((await get("/supervisor/me/group-training-breakdown", tokenFor(fx.p1, "trainee"))).status, 403, "breakdown: trainee");
  });
  await test("Switching into another person's Group account is refused (403)", async () => {
    assertEqual((await request("POST", "/auth/switch-group", P, { accountId: fx.mtq })).status, 403, "other MT's account");
    assertEqual((await request("POST", "/auth/switch-group", P, { accountId: fx.t1 })).status, 403, "a ToT account");
  });
  await test("SQL in query parameters is rejected or inert", async () => {
    assertEqual((await get("/master-trainer/my-hours-by-group?from=2026-01-01' OR 1=1 --", P)).status, 400, "from");
    assertEqual((await get("/master-trainer/activity?before=1' OR '1'='1", P)).status, 400, "cursor");
    const w = await get("/master-trainer/activity?week=2026-03-13'%3BDROP%20TABLE%20x", P);
    assert(w.status === 200 || w.status === 400, "week: handled, got " + w.status);
  });
  await test("Dashboard responses are marked private / not storable", async () => {
    for (const u of ["/master-trainer/dashboard-summary", "/master-trainer/my-hours-by-group", "/supervisor/me/group-training-breakdown"]) {
      const cc = String((await get(u, P)).headers["cache-control"] || "");
      assert(/no-store/.test(cc), `${u}: Cache-Control "${cc}"`);
    }
  });

  console.log("\nConcurrency: 40 parallel Dashboard loads (two Groups, two users) stay correct");
  await test("Every response equals the sequential one; no 5xx", async () => {
    const calls = [];
    for (let i = 0; i < 10; i++) {
      calls.push(get("/master-trainer/dashboard-summary", P), get("/master-trainer/dashboard-summary", Q),
        get("/supervisor/me/group-training-breakdown", P2), get("/master-trainer/my-hours-by-group", Q));
    }
    const out = await Promise.all(calls);
    for (const r of out) assertEqual(r.status, 200, r.raw);
    for (let i = 0; i < out.length; i += 4) {
      assertEqual(r2(out[i].body.trainingSupervisionHours), 12.25, "P card");
      assertEqual(r2(out[i + 1].body.trainingSupervisionHours), 3.25, "Q card");
      assertEqual(r2(out[i + 2].body.totalHours), 9.75, "P breakdown for MT2");
      assertEqual(out[i + 3].body.totals.total, 6.75, "MT1 statement");
    }
  });

  console.log("\nEdits flow through");
  await test("Marking p3 present on R1 adds nothing to delivered hours (a Group day counts once) but raises attendance to 7/7", async () => {
    await pool.query(
      "UPDATE attendance a JOIN sessions s ON s.id = a.session_id SET a.status = 'present' WHERE s.student_id = ? AND s.occasion_id IS NOT NULL AND s.session_date = '2026-03-12'",
      [fx.p3]
    );
    const d = (await get("/master-trainer/dashboard-summary", P)).body;
    assertEqual(r2(d.trainingSupervisionHours), 12.25, "hours unchanged");
    assertEqual(d.attendanceRatePct, 100, "attendance");
  });
  await test("Cancelling R2 (90 min) removes exactly 1.50 everywhere", async () => {
    await pool.query("UPDATE sessions SET status = 'cancelled' WHERE student_id = ? AND session_date = '2026-03-13'", [fx.p1]);
    const d = (await get("/master-trainer/dashboard-summary", P)).body;
    const b = (await get("/supervisor/me/group-training-breakdown", P)).body;
    assertEqual(r2(d.trainingSupervisionHours), 10.75, "card");
    assertEqual(r2(b.totalHours), 8.25, "breakdown");
    assertEqual(d.sessionsCancelled, 3, "cancelled now 3");
    assertEqual(d.activitiesLogged, 9, "still 9 logged");
  });

  if (!process.env.KEEP_FIXTURES) await cleanup();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
