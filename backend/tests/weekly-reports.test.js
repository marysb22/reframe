// Trainer (ToT) Monthly Reports end to end (migration 046, routes/weeklyReports.js):
// draft -> files -> submit -> Master Trainer notified -> review -> changes
// requested -> correct -> resubmit -> reviewed, with the database checked at
// each step, plus permissions, files, idempotency, conflicts, frozen history
// and rollback.
//
// Group G: Master Trainers MG1, MG2 (co-MT), MG3 (suspended); ToTs T1, T2
//          (never submits -> missing), T3 (suspended -> not expected);
//          trainees g1, g2.
// Group H: Master Trainer MH, ToT U1, trainee h1.
// The report period W is the current month (always reportable).
// T1's activities in W: a single session for g1 (completed, g1 present) and a
// Group session day for g1 g2 led by MG1 with T1 as co-trainer (completed,
// g1 present, g2 absent) -> 2 activities, attendance 2 of 3 recorded = 66.7%.
// A session T1 logged for h1 (Group H's trainee) is not in Group G's report.
//
// Run: node tests/weekly-reports.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = `http://localhost:${process.env.PORT || 3000}`;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${err.message}`);
  }
}
function assertEqual(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg || "not equal"}: expected ${e}, got ${a}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function raw(method, urlPath, token, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + urlPath, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json, buf, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
const api = (method, p, token, body) => {
  const payload = body ? JSON.stringify(body) : null;
  return raw(method, "/api" + p, token, payload, payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {});
};
function upload(p, token, files) {
  const boundary = "----zzwr" + Math.random().toString(16).slice(2);
  const parts = [];
  for (const f of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`, "utf8"));
    parts.push(f.data, Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  return raw("POST", "/api" + p, token, body, { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
// A real 1x1 PNG and a minimal PDF.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");

const P = "ZZWR";
const CODES = `SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`;
const fs = require("fs");
async function cleanup() {
  await pool.query("ALTER TABLE notifications DROP CHECK zzwr_fail_notification").catch(() => {});
  const { rows: files } = await pool.query(`SELECT f.filename FROM tot_weekly_report_files f JOIN tot_weekly_reports r ON r.id = f.report_id WHERE r.author_id IN (${CODES})`);
  for (const f of files) fs.unlink(path.join(cfg.uploadsDir, "weekly-reports", f.filename), () => {});
  const R = `SELECT id FROM tot_weekly_reports WHERE author_id IN (${CODES})`;
  await pool.query(`DELETE FROM tot_weekly_report_events WHERE report_id IN (${R})`);
  await pool.query(`DELETE FROM tot_weekly_report_versions WHERE report_id IN (${R})`);
  await pool.query(`DELETE FROM tot_weekly_report_files WHERE report_id IN (${R})`);
  await pool.query(`DELETE FROM tot_weekly_reports WHERE author_id IN (${CODES})`);
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM attendance WHERE student_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_contributions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE student_id IN (${CODES}) OR supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM settings WHERE user_id IN (${CODES})`).catch(() => {});
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM user_credentials WHERE member_code LIKE '${P}%'`);
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}
async function cred(code, role, status = "active") {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, ?)", [P + code, role, status])).insertId;
}
async function sup(code, type, groupId, primaryId = null, status = "active") {
  const id = await cred(code, "supervisor", status);
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, ?, ?, ?)", [id, `${P} ${code}`, type, primaryId, groupId]);
  return id;
}
async function trainee(code, groupId, sups) {
  const id = await cred(code, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `${P} ${code}`, groupId]);
  for (const s of sups) await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [s, id]);
  return id;
}

const fx = {};
async function main() {
  await cleanup();
  const { rows: t } = await pool.query("SELECT CURDATE() AS today, WEEKDAY(CURDATE()) AS wd");
  const today = String(t[0].today).slice(0, 10);
  const shift = (s, n) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  // Reports are monthly: W is the current month's first day; the fixtures'
  // activities happen today (D), inside it.
  const W = `${today.slice(0, 7)}-01`;
  const D = today;
  const month = (s, n) => { const [y, m] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10); };
  const { rows: cfgRows } = await pool.query("SELECT reports_start_week FROM weekly_report_config WHERE id = 1");
  const START = `${String(cfgRows[0].reports_start_week).slice(0, 7)}-01`;

  fx.G = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group G')`)).insertId;
  fx.H = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group H')`)).insertId;
  fx.mg1 = await sup("MG1", "primary", fx.G);
  fx.mg2 = await sup("MG2", "primary", fx.G);
  fx.mg3 = await sup("MG3", "primary", fx.G, null, "suspended");
  fx.mh = await sup("MH", "primary", fx.H);
  fx.t1 = await sup("T1", "in_training", fx.G, fx.mg1);
  fx.t2 = await sup("T2", "in_training", fx.G, fx.mg1);
  fx.t3 = await sup("T3", "in_training", fx.G, fx.mg1, "suspended");
  fx.u1 = await sup("U1", "in_training", fx.H, fx.mh);
  fx.g1 = await trainee("G1", fx.G, [fx.mg1, fx.t1]);
  fx.g2 = await trainee("G2", fx.G, [fx.mg1, fx.t1]);
  fx.h1 = await trainee("H1", fx.H, [fx.mh, fx.u1, fx.t1]);
  fx.admin = await cred("ADM", "admin");
  // T1's week
  fx.s1 = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status) VALUES (?, ?, 'training', 'One-to-one', ?, 60, 'completed')", [fx.g1, fx.t1, D])).insertId;
  await pool.query("INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, 'present', ?)", [fx.g1, fx.t1, fx.s1, D, fx.t1]);
  const occ = (await pool.query("INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes) VALUES (?, 'training', 'Group workshop', ?, 90)", [fx.mg1, D])).insertId;
  for (const [s, st] of [[fx.g1, "present"], [fx.g2, "absent"]]) {
    const sid = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status, occasion_id) VALUES (?, ?, 'training', 'Group workshop', ?, 90, 'completed', ?)", [s, fx.mg1, D, occ])).insertId;
    await pool.query("INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, ?, ?)", [s, fx.mg1, sid, D, st, fx.mg1]);
  }
  await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes, sort_order) VALUES (?, ?, 90, 0), (?, ?, 90, 1)", [occ, fx.mg1, occ, fx.t1]);
  await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status) VALUES (?, ?, 'training', 'Other group', ?, 60, 'completed')", [fx.h1, fx.t1, D]);

  const T1 = tokenFor(fx.t1, "supervisor"), T2 = tokenFor(fx.t2, "supervisor"), U1 = tokenFor(fx.u1, "supervisor");
  const MG1 = tokenFor(fx.mg1, "supervisor"), MG2 = tokenFor(fx.mg2, "supervisor"), MH = tokenFor(fx.mh, "supervisor");
  const ADMIN = tokenFor(fx.admin, "admin"), TR = tokenFor(fx.g1, "trainee");
  const notes = async (id) => (await pool.query("SELECT title, body, related_entity_type, related_entity_id FROM notifications WHERE recipient_id = ? ORDER BY id", [id])).rows;
  const dbReport = async (id) => (await pool.query("SELECT status, version, revision, summary, submitted_at FROM tot_weekly_reports WHERE id = ?", [id])).rows[0];

  console.log("Month validation");
  await test("A month must be given by its 1st, started, and not before the first reporting month", async () => {
    assertEqual((await api("GET", `/weekly-reports/mine/week/${shift(W, 1)}`, T1)).status, 400, "not the 1st");
    assertEqual((await api("GET", `/weekly-reports/mine/week/${month(W, 1)}`, T1)).status, 400, "future month");
    assertEqual((await api("GET", `/weekly-reports/mine/week/${month(START, -1)}`, T1)).status, 400, "before the first month");
    assertEqual((await api("GET", "/weekly-reports/mine/week/abc", T1)).status, 400, "garbage");
  });

  console.log("\nDraft");
  await test("No report yet: automatic figures from the records -- 2 activities (own + co-trained), attendance 2 of 3 = 66.7%", async () => {
    const r = await api("GET", `/weekly-reports/mine/week/${W}`, T1);
    assertEqual(r.status, 200, JSON.stringify(r.body));
    assertEqual([r.body.report, r.body.editable], [null, true], "no report, editable");
    const a = r.body.automatic;
    assertEqual([a.activities.total, a.activities.completed], [2, 2], "activities");
    assertEqual([a.attendance.recorded, a.attendance.attended, a.attendance.ratePct], [3, 2, 66.7], "attendance");
    assert(!a.activities.items.some((i) => i.title === "Other group"), "Group H's trainee is not in Group G's report");
  });
  await test("Saving a draft creates exactly one report (author, Group, week from the account -- not the request)", async () => {
    const r = await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { summary: "Short", challenges: "Room booking", authorId: fx.u1, groupId: fx.H });
    assertEqual(r.status, 200, JSON.stringify(r.body));
    fx.rid = r.body.report.id;
    const { rows } = await pool.query("SELECT author_id, group_id, week_start, status, revision FROM tot_weekly_reports WHERE author_id = ?", [fx.t1]);
    assertEqual(rows.map((x) => [Number(x.author_id), Number(x.group_id), String(x.week_start).slice(0, 10), x.status, Number(x.revision)]), [[fx.t1, fx.G, W, "draft", 1]], "one draft");
  });
  await test("Editing with the current revision saves; a stale revision is refused (409), nothing overwritten", async () => {
    const ok = await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { summary: "Delivered two sessions; one group workshop with the co-MT.", revision: 1 });
    assertEqual([ok.status, ok.body.report.revision], [200, 2], "saved");
    const stale = await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { summary: "Overwrite", revision: 1 });
    assertEqual(stale.status, 409, "stale");
    assertEqual((await dbReport(fx.rid)).summary, "Delivered two sessions; one group workshop with the co-MT.", "unchanged");
  });
  await test("Invalid content: a field that isn't text, or too long -> 400", async () => {
    assertEqual((await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { summary: { x: 1 }, revision: 2 })).status, 400, "object");
    assertEqual((await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { outcomes: "x".repeat(10001), revision: 2 })).status, 400, "too long");
  });
  await test("Reopening the draft returns what was saved", async () => {
    const r = await api("GET", `/weekly-reports/mine/week/${W}`, T1);
    assertEqual([r.body.report.content.challenges, r.body.report.status], ["Room booking", "draft"], "draft");
  });

  console.log("\nFiles");
  await test("Two photos and a PDF upload; names are random, types come from the content", async () => {
    const p = await upload(`/weekly-reports/mine/${fx.rid}/files?kind=photo`, T1, [{ name: "workshop.png", type: "image/png", data: PNG }, { name: "../../ورشة.png", type: "image/png", data: PNG }]);
    assertEqual(p.status, 201, JSON.stringify(p.body));
    const d = await upload(`/weekly-reports/mine/${fx.rid}/files?kind=document`, T1, [{ name: "attendance sheet.pdf", type: "application/pdf", data: PDF }]);
    assertEqual(d.status, 201, JSON.stringify(d.body));
    const rep = d.body.report;
    assertEqual([rep.photos.length, rep.documents.length], [2, 1], "counts");
    assert(rep.photos.every((f) => /^\d+-[a-f0-9]{24}\.png$/.test(f.filename)), "random .png names");
    assertEqual(rep.photos[1].originalName, "ورشة.png", "path stripped from the original name, Arabic intact");
    fx.photo1 = rep.photos[0];
    fx.photo2 = rep.photos[1];
    fx.doc = rep.documents[0];
  });
  await test("Rejected: HTML disguised as a PNG, a script as a PDF, an unknown kind, an 11 MB photo, a 21st photo", async () => {
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    assertEqual((await upload(`/weekly-reports/mine/${fx.rid}/files?kind=photo`, T1, [{ name: "x.png", type: "image/png", data: html }])).status, 400, "html as png");
    assertEqual((await upload(`/weekly-reports/mine/${fx.rid}/files?kind=document`, T1, [{ name: "x.pdf", type: "application/pdf", data: Buffer.from("#!/bin/sh\nrm -rf /") }])).status, 400, "script as pdf");
    assertEqual((await upload(`/weekly-reports/mine/${fx.rid}/files?kind=video`, T1, [{ name: "x.png", type: "image/png", data: PNG }])).status, 400, "kind");
    const big = Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]);
    assertEqual((await upload(`/weekly-reports/mine/${fx.rid}/files?kind=photo`, T1, [{ name: "big.png", type: "image/png", data: big }])).status, 400, "size");
    const many = Array.from({ length: 19 }, (_, i) => ({ name: `p${i}.png`, type: "image/png", data: PNG }));
    assertEqual((await upload(`/weekly-reports/mine/${fx.rid}/files?kind=photo`, T1, many)).status, 400, "2 + 19 > 20");
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM tot_weekly_report_files WHERE report_id = ?", [fx.rid]);
    assertEqual(Number(rows[0].n), 3, "nothing extra stored");
    const onDisk = fs.readdirSync(path.join(cfg.uploadsDir, "weekly-reports")).filter((n) => n.endsWith(".upload"));
    assertEqual(onDisk.length, 0, "no leftover temporary files");
  });
  await test("Caption (stored as plain text) and reorder", async () => {
    const c = await api("PATCH", `/weekly-reports/mine/${fx.rid}/files/${fx.photo2.id}`, T1, { caption: `<img src=x onerror=alert(1)> Practice — تدريب` });
    assertEqual(c.status, 200, JSON.stringify(c.body));
    const o = await api("POST", `/weekly-reports/mine/${fx.rid}/files/reorder`, T1, { kind: "photo", ids: [fx.photo2.id, fx.photo1.id] });
    assertEqual(o.body.report.photos.map((f) => f.id), [fx.photo2.id, fx.photo1.id], "order");
    assertEqual((await api("POST", `/weekly-reports/mine/${fx.rid}/files/reorder`, T1, { kind: "photo", ids: [fx.photo2.id] })).status, 400, "partial list refused");
  });
  await test("Draft files: only the author (and Admin) can open them -- not the Master Trainer yet, not other users", async () => {
    const f = `/uploads/weekly-reports/${fx.photo1.filename}`;
    assertEqual((await raw("GET", f, T1)).status, 200, "author");
    assertEqual((await raw("GET", f, MG1)).status, 403, "MT before submission");
    for (const [who, tok] of [["T2", T2], ["U1", U1], ["MH", MH], ["trainee", TR]]) assertEqual((await raw("GET", f, tok)).status, 403, who);
    assertEqual((await raw("GET", f, null)).status, 401, "no token");
    assertEqual((await raw("GET", f, ADMIN)).status, 200, "admin");
    const r = await raw("GET", f, T1);
    assertEqual([r.headers["x-content-type-options"], r.headers["content-type"]], ["nosniff", "image/png"], "served as an image, no sniffing");
  });

  console.log("\nPrivacy of drafts and other people's reports");
  await test("Master Trainer: the draft isn't listed, can't be opened (404) and the ToT counts as 'missing'", async () => {
    assertEqual((await api("GET", `/weekly-reports/review/reports/${fx.rid}`, MG1)).status, 404, "draft hidden");
    const list = await api("GET", "/weekly-reports/review/reports", MG1);
    assertEqual(list.body.total, 0, "archive excludes drafts");
    const o = (await api("GET", `/weekly-reports/review/overview?week=${W}`, MG1)).body;
    assertEqual(o.counts, { expected: 2, submitted: 0, awaitingReview: 0, changesRequested: 0, reviewed: 0, missing: 2 }, "T1 and T2 expected; T3 (suspended) not");
  });
  await test("Another ToT, another Group's ToT, a trainee: refused", async () => {
    assertEqual((await api("GET", `/weekly-reports/mine/${fx.rid}`, T2)).status, 404, "T2");
    assertEqual((await api("PUT", `/weekly-reports/mine/week/${W}`, U1, { summary: "x" })).status, 200, "U1 writes their own report, not T1's");
    assertEqual(Number((await pool.query("SELECT COUNT(*) AS n FROM tot_weekly_reports WHERE author_id = ?", [fx.u1])).rows[0].n), 1, "U1's own");
    assertEqual((await api("POST", `/weekly-reports/mine/${fx.rid}/submit`, U1, { revision: 2 })).status, 404, "U1 can't submit T1's");
    assertEqual((await api("GET", `/weekly-reports/mine/week/${W}`, TR)).status, 403, "trainee");
    assertEqual((await api("GET", "/weekly-reports/mine", MG1)).status, 403, "MT has no reports of their own");
    assertEqual((await api("GET", "/weekly-reports/review/overview", T1)).status, 403, "ToT can't review");
    assertEqual((await api("GET", "/weekly-reports/mine", ADMIN)).status, 403, "admin");
  });

  console.log("\nSubmission");
  await test("A summary under 10 characters is refused; nothing changes", async () => {
    await api("PUT", `/weekly-reports/mine/week/${W}`, T2, { summary: "Too short" });
    const t2r = (await pool.query("SELECT id, revision FROM tot_weekly_reports WHERE author_id = ?", [fx.t2])).rows[0];
    const r = await api("POST", `/weekly-reports/mine/${t2r.id}/submit`, T2, { revision: Number(t2r.revision) });
    assertEqual(r.status, 400, "refused");
    assertEqual((await dbReport(t2r.id)).status, "draft", "still a draft");
  });
  await test("If notifying fails, nothing is saved (transaction rolled back) and the ToT gets an error", async () => {
    // A temporary constraint that refuses only the notification to MG2 (the second MT notified).
    await pool.query(`ALTER TABLE notifications ADD CONSTRAINT zzwr_fail_notification CHECK (recipient_id <> ${fx.mg2})`);
    const before = await dbReport(fx.rid);
    const r = await api("POST", `/weekly-reports/mine/${fx.rid}/submit`, T1, { revision: Number(before.revision) });
    await pool.query("ALTER TABLE notifications DROP CHECK zzwr_fail_notification");
    assertEqual(r.status, 500, "error");
    assert(!/zz forced|sql|stack/i.test(JSON.stringify(r.body)), "no database detail in the message");
    assertEqual(await dbReport(fx.rid), before, "report unchanged");
    assertEqual(Number((await pool.query("SELECT COUNT(*) AS n FROM tot_weekly_report_versions WHERE report_id = ?", [fx.rid])).rows[0].n), 0, "no version");
    assertEqual((await notes(fx.mg1)).length, 0, "MG1 was not notified either");
  });
  await test("Submit: version 1 frozen, status submitted, each active MT notified once (MG1, MG2; not suspended MG3)", async () => {
    const rev = Number((await dbReport(fx.rid)).revision);
    const r = await api("POST", `/weekly-reports/mine/${fx.rid}/submit`, T1, { revision: rev });
    assertEqual([r.status, r.body.notified, r.body.report.status, r.body.report.version], [200, 2, "submitted", 1], JSON.stringify(r.body));
    fx.submitRev = rev;
    for (const mt of [fx.mg1, fx.mg2]) {
      const n = await notes(mt);
      assertEqual(n.length, 1, `MT ${mt} notified once`);
      assertEqual([n[0].title, n[0].related_entity_type, Number(n[0].related_entity_id)], ["New Monthly Report Submitted", "weekly_report", fx.rid], "notification");
      assert(n[0].body.startsWith(`${P} T1 submitted the monthly report for ${P} Group G — `), n[0].body);
    }
    assertEqual((await notes(fx.mg3)).length, 0, "suspended MT not notified");
  });
  await test("The same submit sent again (double click / retry): no second version, no second notification", async () => {
    const r = await api("POST", `/weekly-reports/mine/${fx.rid}/submit`, T1, { revision: fx.submitRev });
    assertEqual([r.status, r.body.alreadySubmitted], [200, true], "idempotent");
    assertEqual(Number((await pool.query("SELECT COUNT(*) AS n FROM tot_weekly_report_versions WHERE report_id = ?", [fx.rid])).rows[0].n), 1, "one version");
    assertEqual((await notes(fx.mg1)).length, 1, "still one notification");
  });
  await test("Ten parallel submits of T2's (now valid) draft: exactly one version and one notification per MT", async () => {
    const t2r = (await pool.query("SELECT id, revision FROM tot_weekly_reports WHERE author_id = ?", [fx.t2])).rows[0];
    const ok = await api("PUT", `/weekly-reports/mine/week/${W}`, T2, { summary: "A full week of supervision sessions.", revision: Number(t2r.revision) });
    const rev = ok.body.report.revision;
    const rs = await Promise.all(Array.from({ length: 10 }, () => api("POST", `/weekly-reports/mine/${t2r.id}/submit`, T2, { revision: rev })));
    assert(rs.every((x) => x.status === 200), rs.map((x) => x.status).join(","));
    assertEqual(rs.filter((x) => x.body.alreadySubmitted === false).length, 1, "one real submission");
    assertEqual(Number((await pool.query("SELECT COUNT(*) AS n FROM tot_weekly_report_versions WHERE report_id = ?", [t2r.id])).rows[0].n), 1, "one version");
    assertEqual((await notes(fx.mg1)).filter((n) => Number(n.related_entity_id) === Number(t2r.id)).length, 1, "one notification");
    fx.t2rid = Number(t2r.id);
  });
  await test("A submitted report can't be edited or have files changed", async () => {
    assertEqual((await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { summary: "Changed after submit", revision: fx.submitRev + 1 })).status, 409, "edit");
    assertEqual((await upload(`/weekly-reports/mine/${fx.rid}/files?kind=photo`, T1, [{ name: "late.png", type: "image/png", data: PNG }])).status, 409, "upload");
    assertEqual((await api("DELETE", `/weekly-reports/mine/${fx.rid}/files/${fx.photo1.id}`, T1)).status, 409, "delete");
  });

  console.log("\nMaster Trainer review");
  await test("Overview: expected 2, submitted 2, awaiting 2, missing 0; files now open for the MT", async () => {
    const o = (await api("GET", `/weekly-reports/review/overview?week=${W}`, MG2)).body;
    assertEqual(o.counts, { expected: 2, submitted: 2, awaitingReview: 2, changesRequested: 0, reviewed: 0, missing: 0 }, "counts");
    assertEqual((await raw("GET", `/uploads/weekly-reports/${fx.photo1.filename}`, MG1)).status, 200, "MT opens a submitted photo");
    assertEqual((await raw("GET", `/uploads/weekly-reports/${fx.photo1.filename}`, MH)).status, 403, "other Group's MT");
  });
  await test("Another Group's MT can't see or review it (404), whatever the id", async () => {
    assertEqual((await api("GET", `/weekly-reports/review/reports/${fx.rid}`, MH)).status, 404, "read");
    assertEqual((await api("POST", `/weekly-reports/review/reports/${fx.rid}/decision`, MH, { decision: "reviewed", revision: 99 })).status, 404, "review");
  });
  await test("Opening the report: the frozen version 1 with its figures, files and text", async () => {
    const r = (await api("GET", `/weekly-reports/review/reports/${fx.rid}`, MG1)).body;
    assertEqual([r.snapshot.version, r.snapshot.content.challenges, r.snapshot.files.length, r.snapshot.automatic.activities.total], [1, "Room booking", 3, 2], "snapshot");
    assertEqual(r.canReview, true, "can review");
    const s = await api("POST", `/weekly-reports/review/reports/${fx.rid}/start-review`, MG1);
    assertEqual(s.body.status, "under_review", "under review");
    fx.reviewRev = s.body.revision;
  });
  await test("Asking for changes needs a comment; with one, the ToT is notified", async () => {
    assertEqual((await api("POST", `/weekly-reports/review/reports/${fx.rid}/decision`, MG1, { decision: "changes_requested", comment: "", revision: fx.reviewRev })).status, 400, "comment required");
    assertEqual((await api("POST", `/weekly-reports/review/reports/${fx.rid}/decision`, MG1, { decision: "approved", revision: fx.reviewRev })).status, 400, "unknown decision");
    const r = await api("POST", `/weekly-reports/review/reports/${fx.rid}/decision`, MG1, { decision: "changes_requested", comment: "Please add the attendance sheet for the workshop.", revision: fx.reviewRev });
    assertEqual([r.status, r.body.status], [200, "changes_requested"], JSON.stringify(r.body));
    const n = await notes(fx.t1);
    assertEqual([n.length, n[0].title, Number(n[0].related_entity_id)], [1, "Changes Requested on Your Monthly Report", fx.rid], "ToT notified");
  });
  await test("Records change after submission: version 1 keeps its original figures", async () => {
    await pool.query("UPDATE sessions SET status = 'cancelled' WHERE id = ?", [fx.s1]);
    const r = (await api("GET", `/weekly-reports/review/reports/${fx.rid}?version=1`, MG1)).body;
    assertEqual([r.snapshot.automatic.activities.completed, r.snapshot.automatic.attendance.recorded], [2, 3], "frozen");
    const live = (await api("GET", `/weekly-reports/mine/${fx.rid}`, T1)).body.automatic;
    assertEqual([live.activities.completed, live.activities.cancelled], [1, 1], "the editable draft shows today's figures");
  });

  console.log("\nCorrect and resubmit");
  await test("The ToT corrects it: removes a photo that was in version 1 (kept for history), adds a document, resubmits -> version 2", async () => {
    let rep = (await api("GET", `/weekly-reports/mine/${fx.rid}`, T1)).body.report;
    const del = await api("DELETE", `/weekly-reports/mine/${fx.rid}/files/${fx.photo1.id}`, T1);
    assertEqual(del.status, 200, JSON.stringify(del.body));
    const kept = (await pool.query("SELECT removed_at FROM tot_weekly_report_files WHERE id = ?", [fx.photo1.id])).rows[0];
    assert(kept && kept.removed_at, "kept, marked removed");
    assert(fs.existsSync(path.join(cfg.uploadsDir, "weekly-reports", fx.photo1.filename)), "file still on disk");
    const add = await upload(`/weekly-reports/mine/${fx.rid}/files?kind=document`, T1, [{ name: "workshop attendance.pdf", type: "application/pdf", data: PDF }]);
    assertEqual(add.status, 201, JSON.stringify(add.body));
    fx.doc2 = add.body.report.documents.find((d) => d.originalName === "workshop attendance.pdf");
    assertEqual((await raw("GET", `/uploads/weekly-reports/${fx.doc2.filename}`, MG1)).status, 403, "MT can't see the new file before resubmission");
    rep = add.body.report;
    const ed = await api("PUT", `/weekly-reports/mine/week/${W}`, T1, { outcomes: "Attendance sheet added.", revision: rep.revision });
    const sub = await api("POST", `/weekly-reports/mine/${fx.rid}/submit`, T1, { revision: ed.body.report.revision });
    assertEqual([sub.status, sub.body.report.version, sub.body.report.status], [200, 2, "submitted"], JSON.stringify(sub.body));
    const n = (await notes(fx.mg1)).filter((x) => Number(x.related_entity_id) === fx.rid);
    assertEqual(n.map((x) => x.title), ["New Monthly Report Submitted", "Monthly Report Resubmitted"], "resubmission notified");
  });
  await test("Both versions stay readable: v1 has 2 photos + 1 document, v2 has 1 photo + 2 documents; v1's removed photo still opens", async () => {
    const v1 = (await api("GET", `/weekly-reports/review/reports/${fx.rid}?version=1`, MG1)).body.snapshot;
    const v2 = (await api("GET", `/weekly-reports/review/reports/${fx.rid}`, MG1)).body.snapshot;
    const k = (s) => [s.files.filter((f) => f.kind === "photo").length, s.files.filter((f) => f.kind === "document").length];
    assertEqual([k(v1), k(v2)], [[2, 1], [1, 2]], "files per version");
    assertEqual([v1.content.outcomes, v2.content.outcomes], ["", "Attendance sheet added."], "text per version");
    assertEqual((await raw("GET", `/uploads/weekly-reports/${fx.photo1.filename}`, MG1)).status, 200, "removed photo of v1");
    assertEqual((await raw("GET", `/uploads/weekly-reports/${fx.doc2.filename}`, MG1)).status, 200, "new document after resubmission");
  });
  await test("Reviewed: final; the same decision sent twice is not repeated; history lists every step", async () => {
    const cur = (await api("GET", `/weekly-reports/review/reports/${fx.rid}`, MG2)).body;
    const rev = Number((await dbReport(fx.rid)).revision);
    const r = await api("POST", `/weekly-reports/review/reports/${fx.rid}/decision`, MG2, { decision: "reviewed", comment: "Thank you.", revision: rev });
    assertEqual([r.status, r.body.status], [200, "reviewed"], JSON.stringify(r.body));
    const again = await api("POST", `/weekly-reports/review/reports/${fx.rid}/decision`, MG2, { decision: "reviewed", comment: "Thank you.", revision: rev });
    assertEqual(again.body.alreadyDone, true, "idempotent");
    assertEqual((await notes(fx.t1)).map((n) => n.title), ["Changes Requested on Your Monthly Report", "Monthly Report Reviewed"], "ToT notifications");
    const h = (await api("GET", `/weekly-reports/review/reports/${fx.rid}`, MG2)).body.history;
    assertEqual(h.events.map((e) => e.action), ["created", "submitted", "review_started", "changes_requested", "resubmitted", "reviewed"], "events");
    assertEqual(h.versions.map((v) => v.version), [1, 2], "versions");
    assert(cur.canReview, "was reviewable");
  });
  await test("Archive: search, status filter, author filter, paging -- never drafts or other Groups", async () => {
    const all = (await api("GET", "/weekly-reports/review/reports", MG1)).body;
    assertEqual(all.items.map((i) => i.authorName).sort(), [`${P} T1`, `${P} T2`], "two reports");
    assertEqual((await api("GET", `/weekly-reports/review/reports?search=${encodeURIComponent("T2")}`, MG1)).body.total, 1, "search");
    assertEqual((await api("GET", "/weekly-reports/review/reports?status=reviewed", MG1)).body.items.map((i) => i.id), [fx.rid], "status");
    assertEqual((await api("GET", `/weekly-reports/review/reports?authorId=${fx.t2}`, MG1)).body.items.map((i) => i.id), [fx.t2rid], "author");
    assertEqual((await api("GET", "/weekly-reports/review/reports?pageSize=1&page=2", MG1)).body.items.length, 1, "page 2");
    assertEqual((await api("GET", "/weekly-reports/review/reports?search=%25", MG1)).body.total, 0, "a % is matched literally");
    for (const qs of ["status=draft", "page=0", "pageSize=500", "from=x", "sort=evil", "status=reviewed&status=submitted"]) assertEqual((await api("GET", `/weekly-reports/review/reports?${qs}`, MG1)).status, 400, qs);
    assertEqual((await api("GET", "/weekly-reports/review/reports", MH)).body.total, 0, "Group H sees none of G's");
  });
  await test("Deleting a ToT who has weekly reports is refused (409, 'suspend instead'); the reports stay", async () => {
    const r = await api("DELETE", `/admin/users/${fx.t1}`, ADMIN);
    assertEqual(r.status, 409, JSON.stringify(r.body));
    assert(/suspend/i.test(r.body.error), r.body.error);
    assertEqual((await dbReport(fx.rid)).status, "reviewed", "report kept");
    assertEqual(Number((await pool.query("SELECT COUNT(*) AS n FROM tot_weekly_report_versions WHERE report_id = ?", [fx.rid])).rows[0].n), 2, "versions kept");
  });
  await test("The ToT's own list: this month with its status; counts", async () => {
    const m = (await api("GET", "/weekly-reports/mine", T1)).body;
    const cur = m.items.find((i) => i.weekStart === W);
    assertEqual([cur.report.status, cur.report.version, cur.period, cur.weekEnd], ["reviewed", 2, "month", shift(month(W, 1), -1)], "this month, 1st to last day");
    assertEqual([m.counts.submitted, m.counts.reviewed], [1, 1], "counts");
    const prev = m.items.find((i) => i.weekStart === month(W, -1));
    if (month(W, -1) >= START) assert(prev, "the previous month is listed");
  });

  console.log("\nLegacy weekly reports (written before reports were monthly)");
  await test("An old weekly report stays readable and listed, but can't be edited or submitted", async () => {
    // a draft T2 had started for a Friday-to-Thursday week
    const fri = (() => { let d = shift(W, -1); while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 5) d = shift(d, -1); return d; })();
    const id = (await pool.query("INSERT INTO tot_weekly_reports (author_id, group_id, week_start, status, revision, summary) VALUES (?, ?, ?, 'draft', 1, 'An old weekly draft')", [fx.t2, fx.G, fri])).insertId;
    const m = (await api("GET", "/weekly-reports/mine", T2)).body;
    const item = m.items.find((i) => i.weekStart === fri);
    assert(item && item.report && item.report.id === id, "listed");
    assertEqual([item.period, item.weekEnd], ["week", shift(fri, 6)], "still shown as its week");
    const r = await api("GET", `/weekly-reports/mine/week/${fri}`, T2);
    assertEqual(r.status, 200, "readable by its date");
    assertEqual([r.body.report.content.summary, r.body.editable], ["An old weekly draft", false], "read-only");
    assertEqual((await api("PUT", `/weekly-reports/mine/week/${fri}`, T2, { summary: "Changed", revision: 1 })).status, 400, "not editable");
    assertEqual((await api("POST", `/weekly-reports/mine/${id}/submit`, T2, { revision: 1 })).status, 409, "not submittable");
    assertEqual((await dbReport(id)).summary, "An old weekly draft", "kept as it was");
    assert(!m.items.some((i) => i.weekStart === fri && i.weekStart > W), "sanity");
  });
}

main()
  .catch((err) => {
    console.error(err);
    results.push({ name: "setup", ok: false });
  })
  .finally(async () => {
    try { await cleanup(); } catch (e) { console.error("cleanup failed", e.message); }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed}/${results.length} passed`);
    process.exit(passed === results.length ? 0 : 1);
  });
