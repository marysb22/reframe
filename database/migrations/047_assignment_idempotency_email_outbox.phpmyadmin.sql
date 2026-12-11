-- Migration 047: Assignments -- create idempotency + email outbox with delivery tracking.
--
-- Additive only: one NULLable column + one unique key on assignment_batches,
-- and one new table. No existing row is changed or deleted.
-- phpMyAdmin version: every table qualified with u340416395_reframe_mhs. Take a verified backup first.
-- STEP 1 can be re-run (IF NOT EXISTS). STEP 2 must run only once.

-- STEP 0: Pre-flight -- write the three numbers down; STEP 3 must show the same.
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_batches) AS batches_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignments_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions) AS submissions_before;
-- must return 0 rows (not applied yet)
SELECT COLUMN_NAME FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'assignment_batches' AND COLUMN_NAME = 'request_key';

-- STEP 1: Email outbox (one row per email to send; delivery is tracked, retried, never duplicated)
CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.email_outbox (
  id               BIGINT NOT NULL AUTO_INCREMENT,
  event_key        VARCHAR(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  recipient_id     BIGINT NOT NULL,
  template         VARCHAR(50) COLLATE utf8mb4_unicode_ci NOT NULL,
  payload          TEXT COLLATE utf8mb4_unicode_ci,
  status           VARCHAR(12) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  attempts         INT NOT NULL DEFAULT 0,
  last_error       VARCHAR(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  next_attempt_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sent_at          DATETIME DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_email_outbox_event (event_key),
  KEY idx_email_outbox_due (status, next_attempt_at),
  KEY idx_email_outbox_recipient (recipient_id),
  CONSTRAINT fk_email_outbox_recipient FOREIGN KEY (recipient_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE CASCADE,
  CONSTRAINT chk_email_outbox_status CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Migration 047: emails written in the same transaction as the event, delivered and retried after commit. event_key makes every email unique.';

-- STEP 2: Create idempotency (run ONCE). A creator's retried "create assignment"
-- request carries the same request_key, so it can never create a second assignment.
ALTER TABLE u340416395_reframe_mhs.assignment_batches
  ADD COLUMN request_key VARCHAR(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER recipient_kind,
  ADD UNIQUE KEY uniq_abatch_request (created_by, request_key);

-- STEP 3: Verify -- new_table = 1, new_column = 1, and the three counts equal STEP 0.
SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'email_outbox') AS new_table,
       (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'assignment_batches' AND COLUMN_NAME = 'request_key') AS new_column,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_batches) AS batches_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignments_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions) AS submissions_after;
