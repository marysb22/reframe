// Editing and deleting assignments: the trainer who sent it, and the Master
// Trainer for every trainee assignment of their Group.
//
//   * The MT opens and edits any trainee assignment sent by a trainer of
//     their own Group (and their own). Not an assignment a ToT sent to the
//     MT, and nothing from another Group.
//   * The sender (ToT or MT) can delete their own; the MT also any trainee
//     assignment of their Group. Delete removes the whole assignment (every
//     recipient row, the batch, its files, its notifications, and any email
//     about it that has not gone out yet) and writes an audit row.
//   * Delete is refused (409) once any recipient has handed in work; the
//     assignment can still be edited.
//   * A ToT's reach is unchanged: only their own assignments. Another ToT,
//     an MT of another Group and a trainee can't delete.
//
// Real HTTP API + DB on isolated ZZMA fixtures, removed at the end.
// Run: node tests/mt-assignment-manage.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZMA";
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
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
const tok = (id) => jwt.sign({ id, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" });

function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { Authorization: `Bearer ${token}` };
    if (data) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = Buffer.byteLength(data); }
    const req = http.request(BASE + "/api" + urlPath, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const fx = {};
const asgDir = path.join(cfg.uploadsDir, "assignments");

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  const { rows: g } = await pool.query(`SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`);
  const gids = g.map((r) => r.id);
  if (ids.length) {
    const { rows: a } = await pool.query("SELECT id FROM assignments WHERE supervisor_id IN (?) OR student_id IN (?) OR recipient_supervisor_id IN (?)", [ids, ids, ids]);
    const aids = a.map((r) => r.id);
    if (aids.length) {
      await pool.query("DELETE FROM assignment_submissions WHERE assignment_id IN (?)", [aids]);
      await pool.query("DELETE FROM assignments WHERE id IN (?)", [aids]);
    }
    const { rows: files } = await pool.query("SELECT af.filename FROM assignment_attachments af JOIN assignment_batches b ON b.id = af.batch_id WHERE b.created_by IN (?)", [ids]);
    for (const f of files) fs.rmSync(path.join(asgDir, path.basename(f.filename)), { force: true });
    await pool.query("DELETE FROM assignment_batches WHERE created_by IN (?)", [ids]);
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM email_outbox WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  if (gids.length) await pool.query("DELETE FROM trainer_groups WHERE id IN (?)", [gids]);
  for (const f of fs.existsSync(asgDir) ? fs.readdirSync(asgDir) : []) if (f.startsWith(`${P}-`)) fs.rmSync(path.join(asgDir, f), { force: true });
}
async function cred(code) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', 'supervisor', 'active', FALSE)", [code])).insertId;
}
async function credStudent(code) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', 'trainee', 'active', FALSE)", [code])).insertId;
}

// One batched assignment from `from` to trainees (or, with toSupervisor, to
// that supervisor). Returns { batch, ids }.
async function batched({ from, title, trainees = [], toSupervisor = null, file = null }) {
  const batch = (await pool.query(
    "INSERT INTO assignment_batches (created_by, title, due_date, recipient_kind) VALUES (?, ?, '2026-12-30', ?)",
    [from, title, toSupervisor ? "master_trainer" : "trainees"]
  )).insertId;
  const ids = [];
  for (const t of trainees) {
    ids.push((await pool.query("INSERT INTO assignments (student_id, supervisor_id, batch_id, title, due_date) VALUES (?, ?, ?, ?, '2026-12-30')", [t, from, batch, title])).insertId);
  }
  if (toSupervisor) {
    ids.push((await pool.query("INSERT INTO assignments (recipient_supervisor_id, supervisor_id, batch_id, title, due_date) VALUES (?, ?, ?, ?, '2026-12-30')", [toSupervisor, from, batch, title])).insertId);
  }
  if (file) {
    fs.mkdirSync(asgDir, { recursive: true });
    fs.writeFileSync(path.join(asgDir, file), "test file");
    await pool.query("INSERT INTO assignment_attachments (batch_id, filename, original_name, size_bytes, uploaded_by) VALUES (?, ?, 'brief.pdf', 9, ?)", [batch, file, from]);
  }
  for (const [i, aid] of ids.entries()) {
    const rcpt = toSupervisor || trainees[i];
    await pool.query("INSERT INTO notifications (recipient_id, notification_type, title, related_entity_type, related_entity_id) VALUES (?, 'assignment', ?, ?, ?)", [rcpt, `New: ${title}`, toSupervisor ? "received_assignment" : "assignment", aid]);
  }
  return { batch, ids };
}
const count = async (sql, params) => Number((await pool.query(sql, params)).rows[0].n);

async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other Group')`)).insertId;
  fx.mt = await cred(`${P}MT`);
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMA Master', 'primary', ?)", [fx.mt, fx.g]);
  fx.mt2 = await cred(`${P}MT2`);
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZMA Other Master', 'primary', ?)", [fx.mt2, fx.g2]);
  for (const k of ["A", "B"]) {
    fx[k] = await cred(`${P}TOT${k}`);
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx[k], `ZZMA ToT ${k}`, fx.mt, fx.g]);
  }
  for (const k of ["t1", "t2"]) {
    fx[k] = await credStudent(`${P}${k}`);
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year, lifecycle_status) VALUES (?, ?, ?, 1, 'active')", [fx[k], `ZZMA ${k}`, fx.g]);
    for (const t of ["A", "B"]) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx[t], fx[k]]);
  }
  // X: ToT A -> both trainees, with a file.
  fx.X = await batched({ from: fx.A, title: "ZZMA X", trainees: [fx.t1, fx.t2], file: `${P}-x.pdf` });
  // Y: ToT B -> t1, already handed in.
  fx.Y = await batched({ from: fx.B, title: "ZZMA Y", trainees: [fx.t1] });
  await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zzma-sub.pdf', 'work.pdf')", [fx.Y.ids[0], fx.t1]);
  // Z: ToT A -> the MT (not a trainee assignment).
  fx.Z = await batched({ from: fx.A, title: "ZZMA Z", toSupervisor: fx.mt });
  // M: the MT's own, to t1.
  fx.M = await batched({ from: fx.mt, title: "ZZMA M", trainees: [fx.t1] });
  // L: an assignment from before batches, ToT A -> both trainees (two rows
  // made in the same minute), plus one unrelated legacy row by ToT A.
  const legacy = [];
  for (const t of [fx.t1, fx.t2]) {
    legacy.push((await pool.query(
      "INSERT INTO assignments (student_id, supervisor_id, title, due_date, attachment_filename, created_at) VALUES (?, ?, 'ZZMA L', '2026-12-29', ?, '2026-10-05 09:30:10')",
      [t, fx.A, `${P}-legacy.pdf`]
    )).insertId);
  }
  fx.L = legacy;
  fx.Lother = (await pool.query("INSERT INTO assignments (student_id, supervisor_id, title, due_date, created_at) VALUES (?, ?, 'ZZMA L', '2026-12-29', '2026-10-06 11:00:00')", [fx.t1, fx.A])).insertId;
  fs.writeFileSync(path.join(asgDir, `${P}-legacy.pdf`), "legacy file");
  // Emails about L: one not sent yet, one already sent.
  await pool.query("INSERT INTO email_outbox (event_key, recipient_id, template, payload, status) VALUES (?, ?, 'newAssignment', '{}', 'pending')", [`asg-new:${fx.L[0]}`, fx.t1]);
  await pool.query("INSERT INTO email_outbox (event_key, recipient_id, template, payload, status, sent_at) VALUES (?, ?, 'newAssignment', '{}', 'sent', NOW())", [`asg-new:${fx.L[1]}`, fx.t2]);
}

(async () => {
  console.log("MT edit / delete of Group assignments");
  await setup();
  const mt = tok(fx.mt), mt2 = tok(fx.mt2), totA = tok(fx.A), totB = tok(fx.B);

  await test("MT opens and edits an assignment a ToT of the Group sent to trainees", async () => {
    eq((await api("GET", `/supervisor/assignments/${fx.X.ids[0]}`, mt)).status, 200, "GET");
    const r = await api("PUT", `/supervisor/assignments/${fx.X.ids[1]}`, mt, { title: "ZZMA X edited" });
    eq(r.status, 200, "PUT");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE batch_id = ? AND title = 'ZZMA X edited'", [fx.X.batch]), 2, "both recipient rows renamed");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE batch_id = ? AND supervisor_id = ?", [fx.X.batch, fx.A]), 2, "still sent by the ToT");
    eq(await count("SELECT COUNT(*) AS n FROM audit_logs WHERE actor_id = ? AND action = 'assignment edited' AND entity_id = ?", [fx.mt, fx.X.batch]), 1, "audit row by the MT");
  });

  await test("MT can edit an assignment that already has work handed in", async () => {
    eq((await api("PUT", `/supervisor/assignments/${fx.Y.ids[0]}`, mt, { title: "ZZMA Y edited" })).status, 200, "PUT");
  });

  await test("A ToT can't open or edit another ToT's or the MT's assignment", async () => {
    eq((await api("GET", `/supervisor/assignments/${fx.X.ids[0]}`, totB)).status, 404, "ToT B GET X");
    eq((await api("PUT", `/supervisor/assignments/${fx.X.ids[0]}`, totB, { title: "nope" })).status, 404, "ToT B PUT X");
    eq((await api("PUT", `/supervisor/assignments/${fx.M.ids[0]}`, totA, { title: "nope" })).status, 404, "ToT A PUT M");
    eq((await api("PUT", `/supervisor/assignments/${fx.X.ids[0]}`, totA, { title: "ZZMA X by A" })).status, 200, "ToT A still edits its own");
  });

  await test("An MT of another Group gets nothing", async () => {
    eq((await api("GET", `/supervisor/assignments/${fx.X.ids[0]}`, mt2)).status, 404, "GET");
    eq((await api("PUT", `/supervisor/assignments/${fx.X.ids[0]}`, mt2, { title: "nope" })).status, 404, "PUT");
    eq((await api("DELETE", `/supervisor/assignments/${fx.X.ids[0]}`, mt2)).status, 404, "DELETE");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE batch_id = ?", [fx.X.batch]), 2, "untouched");
  });

  await test("Another ToT and a trainee can't delete", async () => {
    eq((await api("DELETE", `/supervisor/assignments/${fx.X.ids[0]}`, totB)).status, 404, "other ToT");
    const trainee = jwt.sign({ id: fx.t1, role: "trainee" }, cfg.jwtSecret, { expiresIn: "1h" });
    eq((await api("DELETE", `/supervisor/assignments/${fx.X.ids[0]}`, trainee)).status, 403, "trainee");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE batch_id = ?", [fx.X.batch]), 2, "untouched");
  });

  await test("The ToT who sent it is refused too once work is handed in", async () => {
    const r = await api("DELETE", `/supervisor/assignments/${fx.Y.ids[0]}`, totB);
    eq(r.status, 409, "status");
    eq(await count("SELECT COUNT(*) AS n FROM assignment_submissions WHERE assignment_id = ?", [fx.Y.ids[0]]), 1, "work kept");
  });

  await test("An assignment a ToT sent to the MT is not the MT's to edit or delete", async () => {
    eq((await api("PUT", `/supervisor/assignments/${fx.Z.ids[0]}`, mt, { title: "nope" })).status, 404, "PUT");
    eq((await api("DELETE", `/supervisor/assignments/${fx.Z.ids[0]}`, mt)).status, 404, "DELETE");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id = ?", [fx.Z.ids[0]]), 1, "untouched");
  });

  await test("The ToT who sent it deletes their own assignment (sent by mistake)", async () => {
    const r = await api("DELETE", `/supervisor/assignments/${fx.Z.ids[0]}`, totA);
    eq(r.status, 200, "status");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id = ?", [fx.Z.ids[0]]), 0, "gone");
    eq(await count("SELECT COUNT(*) AS n FROM assignment_batches WHERE id = ?", [fx.Z.batch]), 0, "batch gone");
    eq(await count("SELECT COUNT(*) AS n FROM notifications WHERE related_entity_id = ? AND related_entity_type = 'received_assignment'", [fx.Z.ids[0]]), 0, "MT's notification gone");
    eq(await count("SELECT COUNT(*) AS n FROM audit_logs WHERE actor_id = ? AND action = 'assignment deleted'", [fx.A]), 1, "audit row by the ToT");
  });

  await test("Delete is refused once work is handed in, and nothing is removed", async () => {
    const r = await api("DELETE", `/supervisor/assignments/${fx.Y.ids[0]}`, mt);
    eq(r.status, 409, "status");
    eq(r.body && r.body.code, "has_submissions", "code");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id = ?", [fx.Y.ids[0]]), 1, "row kept");
    eq(await count("SELECT COUNT(*) AS n FROM assignment_submissions WHERE assignment_id = ?", [fx.Y.ids[0]]), 1, "work kept");
    eq(await count("SELECT COUNT(*) AS n FROM assignment_batches WHERE id = ?", [fx.Y.batch]), 1, "batch kept");
  });

  await test("MT deletes a ToT's assignment for every recipient, with its file and notifications", async () => {
    const r = await api("DELETE", `/supervisor/assignments/${fx.X.ids[0]}`, mt);
    eq(r.status, 200, "status");
    eq(r.body && r.body.deletedRecipients, 2, "recipients");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id IN (?)", [fx.X.ids]), 0, "rows gone");
    eq(await count("SELECT COUNT(*) AS n FROM assignment_batches WHERE id = ?", [fx.X.batch]), 0, "batch gone");
    eq(await count("SELECT COUNT(*) AS n FROM assignment_attachments WHERE batch_id = ?", [fx.X.batch]), 0, "attachment rows gone");
    eq(await count("SELECT COUNT(*) AS n FROM notifications WHERE related_entity_id IN (?) AND related_entity_type = 'assignment'", [fx.X.ids]), 0, "notifications gone");
    const audit = (await pool.query("SELECT old_values FROM audit_logs WHERE actor_id = ? AND action = 'assignment deleted' AND entity_id = ?", [fx.mt, fx.X.batch])).rows;
    eq(audit.length, 1, "audit row");
    const old = typeof audit[0].old_values === "string" ? JSON.parse(audit[0].old_values) : audit[0].old_values;
    eq(old.sentBy, fx.A, "audit names the sender");
    eq(old.traineeIds.length, 2, "audit lists the trainees");
    await new Promise((r2) => setTimeout(r2, 300));
    eq(fs.existsSync(path.join(asgDir, `${P}-x.pdf`)), false, "file removed from disk");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id IN (?)", [fx.Y.ids]), 1, "other assignments untouched");
  });

  await test("Deleting an assignment from before batches removes its rows together, and only those", async () => {
    const r = await api("DELETE", `/supervisor/assignments/${fx.L[1]}`, mt);
    eq(r.status, 200, "status");
    eq(r.body && r.body.deletedRecipients, 2, "recipients");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id IN (?)", [fx.L]), 0, "both rows gone");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id = ?", [fx.Lother]), 1, "same title, other day: kept");
    eq((await pool.query("SELECT status FROM email_outbox WHERE event_key = ?", [`asg-new:${fx.L[0]}`])).rows[0].status, "skipped", "unsent email stopped");
    eq((await pool.query("SELECT status FROM email_outbox WHERE event_key = ?", [`asg-new:${fx.L[1]}`])).rows[0].status, "sent", "sent email kept as sent");
    await new Promise((r2) => setTimeout(r2, 300));
    eq(fs.existsSync(path.join(asgDir, `${P}-legacy.pdf`)), false, "legacy file removed");
  });

  await test("MT deletes their own assignment", async () => {
    eq((await api("DELETE", `/supervisor/assignments/${fx.M.ids[0]}`, mt)).status, 200, "status");
    eq(await count("SELECT COUNT(*) AS n FROM assignments WHERE id = ?", [fx.M.ids[0]]), 0, "gone");
  });

  await test("A deleted assignment is gone from the Group overview", async () => {
    const r = await api("GET", "/master-trainer/assignment-overview?pageSize=100&q=ZZMA", mt);
    eq(r.status, 200, "status");
    const titles = (r.body.assignments || []).map((a) => a.title).sort();
    eq(JSON.stringify(titles), JSON.stringify(["ZZMA L", "ZZMA Y edited"]), "titles left");
  });

  await wipe();
  if (pool && typeof pool.end === "function") await pool.end();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch(async (err) => {
  console.error(err);
  try { await wipe(); } catch {}
  process.exit(1);
});
