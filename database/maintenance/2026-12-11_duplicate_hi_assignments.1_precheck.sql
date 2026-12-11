-- =====================================================================
-- Duplicate "hi" assignments 111-114 -- STEP 1: READ-ONLY PRE-CHECK
-- Database: u340416395_reframe_mhs (MariaDB 12.3.4, phpMyAdmin)
--
-- Read-only: SELECT statements only. Safe to run at any time.
-- Run each query and keep the screenshots: STEP 2 must not be run unless
-- the results match the "Expected" lines below.
--
-- Background (docs/qa/2027-assignments-readiness-review.md, section 7):
-- on 2026-12-06 the pre-042 create loop sent the form three times; 109/110
-- are the originals, 111/113 (trainee 119) and 112/114 (trainee 120) are
-- the copies. None has a submission.
-- =====================================================================

-- P1. The six "hi" rows (originals + duplicates).
-- Expected: exactly 6 rows, ids 109-114, supervisor_id 122, batch_id NULL,
-- due_date 2027-01-09, student_id 119 (109,111,113) / 120 (110,112,114).
SELECT a.id, a.student_id, a.supervisor_id, a.batch_id, a.title, a.due_date,
       a.status, a.attachment_filename, a.content_url,
       CHAR_LENGTH(a.description) AS desc_len, MD5(COALESCE(a.description,'')) AS desc_md5,
       a.created_at, a.updated_at
  FROM `u340416395_reframe_mhs`.`assignments` a
 WHERE a.id BETWEEN 109 AND 114
 ORDER BY a.student_id, a.id;

-- P2. Each duplicate next to its original: every *_same column must be 1.
-- Expected: 4 rows (111->109, 113->109, 112->110, 114->110), all *_same = 1.
SELECT d.id AS duplicate_id, o.id AS original_id, d.student_id,
       (d.title <=> o.title)                     AS title_same,
       (d.title_ar <=> o.title_ar)               AS title_ar_same,
       (d.description <=> o.description)         AS description_same,
       (d.description_ar <=> o.description_ar)   AS description_ar_same,
       (d.due_date <=> o.due_date)               AS due_same,
       (d.content_url <=> o.content_url)         AS url_same,
       (d.max_score <=> o.max_score)             AS max_score_same,
       (d.supervisor_id <=> o.supervisor_id)     AS supervisor_same,
       TIMESTAMPDIFF(SECOND, o.created_at, d.created_at) AS seconds_after_original
  FROM `u340416395_reframe_mhs`.`assignments` d
  JOIN `u340416395_reframe_mhs`.`assignments` o
    ON o.id = CASE WHEN d.student_id = 119 THEN 109 WHEN d.student_id = 120 THEN 110 END
 WHERE d.id IN (111, 112, 113, 114)
 ORDER BY d.id;

-- P3. Submissions on the duplicates (FK, ON DELETE CASCADE).
-- Expected: 0. If not 0, STOP -- a trainee worked on a copy.
SELECT COUNT(*) AS submissions_on_duplicates
  FROM `u340416395_reframe_mhs`.`assignment_submissions`
 WHERE assignment_id IN (111, 112, 113, 114);

-- P4. Calendar entries linked to the duplicates (FK, ON DELETE CASCADE).
-- Expected: 0 or a few rows of event_type 'assignment'. STEP 2 archives
-- them to audit_logs and deletes them explicitly (they would otherwise
-- disappear silently through the cascade).
SELECT id, owner_id, student_id, event_type, title, event_date, related_assignment_id, created_at
  FROM `u340416395_reframe_mhs`.`calendar_events`
 WHERE related_assignment_id IN (111, 112, 113, 114)
 ORDER BY related_assignment_id, id;

-- P5. In-app notifications pointing at the duplicates (no FK; would become
-- dead links). Expected: 0 or a few 'assignment' rows for the two trainees.
SELECT id, recipient_id, notification_type, title, related_entity_type, related_entity_id, is_read, created_at
  FROM `u340416395_reframe_mhs`.`notifications`
 WHERE related_entity_type = 'assignment'
   AND related_entity_id IN (111, 112, 113, 114)
 ORDER BY related_entity_id, id;

-- P6. Existing audit history for the duplicates. Informational only --
-- STEP 2 never deletes audit_logs rows.
SELECT id, actor_id, action, entity_type, entity_id, created_at
  FROM `u340416395_reframe_mhs`.`audit_logs`
 WHERE entity_type IN ('assignment', 'assignments')
   AND entity_id IN (111, 112, 113, 114)
 ORDER BY entity_id, id;

-- P7. Attachment files shared between a duplicate and anything else.
-- Expected: 0 rows if attachment_filename is NULL on 111-114 (P1). If a
-- filename appears here it is also used by another assignment, so the
-- file on disk must be kept (STEP 2 never touches files).
SELECT a.attachment_filename, GROUP_CONCAT(a.id ORDER BY a.id) AS used_by_ids
  FROM `u340416395_reframe_mhs`.`assignments` a
 WHERE a.attachment_filename IN (
         SELECT attachment_filename FROM `u340416395_reframe_mhs`.`assignments`
          WHERE id IN (111, 112, 113, 114) AND attachment_filename IS NOT NULL)
 GROUP BY a.attachment_filename;

-- P8. Nothing else references these ids (only these two FKs exist).
-- Expected: exactly the two rows assignment_submissions.assignment_id and
-- calendar_events.related_assignment_id.
SELECT TABLE_NAME, COLUMN_NAME, CONSTRAINT_NAME
  FROM information_schema.KEY_COLUMN_USAGE
 WHERE REFERENCED_TABLE_SCHEMA = 'u340416395_reframe_mhs'
   AND REFERENCED_TABLE_NAME = 'assignments';
