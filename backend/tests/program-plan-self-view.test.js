// "My Program Plan" + renaming an hour type.
//
//  * A trainee sees their own progress on their Group's Program Plan
//    (GET /api/profile/program-plan); a Trainer (ToT) sees theirs on the ToT
//    plan (GET /api/supervisor/program-plan/mine). Same numbers as the Master
//    Trainer's view of that person, nothing about anyone else, always the
//    caller's own row and Group.
//  * A Master Trainer or ToT renames an hour type
//    (PATCH /api/supervisor/hour-types/:code { label }): only the name
//    changes -- the code stays, so every hour logged and every plan
//    requirement keeps counting exactly as before.
//
// Real HTTP API + DB on isolated ZZMP fixtures, removed at the end.
// Run: node tests/program-plan-self-view.test.js (dev server running, migration 053 applied)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { shiftDate } = require(path.join(__dirname, "..", "src", "utils", "weekPeriod"));

const BASE = "http://localhost:3000";
const P = "ZZMP";
const KIND = "zzmp_app"; // a test-only hour type, removed at the end
const KIND2 = "zzmp_other";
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
function assert(c, m) { if (!c) throw new Error(m || "assertion failed"); }
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
const tok = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const h = {};
    if (token) h.Authorization = `Bearer ${token}`;
    let data = null;
    if (body !== undefined) {
      data = Buffer.from(JSON.stringify(body));
      h["Content-Type"] = "application/json";
      h["Content-Length"] = data.length;
    }
    const req = http.request(BASE + "/api" + urlPath, { method, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const fx = {};
const T = {};

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  const { rows: g } = await pool.query(`SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`);
  const gids = g.map((r) => r.id);
  if (gids.length) await pool.query("DELETE FROM program_plan_items WHERE group_id IN (?)", [gids]);
  if (ids.length) {
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM attendance WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM training_hours WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM trainee_hour_adjustments WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM sessions WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM tot_training_attendance WHERE tot_id IN (?)", [ids]);
    await pool.query("DELETE FROM tot_training_sessions WHERE tot_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  if (gids.length) await pool.query("DELETE FROM trainer_groups WHERE id IN (?)", [gids]);
  await pool.query("DELETE FROM hour_types WHERE code IN (?, ?) OR code LIKE 'zzmp\\_%'", [KIND, KIND2]);
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function session(studentId, type, date, minutes) {
  const s = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, session_date, duration_minutes, status) VALUES (?, ?, ?, ?, ?, 'completed')", [studentId, fx.tot, type, date, minutes])).insertId;
  await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, 'present', ?)", [s, studentId, fx.tot, date, fx.tot]);
}

async function setup() {
  await wipe();
  const { rows: [c] } = await pool.query("SELECT CURDATE() AS t");
  fx.today = String(c.t).slice(0, 10);
  const ago = (n) => shiftDate(fx.today, -n);
  await pool.query("INSERT INTO hour_types (code, label, is_active, is_primary, sort_order) VALUES (?, 'ZZMP App', 1, 0, 90), (?, 'ZZMP Other', 1, 0, 91)", [KIND, KIND2]);
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group Two')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMP Araxi', 'primary', ?)", [fx.mt, fx.g]);
  fx.mtB = await cred(`${P}MTB`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMP Boris', 'primary', ?)", [fx.mtB, fx.g2]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id, training_start_date) VALUES (?, 'ZZMP Rana', 'in_training', ?, ?, ?)", [fx.tot, fx.mt, fx.g, ago(100)]);
  fx.totB = await cred(`${P}TOTB`, "supervisor"); // a ToT in the other Group
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id, training_start_date) VALUES (?, 'ZZMP Sami', 'in_training', ?, ?, ?)", [fx.totB, fx.mtB, fx.g2, ago(30)]);
  // Amal: started 400 days ago (now in Year 2). Bilal: no start date. Nour: in the other Group (no plan there). Omar: no Group.
  const tr = [["a", "ZZMP Amal", fx.g, ago(400)], ["b", "ZZMP Bilal", fx.g, null], ["n", "ZZMP Nour", fx.g2, ago(30)], ["o", "ZZMP Omar", null, ago(30)]];
  for (const [k, name, group, start] of tr) {
    fx[k] = await cred(`${P}TR${k.toUpperCase()}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year, training_start_date, lifecycle_status) VALUES (?, ?, ?, 1, ?, 'active')", [fx[k], name, group, start]);
  }
  // Amal, Year 1: 10 h training + 3 h of the test kind; Year 2: 3 h training.
  await session(fx.a, "training", ago(390), 360);
  await session(fx.a, "training", ago(380), 240);
  await session(fx.a, KIND, ago(370), 180);
  await session(fx.a, "training", ago(20), 180);
  // Bilal (no start date -> everything in Year 1): 2 h training.
  await session(fx.b, "training", ago(5), 120);
  // Rana (ToT): 5 h of ToT training received.
  const ts = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, session_date, duration_minutes, status) VALUES (?, ?, ?, 300, 'completed')", [fx.tot, fx.mt, ago(40)])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts, fx.tot, fx.mt]);
  for (const k of ["mt", "mtB", "tot", "totB"]) T[k] = tok(fx[k], "supervisor");
  for (const k of ["a", "b", "n", "o"]) T[k] = tok(fx[k], "trainee");
}

async function savePlan(aud, year, items) {
  const plan = (await api("GET", `/master-trainer/program-plan?audience=${aud}`, T.mt)).body;
  const r = await api("PUT", `/master-trainer/program-plan/${aud}/${year}`, T.mt, { baseVersion: plan.years[year - 1].version, items });
  if (r.status !== 200) throw new Error(`plan save failed: ${JSON.stringify(r.body)}`);
}
// The Master Trainer's own view of one person, reduced to what the person sees.
async function mtView(aud, id) {
  const r = await api("GET", `/master-trainer/program-plan/progress/${aud}/${id}`, T.mt);
  const p = r.body.person;
  return JSON.stringify({
    overallPct: p.overallPct, expectedPct: p.expectedPct, status: p.status, currentYear: p.currentYear, startDate: p.startDate, need: p.need,
    years: p.years.map((y) => ({ year: y.year, set: y.set, pct: y.pct, items: y.items.map((i) => ({ title: i.title, hourKind: i.hourKind, required: i.required, done: i.done })) })),
  });
}
const selfShape = (b) => JSON.stringify({ overallPct: b.overallPct, expectedPct: b.expectedPct, status: b.status, currentYear: b.currentYear, startDate: b.startDate, need: b.need, years: b.years });
const ALLOWED_KEYS = ["supported", "planned", "today", "hourKinds", "startDate", "currentYear", "overallPct", "expectedPct", "status", "need", "years"].sort().join(",");

async function main() {
  console.log("Setting up ZZMP fixtures...");
  await setup();

  console.log("\nMy Program Plan -- before any plan");
  await test("trainee: no plan yet -> planned false, nothing else made up", async () => {
    const r = await api("GET", "/profile/program-plan", T.a);
    eq(r.status, 200, "status");
    eq(r.body.supported + "|" + r.body.planned, "true|false", "flags");
    eq(r.headers["cache-control"], "no-store", "not cached");
  });
  await test("trainee without a Group -> noGroup (the box stays hidden)", async () => {
    const r = await api("GET", "/profile/program-plan", T.o);
    eq(r.status + "|" + r.body.noGroup, "200|true", "noGroup");
  });

  console.log("\nMy Program Plan -- with a plan");
  await savePlan("trainee", 1, [{ title: "Foundation", hourKind: "training", requiredHours: 8 }, { title: "Skills", hourKind: "training", requiredHours: 6 }, { title: "App work", hourKind: KIND, requiredHours: 4 }]);
  await savePlan("trainee", 2, [{ title: "Advanced", hourKind: "training", requiredHours: 10 }]);
  await savePlan("tot", 1, [{ title: "ToT basics", hourKind: "tot_training", requiredHours: 10 }]);

  let amal;
  await test("Amal sees exactly what her Master Trainer sees for her", async () => {
    const r = await api("GET", "/profile/program-plan", T.a);
    eq(r.status, 200, "status");
    amal = r.body;
    eq(selfShape(amal), await mtView("trainee", fx.a), "same numbers");
    eq(amal.planned + "|" + amal.currentYear, "true|2", "planned, Year 2");
  });
  await test("...and the numbers are right: Year 1 13/18, Year 2 3/10, 3 h of the test kind", async () => {
    const y1 = amal.years[0];
    eq(y1.items.map((i) => `${i.title}:${i.done}/${i.required}`).join(","), "Foundation:8/8,Skills:2/6,App work:3/4", "Year 1");
    eq(amal.years[1].items[0].done + "|" + amal.years[1].pct, "3|30", "Year 2");
    eq(amal.need.year + "|" + amal.need.hours, "2|7", "still needed this year");
  });
  await test("only her own numbers: no ids, names or Group lists in the answer", async () => {
    eq(Object.keys(amal).sort().join(","), ALLOWED_KEYS, "keys");
    const s = JSON.stringify(amal);
    assert(!s.includes("ZZMP Bilal") && !s.includes("ZZMP Amal") && !s.includes('"id"') && !s.includes("counted"), s);
  });
  await test("no start date: Bilal's hours all count in Year 1, same as the Master Trainer's view", async () => {
    const r = await api("GET", "/profile/program-plan", T.b);
    eq(selfShape(r.body), await mtView("trainee", fx.b), "same numbers");
    eq(r.body.startDate + "|" + r.body.currentYear + "|" + r.body.years[0].items[0].done, "null|null|2", "Year 1");
  });
  await test("a trainee can't ask for someone else (no id is read from the request)", async () => {
    const r = await api("GET", `/profile/program-plan?studentId=${fx.b}&id=${fx.b}`, T.a);
    eq(selfShape(r.body), selfShape(amal), "still Amal's own");
  });
  await test("a trainee in another Group sees that Group's plan only (none there)", async () => {
    const r = await api("GET", "/profile/program-plan", T.n);
    eq(r.status + "|" + r.body.planned, "200|false", "other Group");
  });

  console.log("\nMy Program Plan -- ToT");
  await test("Rana (ToT) sees exactly what her Master Trainer sees for her: 5/10 h", async () => {
    const r = await api("GET", "/supervisor/program-plan/mine", T.tot);
    eq(r.status, 200, JSON.stringify(r.body));
    eq(selfShape(r.body), await mtView("tot", fx.tot), "same numbers");
    eq(r.body.years[0].items[0].done + "|" + r.body.years[0].pct, "5|50", "ToT Year 1");
    eq(Object.keys(r.body).sort().join(","), ALLOWED_KEYS, "keys");
  });
  await test("a ToT in another Group gets that Group's plan only (none there)", async () => {
    const r = await api("GET", "/supervisor/program-plan/mine", T.totB);
    eq(r.status + "|" + r.body.planned, "200|false", "other Group");
  });

  console.log("\nWho can open what");
  await test("Master Trainer: no ToT plan of her own (403)", async () => {
    eq((await api("GET", "/supervisor/program-plan/mine", T.mt)).status, 403, "MT");
  });
  await test("a trainee can't open the ToT endpoint; a ToT can't open the trainee one", async () => {
    eq((await api("GET", "/supervisor/program-plan/mine", T.a)).status, 403, "trainee -> ToT");
    eq((await api("GET", "/profile/program-plan", T.tot)).status, 403, "ToT -> trainee");
  });
  await test("no token: 401 on both", async () => {
    eq((await api("GET", "/profile/program-plan")).status, 401, "trainee endpoint");
    eq((await api("GET", "/supervisor/program-plan/mine")).status, 401, "ToT endpoint");
  });

  console.log("\nRenaming an hour type");
  await test("Master Trainer renames it: the name changes, the code stays, an audit row is written", async () => {
    const r = await api("PATCH", `/supervisor/hour-types/${KIND}`, T.mt, { label: "  ZZMP   Application  Hours " });
    eq(r.status, 200, JSON.stringify(r.body));
    eq(r.body.code + "|" + r.body.label, `${KIND}|ZZMP Application Hours`, "answer (spaces tidied)");
    const { rows } = await pool.query("SELECT code, label FROM hour_types WHERE code = ?", [KIND]);
    eq(rows[0].label, "ZZMP Application Hours", "stored");
    const { rows: a } = await pool.query("SELECT old_values, new_values FROM audit_logs WHERE actor_id = ? AND action = 'hour type renamed'", [fx.mt]);
    eq(a.length, 1, "audit row");
    const ov = typeof a[0].old_values === "string" ? JSON.parse(a[0].old_values) : a[0].old_values;
    eq(ov.label, "ZZMP App", "old name kept in the audit log");
  });
  await test("every hour still counts: Amal's progress is the same after the rename, with the new name", async () => {
    const r = await api("GET", "/profile/program-plan", T.a);
    eq(selfShape(r.body), selfShape(amal), "same progress");
    eq(r.body.hourKinds.find((k) => k.code === KIND).label, "ZZMP Application", "new name in the plan (without 'Hours')");
  });
  await test("the new name shows in the plan's dropdown and in every hour-type list", async () => {
    const plan = (await api("GET", "/master-trainer/program-plan?audience=trainee", T.mt)).body;
    eq(plan.hourKinds.find((k) => k.code === KIND).label, "ZZMP Application", "plan dropdown");
    const pub = (await api("GET", "/profile/hour-types", T.a)).body.hourTypes.find((h) => h.code === KIND);
    eq(pub.label, "ZZMP Application Hours", "profile list");
  });
  await test("a ToT can rename too (same shared list)", async () => {
    eq((await api("PATCH", `/supervisor/hour-types/${KIND2}`, T.tot, { label: "ZZMP Other Two" })).status, 200, "ToT rename");
  });
  await test("refused: empty, only spaces, not text, null, too long (61) -- nothing changes", async () => {
    for (const label of ["", "   ", 5, null, { a: 1 }, ["x"], "x".repeat(61)]) {
      const r = await api("PATCH", `/supervisor/hour-types/${KIND}`, T.mt, { label });
      eq(r.status, 400, `label ${JSON.stringify(label)}`);
    }
    eq((await pool.query("SELECT label FROM hour_types WHERE code = ?", [KIND])).rows[0].label, "ZZMP Application Hours", "unchanged");
  });
  await test("60 characters is fine", async () => {
    const r = await api("PATCH", `/supervisor/hour-types/${KIND2}`, T.mt, { label: "ZZMP " + "y".repeat(55) });
    eq(r.status, 200, JSON.stringify(r.body));
  });
  await test("refused: a name another type already has (any case) -- 409", async () => {
    const r = await api("PATCH", `/supervisor/hour-types/${KIND2}`, T.mt, { label: "zzmp application HOURS" });
    eq(r.status, 409, JSON.stringify(r.body));
  });
  await test("keeping its own name (or changing only its case) is allowed", async () => {
    eq((await api("PATCH", `/supervisor/hour-types/${KIND}`, T.mt, { label: "ZZMP Application Hours" })).status, 200, "same");
    eq((await api("PATCH", `/supervisor/hour-types/${KIND}`, T.mt, { label: "ZZMP application hours" })).status, 200, "case");
  });
  await test("HTML in a name is stored as plain text (pages escape it)", async () => {
    const r = await api("PATCH", `/supervisor/hour-types/${KIND2}`, T.mt, { label: "ZZMP <img src=x onerror=alert(1)>" });
    eq(r.status, 200, "saved");
    eq((await pool.query("SELECT label FROM hour_types WHERE code = ?", [KIND2])).rows[0].label, "ZZMP <img src=x onerror=alert(1)>", "as typed");
  });
  await test("unknown code -> 404; a trainee can't rename (403); no token (401)", async () => {
    eq((await api("PATCH", "/supervisor/hour-types/zzmp_nope", T.mt, { label: "X" })).status, 404, "unknown");
    eq((await api("PATCH", `/supervisor/hour-types/${KIND}`, T.a, { label: "X" })).status, 403, "trainee");
    eq((await api("PATCH", `/supervisor/hour-types/${KIND}`, null, { label: "X" })).status, 401, "no token");
  });
  await test("switching a type on/off still works as before (no label sent)", async () => {
    eq((await api("PATCH", `/supervisor/hour-types/${KIND2}`, T.mt, { isActive: false })).status, 200, "off");
    eq((await api("PATCH", `/supervisor/hour-types/${KIND2}`, T.mt, { isActive: true })).status, 200, "on");
  });
  await test("adding a type: a name over 60 characters is refused (400), not a server error", async () => {
    const r = await api("POST", "/supervisor/hour-types", T.mt, { label: "ZZMP " + "z".repeat(60), code: "zzmp_long" });
    eq(r.status, 400, JSON.stringify(r.body));
    const ok = await api("POST", "/supervisor/hour-types", T.mt, { label: "  ZZMP   New ", code: "zzmp_new" });
    eq(ok.status, 201, JSON.stringify(ok.body));
    eq((await pool.query("SELECT label FROM hour_types WHERE code = 'zzmp_new'")).rows[0].label, "ZZMP New", "tidied");
  });

  console.log("\nCleaning up...");
  await test("Fixtures removed", async () => {
    await wipe();
    const { rows } = await pool.query(`SELECT COUNT(*) n FROM user_credentials WHERE member_code LIKE '${P}%'`);
    eq(Number(rows[0].n), 0, "users");
    const { rows: h } = await pool.query("SELECT COUNT(*) n FROM hour_types WHERE code LIKE 'zzmp\\_%'");
    eq(Number(h[0].n), 0, "hour types");
  });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (typeof pool.end === "function") await pool.end().catch(() => {});
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try { await wipe(); } catch {}
  process.exit(1);
});
