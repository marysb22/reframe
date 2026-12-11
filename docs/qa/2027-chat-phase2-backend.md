# Chat 2027, phase 2: backend core (local only)

Branch `feat/chat-2027`. Requires migration 048 (`database/migrations/048_chat_2027.sql`).
This phase has **not** been applied to production, merged, pushed or deployed.

## What changed

| File | Change |
|---|---|
| `src/utils/chatCore.js` (new) | The rules: who may message whom, one conversation per pair, history rule, idempotent send, forward-only pointers, unread counting, membership periods. |
| `src/routes/chat.js` (new, `/api/chat`) | One API for all roles and conversation types. Returns 503 `chat_048_missing` until 048 is applied. |
| `src/realtime/chatSocket.js` | `emitToUsers`; the old `broadcastMessage` skips members whose membership started after the message. |
| `src/routes/chatRooms.js` | Add member = new membership period + event; remove = event. History rule on the old messages route and the room list (unread, preview). `/direct` refuses a trainer + trainee pair (409 `use_dm`) and uses `direct_key`. Broadcast after commit. Unsent content is never served. |
| `src/routes/Mastertrainer.js`, `supervisor.js` | MT↔ToT room lookup goes through `findOrCreateDirectRoom` (same room as `/api/chat`). Broadcast after commit. Read/send keep the 048 pointers in step. |
| `src/routes/profile.js`, `supervisor.js` (DM) | Broadcast after commit; read/send keep the 048 pointers in step. |
| `src/routes/files.js` | Chat attachment: refused if the message is unsent, or older than the member's current membership. |

Old routes keep working before and after 048 (each new rule is skipped when the 048 columns are missing).

## `/api/chat`

| Method | Path | Notes |
|---|---|---|
| GET | `/contacts` | People I may start a conversation with. |
| POST | `/open` `{userId}` | Returns `{key}`: `dm:<chats.id>` or `room:<chat_rooms.id>`. The server picks the store. |
| GET | `/conversations` | All my conversations, last visible message, unread, `totalUnread`. |
| GET | `/unread` | `{total}` |
| GET | `/conversations/:key/messages?before=&after=&limit=` | Oldest first; `after` = catch-up after reconnect. Includes `receipts` and `unread`. |
| POST | `/conversations/:key/messages` `{content, clientMsgId}` | 201 new, 200 `duplicate: true` for a retry. Attachment (`attachment` field) in rooms only. |
| POST | `/conversations/:key/read` `{upTo}` | Forward only; clamped to the newest message. |
| POST | `/conversations/:key/delivered` `{upTo}` | Same, delivered pointer only. |

Socket events (to each user's own channel, every open tab), emitted after commit only:
`chat:message {conversation, message}` and `chat:read {conversation, userId, upTo, unread?}`.

## Tests: `tests/chat-2027-core.test.js` (33)

Real HTTP and real socket.io clients against the local server.

1. Permissions: DM thread and direct rooms are the same from both sides and from old routes; refused for another Group, an unlinked ToT, ToT↔ToT and self; `/chat-rooms/direct` returns 409 for trainer + trainee; outsiders get 404; contacts per role.
2. Idempotency: a retry returns the same message (200), one row, one live event, the sender's second tab gets it once; 5 parallel requests with one id give 1 row and 1 broadcast; no notification rows; sends without an id (NULL) are unaffected.
3. Pointers: a stale tab can't move the pointer back; a late tab can't raise the counter; reading "ahead" is clamped; `chat:read` reaches both tabs and the other person; old `message` notifications are marked read; reading through an old screen moves the pointer; pagination before/after.
4. Membership: creation members see everything; a removed member gets 404 (new API, old API, send, read), is gone from the list and gets no socket events; a re-added member sees nothing from before the re-add (new API, `?after`, `?before`, old API, both lists) but gets new messages live; first add after creation behaves the same; files from before the current membership return 403, unsent files return 403 for everyone; events recorded (added/removed/added); a second remove + re-add starts another new period; group "read" only when every other member has read.

## Not done yet (later phases)

- New messages from the new API create no `notifications` rows, but the **old** send routes still do, because the old screens count unread from them. They stop when the old screens are replaced by the unified UI.
- Edit (15 min), unsend (24 h), hide for me; unified UI; typing and online status; socket CORS origin and rate limits; performance (p50/p95/p99); screenshots.
- Old routes still serve the content of an unsent message from the DM/MT routes. This doesn't matter yet because unsending isn't available, but those routes must mask it (or be retired) before unsend ships.
