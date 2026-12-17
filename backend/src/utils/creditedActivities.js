// How many training/supervision activities a trainer (a supervisors row:
// a ToT or a Master Trainer) DELIVERED -- the "Training activities" counts
// on the Master Trainer's Trainers table and Trainer profile, and the ToT's
// own "Training activities conducted".
//
// Who an activity counts for is the same rule as the hours it gives
// (utils/contributions.js creditRowsSql), so a trainer's activity count and
// their hours always come from the same people:
//   - a day or session with several trainers listed (session_contributions,
//     migration 040) counts ONCE for EACH account trainer listed on it --
//     whoever logged it, and only them;
//   - a day or session with no trainer list (legacy) counts for its single
//     provider: provided_by_supervisor_id, or whoever logged it when no
//     provider was set. A Guest or External provider is not an account, so
//     it counts for no account.
// These counts used to go to whoever LOGGED the activity (supervisor_id),
// so a ToT who entered a shared day got it and the trainers who delivered
// it with them got nothing, while their hours were credited correctly.
//
// What one activity is stays exactly as it was (same as the Training
// Activities list, utils/activitiesQuery.js): a standalone session
// (sessions.occasion_id IS NULL) is one; a single-day Group Session
// (session_occasions.series_id IS NULL) is one however many trainees it
// has; a multi-day Session (session_series) is one however many days it
// has, and counts for a trainer when they are credited on at least one of
// its days.
//
// Each part below is a disjoint set (a parent either has a trainer list or
// it doesn't; a legacy provider is either set or falls back to the logger),
// so the parts add up without counting anything twice, and each one can use
// an index (session_contributions.supervisor_id, provided_by_supervisor_id,
// supervisor_id). Correlated scalar subqueries only, no derived tables (see
// the note on GET /api/master-trainer/tots about MariaDB losing an outer
// correlation through a derived table).

/**
 * @param {string} who  SQL for the trainer's id: an outer column such as
 *   "sup.id", or "?" (then pass the id once per occurrence -- see
 *   `params`).
 * @param {object} [opts]
 * @param {string} [opts.type]  hour type code to count ('training',
 *   'supervision'); omit for every type.
 * @param {boolean} [opts.completedOnly]  count only activities that took
 *   place ("conducted"): a standalone session marked completed; a Group
 *   Session day with at least one completed trainee row; a multi-day
 *   Session with at least one such day credited to this trainer.
 * @param {number} [opts.id]  with who = "?", the trainer id to bind.
 * @returns {{ sql: string, params: any[] }} one scalar SQL expression.
 */
function creditedActivityCountSql(who, opts = {}) {
  const { type, completedOnly = false, id } = opts;
  if (who !== "?" && !/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i.test(who)) {
    throw new Error("creditedActivityCountSql: who must be '?' or a column reference");
  }
  const params = [];
  // Every `who` placeholder and type placeholder is pushed in the order it
  // appears in the SQL text.
  const W = () => {
    if (who === "?") params.push(id);
    return who;
  };
  const T = (col) => {
    if (!type) return "";
    params.push(type);
    return ` AND ${col} = ?`;
  };

  // Not a Guest/External provider: only then can the legacy provider be an account.
  const accountProvider = (x) => `${x}.provided_by_guest_trainer_id IS NULL AND ${x}.provided_by_external_trainer_id IS NULL`;
  const noList = (x, col) => `NOT EXISTS (SELECT 1 FROM session_contributions scn WHERE scn.${col} = ${x}.id)`;

  const sessionDone = (x) => (completedOnly ? ` AND ${x}.status = 'completed'` : "");
  const dayDone = (x) =>
    completedOnly ? ` AND EXISTS (SELECT 1 FROM sessions sd WHERE sd.occasion_id = ${x}.id AND sd.status = 'completed')` : "";

  const parts = [];

  // 1. Standalone sessions.
  parts.push(
    `(SELECT COUNT(*) FROM session_contributions sc JOIN sessions s ON s.id = sc.session_id
       WHERE sc.supervisor_id = ${W()} AND s.occasion_id IS NULL${T("s.session_type")}${sessionDone("s")})`
  );
  parts.push(
    `(SELECT COUNT(*) FROM sessions s
       WHERE s.provided_by_supervisor_id = ${W()} AND s.occasion_id IS NULL AND ${accountProvider("s")}
         AND ${noList("s", "session_id")}${T("s.session_type")}${sessionDone("s")})`
  );
  parts.push(
    `(SELECT COUNT(*) FROM sessions s
       WHERE s.supervisor_id = ${W()} AND s.provided_by_supervisor_id IS NULL AND s.occasion_id IS NULL AND ${accountProvider("s")}
         AND ${noList("s", "session_id")}${T("s.session_type")}${sessionDone("s")})`
  );

  // 2. Single-day Group Sessions.
  parts.push(
    `(SELECT COUNT(*) FROM session_contributions sc JOIN session_occasions so ON so.id = sc.occasion_id
       WHERE sc.supervisor_id = ${W()} AND so.series_id IS NULL${T("so.session_type")}${dayDone("so")})`
  );
  parts.push(
    `(SELECT COUNT(*) FROM session_occasions so
       WHERE so.provided_by_supervisor_id = ${W()} AND so.series_id IS NULL AND ${accountProvider("so")}
         AND ${noList("so", "occasion_id")}${T("so.session_type")}${dayDone("so")})`
  );
  parts.push(
    `(SELECT COUNT(*) FROM session_occasions so
       WHERE so.supervisor_id = ${W()} AND so.provided_by_supervisor_id IS NULL AND so.series_id IS NULL AND ${accountProvider("so")}
         AND ${noList("so", "occasion_id")}${T("so.session_type")}${dayDone("so")})`
  );

  // 3. Multi-day Sessions: once each, when any of their days is credited to
  // this trainer (and, for "conducted", that day took place).
  const dayCredited = (d) => {
    const listed = `EXISTS (SELECT 1 FROM session_contributions scd WHERE scd.occasion_id = ${d}.id AND scd.supervisor_id = ${W()})`;
    const legacy = `(${noList(d, "occasion_id")} AND ${accountProvider(d)} AND COALESCE(${d}.provided_by_supervisor_id, ${d}.supervisor_id) = ${W()})`;
    return `(${listed} OR ${legacy})`;
  };
  {
    // Built in the order its placeholders appear in the SQL text.
    const credited = dayCredited("dd");
    const typeSql = T("sr.session_type");
    parts.push(
      `(SELECT COUNT(*) FROM session_series sr
         WHERE EXISTS (SELECT 1 FROM session_occasions dd WHERE dd.series_id = sr.id AND ${credited}${dayDone("dd")})${typeSql})`
    );
  }

  return { sql: `(${parts.join(" + ")})`, params };
}

/**
 * How many ToT-training activities (training the Group's ToTs, not
 * trainees) a trainer DELIVERED -- the Master Trainer's part of "Training
 * Activities" that creditedActivityCountSql doesn't cover. Same rules, the
 * exact mirror of utils/contributions.js totCreditRowsSql (whose hours this
 * count goes with):
 *   - a standalone ToT session (tot_training_sessions.occasion_id IS NULL)
 *     is one activity; a Group ToT day (tot_session_occasions) is one
 *     however many ToTs it has;
 *   - with a trainer list (session_contributions) it counts once for each
 *     account trainer listed; without one, for its provider
 *     (provided_by_supervisor_id), or the Master Trainer who logged it when
 *     none was set; a Guest/External provider is no account.
 * Every status counts, as in creditedActivityCountSql.
 *
 * @param {string} who  an outer column such as "sup.id", or "?" with opts.id.
 * @returns {{ sql: string, params: any[] }} one scalar SQL expression.
 */
function creditedTotActivityCountSql(who, opts = {}) {
  const { id } = opts;
  if (who !== "?" && !/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i.test(who)) {
    throw new Error("creditedTotActivityCountSql: who must be '?' or a column reference");
  }
  const params = [];
  const W = () => {
    if (who === "?") params.push(id);
    return who;
  };
  const accountProvider = (x) => `${x}.provided_by_guest_trainer_id IS NULL AND ${x}.provided_by_external_trainer_id IS NULL`;
  const noList = (x, col) => `NOT EXISTS (SELECT 1 FROM session_contributions scn WHERE scn.${col} = ${x}.id)`;

  const parts = [
    // Standalone ToT sessions.
    `(SELECT COUNT(*) FROM session_contributions sc JOIN tot_training_sessions ts ON ts.id = sc.tot_session_id
       WHERE sc.supervisor_id = ${W()} AND ts.occasion_id IS NULL)`,
    `(SELECT COUNT(*) FROM tot_training_sessions ts
       WHERE ts.provided_by_supervisor_id = ${W()} AND ts.occasion_id IS NULL AND ${accountProvider("ts")}
         AND ${noList("ts", "tot_session_id")})`,
    `(SELECT COUNT(*) FROM tot_training_sessions ts
       WHERE ts.master_trainer_id = ${W()} AND ts.provided_by_supervisor_id IS NULL AND ts.occasion_id IS NULL AND ${accountProvider("ts")}
         AND ${noList("ts", "tot_session_id")})`,
    // Group ToT days.
    `(SELECT COUNT(*) FROM session_contributions sc JOIN tot_session_occasions o ON o.id = sc.tot_occasion_id
       WHERE sc.supervisor_id = ${W()})`,
    `(SELECT COUNT(*) FROM tot_session_occasions o
       WHERE o.provided_by_supervisor_id = ${W()} AND ${accountProvider("o")} AND ${noList("o", "tot_occasion_id")})`,
    `(SELECT COUNT(*) FROM tot_session_occasions o
       WHERE o.master_trainer_id = ${W()} AND o.provided_by_supervisor_id IS NULL AND ${accountProvider("o")}
         AND ${noList("o", "tot_occasion_id")})`,
  ];
  return { sql: `(${parts.join(" + ")})`, params };
}

/**
 * Trainees' attendance on the activities a trainer DELIVERED -- the
 * "Attendance" of a trainer's row on the Master Trainer's Trainers table and
 * of the ToT's own "Training delivered" card. Who delivered an activity is
 * the same rule as creditedActivityCountSql above (and as their hours):
 * every account trainer on its trainer list (session_contributions), or,
 * with no list, its provider -- provided_by_supervisor_id, or whoever
 * logged it when none was set; a Guest/External provider is no account.
 * For a Group Session day the trainer list and provider are the day's own
 * (session_occasions); every trainee row of the day carries that day.
 * This rate used to read attendance.supervisor_id, which is whoever LOGGED
 * the session: a ToT who entered a day delivered by their Master Trainer
 * got its attendance, and the Master Trainer who delivered it got "—".
 * One attendance row per session (uq_attendance_session) and each part
 * below a disjoint set, so nothing is counted twice; each part starts from
 * an indexed column. Correlated scalar subqueries only (no derived tables).
 *
 * @param {string} who  an outer column such as "sup.id", or "?" with opts.id.
 * @param {object} [opts]
 * @param {boolean} [opts.attendedOnly]  count only present/partial rows.
 * @param {number} [opts.id]  with who = "?", the trainer id to bind.
 * @returns {{ sql: string, params: any[] }} one scalar SQL expression.
 */
function deliveredAttendanceCountSql(who, opts = {}) {
  const { attendedOnly = false, id } = opts;
  if (who !== "?" && !/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i.test(who)) {
    throw new Error("deliveredAttendanceCountSql: who must be '?' or a column reference");
  }
  const params = [];
  const W = () => {
    if (who === "?") params.push(id);
    return who;
  };
  const att = attendedOnly ? " AND att.status IN ('present', 'partial')" : "";
  const accountProvider = (x) => `${x}.provided_by_guest_trainer_id IS NULL AND ${x}.provided_by_external_trainer_id IS NULL`;
  const noList = (x, col) => `NOT EXISTS (SELECT 1 FROM session_contributions scn WHERE scn.${col} = ${x}.id)`;
  const parts = [
    // Standalone sessions: listed / legacy provider / legacy logger.
    `(SELECT COUNT(*) FROM session_contributions sc JOIN sessions s ON s.id = sc.session_id JOIN attendance att ON att.session_id = s.id
       WHERE sc.supervisor_id = ${W()} AND s.occasion_id IS NULL${att})`,
    `(SELECT COUNT(*) FROM sessions s JOIN attendance att ON att.session_id = s.id
       WHERE s.provided_by_supervisor_id = ${W()} AND s.occasion_id IS NULL AND ${accountProvider("s")} AND ${noList("s", "session_id")}${att})`,
    `(SELECT COUNT(*) FROM sessions s JOIN attendance att ON att.session_id = s.id
       WHERE s.supervisor_id = ${W()} AND s.provided_by_supervisor_id IS NULL AND s.occasion_id IS NULL AND ${accountProvider("s")} AND ${noList("s", "session_id")}${att})`,
    // Group Session days (single- and multi-day alike): listed / legacy provider / legacy logger.
    `(SELECT COUNT(*) FROM session_contributions sc JOIN sessions s ON s.occasion_id = sc.occasion_id JOIN attendance att ON att.session_id = s.id
       WHERE sc.supervisor_id = ${W()}${att})`,
    `(SELECT COUNT(*) FROM session_occasions so JOIN sessions s ON s.occasion_id = so.id JOIN attendance att ON att.session_id = s.id
       WHERE so.provided_by_supervisor_id = ${W()} AND ${accountProvider("so")} AND ${noList("so", "occasion_id")}${att})`,
    `(SELECT COUNT(*) FROM session_occasions so JOIN sessions s ON s.occasion_id = so.id JOIN attendance att ON att.session_id = s.id
       WHERE so.supervisor_id = ${W()} AND so.provided_by_supervisor_id IS NULL AND ${accountProvider("so")} AND ${noList("so", "occasion_id")}${att})`,
  ];
  return { sql: `(${parts.join(" + ")})`, params };
}

module.exports = { creditedActivityCountSql, creditedTotActivityCountSql, deliveredAttendanceCountSql };
