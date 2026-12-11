# Migration 047: Assignment creation idempotency + tracked email outbox

Requires migration 042 (`assignment_batches`). This migration only adds things. It adds one NULLable column and one unique key on `assignment_batches`, plus one new table, `email_outbox`. No existing row is changed or deleted.

## Files
- `047_assignment_idempotency_email_outbox.sql`: the migration, using `DATABASE()`.
- `047_assignment_idempotency_email_outbox.phpmyadmin.sql`: the same statements, with every table qualified as `u340416395_reframe_mhs.…`.
- `047_assignment_idempotency_email_outbox.rollback.sql`: the undo script. Deploy the pre-047 code first.

## Apply order
1. Take a verified backup.
2. Run STEP 0. Write down the three counts. The column check must return 0 rows.
3. Run STEP 1. It can be re-run safely.
4. Run STEP 2 **once**.
5. Run STEP 3. It must show `new_table = 1` and `new_column = 1`, and the three counts must equal STEP 0.
6. Deploy the code, or restart the app if it is already deployed. The app checks once per process whether 047 is present (`assignmentLifecycle.schemaFeatures`), so a running process only picks up the migration after a restart.

The code also works **without** 047:
- Creation is then not idempotent, which is the old behaviour.
- Emails go out the old untracked way: sent from the request without waiting for the result.

Deploying the code before the migration therefore breaks nothing.

## What each piece is for
| Object | Purpose |
|---|---|
| `assignment_batches.request_key` + `UNIQUE (created_by, request_key)` | The "New assignment" form sends one random key per opened form. If the same request arrives again, the second request returns the assignment that already exists (`200, duplicate: true`) instead of creating another one. Retries, a double click, or a request resent after a slow response all count as "the same request". The key is NULL for every existing row and for API callers that send none (MySQL allows many NULLs in a unique key). |
| `email_outbox` | One row per email, written **in the same transaction** as the event. A rolled-back action therefore never emails anyone. A background worker in the app process (`backend/src/utils/emailOutbox.js`) delivers the rows after commit. |
| `email_outbox.event_key` (UNIQUE) | Identifies the business event. The same event can never produce two emails, even if the request is retried. Formats: `asg-new:<assignmentId>`, `asg-sub:<submissionId>:<reviewerId>`, `asg-grade:<submissionId>:<hash of score+feedback>`, `asg-return:<submissionId>:<hash of feedback>`. |
| `status` | `pending`: recorded, not yet tried.<br>`sending`: claimed by a worker.<br>`sent`: **the SMTP server accepted it**. This does not mean the person read it.<br>`failed`: SMTP error. Retried with backoff of 2, 4, 8 and 16 minutes, up to 5 attempts, then left `failed`.<br>`skipped`: delivery was impossible. `last_error` says why: `smtp_not_configured` or `recipient_has_no_email`. |
| `attempts`, `last_error`, `next_attempt_at`, `sent_at`, `created_at`, `updated_at` | The delivery history of each email. |

Creating an in-app notification is never treated as proof that an email was delivered. Only `status = 'sent'` counts as delivered.

## Checking delivery in production (read-only)
```sql
SELECT status, COUNT(*) AS n, MAX(updated_at) AS last_change
  FROM u340416395_reframe_mhs.email_outbox GROUP BY status;

SELECT id, event_key, template, status, attempts, last_error, created_at, sent_at
  FROM u340416395_reframe_mhs.email_outbox
 WHERE status IN ('failed', 'skipped') ORDER BY id DESC LIMIT 50;
```
If every row is `skipped` with `smtp_not_configured`, the server has no `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS`, and **no assignment email is being sent**.

## Rollback
1. Deploy the code from before 047.
2. Run STEP 0 of the rollback file to see what would be removed. `email_outbox` holds delivery records only, not business data.
3. Run STEP 1.

Assignments, submissions, grades and notifications are not touched.
