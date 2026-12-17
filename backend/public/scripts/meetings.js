// Meetings -- one agenda and one "Where" form for every dashboard (ToT,
// Master Trainer, trainee), so a meeting looks and behaves the same
// everywhere.
//
//   Meetings.render(el, meetings, opts)   agenda: Upcoming / Past, grouped by day
//   Meetings.mountWhere(el, values)       the "Where" part of a meeting form
//   Meetings.readWhere(el)                -> payload fields, or throws Error(message)
//   Meetings.mergeCopies(list)            one row for a meeting sent to several ToTs
//
// A meeting happens online (a link), in person (a place) or both (hybrid),
// see migration 051 / src/utils/meetingLocation.js.
(function () {
  "use strict";

  const PLATFORMS = { zoom: "Zoom", teams: "Microsoft Teams", meet: "Google Meet", other: "Online meeting" };
  const KIND = {
    online: { label: "Online", icon: "fa-video" },
    in_person: { label: "In person", icon: "fa-location-dot" },
    hybrid: { label: "Online + in person", icon: "fa-people-arrows" },
  };
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /** "2026-12-14 10:00:00" (database wall-clock time) or ISO -> local Date. Safari can't parse the first form itself. */
  function parseWhen(v) {
    if (!v) return null;
    const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    const d = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : new Date(v);
    return isNaN(d) ? null : d;
  }
  /** Value for <input type="datetime-local"> -- same wall-clock time, no timezone shift. */
  function toInputValue(v) {
    const d = parseWhen(v);
    if (!d) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  const timeOf = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  function dayName(d) {
    const today = new Date();
    const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
    if (diff === 0) return "Today";
    if (diff === 1) return "Tomorrow";
    if (diff === -1) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "long" });
  }
  const dayDate = (d) => d.toLocaleDateString([], { day: "numeric", month: "long", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });

  /** Accepts the API's camelCase or the Master Trainer routes' raw snake_case rows. */
  function normalize(m) {
    const g = (a, b) => (m[a] !== undefined ? m[a] : m[b]);
    const start = parseWhen(g("scheduledAt", "scheduled_at"));
    const duration = Number(g("durationMinutes", "duration_minutes")) || null;
    return {
      raw: m,
      id: m.id,
      title: m.title || "Meeting",
      start,
      end: start ? new Date(start.getTime() + (duration || 60) * 60000) : null,
      duration,
      type: g("locationType", "location_type") || "online",
      platform: m.platform || null,
      url: g("meetingUrl", "meeting_url") || null,
      place: g("locationName", "location_name") || null,
      address: g("locationAddress", "location_address") || null,
      details: g("locationDetails", "location_details") || null,
      // scheduled | cancelled (migration 057)
      cancelled: m.status === "cancelled",
    };
  }
  const mapsUrl = (x) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([x.place, x.address].filter(Boolean).join(", "))}`;
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); } catch (e) { return ""; }
  }

  /**
   * A Master Trainer meeting "for all ToTs" is stored once per ToT: show it
   * once, with everyone it went to. Copies = same organizer, title, time,
   * link and place, each with a target ToT.
   */
  function mergeCopies(list) {
    const out = [];
    const byKey = new Map();
    for (const m of list) {
      const n = normalize(m);
      const target = m.target_supervisor_name || m.targetSupervisorName;
      if (!target) { out.push(m); continue; }
      const key = [m.supervisor_id || m.supervisorId || m.trainer_name || "", n.title, n.start ? n.start.getTime() : "", n.url, n.type, n.place, n.address, n.cancelled ? "cancelled" : ""].join("|");
      if (byKey.has(key)) {
        const first = byKey.get(key);
        first._copies.push(m);
        first._targets.push(target);
      } else {
        const first = { ...m, _copies: [m], _targets: [target] };
        byKey.set(key, first);
        out.push(first);
      }
    }
    return out;
  }

  // ---------- agenda ----------
  function statusOf(x, now) {
    if (!x.start) return null;
    if (now >= x.start && now < x.end) return { cls: "live", text: "Now" };
    const mins = Math.round((x.start - now) / 60000);
    if (mins > 0 && mins <= 60) return { cls: "soon", text: `In ${mins} min` };
    return null;
  }
  function whereHtml(x) {
    const k = KIND[x.type] || KIND.online;
    const parts = [];
    if (x.type !== "in_person") {
      const host = x.url ? hostOf(x.url) : "";
      parts.push(`<span class="mtg-where-line"><i class="fa-solid fa-video" aria-hidden="true"></i><span>${esc(PLATFORMS[x.platform] || "Online meeting")}${host ? `<span class="mtg-faint"> · ${esc(host)}</span>` : ""}</span></span>`);
    }
    if (x.type !== "online") {
      const place = [x.place, x.address].filter(Boolean).join(" — ");
      parts.push(`<span class="mtg-where-line"><i class="fa-solid fa-location-dot" aria-hidden="true"></i><span>${esc(place)}${x.details ? `<span class="mtg-faint"> · ${esc(x.details)}</span>` : ""}</span></span>`);
    }
    return `<div class="mtg-where" title="${esc(k.label)}">${parts.join("")}</div>`;
  }
  function itemHtml(x, opts, now, past) {
    const st = x.cancelled ? { cls: "cancelled", text: "Cancelled" } : past ? null : statusOf(x, now);
    const m = x.raw;
    const who = opts.audience ? opts.audience(m) : "";
    const by = opts.organizer ? opts.organizer(m) : "";
    const manage = opts.canManage ? opts.canManage(m) : false;
    const actions = [];
    if (!past && !x.cancelled && x.url && x.type !== "in_person") {
      actions.push(`<a class="mtg-btn${st && st.cls === "live" ? " primary" : ""}" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i>Join</a>`);
    }
    if (!past && !x.cancelled && x.type !== "online" && (x.place || x.address)) {
      actions.push(`<a class="mtg-btn" href="${mapsUrl(x)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-diamond-turn-right" aria-hidden="true"></i>Directions</a>`);
    }
    if (x.url && x.type !== "in_person") actions.push(`<button type="button" class="mtg-icon" data-mtg="copy" data-url="${esc(x.url)}" title="Copy link" aria-label="Copy meeting link"><i class="fa-regular fa-copy"></i></button>`);
    // Cancel / restore (migration 057): only where the page says it can.
    if (manage && opts.canCancel && opts.canCancel(m)) {
      actions.push(x.cancelled
        ? `<button type="button" class="mtg-icon" data-mtg="restore" data-id="${esc(m.id)}" title="Restore meeting" aria-label="Restore meeting"><i class="fa-solid fa-rotate-left"></i></button>`
        : `<button type="button" class="mtg-icon danger" data-mtg="cancel" data-id="${esc(m.id)}" title="Cancel meeting" aria-label="Cancel meeting"><i class="fa-regular fa-calendar-xmark"></i></button>`);
    }
    if (manage) {
      actions.push(`<button type="button" class="mtg-icon" data-mtg="edit" data-id="${esc(m.id)}" title="Edit" aria-label="Edit meeting"><i class="fa-solid fa-pen"></i></button>`);
      actions.push(`<button type="button" class="mtg-icon danger" data-mtg="delete" data-id="${esc(m.id)}" title="Delete" aria-label="Delete meeting"><i class="fa-regular fa-trash-can"></i></button>`);
    }
    const time = x.start
      ? `<b>${esc(timeOf(x.start))}</b>${x.duration ? `<span>${esc(timeOf(x.end))}</span>` : ""}`
      : `<b class="mtg-faint">—</b><span>No time</span>`;
    const meta = [who && `<span><i class="fa-solid fa-user-group" aria-hidden="true"></i>${who}</span>`, by && `<span><i class="fa-regular fa-user" aria-hidden="true"></i>${by}</span>`, x.duration && `<span><i class="fa-regular fa-clock" aria-hidden="true"></i>${x.duration >= 60 && x.duration % 60 === 0 ? `${x.duration / 60} h` : x.duration >= 60 ? `${Math.floor(x.duration / 60)} h ${x.duration % 60} min` : `${x.duration} min`}</span>`].filter(Boolean);
    return `<li class="mtg-item kind-${esc(x.type)}${st ? " is-" + st.cls : ""}${past ? " is-past" : ""}" data-meeting-id="${esc(m.id)}">
      <div class="mtg-time">${time}</div>
      <div class="mtg-body">
        <div class="mtg-title"><span dir="auto">${esc(x.title)}</span>${st ? `<span class="mtg-status ${st.cls}">${esc(st.text)}</span>` : ""}<span class="mtg-kind"><i class="fa-solid ${(KIND[x.type] || KIND.online).icon}" aria-hidden="true"></i>${esc((KIND[x.type] || KIND.online).label)}</span></div>
        ${whereHtml(x)}
        ${meta.length ? `<div class="mtg-meta">${meta.join("")}</div>` : ""}
      </div>
      ${actions.length ? `<div class="mtg-actions">${actions.join("")}</div>` : ""}
    </li>`;
  }

  /**
   * Draws the agenda into `el`. opts:
   *   audience(m) -> HTML-safe text ("Whole caseload", "Sami"), organizer(m) -> text,
   *   canManage(m) -> bool, onEdit(m), onDelete(m), empty: text when there are none,
   *   canCancel(m) -> bool and onStatus(m, "cancelled" | "scheduled") for Cancel / Restore.
   */
  function render(el, meetings, opts = {}) {
    if (!el) return;
    el._mtg = { meetings: meetings || [], opts };
    if (!el.dataset.mtgView) el.dataset.mtgView = "upcoming";
    draw(el);
    if (!el._mtgBound) {
      el._mtgBound = true;
      el.addEventListener("click", async (e) => {
        const tab = e.target.closest("button[data-mtg-tab]");
        if (tab) { el.dataset.mtgView = tab.dataset.mtgTab; draw(el); return; }
        const b = e.target.closest("[data-mtg]");
        if (!b) return;
        const { meetings: list, opts: o } = el._mtg;
        const m = list.find((x) => String(x.id) === String(b.dataset.id));
        if (b.dataset.mtg === "copy") {
          try { await navigator.clipboard.writeText(b.dataset.url); flash(b, "Copied"); } catch (err) { window.prompt("Copy the meeting link:", b.dataset.url); }
        } else if (b.dataset.mtg === "edit" && m && o.onEdit) o.onEdit(m);
        else if (b.dataset.mtg === "delete" && m && o.onDelete) o.onDelete(m);
        else if ((b.dataset.mtg === "cancel" || b.dataset.mtg === "restore") && m && o.onStatus) o.onStatus(m, b.dataset.mtg === "cancel" ? "cancelled" : "scheduled");
      });
    }
  }
  function flash(btn, text) {
    btn.classList.add("done");
    btn.setAttribute("title", text);
    const i = btn.querySelector("i");
    const was = i.className;
    i.className = "fa-solid fa-check";
    setTimeout(() => { i.className = was; btn.classList.remove("done"); btn.setAttribute("title", "Copy link"); }, 1400);
  }
  function draw(el) {
    const { meetings, opts } = el._mtg;
    const now = new Date();
    const all = meetings.map(normalize);
    const upcoming = all.filter((x) => !x.start || x.end > now).sort((a, b) => (a.start && b.start ? a.start - b.start : a.start ? -1 : b.start ? 1 : 0));
    const past = all.filter((x) => x.start && x.end <= now).sort((a, b) => b.start - a.start);
    const tab = el.dataset.mtgView === "past" ? "past" : "upcoming";
    const list = tab === "past" ? past : upcoming;
    const bar = `<div class="mtg-bar"><div class="mtg-seg" role="tablist" aria-label="Meetings">
        <button type="button" role="tab" data-mtg-tab="upcoming" aria-selected="${tab === "upcoming"}">Upcoming<span>${upcoming.length}</span></button>
        <button type="button" role="tab" data-mtg-tab="past" aria-selected="${tab === "past"}">Past<span>${past.length}</span></button>
      </div></div>`;
    if (!list.length) {
      el.innerHTML = `${bar}<div class="mtg-empty"><i class="fa-regular fa-calendar" aria-hidden="true"></i><b>${tab === "past" ? "No past meetings" : esc(opts.empty || "No upcoming meetings")}</b>${tab === "upcoming" && opts.emptyHint ? `<span>${esc(opts.emptyHint)}</span>` : ""}</div>`;
      return;
    }
    // Group by day; meetings with no time go last under "No date set".
    const groups = [];
    let cur = null;
    for (const x of list) {
      const key = x.start ? dayKey(x.start) : "none";
      if (!cur || cur.key !== key) { cur = { key, start: x.start, items: [] }; groups.push(cur); }
      cur.items.push(x);
    }
    el.innerHTML = bar + groups.map((g) => `<section class="mtg-day">
        <h4 class="mtg-day-head">${g.start ? `<span class="mtg-day-name">${esc(dayName(g.start))}</span><span class="mtg-day-date">${esc(dayDate(g.start))}</span>` : '<span class="mtg-day-name">No date set</span>'}</h4>
        <ul class="mtg-list">${g.items.map((x) => itemHtml(x, opts, now, tab === "past")).join("")}</ul>
      </section>`).join("");
  }

  /** Shows one meeting in the agenda (e.g. clicked in the calendar): right tab, scrolled to, highlighted. */
  function focus(el, id) {
    if (!el || !el._mtg) return false;
    const m = el._mtg.meetings.find((x) => String(x.id) === String(id) || (x._copies || []).some((c) => String(c.id) === String(id)));
    if (!m) return false;
    const x = normalize(m);
    el.dataset.mtgView = x.start && x.end <= new Date() ? "past" : "upcoming";
    draw(el);
    const row = el.querySelector(`[data-meeting-id="${CSS.escape(String(m.id))}"]`);
    if (!row) return false;
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.add("is-focus");
    setTimeout(() => row.classList.remove("is-focus"), 2200);
    return true;
  }

  // ---------- the "Where" part of a meeting form ----------
  function mountWhere(el, v = {}) {
    if (!el) return;
    const type = v.locationType || v.location_type || "online";
    const id = (s) => `${el.id || "mtgw"}-${s}`;
    el.classList.add("mtg-where-form");
    el.innerHTML = `
      <label class="mtg-label" id="${id("lbl")}">Where</label>
      <div class="mtg-seg mtg-seg-full" role="radiogroup" aria-labelledby="${id("lbl")}">
        ${Object.entries(KIND).map(([k, d]) => `<button type="button" role="radio" data-where="${k}" aria-checked="${k === type}"><i class="fa-solid ${d.icon}" aria-hidden="true"></i>${esc(d.label)}</button>`).join("")}
      </div>
      <div class="mtg-fieldset" data-part="online">
        <div class="mtg-row">
          <div class="mtg-field mtg-narrow"><label for="${id("platform")}">Platform</label>
            <select id="${id("platform")}" data-f="platform">${Object.entries(PLATFORMS).map(([k, l]) => `<option value="${k}">${esc(k === "other" ? "Other" : l)}</option>`).join("")}</select></div>
          <div class="mtg-field"><label for="${id("url")}">Meeting link</label>
            <input type="url" id="${id("url")}" data-f="meetingUrl" placeholder="https://zoom.us/j/..." autocomplete="off" inputmode="url"></div>
        </div>
      </div>
      <div class="mtg-fieldset" data-part="place">
        <div class="mtg-row">
          <div class="mtg-field"><label for="${id("place")}">Place</label>
            <input type="text" id="${id("place")}" data-f="locationName" maxlength="255" dir="auto" placeholder="e.g. Reframe Center"></div>
          <div class="mtg-field"><label for="${id("addr")}">Address</label>
            <input type="text" id="${id("addr")}" data-f="locationAddress" maxlength="500" dir="auto" placeholder="Street, area, city"></div>
        </div>
        <div class="mtg-field"><label for="${id("details")}">Room / how to find it <span class="mtg-opt">(optional)</span></label>
          <input type="text" id="${id("details")}" data-f="locationDetails" maxlength="500" dir="auto" placeholder="e.g. 2nd floor, Room 3"></div>
        <a class="mtg-maps" data-maps target="_blank" rel="noopener noreferrer" hidden><i class="fa-solid fa-map-location-dot" aria-hidden="true"></i>Check it on the map</a>
      </div>
      <p class="mtg-error" data-err role="alert" hidden></p>`;
    const set = (f, val) => { const i = el.querySelector(`[data-f="${f}"]`); if (i && val != null) i.value = val; };
    set("platform", v.platform || "zoom");
    set("meetingUrl", v.meetingUrl || v.meeting_url);
    set("locationName", v.locationName || v.location_name);
    set("locationAddress", v.locationAddress || v.location_address);
    set("locationDetails", v.locationDetails || v.location_details);
    const sync = () => {
      const t = el.dataset.type;
      el.querySelectorAll("[data-where]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.where === t)));
      el.querySelector('[data-part="online"]').hidden = t === "in_person";
      el.querySelector('[data-part="place"]').hidden = t === "online";
      const q = [el.querySelector('[data-f="locationName"]').value, el.querySelector('[data-f="locationAddress"]').value].map((s) => s.trim()).filter(Boolean).join(", ");
      const maps = el.querySelector("[data-maps]");
      maps.hidden = !q;
      if (q) maps.href = mapsUrl({ place: q });
    };
    el.dataset.type = type;
    if (!el._mtgBound) {
      el._mtgBound = true;
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-where]");
        if (!b) return;
        el.dataset.type = b.dataset.where;
        el.querySelector("[data-err]").hidden = true;
        el._sync();
      });
      el.addEventListener("keydown", (e) => {
        const b = e.target.closest("[data-where]");
        if (!b || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
        const all = [...el.querySelectorAll("[data-where]")];
        const next = all[(all.indexOf(b) + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
        next.click();
        next.focus();
      });
      el.addEventListener("input", () => { el.querySelector("[data-err]").hidden = true; el._sync(); });
    }
    el._sync = sync;
    sync();
  }
  /** The payload fields for the API; throws Error(message) (also shown in the form) when something is missing. */
  function readWhere(el) {
    const t = el.dataset.type || "online";
    const val = (f) => el.querySelector(`[data-f="${f}"]`).value.trim();
    const fail = (msg, f) => {
      const err = el.querySelector("[data-err]");
      err.textContent = msg;
      err.hidden = false;
      const i = f && el.querySelector(`[data-f="${f}"]`);
      if (i) i.focus();
      throw new Error(msg);
    };
    const out = { locationType: t, platform: null, meetingUrl: null, locationName: null, locationAddress: null, locationDetails: null };
    if (t !== "in_person") {
      out.platform = val("platform");
      out.meetingUrl = val("meetingUrl");
      if (!out.meetingUrl) fail("Add the meeting link.", "meetingUrl");
      if (!/^https?:\/\/[^\s]+\.[^\s]+/i.test(out.meetingUrl)) fail("The meeting link must start with https://", "meetingUrl");
    }
    if (t !== "online") {
      out.locationName = val("locationName") || null;
      out.locationAddress = val("locationAddress") || null;
      out.locationDetails = val("locationDetails") || null;
      if (!out.locationName && !out.locationAddress) fail("Add where it takes place: a place name or an address.", "locationName");
    }
    return out;
  }

  window.Meetings = { render, focus, mountWhere, readWhere, mergeCopies, normalize, parseWhen, toInputValue, PLATFORMS, KIND };
})();
