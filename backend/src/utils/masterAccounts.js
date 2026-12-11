// One Master Trainer leading several Groups (migration 044).
//
// The person signs in with ONE account -- the "owner". Every further Group
// they lead has its own linked "group account" (a normal Master Trainer
// supervisors row, group_id = that Group) recorded in
// master_trainer_group_accounts. All existing Group scoping keeps working
// unchanged because each account still belongs to exactly one Group.
//
// Rules enforced here (and nowhere else):
//   - a linked account is never itself an owner (no chains);
//   - a linked account can't be signed into directly (random password; the
//     login route also refuses it) -- the owner switches into it;
//   - profile fields and account status follow the owner;
//   - a Group has at most one Master Trainer (checked by the callers that
//     assign one, exactly as before).
const crypto = require("crypto");
const { hashPassword } = require("./authUtils");

/** Owner account id for any account (itself when it is not a linked one). */
async function ownerOf(db, accountId) {
  const { rows } = await db.query("SELECT owner_id FROM master_trainer_group_accounts WHERE account_id = ?", [accountId]);
  return rows.length ? Number(rows[0].owner_id) : Number(accountId);
}

async function isLinkedAccount(db, accountId) {
  const { rows } = await db.query("SELECT 1 FROM master_trainer_group_accounts WHERE account_id = ?", [accountId]);
  return rows.length > 0;
}

/**
 * Every account of the person `accountId` belongs to -- the owner first,
 * then the linked Group accounts -- with its Group. Only Master Trainer
 * accounts; an ordinary single-Group Master Trainer gets a one-item list.
 */
async function accountsOf(db, accountId) {
  const ownerId = await ownerOf(db, accountId);
  const { rows } = await db.query(
    `SELECT s.id, s.group_id, g.name AS group_name, uc.status, (s.id = ?) AS is_owner
       FROM supervisors s
       JOIN user_credentials uc ON uc.id = s.id
       LEFT JOIN trainer_groups g ON g.id = s.group_id
      WHERE s.supervisor_type = 'primary'
        AND (s.id = ? OR s.id IN (SELECT account_id FROM master_trainer_group_accounts WHERE owner_id = ?))
      ORDER BY (s.id = ?) DESC, g.name, s.id`,
    [ownerId, ownerId, ownerId, ownerId]
  );
  return rows.map((r) => ({
    accountId: Number(r.id),
    groupId: r.group_id == null ? null : Number(r.group_id),
    groupName: r.group_name || null,
    status: r.status,
    isOwner: !!Number(r.is_owner),
  }));
}

/** An internal member code no one has, for a linked Group account. The
 *  person's Master Trainer ID is always their main account's code (shown
 *  everywhere through memberCodeSql); a linked account's own code is a
 *  technical key that is never shown and never signed in with. It used to
 *  be "<owner code>-G<group id>", which looked like a second ID for the same
 *  person once it leaked onto a page -- so it is now plainly internal and
 *  says nothing about the person or the Group. Existing codes are kept. */
// eslint-disable-next-line no-unused-vars
async function newMemberCode(db, ownerCode, groupId) {
  const candidates = [];
  for (let i = 0; i < 6; i++) candidates.push(`MTG${crypto.randomBytes(5).toString("hex").toUpperCase()}`);
  for (const code of candidates) {
    const { rows } = await db.query("SELECT 1 FROM user_credentials WHERE member_code = ?", [code]);
    if (!rows.length) return code;
  }
  throw new Error("Could not generate a unique member code");
}

/**
 * The owner's linked account for `groupId` if one exists (including one
 * left without a Group by an earlier unassign), else a NEW linked account
 * mirroring the owner's profile. Does NOT place it in the Group -- the
 * caller does that through the same path as any Master Trainer assignment.
 * Returns { accountId, created }.
 */
async function groupAccountFor(db, { ownerId, groupId, adminId }) {
  // One assignment of this person at a time: two Admins (or a double
  // click) adding the same person to the same Group must end with ONE
  // Group account. The row lock queues the second request until the first
  // commits, and the locking read below then sees the first one's account.
  await db.query("SELECT id FROM supervisors WHERE id = ? FOR UPDATE", [ownerId]);
  const { rows: owner } = await db.query(
    `SELECT s.id, s.full_name, s.phone, s.photo, s.cv_file, s.bio, s.specialization, s.training_start_date, s.training_duration_years,
            s.supervisor_type, uc.member_code, uc.status
       FROM supervisors s JOIN user_credentials uc ON uc.id = s.id WHERE s.id = ?`,
    [ownerId]
  );
  if (!owner.length || owner[0].supervisor_type !== "primary") throw Object.assign(new Error("Not a Master Trainer"), { status: 400 });
  if (await isLinkedAccount(db, ownerId)) throw Object.assign(new Error("Use the Master Trainer's main account"), { status: 400 });
  const o = owner[0];

  // Reuse: their account already in this Group, else a linked one with no Group.
  const { rows: existing } = await db.query(
    `SELECT s.id, s.group_id FROM supervisors s
       JOIN master_trainer_group_accounts l ON l.account_id = s.id
      WHERE l.owner_id = ? AND (s.group_id = ? OR s.group_id IS NULL)
      ORDER BY (s.group_id = ?) DESC, s.id LIMIT 1
      FOR UPDATE`,
    [ownerId, groupId, groupId]
  );
  // alreadyInGroup: a concurrent request placed them in this Group first --
  // the caller answers "already their Master Trainer" instead of adding again.
  if (existing.length) {
    return { accountId: Number(existing[0].id), created: false, alreadyInGroup: Number(existing[0].group_id) === Number(groupId) };
  }

  const memberCode = await newMemberCode(db, o.member_code, groupId);
  // Nobody can ever sign in with this password: 48 random bytes, never shown.
  const passwordHash = await hashPassword(crypto.randomBytes(48).toString("base64"));
  const insert = await db.query(
    `INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, ?, 'supervisor', ?, FALSE)`,
    [memberCode, passwordHash, o.status]
  );
  const accountId = Number(insert.insertId);
  // email stays NULL (UNIQUE column); mail for this account goes to the
  // owner's address -- see supervisorEmailSql.
  await db.query(
    `INSERT INTO supervisors (id, full_name, email, phone, photo, cv_file, bio, specialization, supervisor_type, primary_supervisor_id, group_id, training_start_date, training_duration_years)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'primary', NULL, NULL, ?, ?)`,
    [accountId, o.full_name, o.phone, o.photo, o.cv_file, o.bio, o.specialization, o.training_start_date, o.training_duration_years]
  );
  await db.query("INSERT INTO master_trainer_group_accounts (account_id, owner_id, created_by) VALUES (?, ?, ?)", [accountId, ownerId, adminId || null]);
  // The owner already accepted the Training Materials notice -- the same
  // person must not be asked again in each Group.
  await db.query(
    `INSERT IGNORE INTO training_materials_notice_acceptances (user_id, notice_version)
     SELECT ?, notice_version FROM training_materials_notice_acceptances WHERE user_id = ?`,
    [accountId, ownerId]
  );
  return { accountId, created: true };
}

/** Copies the owner's profile fields onto every linked account. Call after
 *  any change to the owner's name/phone/photo/CV/bio/specialization/dates. */
async function syncLinkedProfiles(db, ownerId) {
  await db.query(
    `UPDATE supervisors linked
       JOIN master_trainer_group_accounts l ON l.account_id = linked.id
       JOIN supervisors o ON o.id = l.owner_id
        SET linked.full_name = o.full_name, linked.phone = o.phone, linked.photo = o.photo, linked.cv_file = o.cv_file,
            linked.bio = o.bio, linked.specialization = o.specialization,
            linked.training_start_date = o.training_start_date, linked.training_duration_years = o.training_duration_years
      WHERE l.owner_id = ?`,
    [ownerId]
  );
}

/** Suspending/activating the person applies to all their Group accounts. */
async function syncLinkedStatus(db, ownerId, status) {
  await db.query(
    `UPDATE user_credentials uc JOIN master_trainer_group_accounts l ON l.account_id = uc.id
        SET uc.status = ?, uc.updated_at = NOW() WHERE l.owner_id = ?`,
    [status, ownerId]
  );
}

/** SQL expression: a supervisors row's email, falling back to its owner's
 *  for a linked Group account (whose own email is always NULL). */
function supervisorEmailSql(alias) {
  return `COALESCE(${alias}.email, (SELECT o.email FROM master_trainer_group_accounts l JOIN supervisors o ON o.id = l.owner_id WHERE l.account_id = ${alias}.id))`;
}

/** SQL expression: the member code a person knows and signs in with -- for
 *  a linked Group account, its owner's (its own code is internal only).
 *  `alias` is a user_credentials alias. */
function memberCodeSql(alias) {
  return `COALESCE((SELECT oc.member_code FROM master_trainer_group_accounts l JOIN user_credentials oc ON oc.id = l.owner_id WHERE l.account_id = ${alias}.id), ${alias}.member_code)`;
}

/** True if another supervisors row still points at this photo/CV file --
 *  a linked account shares its owner's files, so deleting one account must
 *  not remove a file the other still shows. */
async function sharedFileStillUsed(db, filename, exceptId) {
  if (!filename) return false;
  const { rows } = await db.query(
    "SELECT 1 FROM supervisors WHERE id <> ? AND (photo = ? OR cv_file = ?) LIMIT 1",
    [exceptId, filename, filename]
  );
  return rows.length > 0;
}

module.exports = {
  ownerOf,
  isLinkedAccount,
  accountsOf,
  groupAccountFor,
  syncLinkedProfiles,
  syncLinkedStatus,
  supervisorEmailSql,
  memberCodeSql,
  sharedFileStillUsed,
};
