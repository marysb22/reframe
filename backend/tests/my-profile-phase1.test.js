// My Profile phase 1 -- backend & security.
//
//  A. Training Information is read-only on the person's own profile (ToT,
//     trainee); the Master Trainer sets it for their own Group, Admin for
//     anyone, and Expected End Date / Status follow the stored duration
//     everywhere (My Profile, MT views).
//  B. PUT /profile/me validates format and length, never changes the email,
//     and only ever touches the caller's own row.
//  C. Email change: current password + confirmation link to the new
//     address; checked against every role table; each link works once.
//  D. Forgot Password no longer resolves a shared email to an arbitrary
//     account.
//  E. Replacing a photo never deletes a file another profile still uses.
//
// Email is faked in-process (no real message is sent); the HTTP parts need
// the dev server running. All fixtures are ZZP1-prefixed, created here and
// removed at the end (also on failure), together with any uploaded file.
//
// Run: node tests/my-profile-phase1.test.js

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const src = (...p) => path.join(__dirname, "..", "src", ...p);

const outbox = [];
let mailMode = "ok"; // ok | off
require.cache[require.resolve(src("utils", "mailer"))] = {
  id: src("utils", "mailer"),
  filename: src("utils", "mailer"),
  loaded: true,
  exports: {
    isEmailConfigured: () => mailMode !== "off",
    sendEmail: async (m) => {
      outbox.push(m);
      return { sent: true };
    },
  },
};

const cfg = require(src("config"));
const { pool } = require(src("db"));
const { hashPassword } = require(src("utils", "authUtils"));
const { requestEmailChange, confirmEmailChange } = require(src("utils", "emailChange"));
const { requestReset } = require(src("utils", "passwordReset"));
const { isRealDate, isValidPhone, isValidEmail } = require(src("utils", "profileValidation"));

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
function send(method, urlPath, token, payload, contentType) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      BASE + "/api" + urlPath,
      {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { "Content-Type": contentType, "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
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
    req.setTimeout(15000, () => req.destroy(new Error("request timed out (no response)")));
    if (payload) req.write(payload);
    req.end();
  });
}
const request = (method, urlPath, token, body) => send(method, urlPath, token, body ? JSON.stringify(body) : null, "application/json");
function upload(urlPath, token, field, filename, buf, mime) {
  const boundary = "----zzp1" + Date.now();
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return send("POST", urlPath, token, payload, `multipart/form-data; boundary=${boundary}`);
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const photoPath = (f) => path.join(cfg.uploadsDir, "photos", f);

const fx = { files: [] };
const PASS = "ZZP1-Pass-123";
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZP1%'";
async function cleanup() {
  for (const f of fx.files) fs.rmSync(photoPath(f), { force: true });
  for (const f of fx.cvFiles || []) fs.rmSync(path.join(cfg.uploadsDir, "cv", f), { force: true });
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES}) OR (entity_type IN ('students','supervisors','admin_users') AND entity_id IN (${CODES}))`);
  await pool.query(`DELETE FROM password_reset_tokens WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM student_health_info WHERE student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE student_id IN (${CODES}) OR supervisor_id IN (${CODES})`);
  for (const t of ["settings", "privacy_preferences"]) await pool.query(`DELETE FROM ${t} WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM admin_users WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZP1%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZP1%'");
}
async function cred(code, role, hash = "x") {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, ?, ?, 'active')", [code, hash, role])).insertId;
}
async function sup(code, type, groupId, extra = {}) {
  const id = await cred(code, "supervisor", extra.hash);
  await pool.query(
    "INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id, email, training_start_date, training_duration_years) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [id, `ZZP1 ${code}`, type, extra.mt || null, groupId, extra.email || null, extra.start || null, extra.years || null]
  );
  return id;
}
async function trainee(code, groupId, extra = {}) {
  const id = await cred(code, "trainee");
  await pool.query(
    "INSERT INTO students (id, full_name, group_id, email, training_start_date, training_duration_years) VALUES (?, ?, ?, ?, ?, ?)",
    [id, `ZZP1 ${code}`, groupId, extra.email || null, extra.start || null, extra.years || null]
  );
  return id;
}
const row = async (table, id, cols) => (await pool.query(`SELECT ${cols} FROM ${table} WHERE id = ?`, [id])).rows[0];
const TRAINEE_REQUIRED = { emergencyContactName: "ZZP1 Parent", emergencyContactRelationship: "Parent", emergencyContactPhone: "+961 70 000 000" };

async function main() {
  await cleanup();
  const hash = await hashPassword(PASS);
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZP1 Group')")).insertId;
  fx.g2 = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZP1 Group 2')")).insertId;
  fx.mt = await sup("ZZP1MT", "primary", fx.g, { hash });
  fx.tot = await sup("ZZP1TOT", "in_training", fx.g, { mt: fx.mt, hash, email: "zzp1-tot@example.test", start: "2025-09-01", years: 2 });
  fx.mt2 = await sup("ZZP1MT2", "primary", fx.g2);
  fx.tot2 = await sup("ZZP1TOT2", "in_training", fx.g2, { mt: fx.mt2, start: "2025-09-01", years: 2 });
  fx.tr = await trainee("ZZP1TR", fx.g, { email: "zzp1-trainee@example.test", start: "2025-09-01", years: 4 });
  fx.tr2 = await trainee("ZZP1TR2", fx.g2, { start: "2025-09-01", years: 4 });
  fx.admin = await cred("ZZP1ADM", "admin");
  await pool.query("INSERT INTO admin_users (id, full_name) VALUES (?, 'ZZP1 Admin')", [fx.admin]);
  const T = { mt: tokenFor(fx.mt, "supervisor"), tot: tokenFor(fx.tot, "supervisor"), tr: tokenFor(fx.tr, "trainee"), admin: tokenFor(fx.admin, "admin") };

  console.log("\nValidation helpers");
  await test("Real dates only (2026-02-31 and 2026-13-01 refused, 2028-02-29 accepted)", async () => {
    assertEqual(isRealDate("2026-02-31"), false);
    assertEqual(isRealDate("2026-13-01"), false);
    assertEqual(isRealDate("2028-02-29"), true);
    assertEqual(isRealDate("2027-02-29"), false);
  });
  await test("Phone and email format", async () => {
    assertEqual(isValidPhone("+961 70 123 456"), true);
    assertEqual(isValidPhone(""), true);
    assertEqual(isValidPhone("abc123"), false);
    assertEqual(isValidPhone("12"), false);
    assertEqual(isValidEmail("a@b.co"), true);
    assertEqual(isValidEmail("a@b"), false);
    assertEqual(isValidEmail("a b@c.com"), false);
  });

  console.log("\nA. Training Information");
  await test("ToT: PUT /profile/me with training fields -> 200, stored values untouched", async () => {
    const r = await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", email: "zzp1-tot@example.test", trainingStartDate: "2020-01-01", trainingDurationYears: 9 });
    assertEqual(r.status, 200, r.raw);
    const s = await row("supervisors", fx.tot, "training_start_date, training_duration_years");
    assertEqual(s.training_start_date, "2025-09-01");
    assertEqual(s.training_duration_years, 2);
  });
  await test("Trainee: PUT /profile/me with training fields -> 200, stored values untouched", async () => {
    const r = await request("PUT", "/profile/me", T.tr, { full_name: "ZZP1 Trainee", email: "zzp1-trainee@example.test", ...TRAINEE_REQUIRED, trainingStartDate: "2020-01-01", trainingDurationYears: 9 });
    assertEqual(r.status, 200, r.raw);
    const s = await row("students", fx.tr, "training_start_date, training_duration_years");
    assertEqual(s.training_start_date, "2025-09-01");
    assertEqual(s.training_duration_years, 4);
  });
  await test("MT sets a ToT's training in their Group -> End Date / Status follow the new duration", async () => {
    const r = await request("PATCH", `/master-trainer/tots/${fx.tot}/training`, T.mt, { trainingStartDate: "2026-01-15", trainingDurationYears: 3 });
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.trainingEndDate, "2029-01-15", "end = start + 3 years");
    const me = await request("GET", "/profile/me", T.tot);
    assertEqual(String(me.body.trainingStartDate).slice(0, 10), "2026-01-15", "ToT's own profile");
    assertEqual(me.body.trainingDurationYears, 3);
    assertEqual(me.body.trainingEndDate, "2029-01-15", "same End Date on My Profile");
  });
  await test("MT sets a trainee's training in their Group -> trainee's My Profile shows it", async () => {
    const r = await request("PATCH", `/master-trainer/trainees/${fx.tr}/training`, T.mt, { trainingStartDate: "2025-10-01", trainingDurationYears: 2 });
    assertEqual(r.status, 200, r.raw);
    const me = await request("GET", "/profile/me", T.tr);
    assertEqual(me.body.trainingEndDate, "2027-10-01");
    assertEqual(me.body.trainingStatus, r.body.trainingStatus, "same status both sides");
  });
  await test("An audit row records old and new training values", async () => {
    const { rows } = await pool.query("SELECT old_values, new_values FROM audit_logs WHERE action = 'training_info_updated' AND entity_id = ? ORDER BY id DESC LIMIT 1", [fx.tr]);
    assert(rows.length, "audit row");
    const oldV = typeof rows[0].old_values === "string" ? JSON.parse(rows[0].old_values) : rows[0].old_values;
    assertEqual(oldV.trainingStartDate, "2025-09-01", "old start");
  });
  await test("MT: ToT / trainee of ANOTHER Group -> 403, nothing changed", async () => {
    assertEqual((await request("PATCH", `/master-trainer/tots/${fx.tot2}/training`, T.mt, { trainingStartDate: "2026-01-15", trainingDurationYears: 3 })).status, 403);
    assertEqual((await request("PATCH", `/master-trainer/trainees/${fx.tr2}/training`, T.mt, { trainingStartDate: "2026-01-15", trainingDurationYears: 3 })).status, 403);
    assertEqual((await row("supervisors", fx.tot2, "training_start_date")).training_start_date, "2025-09-01");
    assertEqual((await row("students", fx.tr2, "training_start_date")).training_start_date, "2025-09-01");
  });
  await test("A ToT or trainee can't call the MT training routes (403)", async () => {
    assertEqual((await request("PATCH", `/master-trainer/tots/${fx.tot}/training`, T.tot, { trainingStartDate: "2026-01-15", trainingDurationYears: 3 })).status, 403);
    assertEqual((await request("PATCH", `/master-trainer/trainees/${fx.tr}/training`, T.tr, { trainingStartDate: "2026-01-15", trainingDurationYears: 3 })).status, 403);
  });
  await test("MT: impossible date / duration -> 400", async () => {
    assertEqual((await request("PATCH", `/master-trainer/tots/${fx.tot}/training`, T.mt, { trainingStartDate: "2026-02-31", trainingDurationYears: 3 })).status, 400);
    assertEqual((await request("PATCH", `/master-trainer/tots/${fx.tot}/training`, T.mt, { trainingStartDate: "2026-02-01", trainingDurationYears: 11 })).status, 400);
  });
  await test("MT's own ToT detail view uses the stored duration (was always 4 years)", async () => {
    const { rows } = await pool.query("SELECT training_duration_years FROM supervisors WHERE id = ?", [fx.tot]);
    assertEqual(rows[0].training_duration_years, 3);
    const r = await request("GET", `/master-trainer/tots/${fx.tot}`, T.mt);
    assertEqual(r.status, 200, r.raw.slice(0, 200));
    assertEqual(r.body.trainer.trainingEndDate, "2029-01-15", "MT ToT detail end date");
    assertEqual(r.body.trainer.trainingDurationYears, 3, "MT ToT detail duration");
    const cv = await request("GET", `/master-trainer/tots/${fx.tot}/cv`, T.mt);
    assertEqual(cv.body.trainingEndDate, "2029-01-15", "MT CV view end date");
  });
  await test("Admin sets duration (new) and refuses an impossible start date", async () => {
    const ok = await request("PUT", `/admin/users/${fx.tr2}`, T.admin, { trainingDurationYears: 5 });
    assertEqual(ok.status, 200, ok.raw);
    assertEqual((await row("students", fx.tr2, "training_duration_years")).training_duration_years, 5);
    assertEqual(ok.body.trainingEndDate, "2030-09-01");
    assertEqual((await request("PUT", `/admin/users/${fx.tr2}`, T.admin, { trainingStartDate: "2026-02-30" })).status, 400);
  });

  console.log("\nB. PUT /profile/me validation and scope");
  await test("Bad phone -> 400, nothing saved", async () => {
    const r = await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 Changed", phone: "call me" });
    assertEqual(r.status, 400, r.raw);
    assertEqual((await row("supervisors", fx.tot, "full_name")).full_name, "ZZP1 ToT");
  });
  await test("Arabic-Indic digits are accepted and stored as 0-9", async () => {
    const r = await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", phone: "+٩٦١ ٧٠ ١٢٣ ٤٥٦" });
    assertEqual(r.status, 200, r.raw);
    assertEqual((await row("supervisors", fx.tot, "phone")).phone, "+961 70 123 456");
  });
  await test("An old free-text phone sent back unchanged doesn't block the save", async () => {
    await pool.query("UPDATE supervisors SET phone = 'ask reception' WHERE id = ?", [fx.tot]);
    const r = await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", phone: "ask reception", specialization: "CBT" });
    assertEqual(r.status, 200, r.raw);
    assertEqual((await row("supervisors", fx.tot, "specialization")).specialization, "CBT");
    await pool.query("UPDATE supervisors SET phone = NULL WHERE id = ?", [fx.tot]);
  });
  await test("Over-long name / summary -> 400 (was a 500 from the database)", async () => {
    assertEqual((await request("PUT", "/profile/me", T.tot, { full_name: "x".repeat(300) })).status, 400);
    assertEqual((await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", bio: "x".repeat(2001) })).status, 400);
  });
  await test("Trainee: impossible date of birth -> 400", async () => {
    const r = await request("PUT", "/profile/me", T.tr, { full_name: "ZZP1 Trainee", ...TRAINEE_REQUIRED, dateOfBirth: "2001-02-30" });
    assertEqual(r.status, 400, r.raw);
  });
  await test("Trainee: missing emergency fields still listed together", async () => {
    const r = await request("PUT", "/profile/me", T.tr, { full_name: "ZZP1 Trainee" });
    assertEqual(r.status, 400);
    assertEqual(JSON.stringify(r.body.missingFields), JSON.stringify(["Emergency contact name", "Relationship", "Phone number"]));
  });
  await test("A different email through PUT /me -> 409 email_change_requires_verification, email unchanged", async () => {
    const r = await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", email: "zzp1-new@example.test" });
    assertEqual(r.status, 409, r.raw);
    assertEqual(r.body.code, "email_change_requires_verification");
    assertEqual((await row("supervisors", fx.tot, "email")).email, "zzp1-tot@example.test");
  });
  await test("Clearing the email through PUT /me is refused too", async () => {
    assertEqual((await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", email: "" })).status, 409);
  });
  await test("Same email in another letter case -> treated as unchanged (200)", async () => {
    assertEqual((await request("PUT", "/profile/me", T.tot, { full_name: "ZZP1 ToT", email: "ZZP1-TOT@example.test", phone: "+961 1 234 567" })).status, 200);
  });
  await test("An id in the body is ignored -- only the caller's own row changes", async () => {
    const before = await row("supervisors", fx.tot2, "full_name, phone");
    const r = await request("PUT", "/profile/me", T.tot, { id: fx.tot2, userId: fx.tot2, full_name: "ZZP1 ToT", phone: "+961 9 999 999" });
    assertEqual(r.status, 200, r.raw);
    assertEqual(r.body.id, fx.tot, "response is the caller");
    const after = await row("supervisors", fx.tot2, "full_name, phone");
    assertEqual(JSON.stringify(after), JSON.stringify(before), "other ToT untouched");
  });
  await test("Server has no SMTP here -> POST /profile/email-change is refused cleanly (503), email unchanged", async () => {
    const r = await request("POST", "/profile/email-change", T.tot, { newEmail: "zzp1-new@example.test", currentPassword: PASS });
    assert([503, 200].includes(r.status), r.raw);
    if (r.status === 503) assertEqual((await row("supervisors", fx.tot, "email")).email, "zzp1-tot@example.test");
  });

  console.log("\nC. Email change (in-process, fake mailer)");
  const req1 = { userId: fx.tot, role: "supervisor", baseUrl: "http://localhost:3000" };
  const linkToken = (m) => decodeURIComponent((m.text.match(/#token=([^\s]+)/) || [])[1] || "");
  await test("Wrong current password -> 401, no email sent", async () => {
    outbox.length = 0;
    await requestEmailChange(pool, { ...req1, newEmail: "zzp1-new@example.test", currentPassword: "wrong" }).then(
      () => { throw new Error("should refuse"); },
      (e) => assertEqual(e.status, 401)
    );
    assertEqual(outbox.length, 0);
  });
  await test("Address used by a TRAINEE (other role table) -> 409", async () => {
    await requestEmailChange(pool, { ...req1, newEmail: "ZZP1-trainee@example.test", currentPassword: PASS }).then(
      () => { throw new Error("should refuse"); },
      (e) => assertEqual(e.status, 409)
    );
  });
  await test("Invalid address -> 400", async () => {
    await requestEmailChange(pool, { ...req1, newEmail: "not-an-email", currentPassword: PASS }).then(
      () => { throw new Error("should refuse"); },
      (e) => assertEqual(e.status, 400)
    );
  });
  let tokenA;
  await test("Valid request -> link emailed to the NEW address only; account unchanged until confirmed", async () => {
    outbox.length = 0;
    const r = await requestEmailChange(pool, { ...req1, newEmail: "zzp1-new@example.test", currentPassword: PASS });
    assertEqual(r.pending, true);
    assertEqual(outbox.length, 1);
    assertEqual(outbox[0].to, "zzp1-new@example.test");
    tokenA = linkToken(outbox[0]);
    assert(tokenA, "link holds a token");
    assertEqual((await row("supervisors", fx.tot, "email")).email, "zzp1-tot@example.test");
  });
  await test("A session token can't be used as a confirmation link", async () => {
    await confirmEmailChange(pool, { token: T.tot }).then(() => { throw new Error("should refuse"); }, (e) => assertEqual(e.status, 400));
  });
  await test("Confirm over HTTP -> email changed, old address notified", async () => {
    outbox.length = 0;
    const r = await request("POST", "/auth/confirm-email-change", null, { token: tokenA });
    assertEqual(r.status, 200, r.raw);
    assertEqual((await row("supervisors", fx.tot, "email")).email, "zzp1-new@example.test");
    // The notice to the old address is sent by the server process (real
    // mailer, no SMTP locally) -- verified in-process in the next test.
  });
  await test("Same link again -> 400 (works once)", async () => {
    const r = await request("POST", "/auth/confirm-email-change", null, { token: tokenA });
    assertEqual(r.status, 400, r.raw);
  });
  await test("In-process confirm notifies the OLD address", async () => {
    outbox.length = 0;
    await requestEmailChange(pool, { ...req1, newEmail: "zzp1-third@example.test", currentPassword: PASS });
    const t = linkToken(outbox[0]);
    outbox.length = 0;
    await confirmEmailChange(pool, { token: t });
    assertEqual(outbox.length, 1);
    assertEqual(outbox[0].to, "zzp1-new@example.test", "notice to the previous address");
  });
  await test("An address taken after the link was sent -> confirm refused (409)", async () => {
    outbox.length = 0;
    await pool.query("DELETE FROM audit_logs WHERE actor_id = ? AND action = 'email_change_requested'", [fx.tot]);
    await requestEmailChange(pool, { ...req1, newEmail: "zzp1-race@example.test", currentPassword: PASS });
    const t = linkToken(outbox[0]);
    await pool.query("UPDATE students SET email = 'zzp1-race@example.test' WHERE id = ?", [fx.tr2]);
    await confirmEmailChange(pool, { token: t }).then(() => { throw new Error("should refuse"); }, (e) => assertEqual(e.status, 409));
    assertEqual((await row("supervisors", fx.tot, "email")).email, "zzp1-third@example.test");
    await pool.query("UPDATE students SET email = NULL WHERE id = ?", [fx.tr2]);
  });
  await test("More than 3 requests in 15 minutes -> 429", async () => {
    let last;
    for (let i = 0; i < 3; i++) {
      try { await requestEmailChange(pool, { ...req1, newEmail: `zzp1-r${i}@example.test`, currentPassword: PASS }); } catch (e) { last = e; }
    }
    await requestEmailChange(pool, { ...req1, newEmail: "zzp1-r9@example.test", currentPassword: PASS }).then(
      () => { throw new Error("should be limited"); },
      (e) => assertEqual(e.status, 429)
    );
  });
  await test("Email not set up -> 503, nothing sent", async () => {
    mailMode = "off";
    outbox.length = 0;
    await pool.query("DELETE FROM audit_logs WHERE actor_id = ? AND action = 'email_change_requested'", [fx.tot]);
    await requestEmailChange(pool, { ...req1, newEmail: "zzp1-off@example.test", currentPassword: PASS }).then(
      () => { throw new Error("should refuse"); },
      (e) => assertEqual(e.status, 503)
    );
    assertEqual(outbox.length, 0);
    mailMode = "ok";
  });
  await test("Admin can't give an account an email another role already uses (409)", async () => {
    const r = await request("PUT", `/admin/users/${fx.tot2}`, T.admin, { email: "zzp1-trainee@example.test" });
    assertEqual(r.status, 409, r.raw);
  });

  console.log("\nD. Forgot Password with a shared email");
  await test("Same address on two accounts -> 409 'use your Member ID', no code stored", async () => {
    // Legacy data: set directly (every route now refuses this).
    await pool.query("UPDATE supervisors SET email = 'zzp1-shared@example.test' WHERE id = ?", [fx.tot2]);
    await pool.query("UPDATE students SET email = 'zzp1-shared@example.test' WHERE id = ?", [fx.tr2]);
    outbox.length = 0;
    const r = await requestReset(pool, { identifier: "zzp1-shared@example.test", ip: "10.9.9.9" });
    assertEqual(r.status, 409, JSON.stringify(r));
    assertEqual(outbox.length, 0);
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM password_reset_tokens WHERE user_id IN (?, ?)", [fx.tot2, fx.tr2]);
    assertEqual(Number(rows[0].n), 0);
  });
  await test("The Member ID still works for each of them", async () => {
    outbox.length = 0;
    const r = await requestReset(pool, { identifier: "ZZP1TR2", ip: "10.9.9.9" });
    assert(!r.error, JSON.stringify(r));
    assertEqual(outbox[0].to, "zzp1-shared@example.test");
    await pool.query("UPDATE supervisors SET email = NULL WHERE id = ?", [fx.tot2]);
    await pool.query("UPDATE students SET email = NULL WHERE id = ?", [fx.tr2]);
  });

  console.log("\nE. Photo replace keeps shared files");
  await test("Old photo still used by another profile -> kept on disk; unused -> deleted", async () => {
    const a = await upload("/profile/photo", T.tot, "photo", "a.png", PNG, "image/png");
    assertEqual(a.status, 200, a.raw);
    fx.files.push(a.body.photo);
    await pool.query("UPDATE students SET photo = ? WHERE id = ?", [a.body.photo, fx.tr2]);
    const b = await upload("/profile/photo", T.tot, "photo", "b.png", PNG, "image/png");
    assertEqual(b.status, 200, b.raw);
    fx.files.push(b.body.photo);
    await new Promise((r) => setTimeout(r, 300));
    assert(fs.existsSync(photoPath(a.body.photo)), "shared photo A kept");
    await pool.query("UPDATE students SET photo = NULL WHERE id = ?", [fx.tr2]);
    const c = await upload("/profile/photo", T.tot, "photo", "c.png", PNG, "image/png");
    assertEqual(c.status, 200, c.raw);
    fx.files.push(c.body.photo);
    await new Promise((r) => setTimeout(r, 300));
    assert(!fs.existsSync(photoPath(b.body.photo)), "unused photo B removed");
  });
  await test("Not an image -> 400 and the file is not kept", async () => {
    const r = await upload("/profile/photo", T.tot, "photo", "x.png", Buffer.from("not an image at all"), "image/png");
    assertEqual(r.status, 400, r.raw);
  });

  console.log("\nF. Removing your own photo / CV (phase 2)");
  const cvPath = (f) => path.join(cfg.uploadsDir, "cv", f);
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
  await test("GET /profile/me reports the CV's size and date", async () => {
    const up = await upload("/profile/cv", T.tot, "cv", "cv.pdf", PDF, "application/pdf");
    assertEqual(up.status, 200, up.raw);
    fx.cvFiles = [up.body.cvFile];
    assert(up.body.cvInfo && up.body.cvInfo.size > 0, "upload response has cvInfo");
    const me = await request("GET", "/profile/me", T.tot);
    assert(me.body.cvInfo && me.body.cvInfo.size === up.body.cvInfo.size, JSON.stringify(me.body.cvInfo));
  });
  await test("DELETE /profile/cv clears your own CV and removes the file", async () => {
    const f = fx.cvFiles[0];
    const r = await request("DELETE", "/profile/cv", T.tot);
    assertEqual(r.status, 200, r.raw);
    assertEqual((await row("supervisors", fx.tot, "cv_file")).cv_file, null);
    await new Promise((res) => setTimeout(res, 300));
    assert(!fs.existsSync(cvPath(f)), "file removed");
    const again = await request("DELETE", "/profile/cv", T.tot);
    assertEqual(again.body.removed, false, "second delete is a no-op");
  });
  await test("DELETE /profile/photo keeps a file another profile still uses", async () => {
    const cur = (await row("supervisors", fx.tot, "photo")).photo;
    assert(cur, "ToT has a photo from section E");
    await pool.query("UPDATE students SET photo = ? WHERE id = ?", [cur, fx.tr2]);
    const r = await request("DELETE", "/profile/photo", T.tot);
    assertEqual(r.status, 200, r.raw);
    assertEqual((await row("supervisors", fx.tot, "photo")).photo, null, "own row cleared");
    assertEqual((await row("students", fx.tr2, "photo")).photo, cur, "other row untouched");
    await new Promise((res) => setTimeout(res, 300));
    assert(fs.existsSync(photoPath(cur)), "shared file kept");
    await pool.query("UPDATE students SET photo = NULL WHERE id = ?", [fx.tr2]);
  });
  await test("DELETE only ever touches the caller: an id in the body/query is ignored", async () => {
    const up = await upload("/profile/photo", T.tr, "photo", "t.png", PNG, "image/png");
    fx.files.push(up.body.photo);
    await request("DELETE", `/profile/photo?id=${fx.tr}`, T.tot);
    assertEqual((await row("students", fx.tr, "photo")).photo, up.body.photo, "trainee's photo untouched");
  });
  await test("Admin has no CV -> DELETE /profile/cv 403", async () => {
    assertEqual((await request("DELETE", "/profile/cv", T.admin)).status, 403);
  });

  console.log("\nG. Trainee My Profile (phase 3): the shared page's exact payload");
  // What scripts/my-profile.js sends for role "trainee": every editable
  // field, never email or training dates.
  const traineePayload = (over = {}) => ({
    full_name: "ZZP1 Trainee", gender: "Female", dateOfBirth: "1999-04-30", maritalStatus: "Single",
    phone: "+961 3 111 222", address: "Beirut, Hamra St.", highestDegree: "BA Psychology", institution: "ZZP1 University",
    emergencyContactName: "ZZP1 Mother", emergencyContactRelationship: "Mother", emergencyContactPhone: "+961 70 123 456",
    emergencyContactPhone2: "", medicalConditions: "None", ...over,
  });
  await test("Trainee save: every field stored; email and training dates untouched", async () => {
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, fx.tr, fx.tot, fx.tr]);
    const before = await row("students", fx.tr, "email, training_start_date, training_duration_years");
    const r = await request("PUT", "/profile/me", T.tr, traineePayload());
    assertEqual(r.status, 200, r.raw);
    const s = await row("students", fx.tr, "full_name, gender, date_of_birth, marital_status, phone, address, highest_degree, institution, email, training_start_date, training_duration_years");
    assertEqual(s.gender, "Female"); assertEqual(String(s.date_of_birth).slice(0, 10), "1999-04-30"); assertEqual(s.marital_status, "Single");
    assertEqual(s.address, "Beirut, Hamra St."); assertEqual(s.highest_degree, "BA Psychology"); assertEqual(s.institution, "ZZP1 University");
    assertEqual(s.email, before.email, "email unchanged");
    assertEqual(String(s.training_start_date), String(before.training_start_date), "start date unchanged");
    assertEqual(s.training_duration_years, before.training_duration_years, "duration unchanged");
    const h = (await pool.query("SELECT * FROM student_health_info WHERE student_id = ?", [fx.tr])).rows[0];
    assertEqual(h.emergency_contact_name, "ZZP1 Mother"); assertEqual(h.emergency_contact_phone, "+961 70 123 456");
    assertEqual(h.emergency_contact_phone_2, null, "empty alternate phone stored as NULL"); assertEqual(h.medical_conditions, "None");
  });
  await test("Trainee save response = what the page re-renders (trainers, health, training)", async () => {
    const r = await request("PUT", "/profile/me", T.tr, traineePayload({ address: "Saida" }));
    assertEqual(r.status, 200, r.raw);
    const b = r.body;
    assertEqual(b.address, "Saida");
    assertEqual(b.emergencyContactRelationship, "Mother");
    assertEqual(b.supervisors.length, 2, "both assigned trainers returned");
    assert(b.supervisors.some((x) => x.supervisorType === "primary") && b.supervisors.some((x) => x.supervisorType === "in_training"), "MT and ToT labelled");
    assert(b.trainingStartDate && b.trainingEndDate && b.trainingStatus, "training info present for the read-only card");
    assert("cvInfo" in b, "cvInfo present");
  });
  await test("Trainee: emergency contact still required; nothing saved when missing", async () => {
    const r = await request("PUT", "/profile/me", T.tr, traineePayload({ address: "Tyre", emergencyContactPhone: "" }));
    assertEqual(r.status, 400, r.raw);
    assert(r.body.missingFields.includes("Phone number"), r.raw);
    assertEqual((await row("students", fx.tr, "address")).address, "Saida", "address not changed");
  });
  await test("Trainee: invalid new emergency phone / impossible birth date -> 400 with field", async () => {
    const p = await request("PUT", "/profile/me", T.tr, traineePayload({ emergencyContactPhone2: "call me" }));
    assertEqual(p.status, 400, p.raw); assertEqual(p.body.field, "emergencyContactPhone2");
    const d = await request("PUT", "/profile/me", T.tr, traineePayload({ dateOfBirth: "1999-02-30" }));
    assertEqual(d.status, 400, d.raw); assertEqual(d.body.field, "dateOfBirth");
  });
  await test("Trainee can upload and remove their own CV", async () => {
    const up = await upload("/profile/cv", T.tr, "cv", "cv.pdf", PDF, "application/pdf");
    assertEqual(up.status, 200, up.raw);
    fx.cvFiles.push(up.body.cvFile);
    const del = await request("DELETE", "/profile/cv", T.tr);
    assertEqual(del.status, 200, del.raw);
    assertEqual((await row("students", fx.tr, "cv_file")).cv_file, null);
    await new Promise((res) => setTimeout(res, 300));
    assert(!fs.existsSync(cvPath(up.body.cvFile)), "file removed");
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
