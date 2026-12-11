// Assignments audit (2027): idempotent create/submit/grade, one lifecycle,
// assignment-level overview with reconciled counts, IDOR, input validation,
// legacy-route guards and the tracked email outbox (migration 047).
// Real HTTP API + real DB rows on isolated ZZAU fixtures, removed at the end.
//
// Run: node tests/assignments-audit.test.js (dev server running, migrations 042 + 047 applied)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZAU";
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
  const boundary = "----zzau" + Date.now() + Math.random().toString(36).slice(2);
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
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [mt, `ZZAU MT ${g}`, gid]);
    fx[`mt${g}`] = mt;
    for (const n of [1, 2]) {
      const tot = await cred(`${P}TOT${g}${n}`, "supervisor");
      await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [tot, `ZZAU ToT ${g}${n}`, mt, gid]);
      fx[`tot${g}${n}`] = tot;
    }
    for (const n of [1, 2, 3]) {
      const st = await cred(`${P}TR${g}${n}`, "trainee");
      await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [st, `ZZAU Trainee ${g}${n}`, gid]);
      // trainees 1,2 in ToT 1's caseload, trainee 3 in ToT 2's; MT sees all
      await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [mt, st, fx[`tot${g}${n === 3 ? 2 : 1}`], st]);
      fx[`tr${g}${n}`] = st;
    }
  }
  // a suspended trainee in Group A, in ToT A1's caseload
  fx.trSusp = await cred(`${P}TRSUSP`, "trainee", "suspended");
  await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, 'ZZAU Suspended', ?, 1)", [fx.trSusp, fx.gA]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.totA1, fx.trSusp]);
  for (const k of Object.keys(fx)) if (/^(mt|tot|tr)/.test(k)) T[k] = tok(fx[k], k.startsWith("tr") ? "trainee" : "supervisor");
}

async function rowsOfBatch(batchId) {
  return (await pool.query("SELECT * FROM assignments WHERE batch_id = ? ORDER BY id", [batchId])).rows;
}


const { recipientState, summarize, readScore, readContentUrl, readRequestKey, isLate } = require(path.join(__dirname, "..", "src", "utils", "assignmentLifecycle"));
const { processOutbox } = require(path.join(__dirname, "..", "src", "utils", "emailOutbox"));

const key = () => "k" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const submit = (asgId, who, name = "work.pdf") => multipart("POST", `/profile/records/${asgId}/submission`, T[who], { notes: "n" }, [fileField(name, "submission")]);
const subRows = async (asgId) => (await pool.query("SELECT * FROM assignment_submissions WHERE assignment_id = ? ORDER BY id", [asgId])).rows;
async function create(who, body) {
  return api("POST", "/supervisor/assignments", T[who], body);
}
async function rowFor(batchId, studentId) {
  return (await pool.query("SELECT * FROM assignments WHERE batch_id = ? AND student_id = ?", [batchId, studentId])).rows[0];
}
async function outboxFor(prefix) {
  return (await pool.query("SELECT * FROM email_outbox WHERE event_key LIKE ? ORDER BY id", [prefix + "%"])).rows;
}

async function main() {
  console.log(`Setting up ${P} fixtures...`);
  await setup();

  console.log("\nLifecycle rules (unit)");
  await test("recipientState: precedence graded > completed (manual) > returned > submitted > overdue > pending", async () => {
    const today = "2030-05-10";
    eq(recipientState({ dueDate: "2030-05-01", latestStatus: "graded" }, today).status, "graded", "graded");
    eq(recipientState({ dueDate: "2030-05-01", latestStatus: "returned" }, today).status, "returned", "returned");
    eq(recipientState({ dueDate: "2030-05-01", latestStatus: "submitted" }, today).status, "submitted", "submitted");
    eq(recipientState({ dueDate: "2030-05-01", assignmentStatus: "completed" }, today).status, "completed", "completed");
    eq(recipientState({ dueDate: "2030-05-09" }, today).status, "overdue", "overdue");
    eq(recipientState({ dueDate: "2030-05-10" }, today).status, "pending", "due today is not overdue");
    eq(recipientState({ dueDate: null }, today).status, "pending", "no deadline");
    eq(recipientState({ dueDate: "2030-05-01", latestStatus: "submitted", latestSubmittedAt: "2030-05-02 09:00:00" }, today).late, true, "late");
    eq(recipientState({ dueDate: "2030-05-01", latestStatus: "submitted", latestSubmittedAt: "2030-05-01 23:59:59" }, today).late, false, "same day is on time");
    eq(isLate(null, "2030-01-01"), false, "no submission");
    // A trainer who closed a row by hand (old record form) keeps it Completed
    // even if an un-graded attempt exists -- as every screen showed before.
    eq(recipientState({ dueDate: "2030-05-01", assignmentStatus: "completed", latestStatus: "submitted" }, today).status, "completed", "manual completed beats an un-graded attempt");
    eq(recipientState({ dueDate: "2030-05-01", assignmentStatus: "completed", latestStatus: "graded" }, today).status, "graded", "graded stays graded");
    eq(recipientState({ dueDate: "2030-05-01", assignmentStatus: "submitted", latestStatus: "returned" }, today).status, "returned", "returned");
    // Historical rows: stored 'overdue'/'submitted' without any attempt are derived from the date only.
    eq(recipientState({ dueDate: "2030-05-20", assignmentStatus: "overdue" }, today).status, "pending", "stored overdue, future date");
    eq(recipientState({ dueDate: null, assignmentStatus: "submitted" }, today).status, "pending", "stored submitted, no attempt");
    // late follows the CURRENT deadline
    eq(recipientState({ dueDate: "2030-05-01", latestStatus: "submitted", latestSubmittedAt: "2030-05-03 10:00:00" }, today).late, true, "late before extension");
    eq(recipientState({ dueDate: "2030-05-05", latestStatus: "submitted", latestSubmittedAt: "2030-05-03 10:00:00" }, today).late, false, "on time after extension");
    // day boundary: due today is not overdue; 00:00:00 the next day is late
    eq(recipientState({ dueDate: "2030-05-09", latestStatus: "submitted", latestSubmittedAt: "2030-05-10 00:00:00" }, today).late, true, "midnight after due day");
  });
  await test("summarize: every recipient counted once; submitted + notSubmitted = assigned", async () => {
    const c = summarize([{ status: "pending" }, { status: "overdue", late: true }, { status: "submitted", late: true }, { status: "returned" }, { status: "graded" }, { status: "completed" }]);
    eq(c.assigned, 6, "assigned");
    eq(c.submitted, 3, "submitted");
    eq(c.notSubmitted, 3, "not submitted");
    eq(c.submitted + c.notSubmitted, c.assigned, "reconciles");
    eq(c.lateSubmissions, 1, "late submissions exclude overdue-without-submission");
  });
  await test("Input readers: score, link, request key", async () => {
    assert(readScore("", 20).error, "empty is refused when there is a total"); eq(readScore("", null).value, null, "older row: empty allowed");
    eq(readScore("19.5", 20).value, 19.5, "ok");
    assert(readScore(-1, 20).error, "negative");
    assert(readScore(21, 20).error, "above max");
    assert(readScore("abc", 20).error, "text");
    assert(readScore(1000, null).error, "column limit");
    assert(readContentUrl("javascript:alert(1)").error, "javascript:");
    assert(readContentUrl("data:text/html,x").error, "data:");
    assert(readContentUrl("//evil.example").error, "protocol-relative");
    eq(readContentUrl("https://example.org/v?a=1").value, "https://example.org/v?a=1", "https");
    eq(readRequestKey("short"), null, "too short");
    eq(readRequestKey("abc def ghi"), null, "spaces");
    eq(readRequestKey("abcDEF12-_x"), "abcDEF12-_x", "ok");
  });

  console.log("\nIdempotent creation (the duplicate-card root cause)");
  let batchMain;
  await test("Same requestKey sent 5x in parallel -> ONE assignment; 1x201 + 4x200 duplicate, same batch id", async () => {
    const k = key();
    const body = { title: `${P} Essay`, recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA2, fx.trA3] }, requestKey: k, dueDate: "2099-01-01" };
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => create("mtA", body)));
    const codes = rs.map((r) => r.status).sort();
    eq(JSON.stringify(codes), JSON.stringify([200, 200, 200, 200, 201]), "statuses");
    eq(new Set(rs.map((r) => r.body.batchId)).size, 1, "one batch id");
    assert(rs.filter((r) => r.body.duplicate).length === 4, "4 flagged duplicate");
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM assignment_batches WHERE created_by = ? AND title = ?", [fx.mtA, `${P} Essay`]);
    eq(Number(rows[0].n), 1, "batches in DB");
    eq((await rowsOfBatch(rs[0].body.batchId)).length, 3, "3 recipient rows");
    const nt = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND title = ?", [fx.trA1, `New assignment: ${P} Essay`]);
    eq(Number(nt.rows[0].n), 1, "trainee notified once");
    batchMain = rs[0].body.batchId;
  });
  await test("Same requestKey with a file, sent twice -> one attachment kept, duplicate upload removed from disk", async () => {
    const k = key();
    const fields = { title: `${P} WithFile`, recipients: { kind: "trainees", studentIds: [fx.trA1] }, requestKey: k };
    const a = await multipart("POST", "/supervisor/assignments", T.mtA, fields, [fileField("brief.pdf")]);
    const b = await multipart("POST", "/supervisor/assignments", T.mtA, fields, [fileField("brief.pdf")]);
    eq(a.status, 201, "first");
    eq(b.status, 200, "retry");
    eq(b.body.batchId, a.body.batchId, "same batch");
    const { rows } = await pool.query("SELECT filename FROM assignment_attachments WHERE batch_id = ?", [a.body.batchId]);
    eq(rows.length, 1, "one attachment row");
    assert(fs.existsSync(path.join(cfg.uploadsDir, "assignments", rows[0].filename)), "kept file on disk");
  });
  await test("Without a requestKey, two creates ARE two assignments (never merged by title) and stay two entries", async () => {
    const body = { title: `${P} hi`, recipients: { kind: "trainees", studentIds: [fx.trA1] } };
    const a = await create("mtA", body);
    const b = await create("mtA", body);
    eq(a.status, 201, "a");
    eq(b.status, 201, "b");
    assert(a.body.batchId !== b.body.batchId, "different batches");
    const ov = await api("GET", `/supervisor/assignment-overview?q=${encodeURIComponent(P + " hi")}`, T.mtA);
    eq(ov.body.assignments.filter((x) => x.title === `${P} hi`).length, 2, "two entries, each with its own id");
  });
  await test("A different requestKey per user: same key from another creator is independent", async () => {
    const k = key();
    const a = await create("totA1", { title: `${P} K1`, recipients: { kind: "trainees", studentIds: [fx.trA1] }, requestKey: k });
    const b = await create("totB1", { title: `${P} K2`, recipients: { kind: "trainees", studentIds: [fx.trB1] }, requestKey: k });
    eq(a.status, 201, "a");
    eq(b.status, 201, "b");
  });
  await test("contentUrl: javascript:/data: links refused (400), https accepted", async () => {
    eq((await create("mtA", { title: `${P} x`, contentUrl: "javascript:alert(1)", recipients: { kind: "trainees", studentIds: [fx.trA1] } })).status, 400, "javascript");
    eq((await create("mtA", { title: `${P} x`, contentUrl: "data:text/html;base64,PHNjcmlwdD4=", recipients: { kind: "trainees", studentIds: [fx.trA1] } })).status, 400, "data");
    const ok = await create("mtA", { title: `${P} Video`, contentUrl: "https://example.org/watch?v=1", recipients: { kind: "trainees", studentIds: [fx.trA1] } });
    eq(ok.status, 201, "https");
  });

  console.log("\nIdempotent submission + versions");
  await test("5 parallel submits by the same trainee -> exactly ONE submission (1x201, 4x200 alreadySubmitted)", async () => {
    const row = await rowFor(batchMain, fx.trA1);
    const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => submit(row.id, "trA1", `w${i}.pdf`)));
    eq(JSON.stringify(rs.map((r) => r.status).sort()), JSON.stringify([200, 200, 200, 200, 201]), "statuses");
    assert(rs.filter((r) => r.body.alreadySubmitted).length === 4, "4 alreadySubmitted");
    const subs = await subRows(row.id);
    eq(subs.length, 1, "one row");
    assert(fs.existsSync(path.join(cfg.uploadsDir, "submissions", subs[0].filename)), "stored file exists");
    const rec = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND related_entity_id = ? AND title LIKE 'Submission received%'", [fx.trA1, row.id]);
    eq(Number(rec.rows[0].n), 1, "one receipt");
    const rev = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND related_entity_id = ? AND title LIKE '%submitted:%'", [fx.mtA, row.id]);
    eq(Number(rev.rows[0].n), 1, "reviewer notified once");
  });
  await test("Return -> resubmit keeps both versions; grade; submitting after grade is refused (409)", async () => {
    const row = await rowFor(batchMain, fx.trA1);
    eq((await api("PUT", `/supervisor/assignments/${row.id}/return`, T.mtA, { feedback: "Add references" })).status, 200, "return");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 10 })).status, 409, "can't grade a returned attempt");
    const re = await submit(row.id, "trA1", "v2.pdf");
    eq(re.status, 201, "resubmit");
    eq((await subRows(row.id)).length, 2, "two versions");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 17, feedback: "Good" })).status, 200, "grade");
    const after = await submit(row.id, "trA1", "v3.pdf");
    eq(after.status, 409, "graded is final");
    eq((await subRows(row.id)).map((s) => s.status).join(","), "returned,graded", "history");
  });
  await test("Grade validation: negative, text, above max_score, non-string feedback -> 400; nothing written", async () => {
    const row = await rowFor(batchMain, fx.trA2);
    eq((await submit(row.id, "trA2")).status, 201, "submit");
    await pool.query("UPDATE assignments SET max_score = 20 WHERE id = ?", [row.id]);
    for (const body of [{ score: -1 }, { score: "abc" }, { score: 21 }, { score: 5, feedback: { x: 1 } }, { score: 5, feedback: "x".repeat(5001) }]) {
      eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    eq((await subRows(row.id))[0].status, "submitted", "untouched");
  });
  await test("Same grade sent 3x in parallel -> one change, one notification, one email event", async () => {
    const row = await rowFor(batchMain, fx.trA2);
    const rs = await Promise.all([1, 2, 3].map(() => api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 15, feedback: "Fine" })));
    assert(rs.every((r) => r.status === 200), "all 200");
    eq(rs.filter((r) => r.body.unchanged).length, 2, "2 unchanged");
    const n = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND related_entity_id = ? AND title LIKE '%graded%'", [fx.trA2, row.id]);
    eq(Number(n.rows[0].n), 1, "one notification");
    const sub = (await subRows(row.id))[0];
    eq((await outboxFor(`asg-grade:${sub.id}:`)).length, 1, "one outbox row");
  });
  await test("Changing a grade is allowed, audited with old values, and notifies again", async () => {
    const row = await rowFor(batchMain, fx.trA2);
    const r = await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 16, feedback: "Fine" });
    eq(r.status, 200, "regrade");
    assert(!r.body.unchanged, "changed");
    const sub = (await subRows(row.id))[0];
    eq(Number(sub.score), 16, "score");
    const a = await pool.query("SELECT old_values FROM audit_logs WHERE entity_type = 'assignment_submissions' AND entity_id = ? AND action = 'assignment graded' ORDER BY id DESC LIMIT 1", [sub.id]);
    assert(/"score":s*"?15/.test(typeof a.rows[0].old_values === "string" ? a.rows[0].old_values : JSON.stringify(a.rows[0].old_values)), "old score kept in audit");
    eq((await outboxFor(`asg-grade:${sub.id}:`)).length, 2, "second email event");
    // back to the first value: a real change again -> a third email
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtA, { score: 15, feedback: "Fine" })).status, 200, "regrade back");
    eq((await outboxFor(`asg-grade:${sub.id}:`)).length, 3, "third email event (keyed by the change, not the value)");
  });
  await test("Lifecycle end to end: late submit -> return -> resubmit -> grade; counts follow each step", async () => {
    const r = await create("totA1", { title: `${P} Lifecycle`, recipients: { kind: "trainees", studentIds: [fx.trA2] }, dueDate: "2099-01-01" });
    const row = (await rowsOfBatch(r.body.batchId))[0];
    await pool.query("UPDATE assignments SET due_date = CURDATE() - INTERVAL 1 DAY WHERE id = ?", [row.id]);
    const st = async () => (await api("GET", `/supervisor/assignment-overview/b${r.body.batchId}/recipients`, T.totA1)).body;
    eq((await st()).recipients[0].state, "overdue", "overdue");
    eq((await submit(row.id, "trA2", "late1.pdf")).status, 201, "late submit");
    let b = await st();
    eq(b.recipients[0].state, "submitted", "submitted");
    eq(b.recipients[0].late, true, "late");
    eq(b.counts.overdue, 0, "no longer overdue");
    eq(b.counts.lateSubmissions, 1, "late counted");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/return`, T.totA1, { feedback: "More detail" })).status, 200, "return");
    eq((await st()).recipients[0].state, "returned", "returned");
    eq((await submit(row.id, "trA2", "late2.pdf")).status, 201, "resubmit");
    b = await st();
    eq(b.recipients[0].state, "submitted", "resubmitted");
    eq(b.recipients[0].versions, 2, "2 versions");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.totA1, { score: 9 })).status, 200, "grade");
    b = await st();
    eq(b.recipients[0].state, "graded", "graded");
    eq(b.counts.graded, 1, "graded count");
    eq(b.counts.submitted + b.counts.notSubmitted, b.counts.assigned, "reconciles");
    // moving the deadline past the attempts removes "late"; nothing stored changes
    await pool.query("UPDATE assignments SET due_date = CURDATE() + INTERVAL 5 DAY WHERE id = ?", [row.id]);
    b = await st();
    eq(b.recipients[0].late, false, "not late after extension");
    eq(b.recipients[0].state, "graded", "still graded");
  });
  await test("A row closed by hand (legacy status=completed) with an un-graded attempt counts as completed, not 'to review'", async () => {
    const r = await create("totA1", { title: `${P} ManualClose`, recipients: { kind: "trainees", studentIds: [fx.trA1] } });
    const row = (await rowsOfBatch(r.body.batchId))[0];
    eq((await submit(row.id, "trA1", "m.pdf")).status, 201, "submit");
    eq((await api("PUT", `/supervisor/records/assignment/${row.id}`, T.totA1, { status: "completed" })).status, 200, "closed by hand");
    const b = (await api("GET", `/supervisor/assignment-overview/b${r.body.batchId}/recipients`, T.totA1)).body;
    eq(b.recipients[0].state, "completed", "completed");
    eq(b.counts.awaitingReview, 0, "not waiting for review");
    eq(b.counts.completed, 1, "completed count");
    eq(b.counts.submitted, 1, "still counted as having submitted");
    eq(b.counts.notSubmitted, 0, "not 'not submitted'");
  });

  console.log("\nIsolation / IDOR");
  await test("Trainee B1 can't submit on trainee A3's row (403); nothing stored", async () => {
    const row = await rowFor(batchMain, fx.trA3);
    eq((await submit(row.id, "trB1")).status, 403, "status");
    eq((await subRows(row.id)).length, 0, "no row");
  });
  await test("Group B MT and other ToT can't grade/return/see recipients of Group A's assignment (404)", async () => {
    const row = await rowFor(batchMain, fx.trA2);
    eq((await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.mtB, { score: 1 })).status, 404, "MT B grade");
    eq((await api("PUT", `/supervisor/assignments/${row.id}/return`, T.totA2, { feedback: "x" })).status, 404, "ToT A2 return");
    eq((await api("GET", `/supervisor/assignment-overview/b${batchMain}/recipients`, T.mtB)).status, 404, "MT B recipients");
    eq((await api("GET", `/supervisor/assignment-overview/b${batchMain}/recipients`, T.totA2)).status, 404, "ToT A2 recipients");
    eq((await api("GET", `/master-trainer/assignment-overview/b${batchMain}/recipients`, T.mtB)).status, 404, "MT B group view");
    const ov = await api("GET", "/supervisor/assignment-overview?pageSize=100", T.mtB);
    assert(!ov.body.assignments.some((x) => x.batchId === batchMain), "not listed for MT B");
  });
  await test("Trainees can't reach supervisor or Master Trainer overviews (403)", async () => {
    eq((await api("GET", "/supervisor/assignment-overview", T.trA1)).status, 403, "supervisor");
    eq((await api("GET", "/master-trainer/assignment-overview", T.trA1)).status, 403, "master-trainer");
    eq((await api("GET", "/master-trainer/assignment-overview", T.totA1)).status, 403, "ToT on MT route");
  });
  await test("Bad keys / filters are rejected, not executed", async () => {
    eq((await api("GET", "/supervisor/assignment-overview/x1' OR 1=1/recipients", T.mtA)).status, 404, "key");
    eq((await api("GET", "/supervisor/assignment-overview?state=bogus", T.mtA)).status, 400, "state");
    eq((await api("GET", "/supervisor/assignment-overview?kind=all", T.mtA)).status, 400, "kind");
  });

  console.log("\nCounts reconcile (assignments vs recipients vs submissions)");
  await test("Overview entry for the 3-trainee assignment: assigned 3, submitted 2 (1 graded), notSubmitted 1, versions 3", async () => {
    const ov = await api("GET", `/supervisor/assignment-overview?q=${encodeURIComponent(P + " Essay")}`, T.mtA);
    eq(ov.status, 200, "status");
    const e = ov.body.assignments.find((x) => x.batchId === batchMain);
    eq(e.counts.assigned, 3, "assigned");
    eq(e.counts.submitted, 2, "submitted people");
    eq(e.counts.graded, 2, "graded");
    eq(e.counts.notSubmitted, 1, "not submitted");
    const rec = await api("GET", `/supervisor/assignment-overview/b${batchMain}/recipients`, T.mtA);
    eq(rec.body.recipients.length, 3, "3 recipients");
    const a1 = rec.body.recipients.find((r) => r.recipientId === fx.trA1);
    eq(a1.versions, 2, "A1 has 2 versions");
    eq(a1.state, "graded", "A1 graded");
    eq(a1.group, `${P} Group A`, "group name");
    eq((await api("GET", `/supervisor/assignment-overview/b${batchMain}/recipients?state=pending`, T.mtA)).body.recipients.length, 1, "filter pending");
  });
  await test("Totals equal what the database says (independent SQL)", async () => {
    const ov = await api("GET", "/supervisor/assignment-overview?pageSize=100", T.mtA);
    const t = ov.body.totals;
    const team = [fx.mtA];
    const q = async (sql) => Number((await pool.query(sql, [team])).rows[0].n);
    eq(t.assignedRecipients, await q("SELECT COUNT(*) AS n FROM assignments WHERE supervisor_id IN (?)"), "recipients");
    eq(t.assignments, await q("SELECT COUNT(DISTINCT batch_id) AS n FROM assignments WHERE supervisor_id IN (?)"), "assignments (all batched)");
    eq(t.submittedRecipients, await q("SELECT COUNT(DISTINCT s.assignment_id) AS n FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id WHERE a.supervisor_id IN (?)"), "submitted people");
    eq(t.submissionVersions, await q("SELECT COUNT(*) AS n FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id WHERE a.supervisor_id IN (?)"), "versions");
    eq(t.submittedRecipients + t.notSubmitted, t.assignedRecipients, "reconciles");
  });
  await test("Overdue and late: past deadline without work = overdue; work after deadline = late", async () => {
    const r = await create("totA1", { title: `${P} Past`, recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA2] }, dueDate: "2099-01-01" });
    const rows = await rowsOfBatch(r.body.batchId);
    await pool.query("UPDATE assignments SET due_date = CURDATE() - INTERVAL 3 DAY WHERE batch_id = ?", [r.body.batchId]);
    await pool.query("UPDATE assignment_batches SET due_date = CURDATE() - INTERVAL 3 DAY WHERE id = ?", [r.body.batchId]);
    eq((await submit(rows[0].id, "trA1")).status, 201, "late submit");
    const rec = await api("GET", `/supervisor/assignment-overview/b${r.body.batchId}/recipients`, T.totA1);
    const s1 = rec.body.recipients.find((x) => x.recipientId === fx.trA1);
    const s2 = rec.body.recipients.find((x) => x.recipientId === fx.trA2);
    eq(s1.state, "submitted", "submitted");
    eq(s1.late, true, "late");
    eq(s2.state, "overdue", "overdue");
    eq(rec.body.counts.lateSubmissions, 1, "late count");
    eq(rec.body.counts.overdue, 1, "overdue count");
    const mine = await api("GET", "/profile/assignments", T.trA2);
    const it = (mine.body.assignments || mine.body).find((x) => x.id === rows[1].id);
    eq(it.state, "overdue", "trainee sees the same state");
  });
  await test("Legacy rows (no batch): grouped for display by creator+title+due+minute; nothing merged in the DB", async () => {
    const ins = async (st, created) => (await pool.query("INSERT INTO assignments (student_id, supervisor_id, title, due_date, status, created_at) VALUES (?, ?, ?, '2099-02-01', 'pending', ?)", [st, fx.totA1, `${P} Legacy`, created])).insertId;
    const a = await ins(fx.trA1, "2026-01-05 10:00:10");
    const b = await ins(fx.trA2, "2026-01-05 10:00:40");
    const c = await ins(fx.trA1, "2026-01-07 09:00:00");
    const ov = await api("GET", `/supervisor/assignment-overview?q=${encodeURIComponent(P + " Legacy")}`, T.totA1);
    const entries = ov.body.assignments.filter((x) => x.title === `${P} Legacy`);
    eq(entries.length, 2, "two entries");
    const big = entries.find((x) => x.key === `a${a}`);
    eq(big.counts.assigned, 2, "first group has 2");
    eq(big.legacy, true, "flagged legacy");
    assert(entries.some((x) => x.key === `a${c}`), "separate later one");
    const rec = await api("GET", `/supervisor/assignment-overview/a${a}/recipients`, T.totA1);
    eq(rec.body.recipients.map((r) => r.assignmentId).sort().join(","), [a, b].sort().join(","), "recipients of legacy group");
    const still = await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE id IN (?) AND batch_id IS NULL", [[a, b, c]]);
    eq(Number(still.rows[0].n), 3, "rows untouched");
  });
  await test("Master Trainer Group view: distinct assignment count + state consistent with the lifecycle", async () => {
    const r = await api("GET", "/master-trainer/assignments", T.mtA);
    eq(r.status, 200, "status");
    const graded = r.body.assignments.find((x) => x.studentName === "ZZAU Trainee A1" && x.state === "graded");
    assert(graded && graded.status === "completed", "graded shows as completed");
    assert(r.body.summary.assignments <= r.body.summary.recipients, "assignments <= recipients");
    const ov = await api("GET", "/master-trainer/assignment-overview?pageSize=100", T.mtA);
    eq(ov.status, 200, "overview");
    eq(ov.body.totals.assignedRecipients, r.body.summary.recipients, "same recipient total in both MT views");
    eq(ov.body.totals.assignments, r.body.summary.assignments, "same assignment total");
  });
  await test("Pagination: pageSize respected, pages computed, page clamped", async () => {
    const r = await api("GET", "/supervisor/assignment-overview?pageSize=2&page=1", T.mtA);
    eq(r.body.assignments.length, 2, "2 per page");
    assert(r.body.pages >= 2, "pages");
    const last = await api("GET", "/supervisor/assignment-overview?pageSize=2&page=999", T.mtA);
    eq(last.body.page, last.body.pages, "clamped");
  });

  console.log("\nLegacy record routes");
  await test("Legacy single-trainee create: an identical repeat within a minute is refused (409); a different title is not", async () => {
    const body = { recordType: "assignment", title: `${P} Legacy hi`, date: "2099-03-01", content: "x" };
    const a = await api("POST", `/supervisor/students/${fx.trA1}/records`, T.totA1, body);
    assert(a.status === 200 || a.status === 201, `first: ${a.status}`);
    const b = await api("POST", `/supervisor/students/${fx.trA1}/records`, T.totA1, body);
    eq(b.status, 409, "repeat");
    const c = await api("POST", `/supervisor/students/${fx.trA1}/records`, T.totA1, { ...body, title: `${P} Legacy other` });
    assert(c.status === 200 || c.status === 201, `different title: ${c.status}`);
    const n = await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE student_id = ? AND title = ?", [fx.trA1, `${P} Legacy hi`]);
    eq(Number(n.rows[0].n), 1, "one row");
    const id = (await pool.query("SELECT id FROM assignments WHERE student_id = ? AND title = ?", [fx.trA1, `${P} Legacy hi`])).rows[0].id;
    eq((await outboxFor(`asg-new:${id}`)).length, 1, "tracked email for the legacy create");
  });
  await test("PUT /records/assignment with an unknown status -> 400 (was a 500 from the CHECK constraint)", async () => {
    const row = await rowFor(batchMain, fx.trA3);
    const r = await api("PUT", `/supervisor/records/assignment/${row.id}`, T.mtA, { status: "graded" });
    eq(r.status, 400, "status");
    eq((await rowFor(batchMain, fx.trA3)).status, "pending", "unchanged");
  });
  await test("DELETE /records/assignment refuses a row with submissions (409); history intact", async () => {
    const row = await rowFor(batchMain, fx.trA1);
    const r = await api("DELETE", `/supervisor/records/assignment/${row.id}`, T.mtA);
    eq(r.status, 409, "status");
    eq((await subRows(row.id)).length, 2, "both versions kept");
  });

  console.log("\nTracked email outbox");
  await test("Every lifecycle event queued once with a unique event key", async () => {
    const rows = await rowsOfBatch(batchMain);
    for (const r of rows) eq((await outboxFor(`asg-new:${r.id}`)).length, 1, `new ${r.id}`);
    const a1 = await rowFor(batchMain, fx.trA1);
    const subs = await subRows(a1.id);
    eq((await outboxFor(`asg-sub:${subs[0].id}:`)).length, 1, "submitted -> reviewer");
    eq((await outboxFor(`asg-return:${subs[0].id}:`)).length, 1, "returned");
    eq((await outboxFor(`asg-grade:${subs[1].id}:`)).length, 1, "graded");
  });
  await test("Worker outcome is honest: without SMTP every row ends 'skipped' with the reason, none 'sent'", async () => {
    const smtp = !!(process.env.SMTP_HOST && process.env.SMTP_PORT && process.env.SMTP_USER && process.env.SMTP_PASS);
    for (let i = 0; i < 20; i++) {
      await processOutbox({ limit: 100 });
      const { rows } = await pool.query("SELECT COUNT(*) AS n FROM email_outbox o JOIN user_credentials u ON u.id = o.recipient_id WHERE u.member_code LIKE ? AND o.status IN ('pending','sending')", [`${P}%`]);
      if (Number(rows[0].n) === 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const { rows } = await pool.query("SELECT o.status, o.last_error, o.attempts, o.sent_at FROM email_outbox o JOIN user_credentials u ON u.id = o.recipient_id WHERE u.member_code LIKE ?", [`${P}%`]);
    assert(rows.length > 0, "rows exist");
    if (!smtp) {
      assert(rows.every((r) => r.status === "skipped"), `statuses: ${[...new Set(rows.map((r) => r.status))]}`);
      assert(rows.every((r) => /smtp_not_configured|recipient_has_no_email/.test(r.last_error)), "reason recorded");
      assert(rows.every((r) => r.sent_at === null), "never marked sent");
      assert(rows.every((r) => r.attempts >= 1), "attempt counted");
    }
    console.log(`      (SMTP configured here: ${smtp}; outbox rows: ${rows.length})`);
  });
  await test("Retrying a create with the same requestKey adds no outbox rows", async () => {
    const k = key();
    const body = { title: `${P} Once`, recipients: { kind: "trainees", studentIds: [fx.trA1] }, requestKey: k };
    const a = await create("mtA", body);
    const before = (await outboxFor("asg-new:")).length;
    await create("mtA", body);
    eq((await outboxFor("asg-new:")).length, before, "no new rows");
    eq(a.status, 201, "created");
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
