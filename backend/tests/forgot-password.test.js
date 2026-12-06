// Forgot Password: the code goes only to the account's own email, never to
// the page. Covers: an account with an email gets the code by email (the
// response never contains it); an account with no email is refused with a
// clear message (nothing is sent, no code is stored); a failed send is
// reported and leaves no usable code; an unknown identifier stays
// indistinguishable; email not set up on the server is refused.
//
// The mailer is replaced by a fake, so no real email is sent.
// Run: node tests/forgot-password.test.js (no server needed)

const path = require("path");
const src = (...p) => path.join(__dirname, "..", "src", ...p);

const outbox = [];
let mailMode = "ok"; // ok | fail | off
require.cache[require.resolve(src("utils", "mailer"))] = {
  id: src("utils", "mailer"),
  filename: src("utils", "mailer"),
  loaded: true,
  exports: {
    isEmailConfigured: () => mailMode !== "off",
    sendEmail: async (m) => {
      if (mailMode === "fail") return { sent: false, reason: "send_error" };
      outbox.push(m);
      return { sent: true };
    },
  },
};

const { pool } = require(src("db"));
const { requestReset, checkCode } = require(src("utils", "passwordReset"));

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

const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZFP%'";
async function cleanup() {
  await pool.query(`DELETE FROM password_reset_tokens WHERE user_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZFP%'");
}
async function trainee(code, email) {
  const id = (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', 'trainee', 'active')", [code])).insertId;
  await pool.query("INSERT INTO students (id, full_name, email) VALUES (?, ?, ?)", [id, `ZZFP ${code}`, email]);
  return id;
}
const tokens = async (id) => (await pool.query("SELECT COUNT(*) AS n FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL", [id])).rows[0].n;

async function main() {
  await cleanup();
  fx.withEmail = await trainee("ZZFPMAIL", "zzfp-mail@example.test");
  fx.noEmail = await trainee("ZZFPNOMAIL", null);
  fx.failing = await trainee("ZZFPFAIL", "zzfp-fail@example.test");

  await test("An account with an email: the code is emailed to it, and the response doesn't contain it", async () => {
    mailMode = "ok";
    const r = await requestReset(pool, { identifier: "ZZFPMAIL", ip: "10.0.0.1" });
    assert(!r.error, JSON.stringify(r));
    assertEqual(outbox.length, 1, "one email");
    assertEqual(outbox[0].to, "zzfp-mail@example.test", "to the account's email");
    const code = (outbox[0].text.match(/\b\d{6}\b/) || [])[0];
    assert(code, "the email holds the 6-digit code");
    assert(!JSON.stringify(r).includes(code), "the code is not in the response");
    assertEqual((await checkCode(pool, { identifier: "ZZFPMAIL", code })).result, "valid", "the emailed code works");
  });
  await test("An account with no email: refused with a clear message; nothing sent, no code stored", async () => {
    const before = outbox.length;
    const r = await requestReset(pool, { identifier: "ZZFPNOMAIL", ip: "10.0.0.2" });
    assertEqual(r.status, 400, "400");
    assert(/No email address is registered/.test(r.error), r.error);
    assertEqual(outbox.length, before, "no email");
    assertEqual(Number(await tokens(fx.noEmail)), 0, "no code stored");
  });
  await test("A failed send is reported (502) and leaves no usable code", async () => {
    mailMode = "fail";
    const r = await requestReset(pool, { identifier: "ZZFPFAIL", ip: "10.0.0.3" });
    assertEqual(r.status, 502, JSON.stringify(r));
    assertEqual(Number(await tokens(fx.failing)), 0, "no code left");
    mailMode = "ok";
  });
  await test("An unknown identifier gets the same generic message as a sent one", async () => {
    const r = await requestReset(pool, { identifier: "ZZFPNOBODY", ip: "10.0.0.4" });
    assert(!r.error, JSON.stringify(r));
    assert(/If an account matches/.test(r.message), r.message);
  });
  await test("Email not set up on the server: refused (503), not a fake 'sent'", async () => {
    mailMode = "off";
    const r = await requestReset(pool, { identifier: "ZZFPMAIL", ip: "10.0.0.5" });
    assertEqual(r.status, 503, JSON.stringify(r));
    mailMode = "ok";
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
