// One Master Trainer, one identity, across every Group they lead.
//
// Regression for: the Admin Group page showed a multi-Group Master Trainer
// as "SUP015-G10" (the internal member code of their linked Group account,
// migration 044) while every other page showed "SUP015". The person's
// identity is their main account's member code; a linked Group account's
// own code is internal (never signed in with, never shown).
//
// Covers: the identity shown on every Admin/MT view, one row per person,
// sign-in, Group isolation, IDOR refusals, Guest Trainer candidates and
// association (no duplicate person, no guest in a Group they lead),
// removal, reassignment, a concurrent double-assign, and that nothing here
// changes stored data or merges hours across Groups.
//
// Run: node tests/mt-identity-multi-group.test.js (dev server running, migration 044 applied)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { hashPassword } = require(path.join(__dirname, "..", "src", "utils", "authUtils"));
const { groupMasterTrainers } = require(path.join(__dirname, "..", "src", "utils", "groupTeam"));
const { listGroupGuests } = require(path.join(__dirname, "..", "src", "utils", "guestTrainers"));
const { CURRENT_VERSION } = require(path.join(__dirname, "..", "src", "utils", "trainingMaterialsNotice"));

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

const P = "ZZMI";
const fx = {};
const CODES = `SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`;
const GROUPS = `SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`;
async function cleanup() {
  await pool.query(`DELETE FROM group_guest_trainers WHERE group_id IN (${GROUPS}) OR supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE owner_id IN (${CODES}) OR account_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type = 'user_credentials' AND entity_id IN (${CODES}))`);
  await pool.query(`DELETE FROM training_materials_notice_acceptances WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}
async function cred(code, role, password = "x") {
  const hash = password === "x" ? "x" : await hashPassword(password);
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, ?, ?, 'active', FALSE)", [code, hash, role])).insertId;
}
async function primary(code, name, groupId, password) {
  const id = await cred(code, "supervisor", password);
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [id, name, groupId]);
  await pool.query("INSERT INTO training_materials_notice_acceptances (user_id, notice_version) VALUES (?, ?)", [id, CURRENT_VERSION]);
  return id;
}
async function trainee(code, name, groupId, supervisorIds) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, name, groupId]);
  for (const s of supervisorIds) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [s, id]);
  return id;
}
const group = async (name) => (await pool.query("INSERT INTO trainer_groups (name) VALUES (?)", [`${P} ${name}`])).insertId;

async function setup() {
  await cleanup();
  const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
  if (!adminRows.length) throw new Error("No active admin account exists in this DB to borrow");
  fx.admin = adminRows[0].id;
  fx.groupA = await group("Group A");
  fx.groupB = await group("Group B");
  fx.groupC = await group("Group C");
  fx.groupD = await group("Group D");
  fx.password = "Start-Pass-123";
  fx.mt = await primary(`${P}MT`, `${P} Bernard Test`, fx.groupA, fx.password);
  // Group B already has another Master Trainer -- they will lead it together.
  fx.coMtB = await primary(`${P}COB`, `${P} Co Master B`, fx.groupB);
  fx.otherMt = await primary(`${P}MTC`, `${P} Other MT`, fx.groupC);
  // Same display name as our MT, different person -- must never be merged.
  fx.twin = await primary(`${P}TWIN`, `${P} Bernard Test`, null);
  fx.trA = await trainee(`${P}SA`, `${P} Trainee A`, fx.groupA, [fx.mt]);
  fx.trB = await trainee(`${P}SB`, `${P} Trainee B`, fx.groupB, []);
  fx.trC = await trainee(`${P}SC`, `${P} Trainee C`, fx.groupC, [fx.otherMt]);
}

async function codeOf(id) {
  const { rows } = await pool.query("SELECT member_code FROM user_credentials WHERE id = ?", [id]);
  return rows[0] && rows[0].member_code;
}

async function main() {
  console.log(`Setting up isolated ${P} fixtures...\n`);
  await setup();
  const admin = tokenFor(fx.admin, "admin");
  const owner = tokenFor(fx.mt, "supervisor");
  const OWNER_CODE = `${P}MT`;

  console.log("Root cause: where the -G<groupId> code comes from");
  await test("1. Assigning the MT of Group A to Group B creates a linked Group account coded <owner>-G<groupB>", async () => {
    const r = await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mt });
    assertEqual(r.status, 201, r.raw);
    fx.mtB = r.body.accountId;
    assert(fx.mtB && fx.mtB !== fx.mt, "a separate account");
    assertEqual(await codeOf(fx.mtB), `${OWNER_CODE}-G${fx.groupB}`, "stored internal code");
    // the Group B trainee is now on the Group B account's caseload (set by the assignment itself)
    const { rows } = await pool.query("SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?", [fx.mtB, fx.trB]);
    assertEqual(rows.length, 1, "Group B trainee linked to the Group B account");
  });

  console.log("\nOne identity on every view");
  await test("2. Admin Group page: Group A and Group B both show the owner's code (never -G)", async () => {
    const r = await request("GET", "/admin/groups", admin);
    assertEqual(r.status, 200, r.raw);
    const a = r.body.groups.find((g) => g.id === fx.groupA);
    const b = r.body.groups.find((g) => g.id === fx.groupB);
    assertEqual(a.masterTrainer.member_code, OWNER_CODE, "Group A card");
    const bMine = b.masterTrainers.find((m) => m.id === fx.mtB);
    assert(bMine, "listed in Group B");
    assertEqual(bMine.member_code, OWNER_CODE, "Group B card");
    assertEqual(bMine.full_name, `${P} Bernard Test`, "same name");
    const co = b.masterTrainers.find((m) => m.id === fx.coMtB);
    assertEqual(co.member_code, `${P}COB`, "the co-MT keeps their own code");
    const all = JSON.stringify(r.body.groups.filter((g) => [fx.groupA, fx.groupB].includes(g.id)));
    assert(!all.includes("-G"), "no -G code anywhere in these Groups");
  });
  await test("3. All Trainers list: one row for the person, owner's code, both Groups", async () => {
    const r = await request("GET", `/admin/users?search=${encodeURIComponent(`${P} Bernard`)}&pageSize=50`, admin);
    assertEqual(r.status, 200, r.raw);
    const mine = r.body.users.filter((u) => u.id === fx.mt || u.id === fx.mtB);
    assertEqual(mine.length, 1, "one row for the person");
    assertEqual(mine[0].memberCode, OWNER_CODE, "code");
    assertEqual((mine[0].otherGroups || []).map((g) => g.groupName).join(), `${P} Group B`, "other Group");
    assert(r.body.users.some((u) => u.id === fx.twin), "the same-named different person is a separate row");
  });
  await test("4. Admin trainee profile (Group B trainee): their Master Trainer shows the owner's code", async () => {
    const r = await request("GET", `/admin/students/${fx.trB}/profile`, admin);
    assertEqual(r.status, 200, r.raw);
    const m = (r.body.masterTrainers || []).find((x) => Number(x.id) === fx.mtB);
    assert(m, JSON.stringify(r.body.masterTrainers));
    assertEqual(m.memberCode, OWNER_CODE, "code");
  });
  await test("5. Co-Master Trainer's My Group view shows the owner's code", async () => {
    const r = await request("GET", "/master-trainer/group", tokenFor(fx.coMtB, "supervisor"));
    assertEqual(r.status, 200, r.raw);
    const m = r.body.coMasterTrainers.find((x) => Number(x.id) === fx.mtB);
    assert(m, JSON.stringify(r.body.coMasterTrainers));
    assertEqual(m.member_code, OWNER_CODE, "code");
  });
  await test("6. groupMasterTrainers (weekly-report reviewers) returns the owner's code", async () => {
    const rows = await groupMasterTrainers(pool, fx.groupB);
    const m = rows.find((x) => Number(x.id) === fx.mtB);
    assertEqual(m && m.member_code, OWNER_CODE, "code");
  });
  await test("7. Switching to Group B and /profile/me both report the owner's code", async () => {
    const s = await request("POST", "/auth/switch-group", owner, { accountId: fx.mtB });
    assertEqual(s.status, 200, s.raw);
    assertEqual(s.body.user.memberCode, OWNER_CODE, "switch-group");
    fx.tokenB = s.body.token;
    const me = await request("GET", "/profile/me", fx.tokenB);
    assertEqual(me.status, 200, me.raw);
    assertEqual(me.body.memberCode, OWNER_CODE, "profile/me");
  });

  console.log("\nSign-in, isolation and IDOR");
  await test("8. Sign-in: the owner's code works; the internal -G code never signs in", async () => {
    assertEqual((await request("POST", "/auth/login", null, { memberCode: OWNER_CODE, password: fx.password })).status, 200, "owner code");
    const r = await request("POST", "/auth/login", null, { memberCode: `${OWNER_CODE}-G${fx.groupB}`, password: fx.password });
    assertEqual(r.status, 401, r.raw);
  });
  await test("9. Group isolation: each session sees only its own Group's trainees", async () => {
    const a = await request("GET", "/master-trainer/trainees", owner);
    const b = await request("GET", "/master-trainer/trainees", fx.tokenB);
    assertEqual(a.status, 200, a.raw);
    assertEqual(b.status, 200, b.raw);
    const ids = (body) => JSON.stringify(body).match(/"id":\d+/g) || [];
    assert(ids(a.body).includes(`"id":${fx.trA}`) && !ids(a.body).includes(`"id":${fx.trB}`), "Group A session");
    assert(ids(b.body).includes(`"id":${fx.trB}`) && !ids(b.body).includes(`"id":${fx.trA}`), "Group B session");
  });
  await test("10. IDOR: no session of the person opens another Group's trainee; no switch to another person's account", async () => {
    for (const [tok, sid, label] of [[owner, fx.trB, "A->B"], [owner, fx.trC, "A->C"], [fx.tokenB, fx.trA, "B->A"], [fx.tokenB, fx.trC, "B->C"]]) {
      const r = await request("GET", `/master-trainer/trainees/${sid}`, tok);
      assert(r.status === 403 || r.status === 404, `${label}: ${r.status}`);
    }
    assertEqual((await request("POST", "/auth/switch-group", owner, { accountId: fx.twin })).status, 403, "same-named other person");
    assertEqual((await request("POST", "/auth/switch-group", owner, { accountId: fx.coMtB })).status, 403, "co-MT");
  });

  console.log("\nGuest Trainers: one person, never a guest where they lead");
  await test("11. Group C candidates list the person once, by the owner's code; Group B candidates leave them out", async () => {
    const c = await request("GET", `/admin/groups/${fx.groupC}/guest-trainer-candidates`, admin);
    assertEqual(c.status, 200, c.raw);
    const mine = c.body.candidates.filter((x) => x.supervisorId === fx.mt || x.supervisorId === fx.mtB);
    assertEqual(mine.length, 1, "one candidate row");
    assertEqual(mine[0].supervisorId, fx.mt, "the main account");
    assertEqual(mine[0].memberCode, OWNER_CODE, "code");
    assert(c.body.candidates.some((x) => x.supervisorId === fx.twin), "the same-named other person stays separate");
    const b = await request("GET", `/admin/groups/${fx.groupB}/guest-trainer-candidates`, admin);
    assert(!b.body.candidates.some((x) => x.supervisorId === fx.mt || x.supervisorId === fx.mtB), "not offered for a Group they lead");
  });
  await test("12. Adding them as a Guest of Group B (which they lead via the linked account) -> 409", async () => {
    assertEqual((await request("POST", `/admin/groups/${fx.groupB}/guest-trainers`, admin, { supervisorId: fx.mt })).status, 409, "via owner id");
    assertEqual((await request("POST", `/admin/groups/${fx.groupA}/guest-trainers`, admin, { supervisorId: fx.mtB })).status, 409, "via linked id");
  });
  await test("13. Guest of Group C once; a second add through the other account -> 409; roster shows the owner's code", async () => {
    const first = await request("POST", `/admin/groups/${fx.groupC}/guest-trainers`, admin, { supervisorId: fx.mtB });
    assertEqual(first.status, 201, first.raw);
    assertEqual((await request("POST", `/admin/groups/${fx.groupC}/guest-trainers`, admin, { supervisorId: fx.mt })).status, 409, "second account");
    const guests = await listGroupGuests(pool, fx.groupC);
    const g = guests.filter((x) => x.supervisorId === fx.mt || x.supervisorId === fx.mtB);
    assertEqual(g.length, 1, "one association");
    assertEqual(g[0].memberCode, OWNER_CODE, "code");
  });

  console.log("\nRemoval, reassignment, concurrency, no data changes");
  await test("14. Concurrent double-assign to Group D -> exactly one linked account, owner's code shown", async () => {
    const [r1, r2] = await Promise.all([
      request("POST", `/admin/groups/${fx.groupD}/master-trainer`, admin, { masterTrainerId: fx.mt }),
      request("POST", `/admin/groups/${fx.groupD}/master-trainer`, admin, { masterTrainerId: fx.mtB }),
    ]);
    assert([r1.status, r2.status].includes(201), `${r1.status}/${r2.status}`);
    const { rows } = await pool.query(
      "SELECT s.id FROM supervisors s WHERE s.group_id = ? AND (s.id = ? OR s.id IN (SELECT account_id FROM master_trainer_group_accounts WHERE owner_id = ?))",
      [fx.groupD, fx.mt, fx.mt]
    );
    assertEqual(rows.length, 1, `accounts of the person in Group D (statuses ${r1.status}/${r2.status})`);
    fx.mtD = Number(rows[0].id);
    const g = (await request("GET", "/admin/groups", admin)).body.groups.find((x) => x.id === fx.groupD);
    assertEqual(g.masterTrainer.member_code, OWNER_CODE, "Group D card");
  });
  await test("15. Removing them from Group B keeps Group A and the account; re-adding reuses it; codes unchanged", async () => {
    const before = await codeOf(fx.mtB);
    const rm = await request("PATCH", `/admin/trainers/${fx.mtB}/group`, admin, { groupId: null });
    assertEqual(rm.status, 200, rm.raw);
    assertEqual(rm.body.memberCode, OWNER_CODE, "response shows the person's code");
    let groups = (await request("GET", "/admin/groups", admin)).body.groups;
    assert(!groups.find((x) => x.id === fx.groupB).masterTrainers.some((m) => m.id === fx.mtB), "gone from Group B");
    assertEqual(groups.find((x) => x.id === fx.groupA).masterTrainer.id, fx.mt, "still leads Group A");
    const { rows: link } = await pool.query("SELECT owner_id FROM master_trainer_group_accounts WHERE account_id = ?", [fx.mtB]);
    assertEqual(link.length && Number(link[0].owner_id), fx.mt, "linked account kept (history)");
    const again = await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mt });
    assertEqual(again.status, 201, again.raw);
    groups = (await request("GET", "/admin/groups", admin)).body.groups;
    const mine = groups.find((x) => x.id === fx.groupB).masterTrainers.filter((m) => m.full_name === `${P} Bernard Test`);
    assertEqual(mine.length, 1, "once in Group B");
    assertEqual(mine[0].member_code, OWNER_CODE, "code");
    assertEqual(await codeOf(fx.mtB), before, "stored internal code untouched by the display fix");
    assertEqual(await codeOf(fx.mt), OWNER_CODE, "owner code untouched");
  });
  await test("16. Hours stay per Group: the person's statement has one separate line per Group", async () => {
    const r = await request("GET", `/admin/trainers/${fx.mtB}/hours-by-group`, admin);
    assertEqual(r.status, 200, r.raw);
    const ids = JSON.stringify(r.body);
    assert(ids.includes(`${P} Group A`) && ids.includes(`${P} Group B`), "both Groups listed");
  });
}

main()
  .catch((err) => {
    console.error("Fatal:", err);
    results.push({ name: "fatal", ok: false, error: err.message });
  })
  .finally(async () => {
    try { await cleanup(); console.log("\nCleaned up fixtures."); } catch (e) { console.error("Cleanup failed:", e.message); }
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    await pool.end?.();
    process.exit(failed.length ? 1 : 0);
  });
