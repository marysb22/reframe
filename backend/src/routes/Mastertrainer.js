const express = require("express");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { requireAuth, requireMasterTrainer, asyncRoute } = require("../middleware/auth");
const { supervisorEmailSql, memberCodeSql } = require("../utils/masterAccounts");
const { hoursByGroupForPerson, parseRange } = require("../utils/personHours");
const { toRecord, toDocument, toMaterial, toMessage, computeTrainingProgress, computeHoursByType } = require("../utils/serializers");
const { attachMaterialFiles } = require("../utils/materialFiles");
const { broadcastMessage } = require("../realtime/chatSocket");
const { resolveWeekRange, getCurrentWeekRange, listRecentWeeks, shiftDate } = require("../utils/weekPeriod");
const { buildTotHoursBreakdownQuery, TRAINEE_ACTIVITY_ENTITY_TYPES } = require("../utils/recordsQuery");
const { getSessionsInRange, getMaterialsInRange, getDocumentsInRange, getAssignmentsInRange, notifyCalendarNoteRecipients } = require("../utils/calendarQuery");
const { noticeRequiredForRole, hasAcceptedCurrentVersion } = require("../utils/trainingMaterialsNotice");
const { TRAINING_DURATION_YEARS, calculateTrainingProgress } = require("../utils/trainingTimeline");
const { sessionAttachmentUpload } = require("../utils/uploads");
const { checkFileContent } = require("../utils/fileTypeCheck");
const { optimizeImageIfPossible } = require("../utils/imageOptimize");
const { createNotification, getUserContactInfo } = require("../utils/notifications");
const {
  createSessionOccasion,
  recordSessionOccasionAttendance,
  createMultiDaySession,
  updateSessionOccasion,
  deleteSessionOccasion,
  updateSessionSeries,
  deleteSessionSeries,
} = require("../utils/groupSessions");
const { createTotSessionOccasion, recordTotSessionOccasionAttendance } = require("../utils/groupTotSessions");
const {
    resolveProviders,
    applyDayProviders,
    existingProvidersForOccasion,
    existingProvidersForSeries,
    providerNameSql,
    findOrCreateGroupGuest,
    updateGuestDetails,
    addGroupAssociation,
    listGroupGuests,
    updateExternalDetails,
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
    dayMinutes,
    leadProvider,
} = require("../utils/contributions");

const router = express.Router();

// Pre-rendered as a literal SQL fragment (not `?` placeholders) since
// these values are a fixed, internally-defined list, not user input, and
// every one of the 4 call sites below already has its own unrelated
// positional params -- inlining avoids disturbing any of their param
// arrays/order.
const ACTIVITY_ENTITY_TYPES_SQL = TRAINEE_ACTIVITY_ENTITY_TYPES.map((t) => `'${t}'`).join(",");

/* =========================================================================
   This router was originally written against Postgres syntax ($1/$2
   placeholders, ::int casts, NULLS LAST, json_agg/json_build_object) but
   the app runs on MySQL (see db.js) which uses `?` positional placeholders,
   has no ::int cast operator, sorts NULLs first for ASC / last for DESC by
   default (the opposite of what a couple of these queries needed), and
   aggregates JSON with JSON_ARRAYAGG/JSON_OBJECT instead of
   json_agg/json_build_object. Converted throughout to match how
   routes/supervisor.js and routes/admin.js already talk to MySQL.

   ASSUMPTIONS — please verify against your real files and adjust if wrong.
   I only had dashboard.html + routes/supervisor.js to work from, so this
   file infers the following instead of guessing blindly:

   1. `requireAuth` (imported from ../middleware/auth, same as supervisor.js)
      runs first and sets req.user = { id, member_code, ... } from the JWT.
      It does NOT need to know about Master Trainer vs ToT — that
      distinction is resolved below, purely from the `supervisors` table,
      exactly the way routes/supervisor.js already resolves `req.user.id`
      against `supervisor_students` for the ToT/trainee relationship.

   2. `supervisors` table (id === user_credentials.id, same pattern as
      `students`) has: full_name, email, phone, photo, group_id,
      supervisor_type ('primary' | 'in_training'), primary_supervisor_id.
      This matches the existing GET /api/supervisor/group handler in
      routes/supervisor.js, which already reads exactly these columns.

   3. `students` has a `group_id` column directly (confirmed by the
      existing `SELECT COUNT(*) AS count FROM students WHERE
      group_id = ?` in routes/supervisor.js's /group route).

   4. Tables `sessions`, `attendance`, `training_hours`,
      `supervision_hours`, `assignments`, `supervisor_notes`,
      `evaluations`, `documents`, `learning_materials`, `meetings`,
      `calendar_events`, `audit_logs`, `chats`, `messages` are exactly as
      shaped in routes/supervisor.js (I did not invent new columns).

   5. `bio` / `specialization` columns on `supervisors` are NOT confirmed
      to exist in your schema (nothing in the two files you gave me
      referenced them), so this router does not hard-code them into any
      SELECT list — only `sup.*` is spread for the ToT/MT own profile.
      If those columns exist, they will already flow through
      automatically; if they don't yet, add them with a small migration
      and no route code here needs to change.

   6. This router is READ-ONLY for everything trainee-related. Section
      6/10 of the brief asks the Master Trainer to "monitor" her ToTs, not
      manage their trainees, records, uploads, etc. — those stay
      exclusively on routes/supervisor.js, untouched.
      The one deliberate exception (added for the Trainer/ToT Hours
      feature): the Master Trainer DOES write here for training she
      personally delivers TO a ToT (tot_training_sessions/
      tot_training_attendance/tot_hour_adjustments, see "Training sessions
      the Master Trainer conducts FOR a ToT" below) — a ToT is a
      `supervisors` row, not a `students` row, so supervisor.js's
      trainee-caseload-scoped record system structurally cannot represent
      that relationship, and requireMasterTrainer + loadGroupTot already
      give exactly the right "only MY ToTs" scoping for it. Everything
      else stays read-only as before.

   INTEGRATION STEPS:
   - Mounted in server.js as app.use("/api/master-trainer", require("./routes/Mastertrainer")).
   - Admin's "manage group" flow (routes/admin.js) should, when assigning a
     Master Trainer to a Group, do:
       UPDATE supervisors
       SET supervisor_type = 'primary', group_id = ?, primary_supervisor_id = NULL
       WHERE id = ?;
     and keep enforcing "exactly 1 primary per group" the same way it
     already enforces "exactly 2 in_training per group".
   - login.html now reads supervisorType off the login response (added to
     routes/auth.js's login query/response) and redirects 'primary' ->
     masterDashborad.html, 'in_training' -> Totdashboard.html.
   ========================================================================= */

// requireMasterTrainer now lives in middleware/auth.js (shared with
// chatRooms.js) -- was previously defined locally here.
router.use(requireAuth, requireMasterTrainer);

/** Every route below is already scoped to req.masterTrainer.groupId. If she has
 *  no group yet (Admin hasn't assigned one), we return empty results everywhere
 *  instead of erroring, same spirit as the existing /supervisor/group "No Group
 *  assigned" fallback. */
function noGroupResponse(res, shape) {
    return res.json(shape);
}

/** Confirms totId is an in_training supervisor inside the calling MT's group.
 *  Returns the row or writes 403/404 and returns null — same pattern as
 *  loadAssignedStudent() in routes/supervisor.js. */
// Attaches the same Training Start Date-derived fields toProfileResponse()
// computes elsewhere (see trainingTimeline.js) onto a raw query row that
// wasn't funneled through that shared serializer -- this router returns
// plain snake_case rows, not the camelCase profile shape, so the fields are
// added directly rather than duplicating the calculation a second way.
function withTrainingInfo(row) {
    const progress = calculateTrainingProgress(row.training_start_date, row.training_today);
    row.trainingStartDate = row.training_start_date || null;
    row.trainingDurationYears = row.training_start_date ? TRAINING_DURATION_YEARS : null;
    row.trainingEndDate = progress.endDate;
    row.trainingStatus = progress.status;
    row.trainingYear = progress.trainingYear;
    return row;
}

async function loadGroupTot(db, groupId, totId, res) {
    const { rows } = await db.query(
        `SELECT uc.id, uc.member_code, uc.status, uc.created_at,
            sup.full_name, sup.email, sup.phone, sup.photo, sup.bio, sup.specialization,
            sup.group_id, sup.supervisor_type, sup.training_start_date, CURDATE() AS training_today
     FROM user_credentials uc
     JOIN supervisors sup ON sup.id = uc.id
     WHERE uc.id = ? AND sup.supervisor_type = 'in_training'`, [totId]
    );
    if (!rows.length) {
        res.status(404).json({ error: "Trainer not found" });
        return null;
    }
    if (!groupId || rows[0].group_id !== groupId) {
        res.status(403).json({ error: "This trainer is not in your group" });
        return null;
    }
    return withTrainingInfo(rows[0]);
}

// ---- Direct Messages with a specific ToT -----------------------------
// The frontend (masterDashborad.html's Chat section, mirroring
// Totdashboard.html's own Direct Messages design) has always called these
// exact routes -- they were simply never implemented, so every call 404'd
// and this Master Trainer's 1:1 chat with her ToTs never actually worked.
// Reuses the same chat_rooms/chat_room_members/chat_room_messages "direct
// room" infrastructure supervisor.js's own GET/POST /master-trainer/messages
// already uses for the reverse direction (a ToT messaging her one Master
// Trainer) -- chats/messages' typed student_id/supervisor_id columns can't
// represent a supervisor-to-supervisor pair, so this is not a second
// messaging system, just the existing one addressed the other way.

/** Find-or-create the Direct Chat room between this Master Trainer and one specific ToT in her Group. */
async function getOrCreateTotRoom(db, masterTrainerId, totId, groupId) {
    const { rows: existing } = await db.query(
        `SELECT cr.id FROM chat_rooms cr
       JOIN chat_room_members m1 ON m1.room_id = cr.id AND m1.user_id = ?
       JOIN chat_room_members m2 ON m2.room_id = cr.id AND m2.user_id = ?
      WHERE cr.is_direct = TRUE
      LIMIT 1`,
        [masterTrainerId, totId]
    );
    if (existing.length) return existing[0].id;

    const { rows: nameRows } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [totId]);
    const name = (nameRows[0] && nameRows[0].full_name) || "Direct message";
    const room = await db.query("INSERT INTO chat_rooms (name, created_by, group_id, is_direct) VALUES (?, ?, ?, TRUE)", [
        name,
        masterTrainerId,
        groupId,
    ]);
    const roomId = room.insertId;
    await db.query("INSERT INTO chat_room_members (room_id, user_id, added_by) VALUES (?, ?, ?)", [roomId, masterTrainerId, masterTrainerId]);
    await db.query("INSERT INTO chat_room_members (room_id, user_id, added_by) VALUES (?, ?, ?)", [roomId, totId, masterTrainerId]);
    return roomId;
}

// GET /api/master-trainer/tots/:totId/messages?peek=1 -- marks this
// conversation read (chat_room_members.last_read_at + the matching
// notifications) unless called with ?peek=1, exactly like supervisor.js's
// mirror of this same endpoint shape.
//
// Capped at the 200 most recent messages -- this route has no "load older"
// UI on either dashboard (unlike Group Chats' GET /chat-rooms/:id/messages,
// which is properly cursor-paginated), so a full page/cursor param would go
// nowhere; the cap alone is what stops a years-old, heavily-used MT<->ToT
// conversation from loading its entire history -- potentially thousands of
// rows -- into memory on every single open.
router.get(
    "/tots/:totId/messages",
    asyncRoute(async (req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const roomId = await getOrCreateTotRoom(db, masterTrainerId, totId, groupId);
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
                masterTrainerId,
            ]);
            await db.query(
                `UPDATE notifications SET is_read = TRUE
         WHERE recipient_id = ? AND notification_type = 'message' AND related_entity_id = ? AND is_read = FALSE`,
                [masterTrainerId, totId]
            );
        }

        res.json({ roomId, messages: rows.map((r) => toMessage(r, masterTrainerId)) });
    })
);

// POST /api/master-trainer/tots/:totId/messages  { content }
router.post(
    "/tots/:totId/messages",
    asyncRoute(async (req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { content } = req.body || {};
        if (!content || !String(content).trim()) {
            return res.status(400).json({ error: "Message content is required" });
        }

        const roomId = await getOrCreateTotRoom(db, masterTrainerId, totId, groupId);
        const insert = await db.query(
            "INSERT INTO chat_room_messages (room_id, sender_id, content) VALUES (?, ?, ?)",
            [roomId, masterTrainerId, content.trim()]
        );
        await db.query("UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = ? AND user_id = ?", [
            roomId,
            masterTrainerId,
        ]);

        const { rows } = await db.query("SELECT * FROM chat_room_messages WHERE id = ?", [insert.insertId]);
        const message = toMessage({ ...rows[0], sender_name: req.user.member_code }, masterTrainerId);

        try {
            const { rows: mine } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [masterTrainerId]);
            const myName = (mine[0] && mine[0].full_name) || req.user.member_code;
            await createNotification(db, {
                recipientId: totId,
                type: "message",
                title: `${myName} sent you a message`,
                body: content.trim().slice(0, 140),
                relatedEntityType: "message",
                relatedEntityId: masterTrainerId,
            });
            broadcastMessage(req.app.get("io"), roomId, { ...message, senderId: masterTrainerId }).catch(() => {});
        } catch (notifyErr) {
            console.error("[Mastertrainer] failed to notify ToT of new message:", notifyErr);
        }

        res.status(201).json(message);
    })
);

// GET /api/master-trainer/messages/unread-count -- total unread Direct
// Messages from any ToT, for the sidebar/tab red badge.
router.get(
    "/messages/unread-count",
    asyncRoute(async (req, res, db) => {
        const { rows } = await db.query(
            "SELECT COUNT(*) AS count FROM notifications WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE",
            [req.masterTrainer.id]
        );
        res.json({ count: Number(rows[0].count) });
    })
);

// GET /api/master-trainer/messages/unread-by-sender -- per-ToT unread
// counts, for the small red badge next to each conversation in the inbox
// list.
router.get(
    "/messages/unread-by-sender",
    asyncRoute(async (req, res, db) => {
        const { rows } = await db.query(
            `SELECT related_entity_id AS sender_id, COUNT(*) AS count FROM notifications
       WHERE recipient_id = ? AND notification_type = 'message' AND is_read = FALSE
       GROUP BY related_entity_id`,
            [req.masterTrainer.id]
        );
        const counts = {};
        rows.forEach((r) => {
            counts[r.sender_id] = Number(r.count);
        });
        res.json({ counts });
    })
);

// GET /api/master-trainer/messages/previews -- last-message preview for
// every ToT Direct Message thread this Master Trainer has, in one query.
// Mirrors supervisor.js's identical fix -- loadChatInbox() used to call
// GET /tots/:id/messages?peek=1 once per ToT, each of which fetches up to
// 200 full chat_room_messages rows just to read the last one.
router.get(
    "/messages/previews",
    asyncRoute(async (req, res, db) => {
        const { rows } = await db.query(
            `SELECT other.user_id AS tot_id, lm.content, lm.created_at
       FROM chat_room_members me
       JOIN chat_rooms r ON r.id = me.room_id AND r.is_direct = TRUE
       JOIN chat_room_members other ON other.room_id = r.id AND other.user_id != me.user_id
       LEFT JOIN chat_room_messages lm ON lm.id = (
         SELECT id FROM chat_room_messages WHERE room_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
       )
       WHERE me.user_id = ?`,
            [req.masterTrainer.id]
        );
        const previews = {};
        rows.forEach((r) => {
            previews[r.tot_id] = r.created_at ? { content: r.content, createdAt: r.created_at } : null;
        });
        res.json({ previews });
    })
);

/** Confirms studentId belongs (via students.group_id) to the calling MT's group. */
async function loadGroupStudent(db, groupId, studentId, res) {
    const { rows } = await db.query(
        `SELECT uc.id, uc.member_code, uc.status, uc.created_at,
            st.full_name, st.email, st.phone, st.photo, st.gender, st.current_year,
            st.highest_degree, st.institution, st.certifications, st.cv_file,
            st.group_id, c.name AS cohort_name, st.training_start_date, CURDATE() AS training_today
     FROM user_credentials uc
     JOIN students st ON st.id = uc.id
     LEFT JOIN cohorts c ON c.id = st.cohort_id
     WHERE uc.id = ?`, [studentId]
    );
    if (!rows.length) {
        res.status(404).json({ error: "Trainee not found" });
        return null;
    }
    if (!groupId || rows[0].group_id !== groupId) {
        res.status(403).json({ error: "This trainee is not in your group" });
        return null;
    }
    return withTrainingInfo(rows[0]);
}

// ---- /me — Master Trainer's own profile + group summary -----------------

// GET /api/master-trainer/me
router.get(
    "/me",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;

        const { rows: selfRows } = await db.query(
            `SELECT uc.id, ${memberCodeSql("uc")} AS member_code, uc.status, uc.must_change_password,
              sup.full_name, ${supervisorEmailSql("sup")} AS email, sup.phone, sup.photo, sup.bio, sup.specialization,
              sup.group_id, g.name AS group_name
       FROM user_credentials uc
       JOIN supervisors sup ON sup.id = uc.id
       LEFT JOIN trainer_groups g ON g.id = sup.group_id
       WHERE uc.id = ?`, [req.user.id]
        );
        const self = selfRows[0];
        // Same gate as /api/profile/me (the generic endpoint ToT/Trainee
        // dashboards call) -- this file has its own separate /me instead of
        // reusing that one, so the check has to be repeated here rather
        // than inherited automatically.
        self.needsTrainingMaterialsNotice = noticeRequiredForRole(req.user.role) ? !(await hasAcceptedCurrentVersion(db, req.user.id)) : false;

        if (!groupId) {
            return res.json({ profile: self, groupLabel: "No Group assigned", totCount: 0, traineeCount: 0 });
        }

        const { rows: countRows } = await db.query(
            `SELECT
        (SELECT COUNT(*) FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training') AS tot_count,
        (SELECT COUNT(*) FROM students WHERE group_id = ?) AS trainee_count`, [groupId, groupId]
        );

        res.json({
            profile: self,
            groupLabel: self.group_name || "My Group",
            totCount: countRows[0].tot_count,
            traineeCount: countRows[0].trainee_count,
        });
    })
);

// GET /api/master-trainer/dashboard-summary — the Dashboard section's full KPI row.
// Every count is a real query against real tables, scoped by group_id via the
// supervisors join (the only group-scoping path -- sessions/attendance/
// assignments/learning_materials have no group_id column of their own).
// Rates are null (never 0) when there's no denominator, matching
// computeProgressSummary's existing convention, so an empty group shows
// "no data yet" instead of a fabricated 0%.
router.get(
    "/dashboard-summary",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) {
            return noGroupResponse(res, {
                sessionsCompleted: 0, sessionsUpcoming: 0, sessionsCancelled: 0,
                assignmentsTotal: 0, assignmentsCompleted: 0, assignmentsOverdue: 0,
                materialsAddedThisWeek: 0, attendanceRatePct: null, completionRatePct: null,
                trainingProgress: { value: null, basis: null },
            });
        }

        // assignments_overdue excludes 'submitted' as well as 'completed' --
        // once a trainee has turned something in, it's no longer overdue
        // from their side (the ball is in the trainer's court to grade it).
        // This must match assignmentsQuery.js's definition exactly (the one
        // the Trainee's and Trainer's own assignment views already use), or
        // the same assignment shows as "Submitted" on one screen and
        // "Overdue" on this dashboard for no real reason.
        const { rows } = await db.query(
            `SELECT
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.status = 'completed') AS sessions_completed,
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.status = 'scheduled' AND s.session_date >= CURRENT_DATE) AS sessions_upcoming,
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.status = 'cancelled') AS sessions_cancelled,
        (SELECT COUNT(*) FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
           WHERE a.student_id IS NOT NULL AND sup.group_id = ?) AS assignments_total,
        (SELECT COUNT(*) FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
           WHERE a.student_id IS NOT NULL AND sup.group_id = ? AND a.status = 'completed') AS assignments_completed,
        (SELECT COUNT(*) FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
           WHERE a.student_id IS NOT NULL AND sup.group_id = ? AND a.due_date < CURRENT_DATE AND a.status NOT IN ('completed', 'submitted')) AS assignments_overdue,
        (SELECT COUNT(*) FROM learning_materials lm JOIN supervisors sup ON sup.id = lm.supervisor_id
           WHERE sup.group_id = ? AND lm.material_type != 'book' AND lm.created_at >= DATE_SUB(CURRENT_DATE, INTERVAL 7 DAY)) AS materials_week,
        (SELECT COUNT(*) FROM attendance att JOIN supervisors sup ON sup.id = att.supervisor_id
           WHERE sup.group_id = ? AND att.status IN ('present', 'partial')) AS attendance_present,
        (SELECT COUNT(*) FROM attendance att JOIN supervisors sup ON sup.id = att.supervisor_id
           WHERE sup.group_id = ?) AS attendance_total,
        (SELECT COUNT(*) FROM students WHERE group_id = ?) AS trainee_count,
        (SELECT COUNT(*) FROM training_milestones WHERE is_active = TRUE) AS active_milestone_count,
        (SELECT COUNT(*) FROM trainee_milestone_progress tmp JOIN students st ON st.id = tmp.student_id
           WHERE st.group_id = ? AND tmp.status = 'completed') AS milestones_completed`,
            Array(12).fill(groupId)
        );
        const r = rows[0];

        const assignmentsTotal = Number(r.assignments_total);
        const assignmentsCompleted = Number(r.assignments_completed);
        const attendanceTotal = Number(r.attendance_total);
        const attendancePresent = Number(r.attendance_present);
        // Denominator = every active milestone x every trainee in the group
        // (each trainee is expected to eventually complete every active
        // milestone); numerator = how many of those trainee-milestone pairs
        // are actually marked completed. computeTrainingProgress() falls
        // back to the assignments basis on its own whenever this is 0.
        const milestonesTotal = Number(r.trainee_count) * Number(r.active_milestone_count);
        const milestonesCompleted = Number(r.milestones_completed);

        res.json({
            sessionsCompleted: Number(r.sessions_completed),
            sessionsUpcoming: Number(r.sessions_upcoming),
            sessionsCancelled: Number(r.sessions_cancelled),
            assignmentsTotal,
            assignmentsCompleted,
            assignmentsOverdue: Number(r.assignments_overdue),
            materialsAddedThisWeek: Number(r.materials_week),
            attendanceRatePct: attendanceTotal > 0 ? Math.round((attendancePresent / attendanceTotal) * 1000) / 10 : null,
            completionRatePct: assignmentsTotal > 0 ? Math.round((assignmentsCompleted / assignmentsTotal) * 1000) / 10 : null,
            trainingProgress: computeTrainingProgress({
                milestonesCompleted, milestonesTotal, assignmentsCompleted, assignmentsTotal,
            }),
        });
    })
);

// ---- My Group -------------------------------------------------------------

// GET /api/master-trainer/group
router.get(
    "/group",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { groupLabel: "No Group assigned", tots: [], traineeCount: 0 });

        const { rows: groupRows } = await db.query("SELECT name FROM trainer_groups WHERE id = ?", [groupId]);
        const { rows: tots } = await db.query(
            `SELECT uc.id, uc.member_code, uc.status, sup.full_name, sup.email, sup.phone, sup.photo
       FROM supervisors sup
       JOIN user_credentials uc ON uc.id = sup.id
       WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training'
       ORDER BY sup.full_name`, [groupId]
        );
        const { rows: countRows } = await db.query("SELECT COUNT(*) AS count FROM students WHERE group_id = ?", [groupId]);
        // The other Master Trainers leading this Group with her (as equals --
        // they share everything in it; utils/groupTeam.js).
        const { rows: coMasterTrainers } = await db.query(
            `SELECT uc.id, uc.member_code, uc.status, sup.full_name, sup.phone, sup.photo
       FROM supervisors sup
       JOIN user_credentials uc ON uc.id = sup.id
       WHERE sup.group_id = ? AND sup.supervisor_type = 'primary' AND sup.id <> ?
       ORDER BY sup.full_name`, [groupId, req.masterTrainer.id]
        );

        res.json({ groupLabel: groupRows[0]?.name || "My Group", tots, coMasterTrainers, traineeCount: countRows[0].count });
    })
);

// ---- Guest Trainers of this Master Trainer's own Group (migration 038) ----
// A Master Trainer can associate EXTERNAL trainers (no Reframe login) with
// her own Group, edit their details, and remove the association. Linking
// an existing Reframe trainer account from another Group is Admin-only
// (routes/admin.js) -- a Master Trainer has no access to other Groups'
// rosters, so she is never shown a cross-Group directory to pick from.
// None of this grants the guest any access: an association only makes them
// selectable as a session's "Hours Provided By".

function parsePositiveId(raw) {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
}

// GET /api/master-trainer/guest-trainers
router.get(
    "/guest-trainers",
    asyncRoute(async (req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { guestTrainers: [], sessionOnly: [] });
        const guestTrainers = await listGroupGuests(db, groupId);
        // Session-only external trainers recorded for this Group's sessions
        // but not (or no longer) associated -- listed so they can be
        // promoted to a Group Guest Trainer instead of re-typed.
        const { rows } = await db.query(
            `SELECT gt.id, gt.full_name, gt.email, gt.phone, gt.organization, gt.specialization
               FROM guest_trainers gt
              WHERE gt.owner_group_id = ?
                AND NOT EXISTS (SELECT 1 FROM group_guest_trainers ggt WHERE ggt.group_id = ? AND ggt.guest_trainer_id = gt.id)
              ORDER BY gt.full_name`,
            [groupId, groupId]
        );
        res.json({
            guestTrainers,
            sessionOnly: rows.map((r) => ({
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

// POST /api/master-trainer/guest-trainers
//   { fullName, email?, phone?, organization?, specialization? } -- new or
//   matching external trainer, or { guestTrainerId } -- promote one of this
//   Group's own session-only external trainers.
router.post(
    "/guest-trainers",
    asyncRoute(async (req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        if (!groupId) return res.status(400).json({ error: "You don't have a Group assigned yet" });
        const body = req.body || {};
        if (body.supervisorId != null) {
            return res.status(403).json({ error: "Only an administrator can add an existing Reframe trainer as a Guest Trainer" });
        }

        let guest;
        if (body.guestTrainerId != null) {
            const guestTrainerId = parsePositiveId(body.guestTrainerId);
            const { rows } = guestTrainerId
                ? await db.query("SELECT * FROM guest_trainers WHERE id = ? AND owner_group_id = ?", [guestTrainerId, groupId])
                : { rows: [] };
            if (!rows.length) return res.status(404).json({ error: "Guest Trainer not found" });
            guest = rows[0];
        } else {
            const found = await findOrCreateGroupGuest(db, { groupId, createdBy: masterTrainerId, input: body });
            if (found.error) return res.status(400).json({ error: found.error });
            guest = found.guest;
        }

        const added = await addGroupAssociation(db, { groupId, guestTrainerId: guest.id, addedBy: masterTrainerId });
        if (added.error) return res.status(added.status).json({ error: added.error });
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'guest_trainer_associated', 'group_guest_trainers', ?, ?)",
            [masterTrainerId, added.association.id, JSON.stringify({ groupId, guestTrainerId: guest.id })]
        );
        res.status(201).json({ associationId: added.association.id, guestTrainerId: guest.id, fullName: guest.full_name });
    })
);

// PATCH /api/master-trainer/guest-trainers/:guestTrainerId -- edit an
// external trainer's details. Only records entered for this Group.
router.patch(
    "/guest-trainers/:guestTrainerId",
    asyncRoute(async (req, res, db) => {
        const { groupId } = req.masterTrainer;
        const guestTrainerId = parsePositiveId(req.params.guestTrainerId);
        const { rows } = guestTrainerId && groupId
            ? await db.query("SELECT id FROM guest_trainers WHERE id = ? AND owner_group_id = ?", [guestTrainerId, groupId])
            : { rows: [] };
        if (!rows.length) return res.status(404).json({ error: "Guest Trainer not found" });
        const result = await updateGuestDetails(db, guestTrainerId, req.body);
        if (result.error) return res.status(result.status || 400).json({ error: result.error });
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'guest_trainer_updated', 'guest_trainers', ?)",
            [req.masterTrainer.id, guestTrainerId]
        );
        res.json({ updated: true });
    })
);

// PATCH /api/master-trainer/external-trainers/:externalTrainerId -- edit an
// External Trainer's details (migration 039). Only records entered for this
// Group. There is deliberately no DELETE: Sessions reference External
// Trainers ON DELETE RESTRICT so their delivery history can't be erased.
router.patch(
    "/external-trainers/:externalTrainerId",
    asyncRoute(async (req, res, db) => {
        const { groupId } = req.masterTrainer;
        const externalTrainerId = parsePositiveId(req.params.externalTrainerId);
        const { rows } = externalTrainerId && groupId
            ? await db.query("SELECT id FROM external_trainers WHERE id = ? AND owner_group_id = ?", [externalTrainerId, groupId])
            : { rows: [] };
        if (!rows.length) return res.status(404).json({ error: "External Trainer not found" });
        const result = await updateExternalDetails(db, externalTrainerId, req.body);
        if (result.error) return res.status(result.status || 400).json({ error: result.error });
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'external_trainer_updated', 'external_trainers', ?)",
            [req.masterTrainer.id, externalTrainerId]
        );
        res.json({ updated: true });
    })
);

// DELETE /api/master-trainer/guest-trainers/associations/:associationId --
// removes the Group association only. The person's record and every
// session they delivered (and its hours attribution) are untouched.
router.delete(
    "/guest-trainers/associations/:associationId",
    asyncRoute(async (req, res, db) => {
        const { groupId } = req.masterTrainer;
        const associationId = parsePositiveId(req.params.associationId);
        const { rows } = associationId && groupId
            ? await db.query("SELECT id, guest_trainer_id, supervisor_id FROM group_guest_trainers WHERE id = ? AND group_id = ?", [associationId, groupId])
            : { rows: [] };
        if (!rows.length) return res.status(404).json({ error: "Guest Trainer not found in your Group" });
        await db.query("DELETE FROM group_guest_trainers WHERE id = ?", [associationId]);
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'guest_trainer_removed', 'group_guest_trainers', ?, ?)",
            [req.masterTrainer.id, associationId, JSON.stringify({ groupId, guestTrainerId: rows[0].guest_trainer_id, supervisorId: rows[0].supervisor_id })]
        );
        res.json({ success: true });
    })
);

// ---- My ToTs ---------------------------------------------------------------

// GET /api/master-trainer/tots — list with aggregated stats (single query, DB-side)
router.get(
    "/tots",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { tots: [] });

        const { rows } = await db.query(
            `SELECT uc.id, uc.member_code, uc.status, uc.created_at,
              sup.full_name, sup.email, sup.phone, sup.photo, sup.bio, sup.specialization,
              (SELECT COUNT(*) FROM supervisor_students ss WHERE ss.supervisor_id = sup.id) AS trainee_count,
              (SELECT COUNT(*) FROM sessions s WHERE s.supervisor_id = sup.id) AS session_count,
              (SELECT COUNT(*) FROM meetings m WHERE m.supervisor_id = sup.id) AS meeting_count,
              (SELECT COUNT(*) FROM documents d
                 JOIN supervisor_students ss2 ON ss2.student_id = d.student_id
                 WHERE ss2.supervisor_id = sup.id) AS document_count,
              -- "Hours delivered": legacy typed rows (frozen) + attendance-derived
              -- session hours (the source of truth going forward) + adjustments
              -- this ToT personally authored for their own trainees -- same
              -- three-part formula as computeProgressSummary, aggregated across
              -- this ToT's whole caseload instead of one trainee. The derived
              -- part counts a Group Session occasion's own duration exactly
              -- once (not once per attendee) -- see computeHoursByType's
              -- fuller design note in utils/serializers.js for why.
              --
              -- The attendance-derived half used to be one SELECT SUM(hours)
              -- FROM (... UNION ALL ...) derived -- a UNION ALL materialized
              -- as a derived table, both branches correlated to the outer
              -- sup.id. That's exactly the shape this codebase has already
              -- hit MariaDB's optimizer losing an outer correlation on
              -- through (see memberListSql's own comment on the same class of
              -- bug) -- confirmed live on production: "Unknown column
              -- 'sup.id' in 'WHERE'", not reproducible against this
              -- environment's own MariaDB build, so only ever caught once it
              -- was already live. Rewritten as two independent correlated
              -- scalar subqueries added together -- no derived table, so
              -- there is nothing for the optimizer to materialize and lose
              -- the correlation of.
              -- COALESCE(s.provided_by_supervisor_id, s.supervisor_id) = sup.id
              -- (migration 035), not s.supervisor_id = sup.id alone -- "Hours
              -- Delivered" must reflect who the hours were attributed to, not
              -- merely who created the session row (a Master Trainer can log
              -- a session on a ToT's behalf, or vice versa).
              ((SELECT COALESCE(SUM(th.hours), 0) FROM training_hours th WHERE th.supervisor_id = sup.id) +
               (SELECT COALESCE(SUM(tha.hours), 0) FROM trainee_hour_adjustments tha
                  WHERE tha.hour_type = 'training' AND tha.added_by = sup.id)) AS training_hours,
              ((SELECT COALESCE(SUM(sh.hours), 0) FROM supervision_hours sh WHERE sh.supervisor_id = sup.id) +
               (SELECT COALESCE(SUM(tha.hours), 0) FROM trainee_hour_adjustments tha
                  WHERE tha.hour_type = 'supervision' AND tha.added_by = sup.id)) AS supervision_hours,
              (SELECT COALESCE((
                 SELECT SUM(CASE WHEN ta.status = 'partial' THEN ta.minutes_completed ELSE ts.duration_minutes END) / 60
                 FROM tot_training_sessions ts
                 JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial')
                 WHERE ts.tot_id = sup.id AND ts.status != 'cancelled'
               ), 0) + COALESCE((SELECT SUM(hours) FROM tot_hour_adjustments WHERE tot_id = sup.id), 0)) AS training_received_hours,
              (SELECT COUNT(*) FROM tot_training_sessions ts
                 JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial')
                 WHERE ts.tot_id = sup.id AND ts.status != 'cancelled') AS sessions_attended,
              (SELECT MAX(al.created_at) FROM audit_logs al WHERE al.actor_id = sup.id) AS last_activity_at,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id IS NOT NULL AND a.supervisor_id = sup.id) AS assignments_total,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id IS NOT NULL AND a.supervisor_id = sup.id AND a.status = 'completed') AS assignments_completed,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN a2.status = 'completed' THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM assignments a2 WHERE a2.student_id IS NOT NULL AND a2.supervisor_id = sup.id) AS completion_pct,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN att.status IN ('present', 'partial') THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM attendance att WHERE att.supervisor_id = sup.id) AS attendance_rate
       FROM supervisors sup
       JOIN user_credentials uc ON uc.id = sup.id
       WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training'
       ORDER BY sup.full_name`, [groupId]
        );

        // Additive, generic-over-however-many-active-hour-types breakdown,
        // computed in one query for the whole group (not one per ToT) --
        // training_hours/supervision_hours above stay exactly as they are,
        // this is purely extra detail for any future UI that wants it.
        const { rows: hourRows } = await db.query(
            `SELECT sup.id AS supervisor_id, ht.code, ht.label, ht.is_primary,
              COALESCE((SELECT SUM(hours) FROM training_hours WHERE supervisor_id = sup.id), 0) AS legacy_hours,
              -- Session-derived hours are added in JS from the shared credit
              -- rows (utils/contributions.js), see derivedByTot below.
              0 AS derived_hours,
              COALESCE((SELECT SUM(hours) FROM trainee_hour_adjustments WHERE added_by = sup.id AND hour_type = ht.code), 0) AS adjustment_hours
       FROM supervisors sup
       JOIN hour_types ht ON ht.is_active = 1
       WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training'`,
            [groupId]
        );
        // Session-derived delivered hours per ToT and hour type, from the
        // shared credit rows (utils/contributions.js): each trainer of a
        // multi-trainer day gets only their own minutes (migration 040);
        // legacy days/sessions credit their single provider, exactly as the
        // per-ToT subqueries this replaces did.
        const credits = creditRowsSql({ internalProviderGroup: true }, { internalProviderGroup: groupId });
        const { rows: creditTotals } = await db.query(
            `SELECT provider_id, code, SUM(hours) AS hours FROM (${credits.sql}) combined WHERE kind = 's' GROUP BY provider_id, code`,
            credits.params
        );
        const derivedByTot = new Map();
        for (const c of creditTotals) {
            const key = `${Number(c.provider_id)}:${c.code}`;
            derivedByTot.set(key, (derivedByTot.get(key) || 0) + Number(c.hours));
        }
        const derived = (supId, code) => derivedByTot.get(`${Number(supId)}:${code}`) || 0;
        rows.forEach((r) => {
            r.training_hours = Number(r.training_hours) + derived(r.id, "training");
            r.supervision_hours = Number(r.supervision_hours) + derived(r.id, "supervision");
        });

        const hoursByTotId = new Map();
        for (const r of hourRows) {
            if (!hoursByTotId.has(r.supervisor_id)) hoursByTotId.set(r.supervisor_id, []);
            hoursByTotId.get(r.supervisor_id).push({
                code: r.code,
                label: r.label,
                isPrimary: !!r.is_primary,
                hours: Number(r.legacy_hours) + derived(r.supervisor_id, r.code) + Number(r.adjustment_hours),
            });
        }
        rows.forEach((r) => {
            r.hoursByType = hoursByTotId.get(r.id) || [];
        });

        res.json({ tots: rows });
    })
);

// GET /api/master-trainer/tots/:totId — full profile the MT can drill into
router.get(
    "/tots/:totId",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { rows: students } = await db.query(
            `SELECT uc.id, uc.member_code, uc.status, st.full_name, st.current_year, c.name AS cohort_name
       FROM supervisor_students ss
       JOIN user_credentials uc ON uc.id = ss.student_id
       JOIN students st ON st.id = ss.student_id
       LEFT JOIN cohorts c ON c.id = st.cohort_id
       WHERE ss.supervisor_id = ?
       ORDER BY st.full_name`, [totId]
        );

        const { rows: statRows } = await db.query(
            // "Training activities"/"Supervision activities" used to be a
            // raw COUNT(*) of `sessions` rows -- a Group Session fans out
            // one row PER ATTENDEE (17 rows for one 17-trainee occasion)
            // and a multi-day Session fans out one row per day, so this
            // massively overcounted real activities. Same occasion/series
            // de-duplication this query's own training_hours/
            // supervision_hours below already use: a standalone session
            // counts once, a single-day occasion counts once regardless of
            // attendee count, a multi-day series counts once regardless of
            // day count.
            `SELECT
        (
          (SELECT COUNT(*) FROM sessions WHERE supervisor_id = ? AND session_type = 'training' AND occasion_id IS NULL) +
          (SELECT COUNT(*) FROM session_occasions so WHERE so.supervisor_id = ? AND so.session_type = 'training' AND so.series_id IS NULL) +
          (SELECT COUNT(DISTINCT ss.id) FROM session_series ss WHERE ss.supervisor_id = ? AND ss.session_type = 'training')
        ) AS training_sessions,
        (
          (SELECT COUNT(*) FROM sessions WHERE supervisor_id = ? AND session_type = 'supervision' AND occasion_id IS NULL) +
          (SELECT COUNT(*) FROM session_occasions so WHERE so.supervisor_id = ? AND so.session_type = 'supervision' AND so.series_id IS NULL) +
          (SELECT COUNT(DISTINCT ss.id) FROM session_series ss WHERE ss.supervisor_id = ? AND ss.session_type = 'supervision')
        ) AS supervision_sessions,
        ((SELECT COALESCE(SUM(hours), 0) FROM training_hours WHERE supervisor_id = ?) +
         (SELECT COALESCE(SUM(hours), 0) FROM trainee_hour_adjustments WHERE hour_type = 'training' AND added_by = ?)) AS training_hours,
        ((SELECT COALESCE(SUM(hours), 0) FROM supervision_hours WHERE supervisor_id = ?) +
         (SELECT COALESCE(SUM(hours), 0) FROM trainee_hour_adjustments WHERE hour_type = 'supervision' AND added_by = ?)) AS supervision_hours,
        (SELECT COUNT(*) FROM assignments WHERE student_id IS NOT NULL AND supervisor_id = ?) AS assignments_total,
        (SELECT COUNT(*) FROM assignments WHERE student_id IS NOT NULL AND supervisor_id = ? AND status = 'completed') AS assignments_completed,
        (SELECT COUNT(*) FROM evaluations WHERE supervisor_id = ?) AS evaluation_count,
        (SELECT COUNT(*) FROM meetings WHERE supervisor_id = ?) AS meeting_count,
        (SELECT COUNT(*) FROM learning_materials WHERE supervisor_id = ? AND material_type != 'book') AS material_count`,
            Array(15).fill(totId)
        );
        // Session-derived delivered hours, from the shared credit rows
        // (utils/contributions.js) -- a multi-trainer day credits this ToT
        // only with their own minutes (migration 040).
        {
            const credits = creditRowsSql({ internalProviderId: true }, { internalProviderId: totId });
            const { rows: creditTotals } = await db.query(
                `SELECT code, SUM(hours) AS hours FROM (${credits.sql}) combined GROUP BY code`,
                credits.params
            );
            const byCode = new Map(creditTotals.map((c) => [c.code, Number(c.hours)]));
            statRows[0].training_hours = Number(statRows[0].training_hours) + (byCode.get("training") || 0);
            statRows[0].supervision_hours = Number(statRows[0].supervision_hours) + (byCode.get("supervision") || 0);
        }

        // "Training received" -- hours this ToT received FROM the calling
        // Master Trainer, kept structurally separate from the "delivered"
        // stats above (disjoint tables, see tot_training_sessions).
        const { rows: receivedRows } = await db.query(
            `SELECT
        COALESCE((
          SELECT SUM(CASE WHEN ta.status = 'partial' THEN ta.minutes_completed ELSE ts.duration_minutes END) / 60
          FROM tot_training_sessions ts
          JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial')
          WHERE ts.tot_id = ? AND ts.status != 'cancelled'
        ), 0) AS session_hours,
        COALESCE((SELECT SUM(hours) FROM tot_hour_adjustments WHERE tot_id = ?), 0) AS adjustment_hours,
        (SELECT COUNT(CASE WHEN status IN ('present', 'partial') THEN 1 END) FROM tot_training_attendance WHERE tot_id = ?) AS sessions_attended,
        (SELECT COUNT(*) FROM tot_training_attendance WHERE tot_id = ?) AS sessions_total`,
            Array(4).fill(totId)
        );
        const r = receivedRows[0];
        const trainingReceived = {
            sessionHours: Number(r.session_hours),
            adjustmentHours: Number(r.adjustment_hours),
            totalHours: Number(r.session_hours) + Number(r.adjustment_hours),
            sessionsAttended: Number(r.sessions_attended),
            sessionsMissed: Number(r.sessions_total) - Number(r.sessions_attended),
            attendanceRate: Number(r.sessions_total) > 0 ? Math.round((Number(r.sessions_attended) / Number(r.sessions_total)) * 100) : null,
        };

        const recentRecords = await recentRecordsForSupervisor(db, totId, 20);
        const recentActivity = await recentActivityForActor(db, totId, 15);
        const documents = await recentDocumentsForSupervisor(db, totId, 20);
        const materials = await materialsForSupervisor(db, totId);
        const meetings = await meetingsForSupervisor(db, totId);
        // Additive, generic-over-however-many-active-hour-types breakdown --
        // training_hours/supervision_hours in `stats` above stay exactly as
        // they are, this is purely extra detail for any future UI.
        const hoursByType = await computeHoursByType(db, { supervisorId: totId });

        res.json({
            trainer: tot,
            students,
            stats: statRows[0],
            hoursByType,
            trainingReceived,
            recentRecords: recentRecords.map(toRecord),
            recentActivity,
            documents: documents.map(toDocument),
            materials: materials.map(toMaterial),
            meetings,
        });
    })
);

// GET /api/master-trainer/tots/:totId/students — trainees assigned to one ToT
router.get(
    "/tots/:totId/students",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { rows } = await db.query(
            `SELECT uc.id, uc.member_code, uc.status, st.full_name, st.current_year, c.name AS cohort_name
       FROM supervisor_students ss
       JOIN user_credentials uc ON uc.id = ss.student_id
       JOIN students st ON st.id = ss.student_id
       LEFT JOIN cohorts c ON c.id = st.cohort_id
       WHERE ss.supervisor_id = ?
       ORDER BY st.full_name`, [totId]
        );
        res.json({ students: rows });
    })
);

// GET /api/master-trainer/tots/:totId/cv — read-only CV view of one ToT
// (email/phone/photo/bio/specialization only -- `supervisors` has no
// highest_degree/institution/certifications columns, those exist only on
// `students`, so this never fabricates a degree field for a ToT).
router.get(
    "/tots/:totId/cv",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        res.json({
            id: tot.id,
            memberCode: tot.member_code,
            fullName: tot.full_name,
            email: tot.email,
            phone: tot.phone,
            photo: tot.photo,
            bio: tot.bio,
            specialization: tot.specialization,
            status: tot.status,
            // Same Training Information fields Admin's CV detail view shows
            // (loadGroupTot already computes these via withTrainingInfo for
            // every other MT-facing ToT view -- just not surfaced here yet).
            trainingStartDate: tot.trainingStartDate,
            trainingDurationYears: tot.trainingDurationYears,
            trainingEndDate: tot.trainingEndDate,
            trainingStatus: tot.trainingStatus,
            trainingYear: tot.trainingYear,
        });
    })
);

// ---- Training sessions the Master Trainer conducts FOR a ToT ------------
// The one deliberate write capability on this otherwise read-only router
// (see the file header): a ToT is a `supervisors` row, not a `students`
// row, so routes/supervisor.js's student-caseload-scoped record system
// structurally cannot represent "MT trained this ToT" -- requireMasterTrainer
// + loadGroupTot already give exactly the right scoping ("only MY ToTs")
// for this, so it lives here rather than bolting a parallel ToT-ownership
// check onto supervisor.js.
//
// Session + attendance are always created together (never freeform,
// mirroring the same redesign applied to the trainee-facing records in
// supervisor.js) so hours are always derivable, never a typed number.

/** A ToT session's trainers: the Master Trainer or Guest/External Trainers, never one of the Group's own ToTs (they're the audience). */
function totSessionTrainerCheck(db, groupId, masterTrainerId) {
    return async (c) => {
        if (c.supervisorId == null || Number(c.supervisorId) === Number(masterTrainerId)) return null;
        const { rows } = await db.query("SELECT 1 FROM supervisors WHERE id = ? AND group_id = ?", [c.supervisorId, groupId]);
        return rows.length ? "A ToT session is delivered by the Master Trainer or a Guest/External Trainer" : null;
    };
}

// POST /api/master-trainer/tots/:totId/sessions  { date, time, durationMinutes, title, notes, attendanceStatus }
router.post(
    "/tots/:totId/sessions",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { date, time, title, notes, attendanceStatus } = req.body || {};
        // Several trainers on this day (migration 040): duration = their sum.
        const prepared = await prepareSessionContributions(db, {
            groupId,
            body: req.body,
            extraCheck: totSessionTrainerCheck(db, groupId, masterTrainerId),
        });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        const durationMinutes = prepared.top ? dayMinutes(prepared.top) : req.body && req.body.durationMinutes;
        const lead = prepared.top ? leadProvider(prepared.top) : null;
        if (!date) return res.status(400).json({ error: "date is required" });
        if (!Number.isFinite(Number(durationMinutes)) || Number(durationMinutes) < 0) {
            return res.status(400).json({ error: "durationMinutes is required and must be a non-negative number" });
        }
        // A future-dated session is being scheduled ahead of time, when
        // attendance can't be known yet -- created as 'scheduled' with no
        // attendance row, completed later via PUT once it happens. A
        // session dated today or earlier already happened, so attendance
        // is required now (same rule as the trainee-facing session route).
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const isFuture = date > todayRows[0].today;
        if (!isFuture && !["present", "absent", "excused"].includes(attendanceStatus)) {
            return res.status(400).json({ error: "attendanceStatus is required for a session dated today or earlier" });
        }

        // Duplicate-submission guard, same as the trainee-facing session
        // route -- a double-click or client retry should not double a
        // ToT's certified training-received hours.
        const { rows: dupeSessionRows } = await db.query(
            `SELECT id FROM tot_training_sessions
       WHERE tot_id = ? AND master_trainer_id = ? AND session_date = ? AND duration_minutes = ?
         AND created_at >= NOW() - INTERVAL 10 SECOND`,
            [totId, masterTrainerId, date, Number(durationMinutes)]
        );
        if (dupeSessionRows.length) {
            return res.status(409).json({
                error: "This looks like a duplicate of a session just logged. Refresh and check the history before retrying.",
            });
        }

        const sessionInsert = await db.query(
            `INSERT INTO tot_training_sessions (tot_id, master_trainer_id, provided_by_supervisor_id, provided_by_guest_trainer_id, provided_by_external_trainer_id, title, session_date, session_time, duration_minutes, notes, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            [
                totId,
                masterTrainerId,
                lead ? lead.providedBySupervisorId : null,
                lead ? lead.providedByGuestTrainerId : null,
                lead ? lead.providedByExternalTrainerId : null,
                title || null,
                date,
                time || null,
                Number(durationMinutes),
                notes || null,
                isFuture ? "scheduled" : "completed",
            ]
        );
        const sessionId = sessionInsert.insertId;
        if (prepared.top) await writeContributions(db, "tot_session", sessionId, prepared.top);
        if (!isFuture) {
            await db.query(
                `INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?,?,?,?)`,
                [sessionId, totId, attendanceStatus, masterTrainerId]
            );
        }
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'tot_training_session_added', 'tot_training_sessions', ?, ?)",
            [masterTrainerId, sessionId, JSON.stringify({ totId, durationMinutes: Number(durationMinutes), attendanceStatus, date })]
        );

        res.status(201).json({ id: sessionId, totId, date, time: time || null, durationMinutes: Number(durationMinutes), title: title || null, notes: notes || null, attendanceStatus });
    })
);

// GET /api/master-trainer/tots/:totId/sessions — history feed
router.get(
    "/tots/:totId/sessions",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { rows } = await db.query(
            `SELECT ts.id, ts.session_date, ts.session_time, ts.duration_minutes, ts.title, ts.notes, ts.status,
              ta.status AS attendance_status, ts.created_at, ts.occasion_id
       FROM tot_training_sessions ts
       LEFT JOIN tot_training_attendance ta ON ta.session_id = ts.id
       WHERE ts.tot_id = ? ORDER BY ts.session_date DESC, ts.created_at DESC`,
            [totId]
        );
        // Each session's trainers (migration 040): its own, or its group ToT session's.
        res.json({ sessions: await attachContributions(db, rows, (r) => (r.occasion_id ? ["tot_occasion", r.occasion_id] : ["tot_session", r.id])) });
    })
);

// PUT /api/master-trainer/tots/:totId/sessions/:sessionId — correct a mistake
router.put(
    "/tots/:totId/sessions/:sessionId",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const sessionId = Number(req.params.sessionId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { rows: existingRows } = await db.query(
            "SELECT * FROM tot_training_sessions WHERE id = ? AND tot_id = ?", [sessionId, totId]
        );
        if (!existingRows.length) return res.status(404).json({ error: "Session not found" });
        const existing = existingRows[0];

        const { date, time, title, notes, attendanceStatus, status } = req.body || {};
        let { durationMinutes } = req.body || {};
        // Several trainers on this day (migration 040). Sending
        // contributions replaces them (duration = their sum); an older
        // request that only changes durationMinutes is refused for a day
        // with several trainers (it would silently re-split their hours),
        // and kept in sync for a day with exactly one.
        const prepared = await prepareSessionContributions(db, {
            groupId,
            body: req.body,
            existing: await existingContributionChoices(db, "tot_session", [sessionId]),
            extraCheck: totSessionTrainerCheck(db, groupId, masterTrainerId),
        });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        let contribs = prepared.top || null;
        if (!contribs) {
            const current = await existingContributionChoices(db, "tot_session", [sessionId]);
            if (current.length && durationMinutes != null) {
                const { rows: sumRows } = await db.query("SELECT MAX(minutes) AS m FROM session_contributions WHERE tot_session_id = ?", [sessionId]);
                if (Number(sumRows[0].m) !== Number(durationMinutes)) {
                    if (current.length > 1) return res.status(400).json({ error: "This session has several trainers -- change each trainer's hours in the trainers list instead" });
                    contribs = [{ ...current[0], minutes: Number(durationMinutes) }];
                }
            }
        }
        const lead = contribs && contribs.length ? leadProvider(contribs) : null;
        if (contribs && contribs.length) durationMinutes = dayMinutes(contribs);
        if (lead) {
            await db.query(
                "UPDATE tot_training_sessions SET provided_by_supervisor_id = ?, provided_by_guest_trainer_id = ?, provided_by_external_trainer_id = ? WHERE id = ?",
                [lead.providedBySupervisorId, lead.providedByGuestTrainerId, lead.providedByExternalTrainerId, sessionId]
            );
            await writeContributions(db, "tot_session", sessionId, contribs);
        }
        await db.query(
            `UPDATE tot_training_sessions SET
        session_date = COALESCE(?, session_date), session_time = COALESCE(?, session_time),
        duration_minutes = COALESCE(?, duration_minutes), title = COALESCE(?, title),
        notes = COALESCE(?, notes), status = COALESCE(?, status), updated_at = NOW()
       WHERE id = ?`,
            [date ?? null, time ?? null, durationMinutes ?? null, title ?? null, notes ?? null, status ?? null, sessionId]
        );
        if (attendanceStatus) {
            if (!["present", "absent", "excused"].includes(attendanceStatus)) {
                return res.status(400).json({ error: "attendanceStatus must be present, absent, or excused" });
            }
            // Completing a previously-scheduled session: it has no
            // attendance row yet (none is created at scheduling time), so
            // this upserts rather than assuming UPDATE will match a row.
            const { rows: attRows } = await db.query("SELECT id FROM tot_training_attendance WHERE session_id = ?", [sessionId]);
            if (attRows.length) {
                await db.query("UPDATE tot_training_attendance SET status = ? WHERE session_id = ?", [attendanceStatus, sessionId]);
            } else {
                await db.query(
                    "INSERT INTO tot_training_attendance (session_id, tot_id, status, recorded_by) VALUES (?, ?, ?, ?)",
                    [sessionId, totId, attendanceStatus, masterTrainerId]
                );
            }
            await db.query("UPDATE tot_training_sessions SET status = 'completed' WHERE id = ? AND status = 'scheduled'", [sessionId]);
        }
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'tot_training_session_updated', 'tot_training_sessions', ?, ?)",
            [masterTrainerId, sessionId, JSON.stringify(existing)]
        );
        res.json({ success: true });
    })
);

// DELETE /api/master-trainer/tots/:totId/sessions/:sessionId
router.delete(
    "/tots/:totId/sessions/:sessionId",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const sessionId = Number(req.params.sessionId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { rows: existingRows } = await db.query(
            "SELECT * FROM tot_training_sessions WHERE id = ? AND tot_id = ?", [sessionId, totId]
        );
        if (!existingRows.length) return res.status(404).json({ error: "Session not found" });

        // tot_training_attendance's FK is ON DELETE CASCADE (unlike the
        // legacy trainee-facing attendance table), so no separate delete
        // is needed here -- there is no historical unlinked-attendance
        // case to protect for this brand-new table.
        await db.query("DELETE FROM tot_training_sessions WHERE id = ?", [sessionId]);
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'tot_training_session_deleted', 'tot_training_sessions', ?, ?)",
            [masterTrainerId, sessionId, JSON.stringify(existingRows[0])]
        );
        res.json({ success: true });
    })
);

// ---- Manual hour adjustments for a ToT (audited, append-only) -----------

// POST /api/master-trainer/tots/:totId/hour-adjustments  { hours, reason, notes? }
router.post(
    "/tots/:totId/hour-adjustments",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { hours, reason, notes } = req.body || {};
        const numericHours = Number(hours);
        if (!Number.isFinite(numericHours) || numericHours === 0) {
            return res.status(400).json({ error: "hours must be a non-zero number (negative to correct a prior adjustment)" });
        }
        if (!reason || !String(reason).trim()) {
            return res.status(400).json({ error: "reason is required" });
        }

        const insert = await db.query(
            "INSERT INTO tot_hour_adjustments (tot_id, hours, reason, notes, added_by) VALUES (?,?,?,?,?)",
            [totId, numericHours, reason, notes || null, masterTrainerId]
        );
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'tot_hour_adjustment_added', 'tot_hour_adjustments', ?, ?)",
            [masterTrainerId, insert.insertId, JSON.stringify({ totId, hours: numericHours, reason })]
        );
        res.status(201).json({ id: insert.insertId });
    })
);

// GET /api/master-trainer/tots/:totId/hour-adjustments
router.get(
    "/tots/:totId/hour-adjustments",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const { rows } = await db.query(
            `SELECT tha.*, a.full_name AS added_by_name
       FROM tot_hour_adjustments tha
       LEFT JOIN supervisors a ON a.id = tha.added_by
       WHERE tha.tot_id = ? ORDER BY tha.created_at DESC`,
            [totId]
        );
        res.json({ adjustments: rows });
    })
);

// GET /api/master-trainer/tots/:totId/hours-breakdown — full drill-down
router.get(
    "/tots/:totId/hours-breakdown",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const tot = await loadGroupTot(db, groupId, totId, res);
        if (!tot) return;

        const rq = buildTotHoursBreakdownQuery(totId);
        const { rows } = await db.query(rq.sql, rq.params);
        res.json({ breakdown: rows });
    })
);

// ---- Trainees (group-wide) -------------------------------------------------

// GET /api/master-trainer/trainees
router.get(
    "/trainees",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { trainees: [] });

        const { rows } = await db.query(
            `SELECT uc.id, uc.member_code, uc.status, st.full_name, st.photo, st.current_year, st.lifecycle_status, c.name AS cohort_name,
              COALESCE(
                (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', sup.id, 'fullName', sup.full_name))
                 FROM supervisor_students ss
                 JOIN supervisors sup ON sup.id = ss.supervisor_id
                 WHERE ss.student_id = st.id),
                JSON_ARRAY()
              ) AS tots,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id = st.id) AS assignments_total,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id = st.id AND a.status = 'completed') AS assignments_completed,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN a2.status = 'completed' THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM assignments a2 WHERE a2.student_id = st.id) AS completion_pct,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN att.status IN ('present', 'partial') THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM attendance att WHERE att.student_id = st.id) AS attendance_rate,
              (SELECT MAX(al.created_at) FROM audit_logs al WHERE al.entity_id = st.id
                 AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})) AS last_activity_at,
              (SELECT COUNT(*) FROM trainee_milestone_progress tmp WHERE tmp.student_id = st.id AND tmp.status = 'completed') AS milestones_completed,
              (SELECT COUNT(*) FROM training_milestones WHERE is_active = TRUE) AS milestones_total
       FROM students st
       JOIN user_credentials uc ON uc.id = st.id
       LEFT JOIN cohorts c ON c.id = st.cohort_id
       WHERE st.group_id = ?
       ORDER BY st.full_name`, [groupId]
        );
        res.json({ trainees: rows });
    })
);

// GET /api/master-trainer/trainees/:studentId
router.get(
    "/trainees/:studentId",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const studentId = Number(req.params.studentId);
        const student = await loadGroupStudent(db, groupId, studentId, res);
        if (!student) return;

        const { rows: tots } = await db.query(
            `SELECT sup.id, sup.full_name, sup.email, sup.phone
       FROM supervisor_students ss
       JOIN supervisors sup ON sup.id = ss.supervisor_id
       WHERE ss.student_id = ?`, [studentId]
        );

        const { rows: recordRows } = await db.query(
            `SELECT id, 'training_session' AS record_type, student_id, supervisor_id, title, session_date AS date, session_time AS time, duration_minutes, notes AS content
         FROM sessions WHERE student_id = ? AND session_type = 'training'
       UNION ALL
       SELECT id, 'supervision_session', student_id, supervisor_id, title, session_date, session_time, duration_minutes, notes
         FROM sessions WHERE student_id = ? AND session_type = 'supervision'
       UNION ALL
       SELECT id, 'attendance', student_id, supervisor_id, NULL, attendance_date, NULL, NULL, notes
         FROM attendance WHERE student_id = ?
       UNION ALL
       SELECT id, 'assignment', student_id, supervisor_id, title, due_date, NULL, NULL, description
         FROM assignments WHERE student_id = ?
       UNION ALL
       SELECT id, 'evaluation', student_id, supervisor_id, title, evaluation_date, NULL, NULL, content
         FROM evaluations WHERE student_id = ?
       ORDER BY date DESC
       LIMIT 30`, Array(5).fill(studentId)
        );

        const { rows: documents } = await db.query(
            `SELECT d.*, COALESCE(a.full_name, sup.full_name) AS uploaded_by_name FROM documents d
       LEFT JOIN admin_users a ON a.id = d.uploaded_by
       LEFT JOIN supervisors sup ON sup.id = d.uploaded_by
       WHERE d.student_id = ? ORDER BY d.created_at DESC`, [studentId]
        );

        const { rows: milestones } = await db.query(
            `SELECT tm.id AS milestone_id, tm.code, tm.name_en, tm.name_ar, tm.sort_order,
              COALESCE(tmp.status, 'not_started') AS status, tmp.completed_at
         FROM training_milestones tm
         LEFT JOIN trainee_milestone_progress tmp ON tmp.milestone_id = tm.id AND tmp.student_id = ?
        WHERE tm.is_active = TRUE
        ORDER BY tm.sort_order ASC`, [studentId]
        );

        res.json({
            student,
            tots,
            records: await attachToSessionRows(db, recordRows.map(toRecord), (r) => (["training_session", "supervision_session", "hour_session"].includes(r.recordType) ? r.id : null)),
            documents: documents.map(toDocument),
            milestones,
        });
    })
);

// PATCH /api/master-trainer/trainees/:studentId/tots  { totIds: [1,2] }
// Sets exactly which TOT(s) in this Master Trainer's own Group are
// responsible for one trainee (replaces the previous set for that trainee).
// A trainee normally starts assigned to every TOT in the Group automatically
// (see admin.js's linkTraineeToSupervisors) -- this is the manual override,
// restricted to Admin/Master Trainer only (never a ToT, who has no route to
// change their own or another ToT's caseload -- see supervisor.js's removed
// POST/DELETE /students).
router.patch(
    "/trainees/:studentId/tots",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const studentId = Number(req.params.studentId);
        const student = await loadGroupStudent(db, groupId, studentId, res);
        if (!student) return;

        const totIds = Array.isArray(req.body && req.body.totIds) ? req.body.totIds.map(Number) : null;
        if (!totIds) return res.status(400).json({ error: "totIds must be an array" });

        const { rows: eligibleRows } = await db.query(
            "SELECT id FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training'",
            [groupId]
        );
        const eligibleIds = new Set(eligibleRows.map((r) => r.id));
        if (totIds.some((id) => !eligibleIds.has(id))) {
            return res.status(403).json({ error: "One or more selected TOTs are not in your Group" });
        }

        // Only the ToT links are replaced: the Group's Master Trainers keep
        // their own link to the trainee (it used to be deleted here too).
        await db.query(
          `DELETE ss FROM supervisor_students ss
             JOIN supervisors s ON s.id = ss.supervisor_id
            WHERE ss.student_id = ? AND s.supervisor_type = 'in_training'`,
          [studentId]
        );
        for (const totId of totIds) {
            await db.query(
                "INSERT INTO supervisor_students (supervisor_id, student_id, assigned_by) VALUES (?, ?, ?)",
                [totId, studentId, masterTrainerId]
            );
        }
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'trainee_tots_reassigned', 'supervisor_students', ?, ?)",
            [masterTrainerId, studentId, JSON.stringify({ totIds })]
        );
        res.json({ success: true, totIds });
    })
);

// PATCH /api/master-trainer/trainees/:studentId/status  { status: "on_hold" }
// Sets the trainee's administrative lifecycle status (students.lifecycle_status).
// Restricted to Admin/Master Trainer, same as the assignment route above.
router.patch(
    "/trainees/:studentId/status",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const studentId = Number(req.params.studentId);
        const student = await loadGroupStudent(db, groupId, studentId, res);
        if (!student) return;

        const { status } = req.body || {};
        const ALLOWED = ["active", "inactive", "on_hold", "withdrawn", "in_progress", "completed"];
        if (!ALLOWED.includes(status)) {
            return res.status(400).json({ error: `status must be one of: ${ALLOWED.join(", ")}` });
        }

        await db.query("UPDATE students SET lifecycle_status = ? WHERE id = ?", [status, studentId]);
        await db.query(
            "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'trainee_status_updated', 'students', ?, ?)",
            [masterTrainerId, studentId, JSON.stringify({ status })]
        );
        res.json({ success: true, status });
    })
);

// ---- Session Occasions (Add Session for the whole Group at once,
// Attendance recorded afterward as a separate step) -- see migration 024
// and utils/groupSessions.js for the full design note. No groupId/roster in
// the URL or body -- always this Master Trainer's own group
// (req.masterTrainer.groupId). Unlike the ToT equivalent (supervisor.js),
// this is NOT narrowed to a personal caseload -- a Master Trainer already
// has group-wide authority over every trainee in their own Group elsewhere
// (e.g. GET /assignments above), so every trainee with this group_id is
// eligible. multipart-or-JSON handling mirrors supervisor.js's POST
// /assignments (one shared optional attachment). ---------------------------

// POST /api/master-trainer/group-sessions
router.post("/group-sessions", (req, res) => {
    const contentType = req.headers["content-type"] || "";

    const handle = async (attachmentFilename, attachmentOriginalName) => {
        const { pool } = require("../db");
        const groupId = req.masterTrainer.groupId;
        if (!groupId) {
            return res.status(400).json({ error: "You don't have a Group assigned yet" });
        }

        const { sessionType, title, date, time, durationMinutes, notes } = req.body || {};
        let days;
        if (Array.isArray(req.body?.days)) days = req.body.days;
        else if (typeof req.body?.days === "string" && req.body.days) {
            try {
                days = JSON.parse(req.body.days);
            } catch {
                return res.status(400).json({ error: "days must be valid JSON" });
            }
        }

        const { rows: eligibleRows } = await pool.query("SELECT id FROM students WHERE group_id = ?", [groupId]);
        if (!eligibleRows.length) {
            return res.status(400).json({ error: "You don't have any trainees in your Group yet" });
        }
        const studentIds = eligibleRows.map((r) => r.id);

        // "Hours Provided By" (migration 035) -- validated against this same
        // Group's supervisor roster, never trusted as-is. Omitted -> the
        // creator (this Master Trainer), unchanged from before this field
        // existed. A multi-day Session can also name a different provider
        // per day (each `days[i].providedBySupervisorId`) -- every distinct
        // id referenced anywhere in this request is validated here -- an
        // internal trainer or one of this Group's Guest Trainers
        // (migration 038), see resolveProviders.
        // Several trainers per day (migration 040): every trainer and title is
        // validated against this Group before anything is written.
        const prepared = await prepareSessionContributions(pool, { groupId, body: req.body, days });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        days = prepared.days;
        const providers = await resolveProviders(pool, { groupId, body: req.body, days });
        if (providers.error) return res.status(400).json({ error: providers.error });
        const topProvider = providers.top || { supervisorId: req.masterTrainer.id, guestTrainerId: null };

        const result = days
            ? await createMultiDaySession(pool, {
                  supervisorId: req.masterTrainer.id,
                  sessionType,
                  title,
                  notes,
                  days: applyDayProviders(days, providers.days),
                  attachmentFilename,
                  attachmentOriginalName,
                  studentIds,
                  contributions: prepared.top,
                  providedBySupervisorId: topProvider.supervisorId,
                  providedByGuestTrainerId: topProvider.guestTrainerId,
                  providedByExternalTrainerId: topProvider.externalTrainerId,
              })
            : await createSessionOccasion(pool, {
                  supervisorId: req.masterTrainer.id,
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
                  providedBySupervisorId: topProvider.supervisorId,
                  providedByGuestTrainerId: topProvider.guestTrainerId,
                  providedByExternalTrainerId: topProvider.externalTrainerId,
              });
        if (result.error) return res.status(400).json({ error: result.error });

        const notifiable = days ? result.createdNonFuture : result.isFuture ? [] : result.created;
        if (notifiable.length) {
            const trainer = await getUserContactInfo(pool, req.masterTrainer.id);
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
                        data: { sessionTitle: title, sessionType: result.sessionTypeLabel, trainerName: (trainer && trainer.fullName) || "Your Master Trainer", date: date || (days && days[0] && days[0].date) },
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
                console.error("[Mastertrainer] failed to create session occasion:", err);
                if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
            }
        });
    } else {
        handle(null, null).catch((err) => {
            console.error("[Mastertrainer] failed to create session occasion:", err);
            if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
        });
    }
});

// GET /api/master-trainer/group-sessions -- this Master Trainer's own Group
// Sessions list, newest first.
router.get(
    "/group-sessions",
    asyncRoute(async (req, res, db) => {
        const { rows } = await db.query(
            `SELECT so.id, so.title, ht.label AS session_type_label, so.session_date, so.session_time, so.duration_minutes,
              COUNT(s.id) AS trainee_count,
              COUNT(a.id) AS recorded_count,
              COUNT(CASE WHEN a.status IN ('present', 'partial') THEN 1 END) AS present_count,
              COALESCE((SELECT full_name FROM guest_trainers WHERE id = so.provided_by_guest_trainer_id), (SELECT full_name FROM external_trainers WHERE id = so.provided_by_external_trainer_id), (SELECT full_name FROM supervisors WHERE id = IF(so.provided_by_guest_trainer_id IS NULL AND so.provided_by_external_trainer_id IS NULL, COALESCE(so.provided_by_supervisor_id, so.supervisor_id), NULL))) AS provided_by_name,
              so.provided_by_guest_trainer_id AS provided_by_guest_id, so.provided_by_external_trainer_id AS provided_by_external_id
       FROM session_occasions so
       JOIN hour_types ht ON ht.code = so.session_type
       LEFT JOIN sessions s ON s.occasion_id = so.id
       LEFT JOIN attendance a ON a.session_id = s.id
       WHERE so.supervisor_id IN (?) AND so.series_id IS NULL
       GROUP BY so.id
       ORDER BY so.session_date DESC, so.created_at DESC`,
            [req.masterTrainer.teamIds]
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
                presentCount: Number(r.present_count),
                providedByName: r.provided_by_name,
                providedByGuestTrainerId: r.provided_by_guest_id ?? null,
                providedByIsGuest: r.provided_by_guest_id != null,
                providedByExternalTrainerId: r.provided_by_external_id ?? null,
                providedByIsExternal: r.provided_by_external_id != null,
            })), (o) => ["occasion", o.id]),
        });
    })
);

// GET /api/master-trainer/group-sessions/:id -- one occasion + its roster.
router.get(
    "/group-sessions/:id",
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
            [occasionId, req.masterTrainer.teamIds]
        );
        if (!occRows.length) return res.status(404).json({ error: "Session occasion not found" });
        const o = occRows[0];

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
                contributions: (await loadContributions(db, "occasion", [o.id])).get(Number(o.id)) || [],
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

// PUT /api/master-trainer/group-sessions/:id/attendance  { entries: [{studentId, status, minutesCompleted?, excuseReasonCode?}] }
router.put(
    "/group-sessions/:id/attendance",
    asyncRoute(async (req, res, db) => {
        const occasionId = Number(req.params.id);
        const { entries } = req.body || {};

        const result = await recordSessionOccasionAttendance(db, {
            occasionId,
            supervisorId: req.masterTrainer.teamIds,
            recordedBy: req.masterTrainer.id,
            entries,
        });
        if (result.error) {
            const status = result.error === "Session occasion not found" ? 404 : 400;
            return res.status(status).json({ error: result.error });
        }

        res.json({ updated: result.updated });
    })
);

// PUT /api/master-trainer/group-sessions/:id -- edit one day's own info,
// sessionType included -- omitted, the occasion keeps its current type.
router.put(
    "/group-sessions/:id",
    asyncRoute(async (req, res, db) => {
        const { date, time, durationMinutes, title, notes, sessionType } = req.body || {};
        const occasionId = Number(req.params.id);

        const existingDayContributions = await existingContributionChoices(db, "occasion", [occasionId]);
        const prepared = await prepareSessionContributions(db, { groupId: req.masterTrainer.groupId, body: req.body, existing: existingDayContributions });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        const providers = await resolveProviders(db, {
            groupId: req.masterTrainer.groupId,
            body: req.body,
            existing: await existingProvidersForOccasion(db, occasionId, req.masterTrainer.teamIds),
        });
        if (providers.error) return res.status(400).json({ error: providers.error });

        const result = await updateSessionOccasion(db, {
            occasionId,
            supervisorId: req.masterTrainer.teamIds,
            date,
            time,
            durationMinutes,
            title,
            notes,
            sessionType,
            contributions: prepared.top,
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

// DELETE /api/master-trainer/group-sessions/:id
router.delete(
    "/group-sessions/:id",
    asyncRoute(async (req, res, db) => {
        const result = await deleteSessionOccasion(db, { occasionId: Number(req.params.id), supervisorId: req.masterTrainer.teamIds });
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

// ---- Multi-day Sessions (session_series) -- see supervisor.js's own copy
// of this block for the full design note; identical shape, scoped to this
// Master Trainer's own supervisor_id instead of a ToT's. -------------------

// GET /api/master-trainer/group-session-series
router.get(
    "/group-session-series",
    asyncRoute(async (req, res, db) => {
        // Correlated scalar subqueries on purpose, not the LEFT JOIN ...
        // GROUP BY this used to be -- joining session_occasions through to
        // sessions/attendance to aggregate in one query fans a single day's
        // row out to one-per-trainee before SUM(so.duration_minutes) ever
        // runs, inflating a Session's real total (e.g. 3 days x 5h = 15h)
        // by its trainee count (17 trainees -> 255h shown instead of 15h).
        // Each total here is now computed independently against
        // session_occasions alone, so no join fan-out can multiply it. See
        // supervisor.js's own copy of this route for the full note.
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
            [req.masterTrainer.teamIds]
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
                // traineeCount.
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

// GET /api/master-trainer/group-session-series/:id
router.get(
    "/group-session-series/:id",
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
            [seriesId, req.masterTrainer.teamIds]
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
                // The Session-wide DEFAULT provider (what a day with none of
                // its own falls back to) -- not "who delivered it".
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
                    attendanceRate: traineeCount > 0 ? Math.round((presentCount / traineeCount) * 10000) / 100 : null,
                    // This day's own provider (migration 035) -- a Session's
                    // days don't have to share one provider.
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

// PUT /api/master-trainer/group-session-series/:id
router.put(
    "/group-session-series/:id",
    asyncRoute(async (req, res, db) => {
        const { sessionType, title, notes, days } = req.body || {};
        const seriesId = Number(req.params.id);

        const { rows: seriesDayRows } = await db.query("SELECT id FROM session_occasions WHERE series_id = ?", [seriesId]);
        const existingSeriesContributions = await existingContributionChoices(db, "occasion", seriesDayRows.map((r) => r.id));
        const prepared = await prepareSessionContributions(db, { groupId: req.masterTrainer.groupId, body: req.body, days, existing: existingSeriesContributions });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        const providers = await resolveProviders(db, {
            groupId: req.masterTrainer.groupId,
            body: req.body,
            days: prepared.days,
            existing: await existingProvidersForSeries(db, seriesId, req.masterTrainer.teamIds),
        });
        if (providers.error) return res.status(400).json({ error: providers.error });

        const { rows } = await db.query(
            `SELECT DISTINCT s.student_id FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id WHERE so.series_id = ?`,
            [seriesId]
        );
        const result = await updateSessionSeries(db, {
            seriesId,
            supervisorId: req.masterTrainer.teamIds,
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

// DELETE /api/master-trainer/group-session-series/:id
router.delete(
    "/group-session-series/:id",
    asyncRoute(async (req, res, db) => {
        const result = await deleteSessionSeries(db, { seriesId: Number(req.params.id), supervisorId: req.masterTrainer.teamIds });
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

// ---- ToT-level Session Occasions (a training session the Master Trainer
// personally delivered to every ToT in her Group at once, optionally
// including her own attendance too, Attendance recorded afterward as a
// separate step) -- the TOT-level equivalent of the Group Sessions above.
// Writes to tot_training_sessions/tot_training_attendance via
// createTotSessionOccasion/recordTotSessionOccasionAttendance, the exact
// multi-attendee generalization of the existing single-ToT
// POST /tots/:totId/sessions route above. No attachment/session type here,
// matching the single-ToT form (Master Trainer -> ToT training was never
// typed by hour bucket). -----------------------------------------------

// POST /api/master-trainer/group-tot-sessions  { title, date, time, durationMinutes, notes, includeSelf }
router.post(
    "/group-tot-sessions",
    asyncRoute(async (req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        if (!groupId) return res.status(400).json({ error: "You don't have a Group assigned yet" });

        const { title, date, time, durationMinutes, notes, includeSelf } = req.body || {};

        const { rows: eligibleRows } = await db.query(
            "SELECT id FROM supervisors WHERE group_id = ? AND supervisor_type = 'in_training'",
            [groupId]
        );
        const totIds = eligibleRows.map((r) => r.id);
        if (includeSelf) totIds.push(masterTrainerId);
        if (!totIds.length) {
            return res.status(400).json({ error: "You don't have any TOTs in your Group yet" });
        }

        // Who delivered this ToT training (migration 038/039): this Master
        // Trainer (default, unchanged), one of the Group's Guest Trainers,
        // or an External Trainer. The Group's own ToTs are the audience here, never the
        // provider, so they're rejected even though resolveProviders would
        // accept them for a trainee-facing session.
        //
        // Several trainers on this day (migration 040) follow the same rule:
        // the Master Trainer, internal/external Guest Trainers or External
        // Trainers -- never one of the Group's own ToTs.
        const prepared = await prepareSessionContributions(db, {
            groupId,
            body: req.body,
            extraCheck: async (c) => {
                if (c.supervisorId == null || Number(c.supervisorId) === Number(masterTrainerId)) return null;
                const { rows: memberRows } = await db.query("SELECT 1 FROM supervisors WHERE id = ? AND group_id = ?", [c.supervisorId, groupId]);
                return memberRows.length ? "A ToT session is delivered by the Master Trainer or a Guest/External Trainer" : null;
            },
        });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        const providers = await resolveProviders(db, { groupId, body: req.body });
        if (providers.error) return res.status(400).json({ error: providers.error });
        const provider = providers.top || { supervisorId: masterTrainerId, guestTrainerId: null };
        if (provider.supervisorId != null && provider.supervisorId !== masterTrainerId) {
            const { rows: memberRows } = await db.query("SELECT 1 FROM supervisors WHERE id = ? AND group_id = ?", [provider.supervisorId, groupId]);
            if (memberRows.length) return res.status(400).json({ error: "A ToT session is delivered by the Master Trainer or a Guest Trainer" });
        }

        const result = await createTotSessionOccasion(db, {
            masterTrainerId,
            title,
            date,
            time,
            durationMinutes,
            notes,
            totIds,
            contributions: prepared.top,
            providedBySupervisorId: provider.supervisorId,
            providedByGuestTrainerId: provider.guestTrainerId,
            providedByExternalTrainerId: provider.externalTrainerId,
        });
        if (result.error) return res.status(400).json({ error: result.error });

        for (const { totId, sessionId } of result.created) {
            await db.query(
                "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'tot_training_session_added', 'tot_training_sessions', ?, ?)",
                [masterTrainerId, sessionId, JSON.stringify({ totId, durationMinutes: result.durationMinutes, date })]
            );
        }

        res.status(201).json({ occasionId: result.occasionId, created: result.created });
    })
);

// GET /api/master-trainer/group-tot-sessions -- this Master Trainer's own
// ToT-level Group Sessions list, newest first. attendeeCount mirrors
// traineeCount's role on the trainee-level list.
router.get(
    "/group-tot-sessions",
    asyncRoute(async (req, res, db) => {
        const { rows } = await db.query(
            `SELECT tso.id, tso.title, tso.session_date, tso.session_time, tso.duration_minutes,
              COUNT(ts.id) AS attendee_count,
              COUNT(ta.id) AS recorded_count,
              IF(tso.provided_by_guest_trainer_id IS NULL AND tso.provided_by_external_trainer_id IS NULL, COALESCE(tso.provided_by_supervisor_id, tso.master_trainer_id), NULL) AS provided_by_id,
              COALESCE(guest_provider.full_name, external_provider.full_name, provider.full_name, creator.full_name) AS provided_by_name, guest_provider.id AS provided_by_guest_id, external_provider.id AS provided_by_external_id
       FROM tot_session_occasions tso
       JOIN supervisors creator ON creator.id = tso.master_trainer_id
       LEFT JOIN supervisors provider ON provider.id = tso.provided_by_supervisor_id
       LEFT JOIN guest_trainers guest_provider ON guest_provider.id = tso.provided_by_guest_trainer_id
       LEFT JOIN external_trainers external_provider ON external_provider.id = tso.provided_by_external_trainer_id
       LEFT JOIN tot_training_sessions ts ON ts.occasion_id = tso.id
       LEFT JOIN tot_training_attendance ta ON ta.session_id = ts.id
       WHERE tso.master_trainer_id IN (?)
       GROUP BY tso.id
       ORDER BY tso.session_date DESC, tso.created_at DESC`,
            [req.masterTrainer.teamIds]
        );
        res.json({
            occasions: await attachContributions(db, rows.map((r) => ({
                id: r.id,
                title: r.title,
                date: r.session_date,
                time: r.session_time,
                durationMinutes: r.duration_minutes,
                attendeeCount: Number(r.attendee_count),
                recordedCount: Number(r.recorded_count),
                providedById: r.provided_by_id,
                providedByName: r.provided_by_name,
                providedByGuestTrainerId: r.provided_by_guest_id ?? null,
                providedByIsGuest: r.provided_by_guest_id != null,
                providedByExternalTrainerId: r.provided_by_external_id ?? null,
                providedByIsExternal: r.provided_by_external_id != null,
            })), (o) => ["tot_occasion", o.id]),
        });
    })
);

// GET /api/master-trainer/group-tot-sessions/:id -- one occasion + its roster.
router.get(
    "/group-tot-sessions/:id",
    asyncRoute(async (req, res, db) => {
        const occasionId = Number(req.params.id);
        const { rows: occRows } = await db.query(
            `SELECT tso.id, tso.title, tso.session_date, tso.session_time, tso.duration_minutes,
              tso.master_trainer_id AS created_by_id, creator.full_name AS created_by_name,
              IF(tso.provided_by_guest_trainer_id IS NULL AND tso.provided_by_external_trainer_id IS NULL, COALESCE(tso.provided_by_supervisor_id, tso.master_trainer_id), NULL) AS provided_by_id, COALESCE(guest_provider.full_name, external_provider.full_name, provider.full_name, creator.full_name) AS provided_by_name, guest_provider.id AS provided_by_guest_id, external_provider.id AS provided_by_external_id
       FROM tot_session_occasions tso
       JOIN supervisors creator ON creator.id = tso.master_trainer_id
       LEFT JOIN supervisors provider ON provider.id = tso.provided_by_supervisor_id
       LEFT JOIN guest_trainers guest_provider ON guest_provider.id = tso.provided_by_guest_trainer_id
       LEFT JOIN external_trainers external_provider ON external_provider.id = tso.provided_by_external_trainer_id
       WHERE tso.id = ? AND tso.master_trainer_id IN (?)`,
            [occasionId, req.masterTrainer.teamIds]
        );
        if (!occRows.length) return res.status(404).json({ error: "Session occasion not found" });
        const o = occRows[0];

        const { rows: rosterRows } = await db.query(
            `SELECT sup.id AS tot_id, sup.full_name, ta.status, ta.minutes_completed, ta.excuse_reason_code
       FROM tot_training_sessions ts
       JOIN supervisors sup ON sup.id = ts.tot_id
       LEFT JOIN tot_training_attendance ta ON ta.session_id = ts.id
       WHERE ts.occasion_id = ?
       ORDER BY sup.full_name`,
            [occasionId]
        );

        res.json({
            occasion: {
                id: o.id,
                title: o.title,
                date: o.session_date,
                time: o.session_time,
                durationMinutes: o.duration_minutes,
                contributions: (await loadContributions(db, "tot_occasion", [o.id])).get(Number(o.id)) || [],
                createdBy: { id: o.created_by_id, name: o.created_by_name },
                providedBy: { id: o.provided_by_id, name: o.provided_by_name, guestTrainerId: o.provided_by_guest_id ?? null, isGuest: o.provided_by_guest_id != null, externalTrainerId: o.provided_by_external_id ?? null, isExternal: o.provided_by_external_id != null },
            },
            roster: rosterRows.map((r) => ({
                totId: r.tot_id,
                fullName: r.full_name,
                status: r.status,
                minutesCompleted: r.minutes_completed,
                excuseReasonCode: r.excuse_reason_code,
            })),
        });
    })
);

// PUT /api/master-trainer/group-tot-sessions/:id/attendance  { entries: [{totId, status, minutesCompleted?, excuseReasonCode?}] }
router.put(
    "/group-tot-sessions/:id/attendance",
    asyncRoute(async (req, res, db) => {
        const occasionId = Number(req.params.id);
        const { entries } = req.body || {};

        const result = await recordTotSessionOccasionAttendance(db, {
            occasionId,
            masterTrainerId: req.masterTrainer.teamIds,
            recordedBy: req.masterTrainer.id,
            entries,
        });
        if (result.error) {
            const status = result.error === "Session occasion not found" ? 404 : 400;
            return res.status(status).json({ error: result.error });
        }

        res.json({ updated: result.updated });
    })
);

// ---- Group-wide monitoring lists -------------------------------------------

// GET /api/master-trainer/schedule — upcoming sessions across the whole group
router.get(
    "/schedule",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { today: [], upcoming: [] });

        const { rows } = await db.query(
            // CURDATE() selected alongside the rows (not compared against
            // Node's own new Date()) -- same fix as supervisor.js's
            // identical /schedule route: the WHERE clause and the
            // today/upcoming split below must agree on the exact same
            // "today", or a session lands on the wrong side of that
            // boundary whenever the app server's local clock/timezone
            // isn't in lockstep with MySQL's (new Date().toISOString() is
            // UTC-based, so this silently misbucketed every session for
            // however many hours separate local time from UTC, every day).
            `SELECT s.id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
              s.duration_minutes, st.full_name AS student_name, sup.full_name AS trainer_name,
              ${providerNameSql("s")} AS provided_by_name, s.provided_by_guest_trainer_id AS provided_by_guest_id, s.provided_by_external_trainer_id AS provided_by_external_id,
              CURDATE() AS today
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN supervisors sup ON sup.id = s.supervisor_id
       WHERE sup.group_id = ? AND s.session_date >= CURRENT_DATE
       ORDER BY s.session_date ASC, (s.session_time IS NULL), s.session_time ASC
       LIMIT 100`, [groupId]
        );

        const todayStr = rows.length ? String(rows[0].today) : (await db.query("SELECT CURDATE() AS today")).rows[0].today;
        const today = [],
            upcoming = [];
        for (const r of rows) {
            const item = {
                id: r.id,
                studentName: r.student_name,
                trainerName: r.trainer_name,
                // Who actually delivered it (migration 035/038) -- may differ from
                // trainerName (who logged it), including an external Guest Trainer.
                providedByName: r.provided_by_name,
                providedByIsGuest: r.provided_by_guest_id != null,
                providedByExternalTrainerId: r.provided_by_external_id ?? null,
                providedByIsExternal: r.provided_by_external_id != null,
                recordType: r.session_type === "training" ? "training_session" : "supervision_session",
                date: r.date,
                time: r.time,
                durationMinutes: r.duration_minutes,
                title: r.title,
            };
            (String(r.date) === todayStr ? today : upcoming).push(item);
        }
        // A day with several trainers (migration 040) names all of them.
        res.json({
            today: await attachToSessionRows(db, today, (x) => x.id),
            upcoming: await attachToSessionRows(db, upcoming.slice(0, 15), (x) => x.id),
        });
    })
);

// GET /api/master-trainer/sessions?status=&from=&to= — full sessions overview
// (completed/upcoming/cancelled), unlike /schedule which only ever shows
// today+upcoming. Same join shape as /schedule, with the CURRENT_DATE
// floor dropped and optional status/date-range filters added.
router.get(
    "/sessions",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { sessions: [] });

        const { status, from, to } = req.query;
        const clauses = ["sup.group_id = ?"];
        const params = [groupId];
        if (status && ["scheduled", "completed", "cancelled"].includes(status)) {
            clauses.push("s.status = ?");
            params.push(status);
        }
        if (from) {
            clauses.push("s.session_date >= ?");
            params.push(from);
        }
        if (to) {
            clauses.push("s.session_date <= ?");
            params.push(to);
        }

        const { rows } = await db.query(
            `SELECT s.id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
              s.duration_minutes, s.location, s.notes, s.status,
              st.full_name AS student_name, sup.id AS tot_id, sup.full_name AS trainer_name,
              ${providerNameSql("s")} AS provided_by_name, s.provided_by_guest_trainer_id AS provided_by_guest_id, s.provided_by_external_trainer_id AS provided_by_external_id
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN supervisors sup ON sup.id = s.supervisor_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY s.session_date DESC, (s.session_time IS NULL), s.session_time DESC
       LIMIT 300`,
            params
        );

        res.json({
            sessions: await attachToSessionRows(db, rows.map((r) => ({
                id: r.id,
                recordType: r.session_type === "training" ? "training_session" : "supervision_session",
                title: r.title,
                date: r.date,
                time: r.time,
                durationMinutes: r.duration_minutes,
                location: r.location,
                notes: r.notes,
                status: r.status,
                studentName: r.student_name,
                totId: r.tot_id,
                trainerName: r.trainer_name,
                // Who actually delivered it (migration 035/038) -- may differ from
                // trainerName (who logged it), including an external Guest Trainer.
                providedByName: r.provided_by_name,
                providedByIsGuest: r.provided_by_guest_id != null,
                providedByExternalTrainerId: r.provided_by_external_id ?? null,
                providedByIsExternal: r.provided_by_external_id != null,
            })), (x) => x.id),
        });
    })
);

// GET /api/master-trainer/assignments?status=&totId= — group-wide assignment
// overview. `status` is never trusted for "overdue" (nothing in the app
// ever sets that value) -- it's always computed live from due_date.
router.get(
    "/assignments",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { assignments: [], summary: { total: 0, completed: 0, pending: 0, overdue: 0, completionRatePct: null } });

        const { totId } = req.query;
        const clauses = ["sup.group_id = ?"];
        const params = [groupId];
        if (totId) {
            clauses.push("sup.id = ?");
            params.push(Number(totId));
        }

        // A hard ceiling, not real pagination -- this endpoint's own
        // summary block below is computed from this same result set, so
        // capping it low enough to actually matter for a real group would
        // silently under-count completed/overdue/total. 2000 is well
        // beyond any group's realistic assignment volume even after years
        // of use; it exists purely to stop a pathological case (a bug, or
        // a group active for a decade) from pulling in literally every
        // row ever created.
        const { rows } = await db.query(
            `SELECT a.id, a.title, a.due_date, a.status, a.max_score,
              st.full_name AS student_name, sup.id AS tot_id, sup.full_name AS trainer_name,
              CURDATE() AS today
       FROM assignments a
       JOIN students st ON st.id = a.student_id
       JOIN supervisors sup ON sup.id = a.supervisor_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY a.due_date ASC
       LIMIT 2000`,
            params
        );

        // CURDATE(), not Node's new Date().toISOString() (UTC-based, so this
        // "overdue" boundary silently drifted a day during the local/UTC gap
        // every day -- same bug class as /schedule above).
        const todayStr = rows.length ? String(rows[0].today) : (await db.query("SELECT CURDATE() AS today")).rows[0].today;
        let completed = 0,
            overdue = 0;
        const assignments = rows.map((r) => {
            const isCompleted = r.status === "completed";
            const isSubmitted = r.status === "submitted";
            // Once a trainee has turned something in, it's no longer overdue
            // from their side -- must match assignmentsQuery.js's definition
            // exactly (the one the Trainee's and Trainer's own assignment
            // views already use), or the same assignment shows as
            // "Submitted" on one screen and "Overdue" here for no reason.
            const isOverdue = !isCompleted && !isSubmitted && r.due_date && String(r.due_date).slice(0, 10) < todayStr;
            if (isCompleted) completed++;
            else if (isOverdue) overdue++;
            return {
                id: r.id,
                title: r.title,
                dueDate: r.due_date,
                maxScore: r.max_score,
                status: isCompleted ? "completed" : isSubmitted ? "submitted" : isOverdue ? "overdue" : "pending",
                studentName: r.student_name,
                totId: r.tot_id,
                trainerName: r.trainer_name,
            };
        });
        const filtered = req.query.status
            ? assignments.filter((a) => a.status === req.query.status)
            : assignments;

        res.json({
            assignments: filtered,
            summary: {
                total: assignments.length,
                completed,
                overdue,
                pending: assignments.length - completed - overdue,
                completionRatePct: assignments.length > 0 ? Math.round((completed / assignments.length) * 1000) / 10 : null,
            },
        });
    })
);

// Shared by GET /needs-attention and the Weekly Report's Recommendations
// section, so both read from exactly one rule implementation. Every rule is
// a real WHERE clause over real columns; no rule fires on missing data
// (e.g. a trainee with zero attendance rows is never flagged "low
// attendance" -- there's no evidence of a problem, only an absence of
// data, which is not the same thing and would be a fabricated alert).
async function computeNeedsAttentionItems(db, groupId) {
    const items = [];

    // Rule: overdue assignment (due_date < today, not completed, not
    // submitted) -- must match assignmentsQuery.js's definition exactly
    // (the one the Trainee's and Trainer's own assignment views already
    // use). A trainee who already turned something in isn't the one who
    // needs to act next, so this shouldn't flag them as behind.
    const { rows: overdueAssignments } = await db.query(
        `SELECT a.id, a.title, a.due_date, st.id AS student_id, st.full_name AS student_name
     FROM assignments a
     JOIN students st ON st.id = a.student_id
     JOIN supervisors sup ON sup.id = a.supervisor_id
     WHERE sup.group_id = ? AND a.due_date < CURRENT_DATE AND a.status NOT IN ('completed', 'submitted')
     ORDER BY a.due_date ASC`, [groupId]
    );
    overdueAssignments.forEach((a) => {
        items.push({
            ruleId: "overdue_assignment",
            severity: "high",
            entityType: "assignment",
            entityId: a.id,
            studentId: a.student_id,
            entityName: a.student_name,
            detail: `"${a.title}" was due ${String(a.due_date).slice(0, 10)}`,
            since: a.due_date,
        });
    });

    // Rule: trainee attendance rate below 70% over the last 30 days -- only
    // considers trainees who have at least one attendance row in that
    // window (HAVING total_count >= 1), so silence, not a false alert, is
    // what a brand-new trainee with no records yet gets.
    const { rows: lowAttendance } = await db.query(
        `SELECT st.id, st.full_name,
            SUM(CASE WHEN att.status IN ('present', 'partial') THEN 1 ELSE 0 END) AS present_count,
            COUNT(*) AS total_count
     FROM attendance att
     JOIN students st ON st.id = att.student_id
     WHERE st.group_id = ? AND att.attendance_date >= DATE_SUB(CURRENT_DATE, INTERVAL 30 DAY)
     GROUP BY st.id, st.full_name
     HAVING total_count >= 1 AND (present_count / total_count) < 0.70`, [groupId]
    );
    lowAttendance.forEach((s) => {
        const rate = Math.round((Number(s.present_count) / Number(s.total_count)) * 1000) / 10;
        items.push({
            ruleId: "low_attendance",
            severity: "medium",
            entityType: "trainee",
            entityId: s.id,
            studentId: s.id,
            entityName: s.full_name,
            detail: `Attendance is ${rate}% over the last 30 days (below the 70% threshold)`,
            since: null,
        });
    });

    // Rule: Trainer (ToT) with no session logged in the last 14 days
    // (including one who has never logged any session at all).
    const { rows: totActivity } = await db.query(
        `SELECT sup.id, sup.full_name, MAX(s.session_date) AS last_session
     FROM supervisors sup
     LEFT JOIN sessions s ON s.supervisor_id = sup.id
     WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training'
     GROUP BY sup.id, sup.full_name`, [groupId]
    );
    totActivity.forEach((t) => {
        const lastSession = t.last_session ? new Date(t.last_session) : null;
        const daysSince = lastSession ? Math.floor((Date.now() - lastSession.getTime()) / 86400000) : null;
        if (!lastSession || daysSince > 14) {
            items.push({
                ruleId: "tot_inactive",
                severity: "medium",
                entityType: "trainer",
                entityId: t.id,
                entityName: t.full_name,
                detail: lastSession ? `No session logged in the last ${daysSince} days` : "No sessions logged yet",
                since: t.last_session,
            });
        }
    });

    // Rule: a session's date has passed but it was never marked completed
    // or cancelled -- a missing session report.
    const { rows: missedSessions } = await db.query(
        `SELECT s.id, s.title, s.session_date, st.id AS student_id, st.full_name AS student_name, sup.full_name AS trainer_name
     FROM sessions s
     JOIN students st ON st.id = s.student_id
     JOIN supervisors sup ON sup.id = s.supervisor_id
     WHERE sup.group_id = ? AND s.status = 'scheduled' AND s.session_date < CURRENT_DATE
     ORDER BY s.session_date ASC`, [groupId]
    );
    missedSessions.forEach((s) => {
        items.push({
            ruleId: "unmarked_session",
            severity: "medium",
            entityType: "session",
            entityId: s.id,
            studentId: s.student_id,
            entityName: s.student_name,
            detail: `Session with ${s.trainer_name} on ${String(s.session_date).slice(0, 10)} was never marked completed or cancelled`,
            since: s.session_date,
        });
    });

    const severityRank = { high: 0, medium: 1, low: 2 };
    items.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
    return items;
}

// GET /api/master-trainer/needs-attention
router.get(
    "/needs-attention",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { items: [], counts: { high: 0, medium: 0, low: 0 } });

        const items = await computeNeedsAttentionItems(db, groupId);
        res.json({
            items,
            counts: {
                high: items.filter((i) => i.severity === "high").length,
                medium: items.filter((i) => i.severity === "medium").length,
                low: items.filter((i) => i.severity === "low").length,
            },
        });
    })
);

// GET /api/master-trainer/analytics?from=&to= — date-range aggregate stats +
// a per-ToT comparison, for the Analytics section's charts. Defaults to the
// last 7 days if no range given. Every number is a real query over the
// given date range -- no synthetic/interpolated data points.
router.get(
    "/analytics",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const emptyShape = {
            range: { from: null, to: null }, sessionsCompleted: 0, sessionsScheduled: 0, sessionsCancelled: 0,
            assignmentsTotal: 0, assignmentsCompleted: 0, attendanceRatePct: null, completionRatePct: null,
            dailySessionsCompleted: [], totComparison: [],
        };
        if (!groupId) return noGroupResponse(res, emptyShape);

        // CURDATE(), not Node's new Date().toISOString() -- that read UTC
        // time regardless of the server's local timezone, so the default
        // range's end silently lagged a calendar day behind the real local
        // "today" for however many hours separate local time from UTC,
        // every day (same bug class already fixed on /schedule above).
        // Shifted via shiftDate() (calendar-safe Date.UTC math on the
        // Y/M/D components), not raw `Date.now() - 6*86400000` -- that adds
        // a fixed number of milliseconds, which lands on the wrong calendar
        // date whenever a Daylight Saving transition falls inside the
        // window (confirmed directly: 20 days from 2026-10-16 computed as
        // 2026-11-04 via millisecond arithmetic vs the correct 2026-11-05).
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const todayStr = todayRows[0].today;
        const to = (req.query.to && String(req.query.to)) || todayStr;
        const defaultFrom = shiftDate(todayStr, -6);
        const from = (req.query.from && String(req.query.from)) || defaultFrom;

        const rangeParams = Array(7).fill([groupId, from, to]).flat();
        const { rows: summaryRows } = await db.query(
            `SELECT
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ? AND s.status = 'completed') AS sessions_completed,
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ? AND s.status = 'scheduled') AS sessions_scheduled,
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ? AND s.status = 'cancelled') AS sessions_cancelled,
        (SELECT COUNT(*) FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
           WHERE a.student_id IS NOT NULL AND sup.group_id = ? AND a.due_date BETWEEN ? AND ?) AS assignments_total,
        (SELECT COUNT(*) FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
           WHERE a.student_id IS NOT NULL AND sup.group_id = ? AND a.due_date BETWEEN ? AND ? AND a.status = 'completed') AS assignments_completed,
        (SELECT COUNT(*) FROM attendance att JOIN supervisors sup ON sup.id = att.supervisor_id
           WHERE sup.group_id = ? AND att.attendance_date BETWEEN ? AND ? AND att.status IN ('present', 'partial')) AS attendance_present,
        (SELECT COUNT(*) FROM attendance att JOIN supervisors sup ON sup.id = att.supervisor_id
           WHERE sup.group_id = ? AND att.attendance_date BETWEEN ? AND ?) AS attendance_total`,
            rangeParams
        );
        const r = summaryRows[0];
        const assignmentsTotal = Number(r.assignments_total);
        const assignmentsCompleted = Number(r.assignments_completed);
        const attendanceTotal = Number(r.attendance_total);
        const attendancePresent = Number(r.attendance_present);

        const { rows: dailyRows } = await db.query(
            `SELECT s.session_date AS date, COUNT(*) AS count
       FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
       WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ? AND s.status = 'completed'
       GROUP BY s.session_date
       ORDER BY s.session_date ASC`, [groupId, from, to]
        );

        const totParams = [...Array(5).fill([from, to]).flat(), groupId];
        const { rows: totRows } = await db.query(
            `SELECT sup.id, sup.full_name,
              (SELECT COUNT(*) FROM sessions s WHERE s.supervisor_id = sup.id AND s.session_date BETWEEN ? AND ? AND s.status = 'completed') AS sessions_completed,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id IS NOT NULL AND a.supervisor_id = sup.id AND a.due_date BETWEEN ? AND ?) AS assignments_total,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id IS NOT NULL AND a.supervisor_id = sup.id AND a.due_date BETWEEN ? AND ? AND a.status = 'completed') AS assignments_completed,
              (SELECT COUNT(CASE WHEN att.status IN ('present', 'partial') THEN 1 END) FROM attendance att WHERE att.supervisor_id = sup.id AND att.attendance_date BETWEEN ? AND ?) AS attendance_present,
              (SELECT COUNT(*) FROM attendance att WHERE att.supervisor_id = sup.id AND att.attendance_date BETWEEN ? AND ?) AS attendance_total
       FROM supervisors sup
       WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training'
       ORDER BY sup.full_name`, totParams
        );

        res.json({
            range: { from, to },
            sessionsCompleted: Number(r.sessions_completed),
            sessionsScheduled: Number(r.sessions_scheduled),
            sessionsCancelled: Number(r.sessions_cancelled),
            assignmentsTotal,
            assignmentsCompleted,
            attendanceRatePct: attendanceTotal > 0 ? Math.round((attendancePresent / attendanceTotal) * 1000) / 10 : null,
            completionRatePct: assignmentsTotal > 0 ? Math.round((assignmentsCompleted / assignmentsTotal) * 1000) / 10 : null,
            dailySessionsCompleted: dailyRows.map((d) => ({ date: d.date, count: Number(d.count) })),
            totComparison: totRows.map((t) => {
                const tTotal = Number(t.assignments_total);
                const tCompleted = Number(t.assignments_completed);
                const tAttTotal = Number(t.attendance_total);
                const tAttPresent = Number(t.attendance_present);
                return {
                    id: t.id,
                    fullName: t.full_name,
                    sessionsCompleted: Number(t.sessions_completed),
                    assignmentsTotal: tTotal,
                    assignmentsCompleted: tCompleted,
                    completionRatePct: tTotal > 0 ? Math.round((tCompleted / tTotal) * 1000) / 10 : null,
                    attendanceRatePct: tAttTotal > 0 ? Math.round((tAttPresent / tAttTotal) * 1000) / 10 : null,
                };
            }),
        });
    })
);

// ---- Weekly Training Reports ---------------------------------------------
// Computed on demand for any week, no snapshot table -- every fact (a
// session, an assignment, an audit row) is timestamped and re-queried live,
// so a report for a past week always reflects the current state of that
// week's data (e.g. if a ToT corrects a session's date afterward, the
// report reflects the correction, not a frozen wrong snapshot).
//
// Weeks here use the exact same Friday->Thursday, MySQL-clock convention as
// Activity (see weekPeriod.js) -- this used to be a separate Monday-Sunday
// ISO week computed from Node's own clock (isoWeekOf(new Date())), which
// could silently disagree with Activity's week boundary (a different week
// definition entirely, and a different clock if the app server and DB
// server's local time ever drift), making a session look like it belongs
// to one week in Reports and a different week in Activity even though
// nothing about the underlying data was wrong. The "week" identifier is
// now a weekStart date string (e.g. "2026-08-28"), exactly like Activity's
// own ?week= param -- not an ISO "YYYY-Www" string.

// GET /api/master-trainer/reports/weekly/history — last N weeks with a
// lightweight session-activity count each, to populate the report picker
// without fetching every week's full report.
router.get(
    "/reports/weekly/history",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { weeks: [] });

        const weeksBack = Math.min(Number(req.query.count) || 8, 26);
        const { weekStart: currentWeekStart } = await getCurrentWeekRange(db);
        const weeks = listRecentWeeks(currentWeekStart, weeksBack).map((w) => ({
            week: w.weekStart,
            start: w.weekStart,
            end: shiftDate(w.weekEnd, -1),
            label: w.label,
            isCurrent: w.weekStart === currentWeekStart,
        }));

        const earliestStart = weeks[weeks.length - 1].start;
        const { rows } = await db.query(
            `SELECT s.session_date AS date, COUNT(*) AS count
       FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
       WHERE sup.group_id = ? AND s.session_date >= ?
       GROUP BY s.session_date`, [groupId, earliestStart]
        );
        const countsByDate = {};
        rows.forEach((r) => { countsByDate[String(r.date).slice(0, 10)] = Number(r.count); });

        weeks.forEach((w) => {
            let total = 0;
            const d = new Date(w.start + "T00:00:00Z");
            for (let i = 0; i < 7; i++) {
                total += countsByDate[d.toISOString().slice(0, 10)] || 0;
                d.setUTCDate(d.getUTCDate() + 1);
            }
            w.sessionsCount = total;
        });

        res.json({ weeks });
    })
);

// GET /api/master-trainer/reports/weekly?week=2026-W34 — full report for one
// ISO week (defaults to the current week).
router.get(
    "/reports/weekly",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const emptyShape = {
            week: null, range: null, executiveSummary: null, sessions: [], totPerformance: [],
            traineeProgress: [], materials: [], milestonesAchieved: [], recommendations: [],
        };
        if (!groupId) return noGroupResponse(res, emptyShape);

        const { weekStart, weekEnd } = await resolveWeekRange(db, req.query.week);
        const week = weekStart;
        const start = weekStart;
        const end = shiftDate(weekEnd, -1); // BETWEEN below needs an inclusive last day, weekEnd is exclusive
        const startDT = `${start} 00:00:00`;
        const endDT = `${end} 23:59:59`;

        // ---- Executive summary --------------------------------------------
        const { rows: summaryRows } = await db.query(
            `SELECT
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ?) AS sessions_total,
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ? AND s.status = 'completed') AS sessions_completed,
        (SELECT COUNT(*) FROM sessions s JOIN supervisors sup ON sup.id = s.supervisor_id
           WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ? AND s.status = 'cancelled') AS sessions_cancelled,
        (SELECT COUNT(*) FROM students st JOIN user_credentials uc ON uc.id = st.id
           WHERE st.group_id = ? AND uc.status = 'active') AS active_trainees,
        (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                ELSE ROUND(100 * SUM(CASE WHEN att.status IN ('present', 'partial') THEN 1 ELSE 0 END) / COUNT(*), 1) END
           FROM attendance att JOIN supervisors sup ON sup.id = att.supervisor_id
           WHERE sup.group_id = ? AND att.attendance_date BETWEEN ? AND ?) AS attendance_rate,
        (SELECT COUNT(*) FROM assignments a JOIN supervisors sup ON sup.id = a.supervisor_id
           WHERE a.student_id IS NOT NULL AND sup.group_id = ? AND a.due_date BETWEEN ? AND ? AND a.status = 'completed') AS assignments_completed,
        (SELECT COUNT(*) FROM learning_materials lm JOIN supervisors sup ON sup.id = lm.supervisor_id
           WHERE sup.group_id = ? AND lm.material_type != 'book' AND lm.created_at BETWEEN ? AND ?) AS materials_added,
        (SELECT COUNT(*) FROM trainee_milestone_progress tmp JOIN students st ON st.id = tmp.student_id
           WHERE st.group_id = ? AND tmp.status = 'completed' AND tmp.completed_at BETWEEN ? AND ?) AS milestones_achieved`,
            [
                groupId, start, end,
                groupId, start, end,
                groupId, start, end,
                groupId,
                groupId, start, end,
                groupId, start, end,
                groupId, startDT, endDT,
                groupId, startDT, endDT,
            ]
        );
        const sm = summaryRows[0];

        // ---- Recommendations (current needs-attention state -- see the
        // route's own comment for why this isn't recomputed historically). --
        const attentionItems = await computeNeedsAttentionItems(db, groupId);

        // ---- Sessions this week --------------------------------------------
        const { rows: sessionRows } = await db.query(
            `SELECT s.id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
              s.duration_minutes, s.status, st.full_name AS student_name, sup.id AS tot_id, sup.full_name AS trainer_name,
              ${providerNameSql("s")} AS provided_by_name, s.provided_by_guest_trainer_id AS provided_by_guest_id, s.provided_by_external_trainer_id AS provided_by_external_id
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN supervisors sup ON sup.id = s.supervisor_id
       WHERE sup.group_id = ? AND s.session_date BETWEEN ? AND ?
       ORDER BY s.session_date ASC, (s.session_time IS NULL), s.session_time ASC`, [groupId, start, end]
        );
        const sessions = await attachToSessionRows(db, sessionRows.map((r) => ({
            id: r.id,
            recordType: r.session_type === "training" ? "training_session" : "supervision_session",
            title: r.title,
            date: r.date,
            time: r.time,
            durationMinutes: r.duration_minutes,
            status: r.status,
            studentName: r.student_name,
            totId: r.tot_id,
            trainerName: r.trainer_name,
            // Who actually delivered it (migration 035/038) -- may differ from
            // trainerName (who logged it), including an external Guest Trainer.
            providedByName: r.provided_by_name,
            providedByIsGuest: r.provided_by_guest_id != null,
            providedByExternalTrainerId: r.provided_by_external_id ?? null,
            providedByIsExternal: r.provided_by_external_id != null,
        })), (x) => x.id);

        // ---- Per-ToT performance this week -----------------------------
        const { rows: totRows } = await db.query(
            `SELECT sup.id, sup.full_name FROM supervisors sup WHERE sup.group_id = ? AND sup.supervisor_type = 'in_training' ORDER BY sup.full_name`,
            [groupId]
        );
        const totPerformance = totRows.map((t) => {
            const totSessions = sessions.filter((s) => s.totId === t.id);
            return {
                id: t.id,
                fullName: t.full_name,
                sessionsCompleted: totSessions.filter((s) => s.status === "completed").length,
                sessionsTotal: totSessions.length,
                outstandingItems: attentionItems.filter((i) => i.entityType === "trainer" && i.entityId === t.id).map((i) => i.detail),
            };
        });

        // ---- Materials added this week --------------------------------
        const { rows: materialRows } = await db.query(
            `SELECT lm.id, lm.title, lm.material_type, lm.created_at, sup.full_name AS trainer_name
       FROM learning_materials lm JOIN supervisors sup ON sup.id = lm.supervisor_id
       WHERE sup.group_id = ? AND lm.material_type != 'book' AND lm.created_at BETWEEN ? AND ?
       ORDER BY lm.created_at DESC`, [groupId, startDT, endDT]
        );

        // ---- Milestones achieved this week -----------------------------
        const { rows: milestoneRows } = await db.query(
            `SELECT tmp.completed_at, st.full_name AS student_name, tm.name_en AS milestone_name
       FROM trainee_milestone_progress tmp
       JOIN students st ON st.id = tmp.student_id
       JOIN training_milestones tm ON tm.id = tmp.milestone_id
       WHERE st.group_id = ? AND tmp.status = 'completed' AND tmp.completed_at BETWEEN ? AND ?
       ORDER BY tmp.completed_at DESC`, [groupId, startDT, endDT]
        );

        // ---- Trainee progress buckets -----------------------------------
        // On Track / Needs Attention / Behind Schedule / Completed Milestone,
        // derived from the same needs-attention rules + this week's milestone
        // completions + the group's existing completion/attendance figures
        // (reusing the same subqueries already proven in GET /trainees).
        const { rows: traineeRows } = await db.query(
            `SELECT st.id, st.full_name,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN a2.status = 'completed' THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM assignments a2 WHERE a2.student_id = st.id) AS completion_pct,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN att.status IN ('present', 'partial') THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM attendance att WHERE att.student_id = st.id) AS attendance_rate
       FROM students st WHERE st.group_id = ? ORDER BY st.full_name`, [groupId]
        );
        const milestoneNamesByStudent = {};
        milestoneRows.forEach((m) => {
            (milestoneNamesByStudent[m.student_name] = milestoneNamesByStudent[m.student_name] || []).push(m.milestone_name);
        });
        const traineeProgress = traineeRows.map((s) => {
            const issues = attentionItems.filter((i) => i.studentId === s.id);
            const achievedThisWeek = milestoneNamesByStudent[s.full_name];
            let bucket, reason;
            if (issues.length) {
                bucket = "needs_attention";
                reason = issues.map((i) => i.detail).join("; ");
            } else if (achievedThisWeek) {
                bucket = "completed_milestone";
                reason = `Completed: ${achievedThisWeek.join(", ")}`;
            } else if ((s.completion_pct !== null && s.completion_pct < 50) || (s.attendance_rate !== null && s.attendance_rate < 50)) {
                bucket = "behind_schedule";
                reason = "Completion or attendance is below 50%";
            } else {
                bucket = "on_track";
                reason = null;
            }
            return { id: s.id, fullName: s.full_name, bucket, reason };
        });

        res.json({
            week,
            range: { start, end },
            executiveSummary: {
                sessionsTotal: Number(sm.sessions_total),
                sessionsCompleted: Number(sm.sessions_completed),
                sessionsCancelled: Number(sm.sessions_cancelled),
                activeTrainees: Number(sm.active_trainees),
                attendanceRatePct: sm.attendance_rate !== null ? Number(sm.attendance_rate) : null,
                assignmentsCompleted: Number(sm.assignments_completed),
                materialsAdded: Number(sm.materials_added),
                milestonesAchieved: Number(sm.milestones_achieved),
                issuesRequiringAttention: attentionItems.length,
            },
            sessions,
            totPerformance,
            traineeProgress,
            materials: materialRows.map((m) => ({
                id: m.id, title: m.title, materialType: m.material_type, createdAt: m.created_at, trainerName: m.trainer_name,
            })),
            milestonesAchieved: milestoneRows.map((m) => ({
                studentName: m.student_name, milestoneName: m.milestone_name, completedAt: m.completed_at,
            })),
            recommendations: attentionItems.map((i) => ({ ruleId: i.ruleId, severity: i.severity, entityName: i.entityName, detail: i.detail })),
        });
    })
);

// GET /api/master-trainer/milestones — group-wide milestone completion
// overview: for every active milestone, how many of the group's trainees
// have completed it (and who). Read-only -- marking progress happens on
// routes/supervisor.js, by the Trainer (ToT) who actually runs the training.
router.get(
    "/milestones",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { milestones: [], traineeCount: 0 });

        const { rows: traineeCountRows } = await db.query("SELECT COUNT(*) AS count FROM students WHERE group_id = ?", [groupId]);
        const traineeCount = Number(traineeCountRows[0].count);

        const { rows: milestoneRows } = await db.query(
            "SELECT id, code, name_en, name_ar, sort_order FROM training_milestones WHERE is_active = TRUE ORDER BY sort_order ASC"
        );

        const milestones = [];
        for (const m of milestoneRows) {
            const { rows: completedRows } = await db.query(
                `SELECT st.id, st.full_name, tmp.completed_at
           FROM trainee_milestone_progress tmp
           JOIN students st ON st.id = tmp.student_id
          WHERE tmp.milestone_id = ? AND st.group_id = ? AND tmp.status = 'completed'
          ORDER BY tmp.completed_at DESC`, [m.id, groupId]
            );
            milestones.push({
                id: m.id,
                code: m.code,
                nameEn: m.name_en,
                nameAr: m.name_ar,
                completedCount: completedRows.length,
                traineeCount,
                completionPct: traineeCount > 0 ? Math.round((completedRows.length / traineeCount) * 1000) / 10 : null,
                completedBy: completedRows.map((r) => ({ id: r.id, fullName: r.full_name, completedAt: r.completed_at })),
            });
        }

        res.json({ milestones, traineeCount });
    })
);

// GET /api/master-trainer/meetings — every meeting scheduled by any ToT in the group
router.get(
    "/meetings",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { meetings: [] });

        const { rows } = await db.query(
            `SELECT m.*, st.full_name AS student_name, sup.full_name AS trainer_name,
                    tsup.full_name AS target_supervisor_name
       FROM meetings m
       JOIN supervisors sup ON sup.id = m.supervisor_id
       LEFT JOIN students st ON st.id = m.student_id
       LEFT JOIN supervisors tsup ON tsup.id = m.target_supervisor_id
       WHERE sup.group_id = ?
       ORDER BY (m.scheduled_at IS NULL), m.scheduled_at ASC
       LIMIT 100`, [groupId]
        );
        res.json({ meetings: rows });
    })
);

// GET /api/master-trainer/my-hours-by-group?from=&to= -- the signed-in
// Master Trainer's own delivered hours, one line per Group they delivered
// to (each computed separately, never mixed) -- the same statement Admin
// sees. Their own hours only: no other trainer's numbers are exposed.
router.get(
    "/my-hours-by-group",
    asyncRoute(async(req, res, db) => {
        const range = parseRange(req.query.from, req.query.to);
        if (range.error) return res.status(400).json({ error: range.error });
        res.json(await hoursByGroupForPerson(db, req.user.id, range));
    })
);

// GET /api/master-trainer/materials — every material shared by any ToT in the group
router.get(
    "/materials",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { materials: [] });

        const { rows } = await db.query(
            `SELECT lm.*, sup.full_name AS supervisor_name,
                    tg.name AS shared_group_name,
                    shsup.full_name AS shared_supervisor_name, shsup.supervisor_type AS shared_supervisor_type,
                    (SELECT a.id FROM assignments a
                      WHERE a.student_id = lm.student_id AND a.supervisor_id = lm.supervisor_id
                        AND LOWER(a.title) = LOWER(lm.title)
                      ORDER BY a.id DESC LIMIT 1) AS matched_assignment_id
       FROM learning_materials lm
       JOIN supervisors sup ON sup.id = lm.supervisor_id
       LEFT JOIN trainer_groups tg ON tg.id = lm.group_id
       LEFT JOIN supervisors shsup ON shsup.id = lm.shared_with_supervisor_id
       WHERE sup.group_id = ? AND lm.material_type != 'book'
       ORDER BY lm.created_at DESC
       LIMIT 100`, [groupId]
        );
        res.json({ materials: await attachMaterialFiles(db, rows.map(toMaterial)) });
    })
);

// GET /api/master-trainer/documents — every document a member of this
// Master Trainer's own Group is authorized to see: personal per-trainee
// uploads (student_id set, that trainee's own group) AND Group-shared
// uploads (student_id NULL, group_id set directly -- used by both a
// Trainee's "share with My Group" and a ToT's "share with group" upload).
// The previous version only matched the first case via an inner join on
// students, which silently hid every Group-shared document from the
// Master Trainer entirely. Deliberately NOT filtered on approval_status --
// matches files.js's own AUTHORIZERS.documents rule that any supervisor in
// the Group (not just its ToTs) may already open/download a pending
// Group-shared file, so hiding it from this list would just make it
// harder to find, not actually more private.
router.get(
    "/documents",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { documents: [] });

        const { rows } = await db.query(
            `SELECT d.*, target_st.full_name AS student_name, target_uc.member_code AS student_code,
              COALESCE(a.full_name, sup.full_name, st_up.full_name) AS uploaded_by_name,
              uc.role AS uploaded_by_role,
              sup.supervisor_type AS uploaded_by_supervisor_type,
              tg.name AS shared_group_name,
              shsup.full_name AS shared_supervisor_name, shsup.supervisor_type AS shared_supervisor_type,
              apsup.full_name AS approved_by_name
       FROM documents d
       JOIN user_credentials uc ON uc.id = d.uploaded_by
       LEFT JOIN students target_st ON target_st.id = d.student_id
       LEFT JOIN user_credentials target_uc ON target_uc.id = d.student_id
       LEFT JOIN admin_users a ON a.id = d.uploaded_by
       LEFT JOIN supervisors sup ON sup.id = d.uploaded_by
       LEFT JOIN students st_up ON st_up.id = d.uploaded_by
       LEFT JOIN trainer_groups tg ON tg.id = d.group_id
       LEFT JOIN supervisors shsup ON shsup.id = d.shared_with_supervisor_id
       LEFT JOIN supervisors apsup ON apsup.id = d.approved_by
       WHERE (d.student_id IS NOT NULL AND target_st.group_id = ?)
          OR (d.student_id IS NULL AND d.group_id = ?)
          OR (d.shared_with_supervisor_id IN (SELECT id FROM supervisors WHERE group_id = ?))
       ORDER BY d.created_at DESC
       LIMIT 200`, [groupId, groupId, groupId]
        );
        // toDocument() only returns its own fixed shape -- student_name/
        // student_code (this route's one addition beyond the shared shape,
        // since a Group-shared document has no single "recipient student")
        // are merged back in afterward rather than added to the serializer.
        res.json({
            documents: rows.map((r) => ({ ...toDocument(r), studentName: r.student_name || null, studentCode: r.student_code || null })),
        });
    })
);

// GET /api/master-trainer/activity?week=YYYY-MM-DD — audit log entries for
// every ToT in the group, scoped to the current Friday->Thursday week by
// default (see weekPeriod.js). This feeds both the Dashboard teaser widget
// and the dedicated Activity section -- pass `week` (from .../activity/weeks)
// to view an older week instead.
router.get(
    "/activity",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { activity: [] });
        const { weekStart, weekEnd } = await resolveWeekRange(db, req.query.week);

        // actor_id is NULL for a system action, or can belong to an Admin
        // rather than a Supervisor -- the previous INNER JOIN to
        // `supervisors` silently dropped every one of those rows from this
        // feed instead of showing them. Fixed with a LEFT JOIN, but a
        // non-supervisor action can only be safely scoped to THIS group
        // when its entity_id/entity_type resolves to one of this group's
        // own trainees via the same already-established convention the
        // sibling Activity queries use (st.group_id) -- never by inventing
        // a group association the data doesn't actually provide. A
        // non-supervisor action on an entity_type outside that resolvable
        // set (e.g. an Admin editing a `trainer_groups` row directly) has
        // no safe way to know which group it belongs to and is still
        // correctly excluded here, not guessed at.
        const { rows } = await db.query(
            `SELECT al.action, al.created_at, al.actor_id, sup.full_name AS trainer_name,
                    actor_uc.role AS actor_role, st.full_name AS student_name
       FROM audit_logs al
       LEFT JOIN supervisors sup ON sup.id = al.actor_id
       LEFT JOIN user_credentials actor_uc ON actor_uc.id = al.actor_id
       LEFT JOIN students st ON st.id = al.entity_id
         AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})
       WHERE (sup.group_id = ? OR (sup.id IS NULL AND st.group_id = ?))
         AND al.created_at >= ? AND al.created_at < ?
       ORDER BY al.created_at DESC
       LIMIT 500`, [groupId, groupId, weekStart, weekEnd]
        );
        res.json({
            weekStart,
            weekEnd,
            activity: rows.map((r) => ({
                action: r.action,
                trainerName: r.trainer_name || (r.actor_id === null ? "System" : r.actor_role === "admin" ? "Admin" : "Unknown"),
                studentName: r.student_name,
                createdAt: r.created_at,
            })),
        });
    })
);

// GET /api/master-trainer/activity/weeks — the last 8 Friday->Thursday
// weeks (including the current one) with an activity count each, for the
// "Previous weeks" picker on the dedicated Activity section.
router.get(
    "/activity/weeks",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { weeks: [] });
        const { weekStart: currentWeekStart } = await resolveWeekRange(db);
        const weeks = listRecentWeeks(currentWeekStart, 8);
        for (const week of weeks) {
            // Same actor/group scoping as GET /activity above -- must count
            // the same set of rows that route actually returns.
            const { rows } = await db.query(
                `SELECT COUNT(*) AS total FROM audit_logs al
           LEFT JOIN supervisors sup ON sup.id = al.actor_id
           LEFT JOIN students st ON st.id = al.entity_id
             AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})
          WHERE (sup.group_id = ? OR (sup.id IS NULL AND st.group_id = ?))
            AND al.created_at >= ? AND al.created_at < ?
            AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})`,
                [groupId, groupId, week.weekStart, week.weekEnd]
            );
            week.total = Number(rows[0].total);
        }
        res.json({ weeks });
    })
);

// GET /api/master-trainer/calendar-sessions?start=&end= — every training/
// supervision activity date across the WHOLE Group (every ToT's sessions
// plus the Master Trainer's own), the group-wide equivalent of
// supervisor.js's ToT-scoped version -- this Master Trainer's calendar
// previously had no session data at all (confirmed before adding this --
// only calendar-events/meetings were ever wired in).
router.get(
    "/calendar-sessions",
    asyncRoute(async (req, res, db) => {
        const { start, end } = req.query;
        if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ events: [] });
        const items = await getSessionsInRange(db, { kind: "group", groupId }, start, end);
        res.json({
            events: items.map((i) => ({
                id: i.id,
                date: i.date,
                time: i.time,
                title: i.title,
                kind: i.kind,
                seriesId: i.seriesId,
                providedByName: i.providedByName,
                isOwn: Number(i.supervisorId) === Number(req.masterTrainer.id),
            })),
        });
    })
);
router.get(
    "/materials-calendar",
    asyncRoute(async (req, res, db) => {
        const { start, end } = req.query;
        if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ items: [] });
        const items = await getMaterialsInRange(db, { kind: "group", groupId }, start, end);
        res.json({ items });
    })
);
router.get(
    "/documents-calendar",
    asyncRoute(async (req, res, db) => {
        const { start, end } = req.query;
        if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ items: [] });
        const items = await getDocumentsInRange(db, { kind: "group", groupId }, start, end);
        res.json({ items });
    })
);
router.get(
    "/assignments-calendar",
    asyncRoute(async (req, res, db) => {
        const { start, end } = req.query;
        if (!start || !end) return res.status(400).json({ error: "start and end are required (YYYY-MM-DD)" });
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ items: [] });
        const items = await getAssignmentsInRange(db, { kind: "group", groupId }, start, end);
        res.json({ items });
    })
);

// GET /api/master-trainer/calendar-events?start=&end= — group-wide custom calendar entries
router.get(
    "/calendar-events",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { events: [] });

        const { start, end } = req.query;
        const params = [groupId];
        let dateFilter = "";
        if (start && end) {
            params.push(start, end);
            dateFilter = "AND ce.event_date BETWEEN ? AND ?";
        }
        const { rows } = await db.query(
            `SELECT ce.*, sup.full_name AS trainer_name, st.full_name AS student_name
       FROM calendar_events ce
       JOIN supervisors sup ON sup.id = ce.owner_id
       LEFT JOIN students st ON st.id = ce.student_id
       WHERE sup.group_id = ? ${dateFilter}
       ORDER BY ce.event_date ASC, (ce.event_time IS NULL), ce.event_time ASC`,
            params
        );
        res.json({ events: rows });
    })
);

// POST /api/master-trainer/calendar-events  { title, description, date, time, studentId, eventType }
// Mirrors supervisor.js's ToT equivalent -- a Master Trainer creating their
// own calendar entries (owner_id = their own id), optionally targeting one
// trainee in their own Group.
router.post(
    "/calendar-events",
    asyncRoute(async(req, res, db) => {
        const { id: masterTrainerId, groupId } = req.masterTrainer;
        const { title, description, date, time, studentId, eventType } = req.body || {};
        if (!title || !date) return res.status(400).json({ error: "title and date are required" });

        const type = ["session", "meeting", "assignment_deadline", "custom", "holiday"].includes(eventType) ? eventType : "custom";

        if (studentId) {
            const { rows: studentRows } = await db.query("SELECT id FROM students WHERE id = ? AND group_id = ?", [studentId, groupId]);
            if (!studentRows.length) return res.status(403).json({ error: "This trainee is not in your Group" });
        }

        const insert = await db.query(
            `INSERT INTO calendar_events (owner_id, student_id, event_type, title, description, event_date, event_time)
       VALUES (?,?,?,?,?,?,?)`,
            [masterTrainerId, studentId || null, type, title, description || null, date, time || null]
        );
        const { rows } = await db.query("SELECT * FROM calendar_events WHERE id = ?", [insert.insertId]);
        await notifyCalendarNoteRecipients(db, masterTrainerId, studentId || null, title, insert.insertId, date);
        res.status(201).json(rows[0]);
    })
);

// PUT /api/master-trainer/calendar-events/:id
router.put(
    "/calendar-events/:id",
    asyncRoute(async(req, res, db) => {
        const { id: masterTrainerId } = req.masterTrainer;
        const eventId = req.params.id;
        const { rows: existingRows } = await db.query("SELECT * FROM calendar_events WHERE id = ? AND owner_id IN (?)", [eventId, req.masterTrainer.teamIds]);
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

// DELETE /api/master-trainer/calendar-events/:id
router.delete(
    "/calendar-events/:id",
    asyncRoute(async(req, res, db) => {
        const { id: masterTrainerId } = req.masterTrainer;
        const { affectedRows } = await db.query("DELETE FROM calendar_events WHERE id = ? AND owner_id IN (?)", [req.params.id, req.masterTrainer.teamIds]);
        if (!affectedRows) return res.status(404).json({ error: "Event not found" });
        res.json({ success: true });
    })
);

// ---- Shared query helpers ---------------------------------------------

async function recentRecordsForSupervisor(db, supervisorId, limit) {
    const { rows } = await db.query(
        `SELECT id, 'training_session' AS record_type, student_id, supervisor_id, title, session_date AS date, session_time AS time, duration_minutes, notes AS content
       FROM sessions WHERE supervisor_id = ? AND session_type = 'training'
     UNION ALL
     SELECT id, 'supervision_session', student_id, supervisor_id, title, session_date, session_time, duration_minutes, notes
       FROM sessions WHERE supervisor_id = ? AND session_type = 'supervision'
     UNION ALL
     SELECT id, 'attendance', student_id, supervisor_id, NULL, attendance_date, NULL, NULL, notes
       FROM attendance WHERE supervisor_id = ?
     UNION ALL
     SELECT id, 'assignment', student_id, supervisor_id, title, due_date, NULL, NULL, description
       FROM assignments WHERE student_id IS NOT NULL AND supervisor_id = ?
     UNION ALL
     SELECT id, 'evaluation', student_id, supervisor_id, title, evaluation_date, NULL, NULL, content
       FROM evaluations WHERE supervisor_id = ?
     UNION ALL
     SELECT id, 'note', student_id, supervisor_id, NULL, note_date, NULL, NULL, content
       FROM supervisor_notes WHERE supervisor_id = ?
     ORDER BY date DESC
     LIMIT ?`, [...Array(6).fill(supervisorId), limit]
    );
    const supNames = await attachSupervisorNamesLocal(db, rows);
    return supNames;
}

async function attachSupervisorNamesLocal(db, rows) {
    const supIds = [...new Set(rows.map((r) => r.supervisor_id))];
    if (!supIds.length) return rows;
    const { rows: supRows } = await db.query("SELECT id, full_name FROM supervisors WHERE id IN (?)", [supIds]);
    const names = {};
    supRows.forEach((r) => (names[r.id] = r.full_name));
    return rows.map((r) => ({...r, supervisor_name: names[r.supervisor_id] }));
}

async function recentActivityForActor(db, actorId, limit) {
    // entity_id only means "a student's id" for this specific set of
    // entity_types (see supervisor.js's record-creation audit insert) --
    // for every other entity_type (meetings, documents, materials, hour
    // adjustments, tot sessions, ...) entity_id is that record's own
    // primary key in an unrelated auto-increment sequence. Without this
    // same filter the other Activity queries already apply, this LEFT
    // JOIN could attach a coincidentally-matching student's name to an
    // activity row that has nothing to do with them -- wrong attribution,
    // not just a missing name.
    const { rows } = await db.query(
        `SELECT al.action, al.created_at, st.full_name AS student_name
     FROM audit_logs al
     LEFT JOIN students st ON st.id = al.entity_id
       AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})
     WHERE al.actor_id = ?
     ORDER BY al.created_at DESC
     LIMIT ?`, [actorId, limit]
    );
    return rows.map((r) => ({ action: r.action, studentName: r.student_name, createdAt: r.created_at }));
}

async function recentDocumentsForSupervisor(db, supervisorId, limit) {
    const { rows } = await db.query(
        `SELECT d.* FROM documents d
     JOIN supervisor_students ss ON ss.student_id = d.student_id
     WHERE ss.supervisor_id = ?
     ORDER BY d.created_at DESC
     LIMIT ?`, [supervisorId, limit]
    );
    return rows;
}

async function materialsForSupervisor(db, supervisorId) {
    const { rows } = await db.query(
        "SELECT * FROM learning_materials WHERE supervisor_id = ? AND material_type != 'book' ORDER BY created_at DESC", [supervisorId]
    );
    return rows;
}

async function meetingsForSupervisor(db, supervisorId) {
    const { rows } = await db.query(
        `SELECT m.*, st.full_name AS student_name FROM meetings m
     LEFT JOIN students st ON st.id = m.student_id
     WHERE m.supervisor_id = ?
     ORDER BY (m.scheduled_at IS NULL), m.scheduled_at ASC`, [supervisorId]
    );
    return rows;
}

module.exports = router;
