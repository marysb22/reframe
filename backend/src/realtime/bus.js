// Live chat across several copies of the server (migration 049).
//
// Hostinger runs this app under LiteSpeed's lsnode, which can start more
// than one copy of it at a time (and stops a copy after 5 minutes without
// an HTTP request). Each copy only knows the sockets connected to IT, so a
// message, "typing..." or "online" for someone connected to another copy
// never reached them: it worked between two devices in one place (same
// copy) but not between people in different places.
//
// This bus shares those live events through the database:
//   - every event sent to a user's channel is also written to
//     realtime_events; every copy reads the others' rows a few times a
//     second and delivers them to its own sockets;
//   - who is online is kept in realtime_presence (one row per user and
//     copy, refreshed every 20 s; a copy that died stops counting after 60 s).
// Rows are deleted after 2 minutes. Without the two tables (049 not
// applied) the bus does nothing and every copy works on its own, as before.
const crypto = require("crypto");
const { pool } = require("../db");

const ORIGIN = crypto.randomBytes(6).toString("hex"); // this copy
const POLL_MS = 350;
const HEARTBEAT_MS = 20 * 1000;
const STALE_SECONDS = 60;
const KEEP_EVENTS_SECONDS = 120;

let enabled = false;
let io = null;
let channelOf = null;
let lastId = 0;
const seen = new Set(); // recent ids (rows can commit slightly out of id order)
let polling = false;
let getLocalOnline = () => []; // set in start(): ids with a socket on this copy

async function detect() {
  try {
    await pool.query("SELECT 1 FROM realtime_events LIMIT 0");
    await pool.query("SELECT 1 FROM realtime_presence LIMIT 0");
    return true;
  } catch {
    return false;
  }
}

/** Starts the bus for this copy. `channel(userId)` is the socket.io room of a user. */
async function start(ioServer, { channel, onlineIds }) {
  io = ioServer;
  channelOf = channel;
  getLocalOnline = onlineIds;
  enabled = await detect();
  if (!enabled) {
    console.log("[bus] realtime tables missing (migration 049): live chat works within one server copy only");
    return;
  }
  const { rows } = await pool.query("SELECT COALESCE(MAX(id), 0) AS top FROM realtime_events");
  lastId = Number(rows[0].top);
  setInterval(poll, POLL_MS).unref();
  setInterval(heartbeat, HEARTBEAT_MS).unref();
  setInterval(cleanup, 60 * 1000).unref();
  const bye = () => { pool.query("DELETE FROM realtime_presence WHERE origin = ?", [ORIGIN]).catch(() => {}); };
  process.once("SIGTERM", bye);
  process.once("SIGINT", bye);
  console.log(`[bus] live chat shared between server copies (this copy: ${ORIGIN})`);
}

/** Sends `event` to these users' sockets on the OTHER copies (this copy emits locally itself). */
function publish(userIds, event, payload) {
  if (!enabled || !userIds.length) return;
  pool
    .query("INSERT INTO realtime_events (origin, user_ids, event, payload) VALUES (?, ?, ?, ?)", [
      ORIGIN,
      JSON.stringify([...new Set(userIds.map(Number))]),
      event,
      JSON.stringify(payload === undefined ? null : payload),
    ])
    .catch((e) => console.error("[bus] publish failed:", e.message));
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { rows } = await pool.query(
      "SELECT id, user_ids, event, payload FROM realtime_events WHERE id > ? AND origin <> ? ORDER BY id LIMIT 500",
      [Math.max(0, lastId - 50), ORIGIN]
    );
    for (const r of rows) {
      const id = Number(r.id);
      if (seen.has(id)) continue;
      seen.add(id);
      if (id > lastId) lastId = id;
      let ids, payload;
      try {
        ids = JSON.parse(r.user_ids);
        payload = JSON.parse(r.payload);
      } catch {
        continue;
      }
      ids.forEach((u) => io.to(channelOf(u)).emit(r.event, payload));
    }
    if (seen.size > 2000) [...seen].slice(0, seen.size - 1000).forEach((id) => seen.delete(id));
  } catch (e) {
    console.error("[bus] poll failed:", e.message);
  } finally {
    polling = false;
  }
}

/** This copy now has a socket for userId (first one) / no more sockets for them. */
function markOnline(userId) {
  if (!enabled) return Promise.resolve();
  return pool
    .query("INSERT INTO realtime_presence (user_id, origin) VALUES (?, ?) ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP", [Number(userId), ORIGIN])
    .catch((e) => console.error("[bus] presence failed:", e.message));
}
function markOffline(userId) {
  if (!enabled) return Promise.resolve();
  return pool
    .query("DELETE FROM realtime_presence WHERE user_id = ? AND origin = ?", [Number(userId), ORIGIN])
    .catch((e) => console.error("[bus] presence failed:", e.message));
}

/** Which of these users have a live socket on ANOTHER copy. */
async function onlineElsewhere(userIds) {
  if (!enabled || !userIds.length) return new Set();
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT user_id FROM realtime_presence
        WHERE user_id IN (?) AND origin <> ? AND updated_at > NOW() - INTERVAL ${STALE_SECONDS} SECOND`,
      [userIds.map(Number), ORIGIN]
    );
    return new Set(rows.map((r) => Number(r.user_id)));
  } catch (e) {
    console.error("[bus] presence read failed:", e.message);
    return new Set();
  }
}

async function heartbeat() {
  const ids = getLocalOnline();
  try {
    if (ids.length) {
      await pool.query(
        `INSERT INTO realtime_presence (user_id, origin) VALUES ${ids.map(() => "(?, ?)").join(", ")}
         ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP`,
        ids.flatMap((id) => [Number(id), ORIGIN])
      );
    }
  } catch (e) {
    console.error("[bus] heartbeat failed:", e.message);
  }
}

async function cleanup() {
  try {
    await pool.query(`DELETE FROM realtime_events WHERE created_at < NOW() - INTERVAL ${KEEP_EVENTS_SECONDS} SECOND`);
    await pool.query(`DELETE FROM realtime_presence WHERE updated_at < NOW() - INTERVAL ${STALE_SECONDS} SECOND`);
  } catch (e) {
    console.error("[bus] cleanup failed:", e.message);
  }
}

module.exports = { start, publish, markOnline, markOffline, onlineElsewhere, ORIGIN, isEnabled: () => enabled };
