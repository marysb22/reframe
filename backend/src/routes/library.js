// The Library: a standalone Books feature, deliberately separate from the
// existing Learning Materials feature (own router, own section on every
// dashboard) even though it reuses the same `learning_materials` table as
// pure storage (material_type = 'book') and the same upload infrastructure.
// Every authenticated role can read it; only Admin/Master Trainer/ToT can
// add or remove a book -- enforced here, not just by hiding a button.
const express = require("express");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { pool } = require("../db");
const { requireAuth, requireAdmin, requireAdminPermission, asyncRoute } = require("../middleware/auth");
const { materialUpload } = require("../utils/uploads");
const { optimizeImageIfPossible } = require("../utils/imageOptimize");
const { checkFileContent } = require("../utils/fileTypeCheck");
const { createUploadGuard, hashFile } = require("../utils/uploadGuard");
const { checkAndRecord } = require("../utils/rateLimit");
const libraryAccess = require("../utils/libraryAccess");
const libraryLoans = require("../utils/libraryLoans");
const { createNotification } = require("../utils/notifications");

const router = express.Router();

router.use(requireAuth);

// Library actions have always been open to every Supervisor (Master
// Trainer or ToT) -- migration 025's admin_permissions table only ever
// governs an Admin account's own access, never a Supervisor's, so this
// only enforces anything when the caller's role is 'admin'. A Supervisor
// (or any other role, on the read-only GET) passes through unchanged.
function requireAdminPermissionIfAdmin(code) {
  const gate = requireAdminPermission(code);
  return (req, res, next) => {
    if (req.user.role !== "admin") return next();
    return gate(req, res, next);
  };
}

// The user-facing "Type" dropdown -- a controlled list distinct from the
// existing material_type column (which only distinguishes a Library row
// from an ordinary Material). Mirrors the schema's own chk_resource_type
// CHECK constraint; kept here too so a bad value 400s with a clear message
// instead of surfacing as a raw DB error.
const RESOURCE_TYPES = [
  "book", "article", "research_paper", "academic_paper", "thesis",
  "ebook", "reference", "guide", "report", "other",
];

// A plain controlled list, not a DB table -- same idiom as RESOURCE_TYPES
// above (kept in sync with the frontend's own copy by convention, not by
// a shared source file, since this is a static HTML/JS frontend with no
// build step). Validated server-side so a request that bypasses the
// dropdown can't write an inconsistent value ("Lebanon" vs "lebanon").
const COUNTRIES = require("../utils/countries");

const CURRENT_YEAR = new Date().getFullYear();

// Mirrors each column's actual VARCHAR width in learning_materials so an
// over-length value 400s with a clear message instead of reaching MySQL and
// coming back as an unhandled "Data too long for column" -- discovered via
// security testing (long-input case) surfacing as a raw 500.
const FIELD_LIMITS = {
  title: 255, author: 255, publisher: 255, publicationLocation: 255,
  category: 100, country: 100, doi: 255,
};
const FIELD_LABELS = {
  title: "Title", author: "Author", publisher: "Publisher",
  publicationLocation: "Publication location", category: "Category",
  country: "Country", doi: "DOI",
};

function findTooLongField(body) {
  for (const [field, max] of Object.entries(FIELD_LIMITS)) {
    const value = body[field];
    if (value != null && String(value).trim().length > max) {
      return `${FIELD_LABELS[field]} must be ${max} characters or fewer`;
    }
  }
  return null;
}

// Blocks a double-click/rapid-repeat book upload from the SAME account
// before the second request even starts streaming its file to disk. Its
// own guard instance -- independent from the one routes/supervisor.js
// uses for Materials -- so a book upload and a material upload from the
// same account never block each other.
const { markStarted: markUploadStarted, markFinished: markUploadFinished } = createUploadGuard();

function toBook(row) {
  const createdByRole = row.admin_id ? "Admin" : row.supervisor_type === "primary" ? "Master Trainer" : "ToT";
  const createdByName = row.admin_id ? row.admin_name : row.supervisor_name;
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    description: row.description,
    category: row.category,
    filename: row.filename,
    originalName: row.original_name,
    coverImage: row.cover_image,
    publisher: row.publisher,
    publicationLocation: row.publication_location,
    publicationYear: row.publication_year,
    resourceType: row.resource_type,
    country: row.country,
    doi: row.doi,
    createdByName,
    createdByRole,
    createdAt: row.created_at,
  };
}

function withAccess(book, access) {
  const a = access || { required: true, status: "none" };
  // Every account may READ a book (the file route serves it inline, no
  // download); canDownload says whether it may also be saved as a file.
  const canDownload = a.status === "granted" || a.status === "approved";
  return { ...book, access: { ...a, canDownload } };
}

// GET /api/library/books -- the one shared list, every role sees the same
// set (books have no per-student/caseload targeting, unlike Materials).
router.get(
  "/books",
  requireAdminPermissionIfAdmin("library.view"),
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(
      `SELECT lm.*, adm.full_name AS admin_name, sup.full_name AS supervisor_name, sup.supervisor_type
       FROM learning_materials lm
       LEFT JOIN admin_users adm ON adm.id = lm.admin_id
       LEFT JOIN supervisors sup ON sup.id = lm.supervisor_id
       WHERE lm.material_type = 'book'
       ORDER BY lm.created_at DESC`
    );

    // Fetched once per request, not per row -- an admin's own granted set
    // never differs row to row. A non-admin's canDelete/canEdit never
    // depends on this at all (see the ?? below), so this stays empty for
    // every other role.
    let adminGranted = new Set();
    if (req.user.role === "admin") {
      const { rows: permRows } = await db.query(
        "SELECT permission_code FROM admin_permissions WHERE admin_id = ?",
        [req.user.id]
      );
      adminGranted = new Set(permRows.map((p) => p.permission_code));
    }

    // Download approval (migration 041): each book carries the caller's own
    // access state, and the stored filename is withheld until the caller
    // may actually receive the file -- the file route enforces the same
    // rule independently (routes/files.js), so this only keeps the page
    // from holding a link that would 403 anyway.
    const who = await libraryAccess.describeUser(db, req.user);
    const access = await libraryAccess.accessForBooks(db, req.user, who, rows);

    const books = rows.map((r) => ({
      ...withAccess(toBook(r), access.get(Number(r.id))),
      canDelete:
        (req.user.role === "admin" && adminGranted.has("library.delete")) ||
        (req.user.role === "supervisor" && Number(r.supervisor_id) === Number(req.user.id)),
      canEdit: req.user.role === "admin" && adminGranted.has("library.edit"),
    }));
    res.json({ books, reviewer: Boolean(await libraryAccess.reviewerScope(db, req.user, who)) });
  })
);

// POST /api/library/books -- Admin, Master Trainer, and ToT only. A Trainee
// (or Designer) calling this directly gets a 403, not just a missing button.
router.post("/books", requireAdminPermissionIfAdmin("library.add"), (req, res) => {
  if (!["admin", "supervisor"].includes(req.user.role)) {
    return res.status(403).json({ error: "You don't have permission to add to the Library" });
  }

  // Stops a double-click/rapid-repeat submission from this account before
  // its file is even streamed to disk -- see markUploadStarted above.
  if (!markUploadStarted(req.user.id)) {
    return res.status(409).json({ error: "Upload already in progress." });
  }

  materialUpload.fields([
    { name: "file", maxCount: 1 },
    { name: "coverImage", maxCount: 1 },
  ])(req, res, async (err) => {
    if (err) {
      markUploadFinished(req.user.id);
      return res.status(400).json({ error: err.message });
    }

    const file = req.files && req.files.file && req.files.file[0];
    const cover = req.files && req.files.coverImage && req.files.coverImage[0];
    const fail = (status, error) => {
      if (file) fs.unlink(file.path, () => {});
      if (cover) fs.unlink(cover.path, () => {});
      markUploadFinished(req.user.id);
      return res.status(status).json({ error });
    };
    try {
      const { title, author, description, category, publisher, publicationLocation, resourceType, country, doi } = req.body || {};
      if (!title || !title.trim()) return fail(400, "Title is required");
      if (!author || !author.trim()) return fail(400, "Author is required");
      if (!resourceType || !RESOURCE_TYPES.includes(resourceType)) {
        return fail(400, `Type is required and must be one of: ${RESOURCE_TYPES.join(", ")}`);
      }
      if (country && !COUNTRIES.includes(country)) {
        return fail(400, "Country must be chosen from the provided list");
      }
      const tooLong = findTooLongField(req.body || {});
      if (tooLong) return fail(400, tooLong);
      if (!file) return fail(400, "A book file is required");

      let publicationYear = null;
      if (req.body.publicationYear != null && req.body.publicationYear !== "") {
        publicationYear = Number(req.body.publicationYear);
        if (!Number.isInteger(publicationYear) || publicationYear < 1000 || publicationYear > CURRENT_YEAR + 1) {
          return fail(400, `Publication year must be a whole number between 1000 and ${CURRENT_YEAR + 1}`);
        }
      }

      const check = checkFileContent(file.path, ["pdf", "office", "image", "media"]);
      if (!check.safe) return fail(400, check.reason);
      if (cover) {
        const coverCheck = checkFileContent(cover.path, ["image"]);
        if (!coverCheck.safe) return fail(400, "Cover image: " + coverCheck.reason);
        await optimizeImageIfPossible(cover.path, { maxDimension: 800 });
      }
      await optimizeImageIfPossible(file.path, { maxDimension: 1920 });

      // Same book already in the Library, by content -- not filename, so a
      // rename can't defeat this and two different files that happen to
      // share a filename are correctly NOT flagged. Checked globally
      // (across every uploader), scoped to material_type='book' -- the
      // whole point of a shared Library is one entry per real book.
      const fileHash = await hashFile(file.path);
      const { rows: existingRows } = await pool.query(
        "SELECT id FROM learning_materials WHERE material_type = 'book' AND file_hash = ?",
        [fileHash]
      );
      if (existingRows.length) return fail(409, "This book already exists in the Library.");

      // Creator comes ONLY from the authenticated session -- never a
      // client-supplied field.
      let supervisorId = null;
      let adminId = null;
      let createdByName;
      let createdByRole;
      if (req.user.role === "admin") {
        const { rows } = await pool.query("SELECT full_name FROM admin_users WHERE id = ?", [req.user.id]);
        adminId = req.user.id;
        createdByName = (rows[0] && rows[0].full_name) || req.user.member_code;
        createdByRole = "Admin";
      } else {
        const { rows } = await pool.query("SELECT full_name, supervisor_type FROM supervisors WHERE id = ?", [req.user.id]);
        supervisorId = req.user.id;
        createdByName = (rows[0] && rows[0].full_name) || req.user.member_code;
        createdByRole = rows[0] && rows[0].supervisor_type === "primary" ? "Master Trainer" : "ToT";
      }

      const insert = await pool.query(
        `INSERT INTO learning_materials
           (supervisor_id, admin_id, student_id, title, author, description, category, material_type, filename, original_name, cover_image, publisher, publication_location, publication_year, resource_type, file_hash, country, doi)
         VALUES (?,?,NULL,?,?,?,?,'book',?,?,?,?,?,?,?,?,?,?)`,
        [
          supervisorId, adminId, title.trim(), author.trim(), description || null, category || null,
          file.filename, file.originalname, cover ? cover.filename : null,
          publisher || null, publicationLocation ? String(publicationLocation).trim() : null, publicationYear, resourceType, fileHash,
          country || null, doi ? doi.trim() : null,
        ]
      );
      await pool.query(
        "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'book added', 'learning_materials', ?)",
        [req.user.id, insert.insertId]
      );
      markUploadFinished(req.user.id);

      res.status(201).json({
        id: insert.insertId,
        title: title.trim(),
        author: author.trim(),
        description: description || null,
        category: category || null,
        publisher: publisher || null,
        publicationLocation: publicationLocation ? String(publicationLocation).trim() : null,
        publicationYear,
        resourceType,
        country: country || null,
        doi: doi ? doi.trim() : null,
        filename: file.filename,
        originalName: file.originalname,
        coverImage: cover ? cover.filename : null,
        createdByName,
        createdByRole,
        createdAt: new Date().toISOString(),
        canDelete: true,
      });
    } catch (e) {
      if (file) fs.unlink(file.path, () => {});
      if (cover) fs.unlink(cover.path, () => {});
      markUploadFinished(req.user.id);
      // The SELECT-then-INSERT duplicate check above (line ~144) has a real
      // race window: two different accounts uploading the identical file
      // within that window can both pass the SELECT before either commits.
      // uniq_materials_book_hash (migration 022's generated column) is what
      // actually prevents the duplicate row in that case -- this turns that
      // DB-level rejection into the same friendly 409 the common case
      // already returns, instead of falling through to a confusing 500.
      // Confirmed reproducible: tested this exact race directly against
      // the DB before adding this catch.
      if (e.code === "ER_DUP_ENTRY") {
        return res.status(409).json({ error: "This book already exists in the Library." });
      }
      console.error("[library] failed to add book:", e);
      res.status(500).json({ error: "Internal server error" });
    }
  });
});

// DELETE /api/library/books/:id -- Admin can remove any book; a Supervisor
// (Master Trainer or ToT) only one they added themselves. Trainee/Designer
// always 403 (role check never even reaches the ownership check).
router.delete(
  "/books/:id",
  requireAdminPermissionIfAdmin("library.delete"),
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query("SELECT * FROM learning_materials WHERE id = ? AND material_type = 'book'", [req.params.id]);
    const book = rows[0];
    if (!book) return res.status(404).json({ error: "Book not found" });

    const isOwner = req.user.role === "admin" || (req.user.role === "supervisor" && Number(book.supervisor_id) === Number(req.user.id));
    if (!isOwner) return res.status(403).json({ error: "You can only remove a book you added" });

    // Pending download requests for this book can no longer be decided --
    // close them (status 'cancelled', kept as history) in the same
    // transaction, so no reviewer is left with an Accept button for a file
    // that no longer exists. Decided requests are left exactly as they are.
    await db.query(
      "UPDATE library_download_requests SET status = 'cancelled', decided_at = NOW() WHERE requested_material_id = ? AND status = 'pending'",
      [req.params.id]
    );
    await db.query("DELETE FROM learning_materials WHERE id = ?", [req.params.id]);
    for (const field of ["filename", "cover_image"]) {
      if (book[field]) {
        const filePath = path.join(config.uploadsDir, "materials", book[field]);
        fs.unlink(filePath, (err) => {
          if (err && err.code !== "ENOENT") console.error("Failed to delete library file:", err);
        });
      }
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'book deleted', 'learning_materials', ?, ?)",
      [req.user.id, req.params.id, JSON.stringify(book)]
    );
    res.json({ success: true });
  })
);

// PUT /api/library/books/:id -- metadata-only edit (no re-upload; the file/
// cover themselves are unchanged, same as there's never been a way to
// replace them without deleting and re-adding). Admin only, gated on
// library.edit -- Supervisors have never had an edit capability here and
// this doesn't add one; deleting and re-adding remains their only path,
// exactly as before.
router.put(
  "/books/:id",
  requireAdmin,
  requireAdminPermission("library.edit"),
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query("SELECT id FROM learning_materials WHERE id = ? AND material_type = 'book'", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Book not found" });

    const { title, author, description, category, publisher, publicationLocation, resourceType, country, doi } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: "Title is required" });
    if (!author || !String(author).trim()) return res.status(400).json({ error: "Author is required" });
    if (!resourceType || !RESOURCE_TYPES.includes(resourceType)) {
      return res.status(400).json({ error: `Type is required and must be one of: ${RESOURCE_TYPES.join(", ")}` });
    }
    if (country && !COUNTRIES.includes(country)) {
      return res.status(400).json({ error: "Country must be chosen from the provided list" });
    }
    const tooLong = findTooLongField(req.body || {});
    if (tooLong) return res.status(400).json({ error: tooLong });
    let publicationYear = null;
    if (req.body.publicationYear != null && req.body.publicationYear !== "") {
      publicationYear = Number(req.body.publicationYear);
      if (!Number.isInteger(publicationYear) || publicationYear < 1000 || publicationYear > CURRENT_YEAR + 1) {
        return res.status(400).json({ error: `Publication year must be a whole number between 1000 and ${CURRENT_YEAR + 1}` });
      }
    }

    await db.query(
      `UPDATE learning_materials SET
         title = ?, author = ?, description = ?, category = ?, publisher = ?, publication_location = ?, publication_year = ?,
         resource_type = ?, country = ?, doi = ?
       WHERE id = ?`,
      [
        title.trim(), author.trim(), description || null, category || null, publisher || null,
        publicationLocation ? String(publicationLocation).trim() : null, publicationYear,
        resourceType, country || null, doi ? doi.trim() : null,
        req.params.id,
      ]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'book edited', 'learning_materials', ?)",
      [req.user.id, req.params.id]
    );

    const { rows: updated } = await db.query(
      `SELECT lm.*, adm.full_name AS admin_name, sup.full_name AS supervisor_name, sup.supervisor_type
       FROM learning_materials lm
       LEFT JOIN admin_users adm ON adm.id = lm.admin_id
       LEFT JOIN supervisors sup ON sup.id = lm.supervisor_id
       WHERE lm.id = ?`,
      [req.params.id]
    );
    res.json({ ...toBook(updated[0]), canDelete: true });
  })
);

// GET /api/library/online-search?doi= -- optional lookup an Admin or
// Supervisor can use while filling the Add Book form; never writes
// anything itself (see POST /books, still the only way a book actually
// gets saved) -- purely fetches candidate metadata for the caller to
// review and edit before submitting.
//
// This used to look ISBN up via Open Library. Now that the Library's only
// identifier is DOI, it looks the DOI up via Crossref's free, keyless
// metadata API (api.crossref.org/works/<doi> -- verified directly against
// the live API, including a real 404 for an unknown DOI, before wiring this
// in) -- Crossref is the actual DOI registration agency's own public
// lookup, i.e. the correct provider for a DOI, not a repurposed ISBN
// catalog. Crossref's records (mostly journal articles/papers/theses) have
// no "place published" concept the way a physical book does, so
// publicationLocation is deliberately left unmapped here -- never guessed
// -- exactly like Open Library's own lookup left country unmapped for the
// same reason. Crossref also has no cover-image field, so coverImageUrl is
// always null here (never faked).
router.get(
  "/online-search",
  (req, res, next) => {
    if (!["admin", "supervisor"].includes(req.user.role)) {
      return res.status(403).json({ error: "You don't have permission to use Library search" });
    }
    next();
  },
  requireAdminPermissionIfAdmin("library.add"),
  asyncRoute(async (req, res) => {
    const doi = (req.query.doi || "").trim();
    if (!doi) return res.status(400).json({ error: "A valid DOI is required" });

    // Every call here forwards straight to Crossref, an external API this
    // app doesn't control -- with nothing capping it, one account (or a
    // leaked token) hammering this route fast enough could get this
    // server's own IP rate-limited or blocked by Crossref, breaking the
    // lookup for every user, not just the caller. Keyed by account, not IP
    // -- a shared office network legitimately has several people using
    // this at once.
    const rate = checkAndRecord(`library-online-search:${req.user.id}`, { max: 20, windowMs: 60 * 1000 });
    if (rate.blocked) {
      return res.status(429).json({ error: `Too many lookups -- try again in ${rate.retryAfterSeconds}s.` });
    }

    let work;
    try {
      const upstream = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (upstream.status === 404) return res.status(404).json({ error: "No record found for that DOI" });
      if (!upstream.ok) throw new Error(`Crossref responded ${upstream.status}`);
      const body = await upstream.json();
      work = body.message;
    } catch (err) {
      console.error("[library] online search failed:", err.message);
      return res.status(502).json({ error: "Couldn't reach the online catalog. You can still enter details manually." });
    }

    const author = Array.isArray(work.author) && work.author.length
      ? work.author.map((a) => [a.given, a.family].filter(Boolean).join(" ")).filter(Boolean).join(", ") || null
      : null;
    const dateParts = (work["published-print"] || work["published-online"] || work.created || {})["date-parts"];
    const publicationYear = Array.isArray(dateParts) && Array.isArray(dateParts[0]) ? dateParts[0][0] || null : null;
    // Crossref abstracts (when present at all) come wrapped in JATS XML
    // tags (e.g. "<jats:p>...</jats:p>") -- stripped to plain text rather
    // than dumping raw markup into the Description field.
    const description = typeof work.abstract === "string" ? work.abstract.replace(/<[^>]+>/g, "").trim() || null : null;

    res.json({
      title: (Array.isArray(work.title) && work.title[0]) || null,
      author,
      publisher: work.publisher || null,
      publicationLocation: null,
      publicationYear,
      description,
      coverImageUrl: null,
      doi,
    });
  })
);

// ============================================================================
// Download approval (migration 041)
//
//   POST /books/:id/download-requests        requester asks for one file
//   GET  /books/:id/access                   requester's live state for one book
//   GET  /download-requests/mine             requester's own history
//   GET  /download-requests                  reviewer list (scoped), ?status=pending|decided|all&q=&ids=
//   GET  /download-requests/pending-count    reviewer badge
//   GET  /download-requests/:id              reviewer (in scope) or the requester
//   POST /download-requests/:id/decision     reviewer: { decision: 'approve'|'reject', reason? }
//
// Every rule lives in utils/libraryAccess.js; files.js enforces the same
// rule on the bytes themselves.
// ============================================================================

const REQUEST_SELECT = `
  SELECT r.*, tg.name AS group_name, lm.resource_type, lm.category, lm.author,
         lm.id AS live_material_id
    FROM library_download_requests r
    LEFT JOIN trainer_groups tg ON tg.id = r.group_id
    LEFT JOIN learning_materials lm ON lm.id = r.material_id`;

function toRequest(r) {
  return {
    id: r.id,
    bookId: r.requested_material_id,
    bookAvailable: r.live_material_id != null,
    title: r.material_title,
    originalName: r.material_original_name,
    author: r.author || null,
    resourceType: r.resource_type || null,
    category: r.category || null,
    requesterId: r.requester_id,
    requesterName: r.requester_name,
    requesterRole: r.requester_role,
    requesterRoleLabel: libraryAccess.ROLE_LABELS[r.requester_role] || r.requester_role,
    groupId: r.group_id,
    groupName: r.group_name || null,
    status: r.status,
    reviewerName: r.reviewer_name,
    rejectionReason: r.rejection_reason,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
  };
}

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// POST /api/library/books/:id/download-requests
// Idempotent: a second click (or a retried request) returns the request
// that is already pending -- or the approval already held -- instead of
// creating another row or another round of notifications.
router.post(
  "/books/:id/download-requests",
  asyncRoute(async (req, res, db) => {
    const bookId = parseId(req.params.id);
    if (!bookId) return res.status(400).json({ error: "Invalid book" });

    const who = await libraryAccess.describeUser(db, req.user);
    if (libraryAccess.bypassesApproval(who)) {
      return res.status(400).json({ error: "You can already download Library files; no request is needed." });
    }
    if (who.kind === "other") return res.status(403).json({ error: "You don't have access to the Library" });

    // Lock the book row: a concurrent delete can't slip between this check
    // and the insert, and two submissions by the same user serialize here.
    const { rows: books } = await db.query(
      "SELECT id, title, original_name, file_hash, supervisor_id, filename FROM learning_materials WHERE id = ? AND material_type = 'book' FOR UPDATE",
      [bookId]
    );
    const book = books[0];
    if (!book) return res.status(404).json({ error: "Book not found" });
    if (!book.filename) return res.status(409).json({ error: "This item has no file to download." });

    const access = (await libraryAccess.accessForBooks(db, req.user, who, [book])).get(bookId);
    if (access.status === "granted" || access.status === "approved" || access.status === "pending") {
      return res.json({ created: false, access });
    }

    const rate = checkAndRecord(`library-download-request:${req.user.id}`, { max: 30, windowMs: 60 * 60 * 1000 });
    if (rate.blocked) {
      return res.status(429).json({ error: `Too many requests -- try again in ${rate.retryAfterSeconds}s.` });
    }

    let insertId;
    try {
      const ins = await db.query(
        `INSERT INTO library_download_requests
           (material_id, requested_material_id, material_title, material_original_name, file_hash,
            requester_id, requester_name, requester_role, group_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [book.id, book.id, book.title, book.original_name, book.file_hash || null,
         req.user.id, who.name, who.kind, who.groupId]
      );
      insertId = ins.insertId;
    } catch (e) {
      // uniq_ldr_one_pending: a concurrent submission already created the
      // pending row -- report that one, create nothing.
      if (e.code === "ER_DUP_ENTRY") {
        const again = (await libraryAccess.accessForBooks(db, req.user, who, [book])).get(bookId);
        return res.json({ created: false, access: again });
      }
      throw e;
    }

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'library download requested', 'library_download_requests', ?, ?)",
      [req.user.id, insertId, JSON.stringify({ bookId: book.id, fileHash: book.file_hash || null, groupId: who.groupId })]
    );

    const reviewers = (await libraryAccess.reviewersFor(db, who.groupId)).filter((id) => id !== Number(req.user.id));
    const roleLabel = libraryAccess.ROLE_LABELS[who.kind] || who.kind;
    for (const recipientId of reviewers) {
      await createNotification(db, {
        recipientId,
        type: "system",
        title: "Library download request",
        body: `${who.name} (${roleLabel}) asked to download “${book.title}”.`,
        relatedEntityType: "download_request",
        relatedEntityId: insertId,
      });
    }

    const created = (await libraryAccess.accessForBooks(db, req.user, who, [book])).get(bookId);
    res.status(201).json({ created: true, access: created, reviewersNotified: reviewers.length });
  })
);

// GET /api/library/books/:id/access -- the requester's live state for one
// book, so the details dialog never acts on a stale list.
router.get(
  "/books/:id/access",
  asyncRoute(async (req, res, db) => {
    const bookId = parseId(req.params.id);
    if (!bookId) return res.status(400).json({ error: "Invalid book" });
    const { rows } = await db.query(
      "SELECT id, filename, file_hash, supervisor_id FROM learning_materials WHERE id = ? AND material_type = 'book'",
      [bookId]
    );
    if (!rows.length) return res.status(404).json({ error: "Book not found" });
    const who = await libraryAccess.describeUser(db, req.user);
    const access = (await libraryAccess.accessForBooks(db, req.user, who, rows)).get(bookId);
    const canDownload = access.status === "granted" || access.status === "approved";
    res.json({ access: { ...access, canDownload }, filename: rows[0].filename });
  })
);

// GET /api/library/download-requests/mine
router.get(
  "/download-requests/mine",
  asyncRoute(async (req, res, db) => {
    const { rows } = await db.query(`${REQUEST_SELECT} WHERE r.requester_id = ? ORDER BY r.id DESC LIMIT 200`, [req.user.id]);
    res.json({ requests: rows.map(toRequest) });
  })
);

async function scopeOr403(req, res, db) {
  const who = await libraryAccess.describeUser(db, req.user);
  const scope = await libraryAccess.reviewerScope(db, req.user, who);
  if (!scope) {
    res.status(403).json({ error: "You don't have permission to review download requests" });
    return null;
  }
  return { who, scope };
}

// GET /api/library/download-requests/pending-count
router.get(
  "/download-requests/pending-count",
  asyncRoute(async (req, res, db) => {
    const who = await libraryAccess.describeUser(db, req.user);
    const scope = await libraryAccess.reviewerScope(db, req.user, who);
    if (!scope) return res.json({ count: 0, reviewer: false });
    const { rows } = await db.query(
      `SELECT COUNT(*) AS c FROM library_download_requests r WHERE r.status = 'pending' AND ${scope.sql}`,
      scope.params
    );
    res.json({ count: Number(rows[0].c), reviewer: true });
  })
);

// GET /api/library/download-requests?status=pending|decided|all&q=&ids=1,2
router.get(
  "/download-requests",
  asyncRoute(async (req, res, db) => {
    const ctx = await scopeOr403(req, res, db);
    if (!ctx) return;
    const clauses = [ctx.scope.sql];
    const params = [...ctx.scope.params];
    const status = String(req.query.status || "pending");
    if (status === "pending") clauses.push("r.status = 'pending'");
    else if (status === "decided") clauses.push("r.status <> 'pending'");
    if (req.query.ids) {
      const ids = String(req.query.ids).split(",").map(parseId).filter(Boolean).slice(0, 100);
      if (!ids.length) return res.json({ requests: [] });
      clauses.push("r.id IN (?)");
      params.push(ids);
    }
    const q = String(req.query.q || "").trim().slice(0, 100);
    if (q) {
      clauses.push("(r.requester_name LIKE ? OR r.material_title LIKE ? OR r.material_original_name LIKE ? OR tg.name LIKE ?)");
      const like = `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      params.push(like, like, like, like);
    }
    const { rows } = await db.query(
      `${REQUEST_SELECT} WHERE ${clauses.join(" AND ")}
        ORDER BY (r.status = 'pending') DESC, r.created_at DESC, r.id DESC LIMIT 200`,
      params
    );
    res.json({ requests: rows.map(toRequest) });
  })
);

// GET /api/library/download-requests/:id
router.get(
  "/download-requests/:id",
  asyncRoute(async (req, res, db) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid request" });
    const { rows } = await db.query(`${REQUEST_SELECT} WHERE r.id = ?`, [id]);
    const row = rows[0];
    // Same 404 for "doesn't exist" and "not yours to see": an id outside
    // the caller's scope reveals nothing about whether it exists.
    if (!row) return res.status(404).json({ error: "Request not found" });
    if (row.requester_id != null && Number(row.requester_id) === Number(req.user.id)) {
      return res.json({ request: toRequest(row), canDecide: false });
    }
    const who = await libraryAccess.describeUser(db, req.user);
    const scope = await libraryAccess.reviewerScope(db, req.user, who);
    if (!scope) return res.status(404).json({ error: "Request not found" });
    const { rows: inScope } = await db.query(
      `SELECT 1 FROM library_download_requests r WHERE r.id = ? AND ${scope.sql}`,
      [id, ...scope.params]
    );
    if (!inScope.length) return res.status(404).json({ error: "Request not found" });
    res.json({ request: toRequest(row), canDecide: row.status === "pending" && row.live_material_id != null });
  })
);

// POST /api/library/download-requests/:id/decision  { decision, reason? }
// The first valid decision wins: the row is locked (FOR UPDATE) and the
// UPDATE itself is conditional on status = 'pending', so a second reviewer
// -- or a retried click -- gets 409 and changes nothing.
router.post(
  "/download-requests/:id/decision",
  asyncRoute(async (req, res, db) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid request" });
    const { decision } = req.body || {};
    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({ error: "decision must be 'approve' or 'reject'" });
    }
    let reason = (req.body || {}).reason;
    reason = reason == null ? null : String(reason).trim();
    if (reason && reason.length > 500) return res.status(400).json({ error: "Reason must be 500 characters or fewer" });
    if (decision === "approve") reason = null;

    const ctx = await scopeOr403(req, res, db);
    if (!ctx) return;

    const { rows } = await db.query(
      `SELECT r.* FROM library_download_requests r WHERE r.id = ? AND ${ctx.scope.sql} FOR UPDATE`,
      [id, ...ctx.scope.params]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: "Request not found" });
    if (row.requester_id != null && Number(row.requester_id) === Number(req.user.id)) {
      return res.status(403).json({ error: "You can't decide your own request" });
    }
    if (row.status !== "pending") {
      return res.status(409).json({
        error: `This request was already ${row.status}${row.reviewer_name ? " by " + row.reviewer_name : ""}.`,
        status: row.status,
      });
    }
    if (row.requester_id == null) return res.status(409).json({ error: "The requesting account no longer exists." });
    if (row.material_id == null) return res.status(409).json({ error: "This file is no longer in the Library." });

    const newStatus = decision === "approve" ? "approved" : "rejected";
    const upd = await db.query(
      `UPDATE library_download_requests
          SET status = ?, reviewer_id = ?, reviewer_name = ?, rejection_reason = ?, decided_at = NOW()
        WHERE id = ? AND status = 'pending'`,
      [newStatus, req.user.id, ctx.who.name, reason || null, id]
    );
    if (!upd.affectedRows) return res.status(409).json({ error: "This request was already decided." });

    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, ?, 'library_download_requests', ?, ?, ?)",
      [
        req.user.id,
        decision === "approve" ? "library download approved" : "library download rejected",
        id,
        JSON.stringify({ status: "pending" }),
        JSON.stringify({ status: newStatus, reason: reason || null, bookId: row.material_id, requesterId: row.requester_id }),
      ]
    );

    await createNotification(db, {
      recipientId: row.requester_id,
      type: "system",
      title: decision === "approve" ? "Download approved" : "Download request rejected",
      body:
        decision === "approve"
          ? `You can now download “${row.material_title}” from the Library.`
          : `Your request to download “${row.material_title}” was not approved.${reason ? " Reason: " + reason : ""}`,
      relatedEntityType: "library_book",
      relatedEntityId: row.material_id,
    });

    // The request is settled for every reviewer, not just this one: clear
    // its unread notifications so no one else is prompted to act on it.
    await db.query(
      "UPDATE notifications SET is_read = TRUE WHERE related_entity_type = 'download_request' AND related_entity_id = ? AND is_read = FALSE",
      [id]
    );

    const { rows: fresh } = await db.query(`${REQUEST_SELECT} WHERE r.id = ?`, [id]);
    res.json({ request: toRequest(fresh[0]) });
  })
);

// ============================================================================
// Borrowings (migration 058): a ToT or an Admin records that a person
// borrowed a Library book; the person sees it under My Borrowings. Rules,
// scope and reminders live in utils/libraryLoans.js. Every route answers
// "not enabled" (and changes nothing) until migration 058 has been run.
// ============================================================================

const NOT_ENABLED = "Borrowings need the database update (SQL 058) first.";

async function loansEnabledOr409(res, db) {
  if (await libraryLoans.hasLoansTable(db)) return true;
  res.status(409).json({ error: NOT_ENABLED, enabled: false });
  return false;
}

async function manageCtx(req, db) {
  const who = await libraryAccess.describeUser(db, req.user);
  const scope = await libraryLoans.manageScope(db, req.user, who);
  return { who, scope };
}

// Reminders are also sent by the hourly worker (server.js); running the
// sweep here too means a loan that became overdue today shows -- and is
// reminded -- the moment anyone opens the Library, not up to an hour later.
// A failure here never blocks the page: the worker retries.
async function sweepQuietly(db) {
  try {
    await libraryLoans.sweepLoanReminders(db);
  } catch (err) {
    console.error("[libraryLoans] sweep on read failed:", err.message);
  }
}

// GET /api/library/loans/mine -- the caller's own loans (My Borrowings),
// open ones first, plus whether they may record loans for others.
router.get(
  "/loans/mine",
  asyncRoute(async (req, res, db) => {
    const isBorrower = req.user.role !== "admin";
    if (!(await libraryLoans.hasLoansTable(db))) return res.json({ enabled: false, loans: [], canManage: false, isBorrower });
    await sweepQuietly(db);
    const today = await libraryLoans.todayStr(db);
    const { rows } = await db.query(
      `${libraryLoans.LOAN_SELECT}
        WHERE l.borrower_id = ?
        ORDER BY (l.returned_on IS NULL) DESC, CASE WHEN l.returned_on IS NULL THEN l.due_on END ASC,
                 l.returned_on DESC, l.id DESC
        LIMIT 300`,
      [req.user.id]
    );
    const { scope } = await manageCtx(req, db);
    res.json({
      enabled: true,
      today,
      dueSoonDays: libraryLoans.DUE_SOON_DAYS,
      loans: rows.map((r) => libraryLoans.toLoan(r, today)),
      canManage: Boolean(scope),
      // An Admin never borrows (they record loans for others); every other
      // account has My Borrowings, even while it's empty.
      isBorrower,
    });
  })
);

// GET /api/library/loans/borrowers?q= -- who the caller may record a loan for.
router.get(
  "/loans/borrowers",
  asyncRoute(async (req, res, db) => {
    if (!(await loansEnabledOr409(res, db))) return;
    const { who, scope } = await manageCtx(req, db);
    if (!scope) return res.status(403).json({ error: "You don't have permission to record borrowings" });
    const q = String(req.query.q || "").trim().slice(0, 100);
    res.json({ borrowers: await libraryLoans.borrowerChoices(db, req.user, who, { q }) });
  })
);

// The most loans one list returns (newest-first beyond that; a search or a
// filter narrows it, and the answer says when it was cut).
const LOANS_LIST_MAX = 1000;

// GET /api/library/loans?status=active|due_soon|overdue|returned|all&q=&ids=1,2
router.get(
  "/loans",
  asyncRoute(async (req, res, db) => {
    if (!(await loansEnabledOr409(res, db))) return;
    const { scope } = await manageCtx(req, db);
    if (!scope) return res.status(403).json({ error: "You don't have permission to see borrowings" });
    await sweepQuietly(db);
    const today = await libraryLoans.todayStr(db);
    const clauses = [scope.sql];
    const params = [...scope.params];
    const status = String(req.query.status || "active");
    if (status === "active") clauses.push("l.returned_on IS NULL");
    else if (status === "overdue") { clauses.push("l.returned_on IS NULL AND l.due_on < ?"); params.push(today); }
    else if (status === "due_soon") {
      clauses.push("l.returned_on IS NULL AND l.due_on >= ? AND l.due_on <= ?");
      params.push(today, libraryLoans.addDays(today, libraryLoans.DUE_SOON_DAYS));
    }
    else if (status === "returned") clauses.push("l.returned_on IS NOT NULL");
    else if (status !== "all") return res.status(400).json({ error: "Unknown status filter" });
    if (req.query.ids) {
      const ids = String(req.query.ids).split(",").map(parseId).filter(Boolean).slice(0, 100);
      if (!ids.length) return res.json({ loans: [], today, overdueCount: 0, counts: { active: 0, dueSoon: 0, overdue: 0, returned: 0 }, truncated: false });
      clauses.push("l.id IN (?)");
      params.push(ids);
    }
    const q = String(req.query.q || "").trim().slice(0, 100);
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      clauses.push("(l.borrower_name LIKE ? OR l.book_title LIKE ? OR l.book_author LIKE ? OR lm.title LIKE ? OR lm.author LIKE ? OR tg.name LIKE ?)");
      params.push(like, like, like, like, like, like);
    }
    const { rows } = await db.query(
      `${libraryLoans.LOAN_SELECT}
        WHERE ${clauses.join(" AND ")}
        ORDER BY (l.returned_on IS NULL) DESC, CASE WHEN l.returned_on IS NULL THEN l.due_on END ASC,
                 l.returned_on DESC, l.id DESC
        LIMIT ${LOANS_LIST_MAX + 1}`,
      params
    );
    const truncated = rows.length > LOANS_LIST_MAX;
    if (truncated) rows.length = LOANS_LIST_MAX;
    // The numbers at the top of the panel: everything in the caller's scope,
    // whatever filter or search is on.
    const { rows: c } = await db.query(
      `SELECT COALESCE(SUM(l.returned_on IS NULL), 0) AS active,
              COALESCE(SUM(l.returned_on IS NULL AND l.due_on < ?), 0) AS overdue,
              COALESCE(SUM(l.returned_on IS NULL AND l.due_on >= ? AND l.due_on <= ?), 0) AS due_soon,
              COALESCE(SUM(l.returned_on IS NOT NULL), 0) AS returned
         FROM library_loans l WHERE ${scope.sql}`,
      [today, today, libraryLoans.addDays(today, libraryLoans.DUE_SOON_DAYS), ...scope.params]
    );
    const counts = {
      active: Number(c[0].active),
      dueSoon: Number(c[0].due_soon),
      overdue: Number(c[0].overdue),
      returned: Number(c[0].returned),
    };
    res.json({ today, loans: rows.map((r) => libraryLoans.toLoan(r, today)), overdueCount: counts.overdue, counts, truncated });
  })
);

function cleanNote(v) {
  if (v == null) return { value: null };
  const s = String(v).trim();
  if (s.length > 500) return { error: "Note must be 500 characters or fewer" };
  return { value: s || null };
}

// The most people one "Record borrowing" may cover (a whole group at once).
const MAX_BORROWERS_PER_RECORD = 200;

function cleanText(v, max, label, required) {
  const s = v == null ? "" : String(v).trim().replace(/\s+/g, " ");
  if (!s) return required ? { error: `${label} is required` } : { value: null };
  if (s.length > max) return { error: `${label} must be ${max} characters or fewer` };
  return { value: s };
}

// Records one book for one or more people. bookRef is { id } for a book in
// the Library, or { manual: true } for a book that isn't in the Library
// (title, author, category typed in the form; material_id stays NULL).
// Body: borrowerIds: [..] (or borrowerId), borrowedOn?, dueOn | loanDays, note?
// One loan per person. Nothing is recorded when any check fails, except
// that people who already have this book out are skipped (and listed back).
async function recordLoans(req, res, db, bookRef) {
  if (!(await loansEnabledOr409(res, db))) return;
  const { who, scope } = await manageCtx(req, db);
  if (!scope) return res.status(403).json({ error: "You don't have permission to record borrowings" });

  const body = req.body || {};
  let rawIds = Array.isArray(body.borrowerIds) ? body.borrowerIds : body.borrowerId != null ? [body.borrowerId] : [];
  const borrowerIds = [];
  for (const raw of rawIds) {
    const id = parseId(raw);
    if (!id) return res.status(400).json({ error: "Invalid person in the list" });
    if (!borrowerIds.includes(id)) borrowerIds.push(id);
  }
  if (!borrowerIds.length) return res.status(400).json({ error: "Choose who is borrowing the book" });
  if (borrowerIds.length > MAX_BORROWERS_PER_RECORD) {
    return res.status(400).json({ error: `You can record up to ${MAX_BORROWERS_PER_RECORD} people at once` });
  }
  const today = await libraryLoans.todayStr(db);

  const borrowedOn = body.borrowedOn == null || body.borrowedOn === "" ? today : String(body.borrowedOn);
  if (!libraryLoans.isDate(borrowedOn)) return res.status(400).json({ error: "Borrowed date is not a valid date" });
  if (borrowedOn > today) return res.status(400).json({ error: "Borrowed date can't be in the future" });
  if (libraryLoans.daysBetween(borrowedOn, today) > libraryLoans.MAX_LOAN_DAYS) {
    return res.status(400).json({ error: "Borrowed date can't be more than a year ago" });
  }

  let dueOn;
  if (body.dueOn != null && body.dueOn !== "") {
    dueOn = String(body.dueOn);
    if (!libraryLoans.isDate(dueOn)) return res.status(400).json({ error: "Return date is not a valid date" });
  } else {
    const days = Number(body.loanDays);
    if (!Number.isInteger(days) || days < 1 || days > libraryLoans.MAX_LOAN_DAYS) {
      return res.status(400).json({ error: `Loan period must be 1 to ${libraryLoans.MAX_LOAN_DAYS} days` });
    }
    dueOn = libraryLoans.addDays(borrowedOn, days);
  }
  const period = libraryLoans.daysBetween(borrowedOn, dueOn);
  if (period < 1) return res.status(400).json({ error: "Return date must be after the borrowed date" });
  if (period > libraryLoans.MAX_LOAN_DAYS) return res.status(400).json({ error: "A loan can't be longer than a year" });
  const note = cleanNote(body.note);
  if (note.error) return res.status(400).json({ error: note.error });

  let manual = null;
  if (bookRef.manual) {
    const title = cleanText(body.bookTitle, 255, "Book title", true);
    if (title.error) return res.status(400).json({ error: title.error });
    const author = cleanText(body.bookAuthor, 255, "Author", false);
    if (author.error) return res.status(400).json({ error: author.error });
    const category = cleanText(body.bookCategory, 100, "Category", false);
    if (category.error) return res.status(400).json({ error: category.error });
    manual = { title: title.value, author: author.value, category: category.value };
  }

  // The same rule as the list the dialog shows: a ToT only for their own
  // active trainees, an Admin for any active trainee or trainer. One person
  // outside it and nothing is recorded.
  const borrowers = await libraryLoans.borrowerChoices(db, req.user, who, { ids: borrowerIds });
  if (borrowers.length !== borrowerIds.length) {
    return res.status(403).json({ error: borrowerIds.length === 1 ? "You can't record a borrowing for this person" : "You can't record a borrowing for some of these people" });
  }
  const byId = new Map(borrowers.map((b) => [b.id, b]));

  // Lock first, so two staff recording the same book for the same person at
  // the same moment can't both succeed: the Library book row, or (for a
  // book that isn't in the Library) the borrowers' account rows.
  let book;
  if (manual) {
    await db.query(
      `SELECT id FROM user_credentials WHERE id IN (${borrowerIds.map(() => "?").join(", ")}) ORDER BY id FOR UPDATE`,
      borrowerIds
    );
    book = { id: null, ...manual };
  } else {
    const { rows: books } = await db.query(
      "SELECT id, title, author, category FROM learning_materials WHERE id = ? AND material_type = 'book' FOR UPDATE",
      [bookRef.id]
    );
    if (!books[0]) return res.status(404).json({ error: "Book not found" });
    book = books[0];
  }

  // Who already has this book out (still open): skipped, not doubled. A
  // locking read, so that after waiting on the lock above it sees what the
  // other request just saved (a plain read would see the older snapshot).
  const { rows: openRows } = await db.query(
    `SELECT borrower_id FROM library_loans
      WHERE returned_on IS NULL AND borrower_id IN (${borrowerIds.map(() => "?").join(", ")})
        AND ${manual ? "material_id IS NULL AND book_title = ?" : "material_id = ?"}
      FOR UPDATE`,
    [...borrowerIds, manual ? manual.title : book.id]
  );
  const alreadyOut = new Set(openRows.map((r) => Number(r.borrower_id)));

  const created = [];
  const skipped = [];
  for (const id of borrowerIds) {
    const borrower = byId.get(id);
    if (alreadyOut.has(id)) {
      skipped.push({ id, name: borrower.name });
      continue;
    }
    try {
      const ins = await db.query(
        `INSERT INTO library_loans
           (material_id, book_title, book_author, book_category, borrower_id, borrower_name, borrower_role, group_id,
            issued_by, issued_by_name, issued_on, due_on, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [book.id, book.title, book.author || null, book.category || null, borrower.id, borrower.name, borrower.role,
         borrower.groupId, req.user.id, who.name, borrowedOn, dueOn, note.value]
      );
      created.push({ id: ins.insertId, borrower });
    } catch (e) {
      // uniq_loan_one_active, should the check above ever be raced.
      if (e.code === "ER_DUP_ENTRY") {
        skipped.push({ id, name: borrower.name });
        continue;
      }
      throw e;
    }
  }

  if (!created.length) {
    return res.status(409).json({
      error: skipped.length === 1
        ? `${skipped[0].name} already has “${book.title}” on loan. Mark it returned first.`
        : `All of them already have “${book.title}” on loan.`,
      skipped,
    });
  }

  for (const c of created) {
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'library loan recorded', 'library_loans', ?, ?)",
      [req.user.id, c.id, JSON.stringify({
        bookId: book.id, ...(manual ? { notInLibrary: true, title: book.title, author: book.author, category: book.category } : {}),
        borrowerId: c.borrower.id, issuedOn: borrowedOn, dueOn, note: note.value,
      })]
    );
    if (c.borrower.id !== Number(req.user.id)) {
      await createNotification(db, {
        recipientId: c.borrower.id,
        type: "system",
        title: "Library book borrowed",
        body: `You borrowed “${book.title}”. Please return it to the Library by ${libraryLoans.fmtDate(dueOn)}.`,
        relatedEntityType: "library_loan",
        relatedEntityId: c.id,
      });
    }
  }
  // A loan recorded late (already overdue or due within 2 days) is
  // reminded now, like any other.
  const ids = created.map((c) => c.id);
  await libraryLoans.sweepLoanReminders(db, { onlyIds: ids });

  const { rows } = await db.query(
    `${libraryLoans.LOAN_SELECT} WHERE l.id IN (${ids.map(() => "?").join(", ")}) ORDER BY l.borrower_name ASC, l.id ASC`,
    ids
  );
  const loans = rows.map((r) => libraryLoans.toLoan(r, today));
  res.status(201).json({ loan: loans.find((l) => l.id === ids[0]) || loans[0], loans, skipped });
}

// POST /api/library/books/:id/loans -- a book in the Library.
router.post(
  "/books/:id/loans",
  asyncRoute(async (req, res, db) => {
    const bookId = parseId(req.params.id);
    if (!bookId) {
      if (!(await loansEnabledOr409(res, db))) return;
      return res.status(400).json({ error: "Invalid book" });
    }
    await recordLoans(req, res, db, { id: bookId });
  })
);

// POST /api/library/loans { bookTitle, bookAuthor?, bookCategory?, ... } --
// a book that isn't in the Library.
router.post(
  "/loans",
  asyncRoute(async (req, res, db) => {
    await recordLoans(req, res, db, { manual: true });
  })
);

// Locks one loan inside the caller's scope, or answers 404 (the same answer
// for "doesn't exist" and "not yours": an id outside the scope reveals nothing).
async function lockLoanInScope(req, res, db) {
  if (!(await loansEnabledOr409(res, db))) return null;
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid borrowing" });
    return null;
  }
  const ctx = await manageCtx(req, db);
  if (!ctx.scope) {
    res.status(403).json({ error: "You don't have permission to change borrowings" });
    return null;
  }
  const { rows } = await db.query(
    `SELECT l.* FROM library_loans l WHERE l.id = ? AND ${ctx.scope.sql} FOR UPDATE`,
    [id, ...ctx.scope.params]
  );
  if (!rows.length) {
    res.status(404).json({ error: "Borrowing not found" });
    return null;
  }
  return { ...ctx, loan: rows[0], id };
}

async function freshLoan(db, id) {
  const today = await libraryLoans.todayStr(db);
  const { rows } = await db.query(`${libraryLoans.LOAN_SELECT} WHERE l.id = ?`, [id]);
  return libraryLoans.toLoan(rows[0], today);
}

// The loan is settled: nobody needs to act on its earlier reminders.
async function clearLoanReminders(db, id) {
  await db.query(
    "UPDATE notifications SET is_read = TRUE WHERE related_entity_type = 'library_loan' AND related_entity_id = ? AND is_read = FALSE",
    [id]
  );
}

// POST /api/library/loans/:id/return { returnedOn? }
router.post(
  "/loans/:id/return",
  asyncRoute(async (req, res, db) => {
    const ctx = await lockLoanInScope(req, res, db);
    if (!ctx) return;
    const { loan } = ctx;
    if (loan.returned_on) {
      return res.status(409).json({ error: `This book was already marked returned${loan.returned_by_name ? " by " + loan.returned_by_name : ""}.` });
    }
    const today = await libraryLoans.todayStr(db);
    const body = req.body || {};
    const returnedOn = body.returnedOn == null || body.returnedOn === "" ? today : String(body.returnedOn);
    if (!libraryLoans.isDate(returnedOn)) return res.status(400).json({ error: "Return date is not a valid date" });
    if (returnedOn > today) return res.status(400).json({ error: "Return date can't be in the future" });
    if (returnedOn < String(loan.issued_on).slice(0, 10)) return res.status(400).json({ error: "Return date can't be before the borrowed date" });

    const upd = await db.query(
      "UPDATE library_loans SET returned_on = ?, returned_by = ?, returned_by_name = ?, updated_at = NOW() WHERE id = ? AND returned_on IS NULL",
      [returnedOn, req.user.id, ctx.who.name, ctx.id]
    );
    if (!upd.affectedRows) return res.status(409).json({ error: "This book was already marked returned." });
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'library loan returned', 'library_loans', ?, ?, ?)",
      [req.user.id, ctx.id, JSON.stringify({ returnedOn: null, dueOn: String(loan.due_on).slice(0, 10) }), JSON.stringify({ returnedOn })]
    );
    await clearLoanReminders(db, ctx.id);
    res.json({ loan: await freshLoan(db, ctx.id) });
  })
);

// POST /api/library/loans/:id/extend { dueOn }
router.post(
  "/loans/:id/extend",
  asyncRoute(async (req, res, db) => {
    const ctx = await lockLoanInScope(req, res, db);
    if (!ctx) return;
    const { loan } = ctx;
    if (loan.returned_on) return res.status(409).json({ error: "This book was already returned." });
    const today = await libraryLoans.todayStr(db);
    const dueOn = String((req.body || {}).dueOn || "");
    const oldDue = String(loan.due_on).slice(0, 10);
    const issuedOn = String(loan.issued_on).slice(0, 10);
    if (!libraryLoans.isDate(dueOn)) return res.status(400).json({ error: "Choose a valid new return date" });
    if (dueOn <= oldDue) return res.status(400).json({ error: "The new return date must be after the current one" });
    if (dueOn <= today) return res.status(400).json({ error: "The new return date must be after today" });
    if (libraryLoans.daysBetween(issuedOn, dueOn) > libraryLoans.MAX_LOAN_DAYS) {
      return res.status(400).json({ error: "A loan can't be longer than a year" });
    }

    const upd = await db.query(
      `UPDATE library_loans
          SET due_on = ?, renewals_count = renewals_count + 1, last_renewed_on = ?,
              due_soon_notified_at = NULL, overdue_notified_at = NULL, updated_at = NOW()
        WHERE id = ? AND returned_on IS NULL AND due_on = ?`,
      [dueOn, today, ctx.id, oldDue]
    );
    if (!upd.affectedRows) return res.status(409).json({ error: "This borrowing changed meanwhile. Please refresh and try again." });
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'library loan extended', 'library_loans', ?, ?, ?)",
      [req.user.id, ctx.id, JSON.stringify({ dueOn: oldDue }), JSON.stringify({ dueOn })]
    );
    await clearLoanReminders(db, ctx.id);
    if (loan.borrower_id != null && Number(loan.borrower_id) !== Number(req.user.id)) {
      const { rows: active } = await db.query("SELECT 1 FROM user_credentials WHERE id = ? AND status = 'active'", [loan.borrower_id]);
      if (active.length) {
        const { rows: t } = await db.query("SELECT COALESCE(lm.title, l.book_title) AS title FROM library_loans l LEFT JOIN learning_materials lm ON lm.id = l.material_id WHERE l.id = ?", [ctx.id]);
        await createNotification(db, {
          recipientId: loan.borrower_id,
          type: "system",
          title: "Library loan extended",
          body: `Your loan of “${t[0].title}” was extended. The new return date is ${libraryLoans.fmtDate(dueOn)}.`,
          relatedEntityType: "library_loan",
          relatedEntityId: ctx.id,
        });
      }
    }
    await libraryLoans.sweepLoanReminders(db, { onlyIds: [ctx.id] });
    res.json({ loan: await freshLoan(db, ctx.id) });
  })
);

// DELETE /api/library/loans/:id -- a borrowing recorded by mistake (wrong
// person or wrong book). Only an open loan; a returned one is history.
router.delete(
  "/loans/:id",
  asyncRoute(async (req, res, db) => {
    const ctx = await lockLoanInScope(req, res, db);
    if (!ctx) return;
    const { loan } = ctx;
    if (loan.returned_on) return res.status(409).json({ error: "A returned borrowing is kept as history and can't be removed." });
    await db.query("DELETE FROM library_loans WHERE id = ?", [ctx.id]);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values) VALUES (?, 'library loan removed', 'library_loans', ?, ?)",
      [req.user.id, ctx.id, JSON.stringify({
        bookId: loan.material_id, bookTitle: loan.book_title, borrowerId: loan.borrower_id, borrowerName: loan.borrower_name,
        issuedOn: String(loan.issued_on).slice(0, 10), dueOn: String(loan.due_on).slice(0, 10),
      })]
    );
    await db.query("DELETE FROM notifications WHERE related_entity_type = 'library_loan' AND related_entity_id = ?", [ctx.id]);
    res.json({ removed: true });
  })
);

module.exports = router;
