// A Master Trainer's own hours, Group by Group (migration 044) -- the
// statement salaries are paid from. Every expected number below is worked
// out by hand from the fixture, so the test proves the arithmetic, not just
// "some number came back".
//
// Person: Master Trainer "ZZHG Rima" -- main account in Group A, linked
// Group account in Group B. Group C: trainees she trained BEFORE being moved
// (same main account, created when it was in C) -- those hours must stay in
// C, never move to A. One trainee with no Group. A second Master Trainer in
// Group D whose hours must never appear.
//
//  Group A (main account)                                   training  supervision
//   standalone 90 min, A1 present (dated 2026-01-10)           1.50
//   Group day supervision 120 min (A1 present, A2 absent)                   2.00
//   Group day training 240 min, 2 trainers at the same time    4.00   (ToT A also 4.00)
//   standalone 60 min, A2 partial 30 min                       0.50
//   cancelled standalone 60 min, A1 "present"                  0.00
//   legacy training_hours row by her, A1                       2.00
//   hour adjustment +1 supervision she added, A2                            1.00
//   -> A trainee hours 11.00 (8.00 training + 3.00 supervision)
//   ToT training she delivered in A:
//   standalone ToT session 90 min, ToT A present               1.50
//   Group ToT day 60 min, ToT A present                        1.00  -> 2.50
//   -> A total 13.50
//  Group B (Group B account)
//   standalone 45 min, B1 present                              0.75 training
//   Group day "application" 60 min, B1 + B2 present            1.00 application (once, not per trainee)
//   -> B total 1.75
//  Group C (main account, before the move)
//   standalone 120 min, C1 present                             2.00 training -> C total 2.00
//  No Group
//   standalone 30 min, N1 present                              0.50 training
//  Grand total: 13.50 + 1.75 + 2.00 + 0.50 = 17.75
//
// Run: node tests/hours-by-group.test.js (dev server running, migration 044 applied)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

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

const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZHG%'";
async function cleanup() {
  // Group accounts get internal MTG... codes (not the owner's prefix):
  // give this test's ones the prefix first so the deletes below find them.
  await pool.query(`UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id JOIN user_credentials o ON o.id = l.owner_id
                       SET uc.member_code = CONCAT('ZZHG', 'L', uc.id) WHERE o.member_code LIKE 'ZZHG%' AND uc.member_code NOT LIKE 'ZZHG%'`);
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE owner_id IN (${CODES}) OR account_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})
                      OR occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${CODES}))
                      OR tot_occasion_id IN (SELECT id FROM tot_session_occasions WHERE master_trainer_id IN (${CODES}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_attendance WHERE tot_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_sessions WHERE tot_id IN (${CODES}) OR master_trainer_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_session_occasions WHERE master_trainer_id IN (${CODES})`);
  await pool.query(`DELETE FROM training_hours WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM trainee_hour_adjustments WHERE added_by IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZHG%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZHG%'");
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function trainee(code, groupId) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZHG ${code}`, groupId]);
  return id;
}
/** A standalone session for one trainee, plus its attendance. */
async function session({ by, student, type = "training", minutes, date = "2026-02-10", status = "completed", att = "present", partial = null, occasion = null }) {
  const id = (
    await pool.query(
      "INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, ?, 'ZZHG', ?, ?, ?, ?)",
      [student, by, type, date, minutes, status, occasion]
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
/** A Group Session day with one sessions row per trainee ({student, att}). */
async function groupDay({ by, type, minutes, date = "2026-02-12", trainees, contributions = null }) {
  const occ = (
    await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, ?, 'ZZHG day', ?, ?)", [by, type, date, minutes])
  ).insertId;
  for (const t of trainees) await session({ by, student: t.student, type, minutes, date, att: t.att, occasion: occ });
  if (contributions) {
    for (const c of contributions) await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes) VALUES (?, ?, ?)", [occ, c.supervisor, c.minutes]);
  }
  return occ;
}

async function setup() {
  await cleanup();
  const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
  fx.admin = adminRows[0].id;
  for (const g of ["A", "B", "C", "D"]) fx[`g${g}`] = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('ZZHG Group ${g}')`)).insertId;

  // Rima: main account in Group C first (her past), trainees of C trained then.
  fx.mt = await cred("ZZHGMT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZHG Rima', 'primary', ?)", [fx.mt, fx.gC]);
  fx.c1 = await trainee("ZZHGC1", fx.gC);
  await session({ by: fx.mt, student: fx.c1, minutes: 120, date: "2026-01-20" });
  // ...then moved to Group A (the old single-group behaviour).
  await pool.query("UPDATE supervisors SET group_id = ? WHERE id = ?", [fx.gA, fx.mt]);

  fx.totA = await cred("ZZHGTOTA", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZHG ToT A', 'in_training', ?, ?)", [fx.totA, fx.mt, fx.gA]);
  fx.a1 = await trainee("ZZHGA1", fx.gA);
  fx.a2 = await trainee("ZZHGA2", fx.gA);
  fx.b1 = await trainee("ZZHGB1", fx.gB);
  fx.b2 = await trainee("ZZHGB2", fx.gB);
  fx.n1 = await trainee("ZZHGN1", null);
  fx.d1 = await trainee("ZZHGD1", fx.gD);

  // Group A
  await session({ by: fx.mt, student: fx.a1, minutes: 90, date: "2026-01-10" });
  await groupDay({ by: fx.mt, type: "supervision", minutes: 120, trainees: [{ student: fx.a1, att: "present" }, { student: fx.a2, att: "absent" }] });
  await groupDay({
    by: fx.mt, type: "training", minutes: 240, date: "2026-02-14",
    trainees: [{ student: fx.a1, att: "present" }],
    contributions: [{ supervisor: fx.mt, minutes: 240 }, { supervisor: fx.totA, minutes: 240 }],
  });
  await session({ by: fx.mt, student: fx.a2, minutes: 60, att: "partial", partial: 30 });
  await session({ by: fx.mt, student: fx.a1, minutes: 60, status: "cancelled" });
  await pool.query("INSERT INTO training_hours (student_id, supervisor_id, hours, hour_date) VALUES (?, ?, 2.00, '2026-02-01')", [fx.a1, fx.mt]);
  await pool.query("INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, added_by, created_at) VALUES (?, 'supervision', 1.00, 'ZZHG', ?, '2026-02-03 10:00:00')", [fx.a2, fx.mt]);
  // ToT training she delivered in A
  const ts = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status) VALUES (?, ?, 'ZZHG ToT', '2026-02-05', 90, 'completed')", [fx.totA, fx.mt])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts, fx.totA, fx.mt]);
  const tocc = (await pool.query("INSERT INTO tot_session_occasions (master_trainer_id, title, session_date, duration_minutes) VALUES (?, 'ZZHG ToT day', '2026-02-06', 60)", [fx.mt])).insertId;
  const ts2 = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, 'ZZHG ToT day', '2026-02-06', 60, 'completed', ?)", [fx.totA, fx.mt, tocc])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts2, fx.totA, fx.mt]);

  // No Group
  await session({ by: fx.mt, student: fx.n1, minutes: 30 });

  // Group D: another Master Trainer -- must never appear.
  fx.mtD = await cred("ZZHGMTD", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZHG Other', 'primary', ?)", [fx.mtD, fx.gD]);
  await session({ by: fx.mtD, student: fx.d1, minutes: 600 });
}

async function main() {
  console.log("Setting up isolated ZZHG fixtures...\n");
  await setup();
  const admin = tokenFor(fx.admin, "admin");

  console.log("Group B is added (linked Group account), then she works in it");
  await test("Admin adds Group B to her", async () => {
    const r = await request("POST", `/admin/groups/${fx.gB}/master-trainer`, admin, { masterTrainerId: fx.mt });
    assertEqual(r.status, 201, r.raw);
    fx.mtB = r.body.accountId;
    await session({ by: fx.mtB, student: fx.b1, minutes: 45 });
    await groupDay({ by: fx.mtB, type: "application", minutes: 60, date: "2026-02-20", trainees: [{ student: fx.b1, att: "present" }, { student: fx.b2, att: "present" }] });
  });

  let st;
  console.log("\nThe statement (Admin)");
  await test("GET /admin/trainers/:id/hours-by-group -> 200, reconciles", async () => {
    const r = await request("GET", `/admin/trainers/${fx.mt}/hours-by-group`, admin);
    assertEqual(r.status, 200, r.raw);
    st = r.body;
    assertEqual(st.consistent, true, "reconciles");
    assertEqual(st.person.name, "ZZHG Rima", "person");
  });
  const g = (letter) => st.groups.find((x) => x.groupName === `ZZHG Group ${letter}`);
  await test("Group A: training 8.00, supervision 3.00, ToT training 2.50, total 13.50", async () => {
    const a = g("A");
    assert(a, "Group A line");
    assertEqual(a.leads, true, "she leads A");
    assertEqual(a.byType.training, 8, "training");
    assertEqual(a.byType.supervision, 3, "supervision");
    assertEqual(a.traineeHours, 11, "trainee hours");
    assertEqual(a.totTrainingHours, 2.5, "ToT training");
    assertEqual(a.total, 13.5, "total");
  });
  await test("Group B: training 0.75, application 1.00 (a Group day counts once), total 1.75", async () => {
    const b = g("B");
    assertEqual(b.leads, true, "she leads B");
    assertEqual(b.byType.training, 0.75, "training");
    assertEqual(b.byType.application, 1, "application");
    assertEqual(b.byType.supervision === undefined || b.byType.supervision === 0, true, "no supervision");
    assertEqual(b.totTrainingHours, 0, "ToT training");
    assertEqual(b.total, 1.75, "total");
  });
  await test("Group C (before the move): 2.00 -- stays in C, NOT counted in A", async () => {
    const c = g("C");
    assert(c, "Group C line");
    assertEqual(c.leads, false, "she no longer leads C");
    assertEqual(c.total, 2, "total");
  });
  await test("Trainee with no Group: 0.50 on its own line", async () => {
    assertEqual(st.noGroup && st.noGroup.total, 0.5, "no-group total");
  });
  await test("Group D (another Master Trainer) never appears; grand total 17.75 = sum of the lines", async () => {
    assertEqual(g("D"), undefined, "Group D");
    assertEqual(st.totals.total, 17.75, "grand total");
    const sum = st.groups.reduce((s, x) => s + x.total, 0) + (st.noGroup ? st.noGroup.total : 0);
    assertEqual(Math.round(sum * 100) / 100, 17.75, "lines add up");
  });
  await test("Same statement whichever of her accounts is asked for", async () => {
    const r = await request("GET", `/admin/trainers/${fx.mtB}/hours-by-group`, admin);
    assertEqual(JSON.stringify(r.body.groups), JSON.stringify(st.groups), "groups");
    assertEqual(r.body.totals.total, 17.75, "total");
  });

  console.log("\nMatches what each Group's own dashboard shows");
  await test("Group A dashboard 'Training Hours by Provider' for her = A's session hours (8.00 + 3.00 - 2.00 legacy - 1.00 adjustment = 8.00)", async () => {
    const r = await request("GET", "/supervisor/me/group-training-breakdown", tokenFor(fx.mt, "supervisor"));
    const mine = r.body.breakdown.find((x) => x.supervisorId === fx.mt);
    assertEqual(Math.round(mine.hours * 100) / 100, 8, "dashboard");
    const tot = r.body.breakdown.find((x) => x.supervisorId === fx.totA);
    assertEqual(Math.round(tot.hours * 100) / 100, 4, "ToT A keeps her own 4h (same time, not divided)");
  });
  await test("Group B dashboard for her = 1.75, and nothing of Group A in it", async () => {
    const r = await request("GET", "/supervisor/me/group-training-breakdown", tokenFor(fx.mtB, "supervisor"));
    const mine = r.body.breakdown.find((x) => x.supervisorId === fx.mtB);
    assertEqual(Math.round(mine.hours * 100) / 100, 1.75, "dashboard");
    assertEqual(Math.round(r.body.totalHours * 100) / 100, 1.75, "Group B total");
  });

  console.log("\nA date range (a month's pay)");
  await test("February only: Group A loses the 1.50 from 10 January -> 12.00; Group C (20 January) drops out", async () => {
    const r = await request("GET", `/admin/trainers/${fx.mt}/hours-by-group?from=2026-02-01&to=2026-02-28`, admin);
    assertEqual(r.status, 200, r.raw);
    const a = r.body.groups.find((x) => x.groupName === "ZZHG Group A");
    assertEqual(a.byType.training, 6.5, "A training");
    assertEqual(a.total, 12, "A total");
    assertEqual(r.body.groups.some((x) => x.groupName === "ZZHG Group C"), false, "C not in February");
    assertEqual(r.body.groups.find((x) => x.groupName === "ZZHG Group B").total, 1.75, "B unchanged");
    assertEqual(r.body.consistent, true, "reconciles");
  });
  await test("January only: A 1.50, C 2.00, B 0 (still listed: she leads it)", async () => {
    const r = await request("GET", `/admin/trainers/${fx.mt}/hours-by-group?from=2026-01-01&to=2026-01-31`, admin);
    assertEqual(r.body.groups.find((x) => x.groupName === "ZZHG Group A").total, 1.5, "A");
    assertEqual(r.body.groups.find((x) => x.groupName === "ZZHG Group C").total, 2, "C");
    assertEqual(r.body.groups.find((x) => x.groupName === "ZZHG Group B").total, 0, "B");
    assertEqual(r.body.totals.total, 3.5, "total");
  });
  await test("Bad ranges are refused", async () => {
    assertEqual((await request("GET", `/admin/trainers/${fx.mt}/hours-by-group?from=2026-03-01&to=2026-02-01`, admin)).status, 400, "from after to");
    assertEqual((await request("GET", `/admin/trainers/${fx.mt}/hours-by-group?from=yesterday`, admin)).status, 400, "not a date");
  });

  console.log("\nWho may see it");
  await test("She sees the same statement in her console, from either Group", async () => {
    const r1 = await request("GET", "/master-trainer/my-hours-by-group", tokenFor(fx.mt, "supervisor"));
    const r2 = await request("GET", "/master-trainer/my-hours-by-group", tokenFor(fx.mtB, "supervisor"));
    assertEqual(r1.status, 200, r1.raw);
    assertEqual(r1.body.totals.total, 17.75, "from A");
    assertEqual(r2.body.totals.total, 17.75, "from B");
  });
  await test("Refused: a ToT, a trainee, another Master Trainer can't read hers", async () => {
    assertEqual((await request("GET", "/master-trainer/my-hours-by-group", tokenFor(fx.totA, "supervisor"))).status, 403, "ToT");
    assertEqual((await request("GET", `/admin/trainers/${fx.mt}/hours-by-group`, tokenFor(fx.mtD, "supervisor"))).status, 403, "another MT via admin route");
    const own = await request("GET", "/master-trainer/my-hours-by-group", tokenFor(fx.mtD, "supervisor"));
    assertEqual(own.body.totals.total, 10, "another MT gets only their own (600 min = 10h)");
    assertEqual(own.body.groups.some((x) => /Group [ABC]/.test(x.groupName)), false, "none of hers");
  });

  if (!process.env.KEEP_FIXTURES) await cleanup(); // KEEP_FIXTURES=1: leave the data for a manual look
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
