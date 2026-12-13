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
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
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
const { hashPassword } = require(path.join(__dirname, "..", "src", "utils", "authUtils"));
const al = require(path.join(__dirname, "..", "src", "utils", "activityLog"));

// "Your activity" in Settings (GET /api/profile/activity-log): the devices
// that signed in (each once, this one marked) and your own changes; pages;
// only your own.
// Isolated ZZAL fixtures, all removed at the end.
const UA = {
  winChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  samsung: "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  macFirefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:132.0) Gecko/20100101 Firefox/132.0",
  androidTab: "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  iosChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
};
const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZAL%'";
async function cleanup() {
  await pool.query(`DELETE FROM master_trainer_group_accounts WHERE account_id IN (${CODES}) OR owner_id IN (${CODES})`).catch(() => {});
  await pool.query(`DELETE FROM meetings WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZAL%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZAL%'");
}
function login(code, password, ua) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ memberCode: code, password });
    const req = http.request(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "User-Agent": ua } }, (res) => {
      let raw = ""; res.on("data", (c) => (raw += c)); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw || "null") }));
    });
    req.on("error", reject); req.write(payload); req.end();
  });
}
const audit = (actor, action, type, entity, at, newValues) => pool.query(
  "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  [actor, action, type, entity, newValues ? JSON.stringify(newValues) : null, at]);
const log = (tok, q = "") => request("GET", "/profile/activity-log" + q, tok);
function logWithUa(tok, ua) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + "/api/profile/activity-log", { headers: { Authorization: `Bearer ${tok}`, "User-Agent": ua } }, (res) => { let raw = ""; res.on("data", (c) => (raw += c)); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) })); });
    req.on("error", reject); req.end();
  });
}

async function main() {
  console.log("Setting up isolated ZZAL fixtures...\n");
  await cleanup();
  const hash = await hashPassword("ZZal-pass-123");
  const cred = async (code, role) => (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, ?, ?, 'active', FALSE)", [code, hash, role])).insertId;
  fx.a = await cred("ZZALA", "trainee"); await pool.query("INSERT INTO students (id, full_name) VALUES (?, 'ZZAL Amal')", [fx.a]);
  fx.b = await cred("ZZALB", "trainee"); await pool.query("INSERT INTO students (id, full_name) VALUES (?, 'ZZAL Bilal')", [fx.b]);
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZAL Group')")).insertId;
  fx.g2 = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZAL Second Group')")).insertId;
  fx.mt = await cred("ZZALMT", "supervisor"); await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZAL Master', 'primary', ?)", [fx.mt, fx.g]);
  fx.mt2 = await cred("ZZALMT2", "supervisor"); await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZAL Master', 'primary', ?)", [fx.mt2, fx.g2]);

  console.log("Your devices");
  let tokA1, tokA2;
  await test("signing in records the browser; the token knows which sign-in it is", async () => {
    const r = await login("ZZALA", "ZZal-pass-123", UA.winChrome);
    assertEqual(r.status, 200, JSON.stringify(r.body));
    tokA1 = r.body.token;
    const sid = jwt.decode(tokA1).sid;
    assert(sid, "sid in token");
    const { rows } = await pool.query("SELECT action, actor_id, JSON_UNQUOTE(JSON_EXTRACT(new_values, '$.userAgent')) AS ua FROM audit_logs WHERE id = ?", [sid]);
    assertEqual(rows[0].action + "|" + rows[0].actor_id + "|" + rows[0].ua, `login|${fx.a}|${UA.winChrome}`, "row");
  });
  await test("each device shows ONCE with its last sign-in, however many times it signed in", async () => {
    for (let i = 0; i < 6; i++) tokA2 = (await login("ZZALA", "ZZal-pass-123", UA.iphone)).body.token;
    const r = await log(tokA1);
    assertEqual(r.status, 200, JSON.stringify(r.body));
    assertEqual(JSON.stringify(r.body.devices.map((d) => [d.name, d.type, !!d.current])), JSON.stringify([["Chrome on Windows", "desktop", true], ["Safari on iPhone", "mobile", false]]), "two devices, this one first");
    assert(r.body.devices[1].lastAt, "last sign-in time of the phone");
    const r2 = await log(tokA2);
    assertEqual(r2.body.devices.map((d) => d.name + (d.current ? "*" : "")).join(","), "Safari on iPhone*,Chrome on Windows", "from the phone, the phone is this device");
  });
  await test("sign-ins are never listed one by one in your changes", async () => {
    const r = await log(tokA1);
    assert(!r.body.items.some((x) => x.text === "Signed in"), JSON.stringify(r.body.items.map((x) => x.text)));
  });
  await test("old sign-ins (no device recorded) and ones older than 30 days are left out", async () => {
    await audit(fx.a, "login", "user_credentials", fx.a, "2026-01-05 09:00:00", { userAgent: UA.macFirefox });
    const { insertId } = await audit(fx.a, "login", "user_credentials", fx.a, new Date(Date.now() - 864e5).toISOString().slice(0, 19).replace("T", " "));
    assert(insertId, "row");
    const r = await log(tokA1);
    assertEqual(r.body.devices.length, 2, JSON.stringify(r.body.devices));
  });
  await test("a session from before devices were recorded: this browser is still shown as This device", async () => {
    const tok = jwt.sign({ id: fx.mt, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" }); // no sid, no sign-ins
    const r = await logWithUa(tok, UA.edge);
    assertEqual(JSON.stringify(r.body.devices), JSON.stringify([{ name: "Edge on Windows", type: "desktop", lastAt: null, current: true }]), "this device");
  });
  await test("the raw browser string and stored values never leave the server", async () => {
    const r = await request("GET", "/profile/activity-log", tokA1);
    assert(!/Mozilla|AppleWebKit|new_values|old_values|userAgent/.test(r.raw), r.raw.slice(0, 300));
  });

  console.log("\nYour changes");
  await test("changes read as sentences, with what they were about", async () => {
    const mid = (await pool.query("INSERT INTO meetings (supervisor_id, title, platform, meeting_url, scheduled_at) VALUES (?, 'ZZAL Calibration', 'zoom', 'https://zoom.us/j/1', '2027-01-10 10:00:00')", [fx.mt])).insertId;
    await audit(fx.mt, "meeting scheduled", "meetings", mid, "2026-12-01 10:00:00");
    await audit(fx.mt, "trainee_status_updated", "students", fx.a, "2026-12-01 10:05:00", { status: "paused" });
    await audit(fx.mt, "profile_updated", "supervisors", fx.mt, "2026-12-01 10:10:00");
    await audit(fx.mt, "password_changed", "user_credentials", fx.mt, "2026-12-01 10:15:00");
    await audit(fx.mt, "some_future_action", "x", 1, "2026-12-01 10:20:00");
    const tok = jwt.sign({ id: fx.mt, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" });
    const r = await log(tok);
    const by = (t) => r.body.items.find((x) => x.text === t);
    assertEqual(by("Scheduled a meeting").subject, "ZZAL Calibration", "meeting title");
    assertEqual(by("Changed a trainee's status").subject, "ZZAL Amal", "trainee name");
    assert(by("Updated your profile") && !by("Updated your profile").subject, "own profile, no name");
    assertEqual(by("Changed your password").kind, "security", "security changes stay in the list");
    assert(by("Some future action"), "unknown actions still read as words");
    assert(!JSON.stringify(r.body).includes("paused"), "stored values are not sent");
  });
  await test("a Master Trainer's other Group account is the same person: one history", async () => {
    await pool.query("INSERT INTO master_trainer_group_accounts (account_id, owner_id) VALUES (?, ?)", [fx.mt2, fx.mt]);
    await audit(fx.mt, "switched_group", "user_credentials", fx.mt2, "2026-12-02 08:00:00");
    await audit(fx.mt2, "meeting deleted", "meetings", 999999999, "2026-12-02 08:05:00");
    for (const id of [fx.mt, fx.mt2]) {
      const r = await log(jwt.sign({ id, role: "supervisor" }, cfg.jwtSecret, { expiresIn: "1h" }));
      const texts = r.body.items.map((x) => x.text);
      assert(texts.includes("Deleted a meeting") && texts.includes("Scheduled a meeting"), `account ${id}: ${texts}`);
      assert(!texts.includes("Switched to another Group"), "switching Group is not a change");
    }
  });

  console.log("\nLong histories and privacy");
  await test("pages of 20, newest first, nothing missed or repeated (even same-second entries)", async () => {
    const vals = [];
    for (let i = 0; i < 75; i++) vals.push([fx.b, "assignment_submitted", "assignment_submissions", i, `2026-11-${String(1 + Math.floor(i / 5)).padStart(2, "0")} 12:00:00`]);
    await pool.query("INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, created_at) VALUES ?", [vals]);
    const tok = jwt.sign({ id: fx.b, role: "trainee" }, cfg.jwtSecret, { expiresIn: "1h" });
    const seen = []; let next = null; const sizes = []; let devicesOnLater = false;
    do {
      const r = await log(tok, next ? "?before=" + encodeURIComponent(next) : "");
      if (next && r.body.devices) devicesOnLater = true;
      sizes.push(r.body.items.length); seen.push(...r.body.items); next = r.body.next;
    } while (next && sizes.length < 10);
    assertEqual(sizes.join(","), "20,20,20,15", "page sizes");
    assertEqual(new Set(seen.map((x) => x.id)).size, 75, "all distinct");
    assert(seen.every((x, i) => i === 0 || seen[i - 1].at > x.at || (seen[i - 1].at === x.at && seen[i - 1].id > x.id)), "newest first");
    assert(!devicesOnLater, "devices only with the first page");
  });
  await test("only your own: someone else's activity never shows", async () => {
    const tok = jwt.sign({ id: fx.b, role: "trainee" }, cfg.jwtSecret, { expiresIn: "1h" });
    const r = await request("GET", `/profile/activity-log?userId=${fx.a}&actorId=${fx.a}`, tok);
    assertEqual(r.body.devices.length, 0, "A's devices are not B's");
    assert(r.body.items.every((x) => x.text === "Submitted an assignment"), "ids in the URL are ignored");
    assertEqual((await request("GET", "/profile/activity-log")).status, 401, "signed out");
  });
  await test("a bad cursor is ignored safely", async () => {
    const tok = jwt.sign({ id: fx.b, role: "trainee" }, cfg.jwtSecret, { expiresIn: "1h" });
    assertEqual((await log(tok, "?before=" + encodeURIComponent("'; DROP TABLE x; --"))).body.items.length, 20, "cursor ignored");
  });
  await test("device names for common browsers", async () => {
    const n = (k) => al.deviceOf(UA[k]);
    assertEqual(JSON.stringify(["edge", "samsung", "ipad", "macFirefox", "androidTab", "iosChrome"].map((k) => `${n(k).name}/${n(k).type}`)),
      JSON.stringify(["Edge on Windows/desktop", "Samsung Internet on Android/mobile", "Safari on iPad/tablet", "Firefox on Mac/desktop", "Chrome on Android/tablet", "Chrome on iPhone/mobile"]), "names");
    assertEqual(al.deviceOf(""), null, "none");
  });

  await cleanup();
  const { rows } = await pool.query("SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE 'ZZAL%'");
  await test("Fixtures removed", async () => assertEqual(Number(rows[0].n), 0, "leftovers"));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await cleanup(); } catch {} process.exit(1); });
