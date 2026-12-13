// Calendar-month periods for the Trainer (ToT) reports and the Master
// Trainer's Group report: one report per month, from the 1st to the last
// day. Months are plain 'YYYY-MM-01' strings; "today" comes from MySQL's
// CURDATE(), the same clock as every other report (see weekPeriod.js).

const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const isMonthStart = (s) => isDate(s) && s.slice(8, 10) === "01";

/** The first day of the month `day` falls in. */
const monthStartOf = (day) => `${String(day).slice(0, 7)}-01`;

/** The month `n` months after (or before, n < 0) the month starting `start`. */
function shiftMonth(start, n) {
  const [y, m] = start.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 10);
}

/** The last day of the month starting `start` (inclusive). */
function monthEnd(start) {
  const [y, m] = start.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** e.g. "December 2026". */
function monthLabel(start) {
  return new Date(`${monthStartOf(start)}T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** The current month from the DB clock: { monthStart, monthEnd, today }. */
async function getCurrentMonth(db) {
  const { rows } = await db.query("SELECT CURDATE() AS today");
  const today = String(rows[0].today).slice(0, 10);
  const start = monthStartOf(today);
  return { monthStart: start, monthEnd: monthEnd(start), today };
}

/** `?month=` (any day of it), else the current month. */
async function resolveMonth(db, param) {
  if (isDate(param)) {
    const start = monthStartOf(param);
    return { monthStart: start, monthEnd: monthEnd(start) };
  }
  const cur = await getCurrentMonth(db);
  return { monthStart: cur.monthStart, monthEnd: cur.monthEnd };
}

/** The last `count` months including the current one, newest first. */
function listRecentMonths(currentStart, count = 6) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const start = shiftMonth(currentStart, -i);
    out.push({ start, end: monthEnd(start), label: monthLabel(start) });
  }
  return out;
}

module.exports = { isMonthStart, monthStartOf, shiftMonth, monthEnd, monthLabel, getCurrentMonth, resolveMonth, listRecentMonths };
