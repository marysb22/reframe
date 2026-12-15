// A document's own Title and Description (migration 054).
//
// Before this, a document was only its file: every list showed the file
// name. Migration 054 adds two nullable columns to `documents`:
//   title        short name shown instead of the file name (required on
//                every new upload once the columns exist)
//   description  optional longer text shown under the title
// Older rows keep title NULL and keep showing their file name.
//
// The app checks for the columns and keeps working exactly as before
// without them (uploads still work, the Title/Description are just not
// stored), so deploying the code before running the migration is safe.

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 2000;

// Found -> cached for the life of the process. Not found -> checked again
// after RECHECK_MS, so running the migration works without a restart.
const RECHECK_MS = 30 * 1000;
let enabled = false;
let checkedAt = 0;

async function documentDetailsEnabled(db) {
  if (enabled) return true;
  if (Date.now() - checkedAt < RECHECK_MS) return false;
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'documents'
        AND COLUMN_NAME IN ('title', 'description')`
  );
  checkedAt = Date.now();
  enabled = Number(rows[0] && rows[0].n) === 2;
  return enabled;
}

/** Tests only: forget the cached answer. */
function resetDocumentDetailsCache() {
  enabled = false;
  checkedAt = 0;
}

// Plain one-line text: no control characters (tabs, new lines, NUL...).
// The description may keep its new lines (\n), nothing else.
function clean(value, { multiline }) {
  let s = String(value).replace(/\r\n?/g, "\n");
  s = multiline ? s.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "") : s.replace(/[\u0000-\u001F\u007F]/g, " ");
  return s.trim();
}

/**
 * Reads { title, description } from a request body (JSON or multipart).
 * Returns { value: { title, description } } or { error }.
 * The title is required; the description is optional (null when empty).
 */
function readDocumentDetails(body) {
  const b = body || {};
  if (b.title === undefined || b.title === null || typeof b.title === "object") {
    return { error: "Add a title for this document" };
  }
  const title = clean(b.title, { multiline: false }).replace(/ {2,}/g, " ");
  if (!title) return { error: "Add a title for this document" };
  if ([...title].length > TITLE_MAX) return { error: `The title can be at most ${TITLE_MAX} characters` };

  let description = null;
  if (b.description !== undefined && b.description !== null) {
    if (typeof b.description === "object") return { error: "The description must be text" };
    const d = clean(b.description, { multiline: true });
    if ([...d].length > DESCRIPTION_MAX) return { error: `The description can be at most ${DESCRIPTION_MAX} characters` };
    description = d || null;
  }
  return { value: { title, description } };
}

/**
 * For an upload: the details to store, or { error }. When the columns
 * don't exist yet, returns { value: null } (nothing to store, upload goes
 * on as before) without validating, so an older database never blocks an
 * upload.
 */
async function uploadDocumentDetails(db, body) {
  if (!(await documentDetailsEnabled(db))) return { value: null };
  return readDocumentDetails(body);
}

/**
 * The extra INSERT pieces for an upload's details: appended to a fixed
 * column list, so nothing changes when details is null (no columns yet).
 */
function detailsInsertParts(details) {
  if (!details) return { cols: "", marks: "", values: [] };
  return { cols: ", title, description", marks: ",?,?", values: [details.title, details.description] };
}

module.exports = {
  TITLE_MAX,
  DESCRIPTION_MAX,
  documentDetailsEnabled,
  resetDocumentDetailsCache,
  readDocumentDetails,
  uploadDocumentDetails,
  detailsInsertParts,
};
