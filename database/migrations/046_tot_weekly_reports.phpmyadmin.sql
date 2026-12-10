-- Migration 046 (phpMyAdmin version, every table qualified with u340416395_reframe_mhs): Trainer (ToT) Weekly Reports -- drafts, submission, Master
-- Trainer review, evidence files and frozen submitted versions.
-- See 046_tot_weekly_reports.README.md.
--
-- Adds five NEW tables. Changes no existing table, column, index or row.
-- Rollback: 046_tot_weekly_reports.rollback.sql.

-- Take a verified backup first. Run STEP 0, read it, then STEP 1, then STEP 2.

-- STEP 0 -- must return 0 rows (not applied yet)
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
   AND TABLE_NAME IN ('weekly_report_config', 'tot_weekly_reports', 'tot_weekly_report_files', 'tot_weekly_report_versions', 'tot_weekly_report_events');

-- STEP 1 -- the tables

-- One row: the first reporting week (a Friday). A ToT is expected to submit a
-- report for this week and every later one; earlier weeks are never shown as
-- "missing". Set to the week this migration is applied.
CREATE TABLE u340416395_reframe_mhs.weekly_report_config (
  id TINYINT NOT NULL,
  reports_start_week DATE NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_wrc_single_row CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One report per ToT per week (Friday -> Thursday, utils/weekPeriod.js).
CREATE TABLE u340416395_reframe_mhs.tot_weekly_reports (
  id BIGINT NOT NULL AUTO_INCREMENT,
  author_id BIGINT NOT NULL,
  group_id BIGINT DEFAULT NULL,
  week_start DATE NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  summary TEXT,
  activities_text TEXT,
  challenges TEXT,
  outcomes TEXT,
  next_week_plan TEXT,
  follow_up TEXT,
  version INT NOT NULL DEFAULT 0,
  revision INT NOT NULL DEFAULT 0,
  submitted_at DATETIME DEFAULT NULL,
  review_started_at DATETIME DEFAULT NULL,
  reviewed_at DATETIME DEFAULT NULL,
  reviewed_by BIGINT DEFAULT NULL,
  review_comment TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_twr_author_week (author_id, week_start),
  KEY idx_twr_group_week (group_id, week_start, status),
  KEY idx_twr_group_submitted (group_id, status, submitted_at),
  KEY fk_twr_reviewed_by (reviewed_by),
  CONSTRAINT fk_twr_author FOREIGN KEY (author_id) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE RESTRICT,
  CONSTRAINT fk_twr_group FOREIGN KEY (group_id) REFERENCES u340416395_reframe_mhs.trainer_groups (id) ON DELETE SET NULL,
  CONSTRAINT fk_twr_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE SET NULL,
  CONSTRAINT chk_twr_status CHECK (status IN ('draft', 'submitted', 'under_review', 'changes_requested', 'reviewed')),
  CONSTRAINT chk_twr_version CHECK (version >= 0 AND revision >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Photos and documents. A file removed after it was part of a submitted
-- version is only marked removed (removed_at): the submitted version still
-- shows it, so the evidence is never lost.
CREATE TABLE u340416395_reframe_mhs.tot_weekly_report_files (
  id BIGINT NOT NULL AUTO_INCREMENT,
  report_id BIGINT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  filename VARCHAR(255) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes INT NOT NULL,
  caption VARCHAR(500) DEFAULT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  uploaded_by BIGINT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  removed_at DATETIME DEFAULT NULL,
  -- The first version this file was submitted in (NULL = never submitted:
  -- only the author sees it). Set when the report is submitted.
  first_version INT DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_twrf_filename (filename),
  KEY idx_twrf_report (report_id, removed_at, kind, sort_order),
  KEY fk_twrf_uploaded_by (uploaded_by),
  CONSTRAINT fk_twrf_report FOREIGN KEY (report_id) REFERENCES u340416395_reframe_mhs.tot_weekly_reports (id) ON DELETE RESTRICT,
  CONSTRAINT fk_twrf_uploaded_by FOREIGN KEY (uploaded_by) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE RESTRICT,
  CONSTRAINT chk_twrf_kind CHECK (kind IN ('photo', 'document')),
  CONSTRAINT chk_twrf_size CHECK (size_bytes >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every submission, frozen: the text, the automatic figures and the files as
-- they were at that moment. Never updated.
CREATE TABLE u340416395_reframe_mhs.tot_weekly_report_versions (
  id BIGINT NOT NULL AUTO_INCREMENT,
  report_id BIGINT NOT NULL,
  version INT NOT NULL,
  snapshot JSON NOT NULL,
  submitted_by BIGINT NOT NULL,
  submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_twrv_report_version (report_id, version),
  KEY fk_twrv_submitted_by (submitted_by),
  CONSTRAINT fk_twrv_report FOREIGN KEY (report_id) REFERENCES u340416395_reframe_mhs.tot_weekly_reports (id) ON DELETE RESTRICT,
  CONSTRAINT fk_twrv_submitted_by FOREIGN KEY (submitted_by) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Who did what and when (created, submitted, review started, reviewed,
-- changes requested). Written by the application only; never edited.
CREATE TABLE u340416395_reframe_mhs.tot_weekly_report_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  report_id BIGINT NOT NULL,
  actor_id BIGINT NOT NULL,
  action VARCHAR(30) NOT NULL,
  from_status VARCHAR(20) DEFAULT NULL,
  to_status VARCHAR(20) DEFAULT NULL,
  version INT DEFAULT NULL,
  comment TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_twre_report (report_id, created_at),
  KEY fk_twre_actor (actor_id),
  CONSTRAINT fk_twre_report FOREIGN KEY (report_id) REFERENCES u340416395_reframe_mhs.tot_weekly_reports (id) ON DELETE RESTRICT,
  CONSTRAINT fk_twre_actor FOREIGN KEY (actor_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The first reporting week = the Friday of the week this runs
-- (WEEKDAY: Mon=0 .. Fri=4, so (WEEKDAY + 3) % 7 days back is that Friday).
INSERT INTO u340416395_reframe_mhs.weekly_report_config (id, reports_start_week)
VALUES (1, CURDATE() - INTERVAL ((WEEKDAY(CURDATE()) + 3) % 7) DAY);

-- STEP 2 -- one row: tables = 5, config_rows = 1, start week is a Friday (weekday 4)
SELECT
  (SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
      AND TABLE_NAME IN ('weekly_report_config', 'tot_weekly_reports', 'tot_weekly_report_files', 'tot_weekly_report_versions', 'tot_weekly_report_events')) AS tables_created,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.weekly_report_config) AS config_rows,
  (SELECT reports_start_week FROM u340416395_reframe_mhs.weekly_report_config WHERE id = 1) AS reports_start_week,
  (SELECT WEEKDAY(reports_start_week) FROM u340416395_reframe_mhs.weekly_report_config WHERE id = 1) AS start_weekday;
