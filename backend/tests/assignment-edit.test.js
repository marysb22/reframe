// Assignment Edit: editing must UPDATE the same assignment (same IDs, same
// recipients, submissions kept), never create a new one -- including old
// assignments from before batches (one row per recipient, no batch_id),
// which used to split in two on their first edit.
// Real HTTP API + DB rows on isolated ZZAE fixtures, removed at the end.
//
// Run: node tests/assignment-edit.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZAE";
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
function eq(a, b, m) { if (Array.isArray(b) ? JSON.stringify(a) !== JSON.stringify(b) : a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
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
  const boundary = "----zzae" + Date.now() + Math.random().toString(36).slice(2);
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
  const gid = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g = gid;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx.mt, "ZZAE MT", gid]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx.tot, "ZZAE ToT", fx.mt, gid]);
  for (const n of [1, 2, 3]) {
    const st = await cred(`${P}TR${n}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [st, `ZZAE Trainee ${n}`, gid]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, st, fx.tot, st]);
    fx[`tr${n}`] = st;
  }
  T.tot = tok(fx.tot, "supervisor");
  T.mt = tok(fx.mt, "supervisor");
  T.tr1 = tok(fx.tr1, "trainee");
}

const countMine = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM assignments WHERE supervisor_id = ?", [fx.tot])).rows[0].n);
const countBatches = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM assignment_batches WHERE created_by = ?", [fx.tot])).rows[0].n);
const rowsOf = async (ids) => (await pool.query("SELECT * FROM assignments WHERE id IN (?) ORDER BY id", [ids])).rows;
const overview = async () => (await api("GET", "/supervisor/assignment-overview?pageSize=100", T.tot)).body.assignments;
const editForm = (fields, files) => multipart("PUT", `/supervisor/assignments/${fields.__id}`, T.tot, Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "__id")), files);

async function create(title, extra = {}) {
  const r = await multipart("POST", "/supervisor/assignments", T.tot, {
    title, titleAr: "عنوان", description: "Original instructions", descriptionAr: "تعليمات", dueDate: "2027-03-15",
    grading: "points", maxScore: "40", recipients: JSON.stringify({ kind: "trainees", studentIds: [fx.tr1, fx.tr2] }), ...extra,
  }, [fileField("brief.pdf")]);
  if (r.status !== 201) throw new Error("create failed " + r.status + " " + JSON.stringify(r.body));
  return r.body;
}

async function main() {
  console.log("Setting up ZZAE fixtures...");
  await setup();

  console.log("\nEditing an assignment updates the same one");
  let A;
  await test("edit ONLY the title: same IDs, same batch, nothing new created; everything else kept", async () => {
    A = await create("ZZAE Essay");
    const before = await rowsOf(A.createdIds);
    const [n0, b0] = [await countMine(), await countBatches()];
    const r = await editForm({ __id: A.createdIds[0], title: "ZZAE Essay (final)" });
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    eq(await countMine(), n0, "no new assignment rows");
    eq(await countBatches(), b0, "no new batch");
    const after = await rowsOf(A.createdIds);
    eq(after.length, 2, "both recipients still there");
    for (const [i, row] of after.entries()) {
      eq(row.id, before[i].id, "same id");
      eq(row.batch_id, A.batchId, "same batch");
      eq(row.title, "ZZAE Essay (final)", "title updated for every recipient");
      eq(row.description, "Original instructions", "description kept");
      eq(row.description_ar, "تعليمات", "Arabic description kept");
      eq(row.title_ar, "عنوان", "Arabic title kept");
      eq(String(row.due_date).slice(0, 10), "2027-03-15", "due date kept");
      eq(Number(row.max_score), 40, "points kept");
      eq(row.student_id, before[i].student_id, "recipient kept");
      eq(row.status, before[i].status, "status kept");
    }
    const att = (await pool.query("SELECT original_name FROM assignment_attachments WHERE batch_id = ?", [A.batchId])).rows.map((x) => x.original_name);
    eq(JSON.stringify(att), JSON.stringify(["brief.pdf"]), "document kept");
  });
  await test("edit ONLY the document (replace brief.pdf with brief-v2.pdf): same assignment, text untouched", async () => {
    const { rows: [old] } = await pool.query("SELECT id FROM assignment_attachments WHERE batch_id = ?", [A.batchId]);
    const n0 = await countMine();
    const r = await editForm({ __id: A.createdIds[1], removeAttachmentIds: JSON.stringify([old.id]) }, [fileField("brief-v2.pdf")]);
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    eq(await countMine(), n0, "no new assignment");
    const att = (await pool.query("SELECT original_name FROM assignment_attachments WHERE batch_id = ?", [A.batchId])).rows.map((x) => x.original_name);
    eq(JSON.stringify(att), JSON.stringify(["brief-v2.pdf"]), "document replaced on the same assignment");
    const rows = await rowsOf(A.createdIds);
    rows.forEach((row) => { eq(row.title, "ZZAE Essay (final)", "title untouched"); eq(row.description, "Original instructions", "description untouched"); eq(row.batch_id, A.batchId, "same batch"); });
    const item = (await api("GET", `/supervisor/assignments/${A.createdIds[0]}`, T.tot)).body;
    eq(JSON.stringify((item.attachments || []).filter((f) => f.id).map((f) => f.originalName)), JSON.stringify(["brief-v2.pdf"]), "reload shows the new document");
  });
  await test("change several fields: changed ones saved, the others intact; submission and grade kept", async () => {
    await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zzae-sub.pdf', 'zzae-sub.pdf')", [A.createdIds[0], fx.tr1]);
    const subs0 = Number((await pool.query("SELECT COUNT(*) n FROM assignment_submissions WHERE assignment_id IN (?)", [A.createdIds])).rows[0].n);
    const r = await editForm({ __id: A.createdIds[0], title: "ZZAE Essay v3", description: "New instructions", dueDate: "2027-04-01" });
    eq(r.status, 200, "status");
    const rows = await rowsOf(A.createdIds);
    rows.forEach((row) => {
      eq(row.title, "ZZAE Essay v3", "title"); eq(row.description, "New instructions", "description"); eq(String(row.due_date).slice(0, 10), "2027-04-01", "due date");
      eq(row.title_ar, "عنوان", "Arabic title intact"); eq(row.description_ar, "تعليمات", "Arabic description intact"); eq(Number(row.max_score), 40, "points intact");
    });
    eq(Number((await pool.query("SELECT COUNT(*) n FROM assignment_submissions WHERE assignment_id IN (?)", [A.createdIds])).rows[0].n), subs0, "submission kept");
  });
  await test("after a reload (fresh GET + list): the changes are there, and it is ONE assignment in the list", async () => {
    const item = (await api("GET", `/supervisor/assignments/${A.createdIds[1]}`, T.tot)).body;
    eq(item.title, "ZZAE Essay v3", "title"); eq(item.description, "New instructions", "description");
    const list = (await overview()).filter((x) => /ZZAE Essay/.test(x.title));
    eq(list.length, 1, "one entry in the list: " + JSON.stringify(list.map((x) => x.title)));
  });
  await test("empty fields are not sent as blanks: a PUT with only a title keeps description / dates / points", async () => {
    const r = await api("PUT", `/supervisor/assignments/${A.createdIds[0]}`, T.tot, { title: "ZZAE Essay v4" });
    eq(r.status, 200, "status");
    const [row] = await rowsOf([A.createdIds[0]]);
    eq(row.description, "New instructions", "description kept"); eq(String(row.due_date).slice(0, 10), "2027-04-01", "due kept"); eq(Number(row.max_score), 40, "points kept");
  });

  console.log("\nOld assignments (from before batches) -- the reported bug");
  let L;
  await test("an old assignment sent to 3 trainees shows as ONE in the list", async () => {
    const created = "2026-05-02 10:15:00";
    L = [];
    for (const st of [fx.tr1, fx.tr2, fx.tr3]) {
      L.push((await pool.query(
        "INSERT INTO assignments (student_id, supervisor_id, title, description, due_date, status, created_at) VALUES (?, ?, 'ZZAE Old Report', 'Old text', '2026-06-01', 'pending', ?)",
        [st, fx.tot, created]
      )).insertId);
    }
    await pool.query("INSERT INTO assignment_submissions (assignment_id, student_id, filename, original_name) VALUES (?, ?, 'zzae-old.pdf', 'zzae-old.pdf')", [L[2], fx.tr3]);
    const list = (await overview()).filter((x) => /ZZAE Old Report/.test(x.title));
    eq(list.length, 1, "one entry");
  });
  await test("editing it: ALL 3 rows updated in place (same IDs), still ONE entry, nothing new created, submission kept", async () => {
    const n0 = await countMine();
    const r = await editForm({ __id: L[0], title: "ZZAE Old Report (edited)" });
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    eq(await countMine(), n0, "no new assignment rows");
    const rows = await rowsOf(L);
    eq(rows.length, 3, "same 3 rows");
    const batch = rows[0].batch_id;
    assert(batch, "they now share a batch");
    rows.forEach((row, i) => {
      eq(row.id, L[i], "same id");
      eq(row.batch_id, batch, "same batch for every recipient");
      eq(row.title, "ZZAE Old Report (edited)", "title updated for every recipient");
      eq(row.description, "Old text", "description kept");
      eq(String(row.due_date).slice(0, 10), "2026-06-01", "due kept");
    });
    const list = (await overview()).filter((x) => /ZZAE Old Report/.test(x.title));
    eq(list.length, 1, "still ONE entry: " + JSON.stringify(list.map((x) => x.title)));
    eq(list[0].counts.assigned, 3, "with its 3 recipients");
    eq(Number((await pool.query("SELECT COUNT(*) n FROM assignment_submissions WHERE assignment_id = ?", [L[2]])).rows[0].n), 1, "submission kept");
  });
  await test("an UNRELATED old assignment (other title) is not pulled in", async () => {
    const other = (await pool.query(
      "INSERT INTO assignments (student_id, supervisor_id, title, description, due_date, status, created_at) VALUES (?, ?, 'ZZAE Other', 'x', '2026-06-01', 'pending', '2026-05-02 10:15:00')",
      [fx.tr1, fx.tot]
    )).insertId;
    const r = await editForm({ __id: other, title: "ZZAE Other edited" });
    eq(r.status, 200, "status");
    const [o] = await rowsOf([other]);
    const rows = await rowsOf(L);
    assert(o.batch_id && o.batch_id !== rows[0].batch_id, "its own batch");
    rows.forEach((row) => eq(row.title, "ZZAE Old Report (edited)", "the other group untouched"));
  });
  await test("an old assignment sent TWICE to one trainee (double click) can still be edited -- was 'Duplicate entry ... uniq_assignments_batch_student'", async () => {
    const created = "2026-05-03 09:30:00";
    const ins = (st) => pool.query(
      "INSERT INTO assignments (student_id, supervisor_id, title, description, due_date, status, created_at) VALUES (?, ?, 'ZZAE Dup', 'Dup text', '2026-06-05', 'pending', ?)",
      [st, fx.tot, created]
    ).then((r) => r.insertId);
    const a1 = await ins(fx.tr1), a1dup = await ins(fx.tr1), a2 = await ins(fx.tr2);
    const n0 = await countMine();
    const r = await editForm({ __id: a2, title: "ZZAE Dup (edited)" });
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    eq(await countMine(), n0, "no rows created or deleted");
    const [x1, xdup, x2] = await rowsOf([a1, a1dup, a2]);
    assert(x2.batch_id && x1.batch_id === x2.batch_id, "each trainee once in the edited assignment");
    eq([x1.title, x2.title], ["ZZAE Dup (edited)", "ZZAE Dup (edited)"], "both trainees get the new title");
    eq([xdup.batch_id, xdup.title, xdup.description], [null, "ZZAE Dup", "Dup text"], "the extra duplicate copy is kept exactly as it was");
  });
  await test("editing the duplicate copy itself works too (it becomes that trainee's row)", async () => {
    const created = "2026-05-04 11:00:00";
    const ins = (st) => pool.query(
      "INSERT INTO assignments (student_id, supervisor_id, title, description, due_date, status, created_at) VALUES (?, ?, 'ZZAE Dup2', 'x', '2026-06-06', 'pending', ?)",
      [st, fx.tot, created]
    ).then((r) => r.insertId);
    const b1 = await ins(fx.tr1), b1dup = await ins(fx.tr1);
    const r = await editForm({ __id: b1dup, title: "ZZAE Dup2 (edited)" });
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    const [y1, ydup] = await rowsOf([b1, b1dup]);
    eq([ydup.title, y1.batch_id, y1.title], ["ZZAE Dup2 (edited)", null, "ZZAE Dup2"], "the edited copy changes, the other copy is kept");
  });
  await test("the trainee sees the edited title on their own assignment", async () => {
    const r = await api("GET", "/profile/assignments", T.tr1);
    const mine = (r.body.assignments || r.body || []).find((x) => x.id === L[0]);
    assert(mine, "trainee still has the same assignment id");
    eq(mine.title, "ZZAE Old Report (edited)", "title");
  });

  console.log("\nRecipients are told what changed (in the app and by email)");
  await test("an edit notifies every recipient once, in the app and by email, listing exactly what changed", async () => {
    const c = await create("ZZAE Notify me");
    const ids = c.createdIds;
    const tr3Emails = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM email_outbox WHERE recipient_id = ? AND event_key LIKE 'asg-upd:%'", [fx.tr3])).rows[0].n);
    const tr3Before = await tr3Emails();
    const r = await editForm({ __id: ids[0], title: "ZZAE Notify me (v2)", dueDate: "2027-04-01" }, [fileField("extra sheet.pdf")]);
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    for (const [st, aid] of [[fx.tr1, ids[0]], [fx.tr2, ids[1]]]) {
      const { rows: n } = await pool.query("SELECT title, body FROM notifications WHERE recipient_id = ? AND related_entity_id = ? AND title LIKE 'Assignment updated:%'", [st, aid]);
      eq(n.length, 1, "one in-app notification for trainee " + st);
      eq(n[0].title, "Assignment updated: ZZAE Notify me (v2)", "title");
      eq(n[0].body, "Title: “ZZAE Notify me” → “ZZAE Notify me (v2)” · Deadline: March 15, 2027 → April 1, 2027 · File added: extra sheet.pdf", "what changed");
      const { rows: e } = await pool.query("SELECT template, payload, event_key FROM email_outbox WHERE recipient_id = ? AND event_key LIKE ?", [st, `asg-upd:${aid}:%`]);
      eq(e.length, 1, "one email queued for trainee " + st);
      eq(e[0].template, "assignmentUpdated", "email template");
      const data = JSON.parse(e[0].payload);
      eq([data.assignmentTitle, data.previousTitle, data.dueDate, data.trainerName], ["ZZAE Notify me (v2)", "ZZAE Notify me", "2027-04-01", "ZZAE ToT"], "email details");
      eq(data.changes.length, 3, "email lists the 3 changes");
    }
    eq(await tr3Emails(), tr3Before, "trainee 3 (not a recipient of this one) gets nothing");
    fx.notifyIds = ids;
  });
  await test("removing a file and changing the instructions / grading is described too", async () => {
    const g = (await api("GET", `/supervisor/assignments/${fx.notifyIds[0]}`, T.tot)).body;
    const brief = (g.attachments || []).find((f) => /brief\.pdf/.test(f.originalName || f.original_name || ""));
    assert(brief, "brief.pdf attached");
    const r = await editForm({ __id: fx.notifyIds[0], description: "New instructions", grading: "points", maxScore: "50", removeAttachmentIds: JSON.stringify([brief.id]) });
    eq(r.status, 200, "status " + JSON.stringify(r.body));
    const { rows: n } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND related_entity_id = ? AND title LIKE 'Assignment updated:%' ORDER BY id DESC LIMIT 1", [fx.tr1, fx.notifyIds[0]]);
    eq(n[0].body, "Instructions updated · Grading: now graded out of 50 points · File removed: brief.pdf", "what changed");
    eq(Number((await pool.query("SELECT COUNT(*) AS n FROM email_outbox WHERE recipient_id = ? AND event_key LIKE ?", [fx.tr1, `asg-upd:${fx.notifyIds[0]}:%`])).rows[0].n), 2, "a second, separate email for the second edit");
  });
  await test("saving without changing anything sends nothing", async () => {
    const before = Number((await pool.query("SELECT COUNT(*) AS n FROM email_outbox WHERE recipient_id = ? AND event_key LIKE 'asg-upd:%'", [fx.tr1])).rows[0].n);
    const nBefore = Number((await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND title LIKE 'Assignment updated:%'", [fx.tr1])).rows[0].n);
    const r = await editForm({ __id: fx.notifyIds[0], title: "ZZAE Notify me (v2)" });
    eq(r.status, 200, "status");
    eq(Number((await pool.query("SELECT COUNT(*) AS n FROM email_outbox WHERE recipient_id = ? AND event_key LIKE 'asg-upd:%'", [fx.tr1])).rows[0].n), before, "no email");
    eq(Number((await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND title LIKE 'Assignment updated:%'", [fx.tr1])).rows[0].n), nBefore, "no notification");
  });

  console.log("\nCreate stays separate");
  await test("New assignment still creates a new one (and only one)", async () => {
    const n0 = await countMine();
    const B = await create("ZZAE Brand new");
    eq(B.createdIds.length, 2, "two recipients");
    eq(await countMine(), n0 + 2, "two new rows");
    const list = (await overview()).filter((x) => /ZZAE Brand new/.test(x.title));
    eq(list.length, 1, "one new entry");
  });
  await test("someone else's assignment can't be edited (404), nothing changes", async () => {
    const other = await cred(`${P}OUT`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZAE Outsider', 'primary', NULL)", [other]);
    const r = await multipart("PUT", `/supervisor/assignments/${A.createdIds[0]}`, tok(other, "supervisor"), { title: "hacked" });
    eq(r.status, 404, "status");
    eq((await rowsOf([A.createdIds[0]]))[0].title, "ZZAE Essay v4", "unchanged");
  });

  await wipe();
  const { rows: left } = await pool.query("SELECT COUNT(*) n FROM user_credentials WHERE member_code LIKE 'ZZAE%'");
  console.log(`\nleftover fixtures: ${left[0].n}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);

  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await wipe(); } catch {} process.exit(1); });
