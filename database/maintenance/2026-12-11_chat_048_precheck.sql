-- =====================================================================
-- Chat 2027 / migration 048 -- READ-ONLY pre-check (SELECT only)
-- Database: u340416395_reframe_mhs (MariaDB, phpMyAdmin). Safe to run.
-- Answers the open points in docs/qa/2027-chat-database-design.md.
-- =====================================================================

-- P1. Size of each store (for planning, nothing is changed).
SELECT (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`chats`)              AS a_chats,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`messages`)           AS a_messages,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`chat_rooms` WHERE is_direct = 1) AS b_direct_rooms,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`chat_rooms` WHERE is_direct = 0) AS b_group_rooms,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`chat_room_messages`) AS b_messages,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`chat_room_messages` WHERE attachment_filename IS NOT NULL) AS b_attachments;

-- P2. Legacy supervisor<->supervisor threads in A (no current code uses them).
SELECT COUNT(*) AS a_supervisor_pairs,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`messages` m
          JOIN `u340416395_reframe_mhs`.`chats` c ON c.id = m.chat_id
         WHERE c.target_supervisor_id IS NOT NULL) AS their_messages
  FROM `u340416395_reframe_mhs`.`chats` WHERE target_supervisor_id IS NOT NULL;

-- P3. Direct rooms in B between a supervisor and a trainee (would overlap A).
SELECT r.id AS room_id, r.created_at,
       SUM(s.id IS NOT NULL) AS supervisors, SUM(st.id IS NOT NULL) AS trainees,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`chat_room_messages` x WHERE x.room_id = r.id) AS messages
  FROM `u340416395_reframe_mhs`.`chat_rooms` r
  JOIN `u340416395_reframe_mhs`.`chat_room_members` m ON m.room_id = r.id
  LEFT JOIN `u340416395_reframe_mhs`.`supervisors` s ON s.id = m.user_id
  LEFT JOIN `u340416395_reframe_mhs`.`students` st ON st.id = m.user_id
 WHERE r.is_direct = 1
 GROUP BY r.id, r.created_at
HAVING supervisors >= 1 AND trainees >= 1;

-- P4. The same pair with more than one direct room (blocks the unique direct_key).
SELECT LEAST(m1.user_id, m2.user_id) AS user_a, GREATEST(m1.user_id, m2.user_id) AS user_b,
       COUNT(DISTINCT r.id) AS rooms, GROUP_CONCAT(DISTINCT r.id ORDER BY r.id) AS room_ids
  FROM `u340416395_reframe_mhs`.`chat_rooms` r
  JOIN `u340416395_reframe_mhs`.`chat_room_members` m1 ON m1.room_id = r.id
  JOIN `u340416395_reframe_mhs`.`chat_room_members` m2 ON m2.room_id = r.id AND m2.user_id > m1.user_id
 WHERE r.is_direct = 1
 GROUP BY user_a, user_b
HAVING rooms > 1;

-- P5. Direct rooms that do not have exactly 2 members (get no direct_key).
SELECT r.id, COUNT(m.user_id) AS members
  FROM `u340416395_reframe_mhs`.`chat_rooms` r
  LEFT JOIN `u340416395_reframe_mhs`.`chat_room_members` m ON m.room_id = r.id
 WHERE r.is_direct = 1
 GROUP BY r.id
HAVING members <> 2;

-- P6. Unread today (the backfill must reproduce these numbers).
SELECT (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`messages` WHERE is_read = 0) AS a_unread_messages,
       (SELECT COUNT(*) FROM `u340416395_reframe_mhs`.`notifications`
         WHERE notification_type = 'message' AND is_read = 0) AS unread_message_notifications;
