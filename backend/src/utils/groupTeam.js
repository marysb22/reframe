// Several Master Trainers can lead the same Group as equals (co-Master
// Trainers). Everything one of them adds -- sessions, materials,
// documents, assignments, announcements, meetings, calendar notes,
// events -- is the Group's work, so each of them sees and manages it.
//
// teamIds() is the one place that decides whose work a trainer sees as
// "theirs":
//   - a Master Trainer in a Group: every Master Trainer account of that
//     Group (any status, so a suspended co-Master Trainer's past work
//     stays visible);
//   - anyone else (a ToT, a Master Trainer with no Group): only themself.
// So for a ToT, or a Group with one Master Trainer, every query that uses
// it behaves exactly as before.
//
// Deliberately NOT shared: direct chats (a conversation belongs to the two
// people in it) and personal hours (each person is paid for their own).
const { memberCodeSql } = require("./masterAccounts");

async function teamIds(db, supervisorId) {
  const id = Number(supervisorId);
  const { rows } = await db.query(
    `SELECT co.id
       FROM supervisors me
       JOIN supervisors co ON co.group_id = me.group_id AND co.supervisor_type = 'primary'
      WHERE me.id = ? AND me.supervisor_type = 'primary' AND me.group_id IS NOT NULL
      ORDER BY co.id`,
    [id]
  );
  const ids = rows.map((r) => Number(r.id));
  return ids.includes(id) ? ids : [id];
}

/** True when `otherId` is the caller or one of the caller's co-Master Trainers. */
async function isTeammate(db, supervisorId, otherId) {
  if (otherId == null) return false;
  return (await teamIds(db, supervisorId)).includes(Number(otherId));
}

/**
 * The Group's Master Trainers, oldest account first (the first one is the
 * stable "default" where a single id is still needed, e.g. a ToT's
 * primary_supervisor_id). activeOnly leaves out suspended accounts.
 */
async function groupMasterTrainers(db, groupId, { activeOnly = false } = {}) {
  if (groupId == null) return [];
  const { rows } = await db.query(
    `SELECT s.id, s.full_name, s.email, s.phone, s.photo, ${memberCodeSql("uc")} AS member_code, uc.status
       FROM supervisors s
       JOIN user_credentials uc ON uc.id = s.id
      WHERE s.group_id = ? AND s.supervisor_type = 'primary'
        ${activeOnly ? "AND uc.status = 'active'" : ""}
      ORDER BY s.id`,
    [groupId]
  );
  return rows;
}

module.exports = { teamIds, isTeammate, groupMasterTrainers };
