// Cancel / Reschedule / Restore one training activity -- the same small
// window on the Master Trainer and ToT dashboards. The server decides what
// is allowed (src/utils/activityPlan.js): only a scheduled activity can be
// cancelled or moved, only a cancelled one restored, and only by whoever
// logged it. Nothing is deleted: a cancelled activity stays in the lists,
// marked "Cancelled", and counts under "Cancelled training activities".
//
//   ActivityPlan.open({
//     base: "/master-trainer" | "/supervisor",   API prefix
//     kind, id,                                  what to change (planKind / planId)
//     title, date: "YYYY-MM-DD", time: "HH:MM[:SS]" | null,
//     status: "scheduled" | "cancelled" | "completed",
//     request: apiRequest,                       the page's own fetch helper
//     onDone(activity)                           called after a change
//   })
//   ActivityPlan.statusPill(status, date, today) -> HTML ("Cancelled", "Not marked", ...)
(function (root) {
  "use strict";

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = (n) => String(n).padStart(2, "0");
  const localToday = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  function niceDate(s) {
    const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return "";
    return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  }

  function statusPill(status, date, today) {
    const base = "display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap;";
    if (status === "cancelled") return `<span style="${base}background:var(--danger-bg,#fdecea);color:var(--danger,#B3372E);">Cancelled</span>`;
    if (status === "completed") return `<span style="${base}background:var(--success-bg,#e7f5ec);color:var(--success,#1d7a46);">Completed</span>`;
    if (status === "scheduled" && date && today && String(date).slice(0, 10) < today) {
      return `<span style="${base}background:var(--warning-bg,#fff4e0);color:var(--warning,#B5730F);" title="Its date has passed and nobody recorded it">Not marked</span>`;
    }
    return `<span style="${base}background:var(--info-bg,#e8f0fb);color:var(--info,#2563a8);">Upcoming</span>`;
  }

  let overlay = null;
  function close() {
    if (overlay) overlay.remove();
    overlay = null;
    document.removeEventListener("keydown", onKey);
  }
  function onKey(e) {
    if (e.key === "Escape") close();
  }

  function open(o) {
    close();
    const today = localToday();
    const time = o.time ? String(o.time).slice(0, 5) : "";
    const btn = "border:none;border-radius:var(--radius-sm,8px);padding:9px 14px;font-weight:600;font-size:13px;cursor:pointer;";
    let body;
    if (o.status === "completed") {
      body = `<p style="margin:0;color:var(--muted);font-size:13px;">This activity is already completed, so it can't be cancelled or moved. Its attendance and hours stay as they are.</p>`;
    } else if (o.status === "cancelled") {
      body = `
        <p style="margin:0 0 14px;color:var(--muted);font-size:13px;">This activity is cancelled. Restoring it puts it back as scheduled on ${esc(niceDate(o.date))}; you can then move it to another day.</p>
        <button type="button" data-ap="restore" style="${btn}background:var(--primary,#2b6cb0);color:#fff;"><i class="fa fa-rotate-left"></i> Restore activity</button>`;
    } else {
      body = `
        <div style="font-weight:600;font-size:13px;margin-bottom:8px;">Reschedule</div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;">
          <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted);">New date
            <input type="date" data-ap-date min="${esc(today)}" value="${esc(String(o.date || "").slice(0, 10) >= today ? String(o.date).slice(0, 10) : today)}" style="padding:8px;border:1px solid var(--border,#ddd);border-radius:var(--radius-sm,8px);font:inherit;">
          </label>
          <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted);">Time (optional)
            <input type="time" data-ap-time value="${esc(time)}" style="padding:8px;border:1px solid var(--border,#ddd);border-radius:var(--radius-sm,8px);font:inherit;">
          </label>
          <button type="button" data-ap="reschedule" style="${btn}background:var(--primary,#2b6cb0);color:#fff;"><i class="fa fa-calendar-check"></i> Save new date</button>
        </div>
        <p style="margin:8px 0 0;color:var(--faint,#888);font-size:12px;">Attendance, hours and trainers stay as they are.</p>
        <hr style="border:none;border-top:1px solid var(--border-soft,#eee);margin:16px 0;">
        <div style="font-weight:600;font-size:13px;margin-bottom:6px;">Cancel</div>
        <p style="margin:0 0 10px;color:var(--muted);font-size:13px;">It stays in the list marked "Cancelled" and counts under Cancelled training activities. You can restore it later.</p>
        <button type="button" data-ap="cancel" style="${btn}background:var(--danger-bg,#fdecea);color:var(--danger,#B3372E);"><i class="fa fa-calendar-xmark"></i> Cancel this activity</button>`;
    }

    overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Cancel or reschedule");
    overlay.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;z-index:10050;padding:16px;";
    overlay.innerHTML = `
      <div style="background:var(--surface,#fff);color:var(--text,#111);border-radius:var(--radius-lg,14px);box-shadow:var(--shadow-pop,0 10px 40px rgba(0,0,0,.2));max-width:460px;width:100%;padding:20px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:12px;">
          <div>
            <div style="font-weight:700;font-size:15px;" dir="auto">${esc(o.title || "Training activity")}</div>
            <div style="color:var(--muted);font-size:12.5px;margin-top:2px;">${esc(niceDate(o.date))}${time ? " &middot; " + esc(time) : ""} &middot; ${statusPill(o.status, o.date, today)}</div>
          </div>
          <button type="button" data-ap="close" aria-label="Close" style="background:none;border:none;font-size:18px;cursor:pointer;color:var(--muted);line-height:1;">&times;</button>
        </div>
        ${body}
      </div>`;
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKey);

    let busy = false;
    overlay.addEventListener("click", async (e) => {
      if (e.target === overlay) return close();
      const b = e.target.closest("[data-ap]");
      if (!b || busy) return;
      const action = b.dataset.ap;
      if (action === "close") return close();
      const payload = { action };
      if (action === "reschedule") {
        const date = overlay.querySelector("[data-ap-date]").value;
        if (!date) return alert("Choose the new date.");
        payload.date = date;
        payload.time = overlay.querySelector("[data-ap-time]").value || null;
      }
      if (action === "cancel" && !confirm("Cancel this activity? You can restore it later.")) return;
      busy = true;
      b.disabled = true;
      const res = await o.request(`${o.base}/activities/${encodeURIComponent(o.kind)}/${encodeURIComponent(o.id)}/plan`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      busy = false;
      b.disabled = false;
      if (!res) return; // the page's own helper already showed why
      close();
      if (o.onDone) o.onDone(res.activity, action);
    });
  }

  const api = { open, close, statusPill };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ActivityPlan = api;
})(typeof window !== "undefined" ? window : this);
