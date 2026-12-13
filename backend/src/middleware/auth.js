const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool, getRequestClient, commitAndRelease, rollbackAndRelease } = require("../db");
const { teamIds: teamIdsOf } = require("../utils/groupTeam");
const { memberCodeSql } = require("../utils/masterAccounts");

/**
 * Verifies the bearer token, then re-checks the account's live status in
 * the database (not just what the token claims) so a suspended account's
 * existing token stops working immediately rather than staying valid
 * until it expires.
 */
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Not authenticated" });

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired session" });
  }

  try {
    const { rows } = await pool.query(
      // member_code is the PERSON's ID: inside a Master Trainer's Group
      // account session (migration 044) it is their main account's code,
      // never the Group account's internal one (it is only ever displayed).
      `SELECT uc.id, uc.role, uc.status, uc.must_change_password, ${memberCodeSql("uc")} AS member_code FROM user_credentials uc WHERE uc.id = ?`,
      [payload.id]
    );
    const user = rows[0];
    if (!user) return res.status(401).json({ error: "Account no longer exists" });
    if (user.status !== "active") {
      return res.status(403).json({ error: "This account has been suspended. Contact your administrator." });
    }
    // Which sign-in this token came from ("Your activity" marks it as
    // "This device"); tokens issued before it was added have none.
    user.sessionId = Number(payload.sid) || null;
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "You don't have permission to do that" });
    }
    next();
  };
}

const requireAdmin = requireRole("admin");

/**
 * Gates one specific admin action behind a granular permission (see
 * migration 025's admin_permissions table) -- e.g. requireAdminPermission
 * ("library.delete") for an admin-only delete route. Must run after
 * requireAdmin (or another check that already guarantees req.user.role ===
 * 'admin') -- it only ever consults admin_permissions, never re-checks
 * role itself. Every admin account that existed when migration 025 ran was
 * seeded with every permission, so this is purely additive: nothing that
 * already worked stops working unless someone later explicitly revokes a
 * specific admin's specific permission through the new Admin > Permissions
 * UI. A brand-new admin account added after migration 025 ran (there is
 * no in-app "create admin" route -- new admin rows are still added
 * directly, same as the one seeded account always was) starts with NO
 * rows here -- deny by default until an existing admin explicitly grants
 * it something, rather than silently inheriting full access.
 */
function requireAdminPermission(code) {
  return async (req, res, next) => {
    try {
      const { pool } = require("../db");
      const { rows } = await pool.query(
        "SELECT 1 FROM admin_permissions WHERE admin_id = ? AND permission_code = ?",
        [req.user.id, code]
      );
      if (!rows.length) {
        return res.status(403).json({ error: "You don't have permission to perform this action." });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
const requireSupervisor = requireRole("supervisor");
const requireDesigner = requireRole("designer");

/**
 * Loads the calling user's own Master Trainer row (must be
 * supervisor_type='primary'), attaches req.masterTrainer = { id, groupId,
 * fullName }, or responds 403/404. Moved here (was previously local to
 * Mastertrainer.js) so other route files -- e.g. chatRooms.js -- can reuse
 * the exact same permission check instead of duplicating it.
 */
async function requireMasterTrainer(req, res, next) {
  try {
    const { rows } = await pool.query(
      `SELECT sup.id, sup.full_name, sup.group_id, sup.supervisor_type
         FROM supervisors sup
        WHERE sup.id = ?`,
      [req.user.id]
    );
    if (!rows.length || rows[0].supervisor_type !== "primary") {
      return res.status(403).json({ error: "Master Trainer access only" });
    }
    // teamIds: this account plus its Group's co-Master Trainers
    // (utils/groupTeam.js) -- whose work this Master Trainer sees and
    // manages as the Group's own.
    const teamIds = await teamIdsOf(pool, rows[0].id);
    req.masterTrainer = { id: rows[0].id, groupId: rows[0].group_id, fullName: rows[0].full_name, teamIds };
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Like requireMasterTrainer, but accepts EITHER supervisor_type ('primary'
 * or 'in_training') -- for features a ToT and a Master Trainer share
 * identically within their own Group (currently: creating/managing Group
 * Chat rooms in chatRooms.js). Attaches req.groupSupervisor = { id,
 * groupId, fullName, supervisorType }. Trainees and Admin are still
 * excluded, same as requireMasterTrainer.
 */
async function requireGroupSupervisor(req, res, next) {
  try {
    const { rows } = await pool.query(
      `SELECT sup.id, sup.full_name, sup.group_id, sup.supervisor_type
         FROM supervisors sup
        WHERE sup.id = ?`,
      [req.user.id]
    );
    if (!rows.length) {
      return res.status(403).json({ error: "Supervisor access only" });
    }
    req.groupSupervisor = {
      id: rows[0].id,
      groupId: rows[0].group_id,
      fullName: rows[0].full_name,
      supervisorType: rows[0].supervisor_type,
    };
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Like requireGroupSupervisor, but also accepts a Trainee -- for the two
 * chatRooms.js endpoints (GET /roster, POST /direct) a Trainee needs too,
 * to see and message every member (supervisor or peer trainee) of their own
 * Group in Direct Chats. Group Chat room management (create/rename/add or
 * remove members/delete) stays supervisor-only and keeps using
 * requireGroupSupervisor unchanged. Attaches req.groupMember = { id,
 * groupId, fullName, kind: 'supervisor'|'trainee', supervisorType }.
 */
async function requireGroupMember(req, res, next) {
  try {
    const { rows: supRows } = await pool.query(
      `SELECT id, full_name, group_id, supervisor_type FROM supervisors WHERE id = ?`,
      [req.user.id]
    );
    if (supRows.length) {
      req.groupMember = {
        id: supRows[0].id,
        groupId: supRows[0].group_id,
        fullName: supRows[0].full_name,
        kind: "supervisor",
        supervisorType: supRows[0].supervisor_type,
      };
      return next();
    }
    const { rows: stuRows } = await pool.query(`SELECT id, full_name, group_id FROM students WHERE id = ?`, [req.user.id]);
    if (stuRows.length) {
      req.groupMember = { id: stuRows[0].id, groupId: stuRows[0].group_id, fullName: stuRows[0].full_name, kind: "trainee" };
      return next();
    }
    return res.status(403).json({ error: "Group access only" });
  } catch (err) {
    next(err);
  }
}

/**
 * Wraps a route handler in its own MySQL transaction. Commits on success,
 * rolls back and forwards to the error handler on any thrown error.
 *
 * Usage: router.get("/x", requireAuth, requireAdmin, asyncRoute(async (req, res, db) => { ... }));
 * `db` is the transactional client -- use it instead of importing `pool`
 * directly inside route handlers so multi-statement writes stay atomic.
 * Authorization (who's allowed to do this) is enforced by the middleware
 * chain in front of this (requireAuth/requireAdmin/requireSupervisor) and
 * by explicit WHERE/caseload checks inside each handler -- MySQL has no
 * Row-Level Security to lean on the way the previous Postgres schema did.
 */
function asyncRoute(handler) {
  return async (req, res, next) => {
    let client;
    // Every handler calls res.json(...) directly as part of doing its
    // work -- previously that sent the HTTP response immediately, with
    // commitAndRelease() only running afterward. That left a real (if
    // narrow, sub-millisecond-to-a-few-ms) window where a client could be
    // told "success" and immediately read back stale data, because the
    // transaction hadn't actually committed yet. Intercepting res.json
    // here holds the real send until after commit succeeds, making
    // "the client is told it worked" and "it's actually durable" atomic,
    // with no change needed in any individual route handler. This also
    // fixes a second latent bug for free: if commitAndRelease() itself
    // threw, the old code had already sent a success response, so the
    // catch block's next(err) would crash with ERR_HTTP_HEADERS_SENT
    // instead of the client ever seeing the failure.
    const originalJson = res.json.bind(res);
    let pendingBody;
    let responded = false;
    res.json = (body) => {
      pendingBody = body;
      responded = true;
      return res;
    };
    try {
      client = await getRequestClient();
      await handler(req, res, client);
      await commitAndRelease(client);
      if (responded) originalJson(pendingBody);
    } catch (err) {
      if (client) await rollbackAndRelease(client);
      res.json = originalJson;
      next(err);
    }
  };
}

module.exports = {
  requireAuth,
  requireAdmin,
  requireAdminPermission,
  requireSupervisor,
  requireDesigner,
  requireRole,
  requireMasterTrainer,
  requireGroupSupervisor,
  requireGroupMember,
  asyncRoute,
};
