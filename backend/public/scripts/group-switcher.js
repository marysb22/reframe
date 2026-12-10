// Group switcher for a Master Trainer who leads several Groups (migration 044).
//
// Each Group the person leads is its own account under one sign-in. This
// shows "Group: A ▾" in the console header -- only when there are 2+ Groups --
// and switches the whole console to another Group: the server checks the
// Group is theirs and issues a session for that Group's account, then the
// page reloads so EVERY section shows that Group only (nothing is mixed).
//
// GroupSwitcher.mount({ api, token, mountBefore }) -- mountBefore: the element
// the switcher is inserted in front of (e.g. the header clock).
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const AUTO_KEY = "reframe_group_autoswitch";

  function injectCss() {
    if (document.getElementById("gsw-css")) return;
    const st = document.createElement("style");
    st.id = "gsw-css";
    st.textContent = `
      .gsw { position: relative; }
      .gsw-btn { display: inline-flex; align-items: center; gap: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); border-radius: 999px; padding: 7px 14px; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; max-width: 260px; }
      .gsw-btn:hover { border-color: var(--primary); }
      .gsw-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .gsw-btn .gsw-label { color: var(--muted); font-weight: 500; }
      .gsw-btn .gsw-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gsw-btn .gsw-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--danger, #c0392b); flex: none; }
      .gsw-menu { position: absolute; top: calc(100% + 6px); left: 0; z-index: 60; min-width: 240px; max-width: 320px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 12px 32px rgba(0,0,0,.14); padding: 6px; display: none; }
      .gsw.open .gsw-menu { display: block; }
      .gsw-menu .gsw-head { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--faint); font-weight: 600; padding: 6px 10px 4px; }
      .gsw-item { display: flex; align-items: center; gap: 10px; width: 100%; border: 0; background: none; color: var(--text); font: inherit; font-size: 13.5px; text-align: left; padding: 9px 10px; border-radius: 8px; cursor: pointer; }
      .gsw-item:hover, .gsw-item:focus-visible { background: var(--surface-2, rgba(0,0,0,.04)); outline: none; }
      .gsw-item[aria-current="true"] { font-weight: 700; }
      .gsw-item .gsw-check { width: 16px; color: var(--primary); flex: none; }
      .gsw-item .gsw-item-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gsw-item .gsw-count { background: var(--danger, #c0392b); color: #fff; border-radius: 999px; font-size: 11px; font-weight: 700; padding: 1px 7px; }
      .gsw-item[disabled] { opacity: .6; cursor: wait; }
      .gsw-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 10px; }
      .gsw-card { display: flex; align-items: center; justify-content: space-between; gap: 10px; border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; background: var(--surface); min-width: 0; }
      .gsw-card.current { border-color: var(--primary); }
      .gsw-card-name { font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
      .gsw-card-tag { font-size: 12px; color: var(--primary); font-weight: 600; white-space: nowrap; }
      .gsw-card-open { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--primary); background: none; color: var(--primary); border-radius: 999px; padding: 5px 14px; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap; }
      .gsw-card-open:hover { background: var(--primary); color: #fff; }
      .gsw-card-open:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .gsw-card-open[disabled] { opacity: .6; cursor: wait; }
      @media (max-width: 760px) { .gsw-menu { position: fixed; left: 12px; right: 12px; top: auto; max-width: none; } }
    `;
    document.head.appendChild(st);
  }

  async function call(api, token, method, path, body) {
    const res = await fetch(api + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) throw new Error((data && data.error) || "Something went wrong");
    return data;
  }

  /** Stores the new Group's session exactly like the login page does, then reloads. */
  function adopt(result) {
    try {
      localStorage.setItem("token", result.token);
      localStorage.setItem("reframe_token", result.token);
      localStorage.setItem("user", JSON.stringify(result.user));
      localStorage.setItem("reframe_user", JSON.stringify(result.user));
    } catch (e) {
      throw new Error("Your browser blocked saving the session. Allow site data and try again.");
    }
    location.reload();
  }

  async function switchTo(api, token, accountId) {
    adopt(await call(api, token, "POST", "/auth/switch-group", { accountId }));
  }

  // One request per page: the header switcher and the "Your Groups" list on
  // the Groups page share it.
  let groupsPromise = null;
  function list(api, token) {
    if (!groupsPromise) {
      groupsPromise = call(api, token, "GET", "/auth/my-groups").then((d) => (d && d.groups) || []);
      groupsPromise.catch(() => { groupsPromise = null; });
    }
    return groupsPromise;
  }

  /**
   * "Your Groups": every Group this person leads, as cards in `container`,
   * the current one marked and each other one with an Open button. Hidden
   * when they lead only one Group.
   */
  async function renderList({ api, token, container }) {
    if (!api || !token || !container) return;
    let groups;
    try { groups = await list(api, token); } catch (e) { container.hidden = true; return; }
    if (groups.length < 2) { container.hidden = true; container.innerHTML = ""; return; }
    injectCss();
    container.innerHTML = `
      <h3 style="margin:0 0 4px;font-size:14px;">Your Groups (${groups.length})</h3>
      <p class="card-subtitle" style="margin:0 0 10px;">You lead each of these Groups. This page shows one Group at a time -- open another to see its ToTs, trainees and work.</p>
      <div class="gsw-cards">
        ${groups
          .map(
            (g) => `<div class="gsw-card${g.current ? " current" : ""}">
              <div class="gsw-card-name" dir="auto">${esc(g.groupName)}</div>
              ${g.current
                ? `<span class="gsw-card-tag"><i class="fa fa-check" aria-hidden="true"></i> Showing now</span>`
                : `<button type="button" class="gsw-card-open" data-id="${Number(g.accountId)}">Open${g.unreadNotifications ? ` <span class="gsw-count" title="Unread notifications">${Number(g.unreadNotifications)}</span>` : ""}</button>`}
            </div>`
          )
          .join("")}
      </div>`;
    container.hidden = false;
    container.querySelectorAll(".gsw-card-open").forEach((b) =>
      b.addEventListener("click", async () => {
        container.querySelectorAll(".gsw-card-open").forEach((x) => (x.disabled = true));
        b.textContent = "Opening…";
        try {
          await switchTo(api, token, Number(b.dataset.id));
        } catch (err) {
          container.querySelectorAll(".gsw-card-open").forEach((x) => (x.disabled = false));
          b.textContent = "Open";
          if (typeof showToast === "function") showToast(err.message, "error");
          else alert(err.message);
        }
      })
    );
  }

  async function mount({ api, token, mountBefore }) {
    if (!api || !token || !mountBefore) return;
    let groups;
    try {
      groups = await list(api, token);
    } catch (e) {
      return; // the console works exactly as before without the switcher
    }
    const current = groups.find((g) => g.current);

    // Signed into an account that has no Group (e.g. their main account after
    // being unassigned from it) while they DO lead other Groups: open the
    // first of those -- once per tab, so a failure can never loop.
    if (!current && groups.length) {
      let tried = false;
      try { tried = sessionStorage.getItem(AUTO_KEY) === "1"; sessionStorage.setItem(AUTO_KEY, "1"); } catch (e) {}
      if (!tried) {
        try { await switchTo(api, token, groups[0].accountId); } catch (e) {}
        return;
      }
    }
    try { sessionStorage.removeItem(AUTO_KEY); } catch (e) {}
    if (groups.length < 2 || !current) return;

    injectCss();
    const others = groups.filter((g) => !g.current);
    const otherUnread = others.reduce((n, g) => n + (g.unreadNotifications || 0), 0);
    const wrap = document.createElement("div");
    wrap.className = "gsw";
    wrap.innerHTML = `
      <button type="button" class="gsw-btn" aria-haspopup="menu" aria-expanded="false" title="Switch Group">
        <i class="fa fa-people-group" aria-hidden="true"></i>
        <span class="gsw-label">Group:</span>
        <span class="gsw-name" dir="auto">${esc(current.groupName)}</span>
        ${otherUnread ? `<span class="gsw-dot" title="${otherUnread} unread in your other Groups" aria-label="${otherUnread} unread notifications in your other Groups"></span>` : ""}
        <i class="fa fa-chevron-down" aria-hidden="true" style="font-size:11px;"></i>
      </button>
      <div class="gsw-menu" role="menu">
        <div class="gsw-head">Your Groups</div>
        ${groups
          .map(
            (g) => `<button type="button" class="gsw-item" role="menuitem" data-id="${Number(g.accountId)}" aria-current="${g.current}">
              <span class="gsw-check">${g.current ? '<i class="fa fa-check" aria-hidden="true"></i>' : ""}</span>
              <span class="gsw-item-name" dir="auto">${esc(g.groupName)}</span>
              ${!g.current && g.unreadNotifications ? `<span class="gsw-count" title="Unread notifications">${Number(g.unreadNotifications)}</span>` : ""}
            </button>`
          )
          .join("")}
      </div>`;
    mountBefore.parentNode.insertBefore(wrap, mountBefore);

    const btn = wrap.querySelector(".gsw-btn");
    const close = () => { wrap.classList.remove("open"); btn.setAttribute("aria-expanded", "false"); };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = !wrap.classList.contains("open");
      wrap.classList.toggle("open", open);
      btn.setAttribute("aria-expanded", String(open));
      if (open) {
        const first = wrap.querySelector('.gsw-item[aria-current="false"]');
        if (first) first.focus();
      }
    });
    document.addEventListener("click", (e) => { if (!wrap.contains(e.target)) close(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && wrap.classList.contains("open")) { close(); btn.focus(); } });

    wrap.querySelectorAll(".gsw-item").forEach((item) =>
      item.addEventListener("click", async () => {
        const g = groups.find((x) => x.accountId === Number(item.dataset.id));
        if (!g || g.current) { close(); return; }
        wrap.querySelectorAll(".gsw-item").forEach((b) => (b.disabled = true));
        item.querySelector(".gsw-item-name").textContent = `Opening ${g.groupName}…`;
        try {
          await switchTo(api, token, g.accountId);
        } catch (err) {
          wrap.querySelectorAll(".gsw-item").forEach((b) => (b.disabled = false));
          item.querySelector(".gsw-item-name").textContent = g.groupName;
          if (typeof showToast === "function") showToast(err.message, "error");
          else alert(err.message);
        }
      })
    );
  }

  window.GroupSwitcher = { mount, renderList };
})();
