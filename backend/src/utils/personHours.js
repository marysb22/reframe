// A trainer's own delivered hours, GROUP BY GROUP -- the statement a
// Master Trainer who leads several Groups (migration 044) is paid from.
//
// Every number here is computed with the SAME formulas the rest of the app
// already shows, never a new one:
//   - hours delivered to trainees: the shared credit rows (creditRowsSql),
//     filtered to this person's accounts AND to the trainees of one Group --
//     exactly the filter the Group's own "Training Hours by Provider" card
//     uses, so each Group's line matches that card to the minute;
//   - plus, like the ToT "Hours delivered" figure: legacy typed hour rows
//     (training_hours / supervision_hours) and trainee hour adjustments the
//     trainer added -- each placed in the Group of the trainee concerned;
//   - ToT training delivered (totCreditRowsSql), in the Group of the ToTs.
//
// Hours land in the Group of the TRAINEE (or ToT) they were delivered to --
// never in "the Group of the account". So hours from before a Master
// Trainer was moved between Groups stay with the Group they belong to, and
// hours delivered to another Group as a Guest Trainer are shown under that
// Group, not mixed into their own.
//
// Self-check: the per-Group parts must add up to the same totals computed
// with NO Group filter. Anything delivered to a trainee/ToT with no Group is
// shown on its own line ("No group"). If the parts ever exceeded the totals
// (an hour counted in two Groups), `consistent` is false.
const { creditRowsSql, totCreditRowsSql } = require("./contributions");
const { accountsOf, ownerOf } = require("./masterAccounts");

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/** Validates an optional { from, to } (YYYY-MM-DD) range. Returns { from, to } or { error }. */
function parseRange(from, to) {
  const f = from ? String(from) : null;
  const t = to ? String(to) : null;
  if (f && !isDate(f)) return { error: "From must be a date (YYYY-MM-DD)" };
  if (t && !isDate(t)) return { error: "To must be a date (YYYY-MM-DD)" };
  if (f && t && f > t) return { error: "From must be on or before To" };
  return { from: f, to: t };
}

/** All accounts of the person: their Master Trainer Group accounts, or just
 *  the one account for anyone else (a ToT). */
async function personAccountIds(db, accountId) {
  const { rows } = await db.query("SELECT supervisor_type FROM supervisors WHERE id = ?", [accountId]);
  if (!rows.length) return [];
  if (rows[0].supervisor_type !== "primary") return [Number(accountId)];
  return (await accountsOf(db, accountId)).map((a) => a.accountId);
}

/** The credit-rows query of `build(filters, values)` for one provider account. */
function creditQuery(build, accountId, range, extra = {}) {
  const filters = { internalProviderId: true, ...Object.fromEntries(Object.keys(extra).map((k) => [k, true])) };
  const values = { internalProviderId: accountId, ...extra };
  if (range.from) { filters.dateFrom = true; values.dateFrom = range.from; }
  if (range.to) { filters.dateTo = true; values.dateTo = range.to; }
  return build(filters, values);
}

const legacyDate = (range, col) => `${range.from ? ` AND ${col} >= ?` : ""}${range.to ? ` AND ${col} <= ?` : ""}`;
const legacyDateParams = (range) => [range.from, range.to].filter(Boolean);

/**
 * One person's hours in ONE bucket: the trainees (and ToTs) of `groupId`,
 * or -- groupId null -- no Group filter at all. Only this person's own
 * accounts are counted, never anyone else's:
 *   byType: shared credit rows (each trainer their own minutes) + legacy
 *           typed rows + hour adjustments they added, per hour type;
 *   totTraining: ToT training they delivered (its own category).
 * Raw, unrounded numbers.
 */
async function personBucket(db, accounts, groupId, range = {}) {
  const ph = accounts.map(() => "?").join(",");
  const byType = {};
  const add = (code, h) => {
    if (!h) return;
    byType[code] = (byType[code] || 0) + Number(h);
  };
  let totTraining = 0;
  for (const acc of accounts) {
    const extra = groupId == null ? {} : { studentGroup: groupId };
    const c = creditQuery(creditRowsSql, acc, range, extra);
    const { rows } = await db.query(`SELECT code, SUM(hours) AS hours FROM (${c.sql}) x WHERE kind = 's' GROUP BY code`, c.params);
    for (const r of rows) add(r.code, r.hours);
    const t = creditQuery(totCreditRowsSql, acc, range, groupId == null ? {} : { totGroup: groupId });
    const { rows: tr } = await db.query(`SELECT COALESCE(SUM(hours), 0) AS hours FROM (${t.sql}) x WHERE kind = 's'`, t.params);
    totTraining += Number(tr[0].hours);
  }
  const studentJoin = groupId == null ? "" : "JOIN students st ON st.id = x.student_id AND st.group_id = ?";
  const gp = groupId == null ? [] : [groupId];
  const dp = legacyDateParams(range);
  const { rows: legacy } = await db.query(
    `SELECT 'training' AS code, COALESCE(SUM(x.hours), 0) AS hours FROM training_hours x ${studentJoin} WHERE x.supervisor_id IN (${ph})${legacyDate(range, "x.hour_date")}
     UNION ALL
     SELECT 'supervision', COALESCE(SUM(x.hours), 0) FROM supervision_hours x ${studentJoin} WHERE x.supervisor_id IN (${ph})${legacyDate(range, "x.hour_date")}`,
    [...gp, ...accounts, ...dp, ...gp, ...accounts, ...dp]
  );
  for (const r of legacy) add(r.code, r.hours);
  const { rows: adj } = await db.query(
    `SELECT x.hour_type AS code, SUM(x.hours) AS hours FROM trainee_hour_adjustments x ${studentJoin}
      WHERE x.added_by IN (${ph})${legacyDate(range, "DATE(x.created_at)")} GROUP BY x.hour_type`,
    [...gp, ...accounts, ...dp]
  );
  for (const r of adj) add(r.code, r.hours);
  return { byType, totTraining };
}

/** Rounds a bucket once, for display: { byType, traineeHours, totTrainingHours, total }. */
function shapeBucket(b) {
  const byType = {};
  for (const [k, v] of Object.entries(b.byType)) byType[k] = round2(v);
  const traineeHours = round2(Object.values(b.byType).reduce((s, v) => s + v, 0));
  const totTrainingHours = round2(b.totTraining);
  return { byType, traineeHours, totTrainingHours, total: round2(b.totTraining + Object.values(b.byType).reduce((s, v) => s + v, 0)) };
}

/**
 * Individual Hours(person, Group): the hours of the person behind
 * `accountId` (all of their Group accounts) delivered within `groupId`
 * only -- exactly that Group's line of their statement below, nothing of
 * any other person and nothing of any other Group. groupId null = the
 * person has no Group: everything of theirs, unfiltered.
 */
async function individualHours(db, accountId, groupId, range = {}) {
  const ownerId = await ownerOf(db, accountId);
  const accounts = await personAccountIds(db, ownerId);
  if (!accounts.length) return shapeBucket({ byType: {}, totTraining: 0 });
  return shapeBucket(await personBucket(db, accounts, groupId == null ? null : Number(groupId), range));
}

/**
 * The statement. `accountId` may be any of the person's accounts.
 * Returns { person, range, hourTypes, groups[], noGroup, totals, consistent }.
 */
async function hoursByGroupForPerson(db, accountId, range = {}) {
  const ownerId = await ownerOf(db, accountId);
  const accounts = await personAccountIds(db, ownerId);
  if (!accounts.length) return null;
  const { rows: personRows } = await db.query("SELECT full_name, supervisor_type FROM supervisors WHERE id = ?", [ownerId]);
  const ph = accounts.map(() => "?").join(",");

  // Groups this person leads (one per account), shown even at 0h.
  const { rows: ledRows } = await db.query(
    `SELECT DISTINCT s.group_id FROM supervisors s WHERE s.id IN (${ph}) AND s.group_id IS NOT NULL`,
    accounts
  );
  // Every other Group whose trainees or ToTs this person delivered to, or
  // whose trainees got their legacy rows/adjustments. A superset is fine:
  // a Group with nothing ends up at 0 and is dropped unless they lead it.
  // One simple branch per way of having delivered (UNION removes repeats):
  // the same set as a single query with every condition OR-ed together,
  // which the database could only answer by reading every session and
  // checking each one (measured 150 ms on 7,600 sessions, growing with
  // them); each branch here reads only this person's rows through an index.
  const sessionGroup = (from, where) =>
    `SELECT st.group_id FROM ${from} JOIN students st ON st.id = s.student_id WHERE st.group_id IS NOT NULL AND ${where}`;
  const totGroup = (from, where) =>
    `SELECT tg.group_id FROM ${from} JOIN supervisors tg ON tg.id = ts.tot_id WHERE tg.group_id IS NOT NULL AND ${where}`;
  const { rows: touchedRows } = await db.query(
    [
      sessionGroup("sessions s", `s.supervisor_id IN (${ph})`),
      sessionGroup("sessions s", `s.provided_by_supervisor_id IN (${ph})`),
      sessionGroup("session_occasions so JOIN sessions s ON s.occasion_id = so.id", `so.supervisor_id IN (${ph})`),
      sessionGroup("session_occasions so JOIN sessions s ON s.occasion_id = so.id", `so.provided_by_supervisor_id IN (${ph})`),
      sessionGroup("session_contributions sc JOIN sessions s ON s.id = sc.session_id", `sc.supervisor_id IN (${ph})`),
      sessionGroup("session_contributions sc JOIN sessions s ON s.occasion_id = sc.occasion_id", `sc.supervisor_id IN (${ph})`),
      `SELECT st.group_id FROM training_hours th JOIN students st ON st.id = th.student_id WHERE th.supervisor_id IN (${ph}) AND st.group_id IS NOT NULL`,
      `SELECT st.group_id FROM supervision_hours sh JOIN students st ON st.id = sh.student_id WHERE sh.supervisor_id IN (${ph}) AND st.group_id IS NOT NULL`,
      `SELECT st.group_id FROM trainee_hour_adjustments a JOIN students st ON st.id = a.student_id WHERE a.added_by IN (${ph}) AND st.group_id IS NOT NULL`,
      totGroup("tot_training_sessions ts", `ts.master_trainer_id IN (${ph})`),
      totGroup("tot_training_sessions ts", `ts.provided_by_supervisor_id IN (${ph})`),
      totGroup("tot_session_occasions o JOIN tot_training_sessions ts ON ts.occasion_id = o.id", `o.master_trainer_id IN (${ph})`),
      totGroup("tot_session_occasions o JOIN tot_training_sessions ts ON ts.occasion_id = o.id", `o.provided_by_supervisor_id IN (${ph})`),
      totGroup("session_contributions sc JOIN tot_training_sessions ts ON ts.id = sc.tot_session_id", `sc.supervisor_id IN (${ph})`),
      totGroup("session_contributions sc JOIN tot_training_sessions ts ON ts.occasion_id = sc.tot_occasion_id", `sc.supervisor_id IN (${ph})`),
    ].join("\n     UNION\n     "),
    Array(15).fill(accounts).flat()
  );
  const ledIds = new Set(ledRows.map((r) => Number(r.group_id)));
  const groupIds = [...new Set([...ledIds, ...touchedRows.map((r) => Number(r.group_id))])];

  // Each bucket is exactly individualHours() for that Group (personBucket),
  // so a Group line here and the Dashboard figure for the same Group are
  // one calculation, never two copies that could drift apart.
  const bucket = (groupId) => personBucket(db, accounts, groupId, range);
  const { rows: typeRows } = await db.query("SELECT code, label FROM hour_types ORDER BY is_primary DESC, sort_order, label");
  const labelOf = new Map(typeRows.map((r) => [r.code, r.label]));
  const shape = shapeBucket;

  const { rows: nameRows } = groupIds.length
    ? await db.query(`SELECT id, name FROM trainer_groups WHERE id IN (${groupIds.map(() => "?").join(",")})`, groupIds)
    : { rows: [] };
  const nameOf = new Map(nameRows.map((r) => [Number(r.id), r.name]));

  // Raw (unrounded) buckets: the reconciliation runs on these, so rounding
  // can never look like a missing or double-counted hour.
  const raw = new Map();
  for (const gid of groupIds) raw.set(gid, await bucket(gid));
  const allRaw = await bucket(null); // NO Group filter -- what the parts must add up to

  const groups = [];
  for (const gid of groupIds) {
    const g = shape(raw.get(gid));
    if (!ledIds.has(gid) && g.total === 0) continue;
    groups.push({ groupId: gid, groupName: nameOf.get(gid) || `Group ${gid}`, leads: ledIds.has(gid), ...g });
  }
  groups.sort((a, b) => Number(b.leads) - Number(a.leads) || String(a.groupName).localeCompare(String(b.groupName)));

  // What the per-Group parts don't cover = hours to trainees/ToTs with no
  // Group. A negative rest would mean an hour counted in two Groups.
  const EPS = 1e-6;
  const parts = [...raw.values()];
  const codes = new Set([...Object.keys(allRaw.byType), ...parts.flatMap((b) => Object.keys(b.byType))]);
  const restByType = {};
  let consistent = true;
  for (const code of codes) {
    const rest = (allRaw.byType[code] || 0) - parts.reduce((s, b) => s + (b.byType[code] || 0), 0);
    if (rest < -EPS) consistent = false;
    if (Math.abs(rest) > EPS) restByType[code] = rest;
  }
  const restTot = allRaw.totTraining - parts.reduce((s, b) => s + b.totTraining, 0);
  if (restTot < -EPS) consistent = false;
  const noGroupShaped = shape({ byType: restByType, totTraining: Math.abs(restTot) > EPS ? restTot : 0 });
  const noGroup = noGroupShaped.total !== 0 ? noGroupShaped : null;
  const all = shape(allRaw);

  const usedCodes = new Set([...groups.flatMap((g) => Object.keys(g.byType)), ...Object.keys(all.byType)]);
  const hourTypes = [...typeRows.filter((r) => usedCodes.has(r.code)).map((r) => ({ code: r.code, label: r.label })),
    ...[...usedCodes].filter((c) => !labelOf.has(c)).map((c) => ({ code: c, label: c }))];

  return {
    person: { id: ownerId, name: personRows[0] ? personRows[0].full_name : null, isMasterTrainer: personRows[0] && personRows[0].supervisor_type === "primary" },
    range: { from: range.from || null, to: range.to || null },
    hourTypes,
    groups,
    noGroup,
    totals: all,
    consistent,
  };
}

module.exports = { hoursByGroupForPerson, individualHours, parseRange };
