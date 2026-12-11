-- =====================================================================
-- Duplicate "hi" assignments 111-114 -- STEP 2: GUARDED CLEANUP
-- Database: u340416395_reframe_mhs (MariaDB 12.3.4, phpMyAdmin)
--
-- DO NOT RUN without the owner's explicit written approval, and only
-- after STEP 1 (…1_precheck.sql) matched every "Expected" line.
--
-- What it does, in ONE transaction:
--   1. Locks rows 109-114 and checks every guard below. Any failure ->
--      ROLLBACK and an error message; nothing changes.
--   2. Archives each row it will remove into audit_logs (old_values = the
--      full row as JSON), so the history and the data are kept.
--   3. Deletes, in order: notifications pointing at 111-114,
--      calendar_events linked to 111-114, then assignments 111-114.
--      Each delete must affect exactly the number of rows archived.
--   4. v_apply = 0 (DEFAULT): reports what it WOULD do, then ROLLBACK.
--      v_apply = 1: COMMIT. Run with 0 first; change to 1 only after
--      the dry-run report matches STEP 1.
--
-- It never touches: assignments 109/110 (the originals), any submission,
-- audit_logs history (only adds rows), files on disk, other users.
-- No FOREIGN_KEY_CHECKS change, no DDL.
--
-- phpMyAdmin: paste everything into the SQL tab of the database and press
-- Go once. The DELIMITER lines are understood by phpMyAdmin (alternatively
-- remove them and type $$ in the "Delimiter" box under the editor).
-- =====================================================================

DELIMITER $$

BEGIN NOT ATOMIC
  -- >>> change to 1 ONLY for the approved real run <<<
  DECLARE v_apply        TINYINT DEFAULT 0;

  DECLARE v_dups         INT DEFAULT 0;
  DECLARE v_originals    INT DEFAULT 0;
  DECLARE v_mismatch     INT DEFAULT 0;
  DECLARE v_subs         INT DEFAULT 0;
  DECLARE v_cal          INT DEFAULT 0;
  DECLARE v_cal_other    INT DEFAULT 0;
  DECLARE v_notif        INT DEFAULT 0;
  DECLARE v_archived     INT DEFAULT 0;
  DECLARE v_deleted      INT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    ROLLBACK;
    RESIGNAL;
  END;

  START TRANSACTION;

  -- G1. Exactly the four duplicates, still matching the evidence (locked).
  SELECT COUNT(*) INTO v_dups
    FROM `u340416395_reframe_mhs`.`assignments`
   WHERE id IN (111, 112, 113, 114)
     AND title = 'hi' AND supervisor_id = 122 AND batch_id IS NULL
     AND due_date = '2027-01-09'
     AND ((id IN (111, 113) AND student_id = 119) OR (id IN (112, 114) AND student_id = 120))
     FOR UPDATE;
  IF v_dups <> 4 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT G1: assignments 111-114 are not the 4 expected duplicates. Nothing changed.';
  END IF;

  -- G2. Both originals still exist and are kept (locked so they cannot change mid-run).
  SELECT COUNT(*) INTO v_originals
    FROM `u340416395_reframe_mhs`.`assignments`
   WHERE ((id = 109 AND student_id = 119) OR (id = 110 AND student_id = 120))
     AND title = 'hi' AND supervisor_id = 122 AND batch_id IS NULL AND due_date = '2027-01-09'
     FOR UPDATE;
  IF v_originals <> 2 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT G2: originals 109/110 are missing or changed. Nothing changed.';
  END IF;

  -- G3. Every duplicate is content-identical to its original.
  SELECT COUNT(*) INTO v_mismatch
    FROM `u340416395_reframe_mhs`.`assignments` d
    JOIN `u340416395_reframe_mhs`.`assignments` o
      ON o.id = CASE WHEN d.student_id = 119 THEN 109 ELSE 110 END
   WHERE d.id IN (111, 112, 113, 114)
     AND NOT ( (d.title <=> o.title) AND (d.title_ar <=> o.title_ar)
           AND (d.description <=> o.description) AND (d.description_ar <=> o.description_ar)
           AND (d.due_date <=> o.due_date) AND (d.content_url <=> o.content_url)
           AND (d.max_score <=> o.max_score) AND (d.attachment_filename <=> o.attachment_filename) );
  IF v_mismatch <> 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT G3: a duplicate differs from its original. Nothing changed.';
  END IF;

  -- G4. No trainee work on any duplicate (submissions would CASCADE away).
  SELECT COUNT(*) INTO v_subs
    FROM `u340416395_reframe_mhs`.`assignment_submissions`
   WHERE assignment_id IN (111, 112, 113, 114)
     FOR UPDATE;
  IF v_subs <> 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT G4: a duplicate has submissions. Nothing changed.';
  END IF;

  -- G5. Linked calendar entries must all be plain assignment entries.
  SELECT COUNT(*), COALESCE(SUM(event_type <> 'assignment'), 0) INTO v_cal, v_cal_other
    FROM `u340416395_reframe_mhs`.`calendar_events`
   WHERE related_assignment_id IN (111, 112, 113, 114)
     FOR UPDATE;
  IF v_cal_other <> 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT G5: a non-assignment calendar entry is linked to a duplicate. Nothing changed.';
  END IF;

  SELECT COUNT(*) INTO v_notif
    FROM `u340416395_reframe_mhs`.`notifications`
   WHERE related_entity_type = 'assignment' AND related_entity_id IN (111, 112, 113, 114)
     FOR UPDATE;

  -- A1. Archive (history is added, never removed).
  INSERT INTO `u340416395_reframe_mhs`.`audit_logs` (actor_id, action, entity_type, entity_id, old_values, new_values)
  SELECT NULL, 'duplicate_assignment_removed', 'assignment', a.id,
         JSON_OBJECT('id', a.id, 'student_id', a.student_id, 'recipient_supervisor_id', a.recipient_supervisor_id,
                     'supervisor_id', a.supervisor_id, 'batch_id', a.batch_id, 'title', a.title, 'title_ar', a.title_ar,
                     'description', a.description, 'description_ar', a.description_ar,
                     'attachment_filename', a.attachment_filename, 'content_url', a.content_url,
                     'due_date', a.due_date, 'status', a.status, 'max_score', a.max_score,
                     'created_at', a.created_at, 'updated_at', a.updated_at),
         JSON_OBJECT('kept_original_id', CASE WHEN a.student_id = 119 THEN 109 ELSE 110 END,
                     'reason', 'duplicate created by pre-042 create loop on 2026-12-06',
                     'reference', 'docs/qa/2027-assignments-readiness-review.md section 7')
    FROM `u340416395_reframe_mhs`.`assignments` a
   WHERE a.id IN (111, 112, 113, 114);
  SET v_archived = ROW_COUNT();

  INSERT INTO `u340416395_reframe_mhs`.`audit_logs` (actor_id, action, entity_type, entity_id, old_values, new_values)
  SELECT NULL, 'duplicate_assignment_calendar_removed', 'calendar_event', c.id,
         JSON_OBJECT('id', c.id, 'owner_id', c.owner_id, 'student_id', c.student_id, 'event_type', c.event_type,
                     'title', c.title, 'description', c.description, 'event_date', c.event_date,
                     'event_time', c.event_time, 'related_assignment_id', c.related_assignment_id,
                     'created_at', c.created_at),
         JSON_OBJECT('removed_with_assignment', c.related_assignment_id)
    FROM `u340416395_reframe_mhs`.`calendar_events` c
   WHERE c.related_assignment_id IN (111, 112, 113, 114);
  SET v_archived = v_archived + ROW_COUNT();

  INSERT INTO `u340416395_reframe_mhs`.`audit_logs` (actor_id, action, entity_type, entity_id, old_values, new_values)
  SELECT NULL, 'duplicate_assignment_notification_removed', 'notification', n.id,
         JSON_OBJECT('id', n.id, 'recipient_id', n.recipient_id, 'notification_type', n.notification_type,
                     'title', n.title, 'body', n.body, 'related_entity_type', n.related_entity_type,
                     'related_entity_id', n.related_entity_id, 'is_read', n.is_read, 'created_at', n.created_at),
         JSON_OBJECT('removed_with_assignment', n.related_entity_id)
    FROM `u340416395_reframe_mhs`.`notifications` n
   WHERE n.related_entity_type = 'assignment' AND n.related_entity_id IN (111, 112, 113, 114);
  SET v_archived = v_archived + ROW_COUNT();

  IF v_archived <> 4 + v_cal + v_notif THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT A1: archive count does not match. Nothing changed.';
  END IF;

  -- D1. Notifications (no FK; would otherwise be dead links).
  DELETE FROM `u340416395_reframe_mhs`.`notifications`
   WHERE related_entity_type = 'assignment' AND related_entity_id IN (111, 112, 113, 114);
  IF ROW_COUNT() <> v_notif THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT D1: notification delete count mismatch. Nothing changed.';
  END IF;

  -- D2. Calendar entries (explicit, instead of a silent cascade).
  DELETE FROM `u340416395_reframe_mhs`.`calendar_events`
   WHERE related_assignment_id IN (111, 112, 113, 114);
  IF ROW_COUNT() <> v_cal THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT D2: calendar delete count mismatch. Nothing changed.';
  END IF;

  -- D3. The four duplicates, with the same guards as G1.
  DELETE FROM `u340416395_reframe_mhs`.`assignments`
   WHERE id IN (111, 112, 113, 114)
     AND title = 'hi' AND supervisor_id = 122 AND batch_id IS NULL
     AND due_date = '2027-01-09' AND student_id IN (119, 120);
  SET v_deleted = ROW_COUNT();
  IF v_deleted <> 4 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ABORT D3: assignment delete count is not 4. Nothing changed.';
  END IF;

  SELECT IF(v_apply = 1, 'APPLIED (COMMIT)', 'DRY RUN (ROLLBACK) - nothing changed') AS mode,
         v_deleted AS assignments_removed, v_cal AS calendar_entries_removed,
         v_notif AS notifications_removed, v_archived AS audit_rows_added,
         v_originals AS originals_kept;

  IF v_apply = 1 THEN
    COMMIT;
  ELSE
    ROLLBACK;
  END IF;
END$$

DELIMITER ;

-- After the run (read-only). Dry run: 6 rows remain. Applied: 109 and 110 only,
-- and the audit rows below exist.
SELECT id, student_id, title, due_date, created_at
  FROM `u340416395_reframe_mhs`.`assignments`
 WHERE id BETWEEN 109 AND 114 ORDER BY id;

SELECT id, action, entity_type, entity_id, created_at
  FROM `u340416395_reframe_mhs`.`audit_logs`
 WHERE action LIKE 'duplicate_assignment%' ORDER BY id;
