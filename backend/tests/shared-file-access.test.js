// "You don't have access to this file" for people who DO have access.
//
// 1. One assignment sent to a ToT's whole caseload is one row per trainee,
//    all sharing ONE attachment file. The download check read only the
//    first row found, so every trainee except one got 403 on the file
//    they had just been assigned.
// 2. The same for a group session's attachment (one row per trainee).
// 3. A Master Trainer's Materials page lists every material of the Group's
//    ToTs, but opening one answered 403 (only the author was allowed).
//
// Each case is checked both ways: the people it is for get the file, and
// everyone else (another Group, a ToT who is not the author, a trainee not
// in the caseload) is still refused.
//
// Run: node tests/shared-file-access.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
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
function send(method, urlPath, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + urlPath, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
const fileStatus = async (subfolder, filename, token) =>
  (await send("GET", `/uploads/${subfolder}/${filename}?token=${encodeURIComponent(token)}`, {})).status;

/** POST /api/supervisor/assignments exactly as the ToT page does: multipart with one PDF. */
function postAssignment(token, title) {
  const boundary = "----zzsfa" + crypto.randomBytes(8).toString("hex");
  const parts = [];
  const field = (name, value) =>
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  field("title", title);
  field("description", "Read the attached file");
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="brief.pdf"\r\nContent-Type: application/pdf\r\n\r\n`));
  parts.push(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  return send("POST", "/api/supervisor/assignments", {
    Authorization: `Bearer ${token}`,
    "Content-Type": `multipart/form-data; boundary=${boundary}`,
    "Content-Length": body.length,
  }, body);
}

const fx = { files: [] };
async function cleanup() {
  const ids = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZSFA%'";
  const { rows: af } = await pool.query(`SELECT DISTINCT attachment_filename AS f FROM assignments WHERE supervisor_id IN (${ids}) AND attachment_filename IS NOT NULL`);
  for (const r of af) fs.rmSync(path.join(cfg.uploadsDir, "assignments", r.f), { force: true });
  // Migration 042 (when applied): batch attachments and batches.
  try {
    const { rows: bf } = await pool.query(`SELECT aa.filename AS f FROM assignment_attachments aa JOIN assignment_batches b ON b.id = aa.batch_id WHERE b.created_by IN (${ids})`);
    for (const r of bf) fs.rmSync(path.join(cfg.uploadsDir, "assignments", r.f), { force: true });
    await pool.query(`DELETE FROM assignments WHERE supervisor_id IN (${ids})`);
    await pool.query(`DELETE FROM assignment_batches WHERE created_by IN (${ids})`);
  } catch (err) {
    if (err.code !== "ER_NO_SUCH_TABLE") throw err;
  }
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${ids})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${ids})`);
  await pool.query(`DELETE FROM assignments WHERE supervisor_id IN (${ids})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${ids})`);
  await pool.query(`DELETE FROM learning_materials WHERE supervisor_id IN (${ids})`);
  await pool.query(`DELETE FROM training_materials_notice_acceptances WHERE user_id IN (${ids})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${ids})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${ids})`);
  await pool.query(`DELETE FROM students WHERE id IN (${ids})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZSFA%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZSFA%'");
  for (const f of fx.files) fs.rmSync(path.join(cfg.uploadsDir, f), { force: true });
}
async function cred(code, role) {
  const id = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, role])).insertId;
  await pool.query("INSERT INTO training_materials_notice_acceptances (user_id, notice_version) VALUES (?, ?)", [id, CURRENT_VERSION]);
  return id;
}
async function setup() {
  await cleanup();
  fx.groupA = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZSFA Group A')")).insertId;
  fx.groupB = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZSFA Group B')")).insertId;
  fx.mt = await cred("ZZSFAMT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZSFA Master Trainer', 'primary', ?)", [fx.mt, fx.groupA]);
  fx.tot = await cred("ZZSFATOT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZSFA ToT', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.groupA]);
  fx.tot2 = await cred("ZZSFATOT2", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZSFA ToT Two', 'in_training', ?, ?)", [fx.tot2, fx.mt, fx.groupA]);
  fx.mtB = await cred("ZZSFAMTB", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZSFA Other MT', 'primary', ?)", [fx.mtB, fx.groupB]);
  fx.trainees = [];
  for (let i = 1; i <= 3; i++) {
    const id = await cred(`ZZSFAS${i}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZSFA Trainee ${i}`, fx.groupA]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot, id]);
    fx.trainees.push(id);
  }
  fx.outsider = await cred("ZZSFAOUT", "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, 'ZZSFA Outsider', ?)", [fx.outsider, fx.groupB]);
}
function diskFile(subfolder, ext) {
  const filename = `zzsfa-${crypto.randomBytes(8).toString("hex")}${ext}`;
  fs.mkdirSync(path.join(cfg.uploadsDir, subfolder), { recursive: true });
  fs.writeFileSync(path.join(cfg.uploadsDir, subfolder, filename), "%PDF-1.4\n% ZZSFA test file\n");
  fx.files.push(path.join(subfolder, filename));
  return filename;
}

async function main() {
  console.log("Setting up isolated ZZSFA fixtures...\n");
  await setup();
  const T = {
    mt: tokenFor(fx.mt, "supervisor"),
    tot: tokenFor(fx.tot, "supervisor"),
    tot2: tokenFor(fx.tot2, "supervisor"),
    mtB: tokenFor(fx.mtB, "supervisor"),
    trainees: fx.trainees.map((id) => tokenFor(id, "trainee")),
    outsider: tokenFor(fx.outsider, "trainee"),
  };

  console.log("One assignment with an attachment, sent to the whole caseload");
  let attachment;
  await test("ToT creates it through the real endpoint -> one row per trainee, ONE shared file", async () => {
    const res = await postAssignment(T.tot, "ZZSFA Reading task");
    assertEqual(res.status, 201, `create (${res.raw})`);
    assertEqual(res.body.createdIds.length, 3, "rows created");
    // Older code keeps the file in assignments.attachment_filename; since
    // migration 042 it is an assignment_attachments row of the batch.
    const { rows } = await pool.query(
      `SELECT DISTINCT attachment_filename AS f FROM assignments WHERE supervisor_id = ? AND attachment_filename IS NOT NULL
       UNION SELECT aa.filename FROM assignment_attachments aa JOIN assignments a ON a.batch_id = aa.batch_id WHERE a.supervisor_id = ?`,
      [fx.tot, fx.tot]
    ).catch(() => pool.query("SELECT DISTINCT attachment_filename AS f FROM assignments WHERE supervisor_id = ? AND attachment_filename IS NOT NULL", [fx.tot]));
    assertEqual(rows.length, 1, "distinct attachment files");
    attachment = rows[0].f;
  });
  await test("EVERY trainee it was sent to can open the attachment (was 403 for all but one)", async () => {
    for (let i = 0; i < 3; i++) assertEqual(await fileStatus("assignments", attachment, T.trainees[i]), 200, `trainee ${i + 1}`);
  });
  await test("Each trainee sees the assignment in their own list", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await send("GET", "/api/profile/assignments", { Authorization: `Bearer ${T.trainees[i]}` });
      assertEqual(res.status, 200, `list ${i + 1}`);
      const list = res.body.assignments || res.body;
      assertEqual(list.some((a) => a.title === "ZZSFA Reading task"), true, `trainee ${i + 1} sees it`);
    }
  });
  await test("Each trainee got exactly one notification for it", async () => {
    for (const id of fx.trainees) {
      const { rows } = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND notification_type = 'assignment'", [id]);
      assertEqual(Number(rows[0].n), 1, `notifications for ${id}`);
    }
  });
  await test("The ToT who created it can open it", async () => {
    assertEqual(await fileStatus("assignments", attachment, T.tot), 200);
  });
  await test("Still refused: a trainee of another Group, another ToT, another Group's MT", async () => {
    assertEqual(await fileStatus("assignments", attachment, T.outsider), 403, "outsider trainee");
    assertEqual(await fileStatus("assignments", attachment, T.tot2), 403, "other ToT");
    assertEqual(await fileStatus("assignments", attachment, T.mtB), 403, "other Group's MT");
  });

  console.log("\nA group session attachment shared by every trainee row");
  await test("Every trainee of the session can open it; others are refused", async () => {
    const f = diskFile("sessions", ".pdf");
    for (const id of fx.trainees) {
      await pool.query(
        "INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, attachment_filename, attachment_original_name) VALUES (?, ?, 'training', 'ZZSFA Day', CURDATE(), 60, 'completed', ?, 'day.pdf')",
        [id, fx.tot, f]
      );
    }
    for (let i = 0; i < 3; i++) assertEqual(await fileStatus("sessions", f, T.trainees[i]), 200, `trainee ${i + 1}`);
    assertEqual(await fileStatus("sessions", f, T.tot), 200, "the ToT");
    assertEqual(await fileStatus("sessions", f, T.outsider), 403, "outsider");
    assertEqual(await fileStatus("sessions", f, T.tot2), 403, "other ToT");
  });

  console.log("\nA ToT's material, opened from the Master Trainer's Materials page");
  await test("The Group's Master Trainer can open it (was 403); trainees keep access", async () => {
    const f = diskFile("materials", ".pdf");
    await pool.query(
      "INSERT INTO learning_materials (supervisor_id, title, material_type, filename, original_name) VALUES (?, 'ZZSFA Handout', 'document', ?, 'handout.pdf')",
      [fx.tot, f]
    );
    const list = await send("GET", "/api/master-trainer/materials", { Authorization: `Bearer ${T.mt}` });
    assertEqual(list.status, 200, "MT list");
    assertEqual(list.body.materials.some((m) => m.title === "ZZSFA Handout"), true, "listed for the MT");
    assertEqual(await fileStatus("materials", f, T.mt), 200, "Master Trainer");
    assertEqual(await fileStatus("materials", f, T.tot), 200, "author");
    for (let i = 0; i < 3; i++) assertEqual(await fileStatus("materials", f, T.trainees[i]), 200, `trainee ${i + 1}`);
    fx.materialFile = f;
  });
  await test("Still refused: another ToT of the Group, another Group's MT, an outside trainee", async () => {
    assertEqual(await fileStatus("materials", fx.materialFile, T.tot2), 403, "other ToT");
    assertEqual(await fileStatus("materials", fx.materialFile, T.mtB), 403, "other Group's MT");
    assertEqual(await fileStatus("materials", fx.materialFile, T.outsider), 403, "outsider");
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
