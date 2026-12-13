// "Your activity" -- shown in Settings on every dashboard (trainee, ToT,
// Master Trainer, admin, designer). Two short parts, like a phone's account
// page:
//   Your devices  -- each browser/device that signed in lately, once, with
//                    its last sign-in; the one in use marked "This device".
//   Your changes  -- what you did, as sentences, grouped by day, 20 at a time.
// Data: GET /api/profile/activity-log. Loads only when Settings is opened.
(function () {
  "use strict";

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
  /** "today at 4:49 PM", "yesterday at 8:30 AM", "Dec 9 at 9:10 PM" -- short enough for a phone. */
  function whenLabel(d) {
    const day = dayLabel(d);
    if (day === "Today" || day === "Yesterday") return `${day.toLowerCase()} at ${timeLabel(d)}`;
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) })} at ${timeLabel(d)}`;
  }

  function token() { return localStorage.getItem("token") || localStorage.getItem("reframe_token") || ""; }
  async function fetchPage(before) {
    const q = before ? "?before=" + encodeURIComponent(before) : "";
    const res = await fetch(`${window.API_BASE || ""}/api/profile/activity-log${q}`, { headers: { Authorization: "Bearer " + token() }, cache: "no-store" });
    if (!res.ok) throw new Error(res.status === 401 ? "Your session has ended. Please sign in again." : "Couldn't load your activity.");
    return res.json();
  }

  function deviceHtml(dv) {
    const d = parseAt(dv.lastAt);
    const sub = dv.current ? "Active now" : d ? `Last signed in ${whenLabel(d)}` : "";
    return `<li class="al-row al-signin">
      <span class="al-ic" aria-hidden="true"><i class="fa-solid ${DEVICE_ICON[dv.type] || DEVICE_ICON.desktop}"></i></span>
      <div class="al-main">
        <span class="al-text">${esc(dv.name)}${dv.current ? '<span class="al-now">This device</span>' : ""}</span>
        ${sub ? `<span class="al-sub${dv.current ? " al-live" : ""}">${esc(sub)}</span>` : ""}
      </div>
    </li>`;
  }

  function changeHtml(it) {
    const d = parseAt(it.at);
    return `<li class="al-row al-${esc(it.kind)}">
      <span class="al-ic" aria-hidden="true"><i class="fa-solid ${esc(it.icon || "fa-circle-dot")}"></i></span>
      <div class="al-main">
        <span class="al-text">${esc(it.text)}</span>
        ${it.subject ? `<span class="al-sub" dir="auto">${esc(it.subject)}</span>` : ""}
      </div>
      <time class="al-time" datetime="${esc(it.at)}">${d ? esc(timeLabel(d)) : ""}</time>
    </li>`;
  }

  function changesHtml(items) {
    let html = "";
    let open = null;
    for (const it of items) {
      const d = parseAt(it.at);
      const k = d ? dayKey(d) : "unknown";
      if (k !== open) {
        if (open !== null) html += "</ul></div>";
        html += `<div class="al-day"><h4 class="al-day-h">${d ? esc(dayLabel(d)) : "Earlier"}</h4><ul class="al-list">`;
        open = k;
      }
      html += changeHtml(it);
    }
    if (open !== null) html += "</ul></div>";
    return html;
  }

  function mount(el) {
    if (!el || el._al) return;
    const st = (el._al = { devices: [], items: [], next: null, loading: false, loaded: false, error: null });
    el.classList.add("al-card");
    el.innerHTML = `
      <div class="al-head">
        <div class="al-title">
          <span class="al-title-ic" aria-hidden="true"><i class="fa-solid fa-clock-rotate-left"></i></span>
          <div><h2>Your activity</h2><p>Where your account is signed in, and the changes you made.</p></div>
        </div>
      </div>
      <div data-al-body aria-live="polite"></div>`;
    const body = el.querySelector("[data-al-body]");

    function paint() {
      if (st.error && !st.loaded) {
        body.innerHTML = `<div class="al-empty"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i><b>${esc(st.error)}</b><button type="button" class="al-more" data-al-retry>Try again</button></div>`;
        return;
      }
      if (!st.loaded) {
        body.innerHTML = `<ul class="al-list al-skel" aria-hidden="true">${"<li><span></span><span></span></li>".repeat(4)}</ul>`;
        return;
      }
      const devices = st.devices.length
        ? `<ul class="al-list al-devices">${st.devices.map(deviceHtml).join("")}</ul>
           <p class="al-hint"><i class="fa-solid fa-shield-halved" aria-hidden="true"></i>Don't recognize a device? <button type="button" class="al-link" data-al-pw>Change your password</button></p>`
        : `<p class="al-none">No sign-ins in the last 30 days.</p>`;
      const changes = st.items.length
        ? changesHtml(st.items) + `<div class="al-foot">${st.next
            ? `<button type="button" class="al-more" data-al-more ${st.loading ? "disabled" : ""}>${st.loading ? "Loading…" : "Show older"}</button>`
            : `<span class="al-end">That's everything.</span>`}${st.error ? `<span class="al-err">${esc(st.error)}</span>` : ""}</div>`
        : `<p class="al-none">You haven't made any changes yet.</p>`;
      body.innerHTML = `
        <section class="al-part" aria-labelledby="alDevH"><h3 class="al-part-h" id="alDevH">Your devices <span>Last 30 days</span></h3>${devices}</section>
        <section class="al-part" aria-labelledby="alChH"><h3 class="al-part-h" id="alChH">Your changes</h3>${changes}</section>`;
    }

    let seq = 0;
    async function load(reset) {
      const my = ++seq;
      st.loading = true;
      if (reset) { st.loaded = false; st.error = null; }
      paint();
      try {
        const page = await fetchPage(reset ? null : st.next);
        if (my !== seq) return;
        if (reset) { st.devices = page.devices || []; st.items = page.items; } else st.items = st.items.concat(page.items);
        st.next = page.next;
        st.error = null;
        st.loaded = true;
      } catch (err) {
        if (my !== seq) return;
        st.error = err.message;
      }
      st.loading = false;
      paint();
    }

    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-al-more]")) { load(false); return; }
      if (e.target.closest("[data-al-retry]")) { load(true); return; }
      if (e.target.closest("[data-al-pw]")) {
        const pw = document.getElementById("currentPassword");
        if (pw) { pw.scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => pw.focus({ preventScroll: true }), 350); }
      }
    });

    paint();
    // First load when the card is actually seen. Coming back to Settings
    // after more than a minute away shows fresh entries -- unless older
    // ones had been opened, which are kept as they were.
    let hiddenAt = 0;
    const seen = (visible) => {
      if (!visible) { hiddenAt = Date.now(); return; }
      if (!st.loaded && !st.loading) load(true);
      else if (hiddenAt && Date.now() - hiddenAt > 60000 && !st.loading && st.items.length <= 20) load(true);
      hiddenAt = 0;
    };
    if ("IntersectionObserver" in window) {
      new IntersectionObserver((entries) => seen(entries.some((x) => x.isIntersecting))).observe(el);
    } else {
      load(true);
    }
  }

  window.ActivityLog = { mount, parseAt, dayLabel };
})();

// Every dashboard has one #activityLog card in Settings.
(function () {
  const go = () => window.ActivityLog.mount(document.getElementById("activityLog"));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go);
  else go();
})();
