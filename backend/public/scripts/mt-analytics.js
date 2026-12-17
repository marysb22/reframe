// Master Trainer -> Insights -> Analytics.
//
// Shows what GET /api/master-trainer/analytics computes (see
// src/utils/mtAnalytics.js for every definition). This file only renders:
// it never computes a figure or a date itself -- the period, "today" and
// every total come from the server, so the page can't drift a day from the
// data the way the old browser-side UTC dates did.
//
// MtAnalytics.mount(container, { api, token })
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (Number(n) || 0).toLocaleString("en-US");
  const pctText = (p) => (p == null ? "—" : `${Number(p).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`);
  const share = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
  function ymdToDate(s) {
    const [y, m, d] = String(s).slice(0, 10).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  }
  const fmtDay = (s, opts = {}) => ymdToDate(s).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC", ...opts });
  const fmtShort = (s) => ymdToDate(s).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const fmtMonth = (s) => ymdToDate(s).toLocaleDateString("en-GB", { month: "short", year: "2-digit", timeZone: "UTC" });
  const fmtWeekday = (s) => ymdToDate(s).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });

  const PRESETS = [
    ["week", "This Week"],
    ["lastweek", "Last Week"],
    ["month", "This Month"],
    ["lastmonth", "Last Month"],
    ["year", "This Year"],
    ["all", "All Time"],
  ];
  const C = {
    completed: "var(--success, #1D7A4C)",
    upcoming: "var(--info, #2563a8)",
    notMarked: "var(--warning, #B5730F)",
    cancelled: "var(--danger, #B3372E)",
    submitted: "var(--info, #2563a8)",
    pending: "var(--faint, #8B9997)",
    overdue: "var(--danger, #B3372E)",
    attended: "var(--success, #1D7A4C)",
    absent: "var(--danger, #B3372E)",
    excused: "var(--warning, #B5730F)",
  };

  function injectCss() {
    if (document.getElementById("mta-css")) return;
    const st = document.createElement("style");
    st.id = "mta-css";
    st.textContent = `
      .mta, .mta-body { display: flex; flex-direction: column; gap: 18px; }
      .mta-head { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 22px 24px; }
      .mta-head h2 { margin: 0; font-size: 19px; display: flex; align-items: center; gap: 10px; }
      .mta-head h2 i { color: var(--primary); }
      .mta-controls { display: flex; flex-wrap: wrap; gap: 12px 18px; align-items: flex-end; justify-content: space-between; margin-top: 16px; }
      .mta-presets { display: inline-flex; flex-wrap: wrap; gap: 4px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 12px; padding: 4px; }
      .mta-presets button { border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 600; padding: 7px 12px; border-radius: 9px; cursor: pointer; white-space: nowrap; }
      .mta-presets button:hover { color: var(--text); background: var(--surface); }
      .mta-presets button[aria-pressed="true"] { background: var(--primary); color: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.12); }
      .mta-presets button:focus-visible, .mta-custom button:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .mta-custom { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
      .mta-custom label { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 0; }
      .mta-custom input[type="date"] { width: auto; margin: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); font: inherit; font-size: 13.5px; }
      .mta-custom button { margin: 0; width: auto; border: 1px solid var(--primary); background: var(--surface); color: var(--primary); font: inherit; font-weight: 700; font-size: 13px; padding: 9px 16px; border-radius: 10px; cursor: pointer; }
      .mta-custom button:hover { background: var(--primary); color: #fff; }
      .mta-period { margin-top: 14px; font-size: 13.5px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; }
      .mta-period strong { color: var(--text); }
      .mta-formerr { margin-top: 10px; color: var(--danger); background: var(--danger-bg, #fbeae8); border-radius: 10px; padding: 8px 12px; font-size: 13px; font-weight: 600; }
      .mta-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
      .mta-kpi { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-md, 14px); box-shadow: var(--shadow-card); padding: 16px 18px; min-width: 0; }
      .mta-kpi-label { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; display: flex; align-items: center; gap: 7px; }
      .mta-kpi-label i { color: var(--primary); }
      .mta-kpi-value { font-size: 30px; font-weight: 800; color: var(--text); margin-top: 6px; line-height: 1.1; font-variant-numeric: tabular-nums; }
      .mta-kpi-sub { font-size: 12.5px; color: var(--muted); margin-top: 4px; }
      .mta-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 18px; align-items: start; }
      .mta-card { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 20px 22px; min-width: 0; }
      .mta-card h3 { margin: 0 0 4px; font-size: 15.5px; display: flex; align-items: center; gap: 9px; }
      .mta-card h3 i { color: var(--primary); }
      .mta-card .mta-hint { margin: 0 0 14px; font-size: 12.5px; color: var(--muted); line-height: 1.5; }
      .mta-bar { display: flex; height: 14px; border-radius: 999px; overflow: hidden; background: var(--border-soft, #eef2f1); }
      .mta-bar span { display: block; height: 100%; }
      .mta-legend { list-style: none; margin: 14px 0 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px 18px; }
      .mta-legend li { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text); }
      .mta-dot { width: 10px; height: 10px; border-radius: 3px; flex: none; }
      .mta-legend b { margin-left: auto; font-variant-numeric: tabular-nums; }
      .mta-legend small { color: var(--muted); font-weight: 600; min-width: 42px; text-align: right; }
      .mta-trend { position: relative; }
      .mta-trend svg { display: block; width: 100%; height: 220px; }
      .mta-trend .mta-axis { font-size: 10.5px; fill: var(--muted); }
      .mta-trend .mta-gridline { stroke: var(--border-soft, #eef2f1); }
      .mta-trend rect.mta-col { cursor: default; }
      .mta-trend rect.mta-col:hover, .mta-trend rect.mta-col:focus { opacity: .8; outline: none; }
      .mta-tip { margin-top: 8px; min-height: 18px; font-size: 12.5px; color: var(--muted); }
      .mta-table-wrap { overflow-x: auto; }
      .mta-table { width: 100%; border-collapse: collapse; font-size: 13.5px; min-width: 460px; }
      .mta-table th { text-align: left; font-size: 11.5px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 700; padding: 8px 10px; border-bottom: 1px solid var(--border); }
      .mta-table td { padding: 10px; border-bottom: 1px solid var(--border-soft, var(--border)); vertical-align: middle; }
      .mta-table td.num, .mta-table th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .mta-inline { display: flex; align-items: center; gap: 10px; }
      .mta-inline .mta-bar { flex: 1; height: 8px; min-width: 60px; }
      .mta-inline b { min-width: 28px; text-align: right; font-variant-numeric: tabular-nums; }
      .mta-muted { color: var(--muted); font-size: 12px; }
      .mta-tag { display: inline-block; margin-left: 6px; font-size: 11px; font-weight: 600; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; }
      .mta-empty { text-align: center; color: var(--muted); font-size: 13.5px; padding: 26px 10px; }
      .mta-empty i { display: block; font-size: 22px; margin-bottom: 8px; color: var(--faint, var(--muted)); }
      .mta-error { text-align: center; padding: 30px 16px; background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); }
      .mta-error p { color: var(--danger); font-weight: 600; margin: 0 0 12px; }
      .mta-error button { width: auto; margin: 0; border: 1px solid var(--border); background: var(--surface); padding: 8px 16px; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; }
      .mta-skel { background: linear-gradient(90deg, var(--border-soft, #eef2f1) 0%, var(--surface-2, #fafbfa) 50%, var(--border-soft, #eef2f1) 100%); background-size: 200% 100%; animation: mta-shimmer 1.2s ease-in-out infinite; border-radius: 10px; }
      @keyframes mta-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
      @media (prefers-reduced-motion: reduce) { .mta-skel { animation: none; } }
      .mta-sr { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
      @media (max-width: 1100px) { .mta-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } .mta-grid { grid-template-columns: minmax(0, 1fr); } }
      @media (max-width: 560px) {
        .mta-head, .mta-card { padding: 16px; border-radius: 16px; }
        .mta-kpis { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
        .mta-kpi { padding: 12px 14px; }
        .mta-kpi-value { font-size: 24px; }
        .mta-controls { align-items: stretch; }
        .mta-presets { width: 100%; }
        .mta-presets button { flex: 1 1 30%; padding: 7px 6px; font-size: 12.5px; }
        .mta-custom { width: 100%; }
        .mta-custom label { flex: 1 1 40%; }
        .mta-custom input[type="date"] { width: 100%; }
        .mta-custom button { flex: 1 1 100%; }
      }
    `;
    document.head.appendChild(st);
  }

  // ---- pieces ---------------------------------------------------------------

  function stacked(parts, total, label) {
    const seg = parts.filter((p) => p.value > 0);
    const desc = parts.map((p) => `${p.label} ${num(p.value)}`).join(", ");
    return `<div class="mta-bar" role="img" aria-label="${esc(label)}: ${esc(desc)}">${seg
      .map((p) => `<span style="width:${share(p.value, total)}%;background:${p.color}" title="${esc(p.label)}: ${num(p.value)}"></span>`)
      .join("")}</div>`;
  }
  function legend(parts, total) {
    return `<ul class="mta-legend">${parts
      .map(
        (p) =>
          `<li><span class="mta-dot" style="background:${p.color}"></span>${esc(p.label)}<b>${num(p.value)}</b><small>${total > 0 ? pctText(Math.round(share(p.value, total) * 10) / 10) : ""}</small></li>`
      )
      .join("")}</ul>`;
  }
  const empty = (icon, text) => `<div class="mta-empty"><i class="fa ${icon}" aria-hidden="true"></i>${esc(text)}</div>`;

  function kpi(icon, label, value, sub) {
    return `<div class="mta-kpi"><div class="mta-kpi-label"><i class="fa ${icon}" aria-hidden="true"></i>${esc(label)}</div><div class="mta-kpi-value">${value}</div><div class="mta-kpi-sub">${sub}</div></div>`;
  }

  function bucketLabel(unit, start) {
    if (unit === "month") return fmtMonth(start);
    return fmtShort(start);
  }
  function bucketRange(unit, start, range) {
    if (unit === "day") return fmtDay(start, { weekday: "short" });
    if (unit === "week") {
      const [y, m, d] = start.split("-").map(Number);
      const endStr = new Date(Date.UTC(y, m - 1, d + 6)).toISOString().slice(0, 10);
      const a = start < range.from ? range.from : start;
      const b = endStr > range.to ? range.to : endStr;
      return `${fmtDay(a)} – ${fmtDay(b)}`;
    }
    return ymdToDate(start).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  }

  function trendChart(trend, range) {
    const b = trend.buckets;
    const total = b.reduce((s, x) => s + x.completed + x.scheduled + x.cancelled, 0);
    if (!total) return empty("fa-chart-column", "No training activities in this period.");
    const W = 640, H = 220, L = 34, R = 8, T = 10, B = 26;
    const max = Math.max(1, ...b.map((x) => x.completed + x.scheduled + x.cancelled));
    const step = Math.max(1, Math.ceil(max / 4));
    const top = step * Math.ceil(max / step);
    const cw = (W - L - R) / b.length;
    const bw = Math.max(1.5, Math.min(28, cw * 0.7));
    const y = (v) => T + (H - T - B) * (1 - v / top);
    let svg = "";
    for (let v = 0; v <= top; v += step) {
      svg += `<line class="mta-gridline" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"></line><text class="mta-axis" x="${L - 6}" y="${y(v) + 3.5}" text-anchor="end">${v}</text>`;
    }
    const every = Math.ceil(b.length / 8);
    b.forEach((x, i) => {
      const cx = L + cw * i + (cw - bw) / 2;
      let base = 0;
      const tip = `${bucketRange(trend.unit, x.start, range)}: ${num(x.completed)} completed, ${num(x.scheduled)} scheduled, ${num(x.cancelled)} cancelled`;
      for (const [k, color] of [["completed", C.completed], ["scheduled", C.upcoming], ["cancelled", C.cancelled]]) {
        if (!x[k]) continue;
        const y1 = y(base + x[k]);
        svg += `<rect class="mta-col" x="${cx.toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${(y(base) - y1).toFixed(1)}" rx="2" fill="${color}" tabindex="0" data-tip="${esc(tip)}"><title>${esc(tip)}</title></rect>`;
        base += x[k];
      }
      if (i % every === 0) {
        const lbl = trend.unit === "day" && b.length <= 7 ? `${fmtWeekday(x.start)} ${fmtShort(x.start)}` : bucketLabel(trend.unit, x.start);
        svg += `<text class="mta-axis" x="${(L + cw * i + cw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(lbl)}</text>`;
      }
    });
    const unitWord = { day: "day", week: "week (Friday – Thursday)", month: "month" }[trend.unit];
    const rows = b
      .filter((x) => x.completed + x.scheduled + x.cancelled > 0)
      .map((x) => `<tr><th scope="row">${esc(bucketRange(trend.unit, x.start, range))}</th><td>${x.completed}</td><td>${x.scheduled}</td><td>${x.cancelled}</td></tr>`)
      .join("");
    return `<div class="mta-trend"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Training activities per ${esc(unitWord)}">${svg}</svg>
      <div class="mta-tip" aria-live="polite">One bar per ${esc(unitWord)}. Hover or focus a bar for its numbers.</div>
      <div class="mta-sr"><table><caption>Training activities per ${esc(unitWord)}</caption><thead><tr><th>Period</th><th>Completed</th><th>Scheduled</th><th>Cancelled</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }

  // Who the person is, beside their name: the Group's own trainers show
  // "Master Trainer" / "ToT"; anyone from outside shows by name only (the
  // same rule as GuestProviders.roleBadge).
  // Name only (client rule): no role, title or kind next to a person.
  function tagFor() {
    return "";
  }

  function trainersTable(trainers) {
    if (!trainers.length) return empty("fa-users", "No trainers in this Group yet.");
    const maxAct = Math.max(1, ...trainers.map((t) => t.activitiesDelivered));
    return `<div class="mta-table-wrap"><table class="mta-table">
      <thead><tr><th scope="col">Trainer</th><th scope="col">Activities delivered</th><th scope="col" class="num">Assignments sent</th><th scope="col" class="num">Completed by trainees</th></tr></thead>
      <tbody>${trainers
        .map(
          (t) => `<tr>
          <td><span dir="auto">${esc(t.name)}</span>${tagFor(t)}</td>
          <td><div class="mta-inline"><div class="mta-bar" aria-hidden="true"><span style="width:${share(t.activitiesDelivered, maxAct)}%;background:${C.completed}"></span></div><b>${num(t.activitiesDelivered)}</b></div></td>
          <td class="num">${t.assignmentRecipients ? `${num(t.assignmentsSent ?? t.assignmentRecipients)} <span class="mta-muted">to ${num(t.assignmentRecipients)} trainee${t.assignmentRecipients === 1 ? "" : "s"}</span>` : "—"}</td>
          <td class="num">${t.assignmentRecipients ? `${num(t.assignmentsCompleted)} of ${num(t.assignmentRecipients)} · ${pctText(t.assignmentCompletionPct)}` : "—"}</td>
        </tr>`
        )
        .join("")}</tbody></table></div>`;
  }

  // ---- whole page -----------------------------------------------------------

  function renderData(el, d) {
    const a = d.activities;
    const att = d.attendance;
    const g = d.assignments;
    const pending = a.upcoming + a.notMarked;
    // Meetings and Calendar notes still ahead in this period: their own
    // number beside "Scheduled", never added into it.
    const ah = d.ahead || {};
    const aheadParts = [];
    if (Number(ah.meetings)) aheadParts.push(`${num(ah.meetings)} meeting${Number(ah.meetings) === 1 ? "" : "s"}`);
    if (Number(ah.notes)) aheadParts.push(`${num(ah.notes)} calendar note${Number(ah.notes) === 1 ? "" : "s"}`);
    const aheadText = aheadParts.length ? `<br><span title="Meetings and Calendar notes from today to the end of this period, not counted in Scheduled">Also ahead: ${aheadParts.join(", ")}</span>` : "";
    const actParts = [
      { label: "Completed", value: a.completed, color: C.completed },
      { label: "Upcoming", value: a.upcoming, color: C.upcoming },
      { label: "Not marked (date passed)", value: a.notMarked, color: C.notMarked },
      { label: "Cancelled", value: a.cancelled, color: C.cancelled },
    ];
    const asgParts = [
      { label: "Completed", value: g.completed, color: C.completed },
      { label: "Submitted · to review", value: g.submitted, color: C.submitted },
      { label: "Pending", value: g.pending, color: C.pending },
      { label: "Overdue", value: g.overdue, color: C.overdue },
    ];
    const attParts = [
      { label: "Attended", value: att.attended, color: C.attended },
      { label: "Absent", value: att.absent, color: C.absent },
      { label: "Excused", value: att.excused, color: C.excused },
    ];

    el.innerHTML = `
      <div class="mta-kpis">
        ${kpi("fa-circle-check", "Activities completed", num(a.completed), a.total ? `of ${num(a.total)} in this period` : "No activities in this period")}
        ${kpi("fa-calendar-day", "Scheduled", num(pending), (a.notMarked ? `${num(a.upcoming)} upcoming · <span style="color:var(--warning)">${num(a.notMarked)} not marked</span>` : `${num(a.upcoming)} upcoming`) + aheadText)}
        ${kpi("fa-user-check", "Attendance rate", pctText(att.ratePct), att.recorded ? `${num(att.attended)} of ${num(att.recorded)} recorded` : att.expected ? "No attendance recorded yet" : "No sessions to attend yet")}
        ${kpi("fa-list-check", "Assignment completion", pctText(g.completionRatePct), g.recipients ? `${num(g.completed)} of ${num(g.recipients)} · ${num(g.assignments)} assignment${g.assignments === 1 ? "" : "s"}` : "No assignments in this period")}
      </div>

      <div class="mta-grid">
        <section class="mta-card" aria-labelledby="mtaTrendTitle">
          <h3 id="mtaTrendTitle"><i class="fa fa-chart-column" aria-hidden="true"></i>Training activities over time</h3>
          <p class="mta-hint">A Group session counts once, however many trainees attend it. <span class="mta-dot" style="display:inline-block;background:${C.completed}"></span> completed <span class="mta-dot" style="display:inline-block;background:${C.upcoming};margin-left:6px"></span> scheduled <span class="mta-dot" style="display:inline-block;background:${C.cancelled};margin-left:6px"></span> cancelled</p>
          ${trendChart(d.trend, d.range)}
        </section>
        <section class="mta-card" aria-labelledby="mtaStatusTitle">
          <h3 id="mtaStatusTitle"><i class="fa fa-chalkboard-user" aria-hidden="true"></i>Training activities by status</h3>
          <p class="mta-hint">"Not marked" = scheduled, but its date has passed and nobody recorded it.</p>
          ${a.total ? stacked(actParts, a.total, "Training activities by status") + legend(actParts, a.total) : empty("fa-chalkboard-user", "No training activities in this period.")}
        </section>
      </div>

      <div class="mta-grid">
        <section class="mta-card" aria-labelledby="mtaAsgTitle">
          <h3 id="mtaAsgTitle"><i class="fa fa-list-check" aria-hidden="true"></i>Assignment completion</h3>
          <p class="mta-hint">One line per trainee who received an assignment due in this period (or created in it, when it has no due date).</p>
          ${g.recipients ? stacked(asgParts, g.recipients, "Assignment completion") + legend(asgParts, g.recipients) : empty("fa-list-check", "No assignments in this period.")}
        </section>
        <section class="mta-card" aria-labelledby="mtaAttTitle">
          <h3 id="mtaAttTitle"><i class="fa fa-user-check" aria-hidden="true"></i>Attendance</h3>
          <p class="mta-hint">${att.expected ? `${num(att.recorded)} of ${num(att.expected)} trainee places recorded, up to today.` : "Trainee places of this period's sessions, up to today."}</p>
          ${att.recorded ? stacked(attParts, att.recorded, "Attendance") + legend(attParts, att.recorded) : empty("fa-user-check", att.expected ? "No attendance recorded yet." : "No sessions to attend in this period yet.")}
        </section>
      </div>

      <section class="mta-card" aria-labelledby="mtaTrainersTitle">
        <h3 id="mtaTrainersTitle"><i class="fa fa-scale-balanced" aria-hidden="true"></i>Trainers</h3>
        <p class="mta-hint">Completed activities each trainer delivered, as its trainer or as one of several trainers that day. An activity with several trainers counts once for each of them, so this column can add up to more than the activities completed. Anyone outside the Group who delivered one of its activities is listed too. Assignments: how many they sent in this period, to how many trainees, and how many of those trainees completed them.</p>
        ${trainersTable(d.trainers)}
      </section>`;

    const tip = el.querySelector(".mta-tip");
    if (tip) {
      const show = (e) => {
        const t = e.target.closest("rect.mta-col");
        if (t) tip.textContent = t.dataset.tip;
      };
      el.querySelector(".mta-trend svg").addEventListener("mouseover", show);
      el.querySelector(".mta-trend svg").addEventListener("focusin", show);
    }
  }

  function skeleton() {
    const box = (h) => `<div class="mta-skel" style="height:${h}px"></div>`;
    return `<div class="mta-kpis">${[1, 2, 3, 4].map(() => `<div class="mta-kpi">${box(14)}<div style="height:10px"></div>${box(30)}</div>`).join("")}</div>
      <div class="mta-grid"><div class="mta-card">${box(220)}</div><div class="mta-card">${box(120)}</div></div>`;
  }

  function mount(container, { api, token }) {
    if (!container) return;
    injectCss();
    container.innerHTML = `
      <div class="mta">
        <section class="mta-head">
          <h2><i class="fa fa-chart-column" aria-hidden="true"></i>Training Analytics</h2>
          <div class="mta-controls">
            <div class="mta-presets" role="group" aria-label="Period">
              ${PRESETS.map(([k, l]) => `<button type="button" data-preset="${k}" aria-pressed="${k === "week"}">${l}</button>`).join("")}
            </div>
            <form class="mta-custom" novalidate>
              <label>From<input type="date" name="from" required></label>
              <label>To<input type="date" name="to" required></label>
              <button type="submit">Apply</button>
            </form>
          </div>
          <div class="mta-period" aria-live="polite"></div>
          <div class="mta-formerr" role="alert" hidden></div>
        </section>
        <div class="mta-body" aria-live="polite" aria-busy="true"></div>
      </div>`;
    const body = container.querySelector(".mta-body");
    const period = container.querySelector(".mta-period");
    const formErr = container.querySelector(".mta-formerr");
    const form = container.querySelector(".mta-custom");
    let seq = 0;
    let last = { preset: "week" };

    function setPressed(preset) {
      container.querySelectorAll("[data-preset]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.preset === preset)));
    }

    async function load(params) {
      last = params;
      const mine = ++seq;
      formErr.hidden = true;
      // A preset's dates come from the server: clear the boxes meanwhile so
      // an older custom range is never shown next to a different period.
      if (params.preset) {
        form.from.value = "";
        form.to.value = "";
      }
      period.textContent = "Loading…";
      body.setAttribute("aria-busy", "true");
      body.innerHTML = skeleton(); // never leave the previous period's figures on screen
      const q = new URLSearchParams(params).toString();
      let res, data;
      try {
        res = await fetch(`${api}/master-trainer/analytics?${q}`, { headers: { Authorization: `Bearer ${token}` } });
        data = await res.json().catch(() => null);
      } catch {
        res = null;
      }
      if (mine !== seq) return; // a newer request superseded this one
      body.setAttribute("aria-busy", "false");
      if (res && res.status === 401) {
        window.location.href = "login.html";
        return;
      }
      if (res && res.status === 400 && data && data.error) {
        formErr.textContent = data.error;
        formErr.hidden = false;
        body.innerHTML = "";
        period.textContent = "";
        return;
      }
      if (!res || !res.ok || !data) {
        period.textContent = "";
        body.innerHTML = `<div class="mta-error" role="alert"><p>${res ? "The analytics couldn't be loaded" : "Couldn't reach the server"}, so no figures are shown. Please try again.</p><button type="button" class="mta-retry">Try again</button></div>`;
        body.querySelector(".mta-retry").addEventListener("click", () => load(last));
        return;
      }
      if (data.noGroup) {
        period.textContent = "";
        body.innerHTML = empty("fa-people-group", "You don't have a Group assigned yet, so there is nothing to analyse.");
        return;
      }
      form.from.value = data.range.from;
      form.to.value = data.range.to;
      setPressed(data.range.preset);
      const r = data.range;
      period.innerHTML = `<span>Showing <strong>${esc(fmtDay(r.from, { weekday: "short" }))} – ${esc(fmtDay(r.to, { weekday: "short" }))}</strong></span><span>${num(r.days)} day${r.days === 1 ? "" : "s"}</span><span>Today: ${esc(fmtDay(r.today))}</span>`;
      renderData(body, data);
    }

    container.querySelectorAll("[data-preset]").forEach((b) =>
      b.addEventListener("click", () => {
        setPressed(b.dataset.preset);
        load({ preset: b.dataset.preset });
      })
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const from = form.from.value;
      const to = form.to.value;
      if (!from || !to) {
        formErr.textContent = "Choose both a start and an end date.";
        formErr.hidden = false;
        return;
      }
      if (from > to) {
        formErr.textContent = "The start date must be on or before the end date.";
        formErr.hidden = false;
        return;
      }
      setPressed(null);
      load({ from, to });
    });

    load({ preset: "week" });
    return { reload: () => load(last) };
  }

  window.MtAnalytics = { mount };
})();
