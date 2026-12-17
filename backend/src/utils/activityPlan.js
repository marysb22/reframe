// Cancel, restore or reschedule one training activity -- without deleting it
// and without touching anything it already has.
//
// The activity is one real-world activity, exactly as every list and count
// in the app sees it (utils/mtAnalytics.js, utils/activitiesQuery.js):
//   session       a single-trainee activity   (sessions, occasion_id IS NULL)
//   occasion      a Group Session day          (session_occasions + one sessions row per trainee)
//   tot_session   a single ToT session         (tot_training_sessions, occasion_id IS NULL)
//   tot_occasion  a Group Session day for ToTs (tot_session_occasions + one tot_training_sessions row per ToT)
// A Group Session day changes as ONE: every trainee row moves or is
// cancelled together, so the day never ends up half cancelled.
//
// Its status is the one every count already uses: completed if any of its
// rows is completed; otherwise scheduled if any is scheduled; otherwise
// cancelled.
//   cancel      only a scheduled activity (upcoming, or past and never
//               marked). A completed one has attendance and hours, so it is
//               never cancelled from here -- that would quietly remove them.
//   restore     only a cancelled one; it becomes scheduled again.
//   reschedule  only a scheduled one, to today or a later day (the time can
//               change too). Attendance, hours and trainers are untouched.
//
// Who may: only the account that logged it, or a co-Master Trainer of the
// same Group (utils/groupTeam.js teamIds) -- the same rule as editing or
// deleting it. A Master Trainer's oversight of a ToT's activities stays
// read-only, as everywhere else in the app.
//
// Every change is written to audit_logs with the activity as it was.

const KINDS = {
  session: {
    label: "activity",
    load: "SELECT id, supervisor_id AS owner_id, occasion_id, session_date, session_time FROM sessions WHERE id = ?",
    rowsTable: "sessions",
    rowsWhere: "id = ?",
    parentTable: null,
    standaloneOnly: true,
    entity: "sessions",
    attendance: "UPDATE attendance SET attendance_date = ? WHERE session_id = ?",
  },
  occasion: {
    label: "Group Session day",
    load: "SELECT id, supervisor_id AS owner_id, NULL AS occasion_id, session_date, session_time FROM session_occasions WHERE id = ?",
    rowsTable: "sessions",
    rowsWhere: "occasion_id = ?",
    parentTable: "session_occasions",
    entity: "session_occasions",
    attendance: "UPDATE attendance SET attendance_date = ? WHERE session_id IN (SELECT id FROM (SELECT id FROM sessions WHERE occasion_id = ?) x)",
  },
  tot_session: {
    label: "ToT session",
    load: "SELECT id, master_trainer_id AS owner_id, occasion_id, session_date, session_time FROM tot_training_sessions WHERE id = ?",
    rowsTable: "tot_training_sessions",
    rowsWhere: "id = ?",
    parentTable: null,
    standaloneOnly: true,
    entity: "tot_training_sessions",
    attendance: null, // tot_training_attendance has no date of its own
  },
  tot_occasion: {
    label: "ToT Group Session day",
    load: "SELECT id, master_trainer_id AS owner_id, NULL AS occasion_id, session_date, session_time FROM tot_session_occasions WHERE id = ?",
    rowsTable: "tot_training_sessions",
    rowsWhere: "occasion_id = ?",
    parentTable: "tot_session_occasions",
    entity: "tot_session_occasions",
    attendance: null,
  },
};

const ACTIONS = ["cancel", "restore", "reschedule"];

function isValidDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** "HH:MM" or "HH:MM:SS" -> "HH:MM:00"; anything else -> undefined. */
function normalizeTime(s) {
  const m = typeof s === "string" ? s.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/) : null;
  if (!m) return undefined;
  const [h, mi, se] = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  if (h > 23 || mi > 59 || se > 59) return undefined;
  return `${m[1]}:${m[2]}:${m[3] || "00"}`;
}

/** completed if any row is completed; otherwise scheduled if any is; otherwise cancelled. */
function statusOf(statuses) {
  if (statuses.includes("completed")) return "completed";
  if (statuses.includes("scheduled")) return "scheduled";
  return "cancelled";
}

/**
 * @param db           the request's connection (inside its transaction)
 * @param {object} p
 * @param {string} p.kind      session | occasion | tot_session | tot_occasion
 * @param {number} p.id
 * @param {number[]} p.ownerIds  accounts allowed to change it (teamIds)
 * @param {number} p.actorId
 * @param {string} p.action    cancel | restore | reschedule
 * @param {string} [p.date]    reschedule: YYYY-MM-DD, today or later
 * @param {string|null} [p.time]  reschedule: HH:MM; null or "" = no time; left out = keep
 * @param {string[]} [p.allowedKinds]
 * @returns {Promise<{status:number, error?:string, activity?:object}>}
 */
async function planActivity(db, p) {
  const allowed = p.allowedKinds || Object.keys(KINDS);
  const meta = allowed.includes(p.kind) ? KINDS[p.kind] : null;
  if (!meta) return { status: 400, error: "Unknown kind of activity" };
  if (!ACTIONS.includes(p.action)) return { status: 400, error: "Choose cancel, restore or reschedule" };
  const id = Number(p.id);
  if (!Number.isInteger(id) || id <= 0) return { status: 404, error: "Activity not found" };

  // Lock the activity's rows for the rest of this request's transaction, so
  // two clicks (or two people) can't change it at the same moment.
  const { rows: found } = await db.query(`${meta.load} FOR UPDATE`, [id]);
  const a = found[0];
  if (!a || !(p.ownerIds || []).map(Number).includes(Number(a.owner_id))) {
    return { status: 404, error: "Activity not found" };
  }
  if (meta.standaloneOnly && a.occasion_id != null) {
    return { status: 400, error: "This activity is part of a Group Session -- change the Group Session day instead" };
  }
  const { rows: rowStatuses } = await db.query(
    `SELECT status FROM ${meta.rowsTable} WHERE ${meta.rowsWhere} FOR UPDATE`,
    [id]
  );
  if (!rowStatuses.length) return { status: 400, error: "This Group Session day has nobody on it" };
  const current = statusOf(rowStatuses.map((r) => r.status));

  const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
  const today = String(todayRows[0].today).slice(0, 10);
  const before = {
    kind: p.kind,
    id,
    status: current,
    date: String(a.session_date).slice(0, 10),
    time: a.session_time ? String(a.session_time).slice(0, 8) : null,
  };

  if (p.action === "cancel") {
    if (current === "completed") return { status: 409, error: "This activity is already completed, so it can't be cancelled. Its attendance and hours stay as they are." };
    if (current === "cancelled") return { status: 409, error: "This activity is already cancelled" };
    await db.query(`UPDATE ${meta.rowsTable} SET status = 'cancelled' WHERE ${meta.rowsWhere} AND status = 'scheduled'`, [id]);
  } else if (p.action === "restore") {
    if (current !== "cancelled") return { status: 409, error: "Only a cancelled activity can be restored" };
    await db.query(`UPDATE ${meta.rowsTable} SET status = 'scheduled' WHERE ${meta.rowsWhere} AND status = 'cancelled'`, [id]);
  } else {
    if (current === "completed") return { status: 409, error: "This activity is already completed, so it can't be rescheduled" };
    if (current === "cancelled") return { status: 409, error: "This activity is cancelled -- restore it first, then reschedule it" };
    if (!isValidDate(p.date)) return { status: 400, error: "Choose the new date" };
    if (p.date < today) return { status: 400, error: "The new date can't be in the past" };
    let time = before.time;
    if (p.time === null || p.time === "") time = null;
    else if (p.time !== undefined) {
      time = normalizeTime(p.time);
      if (time === undefined) return { status: 400, error: "Enter the time as HH:MM" };
    }
    if (meta.parentTable) {
      await db.query(`UPDATE ${meta.parentTable} SET session_date = ?, session_time = ? WHERE id = ?`, [p.date, time, id]);
    }
    await db.query(`UPDATE ${meta.rowsTable} SET session_date = ?, session_time = ? WHERE ${meta.rowsWhere}`, [p.date, time, id]);
    if (meta.attendance) await db.query(meta.attendance, [p.date, id]);
  }

  const { rows: after } = await db.query(`SELECT status FROM ${meta.rowsTable} WHERE ${meta.rowsWhere}`, [id]);
  const { rows: afterParent } = await db.query(meta.load, [id]);
  const activity = {
    kind: p.kind,
    id,
    status: statusOf(after.map((r) => r.status)),
    date: String(afterParent[0].session_date).slice(0, 10),
    time: afterParent[0].session_time ? String(afterParent[0].session_time).slice(0, 5) : null,
  };
  await db.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, ?, ?, ?, ?, ?)",
    [p.actorId, `activity ${p.action === "reschedule" ? "rescheduled" : p.action === "cancel" ? "cancelled" : "restored"}`, meta.entity, id, JSON.stringify(before), JSON.stringify(activity)]
  );
  return { status: 200, activity };
}

module.exports = { planActivity, ACTIVITY_KINDS: Object.keys(KINDS), statusOf, normalizeTime };
