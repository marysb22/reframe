// Master Trainer Settings -> Save profile (PUT /api/profile/me).
// A Master Trainer is not in training: their Settings form has no Training
// Information, so saving it must work without those two fields and must
// keep whatever training dates are stored. Since My Profile phase 1 the
// same holds for a ToT: Training Information is read-only on their own
// profile (the Master Trainer / Admin set it), so values sent are ignored.
//
// Run: node tests/master-trainer-settings.test.js (dev server running)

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
  if (actual !== expected) throw new Error(`${msg || "not equal"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function request(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      BASE + "/api" + urlPath,
      { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch {}
          resolve({ status: res.statusCode, body: json, raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZMS%'";
async function cleanup() {
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZMS%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZMS%'");
}
async function cred(code) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', 'supervisor', 'active')", [code])).insertId;
}

async function main() {
  await cleanup();
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZMS Group')")).insertId;
  fx.mt = await cred("ZZMSMT");
  await pool.query(
    "INSERT INTO supervisors (id, full_name, supervisor_type, group_id, training_start_date, training_duration_years) VALUES (?, 'ZZMS MT', 'primary', ?, '2025-09-01', 3)",
    [fx.mt, fx.g]
  );
  fx.tot = await cred("ZZMSTOT");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZMS ToT', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.g]);
  const mt = tokenFor(fx.mt, "supervisor");
  const tot = tokenFor(fx.tot, "supervisor");

  await test("Master Trainer saves Settings without Training Information -> 200 (was 400 'Please complete your My Profile')", async () => {
    const r = await request("PUT", "/profile/me", mt, { full_name: "ZZMS MT Renamed", email: "", phone: "7699097", specialization: "JSJS", bio: "summary" });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT full_name, phone, specialization, bio, training_start_date, training_duration_years FROM supervisors WHERE id = ?", [fx.mt]);
    assertEqual(rows[0].full_name, "ZZMS MT Renamed", "name saved");
    assertEqual(rows[0].phone, "7699097", "phone saved");
    assertEqual(rows[0].specialization, "JSJS", "specialization saved");
    assertEqual(rows[0].bio, "summary", "bio saved");
    assertEqual(String(rows[0].training_start_date).slice(0, 10), "2025-09-01", "start date kept");
    assertEqual(rows[0].training_duration_years, 3, "duration kept");
  });
  await test("A Master Trainer still can't save an empty name -> 400", async () => {
    const r = await request("PUT", "/profile/me", mt, { full_name: "  " });
    assertEqual(r.status, 400, r.raw);
  });
  await test("A Master Trainer sending training fields -> ignored, stored dates kept", async () => {
    const r = await request("PUT", "/profile/me", mt, { full_name: "ZZMS MT", trainingStartDate: "2020-01-01", trainingDurationYears: 40 });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT training_start_date, training_duration_years FROM supervisors WHERE id = ?", [fx.mt]);
    assertEqual(String(rows[0].training_start_date).slice(0, 10), "2025-09-01", "start date kept");
    assertEqual(rows[0].training_duration_years, 3, "duration kept");
  });
  await test("A ToT saves without Training Information -> 200 (read-only now, not required)", async () => {
    const r = await request("PUT", "/profile/me", tot, { full_name: "ZZMS ToT" });
    assertEqual(r.status, 200, r.raw);
  });
  await test("A ToT sending Training Information -> 200 but nothing about it is saved", async () => {
    const before = (await pool.query("SELECT training_start_date, training_duration_years FROM supervisors WHERE id = ?", [fx.tot])).rows[0];
    const r = await request("PUT", "/profile/me", tot, { full_name: "ZZMS ToT", trainingStartDate: "2026-01-10", trainingDurationYears: 2 });
    assertEqual(r.status, 200, r.raw);
    const { rows } = await pool.query("SELECT training_start_date, training_duration_years FROM supervisors WHERE id = ?", [fx.tot]);
    assertEqual(rows[0].training_start_date, before.training_start_date, "start date untouched");
    assertEqual(rows[0].training_duration_years, before.training_duration_years, "duration untouched");
  });

  await cleanup();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${"=".repeat(60)}\n${passed}/${results.length} passed\n${"=".repeat(60)}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
