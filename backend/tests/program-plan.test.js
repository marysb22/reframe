// Program Plan (migration 053): each Group's Master Trainer(s) set what each
// of the 4 years requires (title + kind of hours + hours), one plan for
// trainees and one for ToTs; everyone's progress comes from hours already
// logged, in their OWN years. Checks the math (pure functions), then the
// real HTTP API + DB on isolated ZZPP fixtures, removed at the end.
//
// Run: node tests/program-plan.test.js (dev server running, migration 053 applied)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const { shiftDate } = require(path.join(__dirname, "..", "src", "utils", "weekPeriod"));

const BASE = "http://localhost:3000";
const P = "ZZPP";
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
const pp = require(path.join(__dirname, "..", "src", "utils", "programPlan"));
const fx = {};
const T = {};

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  const { rows: g } = await pool.query(`SELECT id FROM trainer_groups WHERE name LIKE '${P}%'`);
  const gids = g.map((r) => r.id);
  if (gids.length) await pool.query("DELETE FROM program_plan_items WHERE group_id IN (?)", [gids]).catch(() => {});
  if (ids.length) {
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM attendance WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM training_hours WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM trainee_hour_adjustments WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM sessions WHERE student_id IN (?)", [ids]);
    await pool.query("DELETE FROM tot_training_sessions WHERE tot_id IN (?)", [ids]);
    await pool.query("DELETE FROM master_trainer_group_accounts WHERE account_id IN (?) OR owner_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE supervisor_type = 'in_training' AND id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  if (gids.length) await pool.query("DELETE FROM trainer_groups WHERE id IN (?)", [gids]);
}
async function cred(code, role) {
  return (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)", [code, role])).insertId;
}
async function session(studentId, type, date, minutes, status = "present", partialMinutes = null) {
  const s = (await pool.query("INSERT INTO sessions (student_id, supervisor_id, session_type, session_date, duration_minutes, status) VALUES (?, ?, ?, ?, ?, 'completed')", [studentId, fx.tot, type, date, minutes])).insertId;
  await pool.query("INSERT INTO attendance (session_id, student_id, supervisor_id, attendance_date, status, minutes_completed, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)", [s, studentId, fx.tot, date, status, partialMinutes, fx.tot]);
}

async function setup() {
  await wipe();
  const { rows: [c] } = await pool.query("SELECT CURDATE() AS t");
  fx.today = String(c.t).slice(0, 10);
  const ago = (n) => shiftDate(fx.today, -n);
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.g2 = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group Two')`)).insertId;
  fx.mt = await cred(`${P}MT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZPP Araxi', 'primary', ?)", [fx.mt, fx.g]);
  fx.mt2 = await cred(`${P}MT2`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZPP Edith', 'primary', ?)", [fx.mt2, fx.g]);
  fx.mtG2 = await cred(`${P}MTG2`, "supervisor"); // Araxi's account for her second Group
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZPP Araxi', 'primary', ?)", [fx.mtG2, fx.g2]);
  await pool.query("INSERT INTO master_trainer_group_accounts (account_id, owner_id) VALUES (?, ?)", [fx.mtG2, fx.mt]);
  fx.tot = await cred(`${P}TOT`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id, training_start_date) VALUES (?, 'ZZPP Rana', 'in_training', ?, ?, ?)", [fx.tot, fx.mt, fx.g, ago(100)]);
  const tr = [["a", "ZZPP Amal", ago(400), "active"], ["b", "ZZPP Bilal", ago(200), "active"], ["c", "ZZPP Carla", ago(50), "withdrawn"]];
  for (const [k, name, start, life] of tr) {
    fx[k] = await cred(`${P}TR${k.toUpperCase()}`, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id, current_year, training_start_date, lifecycle_status) VALUES (?, ?, ?, 1, ?, ?)", [fx[k], name, fx.g, start, life]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?), (?, ?)", [fx.mt, fx[k], fx.tot, fx[k]]);
  }
  // Amal (started 400 days ago -> now in Year 2):
  //   Year 1: training 10h (a 6h + a 4h session), supervision 4h, an old typed hour 1h from BEFORE her start
  //   Year 2: training 3h + a 2h manual adjustment today; a cancelled-attendance (absent) 5h session counts nothing
  await session(fx.a, "training", ago(390), 360);
  await session(fx.a, "training", ago(380), 240);
  await session(fx.a, "supervision", ago(370), 240);
  await pool.query("INSERT INTO training_hours (student_id, supervisor_id, hours, hour_date) VALUES (?, ?, 1, ?)", [fx.a, fx.tot, ago(410)]);
  await session(fx.a, "training", ago(20), 180);
  await session(fx.a, "training", ago(10), 300, "absent");
  await pool.query("INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, added_by) VALUES (?, 'training', 2, 'make-up', ?)", [fx.a, fx.tot]);
  // Rana (ToT, started 100 days ago): 5h of ToT training received
  const ts = (await pool.query("INSERT INTO tot_training_sessions (tot_id, master_trainer_id, session_date, duration_minutes, status) VALUES (?, ?, ?, 300, 'completed')", [fx.tot, fx.mt, ago(40)])).insertId;
  await pool.query("INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, 'present', ?)", [ts, fx.tot, fx.mt]);
  for (const k of ["mt", "mt2", "mtG2", "tot"]) T[k] = tok(fx[k], "supervisor");
  T.a = tok(fx.a, "trainee");
}

const get = async (p, t = T.mt) => (await api("GET", "/master-trainer" + p, t)).body;
const put = (aud, y, body, t = T.mt) => api("PUT", `/master-trainer/program-plan/${aud}/${y}`, t, body);

async function main() {
  console.log("The math (no database)");
  await test("validation: every problem at once, on its own row", async () => {
    const v = pp.validateItems([{ title: "", hourKind: "training", requiredHours: 5 }, { title: "A", hourKind: "nope", requiredHours: 0 }, { title: "a ", hourKind: "training", requiredHours: 1.234 }], ["training"]);
    const got = v.errors.map((e) => `${e.index}:${e.field}`).sort().join(",");
    eq(got, "0:title,1:hourKind,1:requiredHours,2:requiredHours,2:title", "errors");
  });
  await test("validation: tidy values are accepted (spaces trimmed, '1,5' hours)", async () => {
    const v = pp.validateItems([{ title: "  Foundation   training ", hourKind: "training", requiredHours: "1,5" }], ["training"]);
    eq(JSON.stringify(v.items), JSON.stringify([{ id: null, title: "Foundation training", hourKind: "training", requiredHours: 1.5 }]), "items");
  });
  await test("several requirements of one kind are filled top to bottom, never twice", async () => {
    const plan = { years: [{ year: 1, items: [{ id: 1, title: "A", hourKind: "training", requiredHours: 8 }, { id: 2, title: "B", hourKind: "training", requiredHours: 6 }] }, { year: 2, items: [] }, { year: 3, items: [] }, { year: 4, items: [] }] };
    const r = pp.personProgress(plan, new Map([[1, new Map([["training", 11]])]]), { startDate: null, today: null });
    eq(r.years[0].items.map((i) => i.done).join(","), "8,3", "allocation");
    eq(r.years[0].pct + "|" + r.overallPct, "78.6|19.6", "pct (11/14 of year 1 = 25% share)");
  });
  await test("extra hours of one kind never count for another kind", async () => {
    const plan = { years: [{ year: 1, items: [{ id: 1, title: "A", hourKind: "training", requiredHours: 2 }, { id: 2, title: "S", hourKind: "supervision", requiredHours: 2 }] }, { year: 2, items: [] }, { year: 3, items: [] }, { year: 4, items: [] }] };
    const r = pp.personProgress(plan, new Map([[1, new Map([["training", 50]])]]), {});
    eq(r.years[0].pct, 50, "half");
  });
  await test("years: own start date; before the start -> Year 1, after Year 4 -> Year 4; leap day safe", async () => {
    const w = pp.yearWindows("2024-02-29");
    eq(w.map((x) => x.from).join(","), "2024-02-29,2025-03-01,2026-03-01,2027-03-01", "windows");
    eq([pp.yearOf(w, "2020-01-01"), pp.yearOf(w, "2025-02-28"), pp.yearOf(w, "2025-03-01"), pp.yearOf(w, "2031-01-01"), pp.yearOf(null, "2025-01-01")].join(","), "1,1,2,4,1", "yearOf");
  });

  console.log("\nSetting up ZZPP fixtures...");
  await setup();

  console.log("\nThe plan");
  let tr;
  await test("an empty plan: four years, nothing set, the hour kinds to choose from", async () => {
    tr = await get("/program-plan?audience=trainee");
    eq(tr.supported + "|" + tr.years.length + "|" + tr.years.every((y) => !y.items.length) + "|" + tr.yearShare, "true|4|true|25", "plan");
    assert(tr.hourKinds.some((k) => k.code === "training") && tr.hourKinds.some((k) => k.code === "supervision"), "kinds");
    eq(JSON.stringify(tr.otherGroups), JSON.stringify([{ groupId: fx.g2, groupName: "ZZPP Group Two" }]), "her other Group");
  });
  await test("ToT plan offers 'ToT training received' and 'delivered' kinds", async () => {
    const t = await get("/program-plan?audience=tot");
    assert(t.hourKinds[0].code === "tot_training" && t.hourKinds.some((k) => k.code === "delivered:training"), JSON.stringify(t.hourKinds));
  });
  await test("bad rows are refused with every problem marked; nothing saved", async () => {
    const r = await put("trainee", 1, { baseVersion: tr.years[0].version, items: [{ title: "Foundation", hourKind: "training", requiredHours: 8 }, { title: "foundation", hourKind: "training", requiredHours: -1 }] });
    eq(r.status, 400, "status");
    eq(r.body.errors.map((e) => `${e.index}:${e.field}`).sort().join(","), "1:requiredHours,1:title", "errors");
    eq((await pool.query("SELECT COUNT(*) n FROM program_plan_items WHERE group_id = ?", [fx.g])).rows[0].n, 0, "nothing saved");
  });
  await test("Year 1 saved (3 requirements), in order, with its new version", async () => {
    const r = await put("trainee", 1, { baseVersion: tr.years[0].version, items: [{ title: "Foundation", hourKind: "training", requiredHours: 8 }, { title: "Skills", hourKind: "training", requiredHours: 6 }, { title: "Supervision", hourKind: "supervision", requiredHours: 4 }] });
    eq(r.status, 200, JSON.stringify(r.body));
    eq(r.body.year.items.map((i) => i.title).join(",") + "|" + r.body.year.totalHours, "Foundation,Skills,Supervision|18", "saved");
    assert(r.body.year.version !== tr.years[0].version, "version moved");
    tr = await get("/program-plan?audience=trainee");
  });
  await test("Year 2 saved; Years 3-4 stay 'not set'", async () => {
    eq((await put("trainee", 2, { baseVersion: tr.years[1].version, items: [{ title: "Advanced", hourKind: "training", requiredHours: 10 }] })).status, 200, "save");
    tr = await get("/program-plan?audience=trainee");
    eq(tr.years.map((y) => y.items.length).join(","), "3,1,0,0", "counts");
  });
  await test("two Master Trainers at once: the stale save is refused (409), nothing overwritten", async () => {
    const base = tr.years[0].version;
    const first = await put("trainee", 1, { baseVersion: base, items: tr.years[0].items.map((i) => ({ ...i, requiredHours: i.title === "Skills" ? 7 : i.requiredHours })) }, T.mt2);
    eq(first.status, 200, "Edith saves");
    const second = await put("trainee", 1, { baseVersion: base, items: tr.years[0].items }, T.mt);
    eq(second.status + "|" + second.body.code, "409|stale", "Araxi's stale save");
    tr = await get("/program-plan?audience=trainee");
    eq(tr.years[0].items.find((i) => i.title === "Skills").requiredHours, 7, "Edith's change kept");
    eq((await put("trainee", 1, { baseVersion: tr.years[0].version, items: tr.years[0].items.map((i) => ({ ...i, requiredHours: i.title === "Skills" ? 6 : i.requiredHours })) })).status, 200, "back to 6");
    tr = await get("/program-plan?audience=trainee");
  });
  await test("removing a requirement hides it -- the row is kept (history) -- and it's in the audit log", async () => {
    const keep = tr.years[1].items;
    eq((await put("trainee", 2, { baseVersion: tr.years[1].version, items: [...keep, { title: "Temp", hourKind: "supervision", requiredHours: 1 }] })).status, 200, "add temp");
    tr = await get("/program-plan?audience=trainee");
    eq((await put("trainee", 2, { baseVersion: tr.years[1].version, items: keep })).status, 200, "remove temp");
    const { rows } = await pool.query("SELECT deleted_at FROM program_plan_items WHERE group_id = ? AND title = 'Temp'", [fx.g]);
    assert(rows.length === 1 && rows[0].deleted_at, "kept, hidden");
    const { rows: a } = await pool.query("SELECT COUNT(*) n FROM audit_logs WHERE action = 'program plan saved' AND entity_id = ?", [fx.g]);
    assert(Number(a[0].n) >= 5, "audited");
    tr = await get("/program-plan?audience=trainee");
  });
  await test("an id from another year / group can't be slipped in", async () => {
    const other = tr.years[1].items[0];
    const r = await put("trainee", 1, { baseVersion: tr.years[0].version, items: [...tr.years[0].items, { id: other.id, title: "Hijack", hourKind: "training", requiredHours: 1 }] });
    eq(r.status, 400, "refused");
    eq((await pool.query("SELECT title, program_year FROM program_plan_items WHERE id = ?", [other.id])).rows[0].program_year, 2, "untouched");
  });
  await test("copy from her other Group: readable for her, not for another Master Trainer", async () => {
    eq((await api("PUT", "/master-trainer/program-plan/trainee/1", T.mtG2, { baseVersion: null, items: [{ title: "G2 basics", hourKind: "training", requiredHours: 5 }] })).status, 200, "G2 plan");
    const src = await api("GET", `/master-trainer/program-plan/copy-source?audience=trainee&groupId=${fx.g2}`, T.mt);
    eq(src.status + "|" + src.body.years[0].items[0].title, "200|G2 basics", "Araxi reads it");
    eq((await api("GET", `/master-trainer/program-plan/copy-source?audience=trainee&groupId=${fx.g2}`, T.mt2)).status, 404, "Edith can't");
  });
  await test("a ToT or a trainee can't read or change the plan", async () => {
    eq((await api("GET", "/master-trainer/program-plan?audience=trainee", T.tot)).status, 403, "ToT read");
    eq((await put("trainee", 1, { items: [] }, T.tot)).status, 403, "ToT write");
    assert([401, 403].includes((await api("GET", "/master-trainer/program-plan", T.a)).status), "trainee");
  });
  await test("bad audience / year are refused", async () => {
    eq((await put("staff", 1, { items: [] })).status, 400, "audience");
    eq((await put("trainee", 5, { items: [] })).status, 400, "year 5");
  });

  console.log("\nProgress (from the hours already logged)");
  let list;
  await test("Amal: Year 1 15/18 (83.3%), Year 2 5/10 (50%), overall 33.3%, on track", async () => {
    list = await get("/program-plan/progress?audience=trainee");
    const a = list.items.find((p) => p.id === fx.a);
    eq(a.currentYear, 2, "in her Year 2");
    eq(a.years.map((y) => y.pct).join(","), "83.3,50,,", "per year");
    eq(a.overallPct + "|" + a.status, "33.3|on_track", "overall");
  });
  await test("...requirement by requirement: hours fill Foundation, then Skills; the absent session counts nothing", async () => {
    const d = await get(`/program-plan/progress/trainee/${fx.a}`);
    const y1 = d.person.years[0].items.map((i) => `${i.title}:${i.done}/${i.required}`).join(",");
    eq(y1, "Foundation:8/8,Skills:3/6,Supervision:4/4", "year 1 (10h sessions + 1h typed before her start)");
    eq(d.person.years[1].items[0].done, 5, "year 2 = 3h session + 2h adjustment");
  });
  await test("Bilal (200 days in, no hours): behind; Carla (withdrawn): listed, left out of the counts", async () => {
    const b = list.items.find((p) => p.id === fx.b);
    eq(b.overallPct + "|" + b.status, "0|behind", "Bilal");
    const c = list.items.find((p) => p.id === fx.c);
    eq(c.tag + "|" + c.counted, "withdrawn|false", "Carla");
    eq(list.summary.people + "|" + list.summary.averagePct + "|" + list.summary.yearsNotSet.join(","), "2|16.7|3,4", "summary (Amal 33.3 + Bilal 0)");
  });
  await test("hours still missing, by kind: Amal's Year 2 (5 h Training), Bilal's Year 1 (14 h Training + 4 h Supervision)", async () => {
    const a = list.items.find((p) => p.id === fx.a);
    eq(JSON.stringify(a.need), JSON.stringify({ year: 2, set: true, hours: 5, byKind: [{ hourKind: "training", hours: 5 }] }), "Amal");
    const b = list.items.find((p) => p.id === fx.b);
    eq(b.need.year + "|" + b.need.hours + "|" + b.need.byKind.map((k) => k.hourKind + ":" + k.hours).join(","), "1|18|training:14,supervision:4", "Bilal");
    assert(b.gap > 0 && a.gap < 5, "gap: Bilal behind the pace, Amal not");
  });
  await test("pace map = everyone counted with a start date; needs attention = the behind, furthest first, with their hours", async () => {
    eq(list.pace.map((p) => p.id).sort().join(), [fx.a, fx.b].sort().join(), "pace (Carla withdrawn: out)");
    assert(list.pace.every((p) => p.expectedPct != null && p.overallPct != null), "both axes");
    eq(list.attention.map((p) => p.id).join() + "|" + list.behindTotal, String(fx.b) + "|1", "attention");
    eq(list.attention[0].need.hours, 18, "with the hours missing");
    assert(list.hourKinds.some((k) => k.code === "training"), "hour kind names for the labels");
    const filtered = await get("/program-plan/progress?audience=trainee&search=amal");
    eq(filtered.pace.length + "|" + filtered.items.length, "2|1", "the map shows the whole Group whatever the list filter");
  });
  await test("search, filter and pages work", async () => {
    eq((await get("/program-plan/progress?audience=trainee&search=bil")).items.map((p) => p.name).join(), "ZZPP Bilal", "search");
    eq((await get("/program-plan/progress?audience=trainee&status=behind")).items.map((p) => p.id).join(), String(fx.b), "behind");
    const p2 = await get("/program-plan/progress?audience=trainee&pageSize=2&page=2");
    eq(p2.total + "|" + p2.pages + "|" + p2.items.length, "3|2|1", "paging");
  });
  await test("what-if preview changes nothing in the database", async () => {
    const before = (await pool.query("SELECT COUNT(*) n FROM program_plan_items WHERE group_id = ? AND deleted_at IS NULL", [fx.g])).rows[0].n;
    const r = await api("POST", "/master-trainer/program-plan/trainee/3/preview", T.mt, { items: [{ title: "Y3", hourKind: "training", requiredHours: 1 }] });
    eq(r.status + "|" + r.body.set + "|" + r.body.people, "200|true|2", JSON.stringify(r.body));
    eq((await pool.query("SELECT COUNT(*) n FROM program_plan_items WHERE group_id = ? AND deleted_at IS NULL", [fx.g])).rows[0].n, before, "unchanged");
  });
  await test("ToT plan: Rana's 5h of ToT training = 50% of a 10h Year 1", async () => {
    const t = await get("/program-plan?audience=tot");
    eq((await put("tot", 1, { baseVersion: t.years[0].version, items: [{ title: "ToT course", hourKind: "tot_training", requiredHours: 10 }] })).status, 200, "save");
    const l = await get("/program-plan/progress?audience=tot");
    const r = l.items.find((p) => p.id === fx.tot);
    eq(r.years[0].pct + "|" + r.overallPct + "|" + r.currentYear, "50|12.5|1", "Rana");
  });
  await test("someone from another Group can't be opened", async () => {
    eq((await api("GET", `/master-trainer/program-plan/progress/trainee/${fx.a}`, T.mtG2)).status, 404, "other Group");
  });
  await test("the trainee and ToT plans are separate", async () => {
    const t = await get("/program-plan?audience=trainee");
    assert(!t.years.some((y) => y.items.some((i) => i.hourKind === "tot_training")), "no ToT items in the trainee plan");
  });

  await wipe();
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const { rows: g } = await pool.query(`SELECT COUNT(*) AS n FROM trainer_groups WHERE name LIKE '${P}%'`);
  await test("Fixtures removed", async () => eq(Number(rows[0].n) + Number(g[0].n), 0, "leftovers"));
}

main()
  .catch((e) => { console.error(e); results.push({ name: "crash", ok: false }); })
  .finally(async () => {
    try { await wipe(); } catch {}
    if (typeof pool.end === "function") await pool.end().catch(() => {});
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
