// The Program Plan (migration 053): what each year of the 4-year program
// requires, set by a Group's Master Trainer(s) -- one plan for the Group's
// trainees and one for its ToTs -- and where every person stands on it.
//
// Rules (agreed with the client):
//   * Each Group has its own plan. A Master Trainer who leads several Groups
//     fills one per Group (and can copy one Group's plan to another).
//   * 4 years; each year is 25% of the whole plan.
//   * A requirement = a title + which hours count toward it + how many hours.
//     Trainees: an hour type (training, supervision, ...). ToTs: the ToT
//     training they received ("tot_training") or the hours of a type they
//     delivered to trainees ("delivered:<type>").
//   * Progress is never typed in: it comes from the hours already logged,
//     the same hours every other page shows (attended sessions, manual hour
//     adjustments, the old typed hour rows; for ToTs the same Individual
//     Hours as their statement).
//   * "Year N" is the person's OWN Nth year, from their training start date
//     (utils/trainingTimeline.js): a trainee who started later has their
//     own Year 1. Hours from before the start count in Year 1 and hours after
//     the 4th year in Year 4 -- an hour is never lost.
//   * Several requirements of one year can use the same kind of hours: the
//     hours fill them top to bottom, so an hour is never counted twice.
//     Hours above a requirement never spill into another kind.
//   * A year with no requirements yet is "not set": it adds nothing and is
//     left out of "expected by now", so nobody looks behind because a year
//     hasn't been planned.
//   * Removing a requirement only hides it (deleted_at); nothing is deleted.
//   * Two Master Trainers of one Group editing the same year at once: each
//     save carries the version it started from; a stale save is refused
//     (409) instead of silently overwriting the other one's changes.

const crypto = require("crypto");
const { addCalendarYears, TRAINING_DURATION_YEARS } = require("./trainingTimeline");
const { individualHours } = require("./personHours");
const { shiftDate } = require("./weekPeriod");

const YEARS = 4;
const YEAR_SHARE = 100 / YEARS; // 25%
const AUDIENCES = ["trainee", "tot"];
const MAX_ITEMS_PER_YEAR = 40;
const MAX_HOURS_PER_ITEM = 5000;
const TITLE_MAX = 200;
/** Withdrawn / inactive trainees stay listed but out of the averages (same rule as Milestones). */
const EXCLUDED_LIFECYCLES = ["withdrawn", "inactive"];

const round1 = (n) => Math.round((Number(n) + Number.EPSILON) * 10) / 10;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const day = (v) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const normTitle = (s) => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim();

// ---- is migration 053 there? ------------------------------------------------
// A "yes" is kept for good; a "no" is checked again after a minute, so
// running the migration on a live site turns the feature on without a restart.
let tableKnown = false;
let lastNoAt = 0;
async function hasPlanTable(db) {
  if (tableKnown) return true;
  if (Date.now() - lastNoAt < 60000) return false;
  const { rows } = await db.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'program_plan_items'"
  );
  if (Number(rows[0].n) > 0) tableKnown = true;
  else lastNoAt = Date.now();
  return tableKnown;
}

// ---- what can count toward a requirement -----------------------------------

/** [{ code, label, active }] for an audience. Kinds used by saved items but no longer active stay listed (marked). */
async function hourKinds(db, audience, usedCodes = []) {
  const { rows } = await db.query("SELECT code, label, is_active FROM hour_types ORDER BY sort_order, code");
  const short = (l) => String(l || "").replace(/\s*hours?$/i, "").trim() || l;
  let kinds;
  if (audience === "tot") {
    kinds = [{ code: "tot_training", label: "ToT training received", active: true }];
    for (const t of rows) kinds.push({ code: `delivered:${t.code}`, label: `${short(t.label)} delivered to trainees`, active: !!t.is_active });
  } else {
    kinds = rows.map((t) => ({ code: t.code, label: short(t.label), active: !!t.is_active }));
  }
  const used = new Set(usedCodes);
  return kinds.filter((k) => k.active || used.has(k.code));
}

// ---- reading and writing the plan -----------------------------------------

function versionOf(items) {
  const sig = items.map((i) => [Number(i.id), i.title, i.hourKind, Number(i.requiredHours)]);
  return crypto.createHash("sha1").update(JSON.stringify(sig)).digest("hex").slice(0, 16);
}

function toItem(r) {
  return {
    id: Number(r.id),
    year: Number(r.program_year),
    title: r.title,
    hourKind: r.hour_kind,
    requiredHours: round2(r.required_hours),
    updatedAt: r.updated_at,
  };
}

/** The plan: { years: [{ year, items, totalHours, version }] } (years 1..4, always all four). */
async function loadPlan(db, groupId, audience, { forUpdateYear } = {}) {
  // forUpdateYear: lock that year's rows for the save's transaction.
  const { rows } = await db.query(
    `SELECT id, program_year, title, hour_kind, required_hours, updated_at
       FROM program_plan_items
      WHERE group_id = ? AND audience = ? AND deleted_at IS NULL${forUpdateYear ? " AND program_year = ?" : ""}
      ORDER BY program_year, sort_order, id${forUpdateYear ? " FOR UPDATE" : ""}`,
    forUpdateYear ? [groupId, audience, forUpdateYear] : [groupId, audience]
  );
  const items = rows.map(toItem);
  const years = [];
  for (let y = 1; y <= YEARS; y++) {
    const list = items.filter((i) => i.year === y);
    years.push({ year: y, items: list, totalHours: round2(list.reduce((s, i) => s + i.requiredHours, 0)), version: versionOf(list) });
  }
  return { years };
}

/**
 * Checks one year's requirements as typed. Returns { items } (cleaned) or
 * { errors: [{ index, field, message }] } -- every problem at once, each on
 * its own row, so the form can mark exactly what to fix.
 */
function validateItems(raw, allowedKinds) {
  const errors = [];
  if (!Array.isArray(raw)) return { errors: [{ index: null, field: null, message: "The requirements must be a list" }] };
  if (raw.length > MAX_ITEMS_PER_YEAR) return { errors: [{ index: null, field: null, message: `At most ${MAX_ITEMS_PER_YEAR} requirements in one year` }] };
  const allowed = new Set(allowedKinds);
  const seen = new Map();
  const items = raw.map((r, index) => {
    const it = r || {};
    const title = normTitle(it.title);
    if (!title) errors.push({ index, field: "title", message: "Write a title" });
    else if (title.length > TITLE_MAX) errors.push({ index, field: "title", message: `At most ${TITLE_MAX} characters` });
    else {
      const key = title.toLocaleLowerCase();
      if (seen.has(key)) errors.push({ index, field: "title", message: `Same title as row ${seen.get(key) + 1}` });
      else seen.set(key, index);
    }
    const hourKind = String(it.hourKind || "").trim();
    if (!hourKind) errors.push({ index, field: "hourKind", message: "Choose which hours count" });
    else if (!allowed.has(hourKind)) errors.push({ index, field: "hourKind", message: "This kind of hours isn't available" });
    const rawHours = it.requiredHours;
    const hours = typeof rawHours === "string" ? Number(rawHours.trim().replace(",", ".")) : Number(rawHours);
    if (rawHours === "" || rawHours == null || !Number.isFinite(hours)) errors.push({ index, field: "requiredHours", message: "Write the number of hours" });
    else if (hours <= 0) errors.push({ index, field: "requiredHours", message: "Hours must be more than 0" });
    else if (hours > MAX_HOURS_PER_ITEM) errors.push({ index, field: "requiredHours", message: `At most ${MAX_HOURS_PER_ITEM} hours` });
    else if (Math.abs(round2(hours) - hours) > 1e-9) errors.push({ index, field: "requiredHours", message: "Use at most 2 decimals (e.g. 1.5)" });
    const id = it.id == null || it.id === "" ? null : Number(it.id);
    if (id != null && (!Number.isInteger(id) || id <= 0)) errors.push({ index, field: null, message: "Unknown requirement" });
    return { id, title, hourKind, requiredHours: round2(hours) };
  });
  return errors.length ? { errors } : { items };
}

/**
 * Saves one year's list (the list as a whole: new rows added, changed rows
 * updated, missing rows hidden). Runs on the caller's transaction (db).
 * Returns { status, body }.
 */
async function saveYear(db, { groupId, audience, year, items: raw, baseVersion, userId }) {
  // One save per Group at a time -- also when the year is still empty (a
  // row lock on no rows locks nothing, so two first saves could both pass).
  await db.query("SELECT id FROM trainer_groups WHERE id = ? FOR UPDATE", [groupId]);
  const current = (await loadPlan(db, groupId, audience, { forUpdateYear: year })).years[year - 1];
  if (baseVersion != null && baseVersion !== current.version) {
    return { status: 409, body: { error: "Someone else changed this year while you were editing. Reload to see their changes, then edit again.", code: "stale" } };
  }
  const kinds = await hourKinds(db, audience, current.items.map((i) => i.hourKind));
  const v = validateItems(raw, kinds.map((k) => k.code));
  if (v.errors) return { status: 400, body: { error: "Please fix the marked rows", errors: v.errors } };
  const byId = new Map(current.items.map((i) => [i.id, i]));
  for (const it of v.items) {
    if (it.id != null && !byId.has(it.id)) return { status: 400, body: { error: "A requirement in this list no longer exists. Reload and try again.", code: "stale" } };
  }
  const keep = new Set(v.items.filter((i) => i.id != null).map((i) => i.id));
  const removed = current.items.filter((i) => !keep.has(i.id));
  for (const r of removed) {
    await db.query("UPDATE program_plan_items SET deleted_at = NOW(), updated_by = ? WHERE id = ?", [userId, r.id]);
  }
  let order = 0;
  for (const it of v.items) {
    order += 1;
    if (it.id != null) {
      const before = byId.get(it.id);
      const changed = before.title !== it.title || before.hourKind !== it.hourKind || before.requiredHours !== it.requiredHours;
      await db.query(
        `UPDATE program_plan_items SET title = ?, hour_kind = ?, required_hours = ?, sort_order = ?${changed ? ", updated_by = ?" : ""} WHERE id = ?`,
        changed ? [it.title, it.hourKind, it.requiredHours, order, userId, it.id] : [it.title, it.hourKind, it.requiredHours, order, it.id]
      );
    } else {
      await db.query(
        `INSERT INTO program_plan_items (group_id, audience, program_year, title, hour_kind, required_hours, sort_order, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [groupId, audience, year, it.title, it.hourKind, it.requiredHours, order, userId, userId]
      );
    }
  }
  await db.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'program plan saved', 'trainer_groups', ?, ?, ?)",
    [
      userId,
      groupId,
      JSON.stringify({ audience, year, items: current.items.map(({ id, title, hourKind, requiredHours }) => ({ id, title, hourKind, requiredHours })) }),
      JSON.stringify({ audience, year, items: v.items }),
    ]
  );
  const saved = (await loadPlan(db, groupId, audience)).years[year - 1];
  return { status: 200, body: { year: saved } };
}

// ---- the hours, placed in each person's own years ---------------------------

/** Year windows of one person: [{ year, from, to(exclusive) }] -- or null without a start date. */
function yearWindows(startDate) {
  const s = day(startDate);
  if (!s) return null;
  const out = [];
  for (let y = 1; y <= YEARS; y++) out.push({ year: y, from: addCalendarYears(s, y - 1), to: addCalendarYears(s, y) });
  return out;
}

/** Which of the person's years a date falls in (before the start -> 1, after the 4th -> 4, no start -> 1). */
function yearOf(windows, d) {
  if (!windows || !d) return 1;
  for (const w of windows) if (d < w.to) return w.year;
  return YEARS;
}

/** Trainees' dated hours: Map(studentId -> Map(year -> Map(kind -> hours))). */
async function traineeHours(db, people) {
  const out = new Map(people.map((p) => [p.id, new Map()]));
  if (!people.length) return out;
  const ids = people.map((p) => p.id);
  const win = new Map(people.map((p) => [p.id, yearWindows(p.startDate)]));
  const add = (sid, d, kind, hours) => {
    const h = Number(hours) || 0;
    if (!h || !out.has(sid)) return;
    const y = yearOf(win.get(sid), day(d));
    const m = out.get(sid);
    if (!m.has(y)) m.set(y, new Map());
    m.get(y).set(kind, (m.get(y).get(kind) || 0) + h);
  };
  // The same three sources as computeHoursByType (serializers.js), by date.
  const [sessions, adjustments, legacy] = await Promise.all([
    db.query(
      `SELECT s.student_id, s.session_type AS kind, s.session_date AS d,
              SUM(CASE WHEN a.status = 'present' THEN s.duration_minutes ELSE COALESCE(a.minutes_completed, 0) END) / 60 AS hours
         FROM sessions s
         JOIN attendance a ON a.session_id = s.id AND a.status IN ('present', 'partial')
        WHERE s.student_id IN (?) AND s.status <> 'cancelled'
        GROUP BY s.student_id, s.session_type, s.session_date`,
      [ids]
    ),
    db.query(
      `SELECT student_id, hour_type AS kind, DATE(created_at) AS d, SUM(hours) AS hours
         FROM trainee_hour_adjustments WHERE student_id IN (?) GROUP BY student_id, hour_type, DATE(created_at)`,
      [ids]
    ),
    db.query(
      `SELECT student_id, 'training' AS kind, hour_date AS d, SUM(hours) AS hours FROM training_hours WHERE student_id IN (?) GROUP BY student_id, hour_date
       UNION ALL
       SELECT student_id, 'supervision', hour_date, SUM(hours) FROM supervision_hours WHERE student_id IN (?) GROUP BY student_id, hour_date`,
      [ids, ids]
    ),
  ]);
  for (const r of [...sessions.rows, ...adjustments.rows, ...legacy.rows]) add(Number(r.student_id), r.d, r.kind, r.hours);
  return out;
}

/** ToTs' hours: Map(totId -> Map(year -> Map(kind -> hours))). */
async function totHours(db, people, groupId) {
  const out = new Map(people.map((p) => [p.id, new Map()]));
  if (!people.length) return out;
  const ids = people.map((p) => p.id);
  const win = new Map(people.map((p) => [p.id, yearWindows(p.startDate)]));
  const add = (id, y, kind, hours) => {
    const h = Number(hours) || 0;
    if (!h) return;
    const m = out.get(id);
    if (!m.has(y)) m.set(y, new Map());
    m.get(y).set(kind, (m.get(y).get(kind) || 0) + h);
  };
  // ToT training received: attended ToT sessions + the ToT's manual adjustments.
  const [received, adjustments] = await Promise.all([
    db.query(
      `SELECT ts.tot_id, ts.session_date AS d,
              SUM(CASE WHEN ta.status = 'present' THEN ts.duration_minutes ELSE COALESCE(ta.minutes_completed, 0) END) / 60 AS hours
         FROM tot_training_sessions ts
         JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial')
        WHERE ts.tot_id IN (?) AND ts.status <> 'cancelled'
        GROUP BY ts.tot_id, ts.session_date`,
      [ids]
    ),
    db.query("SELECT tot_id, DATE(created_at) AS d, SUM(hours) AS hours FROM tot_hour_adjustments WHERE tot_id IN (?) GROUP BY tot_id, DATE(created_at)", [ids]),
  ]);
  for (const r of [...received.rows, ...adjustments.rows]) add(Number(r.tot_id), yearOf(win.get(Number(r.tot_id)), day(r.d)), "tot_training", r.hours);
  // Hours delivered to trainees: their Individual Hours (the statement's
  // own numbers) in each of their years; the first year has no start and
  // the last no end, so nothing falls outside.
  for (const p of people) {
    const w = win.get(p.id);
    const ranges = w
      ? w.map((x, i) => ({ year: x.year, from: i === 0 ? null : x.from, to: i === w.length - 1 ? null : shiftDate(x.to, -1) }))
      : [{ year: 1, from: null, to: null }];
    for (const r of ranges) {
      const b = await individualHours(db, p.id, groupId, { from: r.from, to: r.to });
      for (const [code, h] of Object.entries(b.byType || {})) add(p.id, r.year, `delivered:${code}`, h);
    }
  }
  return out;
}

// ---- progress ---------------------------------------------------------------

/**
 * One person against the plan. hours: Map(year -> Map(kind -> hours)).
 * Returns { overallPct, expectedPct, years: [{ year, set, pct, items: [{ id, title, hourKind, required, done }] }] }.
 */
function personProgress(plan, hours, { startDate, today }) {
  const years = plan.years.map((py) => {
    if (!py.items.length) return { year: py.year, set: false, pct: null, exact: 0, items: [] };
    const pool = new Map(hours.get(py.year) || []);
    let req = 0;
    let done = 0;
    const items = py.items.map((it) => {
      const have = pool.get(it.hourKind) || 0;
      const got = Math.min(have, it.requiredHours);
      pool.set(it.hourKind, have - got);
      req += it.requiredHours;
      done += got;
      return { id: it.id, title: it.title, hourKind: it.hourKind, required: it.requiredHours, done: round2(got) };
    });
    const exact = req > 0 ? (done / req) * 100 : 0;
    return { year: py.year, set: true, pct: round1(exact), exact, items };
  });
  // From the exact year shares (not the rounded ones shown), then rounded once.
  const overallPct = round1(years.reduce((s, y) => s + y.exact * (YEAR_SHARE / 100), 0));
  for (const y of years) delete y.exact;
  // Expected by now: the planned years' share of the time already gone.
  let expectedPct = null;
  const w = yearWindows(startDate);
  if (w && today) {
    expectedPct = 0;
    for (const y of years) {
      if (!y.set) continue;
      const win = w[y.year - 1];
      const span = Date.parse(win.to) - Date.parse(win.from);
      const gone = Math.min(Math.max(Date.parse(today) - Date.parse(win.from), 0), span);
      expectedPct += YEAR_SHARE * (span > 0 ? gone / span : 0);
    }
    expectedPct = round1(expectedPct);
  }
  return { overallPct, expectedPct, years };
}

/** completed | on_track | behind | not_started | no_plan -- one word for the list. */
function statusOf(p, planned) {
  if (!planned) return "no_plan";
  if (p.overallPct >= 100 - 1e-9) return "completed";
  if (p.expectedPct == null) return p.overallPct > 0 ? "on_track" : "not_started";
  if (p.expectedPct === 0) return "not_started";
  return p.overallPct + 5 >= p.expectedPct ? "on_track" : "behind";
}

async function loadPeople(db, groupId, audience) {
  if (audience === "tot") {
    const { rows } = await db.query(
      `SELECT s.id, s.full_name, s.training_start_date, uc.status AS account_status
         FROM supervisors s JOIN user_credentials uc ON uc.id = s.id
        WHERE s.group_id = ? AND s.supervisor_type = 'in_training'
        ORDER BY s.full_name, s.id`,
      [groupId]
    );
    return rows.map((r) => ({ id: Number(r.id), name: r.full_name, startDate: day(r.training_start_date), counted: r.account_status !== "suspended", tag: r.account_status === "suspended" ? "suspended" : null }));
  }
  const { rows } = await db.query(
    `SELECT st.id, st.full_name, st.training_start_date, st.lifecycle_status
       FROM students st WHERE st.group_id = ? ORDER BY st.full_name, st.id`,
    [groupId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.full_name,
    startDate: day(r.training_start_date),
    counted: !EXCLUDED_LIFECYCLES.includes(r.lifecycle_status),
    tag: EXCLUDED_LIFECYCLES.includes(r.lifecycle_status) ? r.lifecycle_status : null,
  }));
}

function currentYearOf(startDate, today) {
  const w = yearWindows(startDate);
  if (!w || !today) return null;
  if (today < w[0].from) return 0; // not started yet
  for (const x of w) if (today < x.to) return x.year;
  return YEARS + 1; // finished the 4 years
}

/**
 * What is still missing, in hours, by kind: for the year the person is in now
 * (Year 1 when not started yet or no start date -- their hours count there),
 * or for the whole plan once the 4 years are over. Concrete numbers a Master
 * Trainer can act on ("8 h Supervision"), next to the percentages.
 * Returns { year (null = whole plan), set, hours, byKind: [{ hourKind, hours }] }.
 */
function needOf(years, currentYear) {
  const year = currentYear == null || currentYear < 1 ? 1 : currentYear > YEARS ? null : currentYear;
  const scope = year == null ? years.filter((y) => y.set) : years.filter((y) => y.year === year && y.set);
  const byKind = new Map();
  for (const y of scope) for (const it of y.items) {
    const left = Math.max(0, it.required - it.done);
    if (left > 1e-9) byKind.set(it.hourKind, (byKind.get(it.hourKind) || 0) + left);
  }
  const list = [...byKind].map(([hourKind, h]) => ({ hourKind, hours: round2(h) })).sort((a, b) => b.hours - a.hours || a.hourKind.localeCompare(b.hourKind));
  return { year, set: scope.length > 0, hours: round2(list.reduce((s, x) => s + x.hours, 0)), byKind: list };
}

/**
 * Everyone of the Group against the plan (plan may be overridden for a
 * what-if preview). Returns { planned, summary, people: [...] }.
 */
/** One person's full entry (the same one the Master Trainer's list and drawer show). */
function entryOf(thePlan, planned, p, hours, today) {
  const pr = personProgress(thePlan, hours || new Map(), { startDate: p.startDate, today });
  const currentYear = currentYearOf(p.startDate, today);
  return {
    id: p.id,
    name: p.name,
    tag: p.tag,
    counted: p.counted,
    startDate: p.startDate,
    currentYear,
    overallPct: pr.overallPct,
    expectedPct: pr.expectedPct,
    // percentage points behind the expected pace (negative = ahead)
    gap: pr.expectedPct == null ? null : round1(pr.expectedPct - pr.overallPct),
    need: needOf(pr.years, currentYear),
    status: statusOf(pr, planned),
    years: pr.years,
  };
}

const todayOf = async (db) => day((await db.query("SELECT CURDATE() AS t")).rows[0].t);

async function groupProgress(db, groupId, audience, { plan, today } = {}) {
  const thePlan = plan || (await loadPlan(db, groupId, audience));
  const planned = thePlan.years.some((y) => y.items.length);
  const people = await loadPeople(db, groupId, audience);
  const t = today || (await todayOf(db));
  const hours = audience === "tot" ? await totHours(db, people, groupId) : await traineeHours(db, people);
  const list = people.map((p) => entryOf(thePlan, planned, p, hours.get(p.id), t));
  const counted = list.filter((p) => p.counted);
  const avg = (arr) => (arr.length ? round1(arr.reduce((s, x) => s + x, 0) / arr.length) : null);
  const summary = {
    people: counted.length,
    averagePct: planned ? avg(counted.map((p) => p.overallPct)) : null,
    completed: counted.filter((p) => p.status === "completed").length,
    onTrack: counted.filter((p) => p.status === "on_track").length,
    behind: counted.filter((p) => p.status === "behind").length,
    notStarted: counted.filter((p) => p.status === "not_started").length,
    noStartDate: list.filter((p) => !p.startDate).length,
    yearsNotSet: thePlan.years.filter((y) => !y.items.length).map((y) => y.year),
    byYear: thePlan.years.map((y) => ({
      year: y.year,
      set: y.items.length > 0,
      averagePct: y.items.length ? avg(counted.map((p) => p.years[y.year - 1].pct || 0)) : null,
      completed: y.items.length ? counted.filter((p) => (p.years[y.year - 1].pct || 0) >= 100 - 1e-9).length : 0,
    })),
  };
  return { planned, today: t, summary, people: list };
}

/**
 * One person's own progress, for their own page (a trainee, or a ToT in
 * training). Same plan, same hours, same math as groupProgress -- only that
 * person's hours are read. The person must be in that Group and in that
 * audience (loadPeople), so nobody can be looked up outside their Group.
 * Returns null when the person isn't there.
 */
async function personPlanProgress(db, groupId, audience, personId, { today } = {}) {
  const people = (await loadPeople(db, groupId, audience)).filter((p) => p.id === Number(personId));
  if (!people.length) return null;
  const thePlan = await loadPlan(db, groupId, audience);
  const planned = thePlan.years.some((y) => y.items.length);
  const t = today || (await todayOf(db));
  const hours = audience === "tot" ? await totHours(db, people, groupId) : await traineeHours(db, people);
  const entry = entryOf(thePlan, planned, people[0], hours.get(people[0].id), t);
  const kinds = await hourKinds(db, audience, thePlan.years.flatMap((y) => y.items.map((i) => i.hourKind)));
  return { planned, today: t, hourKinds: kinds, entry };
}

/**
 * What a person sees of their own progress on their own page: their own
 * numbers and the plan's requirements, nothing about anyone else (no ids,
 * names or "counted" flags of the Group's lists).
 */
function selfView(r) {
  const e = r.entry;
  return {
    supported: true,
    planned: r.planned,
    today: r.today,
    hourKinds: r.hourKinds,
    startDate: e.startDate,
    currentYear: e.currentYear,
    overallPct: e.overallPct,
    expectedPct: e.expectedPct,
    status: e.status,
    need: e.need,
    years: e.years.map((y) => ({
      year: y.year,
      set: y.set,
      pct: y.pct,
      items: y.items.map((it) => ({ title: it.title, hourKind: it.hourKind, required: it.required, done: it.done })),
    })),
  };
}

module.exports = {
  YEARS,
  YEAR_SHARE,
  AUDIENCES,
  MAX_ITEMS_PER_YEAR,
  hasPlanTable,
  hourKinds,
  loadPlan,
  validateItems,
  saveYear,
  versionOf,
  yearWindows,
  yearOf,
  personProgress,
  needOf,
  statusOf,
  groupProgress,
  personPlanProgress,
  selfView,
  currentYearOf,
  // exported for tests
  _reset: () => { tableKnown = false; lastNoAt = 0; },
  TRAINING_DURATION_YEARS,
};
