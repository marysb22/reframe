// Trainer (ToT) Monthly Reports -- /api/weekly-reports (migration 046; the
// URLs and tables keep their original "weekly" names). One report per
// calendar month; ":week" / "?week=" carry the month's first day
// (YYYY-MM-01). Rules and lifecycle: utils/totWeeklyReports.js.
//
//   ToT (supervisor_type 'in_training'), own reports only:
//     GET    /mine                       expected weeks + my reports (paged)
//     GET    /mine/week/:week            my report for a week (or none) + automatic figures
//     PUT    /mine/week/:week            create / save the draft   { ...content, revision }
//     GET    /mine/:id                   my report, its history; ?version=N a frozen version
//     POST   /mine/:id/files?kind=photo|document   multipart "files" (several)
//     PATCH  /mine/:id/files/:fileId     { caption }
//     POST   /mine/:id/files/reorder     { kind, ids: [...] }
//     DELETE /mine/:id/files/:fileId
//     POST   /mine/:id/submit            { revision }   idempotent
//
//   Master Trainer (supervisor_type 'primary'), own Group only, never drafts:
//     GET    /review/overview?week=      expected / submitted / awaiting / reviewed / missing
//     GET    /review/reports?...         archive: search, status, author, from, to, sort, page
//     GET    /review/reports/:id         the report (latest or ?version=N), files, history
//     POST   /review/reports/:id/start-review
//     POST   /review/reports/:id/decision  { decision: reviewed|changes_requested, comment, revision }
//
// Every request is scoped on the server from the caller's own account:
// nothing in the URL or body can change the author, the Group or the
// reviewer. Ids of reports outside the caller's scope answer 404 (the
// report's existence isn't disclosed).

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const config = require("../config");
const { requireAuth, requireSupervisor, requireMasterTrainer, asyncRoute } = require("../middleware/auth");
const { checkFileContent, detectImageExtension } = require("../utils/fileTypeCheck");
const { optimizeImageIfPossible } = require("../utils/imageOptimize");
const { createNotification } = require("../utils/notifications");
const { groupMasterTrainers } = require("../utils/groupTeam");
const { shiftMonth } = require("../utils/monthPeriod");
const W = require("../utils/totWeeklyReports");

const router = express.Router();
router.use(requireAuth, requireSupervisor);

const UPLOAD_DIR = "weekly-reports";
const OFFICE_EXT = new Set([".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"]);
const MIME_BY_EXT = {
  ".jpg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const periodLabel = W.periodLabel;
const periodEnd = W.periodEnd;
const toInt = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

// ---------------------------------------------------------------------------
// Who is calling
// ---------------------------------------------------------------------------

/** The calling ToT, or a 403. */
async function requireTot(req, res, next) {
  try {
    const { pool } = require("../db");
    const { rows } = await pool.query(
      `SELECT s.id, s.full_name, s.group_id, s.supervisor_type, s.created_at, uc.member_code, g.name AS group_name
         FROM supervisors s JOIN user_credentials uc ON uc.id = s.id LEFT JOIN trainer_groups g ON g.id = s.group_id
        WHERE s.id = ?`,
      [req.user.id]
    );
    if (!rows.length || rows[0].supervisor_type !== "in_training") return res.status(403).json({ error: "Monthly reports are written by Trainers (ToT)" });
    req.tot = { id: Number(rows[0].id), name: rows[0].full_name, groupId: rows[0].group_id == null ? null : Number(rows[0].group_id), groupName: rows[0].group_name, joined: rows[0].created_at, memberCode: rows[0].member_code };
    next();
  } catch (err) {
    next(err);
  }
}

/** The caller's own report, locked for the transaction, or null. */
async function myReport(db, id, totId, { lock = false } = {}) {
  const rid = toInt(id);
  if (rid == null) return null;
  const { rows } = await db.query(`${W.REPORT_SELECT} WHERE r.id = ? AND r.author_id = ? ${lock ? "FOR UPDATE" : ""}`, [rid, totId]);
  return rows[0] || null;
}

/** A report of the Master Trainer's Group that has been submitted at least once. */
async function groupReport(db, id, groupId, { lock = false } = {}) {
  const rid = toInt(id);
  if (rid == null || groupId == null) return null;
  const { rows } = await db.query(
    `${W.REPORT_SELECT} WHERE r.id = ? AND r.group_id = ? AND r.version > 0 ${lock ? "FOR UPDATE" : ""}`,
    [rid, groupId]
  );
  return rows[0] || null;
}

// ---------------------------------------------------------------------------
// ToT: my reports
// ---------------------------------------------------------------------------

router.get(
  "/mine",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const ctx = await W.weekContext(db);
    const page = toInt(req.query.page) || 1;
    const pageSize = Math.min(toInt(req.query.pageSize) || 20, 52);
    const first = W.firstExpectedWeek(ctx.startWeek, req.tot.joined);
    const { rows } = await db.query(
      "SELECT id, week_start, status, version, submitted_at, reviewed_at, updated_at FROM tot_weekly_reports WHERE author_id = ? ORDER BY week_start DESC",
      [req.tot.id]
    );
    const byWeek = new Map(rows.map((r) => [String(r.week_start).slice(0, 10), r]));
    const weeks = [];
    for (let w = ctx.currentWeek; w >= first; w = shiftMonth(w, -1)) weeks.push(w);
    // a report for a month that isn't "expected" (written before joining),
    // or a legacy weekly report, is still listed
    for (const w of byWeek.keys()) if (!weeks.includes(w)) weeks.push(w);
    weeks.sort().reverse();
    const total = weeks.length;
    const items = weeks.slice((page - 1) * pageSize, page * pageSize).map((w) => {
      const r = byWeek.get(w);
      return {
        weekStart: w,
        weekEnd: periodEnd(w),
        period: W.isMonthStart(w) ? "month" : "week",
        label: periodLabel(w),
        isCurrent: w === ctx.currentWeek,
        report: r ? { id: Number(r.id), status: r.status, version: Number(r.version), submittedAt: r.submitted_at, reviewedAt: r.reviewed_at, updatedAt: r.updated_at } : null,
      };
    });
    res.json({
      context: { ...ctx, firstExpectedWeek: first, groupName: req.tot.groupName, hasGroup: req.tot.groupId != null },
      counts: {
        expected: weeks.filter((w) => W.isMonthStart(w) && w >= first && w <= ctx.currentWeek).length,
        submitted: rows.filter((r) => r.status !== "draft").length,
        reviewed: rows.filter((r) => r.status === "reviewed").length,
        changesRequested: rows.filter((r) => r.status === "changes_requested").length,
      },
      total,
      page,
      pageSize,
      pages: Math.max(1, Math.ceil(total / pageSize)),
      items,
    });
  })
);

async function fullForAuthor(db, row, ctx, query) {
  const files = (await W.loadFiles(db, [row.id])).get(Number(row.id));
  const report = W.reportToApi(row, { files });
  const hist = await W.history(db, row.id);
  const wanted = query && query.version != null ? toInt(query.version) : null;
  let snapshot = null;
  if (wanted != null) snapshot = await W.versionSnapshot(db, row.id, wanted);
  else if (!W.isEditable(row) && row.version > 0) snapshot = await W.versionSnapshot(db, row.id, row.version);
  const live = W.isEditable(row)
    ? await W.automaticData(db, { groupId: row.group_id, authorId: row.author_id, weekStart: report.weekStart, today: ctx.today })
    : null;
  return { report, editable: W.isEditable(row), snapshot, automatic: live, history: hist };
}

router.get(
  "/mine/week/:week",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const ctx = await W.weekContext(db);
    const week = req.params.week;
    const err = W.weekError(week, ctx);
    // A legacy weekly report (from before reports were monthly) stays
    // readable by its own date; any other non-month date is refused.
    const { rows } = W.isDate(week) ? await db.query(`${W.REPORT_SELECT} WHERE r.author_id = ? AND r.week_start = ?`, [req.tot.id, week]) : { rows: [] };
    if (err && !(rows.length && !W.isMonthStart(week))) return res.status(400).json({ error: err });
    if (rows.length) return res.json({ week, label: periodLabel(week), context: ctx, ...(await fullForAuthor(db, rows[0], ctx)) });
    if (req.tot.groupId == null) return res.json({ week, label: periodLabel(week), context: ctx, report: null, editable: false, noGroup: true, automatic: null, history: { versions: [], events: [] } });
    const automatic = await W.automaticData(db, { groupId: req.tot.groupId, authorId: req.tot.id, weekStart: week, today: ctx.today });
    res.json({ week, label: periodLabel(week), context: ctx, report: null, editable: true, automatic, history: { versions: [], events: [] } });
  })
);

router.put(
  "/mine/week/:week",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const ctx = await W.weekContext(db);
    const week = req.params.week;
    const err = W.weekError(week, ctx);
    if (err) return res.status(400).json({ error: err });
    const parsed = W.parseContent(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { rows } = await db.query(`${W.REPORT_SELECT} WHERE r.author_id = ? AND r.week_start = ? FOR UPDATE`, [req.tot.id, week]);
    let id;
    if (!rows.length) {
      if (req.tot.groupId == null) return res.status(409).json({ error: "You aren't in a Group, so there is no Master Trainer to send a report to" });
      const cols = Object.keys(parsed.values);
      const ins = await db.query(
        `INSERT INTO tot_weekly_reports (author_id, group_id, week_start, status, revision${cols.map((c) => `, ${c}`).join("")})
         VALUES (?, ?, ?, 'draft', 1${cols.map(() => ", ?").join("")})`,
        [req.tot.id, req.tot.groupId, week, ...cols.map((c) => parsed.values[c])]
      );
      id = ins.insertId;
      await W.logEvent(db, { reportId: id, actorId: req.tot.id, action: "created", to: "draft" });
    } else {
      const r = rows[0];
      if (!W.isEditable(r)) return res.status(409).json({ error: "This report has been submitted and can't be edited", status: r.status });
      if (Number(req.body && req.body.revision) !== Number(r.revision)) {
        return res.status(409).json({ error: "This report was changed somewhere else (another tab or device). Reload it before saving, so nothing is overwritten.", currentRevision: Number(r.revision) });
      }
      const cols = Object.keys(parsed.values);
      if (cols.length) {
        await db.query(
          `UPDATE tot_weekly_reports SET ${cols.map((c) => `${c} = ?`).join(", ")}, revision = revision + 1 WHERE id = ?`,
          [...cols.map((c) => parsed.values[c]), r.id]
        );
      }
      id = r.id;
    }
    const row = await myReport(db, id, req.tot.id);
    res.json({ week, label: periodLabel(week), context: ctx, ...(await fullForAuthor(db, row, ctx)) });
  })
);

router.get(
  "/mine/:id",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const row = await myReport(db, req.params.id, req.tot.id);
    if (!row) return res.status(404).json({ error: "Report not found" });
    const ctx = await W.weekContext(db);
    const out = await fullForAuthor(db, row, ctx, req.query);
    if (req.query.version != null && !out.snapshot) return res.status(404).json({ error: "That version doesn't exist" });
    res.json({ week: out.report.weekStart, label: periodLabel(out.report.weekStart), context: ctx, ...out });
  })
);

// -- files ------------------------------------------------------------------

function uploaderFor(kind) {
  const lim = W.LIMITS[kind];
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        file.originalname = Buffer.from(file.originalname, "latin1").toString("utf8");
        const dir = path.join(config.uploadsDir, UPLOAD_DIR);
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      // Never the client's name: a random name, no extension until the
      // content has been checked.
      filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(12).toString("hex")}.upload`),
    }),
    limits: { fileSize: lim.bytes, files: lim.max, fields: 10 },
  });
}
const uploaders = { photo: uploaderFor("photo"), document: uploaderFor("document") };
const unlinkAll = (files) => (files || []).forEach((f) => fs.unlink(f.path, () => {}));

router.post("/mine/:id/files", requireTot, (req, res, next) => {
  const kind = req.query.kind;
  if (!uploaders[kind]) return res.status(400).json({ error: "kind must be photo or document" });
  const lim = W.LIMITS[kind];
  uploaders[kind].array("files", lim.max)(req, res, async (upErr) => {
    if (upErr) {
      unlinkAll(req.files);
      const msg =
        upErr.code === "LIMIT_FILE_SIZE" ? `Each ${kind} can be at most ${Math.round(lim.bytes / 1048576)} MB`
        : upErr.code === "LIMIT_FILE_COUNT" || upErr.code === "LIMIT_UNEXPECTED_FILE" ? `At most ${lim.max} ${kind}s per report`
        : "The upload could not be read";
      return res.status(400).json({ error: msg });
    }
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "No file was uploaded" });
    // Content check: the real bytes, never the name or the browser's type.
    const accepted = [];
    for (const f of files) {
      const check = checkFileContent(f.path, lim.categories);
      if (!check.safe) {
        unlinkAll(files);
        return res.status(400).json({ error: `"${f.originalname.slice(0, 80)}": ${check.reason}` });
      }
      let ext;
      if (kind === "photo") {
        ext = detectImageExtension(f.path);
        if (!ext) { unlinkAll(files); return res.status(400).json({ error: `"${f.originalname.slice(0, 80)}" is not a supported image` }); }
        try { const n = await optimizeImageIfPossible(f.path, { maxDimension: 2000 }); if (n != null) f.size = n; } catch { /* keep the original */ }
      } else {
        const claimed = path.extname(f.originalname).toLowerCase();
        const isPdf = checkFileContent(f.path, ["pdf"]).safe;
        ext = isPdf ? ".pdf" : OFFICE_EXT.has(claimed) ? claimed : null;
        if (!ext) { unlinkAll(files); return res.status(400).json({ error: `"${f.originalname.slice(0, 80)}": only PDF, Word, Excel or PowerPoint documents` }); }
      }
      const finalName = f.filename.replace(/\.upload$/, ext);
      fs.renameSync(f.path, path.join(path.dirname(f.path), finalName));
      f.path = path.join(path.dirname(f.path), finalName);
      f.finalName = finalName;
      f.ext = ext;
      accepted.push(f);
    }
    asyncRoute(async (req2, res2, db) => {
      try {
        const row = await myReport(db, req.params.id, req.tot.id, { lock: true });
        if (!row) { unlinkAll(files); return res2.status(404).json({ error: "Report not found" }); }
        if (!W.isEditable(row)) { unlinkAll(files); return res2.status(409).json({ error: "This report has been submitted; files can't be added" }); }
        const { rows: cnt } = await db.query("SELECT COUNT(*) AS n, COALESCE(MAX(sort_order), -1) AS mx FROM tot_weekly_report_files WHERE report_id = ? AND kind = ? AND removed_at IS NULL", [row.id, kind]);
        if (Number(cnt[0].n) + accepted.length > lim.max) { unlinkAll(files); return res2.status(400).json({ error: `At most ${lim.max} ${kind}s per report (it has ${cnt[0].n})` }); }
        let order = Number(cnt[0].mx);
        for (const f of accepted) {
          order += 1;
          await db.query(
            `INSERT INTO tot_weekly_report_files (report_id, kind, filename, original_name, mime_type, size_bytes, sort_order, uploaded_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [row.id, kind, f.finalName, f.originalname.slice(0, 255), MIME_BY_EXT[f.ext] || "application/octet-stream", f.size, order, req.tot.id]
          );
        }
        await db.query("UPDATE tot_weekly_reports SET revision = revision + 1 WHERE id = ?", [row.id]);
        const fresh = await myReport(db, row.id, req.tot.id);
        const all = (await W.loadFiles(db, [row.id])).get(Number(row.id));
        res2.status(201).json({ report: W.reportToApi(fresh, { files: all }) });
      } catch (e) {
        unlinkAll(files);
        throw e;
      }
    })(req, res, next);
  });
});

router.patch(
  "/mine/:id/files/:fileId",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const row = await myReport(db, req.params.id, req.tot.id, { lock: true });
    if (!row) return res.status(404).json({ error: "Report not found" });
    if (!W.isEditable(row)) return res.status(409).json({ error: "This report has been submitted and can't be edited" });
    const caption = req.body && req.body.caption;
    if (typeof caption !== "string" || caption.length > W.CAPTION_MAX) return res.status(400).json({ error: `caption must be text of at most ${W.CAPTION_MAX} characters` });
    const r = await db.query("UPDATE tot_weekly_report_files SET caption = ? WHERE id = ? AND report_id = ? AND removed_at IS NULL", [caption.trim() || null, toInt(req.params.fileId), row.id]);
    if (!r.affectedRows) return res.status(404).json({ error: "File not found" });
    await db.query("UPDATE tot_weekly_reports SET revision = revision + 1 WHERE id = ?", [row.id]);
    const fresh = await myReport(db, row.id, req.tot.id);
    res.json({ report: W.reportToApi(fresh, { files: (await W.loadFiles(db, [row.id])).get(Number(row.id)) }) });
  })
);

router.post(
  "/mine/:id/files/reorder",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const row = await myReport(db, req.params.id, req.tot.id, { lock: true });
    if (!row) return res.status(404).json({ error: "Report not found" });
    if (!W.isEditable(row)) return res.status(409).json({ error: "This report has been submitted and can't be edited" });
    const { kind, ids } = req.body || {};
    if (!W.LIMITS[kind] || !Array.isArray(ids) || ids.some((i) => toInt(i) == null)) return res.status(400).json({ error: "kind and ids are required" });
    const { rows: cur } = await db.query("SELECT id FROM tot_weekly_report_files WHERE report_id = ? AND kind = ? AND removed_at IS NULL", [row.id, kind]);
    const have = cur.map((c) => Number(c.id)).sort((a, b) => a - b);
    const want = ids.map(Number);
    if (JSON.stringify([...want].sort((a, b) => a - b)) !== JSON.stringify(have)) return res.status(400).json({ error: "ids must list every current file of that kind exactly once" });
    for (let i = 0; i < want.length; i++) await db.query("UPDATE tot_weekly_report_files SET sort_order = ? WHERE id = ?", [i, want[i]]);
    await db.query("UPDATE tot_weekly_reports SET revision = revision + 1 WHERE id = ?", [row.id]);
    const fresh = await myReport(db, row.id, req.tot.id);
    res.json({ report: W.reportToApi(fresh, { files: (await W.loadFiles(db, [row.id])).get(Number(row.id)) }) });
  })
);

router.delete(
  "/mine/:id/files/:fileId",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const row = await myReport(db, req.params.id, req.tot.id, { lock: true });
    if (!row) return res.status(404).json({ error: "Report not found" });
    if (!W.isEditable(row)) return res.status(409).json({ error: "This report has been submitted and can't be edited" });
    const { rows } = await db.query("SELECT id, filename, first_version FROM tot_weekly_report_files WHERE id = ? AND report_id = ? AND removed_at IS NULL", [toInt(req.params.fileId), row.id]);
    if (!rows.length) return res.status(404).json({ error: "File not found" });
    const f = rows[0];
    // Part of a submitted version -> keep it (marked removed) so that
    // version still shows its evidence; never submitted -> delete it.
    let unlink = null;
    if (f.first_version != null) await db.query("UPDATE tot_weekly_report_files SET removed_at = NOW() WHERE id = ?", [f.id]);
    else {
      await db.query("DELETE FROM tot_weekly_report_files WHERE id = ?", [f.id]);
      unlink = path.join(config.uploadsDir, UPLOAD_DIR, f.filename);
    }
    await db.query("UPDATE tot_weekly_reports SET revision = revision + 1 WHERE id = ?", [row.id]);
    const fresh = await myReport(db, row.id, req.tot.id);
    res.json({ report: W.reportToApi(fresh, { files: (await W.loadFiles(db, [row.id])).get(Number(row.id)) }) });
    // after the response is queued; the row is gone only if the commit succeeds
    if (unlink) res.on("finish", () => { if (res.statusCode < 300) fs.unlink(unlink, () => {}); });
  })
);

// -- submit -----------------------------------------------------------------

router.post(
  "/mine/:id/submit",
  requireTot,
  asyncRoute(async (req, res, db) => {
    const row = await myReport(db, req.params.id, req.tot.id, { lock: true });
    if (!row) return res.status(404).json({ error: "Report not found" });
    const revision = Number(req.body && req.body.revision);
    // The same submission sent twice (double click, retry after a timeout):
    // the first one already moved it on and bumped the revision by one.
    if (!W.isEditable(row)) {
      if (revision + 1 === Number(row.revision) && row.status === "submitted") {
        const files = (await W.loadFiles(db, [row.id])).get(Number(row.id));
        return res.json({ alreadySubmitted: true, report: W.reportToApi(row, { files }), notified: null });
      }
      return res.status(409).json({ error: W.EDITABLE.has(row.status) ? "This is an old weekly report; reports are now monthly" : "This report has already been submitted", status: row.status });
    }
    if (revision !== Number(row.revision)) {
      return res.status(409).json({ error: "This report was changed somewhere else. Reload it and check it before submitting.", currentRevision: Number(row.revision) });
    }
    const problems = W.submissionProblems(row);
    if (problems.length) return res.status(400).json({ error: problems.join(". "), problems });

    const ctx = await W.weekContext(db);
    const week = String(row.week_start).slice(0, 10);
    const version = Number(row.version) + 1;
    const files = (await W.loadFiles(db, [row.id])).get(Number(row.id));
    const automatic = await W.automaticData(db, { groupId: row.group_id, authorId: row.author_id, weekStart: week, today: ctx.today });
    const content = W.reportToApi(row).content;
    const snapshot = {
      schema: 1,
      version,
      submittedAt: ctx.now,
      author: { id: req.tot.id, name: req.tot.name, memberCode: req.tot.memberCode },
      group: { id: row.group_id == null ? null : Number(row.group_id), name: row.group_name },
      week: { start: week, end: periodEnd(week), label: periodLabel(week) },
      period: "month",
      content,
      automatic,
      automaticComputedAt: ctx.now,
      files: files.map(({ id, kind, filename, originalName, mimeType, sizeBytes, caption, sortOrder }) => ({ id, kind, filename, originalName, mimeType, sizeBytes, caption, sortOrder })),
      provenance: {
        activities: "Training activities of the Group's trainees in this month credited to this trainer (their own, as provider, or as a co-trainer) -- the rules of Analytics (utils/mtAnalytics.js).",
        attendance: "Attendance records of the trainee rows of those activities, not cancelled and dated up to the submission date; rate = present or partial / recorded.",
        assignments: "Assignments this trainer sent with a due date in this month (or, without a due date, created in it), with their live status at submission.",
        written: "Everything under content was written by the trainer.",
      },
    };
    await db.query(
      "UPDATE tot_weekly_reports SET status = 'submitted', version = ?, revision = revision + 1, submitted_at = NOW(), review_started_at = NULL, reviewed_at = NULL, reviewed_by = NULL WHERE id = ?",
      [version, row.id]
    );
    await db.query("INSERT INTO tot_weekly_report_versions (report_id, version, snapshot, submitted_by) VALUES (?, ?, ?, ?)", [row.id, version, JSON.stringify(snapshot), req.tot.id]);
    // From now on these files are part of a submitted version: the Master
    // Trainer may open them, and removing one later keeps it for history.
    await db.query("UPDATE tot_weekly_report_files SET first_version = ? WHERE report_id = ? AND removed_at IS NULL AND first_version IS NULL", [version, row.id]);
    await W.logEvent(db, { reportId: row.id, actorId: req.tot.id, action: version === 1 ? "submitted" : "resubmitted", from: row.status, to: "submitted", version });

    // In-app notification to every active Master Trainer of the Group, in
    // the same transaction: either the report is submitted AND they are
    // notified, or nothing is saved and the ToT gets an error.
    const mts = await groupMasterTrainers(db, row.group_id, { activeOnly: true });
    const groupName = row.group_name || "your Group";
    for (const mt of mts) {
      await createNotification(db, {
        recipientId: mt.id,
        type: "system",
        title: version === 1 ? "New Monthly Report Submitted" : "Monthly Report Resubmitted",
        body: `${req.tot.name} ${version === 1 ? "submitted" : `resubmitted (version ${version})`} the monthly report for ${groupName} — ${periodLabel(week)}.`,
        relatedEntityType: "weekly_report",
        relatedEntityId: row.id,
      });
    }
    if (!mts.length) await W.logEvent(db, { reportId: row.id, actorId: req.tot.id, action: "no_reviewer", version, comment: "The Group has no active Master Trainer to notify" });

    const fresh = await myReport(db, row.id, req.tot.id);
    res.json({ alreadySubmitted: false, report: W.reportToApi(fresh, { files }), notified: mts.length });
  })
);

// ---------------------------------------------------------------------------
// Master Trainer: review
// ---------------------------------------------------------------------------

const review = express.Router();
review.use(requireMasterTrainer);

review.get(
  "/overview",
  asyncRoute(async (req, res, db) => {
    const { groupId } = req.masterTrainer;
    const ctx = await W.weekContext(db);
    if (!groupId) return res.json({ noGroup: true, context: ctx });
    // any day of a month selects that month
    const week = req.query.week && W.isDate(req.query.week) ? `${req.query.week.slice(0, 7)}-01` : req.query.week || ctx.currentWeek;
    const err = W.weekError(week, ctx);
    if (err) return res.status(400).json({ error: err });
    const [{ rows: tots }, { rows: reports }] = await Promise.all([
      db.query(
        `SELECT s.id, s.full_name, s.created_at, uc.member_code, uc.status
           FROM supervisors s JOIN user_credentials uc ON uc.id = s.id
          WHERE s.group_id = ? AND s.supervisor_type = 'in_training' ORDER BY s.full_name`,
        [groupId]
      ),
      db.query(
        `SELECT r.id, r.author_id, r.status, r.version, r.submitted_at, r.reviewed_at, a.full_name, uc.member_code
           FROM tot_weekly_reports r JOIN supervisors a ON a.id = r.author_id JOIN user_credentials uc ON uc.id = r.author_id
          WHERE r.group_id = ? AND r.week_start = ? AND r.version > 0`,
        [groupId, week]
      ),
    ]);
    const byAuthor = new Map(reports.map((r) => [Number(r.author_id), r]));
    const rowOf = (id, name, code, active, expected) => {
      const r = byAuthor.get(id);
      return {
        id, name, memberCode: code, accountActive: active, expected,
        report: r ? { id: Number(r.id), status: r.status, version: Number(r.version), submittedAt: r.submitted_at, reviewedAt: r.reviewed_at } : null,
      };
    };
    const trainers = [];
    for (const t of tots) {
      const active = t.status === "active";
      const expected = active && W.firstExpectedWeek(ctx.startWeek, t.created_at) <= week;
      if (expected || byAuthor.has(Number(t.id))) trainers.push(rowOf(Number(t.id), t.full_name, t.member_code, active, expected));
    }
    // a report from someone no longer in the Group is still shown
    for (const r of reports) if (!trainers.some((t) => t.id === Number(r.author_id))) trainers.push(rowOf(Number(r.author_id), r.full_name, r.member_code, null, false));
    const exp = trainers.filter((t) => t.expected);
    const st = (s) => reports.filter((r) => r.status === s).length;
    res.json({
      week,
      weekEnd: periodEnd(week),
      label: periodLabel(week),
      prevWeek: week > ctx.startWeek ? shiftMonth(week, -1) : null,
      nextWeek: week < ctx.currentWeek ? shiftMonth(week, 1) : null,
      context: ctx,
      counts: {
        expected: exp.length,
        submitted: reports.length,
        awaitingReview: st("submitted") + st("under_review"),
        changesRequested: st("changes_requested"),
        reviewed: st("reviewed"),
        missing: exp.filter((t) => !t.report).length,
      },
      trainers,
      deadline: null,
    });
  })
);

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

review.get(
  "/reports",
  asyncRoute(async (req, res, db) => {
    const { groupId } = req.masterTrainer;
    const q = req.query;
    for (const k of ["search", "status", "authorId", "from", "to", "sort", "page", "pageSize"]) {
      if (q[k] != null && typeof q[k] !== "string") return res.status(400).json({ error: `Invalid ${k}` });
    }
    if (!groupId) return res.json({ noGroup: true, items: [], total: 0, page: 1, pages: 1, pageSize: 20 });
    const where = ["r.group_id = ?", "r.version > 0"];
    const params = [groupId];
    if (q.status) {
      if (!W.VISIBLE_TO_REVIEWER.includes(q.status)) return res.status(400).json({ error: "Invalid status" });
      where.push("r.status = ?");
      params.push(q.status);
    }
    if (q.authorId) {
      if (toInt(q.authorId) == null) return res.status(400).json({ error: "Invalid authorId" });
      where.push("r.author_id = ?");
      params.push(toInt(q.authorId));
    }
    for (const [k, op] of [["from", ">="], ["to", "<="]]) {
      if (!q[k]) continue;
      if (!W.isDate(q[k])) return res.status(400).json({ error: `Invalid ${k}` });
      where.push(`r.week_start ${op} ?`);
      params.push(q[k]);
    }
    if (q.search) {
      const s = q.search.trim();
      if (s.length > 100) return res.status(400).json({ error: "Invalid search" });
      if (s) {
        const like = `%${escapeLike(s)}%`;
        where.push("(a.full_name LIKE ? OR uc.member_code LIKE ? OR r.summary LIKE ? OR DATE_FORMAT(r.week_start, '%Y-%m-%d') LIKE ?)");
        params.push(like, like, like, like);
      }
    }
    const sorts = { week_desc: "r.week_start DESC, a.full_name", week_asc: "r.week_start ASC, a.full_name", submitted_desc: "r.submitted_at DESC", author: "a.full_name, r.week_start DESC" };
    const sort = q.sort || "week_desc";
    if (!sorts[sort]) return res.status(400).json({ error: "Invalid sort" });
    const page = q.page ? toInt(q.page) : 1;
    const pageSize = q.pageSize ? toInt(q.pageSize) : 20;
    if (!page || page < 1 || !pageSize || pageSize > 100) return res.status(400).json({ error: "Invalid page or pageSize" });
    const base = `FROM tot_weekly_reports r JOIN supervisors a ON a.id = r.author_id JOIN user_credentials uc ON uc.id = r.author_id WHERE ${where.join(" AND ")}`;
    const [{ rows: cnt }, { rows }] = await Promise.all([
      db.query(`SELECT COUNT(*) AS n ${base}`, params),
      db.query(
        `SELECT r.id, r.author_id, r.week_start, r.status, r.version, r.submitted_at, r.reviewed_at, a.full_name, uc.member_code
         ${base} ORDER BY ${sorts[sort]}, r.id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, (page - 1) * pageSize]
      ),
    ]);
    const total = Number(cnt[0].n);
    // File counts for this page only (a per-row subquery in the paged query
    // is evaluated for every matching report before the sort).
    const fileCounts = new Map();
    if (rows.length) {
      const { rows: fc } = await db.query(
        `SELECT report_id, kind, COUNT(*) AS n FROM tot_weekly_report_files
          WHERE report_id IN (?) AND removed_at IS NULL GROUP BY report_id, kind`,
        [rows.map((r) => r.id)]
      );
      for (const x of fc) fileCounts.set(`${x.report_id}:${x.kind}`, Number(x.n));
    }
    res.json({
      total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)),
      items: rows.map((r) => ({
        id: Number(r.id), authorId: Number(r.author_id), authorName: r.full_name, memberCode: r.member_code,
        weekStart: String(r.week_start).slice(0, 10), weekEnd: periodEnd(String(r.week_start).slice(0, 10)), period: W.isMonthStart(String(r.week_start).slice(0, 10)) ? "month" : "week", label: periodLabel(String(r.week_start).slice(0, 10)),
        status: r.status, version: Number(r.version), submittedAt: r.submitted_at, reviewedAt: r.reviewed_at,
        photos: fileCounts.get(`${r.id}:photo`) || 0, documents: fileCounts.get(`${r.id}:document`) || 0,
      })),
    });
  })
);

review.get(
  "/reports/:id",
  asyncRoute(async (req, res, db) => {
    const row = await groupReport(db, req.params.id, req.masterTrainer.groupId);
    if (!row) return res.status(404).json({ error: "Report not found" });
    const version = req.query.version != null ? toInt(req.query.version) : Number(row.version);
    const snapshot = version != null ? await W.versionSnapshot(db, row.id, version) : null;
    if (!snapshot) return res.status(404).json({ error: "That version doesn't exist" });
    const r = W.reportToApi(row);
    // The reviewer sees the submitted version, never unsent draft edits.
    delete r.content;
    delete r.photos;
    delete r.documents;
    res.json({ report: r, snapshot, history: await W.history(db, row.id), canReview: ["submitted", "under_review"].includes(row.status) && version === Number(row.version) });
  })
);

review.post(
  "/reports/:id/start-review",
  asyncRoute(async (req, res, db) => {
    const row = await groupReport(db, req.params.id, req.masterTrainer.groupId, { lock: true });
    if (!row) return res.status(404).json({ error: "Report not found" });
    if (row.status === "submitted") {
      await db.query("UPDATE tot_weekly_reports SET status = 'under_review', review_started_at = NOW(), revision = revision + 1 WHERE id = ?", [row.id]);
      await W.logEvent(db, { reportId: row.id, actorId: req.masterTrainer.id, action: "review_started", from: "submitted", to: "under_review", version: Number(row.version) });
    }
    const fresh = await groupReport(db, row.id, req.masterTrainer.groupId);
    res.json({ status: fresh.status, revision: Number(fresh.revision) });
  })
);

review.post(
  "/reports/:id/decision",
  asyncRoute(async (req, res, db) => {
    const row = await groupReport(db, req.params.id, req.masterTrainer.groupId, { lock: true });
    if (!row) return res.status(404).json({ error: "Report not found" });
    const { decision, comment, revision } = req.body || {};
    if (!["reviewed", "changes_requested"].includes(decision)) return res.status(400).json({ error: "decision must be reviewed or changes_requested" });
    if (comment != null && typeof comment !== "string") return res.status(400).json({ error: "comment must be text" });
    const text = (comment || "").trim();
    if (text.length > W.MAX_TEXT) return res.status(400).json({ error: "The comment is too long" });
    if (decision === "changes_requested" && text.length < 5) return res.status(400).json({ error: "Say what needs to change (a comment is required when asking for changes)" });
    if (!["submitted", "under_review"].includes(row.status)) {
      if (row.status === decision && Number(revision) + 1 === Number(row.revision)) return res.json({ alreadyDone: true, status: row.status, revision: Number(row.revision) });
      return res.status(409).json({ error: `This report is ${row.status.replace("_", " ")}; there is nothing to review`, status: row.status });
    }
    if (Number(revision) !== Number(row.revision)) return res.status(409).json({ error: "This report changed while you were reviewing it. Reload it first.", currentRevision: Number(row.revision) });
    await db.query(
      `UPDATE tot_weekly_reports SET status = ?, reviewed_by = ?, reviewed_at = NOW(), review_comment = ?, revision = revision + 1,
              review_started_at = COALESCE(review_started_at, NOW()) WHERE id = ?`,
      [decision, req.masterTrainer.id, text || null, row.id]
    );
    await W.logEvent(db, { reportId: row.id, actorId: req.masterTrainer.id, action: decision, from: row.status, to: decision, version: Number(row.version), comment: text || null });
    const week = String(row.week_start).slice(0, 10);
    await createNotification(db, {
      recipientId: row.author_id,
      type: "system",
      title: decision === "reviewed" ? "Monthly Report Reviewed" : "Changes Requested on Your Monthly Report",
      body: decision === "reviewed"
        ? `${req.masterTrainer.fullName} reviewed your weekly report for ${periodLabel(week)}.`
        : `${req.masterTrainer.fullName} asked for changes to your weekly report for ${periodLabel(week)}: ${text.slice(0, 200)}`,
      relatedEntityType: "weekly_report",
      relatedEntityId: row.id,
    });
    const fresh = await groupReport(db, row.id, req.masterTrainer.groupId);
    res.json({ alreadyDone: false, status: fresh.status, revision: Number(fresh.revision) });
  })
);

router.use("/review", review);

module.exports = router;
