// "Your activity" -- the account's own activity log, shown in Settings on
// every dashboard (trainee, ToT, Master Trainer, admin, designer). Sign-ins
// with the device used, security changes, and the work done, grouped by
// day like a phone's account-activity page. Data: GET /api/profile/activity-log.
//
//   ActivityLog.mount(document.getElementById("activityLog"))
//
// Loads only when the card is first scrolled into view (Settings is rarely
// opened), then 30 entries at a time with "Show more".
(function () {
  "use strict";

  const TABS = [
    { key: "all", label: "All activity" },
    { key: "signins", label: "Sign-ins & security" },
    { key: "changes", label: "Changes" },
  ];
  const DEVICE_ICON = { mobile: "fa-mobile-screen", tablet: "fa-tablet-screen-button", desktop: "fa-display" };

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /** "YYYY-MM-DD HH:MM:SS" as the wall-clock time it was stored in (no shift). */
  function parseAt(v) {
    if (!v) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(v));
    if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    const d = new Date(v);
    return isNaN(d) ? null : d;
  }
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  function dayLabel(d) {
    const today = new Date();
    const y = new Date(today); y.setDate(today.getDate() - 1);
    if (dayKey(d) === dayKey(today)) return "Today";
    if (dayKey(d) === dayKey(y)) return "Yesterday";
    const sameYear = d.getFullYear() === today.getFullYear();
    return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
  }
  const timeLabel = (d) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

  function token() { return localStorage.getItem("token") || localStorage.getItem("reframe_token") || ""; }
  async function fetchPage(type, before) {
    const q = new URLSearchParams({ type });
    if (before) q.set("before", before);
    const res = await fetch(`${window.API_BASE || ""}/api/profile/activity-log?${q}`, { headers: { Authorization: "Bearer " + token() }, cache: "no-store" });
    if (!res.ok) throw new Error(res.status === 401 ? "Your session has ended. Please sign in again." : "Couldn't load your activity.");
    return res.json();
  }

  function rowHtml(it) {
    const d = parseAt(it.at);
    let sub = "";
    if (it.kind === "signin" && it.device) {
      sub = `<span class="al-sub"><i class="fa-solid ${DEVICE_ICON[it.device.type] || DEVICE_ICON.desktop}" aria-hidden="true"></i>${esc(it.device.name)}</span>`;
    } else if (it.subject) {
      sub = `<span class="al-sub" dir="auto">${esc(it.subject)}</span>`;
    }
    return `<li class="al-row al-${esc(it.kind)}">
      <span class="al-ic" aria-hidden="true"><i class="fa-solid ${esc(it.icon || "fa-circle-dot")}"></i></span>
      <div class="al-main">
        <span class="al-text">${esc(it.text)}${it.current ? '<span class="al-now">This device</span>' : ""}</span>
        ${sub}
      </div>
      <time class="al-time" datetime="${esc(it.at)}">${d ? esc(timeLabel(d)) : ""}</time>
    </li>`;
  }

  function listHtml(items) {
    let html = "";
    let open = null;
    for (const it of items) {
      const d = parseAt(it.at);
      const k = d ? dayKey(d) : "unknown";
      if (k !== open) {
        if (open !== null) html += "</ul></section>";
        html += `<section class="al-day"><h3 class="al-day-h">${d ? esc(dayLabel(d)) : "Earlier"}</h3><ul class="al-list">`;
        open = k;
      }
      html += rowHtml(it);
    }
    if (open !== null) html += "</ul></section>";
    return html;
  }

  function mount(el) {
    if (!el || el._al) return;
    const st = (el._al = { type: "all", items: [], next: null, loading: false, loaded: false, error: null });
    el.classList.add("al-card");
    el.innerHTML = `
      <div class="al-head">
        <div class="al-title">
          <span class="al-title-ic" aria-hidden="true"><i class="fa-solid fa-clock-rotate-left"></i></span>
          <div><h2>Your activity</h2><p>Sign-ins to your account and the changes you made, newest first.</p></div>
        </div>
        <div class="al-tabs" role="tablist" aria-label="Show">
          ${TABS.map((t) => `<button type="button" role="tab" data-al-tab="${t.key}" aria-selected="${t.key === "all"}">${esc(t.label)}</button>`).join("")}
        </div>
      </div>
      <div class="al-note" data-al-note hidden>
        <i class="fa-solid fa-shield-halved" aria-hidden="true"></i>
        <span>Don't recognize a sign-in? <button type="button" class="al-link" data-al-pw>Change your password</button> right away.</span>
      </div>
      <div class="al-body" data-al-body aria-live="polite"></div>
      <div class="al-foot" data-al-foot></div>`;
    const body = el.querySelector("[data-al-body]");
    const foot = el.querySelector("[data-al-foot]");

    function paint() {
      el.querySelectorAll("[data-al-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.alTab === st.type)));
      el.querySelector("[data-al-note]").hidden = st.type !== "signins";
      if (st.error && !st.items.length) {
        body.innerHTML = `<div class="al-empty"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i><b>${esc(st.error)}</b><button type="button" class="al-more" data-al-retry>Try again</button></div>`;
        foot.innerHTML = "";
        return;
      }
      if (!st.loaded) {
        body.innerHTML = `<ul class="al-list al-skel" aria-hidden="true">${"<li><span></span><span></span></li>".repeat(5)}</ul>`;
        foot.innerHTML = "";
        return;
      }
      if (!st.items.length) {
        const msg = st.type === "signins" ? "No sign-ins recorded yet" : st.type === "changes" ? "You haven't made any changes yet" : "No activity yet";
        body.innerHTML = `<div class="al-empty"><i class="fa-regular fa-clock" aria-hidden="true"></i><b>${msg}</b></div>`;
        foot.innerHTML = "";
        return;
      }
      body.innerHTML = listHtml(st.items);
      foot.innerHTML = st.next
        ? `<button type="button" class="al-more" data-al-more ${st.loading ? "disabled" : ""}>${st.loading ? "Loading…" : "Show more"}</button>`
        : `<span class="al-end">That's all your activity${st.type === "all" ? "" : " here"}.</span>`;
      if (st.error) foot.insertAdjacentHTML("afterbegin", `<span class="al-err">${esc(st.error)}</span>`);
    }

    let seq = 0;
    async function load(reset) {
      const my = ++seq;
      if (reset) { st.items = []; st.next = null; st.loaded = false; st.error = null; }
      st.loading = true;
      paint();
      try {
        const page = await fetchPage(st.type, reset ? null : st.next);
        if (my !== seq) return; // a newer tab click won
        st.items = reset ? page.items : st.items.concat(page.items);
        st.next = page.next;
        st.error = null;
      } catch (err) {
        if (my !== seq) return;
        st.error = err.message;
      }
      st.loading = false;
      st.loaded = true;
      paint();
    }

    el.addEventListener("click", (e) => {
      const tab = e.target.closest("[data-al-tab]");
      if (tab && tab.dataset.alTab !== st.type) { st.type = tab.dataset.alTab; load(true); return; }
      if (e.target.closest("[data-al-more]")) { load(false); return; }
      if (e.target.closest("[data-al-retry]")) { load(true); return; }
      if (e.target.closest("[data-al-pw]")) {
        const pw = document.getElementById("currentPassword");
        if (pw) { pw.scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => pw.focus({ preventScroll: true }), 350); }
      }
    });
    el.addEventListener("keydown", (e) => {
      const tab = e.target.closest("[data-al-tab]");
      if (!tab || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      const all = [...el.querySelectorAll("[data-al-tab]")];
      const next = all[(all.indexOf(tab) + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
      next.focus();
      next.click();
    });

    paint();
    // First load when the card is actually seen. Coming back to Settings
    // after more than a minute away shows fresh entries -- unless the person
    // had opened older pages, which are kept as they were.
    let hiddenAt = 0;
    const seen = (visible) => {
      if (!visible) { hiddenAt = Date.now(); return; }
      if (!st.loaded && !st.loading) load(true);
      else if (hiddenAt && Date.now() - hiddenAt > 60000 && !st.loading && st.items.length <= 30) load(true);
      hiddenAt = 0;
    };
    if ("IntersectionObserver" in window) {
      new IntersectionObserver((entries) => seen(entries.some((x) => x.isIntersecting))).observe(el);
    } else {
      load(true);
    }
    el._alRefresh = () => load(true);
  }

  window.ActivityLog = { mount, parseAt, dayLabel };
})();

// Every dashboard has one #activityLog card in Settings.
(function () {
  const go = () => window.ActivityLog.mount(document.getElementById("activityLog"));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go);
  else go();
})();
