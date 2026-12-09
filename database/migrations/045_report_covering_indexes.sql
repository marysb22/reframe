-- Migration 045: covering indexes for the Master Trainer reports
-- (Analytics, Weekly Reports, Dashboard -- backend/src/utils/mtAnalytics.js).
--
-- Adds four indexes. Changes no row, no column and no existing index.
--
-- Why: every report starts from a Group's trainees and reads their session
-- and assignment rows by (student_id, date). The existing indexes find those
-- rows but then read each one back from the table for status/occasion_id
-- (sessions) or status/sender/batch (assignments). These indexes hold those
-- columns, so the reports read the index only.
-- Measured on a local copy (3 Groups of 50/100/250 trainees, 4 years:
-- 298k sessions, 169k assignments), 250-trainee Group, all time:
--   activities  2,116 ms -> 834 ms     assignments 1,741 ms -> 943 ms
-- Nothing depends on them existing: without them the same queries return
-- the same results, only slower.

ALTER TABLE sessions
  ADD INDEX idx_sessions_report (student_id, session_date, status, occasion_id);

ALTER TABLE assignments
  ADD INDEX idx_assignments_report (student_id, due_date, status, supervisor_id, batch_id, created_at);

-- The Activity feed: actions on a Group's trainees in one week.
-- 250-trainee Group, 117k log rows: 286 ms -> 52 ms.
ALTER TABLE audit_logs
  ADD INDEX idx_audit_logs_entity_time (entity_type, entity_id, created_at);

-- Per-trainee attendance rates (Weekly Report trainee progress, Needs
-- Attention). 250-trainee Group, 155k attendance rows: 1,581 ms -> 186 ms.
ALTER TABLE attendance
  ADD INDEX idx_attendance_student_status (student_id, attendance_date, status);
