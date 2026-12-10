// Master Trainer -> Insights -> Milestones (view only).
//
// Renders GET /api/master-trainer/milestones (src/utils/mtMilestones.js):
// the five Admin-defined stages with completed / in progress / not started,
// a summary, and one page of trainees at a time. Nothing is computed here.
//
// MtMilestones.mount(container, { api, token })
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (Number(n) || 0).toLocaleString("en-US");
  const pctText = (p) => (p == null ? "—" : `${Number(p).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`);
  const share = (a, b) => (b > 0 ? (a / b) * 100 : 0);
  const fmtDate = (v) => {
    if (!v) return "";
    const d = new Date(String(v).replace(" ", "T"));
    return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  };
  const C = { completed: "var(--success, #1D7A4C)", in_progress: "var(--info, #2563a8)", not_started: "var(--border, #E4E9E7)" };
  const LABEL = { completed: "Completed", in_progress: "In progress", not_started: "Not started" };

  function injectCss() {
    if (document.getElementById("mtm-css")) return;
    const st = document.createElement("style");
    st.id = "mtm-css";
    st.textContent = `
      .mtm, .mtm-body { display: flex; flex-direction: column; gap: 18px; }
      .mtm-head { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 22px 24px; }
      .mtm-head h2 { margin: 0; font-size: 19px; display: flex; align-items: center; gap: 10px; }
      .mtm-head h2 i { color: var(--primary); }
      .mtm-note { margin-top: 10px; font-size: 13px; color: var(--muted); display: flex; gap: 8px; align-items: flex-start; line-height: 1.5; }
      .mtm-note i { margin-top: 3px; color: var(--primary); }
      .mtm-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
      .mtm-kpi { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-md, 14px); box-shadow: var(--shadow-card); padding: 16px 18px; min-width: 0; }
      .mtm-kpi-label { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
      .mtm-kpi-value { font-size: 28px; font-weight: 800; color: var(--text); margin-top: 6px; line-height: 1.1; font-variant-numeric: tabular-nums; }
      .mtm-kpi-sub { font-size: 12.5px; color: var(--muted); margin-top: 4px; }
      .mtm-stages { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 14px; }
      .mtm-stage { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-md, 14px); box-shadow: var(--shadow-card); padding: 16px; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
      .mtm-stage-top { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .mtm-step { flex: none; width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 13px; background: var(--surface-2); color: var(--primary); border: 1px solid var(--border); }
      .mtm-stage h3 { margin: 0; font-size: 14.5px; line-height: 1.3; overflow-wrap: anywhere; }
      .mtm-stage-pct { font-size: 26px; font-weight: 800; font-variant-numeric: tabular-nums; color: var(--text); }
      .mtm-stage-sub { font-size: 12.5px; color: var(--muted); }
      .mtm-bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: var(--border-soft, #eef2f1); }
      .mtm-bar span { display: block; height: 100%; }
      .mtm-counts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; }
      .mtm-counts li { display: flex; align-items: center; gap: 7px; }
      .mtm-counts b { margin-left: auto; font-variant-numeric: tabular-nums; }
      .mtm-counts button { all: unset; cursor: pointer; display: flex; align-items: center; gap: 7px; width: 100%; border-radius: 6px; }
      .mtm-counts button:hover span.mtm-lbl, .mtm-counts button:focus-visible span.mtm-lbl { text-decoration: underline; }
      .mtm-counts button:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .mtm-dot { width: 9px; height: 9px; border-radius: 3px; flex: none; border: 1px solid rgba(0,0,0,.06); }
      .mtm-card { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 20px 22px; min-width: 0; }
      .mtm-card h3 { margin: 0 0 4px; font-size: 15.5px; display: flex; align-items: center; gap: 9px; }
      .mtm-card h3 i { color: var(--primary); }
      .mtm-tools { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 12px 0; }
      .mtm-tools input[type="search"] { flex: 1 1 220px; min-width: 0; margin: 0; padding: 9px 12px; border: 1px solid var(--border); border-radius: 10px; font: inherit; font-size: 13.5px; background: var(--surface); color: var(--text); }
      .mtm-filter { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 5px 6px 5px 12px; }
      .mtm-filter button { margin: 0; width: auto; border: 0; background: var(--surface); border-radius: 999px; padding: 3px 9px; font: inherit; font-size: 12px; cursor: pointer; }
      .mtm-table-wrap { overflow-x: auto; }
      .mtm-table { width: 100%; border-collapse: collapse; font-size: 13.5px; table-layout: fixed; }
      .mtm-table th.c { width: 46px; }
      .mtm-table th.mtm-progcol { width: 150px; }
      .mtm-table td:first-child, .mtm-table th:first-child { white-space: normal; overflow-wrap: anywhere; word-break: break-word; } /* the page sets nowrap on every cell */
      .mtm-name { white-space: normal; }
      .mtm-table th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 700; padding: 8px; border-bottom: 1px solid var(--border); white-space: nowrap; }
      .mtm-table th.c, .mtm-table td.c { text-align: center; }
      .mtm-table td { padding: 9px 8px; border-bottom: 1px solid var(--border-soft, var(--border)); vertical-align: middle; }
      .mtm-name { font-weight: 600; overflow-wrap: anywhere; }
      .mtm-code { display: block; font-size: 11.5px; color: var(--muted); }
      .mtm-tag { display: inline-block; margin-left: 6px; font-size: 10.5px; font-weight: 600; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 7px; vertical-align: middle; }
      .mtm-st { display: inline-grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; font-size: 11px; }
      .mtm-st.completed { background: var(--success-bg, #e4f5ea); color: var(--success); }
      .mtm-st.in_progress { background: var(--info-bg, #e8f1fb); color: var(--info); }
      .mtm-st.not_started { background: var(--surface-2); color: var(--faint, #8b9997); border: 1px solid var(--border); }
      .mtm-prog { display: flex; align-items: center; gap: 8px; min-width: 96px; }
      .mtm-prog .mtm-bar { flex: 1; height: 6px; }
      .mtm-prog b { font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .mtm-pager { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-top: 12px; font-size: 12.5px; color: var(--muted); }
      .mtm-pager div { display: flex; gap: 6px; }
      .mtm-pager button { margin: 0; width: auto; border: 1px solid var(--border); background: var(--surface); color: var(--text); padding: 6px 12px; border-radius: 9px; font: inherit; font-size: 12.5px; cursor: pointer; }
      .mtm-pager button[disabled] { opacity: .45; cursor: default; }
      .mtm-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--muted); margin-top: 6px; }
      .mtm-legend span { display: inline-flex; align-items: center; gap: 6px; }
      .mtm-empty { text-align: center; color: var(--muted); font-size: 13.5px; padding: 28px 10px; }
      .mtm-empty i { display: block; font-size: 22px; margin-bottom: 8px; color: var(--faint, var(--muted)); }
      .mtm-error { text-align: center; padding: 30px 16px; background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); }
      .mtm-error p { color: var(--danger); font-weight: 600; margin: 0 0 12px; }
      .mtm-error button { width: auto; margin: 0; border: 1px solid var(--border); background: var(--surface); padding: 8px 16px; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; }
      .mtm-skel { background: linear-gradient(90deg, var(--border-soft, #eef2f1) 0%, var(--surface-2, #fafbfa) 50%, var(--border-soft, #eef2f1) 100%); background-size: 200% 100%; animation: mtm-shimmer 1.2s ease-in-out infinite; border-radius: 10px; }
      @keyframes mtm-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
      @media (prefers-reduced-motion: reduce) { .mtm-skel { animation: none; } }
      .mtm-sr { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
      @media (max-width: 1200px) { .mtm-stages { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
      @media (max-width: 900px) { .mtm-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } .mtm-stages { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @media (max-width: 560px) {
        .mtm-head, .mtm-card { padding: 16px; border-radius: 16px; }
        .mtm-kpis { gap: 10px; }
        .mtm-kpi { padding: 12px 14px; }
        .mtm-kpi-value { font-size: 22px; }
        .mtm-stages { grid-template-columns: minmax(0, 1fr); gap: 10px; }
        .mtm-table .mtm-stagecol { display: none; }
        .mtm-table th.mtm-progcol { width: 96px; }
        .mtm-prog { min-width: 0; }
      }
    `;
    document.head.appendChild(st);
  }

  const empty = (icon, text) => `<div class="mtm-empty"><i class="fa ${icon}" aria-hidden="true"></i>${esc(text)}</div>`;
  const ICON = { completed: "fa-check", in_progress: "fa-hourglass-half", not_started: "fa-minus" };

  function bar(parts, total, label) {
    return `<div class="mtm-bar" role="img" aria-label="${esc(label)}: ${parts.map((p) => `${p.label} ${p.value}`).join(", ")}">${parts
      .filter((p) => p.value > 0)
      .map((p) => `<span style="width:${share(p.value, total)}%;background:${p.color}"></span>`)
      .join("")}</div>`;
  }

  function stageCard(s, i) {
    const parts = [
      { key: "completed", label: "Completed", value: s.completed, color: C.completed },
      { key: "in_progress", label: "In progress", value: s.inProgress, color: C.in_progress },
      { key: "not_started", label: "Not started", value: s.notStarted, color: C.not_started },
    ];
    return `<section class="mtm-stage" aria-labelledby="mtmStage${s.id}">
      <div class="mtm-stage-top"><span class="mtm-step" aria-hidden="true">${i + 1}</span><h3 id="mtmStage${s.id}" dir="auto">${esc(s.nameEn)}</h3></div>
      <div><div class="mtm-stage-pct">${pctText(s.completionPct)}</div>
        <div class="mtm-stage-sub">${num(s.completed)} of ${num(s.traineeCount)} counted trainee${s.traineeCount === 1 ? "" : "s"} completed</div></div>
      ${bar(parts, s.traineeCount, s.nameEn)}
      <ul class="mtm-counts">${parts
        .map(
          (p) => `<li><button type="button" data-stage="${s.id}" data-status="${p.key}" title="Show these trainees"><span class="mtm-dot" style="background:${p.color}"></span><span class="mtm-lbl">${p.label}</span><b>${num(p.value)}</b></button></li>`
        )
        .join("")}</ul>
      ${s.lastCompletedAt ? `<div class="mtm-stage-sub">Last completed ${esc(fmtDate(s.lastCompletedAt))}</div>` : ""}
    </section>`;
  }

  function traineeRows(data) {
    const stages = data.stages;
    if (!data.trainees.items.length) return "";
    return data.trainees.items
      .map((t) => {
        const tags = [];
        if (t.countsTowardProgress === false) tags.push(`${t.lifecycleStatus} · not counted`);
        else if (t.lifecycleStatus && t.lifecycleStatus !== "active" && t.lifecycleStatus !== "in_progress") tags.push(t.lifecycleStatus.replace("_", " "));
        if (!t.accountActive) tags.push("account suspended");
        return `<tr>
        <td><span class="mtm-name" dir="auto">${esc(t.fullName)}</span>${tags.map((x) => `<span class="mtm-tag">${esc(x)}</span>`).join("")}<span class="mtm-code">${esc(t.memberCode || "")}</span></td>
        ${stages
          .map((s) => {
            const v = t.stages[s.id] || { status: "not_started" };
            const when = v.completedAt ? ` on ${fmtDate(v.completedAt)}` : "";
            return `<td class="c mtm-stagecol"><span class="mtm-st ${v.status}" title="${esc(s.nameEn)}: ${LABEL[v.status]}${esc(when)}"><i class="fa ${ICON[v.status]}" aria-hidden="true"></i><span class="mtm-sr">${esc(s.nameEn)}: ${LABEL[v.status]}${esc(when)}</span></span></td>`;
          })
          .join("")}
        <td><div class="mtm-prog"><div class="mtm-bar" aria-hidden="true"><span style="width:${t.completionPct || 0}%;background:${C.completed}"></span></div><b>${t.completedStages}/${stages.length}</b></div></td>
      </tr>`;
      })
      .join("");
  }

  // Who counts toward the percentages, and who is listed but left out
  // (withdrawn / inactive trainees -- their progress is kept).
  function excludedText(s) {
    const ex = s.excluded || { inactive: 0, withdrawn: 0 };
    const out = ex.inactive + ex.withdrawn;
    if (!out) return `all trainees in your Group · ${num(s.stageCount)} stages`;
    return `not counted: ${num(ex.inactive)} inactive · ${num(ex.withdrawn)} withdrawn`;
  }

  function skeleton() {
    const box = (h) => `<div class="mtm-skel" style="height:${h}px"></div>`;
    return `<div class="mtm-kpis">${[1, 2, 3, 4].map(() => `<div class="mtm-kpi">${box(12)}<div style="height:10px"></div>${box(26)}</div>`).join("")}</div>
      <div class="mtm-stages">${[1, 2, 3, 4, 5].map(() => `<div class="mtm-stage">${box(18)}${box(30)}${box(10)}</div>`).join("")}</div>`;
  }

  function mount(container, { api, token }) {
    if (!container) return null;
    injectCss();
    container.innerHTML = `
      <div class="mtm">
        <section class="mtm-head">
          <h2><i class="fa fa-flag-checkered" aria-hidden="true"></i>Training Milestones</h2>
          <div class="mtm-note"><i class="fa fa-eye" aria-hidden="true"></i><span>View only. Trainers (ToT) mark each trainee's progress from their own dashboard; the stages themselves are defined by Admin.</span></div>
        </section>
        <div class="mtm-body" aria-live="polite" aria-busy="true"></div>
      </div>`;
    const body = container.querySelector(".mtm-body");
    const state = { search: "", page: 1, stageId: null, status: null };
    let seq = 0;
    let searchTimer = null;
    let lastData = null;

    async function load({ keepSummary = false } = {}) {
      const mine = ++seq;
      if (!keepSummary || !lastData) body.innerHTML = skeleton();
      else {
        const tb = body.querySelector(".mtm-table tbody");
        if (tb) tb.style.opacity = ".5";
      }
      body.setAttribute("aria-busy", "true");
      const q = new URLSearchParams({ page: state.page, pageSize: 25 });
      if (state.search) q.set("search", state.search);
      if (state.stageId && state.status) {
        q.set("stageId", state.stageId);
        q.set("status", state.status);
      }
      let res, data;
      try {
        res = await fetch(`${api}/master-trainer/milestones?${q}`, { headers: { Authorization: `Bearer ${token}` } });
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
      if (!res || !res.ok || !data) {
        body.innerHTML = `<div class="mtm-error" role="alert"><p>${res ? "The milestones couldn't be loaded" : "Couldn't reach the server"}, so no figures are shown. Please try again.</p><button type="button" class="mtm-retry">Try again</button></div>`;
        body.querySelector(".mtm-retry").addEventListener("click", () => load());
        return;
      }
      lastData = data;
      render(data);
    }

    function render(data) {
      if (data.noGroup) {
        body.innerHTML = empty("fa-people-group", "You don't have a Group assigned yet.");
        return;
      }
      if (!data.stages.length) {
        body.innerHTML = empty("fa-flag-checkered", "No milestone stages have been defined by Admin yet.");
        return;
      }
      const s = data.summary;
      const allTrainees = s.allTrainees != null ? s.allTrainees : s.traineeCount;
      const filterStage = state.stageId ? data.stages.find((x) => x.id === state.stageId) : null;
      const filterChip = filterStage
        ? `<span class="mtm-filter">${esc(LABEL[state.status])} · <span dir="auto">${esc(filterStage.nameEn)}</span><button type="button" class="mtm-clear" aria-label="Clear filter">✕</button></span>`
        : "";
      const t = data.trainees;
      const from = t.total ? (t.page - 1) * t.pageSize + 1 : 0;
      const to = Math.min(t.page * t.pageSize, t.total);
      body.innerHTML = `
        <div class="mtm-kpis">
          <div class="mtm-kpi"><div class="mtm-kpi-label">Counted trainees</div><div class="mtm-kpi-value">${num(s.traineeCount)}</div><div class="mtm-kpi-sub">${excludedText(s)}</div></div>
          <div class="mtm-kpi"><div class="mtm-kpi-label">All stages completed</div><div class="mtm-kpi-value">${num(s.allCompleted)}</div><div class="mtm-kpi-sub">${s.traineeCount ? pctText(Math.round(share(s.allCompleted, s.traineeCount) * 10) / 10) + " of counted trainees" : "—"}</div></div>
          <div class="mtm-kpi"><div class="mtm-kpi-label">In progress</div><div class="mtm-kpi-value">${num(s.inProgress)}</div><div class="mtm-kpi-sub">${num(s.notStarted)} not started yet</div></div>
          <div class="mtm-kpi"><div class="mtm-kpi-label">Overall completion</div><div class="mtm-kpi-value">${pctText(s.overallCompletionPct)}</div><div class="mtm-kpi-sub">${s.lastUpdatedAt ? "Last update " + esc(fmtDate(s.lastUpdatedAt)) : "No progress recorded yet"}</div></div>
        </div>
        ${
          s.traineeCount
            ? `<div class="mtm-stages">${data.stages.map(stageCard).join("")}</div>`
            : allTrainees
              ? empty("fa-user-slash", `None of your Group's ${num(allTrainees)} trainees count toward the percentages right now (${num(s.excluded.inactive)} inactive, ${num(s.excluded.withdrawn)} withdrawn). They are listed below with their progress, which is kept.`)
              : empty("fa-user-graduate", "No trainees in your Group yet.")
        }
        ${
          allTrainees
            ? `<section class="mtm-card" aria-labelledby="mtmTraineesTitle">
          <h3 id="mtmTraineesTitle"><i class="fa fa-user-graduate" aria-hidden="true"></i>Trainees</h3>
          <div class="mtm-legend"><span><span class="mtm-st completed"><i class="fa fa-check" aria-hidden="true"></i></span>Completed</span><span><span class="mtm-st in_progress"><i class="fa fa-hourglass-half" aria-hidden="true"></i></span>In progress</span><span><span class="mtm-st not_started"><i class="fa fa-minus" aria-hidden="true"></i></span>Not started</span></div>
          <div class="mtm-tools">
            <input type="search" class="mtm-search" placeholder="Search a trainee by name or ID" aria-label="Search trainees" value="${esc(state.search)}">
            ${filterChip}
          </div>
          ${
            t.items.length
              ? `<div class="mtm-table-wrap"><table class="mtm-table">
            <thead><tr><th scope="col">Trainee</th>${data.stages.map((x, i) => `<th scope="col" class="c mtm-stagecol" title="${esc(x.nameEn)}">${i + 1}<span class="mtm-sr"> ${esc(x.nameEn)}</span></th>`).join("")}<th scope="col" class="mtm-progcol">Progress</th></tr></thead>
            <tbody>${traineeRows(data)}</tbody></table></div>
            <div class="mtm-pager"><span>${num(from)}–${num(to)} of ${num(t.total)}</span><div><button type="button" class="mtm-prev" ${t.page <= 1 ? "disabled" : ""}>Previous</button><button type="button" class="mtm-next" ${t.page >= t.pages ? "disabled" : ""}>Next</button></div></div>`
              : empty("fa-magnifying-glass", "No trainee matches.")
          }
        </section>`
            : ""
        }`;
      body.querySelectorAll(".mtm-counts button").forEach((b) =>
        b.addEventListener("click", () => {
          state.stageId = Number(b.dataset.stage);
          state.status = b.dataset.status;
          state.page = 1;
          load({ keepSummary: true }).then(() => {
            const card = body.querySelector("#mtmTraineesTitle");
            if (card) card.scrollIntoView({ block: "start", behavior: "smooth" });
          });
        })
      );
      const clear = body.querySelector(".mtm-clear");
      if (clear) clear.addEventListener("click", () => { state.stageId = null; state.status = null; state.page = 1; load({ keepSummary: true }); });
      const search = body.querySelector(".mtm-search");
      if (search) {
        search.addEventListener("input", () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => {
            state.search = search.value.trim();
            state.page = 1;
            load({ keepSummary: true }).then(() => {
              const again = body.querySelector(".mtm-search");
              if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
            });
          }, 300);
        });
      }
      const prev = body.querySelector(".mtm-prev");
      const next = body.querySelector(".mtm-next");
      if (prev) prev.addEventListener("click", () => { state.page -= 1; load({ keepSummary: true }); });
      if (next) next.addEventListener("click", () => { state.page += 1; load({ keepSummary: true }); });
    }

    load();
    return { reload: () => load() };
  }

  window.MtMilestones = { mount };
})();
