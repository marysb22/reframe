# REFRAME MHS LIBRARY — 2027 BOOK DETAILS SHARED UI QA REPORT

Date: 2026-12-11 · Branch: `feature/library-book-details-2027` (from `main` 888a8ea) · Environment: local development (MySQL 9, `reframe_dev`, headless Chrome).

Production was **not** touched. Nothing was pushed, merged or deployed.

## A. Executive Summary

**What was inspected.** The Library "View Details" dialog for all four roles:

| Role | Page |
|---|---|
| Admin | `AdminDashboard.html` |
| Master Trainer | `masterDashborad.html` |
| ToT | `Totdashboard.html` |
| Trainee | `PersonalProfile.html` |

Also inspected: the path from the dialog to Open & Read, Download, the download-request workflow (Pending, History, approve, reject) and the file route.

**Main defects found (each reproduced and measured before fixing):**

1. **Cover destructively cropped (all roles).**
   - `object-fit: cover` inside a 180 px box. The box stretched to the height of the information column (up to 999 px tall).
   - Measured visible part of the cover: **21–36 %** with a long description, at most **89 %** on mobile. The printed title and author on the cover were cut off.
2. **Four private copies of the same dialog**, already drifted apart:
   - width 700 / 840 / 900 px depending on the role;
   - `dir="auto"` (Arabic) only on the Admin page;
   - different close buttons.
3. **Arabic/RTL text** rendered left-to-right on three of the four pages: the full stop appeared on the wrong side and the paragraph was aligned left.
4. **Actions pushed off-screen.** With a long description, Open & Read and Download were below the fold.
5. **Metadata as plain stacked rows** with no grouping or hierarchy.
6. **Downloaded file name was the random stored name** (`1796938212555-f6f104cd85ad.pdf`) for every role. The server's `Content-Disposition` filename overrides the link's `download` attribute.

**What was changed.**

- One shared component, `public/scripts/book-details.js`, now renders the dialog for every role. Each page keeps only a 9-line `openBookDetails()` that passes its book and its resource-type label.
- Library books now download under their original name.
- No database, record, file, cover or permission was changed.

**What was preserved.**

- The outer Library page (shelf, cards, search, download-requests panel).
- The reader, the download-approval workflow, every permission, and every book record, file and cover.

**Final status: READY** for review. Local only, see L.

## B. Shared Architecture

**Before:**

```
Library card ──► openBookDetails(id)   ×4 copies (one per page) ── own HTML + own 90-line CSS
                       └─► LibraryAccess.renderDetailsActions  (3 pages; Admin had its own buttons)
```

**After:**

```
Library card ──► openBookDetails(id)   ×4 thin wrappers (identical 9 lines)
                       └─► BookDetails.open(book, {typeLabel, coverUrl, renderActions})   scripts/book-details.js
                               ├─ markup, CSS (injected once), cover loading/fallback, Show more,
                               │  Escape, focus, ARIA dialog
                               └─► LibraryAccess.renderDetailsActions(book, el)       scripts/library-access.js
                                       └─ actions from the API's access state; the file route enforces the same rule
```

| Part | Shared or role-specific | Notes |
|---|---|---|
| Dialog layout, typography, cover, metadata, file card, responsive rules, keyboard | **Shared** (`book-details.js`) | Changed once, reaches all four roles |
| Actions (Open & Read / Download / Request download / Pending / Approved / Rejected) | **Shared** (`library-access.js`), role-specific by data | Admin now uses it too; its access state is `granted`, so it gets the same Open & Read + Download as before |
| Modal shell (`#bookDetailsModal`) | Identical in all four pages | Each page's own overlay convention is kept (`.show` on Admin, `.open` elsewhere); the component handles both |
| Book list, reader, request panel | Unchanged, per page | Out of scope; not redesigned |

`tests/library-book-details-shared.test.js` fails if any page brings back a private copy, or if the four shells stop being identical.

## C. Before & After (real screenshots, headless Chrome 1366×900 and 390×844)

All screenshots are in `docs/qa/library-book-details/`. The data is the local ZZBD fixtures (synthetic covers with text printed at the edges, to show cropping); it was removed afterwards.

| | Before | After |
|---|---|---|
| ToT, long description | ![](library-book-details/before-tot-complete.png) | ![](library-book-details/after-tot-complete.png) |
| Admin | ![](library-book-details/before-admin-complete.png) | ![](library-book-details/after-admin-complete.png) |
| Master Trainer, Arabic | ![](library-book-details/before-mt-arabic.png) | ![](library-book-details/after-mt-arabic.png) |
| Trainee, French + landscape cover | ![](library-book-details/before-trainee-french.png) | ![](library-book-details/after-trainee-french.png) |
| Mobile 390 px | ![](library-book-details/before-admin-m-complete.png) | ![](library-book-details/after-tot-m-complete.png) ![](library-book-details/after-mt-m-arabic.png) ![](library-book-details/after-trainee-m-french.png) |

Also captured:

- `after-mt-complete.png`, `after-trainee-complete.png` (same book in all four roles);
- `after-admin-long.png` (very long title, no cover → designed fallback cover);
- `after-admin-mixed.png` (120×180 low-resolution cover shown at natural size, not upscaled; mixed Arabic/English);
- `after-trainee-xss.png` (HTML in the title, author, category and description shown as text).

## D. Role Verification

The same 7 books were opened in each role at desktop and mobile size (10 dialog opens per role).

| Role | Dialog width | Cover visible | Title `dir` | Actions shown | Console errors |
|---|---|---|---|---|---|
| Admin | 940 px (was 840) | **100 %** in 7/7 (was 31–100 %) | auto | Open & Read, Download | 0 |
| Master Trainer | 940 px (was 900) | **100 %** | auto (was none) | Open & Read, Download | 0 |
| ToT | 940 px (was 840) | **100 %** | auto (was none) | Open & Read, Request download → Pending → (approved) Download | 0 new* |
| Trainee | 940 px (was 700) | **100 %** | auto (was none) | Open & Read, Request download → Pending → (rejected) Request download again | 0 new* |

\* One pre-existing 404 on `/api/profile/notification-preferences` on the ToT and Trainee pages, identical before and after. It is unrelated to the Library.

Mobile is 350 px wide for all four roles, with no horizontal overflow.

## E. Functional Verification (real clicks in the real pages)

| Check | Admin | MT | ToT | Trainee |
|---|---|---|---|---|
| Open & Read opens **this** book; details closes; reader opens | ✓ | ✓ | ✓ | ✓ |
| File bytes = original (SHA-256 `6846334a…eb9a`, `%PDF-`) | ✓ | ✓ | ✓ | ✓ |
| Download visible only when allowed | ✓ | ✓ | after approval only | never (rejected) |
| Download 200 `attachment; filename="complete-book.pdf"`, same SHA-256 | ✓ | ✓ | ✓ (after approval) | — |
| Direct `?mode=download` without approval | — | — | **403** (before approval, and for other books after) | **403** |
| Request download → "Pending approval"; Open & Read still available | — | — | ✓ | ✓ |
| Missing file → reader opens; server answers 404 | ✓ | ✓ | ✓ | ✓ |

**Workflow (real API, MT as reviewer):**

| Action | Result |
|---|---|
| Pending list shows both requests | ✓ |
| ToT approves own request | 403 |
| Trainee approves another's request | 403 |
| MT approve | 200 |
| MT reject with reason | 200 |
| Decide again | 409 |
| Unknown request id | 404 |
| History | Trainee = rejected, ToT = approved |
| Access states afterwards | `approved`/`canDownload: true` and `rejected` + reason, as shown in the dialog |

## F. Visual Verification

**Cover.**

- `object-fit: scale-down` in a fixed 360 px frame (250 px on mobile): never cropped, never stretched, never upscaled.
- Portrait 600×900, landscape 1200×700 and low-resolution 120×180 are all 100 % visible.
- Drop shadow follows the real image edge.
- Loading shimmer; the frame size is fixed, so there is no layout shift.
- Broken image → the same fallback as a missing cover.

**Metadata.** Grouped as:

- Header: type pill, category pill, title, author.
- "About this book": clamped to 6 lines, with "Show more" only when text is actually hidden.
- "Publication details": publisher, publication location, country, year, DOI, each its own labelled cell. The last odd cell spans the row.
- "Available file": icon by type, original name, format.
- Footnote: "Added by … on <date>".

Only non-empty values are shown. `null`, `undefined` and empty strings were checked and never rendered.

**Typography.** Lexend for the title, Inter for the body (the app's existing fonts), and the app's colour tokens.

**Buttons.** 42 px high, primary = Open & Read. On mobile they are full width, and the bar stays fixed at the bottom unless an approval note makes it too tall.

**RTL / LTR.** `dir="auto"` on the title, author, description, category, each fact and the file name. Arabic aligns right with correct punctuation; French and English align left; mixed lines work. The close button uses `inset-inline-end`.

**Accessibility.**

- `role="dialog"`, `aria-modal`, `aria-labelledby`.
- Focus moves to Close on open.
- Escape closes the dialog.
- Focus returns to the card that opened it, even when the shelf was re-rendered (verified).

## G. Duplicate Rendering Audit

| Suspected repetition | Finding |
|---|---|
| Duplicate book cards | **None.** Cards = API rows = DB rows (9 = 9 = 9) in every role |
| Duplicate cover downloads | **None.** 30 open/close cycles across all books → the cover was fetched **once** (cached, `private, max-age=86400`) |
| Duplicate dialog content / listeners | **None.** After 30 cycles: 1 image, 1 actions area, 1 injected style tag. The Escape listener is registered once per page |
| Repeated code (the real duplication) | **Four copies** of markup, CSS and render function → replaced by one component (−529 lines in the four pages) |

No database records were changed or deleted to fix any of this.

## H. Security Results

| Test | Result |
|---|---|
| Stored XSS in title, author, category and description (`<img onerror>`, `<script>`, `<svg onload>`) | Rendered as text; `window.__xss` stayed 0 in all 4 roles; also asserted in the isolation test |
| Download without approval (ToT/Trainee) | 403; reading stays inline and uncached, as before |
| No token / forged token on the file route | 401 |
| Approve own request / approve as Trainee | 403 / 403 |
| Request id manipulation | 404 |
| Header injection via a stored original name (`"`, `\`, CR/LF) | Stripped; no injected header; quotes balanced (test) |
| Extension spoofing in download name (`setup.exe` stored as `.pdf`) | Saved as `setup.exe.pdf`: the stored extension always wins (test) |
| Existing suites | `library-download-approval` 61/61, `library-file-security` 17/17 |

No security control was weakened.

## I. Performance Results (local)

| Measurement | Result |
|---|---|
| Open + close the dialog (30 cycles incl. 60 ms waits) | 2.1 s total ≈ 10 ms per cycle of real work; JS heap 2–3 MB, stable |
| `GET /library/books` ×1 / ×10 / ×50 concurrent | p50 25 / 90 / 273 ms, all 200 |
| `GET /library/books/:id/access` ×50 | p50 175 ms, p99 239 ms |
| Small PDF download with the new name lookup ×50 | p50 192 ms, p99 206 ms, all 200 |
| Name lookup query alone | 1.1 ms average (200 runs). `filename` is not indexed, the same as the existing authorization query on this route; runs only on a real download |
| 25 MB PDF read inline ×50 / download ×50 | All complete in ~10–11 s |

One run of 10 concurrent 25 MB downloads had 2 client-side `ECONNRESET`s. It was not reproduced in 120 later requests (60 downloads, 60 reads), and it was not compared on `main`.

No new API calls were added. Opening the dialog uses the already-loaded list, plus the existing access refresh for roles that need approval.

## J. Code Changes

| File | Change | Why |
|---|---|---|
| `backend/public/scripts/book-details.js` (new) | The shared dialog: markup, CSS, cover handling, metadata groups, Show more, ARIA, Escape, focus | One implementation for all roles; fixes defects 1–5 |
| `backend/public/AdminDashboard.html`, `masterDashborad.html`, `Totdashboard.html`, `PersonalProfile.html` | Removed the private dialog CSS (~91 lines), render function and `bookFileInfo`; identical modal shell; 9-line `openBookDetails`; load `book-details.js` (cache-busted `?v=20261211`) | Shared component |
| `backend/public/scripts/library-access.js` | Open & Read closes via `BookDetails.close()` (Admin has no `closeModal`); inline `flex:none` removed so mobile buttons can be full width | Required integration |
| `backend/src/routes/files.js` | Library book downloads use the original name (sanitised, RFC 5987 `filename*`, stored extension kept). Authorization, inline/attachment decision and caching unchanged | Defect 6 |
| `backend/tests/library-book-details-shared.test.js` (new) | 16 checks: one implementation, identical shells, no crop, escaping, dir=auto, safe isolated render | Regression guard |
| `backend/tests/library-download-filename.test.js` (new) | 7 checks: ASCII, Arabic, header injection, extension, inline unchanged, 403/401 unchanged | Regression guard |
| `backend/package.json` | Both tests added to `npm test` | |
| `docs/qa/…` | This report and screenshots | Evidence |

No migration, schema or data change. No permission, business rule or book file changed.

## K. Regression Results

| Command | Passed | Failed | Skipped | Blocked | Total |
|---|---|---|---|---|---|
| `npm test` (full chain, 40 files) | 689 | 0 | 0 | 0 | 689 |
| `node tests/library-book-details-shared.test.js` | 16 | 0 | 0 | 0 | 16 |
| `node tests/library-download-filename.test.js` | 7 | 0 | 0 | 0 | 7 |
| `node tests/library-download-approval.test.js` | 61 | 0 | 0 | 0 | 61 |
| `node tests/library-file-security.test.js` | 17 | 0 | 0 | 0 | 17 |
| Browser: 4 roles × (10 dialog states + 8 functional checks) | all | 0 | 0 | 0 | — |

## L. Deployment Status

| | |
|---|---|
| Local only | **Yes** |
| Committed | Yes, branch `feature/library-book-details-2027` |
| Pushed | No |
| Merged | No |
| Deployed | No |
| Verified in production | No |

## M. Remaining Issues

| Severity | Issue | Evidence | Next action |
|---|---|---|---|
| Low (pre-existing) | Missing file on disk: the reader opens and the browser shows the server's raw `{"error":"File not found"}` inside the frame | Section E | Give the reader (four per-page copies, out of this scope) a proper error state, ideally as a shared reader component |
| Low (pre-existing) | Upload keeps the uploaded extension: a real PDF named `x.pdf.exe` is stored as `.exe` (served only as `attachment`, so it is not executable in the browser) | `library-download-filename` investigation | Normalise the stored extension to the detected content type at upload |
| Info (pre-existing) | `/api/profile/notification-preferences` 404 on the ToT and Trainee pages | Console, before and after | Separate fix |
| Info | One-off `ECONNRESET` under 10 × 25 MB concurrent downloads, locally | Section I | Watch on production; not reproducible here |
| Info | Local DB has two leftover `ZZLIBAUD` books from an older test (not created here, left untouched) | Library list | Clean up with that test's owner |
| Requires production verification | Real covers/titles in production, Safari/iOS rendering, a real large PDF | — | Check after an authorized deploy |
