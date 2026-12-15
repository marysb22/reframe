// A Title and a Description for each document (Documents / Forms, migration
// 054), for the Master Trainer, the ToT and the trainee.
//
//   * Every upload route (MT/ToT "share with Group / one ToT", ToT "for one
//     trainee", trainee "share with my Group / my ToT") stores a required
//     Title and an optional Description, cleaned of control characters, with
//     length limits. A missing or bad title is refused and leaves no row and
//     no file behind.
//   * Only the uploader edits them (PATCH .../documents/:id/details); the
//     file, sharing target and approval state never change; an audit row
//     keeps the old and new values.
//   * Lists, the Master Trainer's list (with canManage) and the calendar
//     show the title; an older document (no title) keeps its file name.
//   * Without migration 054 everything works as before: uploads succeed,
//     nothing is stored, editing answers 503.
//
// The test runs the checks that match the database it finds, so run it
// before and after applying 054 (restart the server in between).
// Real HTTP API + DB on isolated ZZDD fixtures, removed at the end.
// Run: node tests/document-details.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZDD";
const docDir = path.join(cfg.uploadsDir, "documents");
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
const supTok = (id) => jwt.sign({ id, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" });
const stuTok = (id) => jwt.sign({ id, role: "trainee" }, cfg.jwtSecret, { expiresIn: "1h" });

function send(method, urlPath, token, { json, fields, file } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${token}` };
    let data = null;
    if (json !== undefined) {
      data = Buffer.from(JSON.stringify(json));
      headers["Content-Type"] = "application/json";
    } else if (fields || file) {
      const boundary = "----zzdd" + crypto.randomBytes(8).toString("hex");
      const parts = [];
      if (file) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${file.name}"\r\nContent-Type: application/pdf\r\n\r\n`));
        parts.push(Buffer.from("%PDF-1.4\n% zzdd test file\n%%EOF\n"));
        parts.push(Buffer.from("\r\n"));
      }
      for (const [k, v] of Object.entries(fields || {})) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n`));
        parts.push(Buffer.from(String(v), "utf8"));
        parts.push(Buffer.from("\r\n"));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      data = Buffer.concat(parts);
      headers["Content-Type"] = `multipart/form-data; boundary=${boundary}`;
    }
    if (data) headers["Content-Length"] = data.length;
    const req = http.request(BASE + "/api" + urlPath, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const key = () => `${P}-${crypto.randomBytes(6).toString("hex")}`;
const fileCount = () => (fs.existsSync(docDir) ? fs.readdirSync(docDir).length : 0);
const row = async (id) => (await pool.query("SELECT * FROM documents WHERE id = ?", [id])).rows[0];
const count = async (sql, params) => Number((await pool.query(sql, params)).rows[0].n);

const fx = {};
async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  const { rows: g } = await pool.query(`SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`);
  const gids = g.map((r) => r.id);
  if (ids.length) {
    const { rows: docs } = await pool.query("SELECT filename FROM documents WHERE uploaded_by IN (?)", [ids]);
    for (const d of docs) fs.rmSync(path.join(docDir, path.basename(d.filename)), { force: true });
    await pool.query("DELETE FROM documents WHERE uploaded_by IN (?)", [ids]);
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  if (gids.length) await pool.query("DELETE FROM trainer_groups WHERE id IN (?)", [gids]);
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZDD Master', 'primary', ?)", [fx.mt, fx.g]);
  for (const k of ["A", "B"]) {
    fx[k] = await cred(`${P}TOT${k}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx[k], `ZZDD ToT ${k}`, fx.mt, fx.g]);
  }
  fx.t1 = await cred(`${P}t1`, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id, current_year, lifecycle_status) VALUES (?, 'ZZDD t1', ?, 1, 'active')", [fx.t1, fx.g]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.A, fx.t1]);
  // An older document, from before titles: uploaded by ToT A to the Group.
  fx.old = (await pool.query(
    "INSERT INTO documents (student_id, group_id, uploaded_by, filename, original_name) VALUES (NULL, ?, ?, ?, 'old-form.pdf')",
    [fx.g, fx.A, `${P}-old.pdf`]
  )).insertId;
}

(async () => {
  console.log("Document Title + Description (migration 054)");
  const { rows: colRows } = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'documents' AND COLUMN_NAME IN ('title','description')"
  );
  const migrated = Number(colRows[0].n) === 2;
  console.log(migrated ? "  (database has migration 054)" : "  (database WITHOUT migration 054)");
  await setup();

  if (!migrated) {
    await test("without 054: ToT uploads for one trainee and for the Group exactly as before", async () => {
      const r1 = await send("POST", `/supervisor/students/${fx.t1}/documents`, supTok(fx.A), { file: { name: "a.pdf" }, fields: { idempotencyKey: key(), title: "Ignored", description: "x" } });
      eq(r1.status, 201, "per-trainee upload");
      eq(r1.body.title, null, "no title stored");
      const r2 = await send("POST", "/supervisor/documents", supTok(fx.A), { file: { name: "b.pdf" }, fields: { idempotencyKey: key() } });
      eq(r2.status, 201, "Group upload with no title at all");
    });
    await test("without 054: a trainee uploads as before", async () => {
      const r = await send("POST", "/profile/documents", stuTok(fx.t1), { file: { name: "c.pdf" }, fields: { shareWith: "tot", idempotencyKey: key() } });
      eq(r.status, 201, "trainee upload");
    });
    await test("without 054: editing answers 503 and changes nothing", async () => {
      const r = await send("PATCH", `/supervisor/documents/${fx.old}/details`, supTok(fx.A), { json: { title: "New" } });
      eq(r.status, 503, "supervisor PATCH");
      const r2 = await send("PATCH", `/profile/documents/${fx.old}/details`, stuTok(fx.t1), { json: { title: "New" } });
      eq(r2.status, 503, "trainee PATCH");
      eq((await row(fx.old)).original_name, "old-form.pdf", "row untouched");
    });
  } else {
    await test("an upload without a title is refused, leaving no row and no file", async () => {
      const before = fileCount();
      const rows0 = await count("SELECT COUNT(*) AS n FROM documents WHERE uploaded_by IN (?)", [[fx.mt, fx.A, fx.t1]]);
      for (const [method, url, token, fields] of [
        ["POST", "/supervisor/documents", supTok(fx.mt), { idempotencyKey: key() }],
        ["POST", "/supervisor/documents", supTok(fx.mt), { idempotencyKey: key(), title: "   \t\n  " }],
        ["POST", `/supervisor/students/${fx.t1}/documents`, supTok(fx.A), { idempotencyKey: key(), title: "" }],
        ["POST", "/profile/documents", stuTok(fx.t1), { shareWith: "tot", idempotencyKey: key() }],
      ]) {
        const r = await send(method, url, token, { file: { name: "x.pdf" }, fields });
        eq(r.status, 400, `${url} without a title`);
        eq(r.body.error, "Add a title for this document", "message");
      }
      eq(await count("SELECT COUNT(*) AS n FROM documents WHERE uploaded_by IN (?)", [[fx.mt, fx.A, fx.t1]]), rows0, "no row added");
      eq(fileCount(), before, "no file left in uploads/documents");
    });

    await test("too long a title or description is refused", async () => {
      const r1 = await send("POST", "/supervisor/documents", supTok(fx.mt), { file: { name: "x.pdf" }, fields: { idempotencyKey: key(), title: "t".repeat(201) } });
      eq(r1.status, 400, "201-character title");
      const r2 = await send("POST", "/supervisor/documents", supTok(fx.mt), { file: { name: "x.pdf" }, fields: { idempotencyKey: key(), title: "ok", description: "d".repeat(2001) } });
      eq(r2.status, 400, "2001-character description");
      // 200 characters in Arabic (multi-byte) is still fine.
      const r3 = await send("POST", "/supervisor/documents", supTok(fx.mt), { file: { name: "x.pdf" }, fields: { idempotencyKey: key(), title: "ع".repeat(200) } });
      eq(r3.status, 201, "200 Arabic characters");
      fx.arabic = r3.body.id;
    });

    await test("MT shares with the Group: title cleaned, description kept, shown in the MT list", async () => {
      const r = await send("POST", "/supervisor/documents", supTok(fx.mt), {
        file: { name: "consent.pdf" },
        fields: { idempotencyKey: key(), title: "  Consent \t  form  ", description: "  Sign and return.\r\nSecond line.  " },
      });
      eq(r.status, 201, "upload");
      eq(r.body.title, "Consent form", "title cleaned");
      eq(r.body.description, "Sign and return.\nSecond line.", "description trimmed, new line kept");
      fx.mtDoc = r.body.id;
      const db = await row(fx.mtDoc);
      eq(db.title, "Consent form", "stored title");
      eq(db.group_id, fx.g, "shared with the Group as before");
      const list = await send("GET", "/master-trainer/documents", supTok(fx.mt));
      const mine = list.body.documents.find((d) => d.id === fx.mtDoc);
      eq(mine.title, "Consent form", "list title");
      eq(mine.description, "Sign and return.\nSecond line.", "list description");
      eq(mine.canManage, true, "MT may edit its own");
      eq(list.body.documents.find((d) => d.id === fx.old).canManage, false, "not a ToT's document");
      eq(list.body.documents.find((d) => d.id === fx.old).title, null, "older document has no title");
    });

    await test("MT shares with one ToT: title stored", async () => {
      const r = await send("POST", "/supervisor/documents", supTok(fx.mt), { file: { name: "t.pdf" }, fields: { idempotencyKey: key(), title: "For ToT B", targetSupervisorId: fx.B } });
      eq(r.status, 201, "upload");
      eq((await row(r.body.id)).shared_with_supervisor_id, fx.B, "target");
      eq(r.body.title, "For ToT B", "title");
    });

    await test("ToT uploads for one trainee (title + description) and the trainee sees it", async () => {
      const r = await send("POST", `/supervisor/students/${fx.t1}/documents`, supTok(fx.A), { file: { name: "plan.pdf" }, fields: { idempotencyKey: key(), title: "Your plan", description: "Read before Monday" } });
      eq(r.status, 201, "per-trainee upload");
      fx.totDoc = r.body.id;
      eq((await row(fx.totDoc)).student_id, fx.t1, "for that trainee");
      const seen = await send("GET", "/profile/documents", stuTok(fx.t1));
      const d = seen.body.documents.find((x) => x.id === fx.totDoc);
      eq(d && d.title, "Your plan", "trainee list title");
      eq(d.description, "Read before Monday", "trainee list description");
      eq(d.canManage, false, "trainee can't edit the ToT's document");
      const tot = await send("GET", `/supervisor/students/${fx.t1}`, supTok(fx.A));
      eq(tot.body.documents.find((x) => x.id === fx.totDoc).title, "Your plan", "ToT's trainee page");
    });

    await test("trainee shares with their ToT: title stored, the ToT's notification uses it", async () => {
      const r = await send("POST", "/profile/documents", stuTok(fx.t1), { file: { name: "id-scan.pdf" }, fields: { shareWith: "tot", idempotencyKey: key(), title: "My ID copy" } });
      eq(r.status, 201, "trainee upload");
      fx.stuDoc = r.body.id;
      eq(r.body.title, "My ID copy", "title");
      eq(r.body.description, null, "empty description is null");
      let body = null;
      for (let i = 0; i < 20 && !body; i++) {
        const { rows } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND related_entity_type = 'document' AND related_entity_id = ?", [fx.A, fx.stuDoc]);
        if (rows.length) body = rows[0].body; else await new Promise((res) => setTimeout(res, 100));
      }
      eq(body, "My ID copy", "notification body");
    });

    await test("only the uploader edits the details; file, sharing and approval stay the same", async () => {
      const before = await row(fx.totDoc);
      const other = await send("PATCH", `/supervisor/documents/${fx.totDoc}/details`, supTok(fx.B), { json: { title: "Hijack" } });
      eq(other.status, 403, "another ToT");
      const mt = await send("PATCH", `/supervisor/documents/${fx.totDoc}/details`, supTok(fx.mt), { json: { title: "Hijack" } });
      eq(mt.status, 403, "the MT on a ToT's document");
      const stu = await send("PATCH", `/profile/documents/${fx.totDoc}/details`, stuTok(fx.t1), { json: { title: "Hijack" } });
      eq(stu.status, 403, "the trainee on the ToT's document");
      const stuOnSup = await send("PATCH", `/supervisor/documents/${fx.stuDoc}/details`, stuTok(fx.t1), { json: { title: "Hijack" } });
      eq(stuOnSup.status, 403, "a trainee can't use the supervisor route");
      eq((await row(fx.totDoc)).title, "Your plan", "unchanged after refusals");

      const ok = await send("PATCH", `/supervisor/documents/${fx.totDoc}/details`, supTok(fx.A), { json: { title: "Your training plan", description: "" } });
      eq(ok.status, 200, "uploader edits");
      eq(ok.body.title, "Your training plan", "new title");
      eq(ok.body.description, null, "description cleared");
      const after = await row(fx.totDoc);
      for (const c of ["filename", "original_name", "student_id", "group_id", "shared_with_supervisor_id", "approval_status", "uploaded_by"]) {
        eq(String(after[c]), String(before[c]), `${c} unchanged`);
      }
      const { rows: audit } = await pool.query("SELECT old_values, new_values FROM audit_logs WHERE actor_id = ? AND action = 'document_details_updated' AND entity_id = ?", [fx.A, fx.totDoc]);
      eq(audit.length, 1, "one audit row");
      const oldV = typeof audit[0].old_values === "string" ? JSON.parse(audit[0].old_values) : audit[0].old_values;
      const newV = typeof audit[0].new_values === "string" ? JSON.parse(audit[0].new_values) : audit[0].new_values;
      eq(oldV.title, "Your plan", "audit old title");
      eq(oldV.description, "Read before Monday", "audit old description");
      eq(newV.title, "Your training plan", "audit new title");
    });

    await test("the trainee edits their own; the MT edits its own; an older document gets its first title", async () => {
      const s = await send("PATCH", `/profile/documents/${fx.stuDoc}/details`, stuTok(fx.t1), { json: { title: "ID copy (front)", description: "Both sides" } });
      eq(s.status, 200, "trainee");
      eq((await row(fx.stuDoc)).description, "Both sides", "trainee description");
      const m = await send("PATCH", `/supervisor/documents/${fx.mtDoc}/details`, supTok(fx.mt), { json: { title: "Consent form 2027" } });
      eq(m.status, 200, "MT");
      const o = await send("PATCH", `/supervisor/documents/${fx.old}/details`, supTok(fx.A), { json: { title: "Old form" } });
      eq(o.status, 200, "ToT on its older document");
      eq((await row(fx.old)).title, "Old form", "older document titled");
    });

    await test("bad edit requests change nothing", async () => {
      for (const [url, body, status] of [
        [`/supervisor/documents/${fx.mtDoc}/details`, {}, 400],
        [`/supervisor/documents/${fx.mtDoc}/details`, { title: "   " }, 400],
        [`/supervisor/documents/${fx.mtDoc}/details`, { title: { a: 1 } }, 400],
        [`/supervisor/documents/${fx.mtDoc}/details`, { title: "ok", description: ["x"] }, 400],
        [`/supervisor/documents/${fx.mtDoc}/details`, { title: "x".repeat(201) }, 400],
        ["/supervisor/documents/abc/details", { title: "ok" }, 400],
        ["/supervisor/documents/999999999/details", { title: "ok" }, 404],
      ]) {
        const r = await send("PATCH", url, supTok(fx.mt), { json: body });
        eq(r.status, status, `${url} ${JSON.stringify(body).slice(0, 30)}`);
      }
      eq((await row(fx.mtDoc)).title, "Consent form 2027", "unchanged");
    });

    await test("a title is stored as plain text (markup is not run, only shown)", async () => {
      const t = `<img src=x onerror=alert(1)> "quoted" 'single'`;
      const r = await send("PATCH", `/supervisor/documents/${fx.mtDoc}/details`, supTok(fx.mt), { json: { title: t } });
      eq(r.status, 200, "saved");
      eq((await row(fx.mtDoc)).title, t, "exact text");
      await send("PATCH", `/supervisor/documents/${fx.mtDoc}/details`, supTok(fx.mt), { json: { title: "Consent form 2027" } });
    });

    await test("the calendar shows the title, and the file name for a document without one", async () => {
      await pool.query("UPDATE documents SET title = NULL WHERE id = ?", [fx.old]);
      const today = new Date().toISOString().slice(0, 10);
      const r = await send("GET", `/supervisor/documents-calendar?start=2020-01-01&end=${today < "2030-01-01" ? "2030-01-01" : today}`, supTok(fx.A));
      eq(r.status, 200, "calendar");
      const byId = Object.fromEntries(r.body.items.map((i) => [i.id, i.title]));
      eq(byId[fx.totDoc], "Your training plan", "titled");
      eq(byId[fx.old], "old-form.pdf", "older document");
    });
  }

  await wipe();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch(async (e) => {
  console.error(e);
  try { await wipe(); } catch {}
  process.exit(1);
});
