// One submission attempt, shared by the trainee route (profile.js) and the
// supervisor-recipient route (supervisor.js). The caller has already
// verified ownership and LOCKED the assignment row (SELECT ... FOR UPDATE)
// as the FIRST statement of its transaction, so two parallel requests for
// the same recipient are serialized here and the second one sees the first
// one's row: InnoDB takes a transaction's read snapshot at its first plain
// (non-locking) read, which therefore happens after the lock was granted.
// The latest attempt is read WITHOUT "FOR UPDATE" on purpose: a locking read
// on a missing row takes a gap lock on the assignment_id index, and
// submissions to neighbouring assignments then deadlock on INSERT (seen at
// 10 parallel submitters in tests/assignments-scale.test.js).
//
// Rules (assignmentLifecycle.js):
//   no attempt yet, or latest attempt 'returned'  -> new attempt (a version)
//   latest attempt 'submitted' (awaiting review)  -> idempotent: nothing new
//       is stored, 200 { alreadySubmitted: true } -- this is what makes a
//       double-click, a network retry or two tabs produce ONE submission.
//       (The UI never offers "submit" in this state either.)
//   latest attempt 'graded'                       -> 409, final

const fs = require("fs");
const { createNotification } = require("./notifications");
const { teamIds } = require("./groupTeam");
const { MAX_SUBMISSION_FILES, submissionFilesEnabled, insertExtraSubmissionFiles } = require("./submissionFiles");

/**
 * `files` is every file of this hand-in, in the order chosen (1 to
 * MAX_SUBMISSION_FILES). The first is stored on the attempt row itself;
 * the rest in assignment_submission_files (utils/submissionFiles.js).
 * `file` (one file) is still accepted.
 * @returns {Promise<{status:number, body:object, keepFile:boolean}>}
 */
async function recordSubmission(db, { assignment, file, files, notes, studentId, supervisorId, submitterName }) {
  const all = files && files.length ? files : file ? [file] : [];
  if (!all.length) return { status: 400, keepFile: false, body: { error: "No file uploaded" } };
  if (all.length > MAX_SUBMISSION_FILES) {
    return { status: 400, keepFile: false, body: { error: `At most ${MAX_SUBMISSION_FILES} files per submission` } };
  }
  if (all.length > 1 && !(await submissionFilesEnabled(db))) {
    return {
      status: 400,
      keepFile: false,
      body: { error: "Only one file per submission is possible on this server for now. Please send one file.", code: "multi_file_unavailable" },
    };
  }
  const first = all[0];
  const { rows: latestRows } = await db.query(
    "SELECT id, status, submitted_at, original_name FROM assignment_submissions WHERE assignment_id = ? ORDER BY submitted_at DESC, id DESC LIMIT 1",
    [assignment.id]
  );
  const latest = latestRows[0] || null;
  if (latest && latest.status === "graded") {
    return { status: 409, keepFile: false, body: { error: "This assignment has already been graded and can't be submitted again", code: "already_graded" } };
  }
  if (latest && latest.status === "submitted") {
    return {
      status: 200,
      keepFile: false,
      body: {
        success: true,
        alreadySubmitted: true,
        submission: { id: latest.id, originalName: latest.original_name, submittedAt: latest.submitted_at, status: latest.status },
      },
    };
  }

  const ins = await db.query(
    `INSERT INTO assignment_submissions (assignment_id, student_id, submitted_by_supervisor_id, filename, original_name, notes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [assignment.id, studentId || null, supervisorId || null, first.filename, first.originalname, notes]
  );
  if (all.length > 1) await insertExtraSubmissionFiles(db, ins.insertId, all.slice(1));
  await db.query("UPDATE assignments SET status = 'submitted', updated_at = NOW() WHERE id = ?", [assignment.id]);
  await db.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'assignment_submitted', 'assignment_submissions', ?, ?)",
    [studentId || supervisorId, ins.insertId, JSON.stringify({ assignmentId: assignment.id, version: latest ? "resubmission" : "first", previousSubmissionId: latest ? latest.id : null, fileCount: all.length })]
  );

  // Receipt for the submitter (in-app only: they just did it themselves).
  await createNotification(db, {
    recipientId: studentId || supervisorId,
    type: "assignment",
    title: `Submission received: ${assignment.title}`,
    body:
      all.length === 1
        ? `Your file "${first.originalname}" was received.`
        : `Your ${all.length} files were received: ${all.map((f) => `"${f.originalname}"`).join(", ")}.`,
    relatedEntityType: studentId ? "assignment" : "received_assignment",
    relatedEntityId: assignment.id,
  });
  // The creator and their co-Master Trainers (utils/groupTeam.js) -- in-app
  // and a tracked email, one per (submission, reviewer).
  for (const reviewerId of await teamIds(db, assignment.supervisor_id)) {
    await createNotification(db, {
      recipientId: reviewerId,
      type: "assignment",
      title: `${submitterName || "A trainee"} ${latest ? "resubmitted" : "submitted"}: ${assignment.title}`,
      relatedEntityType: "assignment",
      relatedEntityId: assignment.id,
      email: {
        template: "assignmentSubmitted",
        data: { assignmentTitle: assignment.title, traineeName: submitterName || "A trainee" },
        eventKey: `asg-sub:${ins.insertId}:${reviewerId}`,
      },
    });
  }

  const { rows } = await db.query("SELECT id, filename, original_name, submitted_at, status FROM assignment_submissions WHERE id = ?", [ins.insertId]);
  return {
    status: 201,
    keepFile: true,
    body: {
      success: true,
      submissionId: ins.insertId,
      submission: {
        id: rows[0].id,
        filename: rows[0].filename,
        originalName: rows[0].original_name,
        submittedAt: rows[0].submitted_at,
        status: rows[0].status,
        files: all.map((f) => ({ filename: f.filename, originalName: f.originalname })),
      },
    },
  };
}

function discard(file) {
  if (file && file.path) fs.unlink(file.path, () => {});
}

module.exports = { recordSubmission, discard };
