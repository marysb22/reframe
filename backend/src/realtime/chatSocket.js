// Real-time layer for Chat -- Group Chats, Master Trainer<->ToT Direct
// Chat, peer-trainee Direct Chat (all three backed by chat_rooms), and
// ToT<->Trainee Direct Messages (backed by the older chats/messages
// tables). Message persistence still goes through the normal REST routes
// (chatRooms.js / supervisor.js / profile.js / Mastertrainer.js); this
// module only broadcasts "a message was created" to whoever should see it
// live, and evicts a removed Group Chat member's live connection so they
// stop receiving that room's messages the instant they're removed (REST
// access is already denied by the route's own membership check -- this
// closes the same gap for the still-open socket).
//
// Delivery is identity-based: every socket joins a room named after its
// own user id the moment it authenticates (userChannel below), and a
// broadcast targets the intended recipient(s)' own channel directly. This
// used to be room/chat-id-based instead (a socket auto-joined
// room:{roomId}/dm:{chatId} channels for whatever rooms/chats already
// existed AT CONNECTION TIME) -- which meant the very first message ever
// sent in a brand-new conversation was never delivered live: the
// recipient's socket had connected before that room/chat row existed, so
// it was never in the channel the broadcast targeted, and nothing on the
// client ever asked to join it afterward (a "joinDirectChat" handler
// existed for exactly this gap, but no frontend code ever called it).
// Identity-based delivery has no such timing dependency -- a user's own
// channel exists the instant they connect, regardless of which
// conversations do or don't exist yet.
//
// Whether the production host actually proxies WebSocket upgrade requests
// is unverified -- the frontend must fall back to polling if a socket
// never connects, so this feature works either way.

const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool } = require("../db");
const bus = require("./bus");

function userChannel(userId) {
  return `user:${userId}`;
}

/** Every live event to a user goes through here: delivered to their sockets
 *  on this server copy, and shared through the bus with the other copies
 *  (Hostinger can run several; see bus.js). */
function sendTo(io, userIds, event, payload) {
  const ids = [...new Set(userIds.map(Number).filter(Boolean))];
  if (!ids.length) return;
  ids.forEach((id) => io.to(userChannel(id)).emit(event, payload));
  bus.publish(ids, event, payload);
}

// Superseded by userChannel for delivery (see the module comment above),
// but evictMember still uses this to drop a removed Group Chat member's
// stale room membership -- kept only for that, and for the "joinRoom"
// handler below which a client still calls when opening a Group Chat room.
function roomChannel(roomId) {
  return `room:${roomId}`;
}

// ---- Chat 2027: online status + typing ----------------------------------
// Online = at least one open socket. No "last seen" is stored or sent
// (approved decision). Kept in memory for this one server process.
const onlineSockets = new Map(); // userId -> number of open sockets
// Production diagnostics: a live-chat step slower than this is logged
// (duration + step name only, no content).
const SLOW_SOCKET_MS = 1000;
const TYPING_CACHE_MS = 30 * 1000;
const PEERS_CACHE_MS = 30 * 1000;
const slowLog = (step, t0) => { const ms = Date.now() - t0; if (ms >= SLOW_SOCKET_MS) console.warn(`[slow-socket] ${ms}ms ${step}`); };
const isOnline = (id) => (onlineSockets.get(Number(id)) || 0) > 0;

/** Everyone who shares a conversation with userId (DM partner still allowed, room co-members). */
async function conversationPeers(userId) {
  const { DM_ALLOWED_SQL } = require("../utils/chatCore");
  const { rows } = await pool.query(
    `SELECT IF(c.supervisor_id = ?, c.student_id, c.supervisor_id) AS id FROM chats c
      WHERE (c.supervisor_id = ? OR c.student_id = ?) AND c.student_id IS NOT NULL AND ${DM_ALLOWED_SQL}
     UNION
     SELECT o.user_id FROM chat_room_members me JOIN chat_room_members o ON o.room_id = me.room_id AND o.user_id <> me.user_id
      WHERE me.user_id = ?`,
    [userId, userId, userId, userId]
  );
  return rows.map((r) => Number(r.id)).filter(Boolean);
}
/** Peers of every account the person acts as. */
async function peersOfAll(ids) {
  const out = new Set();
  for (const id of ids) (await conversationPeers(id)).forEach((p) => out.add(p));
  ids.forEach((id) => out.delete(Number(id)));
  return [...out];
}

async function announcePresence(io, userId, online) {
  try {
    const peers = await conversationPeers(userId);
    // 050: going offline also records "last seen" and tells it to the peers.
    let lastSeen;
    if (!online) {
      const core = require("../utils/chatCore");
      await core.touchLastSeen(pool, [Number(userId)]).catch(() => {});
      lastSeen = (await core.lastSeenOf(pool, [Number(userId)]).catch(() => new Map())).get(Number(userId));
    }
    sendTo(io, peers, "chat:presence", { userId: Number(userId), online, ...(lastSeen ? { lastSeen } : {}) });
  } catch (err) {
    console.error("[chatSocket] presence failed:", err.message);
  }
}

// Typing: max 1 relayed event per conversation per user every 0.8 s
// (the client re-sends it every second while typing), and a hard cap of
// 90 typing events per user per minute.
const typingSeen = new Map(); // `${userId}|${key}` -> last relay ms
function typingAllowed(socket, key) {
  const now = Date.now();
  socket.typingTimes = (socket.typingTimes || []).filter((t) => now - t < 60000);
  if (socket.typingTimes.length >= 90) return false;
  const k = `${socket.userId}|${key}`;
  if (now - (typingSeen.get(k) || 0) < 800) return false;
  typingSeen.set(k, now);
  socket.typingTimes.push(now);
  return true;
}

/** "Stopped typing" is not throttled per 0.8 s, but has its own 90/min cap.
 *  It also clears the throttle, so typing again right after shows at once. */
function stopAllowed(socket, key) {
  const now = Date.now();
  socket.stopTimes = (socket.stopTimes || []).filter((t) => now - t < 60000);
  if (socket.stopTimes.length >= 90) return false;
  typingSeen.delete(`${socket.userId}|${key}`);
  socket.stopTimes.push(now);
  return true;
}

/**
 * @param {object} [opts]
 * @param {string[]} [opts.origins] browser origins allowed to open a socket
 *   (same allowlist as the HTTP API's CORS). Requests with no Origin header
 *   (non-browser clients, tests) are allowed, as for HTTP.
 */
function attach(server, opts = {}) {
  const origins = opts.origins || null;
  const io = new Server(server, {
    cors: {
      origin: origins ? (origin, cb) => cb(null, !origin || origins.includes(origin)) : true,
      credentials: true,
    },
    maxHttpBufferSize: 64 * 1024, // client events are tiny (typing, presence)
    // CORS headers alone never stop a WebSocket from another site (browsers
    // don't apply CORS to WebSockets), so the handshake itself is refused
    // for a browser Origin outside the allowlist.
    allowRequest: (req, cb) => {
      const origin = req.headers.origin;
      cb(null, !origins || !origin || origins.includes(origin));
    },
  });

  bus
    .start(io, { channel: userChannel, onlineIds: () => [...onlineSockets.keys()] })
    .catch((err) => console.error("[bus] start failed:", err.message));
  // Which chat migrations are installed (last seen needs 050), known before the first API call.
  require("../utils/chatCore").chatFeatures(pool).catch(() => {});

  io.use(async (socket, next) => {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error("Not authenticated"));
    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret);
    } catch (err) {
      return next(new Error("Invalid or expired session"));
    }
    try {
      // Same account check as requireAuth: a suspended/deleted account gets no live channel.
      const { rows } = await pool.query("SELECT status FROM user_credentials WHERE id = ?", [payload.id]);
      if (!rows.length || rows[0].status !== "active") return next(new Error("Account not active"));
    } catch (err) {
      return next(new Error("Server error"));
    }
    socket.userId = payload.id;
    next();
  });

  io.on("connection", async (socket) => {
    socket.join(userChannel(socket.userId));

    const uid = Number(socket.userId);
    // A Master Trainer leading several Groups is one person in chat: this
    // socket also receives (and is online as) every Group account of theirs.
    // Handlers below wait for it, so nothing sent right after connecting is lost.
    socket.identity = [uid];
    socket.typingTargets = new Map();
    const tConnect = Date.now();
    const identityReady = (async () => {
      try {
        const { chatIdentity } = require("../utils/chatCore");
        return await chatIdentity(pool, uid);
      } catch (err) {
        console.error("[chatSocket] identity failed:", err.message);
        return [uid];
      }
    })().then((ids) => {
      slowLog("connect (identity)", tConnect);
      socket.identity = ids;
      ids.forEach((id) => socket.join(userChannel(id)));
      ids.forEach((id) => {
        const count = (onlineSockets.get(id) || 0) + 1;
        onlineSockets.set(id, count);
        if (count === 1) {
          bus.markOnline(id);
          announcePresence(io, id, true);
        }
      });
      return ids;
    });
    socket.on("disconnect", async () => {
      const identity = await identityReady;
      identity.forEach((id) => {
        const left = (onlineSockets.get(id) || 1) - 1;
        if (left > 0) onlineSockets.set(id, left);
        else {
          onlineSockets.delete(id);
          // Still connected to another server copy (another device/place):
          // stays online for everyone.
          bus.markOffline(id)
            .then(() => bus.onlineElsewhere([id]))
            .then((elsewhere) => { if (!elsewhere.has(id) && !isOnline(id)) announcePresence(io, id, false); });
        }
      });
    });

    // Who of these people is online -- answered only for people I share a
    // conversation with (others are simply left out).
    socket.on("chat:presence", async (ids, ack) => {
      if (typeof ack !== "function") return;
      const t0 = Date.now();
      try {
        // The people I share a conversation with: re-read at most every
        // PEERS_CACHE_MS (a new chat is picked up by then, or on reconnect).
        const asked = (Array.isArray(ids) ? ids : []).slice(0, 500).map(Number);
        const stale = !socket.peers || socket.peers.until < Date.now() ||
          // someone not in the list yet (a chat just opened): re-read now
          asked.some((id) => !socket.peers.set.has(id));
        if (stale) {
          socket.peers = { set: new Set(await peersOfAll(await identityReady)), at: Date.now(), until: Date.now() + PEERS_CACHE_MS };
        }
        const peers = socket.peers.set;
        const list = asked.filter((id) => peers.has(id));
        const here = list.filter(isOnline);
        const elsewhere = await bus.onlineElsewhere(list.filter((id) => !isOnline(id)));
        const online = [...here, ...elsewhere];
        // 050: when the others were last online (people never seen: left out).
        const offline = list.filter((id) => !online.includes(id));
        const seen = await require("../utils/chatCore").lastSeenOf(pool, offline).catch(() => new Map());
        ack({ online, lastSeen: Object.fromEntries(seen) });
        slowLog("presence ask", t0);
      } catch (err) {
        ack({ online: [] });
      }
    });

    // { conversation: "dm:1" | "room:2", typing: true|false }
    // Handled one after another per socket, so a "stopped" can never be
    // relayed before the "typing" sent just before it (which left the other
    // person seeing "typing..." after the typer had stopped).
    let typingChain = Promise.resolve();
    socket.on("chat:typing", (payload) => {
      typingChain = typingChain.then(() => relayTyping(payload));
    });
    const relayTyping = async (payload) => {
      try {
        const key = payload && String(payload.conversation || "");
        const typing = !!(payload && payload.typing);
        // "voice" = recording a voice note (WhatsApp's "recording audio…").
        const kind = payload && payload.kind === "voice" ? "voice" : undefined;
        if (typing ? !typingAllowed(socket, key) : !stopAllowed(socket, key)) return;
        const { openConversation, viewerIds } = require("../utils/chatCore");
        const t0 = Date.now();
        // Who gets this conversation's typing: checked in the database once,
        // then reused for TYPING_CACHE_MS, so typing goes out at once instead
        // of waiting for 3+ queries per event.
        let target = socket.typingTargets.get(key);
        if (!target || target.until < Date.now()) {
          const conv = await openConversation(pool, uid, key); // throws if no access
          const ids = await viewerIds(pool, conv, Number.MAX_SAFE_INTEGER);
          const identity = await identityReady;
          target = { key: conv.key, me: conv.me, ids: ids.filter((id) => !identity.includes(id)), until: Date.now() + TYPING_CACHE_MS };
          socket.typingTargets.set(key, target);
          if (socket.typingTargets.size > 50) socket.typingTargets.delete(socket.typingTargets.keys().next().value);
        }
        sendTo(io, target.ids, "chat:typing", { conversation: target.key, userId: target.me, typing, ...(kind ? { kind } : {}) });
        slowLog("typing relay", t0);
      } catch (err) {
        // No access / bad key: silently ignored (never reveals whether a conversation exists).
      }
    };

    try {
      const { rows } = await pool.query("SELECT room_id FROM chat_room_members WHERE user_id IN (?)", [await identityReady]);
      rows.forEach((r) => socket.join(roomChannel(r.room_id)));
    } catch (err) {
      console.error("[chatSocket] Failed to auto-join rooms for user", socket.userId, err.message);
    }

    // Lets an already-connected client join a room it was just added to
    // (or that it just created) without reconnecting the whole socket.
    // Idempotent and re-verifies membership server-side -- a client can't
    // join a room it isn't actually in by guessing an id. No longer
    // load-bearing for delivery (broadcastMessage looks up live membership
    // itself), but evictMember still targets roomChannel, so a member who
    // re-joins a room they were removed from and re-added to needs this to
    // receive Group Chat's other still-room-scoped behavior correctly.
    socket.on("joinRoom", async (roomId) => {
      try {
        const { rows } = await pool.query(
          "SELECT 1 FROM chat_room_members WHERE room_id = ? AND user_id IN (?)",
          [roomId, await identityReady]
        );
        if (rows.length) socket.join(roomChannel(roomId));
      } catch (err) {
        // Ignore -- worst case this client just relies on its polling fallback.
      }
    });
  });

  return io;
}

/** Called by chatRooms.js/supervisor.js/Mastertrainer.js right after
 *  persisting a new chat_room_messages row (Group Chat OR a 1:1
 *  is_direct room -- Master Trainer<->ToT, peer-trainee). Looks up the
 *  room's CURRENT members at broadcast time (not a cached room->sockets
 *  mapping), so it's correct regardless of when each member's socket
 *  connected relative to the room's own creation, and a removed member
 *  simply won't be in this list any more. The sender's own UI already
 *  appends the message locally from the POST response, so their own
 *  channel is explicitly excluded. */
async function broadcastMessage(io, roomId, message) {
  // Chat 2027 (048): a member added after this message was sent never
  // receives it (history_from_message_id = their membership's start).
  const { chatFeatures } = require("../utils/chatCore");
  const v048 = (await chatFeatures(pool)).v048;
  const { rows } = v048
    ? await pool.query("SELECT user_id FROM chat_room_members WHERE room_id = ? AND COALESCE(history_from_message_id, 0) < ?", [roomId, Number(message.id) || 0])
    : await pool.query("SELECT user_id FROM chat_room_members WHERE room_id = ?", [roomId]);
  sendTo(io, rows.map((r) => r.user_id).filter((id) => Number(id) !== Number(message.senderId)), "newMessage", { roomId, message });
}

/** Called by profile.js/supervisor.js right after persisting a direct
 *  message (the older chats/messages tables -- always exactly one
 *  recipient, known directly by the caller, so no membership lookup is
 *  needed at all). */
async function broadcastDirectMessage(io, recipientId, message) {
  sendTo(io, [recipientId], "newDirectMessage", { message });
}

/** Called by chatRooms.js right after removing a Group Chat member, so
 *  their live connection (if any) immediately stops receiving this room's
 *  OTHER room-scoped socket behavior (e.g. a future "joinRoom" re-check).
 *  broadcastMessage itself already re-queries live membership on every
 *  send, so a removed member stops receiving new messages the instant
 *  this function's caller's own DELETE commits, with or without this. */
async function evictMember(io, roomId, userId) {
  const channel = roomChannel(roomId);
  const sockets = await io.in(channel).fetchSockets();
  sockets.forEach((s) => {
    if (s.userId === userId || (s.identity || []).includes(Number(userId))) s.leave(channel);
  });
}

/** Chat 2027: one event to each listed user's own channel (every open tab).
 *  Callers pass ids already filtered by membership + history rule. */
function emitToUsers(io, userIds, event, payload) {
  if (!io) return;
  sendTo(io, userIds, event, payload);
}

module.exports = { attach, broadcastMessage, broadcastDirectMessage, evictMember, emitToUsers, isOnline };
