// Three Master Trainer dashboard fixes, checked through the real API:
//  1. "Training Activities across your Group" lists a Group Session day
//     ONCE (it listed one row per trainee: 2 days x 9 trainees = 18 rows
//     while the Dashboard said 2), and picks activities by the Group of
//     their trainees, like every other count.
//  2. A trainer's "Attendance" (Trainers table, and the ToT's own
//     "Training delivered" card) is their trainees' attendance on the
//     activities they DELIVERED -- it was the ones they logged.
//  3. An External Trainer's "Sessions delivered" counts the days where they
//     were one of several trainers, each day once.
//
// Real HTTP API + DB on isolated ZZMDC fixtures, removed at the end.
// Run: node tests/mt-dashboard-counts.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000/api";
const P = "ZZMDC";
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
function eq(a, b, m) {
  if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const tok = (id, role = "supervisor") => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      BASE + urlPath,
      { method, headers: { Authorization: `Bearer ${token}`, ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch {}
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const fx = { students: [] };
const ids = `SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`;
const groups = `SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`;
async function wipe() {
  await pool.query(`DELETE FROM session_contributions WHERE occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${ids}))
                      OR session_id IN (SELECT id FROM sessions WHERE supervisor_id IN (${ids}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${ids})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${ids})`);
  await pool.query(`DELETE FROM group_guest_trainers WHERE group_id IN (${groups})`);
  await pool.query(`DELETE FROM guest_trainers WHERE owner_group_id IN (${groups})`);
  await pool.query(`DELETE FROM external_trainers WHERE owner_group_id IN (${groups})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${ids})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${ids})`);
  await pool.query(`DELETE FROM students WHERE id IN (${ids})`);
  await pool.query(`DELETE FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMDC Bernard', 'primary', ?)", [fx.mt, fx.g]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZMDC Ali', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.g]);
  fx.tot2 = await cred(`${P}TOT2`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZMDC Alia', 'in_training', ?, ?)", [fx.tot2, fx.mt, fx.g]);
  // A trainer of another Group, and a trainee of another Group.
  fx.otherMt = await cred(`${P}OMT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMDC Other MT', 'primary', ?)", [fx.otherMt, fx.g2]);
  fx.otherTot = await cred(`${P}OTOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZMDC Outsider', 'in_training', ?, ?)", [fx.otherTot, fx.otherMt, fx.g2]);
  for (let i = 1; i <= 9; i++) {
    const id = await cred(`${P}S${i}`, "trainee");
    fx.students.push(id);
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZMDC Trainee ${i}`, fx.g]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?), (?, ?)", [fx.tot, id, fx.tot2, id, fx.mt, id]);
  }
  fx.foreignStudent = await cred(`${P}FS`, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, 'ZZMDC Foreign Trainee', ?)", [fx.foreignStudent, fx.g2]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.tot, fx.foreignStudent, fx.otherTot, fx.students[0]]);
  fx.ext = (await pool.query("INSERT INTO external_trainers (full_name, name_key, owner_group_id) VALUES ('ZZMDC External Sami', 'zzmdc external sami', ?)", [fx.g])).insertId;
}
const C = {
  mt: (minutes) => ({ providedBySupervisorId: fx.mt, titleCode: "master_trainer", minutes }),
  tot: (minutes) => ({ providedBySupervisorId: fx.tot, titleCode: "tot", minutes }),
  tot2: (minutes) => ({ providedBySupervisorId: fx.tot2, titleCode: "tot", minutes }),
  ext: (minutes) => ({ providedByExternalTrainerId: fx.ext, titleCode: "external_trainer", minutes }),
};
// A Group Session day logged by `who`; attendance: first trainee absent, the rest present.
async function groupDay(who, date, contributions, { mark = true } = {}) {
  const res = await api("POST", "/supervisor/session-occasions", tok(who), { sessionType: "training", title: `ZZMDC ${date}`, date, durationMinutes: 120, ...(contributions ? { contributions } : {}) });
  if (res.status !== 201) throw new Error(`create day ${date}: ${res.status} ${JSON.stringify(res.body)}`);
  if (mark) {
    const att = await api("PUT", `/supervisor/session-occasions/${res.body.occasionId}/attendance`, tok(who), {
      entries: fx.students.map((s, i) => ({ studentId: s, status: i === 0 ? "absent" : "present" })),
    });
    if (att.status !== 200) throw new Error(`attendance ${date}: ${att.status} ${JSON.stringify(att.body)}`);
  }
  return res.body.occasionId;
}
async function standalone(logger, student, date, status, attStatus, extra = {}) {
  const sid = (await pool.query(
    `INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, provided_by_supervisor_id, provided_by_external_trainer_id)
     VALUES (?, ?, 'training', 'ZZMDC single', ?, 60, ?, ?, ?)`,
    [student, logger, date, status, extra.provider || null, extra.external || null]
  )).insertId;
  if (attStatus) {
    await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, ?, ?)", [sid, student, logger, date, attStatus, logger]);
  }
  return sid;
}
const trainersTable = async () => (await api("GET", "/master-trainer/tots", tok(fx.mt))).body;
const rowOf = (t, id) => [...t.tots, ...t.masterTrainers].find((r) => Number(r.id) === id);
const rate = (r) => (r.attendance_rate == null ? null : Number(r.attendance_rate));

(async () => {
  await setup();
  const mt = tok(fx.mt);

  console.log("\n1. Training Activities across your Group");
  // Two past days logged by the ToT, delivered by the Master Trainer
  // (8 of 9 present each), one future day, plus standalone sessions.
  const d1 = await groupDay(fx.tot, "2026-12-08", [C.mt(120)]);
  const d2 = await groupDay(fx.tot, "2026-12-09", [C.mt(120)]);
  const future = await groupDay(fx.mt, "2027-02-02", null, { mark: false });
  const single = await standalone(fx.tot, fx.students[1], "2026-12-10", "completed", "present");
  const cancelled = await standalone(fx.tot, fx.students[2], "2026-12-11", "cancelled", null);
  // Logged by a trainer of another Group for one of THIS Group's trainees: counts here.
  const byOutsider = await standalone(fx.otherTot, fx.students[0], "2026-12-12", "completed", "present");
  // Logged by this Group's ToT for another Group's trainee: not this Group's.
  const foreign = await standalone(fx.tot, fx.foreignStudent, "2026-12-12", "completed", "present");

  const list = (await api("GET", "/master-trainer/sessions", mt)).body.sessions;
  await test("a Group Session day is one row, not one per trainee (2 days x 9 trainees = 2 rows, not 18)", async () => {
    eq(list.filter((s) => s.occasionId === d1).length, 1, "day 1 rows");
    eq(list.filter((s) => s.occasionId === d2).length, 1, "day 2 rows");
    const day = list.find((s) => s.occasionId === d1);
    eq(day.traineeCount, 9, "trainee count");
    eq(day.studentName, "9 trainees", "trainee label");
    eq(day.traineeNames.length, 9, "trainee names, for the search");
    eq(day.status, "completed", "status");
  });
  await test("the list's count = the Dashboard's Training activities logged", async () => {
    const sum = (await api("GET", "/master-trainer/dashboard-summary", mt)).body;
    eq(list.length, sum.activitiesLogged, "list rows vs KPI");
    eq(list.length, 6, "2 past days + 1 future day + single + cancelled + outsider's");
  });
  await test("picked by the trainees' Group: another Group's trainer counts, another Group's trainee doesn't", async () => {
    eq(list.some((s) => s.id === byOutsider), true, "logged by another Group's trainer, for this Group's trainee");
    eq(list.some((s) => s.id === foreign), false, "another Group's trainee");
    const single1 = list.find((s) => s.id === single);
    eq(single1.studentName, "ZZMDC Trainee 2", "a single session keeps its trainee's name");
    eq(single1.traineeCount, 1, "single count");
  });
  await test("status filter works on whole days", async () => {
    const up = (await api("GET", "/master-trainer/sessions?status=scheduled", mt)).body.sessions;
    eq(up.length, 1, "one upcoming day");
    eq(up[0].occasionId, future, "the future day");
    const canc = (await api("GET", "/master-trainer/sessions?status=cancelled", mt)).body.sessions;
    eq(canc.map((s) => s.id).join(), String(cancelled), "the cancelled one");
    const done = (await api("GET", "/master-trainer/sessions?status=completed", mt)).body.sessions;
    eq(done.length, 4, "2 days + single + outsider's");
    const range = (await api("GET", "/master-trainer/sessions?from=2026-12-09&to=2026-12-10", mt)).body.sessions;
    eq(range.length, 2, "date range: day 2 + single");
  });
  await test("newest first, and a Master Trainer of another Group sees none of it", async () => {
    eq(list[0].occasionId, future, "newest first");
    const theirs = (await api("GET", "/master-trainer/sessions", tok(fx.otherMt))).body.sessions;
    eq(theirs.some((s) => s.occasionId === d1 || s.id === single), false, "no leak to another Group");
    eq(theirs.some((s) => s.id === foreign), true, "their own trainee's session is theirs");
  });

  console.log("\n2. Attendance of whoever delivered");
  await test("a day logged by the ToT but delivered by the Master Trainer: the Master Trainer gets its attendance", async () => {
    const t = await trainersTable();
    // MT delivered d1 + d2: 16 of 18 present -> 89%.
    eq(rate(rowOf(t, fx.mt)), Math.round((16 / 18) * 100), "Master Trainer");
    // The ToT delivered the single session (present) and the foreign one (present).
    eq(rate(rowOf(t, fx.tot)), 100, "ToT: only the sessions they delivered");
    eq(rate(rowOf(t, fx.tot2)), null, "a ToT who delivered nothing: —");
    eq(String(rowOf(t, fx.mt).attendance_rate).includes("."), false, "whole number");
  });
  await test("the ToT's own Training delivered card = their Trainers table row", async () => {
    const own = (await api("GET", "/supervisor/me/training-delivered", tok(fx.tot))).body.traineeAttendanceRate;
    eq(own, rate(rowOf(await trainersTable(), fx.tot)), "same number");
    const own2 = (await api("GET", "/supervisor/me/training-delivered", tok(fx.tot2))).body.traineeAttendanceRate;
    eq(own2, null, "nothing delivered");
  });
  await test("a day with several trainers counts for each of them; a provider counts, not the logger", async () => {
    // ToT2 logs a day delivered by the ToT and the Master Trainer together.
    await groupDay(fx.tot2, "2026-12-13", [C.tot(120), C.mt(120)]);
    // ToT2 logs a single session provided by ToT (no list): the provider counts.
    await standalone(fx.tot2, fx.students[3], "2026-12-14", "completed", "absent", { provider: fx.tot });
    const t = await trainersTable();
    eq(rate(rowOf(t, fx.mt)), Math.round((24 / 27) * 100), "Master Trainer: 3 days");
    // ToT: single present + foreign present + 8 of 9 + provider-only absent = 10 of 12.
    eq(rate(rowOf(t, fx.tot)), Math.round((10 / 12) * 100), "ToT");
    eq(rate(rowOf(t, fx.tot2)), null, "ToT2 only logged them");
  });
  await test("an External Trainer's day gives no account its attendance", async () => {
    await groupDay(fx.tot2, "2026-12-15", [C.ext(120)]);
    await standalone(fx.tot2, fx.students[4], "2026-12-15", "completed", "present", { external: fx.ext });
    const t = await trainersTable();
    eq(rate(rowOf(t, fx.tot2)), null, "the logger still gets nothing");
    eq(rate(rowOf(t, fx.mt)), Math.round((24 / 27) * 100), "unchanged");
  });

  console.log("\n3. External Trainers: Sessions delivered");
  const externals = async () => (await api("GET", "/supervisor/external-trainers", mt)).body.externalTrainers.find((e) => e.externalTrainerId === fx.ext);
  await test("as the only trainer of a day and of a single session: 2", async () => {
    eq((await externals()).sessionsDelivered, 2, "day + single");
  });
  await test("as the second trainer of a day: counted", async () => {
    await groupDay(fx.tot, "2026-12-16", [C.tot(120), C.ext(60)]);
    eq((await externals()).sessionsDelivered, 3, "second trainer counts");
  });
  await test("first on a day's trainer list: counted once, not twice", async () => {
    await groupDay(fx.tot, "2026-12-17", [C.ext(60), C.tot2(60)]);
    eq((await externals()).sessionsDelivered, 4, "once");
  });
})()
  .catch((e) => {
    console.error(e);
    results.push({ ok: false });
  })
  .finally(async () => {
    try { await wipe(); } catch (e) { console.error("cleanup", e.message); }
    const ok = results.filter((r) => r.ok).length;
    console.log(`\n${ok}/${results.length} passed`);
    process.exit(ok === results.length ? 0 : 1);
  });
