// Chat 2027 -- one API for every conversation type and every role
// (Master Trainer, ToT, Trainee). See src/utils/chatCore.js for the rules
// and docs/qa/2027-chat-database-design.md for the approved design.
//
//   GET  /api/chat/contacts                       people I may message
//   POST /api/chat/open            { userId }     -> { key } (find or create)
//   GET  /api/chat/conversations                  list + unread + totalUnread
//   GET  /api/chat/unread                         { total }
//   GET  /api/chat/conversations/:key/messages    ?before=&after=&limit=
//   POST /api/chat/conversations/:key/messages    { content, clientMsgId } (+ attachment in rooms)
//   POST /api/chat/conversations/:key/read        { upTo }
//   POST /api/chat/conversations/:key/delivered   { upTo }
//   PATCH  /api/chat/conversations/:key/messages/:id  { content }  edit (sender, 15 min)
//   DELETE /api/chat/conversations/:key/messages/:id               unsend for everyone (sender, 24 h)
//   (050) POST /conversations/:key/messages/:id/react   { emoji|null }   one reaction per person
//   (050) GET  /conversations/:key/messages/:id/info                     who read my message, when
//   (050) POST /conversations/:key/messages/:id/forward { to: [keys] }   copy to up to 5 chats
//   (050) GET  /conversations/:key/search?q=                             find text in this chat
//   (050) POST /conversations/:key/prefs { pinned?, mute? }              pin / mute (8h|1w|always|off)
//   Sending also takes replyToId, and (voice notes) duration in seconds.
//
// Live events (socket.io, each user's own channel = every open tab):
//   "chat:message" { conversation, message }   to everyone allowed to see it, sender's other tabs included
//   "chat:read"    { conversation, userId, upTo, unread? }
//   "chat:update"  { conversation, message }   after an edit or unsend (unsent => content null)
// Events are emitted only after the transaction has committed, and never
// for a duplicate (retried) send.
const express = require("express");
const { requireAuth, asyncRoute } = require("../middleware/auth");
const { chatAttachmentUpload, checkChatAttachmentContent, optimizeChatAttachmentImage } = require("../utils/uploads");
const { emitToUsers } = require("../realtime/chatSocket");
const core = require("../utils/chatCore");
const { checkAndRecord } = require("../utils/rateLimit");

// Per-user limits (in memory, per server process). Generous for people,
// tight enough to stop a runaway script or a stuck retry loop.
const LIMITS = {
  send: [{ max: 20, windowMs: 10 * 1000 }, { max: 200, windowMs: 10 * 60 * 1000 }],
  change: [{ max: 30, windowMs: 60 * 1000 }],
  open: [{ max: 40, windowMs: 60 * 1000 }],
};
function limited(kind) {
  return (req, res, next) => {
    for (const [i, rule] of LIMITS[kind].entries()) {
      const r = checkAndRecord(`chat-${kind}-${i}:${req.user.id}`, rule);
      if (r.blocked) {
        res.set("Retry-After", String(r.retryAfterSeconds));
        return res.status(429).json({ error: `You're sending too fast. Try again in ${r.retryAfterSeconds}s.`, code: "rate_limited", retryAfter: r.retryAfterSeconds });
      }
    }
    next();
  };
}

/** What one viewer receives: only the sender gets 'mine' and the edit/unsend windows. */
function forViewer(message, viewerId) {
  const mine = Number(message.senderId) === Number(viewerId);
  return { ...message, mine, editableFor: mine ? message.editableFor : 0, unsendableFor: mine ? message.unsendableFor : 0 };
}

const router = express.Router();
router.use(requireAuth);

// Needs migration 048; until it is applied the old chat routes keep working.
router.use(async (req, res, next) => {
  try {
    const { pool } = require("../db");
    if (!(await core.chatFeatures(pool)).v048) return res.status(503).json({ error: "Chat update is not installed yet", code: "chat_048_missing" });
    next();
  } catch (e) {
    next(e);
  }
});

/** Run fn once the response went out successfully (i.e. after commit). */
function afterCommit(res, fn) {
  res.on("finish", () => {
    if (res.statusCode < 400) Promise.resolve().then(fn).catch((e) => console.error("[chat] live event failed:", e.message));
  });
}

/** Wraps a handler so ChatError becomes its HTTP status. */
const route = (fn) => asyncRoute(async (req, res, db) => {
  try {
    await fn(req, res, db);
  } catch (e) {
    if (e instanceof core.ChatError) return res.status(e.status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
    throw e;
  }
});

router.get("/contacts", route(async (req, res, db) => {
  res.json({ contacts: await core.listContacts(db, req.user.id) });
}));

router.post("/open", limited("open"), route(async (req, res, db) => {
  const peerId = Number((req.body || {}).userId);
  if (!peerId) return res.status(400).json({ error: "Choose someone to message" });
  res.json({ key: await core.resolvePeerConversation(db, req.user.id, peerId) });
}));

router.get("/conversations", route(async (req, res, db) => {
  const conversations = await core.listConversations(db, req.user.id);
  const { pool } = require("../db");
  res.json({
    conversations,
    totalUnread: conversations.reduce((n, c) => n + c.unread, 0),
    // What this server supports (the page hides what isn't installed yet).
    features: { v050: !!(await core.chatFeatures(pool)).v050, reactions: core.REACTIONS, maxPins: core.MAX_PINS },
  });
}));

router.get("/unread", route(async (req, res, db) => {
  const conversations = await core.listConversations(db, req.user.id);
  res.json({ total: conversations.reduce((n, c) => n + c.unread, 0) });
}));

router.get("/conversations/:key/messages", route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const page = await core.listMessages(db, conv, conv.me, req.query);
  res.json({ ...page, conversation: conv.key, receipts: await core.receipts(db, conv), myReadUpTo: conv.myRead, unread: await core.unreadIn(db, conv, conv.me) });
}));

router.post(
  "/conversations/:key/messages",
  limited("send"),
  (req, res, next) => {
    // Attachments only for rooms (System B); multer is harmless for JSON bodies.
    chatAttachmentUpload.single("attachment")(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
  },
  checkChatAttachmentContent,
  optimizeChatAttachmentImage,
  route(async (req, res, db) => {
    const conv = await core.openConversation(db, req.user.id, req.params.key);
    const body = req.body || {};
    const { message, duplicate, readFrom } = await core.sendMessage(db, conv, conv.me, {
      content: body.content, clientMsgId: body.clientMsgId, file: req.file, replyToId: body.replyToId, duration: body.duration,
    });
    // Replying read the messages before it: their senders' ticks turn blue.
    if (readFrom != null) await announceRead(req, res, db, conv, readFrom, message.id, await core.unreadIn(db, { ...conv, myRead: message.id }, conv.me));
    if (!duplicate) {
      const viewers = await core.viewerIds(db, conv, message.id);
      const io = req.app.get("io");
      afterCommit(res, () => {
        // Each recipient gets their own `mine` flag.
        viewers.forEach((id) => emitToUsers(io, [id], "chat:message", { conversation: conv.key, message: forViewer(message, id) }));
      });
    }
    res.status(duplicate ? 200 : 201).json({ message, duplicate });
  })
);

async function movePointer(req, res, db, read) {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const upTo = Number((req.body || {}).upTo);
  if (!Number.isFinite(upTo) || upTo <= 0) return res.status(400).json({ error: "upTo must be a message id" });
  const before = conv.myRead;
  const now = await core.advancePointers(db, conv, conv.me, upTo, { read });
  if (read && now > before) await core.recordRead(db, conv, conv.me, now);
  const unread = await core.unreadIn(db, { ...conv, myRead: read ? now : conv.myRead }, conv.me);
  if (read && now > before) await announceRead(req, res, db, conv, before, now, unread);
  res.json({ conversation: conv.key, readUpTo: read ? now : before, unread });
}

/** Tells whoever's ticks changed that I read up to `now` (was `before`). */
async function announceRead(req, res, db, conv, before, now, unread) {
  // DM: both people. Group: only my own tabs and the authors of the
  // messages I just read (their ticks change) -- broadcasting every read
  // to every member grew with the square of the group size.
  let ids;
  if (conv.isGroup) {
    const { rows } = await db.query(
      "SELECT DISTINCT sender_id FROM chat_room_messages WHERE room_id = ? AND id > ? AND id <= ? AND sender_id <> ?",
      [conv.id, before, now, conv.me]
    );
    ids = [conv.me, ...rows.map((r) => Number(r.sender_id))];
  } else {
    ids = await core.participantIds(db, conv);
  }
  const io = req.app.get("io");
  afterCommit(res, async () => {
    // Others need it for ticks; my other tabs need it to clear the badge.
    for (const id of ids) {
      // self: the reader's own tabs (a Master Trainer may be signed in with another of their Group accounts).
      emitToUsers(io, [id], "chat:read", { conversation: conv.key, userId: conv.me, self: id === conv.me, upTo: now, unread: id === conv.me ? unread : undefined });
    }
  });
}

async function changeMessage(req, res, db, action) {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const { message, changed } = action === "edit"
    ? await core.editMessage(db, conv, conv.me, req.params.id, (req.body || {}).content)
    : await core.unsendMessage(db, conv, conv.me, req.params.id);
  if (changed) {
    const viewers = await core.viewerIds(db, conv, message.id);
    const io = req.app.get("io");
    afterCommit(res, () => {
      viewers.forEach((id) => emitToUsers(io, [id], "chat:update", { conversation: conv.key, message: forViewer(message, id) }));
    });
  }
  res.json({ message, changed });
}
router.patch("/conversations/:key/messages/:id", limited("change"), route((req, res, db) => changeMessage(req, res, db, "edit")));
router.delete("/conversations/:key/messages/:id", limited("change"), route((req, res, db) => changeMessage(req, res, db, "unsend")));

// "Delete for me": hidden only for the caller; their other tabs drop it too.
router.post("/conversations/:key/messages/:id/hide", limited("change"), route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const id = await core.hideMessage(db, conv, conv.me, req.params.id);
  const unread = await core.unreadIn(db, conv, conv.me);
  const io = req.app.get("io");
  afterCommit(res, () => emitToUsers(io, [conv.me], "chat:hidden", { conversation: conv.key, id, unread }));
  res.json({ conversation: conv.key, id, hidden: true, unread });
}));

// ---- 050 ------------------------------------------------------------------
router.post("/conversations/:key/messages/:id/react", limited("change"), route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const r = await core.reactToMessage(db, conv, conv.me, req.params.id, (req.body || {}).emoji);
  const viewers = await core.viewerIds(db, conv, r.id);
  const io = req.app.get("io");
  const emoji = (req.body || {}).emoji || null;
  afterCommit(res, () => emitToUsers(io, viewers, "chat:reaction", {
    conversation: conv.key, id: r.id, reactions: r.reactions, by: conv.me, emoji, senderId: r.senderId, preview: r.preview,
  }));
  res.json({ conversation: conv.key, id: r.id, reactions: r.reactions });
}));

router.get("/conversations/:key/messages/:id/info", route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  res.json({ conversation: conv.key, ...(await core.messageInfo(db, conv, conv.me, req.params.id)) });
}));

router.get("/conversations/:key/search", route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  res.json({ conversation: conv.key, results: await core.searchMessages(db, conv, conv.me, req.query.q) });
}));

router.post("/conversations/:key/prefs", limited("change"), route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const body = req.body || {};
  const prefs = await core.setConversationPrefs(db, conv, req.user.id, { pinned: body.pinned, mute: body.mute });
  const io = req.app.get("io");
  // My other tabs / devices.
  afterCommit(res, () => emitToUsers(io, [...new Set([req.user.id, conv.me])], "chat:prefs", prefs));
  res.json(prefs);
}));

router.post("/conversations/:key/messages/:id/forward", limited("send"), route(async (req, res, db) => {
  if (!core.has050()) return res.status(503).json({ error: "This chat feature is being installed. Please try again later.", code: "chat_050_missing" });
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const to = [...new Set((Array.isArray((req.body || {}).to) ? req.body.to : []).map(String))];
  if (!to.length) return res.status(400).json({ error: "Choose where to forward it" });
  if (to.length > 5) return res.status(400).json({ error: "You can forward to up to 5 chats at once" });
  const src = await core.visibleMessage(db, conv, conv.me, req.params.id);
  if (src.deleted_at) return res.status(409).json({ error: "This message was unsent", code: "unsent" });
  const file = src.attachment_filename
    ? { filename: src.attachment_filename, originalname: src.attachment_original_name, mimetype: src.attachment_mime, size: src.attachment_size }
    : null;
  const sent = [];
  for (const key of to) {
    const target = await core.openConversation(db, req.user.id, key); // 404 if not mine
    const { message } = await core.sendMessage(db, target, target.me, {
      content: src.content || null, file, duration: src.attachment_duration, forwarded: true,
    });
    sent.push({ target, message, viewers: await core.viewerIds(db, target, message.id) });
  }
  const io = req.app.get("io");
  afterCommit(res, () => {
    sent.forEach(({ target, message, viewers }) =>
      viewers.forEach((id) => emitToUsers(io, [id], "chat:message", { conversation: target.key, message: forViewer(message, id) })));
  });
  res.status(201).json({ forwarded: sent.map(({ target, message }) => ({ conversation: target.key, message })) });
}));

router.post("/conversations/:key/read", route((req, res, db) => movePointer(req, res, db, true)));
router.post("/conversations/:key/delivered", route((req, res, db) => movePointer(req, res, db, false)));

module.exports = router;
