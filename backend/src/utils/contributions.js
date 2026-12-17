// Several trainers on ONE training day (migration 040). Each contribution
// is { provider, title, minutes } and each trainer is credited with their
// own minutes. How the day's own duration (what trainees attend) follows
// from them depends on how the trainers worked that day (trainersMode):
//   "together"   -- all in the room at the same time (the default, and how
//                   every day was saved before this choice existed): the
//                   day lasts as long as the LONGEST trainer (dayMinutes)
//   "separately" -- the day split between them: the day is the SUM of
//                   their minutes (sumMinutes)
// See dayLength() / inferTrainersMode(). Every session shape has
// a parent kind here; a parent with NO contribution rows is a legacy
// record and keeps its single provided_by_* provider credited with its
// whole duration -- nothing is backfilled or guessed.
//
// This module is the single place that:
//   - normalizes/validates a submitted contribution list,
//   - writes it (replace-all, inside the caller's transaction),
//   - loads it back for display, and
//   - builds the "who delivered how many hours" credit rows every
//     hours/attribution query reads (creditRowsSql), so an hour is always
//     credited exactly once: from contributions when a parent has them,
//     from the legacy provider otherwise -- never both.

const { resolveProviders, providerNameSql } = require("./guestTrainers");

const PARENTS = {
  occasion: { col: "occasion_id", table: "session_occasions" },
  session: { col: "session_id", table: "sessions" },
  tot_occasion: { col: "tot_occasion_id", table: "tot_session_occasions" },
  tot_session: { col: "tot_session_id", table: "tot_training_sessions" },
};
const MAX_CONTRIBUTIONS = 20;

function parseList(raw) {
  if (raw == null || raw === "") return undefined;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return { error: "contributions must be valid JSON" };
    }
  }
  return raw;
}

function toPositiveIntOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : NaN;
}

/**
 * Normalizes a submitted contribution list. Returns undefined when the
 * request didn't send one (legacy single-provider request), a normalized
 * array, or { error }. Each entry: exactly one of providedBySupervisorId /
 * providedByGuestTrainerId / providedByExternalTrainerId, an optional
 * titleCode, and minutes > 0. The same trainer can't appear twice.
 */
function normalizeContributions(raw) {
  const list = parseList(raw);
  if (list === undefined) return undefined;
  if (list && list.error) return list;
  if (!Array.isArray(list)) return { error: "contributions must be an array" };
  if (!list.length) return { error: "Add at least one trainer for this day" };
  if (list.length > MAX_CONTRIBUTIONS) return { error: `At most ${MAX_CONTRIBUTIONS} trainers per day` };

  const out = [];
  const seen = new Set();
  for (const [i, c] of list.entries()) {
    const n = i + 1;
    if (!c || typeof c !== "object") return { error: `Trainer ${n}: invalid entry` };
    const sup = toPositiveIntOrNull(c.providedBySupervisorId);
    const guest = toPositiveIntOrNull(c.providedByGuestTrainerId);
    const ext = toPositiveIntOrNull(c.providedByExternalTrainerId);
    if ([sup, guest, ext].some(Number.isNaN)) return { error: `Trainer ${n}: invalid trainer` };
    const set = [sup, guest, ext].filter((v) => v != null);
    if (set.length !== 1) return { error: `Trainer ${n}: choose exactly one trainer` };
    const minutes = Number(c.minutes);
    if (!Number.isInteger(minutes) || minutes <= 0) return { error: `Trainer ${n}: hours must be greater than 0` };
    const titleCode = c.titleCode == null || c.titleCode === "" ? null : String(c.titleCode).trim().slice(0, 30);
    const entry = { supervisorId: sup, guestTrainerId: guest, externalTrainerId: ext, titleCode, minutes };
    const key = keyOf(entry);
    if (seen.has(key)) return { error: `Trainer ${n}: the same trainer is listed twice on this day` };
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function keyOf(c) {
  if (c.externalTrainerId != null) return `e:${Number(c.externalTrainerId)}`;
  if (c.guestTrainerId != null) return `g:${Number(c.guestTrainerId)}`;
  return `s:${Number(c.supervisorId)}`;
}

/** Total TRAINER minutes on a day: each trainer keeps their own minutes. */
function sumMinutes(list) {
  return list.reduce((t, c) => t + c.minutes, 0);
}

/**
 * The day's length when its trainers worked TOGETHER, at the same time
 * (business rule confirmed 2026-12-05: two trainers co-delivering 4h each
 * = 4h for the trainees, 4h + 4h = 8h of trainer hours): the longest
 * contribution. A day whose trainers worked SEPARATELY uses sumMinutes
 * instead -- see dayLength(). Trainer credit is unaffected either way:
 * every hours query credits each trainer with their own minutes
 * (creditRowsSql), never a share.
 */
function dayMinutes(list) {
  return list.reduce((m, c) => Math.max(m, c.minutes), 0);
}

// ---- How the trainers worked on a day ------------------------------------
// No column stores the choice: a day's saved duration already says it.
// With two or more trainers (each > 0 minutes) the longest one is always
// shorter than their sum, so duration == sum means "separately" and
// anything else means "together" -- nothing to migrate, and every day
// saved before this choice existed reads back exactly as it was saved.

const TRAINERS_MODES = ["together", "separately"];
const DEFAULT_TRAINERS_MODE = "together";

/** undefined when not sent, "together" | "separately", or { error }. */
function normalizeTrainersMode(raw) {
  if (raw == null || raw === "") return undefined;
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : null;
  if (!TRAINERS_MODES.includes(v)) return { error: 'trainersMode must be "together" or "separately"' };
  return v;
}

/** The day's own length for a list of contributions and a trainersMode. */
function dayLength(list, mode) {
  if (!Array.isArray(list) || !list.length) return 0;
  return mode === "separately" ? sumMinutes(list) : dayMinutes(list);
}

/** How a saved day's trainers worked, read back from its saved duration. */
function inferTrainersMode(list, durationMinutes) {
  if (!Array.isArray(list) || list.length < 2) return DEFAULT_TRAINERS_MODE;
  return Number(durationMinutes) === sumMinutes(list) ? "separately" : DEFAULT_TRAINERS_MODE;
}

/**
 * The mode to save with: the one the request sent, else (an edit from an
 * older page that doesn't send it) the day's current one, else the default.
 */
function resolveTrainersMode(requested, existingList, existingDurationMinutes) {
  if (requested === "together" || requested === "separately") return requested;
  if (Array.isArray(existingList) && existingList.length > 1) return inferTrainersMode(existingList, existingDurationMinutes);
  return DEFAULT_TRAINERS_MODE;
}

/** The provider fields of a list's first (lead) contributor -- mirrored onto the parent's provided_by_* columns. */
function leadProvider(list) {
  const c = list[0];
  return {
    providedBySupervisorId: c.supervisorId ?? null,
    providedByGuestTrainerId: c.guestTrainerId ?? null,
    providedByExternalTrainerId: c.externalTrainerId ?? null,
  };
}

/**
 * Validates every trainer in one or more contribution lists against the
 * Group's eligible providers (resolveProviders -- same rule as a single
 * provider) and every title against the active trainer_titles. `existing`
 * contributions/titles of the record being edited stay valid unchanged
 * (a trainer who has since left the Group, a title since deactivated).
 * `extraCheck(choice)` lets a caller forbid specific providers (e.g. a
 * ToT session's own audience).
 */
async function validateContributionLists(db, { groupId, lists, existing = [], extraCheck }) {
  const flat = lists.flat();
  if (!flat.length) return { ok: true };
  const providers = await resolveProviders(db, {
    groupId,
    body: null,
    days: flat.map((c) => ({
      providedBySupervisorId: c.supervisorId,
      providedByGuestTrainerId: c.guestTrainerId,
      providedByExternalTrainerId: c.externalTrainerId,
    })),
    existing,
  });
  if (providers.error) return { error: providers.error };
  if (extraCheck) {
    for (const c of flat) {
      const msg = await extraCheck(c);
      if (msg) return { error: msg };
    }
  }
  const codes = [...new Set(flat.map((c) => c.titleCode).filter(Boolean))];
  if (codes.length) {
    const existingCodes = new Set(existing.map((e) => e && e.titleCode).filter(Boolean));
    const { rows } = await db.query(`SELECT code, is_active FROM trainer_titles WHERE code IN (${codes.map(() => "?").join(",")})`, codes);
    const known = new Map(rows.map((r) => [r.code, r.is_active === true || Number(r.is_active) === 1]));
    for (const code of codes) {
      if (!known.has(code)) return { error: `Unknown trainer title "${code}"` };
      if (!known.get(code) && !existingCodes.has(code)) return { error: `The title "${code}" is no longer active` };
    }
  }
  return { ok: true };
}

/**
 * Route helper for Group Session create/edit requests: normalizes the
 * single-day `body.contributions` and every `days[i].contributions`,
 * validates every trainer/title in one pass, and returns days with their
 * normalized lists attached. `existing` = the edited record's current
 * contributions (see existingContributionChoices). `body.trainersMode` /
 * `days[i].trainersMode` ("together" | "separately") say how that day's
 * trainers worked; undefined when the request didn't send one.
 * Returns { error } or { top: array|undefined, topMode: string|undefined,
 * days: array|undefined }.
 */
async function prepareSessionContributions(db, { groupId, body, days, existing = [], extraCheck }) {
  const top = normalizeContributions(body && body.contributions);
  if (top && top.error) return { error: top.error };
  const topMode = normalizeTrainersMode(body && body.trainersMode);
  if (topMode && topMode.error) return { error: topMode.error };
  let outDays = days;
  const lists = top ? [top] : [];
  if (Array.isArray(days)) {
    outDays = [];
    for (const day of days) {
      const label = day && day.date ? day.date : "?";
      const list = normalizeContributions(day && day.contributions);
      if (list && list.error) return { error: `Day ${label}: ${list.error}` };
      const mode = normalizeTrainersMode(day && day.trainersMode);
      if (mode && mode.error) return { error: `Day ${label}: ${mode.error}` };
      if (list) lists.push(list);
      outDays.push({ ...day, contributions: list || undefined, trainersMode: mode });
    }
  }
  if (lists.length) {
    const checked = await validateContributionLists(db, { groupId, lists, existing, extraCheck });
    if (checked.error) return { error: checked.error };
  }
  return { top, topMode, days: outDays };
}

/** Replaces a parent's contributions (caller's transaction). An empty list just clears them. */
async function writeContributions(db, parentKind, parentId, list) {
  const { col } = PARENTS[parentKind];
  await db.query(`DELETE FROM session_contributions WHERE ${col} = ?`, [parentId]);
  for (const [i, c] of (list || []).entries()) {
    await db.query(
      `INSERT INTO session_contributions (${col}, supervisor_id, guest_trainer_id, external_trainer_id, title_code, minutes, sort_order)
       VALUES (?,?,?,?,?,?,?)`,
      [parentId, c.supervisorId ?? null, c.guestTrainerId ?? null, c.externalTrainerId ?? null, c.titleCode ?? null, c.minutes, i]
    );
  }
}

/**
 * Loads contributions for many parents of one kind, for display:
 * Map<parentId, Array<{key, kind, supervisorId, guestTrainerId,
 * externalTrainerId, name, titleCode, titleLabel, minutes, hours}>>.
 */
async function loadContributions(db, parentKind, ids) {
  const out = new Map();
  const unique = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!unique.length) return out;
  const { col } = PARENTS[parentKind];
  const { rows } = await db.query(
    `SELECT sc.${col} AS parent_id, sc.supervisor_id, sc.guest_trainer_id, sc.external_trainer_id, sc.title_code, sc.minutes,
            tt.label AS title_label,
            COALESCE(gt.full_name, et.full_name, sp.full_name) AS name
       FROM session_contributions sc
       LEFT JOIN trainer_titles tt ON tt.code = sc.title_code
       LEFT JOIN guest_trainers gt ON gt.id = sc.guest_trainer_id
       LEFT JOIN external_trainers et ON et.id = sc.external_trainer_id
       LEFT JOIN supervisors sp ON sp.id = sc.supervisor_id
      WHERE sc.${col} IN (${unique.map(() => "?").join(",")})
      ORDER BY sc.${col}, sc.sort_order, sc.id`,
    unique
  );
  for (const r of rows) {
    const pid = Number(r.parent_id);
    if (!out.has(pid)) out.set(pid, []);
    const kind = r.external_trainer_id != null ? "external" : r.guest_trainer_id != null ? "guest" : "internal";
    out.get(pid).push({
      key: kind === "external" ? `e:${r.external_trainer_id}` : kind === "guest" ? `g:${r.guest_trainer_id}` : `s:${r.supervisor_id}`,
      kind,
      supervisorId: r.supervisor_id != null ? Number(r.supervisor_id) : null,
      guestTrainerId: r.guest_trainer_id != null ? Number(r.guest_trainer_id) : null,
      externalTrainerId: r.external_trainer_id != null ? Number(r.external_trainer_id) : null,
      name: r.name,
      titleCode: r.title_code,
      titleLabel: r.title_label,
      minutes: Number(r.minutes),
      hours: Math.round((Number(r.minutes) / 60) * 100) / 100,
    });
  }
  return out;
}

/** "Karim, Habib" for display, or null when there are no contributions. */
function contributorNames(list) {
  return list && list.length ? list.map((c) => c.name).join(", ") : null;
}

/** Stored pairs of a parent's current contributions -- the `existing` input for validation on an edit. */
async function existingContributionChoices(db, parentKind, parentIds) {
  const map = await loadContributions(db, parentKind, parentIds);
  return [...map.values()].flat().map((c) => ({
    supervisorId: c.supervisorId,
    guestTrainerId: c.guestTrainerId,
    externalTrainerId: c.externalTrainerId,
    titleCode: c.titleCode,
  }));
}

// ---- Delivered-hours credit rows -------------------------------------------

const ATTENDED = "CASE WHEN a.status = 'present' THEN s.duration_minutes ELSE COALESCE(a.minutes_completed, 0) END";
const legacyKind = (x) =>
  `CASE WHEN ${x}.provided_by_external_trainer_id IS NOT NULL THEN 'e' WHEN ${x}.provided_by_guest_trainer_id IS NOT NULL THEN 'g' ELSE 's' END`;
const legacyId = (x, creator) =>
  `CASE WHEN ${x}.provided_by_external_trainer_id IS NOT NULL THEN ${x}.provided_by_external_trainer_id
        WHEN ${x}.provided_by_guest_trainer_id IS NOT NULL THEN ${x}.provided_by_guest_trainer_id
        ELSE COALESCE(${x}.provided_by_supervisor_id, ${x}.${creator}) END`;
const legacyInternal = (x, creator) =>
  `${x}.provided_by_guest_trainer_id IS NULL AND ${x}.provided_by_external_trainer_id IS NULL AND COALESCE(${x}.provided_by_supervisor_id, ${x}.${creator})`;
const contribKind = "CASE WHEN sc.external_trainer_id IS NOT NULL THEN 'e' WHEN sc.guest_trainer_id IS NOT NULL THEN 'g' ELSE 's' END";
const contribId = "COALESCE(sc.external_trainer_id, sc.guest_trainer_id, sc.supervisor_id)";

/**
 * Every "who delivered how many hours" credit row for trainee-facing
 * sessions, as a UNION ALL yielding (kind 's'|'g'|'e', provider_id, code,
 * hours) -- the one source every delivered-hours total reads:
 *   - standalone session (occasion_id IS NULL): attendance-weighted; with
 *     contributions each trainer gets their share of the attended time
 *     (minutes * attended / duration), else the legacy provider gets it all
 *   - Group Session day (session_occasions): counted once (not per
 *     attendee) when at least one attendee was present/partial; with
 *     contributions each trainer gets their own minutes, else the legacy
 *     provider gets the whole duration
 * No branch uses an outer-correlated derived table (MariaDB loses those
 * correlations -- see memberListSql), so it is safe to wrap and GROUP BY.
 *
 * filters (all optional):
 *   internalProviderId: true  -> only this internal trainer (param)
 *   internalProviderGroup: true -> only internal trainers of this Group (param)
 *   studentGroup: true -> only trainees of this Group (param)
 *   dateFrom / dateTo: true -> only sessions dated on/after, on/before
 *     (YYYY-MM-DD params; the session's own date, or its Group Session day's)
 *   detail: true -> each row also carries date, time, title, session_id
 *     (standalone) or occasion_id (Group Session day) and student_id, so a
 *     statement can list where every credited hour came from -- same rows,
 *     same hours, so the lines always add up to the total.
 * Returns { sql, params } -- params already repeated per branch.
 */
function creditRowsSql(filters = {}, values = {}) {
  const branches = [];
  const sDetail = filters.detail ? ", s.session_date AS date, s.session_time AS time, s.title AS title, s.id AS session_id, NULL AS occasion_id, s.student_id AS student_id" : "";
  const oDetail = filters.detail ? ", so.session_date AS date, so.session_time AS time, so.title AS title, NULL AS session_id, so.id AS occasion_id, NULL AS student_id" : "";
  /** Optional date range on `col`, appended last so params stay in order. */
  const dateRange = (col, where, params) => {
    if (filters.dateFrom) {
      where.push(`${col} >= ?`);
      params.push(values.dateFrom);
    }
    if (filters.dateTo) {
      where.push(`${col} <= ?`);
      params.push(values.dateTo);
    }
  };

  // A: standalone, legacy provider
  {
    const where = ["s.status != 'cancelled'", "s.occasion_id IS NULL", "NOT EXISTS (SELECT 1 FROM session_contributions scx WHERE scx.session_id = s.id)"];
    const params = [];
    let join = "";
    if (filters.studentGroup) {
      join = "JOIN students st ON st.id = s.student_id AND st.group_id = ?";
      params.push(values.studentGroup);
    }
    if (filters.internalProviderId) {
      where.push(`${legacyInternal("s", "supervisor_id")} = ?`);
      params.push(values.internalProviderId);
    }
    if (filters.internalProviderGroup) {
      where.push(`${legacyInternal("s", "supervisor_id")} IN (SELECT id FROM supervisors WHERE group_id = ?)`);
      params.push(values.internalProviderGroup);
    }
    dateRange("s.session_date", where, params);
    branches.push({
      sql: `SELECT ${legacyKind("s")} AS kind, ${legacyId("s", "supervisor_id")} AS provider_id, s.session_type AS code, (${ATTENDED}) / 60 AS hours${sDetail}
            FROM sessions s JOIN attendance a ON a.session_id = s.id AND a.status IN ('present', 'partial') ${join}
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  // B: standalone, with contributions
  {
    const where = ["s.status != 'cancelled'", "s.occasion_id IS NULL"];
    const params = [];
    let join = "";
    if (filters.studentGroup) {
      join = "JOIN students st ON st.id = s.student_id AND st.group_id = ?";
      params.push(values.studentGroup);
    }
    if (filters.internalProviderId) {
      where.push("sc.supervisor_id = ?");
      params.push(values.internalProviderId);
    }
    if (filters.internalProviderGroup) {
      where.push("sc.supervisor_id IN (SELECT id FROM supervisors WHERE group_id = ?)");
      params.push(values.internalProviderGroup);
    }
    dateRange("s.session_date", where, params);
    branches.push({
      sql: `SELECT ${contribKind} AS kind, ${contribId} AS provider_id, s.session_type AS code,
                   sc.minutes * (${ATTENDED}) / NULLIF(s.duration_minutes, 0) / 60 AS hours${sDetail}
            FROM session_contributions sc
            JOIN sessions s ON s.id = sc.session_id
            JOIN attendance a ON a.session_id = s.id AND a.status IN ('present', 'partial') ${join}
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  const attendedOccasion = (params) => {
    if (filters.studentGroup) params.push(values.studentGroup);
    // Same meaning as EXISTS (...), written as a LIMIT 1 scalar subquery on
    // purpose: MySQL turns EXISTS here into a semijoin that scans the whole
    // attendance table (~850 ms on 240k rows); this form probes per day via
    // the session_occasions -> sessions index and stops at the first hit.
    // STRAIGHT_JOIN keeps that order: left to itself the optimizer sometimes
    // starts from attendance instead and range-scans the whole table for
    // every day (~250 ms per query on 7,600 rows, measured), with the same
    // result either way.
    return `(SELECT 1 FROM sessions s2
                   ${filters.studentGroup ? "STRAIGHT_JOIN students st2 ON st2.id = s2.student_id AND st2.group_id = ?" : ""}
                   STRAIGHT_JOIN attendance a2 ON a2.session_id = s2.id AND a2.status IN ('present', 'partial')
                   WHERE s2.occasion_id = so.id AND s2.status != 'cancelled' LIMIT 1) IS NOT NULL`;
  };

  // C: Group Session day, legacy provider
  {
    const params = [];
    const where = ["NOT EXISTS (SELECT 1 FROM session_contributions scx WHERE scx.occasion_id = so.id)"];
    if (filters.internalProviderId) {
      where.push(`${legacyInternal("so", "supervisor_id")} = ?`);
      params.push(values.internalProviderId);
    }
    if (filters.internalProviderGroup) {
      where.push(`${legacyInternal("so", "supervisor_id")} IN (SELECT id FROM supervisors WHERE group_id = ?)`);
      params.push(values.internalProviderGroup);
    }
    where.push(attendedOccasion(params));
    dateRange("so.session_date", where, params);
    branches.push({
      sql: `SELECT ${legacyKind("so")} AS kind, ${legacyId("so", "supervisor_id")} AS provider_id, so.session_type AS code, so.duration_minutes / 60 AS hours${oDetail}
            FROM session_occasions so
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  // D: Group Session day, with contributions
  {
    const params = [];
    const where = [];
    if (filters.internalProviderId) {
      where.push("sc.supervisor_id = ?");
      params.push(values.internalProviderId);
    }
    if (filters.internalProviderGroup) {
      where.push("sc.supervisor_id IN (SELECT id FROM supervisors WHERE group_id = ?)");
      params.push(values.internalProviderGroup);
    }
    where.push(attendedOccasion(params));
    dateRange("so.session_date", where, params);
    branches.push({
      sql: `SELECT ${contribKind} AS kind, ${contribId} AS provider_id, so.session_type AS code, sc.minutes / 60 AS hours${oDetail}
            FROM session_contributions sc
            JOIN session_occasions so ON so.id = sc.occasion_id
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  return {
    sql: branches.map((b) => b.sql).join("\nUNION ALL\n"),
    params: branches.flatMap((b) => b.params),
  };
}

/**
 * ToT-training hours a trainer DELIVERED (the Master Trainer -- or a Guest/
 * External Trainer -- training the Group's ToTs), as credit rows
 * (kind, provider_id, hours). The exact mirror of creditRowsSql above for
 * the ToT-side tables, with the same rules:
 *   - standalone ToT session (tot_training_sessions.occasion_id IS NULL,
 *     one row per ToT): attendance-weighted; with contributions each
 *     trainer gets their share of the attended time, else the legacy
 *     provider (provided_by_* or the session's master_trainer_id) gets it
 *   - Group ToT day (tot_session_occasions): counted ONCE (not per ToT)
 *     when at least one ToT attended; with contributions each trainer gets
 *     their own minutes, else the legacy provider the whole duration
 * filters (all optional): internalProviderId, totGroup (the ToTs' Group),
 * dateFrom, dateTo -- same parameter conventions as creditRowsSql.
 */
function totCreditRowsSql(filters = {}, values = {}) {
  const branches = [];
  const TOT_ATTENDED = "CASE WHEN ta.status = 'present' THEN ts.duration_minutes ELSE COALESCE(ta.minutes_completed, 0) END";
  const dateRange = (col, where, params) => {
    if (filters.dateFrom) {
      where.push(`${col} >= ?`);
      params.push(values.dateFrom);
    }
    if (filters.dateTo) {
      where.push(`${col} <= ?`);
      params.push(values.dateTo);
    }
  };
  const totGroupJoin = (params) => {
    if (!filters.totGroup) return "";
    params.push(values.totGroup);
    return "JOIN supervisors tg ON tg.id = ts.tot_id AND tg.group_id = ?";
  };

  // E: standalone ToT session, legacy provider
  {
    const params = [];
    const join = totGroupJoin(params);
    const where = ["ts.status != 'cancelled'", "ts.occasion_id IS NULL", "NOT EXISTS (SELECT 1 FROM session_contributions scx WHERE scx.tot_session_id = ts.id)"];
    if (filters.internalProviderId) {
      where.push(`${legacyInternal("ts", "master_trainer_id")} = ?`);
      params.push(values.internalProviderId);
    }
    dateRange("ts.session_date", where, params);
    branches.push({
      sql: `SELECT ${legacyKind("ts")} AS kind, ${legacyId("ts", "master_trainer_id")} AS provider_id, (${TOT_ATTENDED}) / 60 AS hours
            FROM tot_training_sessions ts
            JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial') ${join}
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  // F: standalone ToT session, with contributions
  {
    const params = [];
    const join = totGroupJoin(params);
    const where = ["ts.status != 'cancelled'", "ts.occasion_id IS NULL"];
    if (filters.internalProviderId) {
      where.push("sc.supervisor_id = ?");
      params.push(values.internalProviderId);
    }
    dateRange("ts.session_date", where, params);
    branches.push({
      sql: `SELECT ${contribKind} AS kind, ${contribId} AS provider_id,
                   sc.minutes * (${TOT_ATTENDED}) / NULLIF(ts.duration_minutes, 0) / 60 AS hours
            FROM session_contributions sc
            JOIN tot_training_sessions ts ON ts.id = sc.tot_session_id
            JOIN tot_training_attendance ta ON ta.session_id = ts.id AND ta.status IN ('present', 'partial') ${join}
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  const attendedTotDay = (params) => {
    if (filters.totGroup) params.push(values.totGroup);
    return `EXISTS (SELECT 1 FROM tot_training_sessions ts2
                   ${filters.totGroup ? "JOIN supervisors tg2 ON tg2.id = ts2.tot_id AND tg2.group_id = ?" : ""}
                   JOIN tot_training_attendance ta2 ON ta2.session_id = ts2.id AND ta2.status IN ('present', 'partial')
                   WHERE ts2.occasion_id = o.id AND ts2.status != 'cancelled')`;
  };

  // G: Group ToT day, legacy provider
  {
    const params = [];
    const where = ["NOT EXISTS (SELECT 1 FROM session_contributions scx WHERE scx.tot_occasion_id = o.id)"];
    if (filters.internalProviderId) {
      where.push(`${legacyInternal("o", "master_trainer_id")} = ?`);
      params.push(values.internalProviderId);
    }
    where.push(attendedTotDay(params));
    dateRange("o.session_date", where, params);
    branches.push({
      sql: `SELECT ${legacyKind("o")} AS kind, ${legacyId("o", "master_trainer_id")} AS provider_id, o.duration_minutes / 60 AS hours
            FROM tot_session_occasions o
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  // H: Group ToT day, with contributions
  {
    const params = [];
    const where = [];
    if (filters.internalProviderId) {
      where.push("sc.supervisor_id = ?");
      params.push(values.internalProviderId);
    }
    where.push(attendedTotDay(params));
    dateRange("o.session_date", where, params);
    branches.push({
      sql: `SELECT ${contribKind} AS kind, ${contribId} AS provider_id, sc.minutes / 60 AS hours
            FROM session_contributions sc
            JOIN tot_session_occasions o ON o.id = sc.tot_occasion_id
            WHERE ${where.join(" AND ")}`,
      params,
    });
  }

  return {
    sql: branches.map((b) => b.sql).join("\nUNION ALL\n"),
    params: branches.flatMap((b) => b.params),
  };
}

/**
 * Map<parentId, "together"|"separately"> for the parents in `contribMap`
 * (as loadContributions returns it) that have two or more trainers --
 * read from each parent's own saved duration (see inferTrainersMode).
 * Parents with fewer trainers are left out (always "together").
 */
async function loadTrainersModes(db, parentKind, contribMap) {
  const out = new Map();
  const ids = [...contribMap.entries()].filter(([, list]) => list.length > 1).map(([id]) => Number(id));
  if (!ids.length) return out;
  const { table } = PARENTS[parentKind];
  const { rows } = await db.query(`SELECT id, duration_minutes FROM ${table} WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
  for (const r of rows) out.set(Number(r.id), inferTrainersMode(contribMap.get(Number(r.id)), r.duration_minutes));
  return out;
}

/**
 * Attaches contributions to API items. `parentOf(item)` returns
 * [parentKind, parentId] (or null). Each item gets `contributions` (array,
 * possibly empty), `trainersMode` ("together" | "separately", how that
 * day's trainers worked) and, when it has any, `providedByName` becomes the
 * joined contributor names and the guest/external flags are cleared for a
 * multi-trainer day (no single provider).
 */
async function attachContributions(db, items, parentOf) {
  const byKind = new Map();
  for (const it of items) {
    const p = parentOf(it);
    if (!p || p[1] == null) continue;
    if (!byKind.has(p[0])) byKind.set(p[0], []);
    byKind.get(p[0]).push(p[1]);
  }
  const loaded = new Map();
  const modes = new Map();
  for (const [kind, ids] of byKind) {
    const map = await loadContributions(db, kind, ids);
    loaded.set(kind, map);
    modes.set(kind, await loadTrainersModes(db, kind, map));
  }
  return items.map((it) => {
    const p = parentOf(it);
    const list = (p && loaded.get(p[0]) && loaded.get(p[0]).get(Number(p[1]))) || [];
    // Where this item's trainers live: "occasion" = its Group Session day
    // (edited there, not on the trainee's own row), "session" = itself.
    const contributionsFrom = p ? p[0] : null;
    if (!list.length) return { ...it, contributions: [], contributionsFrom, trainersMode: DEFAULT_TRAINERS_MODE };
    const single = list.length === 1 ? list[0] : null;
    return {
      ...it,
      contributions: list,
      contributionsFrom,
      trainersMode: (modes.get(p[0]) && modes.get(p[0]).get(Number(p[1]))) || DEFAULT_TRAINERS_MODE,
      providedByName: contributorNames(list),
      providedByIsGuest: !!single && single.kind === "guest",
      providedByIsExternal: !!single && single.kind === "external",
    };
  });
}

/**
 * attachContributions for lists made of `sessions` rows (one per trainee):
 * a row under a Group Session day takes that DAY's trainers, a standalone
 * session its own. `sessionIdOf(item)` returns the sessions.id (or null
 * for items that aren't sessions, e.g. assignments in a records feed).
 */
async function attachToSessionRows(db, items, sessionIdOf) {
  const ids = [...new Set(items.map(sessionIdOf).filter((v) => v != null).map(Number))];
  const occasionOf = new Map();
  if (ids.length) {
    const { rows } = await db.query(`SELECT id, occasion_id FROM sessions WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
    for (const r of rows) occasionOf.set(Number(r.id), r.occasion_id != null ? Number(r.occasion_id) : null);
  }
  return attachContributions(db, items, (it) => {
    const sid = sessionIdOf(it);
    if (sid == null) return null;
    const occ = occasionOf.get(Number(sid));
    return occ ? ["occasion", occ] : ["session", Number(sid)];
  });
}

module.exports = {
  PARENTS,
  attachToSessionRows,
  normalizeContributions,
  validateContributionLists,
  prepareSessionContributions,
  writeContributions,
  loadContributions,
  contributorNames,
  existingContributionChoices,
  attachContributions,
  creditRowsSql,
  totCreditRowsSql,
  sumMinutes,
  dayMinutes,
  dayLength,
  TRAINERS_MODES,
  DEFAULT_TRAINERS_MODE,
  normalizeTrainersMode,
  inferTrainersMode,
  resolveTrainersMode,
  loadTrainersModes,
  leadProvider,
  keyOf,
  providerNameSql,
};
