// Grading mode (2027): "graded out of N" or "not graded", stored in
// assignments.max_score (>0 / 0; NULL = older rows). Create, edit, grade,
// the trainee API (maxScore, gradedAt, creatorRole, today) and email wording.
// Real HTTP API + real DB rows on isolated ZZGR fixtures, removed at the end.
//
// Run: node tests/assignments-grading.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZGR";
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
  const boundary = "----zzgr" + Date.now() + Math.random().toString(36).slice(2);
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
  for (const g of ["A", "B"]) {
    const gid = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group ${g}')`)).insertId;
    fx[`g${g}`] = gid;
    const mt = await cred(`${P}MT${g}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [mt, `ZZGR MT ${g}`, gid]);
    fx[`mt${g}`] = mt;
    for (const n of [1, 2]) {
      const tot = await cred(`${P}TOT${g}${n}`, "supervisor");
      await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [tot, `ZZGR ToT ${g}${n}`, mt, gid]);
      fx[`tot${g}${n}`] = tot;
    }
    for (const n of [1, 2, 3]) {
      const st = await cred(`${P}TR${g}${n}`, "trainee");
      await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [st, `ZZGR Trainee ${g}${n}`, gid]);
      // trainees 1,2 in ToT 1's caseload, trainee 3 in ToT 2's; MT sees all
      await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [mt, st, fx[`tot${g}${n === 3 ? 2 : 1}`], st]);
      fx[`tr${g}${n}`] = st;
    }
  }
  // a suspended trainee in Group A, in ToT A1's caseload
  fx.trSusp = await cred(`${P}TRSUSP`, "trainee", "suspended");
  await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, 'ZZGR Suspended', ?, 1)", [fx.trSusp, fx.gA]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.totA1, fx.trSusp]);
  for (const k of Object.keys(fx)) if (/^(mt|tot|tr)/.test(k)) T[k] = tok(fx[k], k.startsWith("tr") ? "trainee" : "supervisor");
}

async function rowsOfBatch(batchId) {
  return (await pool.query("SELECT * FROM assignments WHERE batch_id = ? ORDER BY id", [batchId])).rows;
}


const { readScore, readGrading } = require(path.join(__dirname, "..", "src", "utils", "assignmentLifecycle"));
const { renderEmailTemplate } = require(path.join(__dirname, "..", "src", "utils", "emailTemplates"));

const key = () => "k" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const submit = (asgId, who, name = "work.pdf") => multipart("POST", `/profile/records/${asgId}/submission`, T[who], { notes: "n" }, [fileField(name, "submission")]);
const subRows = async (asgId) => (await pool.query("SELECT * FROM assignment_submissions WHERE assignment_id = ? ORDER BY id", [asgId])).rows;
async function create(who, body) {
  return api("POST", "/supervisor/assignments", T[who], body);
}
async function rowFor(batchId, studentId) {
  return (await pool.query("SELECT * FROM assignments WHERE batch_id = ? AND student_id = ?", [batchId, studentId])).rows[0];
}

const traineeList = async (who) => (await api("GET", "/profile/assignments", T[who])).body;

async function main() {
  console.log(`Setting up ${P} fixtures...`);
  await setup();

  console.log("\nInput rules (unit)");
  await test("readGrading: points / none / not sent / invalid", async () => {
    eq(readGrading({ grading: "points", maxScore: "20" }).value, 20, "points 20");
    eq(readGrading({ grading: "points" }).value, 100, "points default 100");
    eq(readGrading({ grading: "none", maxScore: 50 }).value, 0, "none -> 0");
    eq(readGrading({}).value, undefined, "not sent");
    assert(readGrading({ grading: "points", maxScore: 0 }).error, "0 points refused");
    assert(readGrading({ grading: "points", maxScore: 1000 }).error, "1000 refused");
    assert(readGrading({ grading: "letters" }).error, "unknown mode");
  });
  await test("readScore: required with a total, ignored when not graded, optional on older rows", async () => {
    assert(readScore("", 20).error, "empty with total");
    eq(readScore("18", 20).value, 18, "in range");
    assert(readScore("21", 20).error, "above total");
    eq(readScore("15", 0).value, null, "not graded ignores a score");
    eq(readScore("", null).value, null, "older row: optional");
  });
  await test("email: not graded says reviewed, no score; graded shows score / total", async () => {
    const r = renderEmailTemplate("assignmentGraded", { recipientName: "A", assignmentTitle: "T", score: null, maxScore: 0, feedback: "ok" });
    eq(r.subject, "Assignment Reviewed", "subject");
    assert(!/Score/.test(r.text), "no score line");
    const g = renderEmailTemplate("assignmentGraded", { recipientName: "A", assignmentTitle: "T", score: 18, maxScore: 20 });
    assert(/18 \/ 20/.test(g.text), "score / total");
  });

  console.log("\nCreate");
  await test("default is graded out of 100", async () => {
    const r = await create("totA1", { title: `${P} default`, recipients: { kind: "trainees", studentIds: [fx.trA1] } });
    eq(r.status, 201, "create");
    eq(Number((await rowFor(r.body.batchId, fx.trA1)).max_score), 100, "max_score");
  });
  await test("graded out of 20, for every recipient", async () => {
    const r = await create("mtA", { title: `${P} pts20`, grading: "points", maxScore: 20, recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA2] } });
    eq(r.status, 201, "create");
    const rows = await rowsOfBatch(r.body.batchId);
    eq(rows.length, 2, "two rows");
    assert(rows.every((x) => Number(x.max_score) === 20), "all 20");
    fx.pts20 = r.body.batchId;
  });
  await test("not graded is stored as 0", async () => {
    const r = await create("totA1", { title: `${P} none`, grading: "none", recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA2] } });
    eq(r.status, 201, "create");
    assert((await rowsOfBatch(r.body.batchId)).every((x) => Number(x.max_score) === 0), "all 0");
    fx.none = r.body.batchId;
  });
  await test("invalid total is refused and nothing is created", async () => {
    const before = (await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE title = ?", [`${P} bad`])).rows[0].n;
    const r = await create("totA1", { title: `${P} bad`, grading: "points", maxScore: 0, recipients: { kind: "trainees", studentIds: [fx.trA1] } });
    eq(r.status, 400, "status");
    eq((await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE title = ?", [`${P} bad`])).rows[0].n, before, "no rows");
  });

  console.log("\nReview");
  await test("graded: a score is required and capped at the total", async () => {
    const row = await rowFor(fx.pts20, fx.trA1);
    eq((await submit(row.id, "trA1")).status, 201, "submit");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { feedback: "x" })).status, 400, "no score");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 25 })).status, 400, "above total");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 18, feedback: "Good" })).status, 200, "grade");
    const sub = (await subRows(row.id)).pop();
    eq(Number(sub.score), 18, "score stored");
    const n = (await pool.query("SELECT title FROM notifications WHERE recipient_id = ? AND related_entity_id = ? ORDER BY id DESC LIMIT 1", [fx.trA1, row.id])).rows[0];
    assert(/graded/i.test(n.title), "notification says graded");
  });
  await test("not graded: marked reviewed, any score sent is ignored", async () => {
    const row = await rowFor(fx.none, fx.trA1);
    eq((await submit(row.id, "trA1")).status, 201, "submit");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.totA1, { score: 9, feedback: "Seen" })).status, 200, "review");
    const sub = (await subRows(row.id)).pop();
    eq(sub.status, "graded", "status");
    eq(sub.score, null, "no score stored");
    const n = (await pool.query("SELECT title FROM notifications WHERE recipient_id = ? AND related_entity_id = ? ORDER BY id DESC LIMIT 1", [fx.trA1, row.id])).rows[0];
    assert(/reviewed/i.test(n.title), `notification says reviewed (${n.title})`);
  });

  console.log("\nEdit");
  await test("switching graded -> not graded -> out of 30 applies to all recipients", async () => {
    const row = await rowFor(fx.pts20, fx.trA2);
    eq((await api("PUT", `/supervisor/assignments/${row.id}`, T.mtA, { grading: "none" })).status, 200, "to none");
    assert((await rowsOfBatch(fx.pts20)).every((x) => Number(x.max_score) === 0), "all 0");
    eq((await api("PUT", `/supervisor/assignments/${row.id}`, T.mtA, { grading: "points", maxScore: 30 })).status, 200, "to 30");
    assert((await rowsOfBatch(fx.pts20)).every((x) => Number(x.max_score) === 30), "all 30");
    const audit = (await pool.query("SELECT new_values FROM audit_logs WHERE action = 'assignment edited' AND entity_id = ? ORDER BY id DESC LIMIT 1", [fx.pts20])).rows[0];
    assert(/"maxScore": ?30/.test(typeof audit.new_values === "string" ? audit.new_values : JSON.stringify(audit.new_values)), "audited");
  });
  await test("total can't go below a score already given", async () => {
    const row = await rowFor(fx.pts20, fx.trA2);
    const r = await api("PUT", `/supervisor/assignments/${row.id}`, T.mtA, { grading: "points", maxScore: 10 });
    eq(r.status, 400, "refused (18 was given)");
    assert((await rowsOfBatch(fx.pts20)).every((x) => Number(x.max_score) === 30), "unchanged");
  });
  await test("an edit without grading keeps the mode (older clients)", async () => {
    const row = await rowFor(fx.none, fx.trA2);
    eq((await api("PUT", `/supervisor/assignments/${row.id}`, T.totA1, { title: `${P} none renamed` })).status, 200, "edit");
    assert((await rowsOfBatch(fx.none)).every((x) => Number(x.max_score) === 0), "still 0");
  });
  await test("another ToT can't change the grading", async () => {
    const row = await rowFor(fx.none, fx.trA2);
    eq((await api("PUT", `/supervisor/assignments/${row.id}`, T.totB1, { grading: "points", maxScore: 10 })).status, 404, "not theirs");
  });

  console.log("\nTrainee API");
  await test("trainee list has maxScore, creatorRole, gradedAt and the server date", async () => {
    const d = await traineeList("trA1");
    assert(/^\d{4}-\d{2}-\d{2}$/.test(String(d.today).slice(0, 10)), "today");
    const none = d.assignments.find((a) => a.title === `${P} none renamed`);
    eq(Number(none.maxScore), 0, "not graded");
    eq(none.creatorRole, "ToT", "ToT creator");
    eq(none.state, "graded", "reviewed state");
    assert(none.submission && none.submission.gradedAt, "gradedAt");
    const pts = d.assignments.find((a) => a.title === `${P} pts20`);
    eq(pts.creatorRole, "Master Trainer", "MT creator");
    eq(Number(pts.maxScore), 30, "edited total");
    eq(Number(pts.submission.score), 18, "score");
  });
  await test("a trainee only sees their own assignments", async () => {
    const d = await traineeList("trB1");
    assert(!d.assignments.some((a) => String(a.title).startsWith(P)), "none of group A's");
  });

  console.log(`\nTearing down ${P} fixtures...`);
  await wipe();
  const left = (await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`)).rows[0].n;
  console.log(`Teardown verification: ${left} leftover ${P} accounts (should be 0).`);
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + "=".repeat(60) + `\n${results.length - failed}/${results.length} passed\n` + "=".repeat(60));
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error("FATAL", e);
  try { await wipe(); } catch {}
  process.exit(1);
});
