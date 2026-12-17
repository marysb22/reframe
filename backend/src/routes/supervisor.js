const express = require("express");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { requireAuth, requireSupervisor, asyncRoute } = require("../middleware/auth");
const {
  toStudentSummary,
  toProfileResponse,
  toRecord,
  toDocument,
  toMessage,
  toMaterial,
  toAnnouncement,
  computeProgressSummary,
  computeHoursByType,
  toArray,
  toPublicEvent,
  toEventDetail,
} = require("../utils/serializers");
const { documentUpload, materialUpload, MATERIAL_UPLOAD_MAX_BYTES, assignmentAttachmentUpload, sessionAttachmentUpload, noteAttachmentUpload, eventImageUpload } = require("../utils/uploads");
const { createUploadGuard, hashFile } = require("../utils/uploadGuard");
const { fetchEventChildren, writeEventChildren, generateUniqueSlug } = require("../utils/eventChildren");
const { optimizeImageIfPossible } = require("../utils/imageOptimize");
const { checkFileContent } = require("../utils/fileTypeCheck");
const annFiles = require("../utils/announcementFiles");
const { parseSubmissionUpload, removeFiles: removeSubmissionFiles } = require("../utils/submissionUploadParse");
const { getMaterialsInRange, getDocumentsInRange, getAssignmentsInRange, notifyCalendarNoteRecipients, noteVisibility } = require("../utils/calendarQuery");
const { upcomingExtras } = require("../utils/upcomingExtras");
const { planActivity } = require("../utils/activityPlan");
const meetingStatus = require("../utils/meetingStatus");
const {
  buildRecordsQuery,
  RECORD_TYPE_TABLES,
  TRAINEE_ACTIVITY_ENTITY_TYPES,
  buildHoursBreakdownQuery,
  buildTotHoursBreakdownQuery,
} = require("../utils/recordsQuery");
const { createNotification, getUserContactInfo } = require("../utils/notifications");
const { supervisorEmailSql } = require("../utils/masterAccounts");
const { broadcastDirectMessage, broadcastMessage } = require("../realtime/chatSocket");
const chatCore = require("../utils/chatCore");
const { ASSIGNMENT_WITH_SUBMISSION_SELECT, assignmentRowToApi, attachSubmissionHistories } = require("../utils/assignmentsQuery");
const { MAX_MATERIAL_FILES, attachMaterialFiles, materialFilenames } = require("../utils/materialFiles");
const { MAX_ATTACHMENTS, whoAmI, allowedRecipients, resolveRecipients, readText, attachBatchInfo } = require("../utils/assignmentBatches");
const { schemaFeatures, readRequestKey, readContentUrl, readScore, readGrading, isUngraded, submissionRateLimited, STATUSES } = require("../utils/assignmentLifecycle");
const { recordSubmission } = require("../utils/assignmentSubmit");
const { buildOverview, loadRecipients, parseOverviewQuery } = require("../utils/assignmentOverview");
const { kickOutbox, kickOutboxAfter } = require("../utils/emailOutbox");
// The only values a Trainer may write to assignments.status directly (the
// legacy record form). "overdue" is always derived from the due date, and
// anything else used to reach the CHECK constraint as a 500.
const LEGACY_ASSIGNMENT_STATUSES = ["pending", "submitted", "completed"];
const { resolveWeekRange } = require("../utils/weekPeriod");
const { teamIds } = require("../utils/groupTeam");
const meetingLoc = require("../utils/meetingLocation");
const programPlan = require("../utils/programPlan");
const { creditedActivityCountSql, deliveredAttendanceCountSql } = require("../utils/creditedActivities");
const {
  createSessionOccasion,
  recordSessionOccasionAttendance,
  createMultiDaySession,
  updateSessionOccasion,
  deleteSessionOccasion,
  updateSessionSeries,
  deleteSessionSeries,
} = require("../utils/groupSessions");
const { buildActivitiesQuery, buildCountQuery, buildActivitiesSummary } = require("../utils/activitiesQuery");
const {
  resolveProviders,
  applyDayProviders,
  existingProvidersForOccasion,
  existingProvidersForSeries,
  getEligibleProviders,
  findOrCreateGroupGuest,
  findOrCreateGroupExternal,
  listGroupExternals,
  providerNameSql,
} = require("../utils/guestTrainers");
const { summarizeSeriesProviders, applySeriesSummary } = require("../utils/seriesProviders");
const {
  creditRowsSql,
  normalizeContributions,
  validateContributionLists,
  existingContributionChoices,
  prepareSessionContributions,
  writeContributions,
  attachContributions,
  attachToSessionRows,
  loadContributions,
  dayLength,
  resolveTrainersMode,
  inferTrainersMode,
  leadProvider,
} = require("../utils/contributions");
const { DOCUMENT_SELECT } = require("../utils/documentsQuery");
const { documentDetailsEnabled, readDocumentDetails, uploadDocumentDetails, detailsInsertParts } = require("../utils/documentDetails");

const router = express.Router();

router.use(requireAuth, requireSupervisor);

const STUDENT_PROFILE_SELECT = `
  SELECT uc.id, uc.member_code, uc.role, uc.status, uc.must_change_password, uc.created_at, uc.updated_at,
         st.full_name, st.email, st.phone, st.photo, st.gender, st.date_of_birth, st.marital_status,
         st.address, st.highest_degree, st.institution, st.certifications, st.cv_file,
         st.cohort_id, c.name AS cohort_name, st.current_year,
         st.training_start_date, st.training_duration_years, CURDATE() AS training_today
  FROM user_credentials uc
  JOIN students st ON st.id = uc.id
  LEFT JOIN cohorts c ON c.id = st.cohort_id
  WHERE uc.id = ?
`;

/** Builds a `col IN (?,?,...)` fragment + matching params for a dynamic id list. */
function inClause(ids) {
  return { sql: ids.map(() => "?").join(","), params: ids };
}

/** Confirms studentId is currently assigned to the calling supervisor and returns their row, or writes a 403/404 and returns null. */
async function loadAssignedStudent(db, supervisorId, studentId, res) {
  const { rows: assignRows } = await db.query(
    "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
    [supervisorId, studentId]
  );
  if (!assignRows.length) {
    res.status(403).json({ error: "You are not assigned to this trainee" });
    return null;
  }
  const { rows } = await db.query(STUDENT_PROFILE_SELECT, [studentId]);
  if (!rows.length) {
    res.status(404).json({ error: "Trainee not found" });
    return null;
  }
  return rows[0];
}

async function attachSupervisorNames(db, rows) {
  const supIds = [...new Set(rows.map((r) => r.supervisor_id).filter((x) => x != null))];
  if (!supIds.length) return rows;
  const { sql, params } = inClause(supIds);
  const { rows: supRows } = await db.query(`SELECT id, full_name FROM supervisors WHERE id IN (${sql})`, params);
  const names = {};
  supRows.forEach((r) => (names[r.id] = r.full_name));
  return rows.map((r) => ({ ...r, supervisor_name: names[r.supervisor_id] }));
}

// ---- Trainees -------------------------------------------------------------

// GET /api/supervisor/students
router.get(
  "/students",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT uc.id, uc.member_code, uc.status, st.full_name, st.photo, c.name AS cohort_name,
              st.training_start_date, st.training_duration_years, CURDATE() AS training_today
       FROM supervisor_students ss
       JOIN user_credentials uc ON uc.id = ss.student_id
       JOIN students st ON st.id = ss.student_id
       LEFT JOIN cohorts c ON c.id = st.cohort_id
       WHERE ss.supervisor_id = ?
       ORDER BY st.full_name`,
      [req.user.id]
    );
    res.json({ students: rows.map(toStudentSummary) });
  })
);

// Caseload assignment (which trainee belongs to which ToT) is managed only
// by Admin/Master Trainer, not self-service by a ToT -- see
// PATCH /master-trainer/trainees/:studentId/tots and Admin's group-detail
// UI. A ToT-facing POST /students (add-by-ID) / DELETE /students/:studentId
// used to exist here; removed so a ToT can no longer grant or revoke their
// own caseload assignment.

// GET /api/supervisor/students/:studentId
router.get(
  "/students/:studentId",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const rq = buildRecordsQuery(studentId, null);
    const { rows: recordRows } = await db.query(rq.sql, rq.params);
    const records = await attachSupervisorNames(db, recordRows);

    const { rows: documents } = await db.query(
      `${DOCUMENT_SELECT}
       WHERE (
         d.student_id = ?
         OR (d.student_id IS NULL AND d.group_id = (SELECT group_id FROM students WHERE id = ?) AND d.approval_status = 'approved')
         OR (d.uploaded_by = ? AND d.shared_with_supervisor_id = ?)
       )
       ORDER BY d.created_at DESC LIMIT 500`,
      [studentId, studentId, studentId, req.user.id]
    );

    res.json({
      student: toProfileResponse(student),
      records: await attachToSessionRows(db, records.map(toRecord), (r) => (["training_session", "supervision_session", "hour_session"].includes(r.recordType) ? r.id : null)),
      documents: documents.map((r) => ({ ...toDocument(r), canManage: Number(r.uploaded_by) === Number(req.user.id) })),
      progress: await computeProgressSummary(db, studentId),
    });
  })
);

// ---- Health & Emergency Information (read-only, caseload-gated) --------
// The schema's own student_health_info table comment documents this
// exactly: "the trainee themself, and their assigned Master Trainer/
// Trainers (read-only) may access this". loadAssignedStudent is the same
// real supervisor_students check every other student-scoped route here
// already uses -- being a Master Trainer or ToT by role is never enough
// on its own, only an actual assignment grants this. Never folded into
// GET /students/:studentId above, so nothing accidentally widens what
// that response includes.

// GET /api/supervisor/students/:studentId/health
router.get(
  "/students/:studentId/health",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const { rows } = await db.query(
      `SELECT medical_conditions, emergency_contact_name, emergency_contact_relationship,
              emergency_contact_phone, emergency_contact_phone_2, updated_at
         FROM student_health_info WHERE student_id = ?`,
      [studentId]
    );
    const h = rows[0] || {};
    res.json({
      studentId,
      medicalConditions: h.medical_conditions || null,
      emergencyContactName: h.emergency_contact_name || null,
      emergencyContactRelationship: h.emergency_contact_relationship || null,
      emergencyContactPhone: h.emergency_contact_phone || null,
      emergencyContactPhone2: h.emergency_contact_phone_2 || null,
      updatedAt: h.updated_at || null,
    });
  })
);

// PUT/DELETE /api/supervisor/students/:studentId/health -- categorically
// read-only for every Master Trainer/ToT, regardless of assignment. Not
// simply omitted (which would 404) so a write attempt gets an explicit,
// unambiguous "you can view this, not change it" instead of looking like
// the route doesn't exist.
router.put("/students/:studentId/health", (req, res) => {
  res.status(403).json({ error: "Health & Emergency information is read-only for Master Trainers/ToTs." });
});
router.delete("/students/:studentId/health", (req, res) => {
  res.status(403).json({ error: "Health & Emergency information is read-only for Master Trainers/ToTs." });
});

// ---- Records (8 types, dispatched to their real table) ------------------

const RECORD_TYPES = Object.keys(RECORD_TYPE_TABLES);

// POST /api/supervisor/students/:studentId/records
router.post(
  "/students/:studentId/records",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const { recordType, date, time, status, attendanceStatus, minutesCompleted, title, content, score, hourTypeCode } = req.body || {};
    let { durationMinutes } = req.body || {};
    if (!RECORD_TYPES.includes(recordType)) {
      return res.status(400).json({ error: `recordType must be one of: ${RECORD_TYPES.join(", ")}` });
    }

    let insertedId;
    let sessionType;
    let sessionTypeLabel;
    switch (recordType) {
      case "training_session":
      case "supervision_session":
      case "hour_session": {
        // Several trainers on this session (migration 040): each trainer's
        // own minutes; the session's duration = the longest when they worked
        // together (default), their sum when separately (trainersMode).
        // Validated against this ToT's Group like any provider.
        const { rows: myGroupRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
        const recordContributions = await prepareSessionContributions(db, { groupId: myGroupRows.length ? myGroupRows[0].group_id : null, body: req.body });
        if (recordContributions.error) return res.status(400).json({ error: recordContributions.error });
        if (recordContributions.top) durationMinutes = dayLength(recordContributions.top, recordContributions.topMode);
        const recordLead = recordContributions.top ? leadProvider(recordContributions.top) : null;
        // Hours are never a typed number anymore -- they're derived from
        // this session's duration + its attendance status. A session dated
        // today or earlier already happened, so attendance is required and
        // captured in the SAME request (atomic, via asyncRoute's
        // transaction) -- see computeProgressSummary for the formula. A
        // future-dated session is being scheduled ahead of time, when
        // attendance can't be known yet: it's created with
        // status='scheduled' and no attendance row, to be completed later
        // via PUT (below) once it actually happens.
        if (!date) return res.status(400).json({ error: "date is required" });
        if (!Number.isFinite(Number(durationMinutes)) || Number(durationMinutes) < 0) {
          return res.status(400).json({ error: "durationMinutes is required and must be a non-negative number" });
        }
        // "training"/"supervision" are the two permanent, hardcoded types;
        // any other active Admin-configured hour type is looked up live
        // (the DB no longer enforces this with a CHECK constraint, so this
        // lookup is now the only thing standing between a bad hourTypeCode
        // and a broken foreign key).
        if (recordType === "training_session") {
          sessionType = "training";
          sessionTypeLabel = "training";
        } else if (recordType === "supervision_session") {
          sessionType = "supervision";
          sessionTypeLabel = "supervision";
        } else {
          if (!hourTypeCode) return res.status(400).json({ error: "hourTypeCode is required for a hour_session record" });
          const { rows: htRows } = await db.query("SELECT code, label FROM hour_types WHERE code = ? AND is_active = 1", [hourTypeCode]);
          if (!htRows.length) return res.status(400).json({ error: "That hour type does not exist or is inactive" });
          sessionType = htRows[0].code;
          sessionTypeLabel = htRows[0].label;
        }
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const isFuture = date > todayRows[0].today;
        if (!isFuture && !["present", "absent", "excused", "partial"].includes(attendanceStatus)) {
          return res.status(400).json({ error: "attendanceStatus is required for a session dated today or earlier" });
        }
        if (attendanceStatus === "partial") {
          if (!(Number.isFinite(Number(minutesCompleted)) && Number(minutesCompleted) >= 0)) {
            return res.status(400).json({ error: "minutesCompleted is required and must be a non-negative number when attendanceStatus is 'partial'" });
          }
          // Only ever enforced client-side before (the "Actual hours" field
          // capped at the session's own duration) -- a direct API call had
          // no server-side bound, so a bad value could be recorded and then
          // inflate every hours total that reads minutes_completed.
          if (Number(minutesCompleted) > Number(durationMinutes)) {
            return res.status(400).json({
              error: `minutesCompleted (${Number(minutesCompleted)}) can't exceed the session's own duration (${Number(durationMinutes)} minutes)`,
            });
          }
        }
        // Duplicate-submission guard (same student/type/date/duration
        // within the last 10 seconds) -- catches a double-click or a
        // client retry without blocking a legitimate second session
        // logged for the same trainee later. Same pattern already used
        // for payments (admin.js); sessions had no equivalent guard even
        // though their duration directly drives certified training hours.
        const { rows: dupeSessionRows } = await db.query(
          `SELECT id FROM sessions
           WHERE student_id = ? AND supervisor_id = ? AND session_type = ? AND session_date = ?
             AND duration_minutes = ? AND created_at >= NOW() - INTERVAL 10 SECOND`,
          [studentId, req.user.id, sessionType, date, Number(durationMinutes)]
        );
        if (dupeSessionRows.length) {
          return res.status(409).json({
            error: "This looks like a duplicate of a session just logged. Refresh and check the history before retrying.",
          });
        }
        const sessionInsert = await db.query(
          `INSERT INTO sessions (student_id, supervisor_id, provided_by_supervisor_id, provided_by_guest_trainer_id, provided_by_external_trainer_id, session_type, title, session_date, session_time, duration_minutes, notes, status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            studentId,
            req.user.id,
            recordLead ? recordLead.providedBySupervisorId : null,
            recordLead ? recordLead.providedByGuestTrainerId : null,
            recordLead ? recordLead.providedByExternalTrainerId : null,
            sessionType,
            title || null,
            date,
            time || null,
            Number(durationMinutes),
            content || null,
            isFuture ? "scheduled" : "completed",
          ]
        );
        insertedId = sessionInsert.insertId;
        if (recordContributions.top) await writeContributions(db, "session", insertedId, recordContributions.top);
        if (!isFuture) {
          await db.query(
            `INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, minutes_completed, recorded_by)
             VALUES (?,?,?,?,?,?,?)`,
            [studentId, req.user.id, insertedId, date, attendanceStatus, attendanceStatus === "partial" ? Number(minutesCompleted) : null, req.user.id]
          );
        }
        break;
      }
      case "attendance":
      case "training_hours":
      case "supervision_hours": {
        return res.status(400).json({
          error:
            "Standalone attendance/hours entries are no longer supported -- record attendance together with its training/supervision session, or use a manual hour adjustment for an exception.",
        });
      }
      case "assignment": {
        if (status != null && status !== "" && !LEGACY_ASSIGNMENT_STATUSES.includes(status)) {
          return res.status(400).json({ error: "Status must be 'pending', 'submitted' or 'completed'" });
        }
        // Duplicate-submission guard, same pattern as sessions above: the
        // same trainer giving the same trainee the same title + deadline
        // twice within a minute is a double click or a retry (this single-
        // trainee form has no request key), never a second assignment.
        const { rows: dupeAssignmentRows } = await db.query(
          `SELECT id FROM assignments
           WHERE student_id = ? AND supervisor_id = ? AND title = ? AND due_date <=> ?
             AND created_at >= NOW() - INTERVAL 60 SECOND`,
          [studentId, req.user.id, title || "Untitled assignment", date || null]
        );
        if (dupeAssignmentRows.length) {
          return res.status(409).json({
            error: "This assignment was just added for this trainee. Refresh and check the list before adding it again.",
            code: "duplicate_assignment",
            existingId: dupeAssignmentRows[0].id,
          });
        }
        const insert = await db.query(
          `INSERT INTO assignments (student_id, supervisor_id, title, description, due_date, status)
           VALUES (?,?,?,?,?,?)`,
          [studentId, req.user.id, title || "Untitled assignment", content || null, date || null, status || "pending"]
        );
        insertedId = insert.insertId;
        break;
      }
      case "note": {
        const insert = await db.query(
          `INSERT INTO supervisor_notes (student_id, supervisor_id, note_date, content) VALUES (?,?,?,?)`,
          [studentId, req.user.id, date || null, content || ""]
        );
        insertedId = insert.insertId;
        break;
      }
      case "evaluation": {
        const insert = await db.query(
          `INSERT INTO evaluations (student_id, supervisor_id, evaluation_date, title, score, content)
           VALUES (?,?,?,?,?,?)`,
          [studentId, req.user.id, date || null, title || null, score ?? null, content || null]
        );
        insertedId = insert.insertId;
        break;
      }
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, ?, ?, ?, ?)",
      [
        req.user.id,
        `${recordType.replace(/_/g, " ")} added`,
        recordType,
        studentId,
        JSON.stringify({ recordId: insertedId }),
      ]
    );

    if (recordType === "assignment") {
      const trainer = await getUserContactInfo(db, req.user.id);
      await createNotification(db, {
        recipientId: studentId,
        type: "assignment",
        title: `New assignment: ${title || "Untitled assignment"}`,
        body: content || null,
        relatedEntityType: "assignment",
        relatedEntityId: insertedId,
        email: {
          template: "newAssignment",
          data: { assignmentTitle: title || "Untitled assignment", trainerName: (trainer && trainer.fullName) || "Your trainer", dueDate: date },
          eventKey: `asg-new:${insertedId}`,
        },
      });
      kickOutboxAfter(res);
    } else if (recordType === "training_session" || recordType === "supervision_session" || recordType === "hour_session") {
      const trainer = await getUserContactInfo(db, req.user.id);
      await createNotification(db, {
        recipientId: studentId,
        type: "session",
        title: `New ${sessionTypeLabel} session logged`,
        body: title || null,
        relatedEntityType: "session",
        relatedEntityId: insertedId,
        email: {
          template: "newSession",
          data: {
            sessionTitle: title,
            sessionType: sessionTypeLabel,
            trainerName: (trainer && trainer.fullName) || "Your trainer",
            date,
          },
        },
      });
    }

    const freshRq = buildRecordsQuery(studentId, recordType);
    const { rows: freshRows } = await db.query(freshRq.sql, freshRq.params);
    const [withName] = await attachSupervisorNames(db, freshRows.filter((r) => r.id === insertedId));
    const responseBody = toRecord(withName || freshRows.find((r) => r.id === insertedId));
    if (recordType === "training_session" || recordType === "supervision_session" || recordType === "hour_session") {
      responseBody.attendanceStatus = attendanceStatus;
    }
    res.status(201).json(responseBody);
  })
);

// ---- Session Occasions (Add Session for the whole caseload/Group at once,
// Attendance recorded afterward as a separate step) -- see migration 024
// and utils/groupSessions.js for the full design note. No groupId/roster
// in the URL or body -- "every selected trainee" is simply this ToT's own
// caseload within their Group (loadAssignedStudent's own rule: a ToT never
// logs hours for a trainee not actually assigned to them, even one in the
// same Group), resolved server-side exactly like the old POST
// /group-sessions this replaces. multipart-or-JSON dance mirrors POST
// /assignments above (one shared optional attachment). ---------------------

// POST /api/supervisor/session-occasions
router.post("/session-occasions", (req, res) => {
  const contentType = req.headers["content-type"] || "";

  const handle = async (attachmentFilename, attachmentOriginalName) => {
    const { pool } = require("../db");

    const { rows: meRows } = await pool.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    if (!groupId) {
      return res.status(400).json({ error: "You don't have a Group assigned yet" });
    }

    const { sessionType, title, date, time, durationMinutes, notes } = req.body || {};
    // `days` (multi-day Session) arrives as a real array over JSON, or as a
    // JSON-encoded string field alongside `attachment` over multipart --
    // either way this is the one new thing this route accepts; every
    // existing single-day caller (date/durationMinutes, no `days`) is
    // completely unaffected.
    let days;
    if (Array.isArray(req.body?.days)) days = req.body.days;
    else if (typeof req.body?.days === "string" && req.body.days) {
      try {
        days = JSON.parse(req.body.days);
      } catch {
        return res.status(400).json({ error: "days must be valid JSON" });
      }
    }

    // Narrowed to this ToT's own caseload within the Group, not just Group
    // membership.
    const { rows: eligibleRows } = await pool.query(
      `SELECT id FROM students WHERE group_id = ? AND id IN (SELECT student_id FROM supervisor_students WHERE supervisor_id = ?)`,
      [groupId, req.user.id]
    );
    if (!eligibleRows.length) {
      return res.status(400).json({ error: "You don't have any trainees in your caseload for this Group yet" });
    }
    const studentIds = eligibleRows.map((r) => r.id);

    // "Hours Provided By" (migration 035) -- never trust a submitted id on
    // its own: it must be this same Group's Master Trainer or one of her
    // ToTs, or an unrelated account could be credited with hours it never
    // delivered. Omitted -> defaults to the creator, unchanged from before
    // this field existed. A multi-day Session can also name a different
    // provider per day (each `days[i].providedBySupervisorId`) -- every
    // distinct id referenced anywhere in this request is validated here,
    // up front, so a bad day-level id is rejected before anything is
    // written rather than partway through the per-day loop. Since
    // migration 038 a provider may also be one of this Group's Guest
    // Trainers (providedByGuestTrainerId) -- resolveProviders validates
    // both kinds against the same Group-scoped eligibility list.
    // Several trainers per day (migration 040): every trainer and title is
    // validated against this Group before anything is written.
    const prepared = await prepareSessionContributions(pool, { groupId, body: req.body, days });
    if (prepared.error) return res.status(400).json({ error: prepared.error });
    days = prepared.days;
    const providers = await resolveProviders(pool, { groupId, body: req.body, days });
    if (providers.error) return res.status(400).json({ error: providers.error });
    const topProvider = providers.top || { supervisorId: req.user.id, guestTrainerId: null };
    const resolvedDays = Array.isArray(days) ? applyDayProviders(days, providers.days) : days;

    const result = days
      ? await createMultiDaySession(pool, {
          supervisorId: req.user.id,
          sessionType,
          title,
          notes,
          days: resolvedDays,
          attachmentFilename,
          attachmentOriginalName,
          studentIds,
          contributions: prepared.top,
          trainersMode: prepared.topMode,
          providedBySupervisorId: topProvider.supervisorId,
          providedByGuestTrainerId: topProvider.guestTrainerId,
          providedByExternalTrainerId: topProvider.externalTrainerId,
        })
      : await createSessionOccasion(pool, {
          supervisorId: req.user.id,
          sessionType,
          title,
          date,
          time,
          durationMinutes,
          notes,
          attachmentFilename,
          attachmentOriginalName,
          studentIds,
          contributions: prepared.top,
          trainersMode: prepared.topMode,
          providedBySupervisorId: topProvider.supervisorId,
          providedByGuestTrainerId: topProvider.guestTrainerId,
          providedByExternalTrainerId: topProvider.externalTrainerId,
        });
    if (result.error) return res.status(400).json({ error: result.error });

    const notifiable = days ? result.createdNonFuture : result.isFuture ? [] : result.created;
    if (notifiable.length) {
      const trainer = await getUserContactInfo(pool, req.user.id);
      for (const { studentId, sessionId } of notifiable) {
        await createNotification(pool, {
          recipientId: studentId,
          type: "session",
          title: `New ${result.sessionTypeLabel} session logged`,
          body: title || null,
          relatedEntityType: "session",
          relatedEntityId: sessionId,
          email: {
            template: "newSession",
            data: { sessionTitle: title, sessionType: result.sessionTypeLabel, trainerName: (trainer && trainer.fullName) || "Your trainer", date: date || (days && days[0] && days[0].date) },
          },
        });
      }
    }

    res.status(201).json(days ? { seriesId: result.seriesId, occasions: result.occasions, created: result.created } : { occasionId: result.occasionId, created: result.created });
  };

  if (contentType.includes("multipart/form-data")) {
    sessionAttachmentUpload.single("attachment")(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (req.file) {
        const check = checkFileContent(req.file.path, ["pdf", "office", "image"]);
        if (!check.safe) {
          fs.unlink(req.file.path, () => {});
          return res.status(400).json({ error: check.reason });
        }
        await optimizeImageIfPossible(req.file.path, { maxDimension: 1920 });
      }
      try {
        await handle(req.file ? req.file.filename : null, req.file ? req.file.originalname : null);
      } catch (err) {
        console.error("[supervisor] failed to create session occasion:", err);
        if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
      }
    });
  } else {
    handle(null, null).catch((err) => {
      console.error("[supervisor] failed to create session occasion:", err);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    });
  }
});

// GET /api/supervisor/session-occasions -- this ToT's own Group Sessions
// list, newest first. recordedCount/traineeCount drive the "3/5 recorded"
// summary the list shows before Attendance is opened.
router.get(
  "/session-occasions",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT so.id, so.title, ht.label AS session_type_label, so.session_date, so.session_time, so.duration_minutes,
              COUNT(s.id) AS trainee_count,
              COUNT(a.id) AS recorded_count,
              COALESCE((SELECT full_name FROM guest_trainers WHERE id = so.provided_by_guest_trainer_id), (SELECT full_name FROM external_trainers WHERE id = so.provided_by_external_trainer_id), (SELECT full_name FROM supervisors WHERE id = IF(so.provided_by_guest_trainer_id IS NULL AND so.provided_by_external_trainer_id IS NULL, COALESCE(so.provided_by_supervisor_id, so.supervisor_id), NULL))) AS provided_by_name,
              so.provided_by_guest_trainer_id AS provided_by_guest_id, so.provided_by_external_trainer_id AS provided_by_external_id
       FROM session_occasions so
       JOIN hour_types ht ON ht.code = so.session_type
       LEFT JOIN sessions s ON s.occasion_id = so.id
       LEFT JOIN attendance a ON a.session_id = s.id
       WHERE so.supervisor_id IN (?) AND so.series_id IS NULL
       GROUP BY so.id
       ORDER BY so.session_date DESC, so.created_at DESC`,
      [await teamIds(db, req.user.id)]
    );
    res.json({
      occasions: await attachContributions(db, rows.map((r) => ({
        id: r.id,
        title: r.title,
        sessionTypeLabel: r.session_type_label,
        date: r.session_date,
        time: r.session_time,
        durationMinutes: r.duration_minutes,
        traineeCount: Number(r.trainee_count),
        recordedCount: Number(r.recorded_count),
        providedByName: r.provided_by_name,
        providedByGuestTrainerId: r.provided_by_guest_id ?? null,
        providedByIsGuest: r.provided_by_guest_id != null,
        providedByExternalTrainerId: r.provided_by_external_id ?? null,
        providedByIsExternal: r.provided_by_external_id != null,
      })), (o) => ["occasion", o.id]),
    });
  })
);

// GET /api/supervisor/session-occasions/:id -- one occasion + its roster,
// each trainee's current attendance (if any) already resolved, for the
// Attendance modal.
router.get(
  "/session-occasions/:id",
  asyncRoute(async (req, res, db) => {
    const occasionId = Number(req.params.id);
    const { rows: occRows } = await db.query(
      `SELECT so.id, so.title, so.session_type, ht.label AS session_type_label, so.session_date, so.session_time, so.duration_minutes, so.notes, so.series_id,
              so.supervisor_id AS created_by_id, creator.full_name AS created_by_name,
              IF(so.provided_by_guest_trainer_id IS NULL AND so.provided_by_external_trainer_id IS NULL, COALESCE(so.provided_by_supervisor_id, so.supervisor_id), NULL) AS provided_by_id, COALESCE(guest_provider.full_name, external_provider.full_name, provider.full_name, creator.full_name) AS provided_by_name, guest_provider.id AS provided_by_guest_id, external_provider.id AS provided_by_external_id
       FROM session_occasions so
       JOIN hour_types ht ON ht.code = so.session_type
       JOIN supervisors creator ON creator.id = so.supervisor_id
       LEFT JOIN supervisors provider ON provider.id = so.provided_by_supervisor_id
       LEFT JOIN guest_trainers guest_provider ON guest_provider.id = so.provided_by_guest_trainer_id
       LEFT JOIN external_trainers external_provider ON external_provider.id = so.provided_by_external_trainer_id
       WHERE so.id = ? AND so.supervisor_id IN (?)`,
      [occasionId, await teamIds(db, req.user.id)]
    );
    if (!occRows.length) return res.status(404).json({ error: "Session occasion not found" });
    const o = occRows[0];
    // The day's trainers (migration 040) -- empty for a single-provider day.
    const dayContributions = (await loadContributions(db, "occasion", [o.id])).get(Number(o.id)) || [];

    const { rows: rosterRows } = await db.query(
      `SELECT st.id AS student_id, st.full_name, a.status, a.minutes_completed, a.excuse_reason_code
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       LEFT JOIN attendance a ON a.session_id = s.id
       WHERE s.occasion_id = ?
       ORDER BY st.full_name`,
      [occasionId]
    );

    res.json({
      occasion: {
        id: o.id,
        title: o.title,
        sessionType: o.session_type,
        sessionTypeLabel: o.session_type_label,
        date: o.session_date,
        time: o.session_time,
        durationMinutes: o.duration_minutes,
        notes: o.notes,
        seriesId: o.series_id,
        contributions: dayContributions,
        trainersMode: inferTrainersMode(dayContributions, o.duration_minutes),
        createdBy: { id: o.created_by_id, name: o.created_by_name },
        providedBy: { id: o.provided_by_id, name: o.provided_by_name, guestTrainerId: o.provided_by_guest_id ?? null, isGuest: o.provided_by_guest_id != null, externalTrainerId: o.provided_by_external_id ?? null, isExternal: o.provided_by_external_id != null },
      },
      roster: rosterRows.map((r) => ({
        studentId: r.student_id,
        fullName: r.full_name,
        status: r.status,
        minutesCompleted: r.minutes_completed,
        excuseReasonCode: r.excuse_reason_code,
      })),
    });
  })
);

// PUT /api/supervisor/session-occasions/:id/attendance  { entries: [{studentId, status, minutesCompleted?, excuseReasonCode?}] }
router.put(
  "/session-occasions/:id/attendance",
  asyncRoute(async (req, res, db) => {
    const occasionId = Number(req.params.id);
    const { entries } = req.body || {};

    const result = await recordSessionOccasionAttendance(db, {
      occasionId,
      supervisorId: await teamIds(db, req.user.id),
      recordedBy: req.user.id,
      entries,
    });
    if (result.error) {
      const status = result.error === "Session occasion not found" ? 404 : 400;
      return res.status(status).json({ error: result.error });
    }

    res.json({ updated: result.updated });
  })
);

// PUT /api/supervisor/session-occasions/:id -- edit one day's own info
// (date/time/duration/title/notes/sessionType). Works for an ordinary
// single-day Session and for one day of a multi-day Session alike --
// editing a multi-day Session's days as a set is PUT /session-series/:id
// below. sessionType is optional -- omitted, the occasion keeps its
// current type.
router.put(
  "/session-occasions/:id",
  asyncRoute(async (req, res, db) => {
    const { date, time, durationMinutes, title, notes, sessionType } = req.body || {};
    const occasionId = Number(req.params.id);

    // Internal trainer or Guest Trainer (migration 038), validated against
    // this Group -- re-submitting the occasion's own current provider
    // unchanged is always allowed (see resolveProviders).
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    const existingDayContributions = await existingContributionChoices(db, "occasion", [occasionId]);
    const prepared = await prepareSessionContributions(db, { groupId, body: req.body, existing: existingDayContributions });
    if (prepared.error) return res.status(400).json({ error: prepared.error });
    const providers = await resolveProviders(db, {
      groupId,
      body: req.body,
      existing: await existingProvidersForOccasion(db, occasionId, await teamIds(db, req.user.id)),
    });
    if (providers.error) return res.status(400).json({ error: providers.error });

    const result = await updateSessionOccasion(db, {
      occasionId,
      supervisorId: await teamIds(db, req.user.id),
      date,
      time,
      durationMinutes,
      title,
      notes,
      sessionType,
      contributions: prepared.top,
      trainersMode: prepared.topMode,
      providedBySupervisorId: providers.top ? providers.top.supervisorId : undefined,
      providedByGuestTrainerId: providers.top ? providers.top.guestTrainerId : undefined,
      providedByExternalTrainerId: providers.top ? providers.top.externalTrainerId : undefined,
    });
    if (result.error) {
      return res.status(result.error === "Session occasion not found" ? 404 : 400).json({ error: result.error });
    }
    res.json({ updated: true });
  })
);

// DELETE /api/supervisor/session-occasions/:id
router.delete(
  "/session-occasions/:id",
  asyncRoute(async (req, res, db) => {
    const result = await deleteSessionOccasion(db, { occasionId: Number(req.params.id), supervisorId: await teamIds(db, req.user.id) });
    if (result.error) return res.status(404).json({ error: result.error });
    if (result.attachmentFilename) {
      const filePath = path.join(config.uploadsDir, "sessions", result.attachmentFilename);
      fs.unlink(filePath, (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete session attachment file:", err);
      });
    }
    res.json({ success: true });
  })
);

// ---- Multi-day Sessions (session_series) ----------------------------------
// A named Session spanning several dates -- see migration 030 and
// utils/groupSessions.js's module comment for the design. Listed and
// edited/deleted as one unit here; each day's own Attendance is still
// recorded through the existing PUT /session-occasions/:id/attendance,
// one day at a time, completely unchanged.

// GET /api/supervisor/session-series -- this ToT's own multi-day Sessions,
// newest first, with the per-day total duration already summed.
router.get(
  "/session-series",
  asyncRoute(async (req, res, db) => {
    // Correlated scalar subqueries on purpose, not the LEFT JOIN ...
    // GROUP BY this used to be -- joining session_occasions through to
    // sessions/attendance to aggregate in one query fans a single day's
    // row out to one-per-trainee before SUM(so.duration_minutes) ever
    // runs, inflating a Session's real total (e.g. 3 days x 5h = 15h) by
    // its trainee count (17 trainees -> 255h shown instead of 15h). Each
    // total here is now computed independently against session_occasions
    // alone, so no join fan-out can multiply it.
    const { rows } = await db.query(
      `SELECT ss.id, ss.title, ht.label AS session_type_label, ss.notes,
              (SELECT MIN(so.session_date) FROM session_occasions so WHERE so.series_id = ss.id) AS start_date,
              (SELECT MAX(so.session_date) FROM session_occasions so WHERE so.series_id = ss.id) AS end_date,
              (SELECT COUNT(*) FROM session_occasions so WHERE so.series_id = ss.id) AS day_count,
              (SELECT SUM(so.duration_minutes) FROM session_occasions so WHERE so.series_id = ss.id) AS total_minutes,
              (SELECT COUNT(DISTINCT s.student_id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id WHERE so.series_id = ss.id) AS trainee_count,
              (SELECT COUNT(DISTINCT s.id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id WHERE so.series_id = ss.id) AS slot_count,
              (SELECT COUNT(a.id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id JOIN attendance a ON a.session_id = s.id WHERE so.series_id = ss.id) AS recorded_count,
              (SELECT COUNT(a.id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id JOIN attendance a ON a.session_id = s.id
                WHERE so.series_id = ss.id AND a.status IN ('present', 'partial')) AS present_count,
              COALESCE((SELECT full_name FROM guest_trainers WHERE id = ss.provided_by_guest_trainer_id), (SELECT full_name FROM external_trainers WHERE id = ss.provided_by_external_trainer_id), (SELECT full_name FROM supervisors WHERE id = IF(ss.provided_by_guest_trainer_id IS NULL AND ss.provided_by_external_trainer_id IS NULL, COALESCE(ss.provided_by_supervisor_id, ss.supervisor_id), NULL))) AS provided_by_name,
              ss.provided_by_guest_trainer_id AS provided_by_guest_id, ss.provided_by_external_trainer_id AS provided_by_external_id
       FROM session_series ss
       JOIN hour_types ht ON ht.code = ss.session_type
       WHERE ss.supervisor_id IN (?)
       ORDER BY start_date DESC, ss.created_at DESC`,
      [await teamIds(db, req.user.id)]
    );
    // Who delivered each Session is summarized from its days -- see
    // utils/seriesProviders.js for why the series row's own provider isn't.
    const summaries = await summarizeSeriesProviders(db, rows.map((r) => r.id));
    res.json({
      series: rows.map((r) => applySeriesSummary({
        id: r.id,
        title: r.title,
        sessionTypeLabel: r.session_type_label,
        notes: r.notes,
        startDate: r.start_date,
        endDate: r.end_date,
        dayCount: Number(r.day_count),
        totalMinutes: Number(r.total_minutes) || 0,
        traineeCount: Number(r.trainee_count),
        // recordedCount is out of slotCount (trainees x days), not
        // traineeCount -- e.g. 3 trainees over 5 days is 15 possible
        // attendance entries, never 3.
        slotCount: Number(r.slot_count),
        recordedCount: Number(r.recorded_count),
        presentCount: Number(r.present_count),
        providedByName: r.provided_by_name,
        providedByGuestTrainerId: r.provided_by_guest_id ?? null,
        providedByIsGuest: r.provided_by_guest_id != null,
        providedByExternalTrainerId: r.provided_by_external_id ?? null,
        providedByIsExternal: r.provided_by_external_id != null,
      }, summaries.get(Number(r.id)))),
    });
  })
);

// GET /api/supervisor/session-series/:id -- one Session's own days, each
// with its own recorded/trainee counts, for the Edit modal's day list.
router.get(
  "/session-series/:id",
  asyncRoute(async (req, res, db) => {
    const seriesId = Number(req.params.id);
    const { rows: seriesRows } = await db.query(
      `SELECT ss.id, ss.title, ss.session_type, ht.label AS session_type_label, ss.notes,
              ss.supervisor_id AS created_by_id, creator.full_name AS created_by_name,
              IF(ss.provided_by_guest_trainer_id IS NULL AND ss.provided_by_external_trainer_id IS NULL, COALESCE(ss.provided_by_supervisor_id, ss.supervisor_id), NULL) AS provided_by_id, COALESCE(guest_provider.full_name, external_provider.full_name, provider.full_name, creator.full_name) AS provided_by_name, guest_provider.id AS provided_by_guest_id, external_provider.id AS provided_by_external_id
       FROM session_series ss
       JOIN hour_types ht ON ht.code = ss.session_type
       JOIN supervisors creator ON creator.id = ss.supervisor_id
       LEFT JOIN supervisors provider ON provider.id = ss.provided_by_supervisor_id
       LEFT JOIN guest_trainers guest_provider ON guest_provider.id = ss.provided_by_guest_trainer_id
       LEFT JOIN external_trainers external_provider ON external_provider.id = ss.provided_by_external_trainer_id
       WHERE ss.id = ? AND ss.supervisor_id IN (?)`,
      [seriesId, await teamIds(db, req.user.id)]
    );
    if (!seriesRows.length) return res.status(404).json({ error: "Session not found" });
    const sr = seriesRows[0];

    const { rows: dayRows } = await db.query(
      `SELECT so.id, so.session_date, so.session_time, so.duration_minutes,
              COUNT(s.id) AS trainee_count, COUNT(a.id) AS recorded_count,
              COUNT(CASE WHEN a.status IN ('present', 'partial') THEN 1 END) AS present_count,
              COUNT(CASE WHEN a.status = 'present' THEN 1 END) AS present_only_count,
              COUNT(CASE WHEN a.status = 'partial' THEN 1 END) AS partial_count,
              COUNT(CASE WHEN a.status = 'absent' THEN 1 END) AS absent_count,
              COUNT(CASE WHEN a.status = 'excused' THEN 1 END) AS excused_count,
              IF(so.provided_by_guest_trainer_id IS NULL AND so.provided_by_external_trainer_id IS NULL, COALESCE(so.provided_by_supervisor_id, so.supervisor_id), NULL) AS provided_by_id,
              COALESCE((SELECT full_name FROM guest_trainers WHERE id = so.provided_by_guest_trainer_id), (SELECT full_name FROM external_trainers WHERE id = so.provided_by_external_trainer_id), (SELECT full_name FROM supervisors WHERE id = IF(so.provided_by_guest_trainer_id IS NULL AND so.provided_by_external_trainer_id IS NULL, COALESCE(so.provided_by_supervisor_id, so.supervisor_id), NULL))) AS provided_by_name,
              so.provided_by_guest_trainer_id AS provided_by_guest_id, so.provided_by_external_trainer_id AS provided_by_external_id
       FROM session_occasions so
       LEFT JOIN sessions s ON s.occasion_id = so.id
       LEFT JOIN attendance a ON a.session_id = s.id
       WHERE so.series_id = ?
       GROUP BY so.id
       ORDER BY so.session_date`,
      [seriesId]
    );

    const { rows: rosterRows } = await db.query(
      `SELECT DISTINCT st.id AS student_id, st.full_name
       FROM sessions s JOIN students st ON st.id = s.student_id
       JOIN session_occasions so ON so.id = s.occasion_id
       WHERE so.series_id = ? ORDER BY st.full_name`,
      [seriesId]
    );

    const summary = (await summarizeSeriesProviders(db, [sr.id])).get(Number(sr.id));
    res.json({
      series: {
        id: sr.id,
        title: sr.title,
        sessionType: sr.session_type,
        sessionTypeLabel: sr.session_type_label,
        notes: sr.notes,
        createdBy: { id: sr.created_by_id, name: sr.created_by_name },
        // The Session-wide DEFAULT provider (what a day with none of its own
        // falls back to) -- not "who delivered it"; see providers below.
        providedBy: { id: sr.provided_by_id, name: sr.provided_by_name, guestTrainerId: sr.provided_by_guest_id ?? null, isGuest: sr.provided_by_guest_id != null, externalTrainerId: sr.provided_by_external_id ?? null, isExternal: sr.provided_by_external_id != null },
        // Who actually delivered it, summarized from each day's own provider.
        providers: summary ? summary.providers : [],
        mixedProviders: !!(summary && summary.mixedProviders),
        deliveredByName: summary ? summary.providedByName : sr.provided_by_name,
      },
      days: await attachContributions(db, dayRows.map((r) => {
        const traineeCount = Number(r.trainee_count);
        const recordedCount = Number(r.recorded_count);
        const presentCount = Number(r.present_count);
        return {
          occasionId: r.id,
          date: r.session_date,
          time: r.session_time,
          durationMinutes: r.duration_minutes,
          traineeCount,
          recordedCount,
          presentCount,
          presentOnlyCount: Number(r.present_only_count),
          partialCount: Number(r.partial_count),
          absentCount: Number(r.absent_count),
          excusedCount: Number(r.excused_count),
          pendingCount: traineeCount - recordedCount,
          // Total attended trainee-slots / total expected trainee-slots for
          // this one day -- same pooled formula the multi-day aggregate
          // uses across all days (see UNION_BASE in activitiesQuery.js),
          // never an average of per-trainee percentages.
          attendanceRate: traineeCount > 0 ? Math.round((presentCount / traineeCount) * 10000) / 100 : null,
          // This day's own provider (migration 035) -- a Session's days
          // don't have to share one provider (e.g. day 1 delivered by the
          // Master Trainer, day 2 by a different ToT); falls back to the
          // creator like every other provided_by_supervisor_id read.
          providedBySupervisorId: r.provided_by_id,
          providedByName: r.provided_by_name,
          providedByGuestTrainerId: r.provided_by_guest_id ?? null,
          providedByIsGuest: r.provided_by_guest_id != null,
          providedByExternalTrainerId: r.provided_by_external_id ?? null,
          providedByIsExternal: r.provided_by_external_id != null,
        };
      }), (d) => ["occasion", d.occasionId]),
      roster: rosterRows.map((r) => ({ studentId: r.student_id, fullName: r.full_name })),
    });
  })
);

// PUT /api/supervisor/session-series/:id  { title?, notes?, days: [{occasionId?, date, time?, durationMinutes}] }
router.put(
  "/session-series/:id",
  asyncRoute(async (req, res, db) => {
    const { sessionType, title, notes, days } = req.body || {};
    const seriesId = Number(req.params.id);

    // Same "every distinct provider referenced anywhere in this request"
    // check as POST /session-occasions -- including each day's own
    // override, internal or Guest Trainer (migration 038). Providers this
    // Session already stores stay valid unchanged (see resolveProviders).
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    const { rows: seriesDayRows } = await db.query("SELECT id FROM session_occasions WHERE series_id = ?", [seriesId]);
    const existingSeriesContributions = await existingContributionChoices(db, "occasion", seriesDayRows.map((r) => r.id));
    const prepared = await prepareSessionContributions(db, { groupId, body: req.body, days, existing: existingSeriesContributions });
    if (prepared.error) return res.status(400).json({ error: prepared.error });
    const providers = await resolveProviders(db, {
      groupId,
      body: req.body,
      days: prepared.days,
      existing: await existingProvidersForSeries(db, seriesId, await teamIds(db, req.user.id)),
    });
    if (providers.error) return res.status(400).json({ error: providers.error });

    const { rows } = await db.query(
      `SELECT DISTINCT s.student_id FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id WHERE so.series_id = ?`,
      [Number(req.params.id)]
    );
    const result = await updateSessionSeries(db, {
      seriesId,
      supervisorId: await teamIds(db, req.user.id),
      sessionType,
      title,
      notes,
      days: Array.isArray(prepared.days) ? applyDayProviders(prepared.days, providers.days) : prepared.days,
      studentIds: rows.map((r) => r.student_id),
      providedBySupervisorId: providers.top ? providers.top.supervisorId : undefined,
      providedByGuestTrainerId: providers.top ? providers.top.guestTrainerId : undefined,
      providedByExternalTrainerId: providers.top ? providers.top.externalTrainerId : undefined,
    });
    if (result.error) return res.status(result.error === "Session not found" ? 404 : 400).json({ error: result.error });
    res.json({ updated: true });
  })
);

// DELETE /api/supervisor/session-series/:id -- removes the whole
// multi-day Session (every day, cascading to each day's attendance).
router.delete(
  "/session-series/:id",
  asyncRoute(async (req, res, db) => {
    const result = await deleteSessionSeries(db, { seriesId: Number(req.params.id), supervisorId: await teamIds(db, req.user.id) });
    if (result.error) return res.status(404).json({ error: result.error });
    for (const filename of result.attachmentFilenames) {
      const filePath = path.join(config.uploadsDir, "sessions", filename);
      fs.unlink(filePath, (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete session attachment file:", err);
      });
    }
    res.json({ success: true });
  })
);

// ---- Training Activities (redesigned) -- one row per real-world
// activity (a Group Session occasion OR a single-trainee session), never
// one row per trainee under an occasion. See utils/activitiesQuery.js for
// the full design note; this replaces the old client-side N+1
// GET /students/:id loop the previous flat list used. --------------------

// PUT /api/supervisor/activities/:kind/:id/plan
//   { action: "cancel" | "restore" | "reschedule", date?, time? }
// kind: session (a single-trainee activity) | occasion (a Group Session
// day). Only activities this account logged (or a co-Master Trainer of the
// same Group) -- the same rule as editing or deleting them
// (utils/activityPlan.js).
router.put(
  "/activities/:kind/:id/plan",
  asyncRoute(async (req, res, db) => {
    const { action, date, time } = req.body || {};
    const result = await planActivity(db, {
      kind: req.params.kind,
      id: req.params.id,
      ownerIds: await teamIds(db, req.user.id),
      actorId: req.user.id,
      action,
      date,
      time,
      allowedKinds: ["session", "occasion"],
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ activity: result.activity });
  })
);

// GET /api/supervisor/activities?search=&type=&dateFrom=&dateTo=&traineeId=&sort=&page=&pageSize=
router.get(
  "/activities",
  asyncRoute(async (req, res, db) => {
    const filters = {
      search: req.query.search,
      type: req.query.type,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
      traineeId: req.query.traineeId,
      sort: req.query.sort,
      page: req.query.page,
      pageSize: req.query.pageSize,
    };
    const listQuery = buildActivitiesQuery(req.user.id, filters);
    const countQuery = buildCountQuery(req.user.id, filters);
    const [{ rows }, { rows: countRows }] = await Promise.all([
      db.query(listQuery.sql, listQuery.params),
      db.query(countQuery.sql, countQuery.params),
    ]);

    // A 'series' row's provider is summarized from its days (see
    // utils/seriesProviders.js); 'occasion'/'single' rows are one day each.
    const summaries = await summarizeSeriesProviders(db, rows.filter((r) => r.kind === "series").map((r) => r.id));
    const withSummary = (item) => (item.kind === "series" ? applySeriesSummary(item, summaries.get(Number(item.id))) : item);
    res.json({
      activities: await attachContributions(db, rows.map((r) => withSummary({
        id: r.id,
        kind: r.kind, // 'occasion' | 'single' | 'series'
        title: r.title,
        typeCode: r.type_code,
        typeLabel: r.type_label,
        date: r.activity_date,
        time: r.activity_time,
        durationMinutes: r.duration_minutes,
        notes: r.notes,
        traineeCount: Number(r.trainee_count),
        recordedCount: Number(r.recorded_count),
        // Actually-present count (status IN present/partial) -- what the
        // Attendance column's progress bar/fraction is measured against,
        // as distinct from recordedCount (has any status entered at all).
        presentCount: Number(r.present_count),
        // 'occasion'/'series' only -- the progress bar's real denominator
        // (trainees x days for a multi-day 'series' row, same as
        // traineeCount for a single-day 'occasion' row).
        slotCount: Number(r.slot_count),
        // 'series' only -- how many days it spans, for the "(N-day
        // Session)" badge; always 1 for 'occasion'/'single'.
        dayCount: Number(r.day_count),
        // 'single' kind only -- lets the row render/edit/delete without a
        // second round-trip; always null for an 'occasion'/'series' row
        // (multiple trainees, see the expand panel's own roster/day fetch
        // instead).
        studentId: r.student_id,
        studentName: r.student_name,
        studentCode: r.student_code,
        attendanceStatus: r.attendance_status,
        // scheduled | completed | cancelled ('occasion'/'single'; null for a
        // whole multi-day Session) -- with planKind for Cancel / Reschedule
        // (PUT /activities/:kind/:id/plan).
        status: r.activity_status || null,
        planKind: r.kind === "occasion" ? "occasion" : r.kind === "single" ? "session" : null,
        providedById: r.provided_by_id,
        providedByName: r.provided_by_name,
        providedByGuestTrainerId: r.provided_by_guest_id ?? null,
        providedByIsGuest: r.provided_by_guest_id != null,
        providedByExternalTrainerId: r.provided_by_external_id ?? null,
        providedByIsExternal: r.provided_by_external_id != null,
      })), (a) => (a.kind === "occasion" ? ["occasion", a.id] : a.kind === "single" ? ["session", a.id] : null)),
      total: Number(countRows[0].total),
      page: listQuery.page,
      pageSize: listQuery.pageSize,
    });
  })
);

// GET /api/supervisor/activities/summary -- compact top-of-page totals,
// always unfiltered (the caller's whole caseload picture).
router.get(
  "/activities/summary",
  asyncRoute(async (req, res, db) => {
    const summary = await buildActivitiesSummary(db, req.user.id);
    res.json(summary);
  })
);

// PUT /api/supervisor/records/:recordType/:recordId
router.put(
  "/records/:recordType/:recordId",
  asyncRoute(async (req, res, db) => {
    const { recordType, recordId } = req.params;
    const meta = RECORD_TYPE_TABLES[recordType];
    if (!meta) return res.status(400).json({ error: "Unknown record type" });

    const { rows: existingRows } = await db.query(`SELECT * FROM ${meta.table} WHERE id = ?`, [recordId]);
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: "Record not found" });

    const { rows: assignRows } = await db.query(
      "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
      [req.user.id, existing.student_id]
    );
    if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
    // Sharing caseload access to a trainee (e.g. two ToTs, or a ToT and
    // their Master Trainer, both linked via supervisor_students) is not
    // the same as owning a specific record about that trainee -- every
    // table behind RECORD_TYPE_TABLES has its own supervisor_id tracking
    // who actually created it. Without this check, any supervisor sharing
    // the trainee could silently overwrite or delete another supervisor's
    // session/assignment/note/evaluation. Master Trainer gets no special
    // case here: their existing oversight of a ToT's trainee-facing
    // records is deliberately read-only (see Mastertrainer.js), and this
    // route doesn't extend that into write access.
    // A co-Master Trainer of the same Group (utils/groupTeam.js) manages
    // these records as their own; for a ToT this is still only themself.
    if (!(await teamIds(db, req.user.id)).includes(Number(existing.supervisor_id))) {
      return res.status(403).json({ error: "You can only edit records you created" });
    }

    const { date, time, status, title, content, score, attendanceStatus, minutesCompleted, sessionType, hourTypeCode } = req.body || {};
    let { durationMinutes } = req.body || {};

    if (recordType === "training_session" || recordType === "supervision_session" || recordType === "hour_session") {
      // A single-trainee session's type (training_session/supervision_session/
      // hour_session) used to be treated as immutable on edit -- all three
      // actually live in the same `sessions` table (RECORD_TYPE_TABLES), so
      // there's no cross-table move to worry about; only its session_type
      // value needs to change, same as the Group Session edit path already
      // does via updateSessionOccasion.
      // Several trainers on this session (migration 040) -- only for a
      // standalone session; a Group Session day's trainers are edited on
      // the Group Session itself. Sending contributions replaces them
      // (duration = the longest when they worked together, their sum when
      // separately -- trainersMode; an older page that doesn't send it keeps
      // the session's current choice); an older request changing only the
      // duration is refused when there are several trainers, and kept in
      // sync when there is exactly one.
      const { rows: myGroupRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
      const recordContributions = await prepareSessionContributions(db, {
        groupId: myGroupRows.length ? myGroupRows[0].group_id : null,
        body: req.body,
        existing: await existingContributionChoices(db, "session", [recordId]),
      });
      if (recordContributions.error) return res.status(400).json({ error: recordContributions.error });
      let recordContribs = recordContributions.top || null;
      const currentContribs = (await loadContributions(db, "session", [recordId])).get(Number(recordId)) || [];
      const recordMode = resolveTrainersMode(recordContributions.topMode, currentContribs, existing.duration_minutes);
      if (recordContribs && existing.occasion_id) {
        return res.status(400).json({ error: "This activity is part of a Group Session -- edit its trainers on the Group Session instead" });
      }
      if (!recordContribs && durationMinutes != null && !existing.occasion_id) {
        const current = await existingContributionChoices(db, "session", [recordId]);
        if (current.length) {
          // Compared with the session as saved, whichever way its trainers worked.
          if (Number(existing.duration_minutes) !== Number(durationMinutes)) {
            if (current.length > 1) return res.status(400).json({ error: "This session has several trainers -- change each trainer's hours in the trainers list instead" });
            recordContribs = [{ ...current[0], minutes: Number(durationMinutes) }];
          }
        }
      }
      if (recordContribs && recordContribs.length) {
        durationMinutes = dayLength(recordContribs, recordMode);
        const lead = leadProvider(recordContribs);
        await db.query(
          "UPDATE sessions SET provided_by_supervisor_id = ?, provided_by_guest_trainer_id = ?, provided_by_external_trainer_id = ? WHERE id = ?",
          [lead.providedBySupervisorId, lead.providedByGuestTrainerId, lead.providedByExternalTrainerId, recordId]
        );
        await writeContributions(db, "session", recordId, recordContribs);
      }
      const newType = hourTypeCode || sessionType;
      if (newType && newType !== existing.session_type) {
        const { rows: htRows } = await db.query("SELECT code FROM hour_types WHERE code = ? AND is_active = 1", [newType]);
        if (!htRows.length) return res.status(400).json({ error: "That session type does not exist or is inactive" });
      }
      await db.query(
        `UPDATE sessions SET
          session_date = COALESCE(?, session_date), session_time = COALESCE(?, session_time),
          duration_minutes = COALESCE(?, duration_minutes), title = COALESCE(?, title),
          notes = COALESCE(?, notes), session_type = COALESCE(?, session_type), updated_at = NOW()
         WHERE id = ?`,
        [date ?? null, time ?? null, durationMinutes ?? null, title ?? null, content ?? null, newType || null, recordId]
      );
      // Completing a previously-scheduled session: it may not have an
      // attendance row yet (none is created at scheduling time, since
      // attendance can't be known in advance -- see the POST handler
      // above), so this upserts rather than assuming UPDATE will match a
      // row. Also flips the session's own lifecycle status to 'completed'
      // now that attendance -- and therefore its hours -- are known.
      if (["present", "absent", "excused", "partial"].includes(attendanceStatus)) {
        if (attendanceStatus === "partial") {
          if (!(Number.isFinite(Number(minutesCompleted)) && Number(minutesCompleted) >= 0)) {
            return res.status(400).json({ error: "minutesCompleted is required and must be a non-negative number when attendanceStatus is 'partial'" });
          }
          // Effective duration is whatever this same request just set, or
          // (COALESCE's own fallback) the record's existing duration --
          // already fetched above as `existing`. Only ever enforced
          // client-side before; see the identical check on POST above for
          // why that's not enough on its own.
          const effectiveDurationMinutes = durationMinutes ?? existing.duration_minutes;
          if (Number(minutesCompleted) > Number(effectiveDurationMinutes)) {
            return res.status(400).json({
              error: `minutesCompleted (${Number(minutesCompleted)}) can't exceed the session's own duration (${Number(effectiveDurationMinutes)} minutes)`,
            });
          }
        }
        const minutesToStore = attendanceStatus === "partial" ? Number(minutesCompleted) : null;
        const { rows: attRows } = await db.query("SELECT id FROM attendance WHERE session_id = ?", [recordId]);
        if (attRows.length) {
          await db.query("UPDATE attendance SET status = ?, minutes_completed = ? WHERE session_id = ?", [attendanceStatus, minutesToStore, recordId]);
        } else {
          await db.query(
            `INSERT INTO attendance (student_id, supervisor_id, session_id, attendance_date, status, minutes_completed, recorded_by)
             VALUES (?, ?, ?, (SELECT session_date FROM sessions WHERE id = ?), ?, ?, ?)`,
            [existing.student_id, existing.supervisor_id, recordId, recordId, attendanceStatus, minutesToStore, req.user.id]
          );
        }
        await db.query("UPDATE sessions SET status = 'completed' WHERE id = ? AND status = 'scheduled'", [recordId]);
      }
    } else if (recordType === "attendance") {
      await db.query(
        `UPDATE attendance SET attendance_date = COALESCE(?, attendance_date), status = COALESCE(?, status),
          notes = COALESCE(?, notes), minutes_completed = COALESCE(?, minutes_completed) WHERE id = ?`,
        [date ?? null, status ?? null, content ?? null, minutesCompleted ?? null, recordId]
      );
    } else if (recordType === "training_hours" || recordType === "supervision_hours") {
      const hours = durationMinutes != null ? Number(durationMinutes) / 60 : null;
      await db.query(
        `UPDATE ${meta.table} SET hour_date = COALESCE(?, hour_date), hours = COALESCE(?, hours), description = COALESCE(?, description) WHERE id = ?`,
        [date ?? null, hours, content ?? null, recordId]
      );
    } else if (recordType === "assignment") {
      if (status != null && status !== "" && !LEGACY_ASSIGNMENT_STATUSES.includes(status)) {
        return res.status(400).json({ error: "Status must be 'pending', 'submitted' or 'completed'" });
      }
      await db.query(
        `UPDATE assignments SET due_date = COALESCE(?, due_date), status = COALESCE(?, status), title = COALESCE(?, title), description = COALESCE(?, description), updated_at = NOW() WHERE id = ?`,
        [date ?? null, status ?? null, title ?? null, content ?? null, recordId]
      );
    } else if (recordType === "note") {
      await db.query(
        `UPDATE supervisor_notes SET note_date = COALESCE(?, note_date), content = COALESCE(?, content), updated_at = NOW() WHERE id = ?`,
        [date ?? null, content ?? null, recordId]
      );
    } else if (recordType === "evaluation") {
      await db.query(
        `UPDATE evaluations SET evaluation_date = COALESCE(?, evaluation_date), title = COALESCE(?, title), score = COALESCE(?, score), content = COALESCE(?, content), updated_at = NOW() WHERE id = ?`,
        [date ?? null, title ?? null, score ?? null, content ?? null, recordId]
      );
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, ?, ?, ?, ?)",
      [req.user.id, `${recordType.replace(/_/g, " ")} updated`, recordType, recordId, JSON.stringify(existing)]
    );

    // buildRecordsQuery derives record_type live from the row's own current
    // session_type (see recordsQuery.js's CASE expression) -- after a real
    // type change above, filtering by the URL's original recordType would
    // no longer match the row at all (it now computes to a different
    // synthetic type), leaving freshRows empty and toRecord(undefined)
    // crashing. Re-derive the type the row actually has now instead.
    let effectiveRecordType = recordType;
    if (recordType === "training_session" || recordType === "supervision_session" || recordType === "hour_session") {
      const newType = hourTypeCode || sessionType;
      if (newType) {
        effectiveRecordType = newType === "training" ? "training_session" : newType === "supervision" ? "supervision_session" : "hour_session";
      }
    }
    const freshRq = buildRecordsQuery(existing.student_id, effectiveRecordType);
    const { rows: freshRows } = await db.query(freshRq.sql, freshRq.params);
    const [withName] = await attachSupervisorNames(db, freshRows.filter((r) => String(r.id) === String(recordId)));
    res.json(toRecord(withName));
  })
);

// DELETE /api/supervisor/records/:recordType/:recordId
router.delete(
  "/records/:recordType/:recordId",
  asyncRoute(async (req, res, db) => {
    const { recordType, recordId } = req.params;
    const meta = RECORD_TYPE_TABLES[recordType];
    if (!meta) return res.status(400).json({ error: "Unknown record type" });

    const { rows: existingRows } = await db.query(`SELECT * FROM ${meta.table} WHERE id = ?`, [recordId]);
    if (!existingRows.length) return res.status(404).json({ error: "Record not found" });
    const existing = existingRows[0];

    const { rows: assignRows } = await db.query(
      "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
      [req.user.id, existing.student_id]
    );
    if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
    // Same author-only rule as the PUT above -- shared caseload access
    // isn't ownership of a specific record. No Master Trainer exception:
    // their oversight of a ToT's trainee-facing records is deliberately
    // read-only elsewhere in the app.
    if (!(await teamIds(db, req.user.id)).includes(Number(existing.supervisor_id))) {
      return res.status(403).json({ error: "You can only delete records you created" });
    }

    if (recordType === "assignment") {
      // assignment_submissions has ON DELETE CASCADE: deleting a recipient
      // row that already has work on it would silently destroy the
      // trainee's submitted files' records, grades and feedback.
      const { rows: subRows } = await db.query("SELECT COUNT(*) AS n FROM assignment_submissions WHERE assignment_id = ?", [recordId]);
      if (Number(subRows[0].n) > 0) {
        return res.status(409).json({ error: "This assignment already has submissions, so it can't be deleted. Its history is kept.", code: "has_submissions" });
      }
    }
    if (recordType === "training_session" || recordType === "supervision_session" || recordType === "hour_session") {
      // Attendance is 1:1 with its session going forward (created together
      // by POST /records) -- deleting the session without its attendance
      // row would otherwise leave an orphaned attendance record (the FK is
      // ON DELETE SET NULL, not CASCADE, precisely so a legacy unlinked
      // attendance row is never silently destroyed by an unrelated delete).
      await db.query("DELETE FROM attendance WHERE session_id = ?", [recordId]);
    }
    await db.query(`DELETE FROM ${meta.table} WHERE id = ?`, [recordId]);
    if (recordType === "assignment" && existing.attachment_filename) {
      const filePath = path.join(config.uploadsDir, "assignments", existing.attachment_filename);
      fs.unlink(filePath, (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete assignment attachment file:", err);
      });
    }
    if (recordType === "note" && existing.attachment_filename) {
      const filePath = path.join(config.uploadsDir, "notes", existing.attachment_filename);
      fs.unlink(filePath, (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete note attachment file:", err);
      });
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, ?, ?, ?, ?)",
      [req.user.id, `${recordType.replace(/_/g, " ")} deleted`, recordType, recordId, JSON.stringify(existing)]
    );
    res.json({ success: true });
  })
);

// POST /api/supervisor/records/note/:recordId/attachment -- upload/replace
// a Notes record's own optional "Memo" file. Deliberately a separate
// endpoint from the generic PUT above (not folded into it) so it can use
// multer for multipart/form-data without disturbing the generic
// records PUT/POST's plain-JSON, single-transaction shape used by every
// other record type.
router.post("/records/note/:recordId/attachment", (req, res) => {
  const { pool } = require("../db");
  const recordId = Number(req.params.recordId);

  const handle = async () => {
    const { rows } = await pool.query("SELECT * FROM supervisor_notes WHERE id = ?", [recordId]);
    if (!rows.length) return res.status(404).json({ error: "Note not found" });
    const existing = rows[0];
    const { rows: assignRows } = await pool.query(
      "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
      [req.user.id, existing.student_id]
    );
    if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
    if (!(await teamIds(db, req.user.id)).includes(Number(existing.supervisor_id))) {
      return res.status(403).json({ error: "You can only attach a Memo to a note you wrote" });
    }
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const check = checkFileContent(req.file.path, ["pdf", "office", "image"]);
    if (!check.safe) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: check.reason });
    }
    await optimizeImageIfPossible(req.file.path, { maxDimension: 1920 });

    await pool.query(
      "UPDATE supervisor_notes SET attachment_filename = ?, attachment_original_name = ? WHERE id = ?",
      [req.file.filename, req.file.originalname, recordId]
    );
    // Replacing an existing Memo -- clean up the file it's replacing so
    // uploads don't accumulate orphaned files on disk.
    if (existing.attachment_filename) {
      const oldPath = path.join(config.uploadsDir, "notes", existing.attachment_filename);
      fs.unlink(oldPath, (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete replaced note attachment file:", err);
      });
    }
    res.json({ attachmentFilename: req.file.filename, attachmentOriginalName: req.file.originalname });
  };

  // requireAuth/requireSupervisor already ran via this router's own
  // router.use() above (see top of file) -- req.user is already populated.
  noteAttachmentUpload.single("attachment")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    handle().catch((err) => {
      console.error("[supervisor] note attachment upload failed:", err);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    });
  });
});

// DELETE /api/supervisor/records/note/:recordId/attachment -- removes a
// Notes record's Memo file without deleting the note itself.
router.delete(
  "/records/note/:recordId/attachment",
  asyncRoute(async (req, res, db) => {
    const recordId = Number(req.params.recordId);
    const { rows } = await db.query("SELECT * FROM supervisor_notes WHERE id = ?", [recordId]);
    if (!rows.length) return res.status(404).json({ error: "Note not found" });
    const existing = rows[0];
    const { rows: assignRows } = await db.query(
      "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
      [req.user.id, existing.student_id]
    );
    if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
    if (!(await teamIds(db, req.user.id)).includes(Number(existing.supervisor_id))) {
      return res.status(403).json({ error: "You can only remove a Memo from a note you wrote" });
    }
    if (!existing.attachment_filename) return res.json({ success: true });

    await db.query("UPDATE supervisor_notes SET attachment_filename = NULL, attachment_original_name = NULL WHERE id = ?", [recordId]);
    const filePath = path.join(config.uploadsDir, "notes", existing.attachment_filename);
    fs.unlink(filePath, (err) => {
      if (err && err.code !== "ENOENT") console.error("Failed to delete note attachment file:", err);
    });
    res.json({ success: true });
  })
);

// ---- Trainee hour adjustments (audited manual exceptions) ----------------
// Append-only, exactly like payment_transactions -- never UPDATE/DELETE.
// Gated by the same supervisor_students caseload check as every other
// record above, so authorization exactly matches "who can already record
// for this trainee today" -- a Master Trainer (auto-linked to every
// trainee in their group at group-creation time) can adjust any of their
// group's trainees; a ToT only their explicitly assigned ones.

// POST /api/supervisor/students/:studentId/hour-adjustments  { hourType, hours, reason, notes? }
router.post(
  "/students/:studentId/hour-adjustments",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const { hourType, hours, reason, notes } = req.body || {};
    // The DB no longer restricts this with a CHECK constraint (hour types
    // are Admin-configurable via the hour_types table), so this live
    // lookup is now what stops an invalid/inactive hourType from being
    // inserted.
    const { rows: htRows } = await db.query("SELECT code FROM hour_types WHERE code = ? AND is_active = 1", [hourType]);
    if (!htRows.length) {
      return res.status(400).json({ error: "hourType does not exist or is inactive" });
    }
    const numericHours = Number(hours);
    if (!Number.isFinite(numericHours) || numericHours === 0) {
      return res.status(400).json({ error: "hours must be a non-zero number (negative to correct a prior adjustment)" });
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "reason is required" });
    }

    const insert = await db.query(
      `INSERT INTO trainee_hour_adjustments (student_id, hour_type, hours, reason, notes, added_by) VALUES (?,?,?,?,?,?)`,
      [studentId, hourType, numericHours, reason, notes || null, req.user.id]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'hour_adjustment_added', 'trainee_hour_adjustments', ?, ?)",
      [req.user.id, insert.insertId, JSON.stringify({ studentId, hourType, hours: numericHours, reason })]
    );

    const progress = await computeProgressSummary(db, studentId);
    res.status(201).json({ id: insert.insertId, progress });
  })
);

// GET /api/supervisor/students/:studentId/hour-adjustments
router.get(
  "/students/:studentId/hour-adjustments",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const { rows } = await db.query(
      `SELECT tha.*, COALESCE(a.full_name, sup.full_name) AS added_by_name
       FROM trainee_hour_adjustments tha
       LEFT JOIN admin_users a ON a.id = tha.added_by
       LEFT JOIN supervisors sup ON sup.id = tha.added_by
       WHERE tha.student_id = ? ORDER BY tha.created_at DESC`,
      [studentId]
    );
    res.json({ adjustments: rows });
  })
);

// GET /api/supervisor/students/:studentId/hours-breakdown -- the full
// transparency drill-down behind the total (spec: "where did this hour
// come from?" must always be answerable).
router.get(
  "/students/:studentId/hours-breakdown",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const rq = buildHoursBreakdownQuery(studentId);
    const { rows } = await db.query(rq.sql, rq.params);
    res.json({ breakdown: rows });
  })
);

// ---- A ToT's own hours (received from their Master Trainer, delivered to
// their trainees) -- reachable only here, not Mastertrainer.js, since both
// a Master Trainer and a ToT log in with role='supervisor' but only a ToT
// can call this meaningfully; Mastertrainer.js is gated to supervisor_type
// = 'primary' only. Structurally separate tables (tot_training_sessions
// keyed by tot_id vs the trainee-facing sessions keyed by supervisor_id)
// mean "received" and "delivered" can never overlap or double-count. -----

// GET /api/supervisor/me/training-received
router.get(
  "/me/training-received",
  asyncRoute(async (req, res, db) => {
    const totId = req.user.id;
    const [hoursRes, attendanceRes] = await Promise.all([
      db.query(
        `SELECT
           COALESCE((
             SELECT SUM(CASE WHEN ta.status = 'partial' THEN ta.minutes_completed ELSE ts.duration_minutes END) / 60
             FROM tot_training_sessions ts
             JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial')
             WHERE ts.tot_id = ? AND ts.status != 'cancelled'
           ), 0) AS session_hours,
           COALESCE((SELECT SUM(hours) FROM tot_hour_adjustments WHERE tot_id = ?), 0) AS adjustment_hours`,
        [totId, totId]
      ),
      db.query(
        // Cancelled sessions count neither as attended nor as missed, the
        // same as the hours above and the Master Trainer's ToT list.
        `SELECT COUNT(CASE WHEN ta.status IN ('present', 'partial') THEN 1 END) AS present, COUNT(*) AS total
         FROM tot_training_attendance ta JOIN tot_training_sessions ts ON ts.id = ta.session_id
         WHERE ta.tot_id = ? AND ts.status != 'cancelled'`,
        [totId]
      ),
    ]);
    const h = hoursRes.rows[0];
    const a = attendanceRes.rows[0];
    const sessionHours = Number(h.session_hours);
    const adjustmentHours = Number(h.adjustment_hours);

    res.json({
      totalHours: sessionHours + adjustmentHours,
      sessionHours,
      adjustmentHours,
      sessionsAttended: Number(a.present),
      sessionsMissed: Number(a.total) - Number(a.present),
      attendanceRate: Number(a.total) > 0 ? Math.round((Number(a.present) / Number(a.total)) * 100) : null,
    });
  })
);

// GET /api/supervisor/me/training-received/breakdown
router.get(
  "/me/training-received/breakdown",
  asyncRoute(async (req, res, db) => {
    const rq = buildTotHoursBreakdownQuery(req.user.id);
    const { rows } = await db.query(rq.sql, rq.params);
    res.json({ breakdown: rows });
  })
);

// GET /api/supervisor/me/training-delivered -- aggregate across every
// trainee currently assigned to this ToT (supervisor_students caseload),
// using the exact same attendance-derived formula as computeProgressSummary.
router.get(
  "/me/training-delivered",
  asyncRoute(async (req, res, db) => {
    const supervisorId = req.user.id;
    // A Group Session occasion creates one `sessions` row PER ATTENDEE (see
    // migration 024) -- both totalHours and sessionsConducted must count an
    // occasion once, not once per trainee, or a single 2-hour session for
    // 17 trainees reports as 34 hours / 17 sessions instead of 2 hours / 1
    // session. Standalone (non-occasion) sessions are untouched. See
    // computeHoursByType's own version of this same split for the fuller
    // design note.
    const [hoursRes, attendanceRes, traineeRes] = await Promise.all([
      // Attributed by provider (migration 035: COALESCE(provided_by_supervisor_id,
      // supervisor_id)), not creator -- same swap as computeHoursByType's
      // identical supervisorId branch in utils/serializers.js, kept in sync
      // deliberately so the two can't drift apart (see that function's own
      // comment on why this exists as its own query here rather than a
      // third hand-written copy).
      // Several trainers per day (migration 040): each is credited only
      // with their own minutes -- see creditRowsSql.
      (() => {
        const credits = creditRowsSql({ internalProviderId: true }, { internalProviderId: supervisorId });
        return db.query(`SELECT COALESCE(SUM(hours), 0) AS hours FROM (${credits.sql}) combined`, credits.params);
      })(),
      (() => {
        // 'partial' counts as attended -- the same rule computeProgressSummary
        // and every other attendance-rate calculation in the app already
        // uses ("Present / Partial = attended"). This query used to count
        // 'present' only, silently under-counting the numerator whenever
        // any trainee had a partially-attended session.
        // On the activities this ToT DELIVERED (the same people as their
        // hours and activities), not the ones they logged -- the same
        // number as their row on the Master Trainer's Trainers table.
        const attended = deliveredAttendanceCountSql("?", { attendedOnly: true, id: supervisorId });
        const all = deliveredAttendanceCountSql("?", { id: supervisorId });
        return db.query(`SELECT ${attended.sql} AS present, ${all.sql} AS total`, [...attended.params, ...all.params]);
      })(),
      db.query(
        // "Trained" means actually attended at least one session, not
        // merely having a session row scheduled -- a trainee with only a
        // future 'scheduled' session (no attendance recorded yet, or
        // recorded absent) hasn't been trained yet. This used to count
        // COUNT(DISTINCT student_id) FROM sessions WHERE status !=
        // 'cancelled', which included exactly that case.
        `SELECT COUNT(DISTINCT student_id) AS trainee_count FROM attendance
         WHERE supervisor_id = ? AND status IN ('present', 'partial')`,
        [supervisorId]
      ),
    ]);
    const h = hoursRes.rows[0];
    const a = attendanceRes.rows[0];
    const t = traineeRes.rows[0];
    const conducted = creditedActivityCountSql("?", { completedOnly: true, id: supervisorId });
    const { rows: sessionCountRows } = await db.query(
      // "Conducted" is past tense -- a 'scheduled' (future) session hasn't
      // happened yet, so it must not count here, only 'completed'. Same
      // occasion-counts-once rule as the hours query above: an occasion
      // counts once it has at least one completed attendee, mirroring
      // that query's own EXISTS gate rather than introducing a different
      // completion rule for the same underlying data.
      //
      // A multi-day Session (session_series) is made of several
      // session_occasions rows internally -- one per day -- but it must
      // still count as ONE activity conducted, exactly like the Training
      // Activities page's own count (activitiesQuery.js's UNION_BASE,
      // which counts a 'series' once and only counts 'occasion' rows with
      // series_id IS NULL). This query used to count every
      // session_occasions row for this supervisor with no series_id
      // filter at all, so a single 5-day Session added 5 to this count
      // instead of 1 -- a caseload of 4 standalone Group Sessions plus one
      // 5-day Session showed "9 activities conducted" here against the
      // Activities page's correct "5".
      //
      // Counted for each trainer who DELIVERED the activity (the same people
      // its hours are credited to above), not for whoever logged it -- a
      // shared day counts for every trainer listed on it, and a day this
      // ToT only logged for someone else doesn't count for them
      // (utils/creditedActivities.js; same count as the Master Trainer's
      // Trainers table, limited to activities that took place).
      `SELECT ${conducted.sql} AS session_count`,
      conducted.params
    );
    t.session_count = sessionCountRows[0].session_count;

    res.json({
      totalHours: Number(h.hours),
      sessionsConducted: Number(t.session_count),
      traineesTrained: Number(t.trainee_count),
      traineeAttendanceRate: Number(a.total) > 0 ? Math.round((Number(a.present) / Number(a.total)) * 100) : null,
    });
  })
);

// GET /api/supervisor/me/caseload-summary -- the top KPI strip (Assigned
// trainees / Training hours logged / Avg. attendance / Open assignments).
// Replaces a frontend loop that fetched GET /students/:id once per trainee
// (an 18-trainee caseload meant 18 sequential requests) and, worse,
// averaged each trainee's own attendance PERCENTAGE across trainees --
// mathematically different from, and misleading next to, the pooled
// present/total the rest of the app means by "attendance rate"
// (computeProgressSummary does present/total for one trainee; this does
// the same present/total pooled across every trainee at once, not an
// average of pre-rounded percentages). A trainee with 1/1 and another
// with 1/10 average to 55% under the old method; the true pooled rate is
// 2/11 = 18%.
router.get(
  "/me/caseload-summary",
  asyncRoute(async (req, res, db) => {
    const supervisorId = req.user.id;
    const caseloadSubquery = "SELECT student_id FROM supervisor_students WHERE supervisor_id = ?";

    const [hoursByType, attendanceRes, assignmentsRes] = await Promise.all([
      // "Training hours logged" is the actual DURATION of training/
      // supervision this ToT delivered -- a 5-hour session stays 5 hours
      // whether 1 trainee attended or 17 did, and a 5-day Session's own
      // days sum once each, never per attendee. This used to instead sum
      // every currently-assigned trainee's own attendance-derived hours
      // (present/partial minutes), which multiplies a single Group
      // Session's duration by its attendee count -- a 5h session with 17
      // trainees contributed 85 "hours" here, not 5, and a caseload of
      // ~19 trainees across 5 real activities totalled 840 instead of the
      // 55 those activities actually lasted. computeHoursByType's
      // supervisorId branch is the exact occasion/series-deduplicated,
      // per-delivery-not-per-attendee formula already used by "Training
      // Delivery -- Total hours" below; reusing it here (rather than a
      // third hand-written copy) is also what keeps the two from being
      // able to drift apart again.
      computeHoursByType(db, { supervisorId }),
      db.query(
        `SELECT COUNT(CASE WHEN status IN ('present', 'partial') THEN 1 END) AS present, COUNT(*) AS total
         FROM attendance WHERE student_id IN (${caseloadSubquery})`,
        [supervisorId]
      ),
      db.query(
        `SELECT COUNT(*) AS total, COUNT(CASE WHEN status = 'completed' THEN 1 END) AS completed
         FROM assignments WHERE student_id IN (${caseloadSubquery})`,
        [supervisorId]
      ),
    ]);

    const attendance = attendanceRes.rows[0];
    const assignments = assignmentsRes.rows[0];
    // The 'training' entry IS the grand total across every hour type now
    // (see computeHoursByType) -- summing the whole array on top of that
    // double- (or triple-, quadruple-...) counts every non-training entry,
    // since each of those is also already folded into 'training'.
    const totalHours = hoursByType.find((h) => h.code === "training")?.hours || 0;

    res.json({
      totalHours,
      attendanceRate: Number(attendance.total) > 0 ? Math.round((Number(attendance.present) / Number(attendance.total)) * 100) : null,
      openAssignments: Number(assignments.total) - Number(assignments.completed),
    });
  })
);

// GET /api/supervisor/me/group-training-breakdown -- "Hours Provided By"
// (migration 035): every trainee-facing training hour delivered across the
// caller's own Group, attributed to whoever actually PROVIDED it (not who
// created the session row), broken down per supervisor (the Master Trainer
// + every ToT in the Group). Reachable by either role -- a ToT and her
// Master Trainer see the exact same Group-wide numbers, so a ToT can see
// how much the Master Trainer (or another ToT) covered on her behalf, and
// vice versa. Same occasion-counts-once de-duplication as
// computeHoursByType's supervisorId branch, just grouped by provider AND
// scoped to every trainee in the Group (st.group_id = ?) rather than to one
// person's own caseload.
router.get(
  "/me/group-training-breakdown",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    if (!groupId) return res.json({ breakdown: [], totalHours: 0 });

    // provider_id = the internal provider (NULL for a guest/external-
    // delivered row), guest_id = the Guest Trainer (migration 038),
    // external_id = the External Trainer (migration 039) -- exactly one is
    // non-NULL per row, so each delivered hour lands in exactly one
    // breakdown entry, never zero and never two.
    // One row per (provider kind, provider id) from the shared credit rows
    // (utils/contributions.js): a day with several trainers credits each
    // one only their own minutes; a legacy day credits its single
    // provider. Mapped back to the provider_id / guest_id / external_id
    // shape the rest of this route already uses.
    const credits = creditRowsSql({ studentGroup: true }, { studentGroup: groupId });
    const { rows: creditTotals } = await db.query(
      `SELECT kind, provider_id, SUM(hours) AS hours FROM (${credits.sql}) combined GROUP BY kind, provider_id`,
      credits.params
    );
    const hoursRows = creditTotals.map((r) => ({
      provider_id: r.kind === "s" ? r.provider_id : null,
      guest_id: r.kind === "g" ? r.provider_id : null,
      external_id: r.kind === "e" ? r.provider_id : null,
      hours: r.hours,
    }));
    const hoursByProvider = new Map();
    const hoursByGuest = new Map();
    const hoursByExternal = new Map();
    for (const r of hoursRows) {
      if (r.external_id != null) hoursByExternal.set(Number(r.external_id), Number(r.hours));
      else if (r.guest_id != null) hoursByGuest.set(Number(r.guest_id), Number(r.hours));
      else if (r.provider_id != null) hoursByProvider.set(Number(r.provider_id), Number(r.hours));
    }

    // Every current Group member appears, even at 0h -- same
    // completeness convention as the TOTs table (every ToT lists, even
    // with 0 everything), not just whoever happens to have hours.
    const { rows: rosterRows } = await db.query(
      "SELECT id, full_name, supervisor_type FROM supervisors WHERE group_id = ? ORDER BY supervisor_type = 'primary' DESC, full_name",
      [groupId]
    );

    const breakdown = rosterRows.map((r) => ({
      kind: "member",
      supervisorId: r.id,
      name: r.full_name,
      role: r.supervisor_type === "primary" ? "Master Trainer" : "ToT",
      hours: hoursByProvider.get(Number(r.id)) || 0,
    }));

    // Guest Trainers (migration 038): everyone currently eligible for this
    // Group (associated guests at 0h included, same completeness rule as
    // members), plus any guest who delivered hours here but has since had
    // their association removed -- removing an association must never make
    // already-delivered hours disappear from the breakdown.
    const memberIds = new Set(rosterRows.map((r) => Number(r.id)));
    const listed = new Set();
    for (const p of await getEligibleProviders(db, groupId)) {
      if (p.kind === "member" || p.kind === "external") continue; // External Trainers are listed separately below
      if (p.kind === "session_only" && !hoursByGuest.has(p.guestTrainerId)) continue;
      listed.add(p.key);
      breakdown.push(
        p.guestTrainerId != null
          ? { kind: "guest", guestTrainerId: p.guestTrainerId, name: p.name, role: p.role, hours: hoursByGuest.get(p.guestTrainerId) || 0 }
          : { kind: "guest", supervisorId: p.supervisorId, name: p.name, role: p.role, hours: hoursByProvider.get(p.supervisorId) || 0 }
      );
    }
    const missingGuestIds = [...hoursByGuest.keys()].filter((id) => !listed.has(`g:${id}`));
    if (missingGuestIds.length) {
      const { rows } = await db.query(`SELECT id, full_name FROM guest_trainers WHERE id IN (${missingGuestIds.map(() => "?").join(",")})`, missingGuestIds);
      for (const r of rows) {
        breakdown.push({ kind: "guest", guestTrainerId: Number(r.id), name: r.full_name, role: "External Trainer", hours: hoursByGuest.get(Number(r.id)) || 0 });
      }
    }
    // An internal provider who is neither a current member nor a current
    // Guest Trainer (an internal guest whose association was removed, or a
    // trainer who has since left the Group) still delivered these hours to
    // this Group's trainees -- listed as "Other Trainer" rather than
    // silently dropped from the breakdown and its total.
    const missingInternal = [...hoursByProvider.keys()].filter((id) => !memberIds.has(id) && !listed.has(`s:${id}`));
    if (missingInternal.length) {
      const { rows } = await db.query(`SELECT id, full_name FROM supervisors WHERE id IN (${missingInternal.map(() => "?").join(",")})`, missingInternal);
      for (const r of rows) {
        breakdown.push({ kind: "other", supervisorId: Number(r.id), name: r.full_name, role: "Other Trainer", hours: hoursByProvider.get(Number(r.id)) || 0 });
      }
    }
    // External Trainers (migration 039): a separate kind, listed after
    // Guest Trainers. Only those who actually delivered hours to this
    // Group's trainees -- they're never on a roster, so a 0h row would
    // mean nothing.
    const externalIds = [...hoursByExternal.keys()];
    if (externalIds.length) {
      const { rows } = await db.query(
        `SELECT id, full_name, organization FROM external_trainers WHERE id IN (${externalIds.map(() => "?").join(",")}) ORDER BY full_name`,
        externalIds
      );
      for (const r of rows) {
        breakdown.push({
          kind: "external",
          externalTrainerId: Number(r.id),
          name: r.full_name,
          organization: r.organization,
          role: "External Trainer",
          hours: hoursByExternal.get(Number(r.id)) || 0,
        });
      }
    }
    const totalHours = breakdown.reduce((sum, b) => sum + b.hours, 0);

    res.json({ breakdown, totalHours });
  })
);

// ---- Guest Trainers as session providers (migration 038) -----------------
// Both roles reach these (requireSupervisor), always scoped to the caller's
// own Group. Managing a Group's Guest Trainer ASSOCIATIONS is Master
// Trainer/Admin-only (routes/Mastertrainer.js, routes/admin.js); a ToT can
// only pick from the list and record a one-off external provider.

// GET /api/supervisor/me/eligible-providers -- everyone selectable as
// "Hours Provided By" on this Group's sessions: members, associated Guest
// Trainers (internal and external), and session-only external trainers.
router.get(
  "/me/eligible-providers",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    if (!groupId) return res.json({ providers: [] });
    res.json({ providers: await getEligibleProviders(db, groupId) });
  })
);

// POST /api/supervisor/session-guest-trainers { fullName, email?, phone?, organization?, specialization? }
// Records an external trainer who delivered (or will deliver) one of this
// Group's sessions, WITHOUT associating them with the Group and without
// creating any account. Idempotent per Group: the same person (normalized
// name or email) resolves to the existing record instead of a duplicate.
router.post(
  "/session-guest-trainers",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    if (!groupId) return res.status(400).json({ error: "You don't have a Group assigned yet" });

    const result = await findOrCreateGroupGuest(db, { groupId, createdBy: req.user.id, input: req.body });
    if (result.error) return res.status(400).json({ error: result.error });
    if (result.created) {
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'guest_trainer_created', 'guest_trainers', ?, ?)",
        [req.user.id, result.guest.id, JSON.stringify({ groupId, sessionOnly: true })]
      );
    }
    res.status(result.created ? 201 : 200).json({
      guestTrainer: { id: result.guest.id, fullName: result.guest.full_name, organization: result.guest.organization },
      created: result.created,
      key: `g:${result.guest.id}`,
    });
  })
);

// GET /api/supervisor/trainer-titles -- active professional titles for a
// session's trainers (migration 040). Descriptive only: a title never
// grants an account role or permission.
router.get(
  "/trainer-titles",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query("SELECT code, label FROM trainer_titles WHERE is_active = 1 ORDER BY sort_order, label");
    res.json({ titles: rows.map((r) => ({ code: r.code, label: r.label })) });
  })
);

// ---- External Trainers (migration 039) -------------------------------------
// A separate provider kind from Guest Trainers: someone from outside the
// organization/Group recorded as a Session's actual provider. Never on any
// Group roster, no account, no access. Either role records one from a
// Session form; it's then reusable for this same Group's Sessions only.

// GET /api/supervisor/external-trainers -- this Group's External Trainers
router.get(
  "/external-trainers",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    if (!groupId) return res.json({ externalTrainers: [] });
    res.json({ externalTrainers: await listGroupExternals(db, groupId) });
  })
);

// POST /api/supervisor/external-trainers { fullName, organization?, email?, phone?, specialization? }
// Idempotent per Group: the same person (normalized name or email)
// resolves to the existing record instead of a duplicate.
router.post(
  "/external-trainers",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    if (!groupId) return res.status(400).json({ error: "You don't have a Group assigned yet" });

    const result = await findOrCreateGroupExternal(db, { groupId, createdBy: req.user.id, input: req.body });
    if (result.error) return res.status(400).json({ error: result.error });
    if (result.created) {
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'external_trainer_created', 'external_trainers', ?, ?)",
        [req.user.id, result.external.id, JSON.stringify({ groupId })]
      );
    }
    res.status(result.created ? 201 : 200).json({
      externalTrainer: { id: result.external.id, fullName: result.external.full_name, organization: result.external.organization },
      created: result.created,
      key: `e:${result.external.id}`,
    });
  })
);

// ---- Training Milestones ---------------------------------------------------
// Definitions are Admin-managed (backend/src/routes/admin.js); a Trainer
// (ToT) marks their own trainees' progress against them here. Progress rows
// are created lazily (upserted) the first time a milestone is touched for a
// given trainee -- not pre-seeded, so "no row" simply means not_started.

// GET /api/supervisor/milestones — active milestone definitions (global, not
// group-scoped -- these are shared curriculum stages, same list every
// Trainer sees).
router.get(
  "/milestones",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT id, code, name_en, name_ar, description_en, description_ar, sort_order FROM training_milestones WHERE is_active = TRUE ORDER BY sort_order ASC"
    );
    res.json({ milestones: rows });
  })
);

// GET /api/supervisor/students/:studentId/milestones — this trainee's progress
// against every active milestone (LEFT JOIN so an untouched milestone still
// appears, as not_started, rather than being silently missing).
router.get(
  "/students/:studentId/milestones",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const { rows } = await db.query(
      `SELECT tm.id AS milestone_id, tm.code, tm.name_en, tm.name_ar, tm.sort_order,
              COALESCE(tmp.status, 'not_started') AS status, tmp.completed_at, tmp.notes, tmp.updated_at
         FROM training_milestones tm
         LEFT JOIN trainee_milestone_progress tmp ON tmp.milestone_id = tm.id AND tmp.student_id = ?
        WHERE tm.is_active = TRUE
        ORDER BY tm.sort_order ASC`,
      [studentId]
    );
    // This one Trainee's own completion percentage -- previously only
    // ever computed as a Group-wide aggregate (Mastertrainer.js's
    // /milestones), never per-trainee, on either this Trainer-facing view
    // or the Trainee's own.
    const completedCount = rows.filter((r) => r.status === "completed").length;
    res.json({
      milestones: rows,
      completionPct: rows.length > 0 ? Math.round((completedCount / rows.length) * 1000) / 10 : null,
    });
  })
);

// PUT /api/supervisor/students/:studentId/milestones/:milestoneId  { status, notes? }
router.put(
  "/students/:studentId/milestones/:milestoneId",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const milestoneId = Number(req.params.milestoneId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    // A Master Trainer is auto-linked to every trainee in their Group for
    // oversight (supervisor_students), which would otherwise let them pass
    // the caseload check above and mark milestone progress for a trainee
    // who is actually being trained day-to-day by one of their ToTs. That
    // contradicts this app's own documented "Master Trainer is read-only
    // for Trainee data" design elsewhere (Mastertrainer.js) -- milestone
    // marking is a ToT's action, not group-wide oversight.
    const { rows: callerTypeRows } = await db.query("SELECT supervisor_type FROM supervisors WHERE id = ?", [
      req.user.id,
    ]);
    if (callerTypeRows[0] && callerTypeRows[0].supervisor_type === "primary") {
      return res.status(403).json({ error: "Master Trainers have read-only access to trainee milestones" });
    }

    const { status, notes } = req.body || {};
    if (!["not_started", "in_progress", "completed"].includes(status)) {
      return res.status(400).json({ error: "Status must be 'not_started', 'in_progress', or 'completed'" });
    }

    const { rows: milestoneRows } = await db.query(
      "SELECT id, name_en FROM training_milestones WHERE id = ? AND is_active = TRUE",
      [milestoneId]
    );
    if (!milestoneRows.length) return res.status(404).json({ error: "Milestone not found" });

    if (notes != null && String(notes).length > 2000) {
      return res.status(400).json({ error: "Notes must be 2000 characters or fewer" });
    }

    // The row as it was, locked for the rest of this request: re-saving a
    // stage that is already completed (e.g. to change its notes) must keep
    // the day it was really completed -- it used to be reset to "now",
    // moving the achievement to a later week in Weekly Reports.
    const { rows: beforeRows } = await db.query(
      "SELECT status, completed_at FROM trainee_milestone_progress WHERE student_id = ? AND milestone_id = ? FOR UPDATE",
      [studentId, milestoneId]
    );
    const before = beforeRows[0] || null;
    const wasCompleted = !!before && before.status === "completed";
    // completed_at is assigned BEFORE status in the UPDATE list: MySQL
    // evaluates the assignments left to right, so `status` there is still
    // the row's previous status.
    await db.query(
      `INSERT INTO trainee_milestone_progress (student_id, milestone_id, status, completed_at, marked_by, notes)
       VALUES (?, ?, ?, IF(? = 'completed', NOW(), NULL), ?, ?)
       ON DUPLICATE KEY UPDATE
         completed_at = IF(VALUES(status) = 'completed', IF(status = 'completed' AND completed_at IS NOT NULL, completed_at, NOW()), NULL),
         status = VALUES(status),
         marked_by = VALUES(marked_by), notes = VALUES(notes), updated_at = NOW()`,
      [studentId, milestoneId, status, status, req.user.id, notes || null]
    );
    const { rows: afterRows } = await db.query(
      "SELECT completed_at FROM trainee_milestone_progress WHERE student_id = ? AND milestone_id = ?",
      [studentId, milestoneId]
    );
    const completedAt = afterRows[0] ? afterRows[0].completed_at : null;

    // Logged once, when the stage becomes completed -- not on every re-save.
    if (status === "completed" && !wasCompleted) {
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'milestone_marked_completed', 'trainee_milestone_progress', ?, ?)",
        [req.user.id, studentId, JSON.stringify({ milestoneId, milestoneName: milestoneRows[0].name_en })]
      );
    }

    res.json({ success: true, studentId, milestoneId, status, completedAt });
  })
);

// ---- Assignments (dedicated overview + grading) --------------------------
// The generic POST /students/:studentId/records (recordType="assignment",
// above) still works exactly as before for a single trainee -- these routes
// add: (a) creating one assignment for MULTIPLE trainees at once without
// changing that schema (one `assignments` row per trainee, looped, same as
// every existing report already assumes), (b) a real overview that doesn't
// require one API call per trainee, and (c) reviewing/grading a trainee's
// submission, which previously had no route at all despite the submission
// upload itself (routes/profile.js) already working.

// ---- Assignments v2 (migration 042) ------------------------------------
// Chosen recipients, Master Trainer -> ToTs, ToT -> own Master Trainer,
// several attachments, an optional Arabic version, and editing. Scope rules
// live in utils/assignmentBatches.js and are re-checked here for every id.

/** Runs the multipart parser for create/edit and validates every file. */
function parseAssignmentUpload(req, res) {
  return new Promise((resolve) => {
    const contentType = req.headers["content-type"] || "";
    if (!contentType.includes("multipart/form-data")) return resolve({ files: [] });
    assignmentAttachmentUpload.fields([
      { name: "attachment", maxCount: 1 },
      { name: "attachments", maxCount: MAX_ATTACHMENTS },
    ])(req, res, async (err) => {
      const files = [...((req.files && req.files.attachment) || []), ...((req.files && req.files.attachments) || [])];
      const cleanup = () => files.forEach((f) => fs.unlink(f.path, () => {}));
      if (err) {
        cleanup();
        return resolve({ error: err.code === "LIMIT_UNEXPECTED_FILE" ? `At most ${MAX_ATTACHMENTS} files per assignment` : err.message });
      }
      if (files.length > MAX_ATTACHMENTS) {
        cleanup();
        return resolve({ error: `At most ${MAX_ATTACHMENTS} files per assignment` });
      }
      for (const f of files) {
        const check = checkFileContent(f.path, ["pdf", "office", "image"]);
        if (!check.safe) {
          cleanup();
          return resolve({ error: `${f.originalname}: ${check.reason}` });
        }
      }
      for (const f of files) await optimizeImageIfPossible(f.path, { maxDimension: 1920 });
      resolve({ files, cleanup });
    });
  });
}

/**
 * What changed in an edited assignment, as short plain sentences for the
 * recipients' notification and email ("Deadline: January 9, 2027 →
 * January 15, 2027"). Empty when nothing a recipient cares about changed.
 */
function describeAssignmentChanges({ changed, prev, next, added = [], removed = [] }) {
  const day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }) : "no deadline");
  const grading = (m) => (m == null ? null : Number(m) > 0 ? `graded out of ${Number(m)} points` : "not graded");
  const out = [];
  if (changed.includes("title")) out.push(`Title: “${prev.title}” → “${next.title}”`);
  if (changed.includes("titleAr")) out.push("Arabic title updated");
  if (changed.includes("description") || changed.includes("descriptionAr")) out.push("Instructions updated");
  if (changed.includes("dueDate")) out.push(next.dueDate ? `Deadline: ${day(prev.dueDate)} → ${day(next.dueDate)}` : "Deadline removed");
  if (changed.includes("maxScore") && grading(next.maxScore)) out.push(`Grading: now ${grading(next.maxScore)}`);
  if (added.length) out.push(`${added.length === 1 ? "File" : "Files"} added: ${added.join(", ")}`);
  if (removed.length) out.push(`${removed.length === 1 ? "File" : "Files"} removed: ${removed.join(", ")}`);
  return out;
}

/** Sends queued assignment emails AFTER the transaction committed; never throws. */
function sendAssignmentEmails(jobs) {
  if (!jobs.length) return;
  const { pool } = require("../db");
  const { renderEmailTemplate } = require("../utils/emailTemplates");
  const { sendEmail } = require("../utils/mailer");
  (async () => {
    for (const j of jobs) {
      try {
        const contact = await getUserContactInfo(pool, j.recipientId);
        if (!contact || !contact.email) continue;
        const rendered = renderEmailTemplate(j.template, { recipientName: contact.fullName || "there", ...j.data });
        if (rendered) sendEmail({ to: contact.email, subject: rendered.subject, text: rendered.text, html: rendered.html }).catch(() => {});
      } catch (e) {
        console.error("[assignments] email not sent:", e.message);
      }
    }
  })();
}

/** Runs fn(db) in one transaction; files are removed if it fails. */
async function inAssignmentTransaction(files, fn) {
  const { getRequestClient, commitAndRelease, rollbackAndRelease } = require("../db");
  const db = await getRequestClient();
  try {
    const result = await fn(db);
    await commitAndRelease(db);
    return result;
  } catch (e) {
    await rollbackAndRelease(db);
    (files || []).forEach((f) => fs.unlink(f.path, () => {}));
    throw e;
  }
}

// GET /api/supervisor/assignment-recipients -- who the caller may address,
// from real relationships only (never the whole user base).
router.get(
  "/assignment-recipients",
  asyncRoute(async (req, res, db) => {
    const me = await whoAmI(db, req.user.id);
    if (!me) return res.status(403).json({ error: "Supervisor profile not found" });
    const allowed = await allowedRecipients(db, me);
    res.json({ role: me.isMaster ? "master_trainer" : "tot", ...allowed, noteSupported: (await schemaFeatures(db)).note });
  })
);

// POST /api/supervisor/assignments -- create one assignment for chosen
// recipients. Multipart (files: "attachments", up to 10; legacy single
// "attachment" still accepted) or JSON. Fields: title, titleAr,
// description, descriptionAr, dueDate, contentUrl, recipients =
// {"kind":"trainees","studentIds":[..]} | {"kind":"tots","totIds":[..]} |
// {"kind":"master_trainer"}. No recipients field = the whole caseload, as
// before. All rows, files and notifications commit together or not at all.
router.post("/assignments", async (req, res) => {
  const upload = await parseAssignmentUpload(req, res);
  if (upload.error) return res.status(400).json({ error: upload.error });
  const files = upload.files;
  try {
    const text = readText(req.body);
    if (text.error) {
      upload.cleanup && upload.cleanup();
      return res.status(400).json({ error: text.error });
    }
    const link = readContentUrl(req.body && req.body.contentUrl);
    if (link.error) {
      upload.cleanup && upload.cleanup();
      return res.status(400).json({ error: link.error });
    }
    const contentUrl = link.value;
    const grading = readGrading(req.body);
    if (grading.error) {
      upload.cleanup && upload.cleanup();
      return res.status(400).json({ error: grading.error });
    }
    // New assignments always have a grading mode; default "out of 100".
    const maxScore = grading.value === undefined ? 100 : grading.value;
    // Client idempotency key (one per opened "create" form): a double
    // click, a retry after a slow response, or a resent request returns
    // the assignment that already exists instead of creating it again.
    const requestKey = readRequestKey((req.body && req.body.requestKey) || req.headers["idempotency-key"]);

    const emailJobs = [];
    const result = await inAssignmentTransaction(files, async (db) => {
      const me = await whoAmI(db, req.user.id);
      if (!me) return { status: 403, body: { error: "Supervisor profile not found" } };
      const target = await resolveRecipients(db, me, req.body && req.body.recipients);
      if (target.error) return { status: target.status || 400, body: { error: target.error } };

      const features = await schemaFeatures(db);
      const useKey = !!(requestKey && features.requestKey);
      let batch;
      try {
        batch = await db.query(
          useKey
            ? `INSERT INTO assignment_batches (created_by, title, title_ar, description, description_ar, due_date, recipient_kind, request_key)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            : `INSERT INTO assignment_batches (created_by, title, title_ar, description, description_ar, due_date, recipient_kind)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [me.id, text.title, text.titleAr, text.description, text.descriptionAr, text.dueDate, target.kind, ...(useKey ? [requestKey] : [])]
        );
      } catch (e) {
        if (!(useKey && e.code === "ER_DUP_ENTRY")) throw e;
        // The same request already committed (the INSERT waited for it):
        // answer with that assignment; nothing new is written.
        const { rows: prev } = await db.query(
          "SELECT id, recipient_kind FROM assignment_batches WHERE created_by = ? AND request_key = ? LOCK IN SHARE MODE",
          [me.id, requestKey]
        );
        const { rows: ids } = await db.query("SELECT id FROM assignments WHERE batch_id = ? ORDER BY id LOCK IN SHARE MODE", [prev[0].id]);
        return { status: 200, body: { batchId: prev[0].id, createdIds: ids.map((x) => x.id), recipientKind: prev[0].recipient_kind, duplicate: true } };
      }
      const batchId = batch.insertId;
      for (const f of files) {
        await db.query(
          "INSERT INTO assignment_attachments (batch_id, filename, original_name, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?)",
          [batchId, f.filename, f.originalname, f.size || null, me.id]
        );
      }

      const created = [];
      const rows = [
        ...target.studentIds.map((id) => ({ studentId: id, supervisorId: null })),
        ...target.supervisorIds.map((id) => ({ studentId: null, supervisorId: id })),
      ];
      // The note (migration 052) is stored only when the column exists.
      const note = features.note ? text.note : null;
      for (const r of rows) {
        const ins = await db.query(
          features.note
            ? `INSERT INTO assignments (student_id, recipient_supervisor_id, supervisor_id, batch_id, title, title_ar, description, description_ar, content_url, due_date, status, max_score, trainer_note, trainer_note_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, IF(? IS NULL, NULL, NOW()))`
            : `INSERT INTO assignments (student_id, recipient_supervisor_id, supervisor_id, batch_id, title, title_ar, description, description_ar, content_url, due_date, status, max_score)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          [r.studentId, r.supervisorId, me.id, batchId, text.title, text.titleAr, text.description, text.descriptionAr, contentUrl, text.dueDate, maxScore, ...(features.note ? [note, note] : [])]
        );
        created.push(ins.insertId);
        // In-app row inside the transaction; the email only after commit
        // (see below), so a rolled-back create never emails anyone.
        // With migration 047 the email is a tracked email_outbox row in this
        // same transaction (sent by the worker after commit); before it, the
        // old after-commit fire-and-forget path below is used.
        const emailData = { assignmentTitle: text.title, trainerName: me.name || "Your trainer", dueDate: text.dueDate };
        const nid = await createNotification(db, {
          recipientId: r.studentId || r.supervisorId,
          type: "assignment",
          title: `New assignment: ${text.title}`,
          body: text.description || text.descriptionAr || null,
          relatedEntityType: r.studentId ? "assignment" : "received_assignment",
          relatedEntityId: ins.insertId,
          email: features.outbox ? { template: "newAssignment", data: emailData, eventKey: `asg-new:${ins.insertId}` } : undefined,
        });
        if (nid && !features.outbox) emailJobs.push({ recipientId: r.studentId || r.supervisorId, template: "newAssignment", data: { assignmentTitle: text.title, trainerName: me.name || "Your trainer", dueDate: text.dueDate } });
      }
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'assignment created', 'assignment_batches', ?, ?)",
        [me.id, batchId, JSON.stringify({ ...text, note, maxScore, recipientKind: target.kind, studentIds: target.studentIds, supervisorIds: target.supervisorIds, attachments: files.map((f) => f.originalname) })]
      );
      return { status: 201, body: { batchId, createdIds: created, recipientKind: target.kind } };
    });
    if (result.status !== 201) files.forEach((f) => fs.unlink(f.path, () => {}));
    else {
      sendAssignmentEmails(emailJobs);
      kickOutbox();
    }
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error("[assignments] create failed:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Whose assignments the caller may open, edit and (Master Trainer only)
// delete:
//   - their own, and a Master Trainer's co-Master Trainers' (teamIds);
//   - for a Master Trainer with a Group, also every trainee assignment sent
//     by a trainer of that Group (their ToTs) -- the same assignments the
//     Group's Assignments overview lists (MT_ASG_SCOPE in Mastertrainer.js:
//     sender in the Group, sent to a trainee). An assignment a ToT sent to
//     the Master Trainer themself is not theirs to change.
// A ToT's reach is unchanged: only their own.
async function assignmentScope(db, userId) {
  const team = await teamIds(db, userId);
  const { rows } = await db.query(
    `SELECT co.id FROM supervisors me
       JOIN supervisors co ON co.group_id = me.group_id
      WHERE me.id = ? AND me.supervisor_type = 'primary' AND me.group_id IS NOT NULL`,
    [userId]
  );
  const groupTrainers = rows.map((r) => Number(r.id)).filter((id) => !team.includes(id));
  return {
    team,
    groupTrainers,
    // mysql2 can't bind an empty list; -1 is never a supervisor id.
    sql: (a) => `(${a}.supervisor_id IN (?) OR (${a}.supervisor_id IN (?) AND ${a}.student_id IS NOT NULL))`,
    params: () => [team, groupTrainers.length ? groupTrainers : [-1]],
  };
}

// PUT /api/supervisor/assignments/:id -- the creator edits an assignment:
// title/Arabic title/instructions/Arabic instructions/deadline, adds files
// ("attachments") and removes files (removeAttachmentIds JSON). Applies to
// every recipient of the same assignment; recipients, submissions, grades
// and feedback are never touched. Old and new values go to audit_logs.
// An assignment from before migration 042 gets its own batch on first edit.
router.put("/assignments/:id", async (req, res) => {
  const upload = await parseAssignmentUpload(req, res);
  if (upload.error) return res.status(400).json({ error: upload.error });
  const files = upload.files;
  const removedFiles = [];
  const emailJobs = [];
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      upload.cleanup && upload.cleanup();
      return res.status(400).json({ error: "Invalid assignment" });
    }
    const text = readText(req.body, { partial: true });
    if (text.error) {
      upload.cleanup && upload.cleanup();
      return res.status(400).json({ error: text.error });
    }
    let removeIds = req.body && req.body.removeAttachmentIds;
    if (typeof removeIds === "string") {
      try { removeIds = JSON.parse(removeIds); } catch { removeIds = null; }
    }
    removeIds = Array.isArray(removeIds) ? removeIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    const grading = readGrading(req.body);
    if (grading.error) {
      upload.cleanup && upload.cleanup();
      return res.status(400).json({ error: grading.error });
    }

    const result = await inAssignmentTransaction(files, async (db) => {
      const scope = await assignmentScope(db, req.user.id);
      const { rows } = await db.query(`SELECT * FROM assignments a WHERE a.id = ? AND ${scope.sql("a")} FOR UPDATE`, [id, ...scope.params()]);
      if (!rows.length) return { status: 404, body: { error: "Assignment not found" } };
      const row = rows[0];

      let batchId = row.batch_id;
      if (!batchId) {
        const b = await db.query(
          `INSERT INTO assignment_batches (created_by, title, title_ar, description, description_ar, due_date, recipient_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [row.supervisor_id, row.title, row.title_ar, row.description, row.description_ar, row.due_date, row.student_id ? "trainees" : "tots"]
        );
        batchId = b.insertId;
        // The whole assignment, not just this row: an assignment from before
        // batches is one row per recipient, shown in the list as ONE
        // assignment (same rule as utils/assignmentOverview.js: same creator,
        // title, deadline and creation minute). Moving only the edited row
        // split it in two -- the edited copy looked like a new assignment.
        const { rows: siblings } = await db.query(
          `SELECT id, student_id, recipient_supervisor_id FROM assignments
            WHERE batch_id IS NULL AND supervisor_id = ? AND title = ? AND due_date <=> ?
              AND DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') = ?
            ORDER BY id
            FOR UPDATE`,
          [row.supervisor_id, row.title, row.due_date, String(row.created_at).slice(0, 16)]
        );
        // One row per recipient: a batch can hold each trainee / ToT once
        // (uniq_assignments_batch_student / _supervisor). An old duplicate
        // (the same assignment sent twice to one person, e.g. a double
        // click) stays as it is, outside the batch -- nothing is deleted.
        // The edited row always represents its own recipient.
        const who = (r) => (r.student_id != null ? `t:${r.student_id}` : r.recipient_supervisor_id != null ? `s:${r.recipient_supervisor_id}` : `id:${r.id}`);
        const pick = new Map([[who(row), Number(id)]]);
        for (const s of siblings) if (!pick.has(who(s))) pick.set(who(s), Number(s.id));
        const groupIds = [...pick.values()];
        await db.query("UPDATE assignments SET batch_id = ? WHERE id IN (?) AND batch_id IS NULL", [batchId, groupIds]);
      }
      const { rows: batchRows } = await db.query("SELECT * FROM assignment_batches WHERE id = ? FOR UPDATE", [batchId]);
      const before = batchRows[0];

      const { rows: current } = await db.query("SELECT id, original_name FROM assignment_attachments WHERE batch_id = ?", [batchId]);
      const unknown = removeIds.filter((rid) => !current.some((c) => Number(c.id) === rid));
      if (unknown.length) return { status: 400, body: { error: "One or more attachments to remove don't belong to this assignment" } };
      if (current.length - removeIds.length + files.length > MAX_ATTACHMENTS) {
        return { status: 400, body: { error: `At most ${MAX_ATTACHMENTS} files per assignment` } };
      }

      const next = {
        title: text.title !== undefined ? text.title : before.title,
        titleAr: text.titleAr !== undefined ? text.titleAr : before.title_ar,
        description: text.description !== undefined ? text.description : before.description,
        descriptionAr: text.descriptionAr !== undefined ? text.descriptionAr : before.description_ar,
        dueDate: text.dueDate !== undefined ? text.dueDate : before.due_date ? String(before.due_date).slice(0, 10) : null,
        maxScore: grading.value !== undefined ? grading.value : row.max_score == null ? null : Number(row.max_score),
      };
      const prev = {
        maxScore: row.max_score == null ? null : Number(row.max_score),
        title: before.title,
        titleAr: before.title_ar,
        description: before.description,
        descriptionAr: before.description_ar,
        dueDate: before.due_date ? String(before.due_date).slice(0, 10) : null,
      };
      const changed = Object.keys(next).filter((k) => (k === "maxScore" ? next[k] !== prev[k] : (next[k] || null) !== (prev[k] || null)));
      // The note (migration 052): same for every recipient; its time moves
      // only when the text really changes.
      const noteOn = (await schemaFeatures(db)).note;
      const prevNote = noteOn ? row.trainer_note || null : null;
      const noteChanged = noteOn && text.note !== undefined && (text.note || null) !== prevNote;
      if (changed.includes("maxScore") && next.maxScore > 0) {
        const { rows: [top] } = await db.query(
          `SELECT MAX(s.score) AS top FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id
            WHERE a.batch_id = ? AND a.supervisor_id = ?`,
          [batchId, row.supervisor_id]
        );
        if (top && top.top != null && Number(top.top) > next.maxScore) {
          return { status: 400, body: { error: `A score of ${Number(top.top)} was already given -- total points can't be lower than that` } };
        }
      }

      await db.query(
        "UPDATE assignment_batches SET title = ?, title_ar = ?, description = ?, description_ar = ?, due_date = ? WHERE id = ?",
        [next.title, next.titleAr, next.description, next.descriptionAr, next.dueDate, batchId]
      );
      await db.query(
        "UPDATE assignments SET title = ?, title_ar = ?, description = ?, description_ar = ?, due_date = ?, max_score = ?, updated_at = NOW() WHERE batch_id = ? AND supervisor_id = ?",
        [next.title, next.titleAr, next.description, next.descriptionAr, next.dueDate, next.maxScore, batchId, row.supervisor_id]
      );
      if (noteChanged) {
        await db.query(
          "UPDATE assignments SET trainer_note = ?, trainer_note_at = IF(? IS NULL, NULL, NOW()) WHERE batch_id = ? AND supervisor_id = ?",
          [text.note, text.note, batchId, row.supervisor_id]
        );
      }
      for (const rid of removeIds) {
        const { rows: f } = await db.query("SELECT filename FROM assignment_attachments WHERE id = ? AND batch_id = ?", [rid, batchId]);
        await db.query("DELETE FROM assignment_attachments WHERE id = ? AND batch_id = ?", [rid, batchId]);
        if (f.length) removedFiles.push(f[0].filename);
      }
      for (const f of files) {
        await db.query(
          "INSERT INTO assignment_attachments (batch_id, filename, original_name, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?)",
          [batchId, f.filename, f.originalname, f.size || null, req.user.id]
        );
      }

      const audit = await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'assignment edited', 'assignment_batches', ?, ?, ?)",
        [
          req.user.id,
          batchId,
          JSON.stringify({ ...prev, ...(noteChanged ? { note: prevNote } : {}), attachments: current.map((c) => c.original_name) }),
          JSON.stringify({ ...next, ...(noteChanged ? { note: text.note } : {}), removedAttachmentIds: removeIds, addedAttachments: files.map((f) => f.originalname) }),
        ]
      );

      // Tell every recipient once -- in the app AND by email, like a new
      // assignment -- exactly what changed (title, instructions, deadline,
      // grading, files). The email goes through the same tracked outbox as
      // "New Assignment Added" (migration 047; without it, sent after commit).
      const changes = describeAssignmentChanges({ changed, prev, next, added: files.map((f) => f.originalname), removed: current.filter((c) => removeIds.includes(Number(c.id))).map((c) => c.original_name) });
      if (noteChanged) changes.push(text.note ? "Note: updated" : "Note removed");
      if (changes.length) {
        const { rows: recips } = await db.query(
          "SELECT id, student_id, recipient_supervisor_id FROM assignments WHERE batch_id = ? AND supervisor_id = ?",
          [batchId, row.supervisor_id]
        );
        const { rows: who } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [req.user.id]);
        const features = await schemaFeatures(db);
        const emailData = {
          assignmentTitle: next.title,
          previousTitle: changed.includes("title") ? prev.title : null,
          trainerName: (who[0] && who[0].full_name) || "Your trainer",
          dueDate: next.dueDate,
          changes,
        };
        for (const r of recips) {
          const recipientId = r.student_id || r.recipient_supervisor_id;
          const nid = await createNotification(db, {
            recipientId,
            type: "assignment",
            title: `Assignment updated: ${next.title}`,
            body: changes.join(" · "),
            relatedEntityType: r.student_id ? "assignment" : "received_assignment",
            relatedEntityId: r.id,
            email: features.outbox ? { template: "assignmentUpdated", data: emailData, eventKey: `asg-upd:${r.id}:${audit.insertId}` } : undefined,
          });
          if (nid && !features.outbox) emailJobs.push({ recipientId, template: "assignmentUpdated", data: emailData });
        }
      }
      return { status: 200, body: { success: true, batchId, changed, attachmentsAdded: files.length, attachmentsRemoved: removeIds.length } };
    });
    if (result.status !== 200) files.forEach((f) => fs.unlink(f.path, () => {}));
    else {
      sendAssignmentEmails(emailJobs);
      kickOutbox();
      // Each attachment file belongs to exactly one row (UNIQUE filename), so
      // a removed row's file is referenced by nothing else.
      for (const name of removedFiles) {
        fs.unlink(path.join(config.uploadsDir, "assignments", name), (e) => {
          if (e && e.code !== "ENOENT") console.error("[assignments] could not delete removed attachment:", e.message);
        });
      }
    }
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error("[assignments] edit failed:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /api/supervisor/assignments/:id -- deletes a whole assignment
// (every recipient of it), e.g. one sent by mistake. Allowed to whoever may
// manage it (assignmentScope): the trainer who sent it, and a Master Trainer
// for their own, their co-Master Trainers', or one a trainer of their Group
// sent to trainees. Trainees never reach this router (requireSupervisor). One assignment is its batch's rows from the same sender, or
// -- from before batches -- the rows the list shows as one assignment (same
// sender, title, deadline and creation minute, the same rule as the edit
// above and utils/assignmentOverview.js).
//
// Not while anyone has handed in work on it: assignment_submissions is ON
// DELETE CASCADE, so that would destroy trainees' submitted files, grades and
// feedback -- the same rule as DELETE /records/assignment/:id. The 409 says
// how many recipients submitted, so the page can say why.
// Recorded in audit_logs with what was deleted; the attachment files are
// removed from disk only after the delete is committed.
router.delete("/assignments/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid assignment" });
    const removedFiles = [];
    const result = await inAssignmentTransaction([], async (db) => {
      // Who may delete: the trainer who sent it (their own assignments only),
      // and a Master Trainer (also every trainee assignment of their Group).
      // assignmentScope is exactly that reach; anyone else gets a 404.
      const me = await whoAmI(db, req.user.id);
      if (!me) return { status: 403, body: { error: "Only a trainer can delete an assignment" } };
      const scope = await assignmentScope(db, req.user.id);
      const { rows } = await db.query(`SELECT * FROM assignments a WHERE a.id = ? AND ${scope.sql("a")} FOR UPDATE`, [id, ...scope.params()]);
      if (!rows.length) return { status: 404, body: { error: "Assignment not found" } };
      const row = rows[0];

      let members;
      if (row.batch_id) {
        ({ rows: members } = await db.query(
          "SELECT id, student_id, recipient_supervisor_id, attachment_filename FROM assignments WHERE batch_id = ? AND supervisor_id = ? FOR UPDATE",
          [row.batch_id, row.supervisor_id]
        ));
      } else {
        ({ rows: members } = await db.query(
          `SELECT id, student_id, recipient_supervisor_id, attachment_filename FROM assignments
            WHERE batch_id IS NULL AND supervisor_id = ? AND title = ? AND due_date <=> ?
              AND DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') = ?
            FOR UPDATE`,
          [row.supervisor_id, row.title, row.due_date, String(row.created_at).slice(0, 16)]
        ));
      }
      const ids = members.map((m) => Number(m.id));
      if (!ids.includes(id)) ids.push(id); // never lose the row that was asked for

      const { rows: [sub] } = await db.query(
        "SELECT COUNT(DISTINCT assignment_id) AS recipients FROM assignment_submissions WHERE assignment_id IN (?)",
        [ids]
      );
      const submitted = Number(sub.recipients);
      if (submitted > 0) {
        return {
          status: 409,
          body: {
            error: submitted === 1
              ? "1 recipient already handed in work on this assignment, so it can't be deleted. You can still edit it."
              : `${submitted} recipients already handed in work on this assignment, so it can't be deleted. You can still edit it.`,
            code: "has_submissions",
            submitted,
          },
        };
      }

      let attachments = [];
      if (row.batch_id) {
        ({ rows: attachments } = await db.query("SELECT id, filename, original_name FROM assignment_attachments WHERE batch_id = ?", [row.batch_id]));
      }
      const legacyFiles = [...new Set(members.map((m) => m.attachment_filename).filter(Boolean))];

      await db.query("DELETE FROM notifications WHERE related_entity_type IN ('assignment', 'received_assignment') AND related_entity_id IN (?)", [ids]);
      // An email about this assignment that has not gone out yet must not go
      // out after the assignment is gone. Sent emails stay as the record.
      if ((await schemaFeatures(db)).outbox) {
        const keys = ids.flatMap((x) => [`asg-new:${x}`, `asg-upd:${x}:%`]);
        await db.query(
          `UPDATE email_outbox SET status = 'skipped', last_error = 'assignment deleted'
            WHERE status IN ('pending', 'failed') AND (${keys.map(() => "event_key LIKE ?").join(" OR ")})`,
          keys
        );
      }
      await db.query("DELETE FROM assignments WHERE id IN (?)", [ids]);
      // A file from before batches is removed only if no other assignment
      // row still points to it.
      if (legacyFiles.length) {
        const { rows: stillUsed } = await db.query("SELECT DISTINCT attachment_filename AS f FROM assignments WHERE attachment_filename IN (?)", [legacyFiles]);
        const used = new Set(stillUsed.map((r) => r.f));
        for (const f of legacyFiles) if (!used.has(f)) removedFiles.push(f);
      }
      if (row.batch_id) {
        const { rows: [left] } = await db.query("SELECT COUNT(*) AS n FROM assignments WHERE batch_id = ?", [row.batch_id]);
        if (Number(left.n) === 0) {
          await db.query("DELETE FROM assignment_batches WHERE id = ?", [row.batch_id]);
          for (const f of attachments) removedFiles.push(f.filename);
        }
      }

      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'assignment deleted', ?, ?, ?)",
        [
          req.user.id,
          row.batch_id ? "assignment_batches" : "assignments",
          row.batch_id ? row.batch_id : id,
          JSON.stringify({
            title: row.title,
            sentBy: Number(row.supervisor_id),
            dueDate: row.due_date ? String(row.due_date).slice(0, 10) : null,
            assignmentIds: ids,
            traineeIds: members.filter((m) => m.student_id != null).map((m) => Number(m.student_id)),
            trainerIds: members.filter((m) => m.recipient_supervisor_id != null).map((m) => Number(m.recipient_supervisor_id)),
            attachments: attachments.map((f) => f.original_name),
          }),
        ]
      );
      return { status: 200, body: { success: true, deletedRecipients: ids.length } };
    });
    if (result.status === 200) {
      for (const name of removedFiles) {
        fs.unlink(path.join(config.uploadsDir, "assignments", path.basename(name)), (e) => {
          if (e && e.code !== "ENOENT") console.error("[assignments] could not delete a deleted assignment's file:", e.message);
        });
      }
    }
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error("[assignments] delete failed:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/supervisor/received-assignments -- assignments addressed TO the
// caller (a ToT from their Master Trainer, a Master Trainer from their ToT).
router.get(
  "/received-assignments",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `${ASSIGNMENT_WITH_SUBMISSION_SELECT} WHERE a.recipient_supervisor_id = ? ORDER BY a.due_date IS NULL, a.due_date ASC, a.id DESC LIMIT 500`,
      [req.user.id]
    );
    const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
    const items = rows.map((r) => assignmentRowToApi(r, todayRows[0].today));
    await attachSubmissionHistories(db, items);
    await attachBatchInfo(db, items);
    res.json({ assignments: items });
  })
);

// POST /api/supervisor/received-assignments/:id/submission (multipart
// "submission" + notes) -- the supervisor recipient submits, exactly like a
// trainee does on /profile/records/:id/submission; every attempt is a new
// row, so earlier attempts and their feedback are kept.
router.post("/received-assignments/:id/submission", async (req, res) => {
  // One file (field "submission") or up to 10 (field "submissions"),
  // utils/submissionUploadParse.js; every file passes the same checks.
  const parsed = await parseSubmissionUpload(req, res);
  if (parsed.error) return res.status(parsed.status || 400).json({ error: parsed.error });
  const files = parsed.files;
  if (submissionRateLimited(req.user.id)) {
    removeSubmissionFiles(files);
    return res.status(429).json({ error: "Too many submissions -- please wait a minute and try again" });
  }
  try {
    const result = await inAssignmentTransaction(files, async (db) => {
      const { rows } = await db.query(
        "SELECT id, supervisor_id, title, due_date FROM assignments WHERE id = ? AND recipient_supervisor_id = ? FOR UPDATE",
        [Number(req.params.id), req.user.id]
      );
      if (!rows.length) return { status: 404, keepFile: false, body: { error: "Assignment not found" } };
      const me = await whoAmI(db, req.user.id);
      return recordSubmission(db, {
        assignment: rows[0],
        files,
        notes: req.body && req.body.notes ? String(req.body.notes).slice(0, 5000) : null,
        supervisorId: req.user.id,
        submitterName: (me && me.name) || "A trainer",
      });
    });
    if (!result.keepFile) removeSubmissionFiles(files);
    if (result.status === 201) kickOutbox();
    res.status(result.status).json(result.body);
  } catch (e) {
    console.error("[assignments] supervisor submission failed:", e);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/supervisor/assignment-overview?page=&pageSize=&q=&state=&kind=
// One entry per ASSIGNMENT (not per recipient) with its recipient counts,
// and totals that keep assignments / assigned people / submitted people /
// submitted files apart (utils/assignmentOverview.js). Scope: assignments
// created by the caller or a co-Master Trainer (utils/groupTeam.js), the
// same scope as GET /assignments below.
router.get(
  "/assignment-overview",
  asyncRoute(async (req, res, db) => {
    const query = parseOverviewQuery(req.query);
    if (query.error) return res.status(400).json({ error: query.error });
    const out = await buildOverview(db, { scopeSql: "a.supervisor_id IN (?)", scopeParams: [await teamIds(db, req.user.id)], query });
    res.json(out);
  })
);

// GET /api/supervisor/assignment-overview/:key/recipients?state=&q=
// Every recipient of one assignment: name, Group, state, late, submitted
// at, versions, grade, feedback, last update. 404 outside the caller's scope.
router.get(
  "/assignment-overview/:key/recipients",
  asyncRoute(async (req, res, db) => {
    const state = req.query.state ? String(req.query.state) : "";
    if (state && !STATUSES.includes(state)) return res.status(400).json({ error: "Unknown state" });
    const out = await loadRecipients(db, {
      scopeSql: "a.supervisor_id IN (?)",
      scopeParams: [await teamIds(db, req.user.id)],
      key: req.params.key,
      state,
      search: req.query.q ? String(req.query.q).trim().toLowerCase().slice(0, 200) : "",
    });
    if (!out) return res.status(404).json({ error: "Assignment not found" });
    res.json(out);
  })
);

// GET /api/supervisor/assignments?status=&studentId= — full overview,
// including each assignment's latest submission (if any), in one call.
router.get(
  "/assignments",
  asyncRoute(async (req, res, db) => {
    const clauses = ["a.supervisor_id IN (?)"];
    const params = [await teamIds(db, req.user.id)];
    if (req.query.studentId) {
      clauses.push("a.student_id = ?");
      params.push(Number(req.query.studentId));
    }
    // A hard ceiling, not real pagination -- `status` here is a live-
    // computed field (assignmentRowToApi), not a raw column, so it has to
    // be filtered in JS after the query rather than in SQL. 500 is far
    // beyond one Trainer's realistic assignment volume across their whole
    // caseload even after years of training.
    const { rows } = await db.query(
      `${ASSIGNMENT_WITH_SUBMISSION_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY a.due_date IS NULL, a.due_date ASC LIMIT 500`,
      params
    );

    // CURDATE(), not Node's local/UTC clock -- see assignmentRowToApi's own
    // doc comment for why.
    const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
    const todayStr = todayRows[0].today;
    let items = rows.map((r) => assignmentRowToApi(r, todayStr));
    if (req.query.status) items = items.filter((i) => i.status === req.query.status);
    await attachSubmissionHistories(db, items);
    await attachBatchInfo(db, items);

    res.json({ assignments: items });
  })
);

// GET /api/supervisor/assignments/:id — single-assignment detail w/ submission
router.get(
  "/assignments/:id",
  asyncRoute(async (req, res, db) => {
    const scope = await assignmentScope(db, req.user.id);
    const { rows } = await db.query(`${ASSIGNMENT_WITH_SUBMISSION_SELECT} WHERE a.id = ? AND ${scope.sql("a")}`, [
      req.params.id,
      ...scope.params(),
    ]);
    if (!rows.length) return res.status(404).json({ error: "Assignment not found" });
    const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
    const item = assignmentRowToApi(rows[0], todayRows[0].today);
    await attachSubmissionHistories(db, [item]);
    await attachBatchInfo(db, [item]);
    res.json(item);
  })
);

// Grade / return share one guard: the recipient row and its latest attempt
// are locked, so two reviewers (or a double click) can't interleave, and the
// transition must be legal (utils/assignmentLifecycle.js).
async function lockForReview(db, req, res) {
  const assignmentId = Number(req.params.id);
  if (!Number.isInteger(assignmentId) || assignmentId <= 0) {
    res.status(404).json({ error: "Assignment not found" });
    return null;
  }
  // The row lock is the transaction's FIRST statement, so every plain read
  // below uses a snapshot taken after the lock was granted (it sees what a
  // previous grader/submitter committed). Scope is checked right after.
  const { rows: assignmentRows } = await db.query("SELECT * FROM assignments WHERE id = ? FOR UPDATE", [assignmentId]);
  if (!assignmentRows.length || !(await teamIds(db, req.user.id)).includes(Number(assignmentRows[0].supervisor_id))) {
    res.status(404).json({ error: "Assignment not found" });
    return null;
  }
  // id DESC as a tiebreaker -- submitted_at has second precision. Not a
  // locking read (see utils/assignmentSubmit.js): the assignment row lock
  // already serializes everything that changes this recipient's attempts.
  const { rows: submissionRows } = await db.query(
    "SELECT * FROM assignment_submissions WHERE assignment_id = ? ORDER BY submitted_at DESC, id DESC LIMIT 1",
    [assignmentId]
  );
  if (!submissionRows.length) {
    res.status(409).json({ error: "This trainee hasn't submitted anything yet", code: "no_submission" });
    return null;
  }
  return { assignment: assignmentRows[0], latest: submissionRows[0] };
}

function readFeedback(v) {
  if (v == null) return { value: null };
  if (typeof v !== "string") return { error: "Feedback must be text" };
  const t = v.trim();
  if (t.length > 5000) return { error: "Feedback must be 5000 characters or fewer" };
  return { value: t || null };
}

// PUT /api/supervisor/assignments/:id/grade  { score, feedback }
router.put(
  "/assignments/:id/grade",
  asyncRoute(async (req, res, db) => {
    const locked = await lockForReview(db, req, res);
    if (!locked) return;
    const { assignment, latest } = locked;
    if (latest.status === "returned") {
      return res.status(409).json({ error: "This attempt was returned for editing -- wait for the resubmission to grade it", code: "returned" });
    }
    const body = req.body || {};
    const score = readScore(body.score, assignment.max_score);
    if (score.error) return res.status(400).json({ error: score.error });
    const feedback = readFeedback(body.feedback);
    if (feedback.error) return res.status(400).json({ error: feedback.error });

    // The same grade sent twice (double click / retry): nothing changes and
    // nobody is notified twice.
    const ungraded = isUngraded(assignment.max_score);
    const sameScore = (latest.score == null ? null : Number(latest.score)) === score.value;
    if (latest.status === "graded" && sameScore && (latest.feedback || null) === feedback.value) {
      return res.json({ success: true, unchanged: true });
    }

    await db.query(
      `UPDATE assignment_submissions SET score = ?, feedback = ?, graded_by = ?, graded_at = NOW(), status = 'graded' WHERE id = ?`,
      [score.value, feedback.value, req.user.id, latest.id]
    );
    await db.query("UPDATE assignments SET status = 'completed', updated_at = NOW() WHERE id = ?", [assignment.id]);
    const gradeAudit = await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'assignment graded', 'assignment_submissions', ?, ?, ?)",
      [req.user.id, latest.id, JSON.stringify({ status: latest.status, score: latest.score, feedback: latest.feedback }), JSON.stringify({ score: score.value, feedback: feedback.value })]
    );
    await createNotification(db, {
      recipientId: assignment.student_id || assignment.recipient_supervisor_id,
      type: "assignment",
      title: ungraded
        ? `${latest.status === "graded" ? "Feedback updated" : "Your assignment was reviewed"}: ${assignment.title}`
        : `${latest.status === "graded" ? "Your grade was updated" : "Your assignment was graded"}: ${assignment.title}`,
      body: feedback.value,
      relatedEntityType: assignment.student_id ? "assignment" : "received_assignment",
      relatedEntityId: assignment.id,
      email: {
        template: "assignmentGraded",
        data: { assignmentTitle: assignment.title, score: score.value, maxScore: assignment.max_score == null ? null : Number(assignment.max_score), feedback: feedback.value },
        // One email per real change: keyed by the audit row of THIS change,
        // so 15 -> 16 -> 15 emails three times, while a retried identical
        // request never gets here (returns "unchanged" above).
        eventKey: `asg-grade:${latest.id}:${gradeAudit.insertId}`,
      },
    });
    kickOutboxAfter(res);
    res.json({ success: true });
  })
);

// PUT /api/supervisor/assignments/:id/return  { feedback }
// Sends the latest attempt back for editing (submitted or graded -> returned).
// assignments.status goes back to 'submitted' (as before); the derived
// state is 'returned' and the recipient may submit a new version.
router.put(
  "/assignments/:id/return",
  asyncRoute(async (req, res, db) => {
    const feedback = readFeedback((req.body || {}).feedback);
    if (feedback.error) return res.status(400).json({ error: feedback.error });
    if (!feedback.value) {
      return res.status(400).json({ error: "Feedback is required when returning an assignment for editing" });
    }
    const locked = await lockForReview(db, req, res);
    if (!locked) return;
    const { assignment, latest } = locked;
    if (latest.status === "returned" && (latest.feedback || null) === feedback.value) {
      return res.json({ success: true, unchanged: true });
    }

    await db.query(
      `UPDATE assignment_submissions SET feedback = ?, graded_by = ?, graded_at = NOW(), status = 'returned' WHERE id = ?`,
      [feedback.value, req.user.id, latest.id]
    );
    await db.query("UPDATE assignments SET status = 'submitted', updated_at = NOW() WHERE id = ?", [assignment.id]);
    const returnAudit = await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'assignment returned for editing', 'assignment_submissions', ?, ?, ?)",
      [req.user.id, latest.id, JSON.stringify({ status: latest.status, score: latest.score, feedback: latest.feedback }), JSON.stringify({ feedback: feedback.value })]
    );
    await createNotification(db, {
      recipientId: assignment.student_id || assignment.recipient_supervisor_id,
      type: "assignment",
      title: `Changes requested on your assignment: ${assignment.title}`,
      body: feedback.value,
      relatedEntityType: assignment.student_id ? "assignment" : "received_assignment",
      relatedEntityId: assignment.id,
      email: {
        template: "assignmentReturned",
        data: { assignmentTitle: assignment.title, feedback: feedback.value },
        eventKey: `asg-return:${latest.id}:${returnAudit.insertId}`,
      },
    });
    kickOutboxAfter(res);
    res.json({ success: true });
  })
);

// ---- Documents -----------------------------------------------------------

// Its own guard instance -- independent from Materials' and Library's --
// so sharing a document and adding a material from the same account never
// block each other.
const documentsUploadGuard = createUploadGuard();

async function findDocumentByIdempotencyKey(pool, idempotencyKey) {
  if (!idempotencyKey) return null;
  const { rows } = await pool.query("SELECT * FROM documents WHERE idempotency_key = ?", [idempotencyKey]);
  return rows[0] || null;
}

router.post("/students/:studentId/documents", (req, res) => {
  if (!documentsUploadGuard.markStarted(req.user.id)) {
    return res.status(409).json({ error: "Upload already in progress." });
  }
  documentUpload.single("document")(req, res, async (err) => {
    if (err) {
      documentsUploadGuard.markFinished(req.user.id);
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "File is too large." });
      }
      return res.status(400).json({ error: err.message });
    }
    // Previously had no try/catch here at all: a thrown error from any of
    // the awaited queries below left the request permanently unanswered
    // (an unhandled rejection -- server.js only logs those, it never sends
    // a response), which read to the user as "my click didn't work" and
    // was the actual root cause of duplicate document shares, not just
    // slowness.
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const check = checkFileContent(req.file.path, ["pdf", "office", "image"]);
      if (!check.safe) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: check.reason });
      }

      const { pool } = require("../db");
      const studentId = Number(req.params.studentId);
      const idempotencyKey = req.body && req.body.idempotencyKey;

      const existing = await findDocumentByIdempotencyKey(pool, idempotencyKey);
      if (existing) {
        fs.unlink(req.file.path, () => {});
        return res.status(200).json({ ...toDocument({ ...existing, uploaded_by_name: req.user.member_code }), canManage: true });
      }

      const details = await uploadDocumentDetails(pool, req.body);
      if (details.error) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: details.error });
      }
      const dx = detailsInsertParts(details.value);

      const assigned = await pool.query(
        "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
        [req.user.id, studentId]
      );
      if (!assigned.rows.length) {
        fs.unlink(req.file.path, () => {});
        return res.status(403).json({ error: "You are not assigned to this trainee" });
      }

      await optimizeImageIfPossible(req.file.path, { maxDimension: 1920 });

      // "Share with the whole group" resolves to that trainee's own group --
      // there's no separate group picker, matching the "auto-determine, don't
      // make the user select" convention used elsewhere on this page.
      let insert;
      try {
        if (req.body && (req.body.shareWithGroup === "1" || req.body.shareWithGroup === "true")) {
          const { rows: stuRows } = await pool.query("SELECT group_id FROM students WHERE id = ?", [studentId]);
          const groupId = stuRows[0] && stuRows[0].group_id;
          if (!groupId) {
            fs.unlink(req.file.path, () => {});
            return res.status(400).json({ error: "This trainee has no group to share with" });
          }
          insert = await pool.query(
            `INSERT INTO documents (student_id, group_id, uploaded_by, filename, original_name, idempotency_key${dx.cols}) VALUES (NULL,?,?,?,?,?${dx.marks})`,
            [groupId, req.user.id, req.file.filename, req.file.originalname, idempotencyKey || null, ...dx.values]
          );
        } else {
          insert = await pool.query(
            `INSERT INTO documents (student_id, uploaded_by, filename, original_name, idempotency_key${dx.cols}) VALUES (?,?,?,?,?${dx.marks})`,
            [studentId, req.user.id, req.file.filename, req.file.originalname, idempotencyKey || null, ...dx.values]
          );
        }
      } catch (dbErr) {
        if (dbErr.code === "ER_DUP_ENTRY" && idempotencyKey) {
          fs.unlink(req.file.path, () => {});
          const winner = await findDocumentByIdempotencyKey(pool, idempotencyKey);
          if (winner) return res.status(200).json({ ...toDocument({ ...winner, uploaded_by_name: req.user.member_code }), canManage: true });
        }
        throw dbErr;
      }

      const { rows } = await pool.query("SELECT * FROM documents WHERE id = ?", [insert.insertId]);
      res.status(201).json({ ...toDocument({ ...rows[0], uploaded_by_name: req.user.member_code }), canManage: true });
    } catch (e) {
      console.error("POST /students/:studentId/documents failed:", e);
      if (req.file) fs.unlink(req.file.path, () => {});
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    } finally {
      documentsUploadGuard.markFinished(req.user.id);
    }
  });
});

// POST /api/supervisor/documents -- share a document with the caller's
// WHOLE Group by default (no trainee picker needed: a Trainer/Master
// Trainer only ever has one Group, see the comment on POST /assignments),
// or with one specific ToT in that Group via targetSupervisorId (checked
// server-side against real group membership, never trusted from the
// client). Replaces the old "pick a trainee, then optionally check 'share
// with group instead'" flow for the general Add-a-Document action -- the
// per-trainee upload (POST /students/:studentId/documents, above) still
// exists unchanged for a document meant for just one trainee.
router.post("/documents", (req, res) => {
  if (!documentsUploadGuard.markStarted(req.user.id)) {
    return res.status(409).json({ error: "Upload already in progress." });
  }
  documentUpload.single("document")(req, res, async (err) => {
    if (err) {
      documentsUploadGuard.markFinished(req.user.id);
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "File is too large." });
      }
      return res.status(400).json({ error: err.message });
    }
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const check = checkFileContent(req.file.path, ["pdf", "office", "image"]);
      if (!check.safe) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: check.reason });
      }

      const { pool } = require("../db");
      const idempotencyKey = req.body && req.body.idempotencyKey;
      const targetSupervisorId = req.body && req.body.targetSupervisorId;

      const existing = await findDocumentByIdempotencyKey(pool, idempotencyKey);
      if (existing) {
        fs.unlink(req.file.path, () => {});
        return res.status(200).json({ ...toDocument({ ...existing, uploaded_by_name: req.user.member_code }), canManage: true });
      }

      const details = await uploadDocumentDetails(pool, req.body);
      if (details.error) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: details.error });
      }
      const dx = detailsInsertParts(details.value);

      const { rows: meRows } = await pool.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
      const groupId = meRows[0] && meRows[0].group_id;
      if (!groupId) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: "You don't have a Group assigned yet" });
      }

      // Sharing with one specific ToT instead of the whole Group -- that
      // ToT must actually belong to the caller's own Group; never trust a
      // client-supplied id without checking it against real membership.
      let finalGroupId = groupId;
      let finalTargetSupervisorId = null;
      if (targetSupervisorId) {
        const { rows: targetRows } = await pool.query(
          "SELECT id FROM supervisors WHERE id = ? AND group_id = ? AND supervisor_type = 'in_training'",
          [targetSupervisorId, groupId]
        );
        if (!targetRows.length) {
          fs.unlink(req.file.path, () => {});
          return res.status(403).json({ error: "That Trainer (ToT) is not in your Group" });
        }
        finalGroupId = null;
        finalTargetSupervisorId = targetSupervisorId;
      }

      await optimizeImageIfPossible(req.file.path, { maxDimension: 1920 });

      let insert;
      try {
        insert = await pool.query(
          `INSERT INTO documents (student_id, group_id, shared_with_supervisor_id, uploaded_by, filename, original_name, idempotency_key${dx.cols}) VALUES (NULL,?,?,?,?,?,?${dx.marks})`,
          [finalGroupId, finalTargetSupervisorId, req.user.id, req.file.filename, req.file.originalname, idempotencyKey || null, ...dx.values]
        );
      } catch (dbErr) {
        if (dbErr.code === "ER_DUP_ENTRY" && idempotencyKey) {
          fs.unlink(req.file.path, () => {});
          const winner = await findDocumentByIdempotencyKey(pool, idempotencyKey);
          if (winner) return res.status(200).json({ ...toDocument({ ...winner, uploaded_by_name: req.user.member_code }), canManage: true });
        }
        throw dbErr;
      }

      const { rows } = await pool.query("SELECT * FROM documents WHERE id = ?", [insert.insertId]);
      res.status(201).json({ ...toDocument({ ...rows[0], uploaded_by_name: req.user.member_code }), canManage: true });
    } catch (e) {
      console.error("POST /documents failed:", e);
      if (req.file) fs.unlink(req.file.path, () => {});
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    } finally {
      documentsUploadGuard.markFinished(req.user.id);
    }
  });
});

// PUT /api/supervisor/documents/:id (multipart, field "document") -- Change
// File. Only the supervisor who uploaded a document may replace its file;
// the row itself (id, sharing target, approval state) is left exactly as
// it is. A Master Trainer can technically reach this route too (the whole
// router requires only requireSupervisor), but can never satisfy the
// uploaded_by check since MT has no upload path anywhere in the app.
router.put("/documents/:id", (req, res) => {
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
      if (!(await teamIds(pool, req.user.id)).includes(Number(rows[0].uploaded_by))) {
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
      console.error("[supervisor] failed to replace document file:", e);
      cleanup();
      res.status(500).json({ error: "Internal server error" });
    }
  });
});

// PATCH /api/supervisor/documents/:id/details  { title, description }
// Changes a document's Title and Description (migration 054). Same rule as
// Change File and Delete right around it: only the supervisor who uploaded
// it (or a co-Master Trainer of the same Group account, see teamIds). The
// file, its sharing target and its approval state are never touched.
router.patch(
  "/documents/:id/details",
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
    if (!(await teamIds(db, req.user.id)).includes(Number(rows[0].uploaded_by))) {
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

// DELETE /api/supervisor/documents/:id -- only the supervisor who uploaded a
// document may delete it. Mirrors admin.js's DELETE /admin/documents/:id
// (DB row + file on disk + audit log), scoped to the uploader instead of
// Admin's unrestricted access.
router.delete(
  "/documents/:id",
  asyncRoute(async (req, res, db) => {
    const docId = Number(req.params.id);
    if (!docId) return res.status(400).json({ error: "Invalid document id" });

    const { rows } = await db.query("SELECT uploaded_by, filename FROM documents WHERE id = ?", [docId]);
    if (!rows.length) return res.status(404).json({ error: "Document not found" });
    if (!(await teamIds(db, req.user.id)).includes(Number(rows[0].uploaded_by))) {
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

// GET /api/supervisor/group-documents -- a ToT's (or MT's) review queue for
// their own Group: every document shared with that Group, pending AND
// approved, regardless of whether the uploading trainee is in this
// supervisor's personal caseload (GET /students/:studentId is caseload-
// gated and can't see a group-mate outside that caseload -- this is the
// one place a supervisor sees the whole Group's shared documents).
router.get(
  "/group-documents",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows[0] && meRows[0].group_id;
    if (!groupId) return res.json({ documents: [] });

    const team = await teamIds(db, req.user.id);
    const { rows } = await db.query(
      `${DOCUMENT_SELECT}
       WHERE d.group_id = ? OR d.shared_with_supervisor_id IN (?)
       ORDER BY d.created_at DESC LIMIT 500`,
      [groupId, team]
    );
    res.json({
      documents: rows.map((r) => ({ ...toDocument(r), canManage: team.includes(Number(r.uploaded_by)) })),
    });
  })
);

// POST /api/supervisor/documents/:id/approve -- ANY ONE ToT responsible for
// the document's Group (supervisor_type='in_training' AND their own
// group_id matches the document's group_id) can approve it; a Master
// Trainer or a ToT from a different Group cannot. The state change is one
// atomic UPDATE guarded by `approval_status = 'pending'` in its own WHERE
// clause -- two ToTs racing to approve the same document can never both
// "win": MySQL/InnoDB serializes the two UPDATEs, the first flips the row
// and the second's WHERE no longer matches (affectedRows = 0), so it's
// reported the real current state instead of erroring or double-applying.
router.post(
  "/documents/:id/approve",
  asyncRoute(async (req, res, db) => {
    const docId = Number(req.params.id);
    if (!docId) return res.status(400).json({ error: "Invalid document id" });

    const { rows: meRows } = await db.query(
      "SELECT group_id, supervisor_type FROM supervisors WHERE id = ?",
      [req.user.id]
    );
    const me = meRows[0];
    if (!me || me.supervisor_type !== "in_training") {
      return res.status(403).json({ error: "Only a Trainer (ToT) can approve a shared document" });
    }
    if (!me.group_id) {
      return res.status(403).json({ error: "You don't belong to a Group" });
    }

    // Existence and group-membership are checked explicitly (and
    // separately) so a wrong-group ToT gets a clear 403 rather than a 404
    // that could be misread as "no such document".
    const { rows: docRows } = await db.query("SELECT group_id FROM documents WHERE id = ?", [docId]);
    if (!docRows.length) return res.status(404).json({ error: "Document not found" });
    if (Number(docRows[0].group_id) !== Number(me.group_id)) {
      return res.status(403).json({ error: "This document doesn't belong to your Group" });
    }

    const result = await db.query(
      `UPDATE documents SET approval_status = 'approved', approved_by = ?, approved_at = NOW()
       WHERE id = ? AND group_id = ? AND approval_status = 'pending'`,
      [req.user.id, docId, me.group_id]
    );

    // FOR UPDATE, not a plain SELECT: this whole handler runs inside one
    // REPEATABLE READ transaction (see asyncRoute), where a plain read
    // uses the snapshot taken at the transaction's FIRST query -- stale
    // if a concurrent ToT's approval committed in between. A locking read
    // forces a "current read" of the latest committed row instead, which
    // is what lets a losing racer correctly report who actually won.
    const { rows } = await db.query(
      `SELECT d.*, apsup.full_name AS approved_by_name
       FROM documents d LEFT JOIN supervisors apsup ON apsup.id = d.approved_by
       WHERE d.id = ?
       FOR UPDATE`,
      [docId]
    );

    if (result.affectedRows > 0) {
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'document_approved', 'documents', ?)",
        [req.user.id, docId]
      );
    }
    res.json(toDocument(rows[0]));
  })
);

// ---- Messages --------------------------------------------------------

async function getOrCreateChat(db, supervisorId, studentId) {
  const { rows } = await db.query("SELECT id FROM chats WHERE supervisor_id = ? AND student_id = ?", [
    supervisorId,
    studentId,
  ]);
  if (rows.length) return rows[0].id;
  const created = await db.query("INSERT INTO chats (supervisor_id, student_id) VALUES (?, ?)", [
    supervisorId,
    studentId,
  ]);
  return created.insertId;
}

// Marks this conversation read (the incoming messages + their matching
// notification) UNLESS called with ?peek=1 -- see profile.js's mirror of
// this same endpoint for the full reasoning. peek=1 exists specifically for
// loadChatInbox()'s preview-snippet loop below, which fetches every
// conversation just to show its last message and must never mark anything
// read just because the inbox *list* was viewed -- only actually opening a
// conversation should.
router.get(
  "/students/:studentId/messages",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const chatId = await getOrCreateChat(db, req.user.id, studentId);
    // Capped at the 200 most recent messages -- see profile.js's mirror of
    // this same route for why (no "load older" pagination UI here).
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
        [req.user.id, studentId]
      );
    }

    res.json({ messages: rows.map((r) => toMessage(r, req.user.id)) });
  })
);

// GET /api/supervisor/messages/unread-count -- see profile.js's mirror for
// the full reasoning (same notifications-table-backed count, never
// week-scoped).
router.get(
  "/messages/unread-count",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT COUNT(*) AS count FROM notifications WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE",
      [req.user.id]
    );
    res.json({ count: Number(rows[0].count) });
  })
);

// GET /api/supervisor/messages/unread-by-sender -- per-conversation unread
// counts (which trainee(s) sent something unread, and how many), for the
// small red badge shown next to each conversation in the inbox list --
// distinct from the single aggregate total above. Purely a read: never
// marks anything as read itself.
router.get(
  "/messages/unread-by-sender",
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

// GET /api/supervisor/messages/previews -- last-message preview for every
// Direct Message conversation this ToT/Master Trainer has (every assigned
// trainee, plus the one Master Trainer thread if any), in a single query.
// Replaces loadChatInbox()'s previous approach: calling
// GET /students/:id/messages?peek=1 once per contact, each of which fetches
// up to 200 full message rows only to read the very last one -- an
// 18-trainee caseload fired 18 parallel requests and pulled up to 3600
// message rows just to render 18 one-line previews, on every single inbox
// load AND after every single message sent (see sendDirectMessage()).
// Never marks anything read -- purely a read, same contract as peek=1 did.
router.get(
  "/messages/previews",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT c.student_id, lm.*
       FROM chats c
       LEFT JOIN messages lm ON lm.id = (
         SELECT id FROM messages m2 WHERE m2.chat_id = c.id ORDER BY m2.created_at DESC, m2.id DESC LIMIT 1
       )
       WHERE c.supervisor_id = ?`,
      [req.user.id]
    );
    const previews = {};
    rows.forEach((r) => {
      if (r.student_id == null) return;
      previews[r.student_id] = r.created_at ? { content: r.deleted_at ? "Message unsent" : r.content, createdAt: r.created_at } : null;
    });

    // The Master Trainer conversation is a separate table entirely
    // (chat_rooms/chat_room_messages, is_direct=TRUE) -- the old `chats`
    // table above can never hold it, so it was never included here despite
    // this route's own comment claiming it was. Merge it in the same shape.
    // One conversation per Master Trainer of the Group (there may be several).
    for (const mt of await loadMyMasterTrainers(db, req.user.id)) {
      const { rows: mtRows } = await db.query(
        `SELECT crm.*
         FROM chat_room_members me
         JOIN chat_rooms r ON r.id = me.room_id AND r.is_direct = TRUE
         JOIN chat_room_members other ON other.room_id = r.id AND other.user_id = ?
         LEFT JOIN chat_room_messages crm ON crm.id = (
           SELECT id FROM chat_room_messages WHERE room_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
         )
         WHERE me.user_id = ?`,
        [mt.id, req.user.id]
      );
      if (mtRows.length) {
        previews[mt.id] = mtRows[0].created_at ? { content: mtRows[0].deleted_at ? "Message unsent" : mtRows[0].content, createdAt: mtRows[0].created_at } : null;
      }
    }

    res.json({ previews });
  })
);

router.post(
  "/students/:studentId/messages",
  asyncRoute(async (req, res, db) => {
    const studentId = Number(req.params.studentId);
    const student = await loadAssignedStudent(db, req.user.id, studentId, res);
    if (!student) return;

    const { content } = req.body || {};
    if (!content || !String(content).trim()) {
      return res.status(400).json({ error: "Message content is required" });
    }

    const chatId = await getOrCreateChat(db, req.user.id, studentId);
    const insert = await db.query(
      "INSERT INTO messages (chat_id, sender_id, content) VALUES (?, ?, ?)",
      [chatId, req.user.id, content.trim()]
    );
    await db.query("UPDATE chats SET last_message_at = NOW() WHERE id = ?", [chatId]);
    await chatCore.syncLegacyRead(db, "dm", chatId, req.user.id);

    const { rows } = await db.query("SELECT * FROM messages WHERE id = ?", [insert.insertId]);
    const message = toMessage({ ...rows[0], sender_name: req.user.member_code }, req.user.id);

    // Notification + live delivery for the trainee. relatedEntityId is this
    // supervisor's own id -- exactly what the trainee's UI needs to open
    // this conversation with one call, and the same id GET
    // .../messages/:supervisorId above marks read by.
    try {
      const { rows: meRows } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [req.user.id]);
      const supervisorName = (meRows[0] && meRows[0].full_name) || req.user.member_code;
      await createNotification(db, {
        recipientId: studentId,
        type: "message",
        title: `${supervisorName} sent you a message`,
        body: content.trim().slice(0, 140),
        relatedEntityType: "message",
        relatedEntityId: req.user.id,
      });
      const io = req.app.get("io");
      // After commit, so the recipient can refetch it immediately.
      res.on("finish", () => { if (res.statusCode < 400) broadcastDirectMessage(io, studentId, { ...message, isMine: false, senderId: req.user.id }).catch(() => {}); });
    } catch (notifyErr) {
      console.error("[supervisor] failed to notify trainee of new message:", notifyErr);
    }

    res.status(201).json(message);
  })
);

// ---- Message my own Master Trainer -----------------------------------
// A ToT's Master Trainer is one more Direct Message contact alongside
// their trainees, in the same inbox UI -- but the chats/messages tables
// used for trainee conversations above have typed student_id/supervisor_id
// FKs that structurally cannot hold a supervisor-to-supervisor pair (see
// migration 023's comment on chat_rooms.is_direct). This reuses that same
// generic, already-built Direct Chat infrastructure (chat_rooms +
// chat_room_members + chat_room_messages) instead of duplicating a second
// messaging system, just addressed by "my Master Trainer" rather than a
// room id the client already knows.

/** This ToT's Group's Master Trainers (a Group may have several, as equals), oldest first; [] if no Group is assigned yet. */
async function loadMyMasterTrainers(db, totId) {
  const { rows } = await db.query(
    `SELECT mt.id, mt.full_name, ${supervisorEmailSql("mt")} AS email, mt.phone, mt.photo
     FROM supervisors tot
     JOIN supervisors mt ON mt.group_id = tot.group_id AND mt.supervisor_type = 'primary'
     WHERE tot.id = ?
     ORDER BY mt.id`,
    [totId]
  );
  return rows;
}

/**
 * The one Master Trainer a chat request is about: `requestedId` when it is
 * one of this ToT's Group's Master Trainers, otherwise the first of them
 * (the behavior from before a Group could have several). null if none.
 */
async function loadMyMasterTrainer(db, totId, requestedId) {
  const all = await loadMyMasterTrainers(db, totId);
  if (requestedId != null && requestedId !== "") {
    return all.find((m) => Number(m.id) === Number(requestedId)) || null;
  }
  return all[0] || null;
}

/** Find-or-create the Direct Chat room between this ToT and their Master Trainer -- same shape as POST /api/chat-rooms/direct. */
async function getOrCreateMasterTrainerRoom(db, totId, masterTrainerId, groupId) {
  // Chat 2027: one room per pair (direct_key) -- shared with every other entry point.
  const { rows: mn } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [masterTrainerId]);
  return chatCore.findOrCreateDirectRoom(db, totId, masterTrainerId, groupId, totId, (mn[0] && mn[0].full_name) || "Direct message");
}

// GET /api/supervisor/master-trainer -- this ToT's own Master Trainer's
// contact info, or { masterTrainer: null } if no Group is assigned yet.
router.get(
  "/master-trainer",
  asyncRoute(async (req, res, db) => {
    const all = (await loadMyMasterTrainers(db, req.user.id)).map((mt) => ({
      id: mt.id,
      fullName: mt.full_name,
      email: mt.email,
      phone: mt.phone,
      photo: mt.photo,
    }));
    // masterTrainer (the first) is kept for older pages; masterTrainers is
    // every Master Trainer of the Group.
    res.json({ masterTrainer: all[0] || null, masterTrainers: all });
  })
);

// GET /api/supervisor/master-trainer/messages?peek=1
// Capped at the 200 most recent messages -- see Mastertrainer.js's mirror
// of this same route for why (no "load older" UI on this chat pane, unlike
// Group Chats' properly cursor-paginated history endpoint).
router.get(
  "/master-trainer/messages",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    const mt = await loadMyMasterTrainer(db, req.user.id, req.query.masterTrainerId);
    if (!groupId || !mt) return res.status(404).json({ error: "No Master Trainer assigned yet" });

    const roomId = await getOrCreateMasterTrainerRoom(db, req.user.id, mt.id, groupId);
    const { rows: recentDesc } = await db.query(
      `SELECT m.*, COALESCE(sup.full_name, st.full_name) AS sender_name FROM chat_room_messages m
       LEFT JOIN supervisors sup ON sup.id = m.sender_id
       LEFT JOIN students st ON st.id = m.sender_id
       WHERE m.room_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200`,
      [roomId]
    );
    const rows = recentDesc.reverse();

    if (req.query.peek !== "1") {
      await db.query("UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = ? AND user_id = ?", [
        roomId,
        req.user.id,
      ]);
      await db.query(
        `UPDATE notifications SET is_read = TRUE
         WHERE recipient_id = ? AND notification_type = 'message' AND related_entity_id = ? AND is_read = FALSE`,
        [req.user.id, mt.id]
      );
      await chatCore.syncLegacyRead(db, "room", roomId, req.user.id);
    }

    res.json({ roomId, messages: rows.map((r) => toMessage(r, req.user.id)) });
  })
);

router.post(
  "/master-trainer/messages",
  asyncRoute(async (req, res, db) => {
    const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
    const groupId = meRows.length ? meRows[0].group_id : null;
    const mt = await loadMyMasterTrainer(db, req.user.id, (req.body && req.body.masterTrainerId) ?? req.query.masterTrainerId);
    if (!groupId || !mt) return res.status(404).json({ error: "No Master Trainer assigned yet" });

    const { content } = req.body || {};
    if (!content || !String(content).trim()) {
      return res.status(400).json({ error: "Message content is required" });
    }

    const roomId = await getOrCreateMasterTrainerRoom(db, req.user.id, mt.id, groupId);
    const insert = await db.query(
      "INSERT INTO chat_room_messages (room_id, sender_id, content) VALUES (?, ?, ?)",
      [roomId, req.user.id, content.trim()]
    );
    await db.query("UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = ? AND user_id = ?", [
      roomId,
      req.user.id,
    ]);
    await chatCore.syncLegacyRead(db, "room", roomId, req.user.id);

    const { rows } = await db.query("SELECT * FROM chat_room_messages WHERE id = ?", [insert.insertId]);
    const message = toMessage({ ...rows[0], sender_name: req.user.member_code }, req.user.id);

    try {
      const { rows: mine } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [req.user.id]);
      const myName = (mine[0] && mine[0].full_name) || req.user.member_code;
      await createNotification(db, {
        recipientId: mt.id,
        type: "message",
        title: `${myName} sent you a message`,
        body: content.trim().slice(0, 140),
        relatedEntityType: "message",
        relatedEntityId: req.user.id,
      });
      const io = req.app.get("io");
      res.on("finish", () => { if (res.statusCode < 400) broadcastMessage(io, roomId, { ...message, senderId: req.user.id }).catch(() => {}); });
    } catch (notifyErr) {
      console.error("[supervisor] failed to notify Master Trainer of new message:", notifyErr);
    }

    res.status(201).json(message);
  })
);

// ---- Learning materials --------------------------------------------------
// Mirrors learning_materials.material_type's own CHECK constraint (schema),
// minus 'link' -- that value only ever goes through the externalUrl branch
// below, never the file-upload one this list validates.
const MATERIAL_TYPES = ["document", "image", "video", "audio", "assignment", "worksheet", "reading"];

// Blocks a double-click/rapid-repeat Add-Material submit from the SAME
// account before a second request even starts streaming a file to disk.
// Its own guard instance -- independent from Library's -- so adding a
// material and uploading a book from the same account never block each
// other. This is the fast, immediate line of defense; idempotencyKey
// (below) is what makes duplicate PREVENTION actually correct at the
// database level even if this in-memory check is ever bypassed (a
// deployment with more than one Node process, a retried request that
// arrives after the lock already cleared, etc).
const materialsUploadGuard = createUploadGuard();

router.get(
  "/materials",
  asyncRoute(async (req, res, db) => {
    const team = await teamIds(db, req.user.id);
    const { rows } = await db.query(
      `SELECT lm.*, author_sup.full_name AS supervisor_name,
              tg.name AS shared_group_name,
              shsup.full_name AS shared_supervisor_name, shsup.supervisor_type AS shared_supervisor_type,
              (SELECT a.id FROM assignments a
                WHERE a.student_id = lm.student_id AND a.supervisor_id = lm.supervisor_id
                  AND LOWER(a.title) = LOWER(lm.title)
                ORDER BY a.id DESC LIMIT 1) AS matched_assignment_id
       FROM learning_materials lm
       JOIN supervisors author_sup ON author_sup.id = lm.supervisor_id
       LEFT JOIN trainer_groups tg ON tg.id = lm.group_id
       LEFT JOIN supervisors shsup ON shsup.id = lm.shared_with_supervisor_id
       WHERE lm.material_type != 'book'
         -- Trainer Space items are listed only in the Trainer Space
         AND lm.visibility <> 'training_team'
         AND (
           lm.supervisor_id IN (?)
           OR lm.shared_with_supervisor_id IN (?)
           OR lm.group_id = (SELECT group_id FROM supervisors WHERE id = ?)
         )
       ORDER BY lm.created_at DESC
       LIMIT 200`,
      [team, team, req.user.id]
    );
    res.json({
      materials: await attachMaterialFiles(db, rows.map((r) => ({ ...toMaterial(r), canDelete: team.includes(Number(r.supervisor_id)) }))),
    });
  })
);

/**
 * Notifies whoever a newly-added material is relevant to: just the one
 * trainee if the material was scoped to them, or the supervisor's whole
 * current caseload if it wasn't (materials with no studentId are shared
 * with every assigned trainee -- see the materials-feed read side).
 *
 * Deliberately called WITHOUT awaiting it before responding to the client
 * (see the two call sites below) -- this fan-out was previously the main
 * cause of "Add/Share takes several seconds": one caseload of N trainees
 * meant N sequential awaited notification inserts (each itself 2-3 DB
 * round trips) before the HTTP response was ever sent. The material is
 * already fully committed by the time this runs, so a slow or partially
 * failed notification run can never affect whether the material exists or
 * looks duplicated -- it can only affect how quickly people are told about
 * it, which is why it's safe to move off the response's critical path.
 * Uses allSettled (not a sequential loop or Promise.all) so one
 * recipient's failed notification can't stop the others from going out.
 */
/**
 * Resolves an optional Materials-sharing target beyond the existing
 * trainee-facing studentId/whole-caseload convention: share with one
 * specific ToT (targetSupervisorId, checked against real Group membership
 * -- never trusted from the client) or the caller's whole Group
 * (shareWithGroup, always derived from the caller's own row, never a
 * client-supplied group id). Mirrors POST /documents' identical guard.
 * Returns { groupId, sharedWithSupervisorId } (both null for the existing
 * trainee-targeted/whole-caseload behavior) or { error, status }.
 */
// A Group / single-trainer share is PRIVATE to the training team
// (visibility 'training_team', migration 040): never shown to trainees, in
// any list or file download. teamSection (documents / materials / feedback
// / reports) files it in the Trainer Space or Trainer Reports page; a
// section with no explicit recipient means the whole training team.
const TEAM_SECTIONS = ["documents", "materials", "feedback", "reports"];
async function resolveMaterialTarget(pool, callerId, targetSupervisorId, shareWithGroup, teamSection) {
  let section = null;
  if (teamSection != null && teamSection !== "") {
    if (!TEAM_SECTIONS.includes(String(teamSection))) return { error: "Unknown Trainer Space section", status: 400 };
    section = String(teamSection);
  }
  if (targetSupervisorId) {
    const { rows: meRows } = await pool.query("SELECT group_id FROM supervisors WHERE id = ?", [callerId]);
    const myGroupId = meRows[0] && meRows[0].group_id;
    // Any trainer of the caller's own Group (its Master Trainer or a ToT),
    // never the caller themself and never another Group's trainer.
    const { rows: targetRows } = await pool.query("SELECT id FROM supervisors WHERE id = ? AND group_id = ? AND id != ?", [
      targetSupervisorId,
      myGroupId,
      callerId,
    ]);
    if (!targetRows.length) return { error: "That trainer is not in your Group", status: 403 };
    return { groupId: null, sharedWithSupervisorId: targetSupervisorId, visibility: "training_team", teamSection: section || "materials" };
  }
  if (shareWithGroup || section) {
    const { rows: meRows } = await pool.query("SELECT group_id FROM supervisors WHERE id = ?", [callerId]);
    const myGroupId = meRows[0] && meRows[0].group_id;
    if (!myGroupId) return { error: "You don't have a Group assigned yet", status: 400 };
    return { groupId: myGroupId, sharedWithSupervisorId: null, visibility: "training_team", teamSection: section || "materials" };
  }
  return { groupId: null, sharedWithSupervisorId: null, visibility: "trainees", teamSection: null };
}

async function notifyMaterialRecipients(pool, supervisorId, studentId, materialTitle, materialId, target) {
  const trainer = await getUserContactInfo(pool, supervisorId);
  const trainerName = (trainer && trainer.fullName) || "Your trainer";
  let recipientIds;
  if (target && target.sharedWithSupervisorId) {
    recipientIds = [Number(target.sharedWithSupervisorId)];
  } else if (target && target.groupId) {
    // The whole training team -- the Group's Master Trainer and ToTs --
    // except whoever shared it. Never a trainee: this is private content.
    const { rows } = await pool.query("SELECT id FROM supervisors WHERE group_id = ? AND id != ?", [target.groupId, supervisorId]);
    recipientIds = rows.map((r) => r.id);
  } else if (studentId) {
    recipientIds = [Number(studentId)];
  } else {
    const { rows } = await pool.query("SELECT student_id FROM supervisor_students WHERE supervisor_id = ?", [supervisorId]);
    recipientIds = rows.map((r) => r.student_id);
  }
  const results = await Promise.allSettled(
    recipientIds.map((recipientId) =>
      createNotification(pool, {
        recipientId,
        type: "document",
        title: `New material: ${materialTitle}`,
        relatedEntityType: "learning_material",
        relatedEntityId: materialId,
        email: { template: "newMaterial", data: { materialTitle, trainerName } },
      })
    )
  );
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) {
    console.error(
      `notifyMaterialRecipients: ${failed.length}/${recipientIds.length} notifications failed for material ${materialId}`,
      failed.map((f) => f.reason)
    );
  }
}

/**
 * Looks up a material by its client-supplied idempotency key. The
 * frontend generates one UUID per logical Add/Share attempt and resends
 * the SAME key on every retry of that attempt (double-click, browser
 * retry, slow-network resubmit) -- if a row already exists for that key,
 * the earlier attempt already succeeded, so the correct response to a
 * retry is that SAME material, not a new one and not an error.
 */
async function findByIdempotencyKey(pool, idempotencyKey) {
  if (!idempotencyKey) return null;
  const { rows } = await pool.query("SELECT * FROM learning_materials WHERE idempotency_key = ?", [idempotencyKey]);
  return rows[0] || null;
}

router.post("/materials", (req, res) => {
  const contentType = req.headers["content-type"] || "";
  const { pool } = require("../db");

  if (contentType.includes("multipart/form-data")) {
    // Checked BEFORE multer starts streaming the file to disk, so a
    // double-click's second request is rejected almost instantly instead
    // of after wastefully uploading the whole file again.
    if (!materialsUploadGuard.markStarted(req.user.id)) {
      return res.status(409).json({ error: "Upload already in progress." });
    }
    // Up to MAX_MATERIAL_FILES files in one material (migration 043):
    // "files" (several) and/or the original single "file" field, which
    // older pages and the Trainer Space form still send.
    materialUpload.fields([
      { name: "file", maxCount: 1 },
      { name: "files", maxCount: MAX_MATERIAL_FILES },
    ])(req, res, async (err) => {
      const uploaded = [...((req.files && req.files.file) || []), ...((req.files && req.files.files) || [])];
      // Awaited: the response is sent only after the rejected files are gone
      // from disk (a fire-and-forget unlink let a client -- and the
      // material-files test -- briefly see files that were being deleted).
      const discard = () => Promise.all(uploaded.map((f) => fs.promises.unlink(f.path).catch(() => {})));
      if (err) {
        await discard();
        materialsUploadGuard.markFinished(req.user.id);
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ error: `File is too large. The maximum allowed size is ${config.materialUploadMaxMb}MB per file.` });
        }
        if (err.code === "LIMIT_UNEXPECTED_FILE") {
          return res.status(400).json({ error: `At most ${MAX_MATERIAL_FILES} files per material` });
        }
        return res.status(400).json({ error: err.message });
      }
      let committed = false; // after commit, the files belong to the material: never discard them
      // Everything from here on always reaches the finally block below,
      // so a thrown error (a DB blip, anything unexpected) still sends a
      // real response instead of leaving the request hanging forever --
      // that silent hang, not just slowness, was what made users think
      // their click "didn't work" and click Add/Share again.
      try {
        const { title, description, materialType, studentId, idempotencyKey, targetSupervisorId, shareWithGroup, teamSection } = req.body || {};
        if (!uploaded.length) return res.status(400).json({ error: "Choose at least one file" });
        if (uploaded.length > MAX_MATERIAL_FILES) {
          await discard();
          return res.status(400).json({ error: `At most ${MAX_MATERIAL_FILES} files per material` });
        }
        if (!title || !String(title).trim() || !materialType) {
          await discard();
          return res.status(400).json({ error: "title and materialType are required" });
        }
        // The schema's own CHECK constraint on learning_materials.material_type
        // is silently unenforced on MySQL below 8.0.16 (its own header
        // comment says so) -- validated here independently.
        if (!MATERIAL_TYPES.includes(materialType)) {
          await discard();
          return res.status(400).json({ error: `materialType must be one of: ${MATERIAL_TYPES.join(", ")}` });
        }

        const existing = await findByIdempotencyKey(pool, idempotencyKey);
        if (existing) {
          await discard();
          const [again] = await attachMaterialFiles(pool, [toMaterial({ ...existing, supervisor_name: req.user.member_code })]);
          return res.status(200).json(again);
        }

        // Share with one specific ToT, or the caller's whole Group, instead
        // of the trainee-facing studentId/whole-caseload targeting -- see
        // resolveMaterialTarget's comment.
        const target = await resolveMaterialTarget(pool, req.user.id, targetSupervisorId, shareWithGroup, teamSection);
        if (target.error) {
          await discard();
          return res.status(target.status).json({ error: target.error });
        }

        // Every file is checked by its real content before anything is
        // written; one bad file refuses the whole material.
        for (const f of uploaded) {
          const check = checkFileContent(f.path, ["pdf", "office", "image", "media"]);
          if (!check.safe) {
            await discard();
            return res.status(400).json({ error: uploaded.length > 1 ? `${f.originalname}: ${check.reason}` : check.reason });
          }
        }
        for (const f of uploaded) {
          await optimizeImageIfPossible(f.path, { maxDimension: 1920 });
          f.hash = await hashFile(f.path);
          try { f.finalSize = fs.statSync(f.path).size; } catch { f.finalSize = f.size || null; }
        }
        const first = uploaded[0];
        const finalStudentId = target.groupId || target.sharedWithSupervisorId ? null : studentId || null;

        // The material and all its file rows commit together or not at all.
        const { getRequestClient, commitAndRelease, rollbackAndRelease } = require("../db");
        const db = await getRequestClient();
        let insertId;
        try {
          const insert = await db.query(
            `INSERT INTO learning_materials (supervisor_id, student_id, group_id, shared_with_supervisor_id, visibility, team_section, title, description, material_type, filename, original_name, file_hash, idempotency_key)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [req.user.id, finalStudentId, target.groupId, target.sharedWithSupervisorId, target.visibility, target.teamSection, String(title).trim(), description || null, materialType, first.filename, first.originalname, first.hash, idempotencyKey || null]
          );
          insertId = insert.insertId;
          if (uploaded.length > 1) {
            for (const [i, f] of uploaded.entries()) {
              await db.query(
                "INSERT INTO learning_material_files (material_id, filename, original_name, size_bytes, file_hash, sort_order, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [insertId, f.filename, f.originalname, f.finalSize, f.hash, i, req.user.id]
              );
            }
          }
          await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'material added', 'learning_materials', ?, ?)",
            [req.user.id, insertId, JSON.stringify({ files: uploaded.map((f) => f.originalname) })]
          );
          await commitAndRelease(db);
          committed = true;
        } catch (dbErr) {
          await rollbackAndRelease(db);
          // Lost a race against a near-simultaneous request carrying the
          // SAME idempotency key -- the unique constraint closes that race;
          // return the winner's material instead of a duplicate-key error.
          if (dbErr.code === "ER_DUP_ENTRY" && idempotencyKey) {
            await discard();
            const winner = await findByIdempotencyKey(pool, idempotencyKey);
            if (winner) {
              const [w] = await attachMaterialFiles(pool, [toMaterial({ ...winner, supervisor_name: req.user.member_code })]);
              return res.status(200).json(w);
            }
          }
          throw dbErr;
        }

        const { rows } = await pool.query("SELECT * FROM learning_materials WHERE id = ?", [insertId]);
        const [created] = await attachMaterialFiles(pool, [toMaterial({ ...rows[0], supervisor_name: req.user.member_code })]);
        res.status(201).json(created);
        notifyMaterialRecipients(pool, req.user.id, finalStudentId, String(title).trim(), insertId, target).catch((notifyErr) => {
          console.error("Failed to notify material recipients:", notifyErr);
        });
      } catch (e) {
        console.error("POST /materials failed:", e);
        if (!committed) await discard();
        if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
      } finally {
        materialsUploadGuard.markFinished(req.user.id);
      }
    });
    return;
  }

  (async () => {
    if (!materialsUploadGuard.markStarted(req.user.id)) {
      return res.status(409).json({ error: "Upload already in progress." });
    }
    try {
      const { title, description, materialType, externalUrl, studentId, idempotencyKey, targetSupervisorId, shareWithGroup, teamSection } = req.body || {};
      if (!title || materialType !== "link" || !externalUrl) {
        return res.status(400).json({ error: "For non-file materials, materialType must be 'link' and externalUrl is required" });
      }

      const existing = await findByIdempotencyKey(pool, idempotencyKey);
      if (existing) {
        return res.status(200).json(toMaterial({ ...existing, supervisor_name: req.user.member_code }));
      }

      const target = await resolveMaterialTarget(pool, req.user.id, targetSupervisorId, shareWithGroup, teamSection);
      if (target.error) return res.status(target.status).json({ error: target.error });
      const finalStudentId = target.groupId || target.sharedWithSupervisorId ? null : studentId || null;

      let insert;
      try {
        insert = await pool.query(
          `INSERT INTO learning_materials (supervisor_id, student_id, group_id, shared_with_supervisor_id, visibility, team_section, title, description, material_type, external_url, idempotency_key)
           VALUES (?,?,?,?,?,?,?,?,'link',?,?)`,
          [req.user.id, finalStudentId, target.groupId, target.sharedWithSupervisorId, target.visibility, target.teamSection, title, description || null, externalUrl, idempotencyKey || null]
        );
      } catch (dbErr) {
        if (dbErr.code === "ER_DUP_ENTRY" && idempotencyKey) {
          const winner = await findByIdempotencyKey(pool, idempotencyKey);
          if (winner) return res.status(200).json(toMaterial({ ...winner, supervisor_name: req.user.member_code }));
        }
        throw dbErr;
      }

      const { rows } = await pool.query("SELECT * FROM learning_materials WHERE id = ?", [insert.insertId]);
      await pool.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'material added', 'learning_materials', ?)",
        [req.user.id, insert.insertId]
      );
      res.status(201).json(toMaterial({ ...rows[0], supervisor_name: req.user.member_code }));
      notifyMaterialRecipients(pool, req.user.id, finalStudentId, title, insert.insertId, target).catch((notifyErr) => {
        console.error("Failed to notify material recipients:", notifyErr);
      });
    } catch (err) {
      console.error("POST /materials (link) failed:", err);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    } finally {
      materialsUploadGuard.markFinished(req.user.id);
    }
  })();
});

router.delete(
  "/materials/:materialId",
  asyncRoute(async (req, res, db) => {
    const { rows: existingRows } = await db.query(
      "SELECT * FROM learning_materials WHERE id = ? AND supervisor_id IN (?) AND material_type != 'book'",
      [req.params.materialId, await teamIds(db, req.user.id)]
    );
    if (!existingRows.length) return res.status(404).json({ error: "Material not found" });

    // Re-asserting supervisor_id here (not just id) means this statement's
    // own safety no longer depends on the SELECT above never changing --
    // each is independently scoped to the caller's own materials.
    // Every file of the material (migration 043: it may have several);
    // learning_material_files rows go with it (ON DELETE CASCADE).
    const filenames = await materialFilenames(db, existingRows[0]);
    await db.query("DELETE FROM learning_materials WHERE id = ? AND supervisor_id IN (?)", [req.params.materialId, await teamIds(db, req.user.id)]);
    for (const name of filenames) {
      fs.unlink(path.join(config.uploadsDir, "materials", name), (err) => {
        if (err && err.code !== "ENOENT") console.error("Failed to delete material file:", err);
      });
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'material deleted', 'learning_materials', ?, ?)",
      [req.user.id, req.params.materialId, JSON.stringify(existingRows[0])]
    );
    res.json({ success: true });
  })
);

// ---- Trainer Space / Trainer Reports (migration 040) ------------------------
// Private training-team content: the caller's Group's Master Trainer + ToTs
// (or the one trainer an item was shared with). Every query here is
// visibility = 'training_team' AND scoped to the caller -- a trainee can't
// reach this router at all (requireSupervisor), and files.js refuses a
// trainee download of any 'training_team' file independently of this.

/** Items of the private training-team space the caller may see. */
function teamSpaceScopeSql() {
  return `lm.visibility = 'training_team' AND lm.material_type != 'book' AND (
            lm.supervisor_id IN (?)
            OR lm.shared_with_supervisor_id IN (?)
            OR (lm.group_id IS NOT NULL AND lm.group_id = (SELECT group_id FROM supervisors WHERE id = ?))
          )`;
}

// GET /api/supervisor/team-space?section=documents|materials|feedback|reports&search=
router.get(
  "/team-space",
  asyncRoute(async (req, res, db) => {
    const section = req.query.section ? String(req.query.section) : null;
    if (section && !TEAM_SECTIONS.includes(section)) return res.status(400).json({ error: "Unknown Trainer Space section" });
    const search = req.query.search ? `%${String(req.query.search).slice(0, 100)}%` : null;
    const team = await teamIds(db, req.user.id);
    const params = [team, team, req.user.id];
    let extra = "";
    if (section) {
      extra += " AND lm.team_section = ?";
      params.push(section);
    }
    if (search) {
      extra += " AND (lm.title LIKE ? OR lm.description LIKE ? OR lm.original_name LIKE ?)";
      params.push(search, search, search);
    }
    const { rows } = await db.query(
      `SELECT lm.id, lm.title, lm.description, lm.material_type, lm.team_section, lm.filename, lm.original_name, lm.external_url,
              lm.created_at, lm.updated_at, lm.supervisor_id, lm.group_id, lm.shared_with_supervisor_id,
              author.full_name AS author_name, author.supervisor_type AS author_type,
              shsup.full_name AS shared_supervisor_name, tg.name AS shared_group_name
         FROM learning_materials lm
         JOIN supervisors author ON author.id = lm.supervisor_id
         LEFT JOIN supervisors shsup ON shsup.id = lm.shared_with_supervisor_id
         LEFT JOIN trainer_groups tg ON tg.id = lm.group_id
        WHERE ${teamSpaceScopeSql()}${extra}
        ORDER BY lm.created_at DESC
        LIMIT 300`,
      params
    );
    const teamItems = rows.map((r) => ({
        id: r.id,
        title: r.title,
        description: r.description,
        materialType: r.material_type,
        section: r.team_section || "materials",
        filename: r.filename,
        originalName: r.original_name,
        externalUrl: r.external_url,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        uploadedBy: { id: r.supervisor_id, name: r.author_name, role: r.author_type === "primary" ? "Master Trainer" : "ToT" },
        sharedWith: r.shared_with_supervisor_id
          ? { kind: "trainer", id: r.shared_with_supervisor_id, name: r.shared_supervisor_name }
          : { kind: "team", groupId: r.group_id, name: r.shared_group_name },
        canEdit: team.includes(Number(r.supervisor_id)),
        canDelete: team.includes(Number(r.supervisor_id)),
      }));
    res.json({ items: await attachMaterialFiles(db, teamItems) });
  })
);

// PATCH /api/supervisor/team-space/:id  { title?, description?, section? }
// Only the item's own uploader may edit it.
router.patch(
  "/team-space/:id",
  asyncRoute(async (req, res, db) => {
    const id = Number(req.params.id);
    const { rows } = await db.query(
      "SELECT id, title, description, team_section FROM learning_materials WHERE id = ? AND supervisor_id IN (?) AND visibility = 'training_team'",
      [id, await teamIds(db, req.user.id)]
    );
    if (!rows.length) return res.status(404).json({ error: "Item not found" });
    const body = req.body || {};
    const title = body.title === undefined ? rows[0].title : String(body.title).trim();
    if (!title) return res.status(400).json({ error: "Title is required" });
    if (title.length > 255) return res.status(400).json({ error: "Title is too long" });
    const description = body.description === undefined ? rows[0].description : String(body.description).trim() || null;
    const section = body.section === undefined ? rows[0].team_section : String(body.section);
    if (section && !TEAM_SECTIONS.includes(section)) return res.status(400).json({ error: "Unknown Trainer Space section" });
    await db.query("UPDATE learning_materials SET title = ?, description = ?, team_section = ?, updated_at = NOW() WHERE id = ?", [
      title,
      description,
      section,
      id,
    ]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'team space item updated', 'learning_materials', ?, ?)",
      [req.user.id, id, JSON.stringify(rows[0])]
    );
    res.json({ updated: true });
  })
);

// ---- Announcements ---------------------------------------------------

router.get(
  "/announcements",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT a.*, s.full_name AS author_name FROM announcements a
         LEFT JOIN supervisors s ON s.id = a.supervisor_id
        WHERE a.supervisor_id IN (?) ORDER BY a.created_at DESC`,
      [await teamIds(db, req.user.id)]
    );
    // A co-Master Trainer's announcement shows its real author's name.
    const list = rows.map((r) =>
      toAnnouncement({ ...r, supervisor_name: Number(r.supervisor_id) === Number(req.user.id) ? req.user.member_code : r.author_name || req.user.member_code })
    );
    res.json({
      announcements: await annFiles.withAnnouncementFiles(db, list),
      attachmentsSupported: await annFiles.announcementFilesEnabled(db),
    });
  })
);

// POST /api/supervisor/announcements -- JSON { title, content }, or
// multipart with the same fields and up to 10 files in "attachments"
// (migration 056). The announcement and its files are saved together.
router.post(
  "/announcements",
  annFiles.parseAnnouncementUpload,
  asyncRoute(async (req, res, db) => {
    const { title, content } = req.body || {};
    if (!title || !content) return res.status(400).json({ error: "title and content are required" });
    const files = req.announcementFiles || [];
    if (files.length && !(await annFiles.announcementFilesEnabled(db))) {
      return res.status(400).json({ error: annFiles.NOT_READY });
    }

    const insert = await db.query(
      "INSERT INTO announcements (supervisor_id, title, content) VALUES (?, ?, ?)",
      [req.user.id, title, content]
    );
    if (files.length) await annFiles.insertAnnouncementFiles(db, insert.insertId, files, req.user.id);

    // Broadcast to every trainee currently assigned to this supervisor --
    // announcements have no per-trainee scoping, they're always caseload-wide
    // (matches the read side: GET /announcements has no studentId filter).
    const trainer = await getUserContactInfo(db, req.user.id);
    const { rows: caseloadRows } = await db.query("SELECT student_id FROM supervisor_students WHERE supervisor_id = ?", [
      req.user.id,
    ]);
    for (const { student_id: recipientId } of caseloadRows) {
      await createNotification(db, {
        recipientId,
        type: "announcement",
        title: `New announcement: ${title}`,
        body: content,
        relatedEntityType: "announcement",
        relatedEntityId: insert.insertId,
        email: {
          template: "newAnnouncement",
          data: { announcementTitle: title, announcementContent: content, trainerName: (trainer && trainer.fullName) || "Your trainer" },
        },
      });
    }

    const { rows } = await db.query("SELECT * FROM announcements WHERE id = ?", [insert.insertId]);
    const [created] = await annFiles.withAnnouncementFiles(db, [toAnnouncement({ ...rows[0], supervisor_name: req.user.member_code })]);
    res.status(201).json(created);
  })
);

// PUT /api/supervisor/announcements/:announcementId  { title, content } --
// edits an existing announcement in place (never creates a new one).
// Ownership-scoped exactly like DELETE above: the WHERE clause itself is
// the authorization check, not just the UI hiding the Edit button.
// Multipart also takes new files in "attachments" and removeAttachmentIds
// (a JSON list of this announcement's file ids to take off).
router.put(
  "/announcements/:announcementId",
  annFiles.parseAnnouncementUpload,
  asyncRoute(async (req, res, db) => {
    const { title, content } = req.body || {};
    if (!title || !String(title).trim() || !content || !String(content).trim()) {
      return res.status(400).json({ error: "title and content are required" });
    }
    const files = req.announcementFiles || [];
    let removeIds = [];
    if (req.body.removeAttachmentIds != null && req.body.removeAttachmentIds !== "") {
      try {
        const raw = typeof req.body.removeAttachmentIds === "string" ? JSON.parse(req.body.removeAttachmentIds) : req.body.removeAttachmentIds;
        if (!Array.isArray(raw)) throw new Error("not a list");
        removeIds = [...new Set(raw.map(Number))];
        if (removeIds.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error("bad id");
      } catch (e) {
        return res.status(400).json({ error: "removeAttachmentIds must be a list of file ids" });
      }
    }
    const filesOn = await annFiles.announcementFilesEnabled(db);
    if ((files.length || removeIds.length) && !filesOn) return res.status(400).json({ error: annFiles.NOT_READY });

    const { rows: own } = await db.query(
      "SELECT id FROM announcements WHERE id = ? AND supervisor_id IN (?) FOR UPDATE",
      [req.params.announcementId, await teamIds(db, req.user.id)]
    );
    if (!own.length) return res.status(404).json({ error: "Announcement not found" });
    const announcementId = Number(own[0].id);

    if (filesOn) {
      const { rows: current } = await db.query(
        "SELECT id, filename, position FROM announcement_attachments WHERE announcement_id = ?",
        [announcementId]
      );
      const currentIds = new Set(current.map((f) => Number(f.id)));
      if (removeIds.some((id) => !currentIds.has(id))) {
        return res.status(400).json({ error: "One of the files to remove isn't on this announcement" });
      }
      const kept = current.length - removeIds.length;
      if (kept + files.length > annFiles.MAX_ANNOUNCEMENT_FILES) {
        return res.status(400).json({ error: `At most ${annFiles.MAX_ANNOUNCEMENT_FILES} files per announcement` });
      }
      if (removeIds.length) {
        await db.query("DELETE FROM announcement_attachments WHERE announcement_id = ? AND id IN (?)", [announcementId, removeIds]);
        annFiles.removeStoredAfterSuccess(
          res,
          current.filter((f) => removeIds.includes(Number(f.id))).map((f) => f.filename)
        );
      }
      const lastPosition = current.reduce((m, f) => Math.max(m, Number(f.position) || 0), 0);
      if (files.length) await annFiles.insertAnnouncementFiles(db, announcementId, files, req.user.id, lastPosition);
    }

    await db.query("UPDATE announcements SET title = ?, content = ? WHERE id = ?", [String(title).trim(), String(content).trim(), announcementId]);
    const { rows } = await db.query("SELECT * FROM announcements WHERE id = ?", [announcementId]);
    const [updated] = await annFiles.withAnnouncementFiles(db, [toAnnouncement({ ...rows[0], supervisor_name: req.user.member_code })]);
    res.json(updated);
  })
);

router.delete(
  "/announcements/:announcementId",
  asyncRoute(async (req, res, db) => {
    const team = await teamIds(db, req.user.id);
    // Its files leave the disk only after the delete has committed.
    let stored = [];
    if (await annFiles.announcementFilesEnabled(db)) {
      const { rows } = await db.query(
        `SELECT f.filename FROM announcement_attachments f JOIN announcements a ON a.id = f.announcement_id
          WHERE a.id = ? AND a.supervisor_id IN (?)`,
        [req.params.announcementId, team]
      );
      stored = rows.map((r) => r.filename);
    }
    const { affectedRows } = await db.query("DELETE FROM announcements WHERE id = ? AND supervisor_id IN (?)", [
      req.params.announcementId,
      team,
    ]);
    if (!affectedRows) return res.status(404).json({ error: "Announcement not found" });
    annFiles.removeStoredAfterSuccess(res, stored);
    res.json({ success: true });
  })
);

// GET /api/supervisor/calendar-sessions?start=YYYY-MM-DD&end=YYYY-MM-DD --
// every training/supervision activity date in range, for the Calendar
// widget. Deliberately NOT built from GET /schedule above: that route is a
// small "today & upcoming" teaser (session_date >= CURDATE() only, and the
// caller caps "upcoming" at 10 items) -- fine for its own purpose, but it
// silently dropped every past date and anything past the 10th soonest
// activity when reused as the Calendar's only data source, which is most
// of why the Calendar looked nearly empty. One row per occasion (so a
// multi-day Session's several days -- each its own session_occasions row
// -- each appear on their own real date, not just the series' first day),
// plus one row per standalone (non-Group-Session) session. Never built
// from raw `sessions` rows directly for a Group Session occasion, which
// would otherwise show the same occasion once per attendee.
router.get(
  "/calendar-sessions",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });

    const [occasionsRes, standaloneRes] = await Promise.all([
      db.query(
        `SELECT so.id, so.session_type, so.title, so.session_date AS date, so.session_time AS time,
                so.duration_minutes, so.series_id,
                ${providerNameSql("so")} AS provided_by_name,
                (SELECT COUNT(*) FROM sessions s WHERE s.occasion_id = so.id) AS trainee_count
         FROM session_occasions so
         WHERE so.supervisor_id IN (?) AND so.session_date BETWEEN ? AND ?
         ORDER BY so.session_date ASC, (so.session_time IS NULL), so.session_time ASC`,
        [await teamIds(db, req.user.id), start, end]
      ),
      db.query(
        `SELECT s.id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
                s.duration_minutes, st.full_name AS student_name,
                ${providerNameSql("s")} AS provided_by_name
         FROM sessions s
         JOIN students st ON st.id = s.student_id
         WHERE s.supervisor_id IN (?) AND s.occasion_id IS NULL AND s.status != 'cancelled'
           AND s.session_date BETWEEN ? AND ?
         ORDER BY s.session_date ASC, (s.session_time IS NULL), s.session_time ASC`,
        [await teamIds(db, req.user.id), start, end]
      ),
    ]);

    const events = [
      ...occasionsRes.rows.map((r) => ({
        kind: r.series_id ? "series_day" : "occasion",
        id: r.id,
        date: r.date,
        time: r.time,
        title: r.title,
        hourTypeCode: r.session_type,
        durationMinutes: r.duration_minutes,
        traineeCount: Number(r.trainee_count),
        providedByName: r.provided_by_name,
      })),
      ...standaloneRes.rows.map((r) => ({
        kind: "single",
        id: r.id,
        date: r.date,
        time: r.time,
        title: r.title,
        hourTypeCode: r.session_type,
        durationMinutes: r.duration_minutes,
        studentName: r.student_name,
        providedByName: r.provided_by_name,
      })),
    ];

    // Each day names its own trainers (migration 040).
    res.json({ events: await attachContributions(db, events, (e) => (e.kind === "single" ? ["session", e.id] : ["occasion", e.id])) });
  })
);

// GET /api/supervisor/schedule
router.get(
  "/schedule",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      // CURDATE() selected alongside the rows (not compared against Node's
      // own new Date()) -- the WHERE clause and the today/upcoming split
      // below must agree on the exact same "today", or a session lands on
      // the wrong side of that boundary whenever the app server and DB
      // server's clocks/timezones aren't in perfect lockstep (they weren't
      // -- WHERE used MySQL's CURRENT_DATE while the split below used to
      // compare against `new Date().toISOString()`, two independently
      // evaluated "todays"). Also excludes 'cancelled' sessions, which the
      // original query never did -- a cancelled session isn't an upcoming
      // activity.
      `SELECT s.id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
              s.duration_minutes, st.full_name AS student_name, uc.member_code AS student_code,
              CURDATE() AS today
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN user_credentials uc ON uc.id = s.student_id
       WHERE s.supervisor_id IN (?) AND s.session_date >= CURDATE() AND s.status != 'cancelled'
       ORDER BY s.session_date ASC, (s.session_time IS NULL), s.session_time ASC`,
      [await teamIds(db, req.user.id)]
    );

    const todayStr = rows.length ? String(rows[0].today) : (await db.query("SELECT CURDATE() AS today")).rows[0].today;
    const today = [];
    const upcoming = [];
    for (const r of rows) {
      const item = {
        id: r.id,
        studentName: r.student_name,
        studentCode: r.student_code,
        recordType:
          r.session_type === "training" ? "training_session" : r.session_type === "supervision" ? "supervision_session" : "hour_session",
        hourTypeCode: r.session_type,
        date: r.date,
        time: r.time,
        durationMinutes: r.duration_minutes,
        title: r.title,
      };
      (String(r.date) === todayStr ? today : upcoming).push(item);
    }

    // Plus the Meetings and Calendar notes from today on, with the same
    // visibility as GET /meetings and GET /calendar-events below.
    const team = await teamIds(db, req.user.id);
    const notesVis = noteVisibility({ kind: "tot", id: req.user.id, ownIds: team });
    const extras = await upcomingExtras(db, {
      meetingsWhere: `m.supervisor_id IN (?) OR m.target_supervisor_id IN (?)
                      OR m.target_group_id = (SELECT group_id FROM supervisors WHERE id = ?)`,
      meetingsParams: [team, team, req.user.id],
      notesWhere: notesVis.where,
      notesParams: notesVis.params,
    });

    res.json({ today, upcoming: upcoming.slice(0, 10), meetings: extras.meetings, notes: extras.notes, todayDate: extras.today });
  })
);

// GET /api/supervisor/activity -- scoped to the current week (see
// weekPeriod.js); feeds a small "Recent activity" teaser widget.
router.get(
  "/activity",
  asyncRoute(async (req, res, db) => {
    const { weekStart, weekEnd } = await resolveWeekRange(db, req.query.week);
    const { rows } = await db.query(
      `SELECT al.action, al.created_at, st.full_name AS student_name
       FROM audit_logs al
       JOIN students st ON st.id = al.entity_id
       WHERE al.actor_id = ? AND al.entity_type IN (${TRAINEE_ACTIVITY_ENTITY_TYPES.map(() => "?").join(",")})
       AND al.created_at >= ? AND al.created_at < ?
       ORDER BY al.created_at DESC LIMIT 500`,
      [req.user.id, ...TRAINEE_ACTIVITY_ENTITY_TYPES, weekStart, weekEnd]
    );
    res.json({
      weekStart,
      weekEnd,
      activity: rows.map((r) => ({ action: r.action, studentName: r.student_name, createdAt: r.created_at })),
    });
  })
);

// ---- Meetings ------------------------------------------------------------

function toMeeting(row) {
  return {
    id: row.id,
    title: row.title,
    platform: row.platform,
    meetingUrl: row.meeting_url,
    scheduledAt: row.scheduled_at,
    durationMinutes: row.duration_minutes,
    studentId: row.student_id,
    studentName: row.student_name || null,
    // A meeting the caller organized always has organizerName === null
    // (it's their own) -- set only when this meeting was created BY
    // someone else and targeted at the viewer (their Master Trainer, via
    // targetSupervisorId or targetGroupId).
    organizerName: row.organizer_name || null,
    targetSupervisorId: row.target_supervisor_id || null,
    targetSupervisorName: row.target_supervisor_name || null,
    isGroupMeeting: row.target_group_id != null,
    createdAt: row.created_at,
    // scheduled | cancelled (migration 057); "scheduled" until it is run.
    status: row.status === "cancelled" ? "cancelled" : "scheduled",
    ...meetingLoc.locationOf(row),
  };
}
const PLATFORM_LABELS = { zoom: "Zoom", teams: "Microsoft Teams", meet: "Google Meet", other: "Online" };
/** "Zoom" / "Reframe Center, Hamra" / "Zoom or in person: ..." for the email. */
function meetingWhere(loc) {
  return meetingLoc.locationLine(loc, PLATFORM_LABELS[loc.platform] || "Online");
}

// GET /api/supervisor/meetings -- every meeting the caller organized,
// PLUS (added alongside Master Trainer meeting creation) any meeting
// someone else targeted directly at them or at their whole Group.
router.get(
  "/meetings",
  asyncRoute(async (req, res, db) => {
    const team = await teamIds(db, req.user.id);
    const { rows } = await db.query(
      `SELECT m.*, st.full_name AS student_name,
              tsup.full_name AS target_supervisor_name,
              osup.full_name AS organizer_name
         FROM meetings m
         LEFT JOIN students st ON st.id = m.student_id
         LEFT JOIN supervisors tsup ON tsup.id = m.target_supervisor_id
         LEFT JOIN supervisors osup ON osup.id = m.supervisor_id AND osup.id != ?
        WHERE m.supervisor_id IN (?)
           OR m.target_supervisor_id IN (?)
           OR m.target_group_id = (SELECT group_id FROM supervisors WHERE id = ?)
        ORDER BY (m.scheduled_at IS NULL), m.scheduled_at ASC`,
      [req.user.id, team, team, req.user.id]
    );
    // statusSupported: whether a meeting can be cancelled here yet
    // (migration 057) -- the page shows the Cancel button only then.
    res.json({ meetings: rows.map(toMeeting), statusSupported: await meetingStatus.hasMeetingStatus(db) });
  })
);


// POST /api/supervisor/meetings  { title, studentId, platform, meetingUrl, scheduledAt, durationMinutes }
// -- or, for a meeting with no trainee at all: { targetSupervisorId } (one
// specific ToT in the caller's own Group) or { shareWithGroup: true } (the
// caller's whole Group). shareWithGroup never trusts a client-supplied
// group id -- it's always derived from the caller's own row, exactly like
// POST /documents above.
router.post(
  "/meetings",
  asyncRoute(async (req, res, db) => {
    const { title: rawTitle, studentId, scheduledAt, durationMinutes, targetSupervisorId, shareWithGroup } = req.body || {};
    const title = String(rawTitle || "").trim();
    if (!title) return res.status(400).json({ error: "title is required" });
    if (title.length > 255) return res.status(400).json({ error: "title must be at most 255 characters" });
    // Where: online (link), in person (place) or both -- see utils/meetingLocation.js.
    const hasLoc = await meetingLoc.hasLocationColumns(db);
    let loc;
    try {
      loc = meetingLoc.readMeetingLocation(req.body || {}, null, { columns: hasLoc });
    } catch (err) {
      if (err instanceof meetingLoc.MeetingInputError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
    const { platform, meetingUrl } = loc;
    const where = meetingWhere(loc);

    let finalStudentId = null;
    let finalTargetGroupId = null;
    let finalTargetSupervisorId = null;

    if (targetSupervisorId) {
      const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
      const myGroupId = meRows[0] && meRows[0].group_id;
      const { rows: targetRows } = await db.query(
        "SELECT id FROM supervisors WHERE id = ? AND group_id = ? AND supervisor_type = 'in_training'",
        [targetSupervisorId, myGroupId]
      );
      if (!targetRows.length) return res.status(403).json({ error: "That Trainer (ToT) is not in your Group" });
      finalTargetSupervisorId = targetSupervisorId;
    } else if (shareWithGroup) {
      const { rows: meRows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [req.user.id]);
      const myGroupId = meRows[0] && meRows[0].group_id;
      if (!myGroupId) return res.status(400).json({ error: "You don't have a Group assigned yet" });
      finalTargetGroupId = myGroupId;
    } else if (studentId) {
      const { rows: assignRows } = await db.query(
        "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
        [req.user.id, studentId]
      );
      if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
      finalStudentId = studentId;
    }
    // else: no target at all given -> the existing "my whole caseload" default.

    const insert = hasLoc
      ? await db.query(
          `INSERT INTO meetings (supervisor_id, student_id, target_group_id, target_supervisor_id, title, platform, meeting_url, scheduled_at, duration_minutes,
                                 location_type, location_name, location_address, location_details)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [req.user.id, finalStudentId, finalTargetGroupId, finalTargetSupervisorId, title, platform, meetingUrl, scheduledAt || null, durationMinutes || null,
            loc.locationType, loc.locationName, loc.locationAddress, loc.locationDetails]
        )
      : await db.query(
          `INSERT INTO meetings (supervisor_id, student_id, target_group_id, target_supervisor_id, title, platform, meeting_url, scheduled_at, duration_minutes)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [req.user.id, finalStudentId, finalTargetGroupId, finalTargetSupervisorId, title, platform, meetingUrl, scheduledAt || null, durationMinutes || null]
        );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'meeting scheduled', 'meetings', ?)",
      [req.user.id, insert.insertId]
    );

    {
      const trainer = await getUserContactInfo(db, req.user.id);
      const trainerName = (trainer && trainer.fullName) || "Your trainer";
      if (finalTargetSupervisorId) {
        await createNotification(db, {
          recipientId: finalTargetSupervisorId,
          type: "meeting",
          title: `New meeting scheduled: ${title}`,
          relatedEntityType: "meeting",
          relatedEntityId: insert.insertId,
          email: { template: "newMeeting", data: { meetingTitle: title, trainerName, platform, where, scheduledAt } },
        });
      } else if (finalTargetGroupId) {
        const { rows: totRows } = await db.query(
          "SELECT id FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training'",
          [finalTargetGroupId]
        );
        await Promise.allSettled(
          totRows.map((t) =>
            createNotification(db, {
              recipientId: t.id,
              type: "meeting",
              title: `New meeting scheduled: ${title}`,
              relatedEntityType: "meeting",
              relatedEntityId: insert.insertId,
              email: { template: "newMeeting", data: { meetingTitle: title, trainerName, platform, where, scheduledAt } },
            })
          )
        );
      } else {
        let recipientIds;
        if (finalStudentId) {
          recipientIds = [Number(finalStudentId)];
        } else {
          const { rows: caseloadRows } = await db.query("SELECT student_id FROM supervisor_students WHERE supervisor_id = ?", [req.user.id]);
          recipientIds = caseloadRows.map((r) => r.student_id);
        }
        for (const recipientId of recipientIds) {
          await createNotification(db, {
            recipientId,
            type: "meeting",
            title: `New meeting scheduled: ${title}`,
            relatedEntityType: "meeting",
            relatedEntityId: insert.insertId,
            email: { template: "newMeeting", data: { meetingTitle: title, trainerName, platform, where, scheduledAt } },
          });
        }
      }
    }

    const { rows } = await db.query(
      `SELECT m.*, tsup.full_name AS target_supervisor_name FROM meetings m
       LEFT JOIN supervisors tsup ON tsup.id = m.target_supervisor_id
       WHERE m.id = ?`,
      [insert.insertId]
    );
    res.status(201).json(toMeeting(rows[0]));
  })
);

// PUT /api/supervisor/meetings/:id
router.put(
  "/meetings/:id",
  asyncRoute(async (req, res, db) => {
    const meetingId = req.params.id;
    const { rows: existingRows } = await db.query("SELECT * FROM meetings WHERE id = ? AND supervisor_id IN (?)", [
      meetingId,
      await teamIds(db, req.user.id),
    ]);
    if (!existingRows.length) return res.status(404).json({ error: "Meeting not found" });

    const { title, studentId, scheduledAt, durationMinutes } = req.body || {};
    if (title !== undefined && !String(title || "").trim()) return res.status(400).json({ error: "title is required" });
    // The location is checked as a whole (fields left out keep their stored
    // value): switching to "in person" clears the link, and so on.
    const hasLoc = await meetingLoc.hasLocationColumns(db);
    let loc;
    try {
      loc = meetingLoc.readMeetingLocation(req.body || {}, existingRows[0], { columns: hasLoc });
    } catch (err) {
      if (err instanceof meetingLoc.MeetingInputError) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    // Same caseload check POST enforces -- without it, a meeting could be
    // retargeted to a trainee outside the caller's caseload, silently
    // taking it away from its original (correctly authorized) recipient.
    if (studentId) {
      const { rows: assignRows } = await db.query(
        "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
        [req.user.id, studentId]
      );
      if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
    }

    // scheduledAt / durationMinutes: left out = unchanged, null = cleared.
    await db.query(
      `UPDATE meetings SET
        title = COALESCE(?, title), student_id = ?, platform = ?, meeting_url = ?,
        scheduled_at = IF(?, ?, scheduled_at), duration_minutes = IF(?, ?, duration_minutes), updated_at = NOW()
        ${hasLoc ? ", location_type = ?, location_name = ?, location_address = ?, location_details = ?" : ""}
       WHERE id = ?`,
      [
        title != null ? String(title).trim() : null,
        studentId !== undefined ? studentId || null : existingRows[0].student_id,
        loc.platform,
        loc.meetingUrl,
        scheduledAt !== undefined ? 1 : 0, scheduledAt || null,
        durationMinutes !== undefined ? 1 : 0, durationMinutes || null,
        ...(hasLoc ? [loc.locationType, loc.locationName, loc.locationAddress, loc.locationDetails] : []),
        meetingId,
      ]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'meeting updated', 'meetings', ?, ?)",
      [req.user.id, meetingId, JSON.stringify(existingRows[0])]
    );
    const { rows } = await db.query("SELECT * FROM meetings WHERE id = ?", [meetingId]);
    res.json(toMeeting(rows[0]));
  })
);

// PUT /api/supervisor/meetings/:id/status  { status: "cancelled" | "scheduled" }
// Cancels a meeting without deleting it (everyone invited still sees it,
// marked "Cancelled"), or restores it. Only the organizer or a co-Master
// Trainer of the same Group, like editing it. Needs migration 057.
router.put(
  "/meetings/:id/status",
  asyncRoute(async (req, res, db) => {
    if (!(await meetingStatus.hasMeetingStatus(db))) {
      return res.status(409).json({ error: "Cancelling a meeting isn't switched on yet (database update 057)" });
    }
    const status = (req.body || {}).status;
    if (!["cancelled", "scheduled"].includes(status)) return res.status(400).json({ error: "status must be 'cancelled' or 'scheduled'" });
    const { rows: existingRows } = await db.query("SELECT * FROM meetings WHERE id = ? AND supervisor_id IN (?) FOR UPDATE", [
      req.params.id,
      await teamIds(db, req.user.id),
    ]);
    if (!existingRows.length) return res.status(404).json({ error: "Meeting not found" });
    if (existingRows[0].status === status) {
      return res.status(409).json({ error: status === "cancelled" ? "This meeting is already cancelled" : "This meeting isn't cancelled" });
    }
    await db.query("UPDATE meetings SET status = ?, updated_at = NOW() WHERE id = ?", [status, req.params.id]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, ?, 'meetings', ?, ?)",
      [req.user.id, status === "cancelled" ? "meeting cancelled" : "meeting restored", req.params.id, JSON.stringify(existingRows[0])]
    );
    const { rows } = await db.query("SELECT * FROM meetings WHERE id = ?", [req.params.id]);
    res.json(toMeeting(rows[0]));
  })
);

// DELETE /api/supervisor/meetings/:id
router.delete(
  "/meetings/:id",
  asyncRoute(async (req, res, db) => {
    const { rows: existingRows } = await db.query("SELECT * FROM meetings WHERE id = ? AND supervisor_id IN (?)", [
      req.params.id,
      await teamIds(db, req.user.id),
    ]);
    if (!existingRows.length) return res.status(404).json({ error: "Meeting not found" });

    await db.query("DELETE FROM meetings WHERE id = ?", [req.params.id]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'meeting deleted', 'meetings', ?, ?)",
      [req.user.id, req.params.id, JSON.stringify(existingRows[0])]
    );
    res.json({ success: true });
  })
);

// ---- Calendar: materials/documents/assignments, for the unified Calendar
// widget -- same "whole month, caller's own scope" shape as /calendar-
// sessions above, one endpoint per activity type rather than one combined
// endpoint, matching how /meetings is already fetched separately and
// merged into calItems client-side. Materials/documents use their
// `created_at` (the only date either actually has -- see
// utils/calendarQuery.js's own note); assignments use their real
// `due_date`. -----------------------------------------------------------
router.get(
  "/materials-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    const items = await getMaterialsInRange(db, { kind: "supervisor", id: await teamIds(db, req.user.id) }, start, end);
    res.json({ items });
  })
);
router.get(
  "/documents-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    const items = await getDocumentsInRange(db, { kind: "supervisor", id: await teamIds(db, req.user.id) }, start, end);
    res.json({ items });
  })
);
router.get(
  "/assignments-calendar",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
    const items = await getAssignmentsInRange(db, { kind: "supervisor", id: await teamIds(db, req.user.id) }, start, end);
    res.json({ items });
  })
);

// ---- Calendar events -------------------------------------------------
// Standalone events (holidays, reminders, custom entries) distinct from
// sessions/meetings, which already appear on the calendar via /schedule
// and /meetings without needing a calendar_events row.

function toCalendarEvent(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    eventType: row.event_type,
    date: row.event_date,
    time: row.event_time,
    studentId: row.student_id,
    studentName: row.student_name || null,
    createdAt: row.created_at,
    by: row.by_name || null,
    // Only the writer (and their co-Master Trainers) can change a note;
    // a ToT sees their Master Trainers' notes read-only.
    canEdit: row.can_edit == null ? true : !!Number(row.can_edit),
  };
}

// GET /api/supervisor/calendar-events?start=YYYY-MM-DD&end=YYYY-MM-DD
router.get(
  "/calendar-events",
  asyncRoute(async (req, res, db) => {
    const { start, end } = req.query;
    const own = await teamIds(db, req.user.id);
    const vis = noteVisibility({ kind: "tot", id: req.user.id, ownIds: own });
    const params = [own, ...vis.params];
    let dateFilter = "";
    if (start && end) {
      params.push(start, end);
      dateFilter = `AND ce.event_date BETWEEN ? AND ?`;
    }
    const { rows } = await db.query(
      `SELECT ce.*, st.full_name AS student_name, w.full_name AS by_name, (ce.owner_id IN (?)) AS can_edit
         FROM calendar_events ce
         LEFT JOIN students st ON st.id = ce.student_id
         LEFT JOIN supervisors w ON w.id = ce.owner_id
       WHERE ${vis.where} ${dateFilter}
       ORDER BY ce.event_date ASC, (ce.event_time IS NULL), ce.event_time ASC`,
      params
    );
    res.json({ events: rows.map(toCalendarEvent) });
  })
);

// POST /api/supervisor/calendar-events  { title, description, date, time, studentId, eventType }
router.post(
  "/calendar-events",
  asyncRoute(async (req, res, db) => {
    const { title, description, date, time, studentId, eventType } = req.body || {};
    if (!title || !date) return res.status(400).json({ error: "title and date are required" });

    const type = ["session", "meeting", "assignment_deadline", "custom", "holiday"].includes(eventType)
      ? eventType
      : "custom";

    if (studentId) {
      const { rows: assignRows } = await db.query(
        "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
        [req.user.id, studentId]
      );
      if (!assignRows.length) return res.status(403).json({ error: "You are not assigned to this trainee" });
    }

    const insert = await db.query(
      `INSERT INTO calendar_events (owner_id, student_id, event_type, title, description, event_date, event_time)
       VALUES (?,?,?,?,?,?,?)`,
      [req.user.id, studentId || null, type, title, description || null, date, time || null]
    );
    const { rows } = await db.query("SELECT * FROM calendar_events WHERE id = ?", [insert.insertId]);
    await notifyCalendarNoteRecipients(db, req.user.id, studentId || null, title, insert.insertId, date);
    res.status(201).json(toCalendarEvent(rows[0]));
  })
);

// PUT /api/supervisor/calendar-events/:id
router.put(
  "/calendar-events/:id",
  asyncRoute(async (req, res, db) => {
    const eventId = req.params.id;
    const { rows: existingRows } = await db.query(
      "SELECT * FROM calendar_events WHERE id = ? AND owner_id IN (?)",
      [eventId, await teamIds(db, req.user.id)]
    );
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
    res.json(toCalendarEvent(rows[0]));
  })
);

// DELETE /api/supervisor/calendar-events/:id
router.delete(
  "/calendar-events/:id",
  asyncRoute(async (req, res, db) => {
    const { affectedRows } = await db.query("DELETE FROM calendar_events WHERE id = ? AND owner_id IN (?)", [
      req.params.id,
      await teamIds(db, req.user.id),
    ]);
    if (!affectedRows) return res.status(404).json({ error: "Event not found" });
    res.json({ success: true });
  })
);

// ---- Hour type definitions ------------------------------------------------
// Master Trainer and Trainer (ToT) both log in with role='supervisor', so
// this router (not admin.js) is where they share the ability to manage
// which categories of hours the system tracks. sessions.session_type and
// trainee_hour_adjustments.hour_type both FK to hour_types.code -- adding
// a new one here is purely a data change; every hours computation
// (computeHoursByType in serializers.js) reads this table generically
// rather than hardcoding category names. `code` is the FK target and is
// never editable after creation -- deactivate and create a new one
// instead of renaming. Only one row may be primary at a time (see
// set-primary below) -- that is the type shown on a Trainee's own
// dashboard headline. (Read-only access for every other role is the
// separate GET /api/profile/hour-types in profile.js.)

// hour_types.label is VARCHAR(60). One clean form for every label: spaces
// collapsed and trimmed, Unicode normalized (so the same word typed two
// ways counts as one name). null = not a usable label.
const HOUR_TYPE_LABEL_MAX = 60;
function cleanHourTypeLabel(v) {
  if (typeof v !== "string") return null;
  const s = v.normalize("NFC").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  return s || null;
}

// GET /api/supervisor/program-plan/mine -- a Trainer (ToT)'s own progress on
// their Group's ToT Program Plan (migration 053, utils/programPlan.js): the
// same numbers their Master Trainer sees for them, and nothing about anyone
// else. Always the caller's own row and own Group -- no id is taken from the
// request. Master Trainers have no ToT plan of their own (they set it).
router.get(
  "/program-plan/mine",
  asyncRoute(async (req, res, db) => {
    res.set("Cache-Control", "no-store");
    const { rows } = await db.query("SELECT group_id, supervisor_type FROM supervisors WHERE id = ?", [req.user.id]);
    if (!rows.length || rows[0].supervisor_type !== "in_training") {
      return res.status(403).json({ error: "Only a Trainer (ToT) has a ToT Program Plan" });
    }
    if (!(await programPlan.hasPlanTable(db))) return res.json({ supported: false });
    if (!rows[0].group_id) return res.json({ supported: true, noGroup: true });
    const r = await programPlan.personPlanProgress(db, Number(rows[0].group_id), "tot", req.user.id);
    if (!r) return res.json({ supported: true, noGroup: true });
    res.json(programPlan.selfView(r));
  })
);

// GET /api/supervisor/hour-types — every type, active and inactive
router.get(
  "/hour-types",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      "SELECT code, label, is_active, is_primary, sort_order, created_at FROM hour_types ORDER BY sort_order ASC"
    );
    res.json({ hourTypes: rows });
  })
);

// POST /api/supervisor/hour-types  { code, label, sortOrder? }
router.post(
  "/hour-types",
  asyncRoute(async (req, res, db) => {
    const { code, sortOrder } = req.body || {};
    const label = cleanHourTypeLabel((req.body || {}).label);
    if (!label) return res.status(400).json({ error: "Label is required" });
    if (label.length > HOUR_TYPE_LABEL_MAX) return res.status(400).json({ error: `The name can be at most ${HOUR_TYPE_LABEL_MAX} characters` });

    // The frontend's "Code (optional) - Auto-generated from label" placeholder
    // has always promised this, but nothing here ever actually derived one --
    // an omitted code hit the "Code is required" 400 below instead, forcing
    // every hour type creation to type a code by hand regardless of the UI's
    // own wording. Slugify the label itself when code is blank, same
    // char-cleanup rule as an explicitly typed code goes through.
    const rawCode = code && String(code).trim() ? code : label;
    let cleanCode = String(rawCode).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (!cleanCode) return res.status(400).json({ error: "Code is required" });

    // A derived code (not one the caller explicitly typed) that collides
    // with an existing one is resolved automatically -- e.g. two hour types
    // both labeled "App" would otherwise 409 on the second with no way for
    // the "auto-generated" path to recover without the caller ever seeing
    // a code field at all.
    if (!(code && String(code).trim())) {
      const base = cleanCode;
      let suffix = 2;
      while (true) {
        const { rows: dupe } = await db.query("SELECT 1 FROM hour_types WHERE code = ?", [cleanCode]);
        if (!dupe.length) break;
        cleanCode = `${base}_${suffix}`;
        suffix += 1;
      }
    }

    const { rows: existing } = await db.query("SELECT code FROM hour_types WHERE code = ?", [cleanCode]);
    if (existing.length) return res.status(409).json({ error: `Code "${cleanCode}" is already in use` });

    await db.query("INSERT INTO hour_types (code, label, sort_order) VALUES (?, ?, ?)", [
      cleanCode,
      label,
      Number(sortOrder) || 0,
    ]);

    res.status(201).json({ code: cleanCode });
  })
);

// PATCH /api/supervisor/hour-types/:code  { label?, isActive?, sortOrder? }
// Renaming changes only the name people see. The code (what every session,
// hour adjustment and Program Plan requirement points to) never changes, so
// every hour already logged keeps counting exactly as before.
router.patch(
  "/hour-types/:code",
  asyncRoute(async (req, res, db) => {
    const code = String(req.params.code || "");
    const { rows: existingRows } = await db.query("SELECT code, label, is_primary FROM hour_types WHERE code = ? FOR UPDATE", [code]);
    if (!existingRows.length) return res.status(404).json({ error: "Hour type not found" });

    const { isActive, sortOrder } = req.body || {};
    const rawLabel = (req.body || {}).label;
    if (isActive === false && existingRows[0].is_primary) {
      return res.status(409).json({ error: "This is the primary hour type -- set a different type as primary before deactivating it" });
    }

    let label;
    if (rawLabel !== undefined) {
      label = cleanHourTypeLabel(rawLabel);
      if (!label) return res.status(400).json({ error: "Write a name" });
      if (label.length > HOUR_TYPE_LABEL_MAX) return res.status(400).json({ error: `The name can be at most ${HOUR_TYPE_LABEL_MAX} characters` });
      // Two types with one name would look the same in every list and
      // dropdown (sessions, hours, the Program Plan). Case and accents of the
      // column's collation are ignored, as MySQL compares them.
      const { rows: same } = await db.query("SELECT code FROM hour_types WHERE label = ? AND code <> ?", [label, code]);
      if (same.length) return res.status(409).json({ error: `Another hour type is already called "${label}"` });
    }

    const updates = [];
    const params = [];
    if (label !== undefined) { updates.push("label = ?"); params.push(label); }
    if (isActive !== undefined) { updates.push("is_active = ?"); params.push(!!isActive); }
    if (sortOrder !== undefined) { updates.push("sort_order = ?"); params.push(Number(sortOrder) || 0); }
    if (!updates.length) return res.status(400).json({ error: "No fields to update" });

    params.push(code);
    await db.query(`UPDATE hour_types SET ${updates.join(", ")} WHERE code = ?`, params);

    if (label !== undefined && label !== existingRows[0].label) {
      await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'hour type renamed', 'hour_types', NULL, ?, ?)",
        [req.user.id, JSON.stringify({ code, label: existingRows[0].label }), JSON.stringify({ code, label })]
      );
    }

    res.json({ success: true, code, label: label !== undefined ? label : existingRows[0].label });
  })
);

// POST /api/supervisor/hour-types/:code/set-primary — atomically moves the
// "shown on the Trainee dashboard headline" flag to this type.
router.post(
  "/hour-types/:code/set-primary",
  asyncRoute(async (req, res, db) => {
    const code = String(req.params.code || "");
    const { rows } = await db.query("SELECT code, is_active FROM hour_types WHERE code = ?", [code]);
    if (!rows.length) return res.status(404).json({ error: "Hour type not found" });
    if (!rows[0].is_active) return res.status(400).json({ error: "Cannot make an inactive hour type primary" });

    await db.query("UPDATE hour_types SET is_primary = FALSE WHERE is_primary = TRUE");
    await db.query("UPDATE hour_types SET is_primary = TRUE WHERE code = ?", [code]);

    res.json({ success: true });
  })
);

// ---- Events (public site content, shared by Master Trainer + ToT) --------
// Both log in as role='supervisor' (see requireSupervisor above, which
// doesn't distinguish supervisor_type) -- same shared-capability pattern
// already used for calendar-events/hour-types in this file. Structurally a
// direct copy of routes/designer.js's Events routes: same ownership model
// (a supervisor only ever sees/edits/deletes events they themselves
// created -- events.created_by = their own id), same shared utilities
// (utils/eventChildren.js, utils/uploads.js's eventImageUpload,
// utils/serializers.js's event helpers), so this can never compute/store
// anything differently than the already-correct Admin/Designer paths.
// Admin keeps its own separate, unrestricted view of all events at
// /api/admin/events for oversight; this route is supervisor-only.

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

// GET /api/supervisor/events
router.get(
  "/events",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query("SELECT * FROM events WHERE created_by IN (?) ORDER BY event_date DESC", [
      await teamIds(db, req.user.id),
    ]);
    res.json({ events: rows.map(toPublicEvent) });
  })
);

// GET /api/supervisor/events/:id -- single event, own only, with full child
// data regardless of show_* toggle state (see toEventDetail). Used by the
// editor when Edit is clicked; the list above stays lightweight/childless.
router.get(
  "/events/:id",
  asyncRoute(async (req, res, db) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid event id" });

    const { rows } = await db.query("SELECT * FROM events WHERE id = ?", [id]);
    const event = rows[0];
    if (!event) return res.status(404).json({ error: "Event not found" });
    if (!(await teamIds(db, req.user.id)).includes(Number(event.created_by))) {
      return res.status(403).json({ error: "You can only view events you created" });
    }

    const children = await fetchEventChildren(db, id);
    res.json(toEventDetail(event, children));
  })
);

// POST /api/supervisor/events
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
        title_en, format_en, facilitator_en, about_en, learn_en, who_en, outcomes_en, facilitator_bio_en,
        title_ar, format_ar, facilitator_ar, about_ar, learn_ar, who_ar, outcomes_ar, facilitator_bio_ar
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
        b.arabicTitle || null,
        b.arabicFormat || null,
        b.arabicFacilitator || null,
        b.arabicAbout || null,
        JSON.stringify(toArray(b.arabicLearn)),
        JSON.stringify(toArray(b.arabicWho)),
        JSON.stringify(toArray(b.arabicOutcomes)),
        b.arabicFacilitatorBio || null,
      ]
    );

    await writeEventChildren(db, insert.insertId, b);

    const { rows } = await db.query("SELECT * FROM events WHERE id = ?", [insert.insertId]);
    const children = await fetchEventChildren(db, insert.insertId);
    res.status(201).json(toEventDetail(rows[0], children));
  })
);

// PUT /api/supervisor/events/:id -- only the supervisor's own events
router.put(
  "/events/:id",
  asyncRoute(async (req, res, db) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid event id" });

    const { rows: existingRows } = await db.query("SELECT * FROM events WHERE id = ?", [id]);
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: "Event not found" });
    if (!(await teamIds(db, req.user.id)).includes(Number(existing.created_by))) {
      return res.status(403).json({ error: "You can only edit events you created" });
    }

    const b = req.body || {};
    await db.query(
      `UPDATE events SET
        event_date = ?, image = ?, status = ?, fee = ?, register_url = ?, slug = ?,
        show_speakers = ?, show_agenda = ?, show_sponsors = ?, show_gallery = ?, show_registration = ?,
        title_en = ?, format_en = ?, facilitator_en = ?, about_en = ?,
        learn_en = ?, who_en = ?, outcomes_en = ?, facilitator_bio_en = ?,
        title_ar = ?, format_ar = ?, facilitator_ar = ?, about_ar = ?,
        learn_ar = ?, who_ar = ?, outcomes_ar = ?, facilitator_bio_ar = ?,
        updated_at = NOW()
       WHERE id = ?`,
      [
        b.date ?? existing.event_date,
        b.image ?? existing.image,
        ["upcoming", "concluded"].includes(b.status) ? b.status : existing.status,
        b.fee ?? existing.fee,
        b.register ?? existing.register_url,
        // Slug is sticky unless the request explicitly sends a new one --
        // regenerating from the title on every edit would silently break
        // any link already shared for this event whenever the title changes.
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
        id,
      ]
    );

    await writeEventChildren(db, id, b);

    const { rows } = await db.query("SELECT * FROM events WHERE id = ?", [id]);
    const children = await fetchEventChildren(db, id);
    res.json(toEventDetail(rows[0], children));
  })
);

// DELETE /api/supervisor/events/:id -- only the supervisor's own events
router.delete(
  "/events/:id",
  asyncRoute(async (req, res, db) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid event id" });

    const { rows: existingRows } = await db.query("SELECT created_by FROM events WHERE id = ?", [id]);
    if (!existingRows.length) return res.status(404).json({ error: "Event not found" });
    if (!(await teamIds(db, req.user.id)).includes(Number(existingRows[0].created_by))) {
      return res.status(403).json({ error: "You can only delete events you created" });
    }

    await db.query("DELETE FROM events WHERE id = ?", [id]);
    res.json({ success: true });
  })
);

module.exports = router;
