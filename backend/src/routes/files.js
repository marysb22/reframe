// Authenticated, ownership-checked file serving. Previously every upload
// (documents, CVs, chat attachments, assignment submissions, learning
// materials) was served by a plain express.static mount with zero
// authentication -- anyone who obtained a URL (leaked link, browser
// history, a screenshot) had permanent, unrevocable access to a private
// file. This replaces that for every upload type EXCEPT event images,
// which stay genuinely public (they're shown on the public marketing
// site, which requires no login at all).
//
// A browser <img src>/<a href> can't attach a custom Authorization
// header, so the token is also accepted as a `?token=` query parameter --
// the same JWT the app already issues at login, just carried differently
// for this one class of request. It still expires on the app's normal
// 12-hour schedule and still re-checks the account's live status on every
// request, exactly like requireAuth.
const express = require("express");
const path = require("path");
const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool } = require("../db");
const { noticeRequiredForRole, hasAcceptedCurrentVersion } = require("../utils/trainingMaterialsNotice");
const { canReceiveBookFile } = require("../utils/libraryAccess");
// A Master Trainer's co-Master Trainers (same Group) reach the same files
// they do: the Group's work is shared between them (utils/groupTeam.js).
// For a ToT, team is just themself, so nothing changes for them.
const { teamIds } = require("../utils/groupTeam");
const { submissionFilesEnabled } = require("../utils/submissionFiles");
const { announcementFilesEnabled } = require("../utils/announcementFiles");
const inTeam = async (userId, otherId) => otherId != null && (await teamIds(pool, userId)).includes(Number(otherId));

const router = express.Router();

// Allowlist of extensions this app actually intends to render inline in a
// browser, and that cannot themselves carry executable active content
// (no HTML/XHTML/SHTML/SVG/XML/JS) -- see the Content-Disposition logic
// below for why this is an allowlist, not a blocklist. Mirrors exactly the
// real formats utils/fileTypeCheck.js's CATEGORY_CHECKS can actually
// confirm by content signature (pdf/image/office/media), so a file this
// allowlist lets render inline is also a file that upload-time validation
// genuinely verified the content of.
const INLINE_SAFE_EXTENSIONS = new Set([
  ".pdf", ".jpg", ".jpeg", ".png", ".gif", ".webp",
  ".mp4", ".mov", ".mp3", ".wav",
]);

async function authenticateForFile(req, res, next) {
  const header = req.headers.authorization || "";
  const headerToken = header.startsWith("Bearer ") ? header.slice(7) : null;
  const token = headerToken || req.query.token;
  if (!token) return res.status(401).json({ error: "Not authenticated" });

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired session" });
  }

  try {
    const { rows } = await pool.query("SELECT id, role, status FROM user_credentials WHERE id = ?", [payload.id]);
    const user = rows[0];
    if (!user || user.status !== "active") {
      return res.status(403).json({ error: "This account has been suspended. Contact your administrator." });
    }
    req.fileUser = user;
    next();
  } catch (err) {
    next(err);
  }
}

/** True if this supervisor (Master Trainer or ToT) currently has this
 *  trainee in their caseload -- a Master Trainer is always auto-linked to
 *  every trainee in their own group at group-creation time, so this same
 *  check also correctly covers their monitoring access, with no separate
 *  group_id-based path needed. */
async function isCaseloadMatch(supervisorId, studentId) {
  const { rows } = await pool.query(
    "SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?",
    [supervisorId, studentId]
  );
  return rows.length > 0;
}

/** True if `userId` is the Master Trainer (supervisor_type 'primary') of the
 *  Group that supervisor `authorId` belongs to. */
async function isMasterTrainerOf(userId, authorId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM supervisors mt JOIN supervisors author ON author.group_id = mt.group_id
      WHERE mt.id = ? AND mt.supervisor_type = 'primary' AND author.id = ? AND mt.group_id IS NOT NULL`,
    [userId, authorId]
  );
  return rows.length > 0;
}

/** For a table whose rows each carry (student_id, supervisor_id,
 *  attachment_filename), where one file may be shared by MANY rows: allowed
 *  if ANY row with this file belongs to the user -- the trainee it is for,
 *  or the supervisor who created it. `table` is a fixed literal, never input. */
async function fileOwnedByRow(table, user, filename) {
  if (user.role === "admin") {
    const { rows } = await pool.query(`SELECT 1 FROM ${table} WHERE attachment_filename = ? LIMIT 1`, [filename]);
    return rows.length > 0;
  }
  const column = user.role === "trainee" ? "student_id" : user.role === "supervisor" ? "supervisor_id" : null;
  if (!column) return false;
  const owners = user.role === "supervisor" ? await teamIds(pool, user.id) : [user.id];
  const { rows } = await pool.query(
    `SELECT 1 FROM ${table} WHERE attachment_filename = ? AND ${column} IN (?) LIMIT 1`,
    [filename, owners]
  );
  return rows.length > 0;
}

// One authorizer per upload subfolder -- (user, filename) -> boolean.
// Each mirrors the exact same ownership/caseload rule already enforced by
// the route that lists or manages that file type elsewhere in the app.
//
// Object.create(null) -- not `{}` -- deliberately: both call sites below
// look this up as AUTHORIZERS[req.params.subfolder]/[req.query.subfolder],
// straight from the URL. A plain object literal inherits Object.prototype,
// so a request for subfolder "constructor" or "toString" would resolve to
// a real (inherited) value there instead of undefined, skipping the "not
// a real subfolder" 404 -- confirmed directly: "constructor"/"toString"
// fell through to a 404 from the missing file itself rather than the
// intended "Not found" from the authorizer lookup, and "__proto__" 500'd
// (that property IS Object.prototype, called as a function). No real
// upload folder happens to share a name with an Object.prototype member,
// so none of this ever served a real file -- but it's the kind of gap
// that stops being harmless the moment a folder name collides with one.
// A null-prototype object has no inherited members at all, so every
// lookup for a key that isn't one of the ones actually listed below
// resolves to plain undefined, exactly as the code already assumes.
const AUTHORIZERS = Object.assign(Object.create(null), {
  // Trainer (ToT) Weekly Report photos and documents (migration 046,
  // routes/weeklyReports.js): the author; a Master Trainer of the report's
  // Group, only for a file that was part of a submitted version (never a
  // draft's unsent file); Admin. Nobody else -- trainees included.
  "weekly-reports": async (user, filename) => {
    const { rows } = await pool.query(
      `SELECT r.author_id, r.group_id,
              (f.first_version IS NOT NULL) AS submitted
         FROM tot_weekly_report_files f JOIN tot_weekly_reports r ON r.id = f.report_id
        WHERE f.filename = ?`,
      [filename]
    );
    if (!rows.length) return false;
    const r = rows[0];
    if (user.role === "admin") return true;
    if (user.role !== "supervisor") return false;
    if (Number(user.id) === Number(r.author_id)) return true;
    if (!Number(r.submitted) || r.group_id == null) return false;
    const { rows: mt } = await pool.query("SELECT 1 FROM supervisors WHERE id = ? AND supervisor_type = 'primary' AND group_id = ?", [user.id, r.group_id]);
    return mt.length > 0;
  },

  // Profile photos are shown broadly as avatars across chat, group
  // rosters, and tables throughout the app for every role -- low
  // sensitivity, and a real per-file ownership check would break normal
  // identification UI. Any authenticated, active account may view any
  // photo; this still closes the "no login at all" gap.
  photos: async () => true,

  cv: async (user, filename) => {
    const { rows: studentRows } = await pool.query("SELECT id FROM students WHERE cv_file = ?", [filename]);
    if (studentRows.length) {
      const studentId = studentRows[0].id;
      if (user.role === "admin") return true;
      if (user.role === "trainee") return Number(user.id) === studentId;
      if (user.role === "supervisor") return isCaseloadMatch(user.id, studentId);
      return false;
    }
    // A Supervisor's own CV (Master Trainer or ToT) -- same file, same
    // column shape, just the other role table. Viewable by: the owner,
    // Admin, and (for a ToT specifically) the Master Trainer they report
    // to (primary_supervisor_id) -- the same "who already reviews this
    // person" relationship isCaseloadMatch expresses for a Trainee's CV,
    // just via the Supervisor-side FK instead of supervisor_students.
    const { rows: supRows } = await pool.query("SELECT id, primary_supervisor_id FROM supervisors WHERE cv_file = ?", [filename]);
    if (!supRows.length) return false;
    const { id: supervisorId, primary_supervisor_id: masterTrainerId } = supRows[0];
    if (user.role === "admin") return true;
    if (user.role === "supervisor") {
      // Any Master Trainer of the trainer's Group counts (a Group may have
      // several, as equals), as well as the one they report to.
      return (
        Number(user.id) === Number(supervisorId) ||
        (masterTrainerId != null && Number(user.id) === Number(masterTrainerId)) ||
        (await isMasterTrainerOf(user.id, supervisorId))
      );
    }
    return false;
  },

  documents: async (user, filename) => {
    const { rows } = await pool.query(
      "SELECT student_id, group_id, shared_with_supervisor_id, uploaded_by, approval_status FROM documents WHERE filename = ?",
      [filename]
    );
    if (!rows.length) return false;
    const {
      student_id: studentId,
      group_id: groupId,
      shared_with_supervisor_id: sharedWithSupervisorId,
      uploaded_by: uploadedBy,
      approval_status: approvalStatus,
    } = rows[0];
    if (user.role === "admin") return true;
    // The uploader can always reach their own file, regardless of who they
    // shared it with -- closes the gap a Trainee-uploaded, ToT-only-shared
    // document would otherwise fall into (matches neither branch below).
    if (Number(user.id) === Number(uploadedBy)) return true;
    if (user.role === "supervisor" && (await inTeam(user.id, uploadedBy))) return true;
    if (user.role === "trainee") {
      // NULL student_id = shared with the whole group instead of one
      // trainee -- authorized if this trainee actually belongs to it AND
      // (for a Trainee-uploaded Group share) it has already been approved --
      // a pending Group share is visible to nobody but its uploader and the
      // Group's ToTs (handled in the supervisor branch below) until then.
      if (studentId) return Number(user.id) === studentId;
      if (!groupId || approvalStatus !== "approved") return false;
      const { rows: srows } = await pool.query("SELECT 1 FROM students WHERE id = ? AND group_id = ?", [user.id, groupId]);
      return srows.length > 0;
    }
    if (user.role === "supervisor") {
      // A Trainee -> ToT share: only the exact supervisor it was shared
      // with may access it -- never inferred from caseload or group.
      if (sharedWithSupervisorId) return Number(user.id) === Number(sharedWithSupervisorId) || (await inTeam(user.id, sharedWithSupervisorId));
      if (studentId) return isCaseloadMatch(user.id, studentId);
      if (!groupId) return false;
      // Deliberately NOT gated on approval_status -- a Group's supervisors
      // (its ToTs, reviewing a pending upload before approving it) must be
      // able to open the file itself, not just see it listed as pending.
      const { rows: srows } = await pool.query("SELECT 1 FROM supervisors WHERE id = ? AND group_id = ?", [user.id, groupId]);
      return srows.length > 0;
    }
    return false;
  },

  materials: async (user, filename, ctx = {}) => {
    // A row's cover_image is a second, independent filename (the Library
    // feature's book cover) -- matched here too, since it's served from
    // this same /uploads/materials/ folder. A material with several files
    // (migration 043) keeps its extra files in learning_material_files:
    // such a file resolves to ITS material and gets exactly the same rules
    // as the material's main file -- never broader.
    const { rows } = await pool.query(
      `SELECT id, material_type, supervisor_id, admin_id, student_id, group_id, shared_with_supervisor_id, visibility, filename, cover_image, file_hash
         FROM learning_materials
        WHERE filename = ? OR cover_image = ?
           OR id = (SELECT material_id FROM learning_material_files WHERE filename = ? LIMIT 1)`,
      [filename, filename, filename]
    );
    if (!rows.length) return false;
    const {
      material_type: materialType,
      supervisor_id: supervisorId,
      admin_id: adminId,
      student_id: studentId,
      group_id: groupId,
      shared_with_supervisor_id: sharedWithSupervisorId,
      visibility,
    } = rows[0];
    // Private training-team content (Trainer Space / Trainer Reports,
    // migration 040) -- and any Group / single-trainer share, which has
    // always been trainer-only. Checked FIRST: a trainee is refused here
    // whatever the file's other columns say (the caseload rule below
    // would otherwise let any trainee of the author download a private
    // file by URL). Readable by the uploader, the one trainer it was
    // shared with, or any trainer of its Group.
    if (visibility === "training_team" || groupId != null || sharedWithSupervisorId != null) {
      if (user.role === "admin") return true;
      if (user.role !== "supervisor") return false;
      if (noticeRequiredForRole(user.role) && !(await hasAcceptedCurrentVersion(pool, user.id))) return false;
      if (Number(user.id) === Number(supervisorId) || (await inTeam(user.id, supervisorId))) return true;
      if (sharedWithSupervisorId != null) return Number(user.id) === Number(sharedWithSupervisorId) || (await inTeam(user.id, sharedWithSupervisorId));
      if (groupId == null) return false;
      const { rows: memberRows } = await pool.query("SELECT 1 FROM supervisors WHERE id = ? AND group_id = ?", [user.id, groupId]);
      return memberRows.length > 0;
    }
    // Books (the standalone Library feature) have no per-student/caseload
    // targeting at all -- every authenticated user may read one, matching
    // the Library route's own "one shared list" rule.
    //
    // A book's FILE (not its cover) is the exception: since migration 041 a
    // Library book's bytes go only to an account that needs no approval
    // (Admin, Master Trainer, the uploader) or holds an APPROVED download
    // request for this exact book and this exact content -- see
    // utils/libraryAccess.js. The cover stays readable by everyone: it is
    // shown on the Library shelf itself and is not the document.
    if (materialType === "book") {
      const asFile = rows.find((r) => r.material_type === "book" && r.filename === filename);
      if (!asFile) return true; // the request is for a cover image
      if (await canReceiveBookFile(pool, user, asFile)) return true;
      // READING stays open to every signed-in account (the Library has
      // always been readable by every role); only a DOWNLOAD needs the
      // approval. Without one the file is served for reading only: inline,
      // never as an attachment, never cached ("read-only", see the route
      // below), and only in a format the browser displays itself
      // (PDF/image/audio/video) -- or through the 5-minute Google Docs
      // Viewer link for Word/PowerPoint/Excel.
      if (ctx.mode === "preview") return "read-only";
      if (ctx.mode === "read" && INLINE_SAFE_EXTENSIONS.has(path.extname(filename).toLowerCase())) return "read-only";
      return false;
    }
    if (adminId) return true;
    if (user.role === "admin") return true;
    // Defense in depth for the Training Materials Usage & Distribution
    // Notice: the dashboard modal already blocks normal use, but this is
    // the one place that actually hands out a real training material's
    // bytes -- a direct API/URL request bypassing the frontend modal must
    // still be refused server-side, same spirit as every other ownership
    // check in this function.
    if (noticeRequiredForRole(user.role) && !(await hasAcceptedCurrentVersion(pool, user.id))) return false;
    if (user.role === "supervisor") {
      if (Number(user.id) === Number(supervisorId)) return true;
      // The Master Trainer of the author's Group: GET /master-trainer/materials
      // lists every material of the Group's trainers, so its Open/Download
      // must work for them too (it used to answer 403 for every material a
      // ToT had shared). Other ToTs of the Group stay refused.
      return isMasterTrainerOf(user.id, supervisorId);
    }
    if (user.role === "trainee") {
      // NULL student_id = shared with the whole caseload, not one specific
      // trainee -- authorized if this trainee is currently assigned to
      // the authoring supervisor.
      if (studentId) return Number(user.id) === studentId;
      return isCaseloadMatch(supervisorId, user.id);
    }
    return false;
  },

  // A submission: the trainee who submitted it, or -- for an assignment
  // addressed to a supervisor (migration 042) -- the supervisor who
  // submitted it; plus the assignment's creator, who reviews it.
  // Files 2..10 of a hand-in (migration 055) belong to the same attempt
  // and follow exactly the same rule.
  submissions: async (user, filename) => {
    let { rows } = await pool.query(
      `SELECT a.student_id, a.supervisor_id, s.submitted_by_supervisor_id FROM assignment_submissions s
       JOIN assignments a ON a.id = s.assignment_id WHERE s.filename = ?`,
      [filename]
    );
    if (!rows.length && (await submissionFilesEnabled(pool))) {
      ({ rows } = await pool.query(
        `SELECT a.student_id, a.supervisor_id, s.submitted_by_supervisor_id FROM assignment_submission_files f
         JOIN assignment_submissions s ON s.id = f.submission_id
         JOIN assignments a ON a.id = s.assignment_id WHERE f.filename = ?`,
        [filename]
      ));
    }
    if (!rows.length) return false;
    const { student_id: studentId, supervisor_id: supervisorId, submitted_by_supervisor_id: submitter } = rows[0];
    if (user.role === "admin") return true;
    if (user.role === "trainee") return studentId != null && Number(user.id) === Number(studentId);
    if (user.role === "supervisor") {
      return (
        Number(user.id) === Number(supervisorId) ||
        (submitter != null && Number(user.id) === Number(submitter)) ||
        (await inTeam(user.id, supervisorId))
      );
    }
    return false;
  },

  // An assignment's instructions file: its creator or any of ITS recipients.
  // Two sources: the single attachment_filename of an older assignment (one
  // file shared by every recipient row -- checked across ALL of them, not
  // just the first row found), or an assignment_attachments row (migration
  // 042), which belongs to one assignment batch.
  assignments: async (user, filename) => {
    if (user.role === "admin") {
      const { rows: any } = await pool.query(
        `SELECT 1 FROM assignments WHERE attachment_filename = ?
         UNION ALL SELECT 1 FROM assignment_attachments WHERE filename = ? LIMIT 1`,
        [filename, filename]
      );
      return any.length > 0;
    }
    const recipientCol = user.role === "trainee" ? "a.student_id" : user.role === "supervisor" ? "a.recipient_supervisor_id" : null;
    if (!recipientCol) return false;
    const creatorClause = user.role === "supervisor" ? "OR a.supervisor_id IN (?)" : "";
    const params = user.role === "supervisor" ? [user.id, await teamIds(pool, user.id)] : [user.id];
    const { rows: legacy } = await pool.query(
      `SELECT 1 FROM assignments a WHERE a.attachment_filename = ? AND (${recipientCol} = ? ${creatorClause}) LIMIT 1`,
      [filename, ...params]
    );
    if (legacy.length) return true;
    const { rows: batched } = await pool.query(
      `SELECT 1 FROM assignment_attachments aa
         JOIN assignments a ON a.batch_id = aa.batch_id
        WHERE aa.filename = ? AND (${recipientCol} = ? ${creatorClause}) LIMIT 1`,
      [filename, ...params]
    );
    return batched.length > 0;
  },

  // Training/supervision activity attachments (the group-based "Add
  // Session" flow) -- same ownership shape as assignments above: the
  // trainee it's for, or the exact supervisor (ToT/Master Trainer) who
  // logged it.
  // A group session's attachment is shared by every trainee row, so every
  // row is checked -- not only the first one found (which refused every
  // trainee of the session but one).
  sessions: async (user, filename) => fileOwnedByRow("sessions", user, filename),

  // A file on an announcement (migration 056): exactly the people who see
  // that announcement in their list. A trainee: posted by one of their own
  // trainers, to everyone or to their own cohort (GET /profile/announcements).
  // A trainer: its author or the author's co-Master Trainer
  // (GET /supervisor/announcements). Admin. Nobody else.
  announcements: async (user, filename) => {
    if (!(await announcementFilesEnabled(pool))) return false;
    const { rows } = await pool.query(
      `SELECT a.supervisor_id, a.cohort_id FROM announcement_attachments f
         JOIN announcements a ON a.id = f.announcement_id WHERE f.filename = ?`,
      [filename]
    );
    if (!rows.length) return false;
    const { supervisor_id: authorId } = rows[0];
    if (user.role === "admin") return true;
    if (user.role === "supervisor") return inTeam(user.id, authorId);
    if (user.role === "trainee") {
      const { rows: ok } = await pool.query(
        `SELECT 1 FROM announcement_attachments f JOIN announcements a ON a.id = f.announcement_id
          WHERE f.filename = ?
            AND a.supervisor_id IN (SELECT supervisor_id FROM supervisor_students WHERE student_id = ?)
            AND (a.cohort_id IS NULL OR a.cohort_id = (SELECT cohort_id FROM students WHERE id = ?))
          LIMIT 1`,
        [filename, user.id, user.id]
      );
      return ok.length > 0;
    }
    return false;
  },

  // A Notes record's own optional "Memo" attachment -- same ownership
  // shape as a session/assignment attachment: the trainee it's about, or
  // the exact ToT who wrote the note.
  notes: async (user, filename) => {
    const { rows } = await pool.query(
      "SELECT student_id, supervisor_id FROM supervisor_notes WHERE attachment_filename = ?",
      [filename]
    );
    if (!rows.length) return false;
    const { student_id: studentId, supervisor_id: supervisorId } = rows[0];
    if (user.role === "admin") return true;
    if (user.role === "trainee") return Number(user.id) === studentId;
    if (user.role === "supervisor") return Number(user.id) === Number(supervisorId) || (await inTeam(user.id, supervisorId));
    return false;
  },

  chat: async (user, filename) => {
    const chatCore = require("../utils/chatCore");
    const { v048, v050 } = await chatCore.chatFeatures(pool);
    // 050: files / voice notes in a trainer <-> trainee direct chat (messages),
    // and a forwarded file shared by several messages: allowed if ANY message
    // carrying this file is one the user may see.
    if (v050) {
      const { rows: dm } = await pool.query(
        "SELECT m.id, m.deleted_at, c.supervisor_id, c.student_id FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.attachment_filename = ?",
        [filename]
      );
      if (dm.length && user.role === "admin") return true;
      for (const r of dm) {
        if (r.deleted_at) continue;
        const ids = await chatCore.chatIdentity(pool, user.id);
        const isParty = ids.includes(Number(r.supervisor_id)) || Number(r.student_id) === Number(user.id);
        if (isParty && (await chatCore.supervisorMayTalk(pool, r.supervisor_id, r.student_id))) return true;
      }
    }
    const { rows } = await pool.query(
      `SELECT id, room_id${v048 ? ", deleted_at" : ""} FROM chat_room_messages WHERE attachment_filename = ?`,
      [filename]
    );
    if (!rows.length) return false;
    if (user.role === "admin") return true;
    for (const row of rows) {
      // Chat 2027: the file of an unsent message is gone for everyone.
      if (v048 && row.deleted_at) continue;
      // Current member only and (048) only for a message inside their current
      // membership period: a removed/re-added member can't fetch older files.
      // A Master Trainer of several Groups is a member through any of their accounts.
      const ids = await chatCore.chatIdentity(pool, user.id);
      const { rows: memberRows } = await pool.query(
        v048
          ? "SELECT 1 FROM chat_room_members WHERE room_id = ? AND user_id IN (?) AND COALESCE(history_from_message_id, 0) < ?"
          : "SELECT 1 FROM chat_room_members WHERE room_id = ? AND user_id IN (?)",
        v048 ? [row.room_id, ids, row.id] : [row.room_id, ids]
      );
      if (memberRows.length) return true;
    }
    return false;
  },
});

// GET /uploads/preview-link?subfolder=X&filename=Y -- issues a short-lived,
// single-file signed link so an external renderer (Google Docs Viewer,
// which needs a URL its own servers can fetch with no session/cookie) can
// read one specific, already-authorized file without making it permanently
// public. Reuses the exact same per-subfolder authorization check as the
// private download route above -- this never grants access the private
// route wouldn't already allow, it only relays it to a URL a third party
// can reach for 5 minutes.
router.get("/preview-link", authenticateForFile, async (req, res) => {
  const { subfolder, filename } = req.query;
  if (!subfolder || !filename || !/^[A-Za-z0-9._-]+$/.test(filename)) {
    return res.status(400).json({ error: "Invalid request" });
  }
  const authorizer = AUTHORIZERS[subfolder];
  if (!authorizer) return res.status(404).json({ error: "Not found" });

  try {
    const allowed = await authorizer(req.fileUser, filename, { mode: "preview" });
    if (!allowed) return res.status(403).json({ error: "You don't have access to this file" });
  } catch (err) {
    console.error("[files] preview-link authorization check failed:", err);
    return res.status(500).json({ error: "Internal server error" });
  }

  const token = jwt.sign({ purpose: "file-preview", subfolder, filename }, config.jwtSecret, { expiresIn: "5m" });
  res.json({ url: `/uploads/preview/${token}` });
});

// GET /uploads/preview/:token -- deliberately NOT behind authenticateForFile:
// this is the one URL a non-logged-in fetch (Google's own server) must be
// able to reach. The token itself carries and proves the authorization --
// signed, single-file-scoped, and expires in 5 minutes, so this never
// leaves a file permanently or broadly exposed.
router.get("/preview/:token", async (req, res) => {
  let payload;
  try {
    payload = jwt.verify(req.params.token, config.jwtSecret);
  } catch (err) {
    return res.status(403).json({ error: "This preview link is invalid or has expired" });
  }
  if (payload.purpose !== "file-preview" || !payload.subfolder || !payload.filename) {
    return res.status(403).json({ error: "This preview link is invalid" });
  }

  // Same MIME-sniffing defense as the main download route below -- this
  // route has no extension allowlist of its own (its token is only ever
  // minted for whatever subfolder/filename the main authorizer already
  // approved), so it relies on this plus that authorization check rather
  // than its own Content-Disposition logic; Google's renderer fetches the
  // raw bytes server-to-server, not a browser tab navigating here.
  res.set("X-Content-Type-Options", "nosniff");
  const filePath = path.join(config.uploadsDir, payload.subfolder, payload.filename);
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "File not found" });
  });
});

router.get("/:subfolder/:filename", authenticateForFile, async (req, res) => {
  const { subfolder, filename } = req.params;
  // multer only ever generates `<timestamp>-<hex><ext>` -- anything with a
  // path separator or ".." is not a real upload and must never be used to
  // build a filesystem path.
  if (!/^[A-Za-z0-9._-]+$/.test(filename)) {
    return res.status(400).json({ error: "Invalid filename" });
  }

  const authorizer = AUTHORIZERS[subfolder];
  if (!authorizer) return res.status(404).json({ error: "Not found" });

  let allowed;
  try {
    allowed = await authorizer(req.fileUser, filename, { mode: req.query.mode === "download" ? "download" : "read" });
    if (!allowed) {
      return res.status(403).json({
        error: req.query.mode === "download" && subfolder === "materials"
          ? "Downloading this file requires approval from an Admin or Master Trainer."
          : "You don't have access to this file",
      });
    }
  } catch (err) {
    console.error("[files] authorization check failed:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
  // A Library book opened for reading without a download approval: shown
  // in the browser only -- never offered as a file and never cached.
  const readOnly = allowed === "read-only";

  // "private" (not "public") so only the requesting browser's own cache may
  // store this response -- it still skips re-downloading the same file on
  // every view within a day, without letting a shared/proxy cache serve one
  // user's private file to a different user who happens to guess the URL.
  res.set("Cache-Control", readOnly ? "no-store" : "private, max-age=86400");

  // Tells the browser to trust the Content-Type header above its own
  // content-sniffing -- without this, some browsers will inspect a
  // response's actual bytes and render it as HTML regardless of what
  // Content-Type says, which is a second way the same exploit (an upload
  // whose real content doesn't match its claimed type) could execute even
  // with correct upload-time validation and a correct header. Belt-and-
  // suspenders: this protects every file this route ever serves, not just
  // the ones a validator happened to check.
  res.set("X-Content-Type-Options", "nosniff");

  // Open vs Download used to be a purely client-side distinction (whether
  // the <a> had a `download` attribute) on an otherwise identical request --
  // the server never sent a Content-Disposition at all, leaving "does this
  // render inline" up to whatever a given browser/OS defaults to for a
  // header that's simply absent. `?mode=download` makes the intent explicit
  // and protocol-level instead: same authorization, same file, only the
  // disposition differs for a format this app actually intends to render
  // inline.
  //
  // INLINE_SAFE_EXTENSIONS is an allowlist, not a blocklist -- only a
  // format this app genuinely intends to render inline, and that cannot
  // itself carry executable active content (no HTML/SVG/XML/script),
  // is ever served as `inline`. Anything else -- including a format this
  // allowlist simply doesn't know about yet -- is forced to `attachment`
  // regardless of `?mode=`, so an upload-time validation gap (past or
  // future, in this route or anywhere else writing into an upload folder)
  // degrades to "the browser downloads an unexpected file" rather than
  // "the browser executes attacker-controlled script in this app's own
  // origin" -- the actual Stored XSS this closes (found in a full
  // production audit of the Library feature, which serves files from this
  // same route).
  const ext = path.extname(filename).toLowerCase();
  const requestedInline = req.query.mode !== "download";
  const disposition = (requestedInline || readOnly) && INLINE_SAFE_EXTENSIONS.has(ext) ? "inline" : "attachment";
  // A downloaded Library book is saved under the name it was uploaded with
  // ("Clinical Supervision.pdf"), not the random stored name -- a
  // Content-Disposition filename overrides the link's own `download`
  // attribute, so it has to be right here. Header-safe: quotes, backslashes
  // and control characters removed; non-ASCII names (Arabic, French) via
  // RFC 5987 filename*. The stored extension always wins, so the saved file
  // type matches the Content-Type sent.
  let downloadName = filename;
  let downloadNameUtf8 = null;
  if (!readOnly && disposition === "attachment" && subfolder === "materials") {
    try {
      const { rows } = await pool.query(
        "SELECT original_name FROM learning_materials WHERE filename = ? AND material_type = 'book' LIMIT 1",
        [filename]
      );
      const original = rows.length && rows[0].original_name ? String(rows[0].original_name) : "";
      // eslint-disable-next-line no-control-regex
      let clean = original.replace(/[\u0000-\u001f\u007f"\\/]/g, "").trim();
      if (clean) {
        if (path.extname(clean).toLowerCase() !== ext) clean += ext;
        downloadNameUtf8 = clean;
        downloadName = clean.replace(/[^\x20-\x7e]/g, "_");
      }
    } catch (err) {
      console.error("[files] original filename lookup failed:", err);
    }
  }
  res.set(
    "Content-Disposition",
    readOnly
      ? "inline"
      : `${disposition}; filename="${downloadName}"${downloadNameUtf8 ? `; filename*=UTF-8''${encodeURIComponent(downloadNameUtf8)}` : ""}`
  );

  const filePath = path.join(config.uploadsDir, subfolder, filename);
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "File not found" });
  });
});

module.exports = router;
