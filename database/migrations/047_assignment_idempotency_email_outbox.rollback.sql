-- Rollback for migration 047. Take a backup first.
-- Removes only what 047 added. email_outbox holds delivery records (not
-- business data): read STEP 0 before dropping it.

-- STEP 0: what would be removed
SELECT status, COUNT(*) AS n FROM email_outbox GROUP BY status;
SELECT COUNT(*) AS batches_with_request_key FROM assignment_batches WHERE request_key IS NOT NULL;

-- STEP 1: deploy the code from before migration 047 FIRST, then:
ALTER TABLE assignment_batches DROP INDEX uniq_abatch_request, DROP COLUMN request_key;
DROP TABLE IF EXISTS email_outbox;
