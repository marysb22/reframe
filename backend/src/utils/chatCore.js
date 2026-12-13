// Chat 2027 core (migration 048, design: docs/qa/2027-chat-database-design.md).
//
// One API over the two existing message stores, each conversation type with
// exactly ONE source of data:
//   "dm:<chats.id>"        System A -- supervisor (MT or ToT) <-> trainee
//   "room:<chat_rooms.id>" System B -- MT<->ToT and trainee<->trainee direct
//                          rooms (is_direct = 1) and group chats
// The server decides the store from the two participants' roles
// (resolvePeerConversation); the client only ever sends back a key the
// server issued. A message is inserted into exactly one table.
//
// Rules enforced here (never only in the UI):
//   - who may talk to whom = today's rules (see canMessage), plus: a Master
//     Trainer may talk to every trainee of their Group;
//   - a Master Trainer leading several Groups is ONE person in chat: they
//     see and answer the conversations of all their Group accounts at once
//     (chatIdentity), each conversation staying with the account of its Group;
//   - a group member sees only messages with id > history_from_message_id
//     (set on every add after the room's creation -- a new or re-added
//     member starts from the moment of that add);
//   - unread = other people's messages with id > my read pointer, not
//     unsent, not hidden by me; pointers only move forward;
//   - sends are idempotent on (conversation, sender, client_msg_id).

const MAX_CONTENT = 4000;
const PAGE_MAX = 100;
// Unread is counted among a conversation's newest UNREAD_WINDOW messages
// only. Counting every unread message cost ~0.4 s per request for someone
// who had not opened a busy Group for years (tens of thousands unread) --
// on every page, the list and the badge. Sending moves your own read
// pointer, so a pointer older than the window means you sent nothing in it:
// the count is then ~UNREAD_WINDOW, which the page already shows as "99+".
// Below that the count is exact.
const UNREAD_WINDOW = 1000;
/** SQL: id of the oldest message inside the window (0 when the chat is smaller). */
function unreadFloorSql(table, convCol, convRef) {
  return `COALESCE((SELECT w.id FROM ${table} w WHERE w.${convCol} = ${convRef} ORDER BY w.id DESC LIMIT 1 OFFSET ${UNREAD_WINDOW}), 0)`;
}
/**
 * For list queries: the floor of every listed conversation, looked up first
 * (one cheap index read each), then written into the counting subquery as a
 * plain CASE of numbers. Putting unreadFloorSql itself inside a correlated
 * COUNT made the database re-run it for every message row (minutes).
 * `floorsSql` selects (id, floor) pairs; returns SQL for `idRef`'s floor.
 */
async function unreadFloorCase(db, floorsSql, params, idRef) {
  const { rows } = await db.query(floorsSql, params);
  const parts = rows.filter((r) => Number(r.floor) > 0).map((r) => `WHEN ${Number(r.id)} THEN ${Number(r.floor)}`);
  return parts.length ? `CASE ${idRef} ${parts.join(" ")} ELSE 0 END` : "0";
}
const CLIENT_ID = /^[A-Za-z0-9-]{8,36}$/;

let featureCache = null;
let featureCheckedAt = 0;
const FEATURE_RECHECK_MS = 30 * 1000;
/**
 * Which chat migrations are applied (cached per process, like schemaFeatures):
 * v048 = Chat 2027, v050 = reply / reactions / seen / voice / files in every
 * direct chat / forward / pin / mute / last seen.
 */
async function chatFeatures(db) {
  // "Installed" is kept for good. "Not installed" is asked again every 30 s:
  // the host runs several server copies, and a copy that started before the
  // migration was run must not hide the features for the people it serves
  // until it happens to restart (one person saw them, another did not).
  if (featureCache && (featureCache.v050 || Date.now() - featureCheckedAt < FEATURE_RECHECK_MS)) return featureCache;
  featureCheckedAt = Date.now();
  const { rows } = await db.query(
    `SELECT SUM(TABLE_NAME = 'chat_room_members' AND COLUMN_NAME = 'history_from_message_id') AS v048,
            SUM(TABLE_NAME = 'messages' AND COLUMN_NAME = 'reply_to_id') AS v050
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME IN ('history_from_message_id', 'reply_to_id')`
  );
  featureCache = { v048: Number(rows[0].v048) > 0, v050: Number(rows[0].v050) > 0 };
  return featureCache;
}
function resetChatFeatures() {
  featureCache = null;
}
/** Same answer without waiting (every /api/chat request has loaded it already). */
const has050 = () => !!(featureCache && featureCache.v050);
const NEEDS_050 = () => new ChatError(503, "This chat feature is being installed. Please try again later.", "chat_050_missing");

/** The reactions people can pick (one per person per message). */
const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

class ChatError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** { id, kind: 'trainee'|'supervisor', supervisorType, groupId, name, photo } or null. */
async function loadPerson(db, userId) {
  const { rows: s } = await db.query("SELECT id, full_name, photo, group_id, supervisor_type FROM supervisors WHERE id = ?", [userId]);
  if (s.length) return { id: Number(s[0].id), kind: "supervisor", supervisorType: s[0].supervisor_type, groupId: s[0].group_id, name: s[0].full_name, photo: s[0].photo };
  const { rows: t } = await db.query("SELECT id, full_name, photo, group_id FROM students WHERE id = ?", [userId]);
  if (t.length) return { id: Number(t[0].id), kind: "trainee", supervisorType: null, groupId: t[0].group_id, name: t[0].full_name, photo: t[0].photo };
  return null;
}

const roleLabel = (p) => (p.kind === "trainee" ? "Trainee" : p.supervisorType === "primary" ? "Master Trainer" : "ToT");

const { accountsOf } = require("./masterAccounts");

/**
 * Every account id the caller acts as in chat. A Master Trainer leading
 * several Groups has one linked account per Group (migration 044); in chat
 * they are one person, like one phone number: whichever account they are
 * signed in with, they see and answer the conversations of all of them.
 * Everyone else (and a single-Group Master Trainer): just themself.
 */
async function chatIdentity(db, userId) {
  const id = Number(userId);
  const { rows } = await db.query("SELECT supervisor_type FROM supervisors WHERE id = ?", [id]);
  if (!rows.length || rows[0].supervisor_type !== "primary") return [id];
  const ids = (await accountsOf(db, id)).filter((a) => a.status === "active" || a.accountId === id).map((a) => a.accountId);
  if (!ids.includes(id)) ids.unshift(id);
  return ids;
}

async function linked(db, supervisorId, studentId) {
  const { rows } = await db.query("SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?", [supervisorId, studentId]);
  return rows.length > 0;
}

/**
 * supervisor <-> trainee: linked in supervisor_students, OR the supervisor
 * is a Master Trainer of the trainee's own Group (the Master Trainer is
 * responsible for every member of their Group, assigned to them or not).
 */
async function supervisorMayTalk(db, supervisorId, studentId) {
  if (await linked(db, supervisorId, studentId)) return true;
  const { rows } = await db.query(
    `SELECT 1 FROM supervisors s JOIN students st ON st.id = ?
      WHERE s.id = ? AND s.supervisor_type = 'primary' AND s.group_id IS NOT NULL AND s.group_id = st.group_id`,
    [studentId, supervisorId]
  );
  return rows.length > 0;
}
/** The same rule as SQL, for a chats row aliased `c`. */
const DM_ALLOWED_SQL = `(EXISTS (SELECT 1 FROM supervisor_students ss WHERE ss.supervisor_id = c.supervisor_id AND ss.student_id = c.student_id)
          OR EXISTS (SELECT 1 FROM supervisors sp JOIN students sx ON sx.id = c.student_id
                      WHERE sp.id = c.supervisor_id AND sp.supervisor_type = 'primary' AND sp.group_id IS NOT NULL AND sp.group_id = sx.group_id))`;

/**
 * Today's direct-message rules, unchanged:
 *   supervisor <-> trainee : linked in supervisor_students, or the
 *                            trainee's own Group's Master Trainer  -> A
 *   trainee <-> trainee    : same Group                            -> B
 *   MT <-> ToT             : same Group                            -> B
 * Anything else (MT<->MT, ToT<->ToT, other Groups) is refused.
 * Returns 'dm' | 'room' or throws.
 */
async function canMessage(db, me, peer) {
  if (!me || !peer || me.id === peer.id) throw new ChatError(400, "Choose someone else to message");
  if (me.kind !== peer.kind) {
    const sup = me.kind === "supervisor" ? me : peer;
    const stu = me.kind === "trainee" ? me : peer;
    if (!(await supervisorMayTalk(db, sup.id, stu.id))) throw new ChatError(403, "You can't message this person", "not_linked");
    return "dm";
  }
  if (!me.groupId || me.groupId !== peer.groupId) throw new ChatError(403, "That person is not in your Group", "other_group");
  if (me.kind === "trainee") return "room";
  const types = new Set([me.supervisorType, peer.supervisorType]);
  if (types.has("primary") && types.has("in_training")) return "room";
  throw new ChatError(403, "You can't message this person", "not_allowed");
}

/** System A: the one chats row for (supervisor, student); created on first use. */
async function findOrCreateDmChat(db, supervisorId, studentId) {
  const { rows } = await db.query("SELECT id FROM chats WHERE supervisor_id = ? AND student_id = ?", [supervisorId, studentId]);
  if (rows.length) return Number(rows[0].id);
  try {
    const r = await db.query("INSERT INTO chats (supervisor_id, student_id) VALUES (?, ?)", [supervisorId, studentId]);
    return Number(r.insertId);
  } catch (e) {
    if (e.code !== "ER_DUP_ENTRY") throw e;
    const { rows: again } = await db.query("SELECT id FROM chats WHERE supervisor_id = ? AND student_id = ?", [supervisorId, studentId]);
    return Number(again[0].id);
  }
}

const directKey = (a, b) => `${Math.min(a, b)}:${Math.max(a, b)}`;

/**
 * System B direct room for a pair; unique by direct_key (048). An older
 * duplicated pair (no key) resolves to its oldest room; nothing is merged.
 */
async function findOrCreateDirectRoom(db, aId, bId, groupId, createdBy, name) {
  const features = await chatFeatures(db);
  const key = directKey(aId, bId);
  if (features.v048) {
    const { rows } = await db.query("SELECT id FROM chat_rooms WHERE direct_key = ?", [key]);
    if (rows.length) return Number(rows[0].id);
  }
  const { rows: legacy } = await db.query(
    `SELECT cr.id FROM chat_rooms cr
       JOIN chat_room_members m1 ON m1.room_id = cr.id AND m1.user_id = ?
       JOIN chat_room_members m2 ON m2.room_id = cr.id AND m2.user_id = ?
      WHERE cr.is_direct = TRUE ORDER BY cr.id LIMIT 1`,
    [aId, bId]
  );
  if (legacy.length) return Number(legacy[0].id);
  let roomId;
  try {
    const r = features.v048
      ? await db.query("INSERT INTO chat_rooms (name, created_by, group_id, is_direct, direct_key) VALUES (?, ?, ?, TRUE, ?)", [name || "Direct message", createdBy, groupId, key])
      : await db.query("INSERT INTO chat_rooms (name, created_by, group_id, is_direct) VALUES (?, ?, ?, TRUE)", [name || "Direct message", createdBy, groupId]);
    roomId = Number(r.insertId);
  } catch (e) {
    if (!(features.v048 && e.code === "ER_DUP_ENTRY")) throw e;
    // A parallel request created it first: use that one.
    const { rows } = await db.query("SELECT id FROM chat_rooms WHERE direct_key = ?", [key]);
    return Number(rows[0].id);
  }
  await db.query("INSERT INTO chat_room_members (room_id, user_id, added_by) VALUES (?, ?, ?), (?, ?, ?)", [roomId, aId, createdBy, roomId, bId, createdBy]);
  return roomId;
}

/** Key for the conversation between me and peer (creating it on first use). */
/**
 * Which of my accounts talks to `peer`: for a Master Trainer leading several
 * Groups, the account linked to the trainee or the one of the peer's Group;
 * otherwise myself.
 */
async function actingAccountFor(db, me, peer) {
  if (!(me.kind === "supervisor" && me.supervisorType === "primary")) return me;
  const ids = await chatIdentity(db, me.id);
  if (ids.includes(peer.id)) throw new ChatError(400, "Choose someone else to message");
  if (ids.length === 1) return me;
  const accounts = [];
  for (const id of ids) {
    const p = id === me.id ? me : await loadPerson(db, id);
    if (p) accounts.push(p);
  }
  if (peer.kind === "trainee") {
    for (const a of accounts) if (await linked(db, a.id, peer.id)) return a;
  }
  return accounts.find((a) => a.groupId && a.groupId === peer.groupId) || me;
}

async function resolvePeerConversation(db, meId, peerId) {
  const caller = await loadPerson(db, meId);
  const peer = await loadPerson(db, peerId);
  if (!caller) throw new ChatError(403, "Chat is for trainees and trainers");
  if (!peer) throw new ChatError(404, "Person not found");
  const me = await actingAccountFor(db, caller, peer);
  const store = await canMessage(db, me, peer);
  if (store === "dm") {
    const sup = me.kind === "supervisor" ? me : peer;
    const stu = me.kind === "trainee" ? me : peer;
    return `dm:${await findOrCreateDmChat(db, sup.id, stu.id)}`;
  }
  return `room:${await findOrCreateDirectRoom(db, me.id, peer.id, me.groupId, me.id, peer.name)}`;
}

function parseKey(key) {
  const m = /^(dm|room):(\d{1,18})$/.exec(String(key || ""));
  if (!m) throw new ChatError(400, "Invalid conversation");
  return { source: m[1], id: Number(m[2]) };
}

/**
 * Loads a conversation the caller may access, or throws 404 (never reveals
 * whether it exists). Returns a descriptor used by every other function.
 */
async function openConversation(db, userId, key, { forUpdate = false } = {}) {
  const { source, id } = parseKey(key);
  const lock = forUpdate ? " FOR UPDATE" : "";
  const ids = await chatIdentity(db, userId);
  if (source === "dm") {
    const { rows } = await db.query(`SELECT * FROM chats WHERE id = ? AND student_id IS NOT NULL${lock}`, [id]);
    const c = rows[0];
    if (!c || (!ids.includes(Number(c.supervisor_id)) && Number(c.student_id) !== Number(userId))) throw new ChatError(404, "Conversation not found");
    // The pair must still be allowed to talk (an unassigned trainee/supervisor loses the thread, as today).
    if (!(await supervisorMayTalk(db, c.supervisor_id, c.student_id))) throw new ChatError(404, "Conversation not found");
    const iAmSupervisor = ids.includes(Number(c.supervisor_id));
    return {
      key: `dm:${id}`, source, id, isDirect: true, isGroup: false,
      // The account of mine that is in this conversation (sender, pointers).
      me: iAmSupervisor ? Number(c.supervisor_id) : Number(userId),
      peerId: Number(iAmSupervisor ? c.student_id : c.supervisor_id),
      historyFrom: 0,
      myRead: Number(iAmSupervisor ? c.supervisor_last_read_id : c.student_last_read_id) || 0,
      myReadCol: iAmSupervisor ? "supervisor_last_read_id" : "student_last_read_id",
      myDeliveredCol: iAmSupervisor ? "supervisor_last_delivered_id" : "student_last_delivered_id",
      peerRead: Number(iAmSupervisor ? c.student_last_read_id : c.supervisor_last_read_id) || 0,
      peerDelivered: Number(iAmSupervisor ? c.student_last_delivered_id : c.supervisor_last_delivered_id) || 0,
      row: c,
    };
  }
  const { rows } = await db.query(
    `SELECT r.*, m.user_id AS member_id, m.last_read_message_id, m.last_delivered_message_id, m.history_from_message_id
       FROM chat_rooms r JOIN chat_room_members m ON m.room_id = r.id AND m.user_id IN (?)
      WHERE r.id = ?
      ORDER BY (m.user_id = ?) DESC LIMIT 1${lock}`,
    [ids, id, Number(userId)]
  );
  const r = rows[0];
  if (!r) throw new ChatError(404, "Conversation not found");
  return {
    key: `room:${id}`, source, id, isDirect: !!r.is_direct, isGroup: !r.is_direct,
    earlier: !!r.is_direct && await isEarlierThread(db, id),
    me: Number(r.member_id),
    historyFrom: Number(r.history_from_message_id) || 0,
    myRead: Number(r.last_read_message_id) || 0,
    row: r,
  };
}

/**
 * A direct room between a supervisor and a trainee: made before every such
 * pair moved to System A (`chats`). It stays readable as an "earlier thread",
 * but new messages go to the pair's dm conversation only. Nothing is merged,
 * moved or deleted.
 */
async function isEarlierThread(db, roomId) {
  const { rows } = await db.query(
    `SELECT SUM(s.id IS NOT NULL) AS sups, SUM(st.id IS NOT NULL) AS stus
       FROM chat_room_members m
       LEFT JOIN supervisors s ON s.id = m.user_id
       LEFT JOIN students st ON st.id = m.user_id
      WHERE m.room_id = ?`,
    [roomId]
  );
  return Number(rows[0] && rows[0].sups) > 0 && Number(rows[0] && rows[0].stus) > 0;
}
const EARLIER_THREAD_ERROR = () => new ChatError(409, "This is an earlier thread. Continue in your direct chat.", "use_dm");

const T = (conv) => (conv.source === "dm"
  ? { msgs: "messages", conv: "chat_id" }
  : { msgs: "chat_room_messages", conv: "room_id" });

/** User ids who should receive live events for this conversation (current members / the pair). */
async function participantIds(db, conv) {
  if (conv.source === "dm") return [Number(conv.row.supervisor_id), Number(conv.row.student_id)];
  const { rows } = await db.query("SELECT user_id, history_from_message_id FROM chat_room_members WHERE room_id = ?", [conv.id]);
  return rows.map((r) => Number(r.user_id));
}
/** Members allowed to see message `messageId` (history rule). */
async function viewerIds(db, conv, messageId) {
  if (conv.source === "dm") return participantIds(db, conv);
  const { rows } = await db.query(
    "SELECT user_id FROM chat_room_members WHERE room_id = ? AND COALESCE(history_from_message_id, 0) < ?",
    [conv.id, messageId]
  );
  return rows.map((r) => Number(r.user_id));
}

function toApiMessage(row, conv, userId) {
  const unsent = !!row.deleted_at;
  const mine = Number(row.sender_id) === Number(userId);
  return {
    id: Number(row.id),
    conversation: conv.key,
    senderId: Number(row.sender_id),
    senderName: row.sender_name || null,
    senderPhoto: row.sender_photo || null,
    mine,
    content: unsent ? null : row.content || null,
    attachment: !unsent && row.attachment_filename
      ? { filename: row.attachment_filename, originalName: row.attachment_original_name, mime: row.attachment_mime, size: row.attachment_size,
          duration: row.attachment_duration != null ? Number(row.attachment_duration) : null }
      : null,
    replyTo: replyOf(row, conv),
    forwarded: !!row.forwarded,
    reactions: row.reactions || [],
    clientMsgId: row.client_msg_id || null,
    createdAt: row.created_at,
    editedAt: unsent ? null : row.edited_at || null,
    unsent,
    // Seconds left to edit / unsend (sender only), by the database clock.
    editableFor: mine && !unsent && row.age_seconds != null ? Math.max(0, 900 - Number(row.age_seconds)) : 0,
    unsendableFor: mine && !unsent && row.age_seconds != null ? Math.max(0, 86400 - Number(row.age_seconds)) : 0,
  };
}

/** The quoted message of a reply, as the viewer may see it. */
function replyOf(row, conv) {
  if (!row.reply_to_id) return null;
  const id = Number(row.reply_to_id);
  // Gone, or from before this member joined the group: only "a message".
  if (row.rp_sender == null || id <= (conv.historyFrom || 0)) return { id, missing: true };
  const unsent = !!row.rp_deleted;
  return {
    id,
    senderId: Number(row.rp_sender),
    senderName: row.rp_sender_name || null,
    text: unsent ? null : String(row.rp_content || "").slice(0, 200) || null,
    file: unsent ? null : row.rp_file || null,
    voice: !unsent && /^audio\//.test(row.rp_mime || ""),
    unsent,
  };
}

function messageSelect(conv) {
  const t = T(conv);
  const v050 = has050();
  const att = conv.source === "room" || v050
    ? "m.attachment_filename, m.attachment_original_name, m.attachment_mime, m.attachment_size,"
    : "NULL AS attachment_filename,";
  // 050: reply quote (same conversation only), forwarded mark, voice length.
  const extra = v050
    ? `m.attachment_duration, m.forwarded, m.reply_to_id, rp.sender_id AS rp_sender, rp.content AS rp_content, rp.deleted_at AS rp_deleted,
       rp.attachment_original_name AS rp_file, rp.attachment_mime AS rp_mime, COALESCE(rps.full_name, rpt.full_name) AS rp_sender_name,`
    : "";
  const joins = v050
    ? `LEFT JOIN ${t.msgs} rp ON rp.id = m.reply_to_id AND rp.${t.conv} = m.${t.conv}
       LEFT JOIN supervisors rps ON rps.id = rp.sender_id
       LEFT JOIN students rpt ON rpt.id = rp.sender_id`
    : "";
  return `SELECT m.id, m.${t.conv} AS conv_id, m.sender_id, m.content, ${att} ${extra} m.client_msg_id, m.created_at, m.edited_at, m.deleted_at, TIMESTAMPDIFF(SECOND, m.created_at, NOW()) AS age_seconds,
                 COALESCE(sup.full_name, st.full_name) AS sender_name, COALESCE(sup.photo, st.photo) AS sender_photo
            FROM ${t.msgs} m
            LEFT JOIN supervisors sup ON sup.id = m.sender_id
            LEFT JOIN students st ON st.id = m.sender_id
            ${joins}`;
}

/** { messageId -> [{ userId, emoji }] } for these messages (one query). */
async function reactionsFor(db, source, ids) {
  const map = new Map();
  if (!has050() || !ids.length) return map;
  const { rows } = await db.query(
    `SELECT r.message_id, r.user_id, r.emoji, COALESCE(sup.full_name, st.full_name) AS name, COALESCE(sup.photo, st.photo) AS photo
       FROM chat_message_reactions r
       LEFT JOIN supervisors sup ON sup.id = r.user_id
       LEFT JOIN students st ON st.id = r.user_id
      WHERE r.source = ? AND r.message_id IN (?) ORDER BY r.created_at, r.user_id`,
    [source, ids]
  );
  rows.forEach((r) => {
    const k = Number(r.message_id);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({ userId: Number(r.user_id), emoji: r.emoji, name: r.name || null, photo: r.photo || null });
  });
  return map;
}
/** Rows -> API messages, with their reactions. */
async function toApiMessages(db, rows, conv, userId) {
  const reactions = await reactionsFor(db, conv.source, rows.filter((r) => !r.deleted_at).map((r) => Number(r.id)));
  return rows.map((r) => toApiMessage({ ...r, reactions: r.deleted_at ? [] : reactions.get(Number(r.id)) || [] }, conv, userId));
}
async function oneMessage(db, conv, id, userId) {
  const { rows } = await db.query(`${messageSelect(conv)} WHERE m.id = ?`, [id]);
  return (await toApiMessages(db, rows, conv, userId))[0];
}

/** Page of messages, oldest first. before/after are message ids (exclusive). */
async function listMessages(db, conv, userId, { before, after, limit } = {}) {
  const t = T(conv);
  const n = Math.min(Math.max(Number(limit) || 50, 1), PAGE_MAX);
  const where = [`m.${t.conv} = ?`, "m.id > ?",
    "NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id = ? AND h.source = ? AND h.message_id = m.id)"];
  const params = [conv.id, conv.historyFrom, userId, conv.source];
  if (Number(before) > 0) { where.push("m.id < ?"); params.push(Number(before)); }
  if (Number(after) > 0) { where.push("m.id > ?"); params.push(Number(after)); }
  // after = catching up (oldest first); otherwise newest page, reversed.
  const order = Number(after) > 0 ? "ASC" : "DESC";
  const { rows } = await db.query(`${messageSelect(conv)} WHERE ${where.join(" AND ")} ORDER BY m.id ${order} LIMIT ?`, [...params, n + 1]);
  const more = rows.length > n;
  const page = rows.slice(0, n);
  if (order === "DESC") page.reverse();
  return { messages: await toApiMessages(db, page, conv, userId), hasMore: more };
}

/** Where other people have read/received up to (for my message ticks). */
async function receipts(db, conv) {
  if (conv.source === "dm") return { readUpTo: conv.peerRead, deliveredUpTo: Math.max(conv.peerDelivered, conv.peerRead) };
  // Group: a message is "read" only when EVERY other current member has read it.
  const { rows } = await db.query(
    `SELECT MIN(COALESCE(last_read_message_id, 0)) AS r, MIN(GREATEST(COALESCE(last_delivered_message_id, 0), COALESCE(last_read_message_id, 0))) AS d
       FROM chat_room_members WHERE room_id = ? AND user_id <> ?`,
    [conv.id, conv.me]
  );
  return { readUpTo: Number(rows[0].r) || 0, deliveredUpTo: Number(rows[0].d) || 0 };
}

function readContent(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new ChatError(400, "Message must be text");
  const s = v.replace(/\r\n/g, "\n").trim();
  if (s.length > MAX_CONTENT) throw new ChatError(400, `Messages can be at most ${MAX_CONTENT} characters`);
  return s || null;
}
function readClientId(v) {
  if (v === undefined || v === null || v === "") return null;
  if (!CLIENT_ID.test(String(v))) throw new ChatError(400, "Invalid client message id");
  return String(v);
}

/**
 * Inserts one message (or returns the one already stored for the same
 * clientMsgId). Moves the sender's own read pointer to it. Returns
 * { message, duplicate }.
 */
async function sendMessage(db, conv, userId, { content, clientMsgId, file, replyToId, duration, forwarded = false }) {
  const t = T(conv);
  const text = readContent(content);
  const cid = readClientId(clientMsgId);
  const v050 = has050();
  if (conv.earlier) throw EARLIER_THREAD_ERROR();
  if (!text && !file) throw new ChatError(400, "Write a message or attach a file");
  // 050: files and voice notes in every conversation (before: group/room chats only).
  if (file && conv.source !== "room" && !v050) throw new ChatError(400, "Attachments are not available in this conversation");
  let replyTo = null;
  if (replyToId != null && replyToId !== "" && v050) {
    // Only a message of this same conversation that this person can see.
    const { rows } = await db.query(`SELECT id FROM ${t.msgs} WHERE id = ? AND ${t.conv} = ? AND id > ?`, [Number(replyToId) || 0, conv.id, conv.historyFrom]);
    if (!rows.length) throw new ChatError(400, "That message can't be replied to");
    replyTo = Number(rows[0].id);
  }
  const secs = file && /^audio\//.test(file.mimetype || "") && Number.isFinite(Number(duration))
    ? Math.min(Math.max(Math.round(Number(duration)), 0), 3600) : null;
  if (cid) {
    const { rows } = await db.query(`${messageSelect(conv)} WHERE m.${t.conv} = ? AND m.sender_id = ? AND m.client_msg_id = ?`, [conv.id, userId, cid]);
    if (rows.length) return { message: toApiMessage(rows[0], conv, userId), duplicate: true };
  }
  // DM: take the conversation row's exclusive lock BEFORE inserting. The
  // insert's foreign-key check takes a shared lock on the same row; locking
  // after it made two people sending at once deadlock (S -> X upgrade).
  // Rooms are not touched at all (nothing reads chat_rooms.updated_at), so
  // a busy group has no hot row to fight over.
  if (conv.source === "dm") await db.query("UPDATE chats SET last_message_at = NOW() WHERE id = ?", [conv.id]);
  let insertId;
  try {
    const fileVals = [file ? file.filename : null, file ? file.originalname : null, file ? file.mimetype : null, file ? file.size : null];
    const r = v050
      ? await db.query(
        `INSERT INTO ${t.msgs} (${t.conv}, sender_id, content, client_msg_id, attachment_filename, attachment_original_name, attachment_mime, attachment_size,
                                attachment_duration, reply_to_id, forwarded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        // messages.content is NOT NULL: a file-only DM stores "" (served as no text).
        [conv.id, userId, conv.source === "dm" ? text || "" : text, cid, ...fileVals, secs, replyTo, forwarded ? 1 : 0]
      )
      : conv.source === "dm"
      ? await db.query("INSERT INTO messages (chat_id, sender_id, content, client_msg_id) VALUES (?, ?, ?, ?)", [conv.id, userId, text, cid])
      : await db.query(
        `INSERT INTO chat_room_messages (room_id, sender_id, content, client_msg_id, attachment_filename, attachment_original_name, attachment_mime, attachment_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [conv.id, userId, text, cid, file ? file.filename : null, file ? file.originalname : null, file ? file.mimetype : null, file ? file.size : null]
      );
    insertId = Number(r.insertId);
  } catch (e) {
    // Same clientMsgId committed by a parallel request (the INSERT waited for it).
    // A locking read is required: a plain SELECT would use this transaction's
    // snapshot, taken before the other request committed, and see nothing.
    if (!(cid && e.code === "ER_DUP_ENTRY")) throw e;
    const { rows } = await db.query(
      `${messageSelect(conv)} WHERE m.${t.conv} = ? AND m.sender_id = ? AND m.client_msg_id = ? LOCK IN SHARE MODE`,
      [conv.id, userId, cid]
    );
    if (!rows.length) throw new ChatError(409, "Message is still being sent; retry", "retry");
    return { message: toApiMessage(rows[0], conv, userId), duplicate: true };
  }
  const readBefore = Number(conv.myRead) || 0;
  await advancePointers(db, conv, userId, insertId, { read: true });
  // Sending reads everything before it. If that covered someone else's
  // message, it is a real read: log its time (message info) and tell the
  // route, so their ticks turn blue now -- the page's own /read call that
  // follows finds the pointer already there and announces nothing.
  let readFrom = null;
  const { rows: covered } = await db.query(
    `SELECT 1 FROM ${t.msgs} WHERE ${t.conv} = ? AND id > ? AND id < ? AND sender_id <> ? LIMIT 1`,
    [conv.id, readBefore, insertId, userId]
  );
  if (covered.length) {
    await recordRead(db, conv, userId, insertId);
    readFrom = readBefore;
  }
  return { message: await oneMessage(db, conv, insertId, userId), duplicate: false, readFrom };
}

/**
 * Moves my read (and delivered) pointer forward to `upTo` -- never back.
 * Also keeps the pre-048 fields in step (messages.is_read, last_read_at,
 * old 'message' notifications) so existing screens stay correct.
 * Returns the new read pointer.
 */
async function advancePointers(db, conv, userId, upTo, { read }) {
  const t = T(conv);
  // Never past the newest visible message.
  const { rows: top } = await db.query(`SELECT COALESCE(MAX(id), 0) AS top FROM ${t.msgs} WHERE ${t.conv} = ?`, [conv.id]);
  const target = Math.min(Number(upTo) || 0, Number(top[0].top));
  if (target <= 0) return conv.myRead;
  if (conv.source === "dm") {
    const sets = [`${conv.myDeliveredCol} = GREATEST(COALESCE(${conv.myDeliveredCol}, 0), ?)`];
    const params = [target];
    if (read) { sets.push(`${conv.myReadCol} = GREATEST(COALESCE(${conv.myReadCol}, 0), ?)`); params.push(target); }
    await db.query(`UPDATE chats SET ${sets.join(", ")} WHERE id = ?`, [...params, conv.id]);
    if (read) {
      await db.query("UPDATE messages SET is_read = TRUE WHERE chat_id = ? AND sender_id <> ? AND id <= ? AND is_read = FALSE", [conv.id, userId, target]);
    }
  } else {
    const sets = ["last_delivered_message_id = GREATEST(COALESCE(last_delivered_message_id, 0), ?)"];
    const params = [target];
    if (read) { sets.push("last_read_message_id = GREATEST(COALESCE(last_read_message_id, 0), ?)", "last_read_at = NOW()"); params.push(target); }
    await db.query(`UPDATE chat_room_members SET ${sets.join(", ")} WHERE room_id = ? AND user_id = ?`, [...params, conv.id, userId]);
  }
  if (read && conv.isDirect) {
    // Pre-048 per-message notifications from this person: read with the conversation.
    const peer = conv.source === "dm" ? conv.peerId : await directPeer(db, conv, userId);
    if (peer) {
      await db.query(
        "UPDATE notifications SET is_read = TRUE WHERE recipient_id = ? AND notification_type = 'message' AND related_entity_id = ? AND is_read = FALSE",
        [userId, peer]
      );
    }
  }
  return read ? Math.max(conv.myRead, target) : conv.myRead;
}

async function directPeer(db, conv, userId) {
  if (conv.source === "dm") return conv.peerId;
  if (!conv.isDirect) return null;
  const { rows } = await db.query("SELECT user_id FROM chat_room_members WHERE room_id = ? AND user_id <> ? LIMIT 1", [conv.id, userId]);
  return rows.length ? Number(rows[0].user_id) : null;
}

/** Unread for me in one conversation (the single counting rule). */
async function unreadIn(db, conv, userId) {
  const t = T(conv);
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM ${t.msgs} m
      WHERE m.${t.conv} = ? AND m.sender_id <> ? AND m.id > GREATEST(?, ${unreadFloorSql(t.msgs, t.conv, "?")}) AND m.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id = ? AND h.source = ? AND h.message_id = m.id)`,
    [conv.id, userId, Math.max(conv.myRead, conv.historyFrom), conv.id, userId, conv.source]
  );
  return Number(rows[0].n);
}

/**
 * Every conversation I'm in (A threads with a still-linked partner, B rooms
 * I'm a member of) with last visible message and unread count -- one query
 * per store. Sorted by latest activity.
 */
/**
 * Adds the last message's fields (last_sender, last_content, last_file,
 * last_at, last_deleted) to each row that has a last_id, with ONE query by
 * primary key. The list queries only pick the id (a scalar subquery on the
 * (conversation, id) index): joining the message table ON a correlated
 * subquery made MariaDB scan the whole message table once per conversation.
 */
async function attachLast(db, rows, table, fileCol, mimeCol = "NULL") {
  const ids = [...new Set(rows.map((r) => Number(r.last_id)).filter(Boolean))];
  if (!ids.length) return;
  const { rows: msgs } = await db.query(
    `SELECT id, sender_id, content, ${fileCol} AS file, ${mimeCol} AS mime, created_at, deleted_at FROM ${table} WHERE id IN (?)`,
    [ids]
  );
  const byId = new Map(msgs.map((m) => [Number(m.id), m]));
  for (const r of rows) {
    const m = byId.get(Number(r.last_id));
    if (!m) { r.last_id = null; continue; }
    r.last_sender = m.sender_id;
    r.last_content = m.content;
    r.last_file = m.file;
    r.last_mime = m.mime;
    r.last_at = m.created_at;
    r.last_deleted = m.deleted_at;
  }
}

async function listConversations(db, userId) {
  const mine = await chatIdentity(db, userId);
  // Direct chats are listed only once a message was sent in them (opening a
  // chat with someone and writing nothing does not add it to the list).
  // Group chats are always listed.
  const dmFloor = await unreadFloorCase(db,
    `SELECT c.id, ${unreadFloorSql("messages", "chat_id", "c.id")} AS floor FROM chats c
      WHERE (c.supervisor_id IN (?) OR c.student_id = ?) AND c.student_id IS NOT NULL`, [mine, Number(userId)], "c.id");
  const { rows: dmRows } = await db.query(
    `SELECT c.id, c.supervisor_id, c.student_id, c.created_at,
            IF(c.supervisor_id IN (?), c.supervisor_last_read_id, c.student_last_read_id) AS my_read,
            IF(c.supervisor_id IN (?), c.student_id, c.supervisor_id) AS peer_id,
            EXISTS (SELECT 1 FROM messages x WHERE x.chat_id = c.id) AS has_messages,
            (SELECT MAX(x.id) FROM messages x WHERE x.chat_id = c.id
                AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id IN (?) AND h.source = 'dm' AND h.message_id = x.id)) AS last_id,
            (SELECT COUNT(*) FROM messages u
              WHERE u.chat_id = c.id AND u.sender_id NOT IN (?) AND u.deleted_at IS NULL
                AND u.id > GREATEST(COALESCE(IF(c.supervisor_id IN (?), c.supervisor_last_read_id, c.student_last_read_id), 0), ${dmFloor})
                AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id IN (?) AND h.source = 'dm' AND h.message_id = u.id)) AS unread
       FROM chats c
      WHERE (c.supervisor_id IN (?) OR c.student_id = ?) AND c.student_id IS NOT NULL
        AND ${DM_ALLOWED_SQL}`,
    [mine, mine, mine, mine, mine, mine, mine, Number(userId)]
  );
  const dms = dmRows.filter((r) => Number(r.has_messages));
  await attachLast(db, dms, "messages", has050() ? "attachment_original_name" : "NULL", has050() ? "attachment_mime" : "NULL");
  const roomFloor = await unreadFloorCase(db,
    `SELECT DISTINCT r.id, ${unreadFloorSql("chat_room_messages", "room_id", "r.id")} AS floor
       FROM chat_rooms r JOIN chat_room_members me ON me.room_id = r.id AND me.user_id IN (?)`, [mine], "r.id");
  const { rows: roomRows } = await db.query(
    `SELECT r.id, r.name, r.is_direct, r.created_by, r.group_id, r.created_at, me.user_id AS me_id, me.history_from_message_id AS hist, me.last_read_message_id AS my_read,
            (SELECT COUNT(*) FROM chat_room_members x WHERE x.room_id = r.id) AS member_count,
            (SELECT x.user_id FROM chat_room_members x WHERE x.room_id = r.id AND x.user_id NOT IN (?) ORDER BY x.user_id LIMIT 1) AS other_id,
            (r.is_direct AND EXISTS (SELECT 1 FROM chat_room_members x JOIN supervisors s ON s.id = x.user_id WHERE x.room_id = r.id)
                         AND EXISTS (SELECT 1 FROM chat_room_members x JOIN students st ON st.id = x.user_id WHERE x.room_id = r.id)) AS earlier,
            EXISTS (SELECT 1 FROM chat_room_messages x WHERE x.room_id = r.id) AS has_messages,
            (SELECT MAX(x.id) FROM chat_room_messages x WHERE x.room_id = r.id AND x.id > COALESCE(me.history_from_message_id, 0)
                AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id = me.user_id AND h.source = 'room' AND h.message_id = x.id)) AS last_id,
            (SELECT COUNT(*) FROM chat_room_messages u
              WHERE u.room_id = r.id AND u.sender_id NOT IN (?) AND u.deleted_at IS NULL
                AND u.id > GREATEST(COALESCE(me.last_read_message_id, 0), COALESCE(me.history_from_message_id, 0), ${roomFloor})
                AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id = me.user_id AND h.source = 'room' AND h.message_id = u.id)) AS unread
       FROM chat_rooms r
       JOIN chat_room_members me ON me.room_id = r.id AND me.user_id IN (?)
      ORDER BY r.id, (me.user_id = ?) DESC`,
    [mine, mine, mine, Number(userId)]
  );
  // A room two of my accounts are in is listed once.
  const seenRooms = new Set();
  const rooms = roomRows
    .filter((r) => !r.is_direct || Number(r.has_messages))
    .filter((r) => (seenRooms.has(Number(r.id)) ? false : seenRooms.add(Number(r.id))));
  await attachLast(db, rooms, "chat_room_messages", "attachment_original_name", "attachment_mime");
  const myIds = new Set(mine);
  const ids = new Set();
  dms.forEach((r) => ids.add(Number(r.peer_id)));
  rooms.forEach((r) => r.last_sender && ids.add(Number(r.last_sender)));
  rooms.forEach((r) => r.is_direct && r.other_id && ids.add(Number(r.other_id)));
  const people = await loadPeople(db, [...ids]);
  const preview = (r) => {
    if (!r.last_id) return null;
    return {
      id: Number(r.last_id),
      senderId: Number(r.last_sender),
      senderName: (people.get(Number(r.last_sender)) || {}).name || null,
      mine: myIds.has(Number(r.last_sender)),
      text: r.last_deleted ? null : r.last_content || (r.last_file ? (/^audio\//.test(r.last_mime || "") ? "🎤 Voice message" : `📎 ${r.last_file}`) : ""),
      unsent: !!r.last_deleted,
      createdAt: r.last_at,
    };
  };
  const list = [];
  dms.forEach((r) => {
    const p = people.get(Number(r.peer_id)) || {};
    list.push({ key: `dm:${r.id}`, type: "direct", title: p.name || "Unknown", photo: p.photo || null, peerId: Number(r.peer_id), peerRole: p.role || null,
      memberCount: 2, unread: Number(r.unread), last: preview(r), activityAt: r.last_at || r.created_at });
  });
  rooms.forEach((r) => {
    const direct = !!r.is_direct;
    const p = direct ? people.get(Number(r.other_id)) || {} : {};
    list.push({ key: `room:${r.id}`, type: direct ? "direct" : "group", title: direct ? p.name || r.name : r.name, photo: direct ? p.photo || null : null,
      peerId: direct ? Number(r.other_id) || null : null, peerRole: direct ? p.role || null : null, memberCount: Number(r.member_count),
      canManage: !direct && myIds.has(Number(r.created_by)), unread: Number(r.unread), last: preview(r), activityAt: r.last_at || r.created_at,
      ...(direct && Number(r.earlier) ? { earlier: true } : {}) });
  });
  // 050: my pin / mute per conversation (any of my accounts).
  if (has050() && list.length) {
    const { rows: prefs } = await db.query(
      `SELECT conv_key, MAX(pinned_at) AS pinned_at, MAX(muted_until) AS muted_until, MAX(muted_until > NOW()) AS muted
         FROM chat_conversation_prefs WHERE user_id IN (?) GROUP BY conv_key`,
      [mine]
    );
    const byKey = new Map(prefs.map((p) => [p.conv_key, p]));
    list.forEach((c) => {
      const p = byKey.get(c.key);
      c.pinned = !!(p && p.pinned_at);
      c.pinnedAt = p && p.pinned_at ? p.pinned_at : null;
      c.muted = !!(p && Number(p.muted));
      c.mutedUntil = c.muted ? p.muted_until : null;
    });
  }
  list.sort((a, b) => String(b.activityAt || "").localeCompare(String(a.activityAt || "")));
  return list;
}

async function loadPeople(db, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const { rows: s } = await db.query("SELECT id, full_name, photo, supervisor_type FROM supervisors WHERE id IN (?)", [ids]);
  s.forEach((r) => map.set(Number(r.id), { name: r.full_name, photo: r.photo, role: r.supervisor_type === "primary" ? "Master Trainer" : "ToT" }));
  const { rows: t } = await db.query("SELECT id, full_name, photo FROM students WHERE id IN (?)", [ids]);
  t.forEach((r) => map.set(Number(r.id), { name: r.full_name, photo: r.photo, role: "Trainee" }));
  return map;
}

/** People I may start a direct conversation with (see canMessage). */
async function listContacts(db, userId) {
  const me = await loadPerson(db, userId);
  if (!me) return [];
  let rows = [];
  if (me.kind === "trainee") {
    ({ rows } = await db.query(
      `SELECT s.id, s.full_name AS name, s.photo, IF(s.supervisor_type = 'primary', 'Master Trainer', 'ToT') AS role
         FROM supervisor_students ss JOIN supervisors s ON s.id = ss.supervisor_id WHERE ss.student_id = ?
       UNION
       SELECT s.id, s.full_name, s.photo, 'Master Trainer' FROM supervisors s
         JOIN user_credentials uc ON uc.id = s.id AND uc.status = 'active'
        WHERE s.supervisor_type = 'primary' AND s.group_id = ?
       UNION
       SELECT st.id, st.full_name, st.photo, 'Trainee' FROM students st
         JOIN user_credentials uc ON uc.id = st.id AND uc.status = 'active'
        WHERE st.group_id = ? AND st.id <> ?`,
      [me.id, me.groupId || -1, me.groupId || -1, me.id]
    ));
  } else if (me.supervisorType === "primary") {
    // Every member of every Group I lead, in one list (like one phone).
    const mine = await chatIdentity(db, me.id);
    const { rows: g } = await db.query("SELECT DISTINCT group_id FROM supervisors WHERE id IN (?) AND group_id IS NOT NULL", [mine]);
    const groups = g.length ? g.map((r) => Number(r.group_id)) : [-1];
    ({ rows } = await db.query(
      `SELECT st.id, st.full_name AS name, st.photo, 'Trainee' AS role
         FROM supervisor_students ss JOIN students st ON st.id = ss.student_id WHERE ss.supervisor_id IN (?)
       UNION
       SELECT st.id, st.full_name, st.photo, 'Trainee' FROM students st
         JOIN user_credentials uc ON uc.id = st.id AND uc.status = 'active'
        WHERE st.group_id IN (?)
       UNION
       SELECT s.id, s.full_name, s.photo, 'ToT' FROM supervisors s
         JOIN user_credentials uc ON uc.id = s.id AND uc.status = 'active'
        WHERE s.group_id IN (?) AND s.supervisor_type = 'in_training'`,
      [mine, groups, groups]
    ));
  } else {
    ({ rows } = await db.query(
      `SELECT st.id, st.full_name AS name, st.photo, 'Trainee' AS role
         FROM supervisor_students ss JOIN students st ON st.id = ss.student_id WHERE ss.supervisor_id = ?
       UNION
       SELECT s.id, s.full_name, s.photo, 'Master Trainer'
         FROM supervisors s WHERE s.group_id = ? AND s.supervisor_type = 'primary' AND s.id <> ?`,
      [me.id, me.groupId || -1, me.id]
    ));
  }
  const seen = new Set();
  return rows.map((r) => ({ id: Number(r.id), name: r.name, photo: r.photo, role: r.role }))
    .filter((r) => (seen.has(r.id) ? false : seen.add(r.id)))
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
}

/**
 * Keeps the 048 pointers in step when a pre-2027 route (old chat screens)
 * marks a conversation read: my read + delivered pointer move forward to the
 * newest message. No-op before 048.
 */
async function syncLegacyRead(db, source, convId, userId) {
  if (!(await chatFeatures(db)).v048) return;
  const table = source === "dm" ? "messages" : "chat_room_messages";
  const col = source === "dm" ? "chat_id" : "room_id";
  const { rows } = await db.query(`SELECT COALESCE(MAX(id), 0) AS top FROM ${table} WHERE ${col} = ?`, [convId]);
  const top = Number(rows[0].top);
  if (!top) return;
  if (source === "dm") {
    await db.query(
      `UPDATE chats SET
         supervisor_last_read_id = IF(supervisor_id = ?, GREATEST(COALESCE(supervisor_last_read_id, 0), ?), supervisor_last_read_id),
         supervisor_last_delivered_id = IF(supervisor_id = ?, GREATEST(COALESCE(supervisor_last_delivered_id, 0), ?), supervisor_last_delivered_id),
         student_last_read_id = IF(student_id = ?, GREATEST(COALESCE(student_last_read_id, 0), ?), student_last_read_id),
         student_last_delivered_id = IF(student_id = ?, GREATEST(COALESCE(student_last_delivered_id, 0), ?), student_last_delivered_id)
       WHERE id = ?`,
      [userId, top, userId, top, userId, top, userId, top, convId]
    );
    return;
  }
  await db.query(
    `UPDATE chat_room_members SET last_read_message_id = GREATEST(COALESCE(last_read_message_id, 0), ?),
            last_delivered_message_id = GREATEST(COALESCE(last_delivered_message_id, 0), ?)
      WHERE room_id = ? AND user_id = ?`,
    [top, top, convId, userId]
  );
}

/**
 * Group membership (option b, approved): every add after the room exists
 * starts a NEW membership period -- history_from = the room's newest message
 * id at that moment -- and both add and remove are recorded as events.
 * Re-adding never revives an old row: removal deletes it.
 */
async function addRoomMember(db, roomId, userId, actorId, { atCreation = false } = {}) {
  const features = await chatFeatures(db);
  const { rows: existing } = await db.query("SELECT 1 FROM chat_room_members WHERE room_id = ? AND user_id = ?", [roomId, userId]);
  if (existing.length) return false;
  if (!features.v048) {
    await db.query("INSERT INTO chat_room_members (room_id, user_id, added_by) VALUES (?, ?, ?)", [roomId, userId, actorId]);
    return true;
  }
  let from = null;
  if (!atCreation) {
    // Lock the room row so a concurrent send/add serialises around this boundary.
    await db.query("SELECT id FROM chat_rooms WHERE id = ? FOR UPDATE", [roomId]);
    const { rows } = await db.query("SELECT COALESCE(MAX(id), 0) AS top FROM chat_room_messages WHERE room_id = ?", [roomId]);
    from = Number(rows[0].top);
  }
  await db.query(
    `INSERT INTO chat_room_members (room_id, user_id, added_by, history_from_message_id, last_read_message_id, last_delivered_message_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [roomId, userId, actorId, from, from, from]
  );
  await db.query(
    "INSERT INTO chat_room_member_events (room_id, user_id, event, actor_id, at_message_id) VALUES (?, ?, 'added', ?, ?)",
    [roomId, userId, actorId, from]
  );
  return true;
}

async function removeRoomMember(db, roomId, userId, actorId) {
  const r = await db.query("DELETE FROM chat_room_members WHERE room_id = ? AND user_id = ?", [roomId, userId]);
  if (!Number(r.affectedRows || r.rowCount || 0)) return false;
  if ((await chatFeatures(db)).v048) {
    await db.query("INSERT INTO chat_room_member_events (room_id, user_id, event, actor_id, at_message_id) SELECT ?, ?, 'removed', ?, MAX(id) FROM chat_room_messages WHERE room_id = ?", [roomId, userId, actorId, roomId]);
  }
  return true;
}

// ---- Edit (15 min) and unsend for everyone (24 h), sender only ----------
// Windows are measured by the database's own clock against created_at
// (TIMESTAMPDIFF with NOW()), so the app server's timezone never matters.
const EDIT_WINDOW_SECONDS = 15 * 60;
const UNSEND_WINDOW_SECONDS = 24 * 60 * 60;
const UNSENT_TEXT = "Message unsent";

/** The caller's own message in this conversation, locked, with its age; or throws. */
async function loadOwnMessage(db, conv, userId, messageId) {
  const t = T(conv);
  const { rows } = await db.query(
    `SELECT m.*, TIMESTAMPDIFF(SECOND, m.created_at, NOW()) AS age_seconds FROM ${t.msgs} m
      WHERE m.id = ? AND m.${t.conv} = ? AND m.id > ? FOR UPDATE`,
    [Number(messageId) || 0, conv.id, conv.historyFrom]
  );
  const m = rows[0];
  if (!m) throw new ChatError(404, "Message not found");
  if (Number(m.sender_id) !== Number(userId)) throw new ChatError(403, "You can only change your own messages", "not_sender");
  return m;
}

/**
 * Pre-2027 routes stored a 140-character preview of a message in the
 * recipient's 'message' notification. Those rows are not linked to a
 * message id, so the matching one is found by sender, recipient, exact
 * preview text and time (sent within 2 minutes of the message). Only the
 * body is changed; nothing is deleted.
 */
async function rewriteLegacyNotification(db, conv, msg, newBody) {
  if (!msg.content) return;
  const recipients = (await participantIds(db, conv)).filter((id) => id !== Number(msg.sender_id));
  if (!recipients.length) return;
  await db.query(
    `UPDATE notifications SET body = ?
      WHERE notification_type = 'message' AND related_entity_id = ? AND recipient_id IN (?)
        AND body = ? AND created_at BETWEEN DATE_SUB(?, INTERVAL 5 SECOND) AND DATE_ADD(?, INTERVAL 120 SECOND)`,
    [newBody, msg.sender_id, recipients, String(msg.content).trim().slice(0, 140), msg.created_at, msg.created_at]
  );
}

async function editMessage(db, conv, userId, messageId, content) {
  const t = T(conv);
  const m = await loadOwnMessage(db, conv, userId, messageId);
  if (m.deleted_at) throw new ChatError(409, "This message was unsent", "unsent");
  if (Number(m.age_seconds) > EDIT_WINDOW_SECONDS) throw new ChatError(403, "Messages can only be edited within 15 minutes", "edit_window");
  const text = readContent(content);
  if (!text) throw new ChatError(400, "Write the new message");
  if (text !== m.content) {
    await db.query("INSERT INTO chat_message_edits (source, message_id, editor_id, previous_content) VALUES (?, ?, ?, ?)", [conv.source, m.id, userId, m.content]);
    await db.query(`UPDATE ${t.msgs} SET content = ?, edited_at = NOW() WHERE id = ?`, [text, m.id]);
    await rewriteLegacyNotification(db, conv, m, text.slice(0, 140));
  }
  return { message: await oneMessage(db, conv, m.id, userId), changed: text !== m.content };
}

async function unsendMessage(db, conv, userId, messageId) {
  const t = T(conv);
  const m = await loadOwnMessage(db, conv, userId, messageId);
  let changed = false;
  if (!m.deleted_at) {
    if (Number(m.age_seconds) > UNSEND_WINDOW_SECONDS) throw new ChatError(403, "Messages can only be unsent within 24 hours", "unsend_window");
    // Content and file stay in the database / on disk (history is kept);
    // every read path masks them from now on.
    await db.query(`UPDATE ${t.msgs} SET deleted_at = NOW(), deleted_by = ? WHERE id = ?`, [userId, m.id]);
    await rewriteLegacyNotification(db, conv, m, UNSENT_TEXT);
    changed = true;
  }
  return { message: await oneMessage(db, conv, m.id, userId), changed };
}

/**
 * "Delete for me": hides one message for this user only. Any message the
 * user can see may be hidden (theirs or someone else's, sent or unsent).
 * Nothing is deleted; the other people still see it. Idempotent.
 */
async function hideMessage(db, conv, userId, messageId) {
  const t = T(conv);
  const { rows } = await db.query(
    `SELECT m.id FROM ${t.msgs} m WHERE m.id = ? AND m.${t.conv} = ? AND m.id > ?`,
    [Number(messageId) || 0, conv.id, conv.historyFrom]
  );
  if (!rows[0]) throw new ChatError(404, "Message not found");
  await db.query("INSERT IGNORE INTO chat_message_hidden (user_id, source, message_id) VALUES (?, ?, ?)", [userId, conv.source, rows[0].id]);
  return Number(rows[0].id);
}

// ---- 050: reactions, message info, search, pin / mute, last seen ---------

/** A message of this conversation the caller can see, or 404. */
async function visibleMessage(db, conv, userId, messageId) {
  const t = T(conv);
  const { rows } = await db.query(
    `${messageSelect(conv)} WHERE m.id = ? AND m.${t.conv} = ? AND m.id > ?
        AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id = ? AND h.source = ? AND h.message_id = m.id)`,
    [Number(messageId) || 0, conv.id, conv.historyFrom, userId, conv.source]
  );
  if (!rows[0]) throw new ChatError(404, "Message not found");
  return rows[0];
}

/**
 * Any single emoji, like WhatsApp: one grapheme made only of emoji code
 * points (skin tones, ZWJ sequences, flags and keycaps included), at most
 * 16 code points (the column size). Plain text / several emojis: refused.
 */
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\p{Emoji_Component}|‍|️|⃣)+$/u;
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
function isOneEmoji(v) {
  if (typeof v !== "string" || !v || [...v].length > 16) return false;
  if (!EMOJI_ONLY.test(v)) return false;
  // Needs a real emoji (not just "#" or a digit, which are Emoji_Component).
  if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(v)) return false;
  return [...graphemes.segment(v)].length === 1;
}

/** Sets (or with no emoji removes) my reaction. Returns the message's reactions. */
async function reactToMessage(db, conv, userId, messageId, emoji) {
  if (!has050()) throw NEEDS_050();
  const m = await visibleMessage(db, conv, userId, messageId);
  if (m.deleted_at) throw new ChatError(409, "This message was unsent", "unsent");
  if (emoji == null || emoji === "") {
    await db.query("DELETE FROM chat_message_reactions WHERE source = ? AND message_id = ? AND user_id = ?", [conv.source, m.id, userId]);
  } else {
    if (!isOneEmoji(emoji)) throw new ChatError(400, "A reaction must be one emoji");
    await db.query(
      `INSERT INTO chat_message_reactions (source, message_id, user_id, emoji) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), created_at = NOW()`,
      [conv.source, m.id, userId, String(emoji)]
    );
  }
  // senderId + preview: the author gets "X reacted 👍 to: …" even when that chat isn't open.
  const preview = m.content ? String(m.content).slice(0, 80)
    : m.attachment_mime && /^audio\//.test(m.attachment_mime) ? "🎤 Voice message"
    : m.attachment_mime && /^image\//.test(m.attachment_mime) ? "📷 Photo"
    : m.attachment_original_name ? `📎 ${m.attachment_original_name}` : "";
  return { id: Number(m.id), reactions: (await reactionsFor(db, conv.source, [Number(m.id)])).get(Number(m.id)) || [], senderId: Number(m.sender_id), preview };
}

/** "Seen" history: I read every message up to upTo, now. */
async function recordRead(db, conv, userId, upTo) {
  if (!has050() || !(upTo > 0)) return;
  await db.query("INSERT INTO chat_read_events (source, conv_id, user_id, up_to_id) VALUES (?, ?, ?, ?)", [conv.source, conv.id, userId, upTo]);
}

/**
 * Message info (my own message): who has read it and when. Read = the
 * person's read pointer is at/after it; the time comes from the first read
 * event covering it (reads before 050 have no time).
 */
async function messageInfo(db, conv, userId, messageId) {
  if (!has050()) throw NEEDS_050();
  const m = await visibleMessage(db, conv, userId, messageId);
  if (Number(m.sender_id) !== Number(userId)) throw new ChatError(403, "Message info is for your own messages", "not_sender");
  let people;
  if (conv.source === "dm") {
    const c = conv.row;
    const peerIsStudent = Number(c.supervisor_id) === Number(userId);
    people = [{ id: conv.peerId, readPtr: Number(peerIsStudent ? c.student_last_read_id : c.supervisor_last_read_id) || 0,
      delPtr: Number(peerIsStudent ? c.student_last_delivered_id : c.supervisor_last_delivered_id) || 0 }];
  } else {
    const { rows } = await db.query(
      `SELECT user_id, COALESCE(last_read_message_id, 0) AS r, COALESCE(last_delivered_message_id, 0) AS d FROM chat_room_members
        WHERE room_id = ? AND user_id <> ? AND COALESCE(history_from_message_id, 0) < ?`,
      [conv.id, userId, m.id]
    );
    people = rows.map((r) => ({ id: Number(r.user_id), readPtr: Number(r.r), delPtr: Number(r.d) }));
  }
  if (!people.length) return { id: Number(m.id), sentAt: m.created_at, people: [] };
  const { rows: ev } = await db.query(
    `SELECT user_id, MIN(read_at) AS read_at FROM chat_read_events
      WHERE source = ? AND conv_id = ? AND user_id IN (?) AND up_to_id >= ? GROUP BY user_id`,
    [conv.source, conv.id, people.map((p) => p.id), m.id]
  );
  const at = new Map(ev.map((e) => [Number(e.user_id), e.read_at]));
  const names = await loadPeople(db, people.map((p) => p.id));
  return {
    id: Number(m.id),
    sentAt: m.created_at,
    people: people.map((p) => ({
      userId: p.id,
      name: (names.get(p.id) || {}).name || "Someone",
      read: p.readPtr >= m.id,
      readAt: p.readPtr >= m.id ? at.get(p.id) || null : null,
      delivered: Math.max(p.readPtr, p.delPtr) >= m.id,
    })).sort((a, b) => Number(b.read) - Number(a.read) || String(a.name).localeCompare(String(b.name))),
  };
}

/** Messages of this conversation containing q (newest first, max 30). */
async function searchMessages(db, conv, userId, q) {
  const text = String(q || "").trim();
  if (text.length < 2) throw new ChatError(400, "Type at least 2 letters");
  if (text.length > 100) throw new ChatError(400, "Search is at most 100 characters");
  const t = T(conv);
  const like = "%" + text.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const { rows } = await db.query(
    `SELECT m.id, m.sender_id, m.content, m.created_at, COALESCE(sup.full_name, st.full_name) AS sender_name
       FROM ${t.msgs} m
       LEFT JOIN supervisors sup ON sup.id = m.sender_id
       LEFT JOIN students st ON st.id = m.sender_id
      WHERE m.${t.conv} = ? AND m.id > ? AND m.deleted_at IS NULL AND m.content LIKE ?
        AND NOT EXISTS (SELECT 1 FROM chat_message_hidden h WHERE h.user_id = ? AND h.source = ? AND h.message_id = m.id)
      ORDER BY m.id DESC LIMIT 30`,
    [conv.id, conv.historyFrom, like, userId, conv.source]
  );
  return rows.map((r) => ({ id: Number(r.id), senderId: Number(r.sender_id), senderName: r.sender_name || null, mine: Number(r.sender_id) === Number(userId), text: r.content, createdAt: r.created_at }));
}

const MAX_PINS = 5;
const MUTE_FOR = { "8h": "INTERVAL 8 HOUR", "1w": "INTERVAL 7 DAY" };
/** Pin / unpin and mute / unmute one conversation, for the signed-in person. */
async function setConversationPrefs(db, conv, userId, { pinned, mute }) {
  if (!has050()) throw NEEDS_050();
  const mine = await chatIdentity(db, userId);
  if (pinned === true) {
    const { rows } = await db.query(
      "SELECT COUNT(DISTINCT conv_key) AS n FROM chat_conversation_prefs WHERE user_id IN (?) AND pinned_at IS NOT NULL AND conv_key <> ?",
      [mine, conv.key]
    );
    if (Number(rows[0].n) >= MAX_PINS) throw new ChatError(400, `You can pin up to ${MAX_PINS} chats`, "pin_limit");
  }
  await db.query("INSERT IGNORE INTO chat_conversation_prefs (user_id, conv_key) VALUES (?, ?)", [userId, conv.key]);
  if (pinned === true || pinned === false) {
    await db.query(`UPDATE chat_conversation_prefs SET pinned_at = ${pinned ? "NOW()" : "NULL"} WHERE user_id IN (?) AND conv_key = ?`, [mine, conv.key]);
  }
  if (mute !== undefined) {
    let until;
    if (mute === "off" || mute === null || mute === false) until = "NULL";
    else if (mute === "always") until = "'2099-12-31 00:00:00'";
    else if (MUTE_FOR[mute]) until = `DATE_ADD(NOW(), ${MUTE_FOR[mute]})`;
    else throw new ChatError(400, "Choose how long to mute");
    await db.query(`UPDATE chat_conversation_prefs SET muted_until = ${until} WHERE user_id IN (?) AND conv_key = ?`, [mine, conv.key]);
  }
  const { rows } = await db.query(
    "SELECT MAX(pinned_at) AS pinned_at, MAX(muted_until) AS muted_until, MAX(muted_until > NOW()) AS muted FROM chat_conversation_prefs WHERE user_id IN (?) AND conv_key = ?",
    [mine, conv.key]
  );
  const p = rows[0] || {};
  return { conversation: conv.key, pinned: !!p.pinned_at, pinnedAt: p.pinned_at || null, muted: !!Number(p.muted), mutedUntil: Number(p.muted) ? p.muted_until : null };
}

/** Last time these people were online in chat (only for people who have been). */
async function touchLastSeen(db, userIds) {
  if (!has050() || !userIds.length) return;
  await db.query(
    `INSERT INTO chat_last_seen (user_id, seen_at) VALUES ${userIds.map(() => "(?, NOW())").join(", ")}
     ON DUPLICATE KEY UPDATE seen_at = NOW()`,
    userIds.map(Number)
  );
}
/**
 * When each person was last online: the later of the chat's own record
 * (written when they leave) and their last sign-in -- so someone who has not
 * been online since chat last seen started still shows a time, like WhatsApp.
 */
async function lastSeenOf(db, userIds) {
  const map = new Map();
  if (!has050() || !userIds.length) return map;
  const { rows } = await db.query(
    `SELECT uc.id AS user_id, cls.seen_at, uc.last_login_at
       FROM user_credentials uc
       LEFT JOIN chat_last_seen cls ON cls.user_id = uc.id
      WHERE uc.id IN (?)`,
    [userIds.map(Number)]
  );
  rows.forEach((r) => {
    const a = r.seen_at ? new Date(r.seen_at) : null;
    const b = r.last_login_at ? new Date(r.last_login_at) : null;
    const at = a && b ? (a >= b ? r.seen_at : r.last_login_at) : r.seen_at || r.last_login_at;
    if (at) map.set(Number(r.user_id), at);
  });
  return map;
}

module.exports = {
  UNREAD_WINDOW, unreadFloorSql, unreadFloorCase, REACTIONS, isOneEmoji, has050, visibleMessage, reactToMessage, recordRead, messageInfo, searchMessages, setConversationPrefs, touchLastSeen, lastSeenOf, MAX_PINS,
  editMessage, unsendMessage, hideMessage, EDIT_WINDOW_SECONDS, UNSEND_WINDOW_SECONDS, UNSENT_TEXT,
  syncLegacyRead, addRoomMember, removeRoomMember, isEarlierThread,
  ChatError, chatFeatures, resetChatFeatures, loadPerson, roleLabel, canMessage, findOrCreateDmChat, findOrCreateDirectRoom, directKey,
  chatIdentity, supervisorMayTalk, DM_ALLOWED_SQL,
  resolvePeerConversation, parseKey, openConversation, participantIds, viewerIds, listMessages, receipts, sendMessage, advancePointers,
  unreadIn, listConversations, listContacts, toApiMessage, MAX_CONTENT,
};
