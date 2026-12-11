// Assignment-level overview: ONE entry per assignment (not per recipient),
// each with its own recipient counts, plus totals that keep the four
// different things apart:
//   assignments          how many assignments were created
//   assignedRecipients   how many people they were given to (sum)
//   submittedRecipients  how many of those people have turned something in
//   submissionVersions   how many files were turned in, all versions
//   notSubmitted         assigned people with nothing turned in
// Statuses come from utils/assignmentLifecycle.js only.
//
// An "assignment" is an assignment_batches row (migration 042). Rows from
// before 042 have no batch; they are shown grouped by (creator, title, due
// date, creation minute) -- for DISPLAY only. Nothing is merged, moved or
// deleted, and two separately created assignments with the same title stay
// two entries (different creation minute or creator), which is exactly how
// real duplicates become visible instead of hidden.
//
// Scope is always passed in by the route (team or Group) as a SQL fragment
// over `a` (assignments) and `sup` (the creator).

const { recipientState, summarize, STATUSES } = require("./assignmentLifecycle");

const LATEST_SUB = `LEFT JOIN assignment_submissions sub ON sub.id = (
    SELECT id FROM assignment_submissions WHERE assignment_id = a.id ORDER BY submitted_at DESC, id DESC LIMIT 1)`;

const day = (v) => (v ? String(v).slice(0, 10) : null);

function groupKey(r) {
  return r.batch_id ? `b${r.batch_id}` : null;
}
function legacySig(r) {
  return `${r.supervisor_id}|${r.title}|${day(r.due_date) || ""}|${String(r.created_at).slice(0, 16)}`;
}

function parseOverviewQuery(q) {
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize, 10) || 20));
  const search = q.q ? String(q.q).trim().toLowerCase().slice(0, 200) : "";
  const state = q.state ? String(q.state) : "";
  if (state && !STATUSES.includes(state)) return { error: `state must be one of ${STATUSES.join(", ")}` };
  const kind = q.kind ? String(q.kind) : "";
  if (kind && !["trainees", "supervisors"].includes(kind)) return { error: "kind must be trainees or supervisors" };
  const creatorId = q.creatorId ? Number(q.creatorId) : null;
  return { page, pageSize, search, state, kind, creatorId };
}

/** Light rows for every recipient in scope, with derived state. */
async function loadScopeRows(db, scopeSql, scopeParams) {
  const { rows } = await db.query(
    `SELECT a.id, a.batch_id, a.supervisor_id, a.title, a.title_ar, a.due_date, a.status, a.max_score,
            a.created_at, a.updated_at, a.student_id, a.recipient_supervisor_id, a.content_url, a.attachment_filename,
            sub.status AS latest_status, sub.submitted_at AS latest_submitted_at, CURDATE() AS today
       FROM assignments a
       JOIN supervisors sup ON sup.id = a.supervisor_id
       ${LATEST_SUB}
      WHERE ${scopeSql}
      ORDER BY a.id`,
    scopeParams
  );
  const today = rows.length ? day(rows[0].today) : day((await db.query("SELECT CURDATE() AS today")).rows[0].today);
  for (const r of rows) {
    const s = recipientState(
      { dueDate: r.due_date, assignmentStatus: r.status, latestStatus: r.latest_status, latestSubmittedAt: r.latest_submitted_at },
      today
    );
    r.state = s.status;
    r.late = s.late;
    r.hasAttempt = s.hasAttempt;
  }
  return { rows, today };
}

/** Rows must be ordered by id: a legacy group's key is its smallest row id. */
function groupRows(rows) {
  const groups = new Map();
  const legacyIndex = new Map();
  for (const r of rows) {
    let key = groupKey(r);
    if (!key) {
      const sig = legacySig(r);
      key = legacyIndex.get(sig);
      if (!key) {
        key = `a${r.id}`;
        legacyIndex.set(sig, key);
      }
    }
    let g = groups.get(key);
    if (!g) {
      g = { key, batchId: r.batch_id || null, legacy: !r.batch_id, rows: [] };
      groups.set(key, g);
    }
    g.rows.push(r);
  }
  return [...groups.values()];
}

function describeGroup(g) {
  const first = g.rows.reduce((m, r) => (r.id < m.id ? r : m), g.rows[0]);
  const created = g.rows.reduce((m, r) => (String(r.created_at) < m ? String(r.created_at) : m), String(first.created_at));
  const updated = g.rows.reduce((m, r) => (String(r.updated_at) > m ? String(r.updated_at) : m), String(first.updated_at));
  const counts = summarize(g.rows.map((r) => ({ status: r.state, late: r.late, hasAttempt: r.hasAttempt })));
  return {
    key: g.key,
    batchId: g.batchId,
    legacy: g.legacy,
    sampleAssignmentId: first.id,
    title: first.title,
    titleAr: first.title_ar || null,
    dueDate: day(first.due_date),
    maxScore: first.max_score,
    contentUrl: first.content_url || null,
    legacyAttachment: first.attachment_filename || null,
    creatorId: first.supervisor_id,
    recipientKind: g.rows.some((r) => r.recipient_supervisor_id) ? (g.rows.some((r) => r.student_id) ? "mixed" : "supervisors") : "trainees",
    createdAt: created,
    updatedAt: updated,
    counts,
    completionPct: counts.assigned ? Math.round((counts.graded / counts.assigned) * 1000) / 10 : null,
    submissionPct: counts.assigned ? Math.round((counts.submitted / counts.assigned) * 1000) / 10 : null,
  };
}

/**
 * @returns {Promise<{today, totals, total, page, pageSize, pages, assignments}>}
 */
async function buildOverview(db, { scopeSql, scopeParams, query }) {
  const { rows, today } = await loadScopeRows(db, scopeSql, scopeParams);
  const groups = groupRows(rows);

  // Totals over everything in scope (never affected by the filters).
  const allStates = rows.map((r) => ({ status: r.state, late: r.late, hasAttempt: r.hasAttempt }));
  const c = summarize(allStates);
  let submissionVersions = 0;
  if (rows.length) {
    const { rows: v } = await db.query(
      `SELECT COUNT(*) AS n FROM assignment_submissions s
         JOIN assignments a ON a.id = s.assignment_id
         JOIN supervisors sup ON sup.id = a.supervisor_id
        WHERE ${scopeSql}`,
      scopeParams
    );
    submissionVersions = Number(v[0].n);
  }
  const totals = {
    assignments: groups.length,
    assignedRecipients: c.assigned,
    submittedRecipients: c.submitted,
    notSubmitted: c.notSubmitted,
    awaitingReview: c.awaitingReview,
    returned: c.returned,
    graded: c.graded,
    overdue: c.overdue,
    pending: c.pending,
    completed: c.completed,
    lateSubmissions: c.lateSubmissions,
    submissionVersions,
  };

  let list = groups;
  if (query.search) {
    list = list.filter((g) => {
      const r = g.rows[0];
      return String(r.title || "").toLowerCase().includes(query.search) || String(r.title_ar || "").toLowerCase().includes(query.search);
    });
  }
  if (query.kind === "trainees") list = list.filter((g) => g.rows.some((r) => r.student_id));
  if (query.kind === "supervisors") list = list.filter((g) => g.rows.some((r) => r.recipient_supervisor_id));
  if (query.creatorId) list = list.filter((g) => g.rows.some((r) => Number(r.supervisor_id) === query.creatorId));
  if (query.state) list = list.filter((g) => g.rows.some((r) => r.state === query.state));

  const described = list.map(describeGroup).sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0));
  const total = described.length;
  const pages = Math.max(1, Math.ceil(total / query.pageSize));
  const page = Math.min(query.page, pages);
  const slice = described.slice((page - 1) * query.pageSize, page * query.pageSize);

  if (slice.length) {
    const ids = [...new Set(slice.map((s) => s.creatorId))];
    const { rows: names } = await db.query("SELECT id, full_name, supervisor_type FROM supervisors WHERE id IN (?)", [ids]);
    const byId = new Map(names.map((n) => [Number(n.id), n]));
    for (const s of slice) {
      const n = byId.get(Number(s.creatorId));
      s.creatorName = n ? n.full_name : null;
      s.creatorRole = n && n.supervisor_type === "primary" ? "Master Trainer" : "ToT";
    }
    const batchIds = slice.filter((x) => x.batchId).map((x) => x.batchId);
    const files = new Map();
    if (batchIds.length) {
      const { rows: att } = await db.query(
        "SELECT id, batch_id, filename, original_name FROM assignment_attachments WHERE batch_id IN (?) ORDER BY id",
        [batchIds]
      );
      for (const r of att) {
        const k = Number(r.batch_id);
        if (!files.has(k)) files.set(k, []);
        files.get(k).push({ id: r.id, filename: r.filename, originalName: r.original_name });
      }
    }
    for (const x of slice) {
      x.attachments = x.batchId ? files.get(Number(x.batchId)) || [] : [];
      if (x.legacyAttachment) x.attachments.unshift({ id: null, filename: x.legacyAttachment, originalName: "Attachment" });
      delete x.legacyAttachment;
    }
  }
  return { today, totals, total, page, pageSize: query.pageSize, pages, assignments: slice };
}

/**
 * Recipients of one assignment (key from buildOverview), in scope only.
 * Returns null when the key is unknown or out of scope.
 */
async function loadRecipients(db, { scopeSql, scopeParams, key, state, search }) {
  const m = /^([ba])(\d+)$/.exec(String(key || ""));
  if (!m) return null;
  const id = Number(m[2]);
  let where;
  let params;
  if (m[1] === "b") {
    where = "a.batch_id = ?";
    params = [id];
  } else {
    const { rows: seed } = await db.query(
      `SELECT a.supervisor_id, a.title, a.due_date, a.created_at FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
        WHERE a.id = ? AND a.batch_id IS NULL AND ${scopeSql}`,
      [id, ...scopeParams]
    );
    if (!seed.length) return null;
    const s = seed[0];
    where = `a.batch_id IS NULL AND a.supervisor_id = ? AND a.title = ? AND a.due_date <=> ? AND DATE_FORMAT(a.created_at, '%Y-%m-%d %H:%i') = ?`;
    params = [s.supervisor_id, s.title, s.due_date, String(s.created_at).slice(0, 16)];
  }
  const { rows } = await db.query(
    `SELECT a.id, a.batch_id, a.supervisor_id, a.title, a.due_date, a.status, a.max_score, a.created_at, a.updated_at,
            a.student_id, a.recipient_supervisor_id,
            COALESCE(st.full_name, rsup.full_name) AS recipient_name,
            rsup.supervisor_type AS recipient_supervisor_type,
            COALESCE(gs.name, gr.name) AS group_name,
            sub.id AS submission_id, sub.status AS latest_status, sub.submitted_at AS latest_submitted_at,
            sub.score, sub.feedback, sub.graded_at, sub.original_name AS submission_original_name, sub.filename AS submission_filename,
            CURDATE() AS today
       FROM assignments a
       JOIN supervisors sup ON sup.id = a.supervisor_id
       LEFT JOIN students st ON st.id = a.student_id
       LEFT JOIN supervisors rsup ON rsup.id = a.recipient_supervisor_id
       LEFT JOIN trainer_groups gs ON gs.id = st.group_id
       LEFT JOIN trainer_groups gr ON gr.id = rsup.group_id
       ${LATEST_SUB}
      WHERE ${where} AND ${scopeSql}
      ORDER BY recipient_name, a.id`,
    [...params, ...scopeParams]
  );
  if (!rows.length) return null;
  const today = day(rows[0].today);
  const ids = rows.map((r) => r.id);
  const { rows: v } = await db.query(
    "SELECT assignment_id, COUNT(*) AS n FROM assignment_submissions WHERE assignment_id IN (?) GROUP BY assignment_id",
    [ids]
  );
  const versions = new Map(v.map((x) => [Number(x.assignment_id), Number(x.n)]));
  let recipients = rows.map((r) => {
    const s = recipientState(
      { dueDate: r.due_date, assignmentStatus: r.status, latestStatus: r.latest_status, latestSubmittedAt: r.latest_submitted_at },
      today
    );
    return {
      assignmentId: r.id,
      recipientKind: r.student_id ? "trainee" : r.recipient_supervisor_type === "primary" ? "master_trainer" : "tot",
      recipientId: r.student_id || r.recipient_supervisor_id,
      name: r.recipient_name,
      group: r.group_name || null,
      state: s.status,
      late: s.late,
      hasAttempt: s.hasAttempt,
      submittedAt: r.latest_submitted_at || null,
      versions: versions.get(Number(r.id)) || 0,
      submissionId: r.submission_id || null,
      submissionName: r.submission_original_name || null,
      score: r.score != null ? Number(r.score) : null,
      maxScore: r.max_score != null ? Number(r.max_score) : null,
      feedback: r.feedback || null,
      gradedAt: r.graded_at || null,
      updatedAt: r.updated_at,
    };
  });
  const counts = summarize(recipients.map((r) => ({ status: r.state, late: r.late, hasAttempt: r.hasAttempt })));
  if (state) recipients = recipients.filter((r) => r.state === state);
  if (search) recipients = recipients.filter((r) => String(r.name || "").toLowerCase().includes(search));
  return { key, title: rows[0].title, dueDate: day(rows[0].due_date), today, counts, recipients };
}

/** Number of distinct assignments among recipient rows (same grouping as the overview). */
function countAssignments(rows) {
  return groupRows([...rows].sort((x, y) => Number(x.id) - Number(y.id))).length;
}

module.exports = { buildOverview, loadRecipients, parseOverviewQuery, countAssignments };
