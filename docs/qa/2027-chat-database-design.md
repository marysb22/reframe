# Chat 2027: final database design (migration 048, proposed)

Status: **design for approval**. Migration 048 has not been written to a migration file. It has not been applied locally or in production.

Rules:
- Every change adds something; nothing is removed.
- No message, conversation, attachment or read flag is moved, rewritten or deleted.

## 1. One source of data per conversation type

The new shared API (`/api/chat/...`) decides where a conversation lives on the server, from the two participants' **roles**. The client never chooses the table. It only ever sends a conversation key that the server issued.

| Conversation | Single source | Existing uniqueness | Key the API exposes |
|---|---|---|---|
| Supervisor (MT or ToT) ↔ Trainee | **A**: `chats` (`student_id`) + `messages` | `UNIQUE (supervisor_id, student_id)`, already in place | `dm:<chats.id>` |
| MT ↔ ToT, ToT ↔ ToT, Trainee ↔ Trainee (same Group) | **B**: `chat_rooms` with `is_direct = 1` | **None today.** Two parallel "find-or-create" calls can create two rooms. Fixed by `direct_key` (section 4). | `room:<chat_rooms.id>` |
| Group chat | **B**: `chat_rooms` with `is_direct = 0` | `chat_room_members` PK `(room_id, user_id)` | `room:<chat_rooms.id>` |

How the server enforces this:

- One resolver, `resolveConversation(me, peer)`, is used by every route.
  - If one participant is a supervisor and the other a trainee, it always returns A.
  - Every other pair goes to a B direct room.
- `POST /api/chat-rooms/direct` will refuse a supervisor + trainee pair with `409 use_dm`. Today this route accepts any pair in the Group. The UI only calls it for trainee ↔ trainee, but the API alone would allow a second, parallel ToT ↔ trainee thread.
- **A message is written to exactly one table.** The send route receives `dm:` or `room:` and runs one INSERT into the table that key belongs to. No code path writes to both.

Two kinds of existing rows are left exactly as they are:

- `chats` rows with `target_supervisor_id`: supervisor ↔ supervisor threads in A. No current code reads or writes them. They stay untouched and hidden, as they are today. Pre-check P2 counts them.
- `is_direct` rooms between a supervisor and a trainee, if production has any. Pre-check P3 counts them.
  - **If the count is 0:** nothing more to do.
  - **If it is not 0:** they remain readable as their own conversation, marked "earlier thread", and new messages go to A only. They are neither merged nor moved.

## 2. Duplicate protection on send (`client_msg_id`)

The browser creates one UUID per message, before the first attempt. Every retry of that message reuses the same UUID.

```sql
ALTER TABLE messages
  ADD COLUMN client_msg_id CHAR(36) NULL,
  ADD UNIQUE KEY uniq_messages_client (chat_id, sender_id, client_msg_id);
ALTER TABLE chat_room_messages
  ADD COLUMN client_msg_id CHAR(36) NULL,
  ADD UNIQUE KEY uniq_crmsg_client (room_id, sender_id, client_msg_id);
```

- Existing messages keep `client_msg_id = NULL`. A UNIQUE key allows many NULLs, so no backfill is needed and no existing row changes.
- **Send:** one INSERT inside a transaction.
  - On `ER_DUP_ENTRY`, the server returns the stored message with `duplicate: true` and a `200` status. Nothing new is written, nobody is notified again, and nothing is broadcast again.
  - This covers a double click, a retry after a timeout, and a resend after reconnecting.
- **Old clients without the UUID:** sending still works. These clients have no duplicate protection, which is the same as today.
- **Why a message can never be saved in both systems:** the conversation key decides the table (section 1). The UUID's uniqueness is enforced inside that one table. A retry always carries the same key, so it reaches the same table.

## 3. Read position: one rule for A and B

Rule: **unread = messages from other people with `id > my last_read_message_id`, not unsent, and not hidden by me.**

- Message ids increase in insert order inside each table, so a numeric pointer is exact.
- Today's B pointer is `last_read_at` with one-second precision, which miscounts messages that arrive in the same second as a read.

```sql
-- B: one pointer per member
ALTER TABLE chat_room_members
  ADD COLUMN last_read_message_id      BIGINT NULL,
  ADD COLUMN last_delivered_message_id BIGINT NULL,
  ADD COLUMN history_from_message_id   BIGINT NULL;   -- section 6
-- A: one pointer per side of the pair
ALTER TABLE chats
  ADD COLUMN supervisor_last_read_id      BIGINT NULL,
  ADD COLUMN student_last_read_id         BIGINT NULL,
  ADD COLUMN supervisor_last_delivered_id BIGINT NULL,
  ADD COLUMN student_last_delivered_id    BIGINT NULL;
ALTER TABLE messages           ADD KEY idx_messages_chat_id   (chat_id, id);
ALTER TABLE chat_room_messages ADD KEY idx_crmsg_room_id      (room_id, id);
```

Backfill from today's state. Only the new columns are written.

- **B:** `last_read_message_id` = the largest message id in the room with `created_at <= last_read_at`. If `last_read_at` is NULL, the pointer stays NULL, which means "nothing read".
- **A, supervisor side:** the largest id of a message the **trainee** sent that has `is_read = 1`. The student side is the mirror of this.
  - With this backfill, unread counts right after the migration equal today's `is_read = 0` counts. Nobody suddenly sees thousands of "new" messages.

Moving a pointer:

- `UPDATE ... SET pointer = GREATEST(COALESCE(pointer, 0), ?)`. A pointer only ever moves forward.
- An old tab, a retry, or two tabs at once cannot move it back or count twice.

The old columns are still kept up to date during the transition (`messages.is_read`, `chat_room_members.last_read_at`), so the existing screens stay correct until they are replaced.

**Chat and the notifications table (needs your approval):**

- Today every direct message also creates a `notifications` row. The DM badge is counted from those rows, and that is one cause of the stuck badge.
- In the new design the chat badge comes only from the pointers above. New chat messages **no longer create** `notification_type = 'message'` rows.
- Existing rows are kept. They are marked read when their conversation is read, as happens today.
- The bell then shows everything except chat, and chat has its own exact badge.

### Statuses (no write per UI event)

| Status | Meaning |
|---|---|
| **Sent** | The server stored it (it has an id). |
| **Delivered** | The recipient's `last_delivered_*` ≥ id. |
| **Read** | The recipient's `last_read_*` ≥ id. |

- The "delivered" pointer moves when a recipient's browser actually receives messages, through the socket or a fetch. Updates are batched to at most one write per conversation per 2 s.
- **In a group:** the status is "read by everyone" only when the lowest pointer among the other current members is ≥ id. The message's info view lists who has read it. One person reading it never marks it read for the group.

## 4. Unique direct rooms

```sql
ALTER TABLE chat_rooms
  ADD COLUMN direct_key VARCHAR(41) NULL,          -- "<lowUserId>:<highUserId>"
  ADD UNIQUE KEY uniq_chat_rooms_direct (direct_key);
```

- **Backfill:** fill in `direct_key` only for `is_direct` rooms that have exactly 2 members and no other room with the same pair.
  - If production already has duplicate pairs (pre-check P4), those rooms keep `direct_key = NULL`. They are reported, not merged or deleted.
  - The resolver opens the oldest of them.
- **New rooms:** `INSERT ... direct_key`. Two parallel requests then produce one room. The losing request reads the winner's room on `ER_DUP_ENTRY`.

## 5. Edit, unsend, delete for me

```sql
ALTER TABLE messages
  ADD COLUMN edited_at  DATETIME NULL,
  ADD COLUMN deleted_at DATETIME NULL,      -- unsent for everyone
  ADD COLUMN deleted_by BIGINT  NULL;
ALTER TABLE chat_room_messages
  ADD COLUMN edited_at  DATETIME NULL,
  ADD COLUMN deleted_at DATETIME NULL,
  ADD COLUMN deleted_by BIGINT  NULL;

CREATE TABLE chat_message_edits (           -- edit history (audit)
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  source ENUM('dm','room') NOT NULL, message_id BIGINT NOT NULL,
  editor_id BIGINT NOT NULL, previous_content TEXT NOT NULL,
  edited_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_cme_msg (source, message_id)
);
CREATE TABLE chat_message_hidden (          -- "delete for me"
  user_id BIGINT NOT NULL, source ENUM('dm','room') NOT NULL, message_id BIGINT NOT NULL,
  hidden_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, source, message_id)
);
```

- **Edit:**
  - **Who and when:** the sender only, within 15 minutes, and only if the message has not been unsent.
  - **History:** the previous text goes to `chat_message_edits`, and the message is marked `edited`.
- **Unsend:**
  - **Who and when:** the sender only, within 24 hours.
  - **What it sets:** `deleted_at` and `deleted_by`.
  - **What others see:** the API always returns `Message unsent`, never the content or the attachment. The attachment download route refuses an unsent message for everyone.
  - **What is kept:** the content is **not** deleted from the database, to preserve the record. It is never served again.
  - **Audit:** `audit_logs` records the action with ids only, no content.
- **Delete for me:** one row in `chat_message_hidden`. It affects only that user.
- All three are synchronised to every open session through the socket.

## 6. Removal and re-adding to a group

Your decision: someone removed and then re-added must not see messages from before the re-add.

```sql
CREATE TABLE chat_room_member_events (      -- audit of membership changes
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  room_id BIGINT NOT NULL, user_id BIGINT NOT NULL, actor_id BIGINT NULL,
  event ENUM('added','removed') NOT NULL,
  at_message_id BIGINT NULL,                -- room's last message id at that moment
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_crme_room_user (room_id, user_id)
);
```

- **On add:**
  - If a `removed` event exists for that person in that room, `history_from_message_id` is set to the room's last message id. Messages and attachments at or below that id are invisible to them, and the server enforces this.
  - A first-time member gets `NULL` and sees the full history, as today.
- **On remove:** the existing behaviour stays. They lose all access immediately, and the live connection is evicted.

**Limitation:** removals made **before** migration 048 were never recorded, because the current code writes no audit row for them. Someone removed before the migration and re-added after it would therefore see the full history. There are two choices:

- **(a)** Accept this. The rule applies from migration 048 onwards.
- **(b)** Apply the WhatsApp rule to everyone. Anyone added to an existing group sees only messages from their join onwards, first-time members included. This closes the gap fully, but changes today's behaviour for new members.

**Recommendation: (b).**

## 7. Transactions and delivery

- Every send, edit, unsend or read happens in one transaction, inside the existing `asyncRoute`.
- The socket broadcast is sent **after commit** (`res.on("finish")`, the same pattern as `kickOutboxAfter`). Today it is sent before commit, so a recipient can receive an event for a row they cannot read yet.
- After a reconnect, the client asks for `?after=<last id it has>` per open conversation, plus fresh unread counts. Each event carries its id, and the client ignores ids it already has. Nothing is duplicated and nothing is missed.

## 8. What the migration does not do

- It deletes no rows.
- It does not move messages between A and B.
- It does not change any existing content.
- It drops no column.
- It does not change `FOREIGN_KEY_CHECKS`.

Rollback drops only the new columns, keys and tables. That loses only data created after the migration: edits, unsends, hidden messages, pointers and events.

## 9. Before applying it anywhere

Run the read-only pre-check `database/maintenance/2026-12-11_chat_048_precheck.sql` on production. Its results settle three points:

- legacy A supervisor ↔ supervisor threads (P2);
- supervisor ↔ trainee direct rooms (P3);
- duplicate direct pairs (P4).

The migration files (`048_chat_2027.sql`, `.phpmyadmin.sql`, `.rollback.sql`, `README`) will be written after you approve this design. They will be applied **locally only**, never to production without your approval.
