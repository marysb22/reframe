// Admin email check (routes/emailDiagnostics.js): admin-only, never exposes
// SMTP credentials, test message goes through the outbox to the typed address
// only. Runs against the local dev server, where SMTP is NOT configured, so
// no message is ever sent: the outbox row must end as skipped/smtp_not_configured.
//
// Run: node tests/email-diagnostics.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const mailer = require(path.join(__dirname, "..", "src", "utils", "mailer"));

const BASE = "http://localhost:3000";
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

function api(method, p, token, body) {
  return new Promise((resolve, reject) => {
    const h = {};
    if (token) h.Authorization = `Bearer ${token}`;
    let data = null;
    if (body !== undefined) {
      data = Buffer.from(JSON.stringify(body));
      h["Content-Type"] = "application/json";
      h["Content-Length"] = data.length;
    }
    const req = http.request(BASE + "/api" + p, { method, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log("\nEmail diagnostics (admin)\n");
  // Its own temporary admin (ZZED, removed at the end): the test-send limit
  // (3 per hour) is kept in server memory per admin, so reusing a real admin
  // made a second run within the hour fail with 429. A fresh id per run
  // keeps this suite independent of earlier runs and of every other suite.
  const adminId = (await pool.query(
    "INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', 'admin', 'active', 0)",
    [`ZZED${Date.now()}`]
  )).insertId;
  const admin = { id: adminId };
  const { rows: [other] } = await pool.query("SELECT id, role FROM user_credentials WHERE role IN ('supervisor','trainee') AND status='active' LIMIT 1");
  assert(admin && other, "need an active admin and a non-admin account in the dev DB");
  const A = tok(admin.id, "admin");
  const O = tok(other.id, other.role);
  const started = new Date(Date.now() - 2000);
  let outboxId = null;

  await test("non-admin and anonymous are refused", async () => {
    eq((await api("GET", "/admin/email/status")).status, 401, "anonymous");
    eq((await api("GET", "/admin/email/status", O)).status, 403, "non-admin status");
    eq((await api("POST", "/admin/email/test", O, { to: "x@example.com" })).status, 403, "non-admin test");
  });

  await test("status reports config presence without any secret", async () => {
    const r = await api("GET", "/admin/email/status", A);
    eq(r.status, 200, "status");
    assert(r.body.config && typeof r.body.config.present === "object", "config.present");
    assert(!("pass" in r.body.config) && !/SMTP_PASS"\s*:\s*"/.test(r.text), "no password field");
    eq(r.body.connection.checked, false, "no network without ?verify=1");
    assert(r.body.worker && r.body.worker.maxAttempts === 5, "worker status");
    assert(r.body.outbox && "tableExists" in r.body.outbox, "outbox summary");
  });

  await test("verify=1 without SMTP says not_configured (no crash, no secret)", async () => {
    const r = await api("GET", "/admin/email/status?verify=1", A);
    eq(r.status, 200, "status");
    eq(r.body.connection.ok, false, "ok");
    eq(r.body.connection.code, "not_configured", "code");
  });

  await test("test send rejects anything but one valid address", async () => {
    for (const to of ["", "nope", "a@b", "a@b.co,c@d.co", "a b@c.co", "<a@b.co>"]) {
      eq((await api("POST", "/admin/email/test", A, { to })).status, 400, `to=${JSON.stringify(to)}`);
    }
  });

  await test("test send goes through the outbox and is honestly skipped without SMTP", async () => {
    const r = await api("POST", "/admin/email/test", A, { to: "zz-diag@example.invalid" });
    if (r.body && r.body.via === "direct") {
      eq(r.body.accepted, false, "no SMTP locally, nothing accepted");
      return;
    }
    eq(r.status, 202, "status");
    eq(r.body.via, "outbox", "via");
    eq(r.body.to, "zz***@example.invalid", "masked address");
    outboxId = r.body.outboxId;
    assert(outboxId, "outbox id");
    let row;
    for (let i = 0; i < 20; i++) {
      row = (await api("GET", `/admin/email/outbox/${outboxId}`, A)).body;
      if (row && row.status !== "pending" && row.status !== "sending") break;
      await wait(250);
    }
    eq(row.status, "skipped", "outbox status");
    assert(/smtp_not_configured/.test(row.last_error || ""), "last_error says why");
    assert(!("payload" in row), "payload (address) not returned");
    const { rows: [audit] } = await pool.query(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE actor_id = ? AND action = 'smtp_test_requested' AND created_at >= ?",
      [admin.id, started]
    );
    assert(Number(audit.n) >= 1, "audit entry written");
  });

  await test("test send is rate limited (3 per hour per admin)", async () => {
    let last;
    for (let i = 0; i < 4; i++) last = await api("POST", "/admin/email/test", A, { to: "zz-diag@example.invalid" });
    eq(last.status, 429, "fourth+ call");
  });

  await test("redaction and masking helpers", async () => {
    const saved = { u: process.env.SMTP_USER, p: process.env.SMTP_PASS };
    process.env.SMTP_USER = "sender@example.com";
    process.env.SMTP_PASS = "s3cretPassw0rd";
    try {
      eq(mailer.redactSecrets("535 login sender@example.com/s3cretPassw0rd"), "535 login [redacted]/[redacted]", "redact");
      eq(mailer.maskAddress("sender@example.com"), "se***@example.com", "mask");
      process.env.SMTP_HOST = "h"; process.env.SMTP_PORT = "465"; process.env.SMTP_SECURE = "false";
      const s = mailer.emailConfigSummary();
      assert(!JSON.stringify(s).includes("s3cretPassw0rd"), "summary has no password");
      assert(!JSON.stringify(s).includes("sender@example.com"), "summary has no full user");
      assert(s.warnings.some((w) => /465/.test(w)), "port/secure mismatch warned");
    } finally {
      for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE"]) delete process.env[k];
      if (saved.u === undefined) delete process.env.SMTP_USER; else process.env.SMTP_USER = saved.u;
      if (saved.p === undefined) delete process.env.SMTP_PASS; else process.env.SMTP_PASS = saved.p;
    }
  });

  // Clean up only what this run created (local dev DB).
  try {
    await pool.query("DELETE FROM email_outbox WHERE template = 'smtpTest' AND recipient_id = ? AND created_at >= ?", [admin.id, started]);
  } catch (_) { /* table may not exist before 047 */ }
  await pool.query("DELETE FROM audit_logs WHERE actor_id = ? AND action = 'smtp_test_requested' AND created_at >= ?", [admin.id, started]);
  await pool.query("DELETE FROM user_credentials WHERE id = ? AND member_code LIKE 'ZZED%'", [admin.id]);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed\n`);
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
