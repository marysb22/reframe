-- Rollback of migration 046: removes the Trainer (ToT) Weekly Reports tables.
--
-- THIS DELETES EVERY WEEKLY REPORT, ITS SUBMITTED VERSIONS AND ITS REVIEW
-- HISTORY. Roll the application code back first, take a verified backup, and
-- export the five tables before running it if any report was ever written.
-- The uploaded photos and documents (uploads/weekly-reports/) are not touched
-- by this script; keep that folder with the backup.

-- STEP 0 -- how much would be lost (export first if any count is not 0)
SELECT (SELECT COUNT(*) FROM tot_weekly_reports) AS reports,
       (SELECT COUNT(*) FROM tot_weekly_report_versions) AS submitted_versions,
       (SELECT COUNT(*) FROM tot_weekly_report_files) AS files,
       (SELECT COUNT(*) FROM tot_weekly_report_events) AS events;

-- STEP 1 -- children first
DROP TABLE tot_weekly_report_events;
DROP TABLE tot_weekly_report_versions;
DROP TABLE tot_weekly_report_files;
DROP TABLE tot_weekly_reports;
DROP TABLE weekly_report_config;
