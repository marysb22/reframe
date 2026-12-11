// Several Master Trainers leading the same Group, as equals.
//
// Group G has two Master Trainers, Ali and Mohammad, and Admin adds a third.
// Everything one of them adds (sessions, materials, assignments,
// announcements, meetings, calendar notes) is the Group's work: each of them
// sees it and can manage it. Another Group's Master Trainer and the ToTs
// keep exactly the access they had. Hours stay personal: a session counts
// for the trainer who delivered it, never for the co-Master Trainer who
// only recorded its attendance.
//
// Run: node tests/co-master-trainers.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { teamIds } = require(path.join(__dirname, "..", "src", "utils", "groupTeam"));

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
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZCM%'";
async function cleanup() {
  // Group accounts get internal MTG... codes (not the owner's prefix):
  // give this test's ones the prefix first so the deletes below find them.
  await pool.query(`UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id JOIN user_credentials o ON o.id = l.owner_id
                       SET uc.member_code = CONCAT('ZZCM', 'L', uc.id) WHERE o.member_code LIKE 'ZZCM%' AND uc.member_code NOT LIKE 'ZZCM%'`);
  await pool.query(`DELETE FROM chat_room_messages WHERE room_id IN (SELECT room_id FROM chat_room_members WHERE user_id IN (${CODES}))`);
  await pool.query(`DELETE FROM chat_rooms WHERE id IN (SELECT room_id FROM chat_room_members WHERE user_id IN (${CODES}))`);
  await pool.query(`DELETE FROM chat_room_members WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})
                      OR occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_submissions WHERE assignment_id IN (SELECT id FROM assignments WHERE supervisor_id IN (${CODES}))`);
  await pool.query(`DELETE FROM assignments WHERE supervisor_id IN (${CODES}) OR recipient_supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM assignment_batches WHERE created_by IN (${CODES})`);
  await pool.query(`DELETE FROM learning_materials WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM announcements WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM meetings WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM calendar_events WHERE owner_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type = 'user_credentials' AND entity_id IN (${CODES}))`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZCM%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZCM%'");
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function supervisor(code, name, type, groupId, primaryId = null) {
  const id = await cred(code, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, ?, ?, ?)", [id, name, type, primaryId, groupId]);
  return id;
}
async function trainee(code, name, groupId, supervisorIds) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, name, groupId]);
  for (const s of supervisorIds) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [s, id]);
  return id;
}
async function setup() {
  await cleanup();
  const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
  if (!adminRows.length) throw new Error("No active admin account exists in this DB to borrow");
  fx.admin = adminRows[0].id;
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZCM Group G')")).insertId;
  fx.h = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZCM Group H')")).insertId;
  fx.ali = await supervisor("ZZCMALI", "ZZCM Ali", "primary", fx.g);
  fx.mohammad = await supervisor("ZZCMMOH", "ZZCM Mohammad", "primary", fx.g);
  fx.tot = await supervisor("ZZCMTOT", "ZZCM ToT", "in_training", fx.g, fx.ali);
  fx.s1 = await trainee("ZZCMS1", "ZZCM Trainee 1", fx.g, [fx.ali, fx.mohammad, fx.tot]);
  fx.other = await supervisor("ZZCMOTH", "ZZCM Other MT", "primary", fx.h);
  fx.h1 = await trainee("ZZCMH1", "ZZCM Trainee H1", fx.h, [fx.other]);
  fx.third = await supervisor("ZZCMTHR", "ZZCM Third MT", "primary", null);
}

async function main() {
  console.log("Setting up isolated ZZCM fixtures...\n");
  await setup();
  const admin = tokenFor(fx.admin, "admin");
  const ali = tokenFor(fx.ali, "supervisor");
  const moh = tokenFor(fx.mohammad, "supervisor");
  const tot = tokenFor(fx.tot, "supervisor");
  const other = tokenFor(fx.other, "supervisor");

  console.log("Who counts as a co-Master Trainer");
  await test("teamIds: each Master Trainer of G gets both; a ToT and another Group's Master Trainer only themselves", async () => {
    assertEqual(JSON.stringify(await teamIds(pool, fx.ali)), JSON.stringify([fx.ali, fx.mohammad].sort((a, b) => a - b)), "Ali");
    assertEqual(JSON.stringify(await teamIds(pool, fx.mohammad)), JSON.stringify([fx.ali, fx.mohammad].sort((a, b) => a - b)), "Mohammad");
    assertEqual(JSON.stringify(await teamIds(pool, fx.tot)), JSON.stringify([fx.tot]), "ToT");
    assertEqual(JSON.stringify(await teamIds(pool, fx.other)), JSON.stringify([fx.other]), "other Group");
    assertEqual(JSON.stringify(await teamIds(pool, fx.third)), JSON.stringify([fx.third]), "no Group");
  });

  console.log("\nAdmin: a Group can have several Master Trainers");
  await test("Adding a third Master Trainer to G -> 201 (used to be 409 'already has a Master Trainer')", async () => {
    const r = await request("POST", `/admin/groups/${fx.g}/master-trainer`, admin, { masterTrainerId: fx.third });
    assertEqual(r.status, 201, r.raw);
    const { rows } = await pool.query("SELECT group_id FROM supervisors WHERE id = ?", [fx.third]);
    assertEqual(rows[0].group_id, fx.g, "placed in G");
  });
  await test("The new Master Trainer is linked to every trainee of G", async () => {
    const { rows } = await pool.query("SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?", [fx.third, fx.s1]);
    assertEqual(rows.length, 1);
  });
  await test("GET /admin/groups lists all three Master Trainers of G (masterTrainer = the first)", async () => {
    const r = await request("GET", "/admin/groups", admin);
    const g = r.body.groups.find((x) => x.id === fx.g);
    assertEqual(g.masterTrainers.length, 3, "three");
    assertEqual(JSON.stringify(g.masterTrainers.map((m) => m.id)), JSON.stringify([fx.ali, fx.mohammad, fx.third].sort((a, b) => a - b)), "oldest first");
    assertEqual(g.masterTrainer.id, g.masterTrainers[0].id, "first");
  });
  await test("Creating a new Master Trainer straight into G -> 201", async () => {
    const r = await request("POST", "/admin/trainers", admin, { fullName: "ZZCM Fourth MT", role: "primary", groupId: fx.g, memberCode: "ZZCMFOUR" });
    assertEqual(r.status, 201, r.raw);
    const { rows } = await pool.query("SELECT s.group_id FROM supervisors s JOIN user_credentials uc ON uc.id = s.id WHERE uc.member_code = 'ZZCMFOUR'");
    assertEqual(rows[0].group_id, fx.g);
  });
  await test("The Master Trainer page lists the other Master Trainers of the Group", async () => {
    const r = await request("GET", "/master-trainer/group", ali);
    assertEqual(r.status, 200, r.raw);
    const names = r.body.coMasterTrainers.map((m) => m.full_name).sort();
    assertEqual(JSON.stringify(names), JSON.stringify(["ZZCM Fourth MT", "ZZCM Mohammad", "ZZCM Third MT"]));
  });

  console.log("\nSessions: one adds, the other sees and manages; hours stay with whoever delivered them");
  await test("Ali adds a Group session -> 201", async () => {
    const r = await request("POST", "/master-trainer/group-sessions", ali, { sessionType: "training", title: "ZZCM by Ali", date: "2026-03-10", durationMinutes: 90 });
    assertEqual(r.status, 201, r.raw);
    fx.occ = r.body.occasionId;
    assert(fx.occ, "occasion id");
  });
  await test("Mohammad sees it in his list and can open it; another Group's Master Trainer can't", async () => {
    const list = await request("GET", "/master-trainer/group-sessions", moh);
    assert(list.body.occasions.some((o) => o.id === fx.occ), "in Mohammad's list");
    assertEqual((await request("GET", `/master-trainer/group-sessions/${fx.occ}`, moh)).status, 200, "Mohammad opens it");
    assertEqual((await request("GET", `/master-trainer/group-sessions/${fx.occ}`, other)).status, 404, "other Group");
    const otherList = await request("GET", "/master-trainer/group-sessions", other);
    assert(!otherList.body.occasions.some((o) => o.id === fx.occ), "not in the other Group's list");
  });
  await test("Mohammad records its attendance -> 200; another Group's Master Trainer -> 404", async () => {
    const r = await request("PUT", `/master-trainer/group-sessions/${fx.occ}/attendance`, moh, { entries: [{ studentId: fx.s1, status: "present" }] });
    assertEqual(r.status, 200, r.raw);
    const bad = await request("PUT", `/master-trainer/group-sessions/${fx.occ}/attendance`, other, { entries: [{ studentId: fx.s1, status: "absent" }] });
    assertEqual(bad.status, 404, bad.raw);
  });
  await test("The session stays Ali's: owner and attendance owner unchanged, Mohammad is only the recorder", async () => {
    const { rows: o } = await pool.query("SELECT supervisor_id FROM session_occasions WHERE id = ?", [fx.occ]);
    assertEqual(o[0].supervisor_id, fx.ali, "occasion owner");
    const { rows: a } = await pool.query("SELECT a.supervisor_id, a.recorded_by FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE s.occasion_id = ? AND a.student_id = ?", [fx.occ, fx.s1]);
    assertEqual(a.length, 1, "one attendance row");
    assertEqual(a[0].supervisor_id, fx.ali, "attendance owner");
    assertEqual(a[0].recorded_by, fx.mohammad, "recorded by Mohammad");
  });
  await test("Hours: Ali has the 1.5h in G; Mohammad has none from it", async () => {
    const rA = await request("GET", "/master-trainer/my-hours-by-group?from=2026-03-01&to=2026-03-31", ali);
    const rM = await request("GET", "/master-trainer/my-hours-by-group?from=2026-03-01&to=2026-03-31", moh);
    assertEqual(rA.status, 200, rA.raw);
    const gA = rA.body.groups.find((g) => g.groupId === fx.g);
    assert(gA, "Ali has a G line");
    assertEqual(gA.total, 1.5, "Ali's total");
    const gM = (rM.body.groups || []).find((g) => g.groupId === fx.g);
    assertEqual(gM ? gM.total : 0, 0, "Mohammad's total");
    assertEqual(rM.body.totals.total, 0, "Mohammad overall");
    assert(rA.body.consistent && rM.body.consistent, "both reconcile");
  });
  await test("Mohammad edits it (title) -> 200, and can delete it", async () => {
    const e = await request("PUT", `/master-trainer/group-sessions/${fx.occ}`, moh, { date: "2026-03-10", durationMinutes: 90, title: "ZZCM edited by Mohammad" });
    assertEqual(e.status, 200, e.raw);
    const { rows } = await pool.query("SELECT title, supervisor_id FROM session_occasions WHERE id = ?", [fx.occ]);
    assertEqual(rows[0].title, "ZZCM edited by Mohammad");
    assertEqual(rows[0].supervisor_id, fx.ali, "still Ali's");
    assertEqual((await request("DELETE", `/master-trainer/group-sessions/${fx.occ}`, other)).status, 404, "other Group can't delete");
    assertEqual((await request("DELETE", `/master-trainer/group-sessions/${fx.occ}`, moh)).status, 200, "Mohammad deletes");
  });

  console.log("\nMaterials, assignments, announcements, meetings, notes");
  await test("Ali's material for his trainees: Mohammad sees it (can delete); the ToT and another Group don't", async () => {
    fx.mat = (await pool.query("INSERT INTO learning_materials (supervisor_id, title, material_type, external_url) VALUES (?, 'ZZCM material', 'link', 'https://example.test')", [fx.ali])).insertId;
    const m = await request("GET", "/supervisor/materials", moh);
    const item = m.body.materials.find((x) => x.id === fx.mat);
    assert(item, "Mohammad sees it");
    assertEqual(item.canDelete, true, "Mohammad may delete");
    assert(!(await request("GET", "/supervisor/materials", tot)).body.materials.some((x) => x.id === fx.mat), "ToT doesn't");
    assert(!(await request("GET", "/supervisor/materials", other)).body.materials.some((x) => x.id === fx.mat), "other Group doesn't");
    assertEqual((await request("DELETE", `/supervisor/materials/${fx.mat}`, other)).status, 404, "other can't delete");
    assertEqual((await request("DELETE", `/supervisor/materials/${fx.mat}`, moh)).status, 200, "Mohammad deletes");
  });
  await test("Ali's assignment: Mohammad sees and opens it; the ToT and another Group don't", async () => {
    fx.asg = (await pool.query("INSERT INTO assignments (student_id, supervisor_id, title, status) VALUES (?, ?, 'ZZCM assignment', 'pending')", [fx.s1, fx.ali])).insertId;
    assert((await request("GET", "/supervisor/assignments", moh)).body.assignments.some((a) => a.id === fx.asg), "in Mohammad's list");
    assertEqual((await request("GET", `/supervisor/assignments/${fx.asg}`, moh)).status, 200, "opens");
    assert(!(await request("GET", "/supervisor/assignments", tot)).body.assignments.some((a) => a.id === fx.asg), "ToT doesn't");
    assertEqual((await request("GET", `/supervisor/assignments/${fx.asg}`, other)).status, 404, "other Group");
  });
  await test("Ali's announcement: Mohammad sees and edits it; another Group can't", async () => {
    fx.ann = (await pool.query("INSERT INTO announcements (supervisor_id, title, content) VALUES (?, 'ZZCM news', 'hello')", [fx.ali])).insertId;
    assert((await request("GET", "/supervisor/announcements", moh)).body.announcements.some((a) => a.id === fx.ann), "listed");
    assertEqual((await request("PUT", `/supervisor/announcements/${fx.ann}`, moh, { title: "ZZCM news 2", content: "hi" })).status, 200, "Mohammad edits");
    assertEqual((await request("PUT", `/supervisor/announcements/${fx.ann}`, other, { title: "x", content: "y" })).status, 404, "other Group");
  });
  await test("Ali's meeting: Mohammad sees it", async () => {
    fx.meet = (await pool.query("INSERT INTO meetings (supervisor_id, title, platform, meeting_url) VALUES (?, 'ZZCM meeting', 'zoom', 'https://example.test/m')", [fx.ali])).insertId;
    assert((await request("GET", "/supervisor/meetings", moh)).body.meetings.some((m) => m.id === fx.meet), "listed");
    assert(!(await request("GET", "/supervisor/meetings", other)).body.meetings.some((m) => m.id === fx.meet), "not for another Group");
  });
  await test("Ali's calendar note: Mohammad edits and deletes it; another Group can't", async () => {
    fx.note = (await pool.query("INSERT INTO calendar_events (owner_id, event_type, title, event_date) VALUES (?, 'custom', 'ZZCM note', '2026-03-12')", [fx.ali])).insertId;
    assertEqual((await request("PUT", `/master-trainer/calendar-events/${fx.note}`, other, { title: "x", date: "2026-03-12" })).status, 404, "other Group");
    const e = await request("PUT", `/master-trainer/calendar-events/${fx.note}`, moh, { title: "ZZCM note 2", date: "2026-03-12" });
    assertEqual(e.status, 200, e.raw);
    assertEqual((await request("DELETE", `/master-trainer/calendar-events/${fx.note}`, moh)).status, 200, "Mohammad deletes");
  });

  console.log("\nThe ToT side");
  await test("GET /supervisor/master-trainer lists every Master Trainer of the Group", async () => {
    const r = await request("GET", "/supervisor/master-trainer", tot);
    assertEqual(r.status, 200, r.raw);
    const names = r.body.masterTrainers.map((m) => m.fullName).sort();
    assertEqual(JSON.stringify(names), JSON.stringify(["ZZCM Ali", "ZZCM Fourth MT", "ZZCM Mohammad", "ZZCM Third MT"]));
    assertEqual(r.body.masterTrainer.id, r.body.masterTrainers[0].id, "first kept for older pages");
  });
  await test("The ToT messages Mohammad specifically -> the conversation is with Mohammad, not Ali", async () => {
    const r = await request("POST", "/supervisor/master-trainer/messages", tot, { content: "ZZCM hi Mohammad", masterTrainerId: fx.mohammad });
    assertEqual(r.status, 201, r.raw);
    const { rows } = await pool.query(
      `SELECT m2.user_id FROM chat_room_messages crm JOIN chat_room_members m2 ON m2.room_id = crm.room_id AND m2.user_id <> ?
        WHERE crm.id = ?`,
      [fx.tot, r.body.id]
    );
    assertEqual(rows.length, 1, "one other member");
    assertEqual(rows[0].user_id, fx.mohammad, "Mohammad");
    const g = await request("GET", `/supervisor/master-trainer/messages?masterTrainerId=${fx.mohammad}&peek=1`, tot);
    assert(g.body.messages.some((m) => m.content === "ZZCM hi Mohammad"), "thread with Mohammad");
    const gAli = await request("GET", `/supervisor/master-trainer/messages?masterTrainerId=${fx.ali}&peek=1`, tot);
    assert(!gAli.body.messages.some((m) => m.content === "ZZCM hi Mohammad"), "not in Ali's thread");
  });
  await test("A Master Trainer of another Group can't be addressed -> 404", async () => {
    const r = await request("POST", "/supervisor/master-trainer/messages", tot, { content: "x", masterTrainerId: fx.other });
    assertEqual(r.status, 404, r.raw);
  });
  await test("An assignment to 'the Master Trainer' goes to every active Master Trainer of the Group", async () => {
    const rec = await request("GET", "/supervisor/assignment-recipients", tot);
    assertEqual(rec.body.masterTrainers.length, 4, "four offered");
    const r = await request("POST", "/supervisor/assignments", tot, { title: "ZZCM to MTs", recipients: JSON.stringify({ kind: "master_trainer" }) });
    assertEqual(r.status, 201, r.raw);
    const { rows } = await pool.query("SELECT recipient_supervisor_id FROM assignments WHERE supervisor_id = ? AND title = 'ZZCM to MTs' ORDER BY recipient_supervisor_id", [fx.tot]);
    assertEqual(rows.length, 4, "one copy each");
    assert(rows.some((x) => x.recipient_supervisor_id === fx.mohammad) && rows.some((x) => x.recipient_supervisor_id === fx.ali), "Ali and Mohammad");
  });

  console.log("\nUnassigning a Master Trainer whose ToT reports to them");
  await test("Removing Ali from G -> 200; the ToT now reports to a remaining co-Master Trainer", async () => {
    const r = await request("PATCH", `/admin/trainers/${fx.ali}/group`, admin, { groupId: null });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT primary_supervisor_id FROM supervisors WHERE id = ?", [fx.tot]);
    assert(rows[0].primary_supervisor_id != null && rows[0].primary_supervisor_id !== fx.ali, "re-pointed");
    const { rows: still } = await pool.query("SELECT group_id FROM supervisors WHERE id = ?", [rows[0].primary_supervisor_id]);
    assertEqual(still[0].group_id, fx.g, "to a Master Trainer of G");
  });
  await test("A Group's last Master Trainer with a ToT reporting to them still can't be removed -> 409", async () => {
    await pool.query("UPDATE supervisors SET primary_supervisor_id = ? WHERE id = ?", [fx.other, fx.tot]);
    const r = await request("PATCH", `/admin/trainers/${fx.other}/group`, admin, { groupId: null });
    assertEqual(r.status, 409, r.raw);
    await pool.query("UPDATE supervisors SET primary_supervisor_id = ? WHERE id = ?", [fx.mohammad, fx.tot]);
  });

  console.log("\nReassigning a trainee's ToTs keeps the Master Trainers' own links");
  await test("PATCH /admin/students/:id/tots -> only the ToT links are replaced", async () => {
    const r = await request("PATCH", `/admin/students/${fx.s1}/tots`, admin, { totIds: [fx.tot] });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT supervisor_id FROM supervisor_students WHERE student_id = ?", [fx.s1]);
    const ids = rows.map((x) => x.supervisor_id);
    assert(ids.includes(fx.mohammad), "Mohammad still linked");
    assert(ids.includes(fx.third), "the third Master Trainer still linked");
    assert(ids.includes(fx.tot), "ToT linked");
  });
  await test("PATCH /master-trainer/trainees/:id/tots (by Mohammad) -> same", async () => {
    const r = await request("PATCH", `/master-trainer/trainees/${fx.s1}/tots`, moh, { totIds: [] });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT supervisor_id FROM supervisor_students WHERE student_id = ?", [fx.s1]);
    const ids = rows.map((x) => x.supervisor_id);
    assert(ids.includes(fx.mohammad) && ids.includes(fx.third), "Master Trainers kept");
    assert(!ids.includes(fx.tot), "ToT removed");
  });

  if (process.env.KEEP_FIXTURES !== "1") await cleanup();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${"=".repeat(60)}\n${passed}/${results.length} passed\n${"=".repeat(60)}`);
  await pool.end?.();
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
