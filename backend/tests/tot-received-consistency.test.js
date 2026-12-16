// ToT "training received" -- one number on every screen.
//
// The hours a ToT received from their Master Trainer, and how many of those
// sessions they attended, show in three places: the Master Trainer's ToT
// list (GET /master-trainer/tots), the ToT's profile for the Master Trainer
// (GET /master-trainer/tots/:id, trainingReceived) and the ToT's own
// dashboard (GET /supervisor/me/training-received, + its /breakdown).
// Rules (as already applied to the hours): a cancelled session counts
// nowhere -- not as hours, not as attended, not as missed; partial counts
// its own minutes; absent and excused count as missed, with no hours.
//
//  #  session (MT -> T)                 credited      attended/missed
//  1  90 min, completed, present         1.50          attended
//  2  60 min, completed, partial 45      0.75          attended
//  3  60 min, CANCELLED, present         0             -- (neither)
//  4  60 min, completed, absent          0             missed
//  5  30 min, completed, partial (no minutes recorded, old data)
//                                        0             attended
//  +  hour adjustment +0.25                0.25
// Total 2.50 h; attended 3, missed 1, rate 75%.
//
// Run: node tests/tot-received-consistency.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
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
function get(urlPath, token) {
  return new Promise((resolve, reject) => {
    http
      .get(BASE + "/api" + urlPath, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
      })
      .on("error", reject);
  });
}
const tokenFor = (id) => jwt.sign({ id, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" });
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZTR%'";
async function cleanup() {
  await pool.query(`DELETE FROM tot_hour_adjustments WHERE tot_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_attendance WHERE tot_id IN (${CODES})`);
  await pool.query(`DELETE FROM tot_training_sessions WHERE tot_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZTR%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZTR%'");
}
const fx = {};
async function setup() {
  await cleanup();
  const cred = async (code) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', 'supervisor', 'active', FALSE)", [code])).insertId;
  fx.group = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZTR Group')")).insertId;
  fx.mt = await cred("ZZTRMT");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZTR MT', 'primary', ?)", [fx.mt, fx.group]);
  fx.tot = await cred("ZZTRT1");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZTR ToT', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.group]);
  const session = async (minutes, status, att, partial = null, date = "2026-03-10") => {
    const id = (
      await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status) VALUES (?, ?, 'ZZTR', ?, ?, ?)", [
        fx.tot,
        fx.mt,
        date,
        minutes,
        status,
      ])
    ).insertId;
    await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?)", [id, fx.tot, att, partial, fx.mt]);
  };
  await session(90, "completed", "present");
  await session(60, "completed", "partial", 45);
  await session(60, "cancelled", "present");
  await session(60, "completed", "absent");
  await session(30, "completed", "partial", null);
  await pool.query("INSERT INTO tot_hour_adjustments (tot_id, hours, reason, added_by) VALUES (?, 0.25, 'ZZTR', ?)", [fx.tot, fx.mt]);
}

async function main() {
  await setup();
  const MT = tokenFor(fx.mt);
  const TOT = tokenFor(fx.tot);

  await test("Master Trainer's ToT list: 2.50 h received, 3 sessions attended", async () => {
    const r = await get("/master-trainer/tots", MT);
    const t = r.body.tots.find((x) => x.id === fx.tot);
    assertEqual(r2(t.training_received_hours), 2.5, "hours");
    assertEqual(Number(t.sessions_attended), 3, "attended");
  });
  await test("ToT profile for the Master Trainer: 2.50 h (2.25 sessions + 0.25 adjustment), attended 3, missed 1, 75% -- the cancelled session counts nowhere", async () => {
    const r = await get(`/master-trainer/tots/${fx.tot}`, MT);
    const tr = r.body.trainingReceived;
    assertEqual(r2(tr.sessionHours), 2.25, "session hours");
    assertEqual(r2(tr.adjustmentHours), 0.25, "adjustment");
    assertEqual(r2(tr.totalHours), 2.5, "total");
    assertEqual(tr.sessionsAttended, 3, "attended");
    assertEqual(tr.sessionsMissed, 1, "missed (absent only, not the cancelled one)");
    assertEqual(tr.attendanceRate, 75, "rate");
  });
  await test("the ToT's own dashboard shows the same: 2.50 h, attended 3, missed 1, 75%", async () => {
    const r = await get("/supervisor/me/training-received", TOT);
    assertEqual(r2(r.body.totalHours), 2.5, "total");
    assertEqual(r2(r.body.sessionHours), 2.25, "sessions");
    assertEqual(r.body.sessionsAttended, 3, "attended");
    assertEqual(r.body.sessionsMissed, 1, "missed");
    assertEqual(r.body.attendanceRate, 75, "rate");
  });
  await test("the ToT's breakdown adds up to the same 2.50 h, and no line shows an empty hours value", async () => {
    const r = await get("/supervisor/me/training-received/breakdown", TOT);
    const rows = r.body.breakdown;
    for (const row of rows) if (row.hours === null) throw new Error(`a line has null hours: ${JSON.stringify(row)}`);
    assertEqual(r2(rows.reduce((s, x) => s + Number(x.hours), 0)), 2.5, "sum");
  });

  await cleanup();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => {
  console.error(e);
  try {
    await cleanup();
  } catch {}
  process.exit(1);
});
