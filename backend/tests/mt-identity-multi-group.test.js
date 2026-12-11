// One Master Trainer, one identity, across every Group they lead.
//
// Regression for: the Admin Group page showed a multi-Group Master Trainer
// as "SUP015-G10" (the internal member code of their linked Group account,
// migration 044) while every other page showed "SUP015". The person's
// identity is their main account's member code; a linked Group account's
// own code is internal (never signed in with, never shown).
//
// Covers: the same ID with 1, 2, 5 and 10 Groups, on every Admin/MT view;
// no new ID-like code for an extra Group; one row per person,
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
  // Group accounts get internal MTG... codes (not the owner's prefix):
  // give this test's ones the prefix first so the deletes below find them.
  await pool.query(`UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id JOIN user_credentials o ON o.id = l.owner_id
                       SET uc.member_code = CONCAT('${P}', 'L', uc.id) WHERE o.member_code LIKE '${P}%' AND uc.member_code NOT LIKE '${P}%'`);
  const ROOMS = `SELECT room_id FROM (SELECT room_id FROM chat_room_members WHERE user_id IN (${CODES})) x`;
  await pool.query(`DELETE FROM chat_room_messages WHERE room_id IN (${ROOMS})`);
  await pool.query(`DELETE FROM chat_rooms WHERE id IN (SELECT room_id FROM (SELECT room_id FROM chat_room_members WHERE user_id IN (${CODES})) y) AND created_by IN (${CODES})`);
  await pool.query(`DELETE FROM chat_room_members WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM group_guest_trainers WHERE group_id IN (${GROUPS}) OR supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE owner_id IN (${CODES}) OR account_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type = 'user_credentials' AND entity_id IN (${CODES})) OR (entity_type = 'trainer_groups' AND entity_id IN (${GROUPS}))`);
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
  fx.totB = await cred(`${P}TOTB`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx.totB, `${P} ToT B`, fx.coMtB, fx.groupB]);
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

  // The person's one ID, checked on every view that shows it.
  async function assertOneIdentity(expectedGroups, label) {
    const accounts = await personAccounts();
    const inGroups = accounts.filter((a) => a.group_id != null);
    assertEqual(inGroups.length, expectedGroups, `${label}: Groups led`);
    const { rows: people } = await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code = ?`, [OWNER_CODE]);
    assertEqual(Number(people[0].n), 1, `${label}: one account carries the ID`);
    const groups = (await request("GET", "/admin/groups", admin)).body.groups;
    for (const a of inGroups) {
      const g = groups.find((x) => x.id === Number(a.group_id));
      const m = g.masterTrainers.find((x) => x.id === Number(a.id));
      assertEqual(m && m.member_code, OWNER_CODE, `${label}: Group page of ${g.name}`);
    }
    const users = (await request("GET", `/admin/users?search=${encodeURIComponent(OWNER_CODE)}&pageSize=50`, admin)).body.users.filter((u) => accounts.some((a) => Number(a.id) === u.id));
    assertEqual(users.length, 1, `${label}: one row in All Trainers`);
    assertEqual(users[0].memberCode, OWNER_CODE, `${label}: All Trainers`);
    const mine = (await request("GET", "/auth/my-groups", owner)).body.groups;
    assertEqual(mine.length, expectedGroups, `${label}: Group switcher entries`);
    for (const g of mine) {
      const s = await request("POST", "/auth/switch-group", owner, { accountId: g.accountId });
      assertEqual(s.status, 200, s.raw);
      assertEqual(s.body.user.memberCode, OWNER_CODE, `${label}: after switching to ${g.groupName}`);
      const me = await request("GET", "/profile/me", s.body.token);
      assertEqual(me.body.memberCode, OWNER_CODE, `${label}: profile in ${g.groupName}`);
    }
  }
  async function personAccounts() {
    const { rows } = await pool.query(
      `SELECT s.id, s.group_id FROM supervisors s WHERE s.id = ? OR s.id IN (SELECT account_id FROM master_trainer_group_accounts WHERE owner_id = ?)`,
      [fx.mt, fx.mt]
    );
    return rows;
  }

  console.log("One Group");
  await test("0. A single-Group Master Trainer: one ID everywhere", async () => {
    await assertOneIdentity(1, "1 Group");
  });

  console.log("\nTwo Groups: no new ID is generated");
  await test("1. Assigning the MT of Group A to Group B links an internal Group account; no new ID-like code", async () => {
    const r = await request("POST", `/admin/groups/${fx.groupB}/master-trainer`, admin, { masterTrainerId: fx.mt });
    assertEqual(r.status, 201, r.raw);
    fx.mtB = r.body.accountId;
    assert(fx.mtB && fx.mtB !== fx.mt, "a separate internal account (keeps Group B's data apart)");
    const code = await codeOf(fx.mtB);
    assert(/^MTG[0-9A-F]{10}$/.test(code), `internal code, got ${code}`);
    assert(!code.includes(OWNER_CODE) && !/-G\d+$/.test(code), "nothing that looks like a second ID");
    await assertOneIdentity(2, "2 Groups");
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

  await test("7b. Existing data: a Group account still carrying an old-style <ID>-G<group> code is never shown", async () => {
    const internal = await codeOf(fx.mtB);
    const legacy = `${OWNER_CODE}-G${fx.groupB}`; // what production has, e.g. SUP015-G10
    await pool.query("UPDATE user_credentials SET member_code = ? WHERE id = ?", [legacy, fx.mtB]);
    try {
      const texts = [
        (await request("GET", "/admin/groups", admin)).raw,
        (await request("GET", `/admin/students/${fx.trB}/profile`, admin)).raw,
        (await request("GET", "/master-trainer/group", tokenFor(fx.coMtB, "supervisor"))).raw,
        (await request("GET", `/admin/users?search=${encodeURIComponent(`${P} Bernard`)}&pageSize=50`, admin)).raw,
        (await request("GET", "/profile/me", fx.tokenB)).raw,
        JSON.stringify(await groupMasterTrainers(pool, fx.groupB)),
      ];
      texts.forEach((t, i) => assert(!t.includes(legacy), `view ${i} shows ${legacy}`));
      assert(texts[0].includes(`"member_code":"${OWNER_CODE}"`), "Group page shows the person's ID");
      await assertOneIdentity(2, "legacy code");
    } finally {
      await pool.query("UPDATE user_credentials SET member_code = ? WHERE id = ?", [internal, fx.mtB]);
    }
  });

  await test("7c. Acting inside the Group B session: a sent message is signed with the person's ID, not an internal code", async () => {
    const r = await request("POST", `/master-trainer/tots/${fx.totB}/messages`, fx.tokenB, { content: "ZZMI identity check" });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.senderName, OWNER_CODE, "sender");
    assert(!r.raw.includes(await codeOf(fx.mtB)), "no internal code in the response");
  });

  console.log("\nSign-in, isolation and IDOR");
  await test("8. Sign-in: the person's ID works; the internal Group account code never signs in (even with a known password)", async () => {
    assertEqual((await request("POST", "/auth/login", null, { memberCode: OWNER_CODE, password: fx.password })).status, 200, "owner code");
    const internal = await codeOf(fx.mtB);
    const saved = (await pool.query("SELECT password_hash FROM user_credentials WHERE id = ?", [fx.mtB])).rows[0].password_hash;
    await pool.query("UPDATE user_credentials SET password_hash = ? WHERE id = ?", [await hashPassword("Known-Pass-1"), fx.mtB]);
    const r = await request("POST", "/auth/login", null, { memberCode: internal, password: "Known-Pass-1" });
    await pool.query("UPDATE user_credentials SET password_hash = ? WHERE id = ?", [saved, fx.mtB]);
    assertEqual(r.status, 401, r.raw);
    const legacy = await request("POST", "/auth/login", null, { memberCode: `${OWNER_CODE}-G${fx.groupB}`, password: fx.password });
    assertEqual(legacy.status, 401, "an old-style -G code is not a login either");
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
  await test("14. Five concurrent assigns to Group D (either account id) -> exactly one Group account, owner's code shown", async () => {
    const all = await Promise.all(
      [fx.mt, fx.mtB, fx.mt, fx.mtB, fx.mt].map((id) => request("POST", `/admin/groups/${fx.groupD}/master-trainer`, admin, { masterTrainerId: id }))
    );
    const statuses = all.map((r) => r.status).join("/");
    assert(all.some((r) => r.status === 201), statuses);
    assert(all.every((r) => r.status === 201 || r.status === 409), `only 201 or 409: ${statuses} ${all.filter((r) => r.status !== 201).map((r) => r.raw).join(" | ")}`);
    const [r1, r2] = all;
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

  console.log("\nFive and ten Groups through Create Group (existing Master Trainer)");
  fx.extraGroups = [];
  async function createGroupWithExisting(n) {
    const r = await request("POST", "/admin/groups", admin, { name: `${P} Created ${String(n).padStart(2, "0")}`, masterTrainer: { existingId: fx.mt }, trainers: [], trainees: [] });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.masterTrainer.memberCode, OWNER_CODE, "Create Group result shows the same ID");
    assertEqual(r.body.masterTrainer.existing, true, "the existing person");
    fx.extraGroups.push(r.body.group.id);
  }
  await test("17. Create Group with the existing MT until 5 Groups -> the same ID everywhere", async () => {
    // A, B and D so far
    await createGroupWithExisting(4);
    await createGroupWithExisting(5);
    await assertOneIdentity(5, "5 Groups");
  });
  await test("18. ...and until 10 Groups -> still the same single ID, one login, one person", async () => {
    for (let n = 6; n <= 10; n++) await createGroupWithExisting(n);
    await assertOneIdentity(10, "10 Groups");
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM master_trainer_group_accounts WHERE owner_id = ?", [fx.mt]);
    assertEqual(Number(rows[0].n), 9, "nine internal Group accounts, one per extra Group");
    const r = await request("POST", "/auth/login", null, { memberCode: OWNER_CODE, password: fx.password });
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.user.memberCode, OWNER_CODE, "the one login");
  });
  await test("19. Renaming a Group does not change the ID", async () => {
    const gid = fx.extraGroups[0];
    const r = await request("PATCH", `/admin/groups/${gid}`, admin, { name: `${P} Created 04 renamed` });
    assertEqual(r.status, 200, r.raw);
    const g = (await request("GET", "/admin/groups", admin)).body.groups.find((x) => x.id === gid);
    assertEqual(g.masterTrainer.member_code, OWNER_CODE, "after rename");
  });
  await test("20. Different Master Trainers keep different IDs; a single-Group MT is unaffected", async () => {
    const groups = (await request("GET", "/admin/groups", admin)).body.groups;
    assertEqual(groups.find((x) => x.id === fx.groupC).masterTrainer.member_code, `${P}MTC`, "other MT");
    assertEqual(groups.find((x) => x.id === fx.groupB).masterTrainers.find((m) => m.id === fx.coMtB).member_code, `${P}COB`, "co-MT");
    const other = tokenFor(fx.otherMt, "supervisor");
    assertEqual((await request("GET", "/profile/me", other)).body.memberCode, `${P}MTC`, "other MT profile");
    assertEqual((await request("GET", "/auth/my-groups", other)).body.groups.length, 1, "one Group");
    const grp = await request("GET", "/master-trainer/group", other);
    assertEqual(grp.status, 200, grp.raw);
    assertEqual(grp.body.groupLabel, `${P} Group C`, "their Group");
  });
  await test("21. From the 10th Group's session: other Groups' trainees and other people's Groups stay closed", async () => {
    const mine = (await request("GET", "/auth/my-groups", owner)).body.groups;
    const tenth = mine.find((g) => g.groupId === fx.extraGroups[fx.extraGroups.length - 1]);
    const s = await request("POST", "/auth/switch-group", owner, { accountId: tenth.accountId });
    for (const sid of [fx.trA, fx.trB, fx.trC]) {
      const r = await request("GET", `/master-trainer/trainees/${sid}`, s.body.token);
      assert(r.status === 403 || r.status === 404, `trainee ${sid}: ${r.status}`);
    }
    assertEqual((await request("POST", "/auth/switch-group", s.body.token, { accountId: fx.otherMt })).status, 403, "other MT's Group");
    const t = await request("GET", "/master-trainer/trainees", s.body.token);
    assertEqual(t.status, 200, t.raw);
    assert(!/"id":(\d+)/.test(JSON.stringify(t.body)) || ![fx.trA, fx.trB, fx.trC].some((id) => JSON.stringify(t.body).includes(`"id":${id}`)), "no other Group's trainees");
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
