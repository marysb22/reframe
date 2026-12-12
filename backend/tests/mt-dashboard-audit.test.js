// Master Trainer DASHBOARD audit -- individual hours and Group isolation.
//
// Business rule (confirmed 2026-12-10): every person's hours are calculated
// on their own and every Group on its own.
//   Individual Hours(P, G) = the valid hours attributed to person P within
//   Group G (the Group of the trainee the hour was delivered to). The
//   Dashboard's hours card = Individual Hours(signed-in person, this Group).
// Never another person's hours, never the same person's hours in another
// Group. Each trainer of a multi-trainer day is credited their own minutes
// (two trainers 4h each = 4h each, not 2h, not 8h for one of them).
//
// Group P: Master Trainers MT1 and MT2; ToTs T1, T2 (suspended), T3 (moved
//          here from Group R); trainees p1, p2, p3 (withdrawn); Guest
//          Trainer G1 (external, no login).
// Group Q: Master Trainer MTQX (another person); ToT TQ; trainee q1.
//          MT1 also leads Q (linked account MT1Q). Later MT2 is added to Q too
//          (linked account MT2Q) and delivers nothing there.
// Group R: trainee r1.
//
//  #   record (2026-03, past)                                    credited (h)
//  R1  Group day training 240 by MT1; trainers MT1 240, T1 120;   MT1 4.00, T1 2.00
//      p1 present, p2 present, p3 absent
//  R2  standalone training 90 by T1, p1 present                  T1 1.50
//  R3  standalone supervision 60 logged by MT1, PROVIDED by T1,   T1 0.75 supervision
//      p2 partial 45 min
//  R4  standalone training 60 by T1, CANCELLED                    0
//  R5  Group day training 75 by MT2, p1 present                   MT2 1.25
//  R6  Group day training 15 by MT2, p1 present                   MT2 0.25
//  R7  legacy training_hours row by T1 for p1                     T1 2.00
//  R8  hour adjustment +0.50 supervision added by MT1 for p2      MT1 0.50 supervision
//  R12 Group day training 240 by MT2; trainers MT2 240, T1 240;   MT2 4.00, T1 4.00
//      p1 present                                                 (each 4, not 2)
//  R13 standalone training 90 logged by MT1, PROVIDED by Guest    G1 1.50 (MT1 0)
//      G1, p2 present
//  R9-R11 tomorrow: single scheduled, Group day scheduled, single cancelled
//  Q1  standalone training 30 logged by TQ, provided by T1, q1    T1 0.50 in Q (never P)
//  Q2  standalone training 120 by TQ, q1 present                  TQ 2.00
//  Q3  standalone training 45 by MT1Q, q1 present                 MT1 0.75 in Q
//  X1  standalone training 60 by T3 for r1 while T3 was in R      T3 1.00 in R (never P)
//  T   ToT session 90 by MT1 for T1, present                      MT1 ToT training 1.50 (own category)
//
// Expected Individual Hours (training / supervision / total):
//   MT1 in P   4.00 / 0.50 / 4.50     MT1 in Q  0.75 / 0 / 0.75
//   MT2 in P   5.50 / 0    / 5.50     MT2 in Q  0 (member, delivered nothing)
//   T1  in P   9.50 / 0.75 / 10.25    T1 in Q   0.50 (delivered, not a member)
//   T2  in P   0                       T3 in P   0;  T3 in R  1.00
//   TQ  in Q   2.00                    G1 in P   1.50 (guest, own line)
// Group P provider list (sessions only): MT1 4.00, MT2 5.50, T1 8.25, T2 0,
//   T3 0, G1 1.50 -> group total 19.25 (= sum of the people, labelled as such)
// Reconciliation: individuals in P (4.50 + 5.50 + 10.25 + 0 + 0) + G1 1.50 = 21.75
//   = provider total 19.25 + legacy 2.00 + adjustment 0.50.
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
const GROUPS = "SELECT id FROM trainer_groups WHERE name LIKE 'ZZMD%'";
async function cleanup() {
  // Group accounts get internal MTG... codes (not the owner's prefix):
  // give this test's ones the prefix first so the deletes below find them.
  await pool.query(`UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id JOIN user_credentials o ON o.id = l.owner_id
                       SET uc.member_code = CONCAT('ZZMD', 'L', uc.id) WHERE o.member_code LIKE 'ZZMD%' AND uc.member_code NOT LIKE 'ZZMD%'`);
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
  await pool.query(`DELETE FROM group_guest_trainers WHERE group_id IN (${GROUPS})`);
  await pool.query(`DELETE FROM guest_trainers WHERE owner_group_id IN (${GROUPS})`);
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
async function session({ by, student, type = "training", minutes, date = "2026-03-10", status = "completed", att = "present", partial = null, occasion = null, providedBy = null, guest = null, title = "ZZMD" }) {
  const id = (
    await pool.query(
      "INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, provided_by_guest_trainer_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [student, by, providedBy, guest, type, title, date, minutes, status, occasion]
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
  fx.mtq = await sup("ZZMDMTQX", "ZZMD Other MT", "primary", fx.gQ);
  fx.t1 = await sup("ZZMDT1", "ZZMD ToT One", "in_training", fx.gP, "active", fx.mt1);
  fx.t2 = await sup("ZZMDT2", "ZZMD ToT Two", "in_training", fx.gP, "suspended", fx.mt1);
  fx.t3 = await sup("ZZMDT3", "ZZMD ToT Three", "in_training", fx.gR, "active", fx.mt1);
  fx.tq = await sup("ZZMDTQ", "ZZMD ToT Q", "in_training", fx.gQ, "active", fx.mtq);
  fx.p1 = await trainee("ZZMDP1", fx.gP);
  fx.p2 = await trainee("ZZMDP2", fx.gP);
  fx.p3 = await trainee("ZZMDP3", fx.gP, "withdrawn");
  fx.q1 = await trainee("ZZMDQ1", fx.gQ);
  fx.r1 = await trainee("ZZMDR1", fx.gR);
  fx.g1 = (await pool.query("INSERT INTO guest_trainers (full_name, name_key, owner_group_id, created_by) VALUES ('ZZMD Guest One', 'zzmd guest one', ?, ?)", [fx.gP, fx.mt1])).insertId;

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
  fx.r5 = await groupDay({ by: fx.mt2, minutes: 75, date: "2026-03-16", trainees: [{ student: fx.p1, att: "present" }] }); // R5
  await groupDay({ by: fx.mt2, minutes: 15, date: "2026-03-17", trainees: [{ student: fx.p1, att: "present" }] }); // R6
  await pool.query("INSERT INTO training_hours (student_id, supervisor_id, hours, hour_date) VALUES (?, ?, 2.00, '2026-03-18')", [fx.p1, fx.t1]); // R7
  await pool.query("INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, added_by, created_at) VALUES (?, 'supervision', 0.50, 'ZZMD', ?, '2026-03-19 10:00:00')", [fx.p2, fx.mt1]); // R8
  await groupDay({ by: fx.mt2, minutes: 240, date: "2026-03-25", trainees: [{ student: fx.p1, att: "present" }],
    contributions: [{ supervisor: fx.mt2, minutes: 240 }, { supervisor: fx.t1, minutes: 240 }] }); // R12
  await session({ by: fx.mt1, guest: fx.g1, student: fx.p2, minutes: 90, date: "2026-03-26" }); // R13
  await session({ by: fx.t1, student: fx.p1, minutes: 60, date: fx.tomorrow, status: "scheduled", att: null, title: "ZZMD upcoming single" }); // R9
  await groupDay({ by: fx.mt1, minutes: 120, date: fx.tomorrow, status: "scheduled", title: "ZZMD upcoming group day",
    trainees: [{ student: fx.p1, att: null }, { student: fx.p2, att: null }] }); // R10
  await session({ by: fx.t1, student: fx.p2, minutes: 60, date: fx.tomorrow, status: "cancelled", att: null, title: "ZZMD cancelled tomorrow" }); // R11

  // Group Q
  await session({ by: fx.tq, providedBy: fx.t1, student: fx.q1, minutes: 30, date: "2026-03-20" }); // Q1
  await session({ by: fx.tq, student: fx.q1, minutes: 120, date: "2026-03-21" }); // Q2

  // ToT training MT1 delivered to T1
  const ts = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status) VALUES (?, ?, 'ZZMD ToT', '2026-03-22', 90, 'completed')", [fx.t1, fx.mt1])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts, fx.t1, fx.mt1]);
}

/** A person's Group line from the Admin statement (independent second source). */
async function adminLine(personId, groupId, admin) {
  const s = (await get(`/admin/trainers/${personId}/hours-by-group`, admin)).body;
  assertEqual(s.consistent, true, `statement of ${personId} reconciles`);
  const line = s.groups.find((g) => g.groupId === groupId);
  return line ? { training: line.byType.training || 0, supervision: line.byType.supervision || 0, trainee: line.traineeHours } : { training: 0, supervision: 0, trainee: 0 };
}

async function main() {
  console.log("Setting up isolated ZZMD fixtures...\n");
  await setup();
  const admin = tokenFor(fx.admin, "admin");
  const add = await request("POST", `/admin/groups/${fx.gQ}/master-trainer`, admin, { masterTrainerId: fx.mt1 });
  if (add.status !== 201) throw new Error("could not add MT1 to Group Q: " + add.raw);
  fx.mt1q = add.body.accountId;
  await session({ by: fx.mt1q, student: fx.q1, minutes: 45, date: "2026-03-23" }); // Q3

  const P1 = tokenFor(fx.mt1, "supervisor");
  const P2 = tokenFor(fx.mt2, "supervisor");
  const Q1 = tokenFor(fx.mt1q, "supervisor");
  const card = async (tok) => (await get("/master-trainer/dashboard-summary", tok)).body;

  console.log("1-3, 9. Individual hours on each person's own Dashboard (Group P)");
  let d1, d2;
  await test("MT1 sees ONLY his own P hours: training 4.00 + supervision 0.50 = 4.50 (not the Group's 21.75, not MT2's, not T1's)", async () => {
    d1 = await card(P1);
    assertEqual(d1.myTrainingHours, 4, "training (R1 240 min, his own minutes only)");
    assertEqual(d1.mySupervisionHours, 0.5, "supervision (his adjustment)");
    assertEqual(d1.myTrainingSupervisionHours, 4.5, "card");
    assertEqual(d1.trainingSupervisionHours, undefined, "no Group-combined figure is sent as 'his' hours");
  });
  await test("Co-Master Trainer MT2 in the same Group sees HER own 5.50 (1.25 + 0.25 + 4.00), not MT1's", async () => {
    d2 = await card(P2);
    assertEqual(d2.myTrainingSupervisionHours, 5.5, "card");
    assertEqual(d2.myTrainingHours, 5.5, "training");
  });
  await test("Two trainers on one 4h day (R12) each get 4h; 4h + 2h on R1 stay 4 and 2 (never divided)", async () => {
    const b = (await get("/supervisor/me/group-training-breakdown", P1)).body;
    const h = (id) => r2((b.breakdown.find((x) => x.supervisorId === id) || {}).hours);
    assertEqual(h(fx.mt1), 4, "MT1 R1 240 min");
    assertEqual(h(fx.mt2), 5.5, "MT2 R5 + R6 + R12 240 min");
    assertEqual(h(fx.t1), 8.25, "T1 R1 120 + R2 90 + R3 45 + R12 240 min");
  });

  console.log("\n4, 6. The same person in two Groups: never mixed");
  await test("MT1 from his Group Q account sees 0.75 -- only Q, none of his P hours", async () => {
    const dq = await card(Q1);
    assertEqual(dq.myTrainingSupervisionHours, 0.75, "Q card");
  });
  await test("MT2 is added to Q but delivers nothing there -> her Q card 0; her P card still 5.50", async () => {
    const r = await request("POST", `/admin/groups/${fx.gQ}/master-trainer`, admin, { masterTrainerId: fx.mt2 });
    assertEqual(r.status, 201, r.raw);
    fx.mt2q = r.body.accountId;
    assertEqual((await card(tokenFor(fx.mt2q, "supervisor"))).myTrainingSupervisionHours, 0, "Q card");
    assertEqual((await card(P2)).myTrainingSupervisionHours, 5.5, "P card unchanged");
  });
  await test("MT1's statement (My Hours by Group): P 4.50 + ToT training 1.50 = 6.00, Q 0.75, from either account", async () => {
    for (const tok of [P1, Q1]) {
      const s = (await get("/master-trainer/my-hours-by-group", tok)).body;
      const p = s.groups.find((g) => g.groupId === fx.gP);
      assertEqual(p.traineeHours, 4.5, "P trainee hours");
      assertEqual(p.totTrainingHours, 1.5, "P ToT training (own category)");
      assertEqual(p.total, 6, "P total");
      assertEqual(s.groups.find((g) => g.groupId === fx.gQ).total, 0.75, "Q");
      assertEqual(s.consistent, true, "reconciles");
    }
  });
  await test("Dashboard card = this Group's line of the person's own statement (one calculation)", async () => {
    const s = (await get("/master-trainer/my-hours-by-group", P1)).body;
    const p = s.groups.find((g) => g.groupId === fx.gP);
    assertEqual(d1.myTrainingSupervisionHours, r2((p.byType.training || 0) + (p.byType.supervision || 0)), "training + supervision = statement line");
    // The card shows ALL of the person's hours in the Group: every hour type
    // + ToT training -- the statement line's total, not only training +
    // supervision (which hid ToT training and other hour types).
    assertEqual(d1.myHoursTotal, p.total, "card total = statement line total");
    assertEqual(d1.myHoursTotal, 6, "4.5 trainee hours + 1.5 ToT training");
    assertEqual(d1.myTotTrainingHours, 1.5, "ToT training");
    const sorted = (o) => JSON.stringify(Object.entries(o).sort());
    assertEqual(sorted(d1.myHoursByType), sorted(p.byType), "per type = statement line");
  });

  console.log("\n5, 7, 8. Membership: nothing inferred, history stays where it happened");
  await test("ToT T1 (member of P only) has 0.50 in Q from a real delivery; T2 (P only, no delivery in Q) is NOT in Q's list", async () => {
    const b = (await get("/supervisor/me/group-training-breakdown", Q1)).body;
    const t1 = b.breakdown.find((x) => x.supervisorId === fx.t1);
    assertEqual(r2(t1.hours), 0.5, "T1 delivered 30 min to q1");
    assertEqual(t1.kind, "other", "listed as a non-member who delivered, not as a member");
    assertEqual(b.breakdown.some((x) => x.supervisorId === fx.t2), false, "T2 not inferred into Q");
  });
  await test("Moved ToT T3: Group R keeps his 1.00 (Admin statement), Group P shows 0 for him", async () => {
    const s = (await get(`/admin/trainers/${fx.t3}/hours-by-group`, admin)).body;
    assertEqual(s.groups.find((g) => g.groupId === fx.gR).total, 1, "R");
    const pLine = s.groups.find((g) => g.groupId === fx.gP);
    assertEqual(pLine ? pLine.total : 0, 0, "P");
    const tots = (await get("/master-trainer/tots", P1)).body.tots;
    const t3 = tots.find((x) => x.id === fx.t3);
    assertEqual(r2(Number(t3.training_hours) + Number(t3.supervision_hours)), 0, "TOTs list in P: 0 for T3");
  });

  console.log("\n10. Guest Trainer keeps his own hours");
  await test("R13 (logged by MT1, delivered by Guest G1): G1 1.50, MT1 nothing from it", async () => {
    const b = (await get("/supervisor/me/group-training-breakdown", P1)).body;
    const g = b.breakdown.find((x) => x.guestTrainerId === fx.g1);
    assert(g, "G1 listed");
    assertEqual(r2(g.hours), 1.5, "G1");
    assertEqual(d1.myTrainingHours, 4, "MT1 unchanged by the guest's session");
    assertEqual(r2(b.totalHours), 19.25, "Group total = 4 + 5.5 + 8.25 + 1.5");
  });

  console.log("\nEvery page shows the same individual figure (ToT T1 in Group P: 9.50 training + 0.75 supervision)");
  await test("Master Trainer's TOTs list: T1 training 9.50 (R1 2 + R2 1.5 + R12 4 + legacy 2), supervision 0.75; NOT Q's 0.50", async () => {
    const t1 = (await get("/master-trainer/tots", P1)).body.tots.find((x) => x.id === fx.t1);
    assertEqual(r2(t1.training_hours), 9.5, "training");
    assertEqual(r2(t1.supervision_hours), 0.75, "supervision");
  });
  await test("T1's own ToT Dashboard 'Training hours logged' = 10.25 (all types, P only)", async () => {
    const r = await get("/supervisor/me/caseload-summary", tokenFor(fx.t1, "supervisor"));
    assertEqual(r.status, 200, r.raw);
    assertEqual(r2(r.body.totalHours), 10.25, "ToT KPI");
  });
  await test("Master Trainer's view of T1 (/tots/:id) = 10.25 too", async () => {
    const r = await get(`/master-trainer/tots/${fx.t1}`, P1);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r2(r.body.hoursByType.find((h) => h.code === "training").hours), 10.25, "all types");
  });
  await test("Admin statements equal every Dashboard figure: MT1 4.50, MT2 5.50, T1 10.25, T2 0, T3 0 in P; TQ 2.00 in Q", async () => {
    assertEqual((await adminLine(fx.mt1, fx.gP, admin)).trainee, 4.5, "MT1");
    assertEqual((await adminLine(fx.mt2, fx.gP, admin)).trainee, 5.5, "MT2");
    assertEqual((await adminLine(fx.t1, fx.gP, admin)).trainee, 10.25, "T1");
    assertEqual((await adminLine(fx.t2, fx.gP, admin)).trainee, 0, "T2");
    assertEqual((await adminLine(fx.t3, fx.gP, admin)).trainee, 0, "T3");
    assertEqual((await adminLine(fx.tq, fx.gQ, admin)).trainee, 2, "TQ");
  });
  await test("Reconciliation: individuals in P (4.50 + 5.50 + 10.25 + 0 + 0) + guest 1.50 = provider total 19.25 + legacy 2.00 + adjustment 0.50", async () => {
    let sum = 0;
    for (const id of [fx.mt1, fx.mt2, fx.t1, fx.t2, fx.t3]) sum += (await adminLine(id, fx.gP, admin)).trainee;
    assertEqual(r2(sum + 1.5), 21.75, "individuals + guest");
    assertEqual(r2(19.25 + 2 + 0.5), 21.75, "sessions + legacy + adjustment");
  });

  console.log("\nGroup-level counts (not hours) on the Dashboard (Group P)");
  await test("Activities: logged 11 = completed 7 + upcoming 2 + cancelled 2; attendance 8/9 = 88.9%", async () => {
    assertEqual(d1.activitiesLogged, 11, "logged");
    assertEqual(d1.sessionsCompleted, 7, "completed (R1 R2 R3 R5 R6 R12 R13)");
    assertEqual(d1.sessionsUpcoming, 2, "upcoming");
    assertEqual(d1.sessionsCancelled, 2, "cancelled");
    assertEqual(d1.attendanceRatePct, 88.9, "attendance");
  });
  await test("Today & upcoming: single + Group day once (2 trainees); cancelled not listed; Q has none of P's", async () => {
    const s = (await get("/master-trainer/schedule", P1)).body;
    const mine = [...s.today, ...s.upcoming].filter((i) => /^ZZMD/.test(i.title || ""));
    assertEqual(JSON.stringify(mine.map((i) => i.title).sort()), JSON.stringify(["ZZMD upcoming group day", "ZZMD upcoming single"]), "items");
    assertEqual(mine.find((i) => i.title === "ZZMD upcoming group day").traineeCount, 2, "trainee count");
    const q = (await get("/master-trainer/schedule", Q1)).body;
    assertEqual([...q.today, ...q.upcoming].filter((i) => /^ZZMD/.test(i.title || "")).length, 0, "Q");
  });

  console.log("\nSecurity");
  await test("Client-supplied groupId / personId / supervisorId are ignored", async () => {
    const a = await card(P1);
    for (const qs of [`groupId=${fx.gQ}`, `personId=${fx.t1}`, `supervisorId=${fx.mt2}`, `accountId=${fx.mt1q}`]) {
      const b = (await get(`/master-trainer/dashboard-summary?${qs}`, P1)).body;
      assertEqual(b.myTrainingSupervisionHours, a.myTrainingSupervisionHours, qs);
      const s = (await get(`/master-trainer/my-hours-by-group?${qs}`, P1)).body;
      assertEqual(s.person.id, fx.mt1, `statement person (${qs})`);
    }
  });
  await test("No token / forged 401; ToT, trainee, suspended 403 on every Dashboard endpoint", async () => {
    const urls = ["/master-trainer/me", "/master-trainer/dashboard-summary", "/master-trainer/tots", "/master-trainer/schedule", "/master-trainer/activity", "/master-trainer/my-hours-by-group"];
    const susp = await sup("ZZMDMTS", "ZZMD Suspended MT", "primary", fx.gP, "suspended");
    for (const u of urls) {
      assertEqual((await get(u, null)).status, 401, `${u} no token`);
      assertEqual((await get(u, "garbage.token.value")).status, 401, `${u} forged`);
      assertEqual((await get(u, tokenFor(fx.t1, "supervisor"))).status, 403, `${u} ToT`);
      assertEqual((await get(u, tokenFor(fx.p1, "trainee"))).status, 403, `${u} trainee`);
      assertEqual((await get(u, tokenFor(susp, "supervisor"))).status, 403, `${u} suspended`);
    }
  });
  await test("IDOR: MT1 cannot open a ToT of another Group, nor another person's statement, nor switch into their account", async () => {
    const other = await get(`/master-trainer/tots/${fx.tq}`, P1);
    assert(other.status === 403 || other.status === 404, `Group Q's ToT from P refused, got ${other.status}`);
    assert(!/ZZMD ToT Q/.test(other.raw), "nothing of that ToT in the refusal");
    assertEqual((await get(`/admin/trainers/${fx.mt2}/hours-by-group`, P1)).status, 403, "admin statement route");
    assertEqual((await request("POST", "/auth/switch-group", P1, { accountId: fx.mtq })).status, 403, "other MT's account");
    assertEqual((await request("POST", "/auth/switch-group", P1, { accountId: fx.mt2q })).status, 403, "co-MT's Q account");
  });
  await test("SQL in parameters rejected or inert; responses private/no-store", async () => {
    assertEqual((await get("/master-trainer/my-hours-by-group?from=2026-01-01' OR 1=1 --", P1)).status, 400, "from");
    assertEqual((await get("/master-trainer/activity?before=1' OR '1'='1", P1)).status, 400, "cursor");
    for (const u of ["/master-trainer/dashboard-summary", "/master-trainer/my-hours-by-group", "/supervisor/me/group-training-breakdown"]) {
      assert(/no-store/.test(String((await get(u, P1)).headers["cache-control"] || "")), u);
    }
  });

  console.log("\nConcurrency, duplicates, edits");
  await test("40 parallel reads (3 people, 2 Groups) while a membership changes: no 5xx, every figure stays individual", async () => {
    const calls = [];
    for (let i = 0; i < 10; i++) calls.push(card(P1), card(P2), card(Q1), get("/supervisor/me/group-training-breakdown", P2));
    const change = request("POST", `/admin/groups/${fx.gR}/master-trainer`, admin, { masterTrainerId: fx.mt1 });
    const out = await Promise.all(calls);
    assertEqual((await change).status, 201, "membership change");
    for (let i = 0; i < out.length; i += 4) {
      assertEqual(out[i].myTrainingSupervisionHours, 4.5, "MT1 P");
      assertEqual(out[i + 1].myTrainingSupervisionHours, 5.5, "MT2 P");
      assertEqual(out[i + 2].myTrainingSupervisionHours, 0.75, "MT1 Q");
      assertEqual(r2(out[i + 3].body.totalHours), 19.25, "P list");
    }
    assertEqual((await card(P1)).myTrainingSupervisionHours, 4.5, "MT1 P after joining R (no hours inferred)");
  });
  await test("A second attendance row for the same session is refused by the database (no double credit)", async () => {
    const { rows } = await pool.query("SELECT s.id FROM sessions s WHERE s.student_id = ? AND s.session_date = '2026-03-13'", [fx.p1]);
    let refused = false;
    try {
      await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, '2026-03-13', 'present', ?)", [rows[0].id, fx.p1, fx.t1, fx.t1]);
    } catch (e) { refused = e.code === "ER_DUP_ENTRY"; }
    assert(refused, "duplicate attendance must be refused");
    assertEqual(r2((await get("/master-trainer/tots", P1)).body.tots.find((x) => x.id === fx.t1).training_hours), 9.5, "T1 unchanged");
  });
  await test("Marking p3 present on R1 changes nobody's hours (a day counts once); attendance rises to 9/9", async () => {
    await pool.query("UPDATE attendance a JOIN sessions s ON s.id = a.session_id SET a.status = 'present' WHERE s.student_id = ? AND s.session_date = '2026-03-12'", [fx.p3]);
    const d = await card(P1);
    assertEqual(d.myTrainingSupervisionHours, 4.5, "MT1");
    assertEqual(d.attendanceRatePct, 100, "attendance");
  });
  await test("Cancelling R2 removes exactly T1's 1.50 (TOTs list, ToT KPI, Admin); MT1 and MT2 unchanged", async () => {
    await pool.query("UPDATE sessions SET status = 'cancelled' WHERE student_id = ? AND session_date = '2026-03-13'", [fx.p1]);
    assertEqual(r2((await get("/master-trainer/tots", P1)).body.tots.find((x) => x.id === fx.t1).training_hours), 8, "TOTs list");
    assertEqual(r2((await get("/supervisor/me/caseload-summary", tokenFor(fx.t1, "supervisor"))).body.totalHours), 8.75, "ToT KPI");
    assertEqual((await adminLine(fx.t1, fx.gP, admin)).trainee, 8.75, "Admin");
    assertEqual((await card(P1)).myTrainingSupervisionHours, 4.5, "MT1");
    assertEqual((await card(P2)).myTrainingSupervisionHours, 5.5, "MT2");
  });
  await test("Deleting R5 (MT2's 75 min day) removes exactly 1.25 from MT2 only", async () => {
    await pool.query("DELETE a FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE s.occasion_id = ?", [fx.r5]);
    await pool.query("DELETE FROM sessions WHERE occasion_id = ?", [fx.r5]);
    await pool.query("DELETE FROM session_occasions WHERE id = ?", [fx.r5]);
    assertEqual((await card(P2)).myTrainingSupervisionHours, 4.25, "MT2");
    assertEqual((await card(P1)).myTrainingSupervisionHours, 4.5, "MT1");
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
