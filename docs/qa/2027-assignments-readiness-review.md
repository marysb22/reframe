# Assignments: production-readiness review (before migration 047 / merge)

This review covers branch `fix/assignments-audit-2027`. It reviewed commit `0eb084d` and adds one follow-up commit with the fixes listed in section 5.

No production action was taken. This environment has **no production database credentials** and **no access to the Hostinger environment variables**: production SQL is applied by hand in phpMyAdmin. The production checks in sections 2 and 3 are therefore given as read-only SQL for the owner to run. Results are pending.

The only production request made was `GET https://reframemhs.com/api/health`, a public read. Its response headers were `Server: LiteSpeed`, `platform: hostinger`, `X-Powered-By: Express`.

## 1. Migration 047

**What it changes:**
- One new table, `email_outbox`.
- On `assignment_batches`: one new NULLable column, `request_key VARCHAR(64)`, and one new unique key, `uniq_abatch_request (created_by, request_key)`.
- No other table, column or row.

**Compatibility:**
- `email_outbox.recipient_id BIGINT` references `user_credentials(id)`, which is `BIGINT` in the schema snapshot. R1 below confirms this on production.
- The `CHECK` constraint is enforced on MariaDB ≥ 10.2 and MySQL ≥ 8.0.16, and ignored (harmlessly) on older versions.
- The unique `VARCHAR(191)` in utf8mb4 is 764 bytes, within the InnoDB limit.

**Can existing rows violate the new constraints?** No.
- Every existing row gets `request_key = NULL`.
- MySQL/MariaDB allow any number of NULLs in a unique key.
- `email_outbox` is new and empty.

**Locking, duration and downtime:**
- `CREATE TABLE` is instant.
- The `ALTER` adds a column, which is INSTANT on MariaDB ≥ 10.4 and MySQL ≥ 8.0.29, otherwise INPLACE. It also builds a secondary index, which is INPLACE with LOCK=NONE.
- `assignment_batches` has existed only since migration 042, so it holds at most a few thousand rows. Expect **under 1 second**.
- The only operational risk is the metadata lock. The `ALTER` waits for any open transaction on `assignment_batches`, and new queries queue behind it. Run it at a quiet time.
- No downtime is expected.

**Re-running:**
- STEP 1 is idempotent (`IF NOT EXISTS`).
- STEP 2 is not. A second run fails with "Duplicate column" **without changing anything**, because the statement is atomic.
- STEP 0 shows whether it was already applied.

**Rollback (after new rows exist):** this is safe for business data.
- It drops the delivery log (`email_outbox`). Check `pending`/`failed` rows first: those emails would never be sent.
- It drops the idempotency keys.
- Assignments, submissions, grades and notifications are untouched.
- **Order is mandatory: redeploy the pre-047 code first.** A running new-code process that has already detected 047 would fail on assignment creation if the table disappeared under it.

**Code and migration order:**
- The new code works without 047. It then falls back to no idempotency key and untracked emails.
- Each process detects 047 once, at its first use. After applying 047 the app must restart, which a deploy does.

**Assessment: LOW risk.** Not a blocker, provided R1 confirms the types and the version.

## 2. Read-only production queries (to be run by the owner; all are `SELECT`)
```sql
-- R0: server version and clock (time-zone check, nothing is changed)
SELECT VERSION() AS version, @@global.time_zone AS global_tz, @@system_time_zone AS system_tz, NOW() AS db_now, CURDATE() AS db_today;

-- R1: migration 047 compatibility + "not applied yet" + table size
SELECT
  (SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='u340416395_reframe_mhs' AND TABLE_NAME='user_credentials' AND COLUMN_NAME='id') AS user_id_type,
  (SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='u340416395_reframe_mhs' AND TABLE_NAME='assignment_batches' AND COLUMN_NAME='created_by') AS batch_creator_type,
  (SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA='u340416395_reframe_mhs' AND TABLE_NAME='user_credentials') AS user_engine,
  (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='u340416395_reframe_mhs' AND TABLE_NAME='email_outbox') AS outbox_exists,
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='u340416395_reframe_mhs' AND TABLE_NAME='assignment_batches' AND COLUMN_NAME='request_key') AS request_key_exists,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_batches) AS batches,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignment_rows,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions) AS submissions;

-- R2: how the new single status rule will classify existing rows (count changes to expect)
SELECT a.status AS stored_status,
       COALESCE(s.status, '(no attempt)') AS latest_attempt,
       COUNT(*) AS n
  FROM u340416395_reframe_mhs.assignments a
  LEFT JOIN u340416395_reframe_mhs.assignment_submissions s ON s.id = (
    SELECT id FROM u340416395_reframe_mhs.assignment_submissions
     WHERE assignment_id = a.id ORDER BY submitted_at DESC, id DESC LIMIT 1)
 GROUP BY a.status, COALESCE(s.status, '(no attempt)')
 ORDER BY n DESC;
```

**How to read R2:** two combinations are shown differently from before.
- `submitted` with no attempt was shown as "Submitted" and is now Pending or Overdue. A "submitted" label without any file was never true.
- `overdue` stored in the column (nothing in the app writes it) now follows the date.

All other combinations keep their previous label. R2 gives the exact number of rows affected.

Queries Q1–Q3 for the duplicate "hi" investigation are in `2027-assignments-audit-report.md` §12. They are `SELECT` only. Also run:
```sql
-- Q3b: single-trainee (legacy form) creations of "hi" -- these have no batch
SELECT a.id, a.student_id, a.supervisor_id, a.batch_id, a.created_at,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions s WHERE s.assignment_id = a.id) AS submissions
  FROM u340416395_reframe_mhs.assignments a
 WHERE a.title = 'hi' ORDER BY a.student_id, a.created_at;
```
**How to classify each "hi" row:**
- **Confirmed duplicate:** same creator, trainee, title and due date, created within seconds of another row, and with no submission.
- **Legitimate:** created minutes or days apart, or by different creators.
- **Never removed:** a row with submissions. Removal remains the owner's decision.

## 3. SMTP / email readiness
| Level | Status | Evidence |
|---|---|---|
| Configured in production | **UNKNOWN** | Needs the Hostinger Node.js app environment. Check that `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` and `SMTP_PASS` exist; values are not needed. `SMTP_FROM` is optional and defaults to `"Training System" <SMTP_USER>`. |
| Provider connection | UNKNOWN | Needs the server. |
| Accepted by provider | UNKNOWN | After deploy: `email_outbox.status='sent'` with `sent_at`. |
| Actually delivered | NOT PROVABLE by the app | Needs a test inbox the owner controls. |
| Configured locally | **No** | Every local outbox row ends `skipped / smtp_not_configured`; none is marked `sent`. |

**Outbox behaviour (verified by tests):**
- Rows are written in the same transaction as the event.
- `event_key` is UNIQUE, so the same event can never produce two emails.
- Retries use backoff of 2, 4, 8 and 16 minutes, up to 5 attempts.
- A row stuck in `sending` for 10 minutes or more is put back for retry. Delivery is therefore **at-least-once**: an SMTP timeout after the provider had already accepted the message can produce a second copy. This is rare.
- An email exists only if its in-app notification was created, since both use the same preference gate. A user who turned off assignment notifications gets neither.
- Rows recorded while SMTP is not configured become `skipped` and are not re-sent later.

**Safe live test (needs your approval and a test address you control):**
1. Deploy.
2. Create an assignment for a test trainee account whose email is that address.
3. Watch its `email_outbox` row move to `sent`.
4. Confirm the message arrived.

No real trainee is involved.

## 4. Rate limiting across processes
**Production setup:** one Express app behind LiteSpeed on Hostinger.
- The repository has no cluster or PM2 configuration.
- Every existing limiter (login, library search, public registration) and the Socket.io chat already assume **one Node process**.
- The number of LiteSpeed worker processes cannot be seen from here.

**What the limiter protects:**
- Duplicate submissions are stopped by the **database**, not by the limiter. The row lock makes it one transaction per recipient, which holds across any number of processes.
- The limiter (12 submissions per minute per user, in memory) is abuse protection only.
- If LiteSpeed ran N processes, the effective limit would be at most 12×N per minute. That still protects the disk.

**If a shared limit is wanted:** count the user's `assignment_submissions` rows from the last 60 seconds in the same transaction. This needs no new table or service. It is not required for correctness.

**What happens on a restart during a submission:**
- The transaction rolls back, so no row is written.
- The uploaded file is already on disk and stays there as an unreferenced file.
- The user sees an error and submits again.

**Assessment: LOW.**

## 5. Independent review: findings and fixes (follow-up commit)
| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | HIGH | Clicking an assignment in the ToT **calendar** opened nothing. `editAssignment` read the per-recipient list, which the new table no longer loads. | **Fixed.** It fetches the row itself; browser-verified. |
| 2 | HIGH | The single-trainee legacy create (trainee profile → record form → Assignment) had no idempotency at all: no button guard and no server check. This is a plausible origin of the "hi" rows, which would have no batch. | **Fixed.** The client allows one save at a time. The server refuses the same creator, trainee, title and due date within 60 s with 409, the same pattern as the existing session guard. The legacy create now also uses the tracked outbox. |
| 3 | MEDIUM | Lifecycle: a row closed by hand (`status='completed'`) with an un-graded attempt showed as "Submitted (to review)" and inflated the To-review count. Before the audit every screen showed it as Completed. | **Fixed.** A manual `completed` now ranks just below `graded`. This restores the earlier display rule rather than changing it. |
| 4 | MEDIUM | Counts: "Submitted" was derived from the state, so the row in #3 would have counted as "Not submitted" even though a file exists. | **Fixed.** Submitted / not submitted now means "has / has no attempt". This is checked against independent SQL. |
| 5 | LOW | A grade changed 15 → 16 → 15 sent no email on the third change, because the event key was a hash of the values. | **Fixed.** The key is the audit row of each change. A retried identical request is still a no-op. |
| 6 | LOW | `late` uses the **current** deadline, so extending a deadline clears it. The earlier docs said "permanent". | **Documented** (code comment and this review). It is a business choice: tell me if a late submission must stay late after an extension; that needs a stored flag. |
| 7 | LOW | The overview loads every row in the caller's scope per request. It takes 17–26 ms at 400 rows; years of data (tens of thousands of rows) would need SQL-side grouping. | Not changed. |
| 8 | LOW | The mailer's existing failure log line includes the recipient address (no secrets). `last_error` stores the SMTP error text. | Not changed (pre-existing). |
| 9 | LOW | phpMyAdmin STEP 2 is not idempotent. | Not changed; STEP 0 guards it. |

**Re-checked with no issue found:**
- **Auth and Group isolation:**
  - every new route sits behind `requireSupervisor` / `requireMasterTrainer`;
  - the scope is the team (`teamIds`) or `sup.group_id`;
  - the recipients key must match `^[ba]\d+$`, and out-of-scope keys return 404.
- **IDOR:** tests cover a Group-B Master Trainer, another ToT, another trainee, and a trainee calling the supervisor and MT routes.
- **Uploads:** pre-existing size, MIME and content checks. A duplicate upload is deleted.
- **Downloads:** `files.js` is unchanged.
- **XSS:** every new render uses `escapeHtml`/`esc`, and links go through `safeUrl`.
- **SQL:** parameterized only.
- **Concurrency:** parallel create, submit and grade are tested, and the deadlock found earlier is fixed.
- **Logs:** no secrets are logged.
- **Backward compatibility:** the API keeps `status` and adds `state`/`late`/`hasAttempt`. `/master-trainer/assignments` keeps `summary.total` and adds fields.
- **Unrelated modules:** none modified. `notifications.js` changed only through an opt-in `eventKey`, and `server.js` only to start the worker.

## 6. Lifecycle (final)
The state is the first rule that applies:
1. `graded`
2. `completed` (closed by hand, not graded)
3. `returned`
4. `submitted`
5. `overdue` (no attempt and `due_date < CURDATE()`)
6. `pending`

`late` means the attempt's day is after the current due date. `hasAttempt` drives the Submitted / Not submitted counts.

**Tested:**
- Late submission.
- Return → resubmit (2 versions) → grade.
- Grading after a resubmission.
- Submitting after grading is refused with 409.
- A deadline extension clears `late`.
- Historical stored `overdue` / `submitted` without an attempt.
- Due today is not overdue; 00:00:00 the next day is late.

**Time zone:** both sides use the database clock (`CURDATE()`, `NOW()`, `dateStrings`), so they cannot disagree with each other. R0 shows which zone the database uses; that zone was not changed.

## 7. Production read-only results (run by the owner in phpMyAdmin, 2026-12-11)
**R0 — server and clock:**
- MariaDB 12.3.4; `time_zone = SYSTEM = UTC`.
- Every assignment date comparison uses this same clock, so the day changes at 00:00 UTC (02:00/03:00 Beirut). This was already true before the audit. LOW; the time zone was not changed.

**R1 — compatibility:**
- `user_credentials.id` is `bigint(20)` on InnoDB, so the FK types match.
- `email_outbox` and `request_key` do not exist yet.
- `assignment_batches` has **0 rows**: the migration's ALTER runs on an empty table.
- `assignments` has 103 rows, all without a batch; `assignment_submissions` has 2.

**R2 — status changes:** 101 rows are `pending` with no attempt and 2 are `submitted` with an un-graded attempt. **No existing row changes its displayed status** under the single rule.

**Q3b — the "hi" rows:** six rows. All have supervisor 122, due date 2027-01-09, no batch and 0 submissions.

| trainee | ids (created_at, UTC) |
|---|---|
| 119 | 109 (14:29:54), 111 (14:29:56), 113 (14:29:56) |
| 120 | 110 (14:29:54), 112 (14:29:56), 114 (14:29:56) |

**Cause (confirmed):**
- 14:29 UTC is 16:29 Beirut on 2026-12-06, before the v2 code reached `main` (`5423415`, 22:11 Beirut).
- The code then running (`2143786`) had `POST /supervisor/assignments` give the assignment to the creator's whole caseload (trainees 119 and 120) in a loop.
- That route had no transaction and no idempotency, and the ToT form did not disable its button.
- **Three submits within 2 seconds therefore created three copies for each trainee.**

**Classification:**
- 109 and 110 are the originals.
- **111, 112, 113 and 114 are confirmed duplicates**: identical creator, trainee, title and due date, created within 2 seconds, with no submission.

**Display effect until resolved:**
- Each trainee sees three "hi" cards.
- The trainer overview groups the six legacy rows (same creator, title, due date and minute) as **one assignment with 6 recipients**.

Nothing was changed. Removing 111–114 needs the owner's explicit approval.

**How it is prevented now:**
- The v2 form disables its button and sends a `requestKey` (requires 047).
- The old create branch of the ToT form is no longer reachable: `openAssignmentModal` is only used for editing.
- The single-trainee record form has a 60-second duplicate guard.
