-- Rollback of 050. WARNING: this deletes what the new features stored --
-- reactions, seen times, pins/mutes, last seen, reply links, forwarded marks,
-- voice-note lengths, and the file details of files/voice notes sent in
-- ToT/Master Trainer <-> trainee direct chats (the files stay on disk; those
-- messages would then show their text only). Run only if really needed.
DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_message_reactions;
DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_read_events;
DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_conversation_prefs;
DROP TABLE IF EXISTS u340416395_reframe_mhs.chat_last_seen;
ALTER TABLE u340416395_reframe_mhs.chat_room_messages
  DROP KEY idx_crmsg_attachment,
  DROP COLUMN attachment_duration, DROP COLUMN reply_to_id, DROP COLUMN forwarded;
ALTER TABLE u340416395_reframe_mhs.messages
  DROP KEY idx_messages_attachment,
  DROP COLUMN attachment_filename, DROP COLUMN attachment_original_name, DROP COLUMN attachment_mime,
  DROP COLUMN attachment_size, DROP COLUMN attachment_duration, DROP COLUMN reply_to_id, DROP COLUMN forwarded;
