// How the trainers of a multi-trainer day worked (trainersMode), across
// every session shape: Group Session day, multi-day Session, standalone
// one-trainee session, Master Trainer -> all ToTs and -> one ToT.
//   together   (default, unchanged): day length = the longest trainer
//   separately: day length = the trainers' hours added up
// In both, each trainer is credited with exactly their own hours. Also:
// validation, edits from older pages keep the day's choice, old-style
// duration-only edits, and days saved before the choice existed reading
// back exactly as saved.
//
// Run: node tests/trainers-mode.test.js (dev server running)

const http = require("http");
const jwt = require("jsonwebtoken");
const path = require("path");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000/api";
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
      BASE + urlPath,
      { method, headers: { Authorization: `Bearer ${token}`, ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {}
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const tokenFor = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });
const r2 = (n) => Math.round(Number(n) * 100) / 100;

const fx = { studentIds: [] };
const K = "ZZTMM Karim";
const H = "ZZTMM Habib";

async function cleanup() {
  const ids = "SELECT id FROM user_credentials WHERE member_code LIKE 'ZZTMM%'";
  const groups = "SELECT id FROM trainer_groups WHERE name LIKE 'ZZTMM%'";
  await pool.query(`DELETE FROM session_contributions WHERE occasion_id IN (SELECT id FROM session_occasions WHERE supervisor_id IN (${ids}))
                      OR session_id IN (SELECT id FROM sessions WHERE supervisor_id IN (${ids}))
                      OR tot_occasion_id IN (SELECT id FROM tot_session_occasions WHERE master_trainer_id IN (${ids}))
                      OR tot_session_id IN (SELECT id FROM tot_training_sessions WHERE master_trainer_id IN (${ids}))`);
  await pool.query(`DELETE FROM attendance WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM sessions WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM session_occasions WHERE supervisor_id IN (${ids})`);
  await pool.query(`DELETE FROM session_series WHERE supervisor_id IN (${ids})`);
  await pool.query(`DELETE FROM tot_training_attendance WHERE tot_id IN (${ids})`);
  await pool.query(`DELETE FROM tot_training_sessions WHERE master_trainer_id IN (${ids}) OR tot_id IN (${ids})`);
  await pool.query(`DELETE FROM tot_session_occasions WHERE master_trainer_id IN (${ids})`);
  await pool.query(`DELETE FROM group_guest_trainers WHERE group_id IN (${groups})`);
  await pool.query(`DELETE FROM guest_trainers WHERE owner_group_id IN (${groups})`);
  await pool.query(`DELETE FROM external_trainers WHERE owner_group_id IN (${groups})`);
  await pool.query(`DELETE FROM supervisor_students WHERE supervisor_id IN (${ids}) OR student_id IN (${ids})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (${ids})`);
  await pool.query(`DELETE FROM supervisors WHERE supervisor_type = 'primary' AND id IN (${ids})`);
  await pool.query(`DELETE FROM students WHERE id IN (${ids})`);
  await pool.query("DELETE FROM user_credentials WHERE member_code LIKE 'ZZTMM%'");
  await pool.query("DELETE FROM trainer_groups WHERE name LIKE 'ZZTMM%'");
  await pool.query("DELETE FROM trainer_titles WHERE label LIKE 'ZZTMM%'");
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, role])).insertId;
}
async function setup() {
  await cleanup();
  fx.groupId = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZTMM Group')")).insertId;
  fx.group2Id = (await pool.query("INSERT INTO trainer_groups (name) VALUES ('ZZTMM Other Group')")).insertId;
  fx.mtId = await cred("ZZTMMMT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx.mtId, K, fx.groupId]);
  fx.totId = await cred("ZZTMMTOT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, ?, 'in_training', ?, ?)", [fx.totId, H, fx.mtId, fx.groupId]);
  fx.mt2Id = await cred("ZZTMMMT2", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZTMM Other MT', 'primary', ?)", [fx.mt2Id, fx.group2Id]);
  fx.adminId = await cred("ZZTMMADM", "admin");
  for (let i = 1; i <= 2; i++) {
    const id = await cred(`ZZTMMS${i}`, "trainee");
    fx.studentIds.push(id);
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, `ZZTMM Trainee ${i}`, fx.groupId]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.totId, id, fx.mtId, id]);
  }
  fx.guestId = (await pool.query("INSERT INTO guest_trainers (full_name, name_key, owner_group_id) VALUES ('ZZTMM Guest Lina', 'zztmm guest lina', ?)", [fx.groupId])).insertId;
  await pool.query("INSERT INTO group_guest_trainers (group_id, guest_trainer_id) VALUES (?, ?)", [fx.groupId, fx.guestId]);
  fx.extId = (await pool.query("INSERT INTO external_trainers (full_name, name_key, organization, owner_group_id) VALUES ('ZZTMM External Sami', 'zztmm external sami', 'Uni', ?)", [fx.groupId])).insertId;
  fx.foreignExtId = (await pool.query("INSERT INTO external_trainers (full_name, name_key, owner_group_id) VALUES ('ZZTMM Foreign', 'zztmm foreign', ?)", [fx.group2Id])).insertId;
}
async function markOccasionPresent(occasionId) {
  await pool.query("UPDATE sessions SET status='completed' WHERE occasion_id = ?", [occasionId]);
  const { rows } = await pool.query("SELECT id, student_id, session_date FROM sessions WHERE occasion_id = ?", [occasionId]);
  for (const s of rows) {
    await pool.query("INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, recorded_by) VALUES (?, ?, ?, ?, 'present', ?)", [
      s.student_id,
      fx.mtId,
      s.id,
      s.session_date,
      fx.mtId,
    ]);
  }
}
async function breakdown(token) {
  const res = await request("GET", "/supervisor/me/group-training-breakdown", token);
  const by = {};
  for (const b of res.body.breakdown) {
    const key = b.externalTrainerId ? `e:${b.externalTrainerId}` : b.guestTrainerId ? `g:${b.guestTrainerId}` : `s:${b.supervisorId}`;
    by[key] = b.hours;
  }
  return { by, total: res.body.totalHours };
}
async function contributionsOf(col, id) {
  const { rows } = await pool.query(`SELECT supervisor_id, guest_trainer_id, external_trainer_id, title_code, minutes FROM session_contributions WHERE ${col} = ? ORDER BY sort_order`, [id]);
  return rows;
}
const C = {
  mt: (minutes, titleCode = "master_trainer") => ({ providedBySupervisorId: fx.mtId, titleCode, minutes }),
  tot: (minutes, titleCode = "tot") => ({ providedBySupervisorId: fx.totId, titleCode, minutes }),
  guest: (minutes) => ({ providedByGuestTrainerId: fx.guestId, titleCode: "guest_trainer", minutes }),
  ext: (minutes) => ({ providedByExternalTrainerId: fx.extId, titleCode: "external_trainer", minutes }),
};


const isTogether = (m) => m === "together";

async function main() {
  console.log("Setting up isolated ZZTMM fixtures...\n");
  await setup();
  const mt = tokenFor(fx.mtId, "supervisor");
  const tot = tokenFor(fx.totId, "supervisor");
  const trainee = tokenFor(fx.studentIds[0], "trainee");
  const exp = { [`s:${fx.mtId}`]: 0, [`s:${fx.totId}`]: 0, [`g:${fx.guestId}`]: 0, [`e:${fx.extId}`]: 0 };
  let traineeHours = 0;
  let firstTraineeExtra = 0; // standalone sessions: only the first trainee's
  const check = async (label) => {
    const bd = await breakdown(mt);
    for (const [k, v] of Object.entries(exp)) assertEqual(r2(bd.by[k] || 0), r2(v), `${label}: ${k}`);
    assertEqual(r2(bd.total), r2(Object.values(exp).reduce((a, b) => a + b, 0)), `${label}: trainer total`);
    for (const [i, sid] of fx.studentIds.entries()) {
      const r = await request("GET", `/supervisor/students/${sid}`, tot);
      const t = r.body.progress.hoursByType.find((h) => h.code === "training");
      assertEqual(r2(t ? t.hours : 0), r2(traineeHours + (i === 0 ? firstTraineeExtra : 0)), `${label}: trainee ${sid} hours`);
    }
  };
  const occDuration = async (id) => Number((await pool.query("SELECT duration_minutes FROM session_occasions WHERE id = ?", [id])).rows[0].duration_minutes);
  const attendeeDurations = async (id) =>
    (await pool.query("SELECT DISTINCT duration_minutes FROM sessions WHERE occasion_id = ?", [id])).rows.map((r) => Number(r.duration_minutes)).join(",");
  const minutesOf = async (col, id) => (await contributionsOf(col, id)).map((x) => Number(x.minutes)).join(",");

  console.log("Group Session day: Together (default)");
  let togetherId;
  await test("No choice sent: trainers together, 4h + 3h = a 4h day (same as before)", async () => {
    const res = await request("POST", "/supervisor/session-occasions", tot, {
      sessionType: "training", title: "ZZTMM default", date: "2026-06-01", contributions: [C.mt(240), C.tot(180)],
    });
    assertEqual(res.status, 201, "create");
    togetherId = res.body.occasionId;
    assertEqual(await occDuration(togetherId), 240, "day = longest trainer");
    assertEqual(await attendeeDurations(togetherId), "240", "every trainee row 4h");
    const d = await request("GET", `/supervisor/session-occasions/${togetherId}`, tot);
    assertEqual(d.body.occasion.trainersMode, "together", "reads back as together");
    await markOccasionPresent(togetherId);
    exp[`s:${fx.mtId}`] += 4;
    exp[`s:${fx.totId}`] += 3;
    traineeHours += 4;
    await check("default together");
  });

  await test("Together, both 7h (Hassan and Mahdi teaching the whole day): each 7h, the day 7h", async () => {
    const res = await request("POST", "/supervisor/session-occasions", tot, {
      sessionType: "training", title: "ZZTMM both 7", date: "2026-06-02", trainersMode: "together", contributions: [C.mt(420), C.tot(420)],
    });
    assertEqual(res.status, 201, "create");
    assertEqual(await occDuration(res.body.occasionId), 420, "the day is 7h, not 14h");
    assertEqual(await minutesOf("occasion_id", res.body.occasionId), "420,420", "each trainer keeps the full 7h");
    await markOccasionPresent(res.body.occasionId);
    exp[`s:${fx.mtId}`] += 7;
    exp[`s:${fx.totId}`] += 7;
    traineeHours += 7;
    await check("together 7+7");
  });

  console.log("\nGroup Session day: Separately");
  let sepId;
  await test("Separately, 4h + 3h: the day is 7h, each trainer keeps their own hours", async () => {
    const res = await request("POST", "/supervisor/session-occasions", tot, {
      sessionType: "training", title: "ZZTMM separately", date: "2026-06-03", trainersMode: "separately", contributions: [C.mt(240), C.ext(180)],
    });
    assertEqual(res.status, 201, "create");
    sepId = res.body.occasionId;
    assertEqual(await occDuration(sepId), 420, "day = 4h + 3h");
    assertEqual(await attendeeDurations(sepId), "420", "every trainee row 7h");
    assertEqual(await minutesOf("occasion_id", sepId), "240,180", "trainers keep 4h and 3h");
    const d = await request("GET", `/supervisor/session-occasions/${sepId}`, tot);
    assertEqual(d.body.occasion.trainersMode, "separately", "detail reads back separately");
    const l = await request("GET", "/supervisor/session-occasions", tot);
    assertEqual(l.status, 200, `list (${JSON.stringify(l.body).slice(0, 200)})`);
    assert(l.body.occasions.find((o) => o.id === sepId), `day in list (${l.body.occasions.map((o) => o.id).join(",")})`);
    assertEqual(l.body.occasions.find((o) => o.id === sepId).trainersMode, "separately", "list reads back separately");
    assertEqual(l.body.occasions.find((o) => o.id === togetherId).trainersMode, "together", "the together day stays together");
    await markOccasionPresent(sepId);
    exp[`s:${fx.mtId}`] += 4;
    exp[`e:${fx.extId}`] += 3;
    traineeHours += 7;
    await check("separately 4+3");
  });

  await test("Separately, a 12h training split 6h + 6h: the day is 12h", async () => {
    const res = await request("POST", "/master-trainer/group-sessions", mt, {
      sessionType: "training", title: "ZZTMM 12h split", date: "2026-06-04", trainersMode: "separately", contributions: [C.mt(360), C.guest(360)],
    });
    assertEqual(res.status, 201, "create");
    assertEqual(await occDuration(res.body.occasionId), 720, "12h");
    const mtd = await request("GET", `/master-trainer/group-sessions/${res.body.occasionId}`, mt);
    assertEqual(mtd.status, 200, `MT detail (${JSON.stringify(mtd.body).slice(0, 200)})`);
    assertEqual(mtd.body.occasion.trainersMode, "separately", "Master Trainer detail reads back separately");
    await markOccasionPresent(res.body.occasionId);
    exp[`s:${fx.mtId}`] += 6;
    exp[`g:${fx.guestId}`] += 6;
    traineeHours += 12;
    await check("12h split");
  });

  await test("One trainer: the choice changes nothing (day = that trainer's hours)", async () => {
    const res = await request("POST", "/supervisor/session-occasions", tot, {
      sessionType: "training", title: "ZZTMM solo", date: "2026-06-05", trainersMode: "separately", contributions: [C.tot(90)],
    });
    assertEqual(res.status, 201, "create");
    assertEqual(await occDuration(res.body.occasionId), 90, "1.5h");
    const d = await request("GET", `/supervisor/session-occasions/${res.body.occasionId}`, tot);
    assertEqual(d.body.occasion.trainersMode, "together", "a one-trainer day has nothing to choose");
    await pool.query("DELETE FROM session_contributions WHERE occasion_id = ?", [res.body.occasionId]);
    await pool.query("DELETE FROM sessions WHERE occasion_id = ?", [res.body.occasionId]);
    await pool.query("DELETE FROM session_occasions WHERE id = ?", [res.body.occasionId]);
  });

  await test("A wrong choice is refused and nothing is written", async () => {
    const before = Number((await pool.query("SELECT COUNT(*) AS n FROM session_occasions WHERE supervisor_id IN (?, ?)", [fx.mtId, fx.totId])).rows[0].n);
    for (const bad of ["both", "SUM", 1, true, { x: 1 }]) {
      const res = await request("POST", "/supervisor/session-occasions", tot, {
        sessionType: "training", date: "2026-06-06", trainersMode: bad, contributions: [C.mt(60), C.tot(60)],
      });
      assertEqual(res.status, 400, `rejected ${JSON.stringify(bad)}`);
    }
    const res = await request("POST", "/master-trainer/group-sessions", mt, {
      sessionType: "training", days: [{ date: "2026-06-07", trainersMode: "both", contributions: [C.mt(60), C.tot(60)] }],
    });
    assertEqual(res.status, 400, "rejected on a multi-day day too");
    const after = Number((await pool.query("SELECT COUNT(*) AS n FROM session_occasions WHERE supervisor_id IN (?, ?)", [fx.mtId, fx.totId])).rows[0].n);
    assertEqual(after, before, "no day written");
  });

  console.log("\nEditing a day");
  await test("Switch Separately -> Together: the day goes back to the longest trainer", async () => {
    const res = await request("PUT", `/supervisor/session-occasions/${sepId}`, tot, {
      date: "2026-06-03", trainersMode: "together", contributions: [C.mt(240), C.ext(180)],
    });
    assertEqual(res.status, 200, "edit");
    assertEqual(await occDuration(sepId), 240, "4h");
    assertEqual(await attendeeDurations(sepId), "240", "every trainee row follows");
    assertEqual(await minutesOf("occasion_id", sepId), "240,180", "trainers' own hours untouched");
    traineeHours -= 3;
    await check("switched to together");
  });

  await test("Switch Together -> Separately again", async () => {
    const res = await request("PUT", `/supervisor/session-occasions/${sepId}`, tot, {
      date: "2026-06-03", trainersMode: "separately", contributions: [C.mt(240), C.ext(180)],
    });
    assertEqual(res.status, 200, "edit");
    assertEqual(await occDuration(sepId), 420, "7h");
    traineeHours += 3;
    await check("switched back");
  });

  await test("An edit from an older page (no choice sent) keeps the day Separately", async () => {
    const res = await request("PUT", `/supervisor/session-occasions/${sepId}`, tot, {
      date: "2026-06-03", contributions: [C.mt(240), C.ext(120)],
    });
    assertEqual(res.status, 200, "edit");
    assertEqual(await occDuration(sepId), 360, "4h + 2h, still added up");
    const d = await request("GET", `/supervisor/session-occasions/${sepId}`, tot);
    assertEqual(d.body.occasion.trainersMode, "separately", "still separately");
    exp[`e:${fx.extId}`] -= 1;
    traineeHours -= 1;
    await check("older page edit");
  });

  await test("An edit from an older page keeps a Together day Together", async () => {
    const res = await request("PUT", `/supervisor/session-occasions/${togetherId}`, tot, {
      date: "2026-06-01", contributions: [C.mt(240), C.tot(120)],
    });
    assertEqual(res.status, 200, "edit");
    assertEqual(await occDuration(togetherId), 240, "still the longest");
    exp[`s:${fx.totId}`] -= 1;
    await check("older page edit together");
  });

  await test("Old-style duration-only edits on a Separately day: same total is fine, another total is refused", async () => {
    const ok = await request("PUT", `/supervisor/session-occasions/${sepId}`, tot, { date: "2026-06-03", durationMinutes: 360, title: "ZZTMM separately (renamed)" });
    assertEqual(ok.status, 200, `same total -> fine (${JSON.stringify(ok.body)})`);
    assertEqual(await occDuration(sepId), 360, "day unchanged");
    assertEqual(await minutesOf("occasion_id", sepId), "240,120", "trainers kept");
    const bad = await request("PUT", `/supervisor/session-occasions/${sepId}`, tot, { date: "2026-06-03", durationMinutes: 240 });
    assertEqual(bad.status, 400, "another total -> 400");
    assertEqual(await occDuration(sepId), 360, "still 6h");
  });

  console.log("\nMulti-day Session");
  let seriesId;
  await test("Each day keeps its own choice: day 1 separately (3h), day 2 together (2h)", async () => {
    const res = await request("POST", "/master-trainer/group-sessions", mt, {
      sessionType: "training", title: "ZZTMM multi-day",
      days: [
        { date: "2026-06-10", trainersMode: "separately", contributions: [C.mt(120), C.tot(60)] },
        { date: "2026-06-11", trainersMode: "together", contributions: [C.mt(120), C.ext(60)] },
      ],
    });
    assertEqual(res.status, 201, `create (${JSON.stringify(res.body)})`);
    seriesId = res.body.seriesId;
    const { rows } = await pool.query("SELECT id, duration_minutes FROM session_occasions WHERE series_id = ? ORDER BY session_date", [seriesId]);
    assertEqual(rows.map((r) => Number(r.duration_minutes)).join(","), "180,120", "3h and 2h");
    for (const r of rows) await markOccasionPresent(r.id);
    exp[`s:${fx.mtId}`] += 2 + 2;
    exp[`s:${fx.totId}`] += 1;
    exp[`e:${fx.extId}`] += 1;
    traineeHours += 3 + 2;
    await check("multi-day");
    const detail = await request("GET", `/master-trainer/group-session-series/${seriesId}`, mt);
    assertEqual(detail.body.days.map((d) => d.trainersMode).join(","), "separately,together", "series detail reads back each day");
  });

  await test("Edit the series: switch day 2 to Separately; day 1 (no choice sent) stays Separately", async () => {
    const detail = await request("GET", `/master-trainer/group-session-series/${seriesId}`, mt);
    const days = detail.body.days.map((d) => ({
      occasionId: d.occasionId,
      date: String(d.date).slice(0, 10),
      contributions: d.contributions.map((c) => ({ providedBySupervisorId: c.supervisorId, providedByGuestTrainerId: c.guestTrainerId, providedByExternalTrainerId: c.externalTrainerId, titleCode: c.titleCode, minutes: c.minutes })),
    }));
    days[1].trainersMode = "separately";
    const res = await request("PUT", `/master-trainer/group-session-series/${seriesId}`, mt, { sessionType: "training", title: "ZZTMM multi-day", days });
    assertEqual(res.status, 200, `edit (${JSON.stringify(res.body)})`);
    const { rows } = await pool.query("SELECT duration_minutes FROM session_occasions WHERE series_id = ? ORDER BY session_date", [seriesId]);
    assertEqual(rows.map((r) => Number(r.duration_minutes)).join(","), "180,180", "day 1 still 3h, day 2 now 2h + 1h");
    traineeHours += 1;
    await check("series edit");
  });

  console.log("\nStandalone one-trainee session");
  let soloId;
  await test("Separately on a standalone session: 2h + 1h = 3h; each trainer their own hours", async () => {
    const res = await request("POST", `/supervisor/students/${fx.studentIds[0]}/records`, tot, {
      recordType: "training_session", title: "ZZTMM standalone", date: "2026-06-15", attendanceStatus: "present",
      trainersMode: "separately", contributions: [C.tot(120), C.guest(60)],
    });
    assertEqual(res.status, 201, `create (${JSON.stringify(res.body)})`);
    const { rows } = await pool.query("SELECT id, duration_minutes FROM sessions WHERE title = 'ZZTMM standalone'");
    soloId = rows[0].id;
    assertEqual(Number(rows[0].duration_minutes), 180, "3h");
    exp[`s:${fx.totId}`] += 2;
    exp[`g:${fx.guestId}`] += 1;
    firstTraineeExtra += 3;
    await check("standalone");
  });

  await test("The trainee's history reads it back as Separately", async () => {
    const recs = await request("GET", "/profile/records", trainee);
    assertEqual(recs.status, 200, `trainee records (${JSON.stringify(recs.body).slice(0, 200)})`);
    const rec = recs.body.records.find((r) => r.title === "ZZTMM standalone");
    assertEqual(rec.trainersMode, "separately", "trainee history");
    const acts = await request("GET", "/supervisor/activities?pageSize=100", tot);
    assertEqual(acts.status, 200, "ToT activities");
    const row = acts.body.activities.find((a) => a.kind === "single" && a.id === soloId);
    assert(row, "the session is in the ToT's activities");
    assertEqual(row.trainersMode, "separately", "ToT's activities list (what the edit form opens with)");
  });

  await test("Edit without a choice keeps Separately; switching to Together gives the longest", async () => {
    const keep = await request("PUT", `/supervisor/records/training_session/${soloId}`, tot, { contributions: [C.tot(120), C.guest(30)] });
    assertEqual(keep.status, 200, `edit (${JSON.stringify(keep.body)})`);
    let d = Number((await pool.query("SELECT duration_minutes FROM sessions WHERE id = ?", [soloId])).rows[0].duration_minutes);
    assertEqual(d, 150, "2h + 0.5h");
    const sw = await request("PUT", `/supervisor/records/training_session/${soloId}`, tot, { trainersMode: "together", contributions: [C.tot(120), C.guest(30)] });
    assertEqual(sw.status, 200, "switch");
    d = Number((await pool.query("SELECT duration_minutes FROM sessions WHERE id = ?", [soloId])).rows[0].duration_minutes);
    assertEqual(d, 120, "2h, the longest");
    exp[`g:${fx.guestId}`] -= 0.5;
    firstTraineeExtra -= 1; // 3h -> 2h
    await check("standalone edits");
  });

  console.log("\nToT sessions (Master Trainer -> ToTs)");
  await test("All-ToTs session Separately: 2h + 1h = 3h, read back as Separately", async () => {
    const res = await request("POST", "/master-trainer/group-tot-sessions", mt, {
      title: "ZZTMM ToT day", date: "2026-06-20", trainersMode: "separately", contributions: [C.mt(120), C.ext(60)],
    });
    assertEqual(res.status, 201, "create");
    const { rows } = await pool.query("SELECT duration_minutes FROM tot_session_occasions WHERE id = ?", [res.body.occasionId]);
    assertEqual(Number(rows[0].duration_minutes), 180, "3h");
    const { rows: ts } = await pool.query("SELECT DISTINCT duration_minutes FROM tot_training_sessions WHERE occasion_id = ?", [res.body.occasionId]);
    assertEqual(ts.map((r) => Number(r.duration_minutes)).join(","), "180", "each ToT's row 3h");
    const d = await request("GET", `/master-trainer/group-tot-sessions/${res.body.occasionId}`, mt);
    assertEqual(d.body.occasion.trainersMode, "separately", "detail");
    const l = await request("GET", "/master-trainer/group-tot-sessions", mt);
    assertEqual(l.body.occasions.find((o) => o.id === res.body.occasionId).trainersMode, "separately", "list");
  });

  await test("All-ToTs session with no choice stays Together (longest)", async () => {
    const res = await request("POST", "/master-trainer/group-tot-sessions", mt, { title: "ZZTMM ToT together", date: "2026-06-21", contributions: [C.mt(120), C.ext(60)] });
    assertEqual(res.status, 201, "create");
    const { rows } = await pool.query("SELECT duration_minutes FROM tot_session_occasions WHERE id = ?", [res.body.occasionId]);
    assertEqual(Number(rows[0].duration_minutes), 120, "2h");
  });

  await test("One-ToT session: Separately, edit without a choice keeps it, then switch to Together", async () => {
    const res = await request("POST", `/master-trainer/tots/${fx.totId}/sessions`, mt, {
      date: "2026-06-22", attendanceStatus: "present", trainersMode: "separately", contributions: [C.mt(60), C.guest(30)],
    });
    assertEqual(res.status, 201, "create");
    assertEqual(res.body.durationMinutes, 90, "1h + 0.5h");
    const keep = await request("PUT", `/master-trainer/tots/${fx.totId}/sessions/${res.body.id}`, mt, { contributions: [C.mt(60), C.guest(60)] });
    assertEqual(keep.status, 200, "edit");
    let d = Number((await pool.query("SELECT duration_minutes FROM tot_training_sessions WHERE id = ?", [res.body.id])).rows[0].duration_minutes);
    assertEqual(d, 120, "still added up: 1h + 1h");
    const hist = await request("GET", `/master-trainer/tots/${fx.totId}/sessions`, mt);
    assertEqual(hist.body.sessions.find((x) => x.id === res.body.id).trainersMode, "separately", "history reads back");
    const same = await request("PUT", `/master-trainer/tots/${fx.totId}/sessions/${res.body.id}`, mt, { durationMinutes: 120, title: "ZZTMM renamed" });
    assertEqual(same.status, 200, "old-style edit with the same total -> fine");
    const bad = await request("PUT", `/master-trainer/tots/${fx.totId}/sessions/${res.body.id}`, mt, { durationMinutes: 60 });
    assertEqual(bad.status, 400, "old-style edit with another total -> 400");
    const sw = await request("PUT", `/master-trainer/tots/${fx.totId}/sessions/${res.body.id}`, mt, { trainersMode: "together", contributions: [C.mt(60), C.guest(60)] });
    assertEqual(sw.status, 200, "switch");
    d = Number((await pool.query("SELECT duration_minutes FROM tot_training_sessions WHERE id = ?", [res.body.id])).rows[0].duration_minutes);
    assertEqual(d, 60, "together: 1h");
  });

  console.log("\nDays saved before this choice existed");
  await test("An earlier day reads back exactly as it was saved, and listing it changes nothing", async () => {
    // Saved straight into the database the way earlier versions did: a
    // longest-trainer day and a day whose length was the sum.
    const mk = async (date, duration, mins) => {
      const id = (await pool.query(
        "INSERT INTO session_occasions (supervisor_id, session_type, title, session_date, duration_minutes, provided_by_supervisor_id) VALUES (?, 'training', 'ZZTMM legacy', ?, ?, ?)",
        [fx.mtId, date, duration, fx.mtId]
      )).insertId;
      for (const [i, m] of mins.entries()) {
        await pool.query("INSERT INTO session_contributions (occasion_id, supervisor_id, minutes, sort_order) VALUES (?, ?, ?, ?)", [id, i === 0 ? fx.mtId : fx.totId, m, i]);
      }
      return id;
    };
    const a = await mk("2026-01-05", 120, [120, 60]);
    const b = await mk("2026-01-06", 180, [120, 60]);
    const da = await request("GET", `/master-trainer/group-sessions/${a}`, mt);
    const db = await request("GET", `/master-trainer/group-sessions/${b}`, mt);
    assertEqual(da.body.occasion.trainersMode, "together", "longest-trainer day -> together");
    assertEqual(db.body.occasion.trainersMode, "separately", "summed day -> separately");
    assertEqual(await occDuration(a), 120, "unchanged");
    assertEqual(await occDuration(b), 180, "unchanged");
  });

  console.log("\nCleaning up ZZTMM fixtures...");
  await cleanup();
  const passed = results.filter((r) => r.ok).length;
  console.log("\n" + "=".repeat(60));
  console.log(`${passed}/${results.length} passed`);
  console.log("=".repeat(60));
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (err) => {
  console.error("Test run crashed:", err);
  try {
    await cleanup();
  } catch {}
  process.exit(1);
});
