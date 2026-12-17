// A meeting can be cancelled and restored (migration 057: meetings.status,
// scheduled | cancelled). Until that migration is run the column doesn't
// exist: every check here then answers "no status", every query keeps
// working exactly as before, and the Cancel button doesn't show.

// The answer is looked up again at most once a minute, so running 057 (or
// its rollback) in phpMyAdmin takes effect within a minute, with no restart.
const RECHECK_MS = 60 * 1000;
let cached = null;
let checkedAt = 0;

/** True once migration 057 has added meetings.status. */
async function hasMeetingStatus(db) {
  if (cached !== null && Date.now() - checkedAt < RECHECK_MS) return cached;
  const { rows } = await db.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meetings' AND COLUMN_NAME = 'status'"
  );
  cached = Number(rows[0].n) > 0;
  checkedAt = Date.now();
  return cached;
}

/**
 * SQL condition "this meeting is not cancelled" for the alias `m`, or a
 * condition that is always true while the column doesn't exist.
 */
async function notCancelledSql(db, alias = "m") {
  return (await hasMeetingStatus(db)) ? `${alias}.status <> 'cancelled'` : "1 = 1";
}

module.exports = { hasMeetingStatus, notCancelledSql, resetMeetingStatusCache: () => { cached = null; checkedAt = 0; }, RECHECK_MS };
