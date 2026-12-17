const express = require("express");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { requireAuth, requireMasterTrainer, asyncRoute } = require("../middleware/auth");
const { recipientState, summarize, STATUSES } = require("../utils/assignmentLifecycle");
const { buildOverview, loadRecipients, parseOverviewQuery, countAssignments } = require("../utils/assignmentOverview");
const { supervisorEmailSql, memberCodeSql, accountsOf } = require("../utils/masterAccounts");
const mtAnalytics = require("../utils/mtAnalytics");
const mtMilestones = require("../utils/mtMilestones");
const programPlan = require("../utils/programPlan");
const mtNeedsAttention = require("../utils/mtNeedsAttention");
const { resolveRange: resolveAnalyticsRange, groupAnalytics } = mtAnalytics;
const { hoursByGroupForPerson, individualHours, parseRange } = require("../utils/personHours");
const { toRecord, toDocument, toMaterial, toMessage, computeTrainingProgress, computeHoursByType, computeProgressSummary } = require("../utils/serializers");
const { attachMaterialFiles } = require("../utils/materialFiles");
const { broadcastMessage } = require("../realtime/chatSocket");
const chatCore = require("../utils/chatCore");
const { resolveWeekRange, getCurrentWeekRange, listRecentWeeks, shiftDate } = require("../utils/weekPeriod");
const { resolveMonth, getCurrentMonth, listRecentMonths } = require("../utils/monthPeriod");
const { buildTotHoursBreakdownQuery, TRAINEE_ACTIVITY_ENTITY_TYPES } = require("../utils/recordsQuery");
const { getSessionsInRange, getMaterialsInRange, getDocumentsInRange, getAssignmentsInRange, notifyCalendarNoteRecipients } = require("../utils/calendarQuery");
const { upcomingExtras } = require("../utils/upcomingExtras");
const { planActivity } = require("../utils/activityPlan");
const meetingStatus = require("../utils/meetingStatus");
const { noticeRequiredForRole, hasAcceptedCurrentVersion } = require("../utils/trainingMaterialsNotice");
const { TRAINING_DURATION_YEARS, calculateTrainingProgress } = require("../utils/trainingTimeline");
const { isRealDate, isValidDurationYears } = require("../utils/profileValidation");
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
    providerSupervisorIdSql,
    findOrCreateGroupGuest,
    updateGuestDetails,
    addGroupAssociation,
    listGroupGuests,
    updateExternalDetails,
} = require("../utils/guestTrainers");
const { summarizeSeriesProviders, applySeriesSummary } = require("../utils/seriesProviders");
const { creditedActivityCountSql, creditedTotActivityCountSql, deliveredAttendanceCountSql } = require("../utils/creditedActivities");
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
    // The person's own stored duration (My Profile / Admin / the routes
    // below), falling back to the 4-year default exactly like
    // toProfileResponse() -- this used to always use the default, so the
    // End Date/Status shown here could disagree with the person's own page.
    const duration = row.training_duration_years || TRAINING_DURATION_YEARS;
    const progress = calculateTrainingProgress(row.training_start_date, row.training_today, duration);
    row.trainingStartDate = row.training_start_date || null;
    row.trainingDurationYears = row.training_start_date ? duration : null;
    row.trainingEndDate = progress.endDate;
    row.trainingStatus = progress.status;
    row.trainingYear = progress.trainingYear;
    return row;
}

async function loadGroupTot(db, groupId, totId, res) {
    const { rows } = await db.query(
        `SELECT uc.id, uc.member_code, uc.status, uc.created_at,
            sup.full_name, sup.email, sup.phone, sup.photo, sup.bio, sup.specialization,
            sup.group_id, sup.supervisor_type, sup.training_start_date, sup.training_duration_years, CURDATE() AS training_today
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
    // Chat 2027: one room per pair (direct_key) -- shared with every other entry point.
    const { rows: tn } = await db.query("SELECT full_name FROM supervisors WHERE id = ?", [totId]);
    return chatCore.findOrCreateDirectRoom(db, masterTrainerId, totId, groupId, masterTrainerId, (tn[0] && tn[0].full_name) || "Direct message");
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
            await chatCore.syncLegacyRead(db, "room", roomId, masterTrainerId);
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
        await chatCore.syncLegacyRead(db, "room", roomId, masterTrainerId);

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
            const io = req.app.get("io");
            res.on("finish", () => { if (res.statusCode < 400) broadcastMessage(io, roomId, { ...message, senderId: masterTrainerId }).catch(() => {}); });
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
            `SELECT other.user_id AS tot_id, lm.*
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
            previews[r.tot_id] = r.created_at ? { content: r.deleted_at ? "Message unsent" : r.content, createdAt: r.created_at } : null;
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
            st.group_id, c.name AS cohort_name, st.training_start_date, st.training_duration_years, CURDATE() AS training_today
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
                myTrainingHours: 0, mySupervisionHours: 0, myTrainingSupervisionHours: 0, activitiesLogged: 0,
                sessionsCompleted: 0, sessionsUpcoming: 0, sessionsCancelled: 0,
                assignmentsTotal: 0, assignmentsCompleted: 0, assignmentsOverdue: 0,
                materialsAddedThisWeek: 0, attendanceRatePct: null, completionRatePct: null,
                trainingProgress: { value: null, basis: null },
            });
        }

        // Activities, attendance and assignments (all time) come from the
        // same shared service as Analytics and Weekly Reports
        // (utils/mtAnalytics.js): a Group session counts once, in the Group
        // of its trainees, and assignment statuses are the live ones the
        // Assignments page shows (handed in = not overdue).
        // On the request's own connection (db), never extra pool
        // connections: a request already holds one for its whole life, so
        // taking more deadlocked the pool under load (25 concurrent users,
        // 10 connections, every request waiting for a second one).
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const today = String(todayRows[0].today).slice(0, 10);
        const allActs = await mtAnalytics.loadActivities(db, { groupId, ...mtAnalytics.ALL_TIME });
        const allAttendance = await mtAnalytics.attendanceSummary(db, { groupId, ...mtAnalytics.ALL_TIME, today });
        const allAssignments = await mtAnalytics.assignmentSummary(db, { groupId, ...mtAnalytics.ALL_TIME, today });
        const act = mtAnalytics.summarizeActivities(allActs, today);
        const asg = allAssignments.totals;

        // "Materials added this week": this Friday -> Thursday week (the
        // same week as everywhere else), books the Group's trainers added
        // included. weekEnd is exclusive.
        const week = await getCurrentWeekRange(db);
        const { rows } = await db.query(
            `SELECT
        (SELECT COUNT(*) FROM learning_materials lm JOIN supervisors sup ON sup.id = lm.supervisor_id
           WHERE sup.group_id = ? AND lm.visibility <> 'training_team'
             AND lm.created_at >= ? AND lm.created_at < ?) AS materials_week,
        (SELECT COUNT(*) FROM students WHERE group_id = ? AND lifecycle_status NOT IN (?)) AS trainee_count,
        (SELECT COUNT(*) FROM training_milestones WHERE is_active = TRUE) AS active_milestone_count,
        (SELECT COUNT(*) FROM trainee_milestone_progress tmp JOIN students st ON st.id = tmp.student_id
           JOIN training_milestones tm ON tm.id = tmp.milestone_id AND tm.is_active = TRUE
           WHERE st.group_id = ? AND st.lifecycle_status NOT IN (?) AND tmp.status = 'completed') AS milestones_completed`,
            [groupId, week.weekStart, week.weekEnd, groupId, mtMilestones.EXCLUDED_LIFECYCLES, groupId, mtMilestones.EXCLUDED_LIFECYCLES]
        );
        const r = rows[0];

        // Shown beside "Cancelled training activities" (which stays the
        // trainees' activities): this team's cancelled ToT session days
        // (a Group ToT session counts once), and the Group's cancelled
        // meetings (a meeting sent to every ToT counts once). Meetings only
        // once database update 057 is in.
        const { rows: totCancelRows } = await db.query(
            `SELECT COUNT(DISTINCT COALESCE(occasion_id, -id)) AS n
               FROM tot_training_sessions
              WHERE master_trainer_id IN (?) AND status = 'cancelled'`,
            [req.masterTrainer.teamIds]
        );
        let cancelledMeetings = 0;
        if (await meetingStatus.hasMeetingStatus(db)) {
            const { rows: mtgRows } = await db.query(
                `SELECT COUNT(*) AS n FROM (
                   SELECT m.supervisor_id, m.title, m.scheduled_at
                     FROM meetings m JOIN supervisors sup ON sup.id = m.supervisor_id
                    WHERE sup.group_id = ? AND m.status = 'cancelled'
                    GROUP BY m.supervisor_id, m.title, m.scheduled_at) x`,
                [groupId]
            );
            cancelledMeetings = Number(mtgRows[0].n);
        }

        // "My training + supervision hours": Individual Hours(signed-in
        // person, THIS Group) -- only this person's own hours (all of their
        // Group accounts), only for this Group's trainees. Never another
        // trainer's hours (each person has their own line in "Training Hours
        // by Provider"), never their hours in another Group ("My Hours by
        // Group" lists each Group separately). The same single calculation as
        // this Group's line of their statement (utils/personHours.js).
        // The dashboard card shows ALL of them (`myHours*` below): every hour
        // type (training, supervision, application, any type the Admin adds)
        // plus the ToT training they delivered -- the same number as this
        // Group's line of "My Hours by Group" (all time). Showing only
        // training + supervision hid every other hour the Master Trainer
        // added. The training/supervision fields stay for older callers.
        const mine = await individualHours(db, req.user.id, groupId);
        const trainingHours = mine.byType.training || 0;
        const supervisionHours = mine.byType.supervision || 0;
        const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

        const assignmentsTotal = asg.recipients;
        const assignmentsCompleted = asg.completed;
        // Denominator = every active milestone x every trainee in the group
        // who counts (withdrawn and inactive trainees don't -- the same rule
        // as the Milestones page, mtMilestones.EXCLUDED_LIFECYCLES; their
        // progress is kept, only left out here); numerator = how many of
        // those trainee-milestone pairs are actually marked completed. computeTrainingProgress() falls
        // back to the assignments basis on its own whenever this is 0.
        const milestonesTotal = Number(r.trainee_count) * Number(r.active_milestone_count);
        const milestonesCompleted = Number(r.milestones_completed);

        res.json({
            myTrainingHours: round2(trainingHours),
            mySupervisionHours: round2(supervisionHours),
            myTrainingSupervisionHours: round2(trainingHours + supervisionHours),
            myHoursTotal: mine.total,
            myHoursByType: mine.byType,
            myTotTrainingHours: mine.totTrainingHours,
            // Every activity of the Group's trainees (a Group Session day
            // once), whatever its status -- completed + upcoming + not marked
            // + cancelled below always add up to it.
            activitiesLogged: act.total,
            sessionsCompleted: act.completed,
            sessionsUpcoming: act.upcoming,
            sessionsCancelled: act.cancelled,
            sessionsNotMarked: act.notMarked,
            alsoCancelled: { totSessions: Number(totCancelRows[0].n), meetings: cancelledMeetings },
            assignmentsTotal,
            assignmentsCompleted,
            assignmentsOverdue: asg.overdue,
            assignmentsSubmitted: asg.submitted,
            assignmentsPending: asg.pending,
            materialsAddedThisWeek: Number(r.materials_week),
            attendanceRatePct: allAttendance.ratePct,
            completionRatePct: asg.completionRatePct,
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
            `SELECT uc.id, ${memberCodeSql("uc")} AS member_code, uc.status, sup.full_name, sup.phone, sup.photo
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

// Correlated to sup.id, no bound parameters (see utils/creditedActivities.js).
const CREDITED_ALL_SQL = creditedActivityCountSql("sup.id").sql;
// Trainees' attendance on the activities each trainer DELIVERED (the same
// people as their activities and hours), not on the ones they logged.
const DELIVERED_ATTENDANCE_ALL_SQL = deliveredAttendanceCountSql("sup.id").sql;
const DELIVERED_ATTENDANCE_ATTENDED_SQL = deliveredAttendanceCountSql("sup.id", { attendedOnly: true }).sql;

// GET /api/master-trainer/tots — list with aggregated stats (single query, DB-side)
//
// { tots, masterTrainers }: `tots` is the Group's ToTs, exactly as before
// (every other caller -- pickers, chats, "all ToTs" targets -- reads only
// this). `masterTrainers` is the Group's Master Trainers (co-Master
// Trainers included), shown first on the same Trainers table so every
// trainer's activities and delivered hours sit side by side. Their rows
// come from the very same query, so a Master Trainer's "Training
// Activities" and "Hours delivered" use exactly the ToTs' rules: activities
// they DELIVERED (utils/creditedActivities.js) and hours credited to them
// (legacy + session credit rows + their own adjustments, for this Group's
// trainees). Hours received / sessions attended are ToT training, which a
// Master Trainer doesn't receive, so they are null for them.
router.get(
    "/tots",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { tots: [] });

        const { rows } = await db.query(
            `SELECT uc.id, ${memberCodeSql("uc")} AS member_code, uc.status, uc.created_at,
              sup.supervisor_type, sup.full_name, sup.email, sup.phone, sup.photo, sup.bio, sup.specialization,
              (SELECT COUNT(*) FROM supervisor_students ss WHERE ss.supervisor_id = sup.id) AS trainee_count,
              -- "Training Activities": one per real activity, never one per
              -- trainee row -- a Group Session for 19 trainees is 19 sessions
              -- rows but ONE activity (it showed 334 for 10 activities):
              -- standalone sessions + single-day Group Sessions + multi-day
              -- Sessions. Counted for each trainer who DELIVERED it, the same
              -- people its hours are credited to -- not for whoever logged it
              -- (utils/creditedActivities.js).
              ${CREDITED_ALL_SQL} AS session_count,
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
              -- Only hours for THIS Group's trainees (Individual Hours(ToT, Group)):
              -- a ToT's hours in another Group, or from before a move, stay there.
              ((SELECT COALESCE(SUM(th.hours), 0) FROM training_hours th WHERE th.supervisor_id = sup.id AND th.student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id)) +
               (SELECT COALESCE(SUM(tha.hours), 0) FROM trainee_hour_adjustments tha
                  WHERE tha.hour_type = 'training' AND tha.added_by = sup.id AND tha.student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id))) AS training_hours,
              ((SELECT COALESCE(SUM(sh.hours), 0) FROM supervision_hours sh WHERE sh.supervisor_id = sup.id AND sh.student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id)) +
               (SELECT COALESCE(SUM(tha.hours), 0) FROM trainee_hour_adjustments tha
                  WHERE tha.hour_type = 'supervision' AND tha.added_by = sup.id AND tha.student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id))) AS supervision_hours,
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
              -- whole number, like every other screen that shows this rate
              -- (tests/attendance-rate-consistency.test.js). Attendance on
              -- the activities this trainer DELIVERED (utils/creditedActivities.js
              -- deliveredAttendanceCountSql) -- it used to be the ones they
              -- logged, so a ToT who entered a day their Master Trainer
              -- delivered got its attendance and the Master Trainer got "—".
              (CASE WHEN ${DELIVERED_ATTENDANCE_ALL_SQL} = 0 THEN NULL
                    ELSE ROUND(100 * ${DELIVERED_ATTENDANCE_ATTENDED_SQL} / ${DELIVERED_ATTENDANCE_ALL_SQL}, 0) END) AS attendance_rate
       FROM supervisors sup
       JOIN user_credentials uc ON uc.id = sup.id
       WHERE sup.group_id = ? AND sup.supervisor_type IN ('in_training', 'primary')
       ORDER BY sup.full_name`, [groupId]
        );

        // Additive, generic-over-however-many-active-hour-types breakdown,
        // computed in one query for the whole group (not one per ToT) --
        // training_hours/supervision_hours above stay exactly as they are,
        // this is purely extra detail for any future UI that wants it.
        const { rows: hourRows } = await db.query(
            `SELECT sup.id AS supervisor_id, ht.code, ht.label, ht.is_primary,
              -- Typed legacy rows belong to their own type only (this used to
              -- add the training rows to EVERY type).
              CASE ht.code
                WHEN 'training' THEN COALESCE((SELECT SUM(hours) FROM training_hours WHERE supervisor_id = sup.id AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id)), 0)
                WHEN 'supervision' THEN COALESCE((SELECT SUM(hours) FROM supervision_hours WHERE supervisor_id = sup.id AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id)), 0)
                ELSE 0 END AS legacy_hours,
              -- Session-derived hours are added in JS from the shared credit
              -- rows (utils/contributions.js), see derivedByTot below.
              0 AS derived_hours,
              COALESCE((SELECT SUM(hours) FROM trainee_hour_adjustments WHERE added_by = sup.id AND hour_type = ht.code AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = sup.group_id)), 0) AS adjustment_hours
       FROM supervisors sup
       JOIN hour_types ht ON ht.is_active = 1
       WHERE sup.group_id = ? AND sup.supervisor_type IN ('in_training', 'primary')`,
            [groupId]
        );
        // Session-derived delivered hours per ToT and hour type, from the
        // shared credit rows (utils/contributions.js): each trainer of a
        // multi-trainer day gets only their own minutes (migration 040);
        // legacy days/sessions credit their single provider, exactly as the
        // per-ToT subqueries this replaces did.
        const credits = creditRowsSql({ internalProviderGroup: true, studentGroup: true }, { internalProviderGroup: groupId, studentGroup: groupId });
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

        const tots = rows.filter((r) => r.supervisor_type === "in_training");
        // A Master Trainer also trains the Group's ToTs. Their row counts
        // that too, so it matches their own statement: "Hours delivered" is
        // Individual Hours(person, this Group) -- the same number as the
        // Dashboard's "My hours" card and this Group's line of "My Hours by
        // Group" (trainee hours above + ToT training delivered) -- and
        // "Training Activities" adds the ToT-training activities they
        // delivered (same rules, utils/creditedActivities.js).
        const masterTrainers = [];
        for (const r of rows.filter((x) => x.supervisor_type === "primary")) {
            const totCount = creditedTotActivityCountSql("?", { id: r.id });
            const { rows: c } = await db.query(`SELECT ${totCount.sql} AS n`, totCount.params);
            const mine = await individualHours(db, r.id, groupId);
            masterTrainers.push({
                ...r,
                session_count: Number(r.session_count) + Number(c[0].n),
                trainee_activity_count: Number(r.session_count),
                tot_activity_count: Number(c[0].n),
                hours_delivered: mine.total,
                trainee_hours_delivered: mine.traineeHours,
                tot_training_hours_delivered: mine.totTrainingHours,
                training_received_hours: null,
                sessions_attended: null,
            });
        }
        res.json({ tots, masterTrainers });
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

        const trainingCount = creditedActivityCountSql("?", { type: "training", id: totId });
        const supervisionCount = creditedActivityCountSql("?", { type: "supervision", id: totId });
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
            // Counted for each trainer who DELIVERED the activity (the same
            // people its hours go to), not for whoever logged it -- the same
            // count as the Trainers table (utils/creditedActivities.js).
            `SELECT
        ${trainingCount.sql} AS training_sessions,
        ${supervisionCount.sql} AS supervision_sessions,
        -- Only hours for THIS Group's trainees, exactly like the Trainers
        -- table (GET /tots) -- the profile used to count every Group, so it
        -- could show a different number from the table for the same ToT.
        ((SELECT COALESCE(SUM(hours), 0) FROM training_hours WHERE supervisor_id = ? AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = ?)) +
         (SELECT COALESCE(SUM(hours), 0) FROM trainee_hour_adjustments WHERE hour_type = 'training' AND added_by = ? AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = ?))) AS training_hours,
        ((SELECT COALESCE(SUM(hours), 0) FROM supervision_hours WHERE supervisor_id = ? AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = ?)) +
         (SELECT COALESCE(SUM(hours), 0) FROM trainee_hour_adjustments WHERE hour_type = 'supervision' AND added_by = ? AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = ?))) AS supervision_hours,
        (SELECT COUNT(*) FROM assignments WHERE student_id IS NOT NULL AND supervisor_id = ?) AS assignments_total,
        (SELECT COUNT(*) FROM assignments WHERE student_id IS NOT NULL AND supervisor_id = ? AND status = 'completed') AS assignments_completed,
        (SELECT COUNT(*) FROM evaluations WHERE supervisor_id = ?) AS evaluation_count,
        (SELECT COUNT(*) FROM meetings WHERE supervisor_id = ?) AS meeting_count,
        (SELECT COUNT(*) FROM learning_materials WHERE supervisor_id = ? AND material_type != 'book' AND visibility <> 'training_team') AS material_count`,
            [...trainingCount.params, ...supervisionCount.params, totId, groupId, totId, groupId, totId, groupId, totId, groupId, ...Array(5).fill(totId)]
        );
        // Session-derived delivered hours, from the shared credit rows
        // (utils/contributions.js) -- a multi-trainer day credits this ToT
        // only with their own minutes (migration 040).
        {
            const credits = creditRowsSql({ internalProviderId: true, studentGroup: true }, { internalProviderId: totId, studentGroup: groupId });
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
        -- Cancelled sessions count neither as attended nor as missed: the
        -- hours above leave them out, and so does the ToT list (GET /tots).
        (SELECT COUNT(CASE WHEN ta.status IN ('present', 'partial') THEN 1 END) FROM tot_training_attendance ta
           JOIN tot_training_sessions ts ON ts.id = ta.session_id WHERE ta.tot_id = ? AND ts.status != 'cancelled') AS sessions_attended,
        (SELECT COUNT(*) FROM tot_training_attendance ta
           JOIN tot_training_sessions ts ON ts.id = ta.session_id WHERE ta.tot_id = ? AND ts.status != 'cancelled') AS sessions_total`,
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

        // Where every delivered hour comes from (this Group's trainees only,
        // same rules as the totals above): each standalone session with its
        // trainee, each Group Session day once, typed rows from before
        // sessions, and manual adjustments. Adds up to the total exactly.
        const deliveredDetail = [];
        {
            const credits = creditRowsSql({ internalProviderId: true, studentGroup: true, detail: true }, { internalProviderId: totId, studentGroup: groupId });
            const { rows: creditRows } = await db.query(
                `SELECT c.*, st.full_name AS student_name,
                        (SELECT COUNT(DISTINCT s2.student_id) FROM sessions s2
                           JOIN students st2 ON st2.id = s2.student_id AND st2.group_id = ?
                           JOIN attendance a2 ON a2.session_id = s2.id AND a2.status IN ('present', 'partial')
                          WHERE c.occasion_id IS NOT NULL AND s2.occasion_id = c.occasion_id AND s2.status != 'cancelled') AS attendees
                   FROM (${credits.sql}) c LEFT JOIN students st ON st.id = c.student_id`,
                [groupId, ...credits.params]
            );
            creditRows.forEach((c) => deliveredDetail.push({
                source: c.occasion_id != null ? "group_session" : "session",
                date: c.date ? String(c.date).slice(0, 10) : null,
                time: c.time ? String(c.time).slice(0, 5) : null,
                title: c.title || null,
                type: c.code,
                studentName: c.student_name || null,
                attendees: c.occasion_id != null ? Number(c.attendees || 0) : null,
                hours: Number(c.hours || 0),
            }));
            const { rows: otherRows } = await db.query(
                `SELECT 'legacy' AS source, th.hour_date AS date, th.description AS title, 'training' AS type, st.full_name AS student_name, th.hours, NULL AS note
                   FROM training_hours th JOIN students st ON st.id = th.student_id AND st.group_id = ? WHERE th.supervisor_id = ?
                 UNION ALL
                 SELECT 'legacy', sh.hour_date, sh.description, 'supervision', st.full_name, sh.hours, NULL
                   FROM supervision_hours sh JOIN students st ON st.id = sh.student_id AND st.group_id = ? WHERE sh.supervisor_id = ?
                 UNION ALL
                 SELECT 'adjustment', DATE(tha.created_at), NULL, tha.hour_type, st.full_name, tha.hours, tha.reason
                   FROM trainee_hour_adjustments tha JOIN students st ON st.id = tha.student_id AND st.group_id = ? WHERE tha.added_by = ?`,
                [groupId, totId, groupId, totId, groupId, totId]
            );
            otherRows.forEach((o) => deliveredDetail.push({
                source: o.source,
                date: o.date ? String(o.date).slice(0, 10) : null,
                time: null,
                title: o.title || null,
                type: o.type,
                studentName: o.student_name || null,
                attendees: null,
                hours: Number(o.hours || 0),
                note: o.note || null,
            }));
            deliveredDetail.forEach((d) => { d.hours = Math.round(d.hours * 100) / 100; });
            deliveredDetail.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
        }

        res.json({
            trainer: tot,
            students,
            stats: statRows[0],
            hoursByType,
            deliveredDetail,
            trainingReceived,
            recentRecords: recentRecords.map((r) => ({ ...toRecord(r), recipients: Number(r.recipients) || 1 })),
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
        // Several trainers on this day (migration 040): duration = the longest
        // when they worked together (default), their sum when separately.
        const prepared = await prepareSessionContributions(db, {
            groupId,
            body: req.body,
            extraCheck: totSessionTrainerCheck(db, groupId, masterTrainerId),
        });
        if (prepared.error) return res.status(400).json({ error: prepared.error });
        const durationMinutes = prepared.top ? dayLength(prepared.top, prepared.topMode) : req.body && req.body.durationMinutes;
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
        // contributions replaces them (duration = the longest when they
        // worked together, their sum when separately -- trainersMode; an
        // older page that doesn't send it keeps the current choice); an older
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
        const currentContribs = (await loadContributions(db, "tot_session", [sessionId])).get(Number(sessionId)) || [];
        const mode = resolveTrainersMode(prepared.topMode, currentContribs, existing.duration_minutes);
        if (!contribs) {
            const current = await existingContributionChoices(db, "tot_session", [sessionId]);
            if (current.length && durationMinutes != null) {
                // Compared with the session as saved, whichever way its trainers worked.
                if (Number(existing.duration_minutes) !== Number(durationMinutes)) {
                    if (current.length > 1) return res.status(400).json({ error: "This session has several trainers -- change each trainer's hours in the trainers list instead" });
                    contribs = [{ ...current[0], minutes: Number(durationMinutes) }];
                }
            }
        }
        const lead = contribs && contribs.length ? leadProvider(contribs) : null;
        if (contribs && contribs.length) durationMinutes = dayLength(contribs, mode);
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
                 WHERE ss.student_id = st.id AND sup.supervisor_type = 'in_training'),
                JSON_ARRAY()
              ) AS tots,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id = st.id) AS assignments_total,
              (SELECT COUNT(*) FROM assignments a WHERE a.student_id = st.id AND a.status = 'completed') AS assignments_completed,
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN a2.status = 'completed' THEN 1 ELSE 0 END) / COUNT(*), 1) END
                 FROM assignments a2 WHERE a2.student_id = st.id) AS completion_pct,
              -- whole number, like every other screen that shows this rate
              -- (tests/attendance-rate-consistency.test.js)
              (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                      ELSE ROUND(100 * SUM(CASE WHEN att.status IN ('present', 'partial') THEN 1 ELSE 0 END) / COUNT(*), 0) END
                 FROM attendance att WHERE att.student_id = st.id) AS attendance_rate,
              (SELECT MAX(al.created_at) FROM audit_logs al WHERE al.entity_id = st.id
                 AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})) AS last_activity_at,
              (SELECT COUNT(*) FROM trainee_milestone_progress tmp JOIN training_milestones tm ON tm.id = tmp.milestone_id AND tm.is_active = TRUE
                WHERE tmp.student_id = st.id AND tmp.status = 'completed') AS milestones_completed,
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
       WHERE ss.student_id = ? AND sup.supervisor_type = 'in_training'`, [studentId]
        );

        // Records: every session WITH its own attendance (one entry, not a
        // session plus a separate empty "attendance" entry), attendance
        // recorded without a session, assignments and evaluations -- each
        // with its date and who logged it (the old query's column names
        // didn't match toRecord, so date and "logged by" came out empty).
        const { rows: recordRows } = await db.query(
            `SELECT * FROM (
         SELECT s.id, CASE s.session_type WHEN 'training' THEN 'training_session' WHEN 'supervision' THEN 'supervision_session' ELSE 'hour_session' END AS record_type,
                s.supervisor_id, sup.full_name AS supervisor_name, s.title, s.session_date AS record_date, s.session_time AS record_time,
                s.duration_minutes, s.notes AS content, s.status, s.session_type AS hour_type_code,
                ${providerNameSql("s")} AS provided_by_name,
                att.status AS attendance_status, att.minutes_completed AS attendance_minutes_completed, s.created_at,
                s.provided_by_guest_trainer_id AS pb_guest, s.provided_by_external_trainer_id AS pb_external,
                CASE WHEN s.provided_by_guest_trainer_id IS NULL AND s.provided_by_external_trainer_id IS NULL THEN ${providerSupervisorIdSql("s")} END AS pb_supervisor
           FROM sessions s
           LEFT JOIN supervisors sup ON sup.id = s.supervisor_id
           LEFT JOIN attendance att ON att.id = (SELECT MAX(a1.id) FROM attendance a1 WHERE a1.session_id = s.id AND a1.student_id = s.student_id)
          WHERE s.student_id = ?
         UNION ALL
         SELECT att.id, 'attendance', att.supervisor_id, sup.full_name, NULL, att.attendance_date, NULL,
                NULL, att.notes, att.status, NULL, NULL, att.status, att.minutes_completed, att.created_at, NULL, NULL, NULL
           FROM attendance att LEFT JOIN supervisors sup ON sup.id = att.supervisor_id
          WHERE att.student_id = ? AND att.session_id IS NULL
         UNION ALL
         SELECT a.id, 'assignment', a.supervisor_id, sup.full_name, a.title, COALESCE(a.due_date, DATE(a.created_at)), NULL,
                NULL, a.description, a.status, NULL, NULL, NULL, NULL, a.created_at, NULL, NULL, NULL
           FROM assignments a LEFT JOIN supervisors sup ON sup.id = a.supervisor_id
          WHERE a.student_id = ?
         UNION ALL
         SELECT e.id, 'evaluation', e.supervisor_id, sup.full_name, e.title, e.evaluation_date, NULL,
                NULL, e.content, NULL, NULL, NULL, NULL, NULL, e.created_at, NULL, NULL, NULL
           FROM evaluations e LEFT JOIN supervisors sup ON sup.id = e.supervisor_id
          WHERE e.student_id = ?
       ) x
       ORDER BY record_date DESC, created_at DESC
       LIMIT 100`, Array(4).fill(studentId)
        );

        // Hours: the SAME numbers the trainee sees on their own dashboard
        // (computeProgressSummary), plus where every hour comes from --
        // each session with its attendance and hours (present = the full
        // length, partial = the minutes attended, absent/not marked = 0),
        // typed hour rows from before sessions, and manual adjustments.
        // The detail rows add up exactly to the total.
        const progress = await computeProgressSummary(db, studentId);
        const { rows: hourRows } = await db.query(
            `SELECT * FROM (
         SELECT 'session' AS source, s.id AS session_id, s.session_date AS date, s.session_time AS time, s.title, s.session_type AS type,
                s.status AS session_status, s.duration_minutes, att.status AS attendance, att.minutes_completed,
                CASE WHEN s.status = 'cancelled' THEN 0 ELSE COALESCE((
                  SELECT SUM(CASE WHEN a2.status = 'present' THEN s.duration_minutes ELSE COALESCE(a2.minutes_completed, 0) END)
                    FROM attendance a2 WHERE a2.session_id = s.id AND a2.status IN ('present', 'partial')
                ), 0) / 60 END AS hours,
                ${providerNameSql("s")} AS provided_by_name, NULL AS note, s.created_at,
                s.provided_by_guest_trainer_id AS pb_guest, s.provided_by_external_trainer_id AS pb_external,
                CASE WHEN s.provided_by_guest_trainer_id IS NULL AND s.provided_by_external_trainer_id IS NULL THEN ${providerSupervisorIdSql("s")} END AS pb_supervisor
           FROM sessions s
           LEFT JOIN attendance att ON att.id = (SELECT MAX(a1.id) FROM attendance a1 WHERE a1.session_id = s.id AND a1.student_id = s.student_id)
          WHERE s.student_id = ?
         UNION ALL
         SELECT 'legacy', NULL, th.hour_date, NULL, th.description, 'training', NULL, ROUND(th.hours * 60), NULL, NULL, th.hours,
                sup.full_name, NULL, th.created_at, NULL, NULL, th.supervisor_id
           FROM training_hours th LEFT JOIN supervisors sup ON sup.id = th.supervisor_id WHERE th.student_id = ?
         UNION ALL
         SELECT 'legacy', NULL, sh.hour_date, NULL, sh.description, 'supervision', NULL, ROUND(sh.hours * 60), NULL, NULL, sh.hours,
                sup.full_name, NULL, sh.created_at, NULL, NULL, sh.supervisor_id
           FROM supervision_hours sh LEFT JOIN supervisors sup ON sup.id = sh.supervisor_id WHERE sh.student_id = ?
         UNION ALL
         SELECT 'adjustment', NULL, DATE(tha.created_at), NULL, NULL, tha.hour_type, NULL, NULL, NULL, NULL, tha.hours,
                sup.full_name, tha.reason, tha.created_at, NULL, NULL, tha.added_by
           FROM trainee_hour_adjustments tha LEFT JOIN supervisors sup ON sup.id = tha.added_by WHERE tha.student_id = ?
       ) x
       ORDER BY date DESC, created_at DESC`, Array(4).fill(studentId)
        );
        const { rows: typeRows } = await db.query("SELECT code, label FROM hour_types");
        const typeLabel = new Map(typeRows.map((t) => [t.code, t.label]));
        const detail = await attachToSessionRows(
            db,
            hourRows.map((h) => ({
                source: h.source,
                sessionId: h.session_id == null ? null : Number(h.session_id),
                date: h.date ? String(h.date).slice(0, 10) : null,
                time: h.time ? String(h.time).slice(0, 5) : null,
                title: h.title || null,
                type: h.type,
                typeLabel: typeLabel.get(h.type) || h.type,
                cancelled: h.session_status === "cancelled",
                durationMinutes: h.duration_minutes == null ? null : Number(h.duration_minutes),
                attendance: h.attendance || null,
                minutesAttended: h.minutes_completed == null ? null : Number(h.minutes_completed),
                hours: Math.round(Number(h.hours || 0) * 100) / 100,
                providedByName: h.provided_by_name || null,
                providedByGuestTrainerId: h.pb_guest == null ? null : Number(h.pb_guest),
                providedByExternalTrainerId: h.pb_external == null ? null : Number(h.pb_external),
                providedBySupervisorId: h.pb_supervisor == null ? null : Number(h.pb_supervisor),
                note: h.note || null,
            })),
            (h) => h.sessionId
        );
        const byType = (progress.hoursByType || []).filter((t) => t.code !== "training");
        const otherSum = byType.reduce((s, t) => s + Number(t.hours || 0), 0);
        const hours = {
            total: Math.round(Number(progress.trainingHours || 0) * 100) / 100,
            // 'training' in hoursByType is the grand total (see
            // computeHoursByType); the training-only part is the rest.
            byType: [
                { code: "training", label: typeLabel.get("training") || "Training", hours: Math.round((Number(progress.trainingHours || 0) - otherSum) * 100) / 100 },
                ...byType.map((t) => ({ code: t.code, label: t.label, hours: Math.round(Number(t.hours || 0) * 100) / 100 })),
            ].filter((t) => t.code === "training" || t.hours > 0),
            attendanceRate: progress.attendanceRate,
            trainingSessions: progress.trainingSessions,
            supervisionSessions: progress.supervisionSessions,
            detail,
        };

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
            hours,
            assignments: { total: progress.assignmentsTotal, completed: progress.assignmentsCompleted },
            records: await attachToSessionRows(db, recordRows.map((row) => ({
                ...toRecord(row),
                providedByGuestTrainerId: row.pb_guest == null ? null : Number(row.pb_guest),
                providedByExternalTrainerId: row.pb_external == null ? null : Number(row.pb_external),
                providedBySupervisorId: row.pb_supervisor == null ? null : Number(row.pb_supervisor),
            })), (r) => (["training_session", "supervision_session", "hour_session"].includes(r.recordType) ? r.id : null)),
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

// ---- Training Information (Start Date + Duration) -------------------------
// Read-only on the person's own My Profile (ToT and trainee); the Master
// Trainer sets it for the ToTs and trainees of their own Group, Admin for
// anyone. Expected End Date / Training Status / Year are never stored --
// they are derived from these two on every read, so they follow at once.
//   PATCH /api/master-trainer/trainees/:studentId/training
//   PATCH /api/master-trainer/tots/:totId/training
//   { trainingStartDate: 'YYYY-MM-DD', trainingDurationYears: 1-10 }
function readTrainingBody(body, res) {
    const { trainingStartDate, trainingDurationYears } = body || {};
    if (!isRealDate(trainingStartDate)) {
        res.status(400).json({ error: "Training Start Date must be a valid date (YYYY-MM-DD)", field: "trainingStartDate" });
        return null;
    }
    if (!isValidDurationYears(trainingDurationYears)) {
        res.status(400).json({ error: "Training Duration must be a whole number of years between 1 and 10", field: "trainingDurationYears" });
        return null;
    }
    return { start: String(trainingStartDate).trim(), years: Number(trainingDurationYears) };
}

async function saveTraining(db, { table, id, actorId, before, next }) {
    await db.query(
        `UPDATE ${table} SET training_start_date = ?, training_duration_years = ?, updated_at = NOW() WHERE id = ?`,
        [next.start, next.years, id]
    );
    await db.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'training_info_updated', ?, ?, ?, ?)",
        [
            actorId,
            table,
            id,
            JSON.stringify({ trainingStartDate: before.training_start_date ? String(before.training_start_date).slice(0, 10) : null, trainingDurationYears: before.training_duration_years || null }),
            JSON.stringify({ trainingStartDate: next.start, trainingDurationYears: next.years }),
        ]
    );
}

function trainingResponse(row) {
    return {
        trainingStartDate: row.trainingStartDate ? String(row.trainingStartDate).slice(0, 10) : null,
        trainingDurationYears: row.trainingDurationYears,
        trainingEndDate: row.trainingEndDate,
        trainingStatus: row.trainingStatus,
        trainingYear: row.trainingYear,
    };
}

router.patch(
    "/trainees/:studentId/training",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const studentId = Number(req.params.studentId);
        const before = await loadGroupStudent(db, groupId, studentId, res);
        if (!before) return;
        const next = readTrainingBody(req.body, res);
        if (!next) return;
        await saveTraining(db, { table: "students", id: studentId, actorId: masterTrainerId, before, next });
        const after = await loadGroupStudent(db, groupId, studentId, res);
        res.json(trainingResponse(after));
    })
);

router.patch(
    "/tots/:totId/training",
    asyncRoute(async(req, res, db) => {
        const { groupId, id: masterTrainerId } = req.masterTrainer;
        const totId = Number(req.params.totId);
        const before = await loadGroupTot(db, groupId, totId, res);
        if (!before) return;
        const next = readTrainingBody(req.body, res);
        if (!next) return;
        await saveTraining(db, { table: "supervisors", id: totId, actorId: masterTrainerId, before, next });
        const after = await loadGroupTot(db, groupId, totId, res);
        res.json(trainingResponse(after));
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
                  trainersMode: prepared.topMode,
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
                  trainersMode: prepared.topMode,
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
        // The day's trainers (migration 040) and how they worked that day.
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
            trainersMode: prepared.topMode,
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
        // The day's trainers (migration 040) and how they worked that day.
        const dayContributions = (await loadContributions(db, "tot_occasion", [o.id])).get(Number(o.id)) || [];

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
                contributions: dayContributions,
                trainersMode: inferTrainersMode(dayContributions, o.duration_minutes),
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
        if (!groupId) return noGroupResponse(res, { today: [], upcoming: [], meetings: [], notes: [] });

        // The Group's activities from today on -- same rules as the
        // Dashboard's counts (utils/mtAnalytics.js): an activity belongs to
        // the Group of its TRAINEES (not to whichever Group its trainer is in
        // today), a Group Session day is ONE item however many trainees it
        // has, and a cancelled activity is never listed as upcoming.
        // "Today" is the database's own CURDATE(), used for both the filter
        // and the today/upcoming split so they can never disagree.
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const todayStr = String(todayRows[0].today).slice(0, 10);
        const traineeIds = await mtAnalytics.groupTraineeIds(db, groupId);
        // Step 1: the first 100 activities (one per Group day / single
        // session) with their trainee counts; step 2: their details.
        const { rows: keys } = traineeIds.length
            ? await db.query(
                `SELECT MIN(s.id) AS id, COUNT(*) AS trainees, MIN(s.session_date) AS d, MIN(s.session_time) AS t
                   FROM sessions s
                  WHERE s.student_id IN (?) AND s.session_date >= ? AND s.status <> 'cancelled'
                  GROUP BY COALESCE(s.occasion_id, -s.id)
                  -- Aggregates, not their aliases: MariaDB (production) refuses an
                  -- alias of a group function inside an expression like (t IS NULL).
                  ORDER BY MIN(s.session_date) ASC, (MIN(s.session_time) IS NULL), MIN(s.session_time) ASC, MIN(s.id) ASC
                  LIMIT 100`,
                [traineeIds, todayStr]
            )
            : { rows: [] };
        const countOf = new Map(keys.map((k) => [Number(k.id), Number(k.trainees)]));
        const { rows } = keys.length
            ? await db.query(
                `SELECT s.id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
                  s.duration_minutes, st.full_name AS student_name, sup.full_name AS trainer_name,
                  ${providerNameSql("s")} AS provided_by_name, s.provided_by_guest_trainer_id AS provided_by_guest_id, s.provided_by_external_trainer_id AS provided_by_external_id,
                  s.occasion_id, COALESCE(so.supervisor_id, s.supervisor_id) AS owner_id
                 FROM sessions s
                 JOIN students st ON st.id = s.student_id
                 LEFT JOIN supervisors sup ON sup.id = s.supervisor_id
                 LEFT JOIN session_occasions so ON so.id = s.occasion_id
                WHERE s.id IN (?)
                ORDER BY s.session_date ASC, (s.session_time IS NULL), s.session_time ASC, s.id ASC`,
                [[...countOf.keys()]]
            )
            : { rows: [] };
        const team = new Set(req.masterTrainer.teamIds.map(Number));

        const today = [],
            upcoming = [];
        for (const r of rows) {
            const trainees = countOf.get(Number(r.id)) || 1;
            const item = {
                id: r.id,
                traineeCount: trainees,
                studentName: trainees > 1 ? `${trainees} trainees` : r.student_name,
                trainerName: r.trainer_name,
                // Who actually delivered it (migration 035/038) -- may differ from
                // trainerName (who logged it), including an external Guest Trainer.
                providedByName: r.provided_by_name,
                providedByIsGuest: r.provided_by_guest_id != null,
                providedByExternalTrainerId: r.provided_by_external_id ?? null,
                providedByIsExternal: r.provided_by_external_id != null,
                recordType: r.session_type === "training" ? "training_session" : "supervision_session",
                // The real hour type (training, supervision, or another active
                // type) -- recordType above only knows two.
                sessionType: r.session_type,
                date: String(r.date).slice(0, 10),
                time: r.time,
                durationMinutes: r.duration_minutes,
                title: r.title,
                // What Cancel / Reschedule acts on (PUT /activities/:kind/:id/plan),
                // and whether this account may: only what this Master
                // Trainer's team logged -- a ToT's own stay theirs to change.
                planKind: r.occasion_id != null ? "occasion" : "session",
                planId: r.occasion_id != null ? Number(r.occasion_id) : Number(r.id),
                canPlan: team.has(Number(r.owner_id)),
            };
            (item.date === todayStr ? today : upcoming).push(item);
        }

        // This Master Trainer's Group Sessions for ToTs (logged via Add
        // Session, tot_session_occasions) and single ToT sessions -- one item
        // per day, however many ToTs it has; never a cancelled one. Same
        // scope as the "Group Sessions (ToTs)" list: this account and its
        // co-Master Trainers.
        const { rows: totKeys } = await db.query(
            `SELECT MIN(ts.id) AS id, MIN(ts.occasion_id) AS occasion_id, COUNT(DISTINCT ts.tot_id) AS tots
               FROM tot_training_sessions ts
              WHERE ts.master_trainer_id IN (?) AND ts.session_date >= ? AND ts.status <> 'cancelled'
              GROUP BY COALESCE(ts.occasion_id, -ts.id)
              ORDER BY MIN(ts.session_date) ASC, (MIN(ts.session_time) IS NULL), MIN(ts.session_time) ASC, MIN(ts.id) ASC
              LIMIT 100`,
            [req.masterTrainer.teamIds, todayStr]
        );
        const totCount = new Map(totKeys.map((k) => [Number(k.id), Number(k.tots)]));
        const { rows: totRows } = totKeys.length
            ? await db.query(
                `SELECT ts.id, ts.occasion_id, ts.title, ts.session_date AS date, ts.session_time AS time, ts.duration_minutes,
                        tot.full_name AS tot_name, mt.full_name AS trainer_name,
                        ${providerNameSql("ts", "master_trainer_id")} AS provided_by_name,
                        ts.provided_by_guest_trainer_id AS provided_by_guest_id, ts.provided_by_external_trainer_id AS provided_by_external_id
                   FROM tot_training_sessions ts
                   JOIN supervisors tot ON tot.id = ts.tot_id
                   LEFT JOIN supervisors mt ON mt.id = ts.master_trainer_id
                  WHERE ts.id IN (?)`,
                [[...totCount.keys()]]
            )
            : { rows: [] };
        const totToday = [],
            totUpcoming = [];
        for (const r of totRows) {
            const n = totCount.get(Number(r.id)) || 1;
            const item = {
                id: r.id,
                forTots: true,
                traineeCount: n,
                studentName: r.occasion_id != null ? `${n} ToT${n === 1 ? "" : "s"}` : r.tot_name,
                trainerName: r.trainer_name,
                providedByName: r.provided_by_name,
                providedByIsGuest: r.provided_by_guest_id != null,
                providedByExternalTrainerId: r.provided_by_external_id ?? null,
                providedByIsExternal: r.provided_by_external_id != null,
                recordType: "tot_session",
                sessionType: "tot_training",
                date: String(r.date).slice(0, 10),
                time: r.time,
                durationMinutes: r.duration_minutes,
                title: r.title,
                planKind: r.occasion_id != null ? "tot_occasion" : "tot_session",
                planId: r.occasion_id != null ? Number(r.occasion_id) : Number(r.id),
                canPlan: true,
            };
            (item.date === todayStr ? totToday : totUpcoming).push(item);
        }
        const withTotTrainers = (list) =>
            attachContributions(db, list, (x) => [x.planKind, x.planId]);
        // A day with several trainers (migration 040) names all of them.
        // Plus the Group's Meetings and Calendar notes from today on, with the
        // same visibility as GET /meetings and GET /calendar-events below.
        const extras = await upcomingExtras(db, {
            meetingsWhere: "m.supervisor_id IN (SELECT id FROM supervisors WHERE group_id = ?)",
            meetingsParams: [groupId],
            notesWhere: "ce.owner_id IN (SELECT id FROM supervisors WHERE group_id = ?)",
            notesParams: [groupId],
        });
        // Trainee activities and ToT sessions together, in date and time
        // order (an activity with no time goes after the timed ones of its day).
        const byWhen = (a, b) =>
            a.date.localeCompare(b.date) ||
            (a.time == null) - (b.time == null) ||
            String(a.time || "").localeCompare(String(b.time || "")) ||
            Number(a.id) - Number(b.id);
        const todayAll = [...(await attachToSessionRows(db, today, (x) => x.id)), ...(await withTotTrainers(totToday))].sort(byWhen);
        const upcomingAll = [
            ...(await attachToSessionRows(db, upcoming.slice(0, 15), (x) => x.id)),
            ...(await withTotTrainers(totUpcoming.slice(0, 15))),
        ].sort(byWhen).slice(0, 15);
        res.json({
            today: todayAll,
            upcoming: upcomingAll,
            meetings: extras.meetings,
            notes: extras.notes,
            todayDate: extras.today,
        });
    })
);

// GET /api/master-trainer/sessions?status=&from=&to= — full activities overview
// (completed/upcoming/cancelled), unlike /schedule which only ever shows
// today+upcoming. Same rules as /schedule and the Dashboard's counts
// (utils/mtAnalytics.js): an activity belongs to the Group of its TRAINEES,
// and a Group Session day is ONE row however many trainees it has. This
// list used to return one row per trainee row -- 2 Group Sessions of 9
// trainees showed 18 rows while the Dashboard said 2 -- and picked rows by
// the Group of whoever logged them.
// A Group Session day's status: completed if any of its trainee rows is
// completed; otherwise scheduled if any is scheduled; otherwise cancelled
// (the same rule as mtAnalytics.loadActivities).
router.get(
    "/sessions",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { sessions: [] });

        const { status, from, to } = req.query;
        const traineeIds = await mtAnalytics.groupTraineeIds(db, groupId);
        if (!traineeIds.length) return res.json({ sessions: [] });

        const statusSql = `CASE WHEN SUM(s.status = 'completed') > 0 THEN 'completed'
                                WHEN SUM(s.status = 'scheduled') > 0 THEN 'scheduled'
                                ELSE 'cancelled' END`;
        const clauses = ["s.student_id IN (?)"];
        const params = [traineeIds];
        if (from) {
            clauses.push("s.session_date >= ?");
            params.push(from);
        }
        if (to) {
            clauses.push("s.session_date <= ?");
            params.push(to);
        }
        let having = "";
        if (status && ["scheduled", "completed", "cancelled"].includes(status)) {
            // The full expression, not its alias (MariaDB, see /schedule).
            having = `HAVING (${statusSql}) = ?`;
            params.push(status);
        }
        // Step 1: one key per activity (a Group Session day once) with its
        // trainee count and status; step 2: the details of one row of each.
        const { rows: keys } = await db.query(
            `SELECT MIN(s.id) AS id, COUNT(*) AS trainees, ${statusSql} AS status
               FROM sessions s
              WHERE ${clauses.join(" AND ")}
              GROUP BY COALESCE(s.occasion_id, -s.id)
              ${having}
              ORDER BY MIN(s.session_date) DESC, (MIN(s.session_time) IS NULL), MIN(s.session_time) DESC, MIN(s.id) DESC
              LIMIT 300`,
            params
        );
        if (!keys.length) return res.json({ sessions: [] });
        const keyOf = new Map(keys.map((k) => [Number(k.id), { trainees: Number(k.trainees), status: k.status }]));

        const { rows } = await db.query(
            `SELECT s.id, s.occasion_id, s.session_type, s.title, s.session_date AS date, s.session_time AS time,
              s.duration_minutes, s.location, s.notes,
              st.full_name AS student_name, sup.id AS tot_id, sup.full_name AS trainer_name,
              ${providerNameSql("s")} AS provided_by_name, s.provided_by_guest_trainer_id AS provided_by_guest_id, s.provided_by_external_trainer_id AS provided_by_external_id,
              COALESCE(so.supervisor_id, s.supervisor_id) AS owner_id
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       LEFT JOIN supervisors sup ON sup.id = s.supervisor_id
       LEFT JOIN session_occasions so ON so.id = s.occasion_id
       WHERE s.id IN (?)
       ORDER BY s.session_date DESC, (s.session_time IS NULL), s.session_time DESC, s.id DESC`,
            [[...keyOf.keys()]]
        );
        const team = new Set(req.masterTrainer.teamIds.map(Number));

        // A Group Session day's trainees (this Group's only), so searching
        // the list for a trainee still finds the Group days they were in.
        const occIds = [...new Set(rows.filter((r) => r.occasion_id != null).map((r) => Number(r.occasion_id)))];
        const namesOf = new Map();
        if (occIds.length) {
            const { rows: names } = await db.query(
                `SELECT s.occasion_id, st.full_name
                   FROM sessions s JOIN students st ON st.id = s.student_id
                  WHERE s.occasion_id IN (?) AND s.student_id IN (?)
                  ORDER BY st.full_name`,
                [occIds, traineeIds]
            );
            for (const n of names) {
                const k = Number(n.occasion_id);
                if (!namesOf.has(k)) namesOf.set(k, []);
                namesOf.get(k).push(n.full_name);
            }
        }

        res.json({
            sessions: await attachToSessionRows(db, rows.map((r) => {
                const k = keyOf.get(Number(r.id));
                const isGroupDay = r.occasion_id != null;
                return {
                    id: r.id,
                    occasionId: isGroupDay ? Number(r.occasion_id) : null,
                    traineeCount: k.trainees,
                    recordType: r.session_type === "training" ? "training_session" : "supervision_session",
                    title: r.title,
                    date: r.date,
                    time: r.time,
                    durationMinutes: r.duration_minutes,
                    location: r.location,
                    notes: r.notes,
                    status: k.status,
                    studentName: isGroupDay && k.trainees > 1 ? `${k.trainees} trainees` : r.student_name,
                    traineeNames: isGroupDay ? namesOf.get(Number(r.occasion_id)) || [] : [r.student_name],
                    totId: r.tot_id,
                    trainerName: r.trainer_name,
                    // Who actually delivered it (migration 035/038) -- may differ from
                    // trainerName (who logged it), including an external Guest Trainer.
                    providedByName: r.provided_by_name,
                    providedByIsGuest: r.provided_by_guest_id != null,
                    providedByExternalTrainerId: r.provided_by_external_id ?? null,
                    providedByIsExternal: r.provided_by_external_id != null,
                    // Cancel / Reschedule / Restore (PUT /activities/:kind/:id/plan):
                    // only what this Master Trainer's team logged.
                    planKind: isGroupDay ? "occasion" : "session",
                    planId: isGroupDay ? Number(r.occasion_id) : Number(r.id),
                    canPlan: team.has(Number(r.owner_id)),
                };
            }), (x) => x.id),
        });
    })
);

// PUT /api/master-trainer/activities/:kind/:id/plan
//   { action: "cancel" | "restore" | "reschedule", date?, time? }
// kind: session | occasion (the Group's trainee activities) or
// tot_session | tot_occasion (this Master Trainer's sessions for ToTs).
// Only what this account or a co-Master Trainer of the Group logged -- a
// ToT's own activities stay theirs to change (utils/activityPlan.js).
router.put(
    "/activities/:kind/:id/plan",
    asyncRoute(async (req, res, db) => {
        const { action, date, time } = req.body || {};
        const result = await planActivity(db, {
            kind: req.params.kind,
            id: req.params.id,
            ownerIds: req.masterTrainer.teamIds,
            actorId: req.masterTrainer.id,
            action,
            date,
            time,
        });
        if (result.error) return res.status(result.status).json({ error: result.error });
        res.json({ activity: result.activity });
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
            `SELECT a.id, a.batch_id, a.supervisor_id, a.created_at, a.title, a.due_date, a.status, a.max_score,
              st.full_name AS student_name, sup.id AS tot_id, sup.full_name AS trainer_name,
              sub.status AS latest_status, sub.submitted_at AS latest_submitted_at,
              CURDATE() AS today
       FROM assignments a
       JOIN students st ON st.id = a.student_id
       JOIN supervisors sup ON sup.id = a.supervisor_id
       LEFT JOIN assignment_submissions sub ON sub.id = (
         SELECT id FROM assignment_submissions WHERE assignment_id = a.id ORDER BY submitted_at DESC, id DESC LIMIT 1)
       WHERE ${clauses.join(" AND ")}
       ORDER BY a.due_date ASC
       LIMIT 2000`,
            params
        );

        // CURDATE(), not Node's new Date().toISOString() (UTC-based, so this
        // "overdue" boundary silently drifted a day during the local/UTC gap
        // every day -- same bug class as /schedule above).
        const todayStr = rows.length ? String(rows[0].today) : (await db.query("SELECT CURDATE() AS today")).rows[0].today;
        // One status rule for every screen (utils/assignmentLifecycle.js).
        // `status` keeps its old values for this table (completed = graded
        // or marked complete, submitted = awaiting review or returned);
        // `state` is the full lifecycle state.
        const assignments = rows.map((r) => {
            const st = recipientState({ dueDate: r.due_date, assignmentStatus: r.status, latestStatus: r.latest_status, latestSubmittedAt: r.latest_submitted_at }, todayStr);
            const legacyStatus = st.status === "graded" || st.status === "completed" ? "completed" : st.status === "returned" ? "submitted" : st.status;
            return {
                id: r.id,
                batchId: r.batch_id || null,
                title: r.title,
                dueDate: r.due_date,
                maxScore: r.max_score,
                status: legacyStatus,
                state: st.status,
                late: st.late,
                hasAttempt: st.hasAttempt,
                studentName: r.student_name,
                totId: r.tot_id,
                trainerName: r.trainer_name,
            };
        });
        const filtered = req.query.status
            ? assignments.filter((a) => a.status === req.query.status || a.state === req.query.status)
            : assignments;
        const c = summarize(assignments.map((a) => ({ status: a.state, late: a.late, hasAttempt: a.hasAttempt })));
        const completed = c.graded + c.completed;
        const assignmentCount = countAssignments(rows);

        res.json({
            assignments: filtered,
            summary: {
                // `total` was always the number of recipient rows (one per
                // trainee); kept for compatibility, now named alongside the
                // distinct-assignment count so the two are never confused.
                total: assignments.length,
                recipients: assignments.length,
                assignments: assignmentCount,
                completed,
                overdue: c.overdue,
                pending: assignments.length - completed - c.overdue,
                submitted: c.submitted,
                notSubmitted: c.notSubmitted,
                completionRatePct: assignments.length > 0 ? Math.round((completed / assignments.length) * 1000) / 10 : null,
            },
        });
    })
);

// GET /api/master-trainer/assignment-overview?page=&pageSize=&q=&state=&creatorId=
// Group-wide, read-only, one entry per ASSIGNMENT with its recipient counts
// (utils/assignmentOverview.js). Same scope as /assignments above: every
// trainee assignment created by any trainer of the caller's Group.
const MT_ASG_SCOPE = "sup.group_id = ? AND a.student_id IS NOT NULL";
router.get(
    "/assignment-overview",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const query = parseOverviewQuery(req.query);
        if (query.error) return res.status(400).json({ error: query.error });
        if (!groupId) return noGroupResponse(res, { totals: null, assignments: [], total: 0, page: 1, pages: 1, pageSize: query.pageSize });
        res.json(await buildOverview(db, { scopeSql: MT_ASG_SCOPE, scopeParams: [groupId], query }));
    })
);

// GET /api/master-trainer/assignment-overview/:key/recipients?state=&q=
router.get(
    "/assignment-overview/:key/recipients",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.status(404).json({ error: "Assignment not found" });
        const state = req.query.state ? String(req.query.state) : "";
        if (state && !STATUSES.includes(state)) return res.status(400).json({ error: "Unknown state" });
        const out = await loadRecipients(db, {
            scopeSql: MT_ASG_SCOPE,
            scopeParams: [groupId],
            key: req.params.key,
            state,
            search: req.query.q ? String(req.query.q).trim().toLowerCase().slice(0, 200) : "",
        });
        if (!out) return res.status(404).json({ error: "Assignment not found" });
        res.json(out);
    })
);

// GET /api/master-trainer/needs-attention
//   ?category=overdue_assignment|low_attendance|tot_inactive|unmarked_session
//   &severity=high|medium|low &search=text &page=1 &pageSize=25 (max 100)
// Every rule lives in utils/mtNeedsAttention.js (shared with the Weekly
// Report). Alerts are computed live, never stored, so a resolved issue is
// gone on the next load. counts.* are over all of the Group's alerts; total
// and items are after the filters. Always the caller's own Group.
router.get(
    "/needs-attention",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const f = mtNeedsAttention.parseQuery(req.query);
        if (f.error) return res.status(400).json({ error: f.error });
        const rules = mtNeedsAttention.RULES;
        if (!groupId) {
            return noGroupResponse(res, { noGroup: true, items: [], total: 0, page: 1, pageSize: f.pageSize, pages: 1, counts: { high: 0, medium: 0, low: 0 }, byCategory: {}, allTotal: 0, rules, today: null });
        }
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const today = String(todayRows[0].today).slice(0, 10);
        const { items } = await mtNeedsAttention.computeNeedsAttention(db, { groupId, today });
        const counts = mtNeedsAttention.countBy(items);
        const view = mtNeedsAttention.pageOf(items, f);
        res.json({
            today,
            rules,
            allTotal: items.length,
            counts: counts.severity,
            byCategory: counts.category,
            filters: { category: f.category, severity: f.severity, search: f.search },
            ...view,
        });
    })
);

// GET /api/master-trainer/analytics?preset=week|lastweek|month|lastmonth|year|all
//                                  or ?from=YYYY-MM-DD&to=YYYY-MM-DD
// The Analytics page: this Master Trainer's Group's training activities,
// attendance, assignments, a trend over the period and a per-trainer
// comparison. Every figure is aggregated on the server -- see
// utils/mtAnalytics.js for the exact definition of each one. The Group is
// always the caller's own (req.masterTrainer.groupId); nothing in the
// request can point it at another Group. Invalid dates -> 400.
router.get(
    "/analytics",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const today = String(todayRows[0].today).slice(0, 10);
        if (!groupId) {
            return res.json({ noGroup: true, range: null, activities: null, attendance: null, assignments: null, trend: null, trainers: [] });
        }
        const range = await resolveAnalyticsRange(db, groupId, req.query, today);
        if (range.error) return res.status(400).json({ error: range.error });

        // On the request's own connection: taking extra pool connections
        // while a request already holds one deadlocked the pool under load.
        const data = await groupAnalytics(db, { groupId, from: range.from, to: range.to, today });
        data.range.preset = range.preset;
        // Beside "Scheduled" (which stays the trainees' activities): the
        // Group's meetings and Calendar notes still ahead in this period,
        // from today (or the period's start, if later) to its end. Same
        // visibility as the Meetings page and the Calendar; a meeting sent
        // to every ToT counts once, a cancelled one (057) not at all.
        const aheadFrom = range.from > today ? range.from : today;
        let aheadMeetings = 0;
        let aheadNotes = 0;
        if (aheadFrom <= range.to) {
            const live = await meetingStatus.notCancelledSql(db, "m");
            const { rows: mRows } = await db.query(
                `SELECT COUNT(*) AS n FROM (
                   SELECT m.supervisor_id, m.title, m.scheduled_at
                     FROM meetings m JOIN supervisors sup ON sup.id = m.supervisor_id
                    WHERE sup.group_id = ? AND ${live} AND m.scheduled_at IS NOT NULL
                      AND m.scheduled_at >= ? AND m.scheduled_at < DATE_ADD(?, INTERVAL 1 DAY)
                    GROUP BY m.supervisor_id, m.title, m.scheduled_at) x`,
                [groupId, aheadFrom, range.to]
            );
            const { rows: nRows } = await db.query(
                `SELECT COUNT(*) AS n FROM calendar_events ce
                  WHERE ce.owner_id IN (SELECT id FROM supervisors WHERE group_id = ?)
                    AND ce.event_date >= ? AND ce.event_date <= ?`,
                [groupId, aheadFrom, range.to]
            );
            aheadMeetings = Number(mRows[0].n);
            aheadNotes = Number(nRows[0].n);
        }
        data.ahead = { from: aheadFrom, to: range.to, meetings: aheadMeetings, notes: aheadNotes };
        res.json({
            ...data,
            // Older field names, kept so a page loaded before this release
            // keeps working until it is refreshed.
            sessionsCompleted: data.activities.completed,
            sessionsScheduled: data.activities.upcoming + data.activities.notMarked,
            sessionsCancelled: data.activities.cancelled,
            assignmentsTotal: data.assignments.recipients,
            assignmentsCompleted: data.assignments.completed,
            attendanceRatePct: data.attendance.ratePct,
            completionRatePct: data.assignments.completionRatePct,
            dailySessionsCompleted: data.trend.buckets.map((b) => ({ date: b.start, count: b.completed })),
            totComparison: data.trainers.map((t) => ({ id: t.id, fullName: t.name, sessionsCompleted: t.activitiesDelivered, assignmentsTotal: t.assignmentRecipients, assignmentsCompleted: t.assignmentsCompleted, completionRatePct: t.assignmentCompletionPct, attendanceRatePct: null })),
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

// Monthly since 2026-12-13: the Group report covers one calendar month
// (1st -> last day). The URLs keep "weekly" and `?week=` so nothing else
// has to move; `?week=` takes any day of the wanted month.
//
// GET /api/master-trainer/reports/weekly/history — last N months with a
// lightweight activity count each, to populate the report picker without
// fetching every month's full report.
router.get(
    "/reports/weekly/history",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { weeks: [] });

        const monthsBack = Math.min(Number(req.query.count) || 6, 24);
        const { monthStart: current } = await getCurrentMonth(db);
        const weeks = listRecentMonths(current, monthsBack).map((m) => ({
            week: m.start,
            start: m.start,
            end: m.end,
            label: m.label,
            isCurrent: m.start === current,
        }));

        // Training activities per month -- the same count as that month's
        // report and as Analytics (utils/mtAnalytics.js): a Group session
        // once, in the Group of its trainees.
        const perWeek = await mtAnalytics.activitiesPerPeriod(db, { groupId, periods: weeks });
        weeks.forEach((w) => {
            w.sessionsCount = perWeek.get(w.start) || 0;
        });

        res.json({ weeks });
    })
);

// GET /api/master-trainer/reports/weekly?week=2026-12-01 — full report for
// one calendar month (any day of it; defaults to the current month).
router.get(
    "/reports/weekly",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        const emptyShape = {
            week: null, range: null, executiveSummary: null, sessions: [], totPerformance: [],
            traineeProgress: [], materials: [], milestonesAchieved: [], recommendations: [],
        };
        if (!groupId) return noGroupResponse(res, emptyShape);

        const { monthStart, monthEnd } = await resolveMonth(db, req.query.week);
        const week = monthStart;
        const start = monthStart;
        const end = monthEnd; // inclusive last day
        const startDT = `${start} 00:00:00`;
        const endDT = `${end} 23:59:59`;

        // ---- Executive summary --------------------------------------------
        // Activities, attendance and assignments come from the same shared
        // service as Analytics and the Dashboard (utils/mtAnalytics.js), so
        // a week shows the same numbers on all three pages.
        const { rows: todayRows } = await db.query("SELECT CURDATE() AS today");
        const today = String(todayRows[0].today).slice(0, 10);
        const [weekActs, weekAttendance, weekAssignments] = await Promise.all([
            mtAnalytics.loadActivities(db, { groupId, from: start, to: end }),
            mtAnalytics.attendanceSummary(db, { groupId, from: start, to: end, today }),
            mtAnalytics.assignmentSummary(db, { groupId, from: start, to: end, today }),
        ]);
        const weekActivities = mtAnalytics.summarizeActivities(weekActs, today);

        const { rows: summaryRows } = await db.query(
            `SELECT
        (SELECT COUNT(*) FROM students st JOIN user_credentials uc ON uc.id = st.id
           WHERE st.group_id = ? AND uc.status = 'active') AS active_trainees,
        (SELECT COUNT(*) FROM learning_materials lm JOIN supervisors sup ON sup.id = lm.supervisor_id
           WHERE sup.group_id = ? AND lm.material_type != 'book' AND lm.visibility <> 'training_team' AND lm.created_at BETWEEN ? AND ?) AS materials_added,
        (SELECT COUNT(*) FROM trainee_milestone_progress tmp JOIN students st ON st.id = tmp.student_id
           WHERE st.group_id = ? AND tmp.status = 'completed' AND tmp.completed_at BETWEEN ? AND ?) AS milestones_achieved`,
            [
                groupId,
                groupId, startDT, endDT,
                groupId, startDT, endDT,
            ]
        );
        const sm = summaryRows[0];

        // ---- Recommendations (current needs-attention state -- see the
        // route's own comment for why this isn't recomputed historically). --
        const attention = await mtNeedsAttention.computeNeedsAttention(db, { groupId, today });
        const attentionItems = attention.items;

        // ---- Training activities this week: one item per activity (a Group
        // session once, with its number of trainees), not one per trainee.
        const sessions = await mtAnalytics.activityDetails(db, weekActs);

        // ---- Trainer performance this week -------------------------------
        // Every trainer of the Group, credited exactly like Analytics'
        // Trainers table: an activity counts for its own trainer and for
        // every trainer of a multi-trainer day, once each.
        //   sessionsCompleted = completed activities they delivered
        //   sessionsTotal     = their activities this week that weren't cancelled
        const weekCredits = await mtAnalytics.creditTrainers(db, weekActs);
        const weekTrainers = await mtAnalytics.trainerTable(db, { groupId, credits: weekCredits, bySender: weekAssignments.bySender, membersOnly: true });
        const totPerformance = weekTrainers.map((t) => ({
            id: t.id,
            fullName: t.name,
            isMasterTrainer: t.isMasterTrainer,
            sessionsCompleted: t.activitiesDelivered,
            sessionsTotal: t.activitiesPlanned,
            outstandingItems: attentionItems.filter((i) => i.entityType === "trainer" && i.entityId === t.id).map((i) => i.detail),
        }));

        // ---- Materials added this week --------------------------------
        const { rows: materialRows } = await db.query(
            `SELECT lm.id, lm.title, lm.material_type, lm.created_at, sup.full_name AS trainer_name
       FROM learning_materials lm JOIN supervisors sup ON sup.id = lm.supervisor_id
       WHERE sup.group_id = ? AND lm.material_type != 'book' AND lm.visibility <> 'training_team' AND lm.created_at BETWEEN ? AND ?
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
        // The same two per-trainee figures as before (all-time completion
        // and attendance rates), read as two grouped queries over the
        // Group's trainee ids instead of two subqueries per trainee -- 500
        // subqueries for a 250-trainee Group took 1.3 s.
        const { rows: traineeList } = await db.query("SELECT id, full_name FROM students WHERE group_id = ? ORDER BY full_name", [groupId]);
        const traineeIds = traineeList.length ? traineeList.map((t) => t.id) : [0];
        const [{ rows: completionRows }, { rows: attendanceRows }] = await Promise.all([
            db.query(
                `SELECT student_id, ROUND(100 * SUM(status = 'completed') / COUNT(*), 1) AS pct
                   FROM assignments WHERE student_id IN (?) GROUP BY student_id`, [traineeIds]
            ),
            db.query(
                `SELECT student_id, ROUND(100 * SUM(status IN ('present', 'partial')) / COUNT(*), 1) AS pct
                   FROM attendance WHERE student_id IN (?) GROUP BY student_id`, [traineeIds]
            ),
        ]);
        const completionOf = new Map(completionRows.map((r) => [Number(r.student_id), Number(r.pct)]));
        const attendanceOf = new Map(attendanceRows.map((r) => [Number(r.student_id), Number(r.pct)]));
        const traineeRows = traineeList.map((t) => ({
            id: t.id,
            full_name: t.full_name,
            completion_pct: completionOf.has(Number(t.id)) ? completionOf.get(Number(t.id)) : null,
            attendance_rate: attendanceOf.has(Number(t.id)) ? attendanceOf.get(Number(t.id)) : null,
        }));
        const milestoneNamesByStudent = {};
        milestoneRows.forEach((m) => {
            (milestoneNamesByStudent[m.student_name] = milestoneNamesByStudent[m.student_name] || []).push(m.milestone_name);
        });
        const traineeProgress = traineeRows.map((s) => {
            // A Group session's unmarked day is one alert for all its
            // trainees, so each trainee's share comes from unmarkedByTrainee.
            const issues = attentionItems.filter((i) => i.studentId === Number(s.id) && i.ruleId !== "unmarked_session").map((i) => i.detail);
            const unmarked = attention.unmarkedByTrainee.get(Number(s.id)) || 0;
            if (unmarked) issues.push(unmarked === 1 ? "1 training activity was never marked completed or cancelled" : `${unmarked} training activities were never marked completed or cancelled`);
            const achievedThisWeek = milestoneNamesByStudent[s.full_name];
            let bucket, reason;
            if (issues.length) {
                bucket = "needs_attention";
                reason = issues.join("; ");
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
            period: "month",
            range: { start, end },
            executiveSummary: {
                sessionsTotal: weekActivities.total,
                sessionsCompleted: weekActivities.completed,
                sessionsCancelled: weekActivities.cancelled,
                sessionsUpcoming: weekActivities.upcoming,
                sessionsNotMarked: weekActivities.notMarked,
                activeTrainees: Number(sm.active_trainees),
                attendanceRatePct: weekAttendance.ratePct,
                assignmentsCompleted: weekAssignments.totals.completed,
                assignmentRecipients: weekAssignments.totals.recipients,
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

// GET /api/master-trainer/milestones?search=&page=&pageSize=&stageId=&status=
// Where this Master Trainer's Group stands on each Admin-defined stage:
// per-stage completed / in progress / not started, a summary, and one page
// of trainees with their status on every stage (utils/mtMilestones.js).
// Read-only -- ToTs mark progress (routes/supervisor.js). The Group is
// always the caller's own; nothing in the request can point at another.
router.get(
    "/milestones",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ noGroup: true, stages: [], milestones: [], traineeCount: 0, summary: null, trainees: { total: 0, page: 1, pageSize: 25, pages: 1, items: [] } });

        const q = req.query;
        const search = q.search != null ? String(q.search).slice(0, 100) : "";
        const page = q.page != null ? Number(q.page) : 1;
        const pageSize = q.pageSize != null ? Number(q.pageSize) : 25;
        if (!Number.isInteger(page) || page < 1) return res.status(400).json({ error: "page must be a whole number from 1" });
        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return res.status(400).json({ error: "pageSize must be a whole number from 1 to 100" });
        let stageId = null;
        let status = null;
        if (q.stageId != null || q.status != null) {
            stageId = Number(q.stageId);
            status = String(q.status || "");
            if (!Number.isInteger(stageId) || stageId < 1) return res.status(400).json({ error: "Invalid stage" });
            if (!mtMilestones.STATUSES.includes(status)) return res.status(400).json({ error: "status must be not_started, in_progress or completed" });
        }
        res.json(await mtMilestones.groupMilestoneOverview(db, { groupId, search, page, pageSize, stageId, status }));
    })
);

// ---- Program Plan (migration 053) -------------------------------------------
// What each year of the 4-year program requires (utils/programPlan.js): one
// plan for the Group's trainees and one for its ToTs, set by the Group's
// Master Trainer(s); progress comes from the hours already logged. Always
// the caller's own Group -- copying reads only another Group this same
// person leads (their own Group accounts).

function planAudience(v) {
    return programPlan.AUDIENCES.includes(String(v)) ? String(v) : null;
}
function planYear(v) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= programPlan.YEARS ? n : null;
}
const PLAN_NOT_READY = { supported: false, error: "The Program Plan needs a site update (migration 053)." };

// GET /api/master-trainer/program-plan?audience=trainee|tot
router.get(
    "/program-plan",
    asyncRoute(async (req, res, db) => {
        const audience = planAudience(req.query.audience || "trainee");
        if (!audience) return res.status(400).json({ error: "audience must be trainee or tot" });
        if (!(await programPlan.hasPlanTable(db))) return res.json(PLAN_NOT_READY);
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ supported: true, noGroup: true, years: [], hourKinds: [], otherGroups: [] });
        const plan = await programPlan.loadPlan(db, groupId, audience);
        const used = plan.years.flatMap((y) => y.items.map((i) => i.hourKind));
        const accounts = await accountsOf(db, req.masterTrainer.id);
        const { rows: g } = await db.query("SELECT name FROM trainer_groups WHERE id = ?", [groupId]);
        res.set("Cache-Control", "no-store");
        res.json({
            supported: true,
            audience,
            groupId,
            groupName: g.length ? g[0].name : null,
            yearShare: programPlan.YEAR_SHARE,
            maxItemsPerYear: programPlan.MAX_ITEMS_PER_YEAR,
            years: plan.years,
            hourKinds: await programPlan.hourKinds(db, audience, used),
            otherGroups: accounts.filter((a) => a.groupId && a.groupId !== Number(groupId)).map((a) => ({ groupId: a.groupId, groupName: a.groupName })),
        });
    })
);

// GET /api/master-trainer/program-plan/copy-source?audience=&groupId= -- the
// plan of another Group this person leads, to copy from (read only).
router.get(
    "/program-plan/copy-source",
    asyncRoute(async (req, res, db) => {
        const audience = planAudience(req.query.audience);
        const fromGroup = Number(req.query.groupId);
        if (!audience || !Number.isInteger(fromGroup) || fromGroup < 1) return res.status(400).json({ error: "audience and groupId are required" });
        if (!(await programPlan.hasPlanTable(db))) return res.json(PLAN_NOT_READY);
        const accounts = await accountsOf(db, req.masterTrainer.id);
        if (!accounts.some((a) => a.groupId === fromGroup)) return res.status(404).json({ error: "Group not found" });
        res.json({ years: (await programPlan.loadPlan(db, fromGroup, audience)).years });
    })
);

// PUT /api/master-trainer/program-plan/:audience/:year
//   { items: [{ id?, title, hourKind, requiredHours }], baseVersion }
router.put(
    "/program-plan/:audience/:year",
    asyncRoute(async (req, res, db) => {
        const audience = planAudience(req.params.audience);
        const year = planYear(req.params.year);
        if (!audience || !year) return res.status(400).json({ error: "Unknown plan or year" });
        if (!(await programPlan.hasPlanTable(db))) return res.status(503).json(PLAN_NOT_READY);
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.status(400).json({ error: "You are not leading a Group yet" });
        const body = req.body || {};
        const r = await programPlan.saveYear(db, {
            groupId: Number(groupId),
            audience,
            year,
            items: body.items,
            baseVersion: body.baseVersion == null ? null : String(body.baseVersion),
            userId: req.user.id,
        });
        res.status(r.status).json(r.body);
    })
);

// POST /api/master-trainer/program-plan/:audience/:year/preview { items }
// -- "what if": the Group's progress on this year with these requirements,
// before saving. Saves nothing.
router.post(
    "/program-plan/:audience/:year/preview",
    asyncRoute(async (req, res, db) => {
        const audience = planAudience(req.params.audience);
        const year = planYear(req.params.year);
        if (!audience || !year) return res.status(400).json({ error: "Unknown plan or year" });
        if (!(await programPlan.hasPlanTable(db))) return res.status(503).json(PLAN_NOT_READY);
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.status(400).json({ error: "You are not leading a Group yet" });
        const plan = await programPlan.loadPlan(db, groupId, audience);
        const kinds = await programPlan.hourKinds(db, audience, plan.years[year - 1].items.map((i) => i.hourKind));
        const v = programPlan.validateItems((req.body || {}).items, kinds.map((k) => k.code));
        if (v.errors) return res.status(400).json({ error: "Please fix the marked rows", errors: v.errors });
        plan.years[year - 1] = { year, items: v.items.map((it, i) => ({ ...it, id: it.id || -(i + 1), year })) };
        const g = await programPlan.groupProgress(db, groupId, audience, { plan });
        res.json({ year, people: g.summary.people, ...g.summary.byYear[year - 1] });
    })
);

// GET /api/master-trainer/program-plan/progress?audience=&search=&status=&page=&pageSize=
router.get(
    "/program-plan/progress",
    asyncRoute(async (req, res, db) => {
        const audience = planAudience(req.query.audience || "trainee");
        if (!audience) return res.status(400).json({ error: "audience must be trainee or tot" });
        if (!(await programPlan.hasPlanTable(db))) return res.json(PLAN_NOT_READY);
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.json({ supported: true, noGroup: true, planned: false, summary: null, total: 0, page: 1, pages: 1, items: [] });
        const page = req.query.page != null ? Number(req.query.page) : 1;
        const pageSize = req.query.pageSize != null ? Number(req.query.pageSize) : 25;
        if (!Number.isInteger(page) || page < 1) return res.status(400).json({ error: "page must be a whole number from 1" });
        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return res.status(400).json({ error: "pageSize must be a whole number from 1 to 100" });
        const status = req.query.status ? String(req.query.status) : "";
        if (status && !["completed", "on_track", "behind", "not_started", "no_plan"].includes(status)) return res.status(400).json({ error: "Unknown status" });
        const search = req.query.search ? String(req.query.search).trim().toLocaleLowerCase().slice(0, 100) : "";
        const g = await programPlan.groupProgress(db, groupId, audience);
        const filtered = g.people.filter((p) => (!status || (p.counted && p.status === status)) && (!search || String(p.name || "").toLocaleLowerCase().includes(search)));
        const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
        const items = filtered.slice((page - 1) * pageSize, page * pageSize).map((p) => ({
            ...p,
            years: p.years.map((y) => ({ year: y.year, set: y.set, pct: y.pct })),
        }));
        const counted = g.people.filter((p) => p.counted);
        // The pace map: everyone counted who has a start date (time through
        // the plan vs progress), whatever the page or filter below shows.
        const pace = counted
            .filter((p) => p.expectedPct != null)
            .map((p) => ({ id: p.id, name: p.name, overallPct: p.overallPct, expectedPct: p.expectedPct, status: p.status, currentYear: p.currentYear }));
        // Needs attention: the furthest behind first, with the hours they miss.
        const attention = counted
            .filter((p) => p.status === "behind")
            .sort((a, b) => b.gap - a.gap || String(a.name).localeCompare(String(b.name)))
            .slice(0, 5)
            .map((p) => ({ id: p.id, name: p.name, gap: p.gap, overallPct: p.overallPct, expectedPct: p.expectedPct, currentYear: p.currentYear, need: p.need }));
        const plan = await programPlan.loadPlan(db, groupId, audience);
        const kinds = await programPlan.hourKinds(db, audience, plan.years.flatMap((y) => y.items.map((i) => i.hourKind)));
        res.set("Cache-Control", "no-store");
        res.json({ supported: true, audience, planned: g.planned, today: g.today, summary: g.summary, hourKinds: kinds, pace, behindTotal: counted.filter((p) => p.status === "behind").length, attention, total: filtered.length, page, pageSize, pages, items });
    })
);

// GET /api/master-trainer/program-plan/progress/:audience/:personId -- one
// person, requirement by requirement.
router.get(
    "/program-plan/progress/:audience/:personId",
    asyncRoute(async (req, res, db) => {
        const audience = planAudience(req.params.audience);
        const personId = Number(req.params.personId);
        if (!audience || !Number.isInteger(personId) || personId < 1) return res.status(400).json({ error: "Unknown person" });
        if (!(await programPlan.hasPlanTable(db))) return res.json(PLAN_NOT_READY);
        const { groupId } = req.masterTrainer;
        if (!groupId) return res.status(404).json({ error: "Not found" });
        const g = await programPlan.groupProgress(db, groupId, audience);
        const p = g.people.find((x) => x.id === personId);
        if (!p) return res.status(404).json({ error: "Not found in your Group" });
        const plan = await programPlan.loadPlan(db, groupId, audience);
        const kinds = await programPlan.hourKinds(db, audience, plan.years.flatMap((y) => y.items.map((i) => i.hourKind)));
        res.set("Cache-Control", "no-store");
        res.json({ supported: true, audience, planned: g.planned, today: g.today, hourKinds: kinds, person: p });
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
                    tsup.full_name AS target_supervisor_name,
                    -- this Master Trainer's own (any of their accounts): they may edit / delete it
                    (m.supervisor_id IN (?)) AS is_mine
       FROM meetings m
       JOIN supervisors sup ON sup.id = m.supervisor_id
       LEFT JOIN students st ON st.id = m.student_id
       LEFT JOIN supervisors tsup ON tsup.id = m.target_supervisor_id
       WHERE sup.group_id = ?
       ORDER BY (m.scheduled_at IS NULL), m.scheduled_at DESC
       LIMIT 300`, [req.masterTrainer.teamIds, groupId]
        );
        // status (migration 057) comes with m.*; statusSupported tells the
        // page whether it may offer Cancel yet.
        res.json({ meetings: rows, statusSupported: await meetingStatus.hasMeetingStatus(db) });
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
       WHERE sup.group_id = ? AND lm.material_type != 'book' AND lm.visibility <> 'training_team'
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
        // canManage: this Master Trainer (or a co-Master Trainer of the same
        // Group account) uploaded it -- the same rule PATCH
        // /supervisor/documents/:id/details checks before editing its
        // Title/Description. Only decides whether the page shows the button.
        const team = (req.masterTrainer.teamIds || [req.masterTrainer.id]).map(Number);
        res.json({
            documents: rows.map((r) => ({
                ...toDocument(r),
                studentName: r.student_name || null,
                studentCode: r.student_code || null,
                canManage: team.includes(Number(r.uploaded_by)),
            })),
        });
    })
);

// ---- Activity feed (audit log) ---------------------------------------------
// What happened in this Group: every action by one of its trainers, plus
// every action on one of its trainees (an attendance, a session, a note...)
// by anyone -- including a trainer of another Group, or an Admin/system
// action -- in a Friday->Thursday week (weekPeriod.js).
//
// One definition (activityIdsSql) feeds the list, its total and the week
// picker's counts, so a week's count always equals what its list shows. It
// is a UNION of two index ranges over fixed id lists -- actions BY the
// Group's trainers through idx_audit_logs_actor (actor_id, created_at),
// actions ON its trainees through idx_audit_logs_entity_time (entity_type,
// entity_id, created_at; migration 045). The old OR over joins read the
// whole audit log (it only grows); joins without the lists read each
// person's whole history. Measured, one week, 250-trainee Group with 117k
// log rows: 286 ms -> 52 ms (50 trainees: 260 ms -> 13 ms).
function activityIdsSql() {
    return `SELECT id FROM audit_logs WHERE actor_id IN (?) AND created_at >= ? AND created_at < ?
             UNION
             SELECT id FROM audit_logs
              WHERE entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL}) AND entity_id IN (?)
                AND created_at >= ? AND created_at < ?`;
}
/** The Group's trainers and trainees, as the two id lists (never empty: [0] matches nothing). */
async function activityScope(db, groupId) {
    const [{ rows: sup }, { rows: st }] = await Promise.all([
        db.query("SELECT id FROM supervisors WHERE group_id = ?", [groupId]),
        db.query("SELECT id FROM students WHERE group_id = ?", [groupId]),
    ]);
    const list = (rows) => (rows.length ? rows.map((r) => Number(r.id)) : [0]);
    return { trainers: list(sup), trainees: list(st) };
}
const activityIdsParams = (scope, from, to) => [scope.trainers, from, to, scope.trainees, from, to];

// GET /api/master-trainer/activity?week=YYYY-MM-DD&limit=100&before=<createdAt>|<id>
// One page of the week's feed, newest first (default 100, max 200), plus
// the week's total. `before` = the last item's cursor, for "Load more".
router.get(
    "/activity",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { activity: [], total: 0, nextCursor: null });
        const { weekStart, weekEnd } = await resolveWeekRange(db, req.query.week);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
        let cursorSql = "";
        const cursorParams = [];
        if (req.query.before) {
            const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|(\d+)$/.exec(String(req.query.before));
            if (!m) return res.status(400).json({ error: "Invalid cursor" });
            cursorSql = "WHERE (al.created_at < ? OR (al.created_at = ? AND al.id < ?))";
            cursorParams.push(m[1], m[1], Number(m[2]));
        }
        const idParams = activityIdsParams(await activityScope(db, groupId), weekStart, weekEnd);
        const [{ rows }, { rows: totalRows }] = await Promise.all([
            db.query(
                `SELECT al.id, al.action, al.created_at, al.actor_id, sup.full_name AS trainer_name,
                        actor_uc.role AS actor_role, st.full_name AS student_name
                   FROM (${activityIdsSql()}) ids
                   JOIN audit_logs al ON al.id = ids.id
                   LEFT JOIN supervisors sup ON sup.id = al.actor_id
                   LEFT JOIN user_credentials actor_uc ON actor_uc.id = al.actor_id
                   LEFT JOIN students st ON st.id = al.entity_id AND al.entity_type IN (${ACTIVITY_ENTITY_TYPES_SQL})
                   ${cursorSql}
                  ORDER BY al.created_at DESC, al.id DESC
                  LIMIT ?`,
                [...idParams, ...cursorParams, limit + 1]
            ),
            db.query(`SELECT COUNT(*) AS total FROM (${activityIdsSql()}) ids`, idParams),
        ]);
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        res.json({
            weekStart,
            weekEnd,
            total: Number(totalRows[0].total),
            nextCursor: rows.length > limit && last ? `${String(last.created_at).slice(0, 19)}|${last.id}` : null,
            activity: page.map((r) => ({
                action: r.action,
                trainerName: r.trainer_name || (r.actor_id === null ? "System" : r.actor_role === "admin" ? "Admin" : "Unknown"),
                studentName: r.student_name,
                createdAt: r.created_at,
            })),
        });
    })
);

// GET /api/master-trainer/activity/weeks — the last 8 Friday->Thursday
// weeks (including the current one) with each one's count -- the same
// definition as the list above, in one query for all eight weeks.
router.get(
    "/activity/weeks",
    asyncRoute(async(req, res, db) => {
        const { groupId } = req.masterTrainer;
        if (!groupId) return noGroupResponse(res, { weeks: [] });
        const { weekStart: currentWeekStart } = await resolveWeekRange(db);
        const weeks = listRecentWeeks(currentWeekStart, 8);
        const from = weeks[weeks.length - 1].weekStart;
        const to = weeks[0].weekEnd;
        const { rows } = await db.query(
            `SELECT DATE_FORMAT(al.created_at, '%Y-%m-%d') AS d, COUNT(*) AS n
               FROM (${activityIdsSql()}) ids JOIN audit_logs al ON al.id = ids.id
              GROUP BY d`,
            activityIdsParams(await activityScope(db, groupId), from, to)
        );
        const perWeek = new Map(weeks.map((w) => [w.weekStart, 0]));
        for (const r of rows) {
            const w = mtAnalytics.fridayOf(r.d);
            if (perWeek.has(w)) perWeek.set(w, perWeek.get(w) + Number(r.n));
        }
        weeks.forEach((w) => {
            w.total = perWeek.get(w.weekStart) || 0;
        });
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

// One line per thing the trainer did: a Group Session (one occasion, many
// trainee rows) and an assignment sent to many trainees (one batch, one row
// per trainee) each show ONCE, with how many trainees it reached -- never
// one line per trainee. record_date / record_time are the names toRecord()
// reads (the old date / time aliases left every date blank).
async function recentRecordsForSupervisor(db, supervisorId, limit) {
    const { rows } = await db.query(
        `SELECT MIN(id) AS id, IF(session_type = 'training', 'training_session', 'supervision_session') AS record_type,
            supervisor_id, MIN(title) AS title, MIN(session_date) AS record_date, MIN(session_time) AS record_time,
            MIN(duration_minutes) AS duration_minutes, MIN(notes) AS content, COUNT(*) AS recipients
       FROM sessions WHERE supervisor_id = ? AND session_type IN ('training', 'supervision')
      GROUP BY COALESCE(occasion_id, -id), session_type, supervisor_id
     UNION ALL
     SELECT id, 'attendance', supervisor_id, NULL, attendance_date, NULL, NULL, notes, 1
       FROM attendance WHERE supervisor_id = ?
     UNION ALL
     SELECT MIN(id), 'assignment', supervisor_id, MIN(title), MIN(COALESCE(due_date, DATE(created_at))), NULL, NULL, MIN(description), COUNT(*)
       FROM assignments WHERE student_id IS NOT NULL AND supervisor_id = ?
      GROUP BY COALESCE(batch_id, -id), supervisor_id
     UNION ALL
     SELECT id, 'evaluation', supervisor_id, title, evaluation_date, NULL, NULL, content, 1
       FROM evaluations WHERE supervisor_id = ?
     UNION ALL
     SELECT id, 'note', supervisor_id, NULL, note_date, NULL, NULL, content, 1
       FROM supervisor_notes WHERE supervisor_id = ?
     ORDER BY record_date DESC
     LIMIT ?`, [...Array(5).fill(supervisorId), limit]
    );
    return attachSupervisorNamesLocal(db, rows);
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
        "SELECT * FROM learning_materials WHERE supervisor_id = ? AND material_type != 'book' AND visibility <> 'training_team' ORDER BY created_at DESC", [supervisorId]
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
