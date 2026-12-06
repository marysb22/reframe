// Several files in one Learning Material (migration 043): upload, listing in
// every view, per-file download permissions, validation, idempotent retry
// and deletion -- real HTTP API, real file route, real DB rows and real
// files on disk, on isolated ZZMF fixtures removed at the end.
//
// Run: node tests/material-files.test.js (dev server running, migration 043 applied)

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { CURRENT_VERSION } = require(path.join(__dirname, "..", "src", "utils", "trainingMaterialsNotice"));

const BASE = "http://localhost:3000";
const P = "ZZMF";
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ ok: false });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m || "assertion failed"); }
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
const tok = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
const MAT_DIR = path.join(cfg.uploadsDir, "materials");
const onDisk = (name) => fs.existsSync(path.join(MAT_DIR, name));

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
function upload(token, fields, files) {
  const boundary = "----zzmf" + Date.now() + Math.random().toString(36).slice(2);
  const chunks = [];
  const push = (x) => chunks.push(Buffer.isBuffer(x) ? x : Buffer.from(x, "utf8"));
  for (const [k, v] of Object.entries(fields)) push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  for (const f of files) {
    push(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field || "files"}"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`);
    push(f.content);
    push("\r\n");
  }
  push(`--${boundary}--\r\n`);
  return raw("POST", "/api/supervisor/materials", { token, body: Buffer.concat(chunks), headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
}

const fx = {};
const T = {};
let png1, png2;
const pdf = (n) => ({ name: n, type: "application/pdf", content: Buffer.from(`%PDF-1.4\n% ${n} ${Math.random()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`) });

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    const { rows: m } = await pool.query("SELECT id, filename FROM learning_materials WHERE supervisor_id IN (?)", [ids]);
    if (m.length) {
      const { rows: extra } = await pool.query("SELECT filename FROM learning_material_files WHERE material_id IN (?)", [m.map((x) => x.id)]);
      for (const f of [...m, ...extra]) if (f.filename) { try { fs.unlinkSync(path.join(MAT_DIR, f.filename)); } catch {} }
      await pool.query("DELETE FROM learning_materials WHERE id IN (?)", [m.map((x) => x.id)]);
    }
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM training_materials_notice_acceptances WHERE user_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function cred(code, role) {
  const id = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
  await pool.query("INSERT INTO training_materials_notice_acceptances (user_id, notice_version) VALUES (?, ?)", [id, CURRENT_VERSION]);
  return id;
}

async function setup() {
  await wipe();
  const sharp = require("sharp");
  png1 = await sharp({ create: { width: 30, height: 20, channels: 3, background: "#2e7d78" } }).png().toBuffer();
  png2 = await sharp({ create: { width: 20, height: 30, channels: 3, background: "#9a6b4d" } }).png().toBuffer();
  for (const g of ["A", "B"]) {
    fx[`g${g}`] = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group ${g}')`)).insertId;
    fx[`mt${g}`] = await cred(`${P}MT${g}`, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx[`mt${g}`], `ZZMF MT ${g}`, fx[`g${g}`]]);
    for (const n of [1, 2]) {
      fx[`tot${g}${n}`] = await cred(`${P}TOT${g}${n}`, "supervisor");
      await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx[`tot${g}${n}`], `ZZMF ToT ${g}${n}`, fx[`mt${g}`], fx[`g${g}`]]);
    }
    fx[`tr${g}`] = await cred(`${P}TR${g}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year) VALUES (?, ?, ?, 1)", [fx[`tr${g}`], `ZZMF Trainee ${g}`, fx[`g${g}`]]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx[`mt${g}`], fx[`tr${g}`], fx[`tot${g}1`], fx[`tr${g}`]]);
  }
  for (const k of Object.keys(fx)) if (/^(mt|tot|tr)/.test(k)) T[k] = tok(fx[k], k.startsWith("tr") ? "trainee" : "supervisor");
}

const fileUrl = (f) => `/uploads/materials/${f}`;
const get = (f, t, q = "") => raw("GET", fileUrl(f) + q, { token: t });

async function main() {
  console.log("Setting up ZZMF fixtures...");
  await setup();
  let multi;

  console.log("\nUpload several files as ONE material");
  await test("ToT uploads 2 photos + 1 PDF: one material, 3 files in order, first kept as the main file", async () => {
    const r = await upload(T.totA1, { title: "ZZMF Session photos", materialType: "image", idempotencyKey: crypto.randomUUID() }, [
      { name: "board.png", type: "image/png", content: png1 },
      { name: "group.png", type: "image/png", content: png2 },
      pdf("notes.pdf"),
    ]);
    eq(r.status, 201, `create ${JSON.stringify(r.body)}`);
    multi = r.body;
    eq(multi.files.length, 3, "files in response");
    eq(multi.files.map((f) => f.originalName).join(","), "board.png,group.png,notes.pdf", "upload order");
    eq(multi.filename, multi.files[0].filename, "main file = first file");
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM learning_materials WHERE title = 'ZZMF Session photos'");
    eq(Number(rows[0].n), 1, "ONE material row (not one per file)");
    const { rows: fr } = await pool.query("SELECT filename, size_bytes, file_hash FROM learning_material_files WHERE material_id = ? ORDER BY sort_order", [multi.id]);
    eq(fr.length, 3, "3 file rows");
    assert(fr.every((f) => onDisk(f.filename) && f.file_hash && f.size_bytes > 0), "every file on disk with hash and size");
  });
  await test("Every view lists all 3 files: ToT list, trainee feed, Master Trainer overview", async () => {
    const tot = await api("GET", "/supervisor/materials", T.totA1);
    eq(tot.body.materials.find((m) => m.id === multi.id).files.length, 3, "ToT list");
    const tr = await api("GET", "/profile/materials-feed", T.trA);
    eq(tr.body.materials.find((m) => m.id === multi.id).files.length, 3, "trainee feed");
    const mt = await api("GET", "/master-trainer/materials", T.mtA);
    eq(mt.body.materials.find((m) => m.id === multi.id).files.length, 3, "MT overview");
  });
  await test("Each file: trainee of that ToT 200 (exact bytes for the photo); other Group's trainee/MT 403; no login 401", async () => {
    for (const f of multi.files) {
      eq((await get(f.filename, T.trA)).status, 200, `trainee A ${f.originalName}`);
      eq((await get(f.filename, T.trB)).status, 403, `trainee B ${f.originalName}`);
      eq((await get(f.filename, T.mtB)).status, 403, `MT B ${f.originalName}`);
      eq((await get(f.filename, null)).status, 401, `anonymous ${f.originalName}`);
    }
    const second = await get(multi.files[1].filename, T.trA);
    const { rows } = await pool.query("SELECT size_bytes FROM learning_material_files WHERE filename = ?", [multi.files[1].filename]);
    eq(second.raw.length, Number(rows[0].size_bytes), "the second photo's bytes");
  });
  await test("Trainers-only material with 2 files: same Group's trainers 200, trainee 403 on EVERY file", async () => {
    const r = await upload(T.totA1, { title: "ZZMF Team notes", materialType: "document", shareWithGroup: "true", teamSection: "materials", idempotencyKey: crypto.randomUUID() }, [pdf("a.pdf"), pdf("b.pdf")]);
    eq(r.status, 201, `create ${JSON.stringify(r.body)}`);
    eq(r.body.visibility, "training_team", "private");
    for (const f of r.body.files) {
      eq((await get(f.filename, T.totA2)).status, 200, "ToT A2");
      eq((await get(f.filename, T.mtA)).status, 200, "MT A");
      eq((await get(f.filename, T.trA)).status, 403, "trainee A");
      eq((await get(f.filename, T.totB1)).status, 403, "ToT B1");
    }
    const ts = await api("GET", "/supervisor/team-space", T.totA2);
    eq(ts.body.items.find((i) => i.id === r.body.id).files.length, 2, "Trainer Space lists both");
    const feed = await api("GET", "/profile/materials-feed", T.trA);
    assert(!feed.body.materials.some((m) => m.id === r.body.id), "never in the trainee feed");
  });

  console.log("\nCompatibility");
  await test("The old single-file form (field 'file') still works and keeps no extra rows", async () => {
    const r = await upload(T.totA1, { title: "ZZMF Single", materialType: "document", idempotencyKey: crypto.randomUUID() }, [{ ...pdf("one.pdf"), field: "file" }]);
    eq(r.status, 201, "create");
    eq(r.body.files.length, 1, "one file");
    eq(r.body.files[0].filename, r.body.filename, "the main file");
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM learning_material_files WHERE material_id = ?", [r.body.id]);
    eq(Number(rows[0].n), 0, "no extra rows for a single file");
    eq((await get(r.body.filename, T.trA)).status, 200, "trainee downloads it");
  });

  console.log("\nValidation -- nothing half-saved");
  const before = () => fs.readdirSync(MAT_DIR).length;
  await test("11 files -> 400; no material, no file left on disk", async () => {
    const n0 = before();
    const r = await upload(T.totA1, { title: "ZZMF Too many", materialType: "image", idempotencyKey: crypto.randomUUID() }, Array.from({ length: 11 }, (_, i) => pdf(`f${i}.pdf`)));
    eq(r.status, 400, "status");
    eq((await pool.query("SELECT COUNT(*) AS n FROM learning_materials WHERE title = 'ZZMF Too many'")).rows[0].n, 0, "no row");
    eq(before(), n0, "no orphan files");
  });
  await test("One disguised file among good ones (HTML named .png) -> 400; nothing saved, nothing left on disk", async () => {
    const n0 = before();
    const r = await upload(T.totA1, { title: "ZZMF Evil", materialType: "image", idempotencyKey: crypto.randomUUID() }, [
      { name: "ok.png", type: "image/png", content: png1 },
      { name: "evil.png", type: "image/png", content: Buffer.from("<html><script>alert(1)</script></html>") },
    ]);
    eq(r.status, 400, "status");
    assert(/evil\.png/.test(r.body.error), `names the bad file: ${r.body.error}`);
    eq((await pool.query("SELECT COUNT(*) AS n FROM learning_materials WHERE title = 'ZZMF Evil'")).rows[0].n, 0, "no row");
    eq(before(), n0, "no orphan files");
  });
  await test("No file at all -> 400; missing title -> 400", async () => {
    eq((await upload(T.totA1, { title: "ZZMF Empty", materialType: "image", idempotencyKey: crypto.randomUUID() }, [])).status, 400, "no file");
    eq((await upload(T.totA1, { title: " ", materialType: "image", idempotencyKey: crypto.randomUUID() }, [pdf("x.pdf")])).status, 400, "no title");
  });
  await test("A trainee cannot upload a material (403)", async () => {
    eq((await upload(T.trA, { title: "ZZMF hack", materialType: "image", idempotencyKey: crypto.randomUUID() }, [pdf("x.pdf")])).status, 403, "status");
  });

  console.log("\nRetry and delete");
  await test("Retrying the same upload (same idempotency key) returns the same material; the retry's files are not kept", async () => {
    const key = crypto.randomUUID();
    const files = [pdf("r1.pdf"), pdf("r2.pdf")];
    const a = await upload(T.totA1, { title: "ZZMF Retry", materialType: "document", idempotencyKey: key }, files);
    eq(a.status, 201, "first");
    const n0 = before();
    const b = await upload(T.totA1, { title: "ZZMF Retry", materialType: "document", idempotencyKey: key }, files);
    eq(b.status, 200, "retry");
    eq(b.body.id, a.body.id, "same material");
    eq(b.body.files.length, 2, "its 2 files");
    eq((await pool.query("SELECT COUNT(*) AS n FROM learning_materials WHERE title = 'ZZMF Retry'")).rows[0].n, 1, "one row");
    eq(before(), n0, "retry's uploads removed from disk");
  });
  await test("Another ToT cannot delete it (404); the owner's delete removes the row, its file rows and EVERY file on disk", async () => {
    eq((await api("DELETE", `/supervisor/materials/${multi.id}`, T.totA2)).status, 404, "other ToT");
    assert(multi.files.every((f) => onDisk(f.filename)), "still there");
    eq((await api("DELETE", `/supervisor/materials/${multi.id}`, T.totA1)).status, 200, "owner");
    eq((await pool.query("SELECT COUNT(*) AS n FROM learning_material_files WHERE material_id = ?", [multi.id])).rows[0].n, 0, "file rows gone");
    await new Promise((r) => setTimeout(r, 300));
    assert(multi.files.every((f) => !onDisk(f.filename)), "all 3 files deleted from disk");
    for (const f of multi.files) eq((await get(f.filename, T.trA)).status, 403, "no longer served");
  });

  console.log("\nTearing down ZZMF fixtures...");
  await wipe();
  console.log(`Teardown verification: ${(await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`)).rows[0].n} leftover ZZMF accounts (should be 0).`);
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + "=".repeat(60) + `\n${results.length - failed}/${results.length} passed\n` + "=".repeat(60));
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error("FATAL", e);
  try { await wipe(); } catch {}
  process.exit(1);
});
