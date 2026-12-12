const express = require("express");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { requireAuth, requireAdmin, asyncRoute } = require("../middleware/auth");
const { generateNextId } = require("../utils/idGenerator");
const { hashPassword, generateTempPassword } = require("../utils/authUtils");
const { ownerOf, accountsOf, isLinkedAccount, groupAccountFor, syncLinkedProfiles, syncLinkedStatus, supervisorEmailSql, memberCodeSql, sharedFileStillUsed } = require("../utils/masterAccounts");
const { hoursByGroupForPerson, parseRange } = require("../utils/personHours");
const { normalizeEmail, isValidEmail, isRealDate, isValidDurationYears, findEmailOwner, EMAIL_IN_USE } = require("../utils/profileValidation");
const {
  toArray,
  toPublicUser,
  toProfileResponse,
  toPublicEvent,
  toEventDetail,
  toPaymentSummary,
  toPaymentTransaction,
  toRecord,
  toDocument,
  computeProgressSummary,
  computeHoursByType,
} = require("../utils/serializers");
const { eventImageUpload } = require("../utils/uploads");
const { optimizeImageIfPossible } = require("../utils/imageOptimize");
const { checkFileContent } = require("../utils/fileTypeCheck");
const { fetchEventChildren, writeEventChildren, generateUniqueSlug } = require("../utils/eventChildren");
const { buildRecordsQuery } = require("../utils/recordsQuery");
const { slugify } = require("../utils/slugify");
const { attachToSessionRows } = require("../utils/contributions");
const { getSessionsInRange, getMaterialsInRange, getDocumentsInRange, getAssignmentsInRange, getMeetingsInRange, notifyCalendarNoteRecipients } = require("../utils/calendarQuery");
const {
  findOrCreateGroupGuest,
  updateGuestDetails,
  addGroupAssociation,
  listGroupGuests,
  updateExternalDetails,
  listGroupExternals,
  findOrCreateGroupExternal,
} = require("../utils/guestTrainers");

const router = express.Router();

router.use(requireAuth, requireAdmin);

// Every account-management query joins the three profile tables and their
// cohort, so a single row shape covers both a student and a supervisor
// (the columns that don't apply to that role just come back NULL).
//
// The `supervisors` JSON list is a plain correlated subquery, not a derived
// table -- an earlier version wrapped it as `(SELECT JSON_ARRAYAGG(obj)
// FROM (SELECT ... WHERE ss.student_id = uc.id ORDER BY ...) t)` to get an
// alphabetized array (JSON_ARRAYAGG has no inline ORDER BY), but production
// runs MariaDB, and MariaDB's optimizer loses the outer `uc.id` correlation
// once that inner SELECT gets materialized as a derived table -- it fails
// at runtime with "Unknown column 'uc.id' in 'WHERE'", even though the
// identical query runs fine on real MySQL. Removing the derived table
// fixes that; sorting is done in JS instead (see parseJsonArray below).
const USER_SELECT = `
  SELECT
    uc.id, ${memberCodeSql("uc")} AS member_code, uc.role, uc.status, uc.must_change_password,
    uc.created_at, uc.updated_at,
    COALESCE(sup.full_name, st.full_name) AS full_name,
    COALESCE(${supervisorEmailSql("sup")}, st.email) AS email,
    COALESCE(sup.phone, st.phone) AS phone,
    COALESCE(sup.photo, st.photo) AS photo,
    sup.specialization, sup.bio, sup.supervisor_type,
    st.gender, st.date_of_birth, st.marital_status, st.address, st.certifications,
    COALESCE(sup.cv_file, st.cv_file) AS cv_file,
    st.cohort_id, c.name AS cohort_name, st.current_year, st.highest_degree, st.institution, st.lifecycle_status,
    sup.group_id AS supervisor_group_id, st.group_id AS student_group_id,
    tg.id AS group_id, tg.name AS group_name,
    COALESCE(sup.training_start_date, st.training_start_date) AS training_start_date,
    COALESCE(sup.training_duration_years, st.training_duration_years) AS training_duration_years,
    CURDATE() AS training_today,
    COALESCE(
      (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', sup2.id, 'full_name', sup2.full_name, 'supervisor_type', sup2.supervisor_type))
         FROM supervisor_students ss JOIN supervisors sup2 ON sup2.id = ss.supervisor_id
         WHERE ss.student_id = uc.id),
      JSON_ARRAY()
    ) AS supervisors,
    -- Migration 044: a Master Trainer leading several Groups. linked_owner_id
    -- is set on one of their extra Group accounts; other_groups lists, on
    -- their main account, the further Groups they lead.
    (SELECT l.owner_id FROM master_trainer_group_accounts l WHERE l.account_id = uc.id) AS linked_owner_id,
    COALESCE(
      (SELECT JSON_ARRAYAGG(JSON_OBJECT('accountId', s2.id, 'groupId', g2.id, 'groupName', g2.name))
         FROM master_trainer_group_accounts l2
         JOIN supervisors s2 ON s2.id = l2.account_id
         JOIN trainer_groups g2 ON g2.id = s2.group_id
        WHERE l2.owner_id = uc.id),
      JSON_ARRAY()
    ) AS other_groups
  FROM user_credentials uc
  LEFT JOIN supervisors sup ON sup.id = uc.id
  LEFT JOIN students st ON st.id = uc.id
  LEFT JOIN cohorts c ON c.id = st.cohort_id
  LEFT JOIN trainer_groups tg ON tg.id = COALESCE(sup.group_id, st.group_id)
`;

// MariaDB's JSON type is really just LONGTEXT with a CHECK constraint, so
// (unlike a real MySQL JSON column) mysql2 doesn't auto-parse a
// JSON_ARRAYAGG()/JSON_OBJECT() result column into a JS value the way it
// does for MySQL -- it can come back as a plain string that still needs
// JSON.parse(). Handles both so the same code works against either engine.
function parseJsonValue(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
function parseJsonArray(value) {
  const arr = parseJsonValue(value, []);
  return Array.isArray(arr) ? arr : [];
}
function sortByFullName(arr) {
  return [...arr].sort((a, b) => String(a.full_name || "").localeCompare(String(b.full_name || "")));
}
// must_change_password is included in these nested JSON blobs as the raw
// 0/1 from cred.must_change_password (see the note where this used to be
// CAST(... AS JSON) further down) -- normalize it to a real boolean here,
// in JS, instead.
function toBool(v) {
  return v === 1 || v === true || v === "1";
}

function parseIdParam(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Resolves a free-text cohort name to its id, creating the cohort if it doesn't exist yet. */
async function resolveCohortId(db, cohortName) {
  if (!cohortName || !String(cohortName).trim()) return null;
  const name = String(cohortName).trim();
  const existing = await db.query("SELECT id FROM cohorts WHERE name = ?", [name]);
  if (existing.rows.length) return existing.rows[0].id;
  const created = await db.query("INSERT INTO cohorts (name) VALUES (?)", [name]);
  return created.insertId;
}

// ---- Shared helpers: Group/Trainer account creation & assignment --------
// Used by POST /groups (whole-group creation), POST /trainers (standalone
// trainer creation), and PATCH /trainers/:id/group (assign/reassign/
// unassign) -- kept in one place so those three flows can never diverge on
// how a trainer account or a trainee<->trainer caseload link gets made.

/** Resolves a manually-supplied member code (checking for a conflict) or generates the next one for `prefix`. */
async function resolveMemberCode(db, manualCode, prefix) {
  if (manualCode && String(manualCode).trim()) {
    const code = String(manualCode).trim().toUpperCase();
    // member_code is VARCHAR(20) -- without this, a longer manual code
    // passes every check here and then fails at INSERT with a raw,
    // unhandled "Data too long for column" error.
    if (code.length > 20) return { conflict: "ID must be 20 characters or fewer" };
    const { rows } = await db.query("SELECT id FROM user_credentials WHERE member_code = ?", [code]);
    if (rows.length) return { conflict: `ID "${code}" is already in use` };
    return { code };
  }
  return { code: await generateNextId(db, prefix) };
}

/** Inserts a user_credentials + supervisors row pair for a Master Trainer or Trainer (ToT). */
async function insertSupervisorAccount(
  db,
  { fullName, memberCode, passwordHash, supervisorType, primarySupervisorId, groupId, email, phone }
) {
  const cred = await db.query(
    `INSERT INTO user_credentials (member_code, password_hash, role, must_change_password)
     VALUES (?, ?, 'supervisor', TRUE)`,
    [memberCode, passwordHash]
  );
  const id = cred.insertId;
  await db.query(
    `INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id, email, phone)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, fullName.trim(), supervisorType, primarySupervisorId ?? null, groupId ?? null, email || null, phone || null]
  );
  await db.query("INSERT INTO settings (user_id) VALUES (?)", [id]);
  await db.query("INSERT INTO privacy_preferences (user_id) VALUES (?)", [id]);
  return { id, fullName: fullName.trim(), memberCode };
}

/** All trainee ids currently in a group. */
async function getTraineeIdsInGroup(db, groupId) {
  if (!groupId) return [];
  const { rows } = await db.query("SELECT id FROM students WHERE group_id = ?", [groupId]);
  return rows.map((r) => r.id);
}

/** All Trainer (ToT) ids currently in a group (excludes the Master Trainer). */
async function getTrainerIdsInGroup(db, groupId) {
  if (!groupId) return [];
  const { rows } = await db.query(
    "SELECT id FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training'",
    [groupId]
  );
  return rows.map((r) => r.id);
}

/** Links a trainer to a set of trainees' caseloads (idempotent -- safe to call for trainees already linked). */
async function linkTraineesToTrainer(db, trainerId, traineeIds, assignedByUserId) {
  for (const traineeId of traineeIds) {
    await db.query(
      `INSERT INTO supervisor_students (supervisor_id, student_id, assigned_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE assigned_at = assigned_at`,
      [trainerId, traineeId, assignedByUserId]
    );
  }
}

/** Links a trainee to a set of supervisors' caseloads (idempotent -- the trainee-side mirror of linkTraineesToTrainer). */
async function linkTraineeToSupervisors(db, traineeId, supervisorIds, assignedByUserId) {
  for (const supervisorId of supervisorIds) {
    await db.query(
      `INSERT INTO supervisor_students (supervisor_id, student_id, assigned_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE assigned_at = assigned_at`,
      [supervisorId, traineeId, assignedByUserId]
    );
  }
}

/** Removes a trainer's caseload links to a set of trainees (used when a trainer leaves a group). */
async function unlinkTraineesFromTrainer(db, trainerId, traineeIds) {
  if (!traineeIds.length) return;
  await db.query(
    `DELETE FROM supervisor_students WHERE supervisor_id = ? AND student_id IN (${traineeIds
      .map(() => "?")
      .join(",")})`,
    [trainerId, ...traineeIds]
  );
}

/** The group's current Master Trainer, if any -- status-agnostic on purpose: a suspended Master Trainer still occupies the group's one-Master-Trainer slot until explicitly unassigned. */
// Named (and relied on everywhere as) "active" -- but until now this never
// actually checked user_credentials.status, only supervisor_type/group_id.
// A suspended Master Trainer's group was silently treated as having a
// real, active one: a new ToT could be linked to them (Create Member), a
// Trainee auto-assigned to them (Create Trainee), and a group reassignment
// would pass the "needs an active Master Trainer" check against a Master
// Trainer nobody can actually log in as. Confirmed reproducible directly
// against the dev DB (an already-suspended seeded account was returned as
// "active") before this fix.
async function getActiveMasterTrainer(db, groupId) {
  const { rows } = await db.query(
    `SELECT sup.id, sup.full_name FROM supervisors sup
     JOIN user_credentials uc ON uc.id = sup.id
     WHERE sup.group_id = ? AND sup.supervisor_type = 'primary' AND uc.status = 'active'
     ORDER BY sup.id
     LIMIT 1`,
    [groupId]
  );
  return rows[0] || null;
}

/**
 * Every active Master Trainer of a Group. A Group may have several, as
 * equals (co-Master Trainers): each one is linked to every trainee of the
 * Group, exactly like its ToTs.
 */
async function getActiveMasterTrainerIds(db, groupId) {
  if (!groupId) return [];
  const { rows } = await db.query(
    `SELECT sup.id FROM supervisors sup
     JOIN user_credentials uc ON uc.id = sup.id
     WHERE sup.group_id = ? AND sup.supervisor_type = 'primary' AND uc.status = 'active'
     ORDER BY sup.id`,
    [groupId]
  );
  return rows.map((r) => Number(r.id));
}

// ---- Accounts (Trainees + Master Trainers/Trainers) ---------------------

// POST /api/admin/users
// Creates a Trainee or Supervisor (Master Trainer/Trainer) account. Admin
// accounts are never created through this route -- there is exactly one,
// seeded directly in the database, per the "one static Admin account"
// requirement.
router.post(
  "/users",
  asyncRoute(async (req, res, db) => {
    const {
      full_name,
      email,
      role,
      cohort,
      currentYear,
      tempPassword,
      memberCode: manualCode,
    } = req.body || {};

    if (!full_name || !String(full_name).trim()) {
      return res.status(400).json({ error: "Full name is required" });
    }

    const allowedRoles = ["trainee", "supervisor"];
    if (role === "admin" || role === "designer") {
      return res.status(400).json({
        error: "Admin and Designer accounts can't be created here.",
      });
    }
    const finalRole = allowedRoles.includes(role) ? role : "trainee";

    // Checked across every role table, not just the new account's own:
    // one address on two accounts made Forgot Password ambiguous.
    if (email) {
      if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address" });
      if (await findEmailOwner(db, email)) return res.status(409).json({ error: EMAIL_IN_USE });
    }

    let memberCode;
    if (manualCode && String(manualCode).trim()) {
      memberCode = String(manualCode).trim().toUpperCase();
      // member_code is VARCHAR(20) -- without this check, a longer manual
      // code passes every application-level check and then fails at
      // INSERT with a raw, unhandled "Data too long for column" error.
      if (memberCode.length > 20) {
        return res.status(400).json({ error: "ID must be 20 characters or fewer" });
      }
      const taken = await db.query("SELECT id FROM user_credentials WHERE member_code = ?", [memberCode]);
      if (taken.rows.length) return res.status(409).json({ error: `ID "${memberCode}" is already in use` });
    } else {
      const prefix = finalRole === "trainee" ? "TTR" : "SUP";
      memberCode = await generateNextId(db, prefix);
    }

    const plainTempPassword =
      tempPassword && String(tempPassword).length >= 8 ? tempPassword : generateTempPassword();
    const passwordHash = await hashPassword(plainTempPassword);

    // The SELECT above only catches a duplicate manual code sequentially --
    // two genuinely concurrent requests reusing the same one could both
    // pass it before either INSERTs (only the auto-generated path,
    // idGenerator.js, is race-safe via row locking). member_code's own
    // UNIQUE constraint still prevents real duplicate data either way;
    // this only turns the loser's failure into a clean 409 instead of a
    // raw, unhandled crash.
    let credInsert;
    try {
      credInsert = await db.query(
        `INSERT INTO user_credentials (member_code, password_hash, role, must_change_password)
         VALUES (?, ?, ?, TRUE)`,
        [memberCode, passwordHash, finalRole]
      );
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({ error: `ID "${memberCode}" is already in use` });
      }
      throw err;
    }
    const newId = credInsert.insertId;

    if (finalRole === "trainee") {
      const cohortId = await resolveCohortId(db, cohort);
      await db.query(
        `INSERT INTO students (id, full_name, email, cohort_id, current_year)
         VALUES (?, ?, ?, ?, ?)`,
        [newId, full_name.trim(), email || null, cohortId, currentYear || null]
      );
    } else {
      await db.query(`INSERT INTO supervisors (id, full_name, email) VALUES (?, ?, ?)`, [
        newId,
        full_name.trim(),
        email || null,
      ]);
    }

    // Every account gets baseline settings/privacy rows so those pages
    // never have to special-case "row doesn't exist yet."
    await db.query("INSERT INTO settings (user_id) VALUES (?)", [newId]);
    await db.query("INSERT INTO privacy_preferences (user_id) VALUES (?)", [newId]);
    if (finalRole === "trainee") {
      await db.query("INSERT INTO payments (student_id, total_fee_cents) VALUES (?, 0)", [newId]);
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'account_created', 'user_credentials', ?)",
      [req.user.id, newId]
    );

    const { rows } = await db.query(`${USER_SELECT} WHERE uc.id = ?`, [newId]);

    // The temp password is only ever returned here, once, at creation
    // time. It is not retrievable later -- use POST /users/:id/reset-password.
    res.status(201).json({
      user: toPublicUser(rows[0]),
      memberCode,
      tempPassword: plainTempPassword,
    });
  })
);

// GET /api/admin/users?search=&role=&status=&page=&pageSize=
// roles=trainee,supervisor -- alternative to `role` for callers (e.g. the
// CVs screen) that need more than one role at once; ignored when `role` is
// also given. supervisorType=primary|in_training narrows to Master
// Trainers vs ToTs specifically (only meaningful alongside role=supervisor
// or roles containing it). groupId narrows to one trainer_groups row,
// matching whichever of supervisors.group_id/students.group_id applies.
router.get(
  "/users",
  asyncRoute(async (req, res, db) => {
    const { search = "", role, roles, status, supervisorType, groupId, page = 1, pageSize = 25 } = req.query;

    const clauses = ["uc.role != 'admin'"]; // this list is Trainees + Supervisors only
    // One row per PERSON: a Master Trainer's extra Group accounts
    // (migration 044) are listed on their main account (otherGroups), not
    // as separate people.
    clauses.push("uc.id NOT IN (SELECT account_id FROM master_trainer_group_accounts)");
    const params = [];

    if (search) {
      params.push(`%${search}%`, `%${search}%`);
      clauses.push(`(COALESCE(sup.full_name, st.full_name) LIKE ? OR uc.member_code LIKE ?)`);
    }
    if (role && ["trainee", "supervisor"].includes(role)) {
      params.push(role);
      clauses.push(`uc.role = ?`);
    } else if (roles) {
      const roleList = String(roles)
        .split(",")
        .map((r) => r.trim())
        .filter((r) => ["trainee", "supervisor"].includes(r));
      if (roleList.length) {
        clauses.push(`uc.role IN (${roleList.map(() => "?").join(",")})`);
        params.push(...roleList);
      }
    }
    if (supervisorType && ["primary", "in_training"].includes(supervisorType)) {
      params.push(supervisorType);
      clauses.push(`sup.supervisor_type = ?`);
    }
    if (status && ["active", "suspended"].includes(status)) {
      params.push(status);
      clauses.push(`uc.status = ?`);
    }
    if (groupId && Number.isInteger(Number(groupId))) {
      params.push(Number(groupId), Number(groupId));
      clauses.push(
        `(COALESCE(sup.group_id, st.group_id) = ?
          OR uc.id IN (SELECT l.owner_id FROM master_trainer_group_accounts l JOIN supervisors gs ON gs.id = l.account_id WHERE gs.group_id = ?))`
      );
    }

    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.min(Number(pageSize) || 25, 100);
    const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

    const { rows } = await db.query(
      `${USER_SELECT} ${where} ORDER BY uc.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const { rows: countRows } = await db.query(
      `SELECT COUNT(*) AS total FROM user_credentials uc
       LEFT JOIN supervisors sup ON sup.id = uc.id
       LEFT JOIN students st ON st.id = uc.id
       ${where}`,
      params
    );

    res.json({
      users: rows.map(toPublicUser),
      total: Number(countRows[0].total),
      page: Number(page),
      pageSize: limit,
    });
  })
);

// GET /api/admin/users/:id
router.get(
  "/users/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });

    const { rows } = await db.query(`${USER_SELECT} WHERE uc.id = ?`, [id]);
    if (!rows.length) return res.status(404).json({ error: "Account not found" });
    res.json(toProfileResponse(rows[0]));
  })
);

// PUT /api/admin/users/:id — admin-managed fields (cohort, year, status, supervisor assignments)
router.put(
  "/users/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });

    const { rows: existingRows } = await db.query(
      "SELECT id, role, status FROM user_credentials WHERE id = ?",
      [id]
    );
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: "Account not found" });

    const {
      cohort,
      currentYear,
      status,
      groupId,
      fullName,
      email,
      phone,
      // CV-content fields -- bio/specialization only make sense for a
      // supervisor row, highestDegree/institution/certifications only for
      // a student row (see the role check below, same pattern as
      // currentYear/cohort just above).
      bio,
      specialization,
      highestDegree,
      institution,
      certifications,
      trainingStartDate,
      trainingDurationYears,
    } = req.body || {};
    const allowedStatus = ["active", "suspended"];

    if (status !== undefined && !allowedStatus.includes(status)) {
      return res.status(400).json({ error: "Status must be 'active' or 'suspended'" });
    }
    if (trainingStartDate && !isRealDate(trainingStartDate)) {
      return res.status(400).json({ error: "Training start date must be a valid date (YYYY-MM-DD)" });
    }
    if (trainingDurationYears !== undefined && trainingDurationYears !== null && trainingDurationYears !== "" && !isValidDurationYears(trainingDurationYears)) {
      return res.status(400).json({ error: "Training duration must be a whole number of years between 1 and 10" });
    }
    // Status and profile belong to the PERSON: for a Master Trainer with
    // extra Group accounts (migration 044) they are set on the main account
    // and mirrored to every Group account.
    const personId = existing.role === "supervisor" ? await ownerOf(db, id) : id;
    // Same cross-role rule as account creation (the person's own row excepted).
    if (email) {
      if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address" });
      if (await findEmailOwner(db, email, [personId])) return res.status(409).json({ error: EMAIL_IN_USE });
    }
    if (status !== undefined) {
      await db.query("UPDATE user_credentials SET status = ?, updated_at = NOW() WHERE id = ?", [status, personId]);
      if (existing.role === "supervisor") await syncLinkedStatus(db, personId, status);
    }

    // A Trainee's Group can be edited here (Master Trainers/Trainers keep
    // using PATCH /trainers/:id/group instead, which already has the
    // "target group needs an active Master Trainer" business rule this
    // route has no reason to duplicate). `groupId: null` unassigns.
    let effectiveGroupId;
    let groupActuallyChanged = false;
    if (existing.role === "trainee" && groupId !== undefined) {
      const { rows: priorRows } = await db.query("SELECT group_id FROM students WHERE id = ?", [id]);
      const previousGroupId = priorRows[0] ? priorRows[0].group_id : null;
      const newGroupId = groupId ? Number(groupId) : null;
      if (newGroupId) {
        const { rows: groupRows } = await db.query("SELECT id FROM trainer_groups WHERE id = ?", [newGroupId]);
        if (!groupRows.length) return res.status(404).json({ error: "Group not found" });
      }
      await db.query("UPDATE students SET group_id = ?, updated_at = NOW() WHERE id = ?", [newGroupId, id]);
      effectiveGroupId = newGroupId;
      groupActuallyChanged = newGroupId !== previousGroupId;
    } else if (existing.role === "trainee") {
      const { rows: currentRows } = await db.query("SELECT group_id FROM students WHERE id = ?", [id]);
      effectiveGroupId = currentRows[0] ? currentRows[0].group_id : null;
    }

    const profileTable = existing.role === "trainee" ? "students" : "supervisors";
    const profileUpdates = [];
    const profileParams = [];
    if (fullName !== undefined) {
      profileParams.push(fullName);
      profileUpdates.push(`full_name = ?`);
    }
    if (email !== undefined) {
      profileParams.push(normalizeEmail(email));
      profileUpdates.push(`email = ?`);
    }
    if (phone !== undefined) {
      profileParams.push(phone || null);
      profileUpdates.push(`phone = ?`);
    }
    if (existing.role === "trainee" && currentYear !== undefined) {
      profileParams.push(currentYear || null);
      profileUpdates.push(`current_year = ?`);
    }
    if (existing.role === "trainee" && cohort !== undefined) {
      const cohortId = await resolveCohortId(db, cohort);
      profileParams.push(cohortId);
      profileUpdates.push(`cohort_id = ?`);
    }
    if (existing.role === "trainee" && highestDegree !== undefined) {
      profileParams.push(highestDegree || null);
      profileUpdates.push(`highest_degree = ?`);
    }
    if (existing.role === "trainee" && institution !== undefined) {
      profileParams.push(institution || null);
      profileUpdates.push(`institution = ?`);
    }
    if (existing.role === "trainee" && certifications !== undefined) {
      profileParams.push(certifications || null);
      profileUpdates.push(`certifications = ?`);
    }
    if (existing.role === "supervisor" && bio !== undefined) {
      profileParams.push(bio || null);
      profileUpdates.push(`bio = ?`);
    }
    if (existing.role === "supervisor" && specialization !== undefined) {
      profileParams.push(specialization || null);
      profileUpdates.push(`specialization = ?`);
    }
    // Training Start Date -- the one field a person's Training End Date/
    // Year/Status are all derived from (see trainingTimeline.js). Applies
    // to both Trainee and Supervisor (Master Trainer + ToT) rows, unlike
    // the trainee-only/supervisor-only fields above.
    if ((existing.role === "trainee" || existing.role === "supervisor") && trainingStartDate !== undefined) {
      profileParams.push(trainingStartDate || null);
      profileUpdates.push(`training_start_date = ?`);
    }
    // Duration -- the other input of End Date/Status (null = 4-year default).
    if ((existing.role === "trainee" || existing.role === "supervisor") && trainingDurationYears !== undefined) {
      profileParams.push(trainingDurationYears === null || trainingDurationYears === "" ? null : Number(trainingDurationYears));
      profileUpdates.push(`training_duration_years = ?`);
    }
    if (profileUpdates.length) {
      profileParams.push(personId);
      await db.query(
        `UPDATE ${profileTable} SET ${profileUpdates.join(", ")}, updated_at = NOW() WHERE id = ?`,
        profileParams
      );
      if (profileTable === "supervisors") await syncLinkedProfiles(db, personId);
    }

    if (existing.role === "trainee" && groupActuallyChanged) {
      // The Group is the sole source of truth for who supervises a Trainee
      // -- moving them to a new Group re-links them to that Group's whole
      // current team (Master Trainer + every Trainer/ToT) and drops any
      // link to a supervisor outside it. There is no per-trainee selection.
      if (effectiveGroupId) {
        await db.query(
          `DELETE ss FROM supervisor_students ss
           JOIN supervisors sup ON sup.id = ss.supervisor_id
           WHERE ss.student_id = ? AND (sup.group_id IS NULL OR sup.group_id != ?)`,
          [id, effectiveGroupId]
        );
        const masterIds = await getActiveMasterTrainerIds(db, effectiveGroupId);
        const totIds = await getTrainerIdsInGroup(db, effectiveGroupId);
        await linkTraineeToSupervisors(db, id, [...masterIds, ...totIds], req.user.id);
      } else {
        // Unassigned from every Group -- no team to link to.
        await db.query("DELETE FROM supervisor_students WHERE student_id = ?", [id]);
      }
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'account_updated', 'user_credentials', ?)",
      [req.user.id, id]
    );

    const { rows } = await db.query(`${USER_SELECT} WHERE uc.id = ?`, [id]);
    res.json(toProfileResponse(rows[0]));
  })
);

// PATCH /api/admin/users/:id/status  { status }
router.patch(
  "/users/:id/status",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });

    const { status } = req.body || {};
    if (!["active", "suspended"].includes(status)) {
      return res.status(400).json({ error: "Status must be 'active' or 'suspended'" });
    }

    // A Master Trainer's status is the person's: set on their main account
    // and every extra Group account alike (migration 044).
    const personId = await ownerOf(db, id);
    const { affectedRows } = await db.query(
      "UPDATE user_credentials SET status = ?, updated_at = NOW() WHERE id = ?",
      [status, personId]
    );
    if (!affectedRows) return res.status(404).json({ error: "Account not found" });
    await syncLinkedStatus(db, personId, status);

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, ?, 'user_credentials', ?)",
      [req.user.id, status === "suspended" ? "account_suspended" : "account_activated", id]
    );

    res.json({ success: true, status });
  })
);

// Every granular permission this app currently knows about -- all Library-
// scoped today (see migration 025), but the admin_permissions table itself
// is deliberately not Library-specific, so this list is the one place a
// future non-Library permission would also get added.
const KNOWN_PERMISSION_CODES = ["library.view", "library.add", "library.edit", "library.delete", "library.approve_downloads"];

// GET /api/admin/admins -- the one place admin accounts themselves are
// listed. GET /users above deliberately excludes role='admin' (it's the
// Trainee/Supervisor roster), and there was no other admin-accounts list
// anywhere in this app before migration 025's granular permissions needed
// one to manage.
router.get(
  "/admins",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT uc.id, uc.member_code, uc.status, a.full_name, a.email
       FROM user_credentials uc JOIN admin_users a ON a.id = uc.id
       WHERE uc.role = 'admin'
       ORDER BY a.full_name`
    );
    res.json({ admins: rows.map((r) => ({ id: r.id, fullName: r.full_name, email: r.email, memberCode: r.member_code, status: r.status })) });
  })
);

// GET /api/admin/users/:id/permissions -- this admin's own granted Library
// permissions (meaningless for a non-admin account -- 400s rather than
// silently returning an empty/misleading list).
router.get(
  "/users/:id/permissions",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });

    const { rows: userRows } = await db.query("SELECT role FROM user_credentials WHERE id = ?", [id]);
    if (!userRows.length) return res.status(404).json({ error: "Account not found" });
    if (userRows[0].role !== "admin") {
      return res.status(400).json({ error: "Granular permissions only apply to Admin accounts" });
    }

    const { rows } = await db.query("SELECT permission_code FROM admin_permissions WHERE admin_id = ?", [id]);
    const granted = new Set(rows.map((r) => r.permission_code));
    res.json({ permissions: KNOWN_PERMISSION_CODES.map((code) => ({ code, granted: granted.has(code) })) });
  })
);

// PUT /api/admin/users/:id/permissions  { permissions: ['library.view', ...] }
// Replaces this admin's ENTIRE granted set with exactly the codes listed --
// omitting a code revokes it, same "set" semantics as the existing
// notification-preferences PUT elsewhere in this app. Deliberately refuses
// to let an admin change their own permissions (self-grant or accidental
// self-lockout) -- every admin account today is equally trusted at the
// role level (see middleware/auth.js's flat requireAdmin), so managing
// ANOTHER admin's permissions is unrestricted, but touching your own
// through this endpoint never is.
router.put(
  "/users/:id/permissions",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });
    if (id === Number(req.user.id)) {
      return res.status(400).json({ error: "You can't change your own Library permissions" });
    }

    const { rows: userRows } = await db.query("SELECT role FROM user_credentials WHERE id = ?", [id]);
    if (!userRows.length) return res.status(404).json({ error: "Account not found" });
    if (userRows[0].role !== "admin") {
      return res.status(400).json({ error: "Granular permissions only apply to Admin accounts" });
    }

    const requested = Array.isArray((req.body || {}).permissions) ? req.body.permissions : [];
    const invalid = requested.filter((c) => !KNOWN_PERMISSION_CODES.includes(c));
    if (invalid.length) return res.status(400).json({ error: `Unknown permission code(s): ${invalid.join(", ")}` });

    await db.query("DELETE FROM admin_permissions WHERE admin_id = ?", [id]);
    for (const code of requested) {
      await db.query(
        "INSERT INTO admin_permissions (admin_id, permission_code, granted_by) VALUES (?, ?, ?)",
        [id, code, req.user.id]
      );
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'admin_permissions_updated', 'admin_permissions', ?, ?)",
      [req.user.id, id, JSON.stringify(requested)]
    );

    res.json({ permissions: KNOWN_PERMISSION_CODES.map((code) => ({ code, granted: requested.includes(code) })) });
  })
);

// POST /api/admin/users/:id/reset-password
router.post(
  "/users/:id/reset-password",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });

    // For a Master Trainer's extra Group account (migration 044): the
    // account they actually sign in with -- their main one.
    const signInId = await ownerOf(db, id);
    const { rows } = await db.query("SELECT member_code FROM user_credentials WHERE id = ?", [signInId]);
    if (!rows.length) return res.status(404).json({ error: "Account not found" });

    const tempPassword = generateTempPassword();
    const passwordHash = await hashPassword(tempPassword);

    await db.query(
      "UPDATE user_credentials SET password_hash = ?, must_change_password = TRUE, updated_at = NOW() WHERE id = ?",
      [passwordHash, signInId]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'password_reset_by_admin', 'user_credentials', ?)",
      [req.user.id, id]
    );

    res.json({ success: true, memberCode: rows[0].member_code, tempPassword });
  })
);

// DELETE /api/admin/users/:id
// Attempts a REAL delete (not a cosmetic status flip). The schema blocks
// this with a foreign key violation (MySQL error 1451,
// ER_ROW_IS_REFERENCED_2) if the account has any history that must be
// preserved permanently -- sessions, hours, payments recorded, etc. When
// that happens, this returns a clear 409 telling the admin to suspend
// instead. An account with zero history (e.g. created by mistake) deletes
// cleanly. This was reproduced and verified live while validating the
// MySQL schema.
router.delete(
  "/users/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid account id" });
    const force = req.query.force === "true";

    const { rows } = await db.query("SELECT id, role FROM user_credentials WHERE id = ?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Account not found" });
    const targetRole = rows[0].role;

    // Migration 044 -- a Master Trainer leading several Groups. Their main
    // account can't be deleted while they still lead another Group through
    // an extra Group account; Group accounts left without a Group are
    // deleted together with the person (below, same history rules).
    let leftoverGroupAccounts = [];
    if (targetRole === "supervisor") {
      const { rows: linkedRows } = await db.query(
        `SELECT l.account_id, s.group_id, g.name AS group_name
           FROM master_trainer_group_accounts l
           JOIN supervisors s ON s.id = l.account_id
           LEFT JOIN trainer_groups g ON g.id = s.group_id
          WHERE l.owner_id = ?`,
        [id]
      );
      const stillLeading = linkedRows.filter((r) => r.group_id != null);
      if (stillLeading.length) {
        return res.status(409).json({
          error: `This Master Trainer also leads ${stillLeading.map((r) => r.group_name).join(", ")}. Unassign them from ${stillLeading.length === 1 ? "that Group" : "those Groups"} first, or suspend the account instead.`,
        });
      }
      leftoverGroupAccounts = linkedRows.map((r) => r.account_id);
    }

    // Captured now, before any deletion -- cv_file/photo are plain
    // filenames on disk with no DB-level cascade of their own (unlike
    // every table checked below, which does cascade or get explicitly
    // blocked). Without this, a deleted account's CV and photo files sit
    // on disk forever with nothing left in the database that references
    // them -- confirmed directly: several such orphan files already exist
    // in uploads/cv from earlier deleted test accounts. Read for both
    // possible tables since targetRole is known but the row could be
    // either; the one that doesn't apply just returns no rows.
    const { rows: filesRows } = await db.query(
      `SELECT cv_file, photo FROM students WHERE id = ?
       UNION ALL SELECT cv_file, photo FROM supervisors WHERE id = ?`,
      [id, id]
    );
    const filesToRemove = filesRows[0] || {};

    // Payment transactions are a financial audit trail and are never
    // force-deletable, for anyone, regardless of role -- this is a hard
    // boundary, not a preference.
    const { rows: paymentRows } = await db.query(
      "SELECT 1 FROM payment_transactions WHERE added_by = ? LIMIT 1",
      [id]
    );
    if (paymentRows.length) {
      return res.status(409).json({
        error: "This account has recorded payment transactions and can never be permanently deleted -- this protects financial audit history. Suspend the account instead.",
      });
    }

    if (force && targetRole !== "trainee") {
      // A supervisor's (or admin's) authored records -- attendance they
      // logged, documents they uploaded, sessions they ran -- belong to
      // OTHER people's compliance history, not just this account. Force-
      // deleting them would silently destroy other trainees' real
      // training records, which is exactly the data-loss bug this
      // schema's RESTRICT constraints exist to prevent. Force delete is
      // therefore only offered for trainees, whose own history is
      // self-contained to their own account.
      return res.status(409).json({
        error: "Force delete isn't available for supervisor or admin accounts with recorded history -- their records belong to other trainees' training history too. Suspend the account instead.",
      });
    }

    if (targetRole === "trainee") {
      // Every trainee-owned table (sessions, attendance, hours, hour
      // adjustments, assignments, submissions, documents, evaluations,
      // payment_transactions, invoices) FKs to students(id) ON DELETE
      // CASCADE -- the DELETE below erases all of it unconditionally,
      // force flag or not, since MySQL applies CASCADE regardless of which
      // application-level query params were sent. Without this check, a
      // plain (non-force) delete of a trainee with real training or
      // financial history would silently destroy that history exactly as
      // completely as "force" does, defeating the entire point of having
      // a separate force flow. So: history existing on for this trainee
      // is what actually gates force, not just the target's role.
      const { rows: historyRows } = await db.query(
        `SELECT 1 FROM sessions WHERE student_id = ?
         UNION ALL SELECT 1 FROM attendance WHERE student_id = ?
         UNION ALL SELECT 1 FROM training_hours WHERE student_id = ?
         UNION ALL SELECT 1 FROM supervision_hours WHERE student_id = ?
         UNION ALL SELECT 1 FROM trainee_hour_adjustments WHERE student_id = ?
         UNION ALL SELECT 1 FROM assignments WHERE student_id = ?
         UNION ALL SELECT 1 FROM assignment_submissions WHERE student_id = ?
         UNION ALL SELECT 1 FROM documents WHERE student_id = ?
         UNION ALL SELECT 1 FROM evaluations WHERE student_id = ?
         UNION ALL SELECT 1 FROM payment_transactions WHERE student_id = ?
         UNION ALL SELECT 1 FROM invoices WHERE student_id = ?
         LIMIT 1`,
        [id, id, id, id, id, id, id, id, id, id, id]
      );
      if (historyRows.length && !force) {
        return res.status(409).json({
          error:
            "This trainee has recorded training and/or financial history (sessions, hours, assignments, documents, evaluations, or payments). Deleting will permanently erase all of it. Suspend the account instead, or confirm permanent delete if you specifically intend to erase this trainee's data.",
        });
      }

      // Trainees can send messages in two separate systems -- the
      // original 1:1 supervisor chat (messages.sender_id) and Group Chats
      // (chat_room_messages.sender_id) -- and neither has a cascade from
      // user_credentials, so both are real remaining blockers once force
      // is actually confirmed. Everything else cascades via student_id.
      if (force) {
        await db.query("DELETE FROM messages WHERE sender_id = ?", [id]);
        await db.query("DELETE FROM chat_room_messages WHERE sender_id = ?", [id]);
      }
    }

    // Anyone -- trainee, supervisor, or admin -- can have sent chat
    // messages, and sender_id has no cascade on either messages table for
    // any role. A chat message isn't training/compliance history like
    // sessions or materials are, so clearing an account's own sent
    // messages before deletion doesn't touch the protections above: a
    // supervisor/admin with real history (sessions, materials, meetings,
    // evaluations) still hits the FK below and gets blocked exactly as
    // before, since none of those tables are touched here.
    if (targetRole !== "trainee") {
      await db.query("DELETE FROM messages WHERE sender_id = ?", [id]);
      await db.query("DELETE FROM chat_room_messages WHERE sender_id = ?", [id]);
    }

    try {
      for (const accountId of leftoverGroupAccounts) {
        await db.query("DELETE FROM messages WHERE sender_id = ?", [accountId]);
        await db.query("DELETE FROM chat_room_messages WHERE sender_id = ?", [accountId]);
        await db.query("DELETE FROM user_credentials WHERE id = ?", [accountId]);
      }
      await db.query("DELETE FROM user_credentials WHERE id = ?", [id]);
    } catch (err) {
      if (err.code === "ER_ROW_IS_REFERENCED_2" || err.errno === 1451) {
        // Permanent delete (force) is only ever offered for trainees (see
        // the check above) -- telling a blocked supervisor/admin deletion
        // to "use permanent delete" would point at an option that route
        // explicitly refuses for their role, and calling their own records
        // "this trainee's data" is simply wrong.
        const message =
          targetRole === "trainee"
            ? force
              ? "This account still has protected history that can't be force-deleted. Suspend it instead."
              : "This account has recorded history (sessions, hours, payments, or messages) and can't be deleted. Suspend it instead, or use permanent delete if you specifically need to erase this trainee's data."
            : "This account has recorded history (sessions, meetings, materials, or other records tied to trainees) and can't be permanently deleted. Suspend it instead.";
        return res.status(409).json({ error: message });
      }
      throw err;
    }

    // The row is gone; nothing else references these filenames now. Best-
    // effort (a failed unlink here shouldn't turn a successful account
    // deletion into an error response) -- same pattern already used by
    // every other delete route that also removes an on-disk file (e.g.
    // library.js's DELETE /books/:id).
    // A Master Trainer's Group accounts share one photo/CV file with their
    // main account (migration 044) -- never remove a file still shown there.
    if (filesToRemove.cv_file && (await sharedFileStillUsed(db, filesToRemove.cv_file, id))) filesToRemove.cv_file = null;
    if (filesToRemove.photo && (await sharedFileStillUsed(db, filesToRemove.photo, id))) filesToRemove.photo = null;
    if (filesToRemove.cv_file) {
      fs.unlink(path.join(config.uploadsDir, "cv", filesToRemove.cv_file), (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete deleted account's CV file:", err);
      });
    }
    if (filesToRemove.photo) {
      fs.unlink(path.join(config.uploadsDir, "photos", filesToRemove.photo), (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete deleted account's photo file:", err);
      });
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, ?, 'user_credentials', ?, ?)",
      [
        req.user.id,
        force ? "account_permanently_deleted" : "account_deleted",
        id,
        JSON.stringify({ force, targetRole }),
      ]
    );

    res.json({ success: true, permanent: force });
  })
);

// NOTE: an earlier version had GET/PUT /admin/me here for the admin's own
// profile. Removed -- it duplicated routes/profile.js's generic GET/PUT
// /profile/me, which already works for any role (admin included) and is
// what the Admin/Supervisor/Trainee dashboards all already call. Two
// endpoints doing the same thing is a maintenance trap waiting to diverge.

// ---- Groups (Admin's only account-creation action) ----------------------
// A Group is 1 Master Trainer (supervisors.supervisor_type = 'primary') +
// 2 Trainers/ToT (supervisor_type = 'in_training', primary_supervisor_id
// pointing at the Master Trainer) + N Trainees, all created together and
// tied to one trainer_groups row. See database/reframe_mhs_schema.sql's
// design notes on `supervisors` and `trainer_groups` for the full
// hierarchy rationale, including why the table isn't named `groups`
// (reserved word in MySQL 8).

// Two things here used to be Postgres/MySQL-only and broke on MariaDB
// (what production actually runs), even though the schema notes above
// already flagged the `groups` reserved-word issue as MariaDB-specific:
//
// 1. must_change_password was wrapped as
//    `IF(cred.must_change_password, CAST('true' AS JSON), CAST('false' AS JSON))`
//    to get a real JSON true/false instead of a bare 0/1 inside the nested
//    blob (db.js's typeCast hook only sees top-level column values, not
//    values already serialized inside a JSON_OBJECT()). MariaDB has no
//    CAST(... AS JSON) target type at all -- "You have an error in your
//    SQL syntax" at exactly this point. Dropped; the raw 0/1 comes through
//    instead, and toBool() below normalizes it in JS.
// 2. The member list was built as `(SELECT JSON_ARRAYAGG(obj) FROM
//    (SELECT ... WHERE member.group_id = g.id ORDER BY ...) t)` -- a
//    derived table so the list could be alphabetized (JSON_ARRAYAGG has no
//    inline ORDER BY). MariaDB's optimizer loses the outer `g.id`
//    correlation once that inner SELECT gets materialized as a derived
//    table, and fails at runtime with "Unknown column 'g.id' in 'WHERE'"
//    -- identical to the `uc.id` failure fixed above for USER_SELECT, same
//    root cause. Flattened to a single-level correlated subquery; sorting
//    moved to sortByFullName() in JS instead.
function memberListSql(fromTable, extraFields) {
  return `
    COALESCE((
      SELECT JSON_ARRAYAGG(JSON_OBJECT(
        'id', member.id, 'full_name', member.full_name, 'member_code', ${memberCodeSql("cred")},
        'status', cred.status, 'must_change_password', cred.must_change_password
        ${extraFields ? `, ${extraFields}` : ""}
      ))
      FROM ${fromTable} member JOIN user_credentials cred ON cred.id = member.id
      WHERE member.group_id = g.id ${fromTable === "supervisors" ? "AND member.supervisor_type = ?" : ""}
    ), JSON_ARRAY())
  `;
}

function normalizeMember(m) {
  if (!m) return m;
  return { ...m, must_change_password: toBool(m.must_change_password) };
}

// GET /api/admin/groups
router.get(
  "/groups",
  asyncRoute(async (req, res, db) => {
    const supervisorExtraFields =
      "'email', member.email, 'phone', member.phone, 'specialization', member.specialization, 'bio', member.bio";

    // Each trainee's own current ToT assignment(s) -- an array, since a
    // trainee can be linked to more than one Trainer (ToT) at once (Create
    // Group, Create Member, Add Trainee, and Edit Member all support
    // selecting several).
    // cohort_name: shown in the Group's trainee list and used to prefill the
    // cohort field of Edit Group (a scalar subquery, MariaDB-safe).
    const traineeExtraFields = `'lifecycle_status', member.lifecycle_status,
      'cohort_name', (SELECT co.name FROM cohorts co WHERE co.id = member.cohort_id), 'tots', COALESCE((
      SELECT JSON_ARRAYAGG(JSON_OBJECT('id', tot.id, 'full_name', tot.full_name))
      FROM supervisor_students ss2
      JOIN supervisors tot ON tot.id = ss2.supervisor_id
      WHERE ss2.student_id = member.id AND tot.supervisor_type = 'in_training'
    ), JSON_ARRAY())`;

    const { rows } = await db.query(
      `
      SELECT
        g.id, g.name, g.created_at,
        (
          SELECT JSON_OBJECT(
            'id', member.id, 'full_name', member.full_name, 'member_code', ${memberCodeSql("cred")},
            'status', cred.status, 'must_change_password', cred.must_change_password,
            'email', member.email, 'phone', member.phone,
            'specialization', member.specialization, 'bio', member.bio
          )
          FROM supervisors member JOIN user_credentials cred ON cred.id = member.id
          WHERE member.group_id = g.id AND member.supervisor_type = 'primary'
          ORDER BY member.id
          LIMIT 1
        ) AS master_trainer,
        (
          SELECT JSON_ARRAYAGG(JSON_OBJECT(
            'id', member.id, 'full_name', member.full_name, 'member_code', ${memberCodeSql("cred")},
            'status', cred.status, 'must_change_password', cred.must_change_password,
            'email', member.email, 'phone', member.phone,
            'specialization', member.specialization, 'bio', member.bio
          ))
          FROM supervisors member JOIN user_credentials cred ON cred.id = member.id
          WHERE member.group_id = g.id AND member.supervisor_type = 'primary'
        ) AS master_trainers,
        ${memberListSql("supervisors", supervisorExtraFields)} AS trainers,
        ${memberListSql("students", traineeExtraFields)} AS trainees
      FROM trainer_groups g
      ORDER BY g.created_at DESC
      `,
      ["in_training"]
    );

    res.json({
      groups: rows.map((g) => ({
        id: g.id,
        name: g.name,
        createdAt: g.created_at,
        masterTrainer: normalizeMember(parseJsonValue(g.master_trainer, null)),
        // Every Master Trainer of the Group (several may lead it together),
        // oldest account first -- the same one masterTrainer holds.
        masterTrainers: parseJsonArray(g.master_trainers).map(normalizeMember).sort((a, b) => Number(a.id) - Number(b.id)),
        trainers: sortByFullName(parseJsonArray(g.trainers).map(normalizeMember)),
        trainees: sortByFullName(parseJsonArray(g.trainees).map(normalizeMember)),
      })),
    });
  })
);

// POST /api/admin/groups
// { name, masterTrainer: {fullName, memberCode?} | {existingId}, trainers: [{fullName, memberCode?} x2],
//   trainees: [{fullName, memberCode?}, ...], trainerPassword?, traineePassword?, traineeCohort? }
router.post(
  "/groups",
  asyncRoute(async (req, res, db) => {
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const masterTrainerIn = body.masterTrainer || {};
    const trainersIn = Array.isArray(body.trainers) ? body.trainers : [];
    const traineesIn = Array.isArray(body.trainees) ? body.trainees : [];

    if (!name) return res.status(400).json({ error: "Group name is required" });
    // The Master Trainer is either created with the Group, or an EXISTING
    // Master Trainer (masterTrainer.existingId) who then leads this Group as
    // well as any they already lead -- the same rule as POST
    // /groups/:id/master-trainer (migration 044): one person, one sign-in,
    // a linked Group account per extra Group.
    const hasExisting = masterTrainerIn.existingId != null && masterTrainerIn.existingId !== "";
    let existingMt = null;
    if (hasExisting) {
      const requestedId = Number(masterTrainerIn.existingId);
      if (!Number.isInteger(requestedId) || requestedId <= 0) return res.status(400).json({ error: "Choose a Master Trainer" });
      const ownerId = await ownerOf(db, requestedId);
      const { rows: mtRows } = await db.query(
        `SELECT s.id, s.full_name, s.supervisor_type, s.group_id, uc.status, uc.member_code
           FROM supervisors s JOIN user_credentials uc ON uc.id = s.id WHERE s.id = ?`,
        [ownerId]
      );
      existingMt = mtRows[0];
      if (!existingMt || existingMt.supervisor_type !== "primary") return res.status(400).json({ error: "That account is not a Master Trainer" });
      if (existingMt.status !== "active") return res.status(409).json({ error: `${existingMt.full_name}'s account is suspended. Activate it first.` });
    } else if (!masterTrainerIn.fullName || !String(masterTrainerIn.fullName).trim()) {
      return res.status(400).json({ error: "Master Trainer full name is required" });
    }
    // Any number of Trainers (ToT) is allowed, including zero -- a group
    // can be created with just a Master Trainer and Trainees, and more
    // Trainers can always be added later via Create Trainer / a group's
    // own "Add Trainer" action. Whichever rows ARE submitted still need a
    // real name, same as before.
    if (trainersIn.some((t) => !t || !t.fullName || !String(t.fullName).trim())) {
      return res.status(400).json({ error: "Every Trainer (ToT) needs a full name" });
    }
    // Zero Trainees is valid -- a Group can be stood up with just a Master
    // Trainer (and optionally Trainers/ToT) and Trainees added later.
    // Whichever trainee rows ARE submitted still need a real name. There is
    // no per-trainee Trainer (ToT) selection -- every Trainee in a Group is
    // automatically linked to that Group's whole team below.
    if (traineesIn.some((t) => !t || !t.fullName || !String(t.fullName).trim())) {
      return res.status(400).json({ error: "Every trainee needs a full name" });
    }

    const { rows: nameRows } = await db.query("SELECT id FROM trainer_groups WHERE name = ?", [name]);
    if (nameRows.length) return res.status(409).json({ error: `A group named "${name}" already exists` });

    // Resolve every member code up front (before creating anyone) so a
    // conflict on, say, the second trainee doesn't leave the master
    // trainer/trainers already created -- asyncRoute rolls back the whole
    // transaction on any thrown error, but an early `return` here commits
    // whatever ran so far, so nothing gets inserted until all codes check out.
    const masterCode = existingMt ? null : await resolveMemberCode(db, masterTrainerIn.memberCode, "SUP");
    if (masterCode && masterCode.conflict) {
      return res.status(409).json({
        error: `${masterCode.conflict}. To make an existing Master Trainer lead this group too, choose "Existing Master Trainer".`,
      });
    }

    const trainerCodes = [];
    for (const t of trainersIn) {
      const resolved = await resolveMemberCode(db, t.memberCode, "SUP");
      if (resolved.conflict) return res.status(409).json({ error: resolved.conflict });
      trainerCodes.push(resolved.code);
    }

    const traineeCodes = [];
    for (const t of traineesIn) {
      const resolved = await resolveMemberCode(db, t.memberCode, "TTR");
      if (resolved.conflict) return res.status(409).json({ error: resolved.conflict });
      traineeCodes.push(resolved.code);
    }

    const trainerPlainPassword =
      body.trainerPassword && String(body.trainerPassword).length >= 8
        ? String(body.trainerPassword)
        : generateTempPassword();
    const traineePlainPassword =
      body.traineePassword && String(body.traineePassword).length >= 8
        ? String(body.traineePassword)
        : generateTempPassword();
    const trainerHash = await hashPassword(trainerPlainPassword);
    const traineeHash = await hashPassword(traineePlainPassword);

    // The SELECT above only catches a duplicate name sequentially -- two
    // concurrent "create group" requests with the same name could both
    // pass it before either INSERTs. trainer_groups.name's own UNIQUE
    // constraint still prevents two groups actually ending up with the
    // same name; this only turns the loser's failure into a clean 409
    // instead of a raw, unhandled crash.
    let groupInsert;
    try {
      groupInsert = await db.query("INSERT INTO trainer_groups (name) VALUES (?)", [name]);
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({ error: `A group named "${name}" already exists` });
      }
      throw err;
    }
    const group = { id: groupInsert.insertId, name };
    // Optional cohort applied to every trainee created with the Group
    // (same free-text/auto-create rule as Create Member / Edit Member).
    // Without it, trainees created here had no way to get a cohort except
    // one-by-one edits afterward.
    const traineeCohortId = traineesIn.length ? await resolveCohortId(db, body.traineeCohort) : null;

    let masterTrainer;
    if (existingMt) {
      // Their main account if they lead no Group yet, otherwise a linked
      // Group account for this one (they keep every Group they lead).
      const ownerId = Number(existingMt.id);
      let accountId = ownerId;
      let created = false;
      if (existingMt.group_id != null) ({ accountId, created } = await groupAccountFor(db, { ownerId, groupId: group.id, adminId: req.user.id }));
      const failure = await setTrainerGroup(db, accountId, group.id, req.user.id);
      // validated above, so this can't happen -- but never commit half a Group
      if (failure) throw new Error(failure.error);
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'master_trainer_group_added', 'user_credentials', ?, ?)",
        [req.user.id, ownerId, JSON.stringify({ groupId: group.id, accountId, newGroupAccount: created })]
      );
      // They keep signing in with their own ID and password.
      masterTrainer = { id: accountId, fullName: existingMt.full_name, memberCode: existingMt.member_code, existing: true };
    } else {
      masterTrainer = await insertSupervisorAccount(db, {
        fullName: masterTrainerIn.fullName,
        memberCode: masterCode.code,
        passwordHash: trainerHash,
        supervisorType: "primary",
        primarySupervisorId: null,
        groupId: group.id,
      });
    }

    const trainers = [];
    for (let i = 0; i < trainersIn.length; i++) {
      trainers.push(
        await insertSupervisorAccount(db, {
          fullName: trainersIn[i].fullName,
          memberCode: trainerCodes[i],
          passwordHash: trainerHash,
          supervisorType: "in_training",
          primarySupervisorId: masterTrainer.id,
          groupId: group.id,
        })
      );
    }

    const trainees = [];
    for (let i = 0; i < traineesIn.length; i++) {
      const memberCode = traineeCodes[i];
      const cred = await db.query(
        `INSERT INTO user_credentials (member_code, password_hash, role, must_change_password)
         VALUES (?, ?, 'trainee', TRUE)`,
        [memberCode, traineeHash]
      );
      const id = cred.insertId;
      await db.query(`INSERT INTO students (id, full_name, group_id, cohort_id) VALUES (?, ?, ?, ?)`, [
        id,
        traineesIn[i].fullName.trim(),
        group.id,
        traineeCohortId,
      ]);
      await db.query("INSERT INTO settings (user_id) VALUES (?)", [id]);
      await db.query("INSERT INTO privacy_preferences (user_id) VALUES (?)", [id]);
      await db.query("INSERT INTO payments (student_id, total_fee_cents) VALUES (?, 0)", [id]);

      // Every Trainee in a newly-created group is automatically supervised
      // by that group's whole training team -- the Master Trainer and every
      // Trainer (ToT) created alongside them. The Group is the source of
      // truth for who supervises whom; there is no per-trainee selection.
      await linkTraineeToSupervisors(db, id, [masterTrainer.id, ...trainers.map((t) => t.id)], req.user.id);

      trainees.push({
        id,
        fullName: traineesIn[i].fullName.trim(),
        memberCode,
      });
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'group_created', 'trainer_groups', ?)",
      [req.user.id, group.id]
    );

    res.status(201).json({
      group: { id: group.id, name: group.name },
      masterTrainer,
      trainers,
      trainerPassword: trainerPlainPassword,
      trainees,
      traineePassword: traineePlainPassword,
    });
  })
);

// PATCH /api/admin/groups/:id  { name }
// Rename a group. `trainer_groups` has no other editable column -- id,
// name, created_at is the whole table -- so renaming is the entirety of
// "edit group info".
router.patch(
  "/groups/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid group id" });

    const name = String((req.body || {}).name || "").trim();
    if (!name) return res.status(400).json({ error: "Group name is required" });

    const { rows: existingRows } = await db.query("SELECT id FROM trainer_groups WHERE id = ?", [id]);
    if (!existingRows.length) return res.status(404).json({ error: "Group not found" });

    const { rows: nameRows } = await db.query(
      "SELECT id FROM trainer_groups WHERE name = ? AND id != ?",
      [name, id]
    );
    if (nameRows.length) return res.status(409).json({ error: `A group named "${name}" already exists` });

    // Same race as group creation -- the SELECT above only catches a
    // sequential conflict; the UNIQUE constraint on name still prevents
    // real duplicates, this just avoids a raw crash for the loser.
    try {
      await db.query("UPDATE trainer_groups SET name = ? WHERE id = ?", [name, id]);
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({ error: `A group named "${name}" already exists` });
      }
      throw err;
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'group_updated', 'trainer_groups', ?)",
      [req.user.id, id]
    );

    res.json({ id, name });
  })
);

// DELETE /api/admin/groups/:id -- only when fully emptied. Nothing about a
// Group's cascade behavior is safe to guess: trainer_groups.id is
// ON DELETE SET NULL from both supervisors.group_id and students.group_id,
// so deleting a Group with real members would silently detach them from
// their MT/Group instead of erroring -- exactly the kind of silent data
// loss the rest of this app goes out of its way to prevent. Retiring a
// Group is therefore only ever offered once every member has already been
// moved out or removed, never as a cascading action.
router.delete(
  "/groups/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid group id" });

    const { rows: existingRows } = await db.query("SELECT id, name FROM trainer_groups WHERE id = ?", [id]);
    if (!existingRows.length) return res.status(404).json({ error: "Group not found" });

    const { rows: memberRows } = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM supervisors WHERE group_id = ?) AS supervisor_count,
         (SELECT COUNT(*) FROM students WHERE group_id = ?) AS student_count`,
      [id, id]
    );
    const supervisorCount = Number(memberRows[0].supervisor_count);
    const studentCount = Number(memberRows[0].student_count);
    if (supervisorCount > 0 || studentCount > 0) {
      return res.status(409).json({
        error: `This Group still has ${supervisorCount} Trainer(s) and ${studentCount} Trainee(s). Reassign or remove every member before deleting the Group.`,
      });
    }

    await db.query("DELETE FROM trainer_groups WHERE id = ?", [id]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'group_deleted', 'trainer_groups', ?, ?)",
      [req.user.id, id, JSON.stringify(existingRows[0])]
    );

    res.json({ success: true });
  })
);

// PATCH /api/admin/groups/:id/cohort  { cohort, overwrite? }
// Sets the cohort for every trainee in a Group at once. By default only
// trainees with NO cohort yet are filled in -- an existing cohort is never
// replaced unless overwrite: true is sent explicitly. Same free-text/
// auto-create rule as Edit Member (resolveCohortId).
router.patch(
  "/groups/:id/cohort",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid group id" });
    const { rows: groupRows } = await db.query("SELECT id FROM trainer_groups WHERE id = ?", [id]);
    if (!groupRows.length) return res.status(404).json({ error: "Group not found" });

    const body = req.body || {};
    const name = String(body.cohort || "").trim();
    if (!name) return res.status(400).json({ error: "Cohort name is required" });
    if (name.length > 100) return res.status(400).json({ error: "Cohort name is too long" });
    const overwrite = body.overwrite === true;

    const cohortId = await resolveCohortId(db, name);
    const result = await db.query(
      `UPDATE students SET cohort_id = ? WHERE group_id = ?${overwrite ? "" : " AND cohort_id IS NULL"}`,
      [cohortId, id]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'group_cohort_set', 'trainer_groups', ?, ?)",
      [req.user.id, id, JSON.stringify({ cohort: name, overwrite, updated: result.affectedRows })]
    );
    res.json({ updated: result.affectedRows, cohort: name, overwrite });
  })
);

// ---- Guest Trainers (migration 038) ---------------------------------------
// A Group's Guest Trainers are either an EXTERNAL person (no Reframe login,
// a guest_trainers row) or an EXISTING trainer account from another Group
// (a supervisors row). Associating someone never changes their role, Group
// membership, caseload, or permissions -- it only makes them selectable as
// "Hours Provided By" on this Group's sessions. No account is ever created
// here (this app has no invitation flow, and pre-set passwords for
// external people are deliberately not issued).

async function loadGroupOr404(db, rawId, res) {
  const id = parseIdParam(rawId);
  if (!id) {
    res.status(400).json({ error: "Invalid group id" });
    return null;
  }
  const { rows } = await db.query("SELECT id, name FROM trainer_groups WHERE id = ?", [id]);
  if (!rows.length) {
    res.status(404).json({ error: "Group not found" });
    return null;
  }
  return rows[0];
}

// GET /api/admin/groups/:id/guest-trainers
router.get(
  "/groups/:id/guest-trainers",
  asyncRoute(async (req, res, db) => {
    const group = await loadGroupOr404(db, req.params.id, res);
    if (!group) return;
    const { rows: sessionOnlyRows } = await db.query(
      `SELECT gt.id, gt.full_name, gt.email, gt.phone, gt.organization, gt.specialization
         FROM guest_trainers gt
        WHERE gt.owner_group_id = ?
          AND NOT EXISTS (SELECT 1 FROM group_guest_trainers ggt WHERE ggt.group_id = ? AND ggt.guest_trainer_id = gt.id)
        ORDER BY gt.full_name`,
      [group.id, group.id]
    );
    res.json({
      guestTrainers: await listGroupGuests(db, group.id),
      sessionOnly: sessionOnlyRows.map((r) => ({
        guestTrainerId: r.id,
        fullName: r.full_name,
        email: r.email,
        phone: r.phone,
        organization: r.organization,
        specialization: r.specialization,
      })),
    });
  })
);

// GET /api/admin/groups/:id/guest-trainer-candidates -- existing Reframe
// trainer accounts (active, not in this Group, not already its guest).
// One row per person: a Master Trainer's linked Group accounts (migration
// 044) are the same person as their main account, so only the main account
// is listed, and they are left out entirely when any of their accounts
// already leads this Group or is already its guest.
router.get(
  "/groups/:id/guest-trainer-candidates",
  asyncRoute(async (req, res, db) => {
    const group = await loadGroupOr404(db, req.params.id, res);
    if (!group) return;
    const { rows } = await db.query(
      `SELECT sup.id, sup.full_name, sup.supervisor_type, uc.member_code, tg.name AS group_name
         FROM supervisors sup
         JOIN user_credentials uc ON uc.id = sup.id AND uc.status = 'active'
         LEFT JOIN trainer_groups tg ON tg.id = sup.group_id
        WHERE (sup.group_id IS NULL OR sup.group_id != ?)
          AND NOT EXISTS (SELECT 1 FROM master_trainer_group_accounts lk WHERE lk.account_id = sup.id)
          AND NOT EXISTS (
            SELECT 1 FROM master_trainer_group_accounts lk JOIN supervisors ls ON ls.id = lk.account_id
             WHERE lk.owner_id = sup.id AND ls.group_id = ?)
          AND NOT EXISTS (
            SELECT 1 FROM group_guest_trainers ggt
             WHERE ggt.group_id = ?
               AND (ggt.supervisor_id = sup.id
                    OR ggt.supervisor_id IN (SELECT lk.account_id FROM master_trainer_group_accounts lk WHERE lk.owner_id = sup.id)))
        ORDER BY sup.full_name`,
      [group.id, group.id, group.id]
    );
    res.json({
      candidates: rows.map((r) => ({
        supervisorId: r.id,
        fullName: r.full_name,
        memberCode: r.member_code,
        role: r.supervisor_type === "primary" ? "Master Trainer" : "ToT",
        groupName: r.group_name,
      })),
    });
  })
);

// POST /api/admin/groups/:id/guest-trainers
//   { supervisorId }                 -- an existing trainer account
//   { guestTrainerId }               -- promote a session-only external trainer of this Group
//   { fullName, email?, phone?, organization?, specialization? } -- an external trainer
router.post(
  "/groups/:id/guest-trainers",
  asyncRoute(async (req, res, db) => {
    const group = await loadGroupOr404(db, req.params.id, res);
    if (!group) return;
    const body = req.body || {};

    let added;
    let detail;
    if (body.supervisorId != null) {
      const supervisorId = parseIdParam(body.supervisorId);
      const { rows } = supervisorId
        ? await db.query(
            `SELECT sup.id, sup.full_name, sup.group_id, uc.status FROM supervisors sup JOIN user_credentials uc ON uc.id = sup.id WHERE sup.id = ?`,
            [supervisorId]
          )
        : { rows: [] };
      if (!rows.length) return res.status(404).json({ error: "Trainer account not found" });
      if (rows[0].status !== "active") return res.status(400).json({ error: "That trainer account is suspended" });
      // A Master Trainer with linked Group accounts (migration 044) is one
      // person: they are a member here if any of their accounts leads this
      // Group, and a guest here if any of their accounts already is one.
      const accounts = await accountsOf(db, supervisorId);
      const personIds = accounts.length ? accounts.map((a) => a.accountId) : [supervisorId];
      if (Number(rows[0].group_id) === group.id || accounts.some((a) => a.groupId === group.id)) {
        return res.status(409).json({ error: "This trainer is already a member of this Group" });
      }
      const { rows: already } = await db.query(
        `SELECT 1 FROM group_guest_trainers WHERE group_id = ? AND supervisor_id IN (${personIds.map(() => "?").join(",")}) LIMIT 1`,
        [group.id, ...personIds]
      );
      if (already.length) return res.status(409).json({ error: "This person is already a Guest Trainer for this Group" });
      added = await addGroupAssociation(db, { groupId: group.id, supervisorId, addedBy: req.user.id });
      detail = { supervisorId, fullName: rows[0].full_name };
    } else {
      let guest;
      if (body.guestTrainerId != null) {
        const guestTrainerId = parseIdParam(body.guestTrainerId);
        const { rows } = guestTrainerId
          ? await db.query("SELECT * FROM guest_trainers WHERE id = ? AND owner_group_id = ?", [guestTrainerId, group.id])
          : { rows: [] };
        if (!rows.length) return res.status(404).json({ error: "Guest Trainer not found" });
        guest = rows[0];
      } else {
        const found = await findOrCreateGroupGuest(db, { groupId: group.id, createdBy: req.user.id, input: body });
        if (found.error) return res.status(400).json({ error: found.error });
        guest = found.guest;
      }
      added = await addGroupAssociation(db, { groupId: group.id, guestTrainerId: guest.id, addedBy: req.user.id });
      detail = { guestTrainerId: guest.id, fullName: guest.full_name };
    }
    if (added.error) return res.status(added.status).json({ error: added.error });

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'guest_trainer_associated', 'group_guest_trainers', ?, ?)",
      [req.user.id, added.association.id, JSON.stringify({ groupId: group.id, ...detail })]
    );
    res.status(201).json({ associationId: added.association.id, ...detail });
  })
);

// DELETE /api/admin/groups/:id/guest-trainers/:associationId -- removes the
// association only; the person and their delivered-session history stay.
router.delete(
  "/groups/:id/guest-trainers/:associationId",
  asyncRoute(async (req, res, db) => {
    const group = await loadGroupOr404(db, req.params.id, res);
    if (!group) return;
    const associationId = parseIdParam(req.params.associationId);
    const { rows } = associationId
      ? await db.query("SELECT id, guest_trainer_id, supervisor_id FROM group_guest_trainers WHERE id = ? AND group_id = ?", [associationId, group.id])
      : { rows: [] };
    if (!rows.length) return res.status(404).json({ error: "Guest Trainer not found in this Group" });
    await db.query("DELETE FROM group_guest_trainers WHERE id = ?", [associationId]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'guest_trainer_removed', 'group_guest_trainers', ?, ?)",
      [req.user.id, associationId, JSON.stringify({ groupId: group.id, guestTrainerId: rows[0].guest_trainer_id, supervisorId: rows[0].supervisor_id })]
    );
    res.json({ success: true });
  })
);

// ---- Trainer titles (migration 040) ------------------------------------------
// Professional titles shown on a session trainer's contribution ("Master
// Trainer", "External Trainer", ...). Descriptive only -- never an account
// role, Group membership or permission. Deactivated, never deleted, so
// historical contributions keep their label.

// GET /api/admin/trainer-titles
router.get(
  "/trainer-titles",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT tt.code, tt.label, tt.is_active, tt.sort_order,
              (SELECT COUNT(*) FROM session_contributions sc WHERE sc.title_code = tt.code) AS usage_count
         FROM trainer_titles tt ORDER BY tt.sort_order, tt.label`
    );
    res.json({
      titles: rows.map((r) => ({
        code: r.code,
        label: r.label,
        isActive: r.is_active === true || Number(r.is_active) === 1,
        sortOrder: Number(r.sort_order),
        usageCount: Number(r.usage_count),
      })),
    });
  })
);

function cleanTitleLabel(raw) {
  const label = String(raw == null ? "" : raw).normalize("NFC").replace(/\s+/g, " ").trim();
  if (label.length < 2) return { error: "Title is required (at least 2 characters)" };
  if (label.length > 80) return { error: "Title is too long (80 characters max)" };
  return { label };
}

// POST /api/admin/trainer-titles { label }
router.post(
  "/trainer-titles",
  asyncRoute(async (req, res, db) => {
    const checked = cleanTitleLabel((req.body || {}).label);
    if (checked.error) return res.status(400).json({ error: checked.error });
    const { rows: dupRows } = await db.query("SELECT code FROM trainer_titles WHERE LOWER(label) = LOWER(?)", [checked.label]);
    if (dupRows.length) return res.status(409).json({ error: `A title named "${checked.label}" already exists` });
    // Stable code from the label; an Arabic-only label has nothing to
    // transliterate, so it falls back to a generic, still-unique code.
    const base = slugify(checked.label).replace(/-/g, "_").slice(0, 24) || "title";
    let code = base;
    for (let i = 2; ; i++) {
      const { rows } = await db.query("SELECT 1 FROM trainer_titles WHERE code = ?", [code]);
      if (!rows.length) break;
      code = `${base}_${i}`.slice(0, 30);
    }
    const { rows: maxRows } = await db.query("SELECT COALESCE(MAX(sort_order), 0) AS m FROM trainer_titles");
    try {
      await db.query("INSERT INTO trainer_titles (code, label, sort_order) VALUES (?,?,?)", [code, checked.label, Number(maxRows[0].m) + 10]);
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "That title already exists" });
      throw err;
    }
    await db.query("INSERT INTO audit_logs (actor_id, action, entity_type, new_values) VALUES (?, 'trainer_title_created', 'trainer_titles', ?)", [
      req.user.id,
      JSON.stringify({ code, label: checked.label }),
    ]);
    res.status(201).json({ code, label: checked.label, isActive: true });
  })
);

// PATCH /api/admin/trainer-titles/:code { label?, isActive? }
router.patch(
  "/trainer-titles/:code",
  asyncRoute(async (req, res, db) => {
    const code = String(req.params.code || "").slice(0, 30);
    const { rows } = await db.query("SELECT code, label, is_active FROM trainer_titles WHERE code = ?", [code]);
    if (!rows.length) return res.status(404).json({ error: "Title not found" });
    const body = req.body || {};
    let label = rows[0].label;
    if (body.label !== undefined) {
      const checked = cleanTitleLabel(body.label);
      if (checked.error) return res.status(400).json({ error: checked.error });
      const { rows: dupRows } = await db.query("SELECT code FROM trainer_titles WHERE LOWER(label) = LOWER(?) AND code != ?", [checked.label, code]);
      if (dupRows.length) return res.status(409).json({ error: `A title named "${checked.label}" already exists` });
      label = checked.label;
    }
    const wasActive = rows[0].is_active === true || Number(rows[0].is_active) === 1;
    const isActive = body.isActive === undefined ? wasActive : !!body.isActive;
    await db.query("UPDATE trainer_titles SET label = ?, is_active = ? WHERE code = ?", [label, isActive ? 1 : 0, code]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, old_values, new_values) VALUES (?, 'trainer_title_updated', 'trainer_titles', ?, ?)",
      [req.user.id, JSON.stringify({ code, label: rows[0].label, isActive: wasActive }), JSON.stringify({ code, label, isActive })]
    );
    res.json({ code, label, isActive });
  })
);

// ---- External Trainers (migration 039) -------------------------------------
// A separate provider kind from Guest Trainers -- never on a Group roster,
// recorded from Session forms. Admin can review and correct them; there is
// no delete (Sessions reference them ON DELETE RESTRICT).

// GET /api/admin/groups/:id/external-trainers
router.get(
  "/groups/:id/external-trainers",
  asyncRoute(async (req, res, db) => {
    const group = await loadGroupOr404(db, req.params.id, res);
    if (!group) return;
    res.json({ externalTrainers: await listGroupExternals(db, group.id) });
  })
);

// POST /api/admin/groups/:id/external-trainers
//   { fullName, organization?, email?, phone?, specialization? }
// Records an External Trainer for a Group directly (Admin > Create Member),
// the same record a Master Trainer/ToT creates from a Session's "Hours
// Provided By". Idempotent per Group: the same person (normalized name or
// email) resolves to the existing record. No account, no access.
router.post(
  "/groups/:id/external-trainers",
  asyncRoute(async (req, res, db) => {
    const group = await loadGroupOr404(db, req.params.id, res);
    if (!group) return;
    const result = await findOrCreateGroupExternal(db, { groupId: group.id, createdBy: req.user.id, input: req.body });
    if (result.error) return res.status(400).json({ error: result.error });
    if (result.created) {
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'external_trainer_created', 'external_trainers', ?, ?)",
        [req.user.id, result.external.id, JSON.stringify({ groupId: group.id })]
      );
    }
    res.status(result.created ? 201 : 200).json({
      externalTrainerId: result.external.id,
      fullName: result.external.full_name,
      organization: result.external.organization,
      created: result.created,
    });
  })
);

// PATCH /api/admin/external-trainers/:id
router.patch(
  "/external-trainers/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    const { rows } = id ? await db.query("SELECT id FROM external_trainers WHERE id = ?", [id]) : { rows: [] };
    if (!rows.length) return res.status(404).json({ error: "External Trainer not found" });
    const result = await updateExternalDetails(db, id, req.body);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    await db.query("INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'external_trainer_updated', 'external_trainers', ?)", [
      req.user.id,
      id,
    ]);
    res.json({ updated: true });
  })
);

// PATCH /api/admin/guest-trainers/:id -- edit an external trainer's details.
router.patch(
  "/guest-trainers/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    const { rows } = id ? await db.query("SELECT id FROM guest_trainers WHERE id = ?", [id]) : { rows: [] };
    if (!rows.length) return res.status(404).json({ error: "Guest Trainer not found" });
    const result = await updateGuestDetails(db, id, req.body);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    await db.query("INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'guest_trainer_updated', 'guest_trainers', ?)", [
      req.user.id,
      id,
    ]);
    res.json({ updated: true });
  })
);

// ---- Trainers (create/assign independently of Group creation) -----------
// A Trainer (Master Trainer or Trainer/ToT) is a `supervisors` row like any
// created via POST /groups, but these two routes let Admin create or
// (re)assign one WITHOUT touching an existing group's other members --
// POST /groups is reserved for the initial "stand up a whole new group"
// action. Both routes share the insertSupervisorAccount/linkTraineesToTrainer
// helpers above with POST /groups, so there's exactly one way a trainer
// account or a trainee<->trainer caseload link ever gets created.

// POST /api/admin/trainers
// { fullName, role: 'primary'|'in_training'|'trainee', groupId?, email?, phone?, memberCode?, tempPassword? }
// Despite the route name (kept as-is to avoid touching its three existing
// callers), this is also where Create Member posts a Trainee -- one
// endpoint for all three roles, per the "one reusable Member system"
// requirement, rather than a separate near-duplicate route.
router.post(
  "/trainers",
  asyncRoute(async (req, res, db) => {
    const body = req.body || {};
    const fullName = String(body.fullName || "").trim();
    const role = body.role;
    const groupId = body.groupId ? Number(body.groupId) : null;

    if (!fullName) return res.status(400).json({ error: "Full name is required" });
    if (body.email) {
      if (!isValidEmail(body.email)) return res.status(400).json({ error: "Enter a valid email address" });
      if (await findEmailOwner(db, body.email)) return res.status(409).json({ error: EMAIL_IN_USE });
    }

    if (role === "trainee") {
      if (!groupId) return res.status(400).json({ error: "A Trainee must be assigned to a Group" });
      const { rows: groupRows } = await db.query("SELECT id FROM trainer_groups WHERE id = ?", [groupId]);
      if (!groupRows.length) return res.status(404).json({ error: "Group not found" });

      const codeResult = await resolveMemberCode(db, body.memberCode, "TTR");
      if (codeResult.conflict) return res.status(409).json({ error: codeResult.conflict });

      const plainTempPassword =
        body.tempPassword && String(body.tempPassword).length >= 8
          ? String(body.tempPassword)
          : generateTempPassword();
      const passwordHash = await hashPassword(plainTempPassword);

      const cred = await db.query(
        `INSERT INTO user_credentials (member_code, password_hash, role, must_change_password) VALUES (?, ?, 'trainee', TRUE)`,
        [codeResult.code, passwordHash]
      );
      const traineeId = cred.insertId;
      // Cohort is optional at creation (same free-text/auto-create
      // behavior as editing it later via PUT /admin/users/:id) -- without
      // this, a Trainee's cohort could only ever be set as a separate
      // follow-up edit, which in practice meant it was never set at all.
      const cohortId = await resolveCohortId(db, body.cohort);
      await db.query("INSERT INTO students (id, full_name, group_id, cohort_id) VALUES (?, ?, ?, ?)", [
        traineeId,
        fullName,
        groupId,
        cohortId,
      ]);
      await db.query("INSERT INTO settings (user_id) VALUES (?)", [traineeId]);
      await db.query("INSERT INTO privacy_preferences (user_id) VALUES (?)", [traineeId]);
      await db.query("INSERT INTO payments (student_id, total_fee_cents) VALUES (?, 0)", [traineeId]);

      // Always linked to the group's whole current training team -- the
      // Master Trainer (if one exists yet) plus every Trainer (ToT) in the
      // group. The Group is the source of truth for who supervises whom;
      // there is no per-trainee selection.
      const masterIds = await getActiveMasterTrainerIds(db, groupId);
      const totIds = await getTrainerIdsInGroup(db, groupId);
      await linkTraineeToSupervisors(db, traineeId, [...masterIds, ...totIds], req.user.id);

      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'account_created', 'user_credentials', ?)",
        [req.user.id, traineeId]
      );

      const { rows: traineeRows } = await db.query(`${USER_SELECT} WHERE uc.id = ?`, [traineeId]);
      return res.status(201).json({
        user: toPublicUser(traineeRows[0]),
        memberCode: codeResult.code,
        tempPassword: plainTempPassword,
      });
    }

    if (!["primary", "in_training"].includes(role)) {
      return res.status(400).json({ error: "Role must be 'primary' (Master Trainer), 'in_training' (Trainer), or 'trainee'" });
    }
    if (role === "in_training" && !groupId) {
      return res.status(400).json({
        error:
          "A Trainer (ToT) must be assigned to a Group with an active Master Trainer -- create the Master Trainer first, or pick an existing Group.",
      });
    }

    let group = null;
    let primarySupervisorId = null;
    if (groupId) {
      const { rows: groupRows } = await db.query("SELECT id, name FROM trainer_groups WHERE id = ?", [groupId]);
      if (!groupRows.length) return res.status(404).json({ error: "Group not found" });
      group = groupRows[0];

      // A Group may have several Master Trainers (co-Master Trainers), so a
      // new one is simply added next to any already there.
      const existingMaster = await getActiveMasterTrainer(db, groupId);
      if (role === "in_training") {
        if (!existingMaster) {
          return res.status(409).json({
            error: "Assign this group's Master Trainer before adding a Trainer (ToT).",
          });
        }
        primarySupervisorId = existingMaster.id;
      }
    }

    const codeResult = await resolveMemberCode(db, body.memberCode, "SUP");
    if (codeResult.conflict) return res.status(409).json({ error: codeResult.conflict });

    const plainTempPassword =
      body.tempPassword && String(body.tempPassword).length >= 8
        ? String(body.tempPassword)
        : generateTempPassword();
    const passwordHash = await hashPassword(plainTempPassword);

    const trainer = await insertSupervisorAccount(db, {
      fullName,
      memberCode: codeResult.code,
      passwordHash,
      supervisorType: role,
      primarySupervisorId,
      groupId: group ? group.id : null,
      email: body.email,
      phone: body.phone,
    });

    if (group) {
      const traineeIds = await getTraineeIdsInGroup(db, group.id);
      await linkTraineesToTrainer(db, trainer.id, traineeIds, req.user.id);
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'account_created', 'user_credentials', ?)",
      [req.user.id, trainer.id]
    );

    const { rows } = await db.query(`${USER_SELECT} WHERE uc.id = ?`, [trainer.id]);
    res.status(201).json({
      user: toPublicUser(rows[0]),
      memberCode: codeResult.code,
      tempPassword: plainTempPassword,
    });
  })
);

// PATCH /api/admin/trainers/:id/group  { groupId: number|null }
// Assigns, reassigns, or unassigns (groupId: null) an EXISTING trainer.
// This is the one code path for both the standalone Trainers list's
// "Reassign" action and Groups -> open group -> "Add Trainer" -> "assign an
// existing unassigned trainer". The rules live in setTrainerGroup, shared
// with POST /groups/:id/master-trainer (migration 044).

/** Places trainer `id` in `newGroupId` (null = unassign) with every rule
 *  of a Group's team. Returns null on success, or { status, error }. */
async function setTrainerGroup(db, id, newGroupId, adminUserId) {
  const { rows: trainerRows } = await db.query(
    "SELECT id, supervisor_type, group_id FROM supervisors WHERE id = ?",
    [id]
  );
  if (!trainerRows.length) return { status: 404, error: "Trainer not found" };
  const trainer = trainerRows[0];

  const oldTraineeIds = await getTraineeIdsInGroup(db, trainer.group_id);

  if (newGroupId === null) {
    // Unassigning a Master Trainer who still has active Trainers (ToT)
    // reporting to them would orphan that reporting line -- block it.
    if (trainer.supervisor_type === "primary") {
      const { rows: dependents } = await db.query(
        "SELECT id FROM supervisors WHERE primary_supervisor_id = ?",
        [id]
      );
      if (dependents.length) {
        // With a co-Master Trainer still in the Group, the ToTs simply report
        // to them from now on; with none, the reporting line would be orphaned.
        const { rows: others } = await db.query(
          `SELECT sup.id FROM supervisors sup JOIN user_credentials uc ON uc.id = sup.id
            WHERE sup.group_id = ? AND sup.supervisor_type = 'primary' AND uc.status = 'active' AND sup.id <> ?
            ORDER BY sup.id LIMIT 1`,
          [trainer.group_id, id]
        );
        if (!others.length) {
          return {
            status: 409,
            error: "This Master Trainer still has Trainers (ToT) reporting to them. Reassign or remove those Trainers first.",
          };
        }
        await db.query("UPDATE supervisors SET primary_supervisor_id = ? WHERE primary_supervisor_id = ?", [others[0].id, id]);
      }
    }
    await db.query("UPDATE supervisors SET group_id = NULL, updated_at = NOW() WHERE id = ?", [id]);
    await unlinkTraineesFromTrainer(db, id, oldTraineeIds);
    return null;
  }

  const { rows: groupRows } = await db.query("SELECT id FROM trainer_groups WHERE id = ?", [newGroupId]);
  if (!groupRows.length) return { status: 404, error: "Group not found" };

  const existingMaster = await getActiveMasterTrainer(db, newGroupId);
  let primarySupervisorId;
  if (trainer.supervisor_type === "primary") {
    // Several Master Trainers may lead one Group, as equals.
    primarySupervisorId = null;
  } else {
    if (!existingMaster) {
      return { status: 409, error: "This group doesn't have a Master Trainer yet -- assign one before adding a Trainer (ToT)." };
    }
    primarySupervisorId = existingMaster.id;
  }

  await db.query(
    "UPDATE supervisors SET group_id = ?, primary_supervisor_id = ?, updated_at = NOW() WHERE id = ?",
    [newGroupId, primarySupervisorId, id]
  );

  if (trainer.group_id !== newGroupId) {
    await unlinkTraineesFromTrainer(db, id, oldTraineeIds);
  }
  const newTraineeIds = await getTraineeIdsInGroup(db, newGroupId);
  await linkTraineesToTrainer(db, id, newTraineeIds, adminUserId);
  return null;
}

router.patch(
  "/trainers/:id/group",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid trainer id" });

    const body = req.body || {};
    const hasGroupId = Object.prototype.hasOwnProperty.call(body, "groupId");
    const newGroupId = hasGroupId && body.groupId !== null ? Number(body.groupId) : null;
    if (!hasGroupId) return res.status(400).json({ error: "groupId is required (use null to unassign)" });

    const failure = await setTrainerGroup(db, id, newGroupId, req.user.id);
    if (failure) return res.status(failure.status).json({ error: failure.error });

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'account_updated', 'user_credentials', ?)",
      [req.user.id, id]
    );

    const { rows } = await db.query(`${USER_SELECT} WHERE uc.id = ?`, [id]);
    res.json(toProfileResponse(rows[0]));
  })
);

// GET /api/admin/trainers/:id/hours-by-group?from=YYYY-MM-DD&to=YYYY-MM-DD
// A trainer's own delivered hours, one line per Group (each Group's hours
// computed separately, never mixed), plus the totals and a reconciliation
// flag -- see utils/personHours.js. :id may be any of a Master Trainer's
// accounts; the statement always covers the whole person.
router.get(
  "/trainers/:id/hours-by-group",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid trainer id" });
    const range = parseRange(req.query.from, req.query.to);
    if (range.error) return res.status(400).json({ error: range.error });
    const statement = await hoursByGroupForPerson(db, id, range);
    if (!statement) return res.status(404).json({ error: "Trainer not found" });
    res.json(statement);
  })
);

// POST /api/admin/groups/:id/master-trainer  { masterTrainerId }
// Migration 044 -- makes an EXISTING Master Trainer the Master Trainer of
// this Group too, WITHOUT taking them out of the Group(s) they already
// lead. A Master Trainer with no Group yet is simply placed in it (exactly
// like PATCH /trainers/:id/group). One who already leads a Group gets a
// linked Group account for this one -- same name, photo and profile, one
// sign-in, switched between from their console's Group menu.
router.post(
  "/groups/:id/master-trainer",
  asyncRoute(async (req, res, db) => {
    const groupId = parseIdParam(req.params.id);
    if (!groupId) return res.status(400).json({ error: "Invalid group id" });
    const requestedId = Number((req.body || {}).masterTrainerId);
    if (!Number.isInteger(requestedId) || requestedId <= 0) return res.status(400).json({ error: "Choose a Master Trainer" });

    const { rows: groupRows } = await db.query("SELECT id, name FROM trainer_groups WHERE id = ?", [groupId]);
    if (!groupRows.length) return res.status(404).json({ error: "Group not found" });

    // Always work from the person's main account, whichever of theirs was sent.
    const ownerId = await ownerOf(db, requestedId);
    const { rows: mtRows } = await db.query(
      `SELECT s.id, s.full_name, s.supervisor_type, s.group_id, uc.status
         FROM supervisors s JOIN user_credentials uc ON uc.id = s.id WHERE s.id = ?`,
      [ownerId]
    );
    const mt = mtRows[0];
    if (!mt || mt.supervisor_type !== "primary") return res.status(400).json({ error: "That account is not a Master Trainer" });
    if (mt.status !== "active") return res.status(409).json({ error: `${mt.full_name}'s account is suspended. Activate it first.` });

    // Already this Group's Master Trainer, through any of their accounts?
    const { rows: already } = await db.query(
      `SELECT 1 FROM supervisors s
        WHERE s.group_id = ? AND (s.id = ? OR s.id IN (SELECT account_id FROM master_trainer_group_accounts WHERE owner_id = ?))`,
      [groupId, ownerId, ownerId]
    );
    if (already.length) return res.status(409).json({ error: `${mt.full_name} is already the Master Trainer of ${groupRows[0].name}.` });

    // The Group may already have other Master Trainers: they lead it together.
    let accountId = ownerId;
    let created = false;
    if (mt.group_id != null) {
      let alreadyInGroup;
      ({ accountId, created, alreadyInGroup } = await groupAccountFor(db, { ownerId, groupId, adminId: req.user.id }));
      if (alreadyInGroup) return res.status(409).json({ error: `${mt.full_name} is already the Master Trainer of ${groupRows[0].name}.` });
    }
    const failure = await setTrainerGroup(db, accountId, groupId, req.user.id);
    if (failure) return res.status(failure.status).json({ error: failure.error });

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'master_trainer_group_added', 'user_credentials', ?, ?)",
      [req.user.id, ownerId, JSON.stringify({ groupId, accountId, newGroupAccount: created })]
    );
    res.status(201).json({ masterTrainerId: ownerId, accountId, groupId, newGroupAccount: created });
  })
);

// ---- Trainee Profiles (full detail view, admin-only) ---------------------
// Unlike routes/supervisor.js's GET /students/:id, this has NO
// supervisor_students assignment check -- Admin can view ANY trainee's
// complete profile, not just ones they're personally assigned to.

// GET /api/admin/students/:id/profile
router.get(
  "/students/:id/profile",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid student id" });

    const { rows: userRows } = await db.query(`${USER_SELECT} WHERE uc.id = ? AND uc.role = 'trainee'`, [id]);
    if (!userRows.length) return res.status(404).json({ error: "Trainee not found" });
    const profile = toProfileResponse(userRows[0]);

    const rq = buildRecordsQuery(id, null);
    const { rows: recordRows } = await db.query(rq.sql, rq.params);
    const supIds = [...new Set(recordRows.map((r) => r.supervisor_id).filter((x) => x != null))];
    let supNames = {};
    if (supIds.length) {
      const placeholders = supIds.map(() => "?").join(",");
      const { rows: supRows } = await db.query(
        `SELECT id, full_name FROM supervisors WHERE id IN (${placeholders})`,
        supIds
      );
      supRows.forEach((r) => (supNames[r.id] = r.full_name));
    }
    const records = await attachToSessionRows(
      db,
      recordRows.map((r) => toRecord({ ...r, supervisor_name: supNames[r.supervisor_id] })),
      (r) => (["training_session", "supervision_session", "hour_session"].includes(r.recordType) ? r.id : null)
    );

    const { rows: documentRows } = await db.query(
      `SELECT d.*, COALESCE(a.full_name, sup.full_name) AS uploaded_by_name FROM documents d
       LEFT JOIN admin_users a ON a.id = d.uploaded_by
       LEFT JOIN supervisors sup ON sup.id = d.uploaded_by
       WHERE d.student_id = ? ORDER BY d.created_at DESC LIMIT 500`,
      [id]
    );
    const documents = documentRows.map(toDocument);

    const progress = await computeProgressSummary(db, id);

    const { years: paymentYears, activeYear: paymentActiveYear } = await getYearlyPayments(
      db,
      id,
      profile.full_name,
      profile.memberCode
    );
    const activePaymentYear = paymentYears.find((y) => y.trainingYear === paymentActiveYear);

    const { masterTrainer, masterTrainers, totTrainers, trainingHours } = await getTrainersAndHours(db, id, profile.full_name);

    res.json({
      profile,
      records,
      documents,
      progress,
      payment: activePaymentYear.summary,
      paymentTransactions: activePaymentYear.transactions,
      paymentActiveYear,
      masterTrainer,
      masterTrainers,
      totTrainers,
      trainingHours,
    });
  })
);

// ---- Health & Emergency Information (Admin: full read/write) -------------
// Deliberately its own dedicated endpoint, never folded into USER_SELECT,
// PROFILE_SELECT, or GET /students/:id/profile above -- this is the one
// place the schema's own table comment (student_health_info) says Admin
// gets full access; every generic/listing endpoint must keep returning
// nothing about it at all, exactly as before. See routes/supervisor.js
// for the read-only equivalent gated by actual caseload assignment.

// GET /api/admin/students/:id/health
router.get(
  "/students/:id/health",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid trainee id" });

    const { rows: studentRows } = await db.query("SELECT id FROM students WHERE id = ?", [id]);
    if (!studentRows.length) return res.status(404).json({ error: "Trainee not found" });

    const { rows } = await db.query(
      `SELECT medical_conditions, emergency_contact_name, emergency_contact_relationship,
              emergency_contact_phone, emergency_contact_phone_2, updated_at
         FROM student_health_info WHERE student_id = ?`,
      [id]
    );
    const h = rows[0] || {};
    res.json({
      studentId: id,
      medicalConditions: h.medical_conditions || null,
      emergencyContactName: h.emergency_contact_name || null,
      emergencyContactRelationship: h.emergency_contact_relationship || null,
      emergencyContactPhone: h.emergency_contact_phone || null,
      emergencyContactPhone2: h.emergency_contact_phone_2 || null,
      updatedAt: h.updated_at || null,
    });
  })
);

// PUT /api/admin/students/:id/health
router.put(
  "/students/:id/health",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid trainee id" });

    const { rows: studentRows } = await db.query("SELECT id FROM students WHERE id = ?", [id]);
    if (!studentRows.length) return res.status(404).json({ error: "Trainee not found" });

    // Same required subset as the trainee's own My Profile save (PUT
    // /profile/me) -- Admin editing this is still filling in the same real
    // fields, not a separate, looser rule.
    const { medicalConditions, emergencyContactName, emergencyContactRelationship, emergencyContactPhone, emergencyContactPhone2 } =
      req.body || {};
    const missingFields = [];
    if (!emergencyContactName || !String(emergencyContactName).trim()) missingFields.push("Emergency contact name");
    if (!emergencyContactRelationship || !String(emergencyContactRelationship).trim()) missingFields.push("Relationship");
    if (!emergencyContactPhone || !String(emergencyContactPhone).trim()) missingFields.push("Phone number");
    if (missingFields.length) {
      return res.status(400).json({ error: "Please complete the required fields before saving.", missingFields });
    }

    await db.query(
      `INSERT INTO student_health_info
         (student_id, medical_conditions, emergency_contact_name, emergency_contact_relationship, emergency_contact_phone, emergency_contact_phone_2, updated_at)
       VALUES (?,?,?,?,?,?, NOW())
       ON DUPLICATE KEY UPDATE
         medical_conditions = VALUES(medical_conditions),
         emergency_contact_name = VALUES(emergency_contact_name),
         emergency_contact_relationship = VALUES(emergency_contact_relationship),
         emergency_contact_phone = VALUES(emergency_contact_phone),
         emergency_contact_phone_2 = VALUES(emergency_contact_phone_2),
         updated_at = NOW()`,
      [
        id,
        medicalConditions || null,
        emergencyContactName.trim(),
        emergencyContactRelationship.trim(),
        emergencyContactPhone.trim(),
        emergencyContactPhone2 || null,
      ]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'health_info_updated', 'student_health_info', ?)",
      [req.user.id, id]
    );

    const { rows } = await db.query(
      `SELECT medical_conditions, emergency_contact_name, emergency_contact_relationship,
              emergency_contact_phone, emergency_contact_phone_2, updated_at
         FROM student_health_info WHERE student_id = ?`,
      [id]
    );
    const h = rows[0];
    res.json({
      studentId: id,
      medicalConditions: h.medical_conditions || null,
      emergencyContactName: h.emergency_contact_name || null,
      emergencyContactRelationship: h.emergency_contact_relationship || null,
      emergencyContactPhone: h.emergency_contact_phone || null,
      emergencyContactPhone2: h.emergency_contact_phone_2 || null,
      updatedAt: h.updated_at || null,
    });
  })
);

// PATCH /api/admin/students/:id/status  { status: "on_hold" }
// Sets a trainee's administrative lifecycle status (students.lifecycle_status).
// Restricted to Admin/Master Trainer (see the Group-scoped equivalent at
// PATCH /master-trainer/trainees/:id/status) -- never a ToT.
router.patch(
  "/students/:id/status",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid student id" });

    const { status } = req.body || {};
    const ALLOWED = ["active", "inactive", "on_hold", "withdrawn", "in_progress", "completed"];
    if (!ALLOWED.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${ALLOWED.join(", ")}` });
    }

    const { rows } = await db.query("SELECT id FROM students WHERE id = ?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Trainee not found" });

    await db.query("UPDATE students SET lifecycle_status = ? WHERE id = ?", [status, id]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'trainee_status_updated', 'students', ?, ?)",
      [req.user.id, id, JSON.stringify({ status })]
    );
    res.json({ success: true, status });
  })
);

// PATCH /api/admin/students/:id/tots  { totIds: [1,2] }
// Sets exactly which TOT(s) are responsible for one trainee (replaces the
// previous set), Admin-wide (any group) -- see the Group-scoped equivalent
// at PATCH /master-trainer/trainees/:id/tots.
router.patch(
  "/students/:id/tots",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid student id" });

    const { rows: studentRows } = await db.query("SELECT id, group_id FROM students WHERE id = ?", [id]);
    if (!studentRows.length) return res.status(404).json({ error: "Trainee not found" });
    const { group_id: groupId } = studentRows[0];

    const totIds = Array.isArray(req.body && req.body.totIds) ? req.body.totIds.map(Number) : null;
    if (!totIds) return res.status(400).json({ error: "totIds must be an array" });

    if (totIds.length) {
      const { rows: eligibleRows } = await db.query(
        "SELECT id FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training'",
        [groupId]
      );
      const eligibleIds = new Set(eligibleRows.map((r) => r.id));
      if (totIds.some((tid) => !eligibleIds.has(tid))) {
        return res.status(403).json({ error: "One or more selected TOTs are not in this trainee's Group" });
      }
    }

    // Only the ToT links are replaced: the Group's Master Trainers keep
    // their own link to the trainee (it used to be deleted here too).
    await db.query(
      `DELETE ss FROM supervisor_students ss
         JOIN supervisors s ON s.id = ss.supervisor_id
        WHERE ss.student_id = ? AND s.supervisor_type = 'in_training'`,
      [id]
    );
    for (const totId of totIds) {
      await db.query(
        "INSERT INTO supervisor_students (supervisor_id, student_id, assigned_by) VALUES (?, ?, ?)",
        [totId, id, req.user.id]
      );
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'trainee_tots_reassigned', 'supervisor_students', ?, ?)",
      [req.user.id, id, JSON.stringify({ totIds })]
    );
    res.json({ success: true, totIds });
  })
);

// Looks up this trainee's assigned Master Trainer + Trainer(s)/ToT (via
// supervisor_students, the caseload assignment table -- see its schema
// comment) along with the supervision hours each of them has logged for
// this specific trainee, plus the trainee's own logged training hours.
// Reuses training_hours/supervision_hours as-is; no new tables.
async function getTrainersAndHours(db, studentId, studentFullName) {
  const { rows: supervisorRows } = await db.query(
    `SELECT sup.id, sup.full_name, sup.email, sup.phone, sup.specialization, sup.bio,
            sup.supervisor_type, ${memberCodeSql("uc")} AS member_code, uc.status
     FROM supervisor_students ss
     JOIN supervisors sup ON sup.id = ss.supervisor_id
     JOIN user_credentials uc ON uc.id = sup.id
     WHERE ss.student_id = ?
     ORDER BY sup.supervisor_type, sup.full_name`,
    [studentId]
  );

  // Same three-part formula as computeProgressSummary (legacy typed rows +
  // attendance-derived session hours + audited manual adjustments), just
  // grouped per supervisor instead of summed for the whole trainee, so
  // this card never disagrees with the trainee's own total shown elsewhere.
  //
  // The session-derived branch groups by COALESCE(s.provided_by_supervisor_id,
  // s.supervisor_id) -- migration 035 -- not raw s.supervisor_id. This card
  // means "who delivered this trainee's supervision hours", the same
  // business meaning as every other provider-attributed view in the app
  // (the Master Trainer/ToT dashboards, /me/group-training-breakdown); it
  // had been left on creator-attribution when that feature shipped, so a
  // session logged by one supervisor on another's behalf showed here under
  // the wrong name -- found during a full production audit of the
  // provider-attribution feature, confirmed via a live repro (MT creates/
  // ToT B provides, 2h supervision) before this fix.
  //
  // The other two branches are untouched on purpose: supervision_hours and
  // trainee_hour_adjustments are manual ledger entries with no creator/
  // provider distinction at all -- whoever logs one of those IS the
  // provider by definition, there is no separate "on behalf of" concept
  // for a manual entry the way there is for a session row.
  //
  // A session delivered by an external Guest Trainer (migration 038) has
  // supervisor_id = NULL here and its own guest_id instead -- grouped
  // separately so those hours are never credited to the creator and never
  // dropped either (see otherProviders below). An External Trainer
  // (migration 039) is grouped the same way under its own external_id.
  const { rows: hoursRows } = await db.query(
    `SELECT supervisor_id, guest_id, external_id, COALESCE(SUM(hours), 0) AS hours FROM (
       SELECT supervisor_id, NULL AS guest_id, NULL AS external_id, hours FROM supervision_hours WHERE student_id = ?
       UNION ALL
       SELECT IF(s.provided_by_guest_trainer_id IS NULL AND s.provided_by_external_trainer_id IS NULL, COALESCE(s.provided_by_supervisor_id, s.supervisor_id), NULL) AS supervisor_id,
              s.provided_by_guest_trainer_id AS guest_id,
              s.provided_by_external_trainer_id AS external_id,
              CASE WHEN a.status = 'present' THEN s.duration_minutes ELSE COALESCE(a.minutes_completed, 0) END / 60 AS hours FROM sessions s
         JOIN attendance a ON a.session_id = s.id AND a.status IN ('present', 'partial')
         WHERE s.student_id = ? AND s.session_type = 'supervision' AND s.status != 'cancelled'
           -- A day/session with several trainers (migration 040) is credited
           -- from its contributions below instead, never from this row too.
           AND NOT EXISTS (SELECT 1 FROM session_contributions scx WHERE scx.occasion_id = s.occasion_id OR scx.session_id = s.id)
       UNION ALL
       -- Each trainer's share of THIS trainee's attended time:
       -- contribution minutes x attended / day duration (a full attendance
       -- gives each trainer exactly their own minutes).
       SELECT sc.supervisor_id, sc.guest_trainer_id, sc.external_trainer_id,
              sc.minutes * (CASE WHEN a.status = 'present' THEN s.duration_minutes ELSE COALESCE(a.minutes_completed, 0) END)
                / NULLIF(s.duration_minutes, 0) / 60 AS hours
         FROM sessions s
         JOIN attendance a ON a.session_id = s.id AND a.status IN ('present', 'partial')
         JOIN session_contributions sc ON (sc.occasion_id = s.occasion_id OR sc.session_id = s.id)
         WHERE s.student_id = ? AND s.session_type = 'supervision' AND s.status != 'cancelled'
       UNION ALL
       SELECT added_by AS supervisor_id, NULL AS guest_id, NULL AS external_id, hours FROM trainee_hour_adjustments WHERE student_id = ? AND hour_type = 'supervision'
     ) combined GROUP BY supervisor_id, guest_id, external_id`,
    [studentId, studentId, studentId, studentId]
  );
  const hoursBySupervisor = {};
  const hoursByGuest = {};
  const hoursByExternal = {};
  hoursRows.forEach((r) => {
    if (r.external_id != null) hoursByExternal[r.external_id] = Number(r.hours);
    else if (r.guest_id != null) hoursByGuest[r.guest_id] = Number(r.hours);
    else if (r.supervisor_id != null) hoursBySupervisor[r.supervisor_id] = Number(r.hours);
  });

  // Training hours -- reads the exact same computeHoursByType() total every
  // other trainee-hours view in the app already trusts (Trainee Profile's
  // own progress card, the ToT/Master Trainer dashboards, ...), instead of
  // a separate hand-written query. That query used to exist here as its own
  // "Same three-part formula as computeHoursByType" reimplementation --
  // correct by coincidence (the a.status IN ('present','partial') WHERE
  // filter happened to make its CASE...ELSE equivalent to the canonical
  // CASE...WHEN), but a genuine "second calculation" the way section 5 of
  // this audit specifically calls out: any future change to one formula
  // and not the other would have silently made this card disagree with
  // the trainee's own total shown everywhere else. hoursByType (below) was
  // already being computed on the very next line for a different field, so
  // this was always redundant, not just risky.
  const hoursByType = await computeHoursByType(db, { studentId });
  const traineeHours = hoursByType.find((h) => h.code === "training")?.hours || 0;

  function toTrainerInfo(row) {
    return {
      id: row.id,
      fullName: row.full_name,
      memberCode: row.member_code,
      status: row.status,
      email: row.email,
      phone: row.phone,
      specialization: row.specialization,
      bio: row.bio,
      hours: hoursBySupervisor[row.id] || 0,
    };
  }

  // A Group may have several Master Trainers: every one of them is listed,
  // each with their own hours (none may go missing from the statement).
  const masterTrainerRows = supervisorRows.filter((s) => s.supervisor_type === "primary").sort((a, b) => Number(a.id) - Number(b.id));
  const totTrainerRows = supervisorRows.filter((s) => s.supervisor_type === "in_training");

  const masterTrainers = masterTrainerRows.map(toTrainerInfo);
  const masterTrainer = masterTrainers[0] || null;
  const totTrainers = totTrainerRows.map(toTrainerInfo);

  // Supervision hours this trainee received from anyone outside their own
  // caseload team: external Guest Trainers, internal Guest Trainers from
  // another Group (migration 038), or a former trainer.
  const caseloadIds = new Set(supervisorRows.map((s) => String(s.id)));
  const otherProviders = [];
  const guestIds = Object.keys(hoursByGuest);
  if (guestIds.length) {
    const { rows } = await db.query(`SELECT id, full_name FROM guest_trainers WHERE id IN (${guestIds.map(() => "?").join(",")})`, guestIds);
    rows.forEach((r) => otherProviders.push({ kind: "guest", guestTrainerId: r.id, fullName: r.full_name, hours: hoursByGuest[r.id] || 0 }));
  }
  const externalIds = Object.keys(hoursByExternal);
  if (externalIds.length) {
    const { rows } = await db.query(`SELECT id, full_name FROM external_trainers WHERE id IN (${externalIds.map(() => "?").join(",")})`, externalIds);
    rows.forEach((r) => otherProviders.push({ kind: "external", externalTrainerId: r.id, fullName: r.full_name, hours: hoursByExternal[r.id] || 0 }));
  }
  const otherInternalIds = Object.keys(hoursBySupervisor).filter((id) => !caseloadIds.has(id));
  if (otherInternalIds.length) {
    const { rows } = await db.query(`SELECT id, full_name FROM supervisors WHERE id IN (${otherInternalIds.map(() => "?").join(",")})`, otherInternalIds);
    rows.forEach((r) => otherProviders.push({ kind: "internal", supervisorId: r.id, fullName: r.full_name, hours: hoursBySupervisor[r.id] || 0 }));
  }
  otherProviders.sort((a, b) => String(a.fullName).localeCompare(String(b.fullName)));

  return {
    masterTrainer,
    masterTrainers,
    totTrainers,
    otherProviders,
    trainingHours: {
      trainee: { fullName: studentFullName, hours: traineeHours, hoursByType },
      masterTrainer: masterTrainer ? { fullName: masterTrainer.fullName, hours: masterTrainer.hours } : null,
      masterTrainers: masterTrainers.map((m) => ({ fullName: m.fullName, hours: m.hours })),
      totTrainers: totTrainers.map((t) => ({ fullName: t.fullName, hours: t.hours })),
      otherProviders: otherProviders.map((p) => ({ fullName: p.fullName, hours: p.hours, kind: p.kind })),
    },
  };
}

// DELETE /api/admin/documents/:id
// Removes a trainee document -- both the DB row AND the file on disk.
// Works for any trainee's document, no assignment restriction (Admin-wide).
router.delete(
  "/documents/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid document id" });

    const { rows } = await db.query("SELECT filename FROM documents WHERE id = ?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Document not found" });

    await db.query("DELETE FROM documents WHERE id = ?", [id]);

    const filePath = path.join(config.uploadsDir, "documents", rows[0].filename);
    fs.unlink(filePath, (err) => {
      // A missing file on disk shouldn't fail the request -- the DB row
      // (the source of truth for "does this document exist") is already
      // gone; log and move on rather than leaving an orphaned DB state.
      if (err && err.code !== "ENOENT") console.error("Failed to delete document file:", err);
    });

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'document_deleted', 'documents', ?)",
      [req.user.id, id]
    );

    res.json({ success: true });
  })
);

// ---- Events (public site management) -----------------------------------

router.post("/events/upload-image", (req, res) => {
  eventImageUpload.single("image")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const check = checkFileContent(req.file.path, ["image"]);
    if (!check.safe) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: check.reason });
    }
    await optimizeImageIfPossible(req.file.path, { maxDimension: 1600 });
    res.status(201).json({ url: `/uploads/events/${req.file.filename}` });
  });
});

router.get(
  "/events",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query("SELECT * FROM events ORDER BY event_date DESC");
    res.json({ events: rows.map(toPublicEvent) });
  })
);

// GET /events/:id -- single event, ANY designer's, full child data
// regardless of show_* toggle state (see toEventDetail). No ownership
// check, matching every other admin event route.
router.get(
  "/events/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid event id" });

    const { rows } = await db.query("SELECT * FROM events WHERE id = ?", [id]);
    const event = rows[0];
    if (!event) return res.status(404).json({ error: "Event not found" });

    const children = await fetchEventChildren(db, id);
    res.json(toEventDetail(event, children));
  })
);

router.post(
  "/events",
  asyncRoute(async (req, res, db) => {
    const b = req.body || {};
    if (!b.date) return res.status(400).json({ error: "date is required" });

    const slug = b.slug || (await generateUniqueSlug(db, b.englishTitle, b.arabicTitle));

    const insert = await db.query(
      `INSERT INTO events (
        created_by, event_date, image, status, fee, register_url, slug,
        show_speakers, show_agenda, show_sponsors, show_gallery, show_registration,
        title_en, format_en, facilitator_en, about_en, learn_en, who_en, outcomes_en, facilitator_bio_en, credits_en,
        title_ar, format_ar, facilitator_ar, about_ar, learn_ar, who_ar, outcomes_ar, facilitator_bio_ar, credits_ar
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        req.user.id,
        b.date,
        b.image || null,
        ["upcoming", "concluded"].includes(b.status) ? b.status : "upcoming",
        b.fee || null,
        b.register || null,
        slug,
        !!b.showSpeakers,
        !!b.showAgenda,
        !!b.showSponsors,
        !!b.showGallery,
        b.showRegistration === undefined ? true : !!b.showRegistration,
        b.englishTitle || null,
        b.englishFormat || null,
        b.englishFacilitator || null,
        b.englishAbout || null,
        JSON.stringify(toArray(b.englishLearn)),
        JSON.stringify(toArray(b.englishWho)),
        JSON.stringify(toArray(b.englishOutcomes)),
        b.englishFacilitatorBio || null,
        b.englishCredits || null,
        b.arabicTitle || null,
        b.arabicFormat || null,
        b.arabicFacilitator || null,
        b.arabicAbout || null,
        JSON.stringify(toArray(b.arabicLearn)),
        JSON.stringify(toArray(b.arabicWho)),
        JSON.stringify(toArray(b.arabicOutcomes)),
        b.arabicFacilitatorBio || null,
        b.arabicCredits || null,
      ]
    );

    await writeEventChildren(db, insert.insertId, b);

    const { rows } = await db.query("SELECT * FROM events WHERE id = ?", [insert.insertId]);
    const children = await fetchEventChildren(db, insert.insertId);
    res.status(201).json(toEventDetail(rows[0], children));
  })
);

router.put(
  "/events/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid event id" });

    const { rows: existingRows } = await db.query("SELECT * FROM events WHERE id = ?", [id]);
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: "Event not found" });

    const b = req.body || {};
    await db.query(
      `UPDATE events SET
        event_date = ?, image = ?, status = ?, fee = ?, register_url = ?, slug = ?,
        show_speakers = ?, show_agenda = ?, show_sponsors = ?, show_gallery = ?, show_registration = ?,
        title_en = ?, format_en = ?, facilitator_en = ?, about_en = ?,
        learn_en = ?, who_en = ?, outcomes_en = ?, facilitator_bio_en = ?, credits_en = ?,
        title_ar = ?, format_ar = ?, facilitator_ar = ?, about_ar = ?,
        learn_ar = ?, who_ar = ?, outcomes_ar = ?, facilitator_bio_ar = ?, credits_ar = ?,
        updated_at = NOW()
       WHERE id = ?`,
      [
        b.date ?? existing.event_date,
        b.image ?? existing.image,
        ["upcoming", "concluded"].includes(b.status) ? b.status : existing.status,
        b.fee ?? existing.fee,
        b.register ?? existing.register_url,
        b.slug ?? existing.slug,
        b.showSpeakers ?? existing.show_speakers,
        b.showAgenda ?? existing.show_agenda,
        b.showSponsors ?? existing.show_sponsors,
        b.showGallery ?? existing.show_gallery,
        b.showRegistration ?? existing.show_registration,
        b.englishTitle ?? existing.title_en,
        b.englishFormat ?? existing.format_en,
        b.englishFacilitator ?? existing.facilitator_en,
        b.englishAbout ?? existing.about_en,
        b.englishLearn !== undefined ? JSON.stringify(toArray(b.englishLearn)) : JSON.stringify(existing.learn_en),
        b.englishWho !== undefined ? JSON.stringify(toArray(b.englishWho)) : JSON.stringify(existing.who_en),
        b.englishOutcomes !== undefined
          ? JSON.stringify(toArray(b.englishOutcomes))
          : JSON.stringify(existing.outcomes_en),
        b.englishFacilitatorBio ?? existing.facilitator_bio_en,
        b.englishCredits ?? existing.credits_en,
        b.arabicTitle ?? existing.title_ar,
        b.arabicFormat ?? existing.format_ar,
        b.arabicFacilitator ?? existing.facilitator_ar,
        b.arabicAbout ?? existing.about_ar,
        b.arabicLearn !== undefined ? JSON.stringify(toArray(b.arabicLearn)) : JSON.stringify(existing.learn_ar),
        b.arabicWho !== undefined ? JSON.stringify(toArray(b.arabicWho)) : JSON.stringify(existing.who_ar),
        b.arabicOutcomes !== undefined
          ? JSON.stringify(toArray(b.arabicOutcomes))
          : JSON.stringify(existing.outcomes_ar),
        b.arabicFacilitatorBio ?? existing.facilitator_bio_ar,
        b.arabicCredits ?? existing.credits_ar,
        id,
      ]
    );

    await writeEventChildren(db, id, b);

    const { rows } = await db.query("SELECT * FROM events WHERE id = ?", [id]);
    const children = await fetchEventChildren(db, id);
    res.json(toEventDetail(rows[0], children));
  })
);

router.delete(
  "/events/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid event id" });

    const { affectedRows } = await db.query("DELETE FROM events WHERE id = ?", [id]);
    if (!affectedRows) return res.status(404).json({ error: "Event not found" });
    res.json({ success: true });
  })
);

// ---- Payments (financial ledger, admin-managed, one independent fee ----
// agreement per training year 1-4) -------------------------------------
// Authorization for these tables is enforced entirely at the Express
// layer: this whole router requires requireAdmin (see `router.use` above)
// -- there is no Row-Level Security in MySQL to lean on the way the
// previous Postgres schema's (defense-in-depth, not the actual
// enforcement point) RLS policies did.
//
// The 4-year program is billed as four independent periods (different
// schedules, amounts, and payment counts are expected across years), so
// `payments` now has one row per (student, training_year) instead of one
// row per student, and every `payment_transactions` entry is tied to a
// specific year's row via payment_id. A year with no `payments` row yet
// simply hasn't been configured -- it still renders as a $0/not-started
// placeholder rather than being treated as an error.

const TRAINING_YEARS = [1, 2, 3, 4];

async function getPaymentsRow(db, studentId, trainingYear) {
  const { rows } = await db.query("SELECT * FROM payments WHERE student_id = ? AND training_year = ?", [
    studentId,
    trainingYear,
  ]);
  return rows[0] || null;
}
async function getTransactionsForPayment(db, paymentId) {
  if (!paymentId) return [];
  const { rows } = await db.query(
    `SELECT pt.*, uc.member_code AS added_by_code, COALESCE(a.full_name, sup.full_name) AS added_by_name
     FROM payment_transactions pt
     JOIN user_credentials uc ON uc.id = pt.added_by
     LEFT JOIN admin_users a ON a.id = pt.added_by
     LEFT JOIN supervisors sup ON sup.id = pt.added_by
     WHERE pt.payment_id = ?
     ORDER BY pt.payment_date DESC, pt.created_at DESC`,
    [paymentId]
  );
  return rows;
}
/** Keeps the stored payments.status column in sync with the live ledger total for this year's row, for any other query that filters/sorts by it directly. */
async function recomputeStoredStatus(db, paymentId) {
  const { rows } = await db.query("SELECT * FROM payments WHERE id = ?", [paymentId]);
  const paymentsRow = rows[0];
  const transactions = await getTransactionsForPayment(db, paymentId);
  const paidCents = transactions.reduce((sum, t) => sum + t.amount_cents, 0);
  const netFeeCents = Math.max((paymentsRow?.total_fee_cents || 0) - (paymentsRow?.discount_cents || 0), 0);
  const remaining = netFeeCents - paidCents;
  const status = paidCents > 0 && remaining <= 0 ? "paid" : paidCents > 0 ? "partial" : "unpaid";
  await db.query("UPDATE payments SET status = ?, updated_at = NOW() WHERE id = ?", [status, paymentId]);
  return { paymentsRow: { ...paymentsRow, status }, transactions };
}

/** Builds all 4 training-year entries for a student and picks the "active"
 * one -- the first year not yet marked completed (period_status is a
 * separate, explicitly admin-set lifecycle flag, independent of whether
 * the year's balance has reached zero, since a year's real close-out is
 * an administrative decision, not something derivable from the ledger). */
async function getYearlyPayments(db, studentId, fullName, memberCode) {
  const years = [];
  for (const trainingYear of TRAINING_YEARS) {
    const paymentsRow = await getPaymentsRow(db, studentId, trainingYear);
    const transactions = paymentsRow ? await getTransactionsForPayment(db, paymentsRow.id) : [];
    years.push({
      trainingYear,
      periodStatus: paymentsRow?.period_status || "active",
      summary: toPaymentSummary({ id: studentId, full_name: fullName, member_code: memberCode }, paymentsRow, transactions),
      transactions: transactions.map(toPaymentTransaction),
    });
  }
  const activeYear = years.find((y) => y.periodStatus !== "completed")?.trainingYear || 4;
  return { years, activeYear };
}

// GET /api/admin/payments?search=
router.get(
  "/payments",
  asyncRoute(async (req, res, db) => {
    const { search = "" } = req.query;
    const params = [];
    let where = "";
    if (search) {
      params.push(`%${search}%`, `%${search}%`);
      where = `WHERE st.full_name LIKE ? OR uc.member_code LIKE ?`;
    }

    const { rows: studentRows } = await db.query(
      `SELECT uc.id, uc.member_code, st.full_name
       FROM user_credentials uc JOIN students st ON st.id = uc.id
       ${where} ORDER BY st.full_name`,
      params
    );

    const summaries = [];
    for (const s of studentRows) {
      const { years, activeYear } = await getYearlyPayments(db, s.id, s.full_name, s.member_code);
      const active = years.find((y) => y.trainingYear === activeYear);
      summaries.push({ ...active.summary, activeYear });
    }

    res.json({ payments: summaries });
  })
);

// GET /api/admin/payments/:studentId — all 4 years
router.get(
  "/payments/:studentId",
  asyncRoute(async (req, res, db) => {
    const studentId = parseIdParam(req.params.studentId);
    if (!studentId) return res.status(400).json({ error: "Invalid student id" });

    const { rows } = await db.query(
      "SELECT uc.id, uc.member_code, st.full_name FROM user_credentials uc JOIN students st ON st.id = uc.id WHERE uc.id = ?",
      [studentId]
    );
    if (!rows.length) return res.status(404).json({ error: "Trainee not found" });

    const { years, activeYear } = await getYearlyPayments(db, studentId, rows[0].full_name, rows[0].member_code);

    res.json({ fullName: rows[0].full_name, memberCode: rows[0].member_code, activeYear, years });
  })
);

// PUT /api/admin/payments/:studentId/years/:year/total-fee  { totalFee, discount?, paymentPlan?, nextDueDate? }
router.put(
  "/payments/:studentId/years/:year/total-fee",
  asyncRoute(async (req, res, db) => {
    const studentId = parseIdParam(req.params.studentId);
    const trainingYear = Number(req.params.year);
    if (!studentId) return res.status(400).json({ error: "Invalid student id" });
    if (!TRAINING_YEARS.includes(trainingYear)) return res.status(400).json({ error: "year must be 1-4" });

    const { rows: studentRows } = await db.query("SELECT id FROM students WHERE id = ?", [studentId]);
    if (!studentRows.length) return res.status(404).json({ error: "Trainee not found" });

    const totalFee = Number(req.body?.totalFee);
    if (!Number.isFinite(totalFee) || totalFee < 0) {
      return res.status(400).json({ error: "totalFee must be a non-negative number" });
    }
    // total_fee_cents/discount_cents are both a plain SQL INT column (max
    // ~2.147 billion) -- an amount past this cap doesn't overflow into a
    // wrong stored value, it reaches the database as a value the column
    // physically cannot hold and 500s (confirmed directly: totalFee =
    // 99999999999 raised a raw ER_WARN_DATA_OUT_OF_RANGE). $10,000,000 is
    // comfortably above any real training fee and comfortably under the
    // column's actual ~$21.47M ceiling, so this rejects the nonsensical
    // input cleanly before it ever reaches SQL, rather than exposing the
    // database's own storage limit as a 500.
    const MAX_FEE_DOLLARS = 10_000_000;
    if (totalFee > MAX_FEE_DOLLARS) {
      return res.status(400).json({ error: `totalFee can't exceed $${MAX_FEE_DOLLARS.toLocaleString()}` });
    }
    const totalFeeCents = Math.round(totalFee * 100);
    let discountCents = 0;
    if (req.body?.discount != null) {
      const discount = Number(req.body.discount);
      if (!Number.isFinite(discount) || discount < 0 || discount > MAX_FEE_DOLLARS) {
        return res.status(400).json({ error: `discount must be a non-negative number, no more than $${MAX_FEE_DOLLARS.toLocaleString()}` });
      }
      discountCents = Math.round(discount * 100);
    }
    const paymentPlan = ["full", "installment", "custom"].includes(req.body?.paymentPlan)
      ? req.body.paymentPlan
      : null;
    const nextDueDate = req.body?.nextDueDate || null;

    const existing = await getPaymentsRow(db, studentId, trainingYear);
    let paymentId;
    if (existing) {
      await db.query(
        `UPDATE payments SET total_fee_cents = ?, discount_cents = ?, payment_plan = ?, next_due_date = ?, updated_at = NOW()
         WHERE id = ?`,
        [totalFeeCents, discountCents, paymentPlan, nextDueDate, existing.id]
      );
      paymentId = existing.id;
    } else {
      // Two genuinely concurrent "set the fee for this year" requests (the
      // first ever for this student+year) can both see "no row yet" before
      // either commits -- payments(student_id, training_year) has its own
      // UNIQUE constraint (uq_payments_student_year), so the loser's INSERT
      // fails there. Falling back to UPDATE on that row (rather than just
      // re-fetching and discarding this request's values) means whichever
      // request actually finishes last still wins, matching normal
      // last-write-wins semantics instead of silently dropping it.
      try {
        const { insertId } = await db.query(
          `INSERT INTO payments (student_id, training_year, total_fee_cents, discount_cents, payment_plan, next_due_date)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [studentId, trainingYear, totalFeeCents, discountCents, paymentPlan, nextDueDate]
        );
        paymentId = insertId;
      } catch (err) {
        if (err.code !== "ER_DUP_ENTRY") throw err;
        // The race winner's row exists and is committed, but under
        // REPEATABLE READ (MySQL's default) a plain SELECT in this
        // transaction is still bound to the snapshot taken by the
        // getPaymentsRow call above -- before the winner committed -- and
        // would return nothing even though the row is really there now.
        // Updating by (student_id, training_year) directly, rather than
        // first fetching the id via another plain SELECT, sidesteps that
        // stale-snapshot trap entirely.
        await db.query(
          `UPDATE payments SET total_fee_cents = ?, discount_cents = ?, payment_plan = ?, next_due_date = ?, updated_at = NOW()
           WHERE student_id = ? AND training_year = ?`,
          [totalFeeCents, discountCents, paymentPlan, nextDueDate, studentId, trainingYear]
        );
        const { rows: raceWinnerRows } = await db.query(
          "SELECT id FROM payments WHERE student_id = ? AND training_year = ? FOR UPDATE",
          [studentId, trainingYear]
        );
        paymentId = raceWinnerRows[0].id;
      }
    }

    await recomputeStoredStatus(db, paymentId);
    const { rows: nameRows } = await db.query(
      "SELECT uc.member_code, st.full_name FROM user_credentials uc JOIN students st ON st.id = uc.id WHERE uc.id = ?",
      [studentId]
    );
    const { years, activeYear } = await getYearlyPayments(db, studentId, nameRows[0].full_name, nameRows[0].member_code);

    res.json({ fullName: nameRows[0].full_name, memberCode: nameRows[0].member_code, activeYear, years });
  })
);

// POST /api/admin/payments/:studentId/years/:year/transactions  { amount, date, method, notes }
router.post(
  "/payments/:studentId/years/:year/transactions",
  asyncRoute(async (req, res, db) => {
    const studentId = parseIdParam(req.params.studentId);
    const trainingYear = Number(req.params.year);
    if (!studentId) return res.status(400).json({ error: "Invalid student id" });
    if (!TRAINING_YEARS.includes(trainingYear)) return res.status(400).json({ error: "year must be 1-4" });

    const { rows: studentRows } = await db.query("SELECT id FROM students WHERE id = ?", [studentId]);
    if (!studentRows.length) return res.status(404).json({ error: "Trainee not found" });

    const { amount, date, method, notes } = req.body || {};
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount === 0) {
      return res.status(400).json({ error: "amount must be a non-zero number" });
    }
    // amount_cents is a plain SQL INT column -- see the identical check on
    // PUT .../total-fee above for why this needs its own bound instead of
    // reaching the database and surfacing as a raw 500.
    const MAX_TX_DOLLARS = 10_000_000;
    if (Math.abs(numericAmount) > MAX_TX_DOLLARS) {
      return res.status(400).json({ error: `amount can't exceed $${MAX_TX_DOLLARS.toLocaleString()} in magnitude` });
    }
    if (!date) return res.status(400).json({ error: "date is required" });
    const amountCents = Math.round(numericAmount * 100);

    // A year's payments row may not exist yet if the admin records a
    // payment before ever setting a total fee for it -- create it with a
    // $0 fee so the ledger entry always has a year to attach to. Two
    // genuinely concurrent first-ever-payment requests for the same
    // student+year can both see "no row yet" before either commits;
    // payments(student_id, training_year) has its own UNIQUE constraint
    // (uq_payments_student_year), so the loser's INSERT fails there --
    // caught here and treated as "someone else just created it", not an
    // error, since that's exactly what happened.
    let paymentsRow = await getPaymentsRow(db, studentId, trainingYear);
    if (!paymentsRow) {
      try {
        await db.query("INSERT INTO payments (student_id, training_year, total_fee_cents) VALUES (?, ?, 0)", [
          studentId,
          trainingYear,
        ]);
        paymentsRow = await getPaymentsRow(db, studentId, trainingYear);
      } catch (err) {
        if (err.code !== "ER_DUP_ENTRY") throw err;
        // The race winner's row exists and is committed, but under
        // REPEATABLE READ (MySQL's default) a plain SELECT in this
        // transaction is still bound to the snapshot from the getPaymentsRow
        // call above -- taken before the winner committed -- and would
        // return NULL again even though the row is really there now. A
        // locking read forces a fresh read of the latest committed data
        // instead of that stale snapshot.
        const { rows: raceWinnerRows } = await db.query(
          "SELECT * FROM payments WHERE student_id = ? AND training_year = ? FOR UPDATE",
          [studentId, trainingYear]
        );
        paymentsRow = raceWinnerRows[0];
      }
    }

    // Locks this payment year's row for the rest of the transaction --
    // without it, the duplicate check below is a plain SELECT-then-INSERT
    // with no lock, so two genuinely concurrent requests (not just a
    // sequential double-click) could both pass the check before either
    // commits. Every transaction for this student+year attaches to this
    // one payments row, so locking it serializes concurrent attempts to
    // record one, the same way id_counters (idGenerator.js) uses
    // SELECT ... FOR UPDATE to serialize concurrent ID generation.
    await db.query("SELECT id FROM payments WHERE id = ? FOR UPDATE", [paymentsRow.id]);

    // Duplicate-submission guard (same year/amount/date/method within
    // the last 10 seconds) -- catches accidental double-clicks without
    // blocking legitimate repeat payments made later. FOR UPDATE here
    // isn't just about locking: under REPEATABLE READ (MySQL's default),
    // a plain SELECT stays bound to this transaction's snapshot from
    // BEFORE the FOR UPDATE above unblocked it, so it would miss a
    // concurrent request's transaction that just committed -- only a
    // locking read forces MySQL to fetch the latest committed data
    // instead of that stale snapshot.
    const { rows: dupeRows } = await db.query(
      `SELECT id FROM payment_transactions
       WHERE payment_id = ? AND amount_cents = ? AND payment_date = ? AND COALESCE(method,'') = COALESCE(?,'')
         AND created_at >= NOW() - INTERVAL 10 SECOND
       FOR UPDATE`,
      [paymentsRow.id, amountCents, date, method || null]
    );
    if (dupeRows.length) {
      return res.status(409).json({
        error: "This looks like a duplicate of a payment just submitted. Refresh and check the history before retrying.",
      });
    }

    await db.query(
      `INSERT INTO payment_transactions (student_id, payment_id, amount_cents, transaction_type, payment_date, method, added_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        studentId,
        paymentsRow.id,
        amountCents,
        amountCents < 0 ? "refund" : "payment",
        date,
        method || null,
        req.user.id,
        notes || null,
      ]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'payment_recorded', 'payment_transactions', ?, ?)",
      [req.user.id, studentId, JSON.stringify({ amountCents, date, method, trainingYear })]
    );

    await recomputeStoredStatus(db, paymentsRow.id);
    const { rows: nameRows } = await db.query(
      "SELECT uc.member_code, st.full_name FROM user_credentials uc JOIN students st ON st.id = uc.id WHERE uc.id = ?",
      [studentId]
    );
    const { years, activeYear } = await getYearlyPayments(db, studentId, nameRows[0].full_name, nameRows[0].member_code);

    res.status(201).json({ fullName: nameRows[0].full_name, memberCode: nameRows[0].member_code, activeYear, years });
  })
);

// PUT /api/admin/payments/:studentId/years/:year/status  { periodStatus: 'active'|'completed' }
router.put(
  "/payments/:studentId/years/:year/status",
  asyncRoute(async (req, res, db) => {
    const studentId = parseIdParam(req.params.studentId);
    const trainingYear = Number(req.params.year);
    if (!studentId) return res.status(400).json({ error: "Invalid student id" });
    if (!TRAINING_YEARS.includes(trainingYear)) return res.status(400).json({ error: "year must be 1-4" });

    const periodStatus = req.body?.periodStatus;
    if (!["active", "completed"].includes(periodStatus)) {
      return res.status(400).json({ error: "periodStatus must be 'active' or 'completed'" });
    }

    const { rows: studentRows } = await db.query("SELECT id FROM students WHERE id = ?", [studentId]);
    if (!studentRows.length) return res.status(404).json({ error: "Trainee not found" });

    const existing = await getPaymentsRow(db, studentId, trainingYear);
    if (existing) {
      await db.query("UPDATE payments SET period_status = ?, updated_at = NOW() WHERE id = ?", [
        periodStatus,
        existing.id,
      ]);
    } else {
      await db.query("INSERT INTO payments (student_id, training_year, total_fee_cents, period_status) VALUES (?, ?, 0, ?)", [
        studentId,
        trainingYear,
        periodStatus,
      ]);
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'payment_year_status_changed', 'payments', ?, ?)",
      [req.user.id, studentId, JSON.stringify({ trainingYear, periodStatus })]
    );

    const { rows: nameRows } = await db.query(
      "SELECT uc.member_code, st.full_name FROM user_credentials uc JOIN students st ON st.id = uc.id WHERE uc.id = ?",
      [studentId]
    );
    const { years, activeYear } = await getYearlyPayments(db, studentId, nameRows[0].full_name, nameRows[0].member_code);

    res.json({ fullName: nameRows[0].full_name, memberCode: nameRows[0].member_code, activeYear, years });
  })
);

// ---- Training Milestone definitions --------------------------------------
// Admin defines the real curriculum stages here (seeded with an illustrative
// starting set by migration 002) -- never hardcoded in route/frontend logic.
// Trainers (ToT) mark trainee progress against these via
// routes/supervisor.js; the Master Trainer's view is read-only.

// GET /api/admin/milestones — every definition, active and inactive
router.get(
  "/milestones",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT id, code, name_en, name_ar, description_en, description_ar, sort_order, is_active, created_at FROM training_milestones ORDER BY sort_order ASC"
    );
    res.json({ milestones: rows });
  })
);

// POST /api/admin/milestones  { code, nameEn, nameAr?, descriptionEn?, descriptionAr?, sortOrder? }
router.post(
  "/milestones",
  asyncRoute(async (req, res, db) => {
    const { code, nameEn, nameAr, descriptionEn, descriptionAr, sortOrder } = req.body || {};
    const cleanCode = String(code || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    if (!cleanCode) return res.status(400).json({ error: "Code is required" });
    if (!nameEn || !String(nameEn).trim()) return res.status(400).json({ error: "English name is required" });

    const { rows: existing } = await db.query("SELECT id FROM training_milestones WHERE code = ?", [cleanCode]);
    if (existing.length) return res.status(409).json({ error: `Code "${cleanCode}" is already in use` });

    const result = await db.query(
      `INSERT INTO training_milestones (code, name_en, name_ar, description_en, description_ar, sort_order, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [cleanCode, nameEn.trim(), nameAr || null, descriptionEn || null, descriptionAr || null, Number(sortOrder) || 0, req.user.id]
    );

    res.status(201).json({ id: result.insertId, code: cleanCode });
  })
);

// PUT /api/admin/milestones/:id  { nameEn?, nameAr?, descriptionEn?, descriptionAr?, sortOrder?, isActive? }
router.put(
  "/milestones/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseIdParam(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid milestone id" });

    const { nameEn, nameAr, descriptionEn, descriptionAr, sortOrder, isActive } = req.body || {};
    const updates = [];
    const params = [];
    if (nameEn !== undefined) { updates.push("name_en = ?"); params.push(nameEn); }
    if (nameAr !== undefined) { updates.push("name_ar = ?"); params.push(nameAr || null); }
    if (descriptionEn !== undefined) { updates.push("description_en = ?"); params.push(descriptionEn || null); }
    if (descriptionAr !== undefined) { updates.push("description_ar = ?"); params.push(descriptionAr || null); }
    if (sortOrder !== undefined) { updates.push("sort_order = ?"); params.push(Number(sortOrder) || 0); }
    if (isActive !== undefined) { updates.push("is_active = ?"); params.push(!!isActive); }
    if (!updates.length) return res.status(400).json({ error: "No fields to update" });

    params.push(id);
    const { affectedRows } = await db.query(
      `UPDATE training_milestones SET ${updates.join(", ")}, updated_at = NOW() WHERE id = ?`,
      params
    );
    if (!affectedRows) return res.status(404).json({ error: "Milestone not found" });

    res.json({ success: true });
  })
);

// Hour type definitions (create/rename/deactivate/set-primary) are managed
// by Master Trainer and Trainer (ToT), not Admin -- see
// backend/src/routes/supervisor.js's "Hour type definitions" section.
// Admin still has read access like every other role, via the shared
// GET /api/profile/hour-types in profile.js.

// ---- Calendar events (system-wide read, Admin-owned write) ----------------
// Create/edit/delete mirror supervisor.js's ToT calendar-events CRUD
// (owner_id = req.user.id -- Admin can still only edit/delete her own
// notes, same ownership rule every other role already has). The READ side
// is system-wide (every note from every owner, not just Admin's own) --
// widened for the unified Calendar feature, consistent with how a Master
// Trainer's own GET already sees her whole Group's notes rather than just
// her own; Admin's oversight role already has unrestricted visibility into
// everything else in this file, so this isn't a new exposure.

// GET /api/admin/calendar-events?start=&end=
router.get(
  "/calendar-events",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    const params = [];
    let dateFilter = "";
    if (start && end) {
      params.push(start, end);
      dateFilter = "WHERE ce.event_date BETWEEN ? AND ?";
    }
    const { rows } = await db.query(
      `SELECT ce.*, st.full_name AS student_name,
              COALESCE(adm.full_name, sup.full_name) AS owner_name
       FROM calendar_events ce
       LEFT JOIN students st ON st.id = ce.student_id
       LEFT JOIN admin_users adm ON adm.id = ce.owner_id
       LEFT JOIN supervisors sup ON sup.id = ce.owner_id
       ${dateFilter}
       ORDER BY ce.event_date ASC, (ce.event_time IS NULL), ce.event_time ASC`,
      params
    );
    res.json({ events: rows.map((r) => ({ ...r, canEdit: Number(r.owner_id) === Number(req.user.id) })) });
  })
);

// GET /api/admin/calendar-sessions, /materials-calendar, /documents-calendar,
// /assignments-calendar -- system-wide (no Group/caseload restriction at
// all), the same "whole month" shape every other role's calendar uses.
router.get(
  "/calendar-sessions",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    const items = await getSessionsInRange(db, { kind: "system" }, start, end);
    res.json({ events: items.map((i) => ({ id: i.id, date: i.date, time: i.time, title: i.title, providedByName: i.providedByName })) });
  })
);
router.get(
  "/materials-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getMaterialsInRange(db, { kind: "system" }, start, end) });
  })
);
router.get(
  "/documents-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getDocumentsInRange(db, { kind: "system" }, start, end) });
  })
);
router.get(
  "/assignments-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getAssignmentsInRange(db, { kind: "system" }, start, end) });
  })
);
router.get(
  "/meetings-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getMeetingsInRange(db, { kind: "system" }, start, end) });
  })
);

// POST /api/admin/calendar-events  { title, description, date, time, studentId, eventType }
router.post(
  "/calendar-events",
  asyncRoute(async (req, res, db) => {
    const { title, description, date, time, studentId, eventType } = req.body || {};
    if (!title || !date) return res.status(400).json({ error: "title and date are required" });

    const type = ["session", "meeting", "assignment_deadline", "custom", "holiday"].includes(eventType) ? eventType : "custom";

    const insert = await db.query(
      `INSERT INTO calendar_events (owner_id, student_id, event_type, title, description, event_date, event_time)
       VALUES (?,?,?,?,?,?,?)`,
      [req.user.id, studentId || null, type, title, description || null, date, time || null]
    );
    const { rows } = await db.query("SELECT * FROM calendar_events WHERE id = ?", [insert.insertId]);
    await notifyCalendarNoteRecipients(db, req.user.id, studentId || null, title, insert.insertId, date);
    res.status(201).json(rows[0]);
  })
);

// PUT /api/admin/calendar-events/:id
router.put(
  "/calendar-events/:id",
  asyncRoute(async (req, res, db) => {
    const eventId = req.params.id;
    const { rows: existingRows } = await db.query("SELECT * FROM calendar_events WHERE id = ? AND owner_id = ?", [eventId, req.user.id]);
    if (!existingRows.length) return res.status(404).json({ error: "Event not found" });

    const { title, description, date, time } = req.body || {};
    await db.query(
      `UPDATE calendar_events SET
        title = COALESCE(?, title), description = COALESCE(?, description),
        event_date = COALESCE(?, event_date), event_time = COALESCE(?, event_time)
       WHERE id = ?`,
      [title ?? null, description ?? null, date ?? null, time ?? null, eventId]
    );
    const { rows } = await db.query("SELECT * FROM calendar_events WHERE id = ?", [eventId]);
    res.json(rows[0]);
  })
);

// DELETE /api/admin/calendar-events/:id
router.delete(
  "/calendar-events/:id",
  asyncRoute(async (req, res, db) => {
    const { affectedRows } = await db.query("DELETE FROM calendar_events WHERE id = ? AND owner_id = ?", [req.params.id, req.user.id]);
    if (!affectedRows) return res.status(404).json({ error: "Event not found" });
    res.json({ success: true });
  })
);

module.exports = router;
