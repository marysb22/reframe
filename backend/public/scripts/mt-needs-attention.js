// Master Trainer -> Insights -> Needs Attention.
//
// Renders GET /api/master-trainer/needs-attention (src/utils/mtNeedsAttention.js).
// Every alert, count, threshold and date comes from the server; nothing is
// computed or hardcoded here. One page of alerts at a time, so 3 alerts and
// 3,000 cost the browser the same.
//
// MtNeedsAttention.mount(container, { api, token, onCount })
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (Number(n) || 0).toLocaleString("en-US");
  const fmtDate = (v) => {
    if (!v) return "";
    const s = String(v).slice(0, 10);
    const d = new Date(`${s}T00:00:00Z`);
    return isNaN(d) ? s : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  };
  const ago = (days) => (days == null ? "" : days === 0 ? "today" : days === 1 ? "1 day ago" : `${num(days)} days ago`);
  const plural = (n, w) => `${num(n)} ${w}${n === 1 ? "" : "s"}`;

  const CAT = {
    overdue_assignment: { icon: "fa-file-circle-exclamation", tone: "danger" },
    low_attendance: { icon: "fa-user-clock", tone: "warn" },
    tot_inactive: { icon: "fa-user-slash", tone: "warn" },
    unmarked_session: { icon: "fa-calendar-xmark", tone: "info" },
  };
  // What each rule means, from the thresholds the server sends.
  function ruleText(id, r) {
    if (!r) return "";
    if (id === "overdue_assignment") return "Past the due date, not completed and nothing handed in";
    if (id === "low_attendance") return `Below ${r.thresholdPct}% of recorded attendance over the last ${r.windowDays} days`;
    if (id === "tot_inactive") return `No training activity for more than ${r.inactiveDays} days`;
    if (id === "unmarked_session") return "Date has passed, still not marked completed or cancelled";
    return "";
  }

  function injectCss() {
    if (document.getElementById("mtna-css")) return;
    const st = document.createElement("style");
    st.id = "mtna-css";
    st.textContent = `
      .mtna, .mtna-body { display: flex; flex-direction: column; gap: 18px; }
      .mtna-head { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 22px 24px; }
      .mtna-head-top { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .mtna-head h2 { margin: 0; font-size: 19px; display: flex; align-items: center; gap: 10px; }
      .mtna-head h2 i { color: var(--primary); }
      .mtna-total { margin-left: auto; font-size: 12.5px; font-weight: 700; padding: 5px 12px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text); white-space: nowrap; }
      .mtna-note { margin-top: 10px; font-size: 13px; color: var(--muted); display: flex; gap: 8px; align-items: flex-start; line-height: 1.5; }
      .mtna-note i { margin-top: 3px; color: var(--primary); }
      .mtna-cats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
      .mtna-cat { all: unset; box-sizing: border-box; cursor: pointer; background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-md, 14px); box-shadow: var(--shadow-card); padding: 16px 18px; min-width: 0; display: flex; flex-direction: column; gap: 6px; position: relative; transition: border-color .15s, box-shadow .15s; }
      .mtna-cat:hover { border-color: var(--primary); }
      .mtna-cat:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .mtna-cat[aria-pressed="true"] { border-color: var(--primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 25%, transparent), var(--shadow-card); }
      .mtna-cat-top { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .mtna-ico { flex: none; width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; font-size: 14px; }
      .mtna-ico.danger { background: var(--danger-bg, #fde8e8); color: var(--danger, #b42318); }
      .mtna-ico.warn { background: var(--warning-bg, #fff4e0); color: var(--warning, #b25e09); }
      .mtna-ico.info { background: var(--info-bg, #e8f1fb); color: var(--info, #2563a8); }
      .mtna-cat-label { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; line-height: 1.3; }
      .mtna-cat-value { font-size: 28px; font-weight: 800; color: var(--text); line-height: 1.1; font-variant-numeric: tabular-nums; }
      .mtna-cat-rule { font-size: 12.5px; color: var(--muted); line-height: 1.4; }
      .mtna-card { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 20px 22px; min-width: 0; }
      .mtna-tools { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
      .mtna-tools input[type="search"] { flex: 1 1 220px; min-width: 0; margin: 0; padding: 9px 12px; border: 1px solid var(--border); border-radius: 10px; font: inherit; font-size: 13.5px; background: var(--surface); color: var(--text); }
      .mtna-tools select { width: auto; margin: 0; padding: 9px 12px; border: 1px solid var(--border); border-radius: 10px; font: inherit; font-size: 13.5px; background: var(--surface); color: var(--text); }
      .mtna-filter { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 5px 6px 5px 12px; }
      .mtna-filter button { margin: 0; width: auto; border: 0; background: var(--surface); border-radius: 999px; padding: 3px 9px; font: inherit; font-size: 12px; cursor: pointer; }
      .mtna-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
      .mtna-item { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 14px; align-items: start; padding: 14px 16px; border: 1px solid var(--border-soft, var(--border)); border-left: 4px solid var(--border); border-radius: 14px; background: var(--surface); min-width: 0; }
      .mtna-item.high { border-left-color: var(--danger, #b42318); }
      .mtna-item.medium { border-left-color: var(--warning, #d08a1a); }
      .mtna-item.low { border-left-color: var(--info, #2563a8); }
      .mtna-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
      .mtna-kind { font-size: 11.5px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
      .mtna-name { font-weight: 700; font-size: 14.5px; color: var(--text); overflow-wrap: anywhere; }
      .mtna-tag { display: inline-block; margin-left: 6px; font-size: 10.5px; font-weight: 600; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 7px; vertical-align: middle; white-space: nowrap; }
      .mtna-tag.warn { color: var(--warning, #b25e09); border-color: currentColor; }
      .mtna-detail { font-size: 13.5px; color: var(--text); line-height: 1.45; overflow-wrap: anywhere; }
      .mtna-facts { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12.5px; color: var(--muted); margin-top: 2px; }
      .mtna-facts > span { display: inline; min-width: 0; overflow-wrap: anywhere; }
      .mtna-facts i { color: var(--faint, var(--muted)); font-size: 11px; margin-right: 6px; }
      .mtna-facts .mtna-meter { margin-right: 6px; }
      .mtna-facts b { color: var(--text); font-weight: 600; }
      .mtna-meter { display: inline-block; width: 70px; height: 6px; border-radius: 999px; background: var(--border-soft, #eef2f1); overflow: hidden; vertical-align: middle; }
      .mtna-meter span { display: block; height: 100%; background: var(--warning, #d08a1a); }
      .mtna-sev { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: .05em; padding: 4px 10px; border-radius: 999px; white-space: nowrap; }
      .mtna-sev.high { background: var(--danger-bg, #fde8e8); color: var(--danger, #b42318); }
      .mtna-sev.medium { background: var(--warning-bg, #fff4e0); color: var(--warning, #b25e09); }
      .mtna-sev.low { background: var(--info-bg, #e8f1fb); color: var(--info, #2563a8); }
      .mtna-pager { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-top: 14px; font-size: 12.5px; color: var(--muted); }
      .mtna-pager div { display: flex; gap: 6px; }
      .mtna-pager button { margin: 0; width: auto; border: 1px solid var(--border); background: var(--surface); color: var(--text); padding: 6px 12px; border-radius: 9px; font: inherit; font-size: 12.5px; cursor: pointer; }
      .mtna-pager button[disabled] { opacity: .45; cursor: default; }
      .mtna-empty { text-align: center; color: var(--muted); font-size: 13.5px; padding: 28px 10px; line-height: 1.5; }
      .mtna-empty i { display: block; font-size: 24px; margin-bottom: 10px; color: var(--faint, var(--muted)); }
      .mtna-empty.ok i { color: var(--success, #1D7A4C); }
      .mtna-empty strong { display: block; color: var(--text); font-size: 15px; margin-bottom: 4px; }
      .mtna-error { text-align: center; padding: 30px 16px; background: var(--surface); border: 1px solid var(--danger, #b42318); border-radius: var(--radius-lg, 22px); }
      .mtna-error i { font-size: 22px; color: var(--danger, #b42318); display: block; margin-bottom: 8px; }
      .mtna-error p { color: var(--danger); font-weight: 600; margin: 0 0 12px; }
      .mtna-error button { width: auto; margin: 0; border: 1px solid var(--border); background: var(--surface); padding: 8px 16px; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; }
      .mtna-skel { background: linear-gradient(90deg, var(--border-soft, #eef2f1) 0%, var(--surface-2, #fafbfa) 50%, var(--border-soft, #eef2f1) 100%); background-size: 200% 100%; animation: mtna-shimmer 1.2s ease-in-out infinite; border-radius: 10px; }
      @keyframes mtna-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
      @media (prefers-reduced-motion: reduce) { .mtna-skel { animation: none; } }
      .mtna-sr { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
      .mtna-sev { position: relative; }
      @media (max-width: 1100px) { .mtna-cats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @media (max-width: 560px) {
        .mtna-head, .mtna-card { padding: 16px; border-radius: 16px; }
        .mtna-cats { gap: 10px; }
        .mtna-cat { padding: 12px 14px; }
        .mtna-cat-value { font-size: 22px; }
        .mtna-cat-rule { display: none; }
        .mtna-item { grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 12px 14px; }
        .mtna-item > .mtna-ico { display: none; }
        .mtna-sev { justify-self: start; grid-row: 1; }
        .mtna-tools select { flex: 1 1 140px; }
      }
    `;
    document.head.appendChild(st);
  }

  const empty = (icon, title, text, cls = "") => `<div class="mtna-empty ${cls}"><i class="fa ${icon}" aria-hidden="true"></i>${title ? `<strong>${esc(title)}</strong>` : ""}${esc(text)}</div>`;

  function tags(i) {
    const out = [];
    if (i.memberCode) out.push(`<span class="mtna-tag">${esc(i.memberCode)}</span>`);
    if (i.lifecycleStatus && i.lifecycleStatus !== "active" && i.lifecycleStatus !== "in_progress") out.push(`<span class="mtna-tag warn">${esc(i.lifecycleStatus.replace("_", " "))}</span>`);
    if (i.accountActive === false) out.push('<span class="mtna-tag warn">account suspended</span>');
    return out.join("");
  }

  // The supporting facts of each alert, so it explains itself.
  function facts(i) {
    const f = i.facts || {};
    const x = [];
    const fact = (icon, html) => x.push(`<span><i class="fa ${icon}" aria-hidden="true"></i>${html}</span>`);
    if (i.ruleId === "overdue_assignment") {
      fact("fa-calendar", `Oldest due <b>${esc(fmtDate(f.oldestDue))}</b> · ${esc(plural(f.daysOverdue, "day"))} overdue`);
      if (f.overdue > 1) fact("fa-layer-group", `<b>${num(f.overdue)}</b> overdue · newest due ${esc(fmtDate(f.newestDue))}`);
    } else if (i.ruleId === "low_attendance") {
      fact("fa-chart-simple", `<span class="mtna-meter" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, f.ratePct))}%"></span></span><b>${esc(f.ratePct)}%</b> attended`);
      fact("fa-list-check", `${num(f.attended)} attended · ${num(f.absent)} absent · ${num(f.excused)} excused`);
      if (f.notRecorded) fact("fa-circle-question", `${num(f.notRecorded)} ${f.notRecorded === 1 ? "activity" : "activities"} without a record (not counted)`);
      fact("fa-calendar", `${esc(fmtDate(f.from))} – ${esc(fmtDate(f.to))}`);
    } else if (i.ruleId === "tot_inactive") {
      fact("fa-clock-rotate-left", f.lastActivity ? `Last activity <b>${esc(fmtDate(f.lastActivity))}</b> (${esc(ago(daysTo(f.lastActivity, i)))})` : "<b>No activity logged yet</b>");
      fact("fa-user-plus", `In the Group since ${esc(fmtDate(f.joined))}`);
      if (f.trainingStart && f.trainingStart > f.joined) fact("fa-flag", `Training started ${esc(fmtDate(f.trainingStart))}`);
      if (f.nextScheduled) fact("fa-calendar-plus", `Next scheduled ${esc(fmtDate(f.nextScheduled))}`);
    } else if (i.ruleId === "unmarked_session") {
      fact("fa-calendar", `<b>${esc(fmtDate(f.date))}</b>${f.time ? " " + esc(f.time) : ""} · ${esc(ago(f.daysAgo))}`);
      if (f.trainer) fact("fa-chalkboard-user", `<span dir="auto">${esc(f.trainer)}</span>`);
      if (f.type) fact("fa-tag", esc(f.type));
      if (f.loggedBy && f.loggedBy !== f.trainer) fact("fa-pen", `Logged by <span dir="auto">${esc(f.loggedBy)}</span>`);
    }
    return x.length ? `<div class="mtna-facts">${x.join("")}</div>` : "";
  }
  // days between a date and the server's "today" (carried on the item).
  function daysTo(date, i) {
    const t = i._today;
    if (!t || !date) return null;
    return Math.round((Date.parse(`${t}T00:00:00Z`) - Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`)) / 86400000);
  }

  function itemHtml(i, labels) {
    const c = CAT[i.ruleId] || { icon: "fa-circle-exclamation", tone: "info" };
    return `<li class="mtna-item ${esc(i.severity)}">
      <span class="mtna-ico ${c.tone}" aria-hidden="true"><i class="fa ${c.icon}"></i></span>
      <div class="mtna-main">
        <span class="mtna-kind">${esc(labels[i.ruleId] || i.ruleId)}</span>
        <div><span class="mtna-name" dir="auto">${esc(i.entityName)}</span>${tags(i)}</div>
        <div class="mtna-detail" dir="auto">${esc(i.detail)}</div>
        ${facts(i)}
      </div>
      <span class="mtna-sev ${esc(i.severity)}">${esc(i.severity)}<span class="mtna-sr"> severity</span></span>
    </li>`;
  }

  function skeleton() {
    const box = (h, w = "100%") => `<div class="mtna-skel" style="height:${h}px;width:${w}"></div>`;
    return `<div class="mtna-cats">${[1, 2, 3, 4].map(() => `<div class="mtna-cat" style="cursor:default">${box(14, "60%")}${box(28, "30%")}</div>`).join("")}</div>
      <div class="mtna-card">${[1, 2, 3].map(() => `<div style="margin:6px 0 14px">${box(14, "35%")}<div style="height:8px"></div>${box(16, "80%")}</div>`).join("")}</div>`;
  }

  function mount(container, { api, token, onCount }) {
    if (!container) return null;
    injectCss();
    container.innerHTML = `
      <div class="mtna">
        <section class="mtna-head">
          <div class="mtna-head-top"><h2><i class="fa fa-triangle-exclamation" aria-hidden="true"></i>Needs Attention</h2><span class="mtna-total" aria-live="polite">—</span></div>
          <div class="mtna-note"><i class="fa fa-circle-info" aria-hidden="true"></i><span>Worked out live from your Group's records each time you open this page. An alert disappears by itself once the issue is resolved.</span></div>
        </section>
        <div class="mtna-body" aria-live="polite" aria-busy="true"></div>
      </div>`;
    const body = container.querySelector(".mtna-body");
    const totalEl = container.querySelector(".mtna-total");
    const state = { category: "", severity: "", search: "", page: 1 };
    let seq = 0;
    let searchTimer = null;
    let lastData = null;

    async function load({ keepSummary = false } = {}) {
      const mine = ++seq;
      if (!keepSummary || !lastData) body.innerHTML = skeleton();
      else {
        const l = body.querySelector(".mtna-list");
        if (l) l.style.opacity = ".5";
      }
      body.setAttribute("aria-busy", "true");
      const q = new URLSearchParams({ page: state.page, pageSize: 25 });
      if (state.category) q.set("category", state.category);
      if (state.severity) q.set("severity", state.severity);
      if (state.search) q.set("search", state.search);
      let res, data;
      try {
        res = await fetch(`${api}/master-trainer/needs-attention?${q}`, { headers: { Authorization: `Bearer ${token}` } });
        data = await res.json().catch(() => null);
      } catch {
        res = null;
      }
      if (mine !== seq) return;
      body.setAttribute("aria-busy", "false");
      if (res && res.status === 401) {
        window.location.href = "login.html";
        return;
      }
      if (!res || !res.ok || !data || !Array.isArray(data.items)) {
        totalEl.textContent = "—";
        if (onCount) onCount(null);
        body.innerHTML = `<div class="mtna-error" role="alert"><i class="fa fa-plug-circle-exclamation" aria-hidden="true"></i><p>${res ? "The alerts couldn't be loaded" : "Couldn't reach the server"}, so nothing is shown -- this does not mean there is nothing to check.</p><button type="button" class="mtna-retry">Try again</button></div>`;
        body.querySelector(".mtna-retry").addEventListener("click", () => load());
        return;
      }
      lastData = data;
      render(data);
    }

    function render(data) {
      const all = data.allTotal || 0;
      totalEl.textContent = data.noGroup ? "—" : `${plural(all, "item")}`;
      if (onCount) onCount(data.noGroup ? null : all);
      if (data.noGroup) {
        body.innerHTML = empty("fa-people-group", "", "You don't have a Group assigned yet.");
        return;
      }
      const rules = data.rules || {};
      const labels = Object.fromEntries(Object.entries(rules).map(([k, r]) => [k, r.label]));
      const cats = Object.keys(rules);
      const catTiles = `<div class="mtna-cats" role="group" aria-label="Filter by category">${cats
        .map((k) => {
          const c = CAT[k] || { icon: "fa-circle-exclamation", tone: "info" };
          return `<button type="button" class="mtna-cat" data-cat="${esc(k)}" aria-pressed="${state.category === k}">
            <span class="mtna-cat-top"><span class="mtna-ico ${c.tone}" aria-hidden="true"><i class="fa ${c.icon}"></i></span><span class="mtna-cat-label">${esc(labels[k])}</span></span>
            <span class="mtna-cat-value">${num((data.byCategory || {})[k])}</span>
            <span class="mtna-cat-rule">${esc(ruleText(k, rules[k]))}</span>
          </button>`;
        })
        .join("")}</div>`;

      if (!all) {
        body.innerHTML = `${catTiles}<div class="mtna-card">${empty("fa-circle-check", "Nothing needs attention right now", `Checked today (${fmtDate(data.today)}): no overdue assignments, low attendance, inactive Trainers or unmarked training activities in your Group.`, "ok")}</div>`;
        bindTiles();
        return;
      }
      const sev = data.counts || {};
      const from = data.total ? (data.page - 1) * data.pageSize + 1 : 0;
      const to = Math.min(data.page * data.pageSize, data.total);
      const chip = state.category ? `<span class="mtna-filter">${esc(labels[state.category])}<button type="button" class="mtna-clear" aria-label="Clear category filter">✕</button></span>` : "";
      data.items.forEach((i) => (i._today = data.today));
      body.innerHTML = `${catTiles}
        <section class="mtna-card" aria-label="Alerts">
          <div class="mtna-tools">
            <input type="search" class="mtna-search" placeholder="Search by name, ID or text" aria-label="Search alerts" maxlength="100" value="${esc(state.search)}">
            <select class="mtna-sevsel" aria-label="Severity">
              <option value="">All severities</option>
              ${["high", "medium", "low"].map((s) => `<option value="${s}" ${state.severity === s ? "selected" : ""}>${s[0].toUpperCase() + s.slice(1)} (${num(sev[s])})</option>`).join("")}
            </select>
            ${chip}
          </div>
          ${
            data.items.length
              ? `<ul class="mtna-list">${data.items.map((i) => itemHtml(i, labels)).join("")}</ul>
                 <div class="mtna-pager"><span>${num(from)}–${num(to)} of ${num(data.total)}${data.total !== all ? ` (filtered from ${num(all)})` : ""}</span><div><button type="button" class="mtna-prev" ${data.page <= 1 ? "disabled" : ""}>Previous</button><button type="button" class="mtna-next" ${data.page >= data.pages ? "disabled" : ""}>Next</button></div></div>`
              : empty("fa-magnifying-glass", "", "No alert matches these filters.")
          }
        </section>`;
      bindTiles();
      const clear = body.querySelector(".mtna-clear");
      if (clear) clear.addEventListener("click", () => { state.category = ""; state.page = 1; load({ keepSummary: true }); });
      body.querySelector(".mtna-sevsel").addEventListener("change", (e) => { state.severity = e.target.value; state.page = 1; load({ keepSummary: true }); });
      const search = body.querySelector(".mtna-search");
      search.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.search = search.value.trim();
          state.page = 1;
          load({ keepSummary: true }).then(() => {
            const again = body.querySelector(".mtna-search");
            if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
          });
        }, 300);
      });
      const prev = body.querySelector(".mtna-prev");
      const next = body.querySelector(".mtna-next");
      const scrollUp = () => { const t = body.querySelector(".mtna-card"); if (t) t.scrollIntoView({ block: "start", behavior: "smooth" }); };
      if (prev) prev.addEventListener("click", () => { state.page -= 1; load({ keepSummary: true }).then(scrollUp); });
      if (next) next.addEventListener("click", () => { state.page += 1; load({ keepSummary: true }).then(scrollUp); });
    }

    function bindTiles() {
      body.querySelectorAll(".mtna-cat[data-cat]").forEach((b) =>
        b.addEventListener("click", () => {
          state.category = state.category === b.dataset.cat ? "" : b.dataset.cat;
          state.page = 1;
          load({ keepSummary: true });
        })
      );
    }

    load();
    return { reload: () => load() };
  }

  window.MtNeedsAttention = { mount };
})();
