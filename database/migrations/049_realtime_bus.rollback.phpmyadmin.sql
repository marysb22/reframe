-- Rollback of 049 (phpMyAdmin): drops the two live-chat tables (short-lived rows only; no user data is lost).
DROP TABLE IF EXISTS u340416395_reframe_mhs.realtime_events;
DROP TABLE IF EXISTS u340416395_reframe_mhs.realtime_presence;
