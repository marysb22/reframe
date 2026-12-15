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

// Master Trainer profiles -- every hour shown for a ToT and a trainee must be
// the same everywhere, and the detail lines must add up to the total. All
// expected numbers worked out by hand:
//
//  Group G: MT "ZZPH Master", ToT T (in training), trainees A and B.
//  Group H: trainee X (another Group -- T's hours there never count in G).
//                                                    T delivers   A       B
//   standalone training 90 min by T, A present          1.50     1.50
//   standalone supervision 60 min by T, A partial 30    0.50     0.50 (sup)
//   cancelled standalone 60 min by T, A "present"       0        0
//   Group day training 120 min by T, A present, B absent 2.00 (once) 2.00  0
//   Group day training 180 min, T 60 + MT 120, A+B present  1.00  3.00  3.00
//   standalone training 60 min by T, X present (Group H)  0 in G
//   legacy training_hours by T for A, 2h                2.00     2.00
//   adjustment +1 supervision by T for B                1.00              1.00
//   Group day training 60 min, Guest "Wael" 30 + External "Jawad" 30,
//     A present                                          0        1.00
//   standalone training 30 min by External "Jawad", A present  0  0.50
//   -> T in G: 8.00 (training 6.50, supervision 1.50)
//   -> A: 10.50 (training 10.00, supervision 0.50); B: 4.00 (3.00 + 1.00)
//   Every trainer shows with their kind: Wael = Guest Trainer, Jawad =
//   External Trainer, T = ToT, the MT = Master Trainer.
//   T received from MT: ToT session 120 min present -> 2.00

const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZPH%'";
async function cleanup() {
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})
                      OR occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${CODES}))`);
  await pool.query("DELETE FROM session_contributions WHERE guest_trainer_id IN (SELECT id FROM guest_trainers WHERE full_name LIKE 'ZZPH%') OR external_trainer_id IN (SELECT id FROM external_trainers WHERE full_name LIKE 'ZZPH%')");
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_attendance WHERE tot_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_sessions WHERE tot_id IN (${CODES}) OR master_trainer_id IN (${CODES})`);
  await pool.query(`DELETE FROM training_hours WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM trainee_hour_adjustments WHERE added_by IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignments WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZPH%'");
  await pool.query("DELETE FROM group_guest_trainers WHERE guest_trainer_id IN (SELECT id FROM guest_trainers WHERE full_name LIKE 'ZZPH%')");
  await pool.query("DELETE FROM guest_trainers WHERE full_name LIKE 'ZZPH%'");
  await pool.query("DELETE FROM external_trainers WHERE full_name LIKE 'ZZPH%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZPH%'");
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function trainee(code, groupId) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZPH ${code}`, groupId]);
  return id;
}
async function session({ by, student, type = "training", minutes, date = "2026-11-10", status = "completed", att = "present", partial = null, occasion = null, title = "ZZPH" }) {
  const id = (await pool.query(
    "INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [student, by, type, title, date, minutes, status, occasion])).insertId;
  if (att) await pool.query(
    "INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, student, by, date, att, partial, by]);
  return id;
}
async function groupDay({ by, type = "training", minutes, date, trainees, contributions = null }) {
  const occ = (await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, ?, 'ZZPH day', ?, ?)", [by, type, date, minutes])).insertId;
  for (const t of trainees) await session({ by, student: t.student, type, minutes, date, att: t.att, occasion: occ, title: "ZZPH day" });
  if (contributions) for (const c of contributions) await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes) VALUES (?, ?, ?)", [occ, c.supervisor, c.minutes]);
  return occ;
}

async function setup() {
  await cleanup();
  fx.gG = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZPH Group G')")).insertId;
  fx.gH = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZPH Group H')")).insertId;
  fx.mt = await cred("ZZPHMT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZPH Master', 'primary', ?)", [fx.mt, fx.gG]);
  fx.tot = await cred("ZZPHTOT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZPH ToT', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.gG]);
  fx.a = await trainee("ZZPHA", fx.gG);
  fx.b = await trainee("ZZPHB", fx.gG);
  fx.x = await trainee("ZZPHX", fx.gH);
  for (const s of [fx.a, fx.b]) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot, s]);

  await session({ by: fx.tot, student: fx.a, minutes: 90, date: "2026-11-02", title: "ZZPH standalone" });
  await session({ by: fx.tot, student: fx.a, type: "supervision", minutes: 60, att: "partial", partial: 30, date: "2026-11-03" });
  await session({ by: fx.tot, student: fx.a, minutes: 60, status: "cancelled", date: "2026-11-04" });
  await groupDay({ by: fx.tot, minutes: 120, date: "2026-11-05", trainees: [{ student: fx.a, att: "present" }, { student: fx.b, att: "absent" }] });
  await groupDay({ by: fx.tot, minutes: 180, date: "2026-11-06", trainees: [{ student: fx.a, att: "present" }, { student: fx.b, att: "present" }],
    contributions: [{ supervisor: fx.tot, minutes: 60 }, { supervisor: fx.mt, minutes: 120 }] });
  await session({ by: fx.tot, student: fx.x, minutes: 60, date: "2026-11-07" });
  await pool.query("INSERT INTO training_hours (student_id, supervisor_id, hours, hour_date) VALUES (?, ?, 2.00, '2026-10-01')", [fx.a, fx.tot]);
  await pool.query("INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, added_by) VALUES (?, 'supervision', 1.00, 'ZZPH make-up', ?)", [fx.b, fx.tot]);
  fx.wael = (await pool.query("INSERT INTO guest_trainers (full_name, name_key, owner_group_id) VALUES ('ZZPH Wael', 'zzph wael', ?)", [fx.gG])).insertId;
  await pool.query("INSERT INTO group_guest_trainers (group_id, guest_trainer_id) VALUES (?, ?)", [fx.gG, fx.wael]);
  fx.jawad = (await pool.query("INSERT INTO external_trainers (full_name, name_key, owner_group_id) VALUES ('ZZPH Jawad', 'zzph jawad', ?)", [fx.gG])).insertId;
  const occ = await groupDay({ by: fx.tot, minutes: 60, date: "2026-11-09", trainees: [{ student: fx.a, att: "present" }] });
  await pool.query("INSERT INTO session_contributions (occasion_id, guest_trainer_id, minutes) VALUES (?, ?, 30)", [occ, fx.wael]);
  await pool.query("INSERT INTO session_contributions (occasion_id, external_trainer_id, minutes) VALUES (?, ?, 30)", [occ, fx.jawad]);
  const ext = await session({ by: fx.tot, student: fx.a, minutes: 30, date: "2026-11-10", title: "ZZPH external" });
  await pool.query("UPDATE sessions SET provided_by_external_trainer_id = ? WHERE id = ?", [fx.jawad, ext]);
  const ts = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status) VALUES (?, ?, 'ZZPH ToT', '2026-11-08', 120, 'completed')", [fx.tot, fx.mt])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts, fx.tot, fx.mt]);
}

const r2 = (n) => Math.round(Number(n) * 100) / 100;
const sum = (list) => r2(list.reduce((s, x) => s + Number(x.hours || 0), 0));

async function main() {
  console.log("Setting up isolated ZZPH fixtures...\n");
  await setup();
  const mt = tokenFor(fx.mt, "supervisor");

  console.log("ToT T: Trainers table and profile agree");
  let row, prof;
  await test("Trainers table: delivered 8.00 (training 6.50 + supervision 1.50), received 2.00", async () => {
    const r = await request("GET", "/master-trainer/tots", mt);
    assertEqual(r.status, 200, r.raw);
    row = r.body.tots.find((t) => t.id === fx.tot);
    assertEqual(r2(row.training_hours), 6.5, "training");
    assertEqual(r2(row.supervision_hours), 1.5, "supervision");
    assertEqual(sum(row.hoursByType), 8, "all types");
    assertEqual(r2(row.training_received_hours), 2, "received");
  });
  await test("ToT profile: same 6.50 / 1.50 (only this Group), received 2.00", async () => {
    const r = await request("GET", `/master-trainer/tots/${fx.tot}`, mt);
    assertEqual(r.status, 200, r.raw);
    prof = r.body;
    assertEqual(r2(prof.stats.training_hours), 6.5, "training");
    assertEqual(r2(prof.stats.supervision_hours), 1.5, "supervision");
    assertEqual(r2(prof.hoursByType.find((t) => t.code === "training").hours), 8, "grand total");
    assertEqual(r2(prof.trainingReceived.totalHours), 2, "received");
  });
  await test("ToT detail lines add up to 8.00; Group day once; other Group absent", async () => {
    const d = prof.deliveredDetail;
    assertEqual(sum(d), 8, "sum");
    const days = d.filter((x) => x.source === "group_session");
    assertEqual(days.length, 2, "two Group days, once each");
    assertEqual(days.find((x) => x.date === "2026-11-05").hours, 2, "120-min day");
    assertEqual(days.find((x) => x.date === "2026-11-05").attendees, 1, "1 attended");
    assertEqual(days.find((x) => x.date === "2026-11-06").hours, 1, "own 60 min of the shared day");
    assert(!d.some((x) => x.date === "2026-11-07"), "Group H session not listed");
    assert(!d.some((x) => x.date === "2026-11-04"), "cancelled not listed");
    assertEqual(d.find((x) => x.source === "adjustment").note, "ZZPH make-up", "adjustment reason");
  });

  await test("Training Activities: each activity once (not once per trainee), counted for who trained = profile", async () => {
    // T logged 5 standalone sessions + 3 Group days (5 sessions rows) =
    // 10 rows but 8 activities; that is T's own list of what T logged.
    // T trained in 6 of them: the 11-09 day (Wael + Jawad) and the 11-10
    // session (Jawad) were logged by T but delivered by others, so they
    // count for them, not for T -- same people the hours go to.
    assertEqual(Number(row.session_count), 6, "Trainers table");
    const own = await request("GET", "/supervisor/activities/summary", tokenFor(fx.tot, "supervisor"));
    assertEqual(own.status, 200, own.raw);
    assertEqual(own.body.totalActivities, 8, "ToT's own list of logged activities");
    assertEqual(Number(prof.stats.training_sessions) + Number(prof.stats.supervision_sessions), 6, "ToT profile");
  });

  console.log("\nTrainee profile (Master Trainer) = trainee's own dashboard");
  for (const [key, total, training, sup] of [["a", 10.5, 10, 0.5], ["b", 4, 3, 1]]) {
    await test(`Trainee ${key.toUpperCase()}: total ${total} (training ${training}, supervision ${sup}), detail adds up`, async () => {
      const r = await request("GET", `/master-trainer/trainees/${fx[key]}`, mt);
      assertEqual(r.status, 200, r.raw);
      const h = r.body.hours;
      assertEqual(h.total, total, "total");
      assertEqual(h.byType.find((t) => t.code === "training").hours, training, "training");
      assertEqual((h.byType.find((t) => t.code === "supervision") || { hours: 0 }).hours, sup, "supervision");
      assertEqual(sum(h.detail), total, "detail sum");
      const own = await request("GET", "/profile/progress", tokenFor(fx[key], "trainee"));
      assertEqual(r2(own.body.trainingHours), total, "trainee's own dashboard");
    });
  }
  await test("Trainee A records: dated, logged by, attendance on the session (no empty attendance rows)", async () => {
    const r = await request("GET", `/master-trainer/trainees/${fx.a}`, mt);
    const recs = r.body.records;
    assert(recs.length > 0, "records");
    assert(recs.every((x) => x.date), "every record has a date");
    assert(!recs.some((x) => x.recordType === "attendance"), "attendance is on its session, not a separate row");
    const s = recs.find((x) => x.title === "ZZPH standalone");
    assertEqual(s.supervisorName, "ZZPH ToT", "logged by");
    assertEqual(s.attendanceStatus, "present", "attendance");
    const shared = r.body.hours.detail.find((x) => x.date === "2026-11-06");
    assert(shared.contributions && shared.contributions.length === 2, "both trainers of the shared day listed");
  });

  await test("Every trainer comes with their kind: Guest, External, ToT, Master Trainer", async () => {
    const r = await request("GET", `/master-trainer/trainees/${fx.a}`, mt);
    const day = r.body.hours.detail.find((x) => x.date === "2026-11-09");
    assertEqual(JSON.stringify(day.contributions.map((c) => [c.name, c.kind, c.hours])), JSON.stringify([["ZZPH Wael", "guest", 0.5], ["ZZPH Jawad", "external", 0.5]]), "shared day trainers");
    const solo = r.body.hours.detail.find((x) => x.date === "2026-11-10");
    assertEqual(solo.providedByName, "ZZPH Jawad", "single external provider");
    assertEqual(solo.providedByExternalTrainerId, fx.jawad, "external id sent");
    const own = r.body.hours.detail.find((x) => x.date === "2026-11-02");
    assertEqual(own.providedBySupervisorId, fx.tot, "ToT's own session: supervisor id sent");
    const rec = r.body.records.find((x) => x.title === "ZZPH external");
    assertEqual(rec.providedByExternalTrainerId, fx.jawad, "records carry the provider too");
    const roster = (await request("GET", "/supervisor/me/eligible-providers", mt)).body.providers;
    const role = (k) => (roster.find((p) => p.key === k) || {}).role;
    assertEqual(role(`g:${fx.wael}`), "Guest Trainer", "Wael");
    assertEqual(role(`e:${fx.jawad}`), "External Trainer", "Jawad");
    assertEqual(role(`s:${fx.tot}`), "ToT", "ToT");
    assertEqual(role(`s:${fx.mt}`), "Master Trainer", "MT");
  });

  await cleanup();
  const { rows } = await pool.query("SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE 'ZZPH%'");
  await test("Fixtures removed", async () => assertEqual(Number(rows[0].n), 0, "leftovers"));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await cleanup(); } catch {} process.exit(1); });
