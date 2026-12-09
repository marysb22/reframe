-- Migration 045 (covering indexes for the Master Trainer reports) --
-- phpMyAdmin version, every table qualified with u340416395_reframe_mhs.
-- Adds four indexes; changes no data. See 045_report_covering_indexes.README.md.
-- Take a verified backup first. Run STEP 0, read it, then STEP 1, then STEP 2.

-- STEP 0 -- must return 0 rows (the indexes don't exist yet); note the two row counts
SELECT TABLE_NAME, INDEX_NAME FROM information_schema.STATISTICS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
   AND INDEX_NAME IN ('idx_sessions_report', 'idx_assignments_report', 'idx_audit_logs_entity_time', 'idx_attendance_student_status');
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.sessions) AS sessions_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignments_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.audit_logs) AS audit_logs_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.attendance) AS attendance_before;

-- STEP 1 -- run ONCE (an index that already exists makes it fail, harmlessly)
ALTER TABLE u340416395_reframe_mhs.sessions
  ADD INDEX idx_sessions_report (student_id, session_date, status, occasion_id);
ALTER TABLE u340416395_reframe_mhs.assignments
  ADD INDEX idx_assignments_report (student_id, due_date, status, supervisor_id, batch_id, created_at);
ALTER TABLE u340416395_reframe_mhs.audit_logs
  ADD INDEX idx_audit_logs_entity_time (entity_type, entity_id, created_at);
ALTER TABLE u340416395_reframe_mhs.attendance
  ADD INDEX idx_attendance_student_status (student_id, attendance_date, status);

-- STEP 2 -- one row: indexes = 4, and the row counts equal STEP 0's
SELECT
  (SELECT COUNT(DISTINCT INDEX_NAME) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
      AND INDEX_NAME IN ('idx_sessions_report', 'idx_assignments_report', 'idx_audit_logs_entity_time', 'idx_attendance_student_status')) AS indexes,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.sessions) AS sessions_after,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignments_after,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.audit_logs) AS audit_logs_after,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.attendance) AS attendance_after;
