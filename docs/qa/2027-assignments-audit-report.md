# Assignments audit: data model, one lifecycle, idempotency and tracked email

Branch `fix/assignments-audit-2027`, starting from `main` at `ae656df`. Not merged, not pushed, not deployed. Migration 047 has been applied to the **local dev database only**.

## 1. Root cause of the duplicate "hi hi hi" trainee cards
- **The trainee page shows one card per `assignments` row.** That row is the trainee's own copy of an assignment.
- **Duplicates within one assignment are already impossible.** Migration 042 added `UNIQUE (batch_id, student_id)`.
- **So three cards mean three separate create requests.** Each request produced its own batch, or its own legacy row.
- **The server had no create idempotency.** The "New assignment" form disables its button while saving. But three situations still created a second assignment with the same content:
  - a slow response;
  - a network retry;
  - the user closing the window and pressing Save again.
- **The title "hi" suggests manual test entries.**
- **Nothing is merged or deleted by title.** Two assignments with the same title can be legitimate.

The read-only queries in section 12 show, from production data, whether the three "hi" rows were created seconds apart (a duplicate create) or deliberately.

**Fixed going forward.** Each opened create form sends a `requestKey`.
- The pair `(created_by, request_key)` is UNIQUE (migration 047).
- A repeated request returns the existing assignment with `200 {duplicate: true}`.
- A file uploaded with the repeated request is deleted from disk.
- Measured: the same key sent 5 times in parallel created 1 assignment (one 201 and four 200s), 1 notification per trainee and 1 email event per recipient.

## 2. Data model (unchanged tables, now used consistently)
`assignment_batches` (one assignment) → `assignments` (one row per recipient, with that recipient's status) → `assignment_submissions` (every attempt is a version and is never overwritten) → grade/feedback stored on the attempt.

Legacy rows from before migration 042 have no batch. The overview groups them **for display only** by (creator, title, due date, creation minute). No row is changed.

## 3. One authoritative status lifecycle
Everything lives in `backend/src/utils/assignmentLifecycle.js`. The API returns `state` and `late` on every assignment item. The old `status` field is kept unchanged for compatibility.

| state | rule (first that applies) |
|---|---|
| `graded` | the latest attempt is graded |
| `completed` | closed by hand by the trainer (legacy manual status), not graded |
| `returned` | the latest attempt was returned for editing |
| `submitted` | the latest attempt is waiting for review |
| `overdue` | no attempt and the deadline has passed (database `CURDATE()`) |
| `pending` | otherwise |

`late` is separate. It is set when the latest attempt's day is after the **current** due date, so extending a deadline clears it.

Submitted / Not submitted counts follow `hasAttempt` (whether any attempt exists), not the state.

See `2027-assignments-readiness-review.md` for the changes made after review.

Transitions are enforced under a row lock:
- **submit**: allowed when there is no attempt or the latest is `returned`.
  - When the latest is `submitted`, the call is idempotent and returns `200 alreadySubmitted`; nothing is stored.
  - When the latest is `graded`, the call is refused with `409`.
- **grade**: allowed from `submitted` or `graded`.
  - From `returned` it is refused with `409`.
  - The same score and feedback sent again returns `200 unchanged`, with no second notification.
- **return**: allowed from `submitted` or `graded`, and feedback is required.

## 4. Accurate counts (four separate numbers)
- **New endpoints:**
  - `GET /api/supervisor/assignment-overview` for the caller and their co-Master Trainers;
  - `GET /api/master-trainer/assignment-overview` for the whole Group, read-only.
- **What they return:** one entry per **assignment**, with per-assignment counts, plus totals:
  - `assignments`
  - `assignedRecipients`
  - `submittedRecipients`
  - `notSubmitted`
  - `awaitingReview`
  - `returned`
  - `graded`
  - `overdue`
  - `lateSubmissions`
  - `submissionVersions`
- **Reconciliation:** `submittedRecipients + notSubmitted = assignedRecipients`. Each total is checked against independent SQL in the tests.
- **The old MT summary:** `/master-trainer/assignments` `summary.total` always counted recipient rows. It is kept, and is now returned next to `assignments` (distinct) and `recipients`. Its status no longer ignores returned/graded.

## 5. Per-assignment recipient view
`GET …/assignment-overview/:key/recipients?state=&q=` returns, for each recipient:
- name
- Group
- state
- Late flag
- submitted at
- number of versions
- grade (with max)
- feedback
- last update

It also returns per-assignment counts. A key outside the caller's scope returns 404.

## 6. Interface (existing components and styles, same layout)
- **ToT Assignments section:**
  - The same table now shows one row per assignment instead of one per recipient. The "Trainee" column became "Recipients" and "Status" became "Progress".
  - "Recipients" expands the per-person list in place, with its own status filter and search, Review, and Remove. Remove only appears for a trainee with no submissions; the server enforces this too.
  - KPI cards now show Assignments / Assigned / Submitted / Not submitted / To review, each with a one-line breakdown.
  - Search, the status filter and paging run on the server.
- **MT dashboard:**
  - The "Assignments I sent" card and the Group table use the same grouped rows.
  - KPIs show Assignments / Assigned trainees / Submitted / Not submitted.
- **Trainee page:**
  - Status comes from the server's `state`.
  - Filter options show counts, e.g. "New (4)".
  - "Submitted after the deadline" is shown on late work.
  - The Submit button is disabled while sending.
  - `alreadySubmitted` is handled.
- **Script version:** `assignments-v2.js?v=20261211`.

## 7. Notifications and email (tracked outbox)
| Event | In-app | Email (outbox `event_key`) |
|---|---|---|
| New assignment | recipient | `asg-new:<assignmentId>` |
| Submission / resubmission | reviewers (creator + co-MTs); receipt to submitter | `asg-sub:<submissionId>:<reviewerId>` |
| Returned for editing | recipient | `asg-return:<submissionId>:<hash>` |
| Graded / grade changed | recipient | `asg-grade:<submissionId>:<hash>` |
| Edited (deadline/instructions/files) | every recipient | in-app only (unchanged) |

- **How emails are written:** each email row is written in the same transaction as the event, so a rolled-back action emails no one. The worker in `backend/src/utils/emailOutbox.js` runs every 30 seconds, plus right after each request.
- **Statuses:** see the migration 047 README for the full meaning of each one:
  - `pending`
  - `sending`
  - `sent` (the SMTP server accepted the message)
  - `failed` (5 attempts with backoff)
  - `skipped` (with the reason)
- **Delivery is not claimed from notifications.** A notification row is never taken as proof of an email.
- **SMTP status: NOT CONFIGURED on the local machine.** `.env` has no `SMTP_*` variables. Every outbox row in the tests ended `skipped / smtp_not_configured`, and no row was marked `sent`.
- **Production SMTP was not checked**, because that needs access to the server environment. The README query shows it directly after deploy: if every row is `skipped / smtp_not_configured`, no assignment email is being sent.

## 8. Security review
| Area | Finding | Change |
|---|---|---|
| IDOR | Grade, return, overview and recipients are scoped to the creator's team or the MT's Group. The trainee submit checks ownership. | Every new endpoint follows the same scope. Tests cover a Group B MT, another ToT, another trainee, and a trainee on the supervisor and MT routes. |
| Stored XSS via link | `contentUrl` was stored without checks and placed in `href`, so `javascript:` worked. | The server accepts http(s) links only (400 otherwise). Every render site uses `AssignmentsV2.safeUrl`, which also protects old rows. |
| XSS (text) | Titles, names and feedback are rendered with `escapeHtml` / `esc`. | New rendering uses the same helpers. |
| Mass assignment | Legacy `PUT /records/assignment/:id` accepted any `status`; the database CHECK turned bad values into a 500. | Whitelist `pending`/`submitted`/`completed`, otherwise 400. Grade only reads `score` and `feedback`. |
| Input validation | `score` was unchecked: text, negatives and over-max values reached the database. | `score` must be 0..`max_score` (or 999.99); feedback must be text of at most 5000 characters. |
| Data loss | Legacy `DELETE /records/assignment/:id` cascaded to submissions. | 409 when the row has any submission; history is kept. |
| Duplicate submissions | The trainee route had no transaction and no lock, so parallel requests made duplicate rows. | One transaction with a row lock; tested with 5 parallel requests → 1 row. |
| Deadlock under load | Found by the scale test: a gap-locking read caused 500s with 10 parallel submitters. | Fixed; see the comment in `assignmentSubmit.js`. |
| Rate limit | None on submissions. | 12 per minute per user on both submit routes (in-memory, per process). |
| Uploads | 25 MB limit, MIME filter, content sniffing, server-generated names. These were already in place. | Unchanged. A duplicate upload is now deleted. |
| CSRF | The API uses a Bearer token in the `Authorization` header, not cookies. | Not applicable; unchanged. |
| SQL injection | All queries are parameterized. | The overview key is validated by regex (`^[ba]\d+$`). |

## 9. Historical data
- **No existing row is changed by the code or the migration.** Migration 047 is additive and reversible: there is a rollback file and a README.
- **Old rows are still shown,** including rows without a batch.
- **Nothing is merged or deleted by title.**
- **No production SQL was run.**

## 10. Performance (measured, local dev machine, median of 5)
A full `npm test` run (`tests/assignments-scale.test.js`). One ToT and one Master Trainer, 250 trainees. One assignment each to 50, 100 and 250 trainees; half of them submit (10 at a time) and a quarter are graded. The data accumulates, so the 250 row covers 400 recipient rows in total.

| trainees | create (1 request) | ToT overview | recipients of 1 assignment | MT Group overview | MT /assignments | trainee own list |
|---|---|---|---|---|---|---|
| 50 | 144 ms | 17 ms | 12 ms | 10 ms | 7 ms | 6 ms |
| 100 | 188 ms | 9 ms | 10 ms | 12 ms | 8 ms | 5 ms |
| 250 | 487 ms | 17 ms | 26 ms | 23 ms | 20 ms | 6 ms |

Counts reconcile at every size (assigned / submitted / graded / not submitted). The test fails if any read takes more than 1500 ms.

## 11. Tests
- **Full regression suite (`npm test`, 43 files): 753 / 753 passed.** Local dev server and database, run on 2026-12-11. No retries.
- **New: `tests/assignments-audit.test.js` (28 tests).** It covers:
  - lifecycle rules and input readers;
  - parallel create with the same key (5×);
  - a retried upload;
  - same-title creates kept separate;
  - `javascript:`/`data:` links refused;
  - parallel submit (5×), return → resubmit → grade → 409;
  - grade validation, parallel identical grade (3×), regrade audited;
  - IDOR (5 roles);
  - bad keys and filters;
  - per-assignment and total counts checked against independent SQL;
  - overdue and late;
  - grouping of legacy rows;
  - MT views consistent;
  - pagination;
  - legacy PUT/DELETE guards;
  - the outbox (one row per event, honest `skipped` without SMTP, none on a retried create).
- **New: `tests/assignments-scale.test.js` (12 tests).** See section 10.
- **Existing assignment suites pass unchanged:**
  - `assignments-v2` 28/28
  - `dashboard-audit-round3` 31/31
  - `mt-needs-attention` 27/27
- **Browser check** (headless Chrome, isolated ZZUI fixture, removed afterwards):
  - Roles checked: ToT dashboard, MT dashboard and trainee page, at 1366 px and 390 px.
  - Correct counts, expandable recipient list, Review opening from that list, the status filter and search all work.
  - The three separate "hi" assignments show as three rows.
  - No "undefined"/"NaN" text, no horizontal overflow.
  - The only console/API error is the known, unrelated 404 `/api/profile/notification-preferences`.
- **All test fixtures are prefixed and removed;** the teardown checks report 0 leftovers.

## 12. Read-only production queries for the "hi" investigation (not run)
```sql
-- Q1: assignments created by the same person with the same title within 10 minutes
SELECT b1.id AS first_batch, b2.id AS later_batch, b1.created_by, b1.title,
       b1.created_at AS first_at, b2.created_at AS later_at,
       TIMESTAMPDIFF(SECOND, b1.created_at, b2.created_at) AS seconds_apart
  FROM u340416395_reframe_mhs.assignment_batches b1
  JOIN u340416395_reframe_mhs.assignment_batches b2
    ON b2.created_by = b1.created_by AND b2.title = b1.title AND b2.id > b1.id
   AND b2.created_at <= b1.created_at + INTERVAL 10 MINUTE
 ORDER BY b1.created_at DESC LIMIT 100;

-- Q2: trainees holding several rows with the same creator + title, with submission counts
SELECT a.student_id, a.supervisor_id, a.title, COUNT(*) AS n_rows,
       GROUP_CONCAT(a.id ORDER BY a.id) AS assignment_ids,
       GROUP_CONCAT(IFNULL(a.batch_id, '-') ORDER BY a.id) AS batch_ids,
       MIN(a.created_at) AS first_created, MAX(a.created_at) AS last_created,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions s
         WHERE s.assignment_id IN (SELECT a2.id FROM u340416395_reframe_mhs.assignments a2
                                    WHERE a2.student_id = a.student_id AND a2.supervisor_id = a.supervisor_id AND a2.title = a.title)) AS submissions
  FROM u340416395_reframe_mhs.assignments a
 WHERE a.student_id IS NOT NULL
 GROUP BY a.student_id, a.supervisor_id, a.title
HAVING n_rows > 1
 ORDER BY last_created DESC LIMIT 100;

-- Q3: the creation audit trail for the "hi" assignments
SELECT id, actor_id, action, entity_id, created_at, JSON_EXTRACT(new_values, '$.studentIds') AS student_ids
  FROM u340416395_reframe_mhs.audit_logs
 WHERE action = 'assignment created' AND JSON_UNQUOTE(JSON_EXTRACT(new_values, '$.title')) = 'hi'
 ORDER BY id;
```
**How to read the results:**
- Rows a few seconds apart indicate a repeated create.
- Rows minutes or days apart indicate separate, deliberate assignments.
- Any decision to remove rows stays with the owner. Rows with submissions must not be removed.

## 13. Not done / limits
- **No merge, push or deploy, and no production SQL.**
- **Production SMTP status is unknown** (see section 7).
- **The submission rate limit is per process.** It does not survive a restart and is not shared between processes.
- **A grouped row has no Delete button.** Removing a recipient is only possible in the recipient list, for someone with no submissions. Deleting a whole assignment was not supported before either.
- **`GET /supervisor/assignments` (per recipient, LIMIT 500) is unchanged.** Other screens still use it.
