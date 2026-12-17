// Meetings and Calendar notes from today on, for every dashboard's
// "Upcoming training activities & meetings" box (trainee, ToT, Master
// Trainer). The box used to list only logged training activities, so a
// Meeting or a Calendar note set for next week -- the way trainers announce
// an upcoming training -- never showed there, though both were already on
// the Meetings page and the Calendar.
//
// Each caller passes the SAME visibility rule its own Meetings page and
// Calendar already use, so this box can never show someone a meeting or a
// note those pages hide from them, and never hides one they show.
//
// "Today" is the database's CURDATE(), the same "today" the activity lists
// beside it use (GET /supervisor/schedule, /master-trainer/schedule).
// Meeting times are the database's wall-clock time (dateStrings: true), so
// "2026-12-20 10:00:00" -> date "2026-12-20", time "10:00", no timezone shift.

const { notCancelledSql } = require("./meetingStatus");

const LIMIT = 10;

/**
 * @param db
 * @param {{ meetingsWhere: string, meetingsParams: any[], notesWhere: string, notesParams: any[] }} vis
 *   meetingsWhere filters `meetings m`; notesWhere filters `calendar_events ce`.
 * @returns {{ today: string, meetings: object[], notes: object[] }}
 */
async function upcomingExtras(db, vis) {
  const { rows: t } = await db.query("SELECT CURDATE() AS today");
  const today = String(t[0].today).slice(0, 10);

  // A cancelled meeting (migration 057) is not upcoming.
  const live = await notCancelledSql(db, "m");
  const [meetingsRes, notesRes] = await Promise.all([
    db.query(
      `SELECT m.id, m.title, m.scheduled_at, m.duration_minutes, org.full_name AS by_name
         FROM meetings m
         LEFT JOIN supervisors org ON org.id = m.supervisor_id
        WHERE (${vis.meetingsWhere}) AND ${live} AND m.scheduled_at IS NOT NULL AND m.scheduled_at >= ?
        ORDER BY m.scheduled_at ASC, m.id ASC
        LIMIT 300`,
      [...vis.meetingsParams, today]
    ),
    db.query(
      `SELECT ce.id, ce.title, ce.event_date, ce.event_time, w.full_name AS by_name
         FROM calendar_events ce
         LEFT JOIN supervisors w ON w.id = ce.owner_id
        WHERE (${vis.notesWhere}) AND ce.event_date >= ?
        ORDER BY ce.event_date ASC, (ce.event_time IS NULL), ce.event_time ASC, ce.id ASC
        LIMIT ${LIMIT}`,
      [...vis.notesParams, today]
    ),
  ]);

  // A Master Trainer's meeting "for all ToTs" is stored once per ToT (see
  // scripts/meetings.js mergeCopies): list it once.
  const seen = new Set();
  const meetings = [];
  for (const r of meetingsRes.rows) {
    const at = String(r.scheduled_at);
    const key = [r.by_name || "", r.title || "", at].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    meetings.push({
      kind: "meeting",
      id: r.id,
      title: r.title || "Meeting",
      date: at.slice(0, 10),
      time: at.length >= 16 ? at.slice(11, 16) : null,
      durationMinutes: r.duration_minutes == null ? null : Number(r.duration_minutes),
      by: r.by_name || null,
    });
    if (meetings.length >= LIMIT) break;
  }

  const notes = notesRes.rows.map((r) => ({
    kind: "note",
    id: r.id,
    title: r.title || "Calendar note",
    date: String(r.event_date).slice(0, 10),
    time: r.event_time ? String(r.event_time).slice(0, 5) : null,
    by: r.by_name || null,
  }));

  return { today, meetings, notes };
}

module.exports = { upcomingExtras, UPCOMING_EXTRAS_LIMIT: LIMIT };
