// Training activities count for the trainers who DELIVERED them.
//
// A shared day (several trainers listed on it, session_contributions) counts
// once for each account trainer listed; a day or session someone only
// logged for someone else doesn't count for the person who logged it; a
// legacy record (no trainer list) counts for its provider, or for whoever
// logged it when no provider was set. Same people its hours go to.
//
// Checked on every place a trainer's activity count is shown:
//   * Master Trainer -> Trainers table      GET /api/master-trainer/tots (session_count)
//   * Master Trainer -> Trainer profile     GET /api/master-trainer/tots/:id (stats.training_sessions / supervision_sessions)
//   * ToT dashboard "Training activities conducted"  GET /api/supervisor/me/training-delivered (sessionsConducted)
//
// Real HTTP API + DB on isolated ZZCA fixtures, removed at the end.
// Run: node tests/credited-activities.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZCA";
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
const tok = (id) => jwt.sign({ id, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" });

function api(method, urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + "/api" + urlPath, { method, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const fx = {};

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  const { rows: g } = await pool.query(`SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`);
  const gids = g.map((r) => r.id);
  if (ids.length) {
    const { rows: occ } = await pool.query("SELECT id, series_id FROM session_occasions WHERE supervisor_id IN (?)", [ids]);
    const occIds = occ.map((r) => r.id);
    const seriesIds = [...new Set(occ.map((r) => r.series_id).filter(Boolean))];
    const { rows: ses } = await pool.query("SELECT id FROM sessions WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    const sesIds = ses.map((r) => r.id);
    if (occIds.length) await pool.query("DELETE FROM session_contributions WHERE occasion_id IN (?)", [occIds]);
    if (sesIds.length) {
      await pool.query("DELETE FROM session_contributions WHERE session_id IN (?)", [sesIds]);
      await pool.query("DELETE FROM attendance WHERE session_id IN (?)", [sesIds]);
      await pool.query("DELETE FROM sessions WHERE id IN (?)", [sesIds]);
    }
    if (occIds.length) await pool.query("DELETE FROM session_occasions WHERE id IN (?)", [occIds]);
    if (seriesIds.length) await pool.query("DELETE FROM session_series WHERE id IN (?)", [seriesIds]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  if (gids.length) await pool.query("DELETE FROM trainer_groups WHERE id IN (?)", [gids]);
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}

// A Group Session day for both trainees. trainers: account ids listed on the
// day (session_contributions), or null for a legacy day.
async function day({ loggedBy, provider = null, trainers = null, type = "training", status = "completed", seriesId = null, date = "2026-11-02" }) {
  const id = (await pool.query(
    "INSERT INTO session_occasions (supervisor_id, provided_by_supervisor_id, session_type, title, session_date, duration_minutes, series_id) VALUES (?, ?, ?, 'ZZCA day', ?, 120, ?)",
    [loggedBy, trainers ? trainers[0] : provider, type, date, seriesId]
  )).insertId;
  for (const st of [fx.t1, fx.t2]) {
    const s = (await pool.query(
      "INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, session_type, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, ?, ?, ?, 120, ?, ?)",
      [st, loggedBy, trainers ? trainers[0] : provider, type, date, status, id]
    )).insertId;
    if (status === "completed") {
      await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, 'present', ?)", [s, st, loggedBy, date, loggedBy]);
    }
  }
  if (trainers) {
    for (const [i, t] of trainers.entries()) {
      await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes, sort_order) VALUES (?, ?, 120, ?)", [id, t, i]);
    }
  }
  return id;
}
// A standalone session for one trainee.
async function single({ loggedBy, provider = null, trainers = null, type = "training" }) {
  const s = (await pool.query(
    "INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, session_type, session_date, duration_minutes, status) VALUES (?, ?, ?, ?, '2026-11-03', 60, 'completed')",
    [fx.t1, loggedBy, trainers ? trainers[0] : provider, type]
  )).insertId;
  await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, '2026-11-03', 'present', ?)", [s, fx.t1, loggedBy, loggedBy]);
  if (trainers) {
    for (const [i, t] of trainers.entries()) {
      await pool.query("INSERT INTO session_contributions (session_id, supervisor_id, minutes, sort_order) VALUES (?, ?, 60, ?)", [s, t, i]);
    }
  }
}
async function series(loggedBy, days) {
  const sr = (await pool.query("INSERT INTO session_series (supervisor_id, session_type, title) VALUES (?, 'training', 'ZZCA series')", [loggedBy])).insertId;
  for (const [i, d] of days.entries()) await day({ loggedBy, seriesId: sr, date: `2026-11-1${i}`, ...d });
}

async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZCA Master', 'primary', ?)", [fx.mt, fx.g]);
  for (const [k, name] of [["A", "ZZCA Ali"], ["B", "ZZCA Alia"], ["C", "ZZCA Marie"]]) {
    fx[k] = await cred(`${P}TOT${k}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx[k], name, fx.mt, fx.g]);
  }
  for (const k of ["t1", "t2"]) {
    fx[k] = await cred(`${P}TR${k}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year, lifecycle_status) VALUES (?, ?, ?, 1, 'active')", [fx[k], `ZZCA ${k}`, fx.g]);
    for (const t of ["A", "B", "C"]) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx[t], fx[k]]);
  }
  const { A, B, C, mt } = fx;
  // 1. Shared day: Ali logged it, Ali + Alia + Marie trained on it.
  await day({ loggedBy: A, trainers: [A, B, C] });
  // 2. Ali logged a day that only Alia trained on.
  await day({ loggedBy: A, trainers: [B] });
  // 3. Legacy day Ali logged, no provider set -> Ali.
  await day({ loggedBy: A });
  // 4. Legacy day the Master Trainer logged with Marie as provider -> Marie.
  await day({ loggedBy: mt, provider: C });
  // 5. Legacy standalone session Alia logged -> Alia.
  await single({ loggedBy: B });
  // 6. Standalone session Ali logged, only Marie listed -> Marie.
  await single({ loggedBy: A, trainers: [C] });
  // 7. Two-day Session Ali logged: day 1 Ali, day 2 Alia -> once each.
  await series(A, [{ trainers: [A] }, { trainers: [B] }]);
  // 8. Scheduled (not yet held) shared day: Ali + Marie.
  await day({ loggedBy: A, trainers: [A, C], status: "scheduled" });
  // 9. Supervision day Ali logged, Alia trained.
  await day({ loggedBy: A, trainers: [B], type: "supervision" });
  // 10. Two-day Session Alia logged: day 1 Alia (scheduled), day 2 Marie (held).
  await series(B, [{ trainers: [B], status: "scheduled" }, { trainers: [C] }]);
}

// Expected (by hand from the list above):
//   every activity, any type/status:  Ali 1,3,7,8 = 4 | Alia 1,2,5,7,9,10 = 6 | Marie 1,4,6,8,10 = 5
//   training only:                     Ali 4 | Alia 5 | Marie 5 ; supervision: Alia 1, others 0
//   conducted (held), any type:        Ali 1,3,7 = 3 | Alia 1,2,5,7,9 = 5 | Marie 1,4,6,10 = 4
const EXPECT = {
  all: { A: 4, B: 6, C: 5 },
  training: { A: 4, B: 5, C: 5 },
  supervision: { A: 0, B: 1, C: 0 },
  conducted: { A: 3, B: 5, C: 4 },
};

async function run() {
  await setup();
  const mtTok = tok(fx.mt);

  await test("Master Trainer's Trainers table: each trainer who delivered an activity has it counted, whoever logged it", async () => {
    const r = await api("GET", "/master-trainer/tots", mtTok);
    eq(r.status, 200, "status");
    const by = new Map(r.body.tots.map((t) => [Number(t.id), t]));
    for (const k of ["A", "B", "C"]) eq(Number(by.get(fx[k]).session_count), EXPECT.all[k], `Trainers table, ${k}`);
  });

  await test("Master Trainer's Trainer profile: training and supervision counts per trainer", async () => {
    for (const k of ["A", "B", "C"]) {
      const r = await api("GET", `/master-trainer/tots/${fx[k]}`, mtTok);
      eq(r.status, 200, `status ${k}`);
      eq(Number(r.body.stats.training_sessions), EXPECT.training[k], `training, ${k}`);
      eq(Number(r.body.stats.supervision_sessions), EXPECT.supervision[k], `supervision, ${k}`);
    }
  });

  await test("ToT dashboard 'Training activities conducted': only activities that took place, for each trainer on them", async () => {
    for (const k of ["A", "B", "C"]) {
      const r = await api("GET", "/supervisor/me/training-delivered", tok(fx[k]));
      eq(r.status, 200, `status ${k}`);
      eq(r.body.sessionsConducted, EXPECT.conducted[k], `conducted, ${k}`);
    }
  });

  await test("Hours are unchanged by this: each trainer still gets their own minutes", async () => {
    const r = await api("GET", "/master-trainer/tots", mtTok);
    const by = new Map(r.body.tots.map((t) => [Number(t.id), t]));
    // Held training days/sessions, 2 trainees each but a day counts its duration once:
    //   Ali: day 1 (2h) + day 3 (2h) + series day 1 (2h) = 6
    //   Alia: day 1 (2h) + day 2 (2h) + session 5 (1h) + series day 2 (2h) = 7
    //   Marie: day 1 (2h) + day 4 (2h) + session 6 (1h) + series 10 day 2 (2h) = 7
    eq(Number(by.get(fx.A).training_hours), 6, "Ali training hours");
    eq(Number(by.get(fx.B).training_hours), 7, "Alia training hours");
    eq(Number(by.get(fx.C).training_hours), 7, "Marie training hours");
  });

  await test("A ToT can't read the Master Trainer's Trainer profile", async () => {
    const r = await api("GET", `/master-trainer/tots/${fx.A}`, tok(fx.B));
    if (r.status === 200) throw new Error("a ToT read a Master Trainer route");
  });
}

run()
  .catch((e) => {
    console.error("Suite crashed:", e);
    results.push({ name: "suite", ok: false });
  })
  .finally(async () => {
    try { await wipe(); } catch (e) { console.error("cleanup failed:", e.message); }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed}/${results.length} passed`);
    if (typeof pool.end === "function") await pool.end().catch(() => {});
    process.exit(passed === results.length ? 0 : 1);
  });
