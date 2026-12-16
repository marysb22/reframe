// More than one file in one assignment hand-in (migration 055).
//
// Before this, one attempt (an assignment_submissions row) held exactly one
// file in its own `filename` / `original_name` columns. That stays as it is:
// the FIRST file of a hand-in is still stored there, so every older reader
// and every existing download link keeps working. Files 2..10 of the same
// hand-in go in `assignment_submission_files`, one row each, tied to the
// attempt (ON DELETE CASCADE) and kept in the order they were chosen.
//
// The app checks for the table and keeps working exactly as before without
// it: a single-file hand-in is accepted, and a hand-in of several files is
// refused with a clear message, so deploying the code before running the
// migration is safe.

const MAX_SUBMISSION_FILES = 10;

// Found -> cached for the life of the process. Not found -> checked again
// after RECHECK_MS, so running the migration works without a restart.
const RECHECK_MS = 30 * 1000;
let enabled = false;
let checkedAt = 0;

async function submissionFilesEnabled(db) {
  if (enabled) return true;
  if (Date.now() - checkedAt < RECHECK_MS) return false;
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assignment_submission_files'`
  );
  checkedAt = Date.now();
  enabled = Number(rows[0] && rows[0].n) === 1;
  return enabled;
}

/** Tests only: forget the cached answer. */
function resetSubmissionFilesCache() {
  enabled = false;
  checkedAt = 0;
}

/** Stores files 2..n of one attempt (the first is on the attempt row). */
async function insertExtraSubmissionFiles(db, submissionId, files) {
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    await db.query(
      "INSERT INTO assignment_submission_files (submission_id, filename, original_name, size_bytes, position) VALUES (?, ?, ?, ?, ?)",
      [submissionId, f.filename, f.originalname, f.size != null ? f.size : null, i + 2]
    );
  }
}

/**
 * Every file of each attempt, in order: { [submissionId]: [{filename, originalName}] }.
 * `rows` are assignment_submissions rows (id, filename, original_name).
 * One query for all of them; without the migration each attempt has its one file.
 */
async function loadSubmissionFiles(db, rows) {
  const out = {};
  for (const r of rows) out[r.id] = [{ filename: r.filename, originalName: r.original_name }];
  const ids = rows.map((r) => r.id);
  if (!ids.length || !(await submissionFilesEnabled(db))) return out;
  const { rows: extra } = await db.query(
    `SELECT submission_id, filename, original_name FROM assignment_submission_files
      WHERE submission_id IN (${ids.map(() => "?").join(",")}) ORDER BY submission_id, position, id`,
    ids
  );
  for (const e of extra) {
    if (out[e.submission_id]) out[e.submission_id].push({ filename: e.filename, originalName: e.original_name });
  }
  return out;
}

module.exports = {
  MAX_SUBMISSION_FILES,
  submissionFilesEnabled,
  resetSubmissionFilesCache,
  insertExtraSubmissionFiles,
  loadSubmissionFiles,
};
