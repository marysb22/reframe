// One Master Trainer leading several Groups (migration 044).
//
// The person signs in once; each further Group they lead is its own linked
// "group account". Covers: Admin adding a Group to an existing Master
// Trainer (without moving them), the switcher API, strict Group separation
// of every view, refusal of anything not theirs, and the person-level rules
// (one password, one profile, one status, one notice acceptance, one email,
// one row in Admin's list, safe delete).
//
// Run: node tests/multi-group-master-trainer.test.js (dev server running, migration 044 applied)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { hashPassword } = require(path.join(__dirname, "..", "src", "utils", "authUtils"));
const { getUserContactInfo } = require(path.join(__dirname, "..", "src", "utils", "notifications"));
const { hasAcceptedCurrentVersion, CURRENT_VERSION } = require(path.join(__dirname, "..", "src", "utils", "trainingMaterialsNotice"));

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
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZMG%'";
async function cleanup() {
  // Group accounts get internal MTG... codes (not the owner's prefix):
  // give this test's ones the prefix first so the deletes below find them.
  await pool.query(`UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id JOIN user_credentials o ON o.id = l.owner_id
                       SET uc.member_code = CONCAT('ZZMG', 'L', uc.id) WHERE o.member_code LIKE 'ZZMG%' AND uc.member_code NOT LIKE 'ZZMG%'`);
  // Linked Group accounts first (their codes start with the owner's: ZZMG...).
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE owner_id IN (${CODES}) OR account_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type = 'user_credentials' AND entity_id IN (${CODES}))`);
  await pool.query(`DELETE FROM training_materials_notice_acceptances WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZMG%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZMG%'");
}
async function cred(code, role, password = "x") {
  const hash = password === "x" ? "x" : await hashPassword(password);
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, ?, ?, 'active', FALSE)", [code, hash, role])).insertId;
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
  fx.groupA = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMG Group A')")).insertId;
  fx.groupB = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMG Group B')")).insertId;
  fx.groupC = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMG Group C')")).insertId;
  fx.password = "Start-Pass-123";
  fx.mt = await cred("ZZMGMT", "supervisor", fx.password);
  await pool.query(
    "INSERT INTO supervisors (id, full_name, email, phone, supervisor_type, group_id, specialization) VALUES (?, 'ZZMG Nadia Haddad', 'zzmg-nadia@example.test', '+961 1 000', 'primary', ?, 'Trauma')",
    [fx.mt, fx.groupA]
  );
  await pool.query("INSERT INTO training_materials_notice_acceptances (user_id, notice_version) VALUES (?, ?)", [fx.mt, CURRENT_VERSION]);
  fx.totA = await cred("ZZMGTOTA", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZMG ToT A', 'in_training', ?, ?)", [fx.totA, fx.mt, fx.groupA]);
  fx.trA1 = await trainee("ZZMGSA1", "ZZMG Trainee A1", fx.groupA, [fx.mt, fx.totA]);
  fx.trA2 = await trainee("ZZMGSA2", "ZZMG Trainee A2", fx.groupA, [fx.mt, fx.totA]);
  fx.trB1 = await trainee("ZZMGSB1", "ZZMG Trainee B1", fx.groupB, []);
  fx.trB2 = await trainee("ZZMGSB2", "ZZMG Trainee B2", fx.groupB, []);
  fx.trB3 = await trainee("ZZMGSB3", "ZZMG Trainee B3", fx.groupB, []);
  fx.otherMt = await cred("ZZMGMTC", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMG Other MT', 'primary', ?)", [fx.otherMt, fx.groupC]);
  fx.trC1 = await trainee("ZZMGSC1", "ZZMG Trainee C1", fx.groupC, [fx.otherMt]);
}

async function main() {
  console.log("Setting up isolated ZZMG fixtures...\n");
  await setup();
  const admin = tokenFor(fx.admin, "admin");
  const owner = tokenFor(fx.mt, "supervisor");

  console.log("Admin: add Group B to the Master Trainer of Group A");
  await test("POST /admin/groups/B/master-trainer -> 201, a new linked Group account", async () => {
    const r = await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mt });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.newGroupAccount, true, "new account");
    assertEqual(r.body.masterTrainerId, fx.mt, "owner");
    fx.mtB = r.body.accountId;
    assert(fx.mtB && fx.mtB !== fx.mt, "a separate account");
  });
  await test("They still lead Group A (not moved); the Group B account is in Group B, same name and profile", async () => {
    const { rows } = await pool.query("SELECT id, group_id, full_name, email, phone, specialization, supervisor_type FROM supervisors WHERE id IN (?, ?) ORDER BY id", [fx.mt, fx.mtB]);
    const o = rows.find((r) => r.id === fx.mt);
    const b = rows.find((r) => r.id === fx.mtB);
    assertEqual(o.group_id, fx.groupA, "owner group");
    assertEqual(b.group_id, fx.groupB, "Group B account group");
    assertEqual(b.full_name, "ZZMG Nadia Haddad", "name");
    assertEqual(b.phone, "+961 1 000", "phone");
    assertEqual(b.specialization, "Trauma", "specialization");
    assertEqual(b.supervisor_type, "primary", "type");
    assertEqual(b.email, null, "own email stays NULL");
  });
  await test("Group B's trainees are linked to the Group B account -- and only to it", async () => {
    const { rows } = await pool.query("SELECT supervisor_id, student_id FROM supervisor_students WHERE student_id IN (?, ?, ?)", [fx.trB1, fx.trB2, fx.trB3]);
    assertEqual(rows.length, 3, "links");
    assert(rows.every((r) => r.supervisor_id === fx.mtB), "all to the Group B account");
    const { rows: a } = await pool.query("SELECT COUNT(*) AS n FROM supervisor_students WHERE supervisor_id = ?", [fx.mt]);
    assertEqual(Number(a[0].n), 2, "owner keeps exactly Group A's 2 trainees");
  });
  // A Group that already has a Master Trainer may get another one (co-Master
  // Trainers) -- covered by tests/co-master-trainers.test.js.
  await test("Adding the same Group again -> 409; a ToT -> 400", async () => {
    assertEqual((await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mt })).status, 409, "again");
    assertEqual((await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mtB })).status, 409, "again via the Group account");
    assertEqual((await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.totA })).status, 400, "a ToT");
  });
  await test("Only Admin can do it", async () => {
    assertEqual((await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, owner, { masterTrainerId: fx.mt })).status, 403);
  });

  console.log("\nSwitching between Groups");
  let tokenB;
  await test("GET /auth/my-groups -> both Groups, current = Group A", async () => {
    const r = await request("GET", "/auth/my-groups", owner);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.groups.length, 2, "groups");
    assertEqual(r.body.groups.find((g) => g.current).groupId, fx.groupA, "current");
    assertEqual(r.body.groups.map((g) => g.groupName).sort().join("|"), "ZZMG Group A|ZZMG Group B", "names");
  });
  await test("Unread notifications are counted per Group", async () => {
    await pool.query("INSERT INTO notifications (recipient_id, notification_type, title) VALUES (?, 'system', 'ZZMG for B'), (?, 'system', 'ZZMG for B 2')", [fx.mtB, fx.mtB]);
    const r = await request("GET", "/auth/my-groups", owner);
    assertEqual(r.body.groups.find((g) => g.groupId === fx.groupB).unreadNotifications, 2, "Group B unread");
  });
  await test("POST /auth/switch-group -> a session for the Group B account, showing their real member code", async () => {
    const r = await request("POST", "/auth/switch-group", owner, { accountId: fx.mtB });
    assertEqual(r.status, 200, r.raw);
    tokenB = r.body.token;
    assertEqual(jwt.verify(tokenB, cfg.jwtSecret).id, fx.mtB, "token account");
    assertEqual(r.body.user.memberCode, "ZZMGMT", "member code they know");
    assertEqual(r.body.user.supervisorType, "primary", "type");
    assertEqual(r.body.group.id, fx.groupB, "group");
  });
  await test("…and back to Group A from the Group B session", async () => {
    const r = await request("POST", "/auth/switch-group", tokenB, { accountId: fx.mt });
    assertEqual(r.status, 200, r.raw);
    assertEqual(jwt.verify(r.body.token, cfg.jwtSecret).id, fx.mt, "token account");
  });
  await test("Refused: another Master Trainer's account, a ToT's, garbage", async () => {
    assertEqual((await request("POST", "/auth/switch-group", owner, { accountId: fx.otherMt })).status, 403, "other MT");
    assertEqual((await request("POST", "/auth/switch-group", owner, { accountId: fx.totA })).status, 403, "ToT");
    assertEqual((await request("POST", "/auth/switch-group", owner, { accountId: "x" })).status, 400, "garbage");
    assertEqual((await request("POST", "/auth/switch-group", tokenFor(fx.totA, "supervisor"), { accountId: fx.mt })).status, 403, "a ToT switching");
    const other = await request("GET", "/auth/my-groups", tokenFor(fx.otherMt, "supervisor"));
    assertEqual(other.body.groups.length, 1, "single-Group MT: one Group (the page shows no switcher)");
  });

  console.log("\nEach Group is fully separate");
  await test("Group A session: Group A, its 2 trainees and its ToT only", async () => {
    const me = await request("GET", "/master-trainer/me", owner);
    assertEqual(me.status, 200, me.raw);
    assertEqual(me.body.groupLabel || me.body.groupName, "ZZMG Group A", "group");
    const t = await request("GET", "/master-trainer/trainees", owner);
    const names = (t.body.trainees || t.body).map((x) => x.full_name || x.fullName).sort();
    assertEqual(names.join("|"), "ZZMG Trainee A1|ZZMG Trainee A2", "trainees");
    const tots = await request("GET", "/master-trainer/tots", owner);
    assertEqual((tots.body.tots || tots.body).length, 1, "ToTs");
  });
  await test("Group B session: Group B, its 3 trainees and no ToT -- nothing of Group A", async () => {
    const me = await request("GET", "/master-trainer/me", tokenB);
    assertEqual(me.status, 200, me.raw);
    assertEqual(me.body.groupLabel || me.body.groupName, "ZZMG Group B", "group");
    const t = await request("GET", "/master-trainer/trainees", tokenB);
    const names = (t.body.trainees || t.body).map((x) => x.full_name || x.fullName).sort();
    assertEqual(names.join("|"), "ZZMG Trainee B1|ZZMG Trainee B2|ZZMG Trainee B3", "trainees");
    const tots = await request("GET", "/master-trainer/tots", tokenB);
    assertEqual((tots.body.tots || tots.body).length, 0, "ToTs");
  });
  await test("Group B session can't open a Group A trainee (or Group C's)", async () => {
    assertEqual((await request("GET", `/master-trainer/trainees/${fx.trA1}`, tokenB)).status >= 400, true, "Group A trainee");
    assertEqual((await request("GET", `/master-trainer/trainees/${fx.trC1}`, tokenB)).status >= 400, true, "Group C trainee");
    assertEqual((await request("GET", `/master-trainer/trainees/${fx.trB1}`, tokenB)).status, 200, "own Group B trainee");
  });
  await test("A ToT Admin adds to Group B reports to the Group B account, sees the person's real email, and shows only in Group B", async () => {
    const r = await request("POST", "/admin/trainers", admin, { fullName: "ZZMG ToT B", role: "in_training", groupId: fx.groupB, memberCode: "ZZMGTOTB" });
    assertEqual(r.status, 201, r.raw);
    const { rows } = await pool.query("SELECT id, primary_supervisor_id FROM supervisors WHERE id = (SELECT id FROM user_credentials WHERE member_code = 'ZZMGTOTB')");
    fx.totB = rows[0].id;
    assertEqual(rows[0].primary_supervisor_id, fx.mtB, "reports to the Group B account");
    const mt = await request("GET", "/supervisor/master-trainer", tokenFor(fx.totB, "supervisor"));
    assertEqual(mt.status, 200, mt.raw);
    assertEqual(mt.body.masterTrainer.fullName, "ZZMG Nadia Haddad", "name");
    assertEqual(mt.body.masterTrainer.email, "zzmg-nadia@example.test", "email");
    const totsB = await request("GET", "/master-trainer/tots", tokenB);
    assertEqual((totsB.body.tots || totsB.body).map((t) => t.full_name || t.fullName).join(), "ZZMG ToT B", "Group B ToTs");
    const totsA = await request("GET", "/master-trainer/tots", owner);
    assertEqual((totsA.body.tots || totsA.body).map((t) => t.full_name || t.fullName).join(), "ZZMG ToT A", "Group A ToTs unchanged");
  });
  await test("Group B's trainees see the same person as their Master Trainer", async () => {
    const r = await request("GET", "/profile/me", tokenFor(fx.trB1, "trainee"));
    assertEqual(r.status, 200, r.raw);
    const sup = (r.body.supervisors || []).map((s) => s.full_name || s.fullName);
    assert(sup.includes("ZZMG Nadia Haddad"), `supervisors: ${JSON.stringify(sup)}`);
  });

  console.log("\nOne person: sign-in, password, profile, email, notice");
  await test("Sign in with their member code -> their main account (Group A)", async () => {
    const r = await request("POST", "/auth/login", null, { memberCode: "ZZMGMT", password: fx.password });
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.user.id, fx.mt, "main account");
  });
  await test("The Group B account can never be signed into directly (even with a known password)", async () => {
    const { rows } = await pool.query("SELECT member_code FROM user_credentials WHERE id = ?", [fx.mtB]);
    await pool.query("UPDATE user_credentials SET password_hash = ? WHERE id = ?", [await hashPassword("Known-Pass-1"), fx.mtB]);
    const r = await request("POST", "/auth/login", null, { memberCode: rows[0].member_code, password: "Known-Pass-1" });
    assertEqual(r.status, 401, r.raw);
  });
  await test("Changing the password from the Group B session changes the one they sign in with", async () => {
    const r = await request("POST", "/auth/change-password", tokenB, { currentPassword: fx.password, newPassword: "New-Pass-456" });
    assertEqual(r.status, 200, r.raw);
    assertEqual((await request("POST", "/auth/login", null, { memberCode: "ZZMGMT", password: "New-Pass-456" })).status, 200, "new password works");
    assertEqual((await request("POST", "/auth/login", null, { memberCode: "ZZMGMT", password: fx.password })).status, 401, "old one doesn't");
  });
  await test("Editing the profile from the Group B session edits the person (both accounts)", async () => {
    // Email changes only through the confirmed email-change flow now (My
    // Profile phase 1, see my-profile-phase1.test.js); set it directly here
    // and send it back unchanged, the way every form does.
    await pool.query("UPDATE supervisors SET email = 'zzmg-nadia@example.test' WHERE id = ?", [fx.mt]);
    const r = await request("PUT", "/profile/me", tokenB, {
      full_name: "ZZMG Nadia H. Haddad", email: "zzmg-nadia@example.test", phone: "+961 1 111", bio: "Bio", specialization: "Trauma & grief",
    });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT id, full_name, phone, email FROM supervisors WHERE id IN (?, ?)", [fx.mt, fx.mtB]);
    assert(rows.every((x) => x.full_name === "ZZMG Nadia H. Haddad" && x.phone === "+961 1 111"), JSON.stringify(rows));
    assertEqual(rows.find((x) => x.id === fx.mt).email, "zzmg-nadia@example.test", "email on main");
    assertEqual(rows.find((x) => x.id === fx.mtB).email, null, "Group account keeps NULL");
  });
  await test("GET /profile/me in Group B shows their member code and email", async () => {
    const r = await request("GET", "/profile/me", tokenB);
    assertEqual(r.body.member_code || r.body.memberCode, "ZZMGMT", "member code");
    assertEqual(r.body.email, "zzmg-nadia@example.test", "email");
  });
  await test("Emails for the Group B account go to their address", async () => {
    const c = await getUserContactInfo(pool, fx.mtB);
    assertEqual(c.email, "zzmg-nadia@example.test");
  });
  await test("The Training Materials notice accepted once counts in every Group", async () => {
    assertEqual(await hasAcceptedCurrentVersion(pool, fx.mtB), true, "Group B");
    await pool.query("DELETE FROM training_materials_notice_acceptances WHERE user_id IN (?, ?)", [fx.mt, fx.mtB]);
    assertEqual(await hasAcceptedCurrentVersion(pool, fx.mt), false, "nobody accepted");
    await pool.query("INSERT INTO training_materials_notice_acceptances (user_id, notice_version) VALUES (?, ?)", [fx.mtB, CURRENT_VERSION]);
    assertEqual(await hasAcceptedCurrentVersion(pool, fx.mt), true, "accepted in B counts for A");
    assertEqual(await hasAcceptedCurrentVersion(pool, fx.otherMt), false, "not for another person");
  });

  console.log("\nAdmin sees and manages one person");
  await test("GET /admin/users lists them ONCE, with Group B under otherGroups", async () => {
    const r = await request("GET", "/admin/users?search=ZZMG%20Nadia&pageSize=50", admin);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.users.length, 1, "rows");
    assertEqual(r.body.users[0].id, fx.mt, "main account");
    assertEqual(r.body.users[0].groupName, "ZZMG Group A", "group");
    assertEqual(r.body.users[0].otherGroups.map((g) => g.groupName).join(), "ZZMG Group B", "other groups");
  });
  await test("Filtering Admin's list by Group B finds them", async () => {
    const r = await request("GET", `/admin/users?groupId=${fx.groupB}&roles=supervisor&pageSize=50`, admin);
    assert(r.body.users.some((u) => u.id === fx.mt), JSON.stringify(r.body.users.map((u) => u.full_name)));
  });
  await test("Admin's Groups view shows them as Group B's Master Trainer", async () => {
    const r = await request("GET", "/admin/groups", admin);
    const g = r.body.groups.find((x) => x.id === fx.groupB);
    assertEqual(g.masterTrainer && g.masterTrainer.full_name, "ZZMG Nadia H. Haddad");
  });
  await test("Admin edits the name from Group B's card -> the person is renamed everywhere", async () => {
    const r = await request("PUT", `/admin/users/${fx.mtB}`, admin, { fullName: "ZZMG Nadia Haddad" });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT full_name FROM supervisors WHERE id IN (?, ?)", [fx.mt, fx.mtB]);
    assert(rows.every((x) => x.full_name === "ZZMG Nadia Haddad"), JSON.stringify(rows));
  });
  await test("Admin resets the password from Group B's card -> the main account's, with the code they use", async () => {
    const r = await request("POST", `/admin/users/${fx.mtB}/reset-password`, admin);
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.memberCode, "ZZMGMT", "member code");
    assertEqual((await request("POST", "/auth/login", null, { memberCode: "ZZMGMT", password: r.body.tempPassword })).status, 200, "temp password signs in");
  });
  await test("Suspending the person suspends every Group account; activating restores them", async () => {
    assertEqual((await request("PATCH", `/admin/users/${fx.mt}/status`, admin, { status: "suspended" })).status, 200);
    const { rows } = await pool.query("SELECT status FROM user_credentials WHERE id = ?", [fx.mtB]);
    assertEqual(rows[0].status, "suspended", "Group B account");
    assert((await request("GET", "/master-trainer/me", tokenB)).status >= 400, "Group B session refused");
    assertEqual((await request("PATCH", `/admin/users/${fx.mtB}/status`, admin, { status: "active" })).status, 200, "activate via the Group account");
    const { rows: after } = await pool.query("SELECT status FROM user_credentials WHERE id IN (?, ?)", [fx.mt, fx.mtB]);
    assert(after.every((x) => x.status === "active"), "both active");
  });
  await test("Deleting the person while they still lead Group B -> 409 naming Group B", async () => {
    const r = await request("DELETE", `/admin/users/${fx.mt}`, admin);
    assertEqual(r.status, 409, r.raw);
    assert(/ZZMG Group B/.test(r.body.error), r.body.error);
  });

  console.log("\nUnassign and add again");
  await test("Unassigning the Group B account is refused while Group B's ToT reports to it", async () => {
    const r = await request("PATCH", `/admin/trainers/${fx.mtB}/group`, admin, { groupId: null });
    assertEqual(r.status, 409, r.raw);
    // Admin moves that ToT out first (here: removes the test ToT).
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id = ?", [fx.totB]);
    await pool.query("DELETE FROM supervisors WHERE id = ?", [fx.totB]);
    await pool.query("DELETE FROM user_credentials WHERE id = ?", [fx.totB]);
  });
  await test("Unassigning the Group B account leaves them with Group A only", async () => {
    const r = await request("PATCH", `/admin/trainers/${fx.mtB}/group`, admin, { groupId: null });
    assertEqual(r.status, 200, r.raw);
    const g = await request("GET", "/auth/my-groups", owner);
    assertEqual(g.body.groups.length, 1, "groups");
    assertEqual((await request("POST", "/auth/switch-group", owner, { accountId: fx.mtB })).status, 403, "can't switch into it");
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM supervisor_students WHERE supervisor_id = ?", [fx.mtB]);
    assertEqual(Number(rows[0].n), 0, "Group B trainees unlinked");
  });
  await test("Adding Group B again reuses the same Group account (its history stays with it)", async () => {
    const r = await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mt });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.accountId, fx.mtB, "same account");
    assertEqual(r.body.newGroupAccount, false, "not new");
  });
  await test("A Master Trainer with no Group is simply placed in it (no extra account)", async () => {
    const lone = await cred("ZZMGMTL", "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMG Lone MT', 'primary', NULL)", [lone]);
    fx.groupD = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMG Group D')")).insertId;
    const r = await request("POST", `/admin/groups/${fx.groupD}/master-trainer`, admin, { masterTrainerId: lone });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.accountId, lone, "same account");
    assertEqual(r.body.newGroupAccount, false, "no new account");
  });
  await test("A person with no history: unassign their extra Group, then delete -> both accounts removed, link gone", async () => {
    const p = await cred("ZZMGMTP", "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, photo) VALUES (?, 'ZZMG Temp MT', 'primary', ?, 'zzmg-shared.jpg')", [p, fx.groupD === undefined ? null : null]);
    fx.groupE = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMG Group E')")).insertId;
    fx.groupF = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMG Group F')")).insertId;
    assertEqual((await request("POST", `/admin/groups/${fx.groupE}/master-trainer`, admin, { masterTrainerId: p })).status, 201, "place in E");
    const add = await request("POST", `/admin/groups/${fx.groupF}/master-trainer`, admin, { masterTrainerId: p });
    assertEqual(add.status, 201, add.raw);
    assertEqual(add.body.newGroupAccount, true, "Group F account");
    const { rows: photo } = await pool.query("SELECT photo FROM supervisors WHERE id = ?", [add.body.accountId]);
    assertEqual(photo[0].photo, "zzmg-shared.jpg", "same photo file");
    assertEqual((await request("PATCH", `/admin/trainers/${add.body.accountId}/group`, admin, { groupId: null })).status, 200, "unassign F");
    assertEqual((await request("PATCH", `/admin/trainers/${p}/group`, admin, { groupId: null })).status, 200, "unassign E");
    const del = await request("DELETE", `/admin/users/${p}`, admin);
    assertEqual(del.status, 200, del.raw);
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM user_credentials WHERE id IN (?, ?)", [p, add.body.accountId]);
    assertEqual(Number(rows[0].n), 0, "both accounts gone");
    const { rows: links } = await pool.query("SELECT COUNT(*) AS n FROM master_trainer_group_accounts WHERE owner_id = ? OR account_id = ?", [p, add.body.accountId]);
    assertEqual(Number(links[0].n), 0, "link gone");
  });

  await cleanup();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
