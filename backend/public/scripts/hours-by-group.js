// "Hours by Group" -- a trainer's own delivered hours, one line per Group
// (migration 044). Each Group is computed separately on the server and is
// never mixed with another; this only displays them.
//
// HoursByGroup.mount(container, { url, request }) -- url: the endpoint
// (without query), request: the page's apiRequest(path) helper.
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (Number(n) || 0).toFixed(2);
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  function presets() {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth(), 1);
    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const pFirst = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const pLast = new Date(now.getFullYear(), now.getMonth(), 0);
    return {
      month: { from: ymd(first), to: ymd(last), label: "This month" },
      last: { from: ymd(pFirst), to: ymd(pLast), label: "Last month" },
      all: { from: "", to: "", label: "All time" },
    };
  }

  function injectCss() {
    if (document.getElementById("hbg-css")) return;
    const st = document.createElement("style");
    st.id = "hbg-css";
    st.textContent = `
      .hbg-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; margin-bottom: 14px; }
      .hbg-controls .hbg-presets { display: flex; gap: 6px; flex-wrap: wrap; }
      .hbg-controls button { border: 1px solid var(--border); background: var(--surface); color: var(--text); border-radius: 999px; padding: 6px 12px; font: inherit; font-size: 12.5px; cursor: pointer; }
      .hbg-controls button[aria-pressed="true"] { background: var(--primary); border-color: var(--primary); color: #fff; }
      .hbg-controls label { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: var(--muted); font-weight: 600; margin: 0; }
      .hbg-controls input[type="date"] { padding: 6px 8px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 13px; background: var(--surface); color: var(--text); width: auto; margin: 0; }
      .hbg-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
      .hbg-card { border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; background: var(--surface); min-width: 0; }
      .hbg-card-head { margin: 0 0 8px; font-size: 15px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
      .hbg-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
      .hbg-table th, .hbg-table td { padding: 7px 4px; border-bottom: 1px solid var(--border-soft, var(--border)); }
      .hbg-table th { text-align: left; font-weight: 500; color: var(--muted); }
      .hbg-table td.hbg-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .hbg-table tfoot th, .hbg-table tfoot td { font-weight: 700; color: var(--text); border-top: 2px solid var(--border); border-bottom: 0; }
      .hbg-group { font-weight: 700; }
      .hbg-tag { display: inline-block; margin-left: 6px; font-size: 11px; font-weight: 600; color: var(--muted); background: var(--surface-2, rgba(0,0,0,.04)); border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; }
      .hbg-note { font-size: 12.5px; color: var(--muted); margin-top: 10px; line-height: 1.5; }
      .hbg-alert { background: var(--danger-bg, #fbeae8); color: var(--danger, #b3372e); border-radius: 10px; padding: 10px 12px; font-size: 13px; margin-bottom: 12px; font-weight: 600; }
      .hbg-empty { color: var(--muted); padding: 18px 0; text-align: center; }
      .hbg-warn { color: var(--danger, #b3372e); font-weight: 600; }
      .hbg-busy { opacity: .5; pointer-events: none; transition: opacity .15s; }
    `;
    document.head.appendChild(st);
  }

  // One separate card per Group, each with its own total. Groups are never
  // added together on screen: there is deliberately no "all Groups" total.
  function cards(s) {
    const types = s.hourTypes || [];
    const card = (name, tag, b) =>
      `<section class="hbg-card"><h4 class="hbg-card-head"><span class="hbg-group" dir="auto">${esc(name)}</span>${tag ? `<span class="hbg-tag">${esc(tag)}</span>` : ""}</h4>` +
      `<table class="hbg-table"><tbody>${types
        .map((t) => `<tr><th scope="row">${esc(t.label)}</th><td class="hbg-num">${fmt(b.byType[t.code])}</td></tr>`)
        .join("")}<tr><th scope="row">ToT training</th><td class="hbg-num">${fmt(b.totTrainingHours)}</td></tr></tbody>` +
      `<tfoot><tr><th scope="row">Total for ${esc(name)}</th><td class="hbg-num">${fmt(b.total)}</td></tr></tfoot></table></section>`;
    const list =
      s.groups.map((g) => card(g.groupName, g.leads ? "" : "not their Group", g)).join("") +
      (s.noGroup ? card("Trainees with no Group", "", s.noGroup) : "");
    return `<div class="hbg-cards">${list}</div>`;
  }

  function render(el, s) {
    injectCss();
    if (!s) {
      el.innerHTML = `<div class="hbg-empty">No hours to show.</div>`;
      return;
    }
    const alert = s.consistent
      ? ""
      : `<div class="hbg-alert" role="alert">These hours don't reconcile (an hour appears under two Groups). Don't use them for pay; contact support.</div>`;
    const empty = !s.groups.length && !s.noGroup;
    el.innerHTML =
      alert +
      (empty ? `<div class="hbg-empty">No hours in this period.</div>` : cards(s)) +
      `<div class="hbg-note">Each Group's hours are calculated and totalled separately and never added together: an hour counts in the Group of the trainee (or ToT) it was delivered to. A day with several trainers gives each one their own hours, whether they worked together or separately; a Group day counts once, not once per trainee. "ToT training" is training this trainer delivered to the Group's ToTs.${
        s.groups.some((g) => !g.leads) ? ` "not their Group": hours delivered to that Group as a guest or before a change of Group.` : ""
      }</div>`;
  }

  function mount(container, { url, request }) {
    if (!container || !url || typeof request !== "function") return;
    injectCss();
    const p = presets();
    container.innerHTML = `
      <div class="hbg-controls">
        <div class="hbg-presets" role="group" aria-label="Period">
          ${Object.entries(p).map(([k, v]) => `<button type="button" data-preset="${k}" aria-pressed="${k === "month"}">${esc(v.label)}</button>`).join("")}
        </div>
        <label>From<input type="date" class="hbg-from" value="${p.month.from}"></label>
        <label>To<input type="date" class="hbg-to" value="${p.month.to}"></label>
      </div>
      <div class="hbg-body" aria-live="polite"><div class="hbg-empty">Loading…</div></div>`;
    const body = container.querySelector(".hbg-body");
    const from = container.querySelector(".hbg-from");
    const to = container.querySelector(".hbg-to");
    let seq = 0;
    let timer = null;
    // A typed date is "complete" only with a 4-digit year from 1900: while
    // the year is being typed the field briefly holds 0002, 0020, 0202...
    // and each of those used to fire its own request.
    const typing = (v) => v && Number(v.slice(0, 4)) < 1900;
    // Same order as the date fields (the browser's own date format).
    const shown = (v) => { const [y, m, d] = v.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(); };
    async function load() {
      clearTimeout(timer);
      const mine = ++seq;
      if (typing(from.value) || typing(to.value)) return; // wait for the full date
      // From after To: say so here and don't ask the server (it would only
      // answer with an error, which left "Couldn't load the hours").
      if (from.value && to.value && from.value > to.value) {
        body.classList.remove("hbg-busy");
        body.innerHTML = `<div class="hbg-empty hbg-warn" role="alert">“From” (${esc(shown(from.value))}) is after “To” (${esc(shown(to.value))}). Pick a “To” date on or after “From”, or use a button above.</div>`;
        return;
      }
      // Keep the current figures on screen (dimmed) while the new period
      // loads, instead of blanking the card.
      if (body.querySelector(".hbg-cards")) body.classList.add("hbg-busy");
      else body.innerHTML = `<div class="hbg-empty">Loading…</div>`;
      const q = new URLSearchParams();
      if (from.value) q.set("from", from.value);
      if (to.value) q.set("to", to.value);
      const data = await request(`${url}${q.toString() ? "?" + q : ""}`);
      if (mine !== seq) return; // a newer request superseded this one
      body.classList.remove("hbg-busy");
      if (!data) {
        body.innerHTML = `<div class="hbg-empty">Couldn't load the hours.</div>`;
        return;
      }
      render(body, data);
    }
    container.querySelectorAll("[data-preset]").forEach((b) =>
      b.addEventListener("click", () => {
        const v = p[b.dataset.preset];
        from.value = v.from;
        to.value = v.to;
        container.querySelectorAll("[data-preset]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
        load();
      })
    );
    [from, to].forEach((i) =>
      i.addEventListener("change", () => {
        container.querySelectorAll("[data-preset]").forEach((x) => x.setAttribute("aria-pressed", "false"));
        // Typing a date fires a change per keystroke: load once it settles.
        clearTimeout(timer);
        timer = setTimeout(load, 450);
      })
    );
    load();
    // The caller reloads it after hours change (same period kept).
    return { reload: load };
  }

  window.HoursByGroup = { mount, render };
})();
