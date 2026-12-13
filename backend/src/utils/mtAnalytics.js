// Master Trainer -> Insights -> Analytics: one Group's training activity,
// attendance and assignments over a date range.
//
// Every figure is aggregated here on the server; the page only receives the
// totals and one series of (at most ~130) time buckets, never raw rows --
// so four or ten years of history cost the browser the same as one week.
//
// Definitions (each mirrors an existing rule of the app, not a new one):
//
//  * Which Group a record belongs to: the Group of the TRAINEE it is for
//    (students.group_id) -- the same rule as Hours by Group and the Group's
//    "Training Hours by Provider" card. Who logged it, or which Group that
//    person is in today, doesn't move it.
//
//  * A training activity is one real-world activity, exactly like the
//    "Training Activities" list (utils/activitiesQuery.js): a Group Session
//    day (a session_occasions row -- each day of a multi-day Session is one
//    activity) counts ONCE however many trainees attend it; a single-trainee
//    session (sessions.occasion_id IS NULL) counts once.
//      status of a Group Session day: completed if any of its trainee rows
//      is completed; otherwise scheduled if any is scheduled; otherwise
//      cancelled.
//      "Upcoming"  = scheduled and dated today or later;
//      "Not marked" = scheduled but its date has passed (nobody recorded
//      it) -- kept separate so a past session is never shown as upcoming.
//
//  * Attendance: the trainee rows of the range's non-cancelled activities
//    dated up to today. "Recorded" = has an attendance row; the rate is
//    attended (present or partial) / recorded -- the same presence rate as
//    the Activities list's Attendance column.
//
//  * Assignments: one row per trainee recipient (each recipient has their
//    own status). In the range when its due date is in it, or -- with no
//    due date -- when it was created in it. Status is the live status the
//    Assignments page shows (assignmentsQuery.js assignmentRowToApi):
//    completed; submitted (handed in, awaiting review); overdue (past due,
//    nothing handed in); pending. "Assignments" also reports how many
//    distinct assignments those recipient rows belong to, so one
//    assignment sent to 20 trainees is 1 assignment / 20 recipients.
//
//  * "Today" is the database server's own date (CURDATE()), the same clock
//    every session status and week boundary in the app is written with.
//    Weeks run Friday -> Thursday, like Weekly Reports and Activity
//    (utils/weekPeriod.js).

const { shiftDate } = require("./weekPeriod");

const MAX_RANGE_DAYS = 3660; // ten years
const PRESETS = ["week", "lastweek", "month", "lastmonth", "year", "all"];

function isValidDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
function daysBetween(a, b) {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}
function weekdayMon0(s) {
  const [y, m, d] = s.split("-").map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Mon=0 .. Sun=6, like MySQL WEEKDAY()
}
/** The Friday that starts the week containing `s`. */
function fridayOf(s) {
  return shiftDate(s, -((weekdayMon0(s) - 4 + 7) % 7));
}
function monthStart(s) {
  return s.slice(0, 8) + "01";
}
function monthEnd(s) {
  const [y, m] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function nextMonth(s) {
  const [y, m] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/**
 * Resolves the requested period. A preset is computed on the server from
 * the database's own date (never from the browser's clock, which used to
 * shift "This Month" to the last day of the previous month for anyone east
 * of UTC). Returns { from, to, preset } or { error }.
 */
async function resolveRange(db, groupId, query, today) {
  const preset = query.preset ? String(query.preset) : null;
  if (preset) {
    if (!PRESETS.includes(preset)) return { error: "Unknown period" };
    if (preset === "week") {
      const from = fridayOf(today);
      return { from, to: shiftDate(from, 6), preset };
    }
    if (preset === "lastweek") {
      const from = shiftDate(fridayOf(today), -7);
      return { from, to: shiftDate(from, 6), preset };
    }
    if (preset === "month") return { from: monthStart(today), to: monthEnd(today), preset };
    if (preset === "lastmonth") {
      const from = monthStart(shiftDate(monthStart(today), -1));
      return { from, to: monthEnd(from), preset };
    }
    if (preset === "year") return { from: today.slice(0, 4) + "-01-01", to: today.slice(0, 4) + "-12-31", preset };
    // "all": from the Group's first activity or assignment to today.
    const first = await firstRecordDate(db, groupId);
    const from = first && first < today ? first : today;
    return { from, to: today, preset };
  }
  const from = query.from != null ? String(query.from) : "";
  const to = query.to != null ? String(query.to) : "";
  if (!from && !to) {
    const f = fridayOf(today);
    return { from: f, to: shiftDate(f, 6), preset: "week" };
  }
  if (!isValidDate(from) || !isValidDate(to)) return { error: "Enter both dates as valid dates." };
  if (from > to) return { error: "The start date must be on or before the end date." };
  if (daysBetween(from, to) + 1 > MAX_RANGE_DAYS) return { error: "Choose a period of at most ten years." };
  return { from, to, preset: null };
}

async function firstRecordDate(db, groupId) {
  const { rows } = await db.query(
    `SELECT MIN(d) AS first FROM (
       SELECT MIN(s.session_date) AS d FROM sessions s JOIN students st ON st.id = s.student_id WHERE st.group_id = ?
       UNION ALL
       SELECT MIN(COALESCE(a.due_date, DATE(a.created_at))) FROM assignments a JOIN students st ON st.id = a.student_id WHERE st.group_id = ?
     ) x`,
    [groupId, groupId]
  );
  return rows[0] && rows[0].first ? String(rows[0].first).slice(0, 10) : null;
}

/** Day buckets up to ~2 months, Friday weeks up to ~13 months, then months. */
function bucketing(from, to) {
  const days = daysBetween(from, to) + 1;
  const unit = days <= 62 ? "day" : days <= 400 ? "week" : "month";
  const keyOf = unit === "day" ? (d) => d : unit === "week" ? fridayOf : monthStart;
  const keys = [];
  let k = keyOf(from);
  const last = keyOf(to);
  while (k <= last) {
    keys.push(k);
    k = unit === "day" ? shiftDate(k, 1) : unit === "week" ? shiftDate(k, 7) : nextMonth(k);
  }
  return { unit, keyOf, keys };
}

// ---------------------------------------------------------------------------
// The shared building blocks. Analytics, Weekly Reports and the Master
// Trainer Dashboard all call these -- none of them computes an activity,
// attendance or assignment figure on its own -- so the same period shows
// the same numbers on every page.
// ---------------------------------------------------------------------------

/**
 * No practical date limit (Dashboard totals). Not 9999-12-31: the
 * assignments query adds a day to the end of the period
 * (DATE_ADD(to, INTERVAL 1 DAY)), which is NULL past 9999-12-31 and silently
 * dropped every assignment without a due date from the totals.
 */
const ALL_TIME = { from: "1000-01-01", to: "2999-12-31" };

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * The Group's trainees' ids. Every report query below takes them as a fixed
 * list (student_id IN (...)) rather than joining students: with constants
 * MySQL range-scans (student_id, date) for each trainee and reads only the
 * period's rows; joined, it read each trainee's whole history and filtered
 * afterwards. Measured on a 250-trainee Group with four years of data: one
 * week 255 ms -> 13 ms, one year 314 ms -> 120 ms, all time unchanged.
 */
async function groupTraineeIds(db, groupId) {
  const { rows } = await db.query("SELECT id FROM students WHERE group_id = ?", [groupId]);
  return rows.map((r) => Number(r.id));
}

/**
 * The Group's activities dated from..to, one row each:
 * { kind: "o" (Group session day) | "s" (single), id, d: "YYYY-MM-DD",
 *   status: completed | scheduled | cancelled, trainees }.
 * Driven from the Group's trainees (STRAIGHT_JOIN: students first, then
 * their session rows through idx_sessions_student_date). A trainee row of a
 * Group session carries the day's date -- every edit of the day updates
 * both (groupSessions.js). Left to itself the optimizer started from
 * sessions' occasion index and read every Group's rows: on four years of
 * five Groups (91k session rows) 530 ms vs 110 ms this way.
 */
async function loadActivities(db, { groupId, from, to }) {
  const ids = await groupTraineeIds(db, groupId);
  if (!ids.length) return [];
  const { rows } = await db.query(
    `SELECT 'o' AS kind, s.occasion_id AS id, MIN(s.session_date) AS d,
            CASE WHEN SUM(s.status = 'completed') > 0 THEN 'completed'
                 WHEN SUM(s.status = 'scheduled') > 0 THEN 'scheduled'
                 ELSE 'cancelled' END AS status,
            COUNT(*) AS trainees
       FROM sessions s
      WHERE s.student_id IN (?) AND s.session_date BETWEEN ? AND ? AND s.occasion_id IS NOT NULL
      GROUP BY s.occasion_id
     UNION ALL
     SELECT 's', s.id, s.session_date, s.status, 1
       FROM sessions s
      WHERE s.student_id IN (?) AND s.session_date BETWEEN ? AND ? AND s.occasion_id IS NULL`,
    [ids, from, to, ids, from, to]
  );
  return rows.map((r) => ({ kind: r.kind, id: Number(r.id), d: String(r.d).slice(0, 10), status: r.status, trainees: Number(r.trainees) }));
}

/** Counts by status. "upcoming" vs "notMarked" split scheduled ones on `today`. */
function summarizeActivities(acts, today) {
  const out = { total: 0, completed: 0, upcoming: 0, notMarked: 0, cancelled: 0 };
  for (const a of acts) {
    out.total += 1;
    if (a.status === "completed") out.completed += 1;
    else if (a.status === "cancelled") out.cancelled += 1;
    else if (a.d >= today) out.upcoming += 1;
    else out.notMarked += 1;
  }
  return out;
}

/** Attendance of the trainee rows of the period's non-cancelled activities, up to today. */
async function attendanceSummary(db, { groupId, from, to, today }) {
  const ids = await groupTraineeIds(db, groupId);
  if (!ids.length) return { expected: 0, recorded: 0, attended: 0, absent: 0, excused: 0, ratePct: null };
  const { rows } = await db.query(
    `SELECT COUNT(*) AS expected,
            COUNT(att.id) AS recorded,
            COALESCE(SUM(att.status IN ('present', 'partial')), 0) AS attended,
            COALESCE(SUM(att.status = 'absent'), 0) AS absent,
            COALESCE(SUM(att.status = 'excused'), 0) AS excused
       FROM sessions s
       LEFT JOIN attendance att ON att.session_id = s.id
      WHERE s.student_id IN (?) AND s.session_date BETWEEN ? AND LEAST(?, ?) AND s.status <> 'cancelled'`,
    [ids, from, to, today]
  );
  const r = rows[0];
  const out = {
    expected: Number(r.expected),
    recorded: Number(r.recorded),
    attended: Number(r.attended),
    absent: Number(r.absent),
    excused: Number(r.excused),
  };
  out.ratePct = pct(out.attended, out.recorded);
  return out;
}

/**
 * Assignments to the Group's trainees with their live status, one pass,
 * grouped by sender (each assignment has one sender, so the per-sender
 * distinct counts add up to the Group's). Returns { totals, bySender }.
 */
async function assignmentSummary(db, { groupId, from, to, today }) {
  const ids = await groupTraineeIds(db, groupId);
  const totals = { assignments: 0, recipients: 0, completed: 0, submitted: 0, overdue: 0, pending: 0 };
  const bySender = new Map();
  if (!ids.length) {
    totals.completionRatePct = null;
    return { totals, bySender };
  }
  // In the period: due in it -- or, with no due date, created in it. Two
  // index ranges (UNION ALL; a row has a due date or it doesn't, so nothing
  // is counted twice) instead of an OR, which no index can serve.
  const { rows } = await db.query(
    `SELECT x.supervisor_id, COUNT(*) AS recipients,
            COUNT(DISTINCT COALESCE(CONCAT('b', x.batch_id), CONCAT('a', x.id))) AS assignments,
            COALESCE(SUM(x.st = 'completed'), 0) AS completed,
            COALESCE(SUM(x.st = 'submitted'), 0) AS submitted,
            COALESCE(SUM(x.st = 'overdue'), 0) AS overdue,
            COALESCE(SUM(x.st = 'pending'), 0) AS pending
       FROM (
         SELECT a.id, a.batch_id, a.supervisor_id,
                CASE WHEN a.status = 'completed' THEN 'completed'
                     WHEN a.status = 'submitted' OR EXISTS (SELECT 1 FROM assignment_submissions sub WHERE sub.assignment_id = a.id) THEN 'submitted'
                     WHEN a.due_date IS NOT NULL AND a.due_date < ? THEN 'overdue'
                     ELSE 'pending' END AS st
           FROM (
             SELECT id, batch_id, supervisor_id, status, due_date FROM assignments
              WHERE student_id IN (?) AND due_date BETWEEN ? AND ?
             UNION ALL
             SELECT id, batch_id, supervisor_id, status, due_date FROM assignments
              WHERE student_id IN (?) AND due_date IS NULL AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)
           ) a
       ) x
      GROUP BY x.supervisor_id`,
    [today, ids, from, to, ids, from, to]
  );
  for (const g of rows) {
    for (const k of Object.keys(totals)) totals[k] += Number(g[k]);
    bySender.set(Number(g.supervisor_id), { assignments: Number(g.assignments), recipients: Number(g.recipients), completed: Number(g.completed) });
  }
  totals.completionRatePct = pct(totals.completed, totals.recipients);
  return { totals, bySender };
}

/**
 * Who delivered each activity. An activity is credited to:
 *   - its own trainer (provided_by_*, or whoever logged it when no provider
 *     was set -- the same rule as hours), and
 *   - every trainer of a multi-trainer day (session_contributions,
 *     migration 040) -- account, Guest Trainer or External Trainer.
 * Each trainer counts an activity at most once, so a lead who is also a
 * contributor isn't doubled; an activity with three trainers counts once
 * for each of them. Returns Map(trainerKey -> Map(activityKey -> status)),
 * trainerKey "s:<supervisor id>" | "g:<guest id>" | "e:<external id>".
 */
async function creditTrainers(db, acts) {
  const credits = new Map();
  const statusOf = new Map(acts.map((a) => [a.kind + a.id, a.status]));
  const credit = (who, key) => {
    if (!credits.has(who)) credits.set(who, new Map());
    credits.get(who).set(key, statusOf.get(key));
  };
  for (const [kind, table, contribCol] of [["o", "session_occasions", "occasion_id"], ["s", "sessions", "session_id"]]) {
    const ids = acts.filter((a) => a.kind === kind).map((a) => a.id);
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      const [{ rows: leads }, { rows: contribs }] = await Promise.all([
        db.query(
          `SELECT id, provided_by_guest_trainer_id AS g, provided_by_external_trainer_id AS e,
                  IF(provided_by_guest_trainer_id IS NULL AND provided_by_external_trainer_id IS NULL,
                     COALESCE(provided_by_supervisor_id, supervisor_id), NULL) AS s
             FROM ${table} WHERE id IN (?)`,
          [chunk]
        ),
        db.query(
          `SELECT ${contribCol} AS id, supervisor_id AS s, guest_trainer_id AS g, external_trainer_id AS e
             FROM session_contributions WHERE ${contribCol} IN (?)`,
          [chunk]
        ),
      ]);
      for (const r of [...leads, ...contribs]) {
        for (const k of ["s", "g", "e"]) if (r[k] != null) credit(`${k}:${Number(r[k])}`, kind + r.id);
      }
    }
  }
  return credits;
}

/**
 * One row per trainer: every member of the Group (even with nothing in the
 * period) plus anyone else who delivered one of its activities or sent its
 * trainees an assignment -- a former member, a trainer of another Group, a
 * Guest or External Trainer -- so nothing delivered is left out.
 *   activitiesDelivered = completed activities credited to them
 *   activitiesPlanned   = credited activities that weren't cancelled
 */
async function trainerTable(db, { groupId, credits, bySender, membersOnly = false }) {
  const { rows: members } = await db.query(
    `SELECT s.id, s.full_name, s.supervisor_type, uc.status
       FROM supervisors s JOIN user_credentials uc ON uc.id = s.id
      WHERE s.group_id = ?
      ORDER BY s.supervisor_type = 'primary' DESC, s.full_name`,
    [groupId]
  );
  const memberKeys = new Set(members.map((t) => `s:${Number(t.id)}`));
  const others = { s: [], g: [], e: [] };
  if (!membersOnly) {
    for (const key of credits.keys()) {
      if (memberKeys.has(key)) continue;
      const [k, id] = key.split(":");
      others[k].push(Number(id));
    }
    for (const id of bySender.keys()) if (!memberKeys.has(`s:${id}`) && !others.s.includes(id)) others.s.push(id);
  }
  const names = new Map();
  const lookups = [
    ["s", "SELECT s.id, s.full_name, s.supervisor_type, uc.status FROM supervisors s JOIN user_credentials uc ON uc.id = s.id WHERE s.id IN (?)"],
    ["g", "SELECT id, full_name FROM guest_trainers WHERE id IN (?)"],
    ["e", "SELECT id, full_name FROM external_trainers WHERE id IN (?)"],
  ];
  await Promise.all(
    lookups.map(async ([k, sql]) => {
      if (!others[k].length) return;
      const { rows } = await db.query(sql, [others[k]]);
      rows.forEach((r) => names.set(`${k}:${Number(r.id)}`, r));
    })
  );
  const row = (key, base) => {
    const [k, id] = key.split(":");
    const s = (k === "s" && bySender.get(Number(id))) || { assignments: 0, recipients: 0, completed: 0 };
    const mine = credits.get(key) || new Map();
    let delivered = 0, planned = 0;
    for (const st of mine.values()) {
      if (st === "completed") delivered += 1;
      if (st !== "cancelled") planned += 1;
    }
    return {
      key,
      id: Number(id),
      kind: k === "s" ? "account" : k === "g" ? "guest" : "external",
      name: base.name,
      isMasterTrainer: !!base.isMasterTrainer,
      inGroup: !!base.inGroup,
      active: base.active !== false,
      activitiesDelivered: delivered,
      activitiesPlanned: planned,
      assignmentsSent: s.assignments,
      assignmentRecipients: s.recipients,
      assignmentsCompleted: s.completed,
      assignmentCompletionPct: pct(s.completed, s.recipients),
    };
  };
  const out = members.map((t) =>
    row(`s:${Number(t.id)}`, { name: t.full_name, isMasterTrainer: t.supervisor_type === "primary", inGroup: true, active: t.status === "active" })
  );
  for (const k of ["s", "g", "e"]) {
    for (const id of others[k]) {
      const n = names.get(`${k}:${id}`);
      out.push(
        row(`${k}:${id}`, {
          name: n ? n.full_name : "Unknown trainer",
          isMasterTrainer: k === "s" && n && n.supervisor_type === "primary",
          inGroup: false,
          active: k !== "s" || !n || n.status === "active",
        })
      );
    }
  }
  return out;
}

/**
 * The activities themselves, for a list (Weekly Reports): one item per
 * activity -- a Group session once, with how many of the Group's trainees
 * it had -- ordered by date and time, with its trainers attached exactly
 * like every other activity list (contributions.js).
 */
async function activityDetails(db, acts) {
  const occIds = acts.filter((a) => a.kind === "o").map((a) => a.id);
  const sesIds = acts.filter((a) => a.kind === "s").map((a) => a.id);
  const pick = (alias) => `${alias}.title, ht.label AS type_label, ${alias}.session_type, ${alias}.session_date AS date, ${alias}.session_time AS time,
      ${alias}.duration_minutes, creator.id AS logged_by_id, creator.full_name AS logged_by,
      COALESCE(gp.full_name, ep.full_name, prov.full_name, creator.full_name) AS provided_by,
      ${alias}.provided_by_guest_trainer_id AS guest_id, ${alias}.provided_by_external_trainer_id AS external_id`;
  const joins = (alias) => `JOIN hour_types ht ON ht.code = ${alias}.session_type
      JOIN supervisors creator ON creator.id = ${alias}.supervisor_id
      LEFT JOIN supervisors prov ON prov.id = ${alias}.provided_by_supervisor_id
      LEFT JOIN guest_trainers gp ON gp.id = ${alias}.provided_by_guest_trainer_id
      LEFT JOIN external_trainers ep ON ep.id = ${alias}.provided_by_external_trainer_id`;
  const [occ, ses] = await Promise.all([
    occIds.length ? db.query(`SELECT 'o' AS kind, so.id, NULL AS student_name, ${pick("so")} FROM session_occasions so ${joins("so")} WHERE so.id IN (?)`, [occIds]) : { rows: [] },
    sesIds.length
      ? db.query(`SELECT 's' AS kind, s.id, st.full_name AS student_name, ${pick("s")} FROM sessions s JOIN students st ON st.id = s.student_id ${joins("s")} WHERE s.id IN (?)`, [sesIds])
      : { rows: [] },
  ]);
  const byKey = new Map(acts.map((a) => [a.kind + a.id, a]));
  const items = [...occ.rows, ...ses.rows].map((r) => {
    const a = byKey.get(r.kind + Number(r.id));
    return {
      kind: r.kind === "o" ? "group" : "single",
      id: Number(r.id),
      title: r.title,
      typeLabel: r.type_label,
      date: String(r.date).slice(0, 10),
      time: r.time,
      durationMinutes: r.duration_minutes,
      status: a.status,
      trainees: a.trainees,
      studentName: r.student_name,
      trainerName: r.logged_by,
      loggedById: Number(r.logged_by_id),
      providedByName: r.provided_by,
      providedByIsGuest: r.guest_id != null,
      providedByExternalTrainerId: r.external_id ?? null,
      providedByIsExternal: r.external_id != null,
    };
  });
  items.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : String(x.time || "99").localeCompare(String(y.time || "99"))));
  const { attachContributions } = require("./contributions");
  return attachContributions(db, items, (it) => [it.kind === "group" ? "occasion" : "session", it.id]);
}

/**
 * The Analytics page: everything for one period. Routes must pass the
 * request's own connection (db), never the pool: a request already holds a
 * connection for its whole life, and taking extra ones in parallel
 * deadlocked the 10-connection pool under 25 concurrent users (measured).
 */
async function groupAnalytics(db, { groupId, from, to, today }) {
  const [acts, attendance, asg] = await Promise.all([
    loadActivities(db, { groupId, from, to }),
    attendanceSummary(db, { groupId, from, to, today }),
    assignmentSummary(db, { groupId, from, to, today }),
  ]);
  const activities = summarizeActivities(acts, today);

  const { unit, keyOf, keys } = bucketing(from, to);
  const series = new Map(keys.map((k) => [k, { start: k, completed: 0, scheduled: 0, cancelled: 0 }]));
  for (const a of acts) {
    const b = series.get(keyOf(a.d));
    if (b) b[a.status === "completed" ? "completed" : a.status === "cancelled" ? "cancelled" : "scheduled"] += 1;
  }

  const credits = await creditTrainers(db, acts.filter((a) => a.status === "completed"));
  const trainers = await trainerTable(db, { groupId, credits, bySender: asg.bySender });

  return {
    range: { from, to, today, days: daysBetween(from, to) + 1 },
    activities,
    attendance,
    assignments: asg.totals,
    trend: { unit, buckets: keys.map((k) => series.get(k)) },
    trainers,
  };
}

/** Activities per Friday-to-Thursday week, for the Weekly Reports picker. */
async function activitiesPerWeek(db, { groupId, weekStarts }) {
  if (!weekStarts.length) return new Map();
  const sorted = [...weekStarts].sort();
  const acts = await loadActivities(db, { groupId, from: sorted[0], to: shiftDate(sorted[sorted.length - 1], 6) });
  const counts = new Map(weekStarts.map((w) => [w, 0]));
  for (const a of acts) {
    const w = fridayOf(a.d);
    if (counts.has(w)) counts.set(w, counts.get(w) + 1);
  }
  return counts;
}

/** Activities per period, keyed by each period's start: [{ start, end }] (inclusive). */
async function activitiesPerPeriod(db, { groupId, periods }) {
  if (!periods.length) return new Map();
  const from = periods.reduce((m, p) => (p.start < m ? p.start : m), periods[0].start);
  const to = periods.reduce((m, p) => (p.end > m ? p.end : m), periods[0].end);
  const acts = await loadActivities(db, { groupId, from, to });
  const counts = new Map(periods.map((p) => [p.start, 0]));
  for (const a of acts) {
    const p = periods.find((x) => a.d >= x.start && a.d <= x.end);
    if (p) counts.set(p.start, counts.get(p.start) + 1);
  }
  return counts;
}

module.exports = {
  ALL_TIME,
  MAX_RANGE_DAYS,
  groupTraineeIds,
  isValidDate,
  fridayOf,
  bucketing,
  resolveRange,
  loadActivities,
  summarizeActivities,
  attendanceSummary,
  assignmentSummary,
  creditTrainers,
  trainerTable,
  activityDetails,
  activitiesPerWeek,
  activitiesPerPeriod,
  groupAnalytics,
};
