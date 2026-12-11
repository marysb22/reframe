-- Migration 048: Chat 2027 -- one design over the two existing message stores.
-- Design: docs/qa/2027-chat-database-design.md (approved 2026-12-11).
--
-- Additive only. No message, conversation, attachment, read flag or
-- notification is moved, rewritten or deleted. Existing rows only get
-- values in the NEW columns (backfill of read pointers / direct_key).
-- phpMyAdmin version (MariaDB): every table qualified with u340416395_reframe_mhs; paste all and press Go once. Take a verified backup first.
-- Run ONCE (ALTER TABLE ... ADD COLUMN is not repeatable on MySQL).
-- Rollback: 048_chat_2027.rollback.sql

-- STEP 0: Pre-flight -- write these numbers down; STEP 4 must show the same.
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.chats) AS chats_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.messages) AS messages_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_rooms) AS rooms_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_members) AS members_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_messages) AS room_messages_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.notifications WHERE notification_type = 'message') AS message_notifications_before;
-- must return 0 rows (not applied yet)
SELECT COLUMN_NAME FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'messages' AND COLUMN_NAME = 'client_msg_id';

-- STEP 1: Columns and keys on the existing tables.
-- System A (supervisor <-> trainee): chats + messages
ALTER TABLE u340416395_reframe_mhs.messages
  ADD COLUMN client_msg_id CHAR(36) COLLATE utf8mb4_unicode_ci NULL COMMENT 'Browser-generated id; retries reuse it (048)',
  ADD COLUMN edited_at DATETIME NULL,
  ADD COLUMN deleted_at DATETIME NULL COMMENT 'Unsent for everyone; content is kept but never served (048)',
  ADD COLUMN deleted_by BIGINT NULL,
  ADD UNIQUE KEY uniq_messages_client (chat_id, sender_id, client_msg_id),
  ADD KEY idx_messages_chat_id (chat_id, id);

ALTER TABLE u340416395_reframe_mhs.chats
  ADD COLUMN supervisor_last_read_id BIGINT NULL COMMENT 'Highest message id the supervisor has read (048)',
  ADD COLUMN student_last_read_id BIGINT NULL COMMENT 'Highest message id the trainee has read (048)',
  ADD COLUMN supervisor_last_delivered_id BIGINT NULL,
  ADD COLUMN student_last_delivered_id BIGINT NULL;

-- System B (other direct pairs + group chats): chat_rooms + members + messages
ALTER TABLE u340416395_reframe_mhs.chat_room_messages
  ADD COLUMN client_msg_id CHAR(36) COLLATE utf8mb4_unicode_ci NULL COMMENT 'Browser-generated id; retries reuse it (048)',
  ADD COLUMN edited_at DATETIME NULL,
  ADD COLUMN deleted_at DATETIME NULL COMMENT 'Unsent for everyone; content is kept but never served (048)',
  ADD COLUMN deleted_by BIGINT NULL,
  ADD UNIQUE KEY uniq_crmsg_client (room_id, sender_id, client_msg_id),
  ADD KEY idx_crmsg_room_id (room_id, id);

ALTER TABLE u340416395_reframe_mhs.chat_room_members
  ADD COLUMN last_read_message_id BIGINT NULL COMMENT 'Highest message id this member has read (048)',
  ADD COLUMN last_delivered_message_id BIGINT NULL,
  ADD COLUMN history_from_message_id BIGINT NULL COMMENT 'Sees only messages with id > this; set on every add after creation (048)';

ALTER TABLE u340416395_reframe_mhs.chat_rooms
  ADD COLUMN direct_key VARCHAR(41) COLLATE utf8mb4_unicode_ci NULL COMMENT '"<low user id>:<high user id>" for a direct room; unique (048)',
  ADD UNIQUE KEY uniq_chat_rooms_direct (direct_key);

-- STEP 2: New tables.
CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_room_member_events (
  id            BIGINT NOT NULL AUTO_INCREMENT,
  room_id       BIGINT NOT NULL,
  user_id       BIGINT NOT NULL,
  actor_id      BIGINT NULL,
  event         VARCHAR(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  at_message_id BIGINT NULL COMMENT 'Room''s last message id when this happened',
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_crme_room_user (room_id, user_id),
  CONSTRAINT fk_crme_room FOREIGN KEY (room_id) REFERENCES u340416395_reframe_mhs.chat_rooms (id) ON DELETE CASCADE,
  CONSTRAINT fk_crme_actor FOREIGN KEY (actor_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE SET NULL,
  CONSTRAINT chk_crme_event CHECK (event IN ('added', 'removed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Migration 048: audit of group membership changes (who added/removed whom, when).';

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_message_edits (
  id               BIGINT NOT NULL AUTO_INCREMENT,
  source           VARCHAR(4) COLLATE utf8mb4_unicode_ci NOT NULL,
  message_id       BIGINT NOT NULL,
  editor_id        BIGINT NOT NULL,
  previous_content TEXT COLLATE utf8mb4_unicode_ci NOT NULL,
  edited_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_cme_msg (source, message_id),
  CONSTRAINT chk_cme_source CHECK (source IN ('dm', 'room'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Migration 048: previous text of every edited chat message (dm = messages, room = chat_room_messages).';

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_message_hidden (
  user_id    BIGINT NOT NULL,
  source     VARCHAR(4) COLLATE utf8mb4_unicode_ci NOT NULL,
  message_id BIGINT NOT NULL,
  hidden_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, source, message_id),
  CONSTRAINT fk_cmh_user FOREIGN KEY (user_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE CASCADE,
  CONSTRAINT chk_cmh_source CHECK (source IN ('dm', 'room'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Migration 048: "delete for me" -- the message is hidden for this user only.';

-- STEP 3: Backfill the NEW columns from today's state (old columns untouched).
-- B: read pointer = last message at or before last_read_at.
UPDATE u340416395_reframe_mhs.chat_room_members m
   SET m.last_read_message_id = (SELECT MAX(x.id) FROM u340416395_reframe_mhs.chat_room_messages x
                                  WHERE x.room_id = m.room_id AND x.created_at <= m.last_read_at)
 WHERE m.last_read_at IS NOT NULL;
UPDATE u340416395_reframe_mhs.chat_room_members SET last_delivered_message_id = last_read_message_id;

-- A: each side's pointer = highest message from the OTHER side already marked read.
UPDATE u340416395_reframe_mhs.chats c
   SET c.supervisor_last_read_id = (SELECT MAX(m.id) FROM u340416395_reframe_mhs.messages m
                                     WHERE m.chat_id = c.id AND m.sender_id <> c.supervisor_id AND m.is_read = 1),
       c.student_last_read_id    = (SELECT MAX(m.id) FROM u340416395_reframe_mhs.messages m
                                     WHERE m.chat_id = c.id AND m.sender_id = c.supervisor_id AND m.is_read = 1);
UPDATE u340416395_reframe_mhs.chats SET supervisor_last_delivered_id = supervisor_last_read_id, student_last_delivered_id = student_last_read_id;

-- direct_key only for direct rooms with exactly 2 members whose pair has no other direct room.
-- Rooms of a duplicated pair keep NULL (reported by the pre-check, never merged or deleted).
CREATE TEMPORARY TABLE u340416395_reframe_mhs.tmp_048_direct AS
  SELECT m.room_id, CONCAT(MIN(m.user_id), ':', MAX(m.user_id)) AS k
    FROM u340416395_reframe_mhs.chat_room_members m
    JOIN u340416395_reframe_mhs.chat_rooms r ON r.id = m.room_id AND r.is_direct = 1
   GROUP BY m.room_id
  HAVING COUNT(*) = 2;
CREATE TEMPORARY TABLE u340416395_reframe_mhs.tmp_048_direct_unique AS
  SELECT k, MIN(room_id) AS room_id FROM u340416395_reframe_mhs.tmp_048_direct GROUP BY k HAVING COUNT(*) = 1;
UPDATE u340416395_reframe_mhs.chat_rooms r JOIN u340416395_reframe_mhs.tmp_048_direct_unique u ON u.room_id = r.id SET r.direct_key = u.k;
DROP TEMPORARY TABLE u340416395_reframe_mhs.tmp_048_direct;
DROP TEMPORARY TABLE u340416395_reframe_mhs.tmp_048_direct_unique;

-- STEP 4: Verify. The six counts must equal STEP 0. unread_* must match
-- (A: before = is_read flags, after = pointers).
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.chats) AS chats_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.messages) AS messages_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_rooms) AS rooms_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_members) AS members_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_room_messages) AS room_messages_after,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.notifications WHERE notification_type = 'message') AS message_notifications_after;
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.messages WHERE is_read = 0) AS a_unread_by_flag,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.messages m JOIN u340416395_reframe_mhs.chats c ON c.id = m.chat_id
         WHERE (m.sender_id = c.supervisor_id AND m.id > COALESCE(c.student_last_read_id, 0))
            OR (m.sender_id <> c.supervisor_id AND m.id > COALESCE(c.supervisor_last_read_id, 0))) AS a_unread_by_pointer,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.chat_rooms WHERE is_direct = 1 AND direct_key IS NULL) AS direct_rooms_without_key;
