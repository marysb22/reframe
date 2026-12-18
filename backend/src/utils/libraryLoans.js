// Library borrowings (migration 058) -- the one place that decides who may
// record, see and change a loan of a Library book, what state a loan is in,
// and who is reminded about it. Used by routes/library.js (the API) and by
// the reminder worker started in server.js.
//
// Modelled on Koha's loan record (the open-source library system): a loan
// is one row -- borrower, item, issue date, due date, return date, renewal
// count -- and a returned loan stays as history.
//
// Who records, returns, extends or removes a loan:
//   - an Admin holding admin_permissions 'library.add' -- every loan
//   - a ToT -- loans of their own trainees (supervisor_students), and any
//     loan they recorded themselves
// A Master Trainer or a Trainee only sees their own loans (My Borrowings).
//
// Reminders (notification type 'system', never preference-gated):
//   - 2 days before the return date: the borrower (only for a loan longer
//     than 2 days, so a 1-day loan isn't reminded the moment it's made)
//   - once the return date has passed: the borrower, every ToT the trainee
//     is assigned to, and the ToT who recorded the loan
// Each reminder is sent once per due date: the row is claimed with a
// conditional UPDATE first, so two runs at the same moment can't both send
// it. Extending a loan clears both claims, so the new date is reminded too.
//
// "Today" is the database's CURDATE(), the same "today" the rest of the
// app uses (see utils/upcomingExtras.js).

const { getRequestClient, commitAndRelease, rollbackAndRelease } = require("../db");
const { createNotification } = require("./notifications");

const ROLE_LABELS = { trainee: "Trainee", tot: "Trainer (ToT)", master_trainer: "Master Trainer" };
const DUE_SOON_DAYS = 2;
const MAX_LOAN_DAYS = 365;

// ---------------------------------------------------------------- table check

// Until migration 058 is run the table doesn't exist: every check here then
// answers "not enabled" and the Library works exactly as before. Looked up
// again at most once a minute, so running 058 takes effect without a restart.
const RECHECK_MS = 60 * 1000;
let cached = null;
let checkedAt = 0;

async function hasLoansTable(db) {
  if (cached !== null && Date.now() - checkedAt < RECHECK_MS) return cached;
  const { rows } = await db.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'library_loans'"
  );
  cached = Number(rows[0].n) > 0;
  checkedAt = Date.now();
  return cached;
}
function resetLoansTableCache() {
  cached = null;
  checkedAt = 0;
}

// ---------------------------------------------------------------------- dates

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2026-12-17" -> true only for a real calendar date. */
function isDate(s) {
  const m = DATE_RE.exec(String(s || ""));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
function toUtc(s) {
  const m = DATE_RE.exec(String(s).slice(0, 10));
  return Date.UTC(+m[1], +m[2] - 1, +m[3]);
}
/** Whole days from a to b ("2026-12-01" -> "2026-12-15" = 14). */
function daysBetween(a, b) {
  return Math.round((toUtc(b) - toUtc(a)) / 86400000);
}
function addDays(s, n) {
  const d = new Date(toUtc(s) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-14" -> "14 Dec 2026" (for notification text). */
function fmtDate(s) {
  const m = DATE_RE.exec(String(s || "").slice(0, 10));
  return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : String(s || "");
}

async function todayStr(db) {
  const { rows } = await db.query("SELECT CURDATE() AS today");
  return String(rows[0].today).slice(0, 10);
}

// --------------------------------------------------------------------- status

/**
 * on_loan | due_soon | overdue | returned, plus the day counts the page
 * shows ("3 days left", "5 days overdue", "returned 2 days late").
 */
function loanState(row, today) {
  const due = String(row.due_on).slice(0, 10);
  const issued = String(row.issued_on).slice(0, 10);
  const loanDays = daysBetween(issued, due);
  if (row.returned_on) {
    const returned = String(row.returned_on).slice(0, 10);
    const late = daysBetween(due, returned);
    return { status: "returned", loanDays, returnedLateDays: late > 0 ? late : 0 };
  }
  const left = daysBetween(today, due);
  if (left < 0) return { status: "overdue", loanDays, daysOverdue: -left };
  if (left <= DUE_SOON_DAYS) return { status: "due_soon", loanDays, daysLeft: left };
  return { status: "on_loan", loanDays, daysLeft: left };
}

const LOAN_SELECT = `
  SELECT l.*, lm.id AS live_material_id, lm.title AS live_title, lm.author AS live_author,
         lm.category AS live_category, lm.cover_image AS live_cover, tg.name AS group_name
    FROM library_loans l
    LEFT JOIN learning_materials lm ON lm.id = l.material_id
    LEFT JOIN trainer_groups tg ON tg.id = l.group_id`;

function toLoan(row, today) {
  const available = row.live_material_id != null;
  return {
    id: row.id,
    bookId: available ? row.live_material_id : null,
    bookAvailable: available,
    title: (available && row.live_title) || row.book_title,
    author: (available ? row.live_author : row.book_author) || null,
    category: (available ? row.live_category : row.book_category) || null,
    coverImage: available ? row.live_cover || null : null,
    borrowerId: row.borrower_id,
    borrowerName: row.borrower_name,
    borrowerRole: row.borrower_role,
    borrowerRoleLabel: ROLE_LABELS[row.borrower_role] || row.borrower_role,
    groupName: row.group_name || null,
    issuedById: row.issued_by,
    issuedByName: row.issued_by_name,
    issuedOn: String(row.issued_on).slice(0, 10),
    dueOn: String(row.due_on).slice(0, 10),
    returnedOn: row.returned_on ? String(row.returned_on).slice(0, 10) : null,
    returnedByName: row.returned_by_name || null,
    renewals: Number(row.renewals_count || 0),
    lastRenewedOn: row.last_renewed_on ? String(row.last_renewed_on).slice(0, 10) : null,
    note: row.note || null,
    createdAt: row.created_at,
    ...loanState(row, today),
  };
}

// ---------------------------------------------------------------------- scope

/** Admin permission 'library.add' (the Library's manage permission). */
async function adminCanManage(db, adminId) {
  const { rows } = await db.query(
    "SELECT 1 FROM admin_permissions WHERE admin_id = ? AND permission_code = 'library.add'",
    [adminId]
  );
  return rows.length > 0;
}

/**
 * The loans this account may manage, as a SQL condition over alias `l`, or
 * null when it manages none. One function for the list, the counts and
 * every action, so they always agree.
 */
async function manageScope(db, user, who) {
  if (who.kind === "admin") {
    return (await adminCanManage(db, user.id)) ? { sql: "1 = 1", params: [] } : null;
  }
  if (who.kind === "tot") {
    return {
      sql: "(l.issued_by = ? OR l.borrower_id IN (SELECT ss.student_id FROM supervisor_students ss WHERE ss.supervisor_id = ?))",
      params: [user.id, user.id],
    };
  }
  return null;
}

/**
 * The people this account may record a loan for. An Admin: every active
 * Trainee, ToT and Master Trainer. A ToT: their own active trainees.
 * Returns [{ id, name, role, roleLabel, groupId, groupName }].
 */
async function borrowerChoices(db, user, who, { q, id, ids } = {}) {
  const like = q ? `%${String(q).replace(/[\\%_]/g, (c) => "\\" + c)}%` : null;
  // ids: several people at once (recording one book for a whole group).
  const idList = Array.isArray(ids) ? ids : id ? [id] : null;
  if (idList && !idList.length) return [];
  const idSql = (col) => (idList ? `AND ${col} IN (${idList.map(() => "?").join(", ")})` : "");
  const out = [];
  const trainees = await db.query(
    `SELECT st.id, st.full_name AS name, st.group_id, tg.name AS group_name
       FROM students st
       JOIN user_credentials uc ON uc.id = st.id AND uc.status = 'active' AND uc.role = 'trainee'
       LEFT JOIN trainer_groups tg ON tg.id = st.group_id
      WHERE ${who.kind === "tot" ? "st.id IN (SELECT ss.student_id FROM supervisor_students ss WHERE ss.supervisor_id = ?)" : "1 = 1"}
        ${like ? "AND st.full_name LIKE ?" : ""}
        ${idSql("st.id")}
      ORDER BY st.full_name ASC, st.id ASC
      LIMIT 500`,
    [...(who.kind === "tot" ? [user.id] : []), ...(like ? [like] : []), ...(idList || [])]
  );
  for (const r of trainees.rows) {
    out.push({ id: Number(r.id), name: r.name, role: "trainee", groupId: r.group_id != null ? Number(r.group_id) : null, groupName: r.group_name || null });
  }
  if (who.kind === "admin") {
    const sups = await db.query(
      `SELECT s.id, s.full_name AS name, s.supervisor_type, COALESCE(s.group_id, mt.group_id) AS group_id, tg.name AS group_name
         FROM supervisors s
         JOIN user_credentials uc ON uc.id = s.id AND uc.status = 'active' AND uc.role = 'supervisor'
         LEFT JOIN supervisors mt ON mt.id = s.primary_supervisor_id
         LEFT JOIN trainer_groups tg ON tg.id = COALESCE(s.group_id, mt.group_id)
        WHERE 1 = 1 ${like ? "AND s.full_name LIKE ?" : ""} ${idSql("s.id")}
        ORDER BY s.full_name ASC, s.id ASC
        LIMIT 500`,
      [...(like ? [like] : []), ...(idList || [])]
    );
    for (const r of sups.rows) {
      out.push({
        id: Number(r.id),
        name: r.name,
        role: r.supervisor_type === "primary" ? "master_trainer" : "tot",
        groupId: r.group_id != null ? Number(r.group_id) : null,
        groupName: r.group_name || null,
      });
    }
  }
  return out.map((b) => ({ ...b, roleLabel: ROLE_LABELS[b.role] }));
}

// ------------------------------------------------------------------ reminders

/** The ToTs to tell when this loan is overdue (never the borrower). */
async function staffToRemind(db, loan) {
  const ids = new Set();
  if (loan.borrower_id != null) {
    const { rows } = await db.query(
      `SELECT ss.supervisor_id AS id FROM supervisor_students ss
         JOIN supervisors s ON s.id = ss.supervisor_id AND s.supervisor_type = 'in_training'
         JOIN user_credentials uc ON uc.id = ss.supervisor_id AND uc.status = 'active'
        WHERE ss.student_id = ?`,
      [loan.borrower_id]
    );
    for (const r of rows) ids.add(Number(r.id));
  }
  if (loan.issued_by != null) {
    // The ToT who recorded it. (An Admin has no notification bell; the
    // Library's Borrowings panel shows them every overdue loan instead.)
    const { rows } = await db.query(
      `SELECT s.id FROM supervisors s JOIN user_credentials uc ON uc.id = s.id AND uc.status = 'active'
        WHERE s.id = ? AND s.supervisor_type = 'in_training'`,
      [loan.issued_by]
    );
    if (rows.length) ids.add(Number(rows[0].id));
  }
  if (loan.borrower_id != null) ids.delete(Number(loan.borrower_id));
  return [...ids];
}

async function borrowerActive(db, loan) {
  if (loan.borrower_id == null) return false;
  const { rows } = await db.query("SELECT 1 FROM user_credentials WHERE id = ? AND status = 'active'", [loan.borrower_id]);
  return rows.length > 0;
}

function loanTitle(loan) {
  return loan.live_title || loan.book_title;
}

async function sendDueSoon(db, loan, today) {
  if (!(await borrowerActive(db, loan))) return 0;
  const left = daysBetween(today, loan.due_on);
  const when = left === 0 ? "today" : left === 1 ? "tomorrow" : `on ${fmtDate(loan.due_on)}`;
  await createNotification(db, {
    recipientId: loan.borrower_id,
    type: "system",
    title: "Library book due soon",
    body: `Please return “${loanTitle(loan)}” to the Library ${when} (${fmtDate(loan.due_on)}).`,
    relatedEntityType: "library_loan",
    relatedEntityId: loan.id,
  });
  return 1;
}

async function sendOverdue(db, loan) {
  let sent = 0;
  const title = loanTitle(loan);
  if (await borrowerActive(db, loan)) {
    await createNotification(db, {
      recipientId: loan.borrower_id,
      type: "system",
      title: "Library book overdue",
      body: `“${title}” was due back on ${fmtDate(loan.due_on)}. Please return it to the Library as soon as possible.`,
      relatedEntityType: "library_loan",
      relatedEntityId: loan.id,
    });
    sent++;
  }
  for (const recipientId of await staffToRemind(db, loan)) {
    await createNotification(db, {
      recipientId,
      type: "system",
      title: "Library book overdue",
      body: `${loan.borrower_name} hasn't returned “${title}”. It was due back on ${fmtDate(loan.due_on)}.`,
      relatedEntityType: "library_loan",
      relatedEntityId: loan.id,
    });
    sent++;
  }
  return sent;
}

/**
 * Sends every reminder that is due now, each exactly once. `db` is a
 * transactional client (a request's, or the worker's own). Returns counts.
 * `onlyIds` limits the run to some loans (used right after a change).
 */
async function sweepLoanReminders(db, { onlyIds } = {}) {
  const result = { dueSoon: 0, overdue: 0, notifications: 0 };
  if (!(await hasLoansTable(db))) return result;
  const today = await todayStr(db);
  const idFilter = onlyIds && onlyIds.length ? "AND l.id IN (?)" : "";
  const idParams = onlyIds && onlyIds.length ? [onlyIds] : [];

  const { rows: soon } = await db.query(
    `${LOAN_SELECT}
      WHERE l.returned_on IS NULL AND l.due_soon_notified_at IS NULL
        AND l.due_on >= ? AND l.due_on <= ? AND DATEDIFF(l.due_on, l.issued_on) > ? ${idFilter}
      ORDER BY l.id LIMIT 500`,
    [today, addDays(today, DUE_SOON_DAYS), DUE_SOON_DAYS, ...idParams]
  );
  for (const loan of soon) {
    const claim = await db.query(
      "UPDATE library_loans SET due_soon_notified_at = NOW() WHERE id = ? AND due_soon_notified_at IS NULL AND returned_on IS NULL AND due_on = ?",
      [loan.id, String(loan.due_on).slice(0, 10)]
    );
    if (claim.affectedRows !== 1) continue;
    result.dueSoon++;
    result.notifications += await sendDueSoon(db, loan, today);
  }

  const { rows: late } = await db.query(
    `${LOAN_SELECT}
      WHERE l.returned_on IS NULL AND l.overdue_notified_at IS NULL AND l.due_on < ? ${idFilter}
      ORDER BY l.id LIMIT 500`,
    [today, ...idParams]
  );
  for (const loan of late) {
    const claim = await db.query(
      "UPDATE library_loans SET overdue_notified_at = NOW() WHERE id = ? AND overdue_notified_at IS NULL AND returned_on IS NULL AND due_on = ?",
      [loan.id, String(loan.due_on).slice(0, 10)]
    );
    if (claim.affectedRows !== 1) continue;
    result.overdue++;
    result.notifications += await sendOverdue(db, loan);
  }
  return result;
}

// The background run: once shortly after start, then every hour, in its own
// transaction. A failure is logged and retried on the next run.
const POLL_MS = 60 * 60 * 1000;
let timer = null;
let running = false;
let lastRun = null;

async function runOnce() {
  if (running) return null;
  running = true;
  let client = null;
  try {
    client = await getRequestClient();
    const result = await sweepLoanReminders(client);
    await commitAndRelease(client);
    client = null;
    lastRun = { at: new Date().toISOString(), result };
    return result;
  } catch (err) {
    if (client) await rollbackAndRelease(client);
    console.error("[libraryLoans] reminder run failed:", err.message);
    lastRun = { at: new Date().toISOString(), error: String(err.message).slice(0, 200) };
    return null;
  } finally {
    running = false;
  }
}

function startLoanReminderWorker() {
  if (timer) return;
  timer = setInterval(runOnce, POLL_MS);
  if (timer.unref) timer.unref();
  const first = setTimeout(runOnce, 15000);
  if (first.unref) first.unref();
}

module.exports = {
  ROLE_LABELS,
  DUE_SOON_DAYS,
  MAX_LOAN_DAYS,
  LOAN_SELECT,
  hasLoansTable,
  resetLoansTableCache,
  isDate,
  daysBetween,
  addDays,
  fmtDate,
  todayStr,
  loanState,
  toLoan,
  manageScope,
  borrowerChoices,
  sweepLoanReminders,
  startLoanReminderWorker,
  runLoanRemindersOnce: runOnce,
  loanWorkerStatus: () => ({ started: !!timer, pollMinutes: POLL_MS / 60000, lastRun }),
};
