// Assignments at scale: one ToT + Master Trainer with 250 trainees; one
// assignment each to 50, 100 and 250 trainees, half of them submitting and a
// quarter graded. Measures (median of 5) the create request and every read
// the four roles use, and checks the counts still reconcile at that size.
// Isolated ZZAS fixtures, removed at the end.
//
// Run: node tests/assignments-scale.test.js (dev server running, migrations 042 + 047 applied)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZAS";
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
  const boundary = "----zzas" + Date.now() + Math.random().toString(36).slice(2);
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

const fx = { trainees: [] };
const T = {};
const LIMIT_MS = 1500; // generous ceiling for a local dev machine; real numbers are printed

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    const { rows: a } = await pool.query("SELECT id FROM assignments WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    const aIds = a.map((r) => r.id);
    if (aIds.length) {
      const { rows: subs } = await pool.query("SELECT filename FROM assignment_submissions WHERE assignment_id IN (?)", [aIds]);
      for (const s of subs) { try { fs.unlinkSync(path.join(cfg.uploadsDir, "submissions", s.filename)); } catch {} }
      await pool.query("DELETE FROM assignments WHERE id IN (?)", [aIds]);
    }
    await pool.query("DELETE FROM assignment_batches WHERE created_by IN (?)", [ids]);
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
  fx.group = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZAS MT', 'primary', ?)", [fx.mt, fx.group]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZAS ToT', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.group]);
  for (let i = 0; i < 250; i++) {
    const id = await cred(`${P}TR${String(i).padStart(3, "0")}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [id, `ZZAS Trainee ${i}`, fx.group]);
    fx.trainees.push(id);
  }
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES ?", [fx.trainees.flatMap((id) => [[fx.tot, id], [fx.mt, id]])]);
  T.tot = tok(fx.tot, "supervisor");
  T.mt = tok(fx.mt, "supervisor");
}

async function timed(fn) {
  const t0 = process.hrtime.bigint();
  const r = await fn();
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, r };
}
async function median5(fn) {
  const xs = [];
  let last;
  for (let i = 0; i < 5; i++) { const { ms, r } = await timed(fn); xs.push(ms); last = r; }
  xs.sort((a, b) => a - b);
  return { ms: Math.round(xs[2]), r: last };
}
async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

async function main() {
  console.log(`Setting up ${P} fixtures (250 trainees)...`);
  await setup();
  const table = [];
  for (const n of [50, 100, 250]) {
    console.log(`\n${n} trainees`);
    const ids = fx.trainees.slice(0, n);
    let batchId;
    await test(`create one assignment for ${n} trainees (one request, one transaction)`, async () => {
      const { ms, r } = await timed(() => api("POST", "/supervisor/assignments", T.tot, { title: `${P} Scale ${n}`, dueDate: "2099-01-01", recipients: { kind: "trainees", studentIds: ids }, requestKey: `zzas-scale-${n}-${Date.now()}` }));
      eq(r.status, 201, "status");
      eq(r.body.createdIds.length, n, "rows");
      batchId = r.body.batchId;
      table.push([n, "create (POST)", Math.round(ms)]);
      assert(ms < 10000, `create took ${ms}ms`);
    });
    const rows = (await pool.query("SELECT id, student_id FROM assignments WHERE batch_id = ? ORDER BY id", [batchId])).rows;
    const half = rows.slice(0, Math.floor(n / 2));
    await test(`${half.length} trainees submit (10 at a time)`, async () => {
      await inBatches(half, 10, async (r) => {
        const s = await multipart("POST", `/profile/records/${r.id}/submission`, tok(r.student_id, "trainee"), {}, [fileField("w.pdf", "submission")]);
        if (s.status !== 201) throw new Error(`submit ${s.status}`);
      });
    });
    const quarter = half.slice(0, Math.floor(n / 4));
    await test(`${quarter.length} submissions graded`, async () => {
      await inBatches(quarter, 10, async (r) => {
        const g = await api("PUT", `/supervisor/assignments/${r.id}/grade`, T.tot, { score: 10 });
        if (g.status !== 200) throw new Error(`grade ${g.status}`);
      });
    });
    await test(`reads stay fast and counts reconcile at ${n}`, async () => {
      const ov = await median5(() => api("GET", "/supervisor/assignment-overview", T.tot));
      const e = ov.r.body.assignments.find((x) => x.batchId === batchId);
      eq(e.counts.assigned, n, "assigned");
      eq(e.counts.submitted, half.length, "submitted");
      eq(e.counts.graded, quarter.length, "graded");
      eq(e.counts.notSubmitted, n - half.length, "not submitted");
      const rec = await median5(() => api("GET", `/supervisor/assignment-overview/b${batchId}/recipients`, T.tot));
      eq(rec.r.body.recipients.length, n, "recipient rows");
      const mtov = await median5(() => api("GET", "/master-trainer/assignment-overview", T.mt));
      const mtold = await median5(() => api("GET", "/master-trainer/assignments", T.mt));
      const list = await median5(() => api("GET", "/supervisor/assignments", T.tot));
      const trainee = await median5(() => api("GET", "/profile/assignments", tok(ids[0], "trainee")));
      table.push([n, "ToT overview", ov.ms], [n, "recipients of one assignment", rec.ms], [n, "MT Group overview", mtov.ms], [n, "MT /assignments (old table API)", mtold.ms], [n, "ToT /assignments (per-recipient, LIMIT 500)", list.ms], [n, "trainee own list", trainee.ms]);
      for (const [name, x] of [["overview", ov], ["recipients", rec], ["mt overview", mtov], ["trainee", trainee]]) assert(x.ms < LIMIT_MS, `${name} ${x.ms}ms`);
    });
  }
  console.log("\nMeasured (median of 5, ms, local dev machine):");
  console.log("  trainees | request                                     | ms");
  for (const [n, name, ms] of table) console.log(`  ${String(n).padEnd(8)} | ${name.padEnd(43)} | ${ms}`);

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
