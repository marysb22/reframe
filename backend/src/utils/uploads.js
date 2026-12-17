const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { checkFileContent } = require("./fileTypeCheck");
const { optimizeImageIfPossible } = require("./imageOptimize");

/**
 * Express middleware factory: run AFTER a file-content check has already
 * confirmed the upload is safe, BEFORE the route creates its DB row. If the
 * uploaded file turns out to be a JPEG/PNG/WEBP, resizes it down to
 * `maxDimension` and recompresses it in place; anything else (a PDF, an
 * animated GIF, a video/audio material) is left untouched. Updates
 * `file.size` to match so a route that stores it (e.g. chat attachments)
 * doesn't record a stale pre-optimization size.
 */
function optimizeUploadedImage(maxDimension) {
  return async (req, res, next) => {
    const files = req.file ? [req.file] : Array.isArray(req.files) ? req.files : [];
    for (const file of files) {
      try {
        const newSize = await optimizeImageIfPossible(file.path, { maxDimension });
        if (newSize != null) file.size = newSize;
      } catch (err) {
        // Optimization is a nice-to-have, not a correctness requirement --
        // the original, already-validated file is still perfectly servable.
        console.error("[uploads] image optimization failed, keeping original:", err);
      }
    }
    next();
  };
}

/**
 * Express middleware factory: run AFTER a multer upload middleware in the
 * same route (so `req.file`/`req.files` already point at bytes actually on
 * disk), BEFORE the route's own handler. multer's own fileFilter only ever
 * sees the client-supplied Content-Type header, which is trivially
 * spoofable -- this reads the real file and rejects anything whose content
 * doesn't match one of `categories` (see fileTypeCheck.js), deleting the
 * now-rejected file rather than leaving it on disk with no DB row pointing
 * at it. A route with an optional attachment (no req.file) is a no-op.
 */
function requireValidFileContent(categories) {
  return (req, res, next) => {
    const files = req.file ? [req.file] : Array.isArray(req.files) ? req.files : [];
    for (const file of files) {
      const result = checkFileContent(file.path, categories);
      if (!result.safe) {
        fs.unlink(file.path, () => {});
        return res.status(400).json({ error: result.reason });
      }
    }
    next();
  };
}

// multer's diskStorage never creates its destination folder -- it just
// fails the upload with ENOENT if it doesn't already exist. That bit
// `uploads/submissions` in production (the folder was never created, so
// every trainee assignment submission was silently erroring even though
// the route logic itself was correct) until this was caught by live
// end-to-end testing rather than by reading the code. Every disk-storage
// destination below now creates its folder on first use instead of
// assuming someone remembered to `mkdir` it by hand.
function ensureUploadDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// multer/busboy decodes the filename from the multipart Content-Disposition
// header as latin1 (the multipart spec's default charset when the browser
// doesn't send RFC 2231 extended encoding, which no mainstream browser
// does for a plain file input) -- any non-ASCII filename (Arabic, accented
// Latin, etc.) therefore arrives mojibake'd (real UTF-8 bytes misread one
// byte at a time as latin1). Re-decoding those same bytes as UTF-8 recovers
// the original text; a plain-ASCII name round-trips through this unchanged,
// so it's always safe to apply, not just for non-ASCII uploads.
function fixOriginalNameEncoding(file) {
  file.originalname = Buffer.from(file.originalname, "latin1").toString("utf8");
}

const eventImageStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    fixOriginalNameEncoding(file);
    cb(null, ensureUploadDir(path.join(config.uploadsDir, "events")));
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`);
  },
});

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const eventImageUpload = multer({
  storage: eventImageStorage,
  limits: { fileSize: 8 * 1024 * 1024 }, // 8MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, WEBP, or GIF images are allowed"));
    }
    cb(null, true);
  },
});

function makeDiskStorage(subfolder) {
  return multer.diskStorage({
    destination: (req, file, cb) => {
      fixOriginalNameEncoding(file);
      cb(null, ensureUploadDir(path.join(config.uploadsDir, subfolder)));
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`);
    },
  });
}

const photoUpload = multer({
  storage: makeDiskStorage("photos"),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, WEBP, or GIF images are allowed"));
    }
    cb(null, true);
  },
});

const ALLOWED_CV_TYPES = new Set(["application/pdf"]);
const cvUpload = multer({
  storage: makeDiskStorage("cv"),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_CV_TYPES.has(file.mimetype)) {
      return cb(new Error("CV must be a PDF"));
    }
    cb(null, true);
  },
});

// Documents: supervisor -> one specific student (PDF, Word, or image)
const ALLOWED_DOCUMENT_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/jpeg",
  "image/png",
]);
const documentUpload = multer({
  storage: makeDiskStorage("documents"),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_DOCUMENT_TYPES.has(file.mimetype)) {
      return cb(new Error("Only PDF, Word, or image files are allowed"));
    }
    cb(null, true);
  },
});

// Learning materials: broader set (PDF/Word/PPT/images/video/audio) per the
// Supervisor Dashboard requirements doc.
const ALLOWED_MATERIAL_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/quicktime",
  "audio/mpeg",
  "audio/wav",
]);
// Was a flat 100MB, which silently rejected real training videos past
// roughly 20-30 minutes at typical recording bitrates -- the actual cause
// of "long videos sometimes fail to share" (there was no request/server
// timeout involved; disk storage already streams the upload rather than
// buffering it in memory, so the file size itself was the only ceiling).
// See config.materialUploadMaxMb.
const MATERIAL_UPLOAD_MAX_BYTES = config.materialUploadMaxMb * 1024 * 1024;
const materialUpload = multer({
  storage: makeDiskStorage("materials"),
  limits: { fileSize: MATERIAL_UPLOAD_MAX_BYTES },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MATERIAL_TYPES.has(file.mimetype)) {
      return cb(new Error("File type not allowed for learning materials"));
    }
    cb(null, true);
  },
});

const submissionUpload = multer({
  storage: makeDiskStorage("submissions"),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_DOCUMENT_TYPES.has(file.mimetype)) {
      return cb(new Error("Only PDF, Word, or image files are allowed"));
    }
    cb(null, true);
  },
});

// Assignment attachments: the instructions/template a Trainer (ToT) attaches
// when creating an assignment -- same allowed types as a submission, since
// it's the same "instructions/reference document" use case in reverse.
const assignmentAttachmentUpload = multer({
  storage: makeDiskStorage("assignments"),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_DOCUMENT_TYPES.has(file.mimetype)) {
      return cb(new Error("Only PDF, Word, or image files are allowed"));
    }
    cb(null, true);
  },
});

// Training/supervision activity attachments (the group-based "Add Session"
// flow) -- same optional reference-document use case as an assignment
// attachment, same allowed types/limit.
const sessionAttachmentUpload = multer({
  storage: makeDiskStorage("sessions"),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_DOCUMENT_TYPES.has(file.mimetype)) {
      return cb(new Error("Only PDF, Word, or image files are allowed"));
    }
    cb(null, true);
  },
});

// A Notes record's own optional "Memo" attachment -- same optional
// reference-document use case as a session/assignment attachment, same
// allowed types/limit.
const noteAttachmentUpload = multer({
  storage: makeDiskStorage("notes"),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_DOCUMENT_TYPES.has(file.mimetype)) {
      return cb(new Error("Only PDF, Word, or image files are allowed"));
    }
    cb(null, true);
  },
});

// Group chat attachments: broader than a plain document (adds Excel/
// PowerPoint/ZIP per the Group Chats feature's requirements) but capped
// lower than learning materials, since chat isn't meant for large media.
// Announcement files (migration 056): pictures, videos, audio, PDF and
// Office files, up to 10 per announcement. Chosen by the file's own
// extension (browsers often send no useful type for .mov or .m4a); the
// route then checks the real bytes match that extension's kind
// (utils/announcementFiles.js), so a renamed file is refused.
const ANNOUNCEMENT_FILE_KINDS = {
  ".jpg": "image", ".jpeg": "image", ".png": "image", ".gif": "image", ".webp": "image",
  ".pdf": "pdf",
  ".doc": "office", ".docx": "office", ".xls": "office", ".xlsx": "office", ".ppt": "office", ".pptx": "office",
  ".mp4": "media", ".mov": "media", ".m4a": "media", ".mp3": "media", ".wav": "media",
};
const ANNOUNCEMENT_UPLOAD_MAX_BYTES = config.announcementUploadMaxMb * 1024 * 1024;
const announcementAttachmentUpload = multer({
  storage: makeDiskStorage("announcements"),
  limits: { fileSize: ANNOUNCEMENT_UPLOAD_MAX_BYTES },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(String(file.originalname || "")).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ANNOUNCEMENT_FILE_KINDS, ext)) {
      return cb(new Error("Only pictures, videos, audio, PDF, Word, Excel or PowerPoint files can be attached"));
    }
    cb(null, true);
  },
});

const ALLOWED_CHAT_ATTACHMENT_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/zip",
  "application/x-zip-compressed",
  // Voice notes recorded in the chat, and audio files.
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
]);
const chatAttachmentUpload = multer({
  storage: makeDiskStorage("chat"),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_CHAT_ATTACHMENT_TYPES.has(file.mimetype)) {
      return cb(new Error("That file type isn't supported in chat"));
    }
    cb(null, true);
  },
});

module.exports = {
  eventImageUpload,
  photoUpload,
  cvUpload,
  documentUpload,
  materialUpload,
  MATERIAL_UPLOAD_MAX_BYTES,
  submissionUpload,
  assignmentAttachmentUpload,
  announcementAttachmentUpload,
  ANNOUNCEMENT_FILE_KINDS,
  ANNOUNCEMENT_UPLOAD_MAX_BYTES,
  sessionAttachmentUpload,
  noteAttachmentUpload,
  chatAttachmentUpload,
  requireValidFileContent,
  optimizeUploadedImage,
  // Only chatRooms.js's multipart middleware chain is array-based, so
  // that's the only route that consumes a ready-made middleware here.
  // Every other upload route (admin/designer/profile/supervisor) uses
  // multer's callback style instead and calls checkFileContent(...)
  // directly inline -- see those routes for the equivalent check.
  checkChatAttachmentContent: requireValidFileContent(["pdf", "office", "image", "zip", "voice", "media"]),
  optimizeChatAttachmentImage: optimizeUploadedImage(1600),
};
