// Files attached to an announcement (migration 056), like an assignment's
// files: pictures, videos, audio, PDF, Word, Excel, PowerPoint, up to 10.
//
// The app checks for the table and keeps working exactly as before without
// it: an announcement with no files posts as usual, and one with files is
// refused with a clear message (its uploaded files are removed), so
// deploying the code before running the migration is safe.

const fs = require("fs");
const path = require("path");
const { announcementAttachmentUpload, ANNOUNCEMENT_FILE_KINDS, ANNOUNCEMENT_UPLOAD_MAX_BYTES } = require("./uploads");
const { checkFileContent } = require("./fileTypeCheck");
const { optimizeImageIfPossible } = require("./imageOptimize");

const MAX_ANNOUNCEMENT_FILES = 10;
const NOT_READY = "Files can't be attached to announcements yet. Post it without files for now.";

// Found -> cached for the life of the process. Not found -> checked again
// after RECHECK_MS, so running the migration works without a restart.
const RECHECK_MS = 30 * 1000;
let enabled = false;
let checkedAt = 0;

async function announcementFilesEnabled(db) {
  if (enabled) return true;
  if (Date.now() - checkedAt < RECHECK_MS) return false;
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'announcement_attachments'`
  );
  checkedAt = Date.now();
  enabled = Number(rows[0] && rows[0].n) === 1;
  return enabled;
}

/** Tests only: forget the cached answer. */
function resetAnnouncementFilesCache() {
  enabled = false;
  checkedAt = 0;
}

function removeFiles(files) {
  (files || []).forEach((f) => f && f.path && fs.unlink(f.path, () => {}));
}

function sizeText(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${Math.round(mb)} MB`;
}

/**
 * Express middleware for create/edit: reads a multipart form (files in
 * "attachments") or passes a JSON body through untouched. Every file must
 * have an allowed extension AND real content of that same kind. Sets
 * req.announcementFiles (possibly empty). Any response other than a
 * success removes the uploaded files, so a refused or failed request never
 * leaves an orphan on disk.
 */
function parseAnnouncementUpload(req, res, next) {
  req.announcementFiles = [];
  const contentType = req.headers["content-type"] || "";
  if (!contentType.includes("multipart/form-data")) return next();
  announcementAttachmentUpload.array("attachments", MAX_ANNOUNCEMENT_FILES)(req, res, async (err) => {
    const files = Array.isArray(req.files) ? req.files : [];
    res.on("finish", () => {
      if (res.statusCode >= 300) removeFiles(files);
    });
    if (err) {
      removeFiles(files);
      const message =
        err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT"
          ? `At most ${MAX_ANNOUNCEMENT_FILES} files per announcement`
          : err.code === "LIMIT_FILE_SIZE"
            ? `Each file can be at most ${sizeText(ANNOUNCEMENT_UPLOAD_MAX_BYTES)}`
            : err.message;
      return res.status(400).json({ error: message });
    }
    for (const f of files) {
      const kind = ANNOUNCEMENT_FILE_KINDS[path.extname(f.filename).toLowerCase()];
      const check = kind ? checkFileContent(f.path, [kind]) : { safe: false, reason: "File type not allowed" };
      if (!check.safe) {
        removeFiles(files);
        return res.status(400).json({ error: `${f.originalname}: ${check.reason}` });
      }
    }
    try {
      for (const f of files) {
        if (ANNOUNCEMENT_FILE_KINDS[path.extname(f.filename).toLowerCase()] !== "image") continue;
        const newSize = await optimizeImageIfPossible(f.path, { maxDimension: 1920 });
        if (newSize != null) f.size = newSize;
      }
    } catch (e) {
      // Optimizing is optional; the checked original is still fine to keep.
      console.error("[announcements] image optimization failed, keeping original:", e.message);
    }
    req.announcementFiles = files;
    next();
  });
}

/** Adds rows for uploaded files, numbered after `startPosition`. */
async function insertAnnouncementFiles(db, announcementId, files, uploadedBy, startPosition = 0) {
  let position = startPosition;
  for (const f of files) {
    position += 1;
    await db.query(
      "INSERT INTO announcement_attachments (announcement_id, filename, original_name, size_bytes, position, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)",
      [announcementId, f.filename, f.originalname, f.size || null, position, uploadedBy]
    );
  }
}

/** { announcementId: [{ id, filename, originalName, sizeBytes }] } for the ids given. */
async function loadAnnouncementFiles(db, ids) {
  const out = {};
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  list.forEach((id) => (out[id] = []));
  if (!list.length || !(await announcementFilesEnabled(db))) return out;
  const { rows } = await db.query(
    `SELECT id, announcement_id, filename, original_name, size_bytes FROM announcement_attachments
      WHERE announcement_id IN (?) ORDER BY announcement_id, position, id`,
    [list]
  );
  for (const r of rows) {
    out[r.announcement_id].push({
      id: Number(r.id),
      filename: r.filename,
      originalName: r.original_name,
      sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
    });
  }
  return out;
}

/** Each announcement with its `attachments` list (empty when it has none). */
async function withAnnouncementFiles(db, announcements) {
  const files = await loadAnnouncementFiles(db, announcements.map((a) => a.id));
  return announcements.map((a) => ({ ...a, attachments: files[a.id] || [] }));
}

/** Removes stored files from disk once the response has succeeded. */
function removeStoredAfterSuccess(res, filenames) {
  if (!filenames.length) return;
  res.on("finish", () => {
    if (res.statusCode >= 300) return;
    const config = require("../config");
    for (const name of filenames) {
      if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
      fs.unlink(path.join(config.uploadsDir, "announcements", name), () => {});
    }
  });
}

module.exports = {
  MAX_ANNOUNCEMENT_FILES,
  NOT_READY,
  announcementFilesEnabled,
  resetAnnouncementFilesCache,
  parseAnnouncementUpload,
  insertAnnouncementFiles,
  loadAnnouncementFiles,
  withAnnouncementFiles,
  removeStoredAfterSuccess,
};
