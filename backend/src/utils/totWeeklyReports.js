// Trainer (ToT) Weekly Reports (migration 046): one report per ToT per
// Friday -> Thursday week, written by the ToT and reviewed by their Group's
// Master Trainers.
//
// Lifecycle (every transition is checked on the server):
//   draft -> submitted -> under_review -> reviewed
//                       \-> changes_requested -> (edited) -> submitted ...
// A draft is never shown to the Master Trainer and never counted as
// submitted. Each submission freezes a version (tot_weekly_report_versions):
// the text, the automatic figures and the files exactly as they were, so a
// submitted report never changes when the underlying records are edited.
//
// Rules decided with the product owner (2026-12-10):
//   - every active ToT of a Group is expected to submit one report per week,
//     from weekly_report_config.reports_start_week on (earlier weeks, and
//     weeks before the ToT joined, are never "missing");
//   - the Master Trainer reviews; they don't write a report of their own --
//     the automatic Group report is their Group Overview (live);
//   - a reviewer can send a report back with a comment ("changes
//     requested"); the ToT corrects and resubmits; every version is kept;
//   - the automatic figures are frozen at submission.
// No deadline has been defined, so nothing is ever labelled "late".
//
// The automatic figures reuse utils/mtAnalytics.js exactly (activities of the
// Group's trainees, credited like Analytics' Trainers table), so a ToT's
// report agrees with Analytics and the Group report for the same week.

const mtAnalytics = require("./mtAnalytics");
const { getCurrentWeekRange, shiftDate } = require("./weekPeriod");

const FIELDS = [
  ["summary", "summary"],
  ["activitiesText", "activities_text"],
  ["challenges", "challenges"],
  ["outcomes", "outcomes"],
  ["nextWeekPlan", "next_week_plan"],
  ["followUp", "follow_up"],
];
const MAX_TEXT = 10000;
const MIN_SUMMARY = 10;
const STATUSES = ["draft", "submitted", "under_review", "changes_requested", "reviewed"];
const EDITABLE = new Set(["draft", "changes_requested"]);
const VISIBLE_TO_REVIEWER = ["submitted", "under_review", "changes_requested", "reviewed"];
const LIMITS = {
  photo: { max: 20, bytes: 10 * 1024 * 1024, categories: ["image"] },
  document: { max: 10, bytes: 20 * 1024 * 1024, categories: ["pdf", "office"] },
};
const CAPTION_MAX = 500;

const isoDay = (v) => (v == null ? null : String(v).slice(0, 10));
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const isFriday = (s) => new Date(`${s}T00:00:00Z`).getUTCDay() === 5;

/** today, the current week and the first reporting week -- all from the DB. */
async function weekContext(db) {
  const [{ rows: t }, { rows: c }, cur] = await Promise.all([
    db.query("SELECT CURDATE() AS today, NOW() AS now"),
    db.query("SELECT reports_start_week FROM weekly_report_config WHERE id = 1"),
    getCurrentWeekRange(db),
  ]);
  return {
    today: isoDay(t[0].today),
    now: String(t[0].now),
    currentWeek: cur.weekStart,
    startWeek: c.length ? isoDay(c[0].reports_start_week) : cur.weekStart,
  };
}

/** null if `week` is a reportable week, else the reason. */
function weekError(week, ctx) {
  if (!isDate(week) || !isFriday(week)) return "The week must be given as its first day, a Friday (YYYY-MM-DD)";
  if (week > ctx.currentWeek) return "You can't report on a week that hasn't started yet";
  if (week < ctx.startWeek) return `Weekly reports start with the week of ${ctx.startWeek}`;
  return null;
}

/** The week a ToT is first expected to report: the later of the first
 *  reporting week and the week they joined (their account's creation). */
function firstExpectedWeek(startWeek, joinedDay) {
  const j = isoDay(joinedDay);
  if (!j) return startWeek;
  const wd = new Date(`${j}T00:00:00Z`).getUTCDay(); // Sun=0 .. Fri=5
  const joinedWeek = shiftDate(j, -((wd - 5 + 7) % 7));
  return joinedWeek > startWeek ? joinedWeek : startWeek;
}

/** Validates the editable text. Returns { error } or { values: {column: text|null} }. */
function parseContent(body) {
  const values = {};
  for (const [key, col] of FIELDS) {
    if (!(key in (body || {}))) continue;
    const v = body[key];
    if (v != null && typeof v !== "string") return { error: `${key} must be text` };
    const s = v == null ? "" : v.replace(/\r\n/g, "\n").trim();
    if (s.length > MAX_TEXT) return { error: `${key} is too long (at most ${MAX_TEXT.toLocaleString("en-US")} characters)` };
    values[col] = s || null;
  }
  return { values };
}

/** What a submission needs. Returns a list of problems (empty = ok). */
function submissionProblems(report) {
  const problems = [];
  if (!report.summary || report.summary.trim().length < MIN_SUMMARY) problems.push(`Write a summary of the week (at least ${MIN_SUMMARY} characters)`);
  return problems;
}

/**
 * The automatic part of a ToT's week, from the records -- never typed in.
 *   activities: the Group's training activities this week credited to the
 *     ToT (their own, or one they co-delivered), each once;
 *   attendance: the trainee rows of those activities (not cancelled, dated
 *     up to today): recorded / attended, exactly like Analytics;
 *   assignments: those the ToT sent that are due this week (or, with no due
 *     date, created this week), with their live status;
 *   nextWeek: activities already scheduled for the following week.
 */
async function automaticData(db, { groupId, authorId, weekStart, today }) {
  const to = shiftDate(weekStart, 6);
  const empty = {
    period: { from: weekStart, to },
    activities: { total: 0, completed: 0, upcoming: 0, notMarked: 0, cancelled: 0, items: [] },
    attendance: { expected: 0, recorded: 0, attended: 0, absent: 0, excused: 0, ratePct: null },
    assignments: { assignments: 0, recipients: 0, completed: 0 },
    nextWeek: { items: [] },
  };
  if (!groupId) return empty;
  const key = `s:${Number(authorId)}`;
  const mineOf = async (from, until) => {
    const acts = await mtAnalytics.loadActivities(db, { groupId, from, to: until });
    if (!acts.length) return [];
    const credits = await mtAnalytics.creditTrainers(db, acts);
    const mine = credits.get(key) || new Map();
    return acts.filter((a) => mine.has(a.kind + a.id));
  };
  const [acts, next, asg] = await Promise.all([
    mineOf(weekStart, to),
    mineOf(shiftDate(weekStart, 7), shiftDate(weekStart, 13)),
    mtAnalytics.assignmentSummary(db, { groupId, from: weekStart, to, today }),
  ]);
  const out = { ...empty };
  out.activities = { ...mtAnalytics.summarizeActivities(acts, today), items: [] };
  const item = (d, today_) => ({
    kind: d.kind,
    date: d.date,
    time: d.time ? String(d.time).slice(0, 5) : null,
    title: d.title || null,
    type: d.typeLabel || null,
    status: d.status === "scheduled" ? (d.date >= today_ ? "upcoming" : "not_marked") : d.status,
    trainees: d.trainees,
    traineeName: d.studentName || null,
    durationMinutes: d.durationMinutes,
    trainers: d.providedByName || d.trainerName || null,
  });
  if (acts.length) out.activities.items = (await mtAnalytics.activityDetails(db, acts)).map((d) => item(d, today));
  const nextScheduled = next.filter((a) => a.status === "scheduled");
  if (nextScheduled.length) out.nextWeek = { items: (await mtAnalytics.activityDetails(db, nextScheduled)).map((d) => item(d, today)) };

  const live = acts.filter((a) => a.status !== "cancelled" && a.d <= today);
  if (live.length) {
    const ids = await mtAnalytics.groupTraineeIds(db, groupId);
    const occ = live.filter((a) => a.kind === "o").map((a) => a.id);
    const ses = live.filter((a) => a.kind === "s").map((a) => a.id);
    const parts = [];
    const params = [ids, today];
    if (occ.length) { parts.push("s.occasion_id IN (?)"); params.push(occ); }
    if (ses.length) { parts.push("s.id IN (?)"); params.push(ses); }
    const { rows } = await db.query(
      `SELECT COUNT(*) AS expected, COUNT(att.id) AS recorded,
              COALESCE(SUM(att.status IN ('present', 'partial')), 0) AS attended,
              COALESCE(SUM(att.status = 'absent'), 0) AS absent,
              COALESCE(SUM(att.status = 'excused'), 0) AS excused
         FROM sessions s LEFT JOIN attendance att ON att.session_id = s.id
        WHERE s.student_id IN (?) AND s.status <> 'cancelled' AND s.session_date <= ? AND (${parts.join(" OR ")})`,
      params
    );
    const r = rows[0];
    const a = { expected: Number(r.expected), recorded: Number(r.recorded), attended: Number(r.attended), absent: Number(r.absent), excused: Number(r.excused) };
    a.ratePct = a.recorded ? Math.round((a.attended / a.recorded) * 1000) / 10 : null;
    out.attendance = a;
  }
  const mineSent = asg.bySender.get(Number(authorId));
  if (mineSent) out.assignments = { assignments: mineSent.assignments, recipients: mineSent.recipients, completed: mineSent.completed };
  return out;
}

async function loadFiles(db, reportIds, { includeRemoved = false } = {}) {
  const map = new Map(reportIds.map((id) => [Number(id), []]));
  if (!reportIds.length) return map;
  const { rows } = await db.query(
    `SELECT id, report_id, kind, filename, original_name, mime_type, size_bytes, caption, sort_order, created_at, removed_at
       FROM tot_weekly_report_files WHERE report_id IN (?) ${includeRemoved ? "" : "AND removed_at IS NULL"}
      ORDER BY kind, sort_order, id`,
    [reportIds]
  );
  for (const f of rows) map.get(Number(f.report_id)).push(fileToApi(f));
  return map;
}

function fileToApi(f) {
  return {
    id: Number(f.id),
    kind: f.kind,
    filename: f.filename,
    originalName: f.original_name,
    mimeType: f.mime_type,
    sizeBytes: Number(f.size_bytes),
    caption: f.caption || "",
    sortOrder: Number(f.sort_order),
    uploadedAt: f.created_at,
    removedAt: f.removed_at || null,
  };
}

function reportToApi(r, { files = [], author = null } = {}) {
  const out = {
    id: Number(r.id),
    authorId: Number(r.author_id),
    authorName: author ? author.name : r.author_name || null,
    groupId: r.group_id == null ? null : Number(r.group_id),
    groupName: r.group_name || null,
    weekStart: isoDay(r.week_start),
    weekEnd: shiftDate(isoDay(r.week_start), 6),
    status: r.status,
    version: Number(r.version),
    revision: Number(r.revision),
    submittedAt: r.submitted_at || null,
    reviewStartedAt: r.review_started_at || null,
    reviewedAt: r.reviewed_at || null,
    reviewedByName: r.reviewed_by_name || null,
    reviewComment: r.review_comment || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    content: {},
    photos: files.filter((f) => f.kind === "photo"),
    documents: files.filter((f) => f.kind === "document"),
  };
  for (const [key, col] of FIELDS) out.content[key] = r[col] || "";
  return out;
}

const REPORT_SELECT = `SELECT r.*, a.full_name AS author_name, g.name AS group_name, rv.full_name AS reviewed_by_name
  FROM tot_weekly_reports r
  JOIN supervisors a ON a.id = r.author_id
  LEFT JOIN trainer_groups g ON g.id = r.group_id
  LEFT JOIN supervisors rv ON rv.id = r.reviewed_by`;

async function history(db, reportId) {
  const [{ rows: versions }, { rows: events }] = await Promise.all([
    db.query(
      `SELECT v.version, v.submitted_at, uc.member_code, COALESCE(s.full_name, uc.member_code) AS by_name
         FROM tot_weekly_report_versions v JOIN user_credentials uc ON uc.id = v.submitted_by LEFT JOIN supervisors s ON s.id = v.submitted_by
        WHERE v.report_id = ? ORDER BY v.version`,
      [reportId]
    ),
    db.query(
      `SELECT e.action, e.from_status, e.to_status, e.version, e.comment, e.created_at, COALESCE(s.full_name, uc.member_code) AS by_name
         FROM tot_weekly_report_events e JOIN user_credentials uc ON uc.id = e.actor_id LEFT JOIN supervisors s ON s.id = e.actor_id
        WHERE e.report_id = ? ORDER BY e.created_at, e.id`,
      [reportId]
    ),
  ]);
  return {
    versions: versions.map((v) => ({ version: Number(v.version), submittedAt: v.submitted_at, submittedBy: v.by_name })),
    events: events.map((e) => ({ action: e.action, from: e.from_status, to: e.to_status, version: e.version == null ? null : Number(e.version), comment: e.comment || null, at: e.created_at, by: e.by_name })),
  };
}

async function versionSnapshot(db, reportId, version) {
  const { rows } = await db.query("SELECT snapshot FROM tot_weekly_report_versions WHERE report_id = ? AND version = ?", [reportId, version]);
  if (!rows.length) return null;
  const s = rows[0].snapshot;
  return typeof s === "string" ? JSON.parse(s) : s;
}

async function logEvent(db, { reportId, actorId, action, from = null, to = null, version = null, comment = null }) {
  await db.query(
    "INSERT INTO tot_weekly_report_events (report_id, actor_id, action, from_status, to_status, version, comment) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [reportId, actorId, action, from, to, version, comment]
  );
}

module.exports = {
  FIELDS,
  MAX_TEXT,
  MIN_SUMMARY,
  STATUSES,
  EDITABLE,
  VISIBLE_TO_REVIEWER,
  LIMITS,
  CAPTION_MAX,
  REPORT_SELECT,
  isDate,
  isFriday,
  weekContext,
  weekError,
  firstExpectedWeek,
  parseContent,
  submissionProblems,
  automaticData,
  loadFiles,
  fileToApi,
  reportToApi,
  history,
  versionSnapshot,
  logEvent,
};
