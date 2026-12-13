// Dashboards' "Notes this week": GET /profile/weekly-notes gathers what was
// written TO a trainee (or a ToT) during one Friday->Thursday week -- trainer notes,
// "changes requested" on a returned assignment, feedback on a graded one --
// newest first. Older weeks stay reachable with ?week= (nothing is ever
// deleted). Real HTTP API + DB on isolated ZZWN fixtures, removed at the end.
//
// Run: node tests/weekly-notes.test.js (dev server running)


const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { shiftDate } = require(path.join(__dirname, "..", "src", "utils", "weekPeriod"));

const BASE = "http://localhost:3000";
const P = "ZZWN";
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
  const boundary = "----zzwn" + Date.now() + Math.random().toString(36).slice(2);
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
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZWN Master', 'primary', ?)", [fx.mt, fx.g]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZWN Rana', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.g]);
  for (const k of ["a", "b"]) {
    fx[k] = await cred(`${P}TR${k.toUpperCase()}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [fx[k], `ZZWN Trainee ${k.toUpperCase()}`, fx.g]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, fx[k], fx.tot, fx[k]]);
  }
  for (const k of ["mt", "tot", "a", "b"]) T[k] = tok(fx[k], k === "a" || k === "b" ? "trainee" : "supervisor");
}

const week = async (t, q = "") => (await api("GET", "/profile/weekly-notes" + q, t)).body;

async function main() {
  console.log("Setting up ZZWN fixtures...");
  await setup();
  const { rows: [clock] } = await pool.query("SELECT CURDATE() AS today");
  let cur;

  console.log("\nThe week");
  await test("an empty week: no notes, this Friday->Thursday week, no 'next'", async () => {
    cur = await week(T.a);
    eq(cur.notes.length, 0, "notes");
    eq(cur.isCurrentWeek, true, "current");
    eq(cur.nextWeek, null, "next");
    eq(new Date(cur.weekStart + "T00:00:00Z").getUTCDay(), 5, "starts on a Friday");
    assert(cur.weekStart <= clock.today && clock.today < cur.weekEnd, "today is inside it");
    eq(cur.previousWeek, shiftDate(cur.weekStart, -7), "previous");
  });

  console.log("\nWhat shows up");
  let asgId;
  const NOTE = "Great progress this week.\nKeep the session journal going.";
  await test("a trainer note written now appears, with who wrote it", async () => {
    const r = await api("POST", `/supervisor/students/${fx.a}/records`, T.tot, { recordType: "note", date: clock.today, content: NOTE });
    assert(r.status === 201 || r.status === 200, JSON.stringify(r.body));
    const n = (await week(T.a)).notes;
    eq(n.length, 1, "count");
    eq(n[0].kind + "|" + n[0].by + "|" + n[0].text, "trainer|ZZWN Rana|" + NOTE, "note");
  });
  await test("'changes requested' on an assignment appears, with the assignment's title", async () => {
    eq((await api("POST", "/supervisor/assignments", T.tot, { title: "ZZWN Case write-up", recipients: { kind: "trainees", studentIds: [fx.a] } })).status, 201, "assign");
    asgId = (await pool.query("SELECT id FROM assignments WHERE student_id = ? AND title = 'ZZWN Case write-up'", [fx.a])).rows[0].id;
    eq((await multipart("POST", `/profile/records/${asgId}/submission`, T.a, {}, [fileField("v1.pdf", "submission")])).status, 201, "submit");
    eq((await api("PUT", `/supervisor/assignments/${asgId}/return`, T.tot, { feedback: "Add two sources." })).status, 200, "return");
    const r = (await week(T.a)).notes.find((x) => x.kind === "revision");
    eq(r && r.assignmentTitle + "|" + r.text + "|" + r.assignmentId + "|" + r.by, "ZZWN Case write-up|Add two sources.|" + asgId + "|ZZWN Rana", "revision");
  });
  await test("feedback on the approved version appears too, with the score; the earlier request stays", async () => {
    eq((await multipart("POST", `/profile/records/${asgId}/submission`, T.a, {}, [fileField("v2.pdf", "submission")])).status, 201, "resubmit");
    eq((await api("PUT", `/supervisor/assignments/${asgId}/grade`, T.tot, { score: 90, feedback: "Approved, well done." })).status, 200, "grade");
    const n = (await week(T.a)).notes;
    eq(n.map((x) => x.kind).sort().join(","), "feedback,revision,trainer", "kinds");
    const f = n.find((x) => x.kind === "feedback");
    eq(f.text + "|" + f.score + "|" + f.maxScore, "Approved, well done.|90|100", "feedback");
  });
  await test("graded without any written feedback adds nothing (only real notes)", async () => {
    eq((await api("POST", "/supervisor/assignments", T.tot, { title: "ZZWN Quiet", recipients: { kind: "trainees", studentIds: [fx.a] } })).status, 201, "assign");
    const id = (await pool.query("SELECT id FROM assignments WHERE student_id = ? AND title = 'ZZWN Quiet'", [fx.a])).rows[0].id;
    eq((await multipart("POST", `/profile/records/${id}/submission`, T.a, {}, [fileField("q.pdf", "submission")])).status, 201, "submit");
    eq((await api("PUT", `/supervisor/assignments/${id}/grade`, T.tot, { score: 80 })).status, 200, "grade");
    eq((await week(T.a)).notes.length, 3, "still 3");
  });
  await test("newest first", async () => {
    await pool.query("UPDATE supervisor_notes SET created_at = CONCAT(?, ' 00:00:01') WHERE student_id = ?", [cur.weekStart, fx.a]);
    const n = (await week(T.a)).notes;
    eq(n[n.length - 1].kind, "trainer", "oldest last");
    for (let i = 1; i < n.length; i++) assert(String(n[i - 1].at) >= String(n[i].at), "order");
  });

  console.log("\nA new week renews the box -- nothing is deleted");
  await test("a note from last week is not in this week, but is in last week's", async () => {
    await pool.query("INSERT INTO supervisor_notes (student_id, supervisor_id, note_date, content, created_at) VALUES (?, ?, ?, 'ZZWN last week note', CONCAT(?, ' 10:00:00'))",
      [fx.a, fx.tot, shiftDate(cur.weekStart, -3), shiftDate(cur.weekStart, -3)]);
    assert(!(await week(T.a)).notes.some((x) => x.text === "ZZWN last week note"), "not this week");
    const prev = await week(T.a, "?week=" + cur.previousWeek);
    eq(prev.notes.map((x) => x.text).join(), "ZZWN last week note", "last week");
    eq(prev.isCurrentWeek + "|" + prev.nextWeek, "false|" + cur.weekStart, "nav");
  });
  await test("Thursday 23:59 is still that week; Friday 00:00 is the next one", async () => {
    await pool.query("INSERT INTO supervisor_notes (student_id, supervisor_id, note_date, content, created_at) VALUES (?, ?, ?, 'ZZWN thu', CONCAT(?, ' 23:59:59')), (?, ?, ?, 'ZZWN fri', CONCAT(?, ' 00:00:00'))",
      [fx.a, fx.tot, shiftDate(cur.weekStart, -1), shiftDate(cur.weekStart, -1), fx.a, fx.tot, cur.weekStart, cur.weekStart]);
    const now = (await week(T.a)).notes.map((x) => x.text);
    const prev = (await week(T.a, "?week=" + cur.previousWeek)).notes.map((x) => x.text);
    assert(now.includes("ZZWN fri") && !now.includes("ZZWN thu"), "this week: " + now);
    assert(prev.includes("ZZWN thu") && !prev.includes("ZZWN fri"), "last week: " + prev);
  });
  await test("any day snaps to its own week; a future week shows this week", async () => {
    eq((await week(T.a, "?week=" + shiftDate(cur.previousWeek, 3))).weekStart, cur.previousWeek, "mid-week");
    eq((await week(T.a, "?week=" + shiftDate(cur.weekStart, 21))).weekStart, cur.weekStart, "future");
    eq((await week(T.a, "?week=garbage")).weekStart, cur.weekStart, "garbage");
  });
  await test("nothing was deleted: every note is still in the database and in the full records list", async () => {
    eq(Number((await pool.query("SELECT COUNT(*) n FROM supervisor_notes WHERE student_id = ?", [fx.a])).rows[0].n), 4, "rows");
    eq(((await api("GET", "/profile/records?type=note", T.a)).body.records || []).length, 4, "records");
  });

  console.log("\nOnly the right person");
  await test("another trainee sees none of it", async () => {
    eq((await week(T.b)).notes.length, 0, "B this week");
    eq((await week(T.b, "?week=" + cur.previousWeek)).notes.length, 0, "B last week");
  });
  await test("signed-out is refused", async () => {
    eq((await api("GET", "/profile/weekly-notes")).status, 401, "anon");
  });

  console.log("\nThe trainer's box (ToT): notes on what the Master Trainer sent them");
  await test("a ToT with nothing received has an empty week", async () => {
    const r = await week(T.tot);
    eq(r.notes.length + "|" + r.isCurrentWeek, "0|true", "empty");
  });
  await test("Master Trainer returns the ToT's work with notes: the ToT sees them, nobody else", async () => {
    eq((await api("POST", "/supervisor/assignments", T.mt, { title: "ZZWN Test for ToT", recipients: { kind: "tots", totIds: [fx.tot] } })).status, 201, "assign");
    const id = (await pool.query("SELECT id FROM assignments WHERE recipient_supervisor_id = ? AND title = 'ZZWN Test for ToT'", [fx.tot])).rows[0].id;
    eq((await multipart("POST", `/supervisor/received-assignments/${id}/submission`, T.tot, { notes: "My first try" }, [fileField("tot.pdf", "submission")])).status, 201, "submit");
    eq((await api("PUT", `/supervisor/assignments/${id}/return`, T.mt, { feedback: "Please expand part 2." })).status, 200, "return");
    const n = (await week(T.tot)).notes;
    eq(n.length + "|" + n[0].kind + "|" + n[0].text + "|" + n[0].by + "|" + n[0].assignmentId, "1|revision|Please expand part 2.|ZZWN Master|" + id, "ToT note");
    assert(!(await week(T.a)).notes.some((x) => x.text === "Please expand part 2."), "not the trainee's");
    eq((await week(T.mt)).notes.length, 0, "not the sender's");
  });
  await test("the ToT's own feedback to trainees is not in the ToT's box (it's for notes TO you)", async () => {
    assert(!(await week(T.tot)).notes.some((x) => x.text === "Add two sources."), "own feedback excluded");
  });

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
