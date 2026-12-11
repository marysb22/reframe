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
//
// Live events (socket.io, each user's own channel = every open tab):
//   "chat:message" { conversation, message }   to everyone allowed to see it, sender's other tabs included
//   "chat:read"    { conversation, userId, upTo, readUpTo, deliveredUpTo }
// Events are emitted only after the transaction has committed, and never
// for a duplicate (retried) send.
const express = require("express");
const { requireAuth, asyncRoute } = require("../middleware/auth");
const { chatAttachmentUpload, checkChatAttachmentContent, optimizeChatAttachmentImage } = require("../utils/uploads");
const { emitToUsers } = require("../realtime/chatSocket");
const core = require("../utils/chatCore");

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

router.post("/open", route(async (req, res, db) => {
  const peerId = Number((req.body || {}).userId);
  if (!peerId) return res.status(400).json({ error: "Choose someone to message" });
  res.json({ key: await core.resolvePeerConversation(db, req.user.id, peerId) });
}));

router.get("/conversations", route(async (req, res, db) => {
  const conversations = await core.listConversations(db, req.user.id);
  res.json({ conversations, totalUnread: conversations.reduce((n, c) => n + c.unread, 0) });
}));

router.get("/unread", route(async (req, res, db) => {
  const conversations = await core.listConversations(db, req.user.id);
  res.json({ total: conversations.reduce((n, c) => n + c.unread, 0) });
}));

router.get("/conversations/:key/messages", route(async (req, res, db) => {
  const conv = await core.openConversation(db, req.user.id, req.params.key);
  const page = await core.listMessages(db, conv, req.user.id, req.query);
  res.json({ ...page, conversation: conv.key, receipts: await core.receipts(db, conv), myReadUpTo: conv.myRead, unread: await core.unreadIn(db, conv, req.user.id) });
}));

router.post(
  "/conversations/:key/messages",
  (req, res, next) => {
    // Attachments only for rooms (System B); multer is harmless for JSON bodies.
    chatAttachmentUpload.single("attachment")(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
  },
  checkChatAttachmentContent,
  optimizeChatAttachmentImage,
  route(async (req, res, db) => {
    const conv = await core.openConversation(db, req.user.id, req.params.key);
    const body = req.body || {};
    const { message, duplicate } = await core.sendMessage(db, conv, req.user.id, { content: body.content, clientMsgId: body.clientMsgId, file: req.file });
    if (!duplicate) {
      const viewers = await core.viewerIds(db, conv, message.id);
      const io = req.app.get("io");
      afterCommit(res, () => {
        // Each recipient gets their own `mine` flag.
        viewers.forEach((id) => emitToUsers(io, [id], "chat:message", { conversation: conv.key, message: { ...message, mine: id === Number(req.user.id) } }));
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
  const now = await core.advancePointers(db, conv, req.user.id, upTo, { read });
  const fresh = await core.openConversation(db, req.user.id, conv.key);
  const unread = await core.unreadIn(db, fresh, req.user.id);
  if (read && now > before) {
    const ids = await core.participantIds(db, conv);
    const io = req.app.get("io");
    afterCommit(res, async () => {
      // Others need it for ticks; my other tabs need it to clear the badge.
      for (const id of ids) {
        const viewConv = id === Number(req.user.id) ? fresh : null;
        emitToUsers(io, [id], "chat:read", { conversation: conv.key, userId: Number(req.user.id), upTo: now, unread: viewConv ? unread : undefined });
      }
    });
  }
  res.json({ conversation: conv.key, readUpTo: read ? now : before, unread });
}

router.post("/conversations/:key/read", route((req, res, db) => movePointer(req, res, db, true)));
router.post("/conversations/:key/delivered", route((req, res, db) => movePointer(req, res, db, false)));

module.exports = router;
