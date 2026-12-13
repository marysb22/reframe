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
//  - typing indicator, online dot and "last seen";
//  - (050) reply, reactions, message info (seen at), voice notes, files and
//    images (several at once, paste, drag and drop) in every chat, forward,
//    search in a chat, pin and mute. Hidden until the server has 050.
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
    recording: new Map(), // key -> Set(userId): those of the typers who are recording a voice note
    socket: null,
    connected: false,
    editing: null, // message being edited
    replyTo: null, // message being replied to
    files: [], // files chosen to send (each goes as its own message)
    features: { v050: false, reactions: [], maxPins: 5 },
    lastSeen: new Map(), // userId -> when they were last online
    rec: null, // voice recording in progress
    atBottom: true, // the reader is at (or within BOTTOM_PX of) the newest message
    anchor: null, // when not: { mid, off } -- the message at the top of the view and its offset
    seenUpTo: null, // newest message id seen at the bottom (for the "new messages" count)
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
        <div class="rc-searchbar" data-rc="searchbar" hidden>
          <i class="fa-solid fa-magnifying-glass"></i>
          <input type="search" data-rc="msearch" placeholder="Search in this chat" aria-label="Search in this chat" maxlength="100">
          <button type="button" class="rc-icon-btn" data-rc="msearch-close" aria-label="Close search"><i class="fa-solid fa-xmark"></i></button>
          <div class="rc-results" data-rc="results" hidden></div>
        </div>
        <div class="rc-scroll" data-rc="scroll" hidden><button type="button" class="rc-older" data-rc="older" hidden>Load earlier messages</button><div data-rc="msgs"></div></div>
        <button type="button" class="rc-down" data-rc="down" hidden aria-label="Go to the newest message"><i class="fa-solid fa-chevron-down"></i><span class="rc-down-n" data-rc="down-n" hidden></span></button>
        <div class="rc-drop" data-rc="drop" hidden><i class="fa-solid fa-cloud-arrow-up"></i><span>Drop files to send</span></div>
        <div class="rc-typing" data-rc="typing" hidden></div>
        <form class="rc-compose" data-rc="compose" hidden autocomplete="off">
          <div class="rc-editing" data-rc="editing" hidden><i class="fa-solid fa-pen"></i><span></span><button type="button" data-rc="cancel-edit" aria-label="Cancel edit"><i class="fa-solid fa-xmark"></i></button></div>
          <div class="rc-editing rc-replying" data-rc="replying" hidden><i class="fa-solid fa-reply"></i><span></span><button type="button" data-rc="cancel-reply" aria-label="Cancel reply"><i class="fa-solid fa-xmark"></i></button></div>
          <div class="rc-files" data-rc="files" hidden></div>
          <div class="rc-compose-row" data-rc="row">
            <button type="button" class="rc-icon-btn" data-rc="attach" title="Attach files or photos" aria-label="Attach files or photos" hidden><i class="fa-solid fa-paperclip"></i></button>
            <input type="file" data-rc="file" multiple hidden>
            <textarea class="rc-input" data-rc="input" rows="1" maxlength="4000" placeholder="Type a message" aria-label="Message"></textarea>
            <button type="button" class="rc-send rc-mic" data-rc="mic" title="Record a voice message" aria-label="Record a voice message" hidden><i class="fa-solid fa-microphone"></i></button>
            <button type="submit" class="rc-send" data-rc="send" title="Send" aria-label="Send" disabled><i class="fa-solid fa-paper-plane"></i></button>
          </div>
          <div class="rc-rec" data-rc="rec" hidden>
            <button type="button" class="rc-icon-btn" data-rc="rec-cancel" title="Delete recording" aria-label="Delete recording"><i class="fa-regular fa-trash-can"></i></button>
            <span class="rc-rec-dot" aria-hidden="true"></span><span class="rc-rec-time" data-rc="rec-time">0:00</span><span class="rc-rec-label">Recording…</span>
            <button type="button" class="rc-send" data-rc="rec-send" title="Send voice message" aria-label="Send voice message"><i class="fa-solid fa-paper-plane"></i></button>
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
      noteScroll();
      if (sc.scrollTop < 60 && !$("older").hidden) loadOlder();
    }, { passive: true });
    $("down").addEventListener("click", () => scrollToNewest(true));
    // Anything that changes height after drawing (a photo loading, a voice
    // note's waveform) keeps the reader where they were: at the newest
    // message if they were there, otherwise on the same message.
    // The list itself (and the visible area: a growing message box, the
    // phone keyboard opening) both count.
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => keepPlace());
      ro.observe($("msgs"));
      ro.observe($("scroll"));
    }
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
      } else if (e.key === "Escape" && S.replyTo) {
        cancelReply();
      } else if (e.key === "ArrowUp" && !input.value && !S.editing) {
        const last = [...thread(S.active).messages].reverse().find((m) => m.mine && m.editableFor > 0 && !m.unsent && !m.pending);
        if (last) { e.preventDefault(); startEdit(last.id); }
      }
    });
    input.addEventListener("blur", () => sendTyping(false));
    // A pasted image / file is added like an attachment.
    input.addEventListener("paste", (e) => {
      const files = [...((e.clipboardData && e.clipboardData.files) || [])];
      if (!files.length || !canAttach()) return;
      if (!(e.clipboardData.getData("text") || "").trim()) e.preventDefault();
      addFiles(files);
    });
    $("compose").addEventListener("submit", (e) => { e.preventDefault(); submit(); });
    $("cancel-edit").addEventListener("click", cancelEdit);
    $("cancel-reply").addEventListener("click", cancelReply);
    $("attach").addEventListener("click", () => $("file").click());
    $("file").addEventListener("change", () => {
      addFiles([...$("file").files]);
      $("file").value = "";
    });
    $("files").addEventListener("click", (e) => {
      const b = e.target.closest("[data-unfile]");
      if (!b) return;
      const f = S.files[Number(b.dataset.unfile)];
      if (f && f.preview) URL.revokeObjectURL(f.preview);
      S.files.splice(Number(b.dataset.unfile), 1);
      drawFiles();
    });
    // Drag and drop files onto the open chat.
    const main = S.el.querySelector(".rc-main");
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
    main.addEventListener("dragenter", (e) => { if (!hasFiles(e) || !S.active || !canAttach()) return; e.preventDefault(); dragDepth++; $("drop").hidden = false; });
    main.addEventListener("dragover", (e) => { if (hasFiles(e) && S.active && canAttach()) e.preventDefault(); });
    main.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("drop").hidden = true; } });
    main.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $("drop").hidden = true;
      if (S.active && canAttach()) addFiles([...e.dataTransfer.files]);
    });
    $("mic").addEventListener("click", startRecording);
    $("rec-cancel").addEventListener("click", () => stopRecording(false));
    $("rec-send").addEventListener("click", () => stopRecording(true));
    $("msearch").addEventListener("input", () => { clearTimeout(S.searchTimer); S.searchTimer = setTimeout(runSearch, 300); });
    $("msearch").addEventListener("keydown", (e) => { if (e.key === "Escape") closeSearch(); });
    $("msearch-close").addEventListener("click", closeSearch);
    $("results").addEventListener("click", (e) => {
      const r = e.target.closest("[data-jump]");
      if (r) { $("results").hidden = true; jumpTo(Number(r.dataset.jump)); }
    });
    $("msgs").addEventListener("click", onMessageClick);
    bindLongPress();
    bindVoice();
    document.addEventListener("click", (e) => { if (S.pop && !e.target.closest(".rc-pop") && !e.target.closest("[data-menu],[data-act=react],[data-act=more],[data-rc=menu]")) closePop(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePop(); });
  }
  /** Phones: hold a message ~half a second = reaction bar (WhatsApp). */
  function bindLongPress() {
    const box = $("msgs");
    let timer = null;
    let start = null;
    const cancel = () => { clearTimeout(timer); timer = null; };
    box.addEventListener("touchstart", (e) => {
      const bubble = e.target.closest(".rc-bubble");
      if (!bubble || e.touches.length !== 1 || e.target.closest("audio,a,button,[data-vwave]")) return; // photos too: hold a photo = react (a tap opens it)
      const row = bubble.closest(".rc-row");
      const act = row && row.querySelector('[data-act="react"]');
      if (!act) return;
      start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      timer = setTimeout(() => {
        timer = null;
        S.longPressed = true;
        if (navigator.vibrate) navigator.vibrate(15);
        box.querySelectorAll(".rc-row.tap").forEach((r) => r.classList.remove("tap"));
        row.classList.add("tap");
        openReactionPicker(act, Number(act.dataset.id));
      }, 450);
    }, { passive: true });
    box.addEventListener("touchmove", (e) => {
      if (timer && start && Math.hypot(e.touches[0].clientX - start.x, e.touches[0].clientY - start.y) > 10) cancel();
    }, { passive: true });
    box.addEventListener("touchend", cancel);
    box.addEventListener("touchcancel", cancel);
    // The click that ends a long-press must not close the bar or toggle the row.
    box.addEventListener("click", (e) => {
      if (S.longPressed) { S.longPressed = false; e.stopPropagation(); e.preventDefault(); }
    }, true);
    box.addEventListener("contextmenu", (e) => { if (S.longPressed || timer) e.preventDefault(); });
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
  // Text or files: the send button; nothing yet: the microphone (WhatsApp-like).
  function updateSendState() {
    const has = !!($("input").value.trim() || S.files.length);
    $("send").disabled = !has;
    const mic = !has && !S.editing && canAttach() && typeof window.MediaRecorder === "function" && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    $("mic").hidden = !mic;
    $("send").hidden = mic;
  }
  /** Files / voice notes: group chats always; every chat once the server has 050. */
  const canAttach = () => !!S.active && !((convOf(S.active) || {}).earlier) && (S.active.startsWith("room:") || S.features.v050);
  function hint(text, error) {
    const h = $("hint");
    h.hidden = !text;
    h.textContent = text || "";
    h.classList.toggle("error", !!error);
  }
  const MAX_FILES = 10;
  function addFiles(list) {
    for (const f of list) {
      if (S.files.length >= MAX_FILES) { hint(`You can send up to ${MAX_FILES} files at once.`, true); break; }
      if (f.size > 20 * 1024 * 1024) { hint(`"${f.name}" is over 20 MB.`, true); continue; }
      S.files.push({ file: f, preview: /^image\//.test(f.type) ? URL.createObjectURL(f) : null });
    }
    if (S.editing) cancelEdit();
    drawFiles();
    $("input").focus({ preventScroll: true });
  }
  /** The chosen files above the message box: a thumbnail for each photo. */
  function drawFiles() {
    const box = $("files");
    box.hidden = !S.files.length;
    box.innerHTML = S.files.map((x, i) => `<div class="rc-fprev" title="${esc(x.file.name)}">${x.preview
      ? `<img src="${x.preview}" alt="">`
      : `<i class="fa-regular ${/^audio\//.test(x.file.type) ? "fa-file-audio" : "fa-file"}"></i><span>${esc(x.file.name)}</span>`}<small>${esc(fileSize(x.file.size))}</small><button type="button" data-unfile="${i}" aria-label="Remove ${esc(x.file.name)}"><i class="fa-solid fa-xmark"></i></button></div>`).join("");
    updateSendState();
  }
  function clearFile() {
    S.files.forEach((x) => x.preview && URL.revokeObjectURL(x.preview));
    S.files = [];
    $("file").value = "";
    drawFiles();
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
    if (r.body.features) S.features = { ...S.features, ...r.body.features };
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
  // Pinned chats first (most recently pinned on top), then by latest activity.
  function sortConversations() {
    S.conversations.sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned))
      || (a.pinned ? String(b.pinnedAt || "").localeCompare(String(a.pinnedAt || "")) : 0)
      || String(b.activityAt || "").localeCompare(String(a.activityAt || "")));
  }
  function renderList() {
    sortConversations();
    const q = S.search;
    const items = S.conversations.filter((c) => (S.filter === "all" || c.type === S.filter) && (!q || String(c.title || "").toLowerCase().includes(q)));
    const counts = { direct: 0, group: 0 };
    S.conversations.forEach((c) => { if (!c.muted) counts[c.type] += c.unread; });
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
      if (c.reacted && (!last || (last.id || 0) <= c.reacted.afterId)) preview = esc(c.reacted.text);
      const t = typingNames(c.key);
      if (t) preview = `<span style="color:var(--rc-accent)">${isRecording(c.key) ? '<i class="fa-solid fa-microphone"></i> ' : ""}${esc(t)}</span>`;
      return `<li><button type="button" class="rc-item${c.key === S.active ? " active" : ""}${c.unread ? " unread" : ""}" data-key="${esc(c.key)}">
          ${avatar(c.title, c.photo, { group: c.type === "group", online: c.type === "direct" && S.online.has(c.peerId) })}
          <span class="rc-item-body">
            <span class="rc-item-top"><span class="rc-item-name">${esc(c.title)}${c.earlier ? ' <span class="rc-tag">Earlier</span>' : ""}</span><span class="rc-item-time">${esc(shortTime(last ? last.createdAt : null))}</span></span>
            <span class="rc-item-bottom"><span class="rc-item-last">${preview || '<span style="opacity:.7">No messages yet</span>'}</span>${c.muted ? '<i class="fa-solid fa-bell-slash rc-flag" title="Muted"></i>' : ""}${c.pinned ? '<i class="fa-solid fa-thumbtack rc-flag" title="Pinned"></i>' : ""}${c.unread ? `<span class="rc-badge${c.muted ? " muted" : ""}">${c.unread > 99 ? "99+" : c.unread}</span>` : ""}</span>
          </span></button></li>`;
    }).join("");
    loadImages();
  }
  // Muted chats do not count in the menu badge (their own count stays, grey).
  function totalUnread() {
    return S.conversations.reduce((n, c) => n + (c.muted ? 0 : Number(c.unread) || 0), 0);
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
    if (S.rec) stopRecording(false);
    clearFile();
    S.replyTo = null;
    $("replying").hidden = true;
    closeSearch();
    closePop();
    S.active = key;
    S.el.classList.add("has-active");
    $("empty").hidden = true;
    ["head", "scroll", "compose"].forEach((n) => ($(n).hidden = false));
    const earlier = !!(convOf(key) || {}).earlier;
    $("compose").hidden = earlier;
    $("readonly").hidden = !earlier;
    fitHeight();
    $("attach").hidden = !canAttach();
    updateSendState();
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
    if (typing) sub = isRecording(S.active)
      ? `<span class="rc-recording"><i class="fa-solid fa-microphone"></i> ${esc(typing)}</span>`
      : `<span class="rc-dots"><span></span><span></span><span></span></span> ${esc(typing)}`;
    else if (c.type === "group") sub = `${c.memberCount} members`;
    else if (c.earlier) sub = `${esc(c.peerRole || "")} · Earlier thread (read only)`;
    else if (S.online.has(c.peerId)) sub = `<span class="rc-on">Online</span>${c.peerRole ? ` · ${esc(c.peerRole)}` : ""}`;
    else if (S.lastSeen.has(c.peerId)) sub = `${esc(lastSeenText(S.lastSeen.get(c.peerId)))}${c.peerRole ? ` · ${esc(c.peerRole)}` : ""}`;
    else sub = esc(c.peerRole || "");
    $("head").innerHTML = `
      <button type="button" class="rc-icon-btn rc-back" data-rc="back" aria-label="Back"><i class="fa-solid fa-arrow-left"></i></button>
      ${avatar(c.title, c.photo, { group: c.type === "group", online: c.type === "direct" && S.online.has(c.peerId) })}
      <div class="rc-head-text"><div class="rc-head-title">${esc(c.title)}</div><div class="rc-head-sub${typing ? " typing" : ""}">${sub}</div></div>
      ${S.features.v050 ? '<button type="button" class="rc-icon-btn" data-rc="find" title="Search in this chat" aria-label="Search in this chat"><i class="fa-solid fa-magnifying-glass"></i></button>' : ""}
      ${c.type === "group" && c.canManage ? '<button type="button" class="rc-icon-btn" data-rc="manage" title="Group settings" aria-label="Group settings"><i class="fa-solid fa-gear"></i></button>' : ""}
      ${S.features.v050 ? `<button type="button" class="rc-icon-btn" data-rc="menu" title="More" aria-label="More options"><i class="fa-solid fa-ellipsis-vertical"></i></button>` : ""}`;
    $("back").addEventListener("click", () => {
      S.active = null;
      S.el.classList.remove("has-active");
      ["head", "scroll", "compose", "typing", "readonly"].forEach((n) => ($(n).hidden = true));
      $("empty").hidden = false;
      renderList();
    });
    loadImages();
    if ($("manage")) $("manage").addEventListener("click", () => openGroupEditor(Number(S.active.split(":")[1])));
    if ($("find")) $("find").addEventListener("click", openSearch);
    if ($("menu")) $("menu").addEventListener("click", (e) => openChatMenu(e.currentTarget));
  }
  /** "last seen today at 14:05" / "yesterday at" / "on 3 Dec". */
  function lastSeenText(v) {
    const d = toDate(v);
    if (isNaN(d)) return "";
    const today = new Date();
    const y = new Date();
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return `last seen today at ${timeOf(d)}`;
    if (d.toDateString() === y.toDateString()) return `last seen yesterday at ${timeOf(d)}`;
    return `last seen ${d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" })}`;
  }

  // ---------- small menus (reactions, message actions, chat options) ----------
  function closePop() {
    if (S.pop) { S.pop.remove(); S.pop = null; }
  }
  /** A small floating menu next to `anchor`, inside the chat box. */
  function popAt(anchor, html, opts = {}) {
    closePop();
    const pop = document.createElement("div");
    pop.className = "rc-pop" + (opts.cls ? " " + opts.cls : "");
    pop.innerHTML = html;
    S.el.appendChild(pop);
    placePop(pop, anchor, opts);
    S.pop = pop;
    const first = pop.querySelector("button");
    if (first) first.focus({ preventScroll: true });
    return pop;
  }
  /** Next to the anchor (above it with opts.above, like WhatsApp's reaction bar), inside the chat. */
  function placePop(pop, anchor, opts = {}) {
    const box = S.el.getBoundingClientRect();
    let a = anchor.getBoundingClientRect();
    // A hover-only button that isn't shown has no box: place by its message.
    if (!a.width && !a.height && anchor.closest(".rc-row")) a = anchor.closest(".rc-row").querySelector(".rc-bubble, .rc-msg")?.getBoundingClientRect() || anchor.closest(".rc-row").getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    let left = Math.min(Math.max(8, a.left - box.left + a.width / 2 - w / 2), box.width - w - 8);
    if (opts.align === "start") left = Math.min(Math.max(8, a.left - box.left), box.width - w - 8);
    if (opts.align === "end") left = Math.min(Math.max(8, a.right - box.left - w), box.width - w - 8);
    let top;
    if (opts.above) {
      top = a.top - box.top - h - 8;
      if (top < 8) top = a.bottom - box.top + 8;
    } else {
      top = a.bottom - box.top + 6;
      if (top + h > box.height - 8) top = a.top - box.top - h - 6;
    }
    top = Math.max(8, Math.min(top, box.height - h - 8));
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }
  function openChatMenu(anchor) {
    const c = convOf(S.active);
    if (!c) return;
    const pop = popAt(anchor, `
      <button type="button" data-do="pin"><i class="fa-solid fa-thumbtack"></i>${c.pinned ? "Unpin chat" : "Pin chat"}</button>
      ${c.muted
        ? '<button type="button" data-do="mute" data-v="off"><i class="fa-solid fa-bell"></i>Unmute</button>'
        : '<div class="rc-pop-label">Mute notifications</div><button type="button" data-do="mute" data-v="8h"><i class="fa-solid fa-bell-slash"></i>For 8 hours</button><button type="button" data-do="mute" data-v="1w"><i class="fa-solid fa-bell-slash"></i>For 1 week</button><button type="button" data-do="mute" data-v="always"><i class="fa-solid fa-bell-slash"></i>Always</button>'}
      <button type="button" data-do="search"><i class="fa-solid fa-magnifying-glass"></i>Search in chat</button>`);
    pop.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-do]");
      if (!b) return;
      closePop();
      if (b.dataset.do === "search") return openSearch();
      const body = b.dataset.do === "pin" ? { pinned: !c.pinned } : { mute: b.dataset.v };
      const r = await api(`/chat/conversations/${encodeURIComponent(c.key)}/prefs`, { method: "POST", body });
      if (!r.ok) return toast("Chat", r.body.error || "Couldn't change this chat.");
      applyPrefs(r.body);
    });
  }
  function applyPrefs(p) {
    const c = convOf(p.conversation);
    if (!c) return;
    Object.assign(c, { pinned: p.pinned, pinnedAt: p.pinnedAt, muted: p.muted, mutedUntil: p.mutedUntil });
    renderList();
    renderBadge();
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
  const mmss = (secs) => { const n = Math.max(0, Math.round(Number(secs) || 0)); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`; };
  /** The quoted message above a reply (click = jump to it). */
  function quoteOf(q) {
    if (!q) return "";
    if (q.missing) return `<div class="rc-quote missing"><span class="rc-quote-text">Original message isn't available</span></div>`;
    const who = q.senderId === S.me.id ? "You" : q.senderName || "";
    const text = q.unsent ? "<i>Message unsent</i>" : q.voice ? '<i class="fa-solid fa-microphone"></i> Voice message' : esc(q.text || (q.file ? `📎 ${q.file}` : ""));
    return `<button type="button" class="rc-quote" data-jump="${q.id}"><span class="rc-quote-who">${esc(who)}</span><span class="rc-quote-text">${text}</span></button>`;
  }
  /** Reactions grouped by emoji, most used first (ties: first used first). */
  function reactionGroups(list) {
    const by = new Map();
    (list || []).forEach((r, i) => { if (!by.has(r.emoji)) by.set(r.emoji, { emoji: r.emoji, people: [], first: i }); by.get(r.emoji).people.push(r); });
    return [...by.values()].sort((a, b) => b.people.length - a.people.length || a.first - b.first);
  }
  /**
   * WhatsApp-style: one pill hanging off the bubble's bottom edge with up to
   * three emojis and the total; click = who reacted (and remove mine).
   */
  function reactionsOf(m) {
    if (!m.reactions || !m.reactions.length || m.unsent) return "";
    const groups = reactionGroups(m.reactions);
    const n = m.reactions.length;
    const names = groups.map((g) => `${g.emoji} ${g.people.map((r) => reactorName(r)).join(", ")}`).join("\n");
    return `<button type="button" class="rc-reacts${m._pop ? " pop" : ""}" data-reacts="${m.id}" title="${esc(names)}" aria-label="${n} reaction${n > 1 ? "s" : ""}, see who reacted">${groups.slice(0, 3).map((g) => `<span class="rc-re">${g.emoji}</span>`).join("")}${n > 1 ? `<b>${n}</b>` : ""}</button>`;
  }
  function reactorName(r) {
    if (myIds().includes(r.userId)) return "You";
    return r.name || personName(r.userId);
  }
  // The ids I act as in this chat (a Master Trainer of several Groups has several).
  const myIds = () => {
    const t = S.active ? thread(S.active) : null;
    const ids = new Set([S.me.id]);
    if (t) t.messages.forEach((m) => { if (m.mine) ids.add(m.senderId); });
    return [...ids];
  };
  function personName(id) {
    if (myIds().includes(id)) return "You";
    const c = convOf(S.active);
    if (c && c.type === "direct" && c.peerId === id) return c.title;
    const m = S.active ? thread(S.active).messages.find((x) => x.senderId === id && x.senderName) : null;
    return m ? m.senderName : "Someone";
  }
  // ---------- voice notes, WhatsApp style ----------
  // Play button, a waveform that fills as it plays (tap or drag it to jump),
  // the time, and a 1x / 1.5x / 2x speed chip. The <audio> stays hidden
  // inside: it does the playing, this is only its face.
  const WAVE_BARS = 40;
  const wavePeaks = new Map(); // filename -> [0..1] x WAVE_BARS, from the real sound
  function seededPeaks(seed) {
    let h = 2166136261;
    for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    const out = [];
    for (let i = 0; i < WAVE_BARS; i++) {
      h = Math.imul(h ^ (h >>> 15), 2246822507) ^ i;
      out.push(0.25 + ((h >>> 0) % 1000) / 1000 * 0.6);
    }
    return out;
  }
  function barsHtml(peaks) {
    return peaks.map((p) => `<i style="height:${Math.round(12 + p * 88)}%"></i>`).join("");
  }
  function voiceSpeed() {
    const v = Number(localStorage.getItem("rcVoiceSpeed"));
    return [1, 1.5, 2].includes(v) ? v : 1;
  }
  function voiceHtml(m, a) {
    const who = avatar(m.senderName || "", m.senderPhoto || null, { sm: true });
    if (!a) {
      return `<div class="rc-voice sending"><span class="rc-vside">${who}<i class="fa-solid fa-microphone rc-vmic"></i></span><button type="button" class="rc-vplay" disabled aria-label="Sending"><i class="fa-solid fa-circle-notch fa-spin"></i></button><div class="rc-vbody"><div class="rc-vwave">${barsHtml(seededPeaks(m.clientMsgId || "x"))}</div><div class="rc-vfoot"><span class="rc-vtime">${mmss(m.localVoice)}</span><span>Sending…</span></div></div></div>`;
    }
    const peaks = wavePeaks.get(a.filename) || seededPeaks(a.filename);
    const speed = voiceSpeed();
    return `<div class="rc-voice" data-voice="${esc(a.filename)}" data-dur="${Number(a.duration) || 0}">
      <span class="rc-vside">${who}<i class="fa-solid fa-microphone rc-vmic"></i><button type="button" class="rc-vspeed" data-vspeed title="Playback speed" aria-label="Playback speed ${speed} times">${speed}×</button></span>
      <button type="button" class="rc-vplay" data-vplay aria-label="Play voice message"><i class="fa-solid fa-play"></i></button>
      <div class="rc-vbody">
        <div class="rc-vwave" data-vwave role="slider" tabindex="0" aria-label="Voice message position" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" style="--p:0">${barsHtml(peaks)}<b class="rc-vknob"></b></div>
        <div class="rc-vfoot"><span class="rc-vtime">${a.duration != null ? mmss(a.duration) : "0:00"}</span></div>
      </div>
      <audio preload="metadata" data-audio="${esc(a.filename)}" hidden></audio>
    </div>`;
  }
  function voiceDuration(au) {
    if (au && Number.isFinite(au.duration) && au.duration > 0) return au.duration;
    const box = au && au.closest(".rc-voice");
    return box ? Number(box.dataset.dur) || 0 : 0;
  }
  /** Redraws one voice note's button, filled bars, knob and time from its <audio>. */
  function paintVoice(au) {
    const box = au.closest(".rc-voice");
    if (!box) return;
    const dur = voiceDuration(au);
    const at = au.currentTime || 0;
    const p = dur ? Math.min(1, at / dur) : 0;
    const wave = box.querySelector("[data-vwave]");
    wave.style.setProperty("--p", p);
    wave.setAttribute("aria-valuenow", String(Math.round(p * 100)));
    const lit = Math.round(p * WAVE_BARS);
    wave.querySelectorAll("i").forEach((bar, i) => bar.classList.toggle("on", i < lit));
    const playing = !au.paused && !au.ended;
    box.classList.toggle("playing", playing);
    box.classList.toggle("started", playing || at > 0);
    const btn = box.querySelector("[data-vplay]");
    btn.innerHTML = `<i class="fa-solid ${playing ? "fa-pause" : "fa-play"}"></i>`;
    btn.setAttribute("aria-label", playing ? "Pause voice message" : "Play voice message");
    box.querySelector(".rc-vtime").textContent = mmss(playing || at > 0 ? at : dur);
  }
  async function ensureVoiceSrc(au) {
    if (String(au.src || "").startsWith("blob:")) return;
    au.src = await fileBlobUrl(au.dataset.audio);
  }
  async function toggleVoice(box) {
    const au = box.querySelector("audio");
    if (!au) return;
    if (!au.paused) { au.pause(); return; }
    // Only one voice note plays at a time.
    S.el.querySelectorAll(".rc-voice audio").forEach((x) => { if (x !== au && !x.paused) x.pause(); });
    try {
      await ensureVoiceSrc(au);
      au.playbackRate = voiceSpeed();
      if (au.ended || (voiceDuration(au) && au.currentTime >= voiceDuration(au) - 0.05)) au.currentTime = 0;
      await au.play();
    } catch (err) {
      toast("Voice message", err.message || "Couldn't play it.");
    }
  }
  function seekVoice(wave, clientX) {
    const box = wave.closest(".rc-voice");
    const au = box && box.querySelector("audio");
    if (!au) return;
    const r = wave.getBoundingClientRect();
    let p = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    if (getComputedStyle(wave).direction === "rtl") p = 1 - p;
    ensureVoiceSrc(au).then(() => {
      const dur = voiceDuration(au);
      if (dur) au.currentTime = p * dur;
      paintVoice(au);
    }).catch(() => {});
  }
  /** Replaces the placeholder bars with the real shape of the sound (once per file). */
  async function realWave(filename, url) {
    if (wavePeaks.has(filename) || !(window.AudioContext || window.webkitAudioContext)) return;
    try {
      const buf = await (await fetch(url)).arrayBuffer();
      const ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, 44100);
      const audio = await new Promise((ok, no) => { const p = ctx.decodeAudioData(buf, ok, no); if (p && p.then) p.then(ok, no); });
      const data = audio.getChannelData(0);
      const step = Math.max(1, Math.floor(data.length / WAVE_BARS));
      const peaks = [];
      for (let i = 0; i < WAVE_BARS; i++) {
        let sum = 0;
        for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += 16) sum += data[j] * data[j];
        peaks.push(Math.sqrt(sum / Math.max(1, step / 16)));
      }
      const top = Math.max(...peaks) || 1;
      wavePeaks.set(filename, peaks.map((v) => Math.max(0.08, v / top)));
      S.el.querySelectorAll(`.rc-voice[data-voice="${CSS.escape(filename)}"] [data-vwave]`).forEach((w) => {
        const knob = w.querySelector(".rc-vknob");
        w.innerHTML = barsHtml(wavePeaks.get(filename));
        if (knob) w.appendChild(knob);
        const au = w.closest(".rc-voice").querySelector("audio");
        if (au) paintVoice(au);
      });
    } catch (err) { /* keep the placeholder bars */ }
  }
  function bindVoice() {
    const box = $("msgs");
    // Media events don't bubble: listen in the capture phase.
    ["play", "pause", "timeupdate", "ended", "loadedmetadata", "seeked"].forEach((ev) => box.addEventListener(ev, (e) => {
      if (e.target.matches && e.target.matches(".rc-voice audio")) paintVoice(e.target);
      if (ev === "ended") { e.target.currentTime = 0; paintVoice(e.target); }
    }, true));
    let drag = null;
    box.addEventListener("pointerdown", (e) => {
      const wave = e.target.closest("[data-vwave]");
      if (!wave) return;
      e.preventDefault();
      drag = wave;
      try { wave.setPointerCapture(e.pointerId); } catch {}
      seekVoice(wave, e.clientX);
    });
    box.addEventListener("pointermove", (e) => { if (drag) seekVoice(drag, e.clientX); });
    const stop = () => { drag = null; };
    box.addEventListener("pointerup", stop);
    box.addEventListener("pointercancel", stop);
    box.addEventListener("keydown", (e) => {
      const wave = e.target.closest("[data-vwave]");
      if (!wave || !["ArrowLeft", "ArrowRight", " ", "Enter"].includes(e.key)) return;
      e.preventDefault();
      const v = wave.closest(".rc-voice");
      if (e.key === " " || e.key === "Enter") return toggleVoice(v);
      const au = v.querySelector("audio");
      ensureVoiceSrc(au).then(() => { au.currentTime = Math.max(0, Math.min(voiceDuration(au), au.currentTime + (e.key === "ArrowRight" ? 5 : -5))); });
    });
  }

  // ---------- files: open / save ----------
  const EXT_OF = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/webm": "webm", "audio/ogg": "ogg", "application/pdf": "pdf" };
  function downloadName(name, mime) {
    const n = String(name || "file").replace(/[\\/:*?"<>|]+/g, "_").trim() || "file";
    const ext = EXT_OF[String(mime || "").split(";")[0]];
    return ext && !/\.[A-Za-z0-9]{2,5}$/.test(n) ? `${n}.${ext}` : n;
  }
  /**
   * Saves a chat file to the device. Phones get the system share sheet when
   * it can take files ("Save image", "Save to Files", WhatsApp...), which is
   * the only way an iPhone saves a photo to the gallery; computers download.
   */
  async function saveFile(filename, name, mime) {
    try {
      const url = await fileBlobUrl(filename);
      const fname = downloadName(name, mime);
      const touch = window.matchMedia && window.matchMedia("(hover: none)").matches;
      if (touch && navigator.canShare) {
        const blob = await (await fetch(url)).blob();
        const file = new File([blob], fname, { type: mime || blob.type });
        if (navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: fname }); return; } catch (err) { if (err && err.name === "AbortError") return; }
        }
      }
      const a = document.createElement("a");
      a.href = url;
      a.download = fname;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast("Downloaded", fname);
    } catch (err) {
      toast("File", err.message || "Couldn't download the file.");
    }
  }
  function fileCardHtml(a) {
    const ext = (String(a.originalName || "").match(/\.([A-Za-z0-9]{1,5})$/) || [])[1] || (EXT_OF[a.mime] || "file");
    // A page-shaped badge with the real type on it (PDF, DOCX...), coloured like the apps that open it.
    const tone = /pdf/i.test(ext) ? "pdf" : /docx?/i.test(ext) ? "doc" : /xlsx?|csv/i.test(ext) ? "xls" : /pptx?/i.test(ext) ? "ppt" : "any";
    return `<button type="button" class="rc-file" data-download="${esc(a.filename)}" data-name="${esc(a.originalName)}" data-mime="${esc(a.mime || "")}" title="Download ${esc(a.originalName)}">
      <span class="rc-file-icon ${tone}" aria-hidden="true">${esc(ext.slice(0, 4).toUpperCase())}</span>
      <span class="rc-file-info"><span class="rc-file-name">${esc(a.originalName)}</span><span class="rc-file-size">${esc(ext.toUpperCase())} · ${fileSize(a.size || 0)}</span></span>
      <span class="rc-file-dl" aria-hidden="true"><i class="fa-solid fa-arrow-down"></i></span>
    </button>`;
  }
  /** Full-screen photo: save, open full size, close (Esc / tap outside). */
  function openViewer(img) {
    const v = document.createElement("div");
    v.className = "rc-viewer";
    v.setAttribute("role", "dialog");
    v.setAttribute("aria-label", "Photo");
    const name = img.dataset.name || img.alt || "photo";
    v.innerHTML = `<div class="rc-viewer-bar"><span class="rc-viewer-name">${esc(name)}</span>
        <button type="button" data-vw="save" title="Save image" aria-label="Save image"><i class="fa-solid fa-download"></i><span>Save</span></button>
        <button type="button" data-vw="open" title="Open full size" aria-label="Open full size"><i class="fa-solid fa-up-right-from-square"></i></button>
        <button type="button" data-vw="close" title="Close" aria-label="Close"><i class="fa-solid fa-xmark"></i></button></div>
      <img src="${img.src}" alt="${esc(name)}">`;
    const close = () => { v.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    v.addEventListener("click", (e) => {
      const b = e.target.closest("[data-vw]");
      if (b && b.dataset.vw === "save") return saveFile(img.dataset.file, name, img.dataset.mime);
      if (b && b.dataset.vw === "open") return window.open(img.src, "_blank", "noopener");
      if (b || e.target === v) close();
    });
    document.body.appendChild(v);
    v.querySelector('[data-vw="close"]').focus();
  }

  function bodyOf(m) {
    if (m.unsent) return `<span class="rc-unsent"><i class="fa-solid fa-ban"></i>Message unsent</span>`;
    let html = "";
    if (m.forwarded) html += '<div class="rc-fwd"><i class="fa-solid fa-share"></i>Forwarded</div>';
    html += quoteOf(m.replyTo);
    if (m.attachment) {
      const a = m.attachment;
      if (/^audio\//.test(a.mime || "")) html += voiceHtml(m, a);
      else if (/^image\//.test(a.mime || "")) html += `<img class="rc-img" data-file="${esc(a.filename)}" data-name="${esc(a.originalName)}" data-mime="${esc(a.mime)}" alt="${esc(a.originalName)}">`;
      else html += fileCardHtml(a);
    } else if (m.localPreview) {
      html += `<img class="rc-img" src="${m.localPreview}" alt="">`;
    } else if (m.localVoice) {
      html += voiceHtml(m, null);
    } else if (m.localFile) {
      html += `<div class="rc-file"><i class="fa-regular fa-file"></i><div class="rc-file-name">${esc(m.localFile)}</div></div>`;
    }
    if (m.content) html += `<span class="rc-text">${linkify(esc(m.content))}</span>`;
    return html;
  }
  // ---------- scrolling, WhatsApp style ----------
  // At the bottom (within BOTTOM_PX): new messages scroll into view. Scrolled
  // up: the view stays on the same message, whatever arrives or redraws, and
  // a round button shows how many new messages are below. Sending always
  // goes to the bottom.
  const BOTTOM_PX = 80;
  const distFromBottom = (sc) => sc.scrollHeight - sc.scrollTop - sc.clientHeight;
  function captureAnchor() {
    const sc = $("scroll");
    const top = sc.getBoundingClientRect().top;
    for (const row of $("msgs").querySelectorAll(".rc-row[data-mid]")) {
      const r = row.getBoundingClientRect();
      if (r.bottom > top) return { mid: row.dataset.mid, off: r.top - top };
    }
    return null;
  }
  function restoreAnchor(a) {
    if (!a) return false;
    const row = $("msgs").querySelector(`.rc-row[data-mid="${CSS.escape(a.mid)}"]`);
    if (!row) return false;
    const sc = $("scroll");
    const delta = row.getBoundingClientRect().top - sc.getBoundingClientRect().top - a.off;
    if (Math.abs(delta) >= 1) { S.restoring = true; sc.scrollTop += delta; }
    return true;
  }
  function newestId() {
    const ms = thread(S.active).messages;
    for (let i = ms.length - 1; i >= 0; i--) if (ms[i].id) return ms[i].id;
    return null;
  }
  function noteScroll() {
    if (S.restoring) { S.restoring = false; return; } // our own correction, not the reader
    const sc = $("scroll");
    S.atBottom = distFromBottom(sc) < BOTTOM_PX;
    S.anchor = S.atBottom ? null : captureAnchor();
    if (S.atBottom) S.seenUpTo = newestId();
    drawDown();
  }
  function scrollToNewest(smooth) {
    const sc = $("scroll");
    S.atBottom = true;
    S.anchor = null;
    S.seenUpTo = newestId();
    if (smooth && sc.scrollTo) sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" });
    else sc.scrollTop = sc.scrollHeight;
    drawDown();
  }
  function keepPlace() {
    if (!S.active || $("scroll").hidden) return;
    if (S.atBottom) $("scroll").scrollTop = $("scroll").scrollHeight;
    else restoreAnchor(S.anchor);
  }
  /** The round "newest" button, with the number of new messages from others below. */
  function drawDown() {
    const btn = $("down");
    if (!btn) return;
    const show = !!S.active && !$("scroll").hidden && !S.atBottom;
    btn.hidden = !show;
    let n = 0;
    if (show && S.seenUpTo != null) n = thread(S.active).messages.filter((m) => m.id > S.seenUpTo && !m.mine && !m.unsent).length;
    $("down-n").hidden = !n;
    $("down-n").textContent = n > 99 ? "99+" : String(n);
    btn.setAttribute("aria-label", n ? `${n} new message${n === 1 ? "" : "s"}, go to the newest` : "Go to the newest message");
  }

  function renderMessages({ toBottom = false, keepAnchor = null } = {}) {
    const key = S.active;
    const t = thread(key);
    const c = convOf(key) || {};
    const sc = $("scroll");
    // Loading older messages keeps the same message in view even when the
    // chat is short enough to also count as "at the bottom".
    const stick = toBottom || (!keepAnchor && S.atBottom);
    const anchor = stick ? null : captureAnchor() || S.anchor;
    const prevTop = sc.scrollTop;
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
      // Hover (or tap) actions: react, reply, and a menu with the rest.
      const v050 = S.features.v050 && !c.earlier;
      const actions = m.id && !m.pending && !m.failed
        ? `<div class="rc-actions">${v050 && !m.unsent ? `<button type="button" data-act="react" data-id="${m.id}" title="React" aria-label="React"><i class="fa-regular fa-face-smile"></i></button><button type="button" data-act="reply" data-id="${m.id}" title="Reply" aria-label="Reply"><i class="fa-solid fa-reply"></i></button>` : ""}<button type="button" data-act="more" data-id="${m.id}" title="More" aria-label="More actions"><i class="fa-solid fa-chevron-down"></i></button></div>`
        : "";
      html += `<div class="rc-row${m.mine ? " mine" : ""}${first ? " first" : ""}" data-mid="${esc(m.id || m.clientMsgId)}">
        ${!m.mine && c.type === "group" ? `<span class="rc-avatar-slot">${first ? avatar(m.senderName, m.senderPhoto, { sm: true }) : ""}</span>` : ""}
        <div class="rc-bubble${m.reactions && m.reactions.length && !m.unsent ? " has-reacts" : ""}">${actions}${showName ? `<div class="rc-sender">${esc(m.senderName || "")}</div>` : ""}${bodyOf(m)}<span class="rc-meta">${m.editedAt && !m.unsent ? '<span class="rc-edited">edited</span> · ' : ""}${esc(timeOf(m.createdAt))}${tickFor(m, t.receipts)}</span>${m.failed ? `<button type="button" class="rc-retry" data-act="retry" data-cid="${esc(m.clientMsgId)}">${esc(m.failed === true ? "Retry" : m.failed + " · Retry")}</button>` : ""}${reactionsOf(m)}</div>
      </div>`;
      prev = m;
    });
    // Voice notes survive the redraw: their <audio> elements (loaded or
    // still loading -- play may have been pressed a moment ago) are moved
    // into the new list in the same task, so one that is playing never
    // stops, and a paused one keeps its place and speed.
    // Loaded photos move over the same way: a fresh <img> has no height
    // until it loads, which would make the view jump on every redraw.
    const keep = new Map();
    $("msgs").querySelectorAll(".rc-voice audio[data-audio]").forEach((a) => {
      if (!keep.has(a.dataset.audio)) keep.set(a.dataset.audio, a);
    });
    const keepImg = new Map();
    $("msgs").querySelectorAll("img.rc-img[data-file]").forEach((img) => {
      if (!String(img.src || "").startsWith("blob:")) return;
      if (!keepImg.has(img.dataset.file)) keepImg.set(img.dataset.file, []);
      keepImg.get(img.dataset.file).push(img);
    });
    $("msgs").innerHTML = html;
    keep.forEach((old, file) => {
      const fresh = $("msgs").querySelector(`.rc-voice audio[data-audio="${CSS.escape(file)}"]`);
      if (fresh) { fresh.replaceWith(old); paintVoice(old); }
    });
    $("msgs").querySelectorAll("img.rc-img[data-file]").forEach((fresh) => {
      const olds = keepImg.get(fresh.dataset.file);
      if (olds && olds.length) fresh.replaceWith(olds.shift());
    });
    loadImages();
    if (stick) scrollToNewest(false);
    else {
      if (!restoreAnchor(anchor) && sc.scrollTop !== prevTop) { S.restoring = true; sc.scrollTop = prevTop; }
      S.anchor = anchor || S.anchor;
      drawDown();
    }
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
    S.el.querySelectorAll("audio[data-audio]:not([src])").forEach((au) => {
      au.setAttribute("src", "");
      const file = au.dataset.audio;
      fileBlobUrl(file).then((u) => { au.src = u; realWave(file, u); }).catch(() => {
        const box = au.closest(".rc-voice");
        (box || au).replaceWith(Object.assign(document.createElement("span"), { className: "rc-unsent", textContent: "Voice message unavailable" }));
      });
    });
    S.el.querySelectorAll("img.rc-img[data-file]:not([src])").forEach((img) => {
      fileBlobUrl(img.dataset.file).then((u) => { img.src = u; }).catch(() => img.replaceWith(Object.assign(document.createElement("span"), { className: "rc-unsent", textContent: "Image unavailable" })));
    });
  }

  async function onMessageClick(e) {
    const jump = e.target.closest("[data-jump]");
    if (jump) return jumpTo(Number(jump.dataset.jump));
    const pill = e.target.closest("[data-reacts]");
    if (pill) return openReactionDetails(Number(pill.dataset.reacts));
    const play = e.target.closest("[data-vplay]");
    if (play) return toggleVoice(play.closest(".rc-voice"));
    const speed = e.target.closest("[data-vspeed]");
    if (speed) {
      const next = { 1: 1.5, 1.5: 2, 2: 1 }[voiceSpeed()];
      localStorage.setItem("rcVoiceSpeed", String(next));
      S.el.querySelectorAll(".rc-voice audio").forEach((au) => { au.playbackRate = next; });
      S.el.querySelectorAll("[data-vspeed]").forEach((b) => { b.textContent = next + "×"; b.setAttribute("aria-label", `Playback speed ${next} times`); });
      return;
    }
    if (e.target.closest("[data-vwave]")) return;
    const btn = e.target.closest("[data-act],[data-download]");
    const img = e.target.closest("img.rc-img");
    if (img && img.src) return openViewer(img);
    if (!btn) {
      // Phones have no hover: a tap on a message shows its actions.
      const row = e.target.closest(".rc-row");
      if (row && window.matchMedia && window.matchMedia("(hover: none)").matches && !e.target.closest("audio,a")) {
        $("msgs").querySelectorAll(".rc-row.tap").forEach((r) => r !== row && r.classList.remove("tap"));
        row.classList.toggle("tap");
      }
      return;
    }
    if (btn.dataset.download) return saveFile(btn.dataset.download, btn.dataset.name, btn.dataset.mime);
    const act = btn.dataset.act;
    if (act === "edit") startEdit(Number(btn.dataset.id));
    else if (act === "delete") askDelete(Number(btn.dataset.id));
    else if (act === "retry") retry(btn.dataset.cid);
    else if (act === "reply") startReply(Number(btn.dataset.id));
    else if (act === "react") openReactionPicker(btn, Number(btn.dataset.id));
    else if (act === "more") openMessageMenu(btn, Number(btn.dataset.id));
  }

  // ---------- 050: reply, reactions, message menu, info, forward ----------
  const msgOf = (id) => thread(S.active).messages.find((x) => x.id === id) || null;
  function startReply(id) {
    const m = msgOf(id);
    if (!m || m.unsent) return;
    if (S.editing) cancelEdit();
    S.replyTo = m;
    const who = m.mine ? "You" : m.senderName || (convOf(S.active) || {}).title || "";
    const what = m.content || (m.attachment ? (/^audio\//.test(m.attachment.mime || "") ? "Voice message" : `📎 ${m.attachment.originalName}`) : "");
    $("replying").hidden = false;
    $("replying").querySelector("span").innerHTML = `<b>Replying to ${esc(who)}</b> ${esc(what)}`;
    $("input").focus();
  }
  function cancelReply() {
    S.replyTo = null;
    $("replying").hidden = true;
  }
  // Full emoji panel ("+" in the reaction bar), by category like WhatsApp.
  const EMOJI_SETS = [
    ["Smileys & people", "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 🫠 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 🥲 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🫢 🤫 🤔 🫡 🤐 🤨 😐 😑 😶 🫥 😏 😒 🙄 😬 😮‍💨 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🤧 🥵 🥶 🥴 😵 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 🫤 😟 🙁 😮 😯 😲 😳 🥺 🥹 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 💀 💩 🤡 👻 👽 🤖 😺 😸 😹 😻 😼 😽 🙀 😿 😾 👋 🤚 🖐️ ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 🫵 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💅 💪 🧠 👀 👁️ 👄 🫦 👶 🧒 👦 👧 🧑 👨 👩 🧓 👴 👵 🙋 🙇 🤦 🤷 🧑‍🎓 🧑‍🏫 🧑‍⚕️ 🧑‍💻 🧑‍💼 🕺 💃 👪"],
    ["Animals & nature", "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦋 🐌 🐞 🐝 🐢 🐍 🐙 🐬 🐳 🐟 🐠 🦈 🐘 🦒 🐪 🐎 🦄 🐑 🐐 🐈 🐕 🌵 🎄 🌲 🌳 🌴 🌱 🌿 ☘️ 🍀 🍁 🍂 🍃 🌷 🌹 🥀 🌺 🌸 🌼 🌻 🌞 🌝 🌚 🌙 ⭐ 🌟 ✨ ⚡ 🔥 🌈 ☀️ ⛅ ☁️ 🌧️ ⛈️ ❄️ ☃️ 💧 🌊"],
    ["Food & drink", "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥒 🌶️ 🌽 🥕 🥔 🥐 🍞 🥖 🧀 🥚 🍳 🥞 🥓 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥙 🧆 🥗 🍝 🍜 🍲 🍣 🍱 🍚 🍰 🎂 🧁 🍩 🍪 🍫 🍬 🍭 🍯 🍦 ☕ 🍵 🧃 🥤 🧋 🍺 🥂 🍷 🧉 🧊"],
    ["Activity", "⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🥅 🏒 ⛳ 🏹 🎣 🥊 🥋 ⛸️ 🎿 🏂 🏋️ 🤸 ⛹️ 🤺 🏇 🧘 🏄 🏊 🚴 🏆 🥇 🥈 🥉 🏅 🎖️ 🎗️ 🎫 🎟️ 🎪 🎭 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🎻 🎲 ♟️ 🎯 🎳 🎮 🧩"],
    ["Travel & places", "🚗 🚕 🚙 🚌 🚎 🏎️ 🚓 🚑 🚒 🚐 🛻 🚚 🚲 🛵 🏍️ ✈️ 🛫 🛬 🚀 🛸 🚁 ⛵ 🚤 🚢 ⚓ 🚦 🗺️ 🗽 🗼 🏰 🏯 🏟️ 🎡 🎢 ⛲ 🏖️ 🏝️ 🏜️ 🌋 ⛰️ 🏔️ 🏕️ 🏠 🏡 🏢 🏥 🏦 🏨 🏫 🏛️ ⛪ 🕌 🕍 🌅 🌄 🌠 🎆 🎇 🌃 🏙️ 🌉"],
    ["Objects", "⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 💿 📷 📸 📹 🎥 📞 ☎️ 📺 📻 ⏰ ⏳ 🔋 🔌 💡 🔦 🕯️ 💸 💵 💰 💳 💎 ⚖️ 🔧 🔨 🛠️ ⚙️ 🔫 💣 🔪 🛡️ 🔮 💊 💉 🩺 🧬 🔬 🔭 🧹 🧺 🧻 🚿 🛁 🔑 🗝️ 🚪 🛋️ 🛏️ 🎁 🎈 🎉 🎊 ✉️ 📩 📦 📝 📁 📂 📅 📆 📌 📍 📎 🖇️ ✂️ 🖊️ ✏️ 🔍 🔒 🔓 📚 📖 🔖 🏷️ 📣 📢 🔔 🔕"],
    ["Symbols", "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❤️‍🔥 ❤️‍🩹 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ☮️ ✝️ ☪️ 🕉️ ☯️ 🔯 ♈ ♉ ♊ ♋ ♌ ♍ ♎ ♏ ♐ ♑ ♒ ♓ 🆔 ⚛️ ✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ➗ ✖️ 💯 ‼️ ⁉️ ❓ ❔ ❗ ❕ ⚠️ 🚫 ⛔ 🔞 📵 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🟤 🔺 🔻 🔸 🔹 🔶 🔷 💠 🔘 🏁 🚩 💤 💢 💬 💭 🗯️ ♻️ 🔝 🆗 🆕 🆒 🆓 🆙 🔟 #️⃣ *️⃣ 0️⃣ 1️⃣ 2️⃣ 3️⃣ 4️⃣ 5️⃣ 6️⃣ 7️⃣ 8️⃣ 9️⃣"],
    ["Flags", "🏳️ 🏴 🏳️‍🌈 🇱🇧 🇸🇾 🇵🇸 🇯🇴 🇪🇬 🇸🇦 🇦🇪 🇶🇦 🇰🇼 🇧🇭 🇴🇲 🇮🇶 🇲🇦 🇩🇿 🇹🇳 🇱🇾 🇸🇩 🇾🇪 🇹🇷 🇫🇷 🇬🇧 🇺🇸 🇨🇦 🇩🇪 🇮🇹 🇪🇸 🇧🇷 🇦🇺 🇸🇪 🇳🇱 🇧🇪 🇨🇭 🇬🇷 🇨🇾 🇦🇲 🇯🇵 🇨🇳 🇮🇳 🇺🇳 🇪🇺"],
  ].map(([name, list]) => ({ name, list: list.split(" ") }));
  const RECENT_KEY = "reframe_chat_recent_emojis";
  const recentEmojis = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]").filter((e) => typeof e === "string").slice(0, 24); } catch (e) { return []; } };
  function rememberEmoji(e) {
    if (S.features.reactions.includes(e)) return; // the quick bar already has it
    try { localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recentEmojis().filter((x) => x !== e)].slice(0, 24))); } catch (err) { /* private mode */ }
  }
  /** WhatsApp's reaction bar: 6 quick emojis + "+" (any emoji), above the message. */
  function openReactionPicker(anchor, id) {
    const m = msgOf(id);
    if (!m || m.unsent) return;
    const bubble = (anchor.closest(".rc-row") || anchor).querySelector(".rc-bubble") || anchor;
    const mine = (m.reactions || []).find((r) => myIds().includes(r.userId));
    const quick = S.features.reactions.slice();
    if (mine && !quick.includes(mine.emoji)) quick.push(mine.emoji); // my other emoji shows, selected
    const opts = { above: true, cls: "rc-pop-react", align: m.mine ? "end" : "start" };
    const pop = popAt(bubble, `<div class="rc-emojis" role="toolbar" aria-label="React">${quick.map((e) => `<button type="button" data-emoji="${esc(e)}" class="${mine && mine.emoji === e ? "on" : ""}" aria-label="React ${esc(e)}" aria-pressed="${mine && mine.emoji === e ? "true" : "false"}">${e}</button>`).join("")}<button type="button" class="rc-emoji-more" data-more aria-label="More emojis"><i class="fa-solid fa-plus"></i></button></div>`, opts);
    pop.addEventListener("click", (e) => {
      if (e.target.closest("[data-more]")) {
        // The bar is replaced: the page click handler would see a detached button and close it.
        e.stopPropagation();
        const recent = recentEmojis();
        const sets = recent.length ? [{ name: "Recent", list: recent }, ...EMOJI_SETS] : EMOJI_SETS;
        pop.classList.add("full");
        pop.innerHTML = `<div class="rc-emoji-panel"><div class="rc-emoji-tabs">${sets.map((g, i) => `<button type="button" data-tab="${i}" title="${esc(g.name)}" aria-label="${esc(g.name)}">${g.name === "Recent" ? '<i class="fa-regular fa-clock"></i>' : g.list[0]}</button>`).join("")}</div><div class="rc-emoji-scroll">${sets.map((g, i) => `<div class="rc-emoji-sec" data-sec="${i}"><div class="rc-emoji-title">${esc(g.name)}</div><div class="rc-emoji-grid">${g.list.map((x) => `<button type="button" data-emoji="${esc(x)}" class="${mine && mine.emoji === x ? "on" : ""}" aria-label="${esc(x)}">${x}</button>`).join("")}</div></div>`).join("")}</div></div>`;
        placePop(pop, bubble, opts);
        pop.querySelector("[data-tab]").classList.add("on");
        const sc = pop.querySelector(".rc-emoji-scroll");
        sc.addEventListener("scroll", () => {
          let cur = 0;
          pop.querySelectorAll("[data-sec]").forEach((sec) => { if (sec.offsetTop - sc.offsetTop <= sc.scrollTop + 4) cur = Number(sec.dataset.sec); });
          pop.querySelectorAll("[data-tab]").forEach((t) => t.classList.toggle("on", Number(t.dataset.tab) === cur));
        });
        return;
      }
      const tab = e.target.closest("[data-tab]");
      if (tab) {
        const sc = pop.querySelector(".rc-emoji-scroll");
        sc.scrollTop = pop.querySelector(`[data-sec="${tab.dataset.tab}"]`).offsetTop - sc.offsetTop;
        return;
      }
      const b = e.target.closest("[data-emoji]");
      if (!b) return;
      closePop();
      rememberEmoji(b.dataset.emoji);
      toggleReaction(id, b.dataset.emoji);
    });
  }
  /** Who reacted: "All n" + one tab per emoji; my own row removes my reaction. */
  function openReactionDetails(id) {
    const key = S.active;
    const m = msgOf(id);
    if (!m || !m.reactions || !m.reactions.length) return;
    let tab = "all";
    const md = modal("Reactions", '<div class="rc-rtabs" data-rtabs></div><div data-rlist></div>');
    md.wrap.querySelector(".rc-modal").classList.add("rc-reactions-modal");
    const draw = () => {
      const cur = msgOf(id);
      const list = cur && !cur.unsent ? cur.reactions || [] : [];
      if (!list.length) return md.close();
      const groups = reactionGroups(list);
      if (tab !== "all" && !groups.some((g) => g.emoji === tab)) tab = "all";
      md.wrap.querySelector("[data-rtabs]").innerHTML = `<button type="button" data-rtab="all" class="${tab === "all" ? "on" : ""}">All ${list.length}</button>` + groups.map((g) => `<button type="button" data-rtab="${esc(g.emoji)}" class="${tab === g.emoji ? "on" : ""}">${g.emoji} ${g.people.length}</button>`).join("");
      const rows = (tab === "all" ? list : list.filter((r) => r.emoji === tab)).slice().sort((a, b) => (myIds().includes(b.userId) ? 1 : 0) - (myIds().includes(a.userId) ? 1 : 0));
      md.wrap.querySelector("[data-rlist]").innerHTML = rows.map((r) => {
        const me = myIds().includes(r.userId);
        return `<${me ? 'button type="button" data-unreact' : "div"} class="rc-pick rc-reactor">${avatar(r.name || reactorName(r), r.photo, { sm: true })}<span class="rc-pick-name"><span class="rc-pick-n">${esc(reactorName(r))}</span>${me ? '<span class="rc-pick-role">Click to remove</span>' : ""}</span><span class="rc-reactor-emoji">${r.emoji}</span></${me ? "button" : "div"}>`;
      }).join("");
      loadImages();
    };
    draw();
    md.wrap.addEventListener("click", async (e) => {
      const t = e.target.closest("[data-rtab]");
      if (t) { tab = t.dataset.rtab; return draw(); }
      if (e.target.closest("[data-unreact]")) {
        const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages/${id}/react`, { method: "POST", body: { emoji: null } });
        if (!r.ok) return hint(r.body.error || "Couldn't remove it.", true);
        setReactions(key, id, r.body.reactions);
        draw();
      }
    });
    S.reactionSheet = { id, key, draw };
  }
  /** Same emoji as mine = remove it; another = replace mine. */
  async function toggleReaction(id, emoji) {
    const key = S.active;
    const m = msgOf(id);
    if (!m) return;
    const mine = (m.reactions || []).find((r) => myIds().includes(r.userId));
    const next = mine && mine.emoji === emoji ? null : emoji;
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages/${id}/react`, { method: "POST", body: { emoji: next } });
    if (!r.ok) return hint(r.body.error || "Couldn't react.", true);
    setReactions(key, id, r.body.reactions);
  }
  function setReactions(key, id, reactions) {
    if (!S.threads.has(key)) return;
    const m = thread(key).messages.find((x) => x.id === id);
    if (!m) return;
    const sig = (l) => (l || []).map((r) => r.userId + r.emoji).sort().join();
    if (sig(m.reactions) === sig(reactions)) return;
    m.reactions = reactions;
    // Pop the pill once (WhatsApp's little bounce), not on every redraw.
    m._pop = true;
    setTimeout(() => { m._pop = false; }, 400);
    if (S.active === key) renderMessages();
    if (S.reactionSheet && S.reactionSheet.id === id && S.reactionSheet.key === key && document.contains(S.el.querySelector(".rc-reactions-modal"))) S.reactionSheet.draw();
  }
  /**
   * Live reaction from the server. Like WhatsApp: when someone reacts to MY
   * message, the chat list says "Ali reacted 👍 to: …" and (chat not on
   * screen, not muted) a notice pops up.
   */
  function onReaction({ conversation, id, reactions, by, emoji, senderId, preview }) {
    id = Number(id);
    setReactions(conversation, id, reactions);
    const c = convOf(conversation);
    if (!c) return;
    const t = S.threads.has(conversation) ? thread(conversation) : null;
    const msg = t ? t.messages.find((x) => x.id === id) : null;
    const meIds = new Set([S.me.id]);
    if (t) t.messages.forEach((x) => { if (x.mine) meIds.add(x.senderId); });
    const byMe = meIds.has(Number(by));
    const toMine = (msg && msg.mine) || meIds.has(Number(senderId));
    if (!emoji) {
      if (c.reacted && c.reacted.by === Number(by) && c.reacted.id === id) { c.reacted = null; renderList(); }
      return;
    }
    if (!byMe && !toMine) return; // WhatsApp only tells you about reactions to your own messages
    const r = (reactions || []).find((x) => x.userId === Number(by));
    const name = byMe ? "You" : (r && r.name) || "Someone";
    c.reacted = { id, by: Number(by), afterId: (c.last && c.last.id) || 0, text: `${byMe ? "You" : String(name).split(" ")[0]} reacted ${emoji} to ${preview ? `"${preview}"` : "a message"}` };
    renderList();
    if (!byMe && !c.muted && !viewing(conversation)) {
      toast(c.type === "group" ? `${name} · ${c.title}` : name, `Reacted ${emoji} to: ${preview || "your message"}`, () => {
        if (typeof S.opts.showSection === "function") S.opts.showSection();
        openConversation(c.key).then(() => jumpTo(id));
      });
    }
  }
  function openMessageMenu(anchor, id) {
    const m = msgOf(id);
    if (!m) return;
    const v050 = S.features.v050 && !(convOf(S.active) || {}).earlier;
    const items = [];
    if (v050 && !m.unsent) items.push('<button type="button" data-do="reply"><i class="fa-solid fa-reply"></i>Reply</button>');
    if (v050 && !m.unsent) items.push('<button type="button" data-do="forward"><i class="fa-solid fa-share"></i>Forward</button>');
    if (m.content && !m.unsent) items.push('<button type="button" data-do="copy"><i class="fa-regular fa-copy"></i>Copy text</button>');
    if (m.attachment && !m.unsent) {
      const kind = /^image\//.test(m.attachment.mime || "") ? "Save image" : /^audio\//.test(m.attachment.mime || "") ? "Save voice message" : "Download";
      items.push(`<button type="button" data-do="save"><i class="fa-solid fa-download"></i>${kind}</button>`);
    }
    if (S.features.v050 && m.mine && !m.unsent) items.push('<button type="button" data-do="info"><i class="fa-solid fa-circle-info"></i>Message info</button>');
    if (m.mine && !m.unsent && m.editableFor > 0 && m.content != null) items.push('<button type="button" data-do="edit"><i class="fa-solid fa-pen"></i>Edit</button>');
    items.push('<button type="button" data-do="delete" class="danger"><i class="fa-regular fa-trash-can"></i>Delete</button>');
    const pop = popAt(anchor, items.join(""));
    pop.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-do]");
      if (!b) return;
      closePop();
      const d = b.dataset.do;
      if (d === "reply") startReply(id);
      else if (d === "forward") openForward(id);
      else if (d === "info") openInfo(id);
      else if (d === "edit") startEdit(id);
      else if (d === "delete") askDelete(id);
      else if (d === "save") saveFile(m.attachment.filename, m.attachment.originalName, m.attachment.mime);
      else if (d === "copy") {
        try { await navigator.clipboard.writeText(m.content); toast("Copied", m.content.slice(0, 60)); } catch (err) { hint("Couldn't copy.", true); }
      }
    });
  }
  /** Who has read my message, and when. */
  async function openInfo(id) {
    const key = S.active;
    const m = modal("Message info", '<div data-info>Loading…</div>');
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages/${id}/info`);
    const box = m.wrap.querySelector("[data-info]");
    if (!r.ok) { box.textContent = r.body.error || "Couldn't load."; return; }
    const when = (v) => `${dayLabel(v)} ${timeOf(v)}`;
    const read = r.body.people.filter((p) => p.read);
    const delivered = r.body.people.filter((p) => !p.read && p.delivered);
    const sent = r.body.people.filter((p) => !p.read && !p.delivered);
    const row = (p, text, icon) => `<div class="rc-pick">${avatar(p.name, null, { sm: true })}<span class="rc-pick-name"><span class="rc-pick-n">${esc(p.name)}</span><span class="rc-pick-role">${icon} ${esc(text)}</span></span></div>`;
    box.innerHTML = `<p class="rc-confirm-text">Sent ${esc(when(r.body.sentAt))}</p>`
      + (read.length ? `<div class="rc-section-label">Read by</div>` + read.map((p) => row(p, p.readAt ? when(p.readAt) : "Read", '<i class="fa-solid fa-check-double rc-tick read"></i>')).join("") : "")
      + (delivered.length ? `<div class="rc-section-label">Delivered to</div>` + delivered.map((p) => row(p, "Not read yet", '<i class="fa-solid fa-check-double rc-tick"></i>')).join("") : "")
      + (sent.length ? `<div class="rc-section-label">Sent to</div>` + sent.map((p) => row(p, "Not delivered yet", '<i class="fa-solid fa-check rc-tick"></i>')).join("") : "");
  }
  /** Forward one message to up to 5 of my chats. */
  function openForward(id) {
    const from = S.active;
    const chosen = new Set();
    const targets = S.conversations.filter((c) => !c.earlier);
    const m = modal("Forward to…", '<input class="rc-field" type="search" placeholder="Search chats" data-q><div data-fw></div>',
      '<button type="button" class="rc-btn" data-close>Cancel</button><button type="button" class="rc-btn primary" data-send disabled>Send</button>');
    const draw = () => {
      const q = m.wrap.querySelector("[data-q]").value.trim().toLowerCase();
      const list = targets.filter((c) => !q || String(c.title).toLowerCase().includes(q));
      m.wrap.querySelector("[data-fw]").innerHTML = list.length ? list.map((c) => {
        const on = chosen.has(c.key);
        return `<div class="rc-pick${on ? " on" : ""}">${avatar(c.title, c.photo, { sm: true, group: c.type === "group" })}<span class="rc-pick-name"><span class="rc-pick-n">${esc(c.title)}</span><span class="rc-pick-role">${c.type === "group" ? "Group" : esc(c.peerRole || "")}</span></span><button type="button" class="rc-addbtn${on ? " on" : ""}" data-fwk="${esc(c.key)}">${on ? '<i class="fa-solid fa-check"></i> Selected' : "Select"}</button></div>`;
      }).join("") : '<div class="rc-list-empty">No chats.</div>';
      const send = m.wrap.querySelector("[data-send]");
      send.disabled = !chosen.size;
      send.textContent = chosen.size ? `Send (${chosen.size})` : "Send";
      loadImages();
    };
    draw();
    m.wrap.querySelector("[data-q]").addEventListener("input", draw);
    m.wrap.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-fwk]");
      if (b) {
        const k = b.dataset.fwk;
        if (chosen.has(k)) chosen.delete(k);
        else if (chosen.size >= 5) toast("Forward", "You can forward to up to 5 chats at once.");
        else chosen.add(k);
        return draw();
      }
      const send = e.target.closest("[data-send]");
      if (!send) return;
      send.disabled = true;
      const r = await api(`/chat/conversations/${encodeURIComponent(from)}/messages/${id}/forward`, { method: "POST", body: { to: [...chosen] } });
      if (!r.ok) { send.disabled = false; return toast("Forward", r.body.error || "Couldn't forward."); }
      m.close();
      r.body.forwarded.forEach(({ conversation, message }) => {
        if (S.threads.has(conversation)) upsert(conversation, message);
        bumpConversation(conversation, message);
      });
      toast("Forwarded", r.body.forwarded.length > 1 ? `Sent to ${r.body.forwarded.length} chats` : `Sent to ${(convOf(r.body.forwarded[0].conversation) || {}).title || "the chat"}`);
    });
  }

  // ---------- 050: search in this chat, jump to a message ----------
  function openSearch() {
    $("searchbar").hidden = false;
    $("msearch").value = "";
    $("results").hidden = true;
    $("msearch").focus();
  }
  function closeSearch() {
    if (!S.el) return;
    $("searchbar").hidden = true;
    $("results").hidden = true;
    clearTimeout(S.searchTimer);
  }
  async function runSearch() {
    const key = S.active;
    const q = $("msearch").value.trim();
    const box = $("results");
    if (q.length < 2) { box.hidden = true; return; }
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/search?q=${encodeURIComponent(q)}`);
    if (S.active !== key || $("msearch").value.trim() !== q) return;
    box.hidden = false;
    if (!r.ok) { box.innerHTML = `<div class="rc-list-empty">${esc(r.body.error || "Couldn't search.")}</div>`; return; }
    const mark = (text) => {
      const t = String(text || "");
      const i = t.toLowerCase().indexOf(q.toLowerCase());
      const start = Math.max(0, i - 30);
      const cut = (start ? "…" : "") + t.slice(start, i + q.length + 60);
      const j = cut.toLowerCase().indexOf(q.toLowerCase());
      return j < 0 ? esc(cut) : esc(cut.slice(0, j)) + `<mark>${esc(cut.slice(j, j + q.length))}</mark>` + esc(cut.slice(j + q.length));
    };
    box.innerHTML = r.body.results.length
      ? r.body.results.map((x) => `<button type="button" class="rc-result" data-jump="${x.id}"><span class="rc-result-top"><b>${esc(x.mine ? "You" : x.senderName || "")}</b><span>${esc(shortTime(x.createdAt))}</span></span><span class="rc-result-text">${mark(x.text)}</span></button>`).join("")
      : '<div class="rc-list-empty">No messages found.</div>';
  }
  /** Scrolls to a message (loading older pages if needed) and flashes it. */
  async function jumpTo(id) {
    const key = S.active;
    const t = thread(key);
    let guard = 0;
    while (!t.messages.some((m) => m.id === id) && t.hasMore && guard++ < 30) {
      const oldest = t.messages.find((m) => m.id);
      if (!oldest) break;
      const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages?limit=100&before=${oldest.id}`);
      if (!r.ok || S.active !== key) return;
      const have = new Set(t.messages.map((m) => m.id));
      t.messages = r.body.messages.filter((m) => !have.has(m.id)).concat(t.messages);
      t.hasMore = r.body.hasMore;
    }
    renderMessages({ keepAnchor: true });
    const row = $("msgs").querySelector(`[data-mid="${id}"]`);
    if (!row) return toast("Chat", "That message isn't available any more.");
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.add("rc-flash");
    setTimeout(() => row.classList.remove("rc-flash"), 1600);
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
  /** The reply quote shown on my message while it is being sent. */
  function localQuote(m) {
    if (!m) return null;
    return { id: m.id, senderId: m.senderId, senderName: m.senderName, text: m.content, file: m.attachment ? m.attachment.originalName : null,
      voice: !!(m.attachment && /^audio\//.test(m.attachment.mime || "")), unsent: false };
  }
  async function submit() {
    if (S.editing) return saveEdit();
    const key = S.active;
    const text = $("input").value.trim();
    const files = S.files;
    if (!key || (!text && !files.length)) return;
    if (text.length > 4000) return hint("Messages can be at most 4000 characters.", true);
    const reply = S.replyTo;
    // Several files go as several messages; the text goes with the first one.
    const parts = files.length ? files.map((x, i) => ({ file: x.file, preview: x.preview, content: i === 0 ? text || null : null })) : [{ file: null, content: text }];
    const msgs = parts.map((p, i) => ({
      id: 0, clientMsgId: uuid(), senderId: S.me.id, mine: true, content: p.content, createdAt: new Date().toISOString(), pending: true, editableFor: 0, unsendableFor: 0,
      localFile: p.file && !p.preview ? p.file.name : null, localPreview: p.preview, _file: p.file,
      replyTo: i === 0 && reply ? localQuote(reply) : null, _replyToId: i === 0 && reply ? reply.id : null,
    }));
    msgs.forEach((m) => thread(key).messages.push(m));
    $("input").value = "";
    autoGrow();
    S.files = []; // previews stay alive for the bubbles being sent
    drawFiles();
    cancelReply();
    hint("");
    sendTyping(false);
    renderMessages({ toBottom: true });
    for (const m of msgs) await deliver(key, m); // in order
  }
  async function deliver(key, msg) {
    let body;
    if (msg._file) {
      body = new FormData();
      if (msg.content) body.append("content", msg.content);
      body.append("clientMsgId", msg.clientMsgId);
      if (msg._replyToId) body.append("replyToId", String(msg._replyToId));
      if (msg._duration != null) body.append("duration", String(msg._duration));
      body.append("attachment", msg._file, msg._file.name);
    } else {
      body = { content: msg.content, clientMsgId: msg.clientMsgId, ...(msg._replyToId ? { replyToId: msg._replyToId } : {}) };
    }
    const r = await api(`/chat/conversations/${encodeURIComponent(key)}/messages`, { method: "POST", body });
    const t = thread(key);
    const local = t.messages.find((m) => m.clientMsgId === msg.clientMsgId && m.mine);
    if (r.ok) {
      if (local && local.localPreview) URL.revokeObjectURL(local.localPreview);
      if (local) { delete local.localPreview; delete local.localVoice; delete local.localFile; }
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
      c.reacted = null;
      c.last = { id: m.id, senderId: m.senderId, senderName: m.senderName, mine: m.mine, text: m.unsent ? null : m.content || (m.attachment ? (/^audio\//.test(m.attachment.mime || "") ? "🎤 Voice message" : `📎 ${m.attachment.originalName}`) : ""), unsent: m.unsent, createdAt: m.createdAt };
      c.activityAt = m.createdAt;
    }
    renderList();
  }

  // ---------- edit / unsend ----------
  function startEdit(id) {
    const m = thread(S.active).messages.find((x) => x.id === id);
    if (!m || !m.mine || m.unsent || !(m.editableFor > 0)) return;
    cancelReply();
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
    $("attach").hidden = !canAttach();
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

  // ---------- 050: voice messages ----------
  const MAX_RECORD_SECONDS = 5 * 60;
  async function startRecording() {
    if (S.rec || !S.active || !canAttach()) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      return hint("Allow the microphone in your browser to send voice messages.", true);
    }
    // MP4/AAC first: it plays everywhere (iPhones cannot play WebM voice notes
    // from computers/Android). Browsers without it fall back to WebM/Ogg.
    const type = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || "";
    let rec;
    try {
      rec = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      return hint("Voice messages aren't supported in this browser.", true);
    }
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    S.rec = { rec, stream, chunks, key: S.active, started: Date.now(), send: false, timer: null };
    rec.onstop = () => finishRecording();
    rec.start(250);
    sendTyping(false); // was typing? that stops; now "recording audio…"
    sendRecording(S.rec, true);
    S.rec.signal = setInterval(() => sendRecording(S.rec, true), TYPING_RESEND_MS);
    $("row").hidden = true;
    $("rec").hidden = false;
    $("rec-time").textContent = "0:00";
    S.rec.timer = setInterval(() => {
      const secs = (Date.now() - S.rec.started) / 1000;
      $("rec-time").textContent = mmss(secs);
      if (secs >= MAX_RECORD_SECONDS) stopRecording(true);
    }, 250);
  }
  /** WhatsApp's "recording audio…" for the other side (same channel as typing). */
  function sendRecording(r, on) {
    if (!r || !S.socket || !S.connected) return;
    S.socket.emit("chat:typing", { conversation: r.key, typing: on, kind: "voice" });
  }
  function stopRecording(send) {
    if (!S.rec) return;
    S.rec.send = send;
    S.rec.seconds = (Date.now() - S.rec.started) / 1000;
    clearInterval(S.rec.timer);
    if (S.rec.rec.state !== "inactive") S.rec.rec.stop();
    else finishRecording();
  }
  function finishRecording() {
    const r = S.rec;
    if (!r) return;
    S.rec = null;
    clearInterval(r.signal);
    sendRecording(r, false);
    r.stream.getTracks().forEach((t) => t.stop());
    $("rec").hidden = true;
    $("row").hidden = false;
    updateSendState();
    if (!r.send || r.seconds < 0.8 || !r.chunks.length) return; // cancelled / too short
    const base = (r.rec.mimeType || r.chunks[0].type || "audio/webm").split(";")[0];
    const ext = base === "audio/ogg" ? "ogg" : base === "audio/mp4" ? "m4a" : "webm";
    const file = new File(r.chunks, `voice-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`, { type: base });
    const reply = S.replyTo;
    const msg = { id: 0, clientMsgId: uuid(), senderId: S.me.id, mine: true, content: null, createdAt: new Date().toISOString(), pending: true, editableFor: 0, unsendableFor: 0,
      localVoice: Math.round(r.seconds), _file: file, _duration: Math.round(r.seconds), replyTo: reply ? localQuote(reply) : null, _replyToId: reply ? reply.id : null };
    cancelReply();
    thread(r.key).messages.push(msg);
    if (S.active === r.key) renderMessages({ toBottom: true });
    deliver(r.key, msg);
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
    socket.on("chat:reaction", onReaction);
    socket.on("chat:prefs", applyPrefs);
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
    socket.on("chat:typing", ({ conversation, userId, typing, kind }) => setTyping(conversation, Number(userId), typing, kind));
    socket.on("chat:presence", ({ userId, online, lastSeen }) => {
      if (online) S.online.add(Number(userId));
      else S.online.delete(Number(userId));
      if (lastSeen) S.lastSeen.set(Number(userId), lastSeen);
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
  function setTyping(key, userId, on, kind) {
    if (!S.typing.has(key)) S.typing.set(key, new Map());
    if (!S.recording.has(key)) S.recording.set(key, new Set());
    const m = S.typing.get(key);
    clearTimeout(m.get(userId));
    if (on && kind === "voice") S.recording.get(key).add(userId);
    else S.recording.get(key).delete(userId);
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
  // Someone in this chat is recording a voice note (and nobody is typing text).
  function isRecording(key) {
    const m = S.typing.get(key);
    const r = S.recording.get(key);
    return !!(m && m.size && r && r.size && [...m.keys()].every((id) => r.has(id)));
  }
  function typingNames(key) {
    const m = S.typing.get(key);
    if (!m || !m.size) return "";
    const c = convOf(key);
    const rec = S.recording.get(key) || new Set();
    const verb = (ids) => (ids.every((id) => rec.has(id)) ? "recording audio…" : "typing…");
    if (c && c.type === "direct") return verb([...m.keys()]);
    const ids = [...m.keys()];
    const names = ids.map((id) => nameOf(key, id));
    if (ids.length > 2) return `Several people are ${verb(ids)}`;
    return `${names.join(" and ")} ${ids.length > 1 ? "are" : "is"} ${verb(ids)}`;
  }
  // Asks the server who is online. With `only` (ids), updates just those
  // people; otherwise everyone in my direct chats.
  function refreshPresence(only) {
    if (!S.socket || !S.connected) return;
    const ids = only || [...new Set(S.conversations.filter((c) => c.type === "direct" && c.peerId).map((c) => c.peerId))];
    if (!ids.length) return;
    S.socket.emit("chat:presence", ids, (res) => {
      const on = new Set(((res && res.online) || []).map(Number));
      Object.entries((res && res.lastSeen) || {}).forEach(([id, at]) => S.lastSeen.set(Number(id), at));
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
    if (c.muted) return; // muted chat: no pop-up (the unread count still shows)
    const who = c.type === "group" ? `${m.senderName || "Someone"} · ${c.title}` : c.title;
    const text = m.content || (m.attachment ? (/^audio\//.test(m.attachment.mime || "") ? "🎤 Voice message" : `📎 ${m.attachment.originalName}`) : "New message");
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
