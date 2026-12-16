// Reads the files of one assignment hand-in from a multipart request, for
// both the trainee route (profile.js) and the supervisor-recipient route
// (supervisor.js). Field "submission" (one file, as before) and/or
// "submissions" (several), MAX_SUBMISSION_FILES in total, each one through
// the same checks a single file always had: allowed type and 25 MB
// (utils/uploads.js submissionUpload), real file content
// (utils/fileTypeCheck.js) and image downsizing (utils/imageOptimize.js).
// On any problem every file of the request is removed from disk.

const fs = require("fs");
const { submissionUpload } = require("./uploads");
const { checkFileContent } = require("./fileTypeCheck");
const { optimizeImageIfPossible } = require("./imageOptimize");
const { MAX_SUBMISSION_FILES } = require("./submissionFiles");

function removeFiles(files) {
  (files || []).forEach((f) => f && f.path && fs.unlink(f.path, () => {}));
}

/** @returns {Promise<{files: object[]} | {error: string, status?: number}>} */
function parseSubmissionUpload(req, res) {
  return new Promise((resolve) => {
    submissionUpload.fields([
      { name: "submission", maxCount: 1 },
      { name: "submissions", maxCount: MAX_SUBMISSION_FILES },
    ])(req, res, async (err) => {
      const files = [...((req.files && req.files.submission) || []), ...((req.files && req.files.submissions) || [])];
      try {
        if (err) {
          removeFiles(files);
          if (err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT") {
            return resolve({ error: `At most ${MAX_SUBMISSION_FILES} files per submission` });
          }
          return resolve({ error: err.message });
        }
        if (!files.length) return resolve({ error: "No file uploaded" });
        if (files.length > MAX_SUBMISSION_FILES) {
          removeFiles(files);
          return resolve({ error: `At most ${MAX_SUBMISSION_FILES} files per submission` });
        }
        for (const f of files) {
          const check = checkFileContent(f.path, ["pdf", "office", "image"]);
          if (!check.safe) {
            removeFiles(files);
            return resolve({ error: files.length > 1 ? `${f.originalname}: ${check.reason}` : check.reason });
          }
        }
        for (const f of files) {
          await optimizeImageIfPossible(f.path, { maxDimension: 1920 });
          // Downsizing an image changes its size on disk.
          try {
            f.size = fs.statSync(f.path).size;
          } catch (_) {
            /* keep multer's size */
          }
        }
        resolve({ files });
      } catch (e) {
        removeFiles(files);
        console.error("[assignments] reading submission files failed:", e);
        resolve({ status: 500, error: "Internal server error" });
      }
    });
  });
}

module.exports = { parseSubmissionUpload, removeFiles };
