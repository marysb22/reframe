// "My Program Plan" -- a person's own progress on their Group's Program Plan
// (migration 053), on their own dashboard: a Trainee on theirs, a Trainer
// (ToT) on theirs. The Master Trainer sets what each of the 4 years requires
// (Insights -> Program Plan); the server works out the progress from the
// hours already logged (src/utils/programPlan.js), with the same numbers the
// Master Trainer sees for this person. Nothing is computed or saved here.
//
//   MyProgramPlan.mount(el, { endpoint })
//     endpoint: "/api/profile/program-plan"          (Trainee)
//               "/api/supervisor/program-plan/mine"   (Trainer / ToT)
//
// The box hides itself where there is nothing for this person (the site
// update isn't installed yet, or they aren't in a Group).
(function () {
  "use strict";

  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (Number(n) || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const pctText = (p) => (p == null ? "—" : `${Number(p).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`);
  const clamp = (p) => Math.max(0, Math.min(100, Number(p) || 0));
  const hoursText = (h) => `${num(h)} h`;
  const YEARS = 4;
  // Same labels and the same kind colours as the Master Trainer's Program Plan,
  // so both sides read the same.
  const STATUS = {
    completed: ["Completed", "mpp-s-done"],
    on_track: ["On pace", "mpp-s-ok"],
    behind: ["Behind", "mpp-s-late"],
    not_started: ["Not started", "mpp-s-wait"],
  };
  const KIND_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];

  function injectCss() {
    if (document.getElementById("mpp-css")) return;
    const st = document.createElement("style");
    st.id = "mpp-css";
    st.textContent = `
      .mpp { --mpp-ok: #008F80; --mpp-late: #D27A1E; --mpp-late-ink: #8A4E0F; --mpp-wait: #A3AEAB; color: var(--text); font-variant-numeric: tabular-nums; }
      .mpp [hidden] { display: none !important; }
      .mpp-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
      .mpp-head h3 { margin: 0; font-size: 14.5px; font-weight: 700; display: flex; align-items: center; gap: 9px; }
      .mpp-head h3 i { color: var(--primary); font-size: 13px; }
      .mpp-st { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 600; white-space: nowrap; }
      .mpp-st::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--mpp-ok); }
      .mpp-s-done { color: var(--text); } .mpp-s-done::before { background: var(--primary); }
      .mpp-s-ok { color: var(--mpp-ok); }
      .mpp-s-late { color: var(--mpp-late-ink); } .mpp-s-late::before { background: var(--mpp-late); }
      .mpp-s-wait { color: #7D8B88; } .mpp-s-wait::before { background: var(--mpp-wait); }
      .mpp-top { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); gap: 18px; align-items: start; }
      .mpp-total b { display: block; font-size: 30px; font-weight: 700; line-height: 1.1; letter-spacing: -.01em; }
      .mpp-total span { display: block; font-size: 12.5px; color: var(--muted); margin-top: 3px; }
      .mpp-bar { position: relative; height: 10px; border-radius: 999px; background: var(--border-soft, #eef2f1); margin-top: 12px; overflow: visible; }
      .mpp-bar > i { position: absolute; inset: 0 auto 0 0; width: var(--w); border-radius: 999px; background: var(--primary); }
      .mpp-bar > em { position: absolute; top: -4px; bottom: -4px; left: var(--x); width: 2px; margin-left: -1px; background: var(--text); border-radius: 2px; opacity: .55; }
      .mpp-legend { display: flex; gap: 6px 14px; flex-wrap: wrap; margin-top: 8px; font-size: 11.5px; color: var(--muted); }
      .mpp-legend span { display: inline-flex; align-items: center; gap: 6px; }
      .mpp-legend .mpp-sw { width: 10px; height: 10px; border-radius: 3px; background: var(--primary); }
      .mpp-legend .mpp-sw.mark { width: 2px; height: 12px; border-radius: 2px; background: var(--text); opacity: .55; }
      .mpp-todo { background: var(--surface-2, #fafbfa); border: 1px solid var(--border-soft, #eef2f1); border-radius: 14px; padding: 12px 14px; }
      .mpp-todo h4 { margin: 0 0 6px; font-size: 13px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
      .mpp-todo ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; }
      .mpp-todo li { display: flex; align-items: center; gap: 8px; font-size: 12.5px; }
      .mpp-todo li b { margin-left: auto; font-weight: 700; white-space: nowrap; }
      .mpp-todo.is-ok { background: rgba(46,125,120,.08); border-color: transparent; }
      .mpp-todo.is-ok h4 { margin: 0; }
      .mpp-todo.is-ok h4 i { color: var(--mpp-ok); }
      .mpp-kdot { width: 9px; height: 9px; border-radius: 50%; flex: none; display: inline-block; }
      .mpp-note { margin: 12px 0 0; font-size: 12px; color: var(--muted); display: flex; gap: 7px; align-items: flex-start; }
      .mpp-note i { margin-top: 2px; }
      .mpp-years { display: flex; flex-direction: column; margin-top: 16px; border-top: 1px solid var(--border-soft, #eef2f1); }
      .mpp-y { border-bottom: 1px solid var(--border-soft, #eef2f1); }
      .mpp-yh { width: 100%; display: flex; align-items: center; gap: 10px; padding: 11px 2px; border: 0; background: transparent; cursor: pointer; font: inherit; color: var(--text); text-align: left; }
      .mpp-yh:disabled { cursor: default; }
      .mpp-yh:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; border-radius: 8px; }
      .mpp-yh b { font-size: 13.5px; font-weight: 700; display: inline-flex; align-items: center; gap: 8px; }
      .mpp-now { font-size: 10.5px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--primary); background: rgba(46,125,120,.1); padding: 2px 7px; border-radius: 20px; }
      .mpp-ybar { flex: 1; height: 6px; border-radius: 999px; background: var(--border-soft, #eef2f1); position: relative; min-width: 40px; }
      .mpp-ybar i { position: absolute; inset: 0 auto 0 0; width: var(--w); border-radius: 999px; background: var(--primary); }
      .mpp-ypct { font-size: 12.5px; font-weight: 700; min-width: 52px; text-align: right; }
      .mpp-unset { font-size: 12px; color: var(--muted); margin-left: auto; }
      .mpp-chev { color: var(--muted); font-size: 11px; transition: transform .15s; }
      .mpp-y.is-open .mpp-chev { transform: rotate(180deg); }
      .mpp-yb { padding: 2px 2px 14px; display: flex; flex-direction: column; gap: 11px; }
      .mpp-req-t { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; font-size: 13px; }
      .mpp-req-t > span:first-child { min-width: 0; overflow-wrap: anywhere; }
      .mpp-req-t small { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--muted); margin-top: 2px; }
      .mpp-req-t > span:last-child { white-space: nowrap; font-weight: 600; font-size: 12.5px; }
      .mpp-line { height: 6px; border-radius: 999px; background: var(--border-soft, #eef2f1); margin-top: 6px; position: relative; overflow: hidden; }
      .mpp-line i { position: absolute; inset: 0 auto 0 0; width: var(--w); background: var(--primary); border-radius: 999px; }
      .mpp-line.is-full i { background: var(--mpp-ok); }
      .mpp-empty { text-align: center; padding: 14px 10px 8px; color: var(--muted); }
      .mpp-empty i { font-size: 20px; color: var(--faint, var(--muted)); display: block; margin-bottom: 8px; }
      .mpp-empty strong { display: block; color: var(--text); font-size: 13.5px; margin-bottom: 3px; }
      .mpp-empty span { font-size: 12.5px; }
      @media (max-width: 720px) { .mpp-top { grid-template-columns: 1fr; } }
      @media (prefers-reduced-motion: reduce) { .mpp-chev { transition: none; } }`;
    document.head.appendChild(st);
  }

  function token() { return localStorage.getItem("token") || localStorage.getItem("reframe_token") || ""; }

  function mount(el, opts = {}) {
    if (!el || el._mpp) return el && el._mpp;
    if (!opts.endpoint) return null;
    injectCss();
    el.style.display = "none"; // shown once there is something for this person
    el.classList.add("mpp");
    const st = { data: null, error: null, open: new Set(), seq: 0 };

    const kindsOf = () => (st.data && st.data.hourKinds) || [];
    const kindLabel = (code) => {
      const k = kindsOf().find((x) => x.code === code);
      return k ? k.label + (k.active === false ? " (no longer used)" : "") : code;
    };
    const kindColor = (code) => {
      const i = kindsOf().findIndex((x) => x.code === code);
      return KIND_COLORS[(i < 0 ? 0 : i) % KIND_COLORS.length];
    };
    const kdot = (code) => `<span class="mpp-kdot" style="background:${kindColor(code)}" aria-hidden="true"></span>`;
    const sameName = (title, code) => String(title || "").trim().toLocaleLowerCase() === String(kindLabel(code)).trim().toLocaleLowerCase();

    async function load() {
      const seq = ++st.seq;
      try {
        const res = await fetch(`${window.API_BASE || ""}${opts.endpoint}`, { headers: { Authorization: "Bearer " + token() }, cache: "no-store" });
        // 401/403: this account has no plan of its own here (the page itself
        // handles signing in), so the box simply stays hidden.
        if (res.status === 401 || res.status === 403) {
          if (seq !== st.seq) return;
          st.data = { supported: false };
          st.error = null;
          return render();
        }
        if (!res.ok) throw new Error("Couldn't load your Program Plan.");
        const data = await res.json();
        if (seq !== st.seq) return;
        st.data = data;
        st.error = null;
        // The year the person is in opens by itself (Year 1 before the start
        // or without a start date; the last year once the 4 years are over).
        if (!st.open.size && data && data.planned) {
          const y = data.currentYear == null || data.currentYear < 1 ? 1 : Math.min(data.currentYear, YEARS);
          st.open.add(y);
        }
      } catch (err) {
        if (seq !== st.seq) return;
        st.error = err.message;
      }
      render();
    }

    function shell(inner, statusHtml) {
      return `<div class="mpp-head"><h3><i class="fa fa-route"></i>My Program Plan</h3>${statusHtml || ""}</div>${inner}`;
    }

    function render() {
      const d = st.data;
      if (st.error && !d) {
        el.style.display = "";
        el.innerHTML = shell(`<div class="mpp-empty"><i class="fa fa-triangle-exclamation"></i><strong>${esc(st.error)}</strong></div>`);
        return;
      }
      if (!d || d.supported === false || d.noGroup) { el.style.display = "none"; el.innerHTML = ""; return; }
      el.style.display = "";
      if (!d.planned) {
        el.innerHTML = shell(`<div class="mpp-empty"><i class="fa fa-route"></i><strong>Your Program Plan isn't set yet</strong><span>Your Master Trainer sets what each year of the program requires. Your progress will show here.</span></div>`);
        return;
      }

      const [lbl, cls] = STATUS[d.status] || ["", ""];
      const statusHtml = lbl ? `<span class="mpp-st ${cls}">${lbl}</span>` : "";
      const cy = d.currentYear;
      const where = cy == null
        ? (d.startDate ? "" : "No training start date yet")
        : cy < 1 ? "Your training hasn't started yet"
        : cy > YEARS ? "Past Year 4"
        : `You're in Year ${cy} of ${YEARS}`;

      const need = d.need;
      const scope = need && need.year ? `Year ${need.year}` : "the plan";
      const todo = need && need.set
        ? need.hours
          ? `<div class="mpp-todo"><h4>Still needed to finish ${scope}: ${hoursText(need.hours)}</h4><ul>${need.byKind.map((k) => `<li>${kdot(k.hourKind)}<span dir="auto">${esc(kindLabel(k.hourKind))}</span><b>${hoursText(k.hours)}</b></li>`).join("")}</ul></div>`
          : `<div class="mpp-todo is-ok"><h4><i class="fa fa-circle-check"></i>${need.year ? `Year ${need.year}` : "The whole plan"} is complete</h4></div>`
        : need && need.year
          ? `<div class="mpp-todo"><h4>Year ${need.year} isn't set yet</h4><ul><li>Your Master Trainer hasn't added this year's requirements.</li></ul></div>`
          : "";

      const exp = d.expectedPct;
      const top = `<div class="mpp-top">
          <div class="mpp-total">
            <b>${pctText(d.overallPct)}</b>
            <span>of the whole plan done${where ? ` &middot; ${esc(where)}` : ""}</span>
            <div class="mpp-bar" role="img" aria-label="${esc(`${pctText(d.overallPct)} done${exp != null ? `, ${pctText(exp)} expected by now` : ""}`)}">
              <i style="--w:${clamp(d.overallPct)}%"></i>${exp != null ? `<em style="--x:${clamp(exp)}%"></em>` : ""}
            </div>
            <div class="mpp-legend"><span><span class="mpp-sw"></span>Done</span>${exp != null ? `<span><span class="mpp-sw mark"></span>Expected by now: ${pctText(exp)}</span>` : ""}</div>
          </div>
          ${todo}
        </div>`;

      const noStart = !d.startDate
        ? `<p class="mpp-note"><i class="fa fa-circle-info"></i><span>Your training start date isn't set yet, so all your hours count in Year 1. If this looks wrong, please tell your Master Trainer.</span></p>`
        : "";

      const years = `<div class="mpp-years">${(d.years || []).map((y) => {
        const open = y.set && st.open.has(y.year);
        const isNow = cy === y.year;
        return `<div class="mpp-y${open ? " is-open" : ""}">
          <button type="button" class="mpp-yh" data-mpp-year="${Number(y.year)}" ${y.set ? `aria-expanded="${open}" aria-controls="mpp-y${Number(y.year)}-${el._mppId}"` : "disabled"}>
            <b>Year ${Number(y.year)}${isNow ? ' <span class="mpp-now">Now</span>' : ""}</b>
            ${y.set
              ? `<span class="mpp-ybar" aria-hidden="true"><i style="--w:${clamp(y.pct)}%"></i></span><span class="mpp-ypct">${pctText(y.pct)}</span><i class="fa fa-chevron-down mpp-chev" aria-hidden="true"></i>`
              : '<span class="mpp-unset">Not set yet</span>'}
          </button>
          ${y.set ? `<div class="mpp-yb" id="mpp-y${Number(y.year)}-${el._mppId}"${open ? "" : " hidden"}>${y.items.map((it) => {
            const w = it.required > 0 ? clamp((it.done / it.required) * 100) : 0;
            return `<div class="mpp-req">
              <div class="mpp-req-t"><span><span dir="auto">${esc(it.title)}</span>${sameName(it.title, it.hourKind) ? "" : `<small>${kdot(it.hourKind)}<span dir="auto">${esc(kindLabel(it.hourKind))}</span></small>`}</span><span>${num(it.done)} / ${num(it.required)} h</span></div>
              <div class="mpp-line${w >= 100 ? " is-full" : ""}" role="img" aria-label="${esc(`${num(it.done)} of ${num(it.required)} hours`)}"><i style="--w:${w}%"></i></div>
            </div>`;
          }).join("")}</div>` : ""}
        </div>`;
      }).join("")}</div>`;

      el.innerHTML = shell(top + noStart + years, statusHtml);
    }

    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-mpp-year]");
      if (!b || !el.contains(b) || b.disabled) return;
      const y = Number(b.dataset.mppYear);
      st.open.has(y) ? st.open.delete(y) : st.open.add(y);
      render();
      const again = el.querySelector(`[data-mpp-year="${y}"]`);
      if (again) again.focus({ preventScroll: true });
    });

    el._mppId = Math.random().toString(36).slice(2, 8);
    el._mpp = { reload: load };
    load();
    return el._mpp;
  }

  window.MyProgramPlan = { mount };
})();
