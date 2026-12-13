// Assignment revision & resubmission: a Trainer's "Return for editing"
// notes are kept for good, on the attempt they were about; the trainee and
// the Trainer see them at every step, including after the trainee uploads a
// new version; a second request for changes is its own entry; nothing is
// overwritten and no new assignment is ever created. Real HTTP API + DB on
// isolated ZZRV fixtures, removed at the end.
//
// Run: node tests/assignment-revision.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZRV";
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

function raw(method, urlPath, { token, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...(headers || {}) };
    if (token) h.Authorization = `Bearer ${token}`;
    let data = null;
    if (body !== undefined && !Buffer.isBuffer(body)) {
      data = Buffer.from(JSON.stringify(body));
      h["Content-Type"] = "application/json";
    } else if (Buffer.isBuffer(body)) data = body;
    if (data) h["Content-Length"] = data.length;
    const req = http.request(BASE + urlPath, { method, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json, raw: buf });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (m, p, token, body) => raw(m, "/api" + p, { token, body });

function multipart(method, urlPath, token, fields, files) {
  const boundary = "----zzrv" + Date.now() + Math.random().toString(36).slice(2);
  const chunks = [];
  const push = (x) => chunks.push(Buffer.isBuffer(x) ? x : Buffer.from(x, "utf8"));
  for (const [k, v] of Object.entries(fields || {})) push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${typeof v === "string" ? v : JSON.stringify(v)}\r\n`);
  for (const f of files || []) {
    push(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`);
    push(f.content);
    push("\r\n");
  }
  push(`--${boundary}--\r\n`);
  return raw(method, "/api" + urlPath, { token, body: Buffer.concat(chunks), headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
}
const pdf = (t) => Buffer.from(`%PDF-1.4\n% ${t} ${Date.now()} ${Math.random()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`);
const fileField = (name, field = "attachments") => ({ field, name, type: "application/pdf", content: pdf(name) });

const fx = {};
const T = {};

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    const { rows: a } = await pool.query("SELECT id, attachment_filename, batch_id FROM assignments WHERE supervisor_id IN (?) OR student_id IN (?) OR recipient_supervisor_id IN (?)", [ids, ids, ids]);
    const aIds = a.map((r) => r.id);
    const batchIds = [...new Set(a.map((r) => r.batch_id).filter(Boolean))];
    const { rows: b2 } = await pool.query("SELECT id FROM assignment_batches WHERE created_by IN (?)", [ids]);
    for (const b of b2) if (!batchIds.includes(b.id)) batchIds.push(b.id);
    if (aIds.length) {
      const { rows: subs } = await pool.query("SELECT filename FROM assignment_submissions WHERE assignment_id IN (?)", [aIds]);
      for (const s of subs) { try { fs.unlinkSync(path.join(cfg.uploadsDir, "submissions", s.filename)); } catch {} }
    }
    if (batchIds.length) {
      const { rows: att } = await pool.query("SELECT filename FROM assignment_attachments WHERE batch_id IN (?)", [batchIds]);
      for (const f of att) { try { fs.unlinkSync(path.join(cfg.uploadsDir, "assignments", f.filename)); } catch {} }
    }
    await pool.query("DELETE FROM email_outbox WHERE recipient_id IN (?)", [ids]).catch(() => {});
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    if (aIds.length) await pool.query("DELETE FROM assignments WHERE id IN (?)", [aIds]);
    if (batchIds.length) await pool.query("DELETE FROM assignment_batches WHERE id IN (?)", [batchIds]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function cred(code, role, status = "active") {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, ?, FALSE)", [code, role, status])).insertId;
}


async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZRV Master', 'primary', ?)", [fx.mt, fx.g]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZRV Rana', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.g]);
  for (const k of ["a", "b"]) {
    fx[k] = await cred(`${P}TR${k.toUpperCase()}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [fx[k], `ZZRV Trainee ${k.toUpperCase()}`, fx.g]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, fx[k], fx.tot, fx[k]]);
  }
  for (const k of ["mt", "tot", "a", "b"]) T[k] = tok(fx[k], k === "a" || k === "b" ? "trainee" : "supervisor");
}

async function main() {
  console.log("Setting up ZZRV fixtures...");
  await setup();
  const NOTE1 = "Please add your reflection on session 3 and cite two sources.\nأضف مرجعين من فضلك.";
  const NOTE2 = "Better. Now fix the conclusion paragraph.";
  let asgId, asgCount;
  const mine = async () => (await api("GET", `/profile/assignments/${asgId}`, T.a)).body;
  const trainerView = async () => (await api("GET", `/supervisor/assignments/${asgId}`, T.tot)).body;

  console.log("\nThe workflow");
  await test("ToT assigns, trainee submits the first version", async () => {
    const r = await api("POST", "/supervisor/assignments", T.tot, { title: "ZZRV Case write-up", recipients: { kind: "trainees", studentIds: [fx.a] } });
    eq(r.status, 201, JSON.stringify(r.body));
    asgId = (await pool.query("SELECT id FROM assignments WHERE student_id = ? AND title = 'ZZRV Case write-up'", [fx.a])).rows[0].id;
    asgCount = Number((await pool.query("SELECT COUNT(*) n FROM assignments WHERE student_id = ?", [fx.a])).rows[0].n);
    const s = await multipart("POST", `/profile/records/${asgId}/submission`, T.a, {}, [fileField("v1.pdf", "submission")]);
    eq(s.status, 201, JSON.stringify(s.body));
  });
  await test("Trainer returns it with notes: saved in the database on that attempt", async () => {
    const r = await api("PUT", `/supervisor/assignments/${asgId}/return`, T.tot, { feedback: NOTE1 });
    eq(r.status, 200, JSON.stringify(r.body));
    const { rows } = await pool.query("SELECT status, feedback, graded_by, original_name FROM assignment_submissions WHERE assignment_id = ?", [asgId]);
    eq(JSON.stringify(rows), JSON.stringify([{ status: "returned", feedback: NOTE1, graded_by: fx.tot, original_name: "v1.pdf" }]), "row");
  });
  await test("returning needs notes (empty is refused, nothing changes)", async () => {
    eq((await api("PUT", `/supervisor/assignments/${asgId}/return`, T.tot, { feedback: "   " })).status, 400, "empty");
  });
  await test("trainee opens it: sees the exact notes, and may resubmit", async () => {
    const a = await mine();
    eq(a.submission.status, "returned", "status");
    eq(a.submission.feedback, NOTE1, "exact notes, Arabic and line breaks kept");
  });
  await test("trainee uploads a revised version: a NEW attempt on the SAME assignment", async () => {
    const s = await multipart("POST", `/profile/records/${asgId}/submission`, T.a, {}, [fileField("v2.pdf", "submission")]);
    eq(s.status, 201, JSON.stringify(s.body));
    eq(Number((await pool.query("SELECT COUNT(*) n FROM assignments WHERE student_id = ?", [fx.a])).rows[0].n), asgCount, "no new assignment");
    const { rows } = await pool.query("SELECT original_name, status, feedback FROM assignment_submissions WHERE assignment_id = ? ORDER BY id", [asgId]);
    eq(JSON.stringify(rows.map((r) => [r.original_name, r.status, r.feedback])), JSON.stringify([["v1.pdf", "returned", NOTE1], ["v2.pdf", "submitted", null]]), "first attempt + its notes untouched");
  });
  await test("after resubmitting, both still see the earlier notes, on the earlier attempt", async () => {
    for (const a of [await mine(), await trainerView()]) {
      eq(a.submission.originalName + "|" + a.submission.status, "v2.pdf|submitted", "latest");
      const prev = a.submissions.find((s) => !s.isCurrent);
      eq(prev.originalName + "|" + prev.status + "|" + prev.feedback, "v1.pdf|returned|" + NOTE1, "history");
    }
  });
  await test("Trainer asks for changes again: a separate entry, the first notes kept", async () => {
    eq((await api("PUT", `/supervisor/assignments/${asgId}/return`, T.tot, { feedback: NOTE2 })).status, 200, "return 2");
    const s = await multipart("POST", `/profile/records/${asgId}/submission`, T.a, {}, [fileField("v3.pdf", "submission")]);
    eq(s.status, 201, "v3");
    const a = await trainerView();
    eq(JSON.stringify(a.submissions.map((x) => [x.originalName, x.status, x.feedback])),
      JSON.stringify([["v1.pdf", "returned", NOTE1], ["v2.pdf", "returned", NOTE2], ["v3.pdf", "submitted", null]]), "full history");
  });
  await test("Trainer approves the last version: earlier attempts and notes untouched", async () => {
    eq((await api("PUT", `/supervisor/assignments/${asgId}/grade`, T.tot, { score: 90, feedback: "Approved, well done." })).status, 200, "grade");
    const a = await mine();
    eq(a.status, "completed", "assignment done");
    eq(JSON.stringify(a.submissions.map((x) => [x.status, x.feedback])), JSON.stringify([["returned", NOTE1], ["returned", NOTE2], ["graded", "Approved, well done."]]), "history");
    eq(Number((await pool.query("SELECT COUNT(*) n FROM assignments WHERE student_id = ?", [fx.a])).rows[0].n), asgCount, "still one assignment");
  });
  await test("only the right people: another trainee can't see it; notes don't leak", async () => {
    eq((await api("GET", `/profile/assignments/${asgId}`, T.b)).status, 404, "trainee B");
    const list = (await api("GET", "/profile/assignments", T.b)).body.assignments;
    assert(!JSON.stringify(list).includes("reflection on session 3"), "no leak");
  });

  await wipe();
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await test("Fixtures removed", async () => eq(Number(rows[0].n), 0, "leftovers"));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await wipe(); } catch {} process.exit(1); });
