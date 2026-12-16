// Several files in one assignment hand-in (migration 055), for the trainee
// (POST /profile/records/:id/submission) and for a supervisor recipient
// (POST /supervisor/received-assignments/:id/submission).
//
//   * Up to 10 files: field "submission" (one, as always) and/or
//     "submissions" (several). Each file passes the same checks as before
//     (PDF/Word/JPG/PNG, 25 MB, real file content). Too many files, a bad
//     file or a refused hand-in leave no row and no file on disk.
//   * The first file stays on the hand-in row itself (every older reader
//     and link keeps working); files 2..10 are stored in order and listed
//     as `files` on the hand-in, in every list, with earlier attempts kept.
//   * Every file downloads only for the people who could download the
//     first one (owner, submitter, reviewer); anyone else gets 403.
//   * Without migration 055: one file works exactly as before, several
//     files are refused with code multi_file_unavailable.
//
// The test runs the checks that match the database it finds, so run it
// before and after applying 055 (restart the server in between).
// Real HTTP API + real file route + DB on isolated ZZMF fixtures, removed at the end.
// Run: node tests/assignment-multi-file-submission.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZMF";
const SUB_DIR = path.join(cfg.uploadsDir, "submissions");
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
function multipart(urlPath, token, fields, files) {
  const boundary = "----zzmf" + Date.now() + Math.random().toString(36).slice(2);
  const chunks = [];
  const push = (x) => chunks.push(Buffer.isBuffer(x) ? x : Buffer.from(x, "utf8"));
  for (const [k, v] of Object.entries(fields || {})) push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  for (const f of files || []) {
    push(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`);
    push(f.content);
    push("\r\n");
  }
  push(`--${boundary}--\r\n`);
  return raw("POST", "/api" + urlPath, { token, body: Buffer.concat(chunks), headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
}
const pdf = (t) => Buffer.from(`%PDF-1.4\n% ${t} ${Date.now()} ${Math.random()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`);
const pdfFile = (name, field = "submissions") => ({ field, name, type: "application/pdf", content: pdf(name) });
const pdfs = (n, prefix, field = "submissions") => Array.from({ length: n }, (_, i) => pdfFile(`${prefix}-${i + 1}.pdf`, field));
const diskCount = () => fs.readdirSync(SUB_DIR).length;

const fx = {};
const T = {};

async function hasTable() {
  const { rows } = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assignment_submission_files'"
  );
  return Number(rows[0].n) === 1;
}

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    const { rows: a } = await pool.query("SELECT id FROM assignments WHERE supervisor_id IN (?) OR student_id IN (?) OR recipient_supervisor_id IN (?)", [ids, ids, ids]);
    const aIds = a.map((r) => r.id);
    if (aIds.length) {
      const { rows: subs } = await pool.query("SELECT id, filename FROM assignment_submissions WHERE assignment_id IN (?)", [aIds]);
      const names = subs.map((s) => s.filename);
      if (subs.length && (await hasTable())) {
        const { rows: extra } = await pool.query("SELECT filename FROM assignment_submission_files WHERE submission_id IN (?)", [subs.map((s) => s.id)]);
        names.push(...extra.map((e) => e.filename));
      }
      for (const n of names) { try { fs.unlinkSync(path.join(SUB_DIR, n)); } catch {} }
      await pool.query("DELETE FROM assignments WHERE id IN (?)", [aIds]);
    }
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}

async function setup() {
  await wipe();
  for (const g of ["A", "B"]) {
    const gid = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group ${g}')`)).insertId;
    fx[`g${g}`] = gid;
    const mt = await cred(`${P}MT${g}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [mt, `ZZMF MT ${g}`, gid]);
    fx[`mt${g}`] = mt;
    for (const n of [1, 2]) {
      const tot = await cred(`${P}TOT${g}${n}`, "supervisor");
      await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [tot, `ZZMF ToT ${g}${n}`, mt, gid]);
      fx[`tot${g}${n}`] = tot;
      const st = await cred(`${P}TR${g}${n}`, "trainee");
      await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [st, `ZZMF Trainee ${g}${n}`, gid]);
      await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [mt, st, tot, st]);
      fx[`tr${g}${n}`] = st;
    }
  }
  for (const k of Object.keys(fx)) if (/^(mt|tot|tr)/.test(k)) T[k] = tok(fx[k], k.startsWith("tr") ? "trainee" : "supervisor");
}

/** One assignment row from `creator` to a trainee or a supervisor recipient. */
async function makeAssignment(creator, { studentId = null, recipientSupervisorId = null, title }) {
  return (
    await pool.query(
      "INSERT INTO assignments (student_id, recipient_supervisor_id, supervisor_id, title, due_date, status, max_score) VALUES (?, ?, ?, ?, DATE_ADD(CURDATE(), INTERVAL 7 DAY), 'pending', 10)",
      [studentId, recipientSupervisorId, creator, `${P} ${title}`]
    )
  ).insertId;
}
async function subRows(assignmentId) {
  return (await pool.query("SELECT * FROM assignment_submissions WHERE assignment_id = ? ORDER BY id", [assignmentId])).rows;
}
async function extraRows(submissionId) {
  return (await pool.query("SELECT * FROM assignment_submission_files WHERE submission_id = ? ORDER BY position, id", [submissionId])).rows;
}
const dl = (filename, token) => raw("GET", `/uploads/submissions/${filename}`, { token });

async function main() {
  console.log("Setting up ZZMF fixtures...");
  await setup();
  const withTable = await hasTable();
  console.log(`assignment_submission_files table: ${withTable ? "present (migration 055 applied)" : "absent (before migration 055)"}\n`);

  if (!withTable) {
    await test("Before 055: several files are refused with a clear message, nothing stored, nothing left on disk", async () => {
      const id = await makeAssignment(fx.totA1, { studentId: fx.trA1, title: "pre-055 multi" });
      const before = diskCount();
      const r = await multipart(`/profile/records/${id}/submission`, T.trA1, {}, pdfs(3, "pre"));
      eq(r.status, 400, `status ${JSON.stringify(r.body)}`);
      eq(r.body.code, "multi_file_unavailable", "code");
      eq((await subRows(id)).length, 0, "no row");
      eq(diskCount(), before, "no file left");
    });
    await test("Before 055: one file works as before and is listed with files = [that file]", async () => {
      const id = await makeAssignment(fx.totA1, { studentId: fx.trA2, title: "pre-055 single" });
      const r = await multipart(`/profile/records/${id}/submission`, T.trA2, { notes: "one" }, [pdfFile("only.pdf", "submission")]);
      eq(r.status, 201, `status ${JSON.stringify(r.body)}`);
      eq(r.body.submission.files.length, 1, "response files");
      const rows = await subRows(id);
      eq(rows.length, 1, "one row");
      eq(rows[0].original_name, "only.pdf", "name on the row");
      const list = await api("GET", "/profile/assignments", T.trA2);
      const it = list.body.assignments.find((x) => x.id === id);
      eq(it.submission.files.length, 1, "list files");
      eq(it.submission.files[0].originalName, "only.pdf", "list file name");
      eq((await dl(rows[0].filename, T.trA2)).status, 200, "owner downloads");
      eq((await dl(rows[0].filename, T.trA1)).status, 403, "other trainee");
    });
  } else {
    let trSubmission;
    await test("Trainee hands in 3 files: first on the row, 2 and 3 in order, response and lists show all 3", async () => {
      const id = await makeAssignment(fx.totA1, { studentId: fx.trA1, title: "three files" });
      fx.asgTr = id;
      const files = [pdfFile("one.pdf", "submission"), pdfFile("two.pdf"), pdfFile("three.pdf")];
      const r = await multipart(`/profile/records/${id}/submission`, T.trA1, { notes: "all three" }, files);
      eq(r.status, 201, `status ${JSON.stringify(r.body)}`);
      eq(r.body.submission.files.map((f) => f.originalName).join(","), "one.pdf,two.pdf,three.pdf", "response files");
      const rows = await subRows(id);
      eq(rows.length, 1, "one hand-in");
      eq(rows[0].original_name, "one.pdf", "first file on the row");
      const extra = await extraRows(rows[0].id);
      eq(extra.map((e) => `${e.original_name}@${e.position}`).join(","), "two.pdf@2,three.pdf@3", "extra files in order");
      for (const e of extra) assert(fs.existsSync(path.join(SUB_DIR, e.filename)), `${e.original_name} on disk`);
      assert(Number(extra[0].size_bytes) > 0, "size stored");
      trSubmission = { id: rows[0].id, filenames: [rows[0].filename, ...extra.map((e) => e.filename)] };

      const list = await api("GET", "/profile/assignments", T.trA1);
      const it = list.body.assignments.find((x) => x.id === id);
      eq(it.submission.files.map((f) => f.originalName).join(","), "one.pdf,two.pdf,three.pdf", "trainee list: current hand-in");
      eq(it.submissions[0].files.length, 3, "trainee list: history");
      const one = await api("GET", `/profile/assignments/${id}`, T.trA1);
      eq(one.status, 200, "single assignment");
      eq(one.body.submission.files.length, 3, "single assignment files");
      const review = await api("GET", "/supervisor/assignments", T.totA1);
      const rv = review.body.assignments.find((x) => x.id === id);
      eq(rv.submission.files.map((f) => f.originalName).join(","), "one.pdf,two.pdf,three.pdf", "reviewer list");
    });
    await test("Each of the 3 files: owner and reviewer download; another trainee, another ToT, the other Group's MT and no token are refused", async () => {
      assert(trSubmission, "needs the previous test");
      const firstForMt = (await dl(trSubmission.filenames[0], T.mtA)).status;
      for (const f of trSubmission.filenames) {
        eq((await dl(f, T.trA1)).status, 200, "owner");
        eq((await dl(f, T.totA1)).status, 200, "reviewer (creator)");
        eq((await dl(f, T.mtA)).status, firstForMt, "MT A: same answer as for the first file");
        eq((await dl(f, T.trA2)).status, 403, "another trainee");
        eq((await dl(f, T.totA2)).status, 403, "another ToT");
        eq((await dl(f, T.mtB)).status, 403, "other Group's MT");
        eq((await dl(f, T.trB1)).status, 403, "other Group's trainee");
        assert([401, 403].includes((await dl(f, null)).status), "no token");
      }
    });
    await test("Handing in again while the hand-in waits for review stores nothing new and leaves no file on disk", async () => {
      const before = diskCount();
      const r = await multipart(`/profile/records/${fx.asgTr}/submission`, T.trA1, {}, pdfs(2, "again"));
      eq(r.status, 200, `status ${JSON.stringify(r.body)}`);
      eq(r.body.alreadySubmitted, true, "alreadySubmitted");
      eq((await subRows(fx.asgTr)).length, 1, "still one hand-in");
      eq((await extraRows(trSubmission.id)).length, 2, "extra files unchanged");
      eq(diskCount(), before, "no file left");
    });
    await test("Sent back, then handed in with 2 new files: a new attempt with its 2 files; the first attempt keeps its 3", async () => {
      const ret = await api("PUT", `/supervisor/assignments/${fx.asgTr}/return`, T.totA1, { feedback: "Please add the summary" });
      eq(ret.status, 200, `return ${JSON.stringify(ret.body)}`);
      const r = await multipart(`/profile/records/${fx.asgTr}/submission`, T.trA1, {}, [pdfFile("v2-a.pdf"), pdfFile("v2-b.pdf")]);
      eq(r.status, 201, `status ${JSON.stringify(r.body)}`);
      const rows = await subRows(fx.asgTr);
      eq(rows.length, 2, "two attempts");
      eq(rows[1].original_name, "v2-a.pdf", "first file of attempt 2");
      eq((await extraRows(rows[1].id)).map((e) => e.original_name).join(","), "v2-b.pdf", "second file of attempt 2");
      eq((await extraRows(rows[0].id)).length, 2, "attempt 1 untouched");
      const list = await api("GET", "/profile/assignments", T.trA1);
      const it = list.body.assignments.find((x) => x.id === fx.asgTr);
      eq(it.submission.files.map((f) => f.originalName).join(","), "v2-a.pdf,v2-b.pdf", "current hand-in");
      eq(it.submissions.map((s) => s.files.length).join(","), "3,2", "history");
      const { rows: n } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND related_entity_id = ? ORDER BY id DESC LIMIT 1", [fx.trA1, fx.asgTr]);
      assert(n.length && /2 files were received/.test(n[0].body), `receipt names the files: ${n[0] && n[0].body}`);
    });
    await test("11 files are refused; nothing stored; nothing left on disk", async () => {
      const id = await makeAssignment(fx.totA2, { studentId: fx.trA2, title: "eleven" });
      const before = diskCount();
      const r = await multipart(`/profile/records/${id}/submission`, T.trA2, {}, pdfs(11, "eleven"));
      eq(r.status, 400, "status");
      assert(/At most 10 files/.test(r.body.error), r.body.error);
      const r2 = await multipart(`/profile/records/${id}/submission`, T.trA2, {}, [pdfFile("x.pdf", "submission"), ...pdfs(10, "ten")]);
      eq(r2.status, 400, "1 + 10 in both fields");
      eq((await subRows(id)).length, 0, "no row");
      eq(diskCount(), before, "no file left");
    });
    await test("Exactly 10 files are accepted", async () => {
      const id = await makeAssignment(fx.totA2, { studentId: fx.trA2, title: "ten" });
      const r = await multipart(`/profile/records/${id}/submission`, T.trA2, {}, pdfs(10, "ten"));
      eq(r.status, 201, `status ${JSON.stringify(r.body)}`);
      const rows = await subRows(id);
      eq((await extraRows(rows[0].id)).length, 9, "9 extra files");
    });
    await test("A bad file among good ones refuses the whole hand-in, names the file, leaves nothing", async () => {
      const id = await makeAssignment(fx.totB1, { studentId: fx.trB1, title: "bad content" });
      const before = diskCount();
      const fake = { field: "submissions", name: "fake.pdf", type: "application/pdf", content: Buffer.from("MZ this is not a pdf at all") };
      const r = await multipart(`/profile/records/${id}/submission`, T.trB1, {}, [pdfFile("good.pdf"), fake]);
      eq(r.status, 400, "status");
      assert(/fake\.pdf/.test(r.body.error), `names the file: ${r.body.error}`);
      const txt = { field: "submissions", name: "notes.txt", type: "text/plain", content: Buffer.from("hello") };
      const r2 = await multipart(`/profile/records/${id}/submission`, T.trB1, {}, [pdfFile("good2.pdf"), txt]);
      eq(r2.status, 400, "text file type");
      eq((await subRows(id)).length, 0, "no row");
      eq(diskCount(), before, "no file left");
    });
    await test("A trainee can't hand in on someone else's assignment (403), even with several files; nothing left", async () => {
      const id = await makeAssignment(fx.totB1, { studentId: fx.trB2, title: "not yours" });
      const before = diskCount();
      const r = await multipart(`/profile/records/${id}/submission`, T.trB1, {}, pdfs(2, "nope"));
      eq(r.status, 403, "status");
      eq((await subRows(id)).length, 0, "no row");
      eq(diskCount(), before, "no file left");
    });
    await test("One file in the old field still works: files = [it], no extra rows", async () => {
      const id = await makeAssignment(fx.totB2, { studentId: fx.trB2, title: "single" });
      const r = await multipart(`/profile/records/${id}/submission`, T.trB2, {}, [pdfFile("single.pdf", "submission")]);
      eq(r.status, 201, `status ${JSON.stringify(r.body)}`);
      const rows = await subRows(id);
      eq((await extraRows(rows[0].id)).length, 0, "no extra rows");
      const list = await api("GET", "/profile/assignments", T.trB2);
      eq(list.body.assignments.find((x) => x.id === id).submission.files.length, 1, "files");
      const { rows: n } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND related_entity_id = ? ORDER BY id DESC LIMIT 1", [fx.trB2, id]);
      eq(n[0].body, 'Your file "single.pdf" was received.', "receipt unchanged for one file");
    });
    await test("A ToT hands in 2 files on an assignment from their MT; MT reads both, others can't; lists show both", async () => {
      const id = await makeAssignment(fx.mtA, { recipientSupervisorId: fx.totA1, title: "for ToT" });
      const wrong = await multipart(`/supervisor/received-assignments/${id}/submission`, T.totA2, {}, pdfs(2, "wrong"));
      eq(wrong.status, 404, "not the recipient");
      const r = await multipart(`/supervisor/received-assignments/${id}/submission`, T.totA1, { notes: "done" }, pdfs(2, "tot"));
      eq(r.status, 201, `status ${JSON.stringify(r.body)}`);
      const rows = await subRows(id);
      eq(rows.length, 1, "one hand-in");
      eq(Number(rows[0].submitted_by_supervisor_id), fx.totA1, "submitted by the ToT");
      const extra = await extraRows(rows[0].id);
      eq(extra.length, 1, "one extra file");
      for (const f of [rows[0].filename, extra[0].filename]) {
        eq((await dl(f, T.totA1)).status, 200, "submitter");
        eq((await dl(f, T.mtA)).status, 200, "creator MT");
        eq((await dl(f, T.totA2)).status, 403, "other ToT");
        eq((await dl(f, T.trA1)).status, 403, "trainee");
        eq((await dl(f, T.mtB)).status, 403, "other Group's MT");
      }
      const rec = await api("GET", "/supervisor/received-assignments", T.totA1);
      eq(rec.body.assignments.find((x) => x.id === id).submission.files.length, 2, "received list");
      const sent = await api("GET", "/supervisor/assignments", T.mtA);
      const it = sent.body.assignments.find((x) => x.id === id);
      eq(it.submission.files.map((f) => f.originalName).join(","), "tot-1.pdf,tot-2.pdf", "MT's list");
    });
  }

  console.log("\nTearing down ZZMF fixtures...");
  await wipe();
  const left = (await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`)).rows[0].n;
  console.log(`Teardown verification: ${left} leftover ZZMF accounts (should be 0).`);
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + "=".repeat(60) + `\n${results.length - failed}/${results.length} passed\n` + "=".repeat(60));
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error("FATAL", e);
  try { await wipe(); } catch {}
  process.exit(1);
});
