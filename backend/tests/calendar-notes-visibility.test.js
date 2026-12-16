// Calendar notes reach the people they are for -- one rule
// (calendarQuery.noteVisibility) behind every Calendar, the dashboards'
// "Notes this week" box and the notifications:
//   - a Master Trainer's note for everyone -> every trainee AND every ToT of
//     the Group (a trainee doesn't need to be linked to anyone);
//   - a note for one trainee -> that trainee (and, from a Master Trainer,
//     the Group's ToTs), nobody else;
//   - a ToT's note for everyone -> the trainees of the Group;
//   - nothing crosses into another Group; a ToT reads a Master Trainer's
//     note but can't change it.
// Real HTTP API + DB on isolated ZZCNV fixtures (no e-mail addresses, so no
// mail can go anywhere), removed at the end.
//
// Run: node tests/calendar-notes-visibility.test.js (dev server running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000/api";
const P = "ZZCNV";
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
function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(BASE + urlPath, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => { let json = null; try { json = raw ? JSON.parse(raw) : null; } catch {} resolve({ status: res.statusCode, body: json }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const day = (off) => { const d = new Date(); d.setDate(d.getDate() + off); return ymd(d); };

const fx = {};
async function wipe() {
  const { rows } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query("DELETE FROM calendar_events WHERE owner_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM email_outbox WHERE recipient_id IN (?)", [ids]).catch(() => {});
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]).catch(() => {});
    await pool.query("DELETE FROM supervisor_students WHERE student_id IN (?) OR supervisor_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    // ToTs first (they point at their Master Trainer), then the Master Trainers.
    await pool.query("DELETE FROM supervisors WHERE id IN (?) AND supervisor_type = 'in_training'", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}
async function user(code, role) {
  const r = await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [`${P}${code}`, role]);
  return r.insertId;
}
async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other')`)).insertId;
  fx.mt = await user("MT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx.mt, `${P} Mona`, fx.g]);
  fx.tot = await user("TOT", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id, primary_supervisor_id) VALUES (?, ?, 'in_training', ?, ?)", [fx.tot, `${P} Tarek`, fx.g, fx.mt]);
  fx.mt2 = await user("MT2", "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [fx.mt2, `${P} Other MT`, fx.g2]);
  // A is linked to nobody (the gap that hid notes before), B to the ToT, C in the other Group.
  fx.a = await user("A", "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [fx.a, `${P} Aya`, fx.g]);
  fx.b = await user("B", "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [fx.b, `${P} Bassel`, fx.g]);
  await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [fx.tot, fx.b]);
  fx.c = await user("C", "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [fx.c, `${P} Carl`, fx.g2]);
  fx.T = { mt: tok(fx.mt, "supervisor"), tot: tok(fx.tot, "supervisor"), mt2: tok(fx.mt2, "supervisor"), a: tok(fx.a, "trainee"), b: tok(fx.b, "trainee"), c: tok(fx.c, "trainee") };
}

(async () => {
  await setup();
  const start = day(-3), end = day(10);
  const titles = (list) => (list || []).map((n) => n.title).sort().join(",");
  const notified = async (noteId) => (await pool.query("SELECT recipient_id FROM notifications WHERE related_entity_type = 'calendar_event' AND related_entity_id = ? ORDER BY recipient_id", [noteId])).rows.map((r) => Number(r.recipient_id));

  console.log("\nWriting notes");
  await test("a Master Trainer, a ToT and another Group's Master Trainer write notes", async () => {
    const r1 = await api("POST", "/master-trainer/calendar-events", fx.T.mt, { title: `${P} Group meeting`, description: "Bring your case notes.\nRoom 2.", date: day(2), time: "10:30" });
    const r2 = await api("POST", "/master-trainer/calendar-events", fx.T.mt, { title: `${P} For Aya`, description: "Your evaluation is ready.", date: day(3), studentId: fx.a });
    const r3 = await api("POST", "/supervisor/calendar-events", fx.T.tot, { title: `${P} From Tarek`, date: day(4) });
    const r4 = await api("POST", "/master-trainer/calendar-events", fx.T.mt2, { title: `${P} Other group`, date: day(2) });
    [r1, r2, r3, r4].forEach((r, i) => eq(r.status, 201, `note ${i + 1}: ${JSON.stringify(r.body)}`));
    fx.n = { group: r1.body.id, aya: r2.body.id, tarek: r3.body.id, other: r4.body.id };
  });

  console.log("\nWho sees what (Calendar)");
  await test("Aya (linked to nobody) sees the Group note, her own note and the ToT's Group note -- not the other Group's", async () => {
    const r = await api("GET", `/profile/calendar-events?start=${start}&end=${end}`, fx.T.a);
    eq(r.status, 200, "status");
    eq(titles(r.body.events), [`${P} For Aya`, `${P} From Tarek`, `${P} Group meeting`].sort().join(","), "Aya");
    const g = r.body.events.find((e) => e.title === `${P} Group meeting`);
    eq(g.description + "|" + g.time + "|" + g.by, `Bring your case notes.\nRoom 2.|10:30|${P} Mona`, "the whole note: text, time, who wrote it");
  });
  await test("Bassel sees the Group notes but not Aya's own note", async () => {
    const r = await api("GET", `/profile/calendar-events?start=${start}&end=${end}`, fx.T.b);
    eq(titles(r.body.events), [`${P} From Tarek`, `${P} Group meeting`].sort().join(","), "Bassel");
  });
  await test("Carl (other Group) sees only his Group's note", async () => {
    const r = await api("GET", `/profile/calendar-events?start=${start}&end=${end}`, fx.T.c);
    eq(titles(r.body.events), `${P} Other group`, "Carl");
  });
  await test("the ToT sees his own note + his Master Trainer's notes (read-only), not the other Group's", async () => {
    const r = await api("GET", `/supervisor/calendar-events?start=${start}&end=${end}`, fx.T.tot);
    eq(r.status, 200, "status");
    eq(titles(r.body.events), [`${P} For Aya`, `${P} From Tarek`, `${P} Group meeting`].sort().join(","), "ToT");
    const byTitle = Object.fromEntries(r.body.events.map((e) => [e.title, e]));
    eq(byTitle[`${P} From Tarek`].canEdit, true, "his own: editable");
    eq(byTitle[`${P} Group meeting`].canEdit, false, "the Master Trainer's: read-only");
    eq(byTitle[`${P} Group meeting`].by, `${P} Mona`, "with who wrote it");
  });
  await test("...and he can't change or delete the Master Trainer's note", async () => {
    const put = await api("PUT", `/supervisor/calendar-events/${fx.n.group}`, fx.T.tot, { title: "hacked", date: day(2) });
    const del = await api("DELETE", `/supervisor/calendar-events/${fx.n.group}`, fx.T.tot);
    assert(put.status >= 400 && del.status >= 400, `put ${put.status}, delete ${del.status}`);
    const { rows } = await pool.query("SELECT title FROM calendar_events WHERE id = ?", [fx.n.group]);
    eq(rows[0] && rows[0].title, `${P} Group meeting`, "unchanged");
  });
  await test("the Master Trainer still sees every note of her Group (and not the other Group's)", async () => {
    const r = await api("GET", `/master-trainer/calendar-events?start=${start}&end=${end}`, fx.T.mt);
    eq(titles(r.body.events), [`${P} For Aya`, `${P} From Tarek`, `${P} Group meeting`].sort().join(","), "MT");
  });

  console.log("\nDashboards: Notes this week");
  await test("Aya's dashboard lists the 3 notes written for her, each with its day", async () => {
    const r = await api("GET", "/profile/weekly-notes", fx.T.a);
    eq(r.status, 200, "status");
    const cal = r.body.notes.filter((n) => n.kind === "calendar");
    eq(cal.map((n) => n.title).sort().join(","), [`${P} For Aya`, `${P} From Tarek`, `${P} Group meeting`].sort().join(","), "calendar notes");
    const g = cal.find((n) => n.title === `${P} Group meeting`);
    eq(g.noteDate + "|" + g.noteTime + "|" + g.by + "|" + g.text, `${day(2)}|10:30|${P} Mona|Bring your case notes.\nRoom 2.`, "details");
    eq(cal.find((n) => n.title === `${P} For Aya`).forOne, true, "marked as just for her");
  });
  await test("the ToT's dashboard lists his Master Trainer's notes, not his own", async () => {
    const r = await api("GET", "/profile/weekly-notes", fx.T.tot);
    eq(r.body.notes.filter((n) => n.kind === "calendar").map((n) => n.title).sort().join(","), [`${P} For Aya`, `${P} Group meeting`].sort().join(","), "ToT");
  });
  await test("Carl's dashboard shows only his own Group's note", async () => {
    const r = await api("GET", "/profile/weekly-notes", fx.T.c);
    eq(r.body.notes.filter((n) => n.kind === "calendar").map((n) => n.title).join(","), `${P} Other group`, "Carl");
  });

  console.log("\nMaster Trainer's dashboard: her ToTs' notes");
  await test("the Master Trainer's box lists the ToT's note -- not her own notes, not another Group's", async () => {
    const r = await api("GET", "/profile/weekly-notes", fx.T.mt);
    eq(r.status, 200, "status");
    const cal = r.body.notes.filter((n) => n.kind === "calendar");
    eq(cal.map((n) => n.title).join(","), `${P} From Tarek`, "MT");
    eq(cal[0].by, `${P} Tarek`, "with who wrote it");
  });
  await test("another Group's Master Trainer sees none of them", async () => {
    const r = await api("GET", "/profile/weekly-notes", fx.T.mt2);
    eq(r.body.notes.filter((n) => n.kind === "calendar").length, 0, "MT2");
  });
  await test("a ToT's note for one trainee: the Master Trainer sees who it's for; only that trainee gets it", async () => {
    const r = await api("POST", "/supervisor/calendar-events", fx.T.tot, { title: `${P} For Bassel`, date: day(1), studentId: fx.b });
    eq(r.status, 201, `create: ${JSON.stringify(r.body)}`);
    fx.n.bassel = r.body.id;
    const mt = (await api("GET", "/profile/weekly-notes", fx.T.mt)).body.notes.find((n) => n.title === `${P} For Bassel`);
    assert(mt, "in the MT's box");
    eq(mt.forOne + "|" + mt.forName, `true|${P} Bassel`, "for whom");
    const b = (await api("GET", "/profile/weekly-notes", fx.T.b)).body.notes.find((n) => n.title === `${P} For Bassel`);
    assert(b, "in Bassel's box");
    eq(b.forName, null, "a trainee isn't shown names");
    const a = (await api("GET", "/profile/weekly-notes", fx.T.a)).body.notes.find((n) => n.title === `${P} For Bassel`);
    eq(a, undefined, "not in Aya's box");
    const tot = (await api("GET", "/profile/weekly-notes", fx.T.tot)).body.notes.find((n) => n.title === `${P} For Bassel`);
    eq(tot, undefined, "not in the writer's own box");
  });

  console.log("\nA note shows in the week it was written AND the week of its day");
  await test("a note written two weeks ago for today shows this week, and in the week it was written", async () => {
    const r = await pool.query(
      "INSERT INTO calendar_events (owner_id, student_id, title, description, event_date, event_type, created_at) VALUES (?, NULL, ?, NULL, ?, 'custom', ?)",
      [fx.mt, `${P} Planned early`, day(0), `${day(-14)} 09:00:00`]
    );
    fx.n.early = r.insertId;
    const now = await api("GET", "/profile/weekly-notes", fx.T.tot);
    assert(now.body.isCurrentWeek, "current week");
    assert(now.body.notes.some((n) => n.title === `${P} Planned early`), "shown this week (its day)");
    const then = await api("GET", `/profile/weekly-notes?week=${day(-14)}`, fx.T.tot);
    assert(then.body.notes.some((n) => n.title === `${P} Planned early`), "shown in the week it was written");
    eq(then.body.notes.filter((n) => n.title === `${P} Planned early`).length, 1, "once per week");
    const aya = await api("GET", "/profile/weekly-notes", fx.T.a);
    assert(aya.body.notes.some((n) => n.title === `${P} Planned early`), "trainee too");
  });
  await test("an old note for an old day stays in its own week only", async () => {
    await pool.query(
      "INSERT INTO calendar_events (owner_id, student_id, title, description, event_date, event_type, created_at) VALUES (?, NULL, ?, NULL, ?, 'custom', ?)",
      [fx.mt, `${P} Old one`, day(-14), `${day(-15)} 09:00:00`]
    );
    const now = await api("GET", "/profile/weekly-notes", fx.T.tot);
    assert(!now.body.notes.some((n) => n.title === `${P} Old one`), "not this week");
  });

  console.log("\nNotifications follow the same rule");
  await test("Group note -> Aya, Bassel and the ToT; never the writer or another Group", async () => {
    eq((await notified(fx.n.group)).join(), [fx.a, fx.b, fx.tot].sort((x, y) => x - y).join(), "recipients");
  });
  await test("Note for Aya -> Aya only", async () => eq((await notified(fx.n.aya)).join(), String(fx.a), "recipients"));
  await test("ToT's Group note -> the Group's trainees", async () => eq((await notified(fx.n.tarek)).join(), [fx.a, fx.b].sort((x, y) => x - y).join(), "recipients"));
  await test("A trainee still can't write notes", async () => {
    const r = await api("POST", "/profile/calendar-events", fx.T.a, { title: "x", date: day(1) });
    eq(r.status, 403, "status");
  });

  await wipe();
  const left = (await pool.query(`SELECT COUNT(*) n FROM user_credentials WHERE member_code LIKE '${P}%'`)).rows[0].n;
  await test("Fixtures removed", async () => eq(Number(left), 0, "leftovers"));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);

  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await wipe(); } catch {} process.exit(1); });
