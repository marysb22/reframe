-- Migration 049: live chat shared between server copies (src/realtime/bus.js).
--
-- Hostinger (LiteSpeed lsnode) can run several copies of the app; each only
-- knows its own live connections, so messages / typing / online status did
-- not reach people connected to another copy. These two small tables let
-- the copies pass live events to each other.
--
-- Additive only: two NEW tables, nothing existing is changed. Their rows are
-- short-lived (events kept 2 minutes, presence 60 seconds) and are deleted by
-- the app itself. Safe to drop at any time (rollback below); the app then
-- works per copy, as before.
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 049_realtime_bus.rollback.phpmyadmin.sql

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.realtime_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  origin CHAR(12) NOT NULL COMMENT 'server copy that sent it',
  user_ids TEXT NOT NULL COMMENT 'JSON array of recipient user ids',
  event VARCHAR(40) NOT NULL,
  payload MEDIUMTEXT NOT NULL COMMENT 'JSON',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_rte_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.realtime_presence (
  user_id BIGINT NOT NULL,
  origin CHAR(12) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, origin),
  KEY idx_rtp_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Check: must list both tables.
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME IN ('realtime_events', 'realtime_presence');
