-- Rollback of migration 048 (Chat 2027) -- phpMyAdmin version (MariaDB, tables qualified with u340416395_reframe_mhs).
--
-- Removes ONLY what 048 added. No pre-existing row, column or message is
-- touched. Lost by rolling back: data created after 048 in the new columns
-- and tables (read/delivered pointers, client ids, edit history, "delete
-- for me" rows, membership events, unsent markers). An unsent message
-- becomes visible again after rollback -- run this only if that is
-- acceptable, and only with the previous application code deployed.
-- Take a verified backup first.

SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.messages) AS messages_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_messages) AS room_messages_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_members) AS members_before;

DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_message_hidden;
DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_message_edits;
DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_room_member_events;

ALTER TABLE u340416395_reframe_mhs.chat_rooms
  DROP INDEX uniq_chat_rooms_direct,
  DROP COLUMN direct_key;

ALTER TABLE u340416395_reframe_mhs.chat_room_members
  DROP COLUMN history_from_message_id,
  DROP COLUMN last_delivered_message_id,
  DROP COLUMN last_read_message_id;

ALTER TABLE u340416395_reframe_mhs.chat_room_messages
  DROP INDEX idx_crmsg_room_id,
  DROP INDEX uniq_crmsg_client,
  DROP COLUMN deleted_by,
  DROP COLUMN deleted_at,
  DROP COLUMN edited_at,
  DROP COLUMN client_msg_id;

ALTER TABLE u340416395_reframe_mhs.chats
  DROP COLUMN student_last_delivered_id,
  DROP COLUMN supervisor_last_delivered_id,
  DROP COLUMN student_last_read_id,
  DROP COLUMN supervisor_last_read_id;

ALTER TABLE u340416395_reframe_mhs.messages
  DROP INDEX idx_messages_chat_id,
  DROP INDEX uniq_messages_client,
  DROP COLUMN deleted_by,
  DROP COLUMN deleted_at,
  DROP COLUMN edited_at,
  DROP COLUMN client_msg_id;

-- Must equal the numbers above.
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.messages) AS messages_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_messages) AS room_messages_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_members) AS members_after;
