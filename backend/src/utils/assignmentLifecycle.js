// Assignments: the ONE place that decides a recipient's status and the
// counting rules (migration 042 model):
//
//   assignment_batches   one assignment as created (legacy rows: batch_id NULL)
//   assignments          one row per recipient -- each with its own status
//   assignment_submissions  every attempt, never overwritten (versions)
//
// Recipient status (derived, never stored -- assignments.status is only
// 'pending' | 'submitted' | 'completed', kept as before):
//   pending    New: nothing submitted, deadline not passed (or no deadline)
//   overdue    Late: nothing submitted and the deadline has passed
//   submitted  latest attempt waiting for review
//   returned   For Editing: latest attempt sent back; trainee may resubmit
//   graded     latest attempt graded
//   completed  marked complete by the trainer (legacy manual status) and not
//              graded -- with or without an attempt. Grading sets the row to
//              'completed' too but is reported as 'graded'; returning and
//              (re)submitting set it back to 'submitted', so a stored
//              'completed' next to an un-graded attempt only exists when a
//              trainer closed it by hand (old record form). Before this audit
//              every screen showed such a row as Completed; that is kept.
// `late`: the latest attempt's day is after the CURRENT due date (dates
// compared as 'YYYY-MM-DD' strings in the database's own time zone --
// dateStrings, no Node conversion). Moving the deadline therefore changes
// `late` for attempts already made; nothing about it is stored.
//
// Allowed transitions (enforced by the routes, under a row lock):
//   submit:  none | returned  -> submitted      (submitted: idempotent retry;
//                                                graded: refused, 409)
//   return:  submitted | graded -> returned     (needs feedback)
//   grade:   submitted | graded -> graded       (returned: refused, 409)

const STATUSES = ["pending", "overdue", "submitted", "returned", "graded", "completed"];

const day = (v) => (v ? String(v).slice(0, 10) : null);

/** Is an attempt made on `submittedAt` late for `dueDate`? */
function isLate(submittedAt, dueDate) {
  const due = day(dueDate);
  const at = day(submittedAt);
  return !!(due && at && at > due);
}

/**
 * The status of one recipient row.
 * @param {{dueDate, assignmentStatus, latestStatus, latestSubmittedAt}} r
 * @param {string} today 'YYYY-MM-DD' from the database (CURDATE())
 */
function recipientState(r, today) {
  const due = day(r.dueDate);
  let status;
  if (r.latestStatus === "graded") status = "graded";
  else if (r.assignmentStatus === "completed") status = "completed";
  else if (r.latestStatus === "returned") status = "returned";
  else if (r.latestStatus) status = "submitted";
  else if (due && due < day(today)) status = "overdue";
  else status = "pending";
  return { status, late: r.latestSubmittedAt ? isLate(r.latestSubmittedAt, due) : status === "overdue", hasAttempt: !!r.latestStatus };
}

/** Counts for a list of recipient states. Every recipient is counted once.
 *  submitted / notSubmitted = has / has no attempt at all (`hasAttempt`),
 *  independent of the state -- a row closed by hand after an attempt is
 *  "completed" AND "submitted". */
function summarize(states) {
  const c = { assigned: states.length, submitted: 0, notSubmitted: 0, awaitingReview: 0, returned: 0, graded: 0, overdue: 0, lateSubmissions: 0, completed: 0, pending: 0 };
  for (const s of states) {
    const has = s.hasAttempt !== undefined ? s.hasAttempt : ["submitted", "returned", "graded"].includes(s.status);
    if (has) c.submitted++;
    else c.notSubmitted++;
    if (s.status === "submitted") c.awaitingReview++;
    if (s.status === "returned") c.returned++;
    if (s.status === "graded") c.graded++;
    if (s.status === "overdue") c.overdue++;
    if (s.status === "completed") c.completed++;
    if (s.status === "pending") c.pending++;
    if (s.late && s.status !== "overdue") c.lateSubmissions++;
  }
  return c;
}

/** Optional schema pieces of migration 047, checked once per process. */
let features = null;
async function schemaFeatures(db) {
  if (features) return features;
  const { rows } = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assignment_batches' AND COLUMN_NAME = 'request_key') AS request_key,
       (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_outbox') AS outbox`
  );
  features = { requestKey: Number(rows[0].request_key) > 0, outbox: Number(rows[0].outbox) > 0 };
  return features;
}

/** A client idempotency key: 8-64 of [A-Za-z0-9-_], else null. */
function readRequestKey(v) {
  const s = v == null ? "" : String(v).trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : null;
}

/** contentUrl must be an http(s) link (never javascript:, data:, ...). */
function readContentUrl(v) {
  const s = v == null ? "" : String(v).trim();
  if (!s) return { value: null };
  if (s.length > 2048) return { error: "The link is too long" };
  let u;
  try { u = new URL(s); } catch { return { error: "The link must be a full http(s) address" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "The link must start with http:// or https://" };
  return { value: s };
}

/** Score: empty = no score; else a number 0..max (max_score if set, else 999.99). */
function readScore(v, maxScore) {
  if (v === undefined || v === null || v === "") return { value: null };
  const n = Number(v);
  const max = maxScore != null && Number(maxScore) > 0 ? Number(maxScore) : 999.99;
  if (!Number.isFinite(n) || n < 0 || n > max) return { error: `Score must be a number from 0 to ${max}` };
  return { value: Math.round(n * 100) / 100 };
}

// A light per-user limiter for submission endpoints (abuse, not normal use):
// at most LIMIT attempts per WINDOW_MS per user.
const WINDOW_MS = 60 * 1000;
const LIMIT = 12;
const hits = new Map();
function submissionRateLimited(userId) {
  const now = Date.now();
  const list = (hits.get(userId) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(userId, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  return list.length > LIMIT;
}

module.exports = { STATUSES, isLate, recipientState, summarize, schemaFeatures, readRequestKey, readContentUrl, readScore, submissionRateLimited };
