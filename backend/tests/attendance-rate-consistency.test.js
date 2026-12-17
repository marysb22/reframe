// One attendance rate per person, on every screen.
//
// A trainee's attendance rate (present or partial / all attendance rows) was
// sent with one decimal on the Master Trainer's Trainees list (e.g. 80.5%),
// while the trainee's own page, their ToT's page and the Master Trainer's
// trainee detail show a whole number (80%) -- so the same trainee read
// 80.5% on one screen and 80% on the next. Same for a ToT's row on the
// Trainers table against the ToT's own "Training delivered" card. The two
// Master Trainer list queries now round to a whole number, exactly like the
// rest (Math.round of the exact ratio).
//
// Real HTTP API + DB on isolated ZZAR fixtures, removed at the end.
// Run: node tests/attendance-rate-consistency.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZAR";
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
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
const tok = (id, role = "supervisor") => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
function api(urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + "/api" + urlPath, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on("error", reject);
    req.end();
  });
}

const fx = {};
async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM attendance WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM sessions WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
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
// n attendance rows for one trainee, `attended` of them present/partial
async function attendance(student, tot, n, attended) {
  for (let i = 0; i < n; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    const st = i < attended ? (i % 3 === 0 ? "partial" : "present") : (i % 2 ? "absent" : "excused");
    const sid = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status) VALUES (?, ?, 'training', 'ZZAR', ?, 60, 'completed')", [student, tot, date])).insertId;
    await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)", [sid, student, tot, date, st, st === "partial" ? 30 : null, tot]);
  }
}

(async () => {
  await wipe();
  const g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZAR MT', 'primary', ?)", [fx.mt, g]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZAR ToT', 'in_training', ?, ?)", [fx.tot, fx.mt, g]);
  // 33/41 = 80.49% (was "80.5" on the list, 80 elsewhere); 1/8 = 12.5% (a half)
  for (const [n, total, att] of [[1, 41, 33], [2, 8, 1], [3, 3, 2]]) {
    const st = await cred(`${P}S${n}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [st, `ZZAR Trainee ${n}`, g]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, st, fx.tot, st]);
    await attendance(st, fx.tot, total, att);
    fx[`s${n}`] = { id: st, expect: Math.round((att / total) * 100) };
  }

  await test("each trainee: same whole-number rate on the MT Trainees list, MT trainee detail, ToT's trainee page and their own page", async () => {
    const list = (await api("/master-trainer/trainees", tok(fx.mt))).body;
    const rows = list.trainees || list.students || list;
    for (const k of ["s1", "s2", "s3"]) {
      const { id, expect } = fx[k];
      const row = rows.find((r) => r.id === id);
      eq(Number(row.attendance_rate), expect, `${k} MT list`);
      eq(String(row.attendance_rate).includes("."), false, `${k} MT list has no decimal`);
      eq((await api(`/master-trainer/trainees/${id}`, tok(fx.mt))).body.hours.attendanceRate, expect, `${k} MT detail`);
      eq((await api(`/supervisor/students/${id}`, tok(fx.tot))).body.progress.attendanceRate, expect, `${k} ToT page`);
      eq((await api("/profile/progress", tok(id, "trainee"))).body.attendanceRate, expect, `${k} own page`);
    }
  });

  await test("the ToT's row on the Trainers table = the ToT's own Training delivered attendance", async () => {
    const t = (await api("/master-trainer/tots", tok(fx.mt))).body.tots.find((x) => x.id === fx.tot);
    const own = (await api("/me/training-delivered".replace(/^/, "/supervisor"), tok(fx.tot))).body.traineeAttendanceRate;
    eq(own, Math.round((36 / 52) * 100), "ToT own card (36 of 52)");
    eq(Number(t.attendance_rate), own, "Trainers table row");
    eq(String(t.attendance_rate).includes("."), false, "no decimal");
  });
})().catch((e) => { console.error(e); results.push({ ok: false }); }).finally(async () => {
  try { await wipe(); } catch (e) { console.error("cleanup", e.message); }
  const ok = results.filter((r) => r.ok).length;
  console.log(`\n${ok}/${results.length} passed`);
  process.exit(ok === results.length ? 0 : 1);
});
