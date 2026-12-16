// Response compression (middleware/compress.js).
//
// The site's text files and the API's JSON answers are sent compressed when
// the browser accepts it, and byte-for-byte the same once decoded. Nothing
// else changes: same Content-Type and Cache-Control, 304s still work, Range
// requests, images and browsers that accept no compression get the plain
// file as before, and nothing outside public/ can be reached.
//
// Run: node tests/compression.test.js (dev server running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { acceptedEncoding } = require(path.join(__dirname, "..", "src", "middleware", "compress"));

const BASE = `http://localhost:${process.env.PORT || 3000}`;
const PUBLIC = path.join(__dirname, "..", "public");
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
  if (actual !== expected) throw new Error(`${msg || "not equal"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function raw(method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + urlPath, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}
function decode(r) {
  const enc = r.headers["content-encoding"];
  if (enc === "gzip") return zlib.gunzipSync(r.body);
  if (enc === "br") return zlib.brotliDecompressSync(r.body);
  return r.body;
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZCP%'";
async function cleanup() {
  await pool.query(`DELETE FROM attendance WHERE student_id IN (${CODES})`);
  await pool.query(`DELETE FROM sessions WHERE student_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZCP%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZCP%'");
}
const fx = {};
async function setup() {
  await cleanup();
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
  fx.group = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZCP Group')")).insertId;
  fx.tot = await cred("ZZCPT1", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZCP Trainer', 'primary', ?)", [fx.tot, fx.group]);
  fx.trainee = await cred("ZZCPS1", "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id, lifecycle_status) VALUES (?, 'ZZCP Trainee', ?, 'active')", [fx.trainee, fx.group]);
  for (let i = 0; i < 25; i++) {
    const date = `2026-0${1 + (i % 9)}-1${i % 10}`;
    const id = (
      await pool.query(
        "INSERT INTO sessions (student_id, supervisor_id, session_type, title, session_date, duration_minutes, status) VALUES (?, ?, 'training', ?, ?, 60, 'completed')",
        [fx.trainee, fx.tot, `ZZCP session ${i} — تدريب`, date]
      )
    ).insertId;
    await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, 'present', ?)", [
      id,
      fx.trainee,
      fx.tot,
      date,
      fx.tot,
    ]);
  }
}

async function main() {
  await setup();
  const page = fs.readFileSync(path.join(PUBLIC, "masterDashborad.html"));
  const script = fs.readFileSync(path.join(PUBLIC, "scripts", "chat.js"));

  console.log("Accept-Encoding parsing");
  await test("br preferred, then gzip; q=0 and identity refuse; * counts", async () => {
    const enc = (h, br = true) => acceptedEncoding({ headers: h == null ? {} : { "accept-encoding": h } }, br);
    assertEqual(enc("gzip, deflate, br"), "br");
    assertEqual(enc("gzip, deflate, br", false), "gzip");
    assertEqual(enc("gzip"), "gzip");
    assertEqual(enc("br;q=0, gzip;q=0.5"), "gzip");
    assertEqual(enc("gzip;q=0"), null);
    assertEqual(enc("identity"), null);
    assertEqual(enc(""), null);
    assertEqual(enc(null), null);
    assertEqual(enc("*"), "br");
    assertEqual(enc("*;q=0"), null);
    assertEqual(enc("GZIP"), "gzip");
  });

  console.log("\nPages, scripts and styles");
  let etagBr;
  await test("the Master Trainer page comes brotli-compressed, at most a quarter of its size, identical once decoded, same headers as before", async () => {
    const r = await raw("GET", "/masterDashborad.html", { "Accept-Encoding": "gzip, deflate, br" });
    assertEqual(r.status, 200, "status");
    assertEqual(r.headers["content-encoding"], "br", "encoding");
    assertEqual(r.headers["content-type"], "text/html; charset=utf-8", "type");
    assertEqual(r.headers["cache-control"], "no-cache", "pages are still checked on every load");
    assert(/Accept-Encoding/i.test(r.headers.vary || ""), "Vary: Accept-Encoding");
    assertEqual(Number(r.headers["content-length"]), r.body.length, "length");
    assert(r.body.length < page.length / 4, `compressed ${r.body.length} of ${page.length}`);
    assert(decode(r).equals(page), "decoded bytes equal the file");
    etagBr = r.headers.etag;
  });
  await test("gzip-only browser gets gzip, identical once decoded; scripts keep their 1-day cache and type", async () => {
    const r = await raw("GET", "/scripts/chat.js?v=123", { "Accept-Encoding": "gzip" });
    assertEqual(r.headers["content-encoding"], "gzip");
    assertEqual(r.headers["content-type"], "text/javascript; charset=utf-8");
    assertEqual(r.headers["cache-control"], "public, max-age=86400");
    assert(decode(r).equals(script), "decoded bytes equal the file");
  });
  await test("the site root (index.html) is compressed too", async () => {
    const r = await raw("GET", "/", { "Accept-Encoding": "gzip" });
    assertEqual(r.status, 200);
    assertEqual(r.headers["content-encoding"], "gzip");
    assert(decode(r).equals(fs.readFileSync(path.join(PUBLIC, "index.html"))), "index.html");
  });
  await test("a repeat visit with the same ETag gets 304 with no body", async () => {
    const r = await raw("GET", "/masterDashborad.html", { "Accept-Encoding": "br", "If-None-Match": etagBr });
    assertEqual(r.status, 304, "status");
    assertEqual(r.body.length, 0, "no body");
  });
  await test("the gzip and brotli copies have different ETags (a cache can't mix them up)", async () => {
    const r = await raw("GET", "/masterDashborad.html", { "Accept-Encoding": "gzip" });
    assert(r.headers.etag && r.headers.etag !== etagBr, `${r.headers.etag} vs ${etagBr}`);
    const again = await raw("GET", "/masterDashborad.html", { "Accept-Encoding": "gzip", "If-None-Match": etagBr });
    assertEqual(again.status, 200, "the brotli ETag doesn't match the gzip copy");
  });
  await test("HEAD gets the headers and no body", async () => {
    const r = await raw("HEAD", "/scripts/chat.js", { "Accept-Encoding": "gzip" });
    assertEqual(r.status, 200);
    assertEqual(r.headers["content-encoding"], "gzip");
    assertEqual(r.body.length, 0);
  });
  await test("a browser that accepts no compression gets the plain file exactly as before", async () => {
    const r = await raw("GET", "/masterDashborad.html");
    assertEqual(r.status, 200);
    assertEqual(r.headers["content-encoding"], undefined, "no encoding");
    assertEqual(r.headers["cache-control"], "no-cache");
    assert(r.body.equals(page), "plain bytes");
    const q0 = await raw("GET", "/masterDashborad.html", { "Accept-Encoding": "gzip;q=0, br;q=0" });
    assertEqual(q0.headers["content-encoding"], undefined, "q=0 refused");
  });
  await test("a Range request still gets a plain 206 slice", async () => {
    const r = await raw("GET", "/scripts/chat.js", { "Accept-Encoding": "gzip", Range: "bytes=0-99" });
    assertEqual(r.status, 206);
    assertEqual(r.headers["content-encoding"], undefined);
    assert(r.body.equals(script.subarray(0, 100)), "slice");
  });
  await test("images are sent as they are (already compressed)", async () => {
    const img = fs.readdirSync(path.join(PUBLIC, "logos")).find((f) => /\.(jpe?g|png|webp)$/i.test(f));
    const r = await raw("GET", `/logos/${encodeURIComponent(img)}`, { "Accept-Encoding": "gzip, br" });
    assertEqual(r.status, 200);
    assertEqual(r.headers["content-encoding"], undefined);
  });
  await test("nothing outside public/ can be reached, encoded slashes included", async () => {
    for (const p of ["/..%2fsrc%2fserver.js", "/%2e%2e/src/server.js", "/scripts/..%2f..%2fsrc%2fconfig.js", "/..%5csrc%5cserver.js"]) {
      const r = await raw("GET", p, { "Accept-Encoding": "gzip" });
      assert(r.status === 404 || r.status === 400 || r.status === 403, `${p} -> ${r.status}`);
      assert(!decode(r).toString().includes("require("), `${p} leaked source`);
    }
  });
  await test("a missing page is still a 404", async () => {
    const r = await raw("GET", "/no-such-page-zzcp.html", { "Accept-Encoding": "gzip" });
    assertEqual(r.status, 404);
  });

  console.log("\nAPI answers");
  const tok = tokenFor(fx.trainee, "trainee");
  await test("a large JSON answer comes gzip-encoded and decodes to exactly the same data", async () => {
    const z = await raw("GET", "/api/profile/records", { Authorization: `Bearer ${tok}`, "Accept-Encoding": "gzip, deflate, br" });
    const p = await raw("GET", "/api/profile/records", { Authorization: `Bearer ${tok}` });
    assertEqual(z.status, 200);
    assertEqual(z.headers["content-encoding"], "gzip", "encoding");
    assert(/application\/json/.test(z.headers["content-type"]), "type");
    assertEqual(z.headers["cache-control"], "private, no-store", "API answers still never cached");
    assertEqual(p.headers["content-encoding"], undefined, "plain without Accept-Encoding");
    assert(p.body.length >= 1024, `plain answer is ${p.body.length} bytes`);
    assert(z.body.length < p.body.length, "smaller");
    assertEqual(decode(z).toString("utf8"), p.body.toString("utf8"), "same JSON, Arabic text included");
    assert(decode(z).toString("utf8").includes("تدريب"), "Arabic intact");
  });
  await test("small answers and errors stay plain", async () => {
    const h = await raw("GET", "/api/health", { "Accept-Encoding": "gzip" });
    assertEqual(h.headers["content-encoding"], undefined, "health");
    const e = await raw("GET", "/api/profile/records", { "Accept-Encoding": "gzip" });
    assertEqual(e.status, 401);
    assertEqual(e.headers["content-encoding"], undefined, "401");
    JSON.parse(e.body.toString());
  });

  await cleanup();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => {
  console.error(e);
  try {
    await cleanup();
  } catch {}
  process.exit(1);
});
