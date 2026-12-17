// "Upcoming training activities & meetings" -- the Meetings and Calendar
// notes from today on, added to each dashboard's upcoming box beside its
// training activities (trainee, ToT, Master Trainer). Data comes from the
// server already filtered by who may see it (src/utils/upcomingExtras.js):
// trainee GET /profile/upcoming, ToT GET /supervisor/schedule, Master
// Trainer GET /master-trainer/schedule -> { meetings, notes }.
//
//   UpcomingExtras.rows(data)          -> [{ date, time, title, sub, badgeClass, badgeText, kind }]
//   UpcomingExtras.sortRows(list, max) -> the same rows, soonest first
//   UpcomingExtras.rowHtml(row, today) -> one <li class="sched-item">
(function (root) {
  "use strict";

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function rows(data) {
    const out = [];
    for (const m of (data && data.meetings) || []) {
      out.push({ kind: "meeting", id: m.id, date: m.date, time: m.time || null, title: m.title || "Meeting", sub: m.by ? `Meeting with ${m.by}` : "Meeting", badgeClass: "meeting", badgeText: "Meeting" });
    }
    for (const n of (data && data.notes) || []) {
      out.push({ kind: "note", id: n.id, date: n.date, time: n.time || null, title: n.title || "Calendar note", sub: n.by ? `Calendar note by ${n.by}` : "Calendar note", badgeClass: "note", badgeText: "Calendar" });
    }
    return out;
  }

  /** Soonest first; on one day, timed items in time order, then untimed ones. */
  function sortRows(list, max) {
    const key = (r) => `${r.date || "9999-12-31"} ${r.time ? "0" + r.time : "1"}`;
    const sorted = list.slice().sort((a, b) => key(a).localeCompare(key(b)));
    return max ? sorted.slice(0, max) : sorted;
  }

  function rowHtml(r, today) {
    const when = r.date === today ? "Today" : r.date;
    return `
      <li class="sched-item">
        <div class="sched-time">${esc(r.time || "--:--")}<small>${esc(when)}</small></div>
        <div class="sinfo"><strong dir="auto">${esc(r.title)}</strong><span dir="auto">${esc(r.sub)}</span></div>
        <span class="sched-badge ${esc(r.badgeClass)}">${esc(r.badgeText)}</span>
      </li>`;
  }

  const api = { rows, sortRows, rowHtml };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.UpcomingExtras = api;
})(typeof window !== "undefined" ? window : this);
