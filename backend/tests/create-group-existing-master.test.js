// Create Group with an EXISTING Master Trainer (POST /admin/groups,
// masterTrainer: { existingId }). One person can lead 1, 2 or 10 Groups, and
// a Group can have several Master Trainers.
//
// Covers: a Master Trainer with no Group is placed in the new one; one who
// already leads a Group keeps it and gets a linked Group account for the new
// one (and again for a third); the new Group's ToTs and Trainees belong to
// that account; any of their accounts may be sent; refusals (not a Master
// Trainer, suspended, a taken ID for a NEW Master Trainer) create nothing;
// a second Master Trainer can still be added to the same Group.
//
// Run: node tests/create-group-existing-master.test.js (dev server running)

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
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg || "not equal"}: expected ${e}, got ${a}`);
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

const P = "ZZCG";
const CODES = `SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`;
async function cleanup() {
  // Group accounts get internal MTG... codes (not the owner's prefix):
  // give this test's ones the prefix first so the deletes below find them.
  await pool.query(`UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id JOIN user_credentials o ON o.id = l.owner_id
                       SET uc.member_code = CONCAT('${P}', 'L', uc.id) WHERE o.member_code LIKE '${P}%' AND uc.member_code NOT LIKE '${P}%'`);
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE owner_id IN (${CODES}) OR account_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type = 'user_credentials' AND entity_id IN (${CODES}))`);
  await pool.query(`DELETE FROM audit_logs WHERE entity_type = 'trainer_groups' AND entity_id IN (SELECT id FROM trainer_groups WHERE name LIKE '${P}%')`);
  await pool.query(`DELETE FROM training_materials_notice_acceptances WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  for (const t of ["payments", "settings", "privacy_preferences"]) {
    const col = t === "payments" ? "student_id" : "user_id";
    await pool.query(`DELETE FROM ${t} WHERE ${col} IN (${CODES})`).catch(() => {});
  }
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}
async function mtAccount(code, name, groupId, status = "active") {
  const id = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', 'supervisor', ?, FALSE)", [P + code, status])).insertId;
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [id, name, groupId]);
  return id;
}
const groupByName = async (name) => (await pool.query("SELECT id FROM trainer_groups WHERE name = ?", [name])).rows[0];
const sup = async (id) => (await pool.query("SELECT id, group_id, supervisor_type, primary_supervisor_id FROM supervisors WHERE id = ?", [id])).rows[0];

const fx = {};
async function main() {
  await cleanup();
  const { rows: adminRows } = await pool.query("SELECT id FROM user_credentials WHERE role = 'admin' AND status = 'active' LIMIT 1");
  if (!adminRows.length) throw new Error("No active admin account exists in this DB to borrow");
  const admin = tokenFor(adminRows[0].id, "admin");
  fx.groupA = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group A')`)).insertId;
  fx.mt = await mtAccount("MT", `${P} Rania`, fx.groupA); // leads Group A
  fx.free = await mtAccount("FREE", `${P} Karim`, null); // leads no Group
  fx.off = await mtAccount("OFF", `${P} Suspended`, null, "suspended");
  fx.tot = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', 'supervisor', 'active')", [P + "TOT"])).insertId;
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx.tot, `${P} ToT A`, fx.mt, fx.groupA]);
  const credCount = async () => Number((await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`)).rows[0].n);

  console.log("Existing Master Trainer who leads no Group");
  await test("Placed in the new Group with their own account: no new sign-in, their own ID shown", async () => {
    const before = await credCount();
    const r = await request("POST", "/admin/groups", admin, { name: `${P} Group F`, masterTrainer: { existingId: fx.free }, trainers: [], trainees: [] });
    assertEqual(r.status, 201, r.raw);
    assertEqual([r.body.masterTrainer.id, r.body.masterTrainer.memberCode, r.body.masterTrainer.existing], [fx.free, `${P}FREE`, true], "response");
    assertEqual(Number((await sup(fx.free)).group_id), r.body.group.id, "their account is in the Group");
    assertEqual(await credCount(), before, "no account created");
  });

  console.log("\nExisting Master Trainer who already leads Group A");
  await test("Group B: keeps Group A, gets a linked account for B; B's ToT and trainee belong to it", async () => {
    const r = await request("POST", "/admin/groups", admin, {
      name: `${P} Group B`, masterTrainer: { existingId: fx.mt },
      trainers: [{ fullName: `${P} ToT B`, memberCode: `${P}TOTB` }], trainees: [{ fullName: `${P} Trainee B`, memberCode: `${P}TRB` }],
    });
    assertEqual(r.status, 201, r.raw);
    fx.groupB = r.body.group.id;
    fx.mtB = r.body.masterTrainer.id;
    assert(fx.mtB !== fx.mt, "a separate Group account");
    assertEqual([r.body.masterTrainer.memberCode, r.body.masterTrainer.existing], [`${P}MT`, true], "they sign in with their own ID");
    assertEqual(Number((await sup(fx.mt)).group_id), fx.groupA, "still leads Group A");
    const link = (await pool.query("SELECT owner_id FROM master_trainer_group_accounts WHERE account_id = ?", [fx.mtB])).rows[0];
    assertEqual(Number(link.owner_id), fx.mt, "linked to them");
    const b = await sup(fx.mtB);
    assertEqual([Number(b.group_id), b.supervisor_type], [fx.groupB, "primary"], "Master Trainer of B");
    const totB = r.body.trainers[0];
    assertEqual(Number((await sup(totB.id)).primary_supervisor_id), fx.mtB, "ToT B reports to them in B");
    const trB = r.body.trainees[0].id;
    const links = (await pool.query("SELECT supervisor_id FROM supervisor_students WHERE student_id = ? ORDER BY supervisor_id", [trB])).rows.map((x) => Number(x.supervisor_id));
    assertEqual(links, [fx.mtB, totB.id].sort((x, y) => x - y), "trainee B supervised by B's team only");
    const aTeam = (await pool.query("SELECT COUNT(*) AS n FROM supervisor_students WHERE student_id = ? AND supervisor_id IN (?, ?)", [trB, fx.mt, fx.tot])).rows[0];
    assertEqual(Number(aTeam.n), 0, "Group A's team not linked to B's trainee");
  });
  await test("Group C too: a second linked account; their console lists all three Groups", async () => {
    const r = await request("POST", "/admin/groups", admin, { name: `${P} Group C`, masterTrainer: { existingId: fx.mt }, trainers: [], trainees: [] });
    assertEqual(r.status, 201, r.raw);
    fx.groupC = r.body.group.id;
    const g = await request("GET", "/auth/my-groups", tokenFor(fx.mt, "supervisor"));
    assertEqual(g.status, 200, g.raw);
    assertEqual(g.body.groups.map((x) => x.groupName).sort(), [`${P} Group A`, `${P} Group B`, `${P} Group C`], "three Groups");
  });
  await test("Sending one of their Group accounts instead of the main one works the same (Group D)", async () => {
    const r = await request("POST", "/admin/groups", admin, { name: `${P} Group D`, masterTrainer: { existingId: fx.mtB }, trainers: [], trainees: [] });
    assertEqual(r.status, 201, r.raw);
    const owner = (await pool.query("SELECT owner_id FROM master_trainer_group_accounts WHERE account_id = ?", [r.body.masterTrainer.id])).rows[0];
    assertEqual(Number(owner.owner_id), fx.mt, "linked to the same person");
    const users = await request("GET", "/admin/users?role=supervisor&search=" + encodeURIComponent(`${P} Rania`), admin);
    const rows = (users.body.users || users.body.items || users.body || []).filter((u) => u.full_name === `${P} Rania`);
    assertEqual(rows.length, 1, "still one person in Admin's list");
  });

  console.log("\nSeveral Master Trainers in one Group");
  await test("Karim (already in Group F) is added to Group B as a co-Master Trainer", async () => {
    const r = await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.free });
    assertEqual(r.status, 201, r.raw);
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM supervisors WHERE group_id = ? AND supervisor_type = 'primary'", [fx.groupB]);
    assertEqual(Number(rows[0].n), 2, "two Master Trainers lead Group B");
  });

  console.log("\nRefused -- and nothing is created");
  await test("A ToT as Master Trainer -> 400; suspended -> 409; unknown id -> 400; no Group created", async () => {
    const before = await credCount();
    assertEqual((await request("POST", "/admin/groups", admin, { name: `${P} Group X1`, masterTrainer: { existingId: fx.tot }, trainers: [], trainees: [] })).status, 400, "ToT");
    assertEqual((await request("POST", "/admin/groups", admin, { name: `${P} Group X2`, masterTrainer: { existingId: fx.off }, trainers: [], trainees: [] })).status, 409, "suspended");
    assertEqual((await request("POST", "/admin/groups", admin, { name: `${P} Group X3`, masterTrainer: { existingId: 999999999 }, trainers: [], trainees: [] })).status, 400, "unknown");
    assertEqual((await request("POST", "/admin/groups", admin, { name: `${P} Group X4`, masterTrainer: { existingId: "abc" }, trainers: [], trainees: [] })).status, 400, "garbage");
    for (const n of ["X1", "X2", "X3", "X4"]) assertEqual(await groupByName(`${P} Group ${n}`), undefined, `Group ${n} not created`);
    assertEqual(await credCount(), before, "no account created");
  });
  await test("A NEW Master Trainer with a taken ID -> 409 that points to 'Existing Master Trainer'; nothing created", async () => {
    const r = await request("POST", "/admin/groups", admin, { name: `${P} Group X5`, masterTrainer: { fullName: "Someone", memberCode: `${P}MT` }, trainers: [], trainees: [{ fullName: `${P} T`, memberCode: `${P}TX5` }] });
    assertEqual(r.status, 409, r.raw);
    assert(/already in use/.test(r.body.error) && /Existing Master Trainer/.test(r.body.error), r.body.error);
    assertEqual(await groupByName(`${P} Group X5`), undefined, "no Group");
  });
  await test("Creating with a NEW Master Trainer still works exactly as before", async () => {
    const r = await request("POST", "/admin/groups", admin, { name: `${P} Group N`, masterTrainer: { fullName: `${P} New MT`, memberCode: `${P}NEWMT` }, trainers: [], trainees: [] });
    assertEqual(r.status, 201, r.raw);
    assertEqual([r.body.masterTrainer.memberCode, r.body.masterTrainer.existing], [`${P}NEWMT`, undefined], "new account");
    assertEqual((await sup(r.body.masterTrainer.id)).supervisor_type, "primary", "Master Trainer");
  });
}

main()
  .catch((err) => {
    console.error(err);
    results.push({ name: "setup", ok: false });
  })
  .finally(async () => {
    try { await cleanup(); } catch (e) { console.error("cleanup failed", e.message); }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed}/${results.length} passed`);
    process.exit(passed === results.length ? 0 : 1);
  });
