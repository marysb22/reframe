// Master Trainer -> Insights -> Needs Attention, and the Weekly Report's
// Recommendations / trainee buckets: one implementation of every alert rule.
//
// Alerts are not stored. They are recomputed from the live data on every
// request, so an alert disappears by itself as soon as the issue behind it
// is resolved (the assignment is handed in, the attendance is corrected, the
// trainer logs an activity, the activity is marked completed or cancelled).
//
// Each rule reuses the definitions of Analytics (utils/mtAnalytics.js), so
// the same fact reads the same on every page:
//
//  * Which Group a record belongs to: the Group of the TRAINEE it is for
//    (students.group_id), whoever logged or sent it.
//
//  * overdue_assignment (high): a trainee's assignment past its due date,
//    not completed and nothing handed in -- the "overdue" live status of the
//    Assignments page and Analytics. An assignment with no due date is never
//    overdue. ONE alert per trainee (how many, and the oldest).
//
//  * low_attendance (medium): attendance below 70% over the last 30 days up
//    to today. Exactly Analytics' attendance: the trainee's non-cancelled
//    activities in the window that HAVE an attendance record; rate =
//    present or partial / recorded. A missing record is not an absence --
//    a trainee with no record in the window gets no alert.
//
//  * tot_inactive (medium): a Trainer (ToT) of the Group, with an active
//    account, whose last training activity is more than 14 days ago.
//    "Their" activities are credited exactly like Analytics' Trainers table:
//    the activity's own trainer (its provider, or whoever logged it when no
//    provider was set) and every trainer of a multi-trainer day. Only real
//    activity counts: not cancelled, and dated today or earlier (a session
//    planned for next month is not activity). The 14 days are counted from
//    the later of that activity, the day their account was created and their
//    training start date -- someone who joined last week or whose training
//    hasn't started can't have been inactive for 14 days.
//
//  * unmarked_session (medium): a training activity whose date has passed
//    and that is still "scheduled" -- Analytics' "Not marked". One alert per
//    activity: a Group session day once, however many trainees it has (the
//    old rule listed it once per trainee). A future activity is never one.
//
// Thresholds and severities are the ones the page has always used; they are
// listed once in RULES and sent to the page, which never hardcodes them.

const RULES = {
  overdue_assignment: { severity: "high", label: "Overdue assignments" },
  low_attendance: { severity: "medium", label: "Low attendance", windowDays: 30, thresholdPct: 70 },
  tot_inactive: { severity: "medium", label: "Trainer inactivity", inactiveDays: 14 },
  unmarked_session: { severity: "medium", label: "Unmarked training activity" },
};
const CATEGORIES = Object.keys(RULES);
const SEVERITIES = ["high", "medium", "low"];
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

const isoDay = (v) => (v == null ? null : String(v).slice(0, 10));
const dayNum = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
const daysBetween = (a, b) => Math.round(dayNum(b) - dayNum(a));
const shift = (s, n) => new Date((dayNum(s) + n) * 86400000).toISOString().slice(0, 10);
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const chunks = (arr, n = 1000) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

/** The Group's trainees with what an alert shows about them. */
async function groupTrainees(db, groupId) {
  const { rows } = await db.query(
    `SELECT st.id, st.full_name, st.lifecycle_status, uc.member_code, uc.status AS account_status
       FROM students st JOIN user_credentials uc ON uc.id = st.id
      WHERE st.group_id = ?`,
    [groupId]
  );
  return new Map(rows.map((r) => [Number(r.id), r]));
}

function traineeContext(t) {
  return {
    memberCode: t ? t.member_code : null,
    lifecycleStatus: t ? t.lifecycle_status : null,
    accountActive: t ? t.account_status === "active" : null,
  };
}

async function overdueAssignments(db, ids, trainees, today) {
  if (!ids.length) return [];
  // Same status rule as mtAnalytics.assignmentSummary (CASE ... 'overdue').
  const { rows } = await db.query(
    `SELECT a.student_id, COUNT(*) AS n, MIN(a.due_date) AS oldest, MAX(a.due_date) AS newest,
            SUBSTRING_INDEX(GROUP_CONCAT(a.title ORDER BY a.due_date ASC, a.id ASC SEPARATOR '\\n'), '\\n', 1) AS oldest_title
       FROM assignments a
      WHERE a.student_id IN (?) AND a.due_date < ? AND a.status NOT IN ('completed', 'submitted')
        AND NOT EXISTS (SELECT 1 FROM assignment_submissions sub WHERE sub.assignment_id = a.id)
      GROUP BY a.student_id`,
    [ids, today]
  );
  return rows.map((r) => {
    const t = trainees.get(Number(r.student_id));
    const n = Number(r.n);
    const oldest = isoDay(r.oldest);
    const days = daysBetween(oldest, today);
    return {
      ruleId: "overdue_assignment",
      entityType: "trainee",
      entityId: Number(r.student_id),
      studentId: Number(r.student_id),
      entityName: t ? t.full_name : "Unknown trainee",
      count: n,
      detail:
        n === 1
          ? `"${r.oldest_title}" was due ${oldest}`
          : `${n} overdue assignments -- the oldest, "${r.oldest_title}", was due ${oldest}`,
      since: oldest,
      daysElapsed: days,
      facts: { overdue: n, oldestTitle: r.oldest_title, oldestDue: oldest, newestDue: isoDay(r.newest), daysOverdue: days },
      ...traineeContext(t),
      sortKey: -days,
    };
  });
}

async function lowAttendance(db, ids, trainees, today) {
  if (!ids.length) return [];
  const rule = RULES.low_attendance;
  const from = shift(today, -rule.windowDays);
  // Same rows as mtAnalytics.attendanceSummary, per trainee.
  const { rows } = await db.query(
    `SELECT s.student_id,
            COUNT(*) AS expected,
            COUNT(att.id) AS recorded,
            COALESCE(SUM(att.status IN ('present', 'partial')), 0) AS attended,
            COALESCE(SUM(att.status = 'absent'), 0) AS absent,
            COALESCE(SUM(att.status = 'excused'), 0) AS excused
       FROM sessions s
       LEFT JOIN attendance att ON att.session_id = s.id
      WHERE s.student_id IN (?) AND s.session_date BETWEEN ? AND ? AND s.status <> 'cancelled'
      GROUP BY s.student_id
     HAVING recorded >= 1 AND attended * 100 < ? * recorded`,
    [ids, from, today, rule.thresholdPct]
  );
  return rows.map((r) => {
    const t = trainees.get(Number(r.student_id));
    const recorded = Number(r.recorded);
    const attended = Number(r.attended);
    const rate = Math.round((attended / recorded) * 1000) / 10;
    return {
      ruleId: "low_attendance",
      entityType: "trainee",
      entityId: Number(r.student_id),
      studentId: Number(r.student_id),
      entityName: t ? t.full_name : "Unknown trainee",
      count: null,
      detail: `Attendance is ${rate}% over the last ${rule.windowDays} days -- attended ${attended} of ${recorded} recorded (below the ${rule.thresholdPct}% threshold)`,
      since: from,
      daysElapsed: null,
      facts: {
        ratePct: rate,
        attended,
        recorded,
        absent: Number(r.absent),
        excused: Number(r.excused),
        notRecorded: Number(r.expected) - recorded,
        from,
        to: today,
      },
      ...traineeContext(t),
      sortKey: rate,
    };
  });
}

async function inactiveTrainers(db, groupId, today) {
  const rule = RULES.tot_inactive;
  const real = "s.status <> 'cancelled' AND s.session_date <= ?";
  const noOtherProvider = "s.provided_by_guest_trainer_id IS NULL AND s.provided_by_external_trainer_id IS NULL";
  const { rows } = await db.query(
    `SELECT sup.id, sup.full_name, uc.member_code, DATE(sup.created_at) AS joined, sup.training_start_date
       FROM supervisors sup JOIN user_credentials uc ON uc.id = sup.id
      WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training' AND uc.status = 'active'`,
    [groupId]
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  // Measured on a 250-trainee Group with four years of history: the same
  // lookups written as correlated subqueries took 36 s (MySQL scanned the
  // whole sessions table once per trainer for the provider lookup); as one
  // grouped query per kind over the trainers' ids, plus a newest-first
  // index walk per trainer for the sessions they logged, about 60 ms.
  const lastLogged = new Map();
  for (const id of ids) {
    const { rows: r } = await db.query(
      `SELECT s.session_date FROM sessions s
        WHERE s.supervisor_id = ? AND s.session_date <= ? AND s.provided_by_supervisor_id IS NULL AND ${noOtherProvider} AND s.status <> 'cancelled'
        ORDER BY s.session_date DESC LIMIT 1`,
      [id, today]
    );
    if (r.length) lastLogged.set(id, r[0].session_date);
  }
  const grouped = async (sql, params) => {
    const { rows: r } = await db.query(sql, params);
    return new Map(r.map((x) => [Number(x.id), x.d]));
  };
  const [lastProvided, lastContribSession, lastContribGroup, nextScheduled] = await Promise.all([
    grouped(
      `SELECT s.provided_by_supervisor_id AS id, MAX(s.session_date) AS d FROM sessions s
        WHERE s.provided_by_supervisor_id IN (?) AND ${noOtherProvider} AND ${real} GROUP BY s.provided_by_supervisor_id`,
      [ids, today]
    ),
    grouped(
      `SELECT c.supervisor_id AS id, MAX(s.session_date) AS d FROM session_contributions c JOIN sessions s ON s.id = c.session_id
        WHERE c.supervisor_id IN (?) AND ${real} GROUP BY c.supervisor_id`,
      [ids, today]
    ),
    grouped(
      `SELECT c.supervisor_id AS id, MAX(o.session_date) AS d FROM session_contributions c JOIN session_occasions o ON o.id = c.occasion_id
        WHERE c.supervisor_id IN (?) AND o.session_date <= ?
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.occasion_id = o.id AND s.status <> 'cancelled')
        GROUP BY c.supervisor_id`,
      [ids, today]
    ),
    grouped(
      `SELECT s.supervisor_id AS id, MIN(s.session_date) AS d FROM sessions s
        WHERE s.supervisor_id IN (?) AND s.status = 'scheduled' AND s.session_date > ? GROUP BY s.supervisor_id`,
      [ids, today]
    ),
  ]);
  const out = [];
  for (const r of rows) {
    const id = Number(r.id);
    r.next_scheduled = nextScheduled.get(id);
    const last = [lastLogged.get(id), lastProvided.get(id), lastContribSession.get(id), lastContribGroup.get(id)]
      .map(isoDay)
      .filter(Boolean)
      .sort()
      .pop() || null;
    const joined = isoDay(r.joined);
    const start = isoDay(r.training_start_date);
    const expectedFrom = [joined, start].filter(Boolean).sort().pop();
    const reference = [last, expectedFrom].filter(Boolean).sort().pop();
    const days = daysBetween(reference, today);
    if (days <= rule.inactiveDays) continue;
    const next = isoDay(r.next_scheduled);
    let detail;
    if (last && last >= expectedFrom) detail = `No training activity logged in the last ${days} days -- the last was on ${last}`;
    else if (last) detail = `No training activity logged since ${reference} (${days} days) -- the last was on ${last}`;
    else detail = `No training activity logged yet -- ${days} days since ${reference === start && start !== joined ? "their training started" : "they joined"} (${reference})`;
    out.push({
      ruleId: "tot_inactive",
      entityType: "trainer",
      entityId: Number(r.id),
      studentId: null,
      entityName: r.full_name,
      count: null,
      detail,
      since: last,
      daysElapsed: days,
      facts: { lastActivity: last, joined, trainingStart: start, countedFrom: reference, daysInactive: days, nextScheduled: next },
      memberCode: r.member_code,
      lifecycleStatus: null,
      accountActive: true,
      sortKey: -days,
    });
  }
  return out;
}

/**
 * Activities past their date and still "scheduled", with the trainees of the
 * Group each one has. Group session day: unmarked only when none of the
 * Group's trainee rows of that day is completed (Analytics' status rule).
 */
async function unmarkedActivities(db, ids, trainees, today) {
  if (!ids.length) return { items: [], byTrainee: new Map() };
  const { rows: cand } = await db.query(
    "SELECT s.id, s.occasion_id, s.student_id FROM sessions s WHERE s.student_id IN (?) AND s.session_date < ? AND s.status = 'scheduled'",
    [ids, today]
  );
  if (!cand.length) return { items: [], byTrainee: new Map() };
  const occIds = [...new Set(cand.filter((c) => c.occasion_id != null).map((c) => Number(c.occasion_id)))];
  const completedOcc = new Set();
  for (const part of chunks(occIds)) {
    const { rows } = await db.query(
      "SELECT DISTINCT occasion_id FROM sessions WHERE occasion_id IN (?) AND student_id IN (?) AND status = 'completed'",
      [part, ids]
    );
    rows.forEach((r) => completedOcc.add(Number(r.occasion_id)));
  }
  const acts = new Map(); // key -> { kind, id, studentIds }
  for (const c of cand) {
    const occ = c.occasion_id != null ? Number(c.occasion_id) : null;
    if (occ != null && completedOcc.has(occ)) continue;
    const key = occ != null ? `o${occ}` : `s${Number(c.id)}`;
    if (!acts.has(key)) acts.set(key, { kind: occ != null ? "o" : "s", id: occ != null ? occ : Number(c.id), studentIds: [] });
    acts.get(key).studentIds.push(Number(c.student_id));
  }
  const byTrainee = new Map();
  for (const a of acts.values()) for (const sid of a.studentIds) byTrainee.set(sid, (byTrainee.get(sid) || 0) + 1);

  const details = new Map();
  const cols = (x) => `${x}.id, ${x}.title, ${x}.session_date, ${x}.session_time, ht.label AS type_label,
      creator.full_name AS logged_by,
      COALESCE(gp.full_name, ep.full_name, prov.full_name, creator.full_name) AS provided_by`;
  const joins = (x) => `LEFT JOIN hour_types ht ON ht.code = ${x}.session_type
      LEFT JOIN supervisors creator ON creator.id = ${x}.supervisor_id
      LEFT JOIN supervisors prov ON prov.id = ${x}.provided_by_supervisor_id
      LEFT JOIN guest_trainers gp ON gp.id = ${x}.provided_by_guest_trainer_id
      LEFT JOIN external_trainers ep ON ep.id = ${x}.provided_by_external_trainer_id`;
  for (const [kind, table] of [["o", "session_occasions"], ["s", "sessions"]]) {
    const list = [...acts.values()].filter((a) => a.kind === kind).map((a) => a.id);
    for (const part of chunks(list)) {
      const { rows } = await db.query(`SELECT ${cols("x")} FROM ${table} x ${joins("x")} WHERE x.id IN (?)`, [part]);
      rows.forEach((r) => details.set(kind + Number(r.id), r));
    }
  }

  const items = [];
  for (const [key, a] of acts) {
    const d = details.get(key) || {};
    const date = isoDay(d.session_date);
    const days = daysBetween(date, today);
    const n = a.studentIds.length;
    const single = a.kind === "s" ? trainees.get(a.studentIds[0]) : null;
    const what = d.title ? `"${d.title}"` : d.type_label || "Training activity";
    const with_ = d.provided_by ? ` with ${d.provided_by}` : "";
    items.push({
      ruleId: "unmarked_session",
      entityType: a.kind === "o" ? "group_session" : "session",
      entityId: a.id,
      studentId: a.kind === "s" ? a.studentIds[0] : null,
      entityName: a.kind === "s" ? (single ? single.full_name : "Unknown trainee") : `Group session · ${plural(n, "trainee")}`,
      count: n,
      detail: `${what}${with_} on ${date} was never marked completed or cancelled`,
      since: date,
      daysElapsed: days,
      facts: {
        title: d.title || null,
        type: d.type_label || null,
        date,
        time: d.session_time ? String(d.session_time).slice(0, 5) : null,
        trainer: d.provided_by || null,
        loggedBy: d.logged_by || null,
        trainees: n,
        groupSession: a.kind === "o",
        daysAgo: days,
      },
      ...(a.kind === "s" ? traineeContext(single) : { memberCode: null, lifecycleStatus: null, accountActive: null }),
      sortKey: -days,
    });
  }
  return { items, byTrainee };
}

/**
 * Every current alert of the Group, sorted: severity, then the rule order of
 * RULES, then most serious first (oldest / lowest). Each item has a stable
 * key `<rule>:<entityType>:<entityId>`; no two items share one.
 * Also returns unmarkedByTrainee: Map(traineeId -> unmarked activities).
 */
async function computeNeedsAttention(db, { groupId, today }) {
  const trainees = await groupTrainees(db, groupId);
  const ids = [...trainees.keys()];
  const [overdue, attendance, trainers, unmarked] = await Promise.all([
    overdueAssignments(db, ids, trainees, today),
    lowAttendance(db, ids, trainees, today),
    inactiveTrainers(db, groupId, today),
    unmarkedActivities(db, ids, trainees, today),
  ]);
  const items = [...overdue, ...attendance, ...trainers, ...unmarked.items].map((i) => ({
    key: `${i.ruleId}:${i.entityType}:${i.entityId}`,
    category: i.ruleId,
    severity: RULES[i.ruleId].severity,
    ...i,
  }));
  items.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      CATEGORIES.indexOf(a.ruleId) - CATEGORIES.indexOf(b.ruleId) ||
      a.sortKey - b.sortKey ||
      String(a.entityName).localeCompare(String(b.entityName)) ||
      a.entityId - b.entityId
  );
  items.forEach((i) => delete i.sortKey);
  return { items, unmarkedByTrainee: unmarked.byTrainee };
}

function countBy(items) {
  const severity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  const category = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  for (const i of items) {
    severity[i.severity] += 1;
    category[i.ruleId] += 1;
  }
  return { severity, category };
}

/**
 * Validates the page's query. Returns { error } or the clean filters.
 */
function parseQuery(q) {
  const out = { category: null, severity: null, search: "", page: 1, pageSize: 25 };
  for (const k of ["category", "severity", "search", "page", "pageSize"]) {
    if (q[k] != null && typeof q[k] !== "string") return { error: `Invalid ${k}` };
  }
  if (q.category != null && q.category !== "") {
    if (!CATEGORIES.includes(q.category)) return { error: "Invalid category" };
    out.category = q.category;
  }
  if (q.severity != null && q.severity !== "") {
    if (!SEVERITIES.includes(q.severity)) return { error: "Invalid severity" };
    out.severity = q.severity;
  }
  if (q.search != null) {
    if (typeof q.search !== "string" || q.search.length > 100) return { error: "Invalid search" };
    out.search = q.search.trim();
  }
  for (const [k, min, max] of [["page", 1, 100000], ["pageSize", 1, 100]]) {
    if (q[k] == null || q[k] === "") continue;
    const n = Number(q[k]);
    if (!Number.isInteger(n) || n < min || n > max) return { error: `Invalid ${k}` };
    out[k] = n;
  }
  return out;
}

/** The page's view: totals over everything, one filtered page of items. */
function pageOf(items, f) {
  const needle = f.search.toLowerCase();
  const filtered = items.filter(
    (i) =>
      (!f.category || i.ruleId === f.category) &&
      (!f.severity || i.severity === f.severity) &&
      (!needle ||
        String(i.entityName || "").toLowerCase().includes(needle) ||
        String(i.memberCode || "").toLowerCase().includes(needle) ||
        String(i.detail || "").toLowerCase().includes(needle))
  );
  const pages = Math.max(1, Math.ceil(filtered.length / f.pageSize));
  const page = Math.min(f.page, pages);
  return {
    total: filtered.length,
    page,
    pageSize: f.pageSize,
    pages,
    items: filtered.slice((page - 1) * f.pageSize, page * f.pageSize),
  };
}

module.exports = { RULES, CATEGORIES, SEVERITIES, computeNeedsAttention, countBy, parseQuery, pageOf };
