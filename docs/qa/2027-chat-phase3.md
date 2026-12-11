# Chat 2027, phase 3: unified UI, edit / unsend, typing, online, limits (local only)

Branch `feat/chat-2027`. Requires migration 048. Nothing in this phase has been applied to production, merged, pushed or deployed.

## 1. Unsent content: closed on every path first

Before unsend was turned on, every read path was checked and fixed so it can never return the content of an unsent message:

| Path | Change |
|---|---|
| `utils/serializers.js` `toMessage` (all pre-2027 DM and MT↔ToT routes) | Unsent message → `content: "Message unsent"`, `unsent: true`. Also adds `edited`. |
| `profile.js` / `supervisor.js` / `Mastertrainer.js` preview endpoints | Preview text → "Message unsent". |
| `chatRooms.js` (old group/direct routes) | Message and room-list preview → "Message unsent"; no attachment. |
| `/api/chat` (new) | `content: null`, `attachment: null`, no edit/unsend window. |
| Socket | The `chat:update` payload for an unsent message has no content. Old events only carry new messages. |
| `files.js` chat attachment | 403 for everyone once unsent. The file stays on disk. |
| Old `message` notifications (from pre-2027 send routes) | The notification body is replaced with "Message unsent". The row is kept. |

The database keeps the original content (`deleted_at` / `deleted_by` are set; nothing is deleted).

## 2. Edit and unsend

- **Edit:** sender only, within 15 minutes. The previous text is saved in `chat_message_edits`, and the message shows `edited`.
- **Unsend for everyone:** sender only, within 24 hours. Everyone sees `Message unsent`. An unsent message no longer counts as unread.
- Both time windows are measured by the database clock (`TIMESTAMPDIFF(SECOND, created_at, NOW())`). The server timezone is not involved and was not changed.
- The API returns `editableFor` / `unsendableFor` (seconds left, sender only), so the UI never relies on the browser clock.
- Routes:
  - `PATCH /api/chat/conversations/:key/messages/:id`
  - `DELETE /api/chat/conversations/:key/messages/:id`
- Both broadcast `chat:update` after commit. An unchanged edit or a repeated unsend sends no event.

## 3. Typing and online status

- **Typing:** socket event `chat:typing {conversation, typing}`. It is relayed only to people who can see that conversation, so an outsider's event is dropped. Limits: at most 1 relayed event per conversation per 2 s, and 30 per minute.
- **Online:** a user is online while at least one tab is connected, so closing one of two tabs keeps them online.
  - Events go only to people who share a conversation with that user.
  - The `chat:presence` query answers only about those people.
  - There is no "last seen": nothing is stored and nothing is sent.

## 4. Limits and socket security

- **Send:** 20 messages per 10 s and 200 per 10 min per user, then 429 `rate_limited` with `Retry-After`.
- **Edit/unsend:** 30 per minute. **Opening a conversation:** 40 per minute.
- **Socket handshake:**
  - The account must be active, the same check as `requireAuth`; before, a suspended account could still connect.
  - The browser `Origin` must be in the same allowlist as the HTTP API. This uses `allowRequest`, because CORS headers alone never block a WebSocket.
  - Client event size is capped at 64 KB.

## 5. Unified UI

`public/scripts/chat.js` and `public/styles/chat.css` provide one component for Master Trainers, ToTs and Trainees. It is mounted in `#section-chat` of `PersonalProfile.html`, `Totdashboard.html` and `masterDashborad.html`. Permissions still come from the server (contacts, who can create or manage groups).

**Layout**
- List with search and All / Direct / Groups filters (with unread counts).
- Bubbles sized to their content, with day separators and consecutive messages grouped.
- Sender names and avatars in groups.
- Ticks for sending, sent, delivered and read. In a group, "read" means every other member has read it.
- `edited` and `Message unsent` labels.
- Links are clickable. Images and files load with the Authorization header (no token in URLs).

**Sending**
- Optimistic send with a `clientMsgId`. A failure shows "Retry", which reuses the same id, so the message is never duplicated.
- Enter sends, Shift+Enter starts a new line, ↑ edits your last message, Esc cancels.

**Live updates**
- Socket events with catch-up (`?after=`) after a reconnect or when the tab becomes visible again.
- 20 s polling only while the socket is down.
- Read pointer only while the conversation is actually on screen. Delivered pointer when a message arrives.

**Group management**
- Supervisors can create a group, and the owner can rename it, add members and remove members.
- The UI explains that new members only see messages from the moment they join.
- Deleting a group is **not** offered: it would delete its history.

**Other**
- On-page toast when a message arrives outside the open chat; clicking it opens the chat.
- Mobile shows one pane at a time with a back button.
- The height fills the screen below each page's header.

**What happens to the old chat code**
- The old chat markup (DM and Group, ×3 pages) was removed.
- The old chat functions are still in the pages but no longer run. Every entry point now goes to the new component: the notification bell, the trainees list's "Message" button, the 60 s badge heartbeat and page start-up.
- Deleting those dormant functions is the next clean-up step.

**Notifications** (point 4 of the approval)
- Every chat counter on the 3 pages (sidebar badge, the old DM/Group tab badges, now filter counts) comes from `/api/chat`.
- Old `message` notifications stay in the bell. Clicking one opens that chat, and reading the chat marks them read. Nothing was deleted.
- The old send routes still create them. The new UI doesn't use those routes, so new chat messages no longer add bell notifications. The chat badge and the toast take their place.

## 6. Tests

Command: `node tests/run-all.js --out <file>` (from `backend`). It runs every suite listed in package.json one at a time, in order, against the local database, and writes per-suite results as JSON.

| Run | Code | Suites | Tests | Failed |
|---|---|---|---|---|
| 1 | Phase 3 before the load-test fixes | 47 / 47 | 835 / 835 | 0 |
| 2 | Final phase 3 code (`9a4ca42`), run again for repeatability | 47 / 47 | 835 / 835 | 0 |

Every suite passed in both runs with the same count, including:
- `chat-realtime` 8/8, `chat-2027-core` 33/33, `chat-2027-edit-unsend` 24/24;
- `material-files` 11/11, the suite that used to fail intermittently;
- `email-diagnostics` 7/7, which now uses its own temporary admin and is independent of the chat tests.

The browser checks for the three roles (Chrome, desktop and mobile) are in section 5.

- `tests/chat-2027-edit-unsend.test.js` (24): edit, unsend on every old and new path (DM, MT↔ToT, group with attachment), notification text, history kept, typing, presence, two tabs, rate limit, suspended socket, foreign origin.
- `tests/chat-2027-core.test.js` (33, from phase 2).
- Browser runs for the 3 roles (Chrome via CDP):
  - send, live receive, typing, read ticks, edit, unsend (checked on the other side and through the old route);
  - group, group settings, new group, contact picker per role;
  - the trainees list "Message" button;
  - mobile.
  - No JavaScript errors. The only failed request is `GET /api/profile/notification-preferences` (404), which was already failing before this work.

## 7. Intermittent `material-files` failure and the SMTP test

- **material-files:** the materials upload route deleted rejected files with a callback (`fs.unlink(..., () => {})`) and answered without waiting. The test counts the folder right after the response, so occasionally it still saw a file being deleted (on Windows, antivirus scanning can delay deletion). Rejected files are now deleted *before* the response (`await` on all 9 paths). That is also the correct behaviour for real clients.
- **email-diagnostics:** the test used the real admin account. The test-send limit (3 per hour, kept in memory per admin) made a second run within the hour fail with 429. The test now creates its own temporary admin (`ZZED`, removed at the end), so it no longer depends on earlier runs or on any other suite.
- `tests/run-all.js`: runs every suite in package.json order, records each suite (exit code, passed/total, failing names, time) and writes a JSON report.

## 8. Performance (`tests/perf/chat-load.js`)

**Test conditions (identical for every run)**

| Item | Value |
|---|---|
| Machine | Intel i7-10610U (4 cores / 8 threads), 16 GB RAM, Windows 11. The load generator, the Node server and MySQL all run on **the same** machine, so the figures include that contention. |
| Server | Local dev server, one Node process, mysql2 pool of 10 (as in production code), restarted before each run. |
| Users | All users connected at once over a real WebSocket (socket.io), HTTP keep-alive. |
| Scenario per user | 1. Open the conversation list and the first page of history. 2. Send 10 messages with a `clientMsgId`: 9 to a 1:1 partner (half ToT↔trainee via System A, half trainee↔trainee via System B) and 1 to a shared group of 51 members. 3. On receiving a message, send `read`, combined over 250 ms per conversation exactly like the UI. 4. Open the list again at the end. |
| Rate | One message every 2 s per user (×0.5–1.5 random). That is about 25 msg/s at 50 users, 50 msg/s at 100 and 125 msg/s at 250, which is a heavy load. An additional run uses a more realistic rate (every 10 s). |

**Results (milliseconds)**

| Users | Measure | n | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| **50** | Send message (1:1) | 450 | 43 | 207 | 295 | 391 |
| | Delivery (send → recipient socket) | 2,900 | 43 | 190 | 333 | 391 |
| | Mark read | 901 | 134 | 347 | 456 | 477 |
| | Conversation list | 100 | 317 | 541 | 543 | 546 |
| | Message history page | 50 | 218 | 240 | 243 | 243 |
| **100** | Send message (1:1) | 950 | 252 | 1,644 | 1,949 | 2,205 |
| | Delivery | 3,400 | 1,454 | 1,898 | 2,139 | 2,205 |
| | Mark read | 1,894 | 745 | 1,938 | 2,152 | 2,216 |
| | Conversation list | 200 | 1,379 | 1,887 | 1,957 | 1,988 |
| **250** | Send message (1:1) | 2,450 | 3,213 | 3,623 | 3,748 | 4,516 |
| | Delivery | 4,900 | 3,319 | 3,706 | 4,304 | 4,517 |
| | Mark read | 3,196 | 3,289 | 4,456 | 4,643 | 4,758 |
| | Conversation list | 500 | 3,335 | 4,501 | 4,579 | 4,616 |
| **250 (one message every 10 s)** | Send message (1:1) | 2,450 | 58 | 759 | 1,378 | 1,797 |
| | Delivery | 4,899 | 80 | 1,058 | 1,712 | 1,799 |
| | Mark read | 4,128 | 134 | 1,060 | 1,544 | 1,745 |
| | Conversation list (all 250 at the same moment) | 500 | 1,552 | 3,269 | 3,361 | 3,377 |

**Correctness under load**

| Run | Messages stored | Lost deliveries | Duplicates | Server errors / deadlocks |
|---|---|---|---|---|
| 50 | 500 / 500 | 0 / 2,900 | 0 | 0 |
| 100 | 1,000 / 1,000 | 0 / 3,400 | 0 | 0 |
| 250 | 2,500 / 2,500 | 0 / 4,900 | 0 | 0 |
| 250 (10 s) | 2,499 / 2,500 | 0 / 4,899 | 0 | 0. One send never reached the server (client connection error, status 0); a real client retries with the same `clientMsgId`, so nothing is duplicated. |

**What the load test found and fixed** (the first 50-user run, before the fixes):
- 19 of 500 sends failed with 500 (deadlock on `UPDATE chat_rooms SET updated_at`).
- 835 deliveries were missing.
- Delivery p95 was 3.8 s.

Fixes: no hot-row update on rooms; the DM row is locked before the insert; a group read receipt goes only to the reader and the authors of the messages read, instead of every member.

**Reading the results**
- Up to 50 concurrent users, everything stays under 0.5 s at p99.
- At 100 and 250 users at the heavy rate, latency rises to about 2 s and 4–4.5 s. Nothing is lost or duplicated.
- A diagnostic run with a pool of 20 (reverted, not committed) was *not* faster (250 users: send p50 3,453 ms). The limit on this machine is CPU, shared between the load generator, Node and MySQL, not the connection pool.
- Production (Hostinger) is a different machine, so these figures are not a forecast for it.
- Likely next optimisations, if needed: cache the per-request account check, and replace the per-conversation sub-queries in the conversation list with a stored unread counter.
