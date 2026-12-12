-- Migration 050: chat features -- reply, reactions, seen time, voice notes,
-- files in every direct chat, forward, pin, mute, last seen.
--
-- Additive only: new NULLable columns / columns with a default, four new
-- tables and two indexes. No existing row or column is changed or deleted.
--   messages (ToT/Master Trainer <-> trainee direct chats): can now carry a
--     file / voice note like group chats already can, a reply link and a
--     "forwarded" mark.
--   chat_room_messages: reply link, forwarded mark, voice-note length.
--   chat_message_reactions  one emoji per person per message
--   chat_read_events        when someone read up to which message ("Seen at")
--   chat_conversation_prefs pin / mute per person and conversation
--   chat_last_seen          when someone was last online
-- The app checks for these columns and keeps working as before without them.
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 050_chat_features.rollback.phpmyadmin.sql

ALTER TABLE u340416395_reframe_mhs.messages
  ADD COLUMN IF NOT EXISTS attachment_filename VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS attachment_original_name VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS attachment_mime VARCHAR(150) NULL,
  ADD COLUMN IF NOT EXISTS attachment_size INT NULL,
  ADD COLUMN IF NOT EXISTS attachment_duration INT NULL COMMENT 'voice note length in seconds (050)',
  ADD COLUMN IF NOT EXISTS reply_to_id BIGINT NULL COMMENT 'message this one replies to, same chat (050)',
  ADD COLUMN IF NOT EXISTS forwarded TINYINT(1) NOT NULL DEFAULT 0 COMMENT '(050)',
  ADD KEY IF NOT EXISTS idx_messages_attachment (attachment_filename);

ALTER TABLE u340416395_reframe_mhs.chat_room_messages
  ADD COLUMN IF NOT EXISTS attachment_duration INT NULL COMMENT 'voice note length in seconds (050)',
  ADD COLUMN IF NOT EXISTS reply_to_id BIGINT NULL COMMENT 'message this one replies to, same room (050)',
  ADD COLUMN IF NOT EXISTS forwarded TINYINT(1) NOT NULL DEFAULT 0 COMMENT '(050)',
  ADD KEY IF NOT EXISTS idx_crmsg_attachment (attachment_filename);

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_message_reactions (
  source VARCHAR(4) NOT NULL COMMENT 'dm | room',
  message_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  emoji VARCHAR(16) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (source, message_id, user_id),
  KEY idx_cmr_user (user_id),
  CONSTRAINT fk_cmr_user FOREIGN KEY (user_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='050: one emoji reaction per person per message';

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_read_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  source VARCHAR(4) NOT NULL COMMENT 'dm | room',
  conv_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  up_to_id BIGINT NOT NULL COMMENT 'read every message up to this id',
  read_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_cre_conv (source, conv_id, user_id, up_to_id),
  CONSTRAINT fk_cre_user FOREIGN KEY (user_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='050: when a message was seen (Message info)';

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_conversation_prefs (
  user_id BIGINT NOT NULL,
  conv_key VARCHAR(30) NOT NULL COMMENT 'dm:<id> | room:<id>',
  pinned_at DATETIME NULL,
  muted_until DATETIME NULL,
  PRIMARY KEY (user_id, conv_key),
  CONSTRAINT fk_ccp_user FOREIGN KEY (user_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='050: pin / mute a conversation (per person)';

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.chat_last_seen (
  user_id BIGINT NOT NULL,
  seen_at DATETIME NOT NULL,
  PRIMARY KEY (user_id),
  CONSTRAINT fk_cls_user FOREIGN KEY (user_id) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='050: last time someone was online in chat';

-- Check: must return 7 (new columns) and 4 (new tables).
SELECT COUNT(*) AS new_columns FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
   AND ((TABLE_NAME = 'messages' AND COLUMN_NAME IN ('attachment_filename','attachment_duration','reply_to_id','forwarded'))
     OR (TABLE_NAME = 'chat_room_messages' AND COLUMN_NAME IN ('attachment_duration','reply_to_id','forwarded')));
SELECT COUNT(*) AS new_tables FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
   AND TABLE_NAME IN ('chat_message_reactions','chat_read_events','chat_conversation_prefs','chat_last_seen');
