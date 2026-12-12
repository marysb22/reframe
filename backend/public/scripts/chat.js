// Chat 2027 -- the one chat UI for Master Trainers, ToTs and Trainees.
// Talks only to /api/chat (src/routes/chat.js) plus /api/chat-rooms for
// group management; the server decides who may talk to whom.
//
//   ReframeChat.mount(element, { showSection })   once per page
//   ReframeChat.openWith(userId)                  open (or start) a chat with someone
//   ReframeChat.refreshUnread()                   re-read the badge
//
// Behaviour:
//  - optimistic send with a clientMsgId; a retry reuses it, so the server
//    stores one message however many times it is sent;
//  - live updates over socket.io, with catch-up (?after=) after a reconnect
//    and a slow polling fallback while the socket is down;
//  - read/delivered pointers move forward only (server enforces it too);
//  - edit within 15 min and unsend within 24 h, own messages only, timed by
//    the server clock (editableFor / unsendableFor);
//  - typing indicator and online dot; no "last seen".
(function () {
  "use strict";

  const API = (window.API_BASE || "") + "/api";
  const UPLOADS = (window.API_BASE || "") + "/uploads";
  const PAGE = 40;
  // Only while the live connection is down.
  const POLL_MS = 8000;
  const TYPING_IDLE_MS = 1200; // no key for this long = stopped typing
  const TYPING_RESEND_MS = 1000; // "still typing" re-sent this often
  const TYPING_SHOW_MS = 2200; // receiver hides it if nothing more comes
  const getToken = () => localStorage.getItem("token") || localStorage.getItem("reframe_token") || "";

  function me() {
    try {
      const p = JSON.parse(atob(getToken().split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return { id: Number(p.id), role: p.role };
    } catch (e) {
      return { id: 0, role: "" };
    }
  }

  async function api(path, opts = {}) {
    const headers = { Authorization: `Bearer ${getToken()}`, ...(opts.headers || {}) };
    let body = opts.body;
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(API + path, { method: opts.method || "GET", headers, body });
    } catch (e) {
      return { ok: false, status: 0, body: { error: "No connection" } };
    }
    if (res.status === 401) {
      window.location.href = "login.html";
      return { ok: false, status: 401, body: null };
    }
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body: json || {} };
  }

  // ---------- helpers ----------
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function linkify(escaped) {
    return escaped.replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  }
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
  const toDate = (v) => (v instanceof Date ? v : new Date(v));
  const timeOf = (v) => toDate(v).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  function dayLabel(v) {
    const d = toDate(v);
    const today = new Date();
    const y = new Date();
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
  }
  function shortTime(v) {
    if (!v) return "";
    const d = toDate(v);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return timeOf(d);
    if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: "short" });
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
  }
  const fileSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
  function avatar(name, photo, { group = false, online = false, sm = false } = {}) {
    const inner = photo && !group ? `<img data-photo="${esc(photo)}" alt="" hidden>` : "";
    return `<span class="rc-avatar${group ? " group" : ""}${sm ? " sm" : ""}${online ? " online" : ""}"${online ? ' title="Online"' : ""}><i class="fa-solid ${group ? "fa-users" : "fa-user"}" aria-hidden="true"></i>${inner}</span>`;
  }

  // ---------- state ----------
  const S = {
    el: null,
    me: me(),
    opts: {},
    conversations: [],
    filter: "all",
    search: "",
    active: null, // conversation key
    threads: new Map(), // key -> { messages: [], hasMore, receipts, loading }
    online: new Set(),
    typing: new Map(), // key -> Map(userId -> timeout)
    socket: null,
    connected: false,
    editing: null, // message being edited
    file: null,
    lastTyping: 0,
    pollTimer: null,
  };
  const isSupervisor = () => S.me.role === "supervisor";
  const convOf = (key) => S.conversations.find((c) => c.key === key) || null;
  const thread = (key) => {
    if (!S.threads.has(key)) S.threads.set(key, { messages: [], hasMore: false, receipts: { readUpTo: 0, deliveredUpTo: 0 }, loaded: false });
    return S.threads.get(key);
  };
  const viewing = (key) => key && S.active === key && document.visibilityState === "visible" && S.el && S.el.offsetParent !== null;

  // ---------- skeleton ----------
  function mount(el, opts = {}) {
    if (!el || S.el) return;
    S.el = el;
    S.opts = opts;
    el.classList.add("rc");
    el.innerHTML = `
      <aside class="rc-side" aria-label="Conversations">
        <div class="rc-side-head">
          <div class="rc-side-title">
            <h2>Chats</h2>
            <button type="button" class="rc-icon-btn" data-rc="new" title="New message" aria-label="New message"><i class="fa-solid fa-pen-to-square"></i></button>
            ${isSupervisor() ? '<button type="button" class="rc-icon-btn" data-rc="new-group" title="New group" aria-label="New group"><i class="fa-solid fa-user-group"></i></button>' : ""}
          </div>
          <label class="rc-search"><i class="fa-solid fa-magnifying-glass"></i><input type="search" placeholder="Search chats" aria-label="Search conversations" data-rc="search"></label>
        </div>
        <div class="rc-filters" role="tablist">
          <button type="button" class="rc-filter active" data-filter="all">All</button>
          <button type="button" class="rc-filter" data-filter="direct">Direct</button>
          <button type="button" class="rc-filter" data-filter="group">Groups</button>
        </div>
        <ul class="rc-list" data-rc="list"><li class="rc-list-empty">Loading…</li></ul>
      </aside>
      <main class="rc-main">
        <div class="rc-empty rc-welcome" data-rc="empty"><span class="rc-welcome-icon"><i class="fa-regular fa-comments"></i></span><strong>Your messages</strong><span>Choose a chat on the left, or start a new one with the pen button.</span></div>
        <div class="rc-conn" data-rc="conn" hidden>Reconnecting… messages will sync automatically.</div>
        <header class="rc-head" data-rc="head" hidden></header>
        <div class="rc-scroll" data-rc="scroll" hidden><button type="button" class="rc-older" data-rc="older" hidden>Load earlier messages</button><div data-rc="msgs"></div></div>
        <div class="rc-typing" data-rc="typing" hidden></div>
        <form class="rc-compose" data-rc="compose" hidden autocomplete="off">
          <div class="rc-editing" data-rc="editing" hidden><i class="fa-solid fa-pen"></i><span></span><button type="button" data-rc="cancel-edit" aria-label="Cancel edit"><i class="fa-solid fa-xmark"></i></button></div>
          <div class="rc-chip" data-rc="chip" hidden><i class="fa-solid fa-paperclip"></i><span></span><button type="button" data-rc="clear-file" aria-label="Remove file"><i class="fa-solid fa-xmark"></i></button></div>
          <div class="rc-compose-row">
            <button type="button" class="rc-icon-btn" data-rc="attach" title="Attach a file" aria-label="Attach a file" hidden><i class="fa-solid fa-paperclip"></i></button>
            <input type="file" data-rc="file" hidden>
            <textarea class="rc-input" data-rc="input" rows="1" maxlength="4000" placeholder="Type a message" aria-label="Message"></textarea>
            <button type="submit" class="rc-send" data-rc="send" title="Send" aria-label="Send" disabled><i class="fa-solid fa-paper-plane"></i></button>
          </div>
          <div class="rc-hint" data-rc="hint" hidden></div>
        </form>
        <div class="rc-readonly" data-rc="readonly" hidden><span>This is an earlier thread. New messages go to your direct chat.</span><button type="button" data-rc="goto-dm">Open direct chat</button></div>
      </main>`;
    bindUi();
    window.addEventListener("resize", fitHeight);
    if (window.IntersectionObserver) new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) fitHeight(); }).observe(el);
    loadConversations();
    connectSocket();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        syncAll();
        if (S.active) markRead(S.active);
      }
    });
  }
  const $ = (name) => S.el.querySelector(`[data-rc="${name}"]`);

  function bindUi() {
    $("search").addEventListener("input", (e) => { S.search = e.target.value.trim().toLowerCase(); renderList(); });
    S.el.querySelectorAll(".rc-filter").forEach((b) => b.addEventListener("click", () => {
      S.filter = b.dataset.filter;
      S.el.querySelectorAll(".rc-filter").forEach((x) => x.classList.toggle("active", x === b));
      renderList();
    }));
    $("new").addEventListener("click", openContactPicker);
    if ($("new-group")) $("new-group").addEventListener("click", () => openGroupEditor(null));
    $("list").addEventListener("click", (e) => {
      const item = e.target.closest("[data-key]");
      if (item) openConversation(item.dataset.key);
    });
    $("older").addEventListener("click", loadOlder);
    $("goto-dm").addEventListener("click", () => { const c = convOf(S.active); if (c && c.peerId) openWith(c.peerId); });
    $("scroll").addEventListener("scroll", () => {
      const sc = $("scroll");
      if (sc.scrollTop < 60 && !$("older").hidden) loadOlder();
    });
    const input = $("input");
    input.addEventListener("input", () => {
      autoGrow();
      updateSendState();
      // "typing…" follows the actual typing: it stops when the box is
      // emptied, or 1.2 s after the last key.
      clearTimeout(S.typingIdle);
      if (!input.value.trim()) return sendTyping(false);
      sendTyping(true);
      S.typingIdle = setTimeout(() => sendTyping(false), TYPING_IDLE_MS);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit();
      } else if (e.key === "Escape" && S.editing) {
        cancelEdit();
      } else if (e.key === "ArrowUp" && !input.value && !S.editing) {
        const last = [...thread(S.active).messages].reverse().find((m) => m.mine && m.editableFor > 0 && !m.unsent && !m.pending);
        if (last) { e.preventDefault(); startEdit(last.id); }
      }
    });
    input.addEventListener("blur", () => sendTyping(false));
    $("compose").addEventListener("submit", (e) => { e.preventDefault(); submit(); });
    $("cancel-edit").addEventListener("click", cancelEdit);
    $("attach").addEventListener("click", () => $("file").click());
    $("file").addEventListener("change", () => {
      const f = $("file").files[0];
      if (!f) return;
      if (f.size > 20 * 1024 * 1024) { hint("Files can be at most 20 MB.", true); $("file").value = ""; return; }
      S.file = f;
      $("chip").hidden = false;
      $("chip").querySelector("span").textContent = `${f.name} · ${fileSize(f.size)}`;
      updateSendState();
    });
    $("clear-file").addEventListener("click", clearFile);
    $("msgs").addEventListener("click", onMessageClick);
  }
  function autoGrow() {
    const i = $("input");
    i.style.height = "auto";
    i.style.height = Math.min(i.scrollHeight, 140) + "px";
    i.style.overflowY = i.scrollHeight > 140 ? "auto" : "hidden";
  }
  /** Fill the screen below the page header (desktop and mobile alike). */
  function fitHeight() {
    if (!S.el || S.el.offsetParent === null) return;
    const top = S.el.getBoundingClientRect().top + window.scrollY;
    S.el.style.height = Math.max(420, Math.round(window.innerHeight - top - 24)) + "px";
  }
  function updateSendState() {
    $("send").disabled = !($("input").value.trim() || S.file);
  }
  function hint(text, error) {
    const h = $("hint");
    h.hidden = !text;
    h.textContent = text || "";
    h.classList.toggle("error", !!error);
  }
  function clearFile() {
    S.file = null;
    $("file").value = "";
    $("chip").hidden = true;
    updateSendState();
  }

  // ---------- conversation list ----------
  function reloadList() {
    if (S.listLoading) { S.listAgain = true; return; }
    S.listLoading = true;
    loadConversations().catch(() => {}).finally(() => {
      S.listLoading = false;
      if (S.listAgain) { S.listAgain = false; reloadList(); }
    });
  }
  async function loadConversations() {
    const r = await api("/chat/conversations");
    if (!r.ok) {
      if (r.status === 503) $("list").innerHTML = '<li class="rc-list-empty">Chat is being updated. Please try again later.</li>';
      return;
    }
    const fresh = r.body.conversations || [];
    // A direct chat opened just now with no message yet is not in the
    // server's list (only chats with messages are): keep it while open.
    if (S.active && !fresh.some((c) => c.key === S.active)) {
      const keep = S.conversations.find((c) => c.key === S.active && c.type === "direct");
      if (keep) fresh.unshift(keep);
    }
    S.conversations = fresh;
    renderList();
    renderBadge();
    refreshPresence();
    if (S.active) renderHead();
  }
  function sortConversations() {
    S.conversations.sort((a, b) => String(b.activityAt || "").localeCompare(String(a.activityAt || "")));
  }
  function renderList() {
    sortConversations();
    const q = S.search;
    const items = S.conversations.filter((c) => (S.filter === "all" || c.type === S.filter) && (!q || String(c.title || "").toLowerCase().includes(q)));
    const counts = { direct: 0, group: 0 };
    S.conversations.forEach((c) => { counts[c.type] += c.unread; });
    S.el.querySelectorAll(".rc-filter").forEach((b) => {
      const n = b.dataset.filter === "all" ? counts.direct + counts.group : counts[b.dataset.filter];
      b.innerHTML = `${esc(b.textContent.replace(/\s*\d+\+?$/, ""))}${n ? `<span class="rc-count">${n > 99 ? "99+" : n}</span>` : ""}`;
    });
    if (!items.length) {
      $("list").innerHTML = `<li class="rc-list-empty">${q ? "No matches." : S.filter === "group" ? "No group chats yet." : "No conversations yet. Start one with the pen button."}</li>`;
      return;
    }
    $("list").innerHTML = items.map((c) => {
      const last = c.last;
      let preview = "";
      if (last) {
        const who = c.type === "group" && !last.mine && last.senderName ? `${String(last.senderName).split(" ")[0]}: ` : last.mine ? "You: " : "";
        preview = last.unsent ? `${who}<i>Message unsent</i>` : esc(who + (last.text || ""));
      }
      const t = typingNames(c.key);
      if (t) preview = `<span style="color:var(--rc-accent)">${esc(t)}</span>`;
      return `<li><button type="button" class="rc-item${c.key === S.active ? " active" : ""}${c.unread ? " unread" : ""}" data-key="${esc(c.key)}">
          ${avatar(c.title, c.photo, { group: c.type === "group", online: c.type === "direct" && S.online.has(c.peerId) })}
          <span class="rc-item-body">
            <span class="rc-item-top"><span class="rc-item-name">${esc(c.title)}${c.earlier ? ' <span class="rc-tag">Earlier</span>' : ""}</span><span class="rc-item-time">${esc(shortTime(last ? last.createdAt : null))}</span></span>
            <span class="rc-item-bottom"><span class="rc-item-last">${preview || '<span style="opacity:.7">No messages yet</span>'}</span>${c.unread ? `<span class="rc-badge">${c.unread > 99 ? "99+" : c.unread}</span>` : ""}</span>
          </span></button></li>`;
    }).join("");
    loadImages();
  }
  function totalUnread() {
    return S.conversations.reduce((n, c) => n + (Number(c.unread) || 0), 0);
  }
  function renderBadge() {
    const n = totalUnread();
    const el = document.getElementById("chatNavUnreadBadge");
    if (el) {
      const label = n > 99 ? "99+" : String(n);
      el.textContent = label;
      el.classList.toggle("wide", label.length > 1);
      el.style.setProperty("display", n > 0 ? "inline-flex" : "none", "important");
    }
    if (typeof S.opts.onUnread === "function") S.opts.onUnread(n);
  }

  // ---------- open a conversation ----------
  async function openConversation(key) {
    if (!key) return;
    if (S.editing) cancelEdit();
    clearFile();
    S.active = key;
    S.el.classList.add("has-active");
    $("empty").hidden = true;
    ["head", "scroll", "compose"].forEach((n) => ($(n).hidden = false));
    const earlier = !!(convOf(key) || {}).earlier;
    $("compose").hidden = earlier;
    $("readonly").hidden = !earlier;
    fitHeight();
    $("attach").hidden = !key.startsWith("room:");
    hint("");
    renderList();
    renderHead();
    const t = thread(key);
    // Online status of this chat's person, asked right away (not only when
    // the list loads), so the header shows it as soon as the chat opens.
    const oc = convOf(key);
    if (oc && oc.type === "direct" && oc.peerId) refreshPresence([oc.peerId]);
    if (!t.loaded) {
      // Never a blank box while the messages load.
      $("msgs").innerHTML = '<div class="rc-empty rc-loading">Loading messages…</div>';
      $("older").hidden = true;
      const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages?limit=${PAGE}`);
      if (S.active !== key) return;
      if (!r.ok) {
        $("msgs").innerHTML = `<div class="rc-empty">${esc(r.body.error || "Couldn't open this conversation.")}</div>`;
        if (r.status === 404) { S.conversations = S.conversations.filter((c) => c.key !== key); renderList(); }
        return;
      }
      t.messages = r.body.messages;
      t.hasMore = r.body.hasMore;
      t.receipts = r.body.receipts;
      t.loaded = true;
    }
    renderMessages({ toBottom: true });
    markRead(key);
    if (!earlier) $("input").focus({ preventScroll: true });
  }

  async function openWith(userId) {
    const existing = S.conversations.find((c) => c.type === "direct" && !c.earlier && Number(c.peerId) === Number(userId));
    if (typeof S.opts.showSection === "function") S.opts.showSection();
    if (existing) return openConversation(existing.key);
    const r = await api("/chat/open", { method: "POST", body: { userId } });
    if (!r.ok) { toast("Chat", r.body.error || "Couldn't open this chat."); return; }
    if (!convOf(r.body.key)) await loadConversations();
    if (!convOf(r.body.key)) {
      // A brand-new conversation with no messages yet: show it at the top.
      const contacts = (await api("/chat/contacts")).body.contacts || [];
      const p = contacts.find((x) => Number(x.id) === Number(userId)) || {};
      S.conversations.unshift({ key: r.body.key, type: "direct", title: p.name || "Conversation", photo: p.photo, peerId: Number(userId), peerRole: p.role, unread: 0, last: null, activityAt: new Date().toISOString() });
    }
    openConversation(r.body.key);
  }

  function renderHead() {
    const c = convOf(S.active);
    if (!c) return;
    const typing = typingNames(S.active);
    let sub;
    if (typing) sub = `<span class="rc-dots"><span></span><span></span><span></span></span> ${esc(typing)}`;
    else if (c.type === "group") sub = `${c.memberCount} members`;
    else if (c.earlier) sub = `${esc(c.peerRole || "")} · Earlier thread (read only)`;
    else if (S.online.has(c.peerId)) sub = `<span class="rc-on">Online</span>${c.peerRole ? ` · ${esc(c.peerRole)}` : ""}`;
    else sub = esc(c.peerRole || "");
    $("head").innerHTML = `
      <button type="button" class="rc-icon-btn rc-back" data-rc="back" aria-label="Back"><i class="fa-solid fa-arrow-left"></i></button>
      ${avatar(c.title, c.photo, { group: c.type === "group", online: c.type === "direct" && S.online.has(c.peerId) })}
      <div class="rc-head-text"><div class="rc-head-title">${esc(c.title)}</div><div class="rc-head-sub${typing ? " typing" : ""}">${sub}</div></div>
      ${c.type === "group" && c.canManage ? '<button type="button" class="rc-icon-btn" data-rc="manage" title="Group settings" aria-label="Group settings"><i class="fa-solid fa-gear"></i></button>' : ""}`;
    $("back").addEventListener("click", () => {
      S.active = null;
      S.el.classList.remove("has-active");
      ["head", "scroll", "compose", "typing", "readonly"].forEach((n) => ($(n).hidden = true));
      $("empty").hidden = false;
      renderList();
    });
    loadImages();
    if ($("manage")) $("manage").addEventListener("click", () => openGroupEditor(Number(S.active.split(":")[1])));
  }

  // ---------- messages ----------
  function tickFor(m, receipts) {
    if (!m.mine) return "";
    if (m.failed) return '<i class="fa-solid fa-circle-exclamation rc-tick failed" title="Not sent"></i>';
    if (m.pending) return '<i class="fa-regular fa-clock rc-tick" title="Sending"></i>';
    if (m.unsent) return "";
    if (m.id <= receipts.readUpTo) return '<i class="fa-solid fa-check-double rc-tick read" title="Read"></i>';
    if (m.id <= receipts.deliveredUpTo) return '<i class="fa-solid fa-check-double rc-tick" title="Delivered"></i>';
    return '<i class="fa-solid fa-check rc-tick" title="Sent"></i>';
  }
  function bodyOf(m) {
    if (m.unsent) return `<span class="rc-unsent"><i class="fa-solid fa-ban"></i>Message unsent</span>`;
    let html = "";
    if (m.attachment) {
      const a = m.attachment;
      if (/^image\//.test(a.mime || "")) html += `<img class="rc-img" data-file="${esc(a.filename)}" alt="${esc(a.originalName)}">`;
      else html += `<div class="rc-file"><i class="fa-regular fa-file"></i><div style="min-width:0"><div class="rc-file-name">${esc(a.originalName)}</div><div class="rc-file-size">${fileSize(a.size || 0)} · <button type="button" data-download="${esc(a.filename)}" data-name="${esc(a.originalName)}">Download</button></div></div></div>`;
    } else if (m.localFile) {
      html += `<div class="rc-file"><i class="fa-regular fa-file"></i><div class="rc-file-name">${esc(m.localFile)}</div></div>`;
    }
    if (m.content) html += `<span class="rc-text">${linkify(esc(m.content))}</span>`;
    return html;
  }
  function renderMessages({ toBottom = false, keepAnchor = null } = {}) {
    const key = S.active;
    const t = thread(key);
    const c = convOf(key) || {};
    const sc = $("scroll");
    const nearBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120;
    const prevHeight = sc.scrollHeight;
    $("older").hidden = !t.hasMore;
    let html = "";
    let prev = null;
    let prevDay = "";
    if (!t.messages.length) html = '<div class="rc-empty" style="margin-top:40px">No messages yet. Say hello 👋</div>';
    t.messages.forEach((m) => {
      const day = toDate(m.createdAt).toDateString();
      if (day !== prevDay) {
        html += `<div class="rc-day"><span>${esc(dayLabel(m.createdAt))}</span></div>`;
        prevDay = day;
        prev = null;
      }
      const first = !prev || prev.senderId !== m.senderId || toDate(m.createdAt) - toDate(prev.createdAt) > 5 * 60000;
      const showName = c.type === "group" && !m.mine && first;
      const actions = m.id && !m.pending && !m.failed
        ? `<div class="rc-actions">${m.mine && !m.unsent && m.editableFor > 0 && m.content != null ? `<button type="button" data-act="edit" data-id="${m.id}" title="Edit" aria-label="Edit"><i class="fa-solid fa-pen"></i></button>` : ""}<button type="button" data-act="delete" data-id="${m.id}" title="Delete" aria-label="Delete"><i class="fa-regular fa-trash-can"></i></button></div>`
        : "";
      html += `<div class="rc-row${m.mine ? " mine" : ""}${first ? " first" : ""}" data-mid="${esc(m.id || m.clientMsgId)}">
        ${!m.mine && c.type === "group" ? `<span class="rc-avatar-slot">${first ? avatar(m.senderName, m.senderPhoto, { sm: true }) : ""}</span>` : ""}
        <div class="rc-bubble">${actions}${showName ? `<div class="rc-sender">${esc(m.senderName || "")}</div>` : ""}${bodyOf(m)}<span class="rc-meta">${m.editedAt && !m.unsent ? '<span class="rc-edited">edited</span> · ' : ""}${esc(timeOf(m.createdAt))}${tickFor(m, t.receipts)}</span>${m.failed ? `<button type="button" class="rc-retry" data-act="retry" data-cid="${esc(m.clientMsgId)}">${esc(m.failed === true ? "Retry" : m.failed + " · Retry")}</button>` : ""}</div>
      </div>`;
      prev = m;
    });
    $("msgs").innerHTML = html;
    loadImages();
    if (toBottom || (nearBottom && !keepAnchor)) sc.scrollTop = sc.scrollHeight;
    else if (keepAnchor) sc.scrollTop = sc.scrollHeight - prevHeight + sc.scrollTop;
  }

  // Images are fetched with the Authorization header (no token in URLs).
  const blobCache = new Map();
  async function fileBlobUrl(filename, sub = "chat") {
    const cacheKey = sub + "/" + filename;
    if (blobCache.has(cacheKey)) return blobCache.get(cacheKey);
    const p = fetch(`${UPLOADS}/${sub}/${encodeURIComponent(filename)}`, { headers: { Authorization: `Bearer ${getToken()}` } })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(r.status === 403 ? "This file is no longer available" : "Couldn't load the file"))))
      .then((b) => URL.createObjectURL(b));
    blobCache.set(cacheKey, p);
    p.catch(() => blobCache.delete(cacheKey));
    return p;
  }
  function loadImages() {
    S.el.querySelectorAll("img[data-photo]:not([src])").forEach((img) => {
      fileBlobUrl(img.dataset.photo, "photos").then((u) => { img.src = u; img.hidden = false; }).catch(() => img.remove());
    });
    S.el.querySelectorAll("img.rc-img[data-file]:not([src])").forEach((img) => {
      fileBlobUrl(img.dataset.file).then((u) => (img.src = u)).catch(() => img.replaceWith(Object.assign(document.createElement("span"), { className: "rc-unsent", textContent: "Image unavailable" })));
    });
  }

  async function onMessageClick(e) {
    const btn = e.target.closest("[data-act],[data-download]");
    const img = e.target.closest("img.rc-img");
    if (img && img.src) {
      const v = document.createElement("div");
      v.className = "rc-viewer";
      v.innerHTML = `<img src="${img.src}" alt="">`;
      v.addEventListener("click", () => v.remove());
      document.body.appendChild(v);
      return;
    }
    if (!btn) return;
    if (btn.dataset.download) {
      try {
        const u = await fileBlobUrl(btn.dataset.download);
        const a = document.createElement("a");
        a.href = u;
        a.download = btn.dataset.name || "file";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } catch (err) {
        toast("File", err.message);
      }
      return;
    }
    const act = btn.dataset.act;
    if (act === "edit") startEdit(Number(btn.dataset.id));
    else if (act === "delete") askDelete(Number(btn.dataset.id));
    else if (act === "retry") retry(btn.dataset.cid);
  }

  async function loadOlder() {
    const key = S.active;
    const t = thread(key);
    if (!t.hasMore || t.loadingOlder) return;
    const oldest = t.messages.find((m) => m.id);
    if (!oldest) return;
    t.loadingOlder = true;
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages?limit=${PAGE}&before=${oldest.id}`);
    t.loadingOlder = false;
    if (!r.ok || S.active !== key) return;
    const have = new Set(t.messages.map((m) => m.id));
    t.messages = r.body.messages.filter((m) => !have.has(m.id)).concat(t.messages);
    t.hasMore = r.body.hasMore;
    renderMessages({ keepAnchor: true });
  }

  /** Inserts or replaces one message in its thread (dedupe by id / clientMsgId). */
  function upsert(key, msg) {
    const t = thread(key);
    let i = t.messages.findIndex((m) => (msg.id && m.id === msg.id) || (msg.clientMsgId && m.clientMsgId === msg.clientMsgId && m.mine));
    if (i >= 0) {
      t.messages[i] = { ...t.messages[i], ...msg, pending: false, failed: false };
    } else {
      t.messages.push(msg);
      t.messages.sort((a, b) => (a.id || Infinity) - (b.id || Infinity));
    }
    return i < 0;
  }

  // ---------- send / retry ----------
  async function submit() {
    if (S.editing) return saveEdit();
    const key = S.active;
    const text = $("input").value.trim();
    const file = S.file;
    if (!key || (!text && !file)) return;
    if (text.length > 4000) return hint("Messages can be at most 4000 characters.", true);
    const msg = { id: 0, clientMsgId: uuid(), senderId: S.me.id, mine: true, content: text || null, localFile: file ? file.name : null, createdAt: new Date().toISOString(), pending: true, editableFor: 0, unsendableFor: 0 };
    thread(key).messages.push(msg);
    $("input").value = "";
    autoGrow();
    clearFile();
    hint("");
    sendTyping(false);
    renderMessages({ toBottom: true });
    msg._file = file;
    await deliver(key, msg);
  }
  async function deliver(key, msg) {
    let body;
    if (msg._file) {
      body = new FormData();
      if (msg.content) body.append("content", msg.content);
      body.append("clientMsgId", msg.clientMsgId);
      body.append("attachment", msg._file);
    } else {
      body = { content: msg.content, clientMsgId: msg.clientMsgId };
    }
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages`, { method: "POST", body });
    const t = thread(key);
    const local = t.messages.find((m) => m.clientMsgId === msg.clientMsgId && m.mine);
    if (r.ok) {
      upsert(key, r.body.message);
      bumpConversation(key, r.body.message);
    } else if (local) {
      local.pending = false;
      local.failed = r.status === 429 ? "Too fast" : r.status === 0 ? "Offline" : r.body.error ? "Not sent" : true;
      if (r.status === 400 || r.status === 404) hint(r.body.error || "Couldn't send.", true);
    }
    if (S.active === key) renderMessages();
  }
  function retry(cid) {
    const key = S.active;
    const m = thread(key).messages.find((x) => x.clientMsgId === cid && x.mine);
    if (!m) return;
    m.failed = false;
    m.pending = true;
    renderMessages();
    deliver(key, m);
  }
  /** Moves a conversation to the top with this message as its preview. */
  function bumpConversation(key, m) {
    const c = convOf(key);
    if (!c) { loadConversations(); return; }
    if (!c.last || m.id >= (c.last.id || 0)) {
      c.last = { id: m.id, senderId: m.senderId, senderName: m.senderName, mine: m.mine, text: m.unsent ? null : m.content || (m.attachment ? `📎 ${m.attachment.originalName}` : ""), unsent: m.unsent, createdAt: m.createdAt };
      c.activityAt = m.createdAt;
    }
    renderList();
  }

  // ---------- edit / unsend ----------
  function startEdit(id) {
    const m = thread(S.active).messages.find((x) => x.id === id);
    if (!m || !m.mine || m.unsent || !(m.editableFor > 0)) return;
    S.editing = m;
    $("editing").hidden = false;
    $("editing").querySelector("span").textContent = "Editing message";
    clearFile();
    $("attach").hidden = true;
    $("input").value = m.content || "";
    autoGrow();
    updateSendState();
    $("input").focus();
  }
  function cancelEdit() {
    S.editing = null;
    $("editing").hidden = true;
    $("attach").hidden = !(S.active || "").startsWith("room:");
    $("input").value = "";
    autoGrow();
    updateSendState();
  }
  async function saveEdit() {
    const m = S.editing;
    const key = S.active;
    const text = $("input").value.trim();
    if (!text) return hint("Write the new message, or press Esc to cancel.", true);
    cancelEdit();
    if (text === m.content) return;
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages/${m.id}`, { method: "PATCH", body: { content: text } });
    if (!r.ok) return hint(r.body.error || "Couldn't edit the message.", true);
    upsert(key, r.body.message);
    renderMessages();
  }
  function askDelete(id) {
    const key = S.active;
    const m = thread(key).messages.find((x) => x.id === id);
    if (!m) return;
    const canUnsend = m.mine && !m.unsent && m.unsendableFor > 0;
    const d = modal("Delete message?",
      `<p class="rc-confirm-text">${canUnsend ? "You can remove this message for everyone, or only from your chat." : "This removes the message from your chat only. Others will still see it."}</p>`,
      `<button type="button" class="rc-btn" data-close>Cancel</button>
       <button type="button" class="rc-btn" data-do="hide">Delete for me</button>
       ${canUnsend ? '<button type="button" class="rc-btn danger-fill" data-do="unsend">Unsend for everyone</button>' : ""}`);
    d.wrap.classList.add("rc-confirm");
    d.wrap.addEventListener("click", (e) => {
      const b = e.target.closest("[data-do]");
      if (!b) return;
      d.close();
      if (b.dataset.do === "unsend") unsend(id, key);
      else hideForMe(id, key);
    });
  }
  async function hideForMe(id, key) {
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages/${id}/hide`, { method: "POST" });
    if (!r.ok) return hint(r.body.error || "Couldn't delete the message.", true);
    dropMessage(key, id, r.body.unread);
  }
  function dropMessage(key, id, unread) {
    const t = thread(key);
    t.messages = t.messages.filter((x) => x.id !== id);
    const c = convOf(key);
    if (c && typeof unread === "number") c.unread = unread;
    if (c && c.last && c.last.id === id) loadConversations();
    else { renderList(); renderBadge(); }
    if (S.active === key) renderMessages();
  }
  async function unsend(id, key = S.active) {
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages/${id}`, { method: "DELETE" });
    if (!r.ok) return hint(r.body.error || "Couldn't unsend the message.", true);
    upsert(key, r.body.message);
    afterUpdate(key, r.body.message);
    renderMessages();
  }
  function afterUpdate(key, m) {
    const c = convOf(key);
    if (c && c.last && c.last.id === m.id) {
      c.last.unsent = m.unsent;
      c.last.text = m.unsent ? null : m.content;
      renderList();
    }
  }

  // ---------- read / delivered ----------
  const readTimers = new Map();
  function markRead(key) {
    if (!viewing(key)) return;
    clearTimeout(readTimers.get(key));
    readTimers.set(key, setTimeout(async () => {
      const t = thread(key);
      const top = t.messages.reduce((n, m) => Math.max(n, m.id || 0), 0);
      const c = convOf(key);
      if (!top || (c && !c.unread && t.readSent >= top)) return;
      t.readSent = top;
      const r = await api(`/chat/conversations/${encodeURIComponent(key)}/read`, { method: "POST", body: { upTo: top } });
      if (r.ok && c) {
        c.unread = r.body.unread;
        renderList();
        renderBadge();
      }
    }, 250));
  }
  const deliveredTimers = new Map();
  function markDelivered(key, id) {
    clearTimeout(deliveredTimers.get(key));
    deliveredTimers.set(key, setTimeout(() => {
      api(`/chat/conversations/${encodeURIComponent(key)}/delivered`, { method: "POST", body: { upTo: id } });
    }, 400));
  }

  // ---------- live ----------
  function connectSocket() {
    if (typeof window.io !== "function") {
      startPolling();
      return;
    }
    // WebSocket first: one connection that stays on one server copy (the
    // host can run several, and polling requests can land on different
    // copies). tryAllTransports falls back to polling when a network
    // refuses WebSockets; a network that holds them open without answering
    // ends in connect_error after `timeout`, and the retry then starts with
    // polling (socket.io's documented fallback).
    const socket = window.io(window.API_BASE, {
      auth: { token: getToken() },
      transports: ["websocket", "polling"],
      tryAllTransports: true,
      timeout: 6000,
      reconnectionDelayMax: 5000,
    });
    // The host stops a server copy after 5 minutes without an HTTP request
    // (an open WebSocket does not count), which cut everyone's live chat.
    // A tiny request every minute while chat is open keeps it running.
    if (!S.keepAlive) {
      S.keepAlive = setInterval(() => {
        fetch(window.API_BASE + "/api/health", { cache: "no-store" }).catch(() => {});
      }, 60 * 1000);
    }
    S.socket = socket;
    let everConnected = false;
    socket.on("connect", () => {
      S.connected = true;
      $("conn").hidden = true;
      stopPolling();
      if (everConnected) syncAll(); // catch up on anything missed while disconnected
      everConnected = true;
      refreshPresence();
    });
    socket.on("disconnect", () => {
      S.connected = false;
      if (everConnected) $("conn").hidden = false;
      startPolling();
    });
    socket.on("connect_error", (err) => {
      // Not a refused login: the transport itself failed -- retry with polling first.
      if (!/auth|session|active/i.test((err && err.message) || "")) socket.io.opts.transports = ["polling", "websocket"];
      startPolling();
    });
    socket.on("chat:message", onLiveMessage);
    // A group I am in was created / renamed / deleted, or I was added/removed.
    // Reloaded at once, not on a timer (browsers slow timers down in a
    // background tab); several signals in a row cost one extra reload at most.
    socket.on("chat:conversations", reloadList);
    socket.on("chat:update", ({ conversation, message }) => {
      if (!S.threads.has(conversation)) return afterUpdate(conversation, message);
      upsert(conversation, message);
      afterUpdate(conversation, message);
      if (message.unsent) loadConversations(); // unread may have dropped
      if (S.active === conversation) renderMessages();
    });
    socket.on("chat:hidden", ({ conversation, id, unread }) => dropMessage(conversation, Number(id), unread));
    socket.on("chat:read", ({ conversation, userId, self, upTo, unread }) => {
      const c = convOf(conversation);
      if (self || Number(userId) === S.me.id) {
        if (c && typeof unread === "number") { c.unread = unread; renderList(); renderBadge(); }
        return;
      }
      if (!S.threads.has(conversation)) return;
      const t = thread(conversation);
      if (c && c.type === "direct") {
        t.receipts.readUpTo = Math.max(t.receipts.readUpTo, upTo);
        t.receipts.deliveredUpTo = Math.max(t.receipts.deliveredUpTo, upTo);
        if (S.active === conversation) renderMessages();
      } else {
        refreshReceipts(conversation);
      }
    });
    socket.on("chat:typing", ({ conversation, userId, typing }) => setTyping(conversation, Number(userId), typing));
    socket.on("chat:presence", ({ userId, online }) => {
      if (online) S.online.add(Number(userId));
      else S.online.delete(Number(userId));
      renderList();
      if (S.active) renderHead();
    });
  }

  function onLiveMessage({ conversation, message }) {
    const isNew = upsert(conversation, message);
    setTyping(conversation, message.senderId, false);
    const c = convOf(conversation);
    if (!c) { loadConversations(); }
    else {
      bumpConversation(conversation, message);
      if (!message.mine && isNew) {
        if (viewing(conversation)) markRead(conversation);
        else {
          c.unread = (Number(c.unread) || 0) + 1;
          renderList();
          renderBadge();
          markDelivered(conversation, message.id);
          notify(c, message);
        }
      }
    }
    if (S.active === conversation) renderMessages();
  }

  async function refreshReceipts(key) {
    const t = thread(key);
    const last = t.messages.reduce((n, m) => Math.max(n, m.id || 0), 0);
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages?after=${last}&limit=1`);
    if (r.ok) {
      t.receipts = r.body.receipts;
      if (S.active === key) renderMessages();
    }
  }

  /** Catch up after a reconnect / when the tab becomes visible again. */
  async function syncAll() {
    await loadConversations();
    for (const [key, t] of S.threads) {
      if (!t.loaded) continue;
      const last = t.messages.reduce((n, m) => Math.max(n, m.id || 0), 0);
      let more = true;
      let after = last;
      while (more) {
        const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages?after=${after}&limit=100`);
        if (!r.ok) {
          if (r.status === 404) S.threads.delete(key);
          break;
        }
        r.body.messages.forEach((m) => upsert(key, m));
        t.receipts = r.body.receipts;
        more = r.body.hasMore && r.body.messages.length > 0;
        after = r.body.messages.length ? r.body.messages[r.body.messages.length - 1].id : after;
      }
      // Edits / unsends of messages already shown: refresh the visible page.
      if (S.active === key) {
        const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages?limit=${Math.min(100, Math.max(PAGE, t.messages.length))}`);
        if (r.ok) r.body.messages.forEach((m) => upsert(key, m));
        renderMessages();
        markRead(key);
      }
    }
  }
  function startPolling() {
    if (S.pollTimer) return;
    S.pollTimer = setInterval(() => { if (document.visibilityState === "visible") syncAll(); }, POLL_MS);
  }
  function stopPolling() {
    clearInterval(S.pollTimer);
    S.pollTimer = null;
  }

  // ---------- typing + presence ----------
  function sendTyping(on) {
    if (!S.socket || !S.connected || !S.active || S.editing) return;
    const now = Date.now();
    if (on && now - S.lastTyping < TYPING_RESEND_MS) return;
    if (!on && !S.lastTyping) return;
    S.lastTyping = on ? now : 0;
    S.socket.emit("chat:typing", { conversation: S.active, typing: on });
  }
  function setTyping(key, userId, on) {
    if (!S.typing.has(key)) S.typing.set(key, new Map());
    const m = S.typing.get(key);
    clearTimeout(m.get(userId));
    // The typer re-sends "typing" every second while typing: if nothing
    // comes for TYPING_SHOW_MS (a lost "stopped" event), hide it anyway.
    if (on) m.set(userId, setTimeout(() => setTyping(key, userId, false), TYPING_SHOW_MS));
    else m.delete(userId);
    renderList();
    if (S.active === key) {
      renderHead();
    }
  }
  function nameOf(key, userId) {
    const c = convOf(key);
    if (c && c.type === "direct") return c.title;
    const m = thread(key).messages.find((x) => x.senderId === userId && x.senderName);
    return m ? m.senderName.split(" ")[0] : "Someone";
  }
  function typingNames(key) {
    const m = S.typing.get(key);
    if (!m || !m.size) return "";
    const c = convOf(key);
    if (c && c.type === "direct") return "typing…";
    const names = [...m.keys()].map((id) => nameOf(key, id));
    return names.length > 2 ? "Several people are typing…" : `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} typing…`;
  }
  // Asks the server who is online. With `only` (ids), updates just those
  // people; otherwise everyone in my direct chats.
  function refreshPresence(only) {
    if (!S.socket || !S.connected) return;
    const ids = only || [...new Set(S.conversations.filter((c) => c.type === "direct" && c.peerId).map((c) => c.peerId))];
    if (!ids.length) return;
    S.socket.emit("chat:presence", ids, (res) => {
      const on = new Set(((res && res.online) || []).map(Number));
      if (only) ids.forEach((id) => (on.has(Number(id)) ? S.online.add(Number(id)) : S.online.delete(Number(id))));
      else S.online = on;
      renderList();
      if (S.active) renderHead();
    });
  }

  // ---------- notifications inside the app ----------
  let toastTimer = null;
  function toast(title, text, onClick) {
    document.querySelectorAll(".rc-toast").forEach((t) => t.remove());
    const t = document.createElement("div");
    t.className = "rc-toast";
    t.setAttribute("role", "status");
    t.innerHTML = `<b>${esc(title)}</b><span>${esc(text)}</span>`;
    t.addEventListener("click", () => { t.remove(); if (onClick) onClick(); });
    document.body.appendChild(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 5000);
  }
  function notify(c, m) {
    const who = c.type === "group" ? `${m.senderName || "Someone"} · ${c.title}` : c.title;
    const text = m.content || (m.attachment ? `📎 ${m.attachment.originalName}` : "New message");
    toast(who, text, () => {
      if (typeof S.opts.showSection === "function") S.opts.showSection();
      openConversation(c.key);
    });
  }

  // ---------- modals: new chat, groups ----------
  function modal(title, bodyHtml, footHtml) {
    const wrap = document.createElement("div");
    wrap.className = "rc-modal-wrap";
    wrap.innerHTML = `<div class="rc-modal" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h3><span>${esc(title)}</span><button type="button" class="rc-icon-btn" data-close aria-label="Close"><i class="fa-solid fa-xmark"></i></button></h3><div class="rc-modal-body">${bodyHtml}</div>${footHtml ? `<div class="rc-modal-foot">${footHtml}</div>` : ""}</div>`;
    const close = () => wrap.remove();
    wrap.addEventListener("click", (e) => { if (e.target === wrap || e.target.closest("[data-close]")) close(); });
    wrap.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
    S.el.appendChild(wrap);
    const first = wrap.querySelector("input, button:not([data-close])");
    if (first) first.focus();
    return { wrap, close };
  }

  async function openContactPicker() {
    const m = modal("New message", '<input class="rc-field" type="search" placeholder="Search people" data-q><div data-people>Loading…</div>');
    const r = await api("/chat/contacts");
    const people = r.ok ? r.body.contacts : [];
    const draw = (q) => {
      const list = people.filter((p) => !q || String(p.name).toLowerCase().includes(q));
      const roles = ["Master Trainer", "ToT", "Trainee"];
      m.wrap.querySelector("[data-people]").innerHTML = list.length
        ? roles.map((role) => {
            const group = list.filter((p) => p.role === role);
            if (!group.length) return "";
            return `<div class="rc-section-label">${esc(role === "ToT" ? "ToTs" : role + "s")}</div>` + group.map((p) =>
              `<button type="button" class="rc-pick rc-item" data-user="${p.id}">${avatar(p.name, p.photo, { sm: true, online: S.online.has(p.id) })}<span class="rc-pick-name">${esc(p.name)}</span></button>`).join("");
          }).join("")
        : '<div class="rc-list-empty">No one to message yet.</div>';
      loadImages();
    };
    draw("");
    m.wrap.querySelector("[data-q]").addEventListener("input", (e) => draw(e.target.value.trim().toLowerCase()));
    m.wrap.addEventListener("click", (e) => {
      const b = e.target.closest("[data-user]");
      if (!b) return;
      m.close();
      openWith(Number(b.dataset.user));
    });
  }

  /** Create (roomId null) or manage a group. Only a supervisor who created it can manage it. */
  async function openGroupEditor(roomId) {
    const creating = !roomId;
    const c = roomId ? convOf(`room:${roomId}`) : null;
    const m = modal(creating ? "New group" : "Group settings",
      `<input class="rc-field" data-name maxlength="120" placeholder="Group name" value="${esc(c ? c.title : "")}">
       ${creating ? "" : '<div class="rc-section-label">Members</div><div data-members>Loading…</div>'}
       <div class="rc-section-label">${creating ? "Add members" : "Add people"}</div>
       ${creating ? '<div class="rc-chips" data-chosen></div>' : ""}
       <input class="rc-field" type="search" placeholder="Search name" data-q>
       <div data-cands>Loading…</div>
       ${creating ? "" : '<p class="rc-hint" style="display:block">People you add see messages from the moment they join. Removed people lose access to the group’s messages.</p>'}`,
      `<button type="button" class="rc-btn" data-close>${creating ? "Cancel" : "Close"}</button>${creating ? '<button type="button" class="rc-btn primary" data-save>Create group</button>' : '<button type="button" class="rc-btn primary" data-save>Save name</button>'}`);
    const chosen = new Set();
    let cands = [];
    const roleOf = (p) => (p.kind === "trainee" ? "Trainee" : p.supervisorType === "primary" ? "Master Trainer" : "ToT");
    async function loadLists() {
      if (creating) {
        const r = await api("/chat-rooms/roster");
        cands = r.ok ? r.body.roster : [];
      } else {
        const [mem, can] = await Promise.all([api(`/chat-rooms/${roomId}/members`), api(`/chat-rooms/${roomId}/candidates`)]);
        cands = can.ok ? can.body.candidates : [];
        const members = mem.ok ? mem.body.members : [];
        m.wrap.querySelector("[data-members]").innerHTML = members.map((p) =>
          `<div class="rc-pick">${avatar(p.fullName, null, { sm: true })}<span class="rc-pick-name"><span class="rc-pick-n">${esc(p.fullName)}</span><span class="rc-pick-role">${esc(roleOf(p))}${p.isOwner ? " · Owner" : ""}</span></span>${p.isOwner ? "" : `<button type="button" class="rc-addbtn danger" data-remove="${p.id}">Remove</button>`}</div>`).join("");
      }
      drawCands("");
    }
    function drawCands(q) {
      const list = cands.filter((p) => !q || String(p.fullName).toLowerCase().includes(q));
      m.wrap.querySelector("[data-cands]").innerHTML = list.length ? list.map((p) => {
        const on = chosen.has(p.id);
        return `<div class="rc-pick${on ? " on" : ""}">${avatar(p.fullName, p.photo, { sm: true })}<span class="rc-pick-name"><span class="rc-pick-n">${esc(p.fullName)}</span><span class="rc-pick-role">${esc(roleOf(p))}</span></span>${creating
          ? `<button type="button" class="rc-addbtn${on ? " on" : ""}" data-pick="${p.id}" aria-pressed="${on}">${on ? '<i class="fa-solid fa-check"></i> Added' : '<i class="fa-solid fa-plus"></i> Add'}</button>`
          : `<button type="button" class="rc-addbtn" data-add="${p.id}"><i class="fa-solid fa-plus"></i> Add</button>`}</div>`;
      }).join("") : '<div class="rc-list-empty">No one else to add.</div>';
      drawChosen();
      loadImages();
    }
    // The people picked so far, as small chips (x removes one).
    function drawChosen() {
      const box = m.wrap.querySelector("[data-chosen]");
      if (!box) return;
      const picked = cands.filter((p) => chosen.has(p.id));
      box.innerHTML = picked.map((p) => `<span class="rc-chip">${esc(p.fullName)}<button type="button" data-unpick="${p.id}" aria-label="Remove ${esc(p.fullName)}">&times;</button></span>`).join("");
      box.hidden = !picked.length;
      const save = m.wrap.querySelector("[data-save]");
      if (save && creating) save.textContent = picked.length ? `Create group (${picked.length + 1})` : "Create group";
    }
    const query = () => m.wrap.querySelector("[data-q]").value.trim().toLowerCase();
    m.wrap.querySelector("[data-q]").addEventListener("input", () => drawCands(query()));
    m.wrap.addEventListener("click", async (e) => {
      const pick = e.target.closest("[data-pick]");
      const unpick = e.target.closest("[data-unpick]");
      if (pick || unpick) {
        const id = Number((pick || unpick).dataset.pick || (pick || unpick).dataset.unpick);
        if (pick && !chosen.has(id)) chosen.add(id); else chosen.delete(id);
        drawCands(query());
        return;
      }
      const add = e.target.closest("[data-add]");
      const remove = e.target.closest("[data-remove]");
      const save = e.target.closest("[data-save]");
      if (add) {
        add.disabled = true;
        const r = await api(`/chat-rooms/${roomId}/members`, { method: "POST", body: { userId: Number(add.dataset.add) } });
        if (!r.ok) toast("Group", r.body.error || "Couldn't add.");
        await loadLists();
        loadConversations();
      } else if (remove) {
        if (!window.confirm("Remove this person? They will lose access to this group's messages.")) return;
        remove.disabled = true;
        const r = await api(`/chat-rooms/${roomId}/members/${remove.dataset.remove}`, { method: "DELETE" });
        if (!r.ok) toast("Group", r.body.error || "Couldn't remove.");
        await loadLists();
        loadConversations();
      } else if (save) {
        const name = m.wrap.querySelector("[data-name]").value.trim();
        if (!name) return m.wrap.querySelector("[data-name]").focus();
        save.disabled = true;
        const r = creating
          ? await api("/chat-rooms", { method: "POST", body: { name, memberIds: [...chosen] } })
          : await api(`/chat-rooms/${roomId}`, { method: "PUT", body: { name } });
        save.disabled = false;
        if (!r.ok) return toast("Group", r.body.error || "Couldn't save.");
        m.close();
        await loadConversations();
        if (creating) openConversation(`room:${r.body.id}`);
        else renderHead();
      }
    });
    loadLists();
  }

  window.ReframeChat = {
    mount,
    openWith,
    open: openConversation,
    refreshUnread: () => (S.el ? loadConversations() : null),
    get unread() { return totalUnread(); },
  };
})();
