const express = require("express");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { requireAuth, asyncRoute } = require("../middleware/auth");
const {
  toProfileResponse,
  toRecord,
  toDocument,
  toMessage,
  toMaterial,
  toAnnouncement,
  toPaymentSummary,
  toPaymentTransaction,
  computeProgressSummary,
} = require("../utils/serializers");
const { hashPassword, verifyPassword } = require("../utils/authUtils");
const { photoUpload, cvUpload, documentUpload } = require("../utils/uploads");
const { checkFileContent, detectImageExtension } = require("../utils/fileTypeCheck");
const { attachToSessionRows } = require("../utils/contributions");
const { getSessionsInRange, getMaterialsInRange, getDocumentsInRange, getAssignmentsInRange, getNotesInRange, noteVisibility } = require("../utils/calendarQuery");
const { optimizeImageIfPossible } = require("../utils/imageOptimize");
const { createUploadGuard } = require("../utils/uploadGuard");
const { buildRecordsQuery } = require("../utils/recordsQuery");
const { createNotification } = require("../utils/notifications");
const { broadcastDirectMessage } = require("../realtime/chatSocket");
const chatCore = require("../utils/chatCore");
const { resolveWeekRange, listRecentWeeks, getCurrentWeekRange, shiftDate, formatWeekLabel } = require("../utils/weekPeriod");
const { ASSIGNMENT_WITH_SUBMISSION_SELECT, assignmentRowToApi, attachSubmissionHistories } = require("../utils/assignmentsQuery");
const { attachBatchInfo } = require("../utils/assignmentBatches");
const { attachMaterialFiles } = require("../utils/materialFiles");
const { DOCUMENT_SELECT } = require("../utils/documentsQuery");
const { documentDetailsEnabled, readDocumentDetails, uploadDocumentDetails, detailsInsertParts } = require("../utils/documentDetails");
const { teamIds } = require("../utils/groupTeam");
const { upcomingExtras } = require("../utils/upcomingExtras");
const { withAnnouncementFiles } = require("../utils/announcementFiles");
const { recordSubmission } = require("../utils/assignmentSubmit");
const { parseSubmissionUpload, removeFiles: removeSubmissionFiles } = require("../utils/submissionUploadParse");
const { submissionRateLimited } = require("../utils/assignmentLifecycle");
const { kickOutbox } = require("../utils/emailOutbox");
const { ownerOf, syncLinkedProfiles, supervisorEmailSql, memberCodeSql } = require("../utils/masterAccounts");
const { LIMITS, normalizeEmail, normalizePhone, isValidPhone, isRealDate, firstTooLong } = require("../utils/profileValidation");
const { requestEmailChange, publicBaseUrl, EmailChangeError } = require("../utils/emailChange");
const {
  NOTICE,
  BANNER,
  noticeRequiredForRole,
  hasAcceptedCurrentVersion,
  recordAcceptance,
} = require("../utils/trainingMaterialsNotice");

const activityLog = require("../utils/activityLog");
const programPlan = require("../utils/programPlan");
const router = express.Router();

router.use(requireAuth);

// Works for any role -- admin, supervisor, trainee, and designer dashboards
// all call GET/PUT /profile/me, so this is intentionally generic rather
// than four separate role-specific endpoints (see routes/admin.js -- an
// earlier /admin/me duplicated this; removed in favor of this one).
const PROFILE_SELECT = `
  SELECT
    uc.id, ${memberCodeSql("uc")} AS member_code, uc.role, uc.status, uc.must_change_password,
    uc.created_at, uc.updated_at,
    COALESCE(a.full_name, sup.full_name, st.full_name, d.full_name) AS full_name,
    COALESCE(a.email, ${supervisorEmailSql("sup")}, st.email, d.email) AS email,
    COALESCE(a.phone, sup.phone, st.phone, d.phone) AS phone,
    COALESCE(a.photo, sup.photo, st.photo, d.photo) AS photo,
    st.gender, st.date_of_birth, st.marital_status, st.address,
    st.highest_degree, st.institution, st.certifications,
    COALESCE(sup.cv_file, st.cv_file) AS cv_file,
    st.cohort_id, c.name AS cohort_name, st.current_year,
    COALESCE(sup.group_id, st.group_id) AS group_id, tg.name AS group_name,
    sup.specialization, sup.bio, sup.supervisor_type,
    COALESCE(sup.training_start_date, st.training_start_date) AS training_start_date,
    COALESCE(sup.training_duration_years, st.training_duration_years) AS training_duration_years,
    CURDATE() AS training_today
  FROM user_credentials uc
  LEFT JOIN admin_users a ON a.id = uc.id
  LEFT JOIN supervisors sup ON sup.id = uc.id
  LEFT JOIN students st ON st.id = uc.id
  LEFT JOIN designers d ON d.id = uc.id
  LEFT JOIN cohorts c ON c.id = st.cohort_id
  LEFT JOIN trainer_groups tg ON tg.id = COALESCE(sup.group_id, st.group_id)
  WHERE uc.id = ?
`;

function requireStudent(req, res, next) {
  if (req.user.role !== "trainee") {
    return res.status(403).json({ error: "This endpoint is only available to trainee accounts" });
  }
  next();
}

/** Maps a role to its 1:1 profile-extension table. */
function profileTableForRole(role) {
  if (role === "trainee") return "students";
  if (role === "supervisor") return "supervisors";
  if (role === "designer") return "designers";
  return "admin_users";
}

/** Builds a `col IN (?,?,...)` fragment + matching params for a dynamic id list. */
function inClause(ids) {
  return { sql: ids.map(() => "?").join(","), params: ids };
}

// Attaches the trainee's real supervisor_students list to a profile object
// in place. toProfileResponse/toPublicUser always set `.supervisors` to []
// for a trainee (PROFILE_SELECT has no supervisors column to parse), so
// every route that returns a trainee profile must call this or the field
// silently reads as "Unassigned" -- this bit PUT /me until fixed here,
// wiping the Supervisor(s) field from the UI the instant a trainee saved
// their profile even though nothing about their assignment had changed.
async function attachTraineeSupervisors(db, profile, userId) {
  const { rows: supRows } = await db.query(
    `SELECT sup.id, sup.full_name, sup.supervisor_type, sup.photo FROM supervisor_students ss
     JOIN supervisors sup ON sup.id = ss.supervisor_id
     WHERE ss.student_id = ? ORDER BY sup.full_name`,
    [userId]
  );
  // supervisorType ('primary' = Master Trainer, 'in_training' = ToT) is what
  // lets the Documents "Share with my ToT" picker show only real ToTs --
  // additive field, existing callers reading just .full_name are unaffected.
  profile.supervisors = supRows.map((r) => ({ id: r.id, full_name: r.full_name, supervisorType: r.supervisor_type, photo: r.photo }));
}

// Attaches the trainee's own Health & Emergency info to a profile object in
// place. Deliberately NOT part of PROFILE_SELECT/toProfileResponse -- those
// are shared by admin.js/supervisor.js/group.js to show OTHER people's
// profiles, and this data must only ever reach the trainee's own GET/PUT
// /profile/me (scoped by req.user.id from the JWT), never anyone else's view.
// Size and last-modified time of the person's CV file, for My Profile's
// Documents card ("PDF · 1.2 MB · 3 Dec 2026"). Read from disk -- nothing
// new is stored. Missing file (moved/deleted outside the app) => null.
function attachCvInfo(profile) {
  profile.cvInfo = null;
  if (!profile.cvFile || /[\\/]/.test(profile.cvFile)) return;
  try {
    const st = fs.statSync(path.join(config.uploadsDir, "cv", profile.cvFile));
    profile.cvInfo = { size: st.size, uploadedAt: st.mtime.toISOString() };
  } catch (err) {
    profile.cvInfo = null;
  }
}

async function attachTraineeHealthInfo(db, profile, userId) {
  const { rows } = await db.query(
    `SELECT medical_conditions, emergency_contact_name, emergency_contact_relationship,
            emergency_contact_phone, emergency_contact_phone_2
     FROM student_health_info WHERE student_id = ?`,
    [userId]
  );
  const h = rows[0] || {};
  profile.medicalConditions = h.medical_conditions || null;
  profile.emergencyContactName = h.emergency_contact_name || null;
  profile.emergencyContactRelationship = h.emergency_contact_relationship || null;
  profile.emergencyContactPhone = h.emergency_contact_phone || null;
  profile.emergencyContactPhone2 = h.emergency_contact_phone_2 || null;
}

// GET /api/profile/me
router.get(
  "/me",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(PROFILE_SELECT, [req.user.id]);
    if (!rows.length) return res.status(404).json({ error: "Profile not found" });

    const profile = toProfileResponse(rows[0]);
    if (req.user.role === "trainee") {
      await attachTraineeSupervisors(db, profile, req.user.id);
      await attachTraineeHealthInfo(db, profile, req.user.id);
    }
    attachCvInfo(profile);

    // Every dashboard (Admin/MT/ToT/Trainee/Designer) already calls this
    // endpoint once on load -- the same hook point must_change_password
    // already uses to force a redirect before the dashboard is usable, so
    // this is where the Training Materials Notice gate is decided too.
    // Server-computed on every call (never cached/trusted from the
    // frontend): covers an existing pre-feature account, a new signup, an
    // account reactivated after being suspended, and a version bump,
    // identically, with no separate code path for any of them.
    profile.needsTrainingMaterialsNotice = noticeRequiredForRole(req.user.role)
      ? !(await hasAcceptedCurrentVersion(db, req.user.id))
      : false;

    res.json(profile);
  })
);

// ---- Training Materials Usage & Distribution Notice -----------------------
// Works for any authenticated role (same "generic, not four role-specific
// copies" reasoning as GET/PUT /me above) -- Admin/Designer simply never
// call POST .../accept because their own dashboards never show the modal
// that would call it; nothing here needs to reject them specially.

// GET /api/profile/training-materials-notice -- the exact bilingual text +
// current version, for both the one-time modal and the permanent
// dashboard's read-only "Read Usage Notice" reopen (same content, no
// drift, and no second acceptance record created by a GET).
router.get(
  "/training-materials-notice",
  asyncRoute(async (req, res) => {
    res.json(NOTICE);
  })
);

// GET /api/profile/training-materials-notice/banner -- the shorter
// permanent-dashboard-banner copy, kept as a separate endpoint from the
// full notice above so the frontend never has to duplicate either text.
router.get(
  "/training-materials-notice/banner",
  asyncRoute(async (req, res) => {
    res.json(BANNER);
  })
);

// POST /api/profile/training-materials-notice/accept -- records
// acceptance for the CALLER (req.user.id from the verified JWT, never a
// client-supplied id) against the server's own CURRENT_VERSION constant
// (never a client-supplied version string) with a server-generated
// timestamp (DEFAULT CURRENT_TIMESTAMP) -- nothing about who/what/when is
// ever trusted from the request body. A duplicate submit (double-click,
// retry) is a silent no-op, not an error, via the table's UNIQUE
// constraint + recordAcceptance()'s own ER_DUP_ENTRY handling.
router.post(
  "/training-materials-notice/accept",
  asyncRoute(async (req, res, db) => {
    await recordAcceptance(db, req.user.id, { ipAddress: req.ip, userAgent: req.headers["user-agent"] });
    res.json({ accepted: true, version: NOTICE.version });
  })
);

// PUT /api/profile/me — only self-editable fields. member_code, role,
// status, cohort, currentYear, and supervisor assignments are
// admin/supervisor-managed, not editable here.
//
// Not editable here either (My Profile phase 1):
//  - Training Information (Start Date / Duration): read-only for the person
//    themself in every role. A Master Trainer sets it for the ToTs and
//    trainees of their Group (PATCH /api/master-trainer/{tots|trainees}/
//    :id/training), Admin for anyone (PUT /api/admin/users/:id). Values
//    sent here are ignored, never applied -- older pages still send them.
//  - Email: it is where Forgot Password sends its code, so it changes only
//    through POST /api/profile/email-change (current password + a link
//    sent to the new address). Sending the CURRENT email back is fine (every
//    form does); a different one is refused with code
//    'email_change_requires_verification' and nothing is saved.
router.put(
  "/me",
  asyncRoute(async (req, res, db) => {
    const body = req.body || {};
    const {
      full_name,
      email,
      gender,
      dateOfBirth,
      maritalStatus,
      phone,
      address,
      highestDegree,
      institution,
      bio,
      specialization,
      medicalConditions,
      emergencyContactName,
      emergencyContactRelationship,
      emergencyContactPhone,
      emergencyContactPhone2,
    } = body;

    const table = profileTableForRole(req.user.role);
    const isStudent = table === "students";
    const isSupervisor = table === "supervisors";
    const trimOrNull = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim());

    // Required fields, reported together so the person sees every gap at
    // once: Full name everywhere, plus the trainee's Health & Emergency
    // subset (name/relationship/phone).
    const missingFields = [];
    if (!full_name || !String(full_name).trim()) missingFields.push("Full name");
    if (isStudent) {
      if (!trimOrNull(emergencyContactName)) missingFields.push("Emergency contact name");
      if (!trimOrNull(emergencyContactRelationship)) missingFields.push("Relationship");
      if (!trimOrNull(emergencyContactPhone)) missingFields.push("Phone number");
    }
    if (missingFields.length) {
      if (!isStudent && !isSupervisor) return res.status(400).json({ error: "Full name is required", missingFields });
      return res.status(400).json({ error: "Please complete your My Profile information before saving.", missingFields });
    }

    // Format and length -- all checked before any write, so a refused save
    // never partially applies.
    const tooLong = firstTooLong([
      ["Full name", full_name, LIMITS.fullName],
      ["Phone", phone, LIMITS.phone],
      ["Specialization", isSupervisor ? specialization : undefined, LIMITS.specialization],
      ["Professional summary", isSupervisor ? bio : undefined, LIMITS.bio],
      ["Address", isStudent ? address : undefined, LIMITS.address],
      ["Highest degree", isStudent ? highestDegree : undefined, LIMITS.highestDegree],
      ["Institution", isStudent ? institution : undefined, LIMITS.institution],
      ["Sex", isStudent ? gender : undefined, 20],
      ["Marital status", isStudent ? maritalStatus : undefined, 30],
      ["Medical conditions", isStudent ? medicalConditions : undefined, LIMITS.medicalConditions],
      ["Emergency contact name", isStudent ? emergencyContactName : undefined, LIMITS.emergencyName],
      ["Relationship", isStudent ? emergencyContactRelationship : undefined, LIMITS.relationship],
    ]);
    if (tooLong) return res.status(400).json({ error: tooLong });

    // A Master Trainer working in one of their extra Group accounts
    // (migration 044) edits the ONE profile of the person -- their main
    // account -- and every Group account then mirrors it.
    const profileId = isSupervisor ? await ownerOf(db, req.user.id) : req.user.id;

    // Phone format is checked only for a value the person actually changed:
    // numbers saved before this check existed (free text) must not block an
    // unrelated save. Arabic-Indic digits are accepted and stored as 0-9.
    const { rows: curRows } = await db.query(`SELECT email, phone FROM ${table} WHERE id = ?`, [profileId]);
    const current = curRows[0] || {};
    let currentHealth = {};
    if (isStudent) {
      const { rows: h } = await db.query("SELECT emergency_contact_phone, emergency_contact_phone_2 FROM student_health_info WHERE student_id = ?", [req.user.id]);
      currentHealth = h[0] || {};
    }
    const changedPhoneInvalid = (value, stored) =>
      normalizePhone(value) !== normalizePhone(stored) && !isValidPhone(value);
    if (changedPhoneInvalid(phone, current.phone)) return res.status(400).json({ error: "Enter a valid phone number (digits, spaces, + - ( ) only)", field: "phone" });
    if (isStudent) {
      if (changedPhoneInvalid(emergencyContactPhone, currentHealth.emergency_contact_phone)) return res.status(400).json({ error: "Enter a valid emergency contact phone number", field: "emergencyContactPhone" });
      if (changedPhoneInvalid(emergencyContactPhone2, currentHealth.emergency_contact_phone_2)) return res.status(400).json({ error: "Enter a valid alternate phone number", field: "emergencyContactPhone2" });
      if (trimOrNull(dateOfBirth) && !isRealDate(dateOfBirth)) return res.status(400).json({ error: "Date of birth must be a valid date (YYYY-MM-DD)", field: "dateOfBirth" });
    }

    if (email !== undefined) {
      if (normalizeEmail(email) !== normalizeEmail(current.email)) {
        return res.status(409).json({
          error: "To change your email, use Change email: it asks for your current password and sends a confirmation link to the new address.",
          code: "email_change_requires_verification",
          field: "email",
        });
      }
    }

    if (isStudent) {
      await db.query(
        `UPDATE students SET
          full_name = ?, gender = ?, date_of_birth = ?, marital_status = ?,
          phone = ?, address = ?, highest_degree = ?, institution = ?,
          updated_at = NOW()
         WHERE id = ?`,
        [
          String(full_name).trim(),
          trimOrNull(gender),
          trimOrNull(dateOfBirth),
          trimOrNull(maritalStatus),
          normalizePhone(phone),
          trimOrNull(address),
          trimOrNull(highestDegree),
          trimOrNull(institution),
          req.user.id,
        ]
      );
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
          req.user.id,
          trimOrNull(medicalConditions),
          String(emergencyContactName).trim(),
          String(emergencyContactRelationship).trim(),
          normalizePhone(emergencyContactPhone),
          normalizePhone(emergencyContactPhone2),
        ]
      );
    } else if (isSupervisor) {
      await db.query(
        `UPDATE supervisors SET full_name = ?, phone = ?, bio = ?, specialization = ?, updated_at = NOW() WHERE id = ?`,
        [String(full_name).trim(), normalizePhone(phone), trimOrNull(bio), trimOrNull(specialization), profileId]
      );
      await syncLinkedProfiles(db, profileId);
    } else {
      await db.query(`UPDATE ${table} SET full_name = ?, phone = ?, updated_at = NOW() WHERE id = ?`, [
        String(full_name).trim(),
        normalizePhone(phone),
        req.user.id,
      ]);
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'profile_updated', ?, ?)",
      [req.user.id, table, profileId]
    );

    const { rows } = await db.query(PROFILE_SELECT, [req.user.id]);
    const profile = toProfileResponse(rows[0]);
    if (req.user.role === "trainee") {
      await attachTraineeSupervisors(db, profile, req.user.id);
      await attachTraineeHealthInfo(db, profile, req.user.id);
    }
    attachCvInfo(profile);
    res.json(profile);
  })
);

// POST /api/profile/email-change  { newEmail, currentPassword }
// Step 1 of changing your email (see utils/emailChange.js): checks the
// password and the address, then emails a confirmation link to the NEW
// address. The account's email is unchanged until that link is opened
// (POST /api/auth/confirm-email-change).
router.post(
  "/email-change",
  asyncRoute(async (req, res, db) => {
    const { newEmail, currentPassword } = req.body || {};
    try {
      const result = await requestEmailChange(db, {
        userId: req.user.id,
        role: req.user.role,
        newEmail,
        currentPassword,
        baseUrl: publicBaseUrl(req),
      });
      res.json(result);
    } catch (err) {
      if (err instanceof EmailChangeError) return res.status(err.status).json({ error: err.message, code: err.code });
      throw err;
    }
  })
);

// POST /api/profile/change-password  { currentPassword, newPassword }
// (Also available at /api/auth/change-password -- kept here too since the
// existing dashboards already call this path.)
router.post(
  "/change-password",
  asyncRoute(async (req, res, db) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "Current and new password are required" });
    }
    if (String(newPassword).length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters" });
    }

    const { rows } = await db.query("SELECT password_hash FROM user_credentials WHERE id = ?", [req.user.id]);
    if (!(await verifyPassword(currentPassword, rows[0].password_hash))) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    const newHash = await hashPassword(newPassword);
    await db.query(
      "UPDATE user_credentials SET password_hash = ?, must_change_password = FALSE, updated_at = NOW() WHERE id = ?",
      [newHash, req.user.id]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'password_changed', 'user_credentials', ?)",
      [req.user.id, req.user.id]
    );

    res.json({ success: true, message: "Password updated successfully" });
  })
);

// A replaced photo/CV file is deleted from disk only once NO profile row of
// any role points at it any more. A Master Trainer's Group accounts share
// their owner's file (syncLinkedProfiles), so the name alone never proves a
// file is unused -- this is checked after the new file is saved and synced.
const FILE_COLUMNS = {
  photos: [["students", "photo"], ["supervisors", "photo"], ["admin_users", "photo"], ["designers", "photo"]],
  cv: [["students", "cv_file"], ["supervisors", "cv_file"]],
};
async function profileFileStillUsed(db, subfolder, filename) {
  for (const [table, column] of FILE_COLUMNS[subfolder]) {
    const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`, [filename]);
    if (rows.length) return true;
  }
  return false;
}
async function removeReplacedProfileFile(db, subfolder, filename) {
  if (!filename || filename.includes("/") || filename.includes("\\")) return;
  if (await profileFileStillUsed(db, subfolder, filename)) return;
  fs.unlink(path.join(config.uploadsDir, subfolder, filename), (err) => {
    if (err && err.code !== "ENOENT") console.error(`Failed to delete previous ${subfolder} file:`, err);
  });
}

// POST /api/profile/photo  (multipart, field "photo") -- any role
// (requireAuth already runs for the whole router.)
router.post("/photo", (req, res) => {
  photoUpload.single("photo")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No photo uploaded" });
    let saved = false; // once the row points at the new file it must stay on disk
    // Everything after multer is async work against disk and the database.
    // It used to run unguarded inside this callback, where Express can't
    // see a rejected promise -- a DB error left the request hanging with no
    // response at all. Any failure now answers 500 and removes the new file.
    try {
      const check = checkFileContent(req.file.path, ["image"]);
      if (!check.safe) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: check.reason });
      }

      // Same reasoning as CVs (see POST /cv below): the stored extension came
      // from the client-supplied original filename, not from the content
      // check above -- a real JPEG uploaded as "photo.jpg.exe" would
      // otherwise be saved to disk, and served back on download, as a .exe
      // file. Content is now confirmed to genuinely be an image; force the
      // extension that actually matches it (jpg/png/gif/webp), independent
      // of what the client claimed.
      let photoFilename = req.file.filename;
      const realExt = detectImageExtension(req.file.path);
      if (realExt && path.extname(photoFilename).toLowerCase() !== realExt) {
        const renamed = `${path.basename(photoFilename, path.extname(photoFilename))}${realExt}`;
        fs.renameSync(req.file.path, path.join(path.dirname(req.file.path), renamed));
        photoFilename = renamed;
        req.file.path = path.join(path.dirname(req.file.path), renamed);
      }

      try {
        await optimizeImageIfPossible(req.file.path, { maxDimension: 500 });
      } catch (optErr) {
        // Nice-to-have only: the validated original is still servable.
        console.error("[profile] photo optimization failed, keeping original:", optErr.message);
      }

      const table = profileTableForRole(req.user.role);
      const { pool } = require("../db");
      // One photo per person: a Master Trainer Group account sets its owner's
      // (migration 044), mirrored to every Group account.
      const photoOwnerId = table === "supervisors" ? await ownerOf(pool, req.user.id) : req.user.id;
      const { rows: prevRows } = await pool.query(`SELECT photo FROM ${table} WHERE id = ?`, [photoOwnerId]);
      await pool.query(`UPDATE ${table} SET photo = ?, updated_at = NOW() WHERE id = ?`, [photoFilename, photoOwnerId]);
      saved = true;
      if (table === "supervisors") await syncLinkedProfiles(pool, photoOwnerId);
      const previousPhoto = prevRows[0] && prevRows[0].photo;
      if (previousPhoto && previousPhoto !== photoFilename) await removeReplacedProfileFile(pool, "photos", previousPhoto);

      res.json({ success: true, photo: photoFilename });
    } catch (e) {
      console.error("[profile] photo upload failed:", e);
      if (!saved && req.file && req.file.path) fs.unlink(req.file.path, () => {});
      if (!res.headersSent) res.status(500).json({ error: "Could not save your photo. Please try again." });
    }
  });
});

// POST /api/profile/cv  (multipart, field "cv") -- Trainees and Supervisors
// (Master Trainer/ToT) only; a CV isn't a meaningful concept for Admin/Designer.
router.post("/cv", (req, res, next) => {
  if (req.user.role !== "trainee" && req.user.role !== "supervisor") {
    return res.status(403).json({ error: "This endpoint is only available to trainee and supervisor accounts" });
  }
  next();
}, (req, res) => {
  cvUpload.single("cv")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No CV uploaded" });
    let savedPath = req.file.path;
    let saved = false;
    try {
      const check = checkFileContent(req.file.path, ["pdf"]);
      if (!check.safe) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: check.reason });
      }

      // The stored filename's extension came from the client-supplied
      // original filename (see makeDiskStorage in utils/uploads.js), not from
      // the content check above -- a real PDF uploaded as "resume.pdf.exe"
      // would otherwise be saved to disk (and served back) with a ".exe"
      // name. Content is now confirmed to genuinely be a PDF, so force the
      // one extension this route ever accepts, independent of what the
      // client claimed.
      let cvFilename = req.file.filename;
      if (path.extname(cvFilename).toLowerCase() !== ".pdf") {
        const renamed = `${path.basename(cvFilename, path.extname(cvFilename))}.pdf`;
        savedPath = path.join(path.dirname(req.file.path), renamed);
        fs.renameSync(req.file.path, savedPath);
        cvFilename = renamed;
      }

      const table = req.user.role === "trainee" ? "students" : "supervisors";
      const { pool } = require("../db");
      const cvOwnerId = table === "supervisors" ? await ownerOf(pool, req.user.id) : req.user.id;
      const { rows: prevRows } = await pool.query(`SELECT cv_file FROM ${table} WHERE id = ?`, [cvOwnerId]);
      await pool.query(`UPDATE ${table} SET cv_file = ?, updated_at = NOW() WHERE id = ?`, [cvFilename, cvOwnerId]);
      saved = true;
      if (table === "supervisors") await syncLinkedProfiles(pool, cvOwnerId);
      const previousCv = prevRows[0] && prevRows[0].cv_file;
      if (previousCv && previousCv !== cvFilename) await removeReplacedProfileFile(pool, "cv", previousCv);

      const info = { cvFile: cvFilename };
      attachCvInfo(info);
      res.json({ success: true, cvFile: cvFilename, cvInfo: info.cvInfo });
    } catch (e) {
      console.error("[profile] CV upload failed:", e);
      if (!saved && savedPath) fs.unlink(savedPath, () => {});
      if (!res.headersSent) res.status(500).json({ error: "Could not save your CV. Please try again." });
    }
  });
});

// DELETE /api/profile/photo, DELETE /api/profile/cv -- remove your OWN
// photo / CV (never anyone else's: the row is always the caller's, or for a
// Master Trainer Group account its owner's, exactly like the upload routes).
// The column is cleared (and mirrored to Group accounts) first; the file on
// disk is then removed only if no other profile row still points at it.
async function removeOwnProfileFile(req, res, db, { subfolder, column, tables }) {
  const table = tables[req.user.role];
  if (!table) return res.status(403).json({ error: "Not available for this account" });
  const ownerId = table === "supervisors" ? await ownerOf(db, req.user.id) : req.user.id;
  const { rows } = await db.query(`SELECT ${column} AS f FROM ${table} WHERE id = ?`, [ownerId]);
  const current = rows[0] && rows[0].f;
  if (!current) return res.json({ success: true, removed: false });
  await db.query(`UPDATE ${table} SET ${column} = NULL, updated_at = NOW() WHERE id = ?`, [ownerId]);
  if (table === "supervisors") await syncLinkedProfiles(db, ownerId);
  await db.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, ?, ?, ?, ?)",
    [req.user.id, `profile_${column}_removed`, table, ownerId, JSON.stringify({ [column]: current })]
  );
  // asyncRoute sends the response only after COMMIT, so on "finish" the
  // cleared rows are durable; the shared-use check then runs on the pool.
  // A rolled-back request never reaches this, and its file stays.
  res.on("finish", () => {
    if (res.statusCode !== 200) return;
    const { pool } = require("../db");
    removeReplacedProfileFile(pool, subfolder, current).catch((e) => console.error("[profile] file cleanup failed:", e));
  });
  res.json({ success: true, removed: true });
}

router.delete(
  "/photo",
  asyncRoute((req, res, db) =>
    removeOwnProfileFile(req, res, db, {
      subfolder: "photos",
      column: "photo",
      tables: { trainee: "students", supervisor: "supervisors", admin: "admin_users", designer: "designers" },
    })
  )
);

router.delete(
  "/cv",
  asyncRoute((req, res, db) =>
    removeOwnProfileFile(req, res, db, { subfolder: "cv", column: "cv_file", tables: { trainee: "students", supervisor: "supervisors" } })
  )
);

// ---- Trainee Sub-resources -------------------------------------------

// POST /api/profile/records/:id/submission  (multipart, field "submission")
// The one previously-missing piece: a trainee submitting a file back for
// an assignment. :id is the assignment's real id in the `assignments`
// table (matches what /profile/records already returns for recordType
// === 'assignment'). Also flips the assignment's own status to
// 'submitted' so the supervisor sees it without any extra polling.
router.post("/records/:id/submission", requireStudent, async (req, res) => {
  // One file (field "submission") or up to 10 (field "submissions"),
  // utils/submissionUploadParse.js; every file passes the same checks.
  const parsed = await parseSubmissionUpload(req, res);
  if (parsed.error) return res.status(parsed.status || 400).json({ error: parsed.error });
  const files = parsed.files;
  if (submissionRateLimited(req.user.id)) {
    removeSubmissionFiles(files);
    return res.status(429).json({ error: "Too many submissions -- please wait a minute and try again" });
  }

  const assignmentId = Number(req.params.id);
  if (!Number.isInteger(assignmentId) || assignmentId <= 0) {
    removeSubmissionFiles(files);
    return res.status(404).json({ error: "Assignment not found" });
  }
  const { getRequestClient, commitAndRelease, rollbackAndRelease } = require("../db");
  let db;
  try {
    // One transaction with the assignment row locked: parallel requests
    // for the same assignment (double-click, retry, two tabs) run one
    // after another, and the second sees the first one's attempt
    // (utils/assignmentSubmit.js decides what happens then).
    db = await getRequestClient();
    const { rows: assignmentRows } = await db.query(
      "SELECT id, student_id, supervisor_id, title, due_date FROM assignments WHERE id = ? FOR UPDATE",
      [assignmentId]
    );
    let result;
    if (!assignmentRows.length) {
      result = { status: 404, keepFile: false, body: { error: "Assignment not found" } };
    } else if (String(assignmentRows[0].student_id) !== String(req.user.id)) {
      result = { status: 403, keepFile: false, body: { error: "This assignment doesn't belong to you" } };
    } else {
      const { rows: studentRows } = await db.query("SELECT full_name FROM students WHERE id = ?", [req.user.id]);
      result = await recordSubmission(db, {
        assignment: assignmentRows[0],
        files,
        notes: req.body && req.body.notes ? String(req.body.notes).slice(0, 5000) : null,
        studentId: req.user.id,
        submitterName: (studentRows[0] && studentRows[0].full_name) || "A trainee",
      });
    }
    await commitAndRelease(db);
    db = null;
    if (!result.keepFile) removeSubmissionFiles(files);
    if (result.status === 201) kickOutbox();
    res.status(result.status).json(result.body);
  } catch (e) {
    if (db) await rollbackAndRelease(db);
    removeSubmissionFiles(files);
    console.error("[assignments] trainee submission failed:", e);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/profile/records?type=attendance
router.get(
  "/records",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { type, supervisorId } = req.query;
    const rq = buildRecordsQuery(req.user.id, type);
    let { sql, params } = rq;
    if (supervisorId) {
      // Wrap the UNION query and filter by supervisor -- keeps
      // buildRecordsQuery() itself untouched for the other callers
      // (supervisor.js) that don't need this filter. Re-apply ORDER BY
      // on the outer query since ordering inside a subquery isn't
      // guaranteed to survive without it. MySQL's default DESC already
      // sorts NULL record_date last, same as Postgres's DESC NULLS LAST.
      sql = `SELECT * FROM (${sql}) AS filtered WHERE supervisor_id = ? ORDER BY record_date DESC`;
      params = [...params, supervisorId];
    }
    const { rows } = await db.query(sql, params);

    // Attach supervisor names (the UNION query only carries supervisor_id)
    const supIds = [...new Set(rows.map((r) => r.supervisor_id).filter((x) => x != null))];
    const names = {};
    if (supIds.length) {
      const { sql: idSql, params: idParams } = inClause(supIds);
      const { rows: supRows } = await db.query(`SELECT id, full_name FROM supervisors WHERE id IN (${idSql})`, idParams);
      supRows.forEach((r) => (names[r.id] = r.full_name));
    }

    // Each session row names who actually delivered it -- several trainers
    // for a multi-trainer day (migration 040).
    const recordItems = rows.map((r) => toRecord({ ...r, supervisor_name: names[r.supervisor_id] }));
    res.json({ records: await attachToSessionRows(db, recordItems, (r) => (["training_session", "supervision_session", "hour_session"].includes(r.recordType) ? r.id : null)) });
  })
);

// GET /api/profile/weekly-notes?week=YYYY-MM-DD -- the dashboards' "Notes
// this week" box (public/scripts/weekly-notes.js): every note written TO
// this person during one Friday->Thursday week (see weekPeriod.js), newest
// first --
//   * trainee: trainer notes (supervisor_notes, by when they were posted)
//     + notes on their assignments;
//   * ToT / Master Trainer: notes on the assignments sent TO them
//     (recipient_supervisor_id); a Master Trainer also gets their Group's
//     ToTs' Calendar notes.
// Assignment notes = "changes requested" on a returned attempt and feedback
// on a graded one (assignment_submissions, by graded_at). Read-only;
// nothing is deleted when a week ends -- an older week is one ?week= away.
// Plus the note sent WITH an assignment (migration 052, by trainer_note_at),
// and Calendar notes written for them (calendar_events, by when they were
// posted; same visibility rule as the Calendar -- calendarQuery.noteVisibility).
// Any date is snapped back to its own week's Friday.
router.get(
  "/weekly-notes",
  asyncRoute(async (req, res, db) => {
    const isTrainee = req.user.role === "trainee";
    if (!isTrainee && req.user.role !== "supervisor") {
      return res.status(403).json({ error: "Notes are only available to trainees and trainers" });
    }
    const current = await getCurrentWeekRange(db);
    let { weekStart } = await resolveWeekRange(db, req.query.week);
    const wd = new Date(weekStart + "T00:00:00Z").getUTCDay(); // Fri = 5
    weekStart = shiftDate(weekStart, -((wd - 5 + 7) % 7));
    if (weekStart > current.weekStart) weekStart = current.weekStart;
    const weekEnd = shiftDate(weekStart, 7);

    const { rows: trainerRows } = isTrainee
      ? await db.query(
          `SELECT n.id, n.content, n.created_at, n.attachment_original_name, sup.full_name AS by_name
             FROM supervisor_notes n LEFT JOIN supervisors sup ON sup.id = n.supervisor_id
            WHERE n.student_id = ? AND n.created_at >= ? AND n.created_at < ?`,
          [req.user.id, weekStart, weekEnd]
        )
      : { rows: [] };
    // By the assignment's own recipient (not the attempt's submitter
    // column), the same rule the assignment lists use.
    const { rows: asgRows } = await db.query(
      `SELECT sub.id, sub.assignment_id, sub.status, sub.feedback, sub.score, sub.graded_at,
              a.title, a.max_score, sup.full_name AS by_name
         FROM assignment_submissions sub
         JOIN assignments a ON a.id = sub.assignment_id
         LEFT JOIN supervisors sup ON sup.id = sub.graded_by
        WHERE ${isTrainee ? "a.student_id" : "a.recipient_supervisor_id"} = ?
          AND sub.status IN ('returned', 'graded')
          AND sub.feedback IS NOT NULL AND TRIM(sub.feedback) <> ''
          AND sub.graded_at >= ? AND sub.graded_at < ?`,
      [req.user.id, weekStart, weekEnd]
    );

    const { schemaFeatures } = require("../utils/assignmentLifecycle");
    const { rows: sentRows } = (await schemaFeatures(db)).note
      ? await db.query(
          `SELECT a.id, a.title, a.trainer_note, a.trainer_note_at, sup.full_name AS by_name
             FROM assignments a LEFT JOIN supervisors sup ON sup.id = a.supervisor_id
            WHERE ${isTrainee ? "a.student_id" : "a.recipient_supervisor_id"} = ?
              AND a.trainer_note IS NOT NULL AND TRIM(a.trainer_note) <> ''
              AND a.trainer_note_at >= ? AND a.trainer_note_at < ?`,
          [req.user.id, weekStart, weekEnd]
        )
      : { rows: [] };

    // Calendar notes -- never the reader's own notes:
    //   * trainee: what noteVisibility shows them;
    //   * ToT: their Group's Master Trainers' notes (noteVisibility);
    //   * Master Trainer: the notes their own Group's ToTs wrote (a subset of
    //     what the Master Trainer's Calendar already shows: every note of the
    //     Group). No Group -> none, same as that Calendar.
    // A note belongs to the week it was posted in AND the week of its own
    // day, so a note written last week for a day this week is shown this
    // week too (one row either way).
    let calRows = [];
    const { rows: me } = isTrainee ? { rows: [] } : await db.query("SELECT supervisor_type, group_id FROM supervisors WHERE id = ?", [req.user.id]);
    let vis = null;
    if (isTrainee) vis = noteVisibility({ kind: "student", id: req.user.id });
    else if (me.length && me[0].supervisor_type === "in_training") vis = noteVisibility({ kind: "tot", id: req.user.id });
    else if (me.length && me[0].supervisor_type === "primary" && me[0].group_id != null) {
      vis = {
        where: "ce.owner_id IN (SELECT t.id FROM supervisors t WHERE t.group_id = ? AND t.supervisor_type = 'in_training')",
        params: [me[0].group_id],
      };
    }
    if (vis) {
      ({ rows: calRows } = await db.query(
        `SELECT ce.id, ce.title, ce.description, ce.event_date, ce.event_time, ce.created_at, ce.student_id,
                w.full_name AS by_name, st.full_name AS for_name
           FROM calendar_events ce
           LEFT JOIN supervisors w ON w.id = ce.owner_id
           LEFT JOIN students st ON st.id = ce.student_id
          WHERE ${vis.where} AND ce.owner_id <> ?
            AND ((ce.created_at >= ? AND ce.created_at < ?) OR (ce.event_date >= ? AND ce.event_date < ?))`,
        [...vis.params, req.user.id, weekStart, weekEnd, weekStart, weekEnd]
      ));
    }

    const notes = [
      ...calRows.map((r) => ({
        kind: "calendar",
        id: r.id,
        by: r.by_name || null,
        title: r.title || "Note",
        text: r.description || "",
        at: r.created_at,
        noteDate: r.event_date ? String(r.event_date).slice(0, 10) : null,
        noteTime: r.event_time ? String(r.event_time).slice(0, 5) : null,
        forOne: r.student_id != null,
        // Only a trainer reads who a one-trainee note is for (a trainee's
        // own note is simply theirs).
        forName: !isTrainee && r.student_id != null ? r.for_name || null : null,
      })),
      ...sentRows.map((r) => ({
        kind: "assignment",
        id: r.id,
        by: r.by_name || null,
        text: r.trainer_note,
        at: r.trainer_note_at,
        assignmentId: r.id,
        assignmentTitle: r.title || null,
      })),
      ...trainerRows.map((r) => ({
        kind: "trainer",
        id: r.id,
        by: r.by_name || null,
        text: r.content || "",
        at: r.created_at,
        attachmentName: r.attachment_original_name || null,
      })),
      ...asgRows.map((r) => ({
        kind: r.status === "returned" ? "revision" : "feedback",
        id: r.id,
        by: r.by_name || null,
        text: r.feedback,
        at: r.graded_at,
        assignmentId: r.assignment_id,
        assignmentTitle: r.title || null,
        score: r.status === "graded" && r.score != null ? Number(r.score) : null,
        maxScore: r.max_score != null ? Number(r.max_score) : null,
      })),
    ].sort((x, y) => String(y.at).localeCompare(String(x.at)) || y.id - x.id);

    res.set("Cache-Control", "no-store");
    res.json({
      weekStart,
      weekEnd,
      label: formatWeekLabel(weekStart, weekEnd),
      isCurrentWeek: weekStart === current.weekStart,
      previousWeek: shiftDate(weekStart, -7),
      nextWeek: weekStart === current.weekStart ? null : shiftDate(weekStart, 7),
      notes,
    });
  })
);

// GET /api/profile/progress
router.get(
  "/progress",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    res.json(await computeProgressSummary(db, req.user.id));
  })
);

// GET /api/profile/program-plan -- this Trainee's own progress on their
// Group's Program Plan (migration 053, utils/programPlan.js): the same
// numbers their Master Trainer sees for them, and nothing about anyone else.
// Always the caller's own row and own Group -- no id is taken from the request.
router.get(
  "/program-plan",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    res.set("Cache-Control", "no-store");
    if (!(await programPlan.hasPlanTable(db))) return res.json({ supported: false });
    const { rows } = await db.query("SELECT group_id FROM students WHERE id = ?", [req.user.id]);
    if (!rows.length || !rows[0].group_id) return res.json({ supported: true, noGroup: true });
    const r = await programPlan.personPlanProgress(db, Number(rows[0].group_id), "trainee", req.user.id);
    if (!r) return res.json({ supported: true, noGroup: true });
    res.json(programPlan.selfView(r));
  })
);

// GET /api/profile/hour-types -- active hour types only, any authenticated
// role (every dashboard that logs a session/hour-adjustment or displays
// an hours KPI needs this list; only Admin can create/edit them, via
// GET/POST/PATCH /admin/hour-types in admin.js). Lives here rather than a
// new top-level route because profile.js is already the one router every
// role reaches through the same requireAuth-only gate.
router.get(
  "/hour-types",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT code, label, is_primary FROM hour_types WHERE is_active = 1 ORDER BY sort_order ASC"
    );
    res.json({ hourTypes: rows });
  })
);

// GET /api/profile/excuse-reasons -- active excuse reasons only, any
// authenticated role. Same "lives in the shared profile router" reasoning
// as GET /hour-types above -- both a ToT/Master Trainer recording
// Attendance and (eventually) a trainee viewing why they were marked
// Excused need this list. See migration 024.
router.get(
  "/excuse-reasons",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT code, label FROM excuse_reasons WHERE is_active = 1 ORDER BY sort_order ASC"
    );
    res.json({ excuseReasons: rows });
  })
);

// GET /api/profile/milestones -- this Trainee's own progress against every
// active milestone. Mirrors supervisor.js's GET
// /students/:studentId/milestones exactly (LEFT JOIN so an untouched
// milestone still appears, as not_started, rather than being silently
// missing) -- that route already gave a Trainer this per-trainee view;
// this is the same thing for the Trainee looking at their own record,
// which had no endpoint at all before. Read-only: marking progress stays
// the Trainer's action, on supervisor.js.
router.get(
  "/milestones",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT tm.id AS milestone_id, tm.code, tm.name_en, tm.name_ar, tm.sort_order,
              COALESCE(tmp.status, 'not_started') AS status, tmp.completed_at, tmp.notes, tmp.updated_at
         FROM training_milestones tm
         LEFT JOIN trainee_milestone_progress tmp ON tmp.milestone_id = tm.id AND tmp.student_id = ?
        WHERE tm.is_active = TRUE
        ORDER BY tm.sort_order ASC`,
      [req.user.id]
    );
    // Previously only ever computed as a Group-wide aggregate
    // (Mastertrainer.js's /milestones), never for one Trainee.
    const completedCount = rows.filter((r) => r.status === "completed").length;
    res.json({
      milestones: rows,
      completionPct: rows.length > 0 ? Math.round((completedCount / rows.length) * 1000) / 10 : null,
    });
  })
);

// GET /api/profile/documents
router.get(
  "/documents",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { supervisorId } = req.query;
    const params = [req.user.id, req.user.id, req.user.id];
    let filter = "";
    if (supervisorId) {
      params.push(supervisorId);
      filter = `AND d.uploaded_by = ?`;
    }
    const { rows } = await db.query(
      `${DOCUMENT_SELECT}
       WHERE (
         d.student_id = ?
         OR (d.student_id IS NULL AND d.group_id = (SELECT group_id FROM students WHERE id = ?) AND d.approval_status = 'approved')
         OR d.uploaded_by = ?
       )
         ${filter} ORDER BY d.created_at DESC LIMIT 500`,
      params
    );
    res.json({
      documents: rows.map((r) => ({ ...toDocument(r), canManage: Number(r.uploaded_by) === Number(req.user.id) })),
    });
  })
);

// POST /api/profile/documents -- Trainee-only upload. The uploader is
// always the authenticated trainee (req.user.id); the only client input
// that matters for authorization is `shareWith`, and even that is resolved
// against the trainee's own real relationships (their own group_id, their
// own supervisor_students row) -- never a client-supplied group/supervisor
// id. A trainee may only target their own Group or their own ToT, never an
// arbitrary trainee, an arbitrary supervisor, or a Master Trainer directly.
// Own guard instance, keyed by the trainee's own id -- independent of
// every other feature's upload guard.
const profileDocumentsUploadGuard = createUploadGuard();

async function findDocumentByIdempotencyKey(pool, idempotencyKey) {
  if (!idempotencyKey) return null;
  const { rows } = await pool.query("SELECT * FROM documents WHERE idempotency_key = ?", [idempotencyKey]);
  return rows[0] || null;
}

router.post("/documents", requireStudent, (req, res) => {
  if (!profileDocumentsUploadGuard.markStarted(req.user.id)) {
    return res.status(409).json({ error: "Upload already in progress." });
  }
  documentUpload.single("document")(req, res, async (err) => {
    if (err) {
      profileDocumentsUploadGuard.markFinished(req.user.id);
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "File is too large." });
      }
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      profileDocumentsUploadGuard.markFinished(req.user.id);
      return res.status(400).json({ error: "No file uploaded" });
    }

    const cleanup = () => fs.unlink(req.file.path, () => {});

    const check = checkFileContent(req.file.path, ["pdf", "office", "image"]);
    if (!check.safe) {
      cleanup();
      profileDocumentsUploadGuard.markFinished(req.user.id);
      return res.status(400).json({ error: check.reason });
    }

    const { shareWith, totId, idempotencyKey } = req.body || {};
    if (shareWith !== "group" && shareWith !== "tot") {
      cleanup();
      profileDocumentsUploadGuard.markFinished(req.user.id);
      return res.status(400).json({ error: "Choose who to share this document with: your Group or your Trainer (ToT)" });
    }

    try {
      const { pool } = require("../db");

      const existing = await findDocumentByIdempotencyKey(pool, idempotencyKey);
      if (existing) {
        cleanup();
        return res.status(200).json({
          ...toDocument({ ...existing, uploaded_by_role: "trainee" }),
          canManage: true,
        });
      }

      const details = await uploadDocumentDetails(pool, req.body);
      if (details.error) {
        cleanup();
        return res.status(400).json({ error: details.error });
      }
      const dx = detailsInsertParts(details.value);
      const shownName = (details.value && details.value.title) || req.file.originalname;

      await optimizeImageIfPossible(req.file.path, { maxDimension: 1920 });

      let groupId = null;
      let groupName = null;
      let sharedWithSupervisorId = null;
      let sharedWithSupervisorName = null;

      if (shareWith === "group") {
        const { rows: stuRows } = await pool.query(
          `SELECT st.group_id, tg.name AS group_name FROM students st
           LEFT JOIN trainer_groups tg ON tg.id = st.group_id
           WHERE st.id = ?`,
          [req.user.id]
        );
        groupId = stuRows[0] && stuRows[0].group_id;
        groupName = stuRows[0] && stuRows[0].group_name;
        if (!groupId) {
          cleanup();
          return res.status(400).json({ error: "You don't have a group to share with" });
        }
      } else {
        // "tot" -- resolved from the trainee's OWN supervisor_students rows,
        // filtered to supervisor_type = 'in_training'. A client-supplied
        // totId is only ever used to pick among the trainee's real ToTs; it
        // can never grant access to a supervisor not already assigned here.
        const { rows: totRows } = await pool.query(
          `SELECT sup.id, sup.full_name FROM supervisor_students ss
           JOIN supervisors sup ON sup.id = ss.supervisor_id
           WHERE ss.student_id = ? AND sup.supervisor_type = 'in_training'
           ORDER BY sup.full_name`,
          [req.user.id]
        );
        if (!totRows.length) {
          cleanup();
          return res.status(400).json({ error: "You don't have a Trainer (ToT) assigned to share with" });
        }
        let target = totRows[0];
        if (totRows.length > 1) {
          if (!totId) {
            cleanup();
            return res.status(400).json({ error: "Choose which of your Trainers (ToT) to share with" });
          }
          const match = totRows.find((r) => Number(r.id) === Number(totId));
          if (!match) {
            cleanup();
            return res.status(403).json({ error: "That Trainer (ToT) is not assigned to you" });
          }
          target = match;
        }
        sharedWithSupervisorId = target.id;
        sharedWithSupervisorName = target.full_name;
      }

      // A "My Group" share starts pending -- visible only to the uploader
      // and the group's ToTs until one of them approves it. "My ToT" keeps
      // today's immediate 'approved' behavior (the column default) since
      // this task's approval gate is explicitly Group-sharing only.
      const approvalStatus = shareWith === "group" ? "pending" : "approved";

      let insert;
      try {
        insert = await pool.query(
          `INSERT INTO documents (student_id, group_id, shared_with_supervisor_id, uploaded_by, filename, original_name, approval_status, idempotency_key${dx.cols})
           VALUES (NULL, ?, ?, ?, ?, ?, ?, ?${dx.marks})`,
          [groupId, sharedWithSupervisorId, req.user.id, req.file.filename, req.file.originalname, approvalStatus, idempotencyKey || null, ...dx.values]
        );
      } catch (dbErr) {
        if (dbErr.code === "ER_DUP_ENTRY" && idempotencyKey) {
          cleanup();
          const winner = await findDocumentByIdempotencyKey(pool, idempotencyKey);
          if (winner) return res.status(200).json({ ...toDocument({ ...winner, uploaded_by_role: "trainee" }), canManage: true });
        }
        throw dbErr;
      }
      const { rows } = await pool.query("SELECT * FROM documents WHERE id = ?", [insert.insertId]);
      const { rows: meRows } = await pool.query("SELECT full_name FROM students WHERE id = ?", [req.user.id]);
      const traineeName = (meRows[0] && meRows[0].full_name) || req.user.member_code;

      res.status(201).json({
        ...toDocument({
          ...rows[0],
          uploaded_by_name: (meRows[0] && meRows[0].full_name) || req.user.member_code,
          uploaded_by_role: "trainee",
          shared_group_name: groupName,
          shared_supervisor_name: sharedWithSupervisorName,
          shared_supervisor_type: sharedWithSupervisorId ? "in_training" : null,
        }),
        canManage: true,
      });

      // Notify only the ToT(s) actually responsible for this trainee --
      // never the rest of the Group. Deliberately not awaited before the
      // response above: the document is already fully committed by this
      // point, so a slow or failed notification can never affect whether
      // it exists or looks duplicated, only how quickly people hear about
      // it. isolated so one rejected notification can't obscure another.
      (async () => {
        if (shareWith === "group") {
          const { rows: groupTots } = await pool.query(
            "SELECT id FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training'",
            [groupId]
          );
          await Promise.allSettled(
            groupTots.map((tot) =>
              createNotification(pool, {
                recipientId: tot.id,
                type: "document",
                title: `${traineeName} added a document to your Group`,
                body: `${shownName} · Pending Approval`,
                relatedEntityType: "document",
                relatedEntityId: insert.insertId,
              })
            )
          );
        } else {
          await createNotification(pool, {
            recipientId: sharedWithSupervisorId,
            type: "document",
            title: `${traineeName} shared a document with you`,
            body: shownName,
            relatedEntityType: "document",
            relatedEntityId: insert.insertId,
          });
        }
      })().catch((notifyErr) => {
        console.error("[profile] failed to notify ToT(s) of new document:", notifyErr);
      });
    } catch (e) {
      console.error("[profile] failed to upload document:", e);
      cleanup();
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    } finally {
      profileDocumentsUploadGuard.markFinished(req.user.id);
    }
  });
});

// PUT /api/profile/documents/:id (multipart, field "document") -- Change
// File. Only the trainee who uploaded a document may replace its file; the
// row itself (id, sharing target, approval state) is left exactly as it
// is -- this never creates a new document, only swaps what filename/
// original_name point to. Same replace-then-unlink-the-old-file pattern as
// the existing CV replace above (POST /cv).
router.put("/documents/:id", requireStudent, (req, res) => {
  documentUpload.single("document")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const cleanup = () => fs.unlink(req.file.path, () => {});

    const check = checkFileContent(req.file.path, ["pdf", "office", "image"]);
    if (!check.safe) {
      cleanup();
      return res.status(400).json({ error: check.reason });
    }

    try {
      const { pool } = require("../db");
      const docId = Number(req.params.id);
      const { rows } = await pool.query("SELECT uploaded_by, filename FROM documents WHERE id = ?", [docId]);
      if (!rows.length) {
        cleanup();
        return res.status(404).json({ error: "Document not found" });
      }
      if (Number(rows[0].uploaded_by) !== Number(req.user.id)) {
        cleanup();
        return res.status(403).json({ error: "You can only replace a file you uploaded" });
      }

      await optimizeImageIfPossible(req.file.path, { maxDimension: 1920 });

      const previousFilename = rows[0].filename;
      await pool.query("UPDATE documents SET filename = ?, original_name = ? WHERE id = ?", [
        req.file.filename,
        req.file.originalname,
        docId,
      ]);
      fs.unlink(path.join(config.uploadsDir, "documents", previousFilename), (unlinkErr) => {
        if (unlinkErr && unlinkErr.code !== "ENOENT") console.error("Failed to remove replaced document file:", unlinkErr);
      });

      const { rows: updated } = await pool.query(`${DOCUMENT_SELECT} WHERE d.id = ?`, [docId]);
      res.json({ ...toDocument(updated[0]), canManage: true });
    } catch (e) {
      console.error("[profile] failed to replace document file:", e);
      cleanup();
      res.status(500).json({ error: "Internal server error" });
    }
  });
});

// PATCH /api/profile/documents/:id/details  { title, description }
// Changes the Title and Description (migration 054) of a document the
// trainee uploaded themselves -- same owner rule as Change File and Delete.
// The file, its sharing target and its approval state are never touched.
router.patch(
  "/documents/:id/details",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const docId = Number(req.params.id);
    if (!Number.isInteger(docId) || docId <= 0) return res.status(400).json({ error: "Invalid document id" });
    if (!(await documentDetailsEnabled(db))) {
      return res.status(503).json({ error: "Document titles aren't set up on this server yet (database migration 054)" });
    }
    const parsed = readDocumentDetails(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const { rows } = await db.query("SELECT uploaded_by, title, description FROM documents WHERE id = ? FOR UPDATE", [docId]);
    if (!rows.length) return res.status(404).json({ error: "Document not found" });
    if (Number(rows[0].uploaded_by) !== Number(req.user.id)) {
      return res.status(403).json({ error: "You can only edit a document you uploaded" });
    }

    const { title, description } = parsed.value;
    await db.query("UPDATE documents SET title = ?, description = ? WHERE id = ?", [title, description, docId]);
    await db.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values)
       VALUES (?, 'document_details_updated', 'documents', ?, ?, ?)`,
      [
        req.user.id,
        docId,
        JSON.stringify({ title: rows[0].title, description: rows[0].description }),
        JSON.stringify({ title, description }),
      ]
    );

    const { rows: updated } = await db.query(`${DOCUMENT_SELECT} WHERE d.id = ?`, [docId]);
    res.json({ ...toDocument(updated[0]), canManage: true });
  })
);

// DELETE /api/profile/documents/:id -- only the trainee who uploaded a
// document may delete it. Mirrors admin.js's DELETE /admin/documents/:id
// (DB row + file on disk + audit log), scoped to the uploader instead of
// Admin's unrestricted access.
router.delete(
  "/documents/:id",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const docId = Number(req.params.id);
    if (!docId) return res.status(400).json({ error: "Invalid document id" });

    const { rows } = await db.query("SELECT uploaded_by, filename FROM documents WHERE id = ?", [docId]);
    if (!rows.length) return res.status(404).json({ error: "Document not found" });
    if (Number(rows[0].uploaded_by) !== Number(req.user.id)) {
      return res.status(403).json({ error: "You can only delete a document you uploaded" });
    }

    await db.query("DELETE FROM documents WHERE id = ?", [docId]);
    fs.unlink(path.join(config.uploadsDir, "documents", rows[0].filename), (err) => {
      if (err && err.code !== "ENOENT") console.error("Failed to delete document file:", err);
    });
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'document_deleted', 'documents', ?)",
      [req.user.id, docId]
    );

    res.json({ success: true });
  })
);

// ---- Assignments (richer than the generic /records?type=assignment view --
// carries attachment/content link + submission + grade/feedback, none of
// which fit the flat shape the other 6 record types share) ----------------

// GET /api/profile/assignments?status=
router.get(
  "/assignments",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    // A hard ceiling, not real pagination -- `status` here is a live-
    // computed field (assignmentRowToApi), not a raw column, so it has to
    // be filtered in JS after the query rather than in SQL; the cap
    // applies before that filter, same tradeoff as supervisor.js's
    // sibling GET /assignments. 2000 covers a four-year program with
    // plenty of room for one trainee.  The page filters by year client-side.
    const { rows } = await db.query(
      `${ASSIGNMENT_WITH_SUBMISSION_SELECT} WHERE a.student_id = ? ORDER BY a.due_date IS NULL, a.due_date ASC LIMIT 2000`,
      [req.user.id]
    );
    // CURDATE(), not Node's local/UTC clock -- see assignmentRowToApi's own
    // doc comment for why.
    const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
    const todayStr = todayRows[0].today;
    let items = rows.map((r) => assignmentRowToApi(r, todayStr));
    if (req.query.status) items = items.filter((i) => i.status === req.query.status);
    await attachSubmissionHistories(db, items);
    await attachBatchInfo(db, items);
    res.json({ assignments: items, today: todayStr });
  })
);

// GET /api/profile/assignments/:id
router.get(
  "/assignments/:id",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(`${ASSIGNMENT_WITH_SUBMISSION_SELECT} WHERE a.id = ? AND a.student_id = ?`, [
      req.params.id,
      req.user.id,
    ]);
    if (!rows.length) return res.status(404).json({ error: "Assignment not found" });
    const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
    const item = assignmentRowToApi(rows[0], todayRows[0].today);
    await attachSubmissionHistories(db, [item]);
    await attachBatchInfo(db, [item]);
    res.json(item);
  })
);

// ---- Notifications (any role -- this file has no role restriction beyond
// requireAuth, so it's the one place these live rather than duplicating
// four copies across admin.js/supervisor.js/Mastertrainer.js/designer.js) --

// GET /api/profile/notifications?unreadOnly=&limit=&week=YYYY-MM-DD
// Defaults to the current Friday->Thursday week (see weekPeriod.js) --
// pass `week` (a week's own weekStart, from GET .../weeks) to view an
// older week instead. This is a display/query boundary only; nothing is
// ever deleted, so history remains fully intact in the database.
router.get(
  "/notifications",
  asyncRoute(async (req, res, db) => {
    const limit = Math.min(Number(req.query.limit) || 30, 500);
    const { weekStart, weekEnd } = await resolveWeekRange(db, req.query.week);
    const clauses = ["recipient_id = ?", "created_at >= ?", "created_at < ?"];
    const params = [req.user.id, weekStart, weekEnd];
    if (req.query.unreadOnly === "true") clauses.push("is_read = FALSE");
    const { rows } = await db.query(
      `SELECT id, notification_type, title, body, related_entity_type, related_entity_id, is_read, created_at
         FROM notifications WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT ?`,
      [...params, limit]
    );
    res.json({
      weekStart,
      weekEnd,
      notifications: rows.map((n) => ({
        id: n.id,
        type: n.notification_type,
        title: n.title,
        body: n.body,
        relatedEntityType: n.related_entity_type,
        relatedEntityId: n.related_entity_id,
        isRead: !!n.is_read,
        createdAt: n.created_at,
      })),
    });
  })
);

// GET /api/profile/notifications/weeks -- the last 8 Friday->Thursday
// weeks (including the current one) with a total/unread count each, for
// the "Previous weeks" picker. Only hit when a user explicitly opens that
// picker, not on every page load.
router.get(
  "/notifications/weeks",
  asyncRoute(async (req, res, db) => {
    const { weekStart: currentWeekStart } = await resolveWeekRange(db);
    const weeks = listRecentWeeks(currentWeekStart, 8);
    for (const week of weeks) {
      const { rows } = await db.query(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN is_read = FALSE THEN 1 ELSE 0 END) AS unread
           FROM notifications WHERE recipient_id = ? AND created_at >= ? AND created_at < ?`,
        [req.user.id, week.weekStart, week.weekEnd]
      );
      week.total = Number(rows[0].total);
      week.unread = Number(rows[0].unread) || 0;
    }
    res.json({ weeks });
  })
);

// GET /api/profile/notifications/unread-count -- scoped to the current
// week only, so the bell badge stays meaningful (see weekPeriod.js).
router.get(
  "/notifications/unread-count",
  asyncRoute(async (req, res, db) => {
    const { weekStart, weekEnd } = await resolveWeekRange(db);
    const { rows } = await db.query(
      "SELECT COUNT(*) AS count FROM notifications WHERE recipient_id = ? AND is_read = FALSE AND created_at >= ? AND created_at < ?",
      [req.user.id, weekStart, weekEnd]
    );
    res.json({ count: Number(rows[0].count) });
  })
);

// PATCH /api/profile/notifications/:id/read
router.patch(
  "/notifications/:id/read",
  asyncRoute(async (req, res, db) => {
    const { affectedRows } = await db.query(
      "UPDATE notifications SET is_read = TRUE WHERE id = ? AND recipient_id = ?",
      [req.params.id, req.user.id]
    );
    if (!affectedRows) return res.status(404).json({ error: "Notification not found" });
    res.json({ success: true });
  })
);

// POST /api/profile/notifications/mark-all-read  { week?: 'YYYY-MM-DD' }
// Scoped to one week (the current one by default) -- marking read while
// viewing a previous week never touches the current week's rows, and
// vice versa.
router.post(
  "/notifications/mark-all-read",
  asyncRoute(async (req, res, db) => {
    const { weekStart, weekEnd } = await resolveWeekRange(db, (req.body || {}).week);
    await db.query(
      "UPDATE notifications SET is_read = TRUE WHERE recipient_id = ? AND is_read = FALSE AND created_at >= ? AND created_at < ?",
      [req.user.id, weekStart, weekEnd]
    );
    res.json({ success: true });
  })
);

// PUT /api/profile/notification-preferences -- replaces the localStorage-only
// stopgap every dashboard's Settings page currently uses; writes the real
// `settings` row that createNotification() already reads from.
router.put(
  "/notification-preferences",
  asyncRoute(async (req, res, db) => {
    const { notifyMessages, notifyAssignments, notifySessions, notifyPayments, notifyAnnouncements } = req.body || {};
    const updates = [];
    const params = [];
    const fields = {
      notify_messages: notifyMessages,
      notify_assignments: notifyAssignments,
      notify_sessions: notifySessions,
      notify_payments: notifyPayments,
      notify_announcements: notifyAnnouncements,
    };
    for (const [column, value] of Object.entries(fields)) {
      if (value !== undefined) {
        updates.push(`${column} = ?`);
        params.push(!!value);
      }
    }
    if (!updates.length) return res.status(400).json({ error: "No preferences to update" });

    params.push(req.user.id);
    const { affectedRows } = await db.query(
      `UPDATE settings SET ${updates.join(", ")}, updated_at = NOW() WHERE user_id = ?`,
      params
    );
    if (!affectedRows) return res.status(404).json({ error: "Settings not found" });
    res.json({ success: true });
  })
);

// GET /api/profile/notification-preferences
router.get(
  "/notification-preferences",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT notify_messages, notify_assignments, notify_sessions, notify_payments, notify_announcements FROM settings WHERE user_id = ?",
      [req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: "Settings not found" });
    const s = rows[0];
    res.json({
      notifyMessages: !!s.notify_messages,
      notifyAssignments: !!s.notify_assignments,
      notifySessions: !!s.notify_sessions,
      notifyPayments: !!s.notify_payments,
      notifyAnnouncements: !!s.notify_announcements,
    });
  })
);

// ---- Messages (per-supervisor chat thread) ------------------------------

async function getOrCreateChat(db, supervisorId, studentId) {
  const { rows } = await db.query(
    "SELECT id FROM chats WHERE supervisor_id = ? AND student_id = ?",
    [supervisorId, studentId]
  );
  if (rows.length) return rows[0].id;
  const created = await db.query(
    "INSERT INTO chats (supervisor_id, student_id) VALUES (?, ?)",
    [supervisorId, studentId]
  );
  return created.insertId;
}

// Every other trainee sub-resource in this file (documents, materials,
// announcements, meetings) is scoped to the caller's own supervisor_students
// caseload -- messaging must be too, or a trainee could contact (and the
// backend would happily create a permanent chat thread with) any
// supervisor account platform-wide, not just their own assigned one.
async function requireAssignedSupervisor(db, studentId, supervisorId, res) {
  const { rows } = await db.query(
    "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
    [supervisorId, studentId]
  );
  if (!rows.length) {
    res.status(403).json({ error: "This supervisor is not assigned to you" });
    return false;
  }
  return true;
}

// GET /api/profile/messages/unread-count -- total unread Direct Messages
// across every supervisor conversation, for the badge shown outside the
// Chat section. Reads the same `notifications` table every other
// notification already lives in (never week-scoped, unlike the general
// notification-bell count -- an unread message shouldn't stop counting
// just because a week boundary passed).
// Registered BEFORE "/messages/:supervisorId" below: Express matches route
// paths in registration order, and "unread-count" would otherwise be
// captured as a (NaN) :supervisorId by that route instead of ever reaching
// this one.
router.get(
  "/messages/unread-count",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT COUNT(*) AS count FROM notifications WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE",
      [req.user.id]
    );
    res.json({ count: Number(rows[0].count) });
  })
);

// GET /api/profile/messages/unread-by-sender -- per-conversation unread
// counts (which supervisor(s) sent something unread, and how many), for a
// small red badge next to each conversation/tab -- distinct from the
// aggregate total above. Purely a read: never marks anything as read.
router.get(
  "/messages/unread-by-sender",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT related_entity_id AS sender_id, COUNT(*) AS count FROM notifications
       WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE
       GROUP BY related_entity_id`,
      [req.user.id]
    );
    const counts = {};
    rows.forEach((r) => {
      counts[r.sender_id] = Number(r.count);
    });
    res.json({ counts });
  })
);

// GET /api/profile/messages/previews -- last-message preview for every
// Direct Message conversation this trainee has (one per assigned
// supervisor), in a single query. Mirrors supervisor.js's identical fix --
// loadChatInbox() used to call GET /messages/:id?peek=1 once per
// supervisor, each of which fetches up to 200 full message rows just to
// read the last one. Never marks anything read.
router.get(
  "/messages/previews",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT c.supervisor_id, lm.*
       FROM chats c
       LEFT JOIN messages lm ON lm.id = (
         SELECT id FROM messages m2 WHERE m2.chat_id = c.id ORDER BY m2.created_at DESC, m2.id DESC LIMIT 1
       )
       WHERE c.student_id = ?`,
      [req.user.id]
    );
    const previews = {};
    rows.forEach((r) => {
      previews[r.supervisor_id] = r.created_at ? { content: r.deleted_at ? "Message unsent" : r.content, createdAt: r.created_at } : null;
    });
    res.json({ previews });
  })
);

// GET /api/profile/messages/:supervisorId
// Marks this conversation read (every incoming message + its matching
// notification) UNLESS called with ?peek=1 -- reserved for a future
// preview-snippet use the way supervisor.js's mirror already needs it for
// its inbox list; this page's own Direct Messages UI is tab-per-supervisor
// with no such preview fetch today, but the same guard is added here too
// so this endpoint's read-marking behavior stays identical and predictable
// on both sides of the same feature.
router.get(
  "/messages/:supervisorId",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const supervisorId = Number(req.params.supervisorId);
    if (!(await requireAssignedSupervisor(db, req.user.id, supervisorId, res))) return;
    const chatId = await getOrCreateChat(db, supervisorId, req.user.id);
    // Capped at the 200 most recent messages -- this conversation view has
    // no "load older" pagination UI, and a years-long Trainee<->Supervisor
    // conversation could otherwise accumulate thousands of rows, all
    // fetched in full on every single open. `, m.id DESC` is a required
    // tie-breaker, not decoration -- `created_at` alone is not unique (two
    // messages sent within the same second, a real thing under normal use,
    // not just a race), and MySQL/MariaDB does not guarantee any particular
    // order among tied rows. Confirmed directly: without the tie-breaker,
    // three messages sent back-to-back came back out of order after this
    // DESC-then-reverse. `id` is auto-increment, so it's the one column
    // that's always both unique and exactly insertion-ordered.
    const { rows: recentDesc } = await db.query(
      `SELECT m.*, COALESCE(sup.full_name, st.full_name) AS sender_name FROM messages m
       LEFT JOIN supervisors sup ON sup.id = m.sender_id
       LEFT JOIN students st ON st.id = m.sender_id
       WHERE m.chat_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200`,
      [chatId]
    );
    const rows = recentDesc.reverse();

    if (req.query.peek !== "1") {
      await db.query("UPDATE messages SET is_read = TRUE WHERE chat_id = ? AND sender_id != ? AND is_read = FALSE", [
        chatId,
        req.user.id,
      ]);
      await db.query(
        `UPDATE notifications SET is_read = TRUE
         WHERE recipient_id = ? AND notification_type = 'message' AND related_entity_id = ? AND is_read = FALSE`,
        [req.user.id, supervisorId]
      );
      await chatCore.syncLegacyRead(db, "dm", chatId, req.user.id);
    }

    res.json({ messages: rows.map((r) => toMessage(r, req.user.id)) });
  })
);

// POST /api/profile/messages/:supervisorId  { content }
router.post(
  "/messages/:supervisorId",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const supervisorId = Number(req.params.supervisorId);
    const { content } = req.body || {};
    if (!content || !String(content).trim()) {
      return res.status(400).json({ error: "Message content is required" });
    }

    const { rows: supRows } = await db.query("SELECT id FROM supervisors WHERE id = ?", [supervisorId]);
    if (!supRows.length) return res.status(404).json({ error: "Supervisor not found" });
    if (!(await requireAssignedSupervisor(db, req.user.id, supervisorId, res))) return;

    const chatId = await getOrCreateChat(db, supervisorId, req.user.id);
    const insert = await db.query(
      "INSERT INTO messages (chat_id, sender_id, content) VALUES (?, ?, ?)",
      [chatId, req.user.id, content.trim()]
    );
    await db.query("UPDATE chats SET last_message_at = NOW() WHERE id = ?", [chatId]);
    await chatCore.syncLegacyRead(db, "dm", chatId, req.user.id);

    const { rows } = await db.query("SELECT * FROM messages WHERE id = ?", [insert.insertId]);
    const message = toMessage({ ...rows[0], sender_name: req.user.member_code }, req.user.id);

    // Notification + live delivery for the supervisor. relatedEntityId is
    // deliberately the SENDER's (this trainee's) own id, not the message or
    // chat id -- that's exactly what the supervisor's UI needs to jump
    // straight into this conversation with one call, no extra lookup, and
    // it's the same id GET .../messages/:supervisorId above already marks
    // read by.
    try {
      const { rows: meRows } = await db.query("SELECT full_name FROM students WHERE id = ?", [req.user.id]);
      const traineeName = (meRows[0] && meRows[0].full_name) || req.user.member_code;
      await createNotification(db, {
        recipientId: supervisorId,
        type: "message",
        title: `${traineeName} sent you a message`,
        body: content.trim().slice(0, 140),
        relatedEntityType: "message",
        relatedEntityId: req.user.id,
      });
      // The recipient is the only one who ever receives this (the sender's
      // own socket is excluded by senderId below), so isMine is always
      // false from here -- toMessage() above computed it as true (relative
      // to the sender who just posted), which would be wrong to hand to
      // the recipient's UI as-is.
      const io = req.app.get("io");
      // After commit, so the recipient can refetch it immediately.
      res.on("finish", () => { if (res.statusCode < 400) broadcastDirectMessage(io, supervisorId, { ...message, isMine: false, senderId: req.user.id }).catch(() => {}); });
    } catch (notifyErr) {
      console.error("[profile] failed to notify supervisor of new message:", notifyErr);
    }

    res.status(201).json(message);
  })
);

// GET /api/profile/materials-feed
router.get(
  "/materials-feed",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { supervisorId } = req.query;
    const params = [req.user.id, req.user.id, req.user.id];
    let filter = "";
    if (supervisorId) {
      params.push(supervisorId);
      filter = "AND lm.supervisor_id = ?";
    }
    const { rows } = await db.query(
      `SELECT lm.*, sup.full_name AS supervisor_name,
              (SELECT a.id FROM assignments a
                WHERE a.student_id = ? AND LOWER(a.title) = LOWER(lm.title)
                ORDER BY a.id DESC LIMIT 1) AS matched_assignment_id
       FROM learning_materials lm
       JOIN supervisors sup ON sup.id = lm.supervisor_id
       WHERE lm.supervisor_id IN (SELECT supervisor_id FROM supervisor_students WHERE student_id = ?)
         AND (lm.student_id IS NULL OR lm.student_id = ?)
         -- NULL student_id normally means "whole caseload", but a material
         -- shared with a specific ToT or a Group (added for Master Trainer
         -- Group/ToT sharing) ALSO has student_id NULL -- exclude those
         -- explicitly so a peer/professional-resource share never leaks
         -- into a trainee's own feed.
         AND lm.shared_with_supervisor_id IS NULL
         AND lm.group_id IS NULL
         -- Private Trainer Space / Trainer Reports content (migration 040)
         -- is never trainee-facing, whatever its other columns say.
         AND lm.visibility = 'trainees'
         AND lm.material_type != 'book'
         ${filter}
       ORDER BY lm.created_at DESC`,
      params
    );
    res.json({ materials: await attachMaterialFiles(db, rows.map(toMaterial)) });
  })
);

// GET /api/profile/announcements
router.get(
  "/announcements",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { supervisorId } = req.query;
    const params = [req.user.id, req.user.id];
    let filter = "";
    if (supervisorId) {
      params.push(supervisorId);
      filter = "AND a.supervisor_id = ?";
    }
    const { rows } = await db.query(
      `SELECT a.*, sup.full_name AS supervisor_name FROM announcements a
       JOIN supervisors sup ON sup.id = a.supervisor_id
       WHERE a.supervisor_id IN (SELECT supervisor_id FROM supervisor_students WHERE student_id = ?)
         AND (a.cohort_id IS NULL OR a.cohort_id = (SELECT cohort_id FROM students WHERE id = ?))
         ${filter}
       ORDER BY a.created_at DESC`,
      params
    );
    res.json({ announcements: await withAnnouncementFiles(db, rows.map(toAnnouncement)) });
  })
);

// Payments is still under active development, not yet approved for
// release to trainees -- flip this back to true when it's ready. Nothing
// below it was touched: the real query/response logic is fully intact,
// this is the only thing gating it. Matches the frontend's own hold
// (PersonalProfile.html's PAYMENTS_FEATURE_ENABLED), which already stops
// the UI from ever calling this route while it's on hold; this is the
// defense-in-depth layer for a direct API request that bypasses the UI.
const PAYMENTS_FEATURE_ENABLED = false;

// GET /api/profile/payments — my own summary + history for all 4 training
// years, read-only. Restricted to the caller's own student_id by the WHERE
// clause itself (there is no Row-Level Security in MySQL to lean on for
// this). Each year is an independent fee agreement (see admin.js's
// Payments section for the full rationale) -- a year with no `payments`
// row yet simply hasn't been configured by the Admin and renders as a
// $0/not-started placeholder rather than an error.
router.get(
  "/payments",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    if (!PAYMENTS_FEATURE_ENABLED) {
      return res.status(403).json({ error: "Payments is not yet available.", onHold: true });
    }
    const years = [];
    for (const trainingYear of [1, 2, 3, 4]) {
      const { rows: paymentsRows } = await db.query(
        "SELECT * FROM payments WHERE student_id = ? AND training_year = ?",
        [req.user.id, trainingYear]
      );
      const paymentsRow = paymentsRows[0] || null;
      let transactions = [];
      if (paymentsRow) {
        const { rows } = await db.query(
          `SELECT pt.*, COALESCE(a.full_name, sup.full_name) AS added_by_name FROM payment_transactions pt
           LEFT JOIN admin_users a ON a.id = pt.added_by
           LEFT JOIN supervisors sup ON sup.id = pt.added_by
           WHERE pt.payment_id = ? ORDER BY pt.payment_date DESC, pt.created_at DESC`,
          [paymentsRow.id]
        );
        transactions = rows;
      }
      years.push({
        trainingYear,
        periodStatus: paymentsRow?.period_status || "active",
        summary: toPaymentSummary({ id: req.user.id }, paymentsRow, transactions),
        transactions: transactions.map(toPaymentTransaction),
      });
    }
    const activeYear = years.find((y) => y.periodStatus !== "completed")?.trainingYear || 4;

    res.json({ activeYear, years });
  })
);

// GET /api/profile/activity -- scoped to the current week (see
// weekPeriod.js); this feeds a small "Recent activity" teaser widget, not
// a full history page, so it always reflects just this week.
router.get(
  "/activity",
  asyncRoute(async (req, res, db) => {
    const { weekStart, weekEnd } = await resolveWeekRange(db, req.query.week);
    const { rows } = await db.query(
      "SELECT action, created_at FROM audit_logs WHERE actor_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 500",
      [req.user.id, weekStart, weekEnd]
    );
    res.json(rows);
  })
);

// GET /api/profile/activity-log[?before=<cursor>]
// "Your activity" in Settings, for every role, only ever the caller's own:
// the devices that signed in lately (each once, the one in use marked) and
// the changes they made, newest first, 20 at a time. Devices come with the
// first page only.
router.get(
  "/activity-log",
  asyncRoute(async (req, res, db) => {
    const before = req.query.before || null;
    const page = await activityLog.activityPage(db, { userId: req.user.id, before });
    if (!before) page.devices = await activityLog.recentDevices(db, { userId: req.user.id, sessionId: req.user.sessionId, currentUa: req.get("user-agent") });
    res.set("Cache-Control", "no-store");
    res.json(page);
  })
);

// GET /api/profile/meetings -- meetings assigned to me (either targeted
// at me specifically, or shared with my whole caseload by a supervisor
// I'm actually assigned to).
router.get(
  "/meetings",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { supervisorId } = req.query;
    const params = [req.user.id, req.user.id];
    let filter = "";
    if (supervisorId) {
      params.push(supervisorId);
      filter = "AND m.supervisor_id = ?";
    }
    const { rows } = await db.query(
      `SELECT m.*, sup.full_name AS supervisor_name FROM meetings m
       JOIN supervisors sup ON sup.id = m.supervisor_id
       WHERE m.supervisor_id IN (SELECT supervisor_id FROM supervisor_students WHERE student_id = ?)
         AND (m.student_id IS NULL OR m.student_id = ?)
         ${filter}
       ORDER BY (m.scheduled_at IS NULL), m.scheduled_at ASC`,
      params
    );
    res.json({
      meetings: rows.map((r) => ({
        id: r.id,
        title: r.title,
        platform: r.platform,
        meetingUrl: r.meeting_url,
        scheduledAt: r.scheduled_at,
        durationMinutes: r.duration_minutes,
        supervisorName: r.supervisor_name,
        // Where it happens (migration 051): online / in_person / hybrid + place.
        locationType: r.location_type || "online",
        locationName: r.location_name || null,
        locationAddress: r.location_address || null,
        locationDetails: r.location_details || null,
        // scheduled | cancelled (migration 057): a cancelled meeting stays
        // listed, marked "Cancelled", so the trainee sees it was called off.
        status: r.status === "cancelled" ? "cancelled" : "scheduled",
      })),
    });
  })
);

// GET /api/profile/upcoming -- the Meetings and Calendar notes from today
// on for the dashboard's "Upcoming training activities & meetings" box
// (the training activities themselves still come from /profile/records).
// Same visibility as this trainee's own Meetings page (GET /meetings above)
// and Calendar (getNotesInRange's student scope) -- see utils/upcomingExtras.js.
router.get(
  "/upcoming",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const notes = noteVisibility({ kind: "student", id: req.user.id });
    res.set("Cache-Control", "no-store");
    res.json(
      await upcomingExtras(db, {
        meetingsWhere: `m.supervisor_id IN (SELECT supervisor_id FROM supervisor_students WHERE student_id = ?)
                        AND (m.student_id IS NULL OR m.student_id = ?)`,
        meetingsParams: [req.user.id, req.user.id],
        notesWhere: notes.where,
        notesParams: notes.params,
      })
    );
  })
);

// ---- Calendar (Trainee, read-only) -----------------------------------
// A trainee's own view of the same unified Calendar every other role has
// -- sessions, materials, documents, assignments scoped to their own id;
// notes (calendar_events) scoped to anything targeted at them directly or
// at their whole caseload (see getNotesInRange's own comment). Explicitly
// NO create/edit/delete here at all -- requireStudent still 403s a direct
// API attempt with a real, intentional authorization response rather than
// a bare 404, satisfying "a Trainee attempting the API directly must
// receive the correct authorization error" instead of just omitting the
// route and hoping a 404 reads as "forbidden" by coincidence.
router.get(
  "/calendar-sessions",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    const items = await getSessionsInRange(db, { kind: "student", id: req.user.id }, start, end);
    res.json({ events: items.map((i) => ({ id: i.id, date: i.date, time: i.time, title: i.title, providedByName: i.providedByName })) });
  })
);
router.get(
  "/materials-calendar",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getMaterialsInRange(db, { kind: "student", id: req.user.id }, start, end) });
  })
);
router.get(
  "/documents-calendar",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getDocumentsInRange(db, { kind: "student", id: req.user.id }, start, end) });
  })
);
router.get(
  "/assignments-calendar",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    res.json({ items: await getAssignmentsInRange(db, { kind: "student", id: req.user.id }, start, end) });
  })
);
router.get(
  "/calendar-events",
  requireStudent,
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    const items = await getNotesInRange(db, { kind: "student", id: req.user.id }, start, end);
    res.json({ events: items });
  })
);
function traineeCannotWriteNotes(req, res) {
  return res.status(403).json({ error: "Trainees cannot create, edit, or delete calendar notes" });
}
router.post("/calendar-events", requireStudent, traineeCannotWriteNotes);
router.put("/calendar-events/:id", requireStudent, traineeCannotWriteNotes);
router.delete("/calendar-events/:id", requireStudent, traineeCannotWriteNotes);

module.exports = router;
