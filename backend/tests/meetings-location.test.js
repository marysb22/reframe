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
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

// Meetings: where they happen (migration 051) -- online (link), in person
// (place) or both -- for the ToT, the Master Trainer and the trainee. Old
// clients that send only a link still work. Isolated ZZML fixtures, deleted
// at the end.
const fx = {};
const CODES = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZML%'";
async function cleanup() {
  await pool.query(`DELETE FROM email_outbox WHERE recipient_id IN (${CODES})`).catch(() => {});
  await pool.query(`DELETE FROM notifications WHERE recipient_id IN (${CODES})`);
  await pool.query(`DELETE FROM calendar_events WHERE related_meeting_id IN (SELECT id FROM meetings WHERE supervisor_id IN (${CODES}))`).catch(() => {});
  await pool.query(`DELETE FROM meetings WHERE supervisor_id IN (${CODES})`);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${CODES}) OR student_id IN (${CODES})`);
  await pool.query(`DELETE FROM students WHERE id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${CODES})`);
  await pool.query(`DELETE FROM supervisors WHERE id IN (${CODES})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZML%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZML%'");
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function setup() {
  await cleanup();
  fx.g = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZML Group')")).insertId;
  fx.g2 = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZML Other')")).insertId;
  fx.mt = await cred("ZZMLMT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZML Master', 'primary', ?)", [fx.mt, fx.g]);
  fx.tot = await cred("ZZMLTOT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZML Rana', 'in_training', ?, ?)", [fx.tot, fx.mt, fx.g]);
  fx.mt2 = await cred("ZZMLMT2", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZML Master 2', 'primary', ?)", [fx.mt2, fx.g2]);
  fx.tot2 = await cred("ZZMLTOT2", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZML Other ToT', 'in_training', ?, ?)", [fx.tot2, fx.mt2, fx.g2]);
  for (const k of ["a", "b"]) {
    fx[k] = await cred(`ZZML${k.toUpperCase()}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [fx[k], `ZZML Trainee ${k.toUpperCase()}`, fx.g]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot, fx[k]]);
  }
  fx.tok = { mt: tokenFor(fx.mt, "supervisor"), tot: tokenFor(fx.tot, "supervisor"), tot2: tokenFor(fx.tot2, "supervisor"), a: tokenFor(fx.a, "trainee"), b: tokenFor(fx.b, "trainee") };
}

async function main() {
  const { rows: has } = await pool.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meetings' AND COLUMN_NAME = 'location_type'");
  if (!Number(has[0].n)) { console.log("skipped: migration 051 not applied"); process.exit(0); }
  console.log("Setting up isolated ZZML fixtures...\n");
  await setup();
  const post = (tok, body) => request("POST", "/supervisor/meetings", tok, { title: "ZZML meeting", scheduledAt: "2027-03-10 10:00", durationMinutes: 60, ...body });
  const ids = {};

  console.log("Creating");
  await test("online, the old way (link + platform only): still works, saved as online", async () => {
    const r = await post(fx.tok.tot, { title: "ZZML Online", platform: "zoom", meetingUrl: "https://zoom.us/j/123" });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.locationType, "online", "type");
    assertEqual(r.body.meetingUrl, "https://zoom.us/j/123", "link");
    assertEqual(r.body.locationName, null, "no place");
    ids.online = r.body.id;
  });
  await test("in person: needs a place or an address; link and platform are dropped", async () => {
    let r = await post(fx.tok.tot, { title: "ZZML In person", locationType: "in_person" });
    assertEqual(r.status, 400, "no place");
    assert(/place|address/i.test(r.body.error), r.body.error);
    r = await post(fx.tok.tot, { title: "ZZML In person", locationType: "in_person", locationName: "  Reframe Center ", locationAddress: "Hamra St, Beirut", locationDetails: "2nd floor, Room 3", platform: "zoom", meetingUrl: "https://zoom.us/j/999", studentId: fx.a });
    assertEqual(r.status, 201, r.raw);
    assertEqual(JSON.stringify([r.body.locationType, r.body.locationName, r.body.locationAddress, r.body.locationDetails, r.body.meetingUrl, r.body.platform]),
      JSON.stringify(["in_person", "Reframe Center", "Hamra St, Beirut", "2nd floor, Room 3", null, null]), "stored");
    ids.inPerson = r.body.id;
  });
  await test("address only (Arabic) is enough for in person", async () => {
    const r = await post(fx.tok.tot, { title: "ZZML عنوان", locationType: "in_person", locationAddress: "شارع الحمرا، بيروت" });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.locationAddress, "شارع الحمرا، بيروت", "Arabic address kept exactly");
    ids.arabic = r.body.id;
  });
  await test("hybrid: needs both the link and the place", async () => {
    let r = await post(fx.tok.tot, { locationType: "hybrid", locationName: "Reframe Center" });
    assertEqual(r.status, 400, "no link");
    r = await post(fx.tok.tot, { locationType: "hybrid", platform: "teams", meetingUrl: "https://teams.microsoft.com/l/x" });
    assertEqual(r.status, 400, "no place");
    r = await post(fx.tok.tot, { title: "ZZML Hybrid", locationType: "hybrid", platform: "teams", meetingUrl: "https://teams.microsoft.com/l/x", locationName: "Reframe Center" });
    assertEqual(r.status, 201, r.raw);
    assertEqual(r.body.locationType + "|" + r.body.platform + "|" + r.body.locationName, "hybrid|teams|Reframe Center", "both kept");
    ids.hybrid = r.body.id;
  });
  await test("refused: unknown kind, bad link, missing title, place name too long", async () => {
    assertEqual((await post(fx.tok.tot, { locationType: "phone", locationName: "x" })).status, 400, "kind");
    assertEqual((await post(fx.tok.tot, { platform: "zoom", meetingUrl: "call me" })).status, 400, "link");
    assertEqual((await post(fx.tok.tot, { title: "  ", platform: "zoom", meetingUrl: "https://zoom.us/j/1" })).status, 400, "title");
    assertEqual((await post(fx.tok.tot, { locationType: "in_person", locationName: "x".repeat(256) })).status, 400, "length");
  });

  console.log("\nEditing");
  await test("online -> in person: the link is cleared, the place saved", async () => {
    const r = await request("PUT", `/supervisor/meetings/${ids.online}`, fx.tok.tot, { locationType: "in_person", locationName: "Reframe Center" });
    assertEqual(r.status, 200, r.raw);
    assertEqual(JSON.stringify([r.body.locationType, r.body.meetingUrl, r.body.platform, r.body.locationName]), JSON.stringify(["in_person", null, null, "Reframe Center"]), "switched");
  });
  await test("changing only the title keeps the place, time and duration", async () => {
    const r = await request("PUT", `/supervisor/meetings/${ids.inPerson}`, fx.tok.tot, { title: "ZZML Renamed" });
    assertEqual(r.status, 200, r.raw);
    assertEqual(JSON.stringify([r.body.title, r.body.locationName, r.body.locationDetails, String(r.body.scheduledAt).slice(0, 16), r.body.durationMinutes]),
      JSON.stringify(["ZZML Renamed", "Reframe Center", "2nd floor, Room 3", "2027-03-10 10:00", 60]), "kept");
  });
  await test("in person -> online without a link is refused (nothing changes)", async () => {
    const r = await request("PUT", `/supervisor/meetings/${ids.inPerson}`, fx.tok.tot, { locationType: "online" });
    assertEqual(r.status, 400, r.raw);
    const { rows } = await pool.query("SELECT location_type FROM meetings WHERE id = ?", [ids.inPerson]);
    assertEqual(rows[0].location_type, "in_person", "unchanged");
  });
  await test("the time can be cleared on purpose (null) and stays when left out", async () => {
    let r = await request("PUT", `/supervisor/meetings/${ids.arabic}`, fx.tok.tot, { scheduledAt: null });
    assertEqual(r.body.scheduledAt, null, "cleared");
    r = await request("PUT", `/supervisor/meetings/${ids.hybrid}`, fx.tok.tot, { durationMinutes: 90 });
    assertEqual(String(r.body.scheduledAt).slice(0, 16) + "|" + r.body.durationMinutes, "2027-03-10 10:00|90", "kept time");
  });
  await test("another Group's ToT can't edit or delete it", async () => {
    assertEqual((await request("PUT", `/supervisor/meetings/${ids.hybrid}`, fx.tok.tot2, { title: "x" })).status, 404, "edit");
    assertEqual((await request("DELETE", `/supervisor/meetings/${ids.hybrid}`, fx.tok.tot2)).status, 404, "delete");
  });

  console.log("\nTrainees, Master Trainer, emails");
  await test("trainee sees where each of their meetings is; not a meeting for someone else", async () => {
    const a = await request("GET", "/profile/meetings", fx.tok.a);
    const b = await request("GET", "/profile/meetings", fx.tok.b);
    const m = a.body.meetings.find((x) => x.id === ids.inPerson);
    assert(m, "A sees their in-person meeting");
    assertEqual(JSON.stringify([m.locationType, m.locationName, m.locationAddress, m.locationDetails]), JSON.stringify(["in_person", "Reframe Center", "Hamra St, Beirut", "2nd floor, Room 3"]), "where");
    assert(!b.body.meetings.some((x) => x.id === ids.inPerson), "B does not see A's meeting");
    assert(b.body.meetings.some((x) => x.id === ids.hybrid && x.locationType === "hybrid" && x.meetingUrl), "B sees the caseload hybrid meeting with its link");
  });
  await test("the trainee is notified, and the email says where (place, platform, or both)", async () => {
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND related_entity_type = 'meeting' AND related_entity_id = ?", [fx.a, ids.inPerson]);
    assertEqual(Number(rows[0].n), 1, "in-app notification");
    const loc = require(path.join(__dirname, "..", "src", "utils", "meetingLocation"));
    assertEqual(loc.locationLine({ locationType: "in_person", locationName: "Reframe Center", locationAddress: "Hamra St, Beirut" }, "Zoom"), "Reframe Center, Hamra St, Beirut", "in person");
    assertEqual(loc.locationLine({ locationType: "online" }, "Zoom"), "Zoom", "online");
    assertEqual(loc.locationLine({ locationType: "hybrid", locationName: "Reframe Center" }, "Teams"), "Teams or in person: Reframe Center", "hybrid");
    const { renderEmailTemplate } = require(path.join(__dirname, "..", "src", "utils", "emailTemplates"));
    const out = renderEmailTemplate("newMeeting", { recipientName: "A", meetingTitle: "T", trainerName: "R", where: "Reframe Center, Hamra St, Beirut" });
    assert(/Where:(<\/strong>)? Reframe Center, Hamra St, Beirut/.test(out.text), out.text);
    const old = renderEmailTemplate("newMeeting", { recipientName: "A", meetingTitle: "T", trainerName: "R", platform: "zoom" });
    assert(/Platform:(<\/strong>)? zoom/.test(old.text), "old payloads still render: " + old.text);
  });
  let mtMeeting;
  await test("Master Trainer: an in-person meeting for one ToT; the ToT sees who organized it", async () => {
    const r = await post(fx.tok.mt, { title: "ZZML MT meeting", locationType: "in_person", locationName: "Head office", targetSupervisorId: fx.tot });
    assertEqual(r.status, 201, r.raw);
    mtMeeting = r.body.id;
    const t = await request("GET", "/supervisor/meetings", fx.tok.tot);
    const m = t.body.meetings.find((x) => x.id === mtMeeting);
    assertEqual(m.organizerName + "|" + m.locationName, "ZZML Master|Head office", "ToT view");
    assertEqual((await request("PUT", `/supervisor/meetings/${mtMeeting}`, fx.tok.tot, { title: "x" })).status, 404, "the ToT can't change it");
  });
  await test("Master Trainer's Group list: everything with where, and which ones are theirs", async () => {
    const r = await request("GET", "/master-trainer/meetings", fx.tok.mt);
    assertEqual(r.status, 200, r.raw);
    const mine = r.body.meetings.find((x) => x.id === mtMeeting);
    const tots = r.body.meetings.find((x) => x.id === ids.hybrid);
    assertEqual(Number(mine.is_mine) + "|" + mine.location_name, "1|Head office", "own");
    assertEqual(Number(tots.is_mine) + "|" + tots.location_type, "0|hybrid", "ToT's");
    const r2 = await request("PUT", `/supervisor/meetings/${mtMeeting}`, fx.tok.mt, { locationDetails: "Meeting room B" });
    assertEqual(r2.status, 200, r2.raw);
    assertEqual(r2.body.locationDetails, "Meeting room B", "MT edits own");
  });

  await cleanup();
  const { rows } = await pool.query("SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE 'ZZML%'");
  await test("Fixtures removed", async () => assertEqual(Number(rows[0].n), 0, "leftovers"));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await cleanup(); } catch {} process.exit(1); });
