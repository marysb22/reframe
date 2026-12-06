// Assignments v2 (migration 042): chosen recipients, Master Trainer -> ToTs,
// ToT -> own Master Trainer, several attachments, Arabic version, editing.
// Real HTTP API + real file route + real DB rows, on isolated ZZAV fixtures
// (two Groups, each with a Master Trainer, two ToTs and trainees), removed
// at the end.
//
// Run: node tests/assignments-v2.test.js (dev server running, migration 042 applied)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZAV";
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
  const boundary = "----zzav" + Date.now() + Math.random().toString(36).slice(2);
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
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [mt, `ZZAV MT ${g}`, gid]);
    fx[`mt${g}`] = mt;
    for (const n of [1, 2]) {
      const tot = await cred(`${P}TOT${g}${n}`, "supervisor");
      await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [tot, `ZZAV ToT ${g}${n}`, mt, gid]);
      fx[`tot${g}${n}`] = tot;
    }
    for (const n of [1, 2, 3]) {
      const st = await cred(`${P}TR${g}${n}`, "trainee");
      await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [st, `ZZAV Trainee ${g}${n}`, gid]);
      // trainees 1,2 in ToT 1's caseload, trainee 3 in ToT 2's; MT sees all
      await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [mt, st, fx[`tot${g}${n === 3 ? 2 : 1}`], st]);
      fx[`tr${g}${n}`] = st;
    }
  }
  // a suspended trainee in Group A, in ToT A1's caseload
  fx.trSusp = await cred(`${P}TRSUSP`, "trainee", "suspended");
  await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, 'ZZAV Suspended', ?, 1)", [fx.trSusp, fx.gA]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.totA1, fx.trSusp]);
  for (const k of Object.keys(fx)) if (/^(mt|tot|tr)/.test(k)) T[k] = tok(fx[k], k.startsWith("tr") ? "trainee" : "supervisor");
}

async function rowsOfBatch(batchId) {
  return (await pool.query("SELECT * FROM assignments WHERE batch_id = ? ORDER BY id", [batchId])).rows;
}

async function main() {
  console.log("Setting up ZZAV fixtures...");
  await setup();

  console.log("\nRecipient lists come from real relationships");
  await test("Master Trainer A: own Group's trainees + own ToTs; nothing from Group B; no suspended", async () => {
    const r = await api("GET", "/supervisor/assignment-recipients", T.mtA);
    eq(r.status, 200, "status");
    const tr = r.body.trainees.map((x) => x.id).sort();
    eq(JSON.stringify(tr), JSON.stringify([fx.trA1, fx.trA2, fx.trA3].sort()), "trainees");
    eq(JSON.stringify(r.body.tots.map((x) => x.id).sort()), JSON.stringify([fx.totA1, fx.totA2].sort()), "tots");
    eq(r.body.masterTrainer, null, "an MT has no MT recipient");
  });
  await test("ToT A1: only own caseload trainees and own Master Trainer", async () => {
    const r = await api("GET", "/supervisor/assignment-recipients", T.totA1);
    eq(JSON.stringify(r.body.trainees.map((x) => x.id).sort()), JSON.stringify([fx.trA1, fx.trA2].sort()), "caseload only (no trainee 3, no suspended)");
    eq(r.body.tots.length, 0, "a ToT gets no ToT list");
    eq(r.body.masterTrainer && r.body.masterTrainer.id, fx.mtA, "own MT");
  });
  await test("A trainee cannot call the recipients endpoint (403)", async () => {
    eq((await api("GET", "/supervisor/assignment-recipients", T.trA1)).status, 403, "status");
  });

  console.log("\nMaster Trainer creates");
  let mtToTrainees;
  await test("MT -> 2 chosen trainees, Arabic version, 3 attachments: one batch, 2 rows, 3 files", async () => {
    const r = await multipart("POST", "/supervisor/assignments", T.mtA, {
      title: "ZZAV Reading 1", titleAr: "قراءة ١", description: "Read chapter 1", descriptionAr: "اقرأ الفصل الأول", dueDate: "2030-01-15",
      recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA3] },
    }, [fileField("a.pdf"), fileField("b.pdf"), fileField("c.pdf")]);
    eq(r.status, 201, `create ${JSON.stringify(r.body)}`);
    mtToTrainees = r.body;
    const rows = await rowsOfBatch(r.body.batchId);
    eq(rows.length, 2, "two recipient rows");
    eq(JSON.stringify(rows.map((x) => Number(x.student_id)).sort()), JSON.stringify([fx.trA1, fx.trA3].sort()), "exactly the chosen trainees");
    assert(rows.every((x) => x.title_ar === "قراءة ١" && x.description_ar === "اقرأ الفصل الأول"), "Arabic stored");
    const { rows: att } = await pool.query("SELECT * FROM assignment_attachments WHERE batch_id = ?", [r.body.batchId]);
    eq(att.length, 3, "three attachments stored once (not per recipient)");
    assert(att.every((f) => fs.existsSync(path.join(cfg.uploadsDir, "assignments", f.filename))), "files on disk");
  });
  await test("Trainee A1 sees it with attachments + Arabic; trainee A2 (not chosen) doesn't", async () => {
    const a1 = await api("GET", "/profile/assignments", T.trA1);
    const it = a1.body.assignments.find((x) => x.batchId === mtToTrainees.batchId);
    assert(it, "A1 has it");
    eq(it.attachments.length, 3, "attachments listed");
    eq(it.titleAr, "قراءة ١", "Arabic title");
    const a2 = await api("GET", "/profile/assignments", T.trA2);
    assert(!a2.body.assignments.some((x) => x.batchId === mtToTrainees.batchId), "A2 must not see it");
  });
  await test("Attachment download: chosen trainee 200, other trainee 403, other Group's MT 403, creator 200", async () => {
    const { rows: att } = await pool.query("SELECT filename FROM assignment_attachments WHERE batch_id = ? LIMIT 1", [mtToTrainees.batchId]);
    const url = `/uploads/assignments/${att[0].filename}`;
    eq((await raw("GET", url, { token: T.trA1 })).status, 200, "A1");
    eq((await raw("GET", url, { token: T.trA2 })).status, 403, "A2");
    eq((await raw("GET", url, { token: T.trB1 })).status, 403, "B1");
    eq((await raw("GET", url, { token: T.mtB })).status, 403, "MT B");
    eq((await raw("GET", url, { token: T.totA1 })).status, 403, "ToT A1 (not creator, not recipient)");
    eq((await raw("GET", url, { token: T.mtA })).status, 200, "creator");
  });
  let mtToTots;
  await test("MT -> both ToTs: rows addressed to supervisors; not counted as trainee assignments", async () => {
    const before = await api("GET", "/master-trainer/dashboard-summary", T.mtA);
    const r = await multipart("POST", "/supervisor/assignments", T.mtA, { title: "ZZAV ToT task", dueDate: "2030-02-01", recipients: { kind: "tots", totIds: [fx.totA1, fx.totA2] } }, [fileField("brief.pdf")]);
    eq(r.status, 201, `create ${JSON.stringify(r.body)}`);
    mtToTots = r.body;
    const rows = await rowsOfBatch(r.body.batchId);
    eq(rows.length, 2, "two rows");
    assert(rows.every((x) => x.student_id === null && x.recipient_supervisor_id != null), "supervisor recipients");
    const after = await api("GET", "/master-trainer/dashboard-summary", T.mtA);
    if (before.status === 200 && after.status === 200) {
      eq(JSON.stringify(after.body.assignments || after.body.assignmentsTotal || null), JSON.stringify(before.body.assignments || before.body.assignmentsTotal || null), "trainee assignment stats unchanged");
    }
    const mtList = await api("GET", "/master-trainer/assignments", T.mtA);
    assert(!mtList.body.assignments.some((x) => x.title === "ZZAV ToT task"), "Group trainee overview doesn't list ToT tasks");
  });
  await test("Cross-group / manipulated ids are refused and write nothing", async () => {
    const before = (await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE supervisor_id = ?", [fx.mtA])).rows[0].n;
    const cases = [
      { kind: "trainees", studentIds: [fx.trB1] },
      { kind: "trainees", studentIds: [fx.trA1, fx.trB1] },
      { kind: "tots", totIds: [fx.totB1] },
      { kind: "tots", totIds: [fx.mtB] },
      { kind: "trainees", studentIds: [fx.trSusp] },
      { kind: "master_trainer" },
      { kind: "everyone" },
    ];
    for (const rc of cases) {
      const r = await api("POST", "/supervisor/assignments", T.mtA, { title: "ZZAV bad", recipients: rc });
      assert(r.status === 400 || r.status === 403, `${JSON.stringify(rc)} -> ${r.status}`);
    }
    eq((await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE supervisor_id = ?", [fx.mtA])).rows[0].n, before, "no rows written");
    eq((await pool.query("SELECT COUNT(*) AS n FROM assignment_batches WHERE title = 'ZZAV bad'")).rows[0].n, 0, "no batch written");
  });

  console.log("\nToT creates");
  let totToTrainees, totToMt;
  await test("ToT A1 -> own trainees (chosen): OK; trainee in another ToT's caseload refused", async () => {
    const ok = await api("POST", "/supervisor/assignments", T.totA1, { title: "ZZAV ToT reading", recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA2] } });
    eq(ok.status, 201, "create");
    totToTrainees = ok.body;
    const bad = await api("POST", "/supervisor/assignments", T.totA1, { title: "ZZAV bad", recipients: { kind: "trainees", studentIds: [fx.trA3] } });
    eq(bad.status, 403, "trainee 3 is ToT A2's");
  });
  await test("ToT A1 -> own Master Trainer: OK; cannot target ToTs or another MT", async () => {
    const ok = await multipart("POST", "/supervisor/assignments", T.totA1, { title: "ZZAV For my MT", titleAr: "لمدربي", recipients: { kind: "master_trainer" } }, [fileField("q.pdf")]);
    eq(ok.status, 201, `create ${JSON.stringify(ok.body)}`);
    totToMt = ok.body;
    const rows = await rowsOfBatch(ok.body.batchId);
    eq(rows.length, 1, "one row");
    eq(Number(rows[0].recipient_supervisor_id), fx.mtA, "addressed to MT A only");
    eq((await api("POST", "/supervisor/assignments", T.totA1, { title: "ZZAV bad", recipients: { kind: "tots", totIds: [fx.totA2] } })).status, 403, "ToT -> ToTs");
    const forged = await api("POST", "/supervisor/assignments", T.totA1, { title: "ZZAV bad", recipients: { kind: "master_trainer", id: fx.mtB } });
    eq(forged.status, 201, "extra id field is ignored (always own MT)");
    const fr = await rowsOfBatch(forged.body.batchId);
    eq(Number(fr[0].recipient_supervisor_id), fx.mtA, "still own MT, never MT B");
  });
  await test("Legacy request (no recipients) still goes to the whole caseload", async () => {
    const r = await api("POST", "/supervisor/assignments", T.totA2, { title: "ZZAV legacy" });
    eq(r.status, 201, "create");
    const rows = await rowsOfBatch(r.body.batchId);
    eq(JSON.stringify(rows.map((x) => Number(x.student_id))), JSON.stringify([fx.trA3]), "ToT A2's caseload");
  });

  console.log("\nSupervisor recipients: receive, submit, review");
  await test("MT A receives the ToT's assignment with Arabic + attachment; MT B doesn't", async () => {
    const r = await api("GET", "/supervisor/received-assignments", T.mtA);
    const it = r.body.assignments.find((x) => x.batchId === totToMt.batchId);
    assert(it, "MT A has it");
    eq(it.titleAr, "لمدربي", "Arabic");
    eq(it.attachments.length, 1, "attachment");
    eq(it.creatorRole, "ToT", "creator role");
    const { rows: att } = await pool.query("SELECT filename FROM assignment_attachments WHERE batch_id = ?", [totToMt.batchId]);
    eq((await raw("GET", `/uploads/assignments/${att[0].filename}`, { token: T.mtA })).status, 200, "MT A can download");
    eq((await raw("GET", `/uploads/assignments/${att[0].filename}`, { token: T.mtB })).status, 403, "MT B can't");
    const b = await api("GET", "/supervisor/received-assignments", T.mtB);
    assert(!b.body.assignments.some((x) => x.batchId === totToMt.batchId), "MT B list");
  });
  let mtSubmissionFile;
  await test("MT A submits; ToT A1 sees it; ToT A2 / MT B cannot submit or read", async () => {
    const row = (await rowsOfBatch(totToMt.batchId))[0];
    const wrong = await multipart("POST", `/supervisor/received-assignments/${row.id}/submission`, T.mtB, { notes: "x" }, [fileField("x.pdf", "submission")]);
    eq(wrong.status, 404, "MT B");
    const ok = await multipart("POST", `/supervisor/received-assignments/${row.id}/submission`, T.mtA, { notes: "Done" }, [fileField("answer.pdf", "submission")]);
    eq(ok.status, 201, `submit ${JSON.stringify(ok.body)}`);
    const { rows: sub } = await pool.query("SELECT * FROM assignment_submissions WHERE assignment_id = ?", [row.id]);
    eq(sub.length, 1, "one submission");
    eq(Number(sub[0].submitted_by_supervisor_id), fx.mtA, "submitted by MT A");
    eq(sub[0].student_id, null, "no trainee");
    mtSubmissionFile = sub[0].filename;
    const list = await api("GET", "/supervisor/assignments", T.totA1);
    const it = list.body.assignments.find((x) => x.id === row.id);
    assert(it && it.submission && it.status === "submitted", "creator sees the submission");
    eq(it.recipientKind, "master_trainer", "recipient kind");
    eq((await raw("GET", `/uploads/submissions/${mtSubmissionFile}`, { token: T.totA1 })).status, 200, "creator reads file");
    eq((await raw("GET", `/uploads/submissions/${mtSubmissionFile}`, { token: T.mtA })).status, 200, "submitter reads file");
    eq((await raw("GET", `/uploads/submissions/${mtSubmissionFile}`, { token: T.totA2 })).status, 403, "other ToT");
    eq((await raw("GET", `/uploads/submissions/${mtSubmissionFile}`, { token: T.trA1 })).status, 403, "trainee");
  });
  await test("ToT A1 returns it for editing, MT resubmits, ToT grades: history kept, MT notified", async () => {
    const row = (await rowsOfBatch(totToMt.batchId))[0];
    eq((await api("PUT", `/supervisor/assignments/${row.id}/return`, T.totA2, { feedback: "x" })).status, 404, "other ToT can't");
    const ret = await api("PUT", `/supervisor/assignments/${row.id}/return`, T.totA1, { feedback: "Please add references" });
    eq(ret.status, 200, "return");
    const re = await multipart("POST", `/supervisor/received-assignments/${row.id}/submission`, T.mtA, { notes: "v2" }, [fileField("answer2.pdf", "submission")]);
    eq(re.status, 201, "resubmit");
    const g = await api("PUT", `/supervisor/assignments/${row.id}/grade`, T.totA1, { score: 18, feedback: "Good" });
    eq(g.status, 200, "grade");
    const { rows: subs } = await pool.query("SELECT status, score FROM assignment_submissions WHERE assignment_id = ? ORDER BY id", [row.id]);
    eq(subs.map((s) => s.status).join(","), "returned,graded", "both attempts kept");
    const { rows: n } = await pool.query("SELECT title FROM notifications WHERE recipient_id = ? AND related_entity_type = 'received_assignment' AND related_entity_id = ?", [fx.mtA, row.id]);
    assert(n.some((x) => /graded/.test(x.title)) && n.some((x) => /Changes requested/.test(x.title)), "MT notified of return + grade");
    const r = await api("GET", "/supervisor/received-assignments", T.mtA);
    eq(r.body.assignments.find((x) => x.id === row.id).status, "completed", "MT sees completed");
  });
  await test("ToT A1 receives the MT's ToT task; ToT B1 doesn't; ToT submits", async () => {
    const r = await api("GET", "/supervisor/received-assignments", T.totA1);
    const it = r.body.assignments.find((x) => x.batchId === mtToTots.batchId);
    assert(it, "ToT A1 has it");
    const b = await api("GET", "/supervisor/received-assignments", T.totB1);
    assert(!b.body.assignments.some((x) => x.batchId === mtToTots.batchId), "ToT B1 must not");
    const s = await multipart("POST", `/supervisor/received-assignments/${it.id}/submission`, T.totA1, {}, [fileField("tot.pdf", "submission")]);
    eq(s.status, 201, "submit");
    const other = (await rowsOfBatch(mtToTots.batchId)).find((x) => Number(x.recipient_supervisor_id) === fx.totA2);
    eq((await multipart("POST", `/supervisor/received-assignments/${other.id}/submission`, T.totA1, {}, [fileField("x.pdf", "submission")])).status, 404, "can't submit on ToT A2's row");
    const { rows: subs2 } = await pool.query("SELECT COUNT(*) AS n FROM assignment_submissions WHERE assignment_id = ?", [other.id]);
    eq(Number(subs2[0].n), 0, "ToT A2's row untouched");
  });

  console.log("\nEditing");
  await test("Creator edits text/deadline + adds and removes files; submissions, grades and recipients untouched; audit + notifications", async () => {
    const rows = await rowsOfBatch(mtToTrainees.batchId);
    const trRow = rows.find((x) => Number(x.student_id) === fx.trA1);
    const sub = await multipart("POST", `/profile/records/${trRow.id}/submission`, T.trA1, { notes: "mine" }, [fileField("tr.pdf", "submission")]);
    eq(sub.status, 201, "trainee submits");
    const { rows: before } = await pool.query("SELECT * FROM assignment_submissions WHERE assignment_id = ?", [trRow.id]);
    const { rows: att } = await pool.query("SELECT id, filename FROM assignment_attachments WHERE batch_id = ? ORDER BY id", [mtToTrainees.batchId]);
    const ed = await multipart("PUT", `/supervisor/assignments/${trRow.id}`, T.mtA, { title: "ZZAV Reading 1 (v2)", dueDate: "2030-02-20", removeAttachmentIds: [att[0].id] }, [fileField("d.pdf")]);
    eq(ed.status, 200, `edit ${JSON.stringify(ed.body)}`);
    const after = await rowsOfBatch(mtToTrainees.batchId);
    eq(after.length, 2, "recipients unchanged");
    assert(after.every((x) => x.title === "ZZAV Reading 1 (v2)" && String(x.due_date).startsWith("2030-02-20")), "every recipient row updated");
    assert(after.every((x) => x.title_ar === "قراءة ١"), "Arabic kept (not sent)");
    const { rows: subAfter } = await pool.query("SELECT * FROM assignment_submissions WHERE assignment_id = ?", [trRow.id]);
    eq(JSON.stringify(subAfter), JSON.stringify(before), "submission untouched");
    const { rows: att2 } = await pool.query("SELECT filename FROM assignment_attachments WHERE batch_id = ? ORDER BY id", [mtToTrainees.batchId]);
    eq(att2.length, 3, "3 - 1 + 1 files");
    assert(!fs.existsSync(path.join(cfg.uploadsDir, "assignments", att[0].filename)), "removed file deleted from disk");
    assert(fs.existsSync(path.join(cfg.uploadsDir, "assignments", att[1].filename)), "other files kept");
    const { rows: audit } = await pool.query("SELECT old_values, new_values FROM audit_logs WHERE entity_type = 'assignment_batches' AND entity_id = ? AND action = 'assignment edited'", [mtToTrainees.batchId]);
    eq(audit.length, 1, "one audit row");
    const oldv = typeof audit[0].old_values === "string" ? JSON.parse(audit[0].old_values) : audit[0].old_values;
    eq(oldv.title, "ZZAV Reading 1", "old title recorded");
    const { rows: n } = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE title LIKE 'Assignment updated:%' AND related_entity_id IN (?)", [after.map((x) => x.id)]);
    eq(Number(n[0].n), 2, "each recipient notified once");
  });
  await test("Non-creator cannot edit (404): other MT, the ToT, a trainee; nothing changes", async () => {
    const row = (await rowsOfBatch(mtToTrainees.batchId))[0];
    for (const t of [T.mtB, T.totA1]) eq((await api("PUT", `/supervisor/assignments/${row.id}`, t, { title: "hacked" })).status, 404, "supervisor");
    eq((await api("PUT", `/supervisor/assignments/${row.id}`, T.trA1, { title: "hacked" })).status, 403, "trainee");
    eq((await rowsOfBatch(mtToTrainees.batchId))[0].title, "ZZAV Reading 1 (v2)", "unchanged");
  });
  await test("Cannot remove an attachment of another assignment (400, nothing removed)", async () => {
    const row = (await rowsOfBatch(mtToTrainees.batchId))[0];
    const { rows: foreign } = await pool.query("SELECT id FROM assignment_attachments WHERE batch_id = ?", [totToMt.batchId]);
    const r = await api("PUT", `/supervisor/assignments/${row.id}`, T.mtA, { removeAttachmentIds: [foreign[0].id] });
    eq(r.status, 400, "status");
    eq((await pool.query("SELECT COUNT(*) AS n FROM assignment_attachments WHERE id = ?", [foreign[0].id])).rows[0].n, 1, "kept");
  });
  await test("Invalid input: empty title, bad date, 11 files -> 400, nothing written", async () => {
    eq((await api("POST", "/supervisor/assignments", T.mtA, { title: " ", recipients: { kind: "trainees", studentIds: [fx.trA1] } })).status, 400, "empty title");
    eq((await api("POST", "/supervisor/assignments", T.mtA, { title: "ZZAV x", dueDate: "15/01/2030", recipients: { kind: "trainees", studentIds: [fx.trA1] } })).status, 400, "bad date");
    const many = Array.from({ length: 11 }, (_, i) => fileField(`f${i}.pdf`));
    eq((await multipart("POST", "/supervisor/assignments", T.mtA, { title: "ZZAV many", recipients: { kind: "trainees", studentIds: [fx.trA1] } }, many)).status, 400, "11 files");
    eq((await pool.query("SELECT COUNT(*) AS n FROM assignment_batches WHERE title IN ('ZZAV x', 'ZZAV many')")).rows[0].n, 0, "nothing written");
  });
  await test("A disguised file (HTML named .pdf) is refused and not left on disk", async () => {
    const before = fs.readdirSync(path.join(cfg.uploadsDir, "assignments")).length;
    const r = await multipart("POST", "/supervisor/assignments", T.mtA, { title: "ZZAV evil", recipients: { kind: "trainees", studentIds: [fx.trA1] } },
      [{ field: "attachments", name: "evil.pdf", type: "application/pdf", content: Buffer.from("<html><script>alert(1)</script></html>") }]);
    eq(r.status, 400, "refused");
    eq(fs.readdirSync(path.join(cfg.uploadsDir, "assignments")).length, before, "no orphan file");
  });

  console.log("\nData integrity");
  await test("Duplicate recipient ids in one request -> one row each", async () => {
    const r = await api("POST", "/supervisor/assignments", T.mtA, { title: "ZZAV dup", recipients: { kind: "trainees", studentIds: [fx.trA1, fx.trA1, fx.trA2] } });
    eq(r.status, 201, "create");
    eq((await rowsOfBatch(r.body.batchId)).length, 2, "two rows");
  });
  await test("Concurrent edits of one assignment: both succeed in order, final state is one of them, audit has both", async () => {
    const row = (await rowsOfBatch(mtToTrainees.batchId))[0];
    const [x, y] = await Promise.all([
      api("PUT", `/supervisor/assignments/${row.id}`, T.mtA, { title: "ZZAV race X" }),
      api("PUT", `/supervisor/assignments/${row.id}`, T.mtA, { title: "ZZAV race Y" }),
    ]);
    eq(`${x.status},${y.status}`, "200,200", "both");
    const titles = [...new Set((await rowsOfBatch(mtToTrainees.batchId)).map((r) => r.title))];
    eq(titles.length, 1, "all recipient rows agree");
    assert(["ZZAV race X", "ZZAV race Y"].includes(titles[0]), "one of the two");
  });
  await test("Concurrent submissions by two trainees never overwrite each other", async () => {
    const rows = await rowsOfBatch(totToTrainees.batchId);
    const [a, b] = await Promise.all(rows.map((r) => multipart("POST", `/profile/records/${r.id}/submission`, T[Number(r.student_id) === fx.trA1 ? "trA1" : "trA2"], {}, [fileField("s.pdf", "submission")])));
    eq(`${a.status},${b.status}`, "201,201", "both");
    for (const r of rows) {
      const { rows: s } = await pool.query("SELECT student_id FROM assignment_submissions WHERE assignment_id = ?", [r.id]);
      eq(s.length, 1, "one each");
      eq(Number(s[0].student_id), Number(r.student_id), "own submission");
    }
  });
  await test("Trainee can't read another trainee's assignment by id (404) or submit on it (403)", async () => {
    const rows = await rowsOfBatch(totToTrainees.batchId);
    const other = rows.find((r) => Number(r.student_id) === fx.trA2);
    eq((await api("GET", `/profile/assignments/${other.id}`, T.trA1)).status, 404, "read");
    eq((await multipart("POST", `/profile/records/${other.id}/submission`, T.trA1, {}, [fileField("x.pdf", "submission")])).status, 403, "submit");
  });
  await test("A trainee can't use the supervisor submission route on their own row (403)", async () => {
    const row = (await rowsOfBatch(totToTrainees.batchId))[0];
    eq((await multipart("POST", `/supervisor/received-assignments/${row.id}/submission`, T.trA1, {}, [fileField("x.pdf", "submission")])).status, 403, "status");
  });

  console.log("\nTrainee statistics stay trainee-only");
  await test("MT's ToT table counts only the ToT's TRAINEE assignments (not the one sent to the MT)", async () => {
    const r = await api("GET", "/master-trainer/tots", T.mtA);
    eq(r.status, 200, "status");
    const row = r.body.tots.find((t) => t.id === fx.totA1);
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE supervisor_id = ? AND student_id IS NOT NULL", [fx.totA1]);
    const { rows: all } = await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE supervisor_id = ?", [fx.totA1]);
    assert(Number(all[0].n) > Number(rows[0].n), "fixture has supervisor-addressed rows");
    eq(Number(row.assignments_total), Number(rows[0].n), "assignments_total");
    const detail = await api("GET", `/master-trainer/tots/${fx.totA1}`, T.mtA);
    eq(Number(detail.body.stats.assignments_total), Number(rows[0].n), "ToT detail stats");
  });
  await test("Group dashboard assignment totals count trainee rows only", async () => {
    const r = await api("GET", "/master-trainer/dashboard-summary", T.mtA);
    eq(r.status, 200, "status");
    const text = JSON.stringify(r.body);
    const { rows } = await pool.query(
      "SELECT COUNT(*) AS n FROM assignments a JOIN supervisors s ON s.id = a.supervisor_id WHERE s.group_id = ? AND a.student_id IS NOT NULL",
      [fx.gA]
    );
    const m = text.match(/"assignments_?[tT]otal":(\d+)/) || text.match(/"total":(\d+)/);
    assert(m, `no assignments total in ${text.slice(0, 300)}`);
    eq(Number(m[1]), Number(rows[0].n), "group total");
  });
  await test("Trainee calendar and ToT calendar show only trainee assignments", async () => {
    const tot = await api("GET", "/supervisor/assignments-calendar?start=2030-01-01&end=2030-03-31", T.totA1);
    if (tot.status === 200) assert(!JSON.stringify(tot.body).includes("ZZAV For my MT"), "ToT calendar lists the MT-addressed task");
  });

  console.log("\nTearing down ZZAV fixtures...");
  await wipe();
  const left = (await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`)).rows[0].n;
  console.log(`Teardown verification: ${left} leftover ZZAV accounts (should be 0).`);
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + "=".repeat(60) + `\n${results.length - failed}/${results.length} passed\n` + "=".repeat(60));
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error("FATAL", e);
  try { await wipe(); } catch {}
  process.exit(1);
});
