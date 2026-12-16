// Master Trainers on the Master Trainer's Trainers table.
//
// GET /api/master-trainer/tots returns { tots, masterTrainers }:
//   * tots: the Group's ToTs only, exactly as before (every picker, target
//     and chat list reads it);
//   * masterTrainers: the Group's Master Trainers (co-Master Trainers too,
//     never another Group's), each with
//       - session_count: activities they DELIVERED -- trainee activities
//         (utils/creditedActivities.js, same rule as a ToT's) + ToT-training
//         activities (creditedTotActivityCountSql);
//       - hours_delivered: Individual Hours(person, Group) -- the same number
//         as their own Dashboard "My hours" card (myHoursTotal), trainees +
//         ToT training;
//       - training_received_hours / sessions_attended: null (ToT training is
//         not something a Master Trainer receives).
//
// Real HTTP API + DB on isolated ZZMR fixtures, removed at the end.
// Run: node tests/mt-rows-trainers-table.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZMR";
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
function near(a, b, m) { if (Math.abs(Number(a) - b) > 1e-6) throw new Error(`${m}: expected ${b}, got ${a}`); }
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
    const { rows: occ } = await pool.query("SELECT id FROM session_occasions WHERE supervisor_id IN (?)", [ids]);
    const occIds = occ.map((r) => r.id);
    const { rows: ses } = await pool.query("SELECT id FROM sessions WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    const sesIds = ses.map((r) => r.id);
    const { rows: tocc } = await pool.query("SELECT id FROM tot_session_occasions WHERE master_trainer_id IN (?)", [ids]);
    const toccIds = tocc.map((r) => r.id);
    const { rows: tses } = await pool.query("SELECT id FROM tot_training_sessions WHERE tot_id IN (?) OR master_trainer_id IN (?)", [ids, ids]);
    const tsesIds = tses.map((r) => r.id);
    if (occIds.length) await pool.query("DELETE FROM session_contributions WHERE occasion_id IN (?)", [occIds]);
    if (toccIds.length) await pool.query("DELETE FROM session_contributions WHERE tot_occasion_id IN (?)", [toccIds]);
    if (tsesIds.length) {
      await pool.query("DELETE FROM session_contributions WHERE tot_session_id IN (?)", [tsesIds]);
      await pool.query("DELETE FROM tot_training_attendance WHERE session_id IN (?)", [tsesIds]);
      await pool.query("DELETE FROM tot_training_sessions WHERE id IN (?)", [tsesIds]);
    }
    if (toccIds.length) await pool.query("DELETE FROM tot_session_occasions WHERE id IN (?)", [toccIds]);
    if (sesIds.length) {
      await pool.query("DELETE FROM session_contributions WHERE session_id IN (?)", [sesIds]);
      await pool.query("DELETE FROM attendance WHERE session_id IN (?)", [sesIds]);
      await pool.query("DELETE FROM sessions WHERE id IN (?)", [sesIds]);
    }
    if (occIds.length) await pool.query("DELETE FROM session_occasions WHERE id IN (?)", [occIds]);
    await pool.query("DELETE FROM trainee_hour_adjustments WHERE added_by IN (?) OR student_id IN (?)", [ids, ids]);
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

// A trainee Group Session day for t1 + t2, everyone present, 120 min.
async function day({ loggedBy, trainers = null }) {
  const id = (await pool.query(
    "INSERT INTO session_occasions (supervisor_id, provided_by_supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, ?, 'training', 'ZZMR day', '2026-11-02', 120)",
    [loggedBy, trainers ? trainers[0] : null]
  )).insertId;
  for (const st of [fx.t1, fx.t2]) {
    const s = (await pool.query(
      "INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, session_type, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, ?, 'training', '2026-11-02', 120, 'completed', ?)",
      [st, loggedBy, trainers ? trainers[0] : null, id]
    )).insertId;
    await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, '2026-11-02', 'present', ?)", [s, st, loggedBy, loggedBy]);
  }
  if (trainers) {
    for (const [i, t] of trainers.entries()) {
      await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes, sort_order) VALUES (?, ?, 120, ?)", [id, t, i]);
    }
  }
}

async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other Group')`)).insertId;
  for (const [k, name, grp] of [["mt1", "ZZMR Master One", fx.g], ["mt2", "ZZMR Master Two", fx.g], ["mt3", "ZZMR Other Master", fx.g2]]) {
    fx[k] = await cred(`${P}${k.toUpperCase()}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx[k], name, grp]);
  }
  for (const [k, name] of [["A", "ZZMR Ali"], ["B", "ZZMR Alia"]]) {
    fx[k] = await cred(`${P}TOT${k}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx[k], name, fx.mt1, fx.g]);
  }
  for (const k of ["t1", "t2"]) {
    fx[k] = await cred(`${P}TR${k}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year, lifecycle_status) VALUES (?, ?, ?, 1, 'active')", [fx[k], `ZZMR ${k}`, fx.g]);
    for (const t of ["A", "B"]) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx[t], fx[k]]);
  }
  const { mt1, mt2, A, B } = fx;

  // Trainee side.
  // 1. Master One logged and gave a day alone (no trainer list): Master One, 2h.
  await day({ loggedBy: mt1 });
  // 2. Master One logged a day that Master Two and Ali gave together: 2h each.
  await day({ loggedBy: mt1, trainers: [mt2, A] });
  // 3. Ali logged a 60-minute session for t1 that Master Two gave: Master Two, 1h.
  const s3 = (await pool.query(
    "INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, session_type, session_date, duration_minutes, status) VALUES (?, ?, ?, 'training', '2026-11-03', 60, 'completed')",
    [fx.t1, A, mt2]
  )).insertId;
  await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, '2026-11-03', 'present', ?)", [s3, fx.t1, A, A]);
  // 4. Master One added 0.5h of training to t1 by hand.
  await pool.query("INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, added_by) VALUES (?, 'training', 0.50, 'ZZMR', ?)", [fx.t1, mt1]);

  // ToT side.
  // 5. Master One's 90-minute Group ToT day for Ali + Alia, only Ali came: Master One, 1.5h.
  const o5 = (await pool.query(
    "INSERT INTO tot_session_occasions (master_trainer_id, title, session_date, duration_minutes) VALUES (?, 'ZZMR ToT day', '2026-11-04', 90)",
    [mt1]
  )).insertId;
  for (const [t, st] of [[A, "present"], [B, "absent"]]) {
    const ts = (await pool.query(
      "INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, 'ZZMR ToT day', '2026-11-04', 90, 'completed', ?)",
      [t, mt1, o5]
    )).insertId;
    await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, ?, ?)", [ts, t, st, mt1]);
  }
  // 6. Master One logged a 60-minute ToT session for Alia that Master Two gave: Master Two, 1h.
  const ts6 = (await pool.query(
    "INSERT INTO tot_training_sessions (tot_id, master_trainer_id, title, session_date, duration_minutes, status) VALUES (?, ?, 'ZZMR ToT one', '2026-11-05', 60, 'completed')",
    [B, mt1]
  )).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts6, B, mt1]);
  await pool.query("INSERT INTO session_contributions (tot_session_id, supervisor_id, minutes, sort_order) VALUES (?, ?, 60, 0)", [ts6, mt2]);
}

// Expected, by hand from the list above:
//   Master One: activities 1 (day 1) + 1 (ToT day 5) = 2; hours 2 + 0.5 + 1.5 = 4 (trainees 2.5, ToTs 1.5)
//   Master Two: activities 2 (day 2, session 3) + 1 (ToT session 6) = 3; hours 2 + 1 + 1 = 4 (trainees 3, ToTs 1)
//   Ali: activities 1 (day 2), hours delivered 2, received 1.5 | Alia: activities 0, delivered 0, received 1
async function run() {
  await setup();
  const r = await api("GET", "/master-trainer/tots", tok(fx.mt1));

  await test("ToTs list is still the Group's ToTs only", async () => {
    eq(r.status, 200, "status");
    const ids = r.body.tots.map((t) => Number(t.id)).sort((a, b) => a - b);
    eq(JSON.stringify(ids), JSON.stringify([fx.A, fx.B].sort((a, b) => a - b)), "tots ids");
    for (const t of r.body.tots) eq(t.supervisor_type, "in_training", `type of ${t.full_name}`);
  });

  await test("Every Master Trainer of the Group is listed (co-Master Trainers too), no other Group's", async () => {
    const ids = r.body.masterTrainers.map((t) => Number(t.id)).sort((a, b) => a - b);
    eq(JSON.stringify(ids), JSON.stringify([fx.mt1, fx.mt2].sort((a, b) => a - b)), "masterTrainers ids");
  });

  const mt = (id) => r.body.masterTrainers.find((t) => Number(t.id) === id);
  const tot = (id) => r.body.tots.find((t) => Number(t.id) === id);

  await test("Master Trainer rows: activities they delivered, trainees + ToTs", async () => {
    eq(mt(fx.mt1).session_count, 2, "Master One activities");
    eq(mt(fx.mt1).trainee_activity_count, 1, "Master One trainee activities");
    eq(mt(fx.mt1).tot_activity_count, 1, "Master One ToT activities");
    eq(mt(fx.mt2).session_count, 3, "Master Two activities");
    eq(mt(fx.mt2).trainee_activity_count, 2, "Master Two trainee activities");
    eq(mt(fx.mt2).tot_activity_count, 1, "Master Two ToT activities");
  });

  await test("Master Trainer rows: hours delivered, trainees + ToTs; nothing received", async () => {
    near(mt(fx.mt1).hours_delivered, 4, "Master One hours");
    near(mt(fx.mt1).trainee_hours_delivered, 2.5, "Master One trainee hours");
    near(mt(fx.mt1).tot_training_hours_delivered, 1.5, "Master One ToT hours");
    near(mt(fx.mt2).hours_delivered, 4, "Master Two hours");
    near(mt(fx.mt2).trainee_hours_delivered, 3, "Master Two trainee hours");
    near(mt(fx.mt2).tot_training_hours_delivered, 1, "Master Two ToT hours");
    for (const id of [fx.mt1, fx.mt2]) {
      eq(mt(id).training_received_hours, null, "received");
      eq(mt(id).sessions_attended, null, "attended");
    }
  });

  await test("A Master Trainer's row matches their own Dashboard 'My hours' and 'My Hours by Group'", async () => {
    for (const id of [fx.mt1, fx.mt2]) {
      const d = await api("GET", "/master-trainer/dashboard-summary", tok(id));
      eq(d.status, 200, "summary status");
      near(mt(id).hours_delivered, Number(d.body.myHoursTotal), `My hours, ${id}`);
      const g = await api("GET", "/master-trainer/my-hours-by-group", tok(id));
      const line = g.body.groups.find((x) => Number(x.groupId) === fx.g);
      near(mt(id).hours_delivered, Number(line.total), `My Hours by Group, ${id}`);
    }
  });

  await test("Master Trainer trainee hours match the ToT rows' own formula (same table, same rule)", async () => {
    const sum = (t) => (t.hoursByType || []).reduce((s, x) => s + Number(x.hours || 0), 0);
    for (const id of [fx.mt1, fx.mt2]) near(sum(mt(id)), mt(id).trainee_hours_delivered, `trainee formula, ${id}`);
  });

  await test("ToT rows are unchanged: activities, delivered and received hours", async () => {
    const sum = (t) => (t.hoursByType || []).reduce((s, x) => s + Number(x.hours || 0), 0);
    eq(Number(tot(fx.A).session_count), 1, "Ali activities");
    near(sum(tot(fx.A)), 2, "Ali delivered");
    near(tot(fx.A).training_received_hours, 1.5, "Ali received");
    eq(Number(tot(fx.B).session_count), 0, "Alia activities");
    near(sum(tot(fx.B)), 0, "Alia delivered");
    near(tot(fx.B).training_received_hours, 1, "Alia received");
  });

  await test("Both Master Trainers of the Group see the same table", async () => {
    const r2 = await api("GET", "/master-trainer/tots", tok(fx.mt2));
    eq(JSON.stringify(r2.body), JSON.stringify(r.body), "same answer");
  });

  await test("A ToT can't read the Trainers table", async () => {
    eq((await api("GET", "/master-trainer/tots", tok(fx.A))).status, 403, "status");
  });

}

run()
  .catch((err) => {
    console.error("Suite crashed:", err);
    results.push({ name: "suite", ok: false });
  })
  .finally(async () => {
    try { await wipe(); } catch (e) { console.error("cleanup failed:", e.message); }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed}/${results.length} passed`);
    if (typeof pool.end === "function") await pool.end().catch(() => {});
    process.exit(passed === results.length ? 0 : 1);
  });
