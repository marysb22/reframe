// Shared "log one Master-Trainer-delivered training session for every
// selected ToT (optionally including the Master Trainer herself) in one
// submission, Attendance recorded as a separate step afterward" logic --
// the TOT-level equivalent of groupSessions.js, used by
// routes/Mastertrainer.js's POST/GET /group-tot-sessions. See migration 024.

const { writeContributions, dayLength, DEFAULT_TRAINERS_MODE, leadProvider } = require("./contributions");

const ATTENDANCE_STATUSES = ["present", "absent", "excused", "partial"];

/**
 * @param {object} db
 * @param {object} params
 * @param {number} params.masterTrainerId
 * @param {string} [params.title]
 * @param {string} params.date - 'YYYY-MM-DD'
 * @param {string} [params.time]
 * @param {number} params.durationMinutes
 * @param {string} [params.notes]
 * @param {Array<number>} params.totIds - already validated against this Master Trainer's own Group (may include masterTrainerId itself when includeSelf was checked)
 * @returns {Promise<{error:string}|{occasionId:number, created:Array<{totId:number, sessionId:number}>, isFuture:boolean}>}
 */
async function createTotSessionOccasion(db, params) {
  // providedBySupervisorId (migration 035) defaults to the creating Master
  // Trainer -- under this system's current design she's the only account
  // that can ever create one of these at all (requireMasterTrainer-gated),
  // so there's no other eligible provider to select yet. Carried through
  // for schema/UI symmetry with the trainee-facing sessions and so Session
  // Details can show Created By/Hours Provided By consistently everywhere.
  const { masterTrainerId, title, date, time, durationMinutes: requestedDurationMinutes, notes, totIds, contributions = null, trainersMode = DEFAULT_TRAINERS_MODE } = params;
  // Several trainers on this day (migration 040): duration = the longest
  // when they worked together (default), their sum when separately (see
  // dayLength); provided_by_* mirror the first one, attribution reads the
  // contributions.
  const contribs = Array.isArray(contributions) && contributions.length ? contributions : null;
  const durationMinutes = contribs ? dayLength(contribs, trainersMode || DEFAULT_TRAINERS_MODE) : requestedDurationMinutes;
  const lead = contribs ? leadProvider(contribs) : null;
  const providedBySupervisorId = lead ? lead.providedBySupervisorId : params.providedBySupervisorId === undefined ? masterTrainerId : params.providedBySupervisorId;
  const providedByGuestTrainerId = lead ? lead.providedByGuestTrainerId : params.providedByGuestTrainerId ?? null;
  const providedByExternalTrainerId = lead ? lead.providedByExternalTrainerId : params.providedByExternalTrainerId ?? null;
  // A Guest Trainer (migration 038) may deliver this ToT session instead --
  // mutually exclusive with the internal provider column, same rule as
  // groupSessions.js, so the session is never credited to the Master
  // Trainer's account when an external trainer actually delivered it.
  // An External Trainer (migration 039) is a third, equally exclusive kind.
  const providerSupervisorId = providedByGuestTrainerId != null || providedByExternalTrainerId != null ? null : providedBySupervisorId;
  const providerGuestTrainerId = providedByGuestTrainerId != null ? Number(providedByGuestTrainerId) : null;
  const providerExternalTrainerId = providerGuestTrainerId == null && providedByExternalTrainerId != null ? Number(providedByExternalTrainerId) : null;

  if (!date) return { error: "date is required" };
  if (!Number.isFinite(Number(durationMinutes)) || Number(durationMinutes) < 0) {
    return { error: "durationMinutes is required and must be a non-negative number" };
  }
  if (!Array.isArray(totIds) || !totIds.length) {
    return { error: "At least one TOT is required" };
  }

  const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
  const isFuture = date > todayRows[0].today;

  const { rows: dupeRows } = await db.query(
    `SELECT id FROM tot_session_occasions
     WHERE master_trainer_id = ? AND session_date = ? AND duration_minutes = ?
       AND created_at >= NOW() - INTERVAL 10 SECOND`,
    [masterTrainerId, date, Number(durationMinutes)]
  );
  if (dupeRows.length) return { error: "This looks like a duplicate of a session just logged. Refresh and check the list before retrying." };

  const occasionInsert = await db.query(
    `INSERT INTO tot_session_occasions (master_trainer_id, provided_by_supervisor_id, provided_by_guest_trainer_id, provided_by_external_trainer_id, title, session_date, session_time, duration_minutes, notes)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [masterTrainerId, providerSupervisorId, providerGuestTrainerId, providerExternalTrainerId, title || null, date, time || null, Number(durationMinutes), notes || null]
  );
  const occasionId = occasionInsert.insertId;
  if (contribs) await writeContributions(db, "tot_occasion", occasionId, contribs);

  const created = [];
  const seen = new Set();
  for (const rawId of totIds) {
    const totId = Number(rawId);
    if (seen.has(totId)) continue;
    seen.add(totId);

    const sessionInsert = await db.query(
      `INSERT INTO tot_training_sessions (tot_id, master_trainer_id, provided_by_supervisor_id, provided_by_guest_trainer_id, provided_by_external_trainer_id, title, session_date, session_time, duration_minutes, notes, status, occasion_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [totId, masterTrainerId, providerSupervisorId, providerGuestTrainerId, providerExternalTrainerId, title || null, date, time || null, Number(durationMinutes), notes || null, isFuture ? "scheduled" : "completed", occasionId]
    );
    created.push({ totId, sessionId: sessionInsert.insertId });
  }

  return { occasionId, created, isFuture, durationMinutes: Number(durationMinutes) };
}

/**
 * Records/updates Attendance for some or all of a ToT-session occasion's
 * roster, same upsert shape as recordSessionOccasionAttendance.
 *
 * @param {object} db
 * @param {{occasionId:number, masterTrainerId:number, recordedBy:number, entries:Array<{totId:number, status:string, minutesCompleted?:number, excuseReasonCode?:string}>}} params
 */
async function recordTotSessionOccasionAttendance(db, { occasionId, masterTrainerId, recordedBy, entries }) {
  const { rows: occRows } = await db.query(
    "SELECT id, master_trainer_id, duration_minutes FROM tot_session_occasions WHERE id = ?",
    [occasionId]
  );
  const allowed = (Array.isArray(masterTrainerId) ? masterTrainerId : [masterTrainerId]).map(Number);
  if (!occRows.length || !allowed.includes(Number(occRows[0].master_trainer_id))) {
    return { error: "Session occasion not found" };
  }
  const occasionDurationMinutes = Number(occRows[0].duration_minutes);

  if (!Array.isArray(entries) || !entries.length) {
    return { error: "At least one attendance entry is required" };
  }
  for (const entry of entries) {
    if (!ATTENDANCE_STATUSES.includes(entry.status)) {
      return { error: `TOT ${entry.totId}: a valid attendance status is required` };
    }
    if (entry.status === "partial") {
      if (!(Number.isFinite(Number(entry.minutesCompleted)) && Number(entry.minutesCompleted) >= 0)) {
        return { error: `TOT ${entry.totId}: minutesCompleted is required and must be a non-negative number when status is 'partial'` };
      }
      // Only ever enforced client-side before -- see groupSessions.js's
      // identical check for why that's not enough on its own.
      if (Number(entry.minutesCompleted) > occasionDurationMinutes) {
        return {
          error: `TOT ${entry.totId}: minutesCompleted (${Number(entry.minutesCompleted)}) can't exceed the session's own duration (${occasionDurationMinutes} minutes)`,
        };
      }
    }
  }

  const updated = [];
  for (const entry of entries) {
    const totId = Number(entry.totId);
    const { rows: sessRows } = await db.query("SELECT id FROM tot_training_sessions WHERE occasion_id = ? AND tot_id = ?", [
      occasionId,
      totId,
    ]);
    if (!sessRows.length) continue;
    const sessionId = sessRows[0].id;
    const minutesCompleted = entry.status === "partial" ? Number(entry.minutesCompleted) : null;
    const excuseReasonCode = entry.status === "excused" ? entry.excuseReasonCode || null : null;

    await db.query("UPDATE tot_training_sessions SET status = 'completed' WHERE id = ? AND status = 'scheduled'", [sessionId]);

    const { rows: existing } = await db.query("SELECT id FROM tot_training_attendance WHERE session_id = ?", [sessionId]);
    if (existing.length) {
      await db.query(
        `UPDATE tot_training_attendance SET status = ?, minutes_completed = ?, excuse_reason_code = ?, updated_by = ?, updated_at = NOW()
         WHERE session_id = ?`,
        [entry.status, minutesCompleted, excuseReasonCode, recordedBy, sessionId]
      );
    } else {
      await db.query(
        `INSERT INTO tot_training_attendance (session_id, tot_id, status, minutes_completed, excuse_reason_code, recorded_by)
         VALUES (?,?,?,?,?,?)`,
        [sessionId, totId, entry.status, minutesCompleted, excuseReasonCode, recordedBy]
      );
    }
    updated.push({ totId, sessionId });
  }

  return { updated };
}

module.exports = { createTotSessionOccasion, recordTotSessionOccasionAttendance };
