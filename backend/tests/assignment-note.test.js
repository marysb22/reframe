// "Note to recipients" (migration 052): an optional note sent WITH an
// assignment. Stored on every recipient's row; the trainee / ToT sees it on
// the assignment and in "Notes this week" (by when it was written or last
// changed). Without migration 052 the app works as before and the field is
// not offered (checked at the end of each run either way).
// Real HTTP API + DB on isolated ZZAN fixtures, removed at the end.
//
// Run: node tests/assignment-note.test.js (dev server running)


const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { shiftDate } = require(path.join(__dirname, "..", "src", "utils", "weekPeriod"));

const BASE = "http://localhost:3000";
const P = "ZZAN";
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
  const boundary = "----zzan" + Date.now() + Math.random().toString(36).slice(2);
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
    const { rows: a } = await pool.query("SELECT id, batch_id FROM assignments WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    const aIds = a.map((r) => r.id);
    const batchIds = [...new Set(a.map((r) => r.batch_id).filter(Boolean))];
    if (aIds.length) {
      const { rows: subs } = await pool.query("SELECT filename FROM assignment_submissions WHERE assignment_id IN (?)", [aIds]);
      for (const s of subs) { try { fs.unlinkSync(path.join(cfg.uploadsDir, "submissions", s.filename)); } catch {} }
    }
    await pool.query("DELETE FROM email_outbox WHERE recipient_id IN (?)", [ids]).catch(() => {});
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_notes WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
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

async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}

async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZAN Master', 'primary', ?)", [fx.mt, fx.g]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZAN Rana', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.g]);
  for (const k of ["a", "b"]) {
    fx[k] = await cred(`${P}TR${k.toUpperCase()}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [fx[k], `ZZAN Trainee ${k.toUpperCase()}`, fx.g]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, fx[k], fx.tot, fx[k]]);
  }
  for (const k of ["mt", "tot", "a", "b"]) T[k] = tok(fx[k], k === "a" || k === "b" ? "trainee" : "supervisor");
}

const week = async (t) => (await api("GET", "/profile/weekly-notes", t)).body;
const rowsOf = async (title) => (await pool.query("SELECT id, student_id, recipient_supervisor_id, trainer_note, trainer_note_at FROM assignments WHERE title = ? ORDER BY id", [title])).rows;

async function main() {
  console.log("Setting up ZZAN fixtures...");
  await setup();
  const { rows: [col] } = await pool.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assignments' AND COLUMN_NAME = 'trainer_note_at'");
  const has052 = Number(col.n) > 0;
  console.log(`\nMigration 052 ${has052 ? "applied" : "NOT applied (checking the fallback)"}`);

  if (!has052) {
    await test("without 052: the form is told not to offer the note", async () => {
      eq((await api("GET", "/supervisor/assignment-recipients", T.tot)).body.noteSupported, false, "noteSupported");
    });
    await test("without 052: creating with a note still works (note ignored), no trainerNote field", async () => {
      eq((await api("POST", "/supervisor/assignments", T.tot, { title: "ZZAN Old site", note: "hi", recipients: { kind: "trainees", studentIds: [fx.a] } })).status, 201, "create");
      const list = (await api("GET", "/profile/assignments", T.a)).body;
      const a = (list.assignments || list).find((x) => x.title === "ZZAN Old site");
      assert(a && !("trainerNote" in a), "no field");
    });
  } else {
    const NOTE = "Focus on part 2.\nBring one real example.";
    await test("the form is told it can offer the note", async () => {
      eq((await api("GET", "/supervisor/assignment-recipients", T.tot)).body.noteSupported, true, "noteSupported");
    });
    await test("a note sent to all trainees is stored on every copy, with its time", async () => {
      eq((await api("POST", "/supervisor/assignments", T.tot, { title: "ZZAN With note", note: "  " + NOTE + "  ", recipients: { kind: "trainees", studentIds: [fx.a, fx.b] } })).status, 201, "create");
      const r = await rowsOf("ZZAN With note");
      eq(r.length, 2, "two copies");
      assert(r.every((x) => x.trainer_note === NOTE && x.trainer_note_at), "note + time on both (trimmed)");
    });
    await test("the trainee sees it on the assignment", async () => {
      const id = (await rowsOf("ZZAN With note")).find((x) => x.student_id === fx.a).id;
      const a = (await api("GET", `/profile/assignments/${id}`, T.a)).body;
      eq(a.trainerNote, NOTE, "trainerNote");
    });
    await test("...and in 'Notes this week' as an assignment note, from the trainer", async () => {
      const n = (await week(T.a)).notes.filter((x) => x.kind === "assignment");
      eq(n.length, 1, "one");
      eq(n[0].text + "|" + n[0].by + "|" + n[0].assignmentTitle, NOTE + "|ZZAN Rana|ZZAN With note", "note");
    });
    await test("an assignment without a note adds nothing; trainerNote is null", async () => {
      eq((await api("POST", "/supervisor/assignments", T.tot, { title: "ZZAN No note", recipients: { kind: "trainees", studentIds: [fx.a] } })).status, 201, "create");
      const r = await rowsOf("ZZAN No note");
      eq(r[0].trainer_note + "|" + r[0].trainer_note_at, "null|null", "row");
      eq((await api("GET", `/profile/assignments/${r[0].id}`, T.a)).body.trainerNote, null, "api");
      eq((await week(T.a)).notes.filter((x) => x.kind === "assignment").length, 1, "still one");
    });
    await test("a note longer than 2000 characters is refused", async () => {
      eq((await api("POST", "/supervisor/assignments", T.tot, { title: "ZZAN Long", note: "x".repeat(2001), recipients: { kind: "trainees", studentIds: [fx.a] } })).status, 400, "status");
      eq((await rowsOf("ZZAN Long")).length, 0, "nothing created");
    });
    await test("the Master Trainer's note reaches the ToT (assignment + Notes this week)", async () => {
      eq((await api("POST", "/supervisor/assignments", T.mt, { title: "ZZAN For ToT", note: "Use the new template.", recipients: { kind: "tots", totIds: [fx.tot] } })).status, 201, "create");
      const got = (await api("GET", "/supervisor/received-assignments", T.tot)).body.assignments.find((x) => x.title === "ZZAN For ToT");
      eq(got && got.trainerNote, "Use the new template.", "received");
      assert((await week(T.tot)).notes.some((x) => x.kind === "assignment" && x.text === "Use the new template." && x.by === "ZZAN Master"), "ToT box");
      assert(!(await week(T.a)).notes.some((x) => x.text === "Use the new template."), "not the trainee's");
    });
    await test("editing other fields keeps the note and its time", async () => {
      const r0 = await rowsOf("ZZAN With note");
      await pool.query("UPDATE assignments SET trainer_note_at = trainer_note_at - INTERVAL 1 HOUR WHERE id IN (?)", [r0.map((x) => x.id)]);
      const before = (await rowsOf("ZZAN With note"))[0].trainer_note_at;
      eq((await api("PUT", `/supervisor/assignments/${r0[0].id}`, T.tot, { title: "ZZAN With note", description: "New instructions" })).status, 200, "edit");
      const r1 = await rowsOf("ZZAN With note");
      assert(r1.every((x) => x.trainer_note === NOTE && String(x.trainer_note_at) === String(before)), "unchanged");
    });
    await test("the edit form gets the note; changing it updates every copy, the time, and tells them", async () => {
      const r0 = await rowsOf("ZZAN With note");
      const item = (await api("GET", `/supervisor/assignments/${r0[0].id}`, T.tot)).body;
      eq(item.trainerNote, NOTE, "edit form value");
      const before = r0[0].trainer_note_at;
      eq((await api("PUT", `/supervisor/assignments/${r0[0].id}`, T.tot, { title: "ZZAN With note", note: "Changed: part 3 instead." })).status, 200, "edit");
      const r1 = await rowsOf("ZZAN With note");
      assert(r1.every((x) => x.trainer_note === "Changed: part 3 instead." && String(x.trainer_note_at) > String(before)), "updated on both");
      const { rows: nt } = await pool.query("SELECT body FROM notifications WHERE recipient_id = ? AND body LIKE '%Note: updated%'", [fx.b]);
      assert(nt.length >= 1, "trainee told 'Note: updated'");
      const n = (await week(T.a)).notes.filter((x) => x.kind === "assignment" && x.assignmentTitle === "ZZAN With note");
      eq(n.length + "|" + n[0].text, "1|Changed: part 3 instead.", "box shows the new text once");
    });
    await test("clearing the note removes it everywhere (and from the box)", async () => {
      const r0 = await rowsOf("ZZAN With note");
      eq((await api("PUT", `/supervisor/assignments/${r0[0].id}`, T.tot, { title: "ZZAN With note", note: "" })).status, 200, "edit");
      const r1 = await rowsOf("ZZAN With note");
      assert(r1.every((x) => x.trainer_note === null && x.trainer_note_at === null), "cleared");
      assert(!(await week(T.a)).notes.some((x) => x.assignmentTitle === "ZZAN With note" && x.kind === "assignment"), "gone from box");
    });
    await test("the change is in the audit log (old and new note)", async () => {
      const { rows } = await pool.query("SELECT old_values, new_values FROM audit_logs WHERE actor_id = ? AND action = 'assignment edited' ORDER BY id DESC LIMIT 1", [fx.tot]);
      const j = (v) => (typeof v === "string" ? JSON.parse(v) : v);
      const o = j(rows[0].old_values), nv = j(rows[0].new_values);
      eq(o.note + "|" + nv.note, "Changed: part 3 instead.|null", "audit");
    });
  }

  await wipe();
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await test("Fixtures removed", async () => eq(Number(rows[0].n), 0, "leftovers"));
}

main()
  .catch((e) => { console.error(e); results.push({ name: "crash", ok: false }); })
  .finally(async () => {
    try { await wipe(); } catch {}
    if (typeof pool.end === "function") await pool.end().catch(() => {});
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
