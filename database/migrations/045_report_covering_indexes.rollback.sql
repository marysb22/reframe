-- Rollback of migration 045: drops the four report indexes. No data changes.
ALTER TABLE sessions DROP INDEX idx_sessions_report;
ALTER TABLE assignments DROP INDEX idx_assignments_report;
ALTER TABLE audit_logs DROP INDEX idx_audit_logs_entity_time;
ALTER TABLE attendance DROP INDEX idx_attendance_student_status;
