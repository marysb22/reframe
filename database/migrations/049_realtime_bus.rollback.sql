-- Rollback of 049: drops the two live-chat tables (short-lived rows only; no user data is lost).
DROP TABLE IF EXISTS realtime_events;
DROP TABLE IF EXISTS realtime_presence;
