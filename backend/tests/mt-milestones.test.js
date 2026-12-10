// Master Trainer -> Insights -> Milestones, end to end: a ToT marks progress
// through the real API (PUT /supervisor/students/:id/milestones/:mid), and
// the Master Trainer's page (GET /master-trainer/milestones) must show it.
// Expected numbers are worked out by hand below; the Admin-defined stages
// are read from the database and never changed (a temporary extra stage is
// added and removed for one case).
//
// Group M: Master Trainer MTM; ToT TM1 (trainees m1 m2 m3), ToT TM2 (m4,
//          whose account is suspended).  Group N: MTN, ToT TN, trainee n1.
// After the ToT updates:
//   m1: all five stages completed
//   m2: stage 1 completed, stage 2 in progress
//   m3: stage 1 in progress, then corrected back to not started
//   m4: stage 1 completed (by TM2)
// Stage 1: 3 of 4 completed (75%), 0 in progress, 1 not started
// Stage 2: 1 of 4 (25%), 1 in progress, 2 not started
// Stages 3-5: 1 of 4 (25%), 0 in progress, 3 not started
// Summary: all completed 1 (m1); in progress 2 (m2, m4); not started 1 (m3);
//          overall 7 completed stages / (4 x 5) = 35%
//
// Run: node tests/mt-milestones.test.js (dev server running)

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
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZMS%'";
async function cleanup() {
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM trainee_milestone_progress WHERE student_id IN (${CODES})`);
  await pool.query("DELETE FROM training_milestones WHERE code LIKE 'zzms_%'");
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZMS%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZMS%'");
}
async function cred(code, role, status = "active") {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, ?)", [code, role, status])).insertId;
}
async function sup(code, type, groupId, primaryId = null) {
  const id = await cred(code, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, ?, ?, ?)", [id, `ZZMS ${code}`, type, primaryId, groupId]);
  return id;
}
async function trainee(code, groupId, supervisorIds, status = "active", lifecycle = "active") {
  const id = await cred(code, "trainee", status);
  await pool.query("INSERT INTO students (id, full_name, group_id, lifecycle_status) VALUES (?, ?, ?, ?)", [id, `ZZMS ${code}`, groupId, lifecycle]);
  for (const s of supervisorIds) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [s, id]);
  return id;
}

async function main() {
  await cleanup();
  const { rows: st } = await pool.query("SELECT id, name_en FROM training_milestones WHERE is_active = TRUE ORDER BY sort_order, id");
  if (st.length !== 5) throw new Error(`expected the 5 Admin-defined stages, found ${st.length}`);
  const S = st.map((r) => Number(r.id));
  fx.m = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMS Group M')")).insertId;
  fx.n = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMS Group N')")).insertId;
  fx.mtm = await sup("ZZMSMTM", "primary", fx.m);
  fx.tm1 = await sup("ZZMSTM1", "in_training", fx.m, fx.mtm);
  fx.tm2 = await sup("ZZMSTM2", "in_training", fx.m, fx.mtm);
  fx.mtn = await sup("ZZMSMTN", "primary", fx.n);
  fx.tn = await sup("ZZMSTN", "in_training", fx.n, fx.mtn);
  fx.m1 = await trainee("ZZMSM1", fx.m, [fx.mtm, fx.tm1]);
  fx.m2 = await trainee("ZZMSM2", fx.m, [fx.mtm, fx.tm1]);
  fx.m3 = await trainee("ZZMSM3", fx.m, [fx.mtm, fx.tm1]);
  fx.m4 = await trainee("ZZMSM4", fx.m, [fx.mtm, fx.tm2], "suspended");
  fx.n1 = await trainee("ZZMSN1", fx.n, [fx.mtn, fx.tn]);
  const T1 = tokenFor(fx.tm1, "supervisor"), T2 = tokenFor(fx.tm2, "supervisor"), TN = tokenFor(fx.tn, "supervisor");
  const MTM = tokenFor(fx.mtm, "supervisor"), MTN = tokenFor(fx.mtn, "supervisor");
  const put = (tok, sid, mid, body) => request("PUT", `/supervisor/students/${sid}/milestones/${mid}`, tok, body);
  const view = async (tok = MTM, qs = "") => (await request("GET", `/master-trainer/milestones${qs}`, tok)).body;

  console.log("No progress recorded yet");
  await test("5 stages, 4 trainees, 0 completed / 0 in progress / 4 not started each, 0%", async () => {
    const v = await view();
    assertEqual(v.stages.length, 5, "stages");
    assertEqual(JSON.stringify(v.stages.map((s) => s.id)), JSON.stringify(S), "Admin's order");
    for (const s of v.stages) assertEqual(JSON.stringify([s.traineeCount, s.completed, s.inProgress, s.notStarted, s.completionPct]), JSON.stringify([4, 0, 0, 4, 0]), s.nameEn);
    assertEqual(v.summary.notStarted, 4, "summary not started");
    assertEqual(v.summary.overallCompletionPct, 0, "overall");
    assertEqual(v.summary.lastUpdatedAt, null, "no update yet");
  });

  console.log("\nToTs update progress through the real API");
  await test("TM1 completes all five stages for m1; m2: stage 1 completed, stage 2 in progress", async () => {
    for (const mid of S) assertEqual((await put(T1, fx.m1, mid, { status: "completed" })).status, 200, `m1 stage ${mid}`);
    assertEqual((await put(T1, fx.m2, S[0], { status: "completed" })).status, 200);
    assertEqual((await put(T1, fx.m2, S[1], { status: "in_progress" })).status, 200);
  });
  await test("m3: stage 1 in progress, then corrected back to not started", async () => {
    assertEqual((await put(T1, fx.m3, S[0], { status: "in_progress" })).status, 200);
    assertEqual((await put(T1, fx.m3, S[0], { status: "not_started" })).status, 200);
  });
  await test("TM2 completes stage 1 for m4 (a trainee whose account is suspended)", async () => {
    assertEqual((await put(T2, fx.m4, S[0], { status: "completed" })).status, 200);
  });
  await test("The Master Trainer sees it straight away: stage 1 3/4 (75%), stage 2 1/4 + 1 in progress, stages 3-5 1/4", async () => {
    const v = await view();
    const by = (i) => v.stages[i];
    assertEqual(JSON.stringify([by(0).completed, by(0).inProgress, by(0).notStarted, by(0).completionPct]), JSON.stringify([3, 0, 1, 75]), "stage 1");
    assertEqual(JSON.stringify([by(1).completed, by(1).inProgress, by(1).notStarted, by(1).completionPct]), JSON.stringify([1, 1, 2, 25]), "stage 2");
    for (const i of [2, 3, 4]) assertEqual(JSON.stringify([by(i).completed, by(i).inProgress, by(i).notStarted, by(i).completionPct]), JSON.stringify([1, 0, 3, 25]), `stage ${i + 1}`);
  });
  await test("Summary: 1 all completed, 2 in progress, 1 not started, overall 35% (7 of 20)", async () => {
    const s = (await view()).summary;
    assertEqual(JSON.stringify([s.allCompleted, s.inProgress, s.notStarted, s.overallCompletionPct]), JSON.stringify([1, 2, 1, 35]));
    assert(s.lastUpdatedAt, "last update set");
  });
  await test("Per trainee: m1 5/5, m2 1/5 at stage 2, m3 0/5, m4 1/5; m4 shown as suspended", async () => {
    const items = (await view()).trainees.items;
    const t = (id) => items.find((x) => x.id === id);
    assertEqual(t(fx.m1).completedStages, 5, "m1");
    assertEqual(t(fx.m1).overall, "all_completed");
    assertEqual(t(fx.m2).completedStages, 1, "m2");
    assertEqual(t(fx.m2).currentStageId, S[1], "m2 is at stage 2");
    assertEqual(t(fx.m2).stages[S[1]].status, "in_progress");
    assertEqual(t(fx.m3).completedStages, 0, "m3");
    assertEqual(t(fx.m3).overall, "not_started", "m3 corrected back");
    assertEqual(t(fx.m4).accountActive, false, "m4 suspended");
  });
  await test("The Dashboard's milestone progress shows the same 35%", async () => {
    const d = (await request("GET", "/master-trainer/dashboard-summary", MTM)).body;
    assertEqual(d.trainingProgress.basis, "milestones");
    assertEqual(d.trainingProgress.value, 35);
  });

  console.log("\nHistory and duplicates");
  await test("Re-saving a completed stage keeps the day it was completed (it used to be reset to now)", async () => {
    await pool.query("UPDATE trainee_milestone_progress SET completed_at = '2024-03-01 10:00:00' WHERE student_id = ? AND milestone_id = ?", [fx.m1, S[0]]);
    const r = await put(T1, fx.m1, S[0], { status: "completed", notes: "re-checked" });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT completed_at, notes FROM trainee_milestone_progress WHERE student_id = ? AND milestone_id = ?", [fx.m1, S[0]]);
    assertEqual(String(rows[0].completed_at).slice(0, 19), "2024-03-01 10:00:00", "kept");
    assertEqual(rows[0].notes, "re-checked", "notes saved");
    assertEqual(String(r.body.completedAt).slice(0, 10), "2024-03-01", "the response returns the real date");
  });
  await test("Un-completing clears the date; completing again sets a new one", async () => {
    await put(T1, fx.m1, S[0], { status: "in_progress" });
    let { rows } = await pool.query("SELECT completed_at FROM trainee_milestone_progress WHERE student_id = ? AND milestone_id = ?", [fx.m1, S[0]]);
    assertEqual(rows[0].completed_at, null, "cleared");
    await put(T1, fx.m1, S[0], { status: "completed" });
    ({ rows } = await pool.query("SELECT completed_at FROM trainee_milestone_progress WHERE student_id = ? AND milestone_id = ?", [fx.m1, S[0]]));
    assert(rows[0].completed_at && String(rows[0].completed_at).slice(0, 4) !== "2024", "a new date");
  });
  await test("Repeated saves leave exactly one row per trainee and stage; 'completed' is logged once per completion", async () => {
    for (let i = 0; i < 3; i++) await put(T1, fx.m2, S[0], { status: "completed" });
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM trainee_milestone_progress WHERE student_id = ? AND milestone_id = ?", [fx.m2, S[0]]);
    assertEqual(Number(rows[0].n), 1, "one row");
    const { rows: logs } = await pool.query(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'milestone_marked_completed' AND entity_id = ? AND JSON_EXTRACT(new_values, '$.milestoneId') = ?",
      [fx.m2, S[0]]
    );
    assertEqual(Number(logs[0].n), 1, "logged once");
  });

  console.log("\nValidation and permissions");
  await test("Invalid status -> 400; unknown stage -> 404; notes over 2000 characters -> 400", async () => {
    assertEqual((await put(T1, fx.m1, S[0], { status: "done" })).status, 400, "status");
    assertEqual((await put(T1, fx.m1, 999999, { status: "completed" })).status, 404, "stage");
    assertEqual((await put(T1, fx.m1, S[0], { status: "completed", notes: "x".repeat(2001) })).status, 400, "notes");
  });
  await test("A ToT can't mark a trainee outside their caseload, or another Group's", async () => {
    assert((await put(T2, fx.m1, S[0], { status: "completed" })).status >= 400, "TM2 on m1");
    assert((await put(TN, fx.m1, S[0], { status: "completed" })).status >= 400, "Group N's ToT on m1");
  });
  await test("The Master Trainer can't mark progress (403), and a trainee can't reach the page (403)", async () => {
    assertEqual((await put(MTM, fx.m3, S[0], { status: "completed" })).status, 403, "Master Trainer");
    assertEqual((await request("GET", "/master-trainer/milestones", tokenFor(fx.m1, "trainee"))).status, 403, "trainee");
    assertEqual((await request("GET", "/master-trainer/milestones", T1)).status, 403, "ToT");
  });
  await test("Group N's Master Trainer sees only N (a groupId in the query changes nothing)", async () => {
    const v = await view(MTN, `?groupId=${fx.m}`);
    assertEqual(v.summary.traineeCount, 1, "N has one trainee");
    assert(!v.trainees.items.some((t) => [fx.m1, fx.m2, fx.m3, fx.m4].includes(t.id)), "no M trainee");
  });
  await test("Bad list parameters -> 400 with a plain message", async () => {
    for (const qs of ["?page=0", "?pageSize=500", "?stageId=1&status=finished", "?stageId=x&status=completed"]) {
      const r = await request("GET", `/master-trainer/milestones${qs}`, MTM);
      assertEqual(r.status, 400, qs);
      assert(r.body && r.body.error && !/select|sql/i.test(r.raw), `${qs}: plain message`);
    }
  });

  console.log("\nThe trainee list");
  await test("Search, stage filter and paging", async () => {
    let v = await view(MTM, "?search=zzmsm2");
    assertEqual(JSON.stringify(v.trainees.items.map((t) => t.id)), JSON.stringify([fx.m2]), "search");
    v = await view(MTM, `?stageId=${S[0]}&status=not_started`);
    assertEqual(JSON.stringify(v.trainees.items.map((t) => t.id)), JSON.stringify([fx.m3]), "who hasn't started stage 1");
    assertEqual(v.stages[0].completed, 3, "a filter never changes the totals");
    v = await view(MTM, "?pageSize=3&page=2");
    assertEqual(v.trainees.total, 4);
    assertEqual(v.trainees.pages, 2);
    assertEqual(v.trainees.items.length, 1, "last page");
  });

  console.log("\nDeactivated stages and transfers");
  await test("A deactivated stage and its progress are left out -- here and on the Dashboard (no more than 100%)", async () => {
    const tmp = (await pool.query("INSERT INTO training_milestones (code, name_en, sort_order, is_active) VALUES ('zzms_old', 'ZZMS old stage', 99, FALSE)")).insertId;
    await pool.query("INSERT INTO trainee_milestone_progress (student_id, milestone_id, status, completed_at) VALUES (?, ?, 'completed', NOW())", [fx.m3, tmp]);
    const v = await view();
    assertEqual(v.stages.length, 5, "still 5 stages");
    const d = (await request("GET", "/master-trainer/dashboard-summary", MTM)).body;
    assertEqual(d.trainingProgress.value, v.summary.overallCompletionPct, "Dashboard = Milestones page");
    assertEqual((await put(T1, fx.m3, tmp, { status: "completed" })).status, 404, "can't be marked");
  });
  await test("A trainee moved to Group N takes their progress: M stage 1 2/3, N stage 1 1/2", async () => {
    await pool.query("UPDATE students SET group_id = ? WHERE id = ?", [fx.n, fx.m4]);
    const m = await view();
    const n = await view(MTN);
    assertEqual(JSON.stringify([m.stages[0].completed, m.stages[0].traineeCount, m.stages[0].completionPct]), JSON.stringify([2, 3, 66.7]), "M");
    assertEqual(JSON.stringify([n.stages[0].completed, n.stages[0].traineeCount, n.stages[0].completionPct]), JSON.stringify([1, 2, 50]), "N");
  });

  console.log("\nUnchanged neighbours");
  await test("The ToT's trainee view, the trainee's own view and Admin's stage list still work", async () => {
    const tv = await request("GET", `/supervisor/students/${fx.m1}/milestones`, T1);
    assertEqual(tv.status, 200, "ToT view");
    assertEqual(tv.body.milestones.length, 5, "5 stages");
    assertEqual(tv.body.completionPct, 100, "m1 100%");
    const own = await request("GET", "/profile/milestones", tokenFor(fx.m2, "trainee"));
    assertEqual(own.status, 200, "trainee view");
    const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
    const adm = await request("GET", "/admin/milestones", tokenFor(adminRows[0].id, "admin"));
    assertEqual(adm.status, 200, "Admin list");
    assert(S.every((id) => JSON.stringify(adm.body).includes(`"id":${id}`)), "Admin still lists the 5 stages");
  });

  // ---- Withdrawn and inactive trainees (approved rule) ---------------------
  // Group L: l1 active, l2 on hold, l3 inactive, l4 withdrawn.
  //   l1: stage 1 completed; l2: stages 1-2 completed;
  //   l3: all five completed; l4: stage 1 completed.
  // Counted: l1, l2 -> stage 1 2/2 (100%), stage 2 1/2 (50%), stages 3-5 0/2;
  //   overall (1 + 2) / (2 x 5) = 30%; all completed 0 (l3 isn't counted).
  console.log("\nWithdrawn and inactive trainees");
  fx.l = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMS Group L')")).insertId;
  fx.mtl = await sup("ZZMSMTL", "primary", fx.l);
  fx.tl = await sup("ZZMSTL", "in_training", fx.l, fx.mtl);
  fx.l1 = await trainee("ZZMSL1", fx.l, [fx.mtl, fx.tl], "active", "active");
  fx.l2 = await trainee("ZZMSL2", fx.l, [fx.mtl, fx.tl], "active", "on_hold");
  fx.l3 = await trainee("ZZMSL3", fx.l, [fx.mtl, fx.tl], "active", "inactive");
  fx.l4 = await trainee("ZZMSL4", fx.l, [fx.mtl, fx.tl], "active", "withdrawn");
  const TL = tokenFor(fx.tl, "supervisor"), MTL = tokenFor(fx.mtl, "supervisor");
  await put(TL, fx.l1, S[0], { status: "completed" });
  await put(TL, fx.l2, S[0], { status: "completed" });
  await put(TL, fx.l2, S[1], { status: "completed" });
  for (const mid of S) await put(TL, fx.l3, mid, { status: "completed" });
  await put(TL, fx.l4, S[0], { status: "completed" });
  const progressRows = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM trainee_milestone_progress WHERE student_id IN (?, ?, ?, ?)", [fx.l1, fx.l2, fx.l3, fx.l4])).rows[0].n);
  const rowsBefore = await progressRows();
  const lView = () => view(MTL);
  const stageNums = (v) => v.stages.map((x) => [x.completed, x.traineeCount, x.completionPct]);

  await test("Only active (and on-hold) trainees count: stage 1 2/2, stage 2 1/2, stages 3-5 0/2; overall 30%", async () => {
    const v = await lView();
    assertEqual(JSON.stringify(stageNums(v)), JSON.stringify([[2, 2, 100], [1, 2, 50], [0, 2, 0], [0, 2, 0], [0, 2, 0]]));
    assertEqual(JSON.stringify([v.summary.traineeCount, v.summary.allTrainees, v.summary.excluded.inactive, v.summary.excluded.withdrawn]), JSON.stringify([2, 4, 1, 1]), "counts shown separately");
    assertEqual(v.summary.allCompleted, 0, "l3's five completed stages aren't counted");
    assertEqual(v.summary.overallCompletionPct, 30, "overall");
  });
  await test("Withdrawn and inactive trainees stay listed, labelled, with their progress", async () => {
    const items = (await lView()).trainees.items;
    assertEqual(items.length, 4, "all four listed");
    const t3 = items.find((x) => x.id === fx.l3), t4 = items.find((x) => x.id === fx.l4);
    assertEqual(JSON.stringify([t3.lifecycleStatus, t3.countsTowardProgress, t3.completedStages]), JSON.stringify(["inactive", false, 5]), "l3");
    assertEqual(JSON.stringify([t4.lifecycleStatus, t4.countsTowardProgress, t4.completedStages]), JSON.stringify(["withdrawn", false, 1]), "l4");
    assertEqual(items.find((x) => x.id === fx.l2).countsTowardProgress, true, "on hold still counts");
  });
  await test("The Dashboard uses the same trainees: 30%", async () => {
    const d = (await request("GET", "/master-trainer/dashboard-summary", MTL)).body;
    assertEqual(JSON.stringify([d.trainingProgress.basis, d.trainingProgress.value]), JSON.stringify(["milestones", 30]));
  });
  await test("Reactivating l3 (through the real status API) brings back its progress: 3 counted, overall 53.3%", async () => {
    assertEqual((await request("PATCH", `/master-trainer/trainees/${fx.l3}/status`, MTL, { status: "active" })).status, 200, "status change");
    const v = await lView();
    assertEqual(JSON.stringify(stageNums(v)), JSON.stringify([[3, 3, 100], [2, 3, 66.7], [1, 3, 33.3], [1, 3, 33.3], [1, 3, 33.3]]));
    assertEqual(v.summary.allCompleted, 1, "l3 now counts");
    assertEqual(v.summary.overallCompletionPct, 53.3, "(1 + 2 + 5) / 15");
    const d = (await request("GET", "/master-trainer/dashboard-summary", MTL)).body;
    assertEqual(d.trainingProgress.value, 53.3, "Dashboard follows");
  });
  await test("Withdrawing a trainee never deletes or changes their progress", async () => {
    const { rows: before } = await pool.query("SELECT milestone_id, status, completed_at FROM trainee_milestone_progress WHERE student_id = ? ORDER BY milestone_id", [fx.l3]);
    assertEqual((await request("PATCH", `/master-trainer/trainees/${fx.l3}/status`, MTL, { status: "withdrawn" })).status, 200);
    const { rows: after } = await pool.query("SELECT milestone_id, status, completed_at FROM trainee_milestone_progress WHERE student_id = ? ORDER BY milestone_id", [fx.l3]);
    assertEqual(JSON.stringify(after), JSON.stringify(before), "l3's rows unchanged");
    assertEqual(await progressRows(), rowsBefore, "no row added or removed in Group L");
    assertEqual((await lView()).summary.overallCompletionPct, 30, "back to 30%");
  });
  await test("Nobody left who counts: no percentage (no division by zero), everyone still listed", async () => {
    for (const id of [fx.l1, fx.l2]) await request("PATCH", `/master-trainer/trainees/${id}/status`, MTL, { status: "inactive" });
    const v = await lView();
    assertEqual(v.summary.traineeCount, 0, "counted");
    assertEqual(v.summary.overallCompletionPct, null, "overall");
    assert(v.stages.every((x) => x.completionPct === null && x.traineeCount === 0), "every stage: no percentage");
    assertEqual(v.trainees.total, 4, "all four still listed");
    const d = (await request("GET", "/master-trainer/dashboard-summary", MTL)).body;
    assert(d.trainingProgress.basis !== "milestones" || d.trainingProgress.value === null, `Dashboard shows no milestone percentage (${JSON.stringify(d.trainingProgress)})`);
    assertEqual(await progressRows(), rowsBefore, "progress kept");
  });
  await test("One trainee's own milestone view (the ToT's) is unaffected by the Group rule: l3 still 100%", async () => {
    const own = await request("GET", `/supervisor/students/${fx.l3}/milestones`, TL);
    assertEqual(own.status, 200);
    assertEqual(own.body.completionPct, 100);
  });

  await cleanup();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${"=".repeat(60)}\n${passed}/${results.length} passed\n${"=".repeat(60)}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
