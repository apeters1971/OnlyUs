(() => {
  const I18N = window.MAPP_I18N;
  const DB = window.MAPP_DB;
  const CRYPTO = window.MAPP_CRYPTO;
  const P2P = window.MAPP_P2P;
  const AI = window.MAPP_AI;
  const EMOJIS = window.MAPP_EMOJIS || {
    SKIN_TONES: [{ id: "", label: "Default", swatch: "👋" }],
    CATEGORIES: [{ id: "smileys", icon: "😊", title: "Smileys", items: [["😀","smile"],["❤️","heart"],["👍","thumbs up"]] }],
    applySkinTone: (e) => e,
    search: () => [],
  };

  const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🎉"];

  // --- App State ---
  let config = { allowRegistration: true, demoEnabled: true, serverTranscribe: false };
  let me = null;
  let myPrivKey = null;
  let myPubJwk = "";
  let myPrivJwk = null;
  let lastEnteredPassword = "";

  let conversations = [];
  let contacts = [];
  let activeConvId = "";
  let activePeer = null;
  let messagesByConv = new Map(); // convId -> Array<DecryptedMsg>
  let decryptedCache = new Map(); // msgId -> payload
  let mediaUrlCache = new Map();  // mediaId -> objectURL
  let pendingP2PMedia = new Map(); // mediaId -> Uint8Array (arrived before msg)
  let pendingP2PAcks = new Map();  // `${msgId}:${peerId}` -> timeoutId (detects zombie P2P channels!)
  let expandedDeliveryMsgIds = new Set(); // msgIds whose 3-stage delivery card is expanded
  // Link preview composer prefetch state
  let linkPreviewCache = new Map();       // url -> LinkPreview | null
  let dismissedPreviewUrls = new Set();   // urls user explicitly dismissed via ✕
  let draftLinkPreview = null;            // currently attached LinkPreview
  let draftPreviewUrl = "";
  let draftPreviewTimer = null;
  let draftPreviewAbort = null;
  let draftPreviewPromise = null;
  let typingPeers = new Map(); // convId -> Map<userId, { userId, charCount, direct, updatedAt, timer }>
  let peerReadAt = new Map();  // convId -> ISO string
  let navTab = "chat";
  let sideTab = "all";
  let favoriteConvIds = new Set();
  let statusState = { myStatuses: [], groups: [], maxPerUser: 10, ttlHours: 24 };
  let statusComposeMode = "text";
  let statusComposeBg = "emerald";
  let statusComposeFile = null;
  let statusComposePreviewUrl = "";
  let statusViewer = null;
  let searchQuery = "";
  let replyToMsg = null;
  let replyToStatus = null;
  let editingMsg = null;
  let ws = null;
  let wsReconnectTimer = null;
  let typingSentTimer = null;
  let typingP2PInterval = null;
  let typingActive = false;
  let typingConvId = null;
  let lastP2PTypingChars = -1;
  const TYPING_P2P_INTERVAL_MS = 2500;
  const TYPING_IDLE_STOP_MS = 4500;
  const TYPING_REMOTE_EXPIRE_MS = 6500;
  let installPrompt = null;
  let activeEmojiCat = 0;

  // Voice recording state
  let voiceRec = null;
  // Camera capture state
  let camState = null;
  // WebRTC 1:1 P2P & Controller-routed Group Call state
  let callState = null;
  let callLogs = [];
  let activeGroupCalls = new Map(); // convId -> GroupCallRoomState
  let ringToneTimer = null;
  let ringAudioCtx = null;
  // Live & Planned Streams state
  let streamsList = [];
  let streamState = null;
  let localSweepTimer = null;
  // Private Startpage Search state
  let lastSearchQuery = "";
  let searchHistory = [];
  const SEARCH_HIST_KEY = "onlyus_startpage_history_v1";
  // Attachment policy picker & ephemeral viewer state
  let pendingAttachFile = null;
  let pendingAttachPreviewUrl = "";
  let ephemViewerState = null;

  // --- Helpers ---
  const $ = (id) => document.getElementById(id);

  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.body && !(opts.body instanceof FormData) && !(opts.body instanceof Uint8Array) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(path, Object.assign({ credentials: "same-origin" }, opts, { headers }));
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("application/json") ? await res.json().catch(() => ({})) : {};
    if (!res.ok) {
      const err = new Error(data.error || res.statusText || "Request failed");
      err.status = res.status;
      err.code = data.code || "";
      err.data = data;
      throw err;
    }
    return data;
  }

  let contactRequests = { incoming: [], outgoing: [] };
  let pendingVerifyEmail = "";

  function verifiedShieldHtml(isVerified, small = false) {
    if (!isVerified) return "";
    return `<span class="verified-shield${small ? " sm" : ""}" title="Verified in person via QR code" aria-label="Verified in person"><svg viewBox="0 0 24 24" width="${small ? 13 : 14}" height="${small ? 13 : 14}" fill="currentColor"><path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm-1.06 13.54L7.4 12l1.41-1.41 2.12 2.12 4.24-4.24 1.41 1.41-5.64 5.66z"/></svg></span>`;
  }

  function showErr(el, msg) {
    if (!el) return;
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("chat-toast");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function formatRichText(text) {
    let html = escapeHtml(text || "");
    // Inline code
    html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    // Auto-links
    html = html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    return html;
  }

  function initials(name) {
    const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function avatarBg(id) {
    const palettes = [
      "linear-gradient(135deg,#10b981,#06b6d4)",
      "linear-gradient(135deg,#6366f1,#0ea5e9)",
      "linear-gradient(135deg,#f59e0b,#ef4444)",
      "linear-gradient(135deg,#ec4899,#8b5cf6)",
      "linear-gradient(135deg,#14b8a6,#3b82f6)",
    ];
    let h = 0;
    const s = String(id || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return palettes[h % palettes.length];
  }

  function renderAvatar(el, person, showOnline = false) {
    if (!el || !person) return;
    el.innerHTML = "";
    el.style.background = avatarBg(person.id || person.nickname);
    if (person.hasPhoto) {
      const img = document.createElement("img");
      const v = person.photoUpdatedAt ? `?v=${encodeURIComponent(person.photoUpdatedAt)}` : "";
      img.src = `/api/photos/${encodeURIComponent(person.id)}${v}`;
      img.alt = person.nickname || "";
      el.appendChild(img);
    } else {
      el.textContent = initials(person.nickname || person.handle);
    }
    if (showOnline && (person.online || person.isDemo)) {
      const dot = document.createElement("span");
      dot.className = "online-dot";
      el.appendChild(dot);
    }
  }

  function fmtClock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function fmtDateSep(iso) {
    const d = new Date(iso);
    const now = new Date();
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(d, now)) return I18N.getLang() === "de" ? "Heute" : "Today";
    const yest = new Date(now.getTime() - 86400000);
    if (sameDay(d, yest)) return I18N.getLang() === "de" ? "Gestern" : "Yesterday";
    return d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Math.round((ms || 0) / 1000));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  }

  function humanBytes(n) {
    if (!n || n < 1024) return `${n || 0} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  function newClientId() {
    const b = crypto.getRandomValues(new Uint8Array(12));
    return "p2p_" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }

  // --- Theme (Colour Model Menu) & Language ---
  const THEME_META_COLORS = {
    dark: "#0b1117",
    black: "#000000",
    metallic: "#181b20",
    blue: "#071226",
    light: "#f1f5f9",
  };

  function currentTheme() {
    const t = document.documentElement.dataset.theme;
    return THEME_META_COLORS[t] ? t : "black";
  }

  function applyTheme(next) {
    const theme = THEME_META_COLORS[next] ? next : "black";
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("mapp-theme", theme); } catch {}
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = THEME_META_COLORS[theme];
    document.querySelectorAll("[data-theme-pick]").forEach((opt) => {
      const on = opt.dataset.themePick === theme;
      opt.classList.toggle("active", on);
      opt.setAttribute("aria-checked", String(on));
    });
  }

  function openThemeMenu(anchorBtn) {
    const menu = $("theme-menu");
    if (!menu) return;
    if (!menu.hidden && menu._anchor === anchorBtn) {
      menu.hidden = true;
      menu._anchor = null;
      return;
    }
    applyTheme(currentTheme());
    menu._anchor = anchorBtn;
    menu.hidden = false;
    const rect = anchorBtn.getBoundingClientRect();
    const mw = menu.offsetWidth || 200;
    const left = Math.max(10, Math.min(window.innerWidth - mw - 10, rect.right - mw));
    const top = Math.min(window.innerHeight - menu.offsetHeight - 10, rect.bottom + 8);
    menu.style.left = left + "px";
    menu.style.top = Math.max(10, top) + "px";
  }

  document.querySelectorAll("[data-theme-toggle]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      openThemeMenu(b);
    });
  });

  document.querySelectorAll("[data-theme-pick]").forEach((opt) => {
    opt.addEventListener("click", (e) => {
      e.stopPropagation();
      applyTheme(opt.dataset.themePick);
      $("theme-menu").hidden = true;
      $("theme-menu")._anchor = null;
    });
  });

  document.addEventListener("click", (e) => {
    const menu = $("theme-menu");
    if (menu && !menu.hidden && !e.target.closest("#theme-menu") && !e.target.closest("[data-theme-toggle]")) {
      menu.hidden = true;
      menu._anchor = null;
    }
  });
  applyTheme(currentTheme());
  document.querySelectorAll(".lang-btn").forEach((b) => b.addEventListener("click", () => {
    I18N.setLang(b.dataset.lang);
    renderSidebar();
    renderNavRailView();
    renderStatusSidebar();
    if (activeConvId) {
      updateHeaderFavorite();
      updateHeaderTransport();
      renderMessages(false);
    }
  }));

  document.querySelectorAll("[data-close-modal], .modal-close").forEach((btn) => {
    btn.addEventListener("click", () => btn.closest("dialog")?.close());
  });
  document.querySelectorAll("dialog.modal").forEach((dlg) => {
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) dlg.close();
    });
  });

  // --- OnlyUs Changelog Popup (top-left brand icon & footer logo) ---
  function openChangelogModal() {
    const dlg = $("changelog-dialog");
    if (!dlg) return;
    if (!dlg.open) dlg.showModal();
    const list = dlg.querySelector(".changelog-list");
    if (list) list.scrollTop = 0;
  }
  $("btn-changelog")?.addEventListener("click", openChangelogModal);
  document.querySelector(".footer-logo")?.addEventListener("click", openChangelogModal);

  // --- PWA Install ---
  function initPWA() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
      navigator.serviceWorker.addEventListener("message", (e) => {
        if (e.data?.type === "notify-click" && e.data.conversationId) {
          openConversation(e.data.conversationId);
        }
      });
    }

    const isStandalone = () =>
      window.matchMedia?.("(display-mode: standalone)")?.matches ||
      window.navigator.standalone === true ||
      /OnlyUsNative\//i.test(navigator.userAgent || "");

    const syncInstallUI = () => {
      if (!installPrompt && window.__onlyusInstallPrompt) {
        installPrompt = window.__onlyusInstallPrompt;
      }
      const standalone = isStandalone();
      const btn = $("install-now-btn");
      const apkBtn = $("btn-install-apk");
      const hint = $("install-status-hint");
      if (btn) btn.hidden = !installPrompt || standalone;
      if (apkBtn) apkBtn.hidden = !config?.androidApkAvailable || standalone;
      document.querySelectorAll(".install-open").forEach((b) => {
        b.hidden = standalone;
        b.classList.toggle("install-ready", !!installPrompt && !standalone);
      });
      if (!hint) return;
      if (standalone) {
        hint.textContent = "✓ OnlyUs is already running as an installed app.";
        hint.hidden = false;
      } else if (installPrompt) {
        hint.textContent = "✓ One-tap Home Screen install is ready on this device.";
        hint.hidden = false;
      } else if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
        hint.textContent = "⚠️ Android Chrome only enables the 1-tap Install button over trusted HTTPS (use fullchain.pem, not HTTP or self-signed TLS).";
        hint.hidden = false;
      } else if (/Android/i.test(navigator.userAgent || "")) {
        hint.textContent = "ℹ️ Waiting for Android Chrome install prompt. Make sure the site uses a trusted HTTPS cert (fullchain.pem) and isn’t already installed, or tap ⋮ → “Add to Home screen”.";
        hint.hidden = false;
      } else {
        hint.hidden = true;
      }
    };

    const triggerNativeInstall = async () => {
      const promptEv = installPrompt || window.__onlyusInstallPrompt;
      if (!promptEv) return false;
      try {
        promptEv.prompt();
        const choice = await promptEv.userChoice.catch(() => null);
        if (choice?.outcome === "accepted") {
          installPrompt = null;
          window.__onlyusInstallPrompt = null;
          syncInstallUI();
        }
        $("install-dialog")?.close();
        return true;
      } catch {
        return false;
      }
    };

    // Pick up any early beforeinstallprompt captured in <head> before app.js loaded!
    if (window.__onlyusInstallPrompt) {
      installPrompt = window.__onlyusInstallPrompt;
    }
    syncInstallUI();

    window.addEventListener("onlyus-install-ready", () => {
      installPrompt = window.__onlyusInstallPrompt || installPrompt;
      syncInstallUI();
    });
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      installPrompt = e;
      window.__onlyusInstallPrompt = e;
      syncInstallUI();
    });
    window.addEventListener("appinstalled", () => {
      installPrompt = null;
      window.__onlyusInstallPrompt = null;
      syncInstallUI();
      $("install-dialog")?.close();
      showToast("OnlyUs installed on your Home Screen!");
    });
    document.querySelectorAll(".install-open").forEach((b) => {
      b.addEventListener("click", async () => {
        syncInstallUI();
        // True 1-tap Home Screen install whenever Chrome/Edge has provided beforeinstallprompt!
        if (!isStandalone() && (installPrompt || window.__onlyusInstallPrompt)) {
          const triggered = await triggerNativeInstall();
          if (triggered) return;
        }
        const urlInput = $("install-url-input");
        if (urlInput) urlInput.value = window.location.origin + "/";
        const shareBtn = $("btn-install-share");
        if (shareBtn) shareBtn.hidden = !navigator.share;
        const ua = navigator.userAgent || "";
        const isIOS = /iPhone|iPad|iPod/i.test(ua);
        const isAndroid = /Android/i.test(ua);
        $("install-step-ios")?.classList.toggle("is-current-platform", isIOS);
        $("install-step-android")?.classList.toggle("is-current-platform", isAndroid);
        $("install-step-desktop")?.classList.toggle("is-current-platform", !isIOS && !isAndroid);
        $("install-dialog").showModal();
      });
    });
    $("btn-install-copy")?.addEventListener("click", async () => {
      const link = window.location.origin + "/";
      try {
        await navigator.clipboard.writeText(link);
        showToast("App link copied!");
      } catch {
        const inp = $("install-url-input");
        if (inp) { inp.select(); document.execCommand?.("copy"); showToast("App link copied!"); }
      }
    });
    $("btn-install-share")?.addEventListener("click", async () => {
      if (!navigator.share) return;
      try {
        await navigator.share({ title: "OnlyUs", text: "Install OnlyUs Private Messenger", url: window.location.origin + "/" });
      } catch {}
    });
    $("install-now-btn").addEventListener("click", async () => {
      await triggerNativeInstall();
    });
  }

  // --- E2EE Key Lifecycle ---
  async function ensureMyKeys(passwordHint = "") {
    if (!me) return false;
    const saved = await DB.getIdentity(me.id);
    if (saved && saved.privJwk && (!me.publicKeyJwk || saved.pubJwk === me.publicKeyJwk)) {
      myPrivJwk = saved.privJwk;
      myPubJwk = saved.pubJwk;
      myPrivKey = await CRYPTO.importPrivateJWK(saved.privJwk);
      if (!me.publicKeyJwk) {
        const backup = passwordHint ? await CRYPTO.wrapPrivateKey(myPrivJwk, passwordHint) : "";
        const res = await api("/api/me/keys", {
          method: "PUT",
          body: JSON.stringify({ publicKeyJwk: myPubJwk, keyBackup: backup }),
        });
        me = res.user;
      }
      return true;
    }
    // If server has an encrypted keyBackup (second device login!), unwrap with password.
    if (me.keyBackup) {
      if (passwordHint) {
        try {
          const unlocked = await CRYPTO.unwrapPrivateKey(me.keyBackup, passwordHint);
          myPrivKey = unlocked.privateKey;
          myPrivJwk = unlocked.privJwk;
          myPubJwk = unlocked.pubJwk;
          await DB.saveIdentity(me.id, myPubJwk, myPrivJwk);
          return true;
        } catch {}
      }
      // Ask user for password to unlock E2EE identity on this device
      return new Promise((resolve) => {
        const dlg = $("unlock-dialog");
        const form = $("unlock-form");
        const errEl = $("unlock-error");
        showErr(errEl, "");
        $("unlock-pw").value = "";
        const onSubmit = async (e) => {
          e.preventDefault();
          showErr(errEl, "");
          try {
            const unlocked = await CRYPTO.unwrapPrivateKey(me.keyBackup, $("unlock-pw").value);
            myPrivKey = unlocked.privateKey;
            myPrivJwk = unlocked.privJwk;
            myPubJwk = unlocked.pubJwk;
            await DB.saveIdentity(me.id, myPubJwk, myPrivJwk);
            form.removeEventListener("submit", onSubmit);
            dlg.close();
            resolve(true);
          } catch {
            showErr(errEl, "Incorrect password for E2EE key backup");
          }
        };
        form.addEventListener("submit", onSubmit);
        dlg.showModal();
      });
    }
    // Brand new E2EE identity (e.g. controller-created account on first login)
    const id = await CRYPTO.generateIdentity();
    myPrivKey = id.privateKey;
    myPrivJwk = id.privJwk;
    myPubJwk = id.pubJwk;
    await DB.saveIdentity(me.id, myPubJwk, myPrivJwk);
    const backup = passwordHint ? await CRYPTO.wrapPrivateKey(myPrivJwk, passwordHint) : "";
    const res = await api("/api/me/keys", {
      method: "PUT",
      body: JSON.stringify({ publicKeyJwk: myPubJwk, keyBackup: backup }),
    });
    me = res.user;
    return true;
  }

  function activeConv() {
    return conversations.find((c) => c.id === activeConvId) || null;
  }

  function isGroupConv(conv) {
    return conv?.kind === "group";
  }

  function convTitle(conv) {
    if (!conv) return "OnlyUs";
    return isGroupConv(conv) ? (conv.title || "Group") : (conv.peer?.nickname || "OnlyUs");
  }

  function convRecipients(conv) {
    if (!conv || !me) return [];
    if (isGroupConv(conv)) {
      return (conv.members || []).filter((m) => m.id !== me.id);
    }
    return conv.peer ? [conv.peer] : [];
  }

  function lookupPerson(conv, userId) {
    if (!userId) return { id: "", nickname: "Unknown" };
    if (me && userId === me.id) return me;
    if (conv?.members) {
      const m = conv.members.find((x) => x.id === userId);
      if (m) return m;
    }
    if (conv?.peer && conv.peer.id === userId) return conv.peer;
    return findContact(userId) || { id: userId, nickname: "Member" };
  }

  function senderColor(userId) {
    const colors = ["#34d399", "#38bdf8", "#a78bfa", "#fbbf24", "#f472b6", "#2dd4bf"];
    let h = 0;
    const s = String(userId || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return colors[h % colors.length];
  }

  function renderConvAvatar(el, conv, showOnline = false) {
    if (!el || !conv) return;
    if (!isGroupConv(conv)) {
      renderAvatar(el, conv.peer || { id: conv.id, nickname: conv.title || "Chat" }, showOnline);
      return;
    }
    el.innerHTML = "";
    el.style.background = avatarBg("grp:" + conv.id);
    el.textContent = initials(conv.title || "GR");
    const anyOnline = convRecipients(conv).some((m) => m.online || m.isDemo);
    if (showOnline && anyOnline) {
      const dot = document.createElement("span");
      dot.className = "online-dot";
      el.appendChild(dot);
    }
  }

  async function getConversationKey(conv) {
    if (!myPrivKey || !conv) return null;
    if (isGroupConv(conv)) {
      const cached = CRYPTO.getCachedGroupKey(conv.id);
      if (cached) return cached.aesKey;
      if (!conv.myGroupKey) return null;
      const entry = await CRYPTO.unwrapGroupKey(myPrivKey, conv.myGroupKey, conv.id);
      return entry?.aesKey || null;
    }
    if (!conv.peer?.publicKeyJwk) return null;
    return CRYPTO.deriveConversationKey(myPrivKey, conv.peer.publicKeyJwk, conv.id);
  }

  async function decryptEnvelope(msg, convOrPubJwk) {
    if (!msg) return null;
    if (msg.deleted) return { kind: msg.kind || "text", text: "" };
    if (msg.mediaGone) return { kind: msg.kind || "file", text: "", gone: true };
    if (!msg.e2ee) return { kind: msg.kind || "text", text: msg.ciphertext || "" };
    const cached = decryptedCache.get(`${msg.id}|${msg.iv}|${msg.ciphertext?.slice(0, 16)}`);
    if (cached) {
      if (msg.pollCloseCommentCt && msg.pollCloseCommentIv && !msg._pollCloseComment) {
        try {
          const conv = typeof convOrPubJwk === "string" ? null : (convOrPubJwk || conversations.find((c) => c.id === msg.conversationId));
          const k = typeof convOrPubJwk === "string"
            ? (myPrivKey && convOrPubJwk ? await CRYPTO.deriveConversationKey(myPrivKey, convOrPubJwk, msg.conversationId) : null)
            : await getConversationKey(conv);
          if (k) {
            const cObj = await CRYPTO.decryptJSON(k, msg.conversationId, msg.pollCloseCommentIv, msg.pollCloseCommentCt);
            msg._pollCloseComment = typeof cObj === "string" ? cObj : String(cObj?.comment || "");
          }
        } catch {}
      }
      return cached;
    }
    try {
      let key = null;
      if (typeof convOrPubJwk === "string") {
        if (myPrivKey && convOrPubJwk) key = await CRYPTO.deriveConversationKey(myPrivKey, convOrPubJwk, msg.conversationId);
      } else {
        const conv = convOrPubJwk || conversations.find((c) => c.id === msg.conversationId);
        key = await getConversationKey(conv);
      }
      if (!key) {
        return { kind: msg.kind || "text", text: "🔒 [Encrypted message — waiting for key]" };
      }
      const payload = await CRYPTO.decryptJSON(key, msg.conversationId, msg.iv, msg.ciphertext);
      decryptedCache.set(`${msg.id}|${msg.iv}|${msg.ciphertext?.slice(0, 16)}`, payload);
      if (msg.pollCloseCommentCt && msg.pollCloseCommentIv && !msg._pollCloseComment) {
        try {
          const cObj = await CRYPTO.decryptJSON(key, msg.conversationId, msg.pollCloseCommentIv, msg.pollCloseCommentCt);
          msg._pollCloseComment = typeof cObj === "string" ? cObj : String(cObj?.comment || "");
        } catch {}
      }
      return payload;
    } catch {
      return { kind: msg.kind || "text", text: "🔒 [Unable to decrypt with current key]" };
    }
  }

  function computeMediaExpiresIso(ttl, fromDate = new Date()) {
    const d = new Date(fromDate.getTime());
    switch (String(ttl || "").toLowerCase()) {
      case "1d": d.setTime(d.getTime() + 24 * 3600 * 1000); return d.toISOString();
      case "1w": d.setTime(d.getTime() + 7 * 24 * 3600 * 1000); return d.toISOString();
      case "1m": d.setMonth(d.getMonth() + 1); return d.toISOString();
      case "3m": d.setMonth(d.getMonth() + 3); return d.toISOString();
      case "6m": d.setMonth(d.getMonth() + 6); return d.toISOString();
      case "12m": d.setFullYear(d.getFullYear() + 1); return d.toISOString();
      default: return "";
    }
  }

  function effectiveMediaPolicy(msg) {
    const pol = msg?.payload?.mediaPolicy || {};
    const maxViews = Number(msg?.mediaMaxViews || pol.maxViews || 0);
    const viewsUsed = Number(msg?.mediaViewsUsed || 0);
    const ttl = msg?.mediaTtl || pol.ttl || "";
    const expiresAt = msg?.mediaExpiresAt || pol.expiresAt || "";
    return { maxViews, viewsUsed, ttl, expiresAt };
  }

  function isMessageMediaExpired(msg) {
    if (!msg || msg.mediaGone) return false;
    const { expiresAt } = effectiveMediaPolicy(msg);
    if (!expiresAt) return false;
    const t = new Date(expiresAt).getTime();
    return Number.isFinite(t) && t > 0 && t <= Date.now();
  }

  async function destroyMessageAttachmentLocally(msg) {
    if (!msg || msg.mediaGone) return false;
    const oldMediaId = msg.mediaId;
    if (oldMediaId) {
      const cachedUrl = mediaUrlCache.get(oldMediaId);
      if (cachedUrl) {
        try { URL.revokeObjectURL(cachedUrl); } catch {}
        mediaUrlCache.delete(oldMediaId);
      }
      pendingP2PMedia.delete(oldMediaId);
      await DB.deleteMedia(oldMediaId).catch(() => {});
    }
    msg.mediaGone = true;
    msg.mediaId = "";
    msg.mediaIv = "";
    msg.mediaMime = "";
    msg.mediaSize = 0;
    msg.iv = "";
    msg.ciphertext = "";
    msg.payload = { kind: msg.kind || "file", text: "", gone: true };
    if (msg.transport === "p2p") {
      await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
    }
    return true;
  }

  async function purgeExpiredLocalAttachments() {
    let anyChanged = false;
    for (const [convId, list] of messagesByConv.entries()) {
      let convChanged = false;
      for (const m of list) {
        if (!m.deleted && !m.mediaGone && isMessageMediaExpired(m)) {
          await destroyMessageAttachmentLocally(m);
          convChanged = true;
          anyChanged = true;
        }
      }
      if (convChanged && activeConvId === convId) {
        renderMessages(false);
      }
    }
    if (anyChanged) renderSidebar();
  }

  async function resolveMediaUrl(msg, convOrPubJwk, opts = {}) {
    if (!msg.mediaId || msg.mediaGone || isMessageMediaExpired(msg)) return "";
    const skipPersist = !!opts.ephemeral;
    if (!skipPersist && mediaUrlCache.has(msg.mediaId)) return mediaUrlCache.get(msg.mediaId);

    // 1. Check local IndexedDB decrypted media cache
    const cached = await DB.getMedia(msg.mediaId).catch(() => null);
    if (cached?.blob) {
      const url = URL.createObjectURL(cached.blob);
      if (!skipPersist) mediaUrlCache.set(msg.mediaId, url);
      return url;
    }

    // 2. Check if encrypted media arrived via P2P DataChannel
    let encBytes = pendingP2PMedia.get(msg.mediaId);
    if (!encBytes) {
      // 3. Otherwise fetch encrypted media blob from relay endpoint
      const res = await fetch(`/api/conversations/${encodeURIComponent(msg.conversationId)}/media/${encodeURIComponent(msg.mediaId)}`, {
        credentials: "same-origin",
      });
      if (!res.ok) return "";
      encBytes = new Uint8Array(await res.arrayBuffer());
    } else {
      pendingP2PMedia.delete(msg.mediaId);
    }

    if (!myPrivKey || !msg.mediaIv) return "";
    try {
      let key = null;
      if (typeof convOrPubJwk === "string") {
        key = await CRYPTO.deriveConversationKey(myPrivKey, convOrPubJwk, msg.conversationId);
      } else {
        const conv = convOrPubJwk || conversations.find((c) => c.id === msg.conversationId);
        key = await getConversationKey(conv);
      }
      if (!key) return "";
      const plainBuf = await CRYPTO.decryptMedia(key, msg.conversationId, msg.mediaIv, encBytes);
      const mime = msg.payload?.mime || msg.mediaMime || "application/octet-stream";
      const blob = new Blob([plainBuf], { type: mime });
      if (!skipPersist) {
        await DB.saveMedia(msg.mediaId, blob, mime).catch(() => {});
      }
      const url = URL.createObjectURL(blob);
      if (!skipPersist) mediaUrlCache.set(msg.mediaId, url);
      return url;
    } catch {
      return "";
    }
  }

  // --- Auth Views ---
  function showAuth(mode) {
    $("auth-view").hidden = false;
    $("app-view").hidden = true;
    $("login-form").hidden = mode !== "login";
    $("register-form").hidden = mode !== "register";
    $("pw-form").hidden = mode !== "password";
    $("btn-to-register").hidden = !config.allowRegistration;
  }

  $("btn-to-register").addEventListener("click", () => {
    showErr($("reg-error"), "");
    showAuth("register");
  });
  $("btn-to-login").addEventListener("click", () => {
    showErr($("login-error"), "");
    showAuth("login");
  });

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("login-error"), "");
    const resendBtn = $("btn-login-resend");
    if (resendBtn) resendBtn.hidden = true;
    const identifier = $("login-ident").value.trim();
    const password = $("login-pw").value;
    try {
      await api("/api/login", { method: "POST", body: JSON.stringify({ identifier, password }) });
      lastEnteredPassword = password;
      await boot();
    } catch (err) {
      showErr($("login-error"), err.message);
      if (err.code === "email_unverified" && resendBtn) {
        pendingVerifyEmail = err.data?.email || identifier;
        resendBtn.hidden = false;
      }
    }
  });

  $("btn-login-resend")?.addEventListener("click", async () => {
    const email = pendingVerifyEmail || $("login-ident").value.trim();
    if (!email) return;
    const btn = $("btn-login-resend");
    btn.disabled = true;
    try {
      const res = await api("/api/auth/resend-verification", { method: "POST", body: JSON.stringify({ email }) });
      showErr($("login-error"), res.message || "Verification email sent. Please check your inbox.");
    } catch (err) {
      showErr($("login-error"), err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("register-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("reg-error"), "");
    const vBox = $("verify-pending-box");
    if (vBox) vBox.hidden = true;
    const nickname = $("reg-nick").value.trim();
    const handle = $("reg-handle").value.trim();
    const email = $("reg-email").value.trim();
    const password = $("reg-pw").value;
    try {
      // Generate ECDH P-256 identity keypair BEFORE registering so E2EE is live from message #1!
      const id = await CRYPTO.generateIdentity();
      const keyBackup = await CRYPTO.wrapPrivateKey(id.privJwk, password);
      const res = await api("/api/register", {
        method: "POST",
        body: JSON.stringify({
          nickname,
          handle,
          email,
          password,
          publicKeyJwk: id.pubJwk,
          keyBackup,
        }),
      });
      await DB.saveIdentity(res.user.id, id.pubJwk, id.privJwk);
      lastEnteredPassword = password;
      if (res.verificationRequired) {
        pendingVerifyEmail = res.user.email || email;
        if ($("verify-pending-text")) {
          $("verify-pending-text").textContent = res.message || "Please check your inbox and click the confirmation link before signing in.";
        }
        if (vBox) vBox.hidden = false;
        return;
      }
      await boot();
    } catch (err) {
      showErr($("reg-error"), err.message);
    }
  });

  $("btn-reg-resend")?.addEventListener("click", async () => {
    const email = pendingVerifyEmail || $("reg-email").value.trim();
    if (!email) return;
    const btn = $("btn-reg-resend");
    btn.disabled = true;
    try {
      const res = await api("/api/auth/resend-verification", { method: "POST", body: JSON.stringify({ email }) });
      if ($("verify-pending-text")) {
        $("verify-pending-text").textContent = res.message || "Confirmation email re-sent. Please check your inbox.";
      }
    } catch (err) {
      showErr($("reg-error"), err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("pw-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("pw-error"), "");
    const next = $("pw-new").value;
    const confirm = $("pw-confirm").value;
    if (next !== confirm) {
      showErr($("pw-error"), I18N.t("errPwMismatch"));
      return;
    }
    try {
      let keyBackup = "";
      if (myPrivJwk) {
        keyBackup = await CRYPTO.wrapPrivateKey(myPrivJwk, next);
      } else {
        const id = await CRYPTO.generateIdentity();
        myPrivKey = id.privateKey;
        myPrivJwk = id.privJwk;
        myPubJwk = id.pubJwk;
        await DB.saveIdentity(me.id, myPubJwk, myPrivJwk);
        keyBackup = await CRYPTO.wrapPrivateKey(myPrivJwk, next);
        await api("/api/me/keys", { method: "PUT", body: JSON.stringify({ publicKeyJwk: myPubJwk, keyBackup }) });
      }
      await api("/api/me/password", { method: "PATCH", body: JSON.stringify({ password: next, keyBackup }) });
      lastEnteredPassword = next;
      await boot();
    } catch (err) {
      showErr($("pw-error"), err.message);
    }
  });

  $("btn-logout").addEventListener("click", async () => {
    sendTypingSignal(false);
    for (const perConv of typingPeers.values()) {
      for (const e of perConv.values()) {
        if (e.timer) clearTimeout(e.timer);
      }
    }
    typingPeers.clear();
    favoriteConvIds.clear();
    closeStatusViewer();
    statusState = { myStatuses: [], groups: [], maxPerUser: 10, ttlHours: 24 };
    P2P.closeAll();
    if (ws) { try { ws.close(); } catch {} ws = null; }
    CRYPTO.clearCache();
    await api("/api/logout", { method: "POST" }).catch(() => {});
    me = null;
    activeConvId = "";
    activePeer = null;
    messagesByConv.clear();
    contactRequests = { incoming: [], outgoing: [] };
    updateContactRequestBadges();
    showAuth("login");
  });

  // --- Boot ---
  async function boot() {
    I18N.apply();
    try {
      config = await api("/api/config");
    } catch {}
    try {
      const data = await api("/api/me");
      me = data.user;
      config.serverTranscribe = !!data.serverTranscribe;
      if (me.mustChangePassword) {
        showAuth("password");
        return;
      }
      await ensureMyKeys(lastEnteredPassword);
      // Reload fresh state after key upload (so Nova's E2EE welcome message is included!)
      const fresh = await api("/api/me");
      me = fresh.user;
      config.publicEndpoint = !!fresh.publicEndpoint;
      conversations = fresh.conversations || [];
      contacts = fresh.contacts || [];
      contactRequests = fresh.contactRequests || { incoming: [], outgoing: [] };
      await decryptConversationPreviews();
      enterApp();
      updateContactRequestBadges();
      maybePromptBiometricLockOnBoot();
    } catch {
      showAuth("login");
    }
  }

  async function decryptConversationPreviews() {
    for (const c of conversations) {
      if (c.lastMessage) {
        c.lastMessage.payload = await decryptEnvelope(c.lastMessage, c);
      }
      // Also check if a newer local direct-P2P message exists in IndexedDB!
      const p2pMsgs = await DB.listP2PMessages(c.id).catch(() => []);
      if (p2pMsgs.length) {
        p2pMsgs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        const newestP2P = p2pMsgs[p2pMsgs.length - 1];
        if (!c.lastMessage || new Date(newestP2P.createdAt) > new Date(c.lastMessage.createdAt)) {
          newestP2P.payload = await decryptEnvelope(newestP2P, c);
          c.lastMessage = newestP2P;
          c.updatedAt = newestP2P.createdAt;
        }
      }
    }
    conversations.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  }

  function ensureP2PForConv(conv, force = false) {
    if (!conv) return;
    for (const r of convRecipients(conv)) {
      if (!r.isDemo && r.online) {
        P2P.ensureConnection(r.id, conv.id, force);
      }
    }
  }

  // Flush any locally queued P2P-Only messages/media the moment a peer's direct WebRTC channel opens!
  async function flushP2POutbox(peerId) {
    const items = await DB.listOutboxForPeer(peerId).catch(() => []);
    if (!items.length) return;
    let deliveredCount = 0;
    for (const item of items) {
      if (!P2P.isDirect(peerId)) break;
      if (item.encryptedMediaBytes && item.msg?.mediaId) {
        const bytes = item.encryptedMediaBytes instanceof Uint8Array
          ? item.encryptedMediaBytes
          : new Uint8Array(item.encryptedMediaBytes);
        const okMedia = await P2P.sendMediaBlob(peerId, item.msg.mediaId, bytes);
        if (!okMedia) break;
      }
      const ok = P2P.sendPacket(peerId, { type: "msg", data: stripTransient(item.msg) });
      if (!ok) break;
      await DB.removeOutboxItem(item.key).catch(() => {});
      applyReceiptUpdate(item.conversationId, item.messageId, {
        userId: peerId,
        deliveredAt: new Date().toISOString(),
        deliveredVia: "p2p",
      });
      deliveredCount++;
    }
    if (deliveredCount > 0) {
      const peer = findContact(peerId);
      showToast(`⚡ Delivered ${deliveredCount} queued P2P message${deliveredCount > 1 ? "s" : ""} to ${peer?.nickname || "peer"}`);
    }
  }

  function applyReceiptUpdate(convId, msgId, rec) {
    if (!convId || !msgId || !rec?.userId) return;
    const conv = conversations.find((c) => c.id === convId);
    const list = messagesByConv.get(convId);
    const msg = list?.find((m) => m.id === msgId);
    const applyTo = (target) => {
      if (!target) return;
      if (!Array.isArray(target.receipts)) target.receipts = [];
      let entry = target.receipts.find((r) => r.userId === rec.userId);
      if (!entry) {
        const who = lookupPerson(conv, rec.userId);
        entry = {
          userId: rec.userId,
          nickname: rec.nickname || who.nickname || "Member",
          hasPhoto: rec.hasPhoto ?? !!who.hasPhoto,
          photoUpdatedAt: rec.photoUpdatedAt || who.photoUpdatedAt || "",
          serverAt: "",
          deliveredAt: "",
          deliveredVia: "",
          seenAt: "",
        };
        target.receipts.push(entry);
      }
      if (rec.serverAt && !entry.serverAt) entry.serverAt = rec.serverAt;
      if (rec.deliveredAt && !entry.deliveredAt) entry.deliveredAt = rec.deliveredAt;
      if (rec.deliveredVia && (!entry.deliveredVia || rec.deliveredVia === "p2p")) entry.deliveredVia = rec.deliveredVia;
      if (rec.seenAt && !entry.seenAt) entry.seenAt = rec.seenAt;
      if (entry.seenAt && !entry.deliveredAt) entry.deliveredAt = entry.seenAt;
      if (target.transport === "p2p") {
        DB.saveP2PMessage(stripTransient(target)).catch(() => {});
      }
    };
    applyTo(msg);
    if (conv?.lastMessage?.id === msgId && conv.lastMessage !== msg) applyTo(conv.lastMessage);
    if (activeConvId === convId) renderMessages(false);
    scanAndTickTimebombs();
  }

  function enterApp() {
    $("auth-view").hidden = true;
    $("app-view").hidden = false;
    loadFavoriteConvs();
    loadVirtualFolders();
    setNavTab("chat");
    paintMe();
    renderSidebar();
    refreshStatuses();
    refreshCalls();
    refreshStreams();
    initP2P();
    connectWS();
    refreshLocations();
    clearInterval(localSweepTimer);
    localSweepTimer = setInterval(purgeExpiredLocalAttachments, 30000);

    // Auto-open the first conversation on desktop (usually Nova · Demo on first run!)
    if (!activeConvId && conversations.length > 0 && window.innerWidth > 820) {
      openConversation(conversations[0].id);
    }
  }

  function paintMe() {
    if (!me) return;
    renderAvatar($("me-avatar"), me, false);
    $("me-name").textContent = me.nickname;
    $("me-handle").textContent = "@" + me.handle;
  }

  // --- WebRTC P2P Integration ---
  function initP2P() {
    P2P.init(me.id, wsSend, {
      onStateChange: (peerId, state) => {
        if (state === "direct") {
          flushP2POutbox(peerId);
          if (typingActive && typingConvId) {
            emitP2PTypingProgress(true);
          }
          onP2PPeerDirectForLocation(peerId);
        } else if (state === "idle") {
          // Clear any direct P2P typing indicator for a disconnected peer
          for (const [cid, perConv] of Array.from(typingPeers.entries())) {
            const entry = perConv.get(peerId);
            if (entry?.direct) {
              setPeerTyping(cid, peerId, false);
            }
          }
          if (p2pLocations.delete(peerId)) {
            renderLocationUI(false);
          }
        }
        const cur = activeConv();
        if (cur && convRecipients(cur).some((r) => r.id === peerId)) {
          updateHeaderTransport();
          updateP2POnlyBanner();
        }
      },
      onMessage: async (peerId, msg) => {
        msg.transport = "p2p";
        await ensureConvInList(msg.conversationId);
        const conv = conversations.find((c) => c.id === msg.conversationId);
        if (conv) {
          msg.payload = await decryptEnvelope(msg, conv);
        }
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        // Immediately confirm direct P2P delivery to sender (and share seenAt with group peers if viewing!)
        const nowIso = new Date().toISOString();
        const isViewing = activeConvId === msg.conversationId && document.visibilityState === "visible";
        const receiptPkt = {
          type: "receipt",
          data: {
            conversationId: msg.conversationId,
            messageId: msg.id,
            deliveredAt: nowIso,
            deliveredVia: "p2p",
            seenAt: isViewing ? nowIso : "",
          },
        };
        P2P.sendPacket(peerId, receiptPkt);
        if (isViewing) {
          const grpConv = conversations.find((c) => c.id === msg.conversationId);
          if (grpConv && isGroupConv(grpConv)) {
            for (const r of convRecipients(grpConv)) {
              if (r.id !== peerId && !r.isDemo && P2P.isDirect(r.id)) {
                P2P.sendPacket(r.id, receiptPkt);
              }
            }
          }
        }
        await ingestIncomingMessage(msg, true);
      },
      onMessageUpdate: async (peerId, upd) => {
        await applyP2PMessageUpdate(peerId, upd);
      },
      onTyping: (peerId, data) => {
        if (data?.conversationId) {
          setPeerTyping(data.conversationId, peerId, !!data.active, {
            direct: true,
            charCount: data.charCount,
          });
        }
      },
      onRead: (peerId, data) => {
        if (data?.conversationId) {
          const ts = data.readAt || new Date().toISOString();
          peerReadAt.set(data.conversationId, ts);
          // Mark all messages from other senders in this conversation as seen by peerId!
          const list = messagesByConv.get(data.conversationId) || [];
          for (const m of list) {
            if (m.senderId !== peerId && new Date(m.createdAt) <= new Date(ts)) {
              applyReceiptUpdate(data.conversationId, m.id, { userId: peerId, seenAt: ts, deliveredVia: "p2p" });
            }
          }
          if (activeConvId === data.conversationId) renderMessages(false);
          scanAndTickTimebombs();
        }
      },
      onReceipt: (peerId, data) => {
        if (!data?.conversationId || !data?.messageId) return;
        // Peer confirmed direct P2P delivery — cancel zombie-channel fallback watchdog!
        clearP2PAckWatchdog(data.messageId, peerId);
        applyReceiptUpdate(data.conversationId, data.messageId, {
          userId: peerId,
          deliveredAt: data.deliveredAt || "",
          deliveredVia: data.deliveredVia || "p2p",
          seenAt: data.seenAt || "",
        });
      },
      onLocation: (peerId, data) => {
        handleIncomingP2PLocation(peerId, data);
      },
      onLocationClear: (peerId) => {
        if (p2pLocations.delete(peerId)) {
          renderLocationUI(false);
        }
      },
      onLocationReq: (peerId) => {
        sendMyLocationP2PToPeer(peerId);
      },
      onMediaBlob: async (peerId, mediaId, encBytes) => {
        pendingP2PMedia.set(mediaId, encBytes);
        // Re-render if active chat already has a message waiting for this mediaId
        if (activeConvId) {
          const list = messagesByConv.get(activeConvId) || [];
          if (list.some((m) => m.mediaId === mediaId)) {
            renderMessages(false);
          }
        }
      },
    });
  }

  function stripTransient(msg) {
    const copy = Object.assign({}, msg);
    delete copy.payload;
    return copy;
  }

  // Watchdog: if a direct P2P send receives no peer receipt within 3.5s (stale/zombie DataChannel after
  // peer reload or mobile sleep), close the dead channel, reconnect, and either re-queue (P2P-Only)
  // or automatically fall back to Encrypted Server Relay so the message NEVER vanishes!
  function armP2PAckWatchdog(conv, peerId, msg, encMediaBytes, mediaBlob) {
    const key = `${msg.id}:${peerId}`;
    clearP2PAckWatchdog(msg.id, peerId);
    const timer = setTimeout(async () => {
      pendingP2PAcks.delete(key);
      // Re-check if peer already acknowledged via receipt
      const curList = messagesByConv.get(conv.id) || [];
      const liveMsg = curList.find((m) => m.id === msg.id) || msg;
      const rec = (liveMsg.receipts || []).find((r) => r.userId === peerId);
      if (rec?.deliveredAt || rec?.seenAt) return;

      // Close stale zombie channel & trigger fresh WebRTC handshake
      P2P.closePeer(peerId);
      if (lookupPerson(conv, peerId)?.online) {
        P2P.ensureConnection(peerId, conv.id, true);
      }

      if (conv.p2pOnly) {
        await DB.enqueueP2POutbox(peerId, conv.id, stripTransient(liveMsg), encMediaBytes).catch(() => {});
        if (activeConvId === conv.id) renderMessages(false);
        return;
      }

      // Standard mode: deliver over Encrypted Server Relay so the other device is guaranteed to get it!
      if (liveMsg._relayedFallback) return;
      liveMsg._relayedFallback = true;
      try {
        let relayMediaId = liveMsg.mediaId || "";
        if (encMediaBytes) {
          const up = await api(`/api/conversations/${encodeURIComponent(conv.id)}/media`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: encMediaBytes,
          });
          relayMediaId = up.mediaId;
          if (mediaBlob) await DB.saveMedia(relayMediaId, mediaBlob, liveMsg.mediaMime || "").catch(() => {});
        }
        const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages`, {
          method: "POST",
          body: JSON.stringify({
            id: liveMsg.id,
            e2ee: true,
            iv: liveMsg.iv,
            ciphertext: liveMsg.ciphertext,
            kind: liveMsg.kind || "text",
            mediaId: relayMediaId,
            mediaIv: liveMsg.mediaIv || "",
            mediaMime: liveMsg.mediaMime || "",
            mediaSize: liveMsg.mediaSize || 0,
            replyTo: liveMsg.replyTo || "",
          }),
        });
        const saved = res.message;
        saved.payload = liveMsg.payload;
        await ingestIncomingMessage(saved, false);
      } catch {}
    }, 3500);
    pendingP2PAcks.set(key, timer);
  }

  function clearP2PAckWatchdog(msgId, peerId) {
    const key = `${msgId}:${peerId}`;
    const t = pendingP2PAcks.get(key);
    if (t) {
      clearTimeout(t);
      pendingP2PAcks.delete(key);
    }
  }

  async function syncActiveConversation() {
    if (!activeConvId) return;
    const conv = activeConv();
    if (!conv) return;
    try {
      const [srvRes, localP2P] = await Promise.all([
        api(`/api/conversations/${encodeURIComponent(conv.id)}/messages`),
        DB.listP2PMessages(conv.id).catch(() => []),
      ]);
      const prevList = messagesByConv.get(conv.id) || [];
      const prevLastId = prevList.length ? prevList[prevList.length - 1].id : "";
      const byId = new Map();
      for (const m of prevList) byId.set(m.id, m);
      for (const m of (srvRes.messages || [])) {
        const prev = byId.get(m.id);
        m.payload = prev?.payload || await decryptEnvelope(m, conv);
        byId.set(m.id, m);
      }
      for (const m of (localP2P || [])) {
        if (!byId.has(m.id)) {
          m.payload = await decryptEnvelope(m, conv);
          byId.set(m.id, m);
        }
      }
      const merged = [...byId.values()].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      messagesByConv.set(conv.id, merged);
      const newLastId = merged.length ? merged[merged.length - 1].id : "";
      if (merged.length) conv.lastMessage = merged[merged.length - 1];
      renderMessages(!!(newLastId && newLastId !== prevLastId));
      renderSidebar();
    } catch {}
  }

  // --- WebSocket ---
  function connectWS() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws/client`);
    ws.onopen = () => {
      $("ws-dot").classList.add("ok");
      $("ws-label").textContent = "OnlyUs · " + I18N.t("e2eeReady");
      // Re-establish P2P across active chat AND all online chats so peer reload/wake always refreshes links!
      ensureP2PForConv(activeConv());
      for (const c of conversations) {
        ensureP2PForConv(c);
      }
      if (activeConvId) syncActiveConversation();
    };
    ws.onclose = () => {
      $("ws-dot").classList.remove("ok");
      clearTimeout(wsReconnectTimer);
      if (me) wsReconnectTimer = setTimeout(connectWS, 2500);
    };
    ws.onmessage = (e) => {
      let env;
      try { env = JSON.parse(e.data); } catch { return; }
      handleWSEvent(env);
    };
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && me) {
      connectWS();
      ensureP2PForConv(activeConv());
      syncActiveConversation();
      markCurrentRead();
    }
  });

  function wsSend(env) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(env));
    }
  }

  async function handleWSEvent(env) {
    const { type, data } = env;
    if (type.startsWith("p2p")) {
      P2P.handleSignal(type, data);
      return;
    }
    if (type.startsWith("call")) {
      handleCallSignal(type, data);
      return;
    }
    if (type === "groupCallState" && data?.conversationId) {
      if (data.activeCount > 0) {
        activeGroupCalls.set(data.conversationId, data);
      } else {
        activeGroupCalls.delete(data.conversationId);
        // Refresh logs shortly after a group call finishes
        setTimeout(() => { refreshCalls(); }, 400);
      }
      updateCallRailDots();
      updateGroupCallBanner();
      if (navTab === "call" || navTab === "video") renderCallsSidebar();
      return;
    }
    if (type === "streamUpdated" && data?.id) {
      upsertStreamItem(data);
      return;
    }
    if (type === "streamRemoved" && data?.streamId) {
      streamsList = streamsList.filter((s) => s.id !== data.streamId);
      updateStreamRailDot();
      if (navTab === "streams") renderStreamsSidebar();
      return;
    }
    if (type === "socialUpdated") {
      if (navTab === "social") refreshSocial(true);
      return;
    }
    switch (type) {
      case "presence": {
        const { userId, online, lastSeenAt } = data || {};
        for (const c of contacts) {
          if (c.id === userId) { c.online = !!online; c.lastSeenAt = lastSeenAt; }
        }
        for (const conv of conversations) {
          if (conv.peer?.id === userId) { conv.peer.online = !!online; conv.peer.lastSeenAt = lastSeenAt; }
          if (conv.members) {
            for (const m of conv.members) {
              if (m.id === userId) { m.online = !!online; m.lastSeenAt = lastSeenAt; }
            }
          }
          // If this peer just came online and we share a P2P-Only chat, link P2P to flush queued outbox!
          if (online && conv.p2pOnly && convRecipients(conv).some((r) => r.id === userId && !r.isDemo)) {
            P2P.ensureConnection(userId, conv.id);
          }
        }
        const cur = activeConv();
        if (cur && convRecipients(cur).some((r) => r.id === userId)) {
          if (activePeer && activePeer.id === userId) {
            activePeer.online = !!online;
            activePeer.lastSeenAt = lastSeenAt;
          }
          const target = lookupPerson(cur, userId);
          if (online && !target.isDemo) {
            P2P.ensureConnection(userId, cur.id);
          } else if (!online) {
            P2P.closePeer(userId);
          }
          updateHeaderStatus();
          updateHeaderTransport();
          updateP2POnlyBanner();
        }
        renderSidebar();
        if (!online) {
          p2pLocations.delete(userId);
        }
        refreshLocations();
        break;
      }
      case "locationUpdate": {
        refreshLocations();
        break;
      }
      case "usersChanged": {
        await refreshLists();
        break;
      }
      case "contactRequestsChanged": {
        await refreshContactRequests();
        break;
      }
      case "conversationUpdated": {
        const upd = data;
        if (!upd?.id) break;
        const idx = conversations.findIndex((c) => c.id === upd.id);
        if (upd.lastMessage) upd.lastMessage.payload = await decryptEnvelope(upd.lastMessage, upd);
        if (idx >= 0) {
          // Preserve locally merged lastMessage if newer
          const prev = conversations[idx];
          if (prev.lastMessage && (!upd.lastMessage || new Date(prev.lastMessage.createdAt) > new Date(upd.lastMessage.createdAt))) {
            upd.lastMessage = prev.lastMessage;
          }
          conversations[idx] = upd;
        } else {
          conversations.unshift(upd);
        }
        conversations.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
        if (activeConvId === upd.id) {
          paintActiveHeader(upd);
          if ($("group-info-dialog").open) renderGroupInfoModal(upd);
          if ($("security-dialog").open) {
            $("sec-p2p-only").checked = !!upd.p2pOnly;
            refreshSecurityStats();
          }
        }
        renderSidebar();
        break;
      }
      case "conversationRemoved": {
        const convId = data?.conversationId;
        if (!convId) break;
        conversations = conversations.filter((c) => c.id !== convId);
        messagesByConv.delete(convId);
        if (activeConvId === convId) {
          activeConvId = "";
          activePeer = null;
          $("active-chat").hidden = true;
          $("empty-state").hidden = false;
          $("app-view").classList.remove("in-chat");
          if ($("group-info-dialog").open) $("group-info-dialog").close();
        }
        renderSidebar();
        break;
      }
      case "messageNew": {
        const msg = data;
        if (!msg) break;
        msg.transport = msg.transport || "relay";
        await ensureConvInList(msg.conversationId);
        const conv = conversations.find((c) => c.id === msg.conversationId);
        if (conv) {
          msg.payload = await decryptEnvelope(msg, conv);
        }
        // Confirm device delivery to the server so sender's per-member timeline advances to "User Device"!
        if (msg.senderId !== me.id) {
          const status = (activeConvId === msg.conversationId && document.visibilityState === "visible") ? "seen" : "delivered";
          api(`/api/conversations/${encodeURIComponent(msg.conversationId)}/messages/${encodeURIComponent(msg.id)}/receipt`, {
            method: "POST",
            body: JSON.stringify({ status, via: "relay" }),
          }).catch(() => {});
        }
        await ingestIncomingMessage(msg, false);
        break;
      }
      case "messageUpdated": {
        const msg = data;
        if (!msg) break;
        const conv = conversations.find((c) => c.id === msg.conversationId);
        if (conv) {
          msg.payload = await decryptEnvelope(msg, conv);
        }
        const list = messagesByConv.get(msg.conversationId);
        if (list) {
          const idx = list.findIndex((m) => m.id === msg.id);
          if (idx >= 0) {
            msg.transport = list[idx].transport || msg.transport;
            if (!msg.receipts?.length && list[idx].receipts?.length) msg.receipts = list[idx].receipts;
            list[idx] = msg;
          }
        }
        if (conv?.lastMessage?.id === msg.id) conv.lastMessage = msg;
        if (activeConvId === msg.conversationId) renderMessages(false);
        renderSidebar();
        break;
      }
      case "messageReceipt": {
        if (data?.conversationId && data?.messageId && data?.receipt) {
          applyReceiptUpdate(data.conversationId, data.messageId, data.receipt);
        }
        break;
      }
      case "typing": {
        if (data?.conversationId && data.userId && data.userId !== me?.id) {
          setPeerTyping(data.conversationId, data.userId, !!data.active, {
            direct: false,
            charCount: null,
          });
        }
        break;
      }
      case "readReceipt": {
        if (data?.conversationId && data.userId !== me?.id) {
          peerReadAt.set(data.conversationId, data.readAt);
          if (activeConvId === data.conversationId) renderMessages(false);
          scanAndTickTimebombs();
        }
        break;
      }
      case "statusUpdated":
      case "statusViewed": {
        refreshStatuses();
        break;
      }
    }
  }

  async function refreshLists() {
    try {
      const [cRes, uRes] = await Promise.all([api("/api/conversations"), api("/api/contacts")]);
      conversations = cRes.conversations || [];
      contacts = uRes.contacts || [];
      await decryptConversationPreviews();
      const c = activeConv();
      if (c) {
        activePeer = c.peer || null;
        paintActiveHeader(c);
      }
      renderSidebar();
    } catch {}
  }

  async function ensureConvInList(convId) {
    if (conversations.some((c) => c.id === convId)) return;
    await refreshLists();
  }

  function findContact(userId) {
    const c = contacts.find((x) => x.id === userId);
    if (c) return c;
    const conv = conversations.find((x) => x.peer?.id === userId);
    return conv?.peer || null;
  }

  function getTypingEntries(convId) {
    const perConv = typingPeers.get(convId);
    if (!perConv || perConv.size === 0) return [];
    return Array.from(perConv.values()).sort((a, b) => a.startedAt - b.startedAt);
  }

  function formatCharCount(n) {
    return n === 1
      ? I18N.t("typingCharOne")
      : I18N.t("typingCharsMany").replace("{n}", String(n));
  }

  function formatTypingSummary(convId, compact = false) {
    const entries = getTypingEntries(convId);
    if (!entries.length) return "";
    const conv = conversations.find((c) => c.id === convId) || null;
    const grp = conv ? isGroupConv(conv) : false;

    const labeled = entries.map((e) => {
      const person = lookupPerson(conv, e.userId);
      const name = person?.nickname || "Someone";
      const hasChars = e.direct && e.charCount !== null && e.charCount !== undefined;
      return { name, hasChars, charCount: e.charCount };
    });

    if (labeled.length === 1) {
      const item = labeled[0];
      if (item.hasChars) {
        const chars = formatCharCount(item.charCount);
        if (compact) return `⚡ ${item.name} · ${chars}`;
        return `⚡ ${I18N.t("typingOne").replace("{name}", item.name)} (${chars})`;
      }
      if (grp) return I18N.t("typingOne").replace("{name}", item.name);
      return I18N.t("typing");
    }

    const anyDirect = labeled.some((x) => x.hasChars);
    const parts = labeled.map((x) => (x.hasChars ? `${x.name} (${formatCharCount(x.charCount)})` : x.name));
    const prefix = anyDirect ? "⚡ " : "";
    if (compact) return prefix + parts.join(", ");
    return prefix + I18N.t("typingMany").replace("{names}", parts.join(", "));
  }

  function setPeerTyping(convId, userId, active, opts = {}) {
    if (!convId || !userId || userId === me?.id) return;
    let perConv = typingPeers.get(convId);

    if (active) {
      if (!perConv) {
        perConv = new Map();
        typingPeers.set(convId, perConv);
      }
      const prev = perConv.get(userId);
      if (prev?.timer) clearTimeout(prev.timer);

      const isDirectNow = Boolean(opts.direct && P2P.isDirect(userId));
      let charCount = null;
      let direct = isDirectNow;
      if (isDirectNow && opts.charCount !== null && opts.charCount !== undefined && Number.isFinite(Number(opts.charCount))) {
        charCount = Math.max(0, Math.min(99999, Math.floor(Number(opts.charCount))));
      } else if (!opts.direct && prev?.direct && prev.charCount !== null && (Date.now() - prev.updatedAt) < 5500 && P2P.isDirect(userId)) {
        // Keep fresh direct P2P char count if a trailing WebSocket relay typing event arrives
        direct = true;
        charCount = prev.charCount;
      }

      const timer = setTimeout(() => {
        const cur = typingPeers.get(convId);
        if (!cur) return;
        cur.delete(userId);
        if (cur.size === 0) typingPeers.delete(convId);
        if (activeConvId === convId) updateTypingUI();
        renderSidebar();
      }, TYPING_REMOTE_EXPIRE_MS);

      perConv.set(userId, {
        userId,
        direct,
        charCount,
        startedAt: prev?.startedAt || Date.now(),
        updatedAt: Date.now(),
        timer,
      });
    } else if (perConv) {
      const prev = perConv.get(userId);
      if (prev?.timer) clearTimeout(prev.timer);
      perConv.delete(userId);
      if (perConv.size === 0) typingPeers.delete(convId);
    }

    if (activeConvId === convId) updateTypingUI();
    renderSidebar();
  }

  function updateTypingUI() {
    const entries = getTypingEntries(activeConvId);
    const on = entries.length > 0;
    const ind = $("typing-indicator");
    const bubble = $("typing-bubble");
    const detail = $("typing-detail");
    const wasHidden = ind.hidden;
    ind.hidden = !on;

    if (on && bubble && detail) {
      const conv = activeConv();
      const grp = conv ? isGroupConv(conv) : false;
      const hasDirectChars = entries.some((e) => e.direct && e.charCount !== null);
      bubble.classList.toggle("p2p-live", hasDirectChars);

      if (hasDirectChars || grp || entries.length > 1) {
        detail.hidden = false;
        detail.innerHTML = entries.map((e) => {
          const person = lookupPerson(conv, e.userId);
          const name = escapeHtml(person?.nickname || "Someone");
          const pill = (e.direct && e.charCount !== null)
            ? `<span class="typing-chars-pill">⚡ ${escapeHtml(formatCharCount(e.charCount))}</span>`
            : "";
          return `<span class="typing-entry"><span class="typing-who">${name}</span>${pill}</span>`;
        }).join(`<span class="typing-sep">·</span>`);
      } else {
        detail.hidden = true;
        detail.innerHTML = "";
      }
    } else if (bubble && detail) {
      bubble.classList.remove("p2p-live");
      detail.hidden = true;
      detail.innerHTML = "";
    }

    updateHeaderStatus();
    if (on && wasHidden && isChatNearBottom(120)) scrollToBottom(true);
  }

  async function ingestIncomingMessage(msg, isP2P) {
    if (msg.senderId && msg.senderId !== me?.id) {
      setPeerTyping(msg.conversationId, msg.senderId, false);
    }
    await ensureConvInList(msg.conversationId);
    let list = messagesByConv.get(msg.conversationId);
    let isNewMsg = true;
    if (list) {
      const idx = list.findIndex((m) => m.id === msg.id);
      if (idx >= 0) {
        list[idx] = msg;
        isNewMsg = false;
      } else {
        list.push(msg);
      }
      list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    }
    const conv = conversations.find((c) => c.id === msg.conversationId);
    if (conv) {
      conv.lastMessage = msg;
      conv.updatedAt = msg.createdAt;
      if (activeConvId !== msg.conversationId && msg.senderId !== me.id) {
        conv.unreadCount = (conv.unreadCount || 0) + 1;
        notifyDesktop(conv, msg);
      }
      conversations.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    }
    if (activeConvId === msg.conversationId) {
      const chatVisible = $("active-chat") && !$("active-chat").hidden;
      if (chatVisible) {
        renderMessages(isNewMsg);
      } else if (isNewMsg && chatScrollPositions[msg.conversationId]) {
        // Leave lastMsgId as-is so returning to this chat smoothly scrolls to the new message
      }
      if (msg.senderId !== me.id) {
        markCurrentRead();
        maybeAutoSuggestReplies();
      }
    }
    renderSidebar();
  }

  async function applyP2PMessageUpdate(peerId, upd) {
    const { conversationId, messageId, action } = upd || {};
    const list = messagesByConv.get(conversationId);
    const conv = conversations.find((c) => c.id === conversationId);
    const target = list?.find((m) => m.id === messageId);
    if (!target) return;
    if (action === "edit") {
      target.iv = upd.iv;
      target.ciphertext = upd.ciphertext;
      target.editedAt = upd.editedAt || new Date().toISOString();
      if (conv) {
        target.payload = await decryptEnvelope(target, conv);
      }
    } else if (action === "delete") {
      target.deleted = true;
      target.iv = "";
      target.ciphertext = "";
      target.mediaId = "";
      target.payload = { kind: target.kind, text: "" };
    } else if (action === "mediaView") {
      target.mediaViewsUsed = Math.max(Number(target.mediaViewsUsed || 0), Number(upd.mediaViewsUsed || 0));
      if (upd.mediaGone) {
        await destroyMessageAttachmentLocally(target);
      }
    } else if (action === "react") {
      toggleLocalReaction(target, upd.emoji, false);
    } else if (action === "pollVote") {
      if (!target.pollClosed) {
        const voterName = upd.nickname || (conv ? lookupPerson(conv, peerId).nickname : "Member");
        applyLocalPollVote(target, peerId, voterName, Number(upd.optionIdx), !!upd.allowMultiple);
      }
    } else if (action === "pollClose") {
      const canClose = peerId === target.senderId || (conv && isGroupAdmin(conv, peerId));
      if (canClose) {
        target.pollClosed = true;
        target.pollClosedBy = peerId;
        if (Array.isArray(upd.finalOptions)) target.pollFinalOptions = upd.finalOptions.map(Number).filter(Number.isInteger);
        if (typeof upd.comment === "string") target.pollCloseComment = upd.comment;
      }
    }
    await DB.saveP2PMessage(stripTransient(target)).catch(() => {});
    if (activeConvId === conversationId) renderMessages(false);
    renderSidebar();
  }

  function isGroupAdmin(conv, userId) {
    if (!conv || !userId) return false;
    const member = (conv.members || []).find((m) => m.id === userId);
    return member?.role === "admin";
  }

  function applyLocalPollVote(msg, userId, nickname, optionIdx, allowMultiple) {
    if (!Number.isInteger(optionIdx) || optionIdx < 0 || optionIdx >= 12) return;
    if (!Array.isArray(msg.pollVotes)) msg.pollVotes = [];

    // Rebuild option -> Map(userId -> nickname)
    const byOpt = new Map();
    for (const s of msg.pollVotes) {
      const m = new Map();
      for (const v of (s.voters || [])) {
        if (v?.userId) m.set(v.userId, v.nickname || "Member");
      }
      if (m.size > 0) byOpt.set(s.optionIdx, m);
    }

    const cur = byOpt.get(optionIdx);
    const already = !!(cur && cur.has(userId));
    if (already) {
      cur.delete(userId);
      if (cur.size === 0) byOpt.delete(optionIdx);
    } else {
      if (!allowMultiple) {
        for (const [k, m] of byOpt.entries()) {
          m.delete(userId);
          if (m.size === 0) byOpt.delete(k);
        }
      }
      let next = byOpt.get(optionIdx);
      if (!next) {
        next = new Map();
        byOpt.set(optionIdx, next);
      }
      next.set(userId, nickname || "Member");
    }

    const out = [];
    const keys = Array.from(byOpt.keys()).sort((a, b) => a - b);
    for (const idx of keys) {
      const m = byOpt.get(idx);
      const voters = Array.from(m.entries()).map(([id, nick]) => ({ userId: id, nickname: nick }));
      out.push({
        optionIdx: idx,
        count: voters.length,
        mine: !!(me && m.has(me.id)),
        voters,
      });
    }
    msg.pollVotes = out;
  }

  function toggleLocalReaction(msg, emoji, mine) {
    if (!msg.reactions) msg.reactions = [];
    const existing = msg.reactions.find((r) => r.emoji === emoji);
    if (mine) {
      if (existing && existing.mine) {
        existing.count--;
        existing.mine = false;
        if (existing.count <= 0) msg.reactions = msg.reactions.filter((r) => r.emoji !== emoji);
      } else if (existing) {
        existing.count++;
        existing.mine = true;
      } else {
        msg.reactions.push({ emoji, count: 1, mine: true });
      }
    } else {
      // Peer toggled reaction
      if (existing && existing.count > (existing.mine ? 1 : 0)) {
        existing.count--;
        if (existing.count <= 0) msg.reactions = msg.reactions.filter((r) => r.emoji !== emoji);
      } else if (existing) {
        existing.count++;
      } else {
        msg.reactions.push({ emoji, count: 1, mine: false });
      }
    }
  }

  function notifyDesktop(conv, msg) {
    if (document.visibilityState === "visible" || !("Notification" in window) || Notification.permission !== "granted") return;
    const title = convTitle(conv);
    const body = previewText(msg);
    try {
      new Notification(title, { body, icon: "/static/icon-192.png", tag: conv.id });
    } catch {}
  }

  // --- Favorite (Starred) Chats (stored privately per user on device) ---
  function favStorageKey() {
    return `onlyus:favorites:${me?.id || "anon"}`;
  }

  function loadFavoriteConvs() {
    favoriteConvIds = new Set();
    try {
      const legacyKey = `directapp:favorites:${me?.id || "anon"}`;
      const raw = localStorage.getItem(favStorageKey()) || localStorage.getItem(legacyKey);
      const arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) {
        for (const id of arr) {
          if (typeof id === "string" && id) favoriteConvIds.add(id);
        }
      }
      if (!localStorage.getItem(favStorageKey()) && favoriteConvIds.size > 0) {
        saveFavoriteConvs();
      }
    } catch {}
  }

  function saveFavoriteConvs() {
    try {
      localStorage.setItem(favStorageKey(), JSON.stringify(Array.from(favoriteConvIds)));
    } catch {}
  }

  function isFavoriteConv(convId) {
    return Boolean(convId && favoriteConvIds.has(convId));
  }

  function updateHeaderFavorite() {
    const btn = $("btn-fav-chat");
    if (!btn) return;
    const starred = isFavoriteConv(activeConvId);
    btn.textContent = starred ? "★" : "☆";
    btn.classList.toggle("starred", starred);
    btn.setAttribute("aria-pressed", String(starred));
    const label = starred ? I18N.t("unstarChat") : I18N.t("starChat");
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }

  function toggleFavoriteConv(convId) {
    if (!convId) return;
    if (favoriteConvIds.has(convId)) {
      favoriteConvIds.delete(convId);
    } else {
      favoriteConvIds.add(convId);
    }
    saveFavoriteConvs();
    updateHeaderFavorite();
    renderSidebar();
  }

  $("btn-fav-chat")?.addEventListener("click", () => {
    if (activeConvId) toggleFavoriteConv(activeConvId);
  });

  // --- Virtual Folder Mode (stored privately per user on device) ---
  const ARCHIVED_FOLDER_ID = "vf-archived";
  let virtualFolderMode = false;
  let virtualFolders = []; // [{ id, name, collapsed, system?, convIds: [] }]
  let draggingConvId = "";
  let editingFolderId = "";
  let pendingMoveConvIdOnCreate = "";
  let activeAddFolderId = "";
  let activeMoveConvId = "";

  function vfolderStorageKey() {
    return `onlyus:vfolders:${me?.id || "anon"}`;
  }

  function ensureArchivedFolder() {
    let arch = virtualFolders.find((f) => f.id === ARCHIVED_FOLDER_ID);
    if (!arch) {
      arch = {
        id: ARCHIVED_FOLDER_ID,
        name: "Archived",
        collapsed: true,
        system: true,
        convIds: [],
      };
      virtualFolders.push(arch);
    } else {
      arch.system = true;
      if (!arch.name) arch.name = "Archived";
    }
    return arch;
  }

  function isArchivedFolder(folder) {
    return Boolean(folder && folder.id === ARCHIVED_FOLDER_ID);
  }

  function isArchivedConv(convId) {
    if (!convId) return false;
    const arch = virtualFolders.find((f) => f.id === ARCHIVED_FOLDER_ID);
    return Boolean(arch && arch.convIds.includes(convId));
  }

  function loadVirtualFolders() {
    virtualFolderMode = false;
    virtualFolders = [];
    try {
      const raw = localStorage.getItem(vfolderStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        virtualFolderMode = !!parsed.enabled;
        if (Array.isArray(parsed.folders)) {
          virtualFolders = parsed.folders
            .filter((f) => f && typeof f.id === "string" && typeof f.name === "string")
            .map((f) => ({
              id: f.id,
              name: f.name.trim() || "Folder",
              collapsed: !!f.collapsed,
              system: f.id === ARCHIVED_FOLDER_ID,
              convIds: Array.isArray(f.convIds) ? Array.from(new Set(f.convIds.filter((x) => typeof x === "string" && x))) : [],
            }));
        }
      }
    } catch {}
    ensureArchivedFolder();
    paintFolderModeUI();
  }

  function saveVirtualFolders() {
    ensureArchivedFolder();
    try {
      localStorage.setItem(vfolderStorageKey(), JSON.stringify({
        enabled: virtualFolderMode,
        folders: virtualFolders,
      }));
    } catch {}
  }

  function paintFolderModeUI() {
    const btn = $("btn-folder-mode");
    if (btn) {
      btn.classList.toggle("active", virtualFolderMode);
      btn.setAttribute("aria-pressed", String(virtualFolderMode));
    }
    const bar = $("vfolder-bar");
    if (bar) {
      bar.hidden = !virtualFolderMode;
    }
  }

  function foldersForConv(convId) {
    if (!convId) return [];
    return virtualFolders.filter((f) => f.convIds.includes(convId));
  }

  function folderForConv(convId) {
    if (!convId) return null;
    return virtualFolders.find((f) => f.convIds.includes(convId)) || null;
  }

  function removeConvFromFolder(convId, folderId, notify = true) {
    if (!convId || !folderId) return;
    const target = virtualFolders.find((f) => f.id === folderId);
    if (!target || !target.convIds.includes(convId)) return;
    target.convIds = target.convIds.filter((id) => id !== convId);
    saveVirtualFolders();
    paintFolderModeUI();
    renderSidebar();
    if (notify) {
      const conv = conversations.find((c) => c.id === convId);
      const cname = conv ? convTitle(conv) : "Chat";
      showToast(isArchivedFolder(target) ? `Unarchived “${cname}”` : `Removed “${cname}” from ${target.name}`);
    }
  }

  function moveConvToFolder(convId, folderId, notify = true) {
    if (!convId) return;
    const conv = conversations.find((c) => c.id === convId);
    const cname = conv ? convTitle(conv) : "Chat";

    if (!folderId) {
      // Unarchive / remove from all folders
      const wasArchived = isArchivedConv(convId);
      for (const f of virtualFolders) {
        f.convIds = f.convIds.filter((id) => id !== convId);
      }
      saveVirtualFolders();
      paintFolderModeUI();
      renderSidebar();
      if (notify) {
        showToast(wasArchived ? `Unarchived “${cname}”` : `Removed “${cname}” from folders`);
      }
      return;
    }

    const targetFolder = virtualFolders.find((f) => f.id === folderId) || null;
    if (!targetFolder) return;

    if (isArchivedFolder(targetFolder)) {
      // Archiving removes the chat from regular folders & hides it from All / Unread / Favorites / Groups
      for (const f of virtualFolders) {
        if (f.id !== ARCHIVED_FOLDER_ID) {
          f.convIds = f.convIds.filter((id) => id !== convId);
        }
      }
      if (!targetFolder.convIds.includes(convId)) {
        targetFolder.convIds.push(convId);
      }
    } else {
      // Regular virtual folder: keep chat visible in All ++, unarchive if it was archived, and add to this folder
      const arch = ensureArchivedFolder();
      arch.convIds = arch.convIds.filter((id) => id !== convId);
      if (!targetFolder.convIds.includes(convId)) {
        targetFolder.convIds.push(convId);
      }
      targetFolder.collapsed = false;
    }

    saveVirtualFolders();
    paintFolderModeUI();
    renderSidebar();
    if (notify) {
      showToast(isArchivedFolder(targetFolder)
        ? `Archived “${cname}”`
        : `Added “${cname}” to ${targetFolder.name}`);
    }
  }

  function createVirtualFolder(name) {
    const clean = String(name || "").trim();
    if (!clean) return null;
    ensureArchivedFolder();
    const folder = {
      id: "vf-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
      name: clean,
      collapsed: false,
      convIds: [],
    };
    // Keep custom folders neatly before the built-in Archived folder
    const archIdx = virtualFolders.findIndex((f) => f.id === ARCHIVED_FOLDER_ID);
    if (archIdx >= 0) {
      virtualFolders.splice(archIdx, 0, folder);
    } else {
      virtualFolders.push(folder);
    }
    virtualFolderMode = true;
    saveVirtualFolders();
    paintFolderModeUI();
    renderSidebar();
    return folder;
  }

  function openCreateOrRenameFolderModal(folder = null, moveConvAfterCreate = "") {
    if (folder && isArchivedFolder(folder)) return;
    editingFolderId = folder ? folder.id : "";
    pendingMoveConvIdOnCreate = moveConvAfterCreate || "";
    $("vfolder-create-title").textContent = folder ? "Rename Virtual Folder" : "New Virtual Folder";
    $("vfolder-create-submit").textContent = folder ? "Save Name" : "Create Folder";
    $("vfolder-name-input").value = folder ? folder.name : "";
    $("vfolder-create-err").hidden = true;
    $("vfolder-create-dialog").showModal();
    $("vfolder-name-input").focus();
    if (folder) $("vfolder-name-input").select();
  }

  function renderAddChatsToFolderList() {
    const listEl = $("vfolder-add-list");
    const folder = virtualFolders.find((f) => f.id === activeAddFolderId);
    if (!listEl || !folder) return;
    const q = ($("vfolder-add-search")?.value || "").trim().toLowerCase();
    listEl.innerHTML = "";
    const matching = conversations.filter((c) => {
      if (!q) return true;
      const title = convTitle(c).toLowerCase();
      const handle = (c.peer?.handle || "").toLowerCase();
      return title.includes(q) || handle.includes(q);
    });
    if (!matching.length) {
      listEl.innerHTML = `<div class="list-empty">No matching chats.</div>`;
      return;
    }
    for (const c of matching) {
      const inThis = folder.convIds.includes(c.id);
      const otherNames = foldersForConv(c.id).filter((f) => f.id !== folder.id).map((f) => f.name);
      const row = document.createElement("label");
      row.className = "vfolder-pick-row";
      row.innerHTML = `
        <input type="checkbox" ${inThis ? "checked" : ""} />
        <div class="avatar sm"></div>
        <div class="vfolder-pick-info">
          <strong>${escapeHtml(convTitle(c))}</strong>
          <span>${isGroupConv(c) ? `Group · ${(c.members || []).length} members` : "@" + escapeHtml(c.peer?.handle || "")}${otherNames.length ? ` · in ${escapeHtml(otherNames.join(", "))}` : ""}</span>
        </div>
      `;
      renderConvAvatar(row.querySelector(".avatar"), c, false);
      const cb = row.querySelector("input");
      cb.addEventListener("change", () => {
        if (cb.checked) {
          moveConvToFolder(c.id, folder.id, false);
        } else {
          removeConvFromFolder(c.id, folder.id, false);
        }
        renderAddChatsToFolderList();
      });
      listEl.appendChild(row);
    }
  }

  function openAddChatsToFolderModal(folderId) {
    const folder = virtualFolders.find((f) => f.id === folderId);
    if (!folder) return;
    activeAddFolderId = folder.id;
    $("vfolder-add-title").textContent = isArchivedFolder(folder)
      ? "Archive Chats"
      : `Add Chats to “${folder.name}”`;
    if ($("vfolder-add-search")) $("vfolder-add-search").value = "";
    renderAddChatsToFolderList();
    $("vfolder-add-dialog").showModal();
  }

  function openMoveToFolderModal(convId) {
    const conv = conversations.find((c) => c.id === convId);
    if (!conv) return;
    ensureArchivedFolder();
    activeMoveConvId = convId;
    const archived = isArchivedConv(convId);
    $("vfolder-move-sub").textContent = `Organize “${convTitle(conv)}” into a virtual folder`;
    const listEl = $("vfolder-move-list");
    listEl.innerHTML = "";

    const folderSvg = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>`;
    const archiveSvg = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>`;

    for (const f of virtualFolders) {
      const isArch = isArchivedFolder(f);
      const isIn = f.convIds.includes(convId);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "vfolder-move-opt" + (isIn ? " is-current" : "");
      const count = f.convIds.filter((id) => conversations.some((x) => x.id === id)).length;
      const rightLabel = isIn
        ? (isArch ? "✓ Archived · Unarchive" : "✓ In folder · Remove")
        : (isArch ? `Hide from All & Unread (${count})` : `${count}`);
      btn.innerHTML = `
        <span class="vfolder-ico">${isArch ? archiveSvg : folderSvg}</span>
        <span class="vfolder-move-opt-name">${escapeHtml(f.name)}</span>
        <span class="vfolder-move-opt-count">${escapeHtml(rightLabel)}</span>
      `;
      btn.addEventListener("click", () => {
        if (isIn) {
          removeConvFromFolder(convId, f.id, true);
        } else {
          if (!isArch) virtualFolderMode = true;
          moveConvToFolder(convId, f.id, true);
        }
        $("vfolder-move-dialog").close();
      });
      listEl.appendChild(btn);
    }

    if (archived) {
      const unarchBtn = document.createElement("button");
      unarchBtn.type = "button";
      unarchBtn.className = "vfolder-move-opt";
      unarchBtn.innerHTML = `
        <span class="vfolder-ico">↩</span>
        <span class="vfolder-move-opt-name">Restore to All Chats (Unarchive)</span>
      `;
      unarchBtn.addEventListener("click", () => {
        removeConvFromFolder(convId, ARCHIVED_FOLDER_ID, true);
        $("vfolder-move-dialog").close();
      });
      listEl.appendChild(unarchBtn);
    }

    $("vfolder-move-dialog").showModal();
  }

  $("btn-folder-mode")?.addEventListener("click", () => {
    virtualFolderMode = !virtualFolderMode;
    saveVirtualFolders();
    paintFolderModeUI();
    renderSidebar();
  });

  $("btn-new-vfolder")?.addEventListener("click", () => {
    openCreateOrRenameFolderModal(null, "");
  });

  $("btn-vfolder-move-new")?.addEventListener("click", () => {
    const cid = activeMoveConvId;
    $("vfolder-move-dialog").close();
    openCreateOrRenameFolderModal(null, cid);
  });

  $("vfolder-add-search")?.addEventListener("input", () => {
    renderAddChatsToFolderList();
  });

  $("vfolder-create-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const errEl = $("vfolder-create-err");
    errEl.hidden = true;
    const name = $("vfolder-name-input").value.trim();
    if (!name) {
      errEl.textContent = "Please enter a folder name.";
      errEl.hidden = false;
      return;
    }
    if (editingFolderId) {
      const f = virtualFolders.find((x) => x.id === editingFolderId);
      if (f) {
        f.name = name;
        saveVirtualFolders();
        renderSidebar();
      }
      $("vfolder-create-dialog").close();
    } else {
      const created = createVirtualFolder(name);
      $("vfolder-create-dialog").close();
      if (created && pendingMoveConvIdOnCreate) {
        moveConvToFolder(pendingMoveConvIdOnCreate, created.id, true);
      }
    }
    editingFolderId = "";
    pendingMoveConvIdOnCreate = "";
  });

  function attachChatLongPress(row, convId) {
    let lpTimer = null;
    let startX = 0;
    let startY = 0;
    let lpTriggered = false;

    const cancel = () => {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
    };

    row.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.target.closest("button")) return;
      lpTriggered = false;
      startX = e.clientX;
      startY = e.clientY;
      cancel();
      lpTimer = setTimeout(() => {
        lpTimer = null;
        lpTriggered = true;
        row.dataset.lpSkip = String(Date.now());
        try { navigator.vibrate?.(12); } catch {}
        openMoveToFolderModal(convId);
      }, 480);
    });

    row.addEventListener("pointermove", (e) => {
      if (!lpTimer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
        cancel();
      }
    });
    row.addEventListener("pointerup", cancel);
    row.addEventListener("pointercancel", cancel);
    row.addEventListener("pointerleave", cancel);
    row.addEventListener("dragstart", cancel);

    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      cancel();
      if (!lpTriggered) {
        openMoveToFolderModal(convId);
      }
    });
  }

  function buildConvItemEl(c, opts = {}) {
    const grp = isGroupConv(c);
    const p = c.peer || { id: c.id, nickname: c.title || "Group" };
    const starred = isFavoriteConv(c.id);
    const row = document.createElement("div");
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    row.className = "conv-item" + (c.id === activeConvId ? " active" : "");
    row.dataset.convId = c.id;
    const typingPreview = formatTypingSummary(c.id, true);
    const isTyping = typingPreview.length > 0;
    let prev = "";
    if (isTyping) {
      prev = typingPreview;
    } else if (c.lastMessage) {
      const senderPrefix = grp && c.lastMessage.senderId !== me?.id
        ? (lookupPerson(c, c.lastMessage.senderId).nickname + ": ")
        : "";
      prev = senderPrefix + previewText(c.lastMessage);
    } else if (grp) {
      prev = `${(c.members || []).length} ${I18N.t("membersCount")}`;
    } else {
      prev = p.bio || "@" + p.handle;
    }
    const tpBadge = c.p2pOnly ? "🛡️ " : (c.lastMessage?.transport === "p2p" ? "⚡ " : "");
    const starLabel = starred ? I18N.t("unstarChat") : I18N.t("starChat");
    row.innerHTML = `
      <div class="avatar md"></div>
      <div class="conv-body">
        <div class="conv-top">
          <div class="conv-title-wrap">
            <span class="conv-name">${escapeHtml(convTitle(c))}</span>
            ${!grp && p.verified ? verifiedShieldHtml(true, true) : ""}
            ${grp ? `<span class="group-tag">${(c.members || []).length}</span>` : ""}
            ${!grp && p.isDemo ? '<span class="demo-tag">Demo</span>' : ""}
            ${c.p2pOnly ? '<span class="p2ponly-tag">P2P</span>' : ""}
          </div>
          <span class="conv-time">${fmtClock(c.lastMessage?.createdAt || c.updatedAt)}</span>
        </div>
        <div class="conv-bottom">
          <span class="conv-preview ${isTyping ? "typing" : ""}">${isTyping ? escapeHtml(prev) : escapeHtml(tpBadge + prev)}</span>
          <span class="conv-bottom-right">
            ${opts.folderId ? `<button type="button" class="conv-unfile-btn" title="Remove from folder" aria-label="Remove from folder">✕</button>` : ""}
            <button type="button" class="conv-star-btn ${starred ? "starred" : ""}" aria-label="${escapeHtml(starLabel)}" aria-pressed="${starred}" title="${escapeHtml(starLabel)}">${starred ? "★" : "☆"}</button>
            ${c.unreadCount > 0 ? `<span class="badge">${c.unreadCount}</span>` : ""}
          </span>
        </div>
      </div>`;
    renderConvAvatar(row.querySelector(".avatar"), c, true);
    const starBtn = row.querySelector(".conv-star-btn");
    starBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavoriteConv(c.id);
    });
    const unfileBtn = row.querySelector(".conv-unfile-btn");
    if (unfileBtn) {
      unfileBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeConvFromFolder(c.id, opts.folderId, true);
      });
    }

    if (opts.draggable) {
      row.draggable = true;
      row.addEventListener("dragstart", (e) => {
        draggingConvId = c.id;
        row.classList.add("is-dragging");
        try {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", c.id);
        } catch {}
      });
      row.addEventListener("dragend", () => {
        draggingConvId = "";
        row.classList.remove("is-dragging");
        document.querySelectorAll(".is-drop-target").forEach((el) => el.classList.remove("is-drop-target"));
      });
    }

    attachChatLongPress(row, c.id);

    row.addEventListener("click", () => {
      const skippedAt = Number(row.dataset.lpSkip || 0);
      if (skippedAt && Date.now() - skippedAt < 700) {
        row.dataset.lpSkip = "";
        return;
      }
      openConversation(c.id);
    });
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openConversation(c.id);
      }
    });
    return row;
  }

  // --- Sidebar Rendering ---
  function previewText(msg) {
    if (!msg) return "";
    if (msg.timebombDetonated || msg.payload?.timebombDetonated || detonatedBombIds.has(msg.id)) return "💥 Message self-destructed";
    if (msg.deleted) return I18N.t("deletedMessage");
    if (msg.mediaGone) return "🚫 " + I18N.t("policyGoneTitle");
    const p = msg.payload;
    if (!p) return "🔒 Encrypted message";
    if (p.kind === "voice") return "🎙️ " + (p.transcript ? p.transcript : I18N.t("voiceNote"));
    if (p.kind === "image") return "🖼️ " + (p.caption || I18N.t("photo"));
    if (p.kind === "video") return "🎬 " + (p.caption || I18N.t("video"));
    if (p.kind === "file") return "📎 " + (p.fileName || I18N.t("file"));
    if (p.kind === "poll") return "📊 " + (p.poll?.question || p.text || "Poll");
    if (Number(p.timebombSec || 0) > 0) return "💣 " + (p.text || "");
    return p.text || "";
  }

  function renderSidebar() {
    ensureArchivedFolder();
    const q = searchQuery.trim().toLowerCase();
    // Unread & Favorites badges exclude Archived chats
    const activeConvs = conversations.filter((c) => !isArchivedConv(c.id));
    const unreadSum = activeConvs.reduce((s, c) => s + (c.unreadCount || 0), 0);
    $("total-unread").textContent = String(unreadSum);
    $("total-unread").hidden = unreadSum === 0;
    const railUnread = $("rail-unread");
    if (railUnread) {
      railUnread.textContent = unreadSum > 99 ? "99+" : String(unreadSum);
      railUnread.hidden = unreadSum === 0;
    }

    const favCount = activeConvs.filter((c) => isFavoriteConv(c.id)).length;
    const favBadge = $("favorites-count");
    if (favBadge) {
      favBadge.textContent = String(favCount);
      favBadge.hidden = favCount === 0;
    }

    // Filtered chat list (All | Unread | Favorites | Groups) — Archived chats never appear here
    const chatList = $("chat-list");
    chatList.innerHTML = "";
    const filteredConvs = activeConvs.filter((c) => {
      if (sideTab === "unread" && !(c.unreadCount > 0)) return false;
      if (sideTab === "favorites" && !isFavoriteConv(c.id)) return false;
      if (sideTab === "groups" && !isGroupConv(c)) return false;
      if (!q) return true;
      const title = convTitle(c).toLowerCase();
      const handle = (c.peer?.handle || "").toLowerCase();
      const memberMatch = (c.members || []).some((m) => (m.nickname || "").toLowerCase().includes(q));
      return title.includes(q) || handle.includes(q) || memberMatch || previewText(c.lastMessage).toLowerCase().includes(q);
    });

    paintFolderModeUI();

    const folderSvg = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>`;
    const archiveSvg = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>`;

    if (virtualFolderMode && !q) {
      const allById = new Map(conversations.map((c) => [c.id, c]));
      const activeById = new Map(filteredConvs.map((c) => [c.id, c]));

      for (const folder of virtualFolders) {
        const isArch = isArchivedFolder(folder);
        const lookupMap = isArch ? allById : activeById;
        const folderConvs = [];
        for (const cid of folder.convIds) {
          const found = lookupMap.get(cid);
          if (found) folderConvs.push(found);
        }
        const folderUnread = folderConvs.reduce((s, c) => s + (c.unreadCount || 0), 0);

        const sec = document.createElement("div");
        sec.className = "vfolder-section" + (folder.collapsed ? "" : " is-open") + (isArch ? " is-archived" : "");

        const hdr = document.createElement("div");
        hdr.className = "vfolder-row";
        hdr.setAttribute("role", "button");
        hdr.tabIndex = 0;
        hdr.innerHTML = `
          <span class="vfolder-chevron">▸</span>
          <span class="vfolder-ico">${isArch ? archiveSvg : folderSvg}</span>
          <span class="vfolder-name">${escapeHtml(folder.name)}</span>
          <span class="vfolder-count">${folderConvs.length}</span>
          ${folder.collapsed && folderUnread > 0 && !isArch ? `<span class="vfolder-unread-dot">${folderUnread > 99 ? "99+" : folderUnread}</span>` : ""}
          <span class="vfolder-row-actions">
            <button type="button" class="vfolder-act-btn" data-vf-add title="${isArch ? "Archive chats" : "Add chat to folder"}">+ Add</button>
            ${!isArch ? `<button type="button" class="vfolder-act-btn" data-vf-rename title="Rename folder">✎</button>` : ""}
            ${!isArch ? `<button type="button" class="vfolder-act-btn danger" data-vf-del title="Delete folder">✕</button>` : ""}
          </span>
        `;

        hdr.addEventListener("click", (e) => {
          if (e.target.closest("button")) return;
          folder.collapsed = !folder.collapsed;
          saveVirtualFolders();
          renderSidebar();
        });
        hdr.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            folder.collapsed = !folder.collapsed;
            saveVirtualFolders();
            renderSidebar();
          }
        });
        hdr.querySelector("[data-vf-add]").addEventListener("click", (e) => {
          e.stopPropagation();
          openAddChatsToFolderModal(folder.id);
        });
        const renBtn = hdr.querySelector("[data-vf-rename]");
        if (renBtn) {
          renBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openCreateOrRenameFolderModal(folder, "");
          });
        }
        const delBtn = hdr.querySelector("[data-vf-del]");
        if (delBtn) {
          delBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            virtualFolders = virtualFolders.filter((x) => x.id !== folder.id);
            saveVirtualFolders();
            renderSidebar();
            showToast(`Removed folder “${folder.name}”`);
          });
        }

        // Drag-and-drop onto folder header or body
        sec.addEventListener("dragover", (e) => {
          e.preventDefault();
          try { e.dataTransfer.dropEffect = "move"; } catch {}
          sec.classList.add("is-drop-target");
        });
        sec.addEventListener("dragleave", (e) => {
          if (!sec.contains(e.relatedTarget)) {
            sec.classList.remove("is-drop-target");
          }
        });
        sec.addEventListener("drop", (e) => {
          e.preventDefault();
          sec.classList.remove("is-drop-target");
          const cid = draggingConvId || (e.dataTransfer ? e.dataTransfer.getData("text/plain") : "");
          if (cid) moveConvToFolder(cid, folder.id, true);
        });

        sec.appendChild(hdr);

        if (!folder.collapsed) {
          const body = document.createElement("div");
          body.className = "vfolder-children";
          if (!folderConvs.length) {
            const emptyDrop = document.createElement("div");
            emptyDrop.className = "vfolder-empty-drop";
            emptyDrop.innerHTML = `<span>${isArch ? "Drop a chat here to archive" : "Drop a chat here"}</span>`;
            const addBtn = document.createElement("button");
            addBtn.type = "button";
            addBtn.className = "vfolder-add-inline";
            addBtn.textContent = isArch ? "+ Archive chat" : "+ Add chat";
            addBtn.addEventListener("click", () => openAddChatsToFolderModal(folder.id));
            emptyDrop.appendChild(addBtn);
            body.appendChild(emptyDrop);
          } else {
            for (const c of folderConvs) {
              body.appendChild(buildConvItemEl(c, { draggable: true, folderId: folder.id }));
            }
            const addMore = document.createElement("button");
            addMore.type = "button";
            addMore.className = "vfolder-add-inline";
            addMore.textContent = isArch ? "+ Archive chat" : "+ Add chat";
            addMore.addEventListener("click", () => openAddChatsToFolderModal(folder.id));
            body.appendChild(addMore);
          }
          sec.appendChild(body);
        }

        chatList.appendChild(sec);
      }

      // Main All ++ chat list below folders (regular folders NEVER remove chats from here; only Archived does!)
      // Also acts as a drop zone to unarchive a chat dragged out of Archived.
      const mainZone = document.createElement("div");
      mainZone.className = "vfolder-unfiled-zone";
      const lbl = document.createElement("div");
      lbl.className = "vfolder-unfiled-label";
      lbl.textContent = sideTab === "all" ? "All Chats" : (sideTab === "unread" ? "Unread Chats" : (sideTab === "favorites" ? "Favorites" : "Groups"));
      mainZone.appendChild(lbl);
      for (const c of filteredConvs) {
        mainZone.appendChild(buildConvItemEl(c, { draggable: true }));
      }
      mainZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        try { e.dataTransfer.dropEffect = "move"; } catch {}
        mainZone.classList.add("is-drop-target");
      });
      mainZone.addEventListener("dragleave", (e) => {
        if (!mainZone.contains(e.relatedTarget)) {
          mainZone.classList.remove("is-drop-target");
        }
      });
      mainZone.addEventListener("drop", (e) => {
        e.preventDefault();
        mainZone.classList.remove("is-drop-target");
        const cid = draggingConvId || (e.dataTransfer ? e.dataTransfer.getData("text/plain") : "");
        if (cid && isArchivedConv(cid)) {
          removeConvFromFolder(cid, ARCHIVED_FOLDER_ID, true);
        }
      });
      chatList.appendChild(mainZone);
    } else {
      for (const c of filteredConvs) {
        chatList.appendChild(buildConvItemEl(c, { draggable: false }));
      }
      // When Folder Mode is off, show a subtle light shortcut to Archived if any chats are archived
      if (!q && sideTab === "all") {
        const arch = ensureArchivedFolder();
        const archCount = arch.convIds.filter((id) => conversations.some((c) => c.id === id)).length;
        if (archCount > 0) {
          const archShortcut = document.createElement("div");
          archShortcut.className = "vfolder-row";
          archShortcut.setAttribute("role", "button");
          archShortcut.tabIndex = 0;
          archShortcut.style.marginTop = "6px";
          archShortcut.innerHTML = `
            <span class="vfolder-chevron">▸</span>
            <span class="vfolder-ico">${archiveSvg}</span>
            <span class="vfolder-name">Archived</span>
            <span class="vfolder-count">${archCount}</span>
          `;
          const openArch = () => {
            virtualFolderMode = true;
            arch.collapsed = false;
            saveVirtualFolders();
            paintFolderModeUI();
            renderSidebar();
          };
          archShortcut.addEventListener("click", openArch);
          archShortcut.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openArch();
            }
          });
          chatList.appendChild(archShortcut);
        }
      }
    }

    // In "All" view (or when searching), also list contacts that don't have an existing DM yet so new DMs stay 1 click away!
    let shownContacts = [];
    if (sideTab === "all") {
      const existingDmPeerIds = new Set(
        conversations.filter((c) => !isGroupConv(c) && c.peer?.id).map((c) => c.peer.id)
      );
      shownContacts = contacts.filter((p) => {
        if (existingDmPeerIds.has(p.id)) return false;
        if (!q) return true;
        return (p.nickname || "").toLowerCase().includes(q) ||
          (p.handle || "").toLowerCase().includes(q) ||
          (p.bio || "").toLowerCase().includes(q);
      });
      if (shownContacts.length) {
        const hdr = document.createElement("div");
        hdr.className = "list-section-label";
        hdr.textContent = I18N.t("startNewChat");
        chatList.appendChild(hdr);
        for (const p of shownContacts) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "conv-item";
          btn.innerHTML = `
            <div class="avatar md"></div>
            <div class="conv-body">
              <div class="conv-top">
                <div class="conv-title-wrap">
                  <span class="conv-name">${escapeHtml(p.nickname)}</span>
                  ${p.verified ? verifiedShieldHtml(true, true) : ""}
                  ${p.isDemo ? '<span class="demo-tag">Demo</span>' : ""}
                </div>
                <span class="conv-time">${p.online || p.isDemo ? I18N.t("online") : I18N.t("offline")}</span>
              </div>
              <div class="conv-bottom">
                <span class="conv-preview">@${escapeHtml(p.handle)}${p.bio ? " · " + escapeHtml(p.bio) : ""}</span>
              </div>
            </div>`;
          renderAvatar(btn.querySelector(".avatar"), p, true);
          btn.addEventListener("click", () => startDMWith(p.id));
          chatList.appendChild(btn);
        }
      }
    }

    if (!filteredConvs.length && !shownContacts.length && !(virtualFolderMode && virtualFolders.length > 0 && !q)) {
      const emptyKey = sideTab === "unread"
        ? "noUnreadChats"
        : sideTab === "favorites"
          ? "noFavoriteChats"
          : sideTab === "groups"
            ? "noGroupChats"
            : "noChats";
      const emptyEl = document.createElement("div");
      emptyEl.className = "list-empty";
      emptyEl.textContent = I18N.t(emptyKey);
      chatList.prepend(emptyEl);
    }
  }

  document.querySelectorAll(".side-tab[data-side-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const clicked = btn.dataset.sideTab || "all";
      sideTab = (clicked !== "all" && sideTab === clicked) ? "all" : clicked;
      document.querySelectorAll(".side-tab[data-side-tab]").forEach((b) => {
        const on = b.dataset.sideTab === sideTab;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      });
      renderSidebar();
    });
  });

  // --- Vertical Navigation Rail (Chat | Call | Video | Streams | Status | Email) ---
  const NAV_TAB_META = {
    call: {
      titleKey: "navCall",
      descKey: "navCallDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72 12.84 12.84 0 00.7 2.81 2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45 12.84 12.84 0 002.81.7A2 2 0 0122 16.92z"/></svg>',
    },
    video: {
      titleKey: "navVideo",
      descKey: "navVideoDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2.5" ry="2.5"/></svg>',
    },
    streams: {
      titleKey: "navStreams",
      descKey: "navStreamsDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><path d="M16.24 7.76a6 6 0 010 8.48"/><path d="M7.76 16.24a6 6 0 010-8.48"/><path d="M19.07 4.93a10 10 0 010 14.14"/><path d="M4.93 19.07a10 10 0 010-14.14"/></svg>',
    },
    status: {
      titleKey: "navStatus",
      descKey: "navStatusDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" stroke-dasharray="15 4.5"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/></svg>',
    },
    search: {
      titleKey: "navSearch",
      descKey: "navSearchDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7.5"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    },
    social: {
      titleKey: "navSocial",
      descKey: "navSocialDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19"/><path d="M12 2.5a14.5 14.5 0 014 9.5 14.5 14.5 0 01-4 9.5 14.5 14.5 0 01-4-9.5 14.5 14.5 0 014-9.5z"/></svg>',
    },
    email: {
      titleKey: "navEmail",
      descKey: "navEmailDesc",
      svg: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2.5"/><path d="M22 7l-8.97 5.7a1.94 1.94 0 01-2.06 0L2 7"/></svg>',
    },
  };

  let currentSidebarPanel = null;
  let currentSidebarTab = "";
  let sidebarAnimGen = 0;

  function resetViewportScroll() {
    window.scrollTo(0, 0);
    if (document.documentElement) document.documentElement.scrollLeft = 0;
    if (document.body) document.body.scrollLeft = 0;
    const appEl = $("app-view");
    if (appEl) appEl.scrollLeft = 0;
  }

  function getSidebarPanelForTab(tab) {
    if (tab === "chat") return $("sidebar-chat-view");
    if (tab === "call" || tab === "video") return $("sidebar-calls-view");
    if (tab === "streams") return $("sidebar-streams-view");
    if (tab === "status") return $("sidebar-status-view");
    if (tab === "search") return $("sidebar-search-view");
    if (tab === "social") return $("sidebar-social-view");
    if (tab === "email") return $("sidebar-email-view");
    if (tab === "calendar") return $("sidebar-calendar-view");
    if (tab === "location") return $("sidebar-location-view");
    return $("sidebar-coming-soon");
  }

  function transitionSidebarPanel(nextPanel, tab) {
    const allPanels = [
      $("sidebar-chat-view"),
      $("sidebar-calls-view"),
      $("sidebar-streams-view"),
      $("sidebar-status-view"),
      $("sidebar-search-view"),
      $("sidebar-social-view"),
      $("sidebar-email-view"),
      $("sidebar-calendar-view"),
      $("sidebar-location-view"),
      $("sidebar-coming-soon"),
    ].filter(Boolean);
    if (!nextPanel) return;

    const prevPanel = currentSidebarPanel;
    const prevTab = currentSidebarTab;
    currentSidebarPanel = nextPanel;
    currentSidebarTab = tab;

    const prefersReduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const shouldAnimate = !prefersReduced && !!prevPanel && prevTab !== tab;

    sidebarAnimGen++;
    const gen = sidebarAnimGen;

    // Clean any in-progress transition classes from all panels first
    for (const p of allPanels) {
      p.classList.remove("sidebar-panel-under", "sidebar-panel-enter", "sidebar-panel-enter-active");
    }

    if (!shouldAnimate) {
      for (const p of allPanels) p.hidden = (p !== nextPanel);
      return;
    }

    // Keep previous submenu visible underneath while the new submenu slides in from the right on top
    for (const p of allPanels) {
      p.hidden = (p !== nextPanel && p !== prevPanel);
    }
    if (prevPanel && prevPanel !== nextPanel) {
      prevPanel.classList.add("sidebar-panel-under");
    }
    nextPanel.classList.add("sidebar-panel-enter");
    void nextPanel.offsetWidth; // force layout before starting slide-in transition
    nextPanel.classList.remove("sidebar-panel-enter");
    nextPanel.classList.add("sidebar-panel-enter-active");

    setTimeout(() => {
      if (gen !== sidebarAnimGen) return;
      for (const p of allPanels) {
        p.classList.remove("sidebar-panel-under", "sidebar-panel-enter", "sidebar-panel-enter-active");
        p.hidden = (p !== nextPanel);
      }
    }, 300);
  }

  function syncMainPane() {
    const activeChatEl = $("active-chat");
    const wasChatVisible = !!(activeChatEl && !activeChatEl.hidden);
    const searchPane = $("search-pane");
    const emailPane = $("email-pane");
    const socialPane = $("social-pane");
    const calendarPane = $("calendar-pane");
    const locationPane = $("location-pane");
    const showSearch = navTab === "search";
    const showEmail = navTab === "email";
    const showSocial = navTab === "social";
    const showCalendar = navTab === "calendar";
    const showLocation = navTab === "location";
    const showSpecial = showSearch || showEmail || showSocial || showCalendar || showLocation;

    // Save current chat scroll position BEFORE hiding #active-chat (display:none resets scrollTop!)
    if (wasChatVisible && showSpecial && activeConvId) {
      saveChatScrollPos(activeConvId);
    }

    if (searchPane) searchPane.hidden = !showSearch;
    if (emailPane) emailPane.hidden = !showEmail;
    if (socialPane) socialPane.hidden = !showSocial;
    if (calendarPane) calendarPane.hidden = !showCalendar;
    if (locationPane) locationPane.hidden = !showLocation;
    if (showSpecial) {
      $("empty-state").hidden = true;
      if (activeChatEl) activeChatEl.hidden = true;
    } else {
      $("empty-state").hidden = !!activeConvId;
      if (activeChatEl) activeChatEl.hidden = !activeConvId;
      if (!wasChatVisible && activeConvId) {
        restoreChatScrollPos(activeConvId);
      }
    }
  }

  function renderNavRailView() {
    document.querySelectorAll(".nav-rail-btn").forEach((b) => {
      const on = b.dataset.navTab === navTab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    const chatView = $("sidebar-chat-view");
    const callsView = $("sidebar-calls-view");
    const streamsView = $("sidebar-streams-view");
    const statusView = $("sidebar-status-view");
    const searchView = $("sidebar-search-view");
    const socialView = $("sidebar-social-view");
    const emailView = $("sidebar-email-view");
    const calView = $("sidebar-calendar-view");
    const locView = $("sidebar-location-view");
    const csView = $("sidebar-coming-soon");
    if (!chatView || !csView) return;

    const targetPanel = getSidebarPanelForTab(navTab);
    transitionSidebarPanel(targetPanel, navTab);

    syncMainPane();
    resetViewportScroll();

    if (navTab === "chat") return;
    if ((navTab === "call" || navTab === "video") && callsView) {
      renderCallsSidebar();
      refreshCalls();
      return;
    }
    if (navTab === "streams" && streamsView) {
      renderStreamsSidebar();
      refreshStreams();
      return;
    }
    if (navTab === "search" && searchView) {
      renderSearchHistory();
      // Never focus off-screen #search-pane inputs on narrow/mobile viewports (<= 820px),
      // otherwise the browser shifts the viewport off #nav-rail and traps the user!
      if (window.innerWidth > 820) {
        const targetInp = lastSearchQuery ? $("sp-main-input") : $("sp-hero-input");
        setTimeout(() => {
          try { targetInp?.focus({ preventScroll: true }); } catch {}
        }, 60);
      }
      return;
    }
    if (navTab === "status" && statusView) {
      renderStatusSidebar();
      refreshStatuses();
      return;
    }
    if (navTab === "social" && socialView) {
      renderSocialSidebar();
      renderSocialStage();
      refreshSocial();
      return;
    }
    if (navTab === "email" && emailView) {
      renderEmailSidebar();
      renderEmailReader();
      refreshEmailAccounts();
      return;
    }
    if (navTab === "calendar" && calView) {
      renderCalendarSidebar();
      renderCalendarStage();
      refreshCalendars();
      return;
    }
    if (navTab === "location" && locView) {
      ensureLocationMap();
      setTimeout(() => {
        locationMap?.resize();
        renderLocationUI(true);
      }, 30);
      refreshLocations(true);
      return;
    }
    const meta = NAV_TAB_META[navTab];
    if (meta) {
      $("nav-cs-icon").innerHTML = meta.svg;
      $("nav-cs-title").textContent = I18N.t(meta.titleKey);
      $("nav-cs-desc").textContent = I18N.t(meta.descKey);
    }
  }

  function setNavTab(tab) {
    navTab = tab || "chat";
    // On mobile, switching top-level nav rail tabs returns to the rail + sliding submenu
    if (window.innerWidth <= 820) {
      $("app-view")?.classList.remove("in-chat");
    }
    renderNavRailView();
  }

  document.querySelectorAll(".nav-rail-btn").forEach((btn) => {
    btn.addEventListener("click", () => setNavTab(btn.dataset.navTab));
  });
  $("btn-back-to-chat")?.addEventListener("click", () => setNavTab("chat"));

  // --- 24h Ephemeral Status Feature (Text, Photos, Videos · max 10 active) ---
  function buildStatusRingSVG(count, unviewed) {
    if (!count || count <= 0) return "";
    const n = Math.min(count, 10);
    const r = 23;
    const circ = 2 * Math.PI * r;
    let dashAttr = "";
    if (n > 1) {
      const gap = 4.5;
      const seg = Math.max(4, (circ - n * gap) / n);
      dashAttr = `stroke-dasharray="${seg.toFixed(2)} ${gap.toFixed(2)}"`;
    }
    return `<svg class="status-ring-svg ${unviewed ? "unviewed" : "viewed"}" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="${r}" ${dashAttr}/></svg>`;
  }

  function formatStatusExpiry(expiresAt) {
    const msLeft = new Date(expiresAt).getTime() - Date.now();
    if (msLeft <= 0) return I18N.t("statusExpiresSoon");
    const hrs = Math.floor(msLeft / 3600000);
    if (hrs < 1) return I18N.t("statusExpiresSoon");
    return I18N.t("statusExpiresIn").replace("{h}", String(hrs));
  }

  function formatStatusCountLabel(n) {
    return n === 1
      ? I18N.t("statusUpdatesOne")
      : I18N.t("statusUpdatesMany").replace("{n}", String(n));
  }

  function formatStatusViews(n) {
    return n === 1
      ? I18N.t("statusViewsOne")
      : I18N.t("statusViewsMany").replace("{n}", String(n));
  }

  function updateRailStatusDot() {
    const dot = $("rail-status-dot");
    if (!dot) return;
    const hasUnviewed = (statusState.groups || []).some((g) => g.hasUnviewed);
    dot.hidden = !hasUnviewed;
  }

  async function refreshStatuses() {
    if (!me) return;
    try {
      const res = await api("/api/statuses");
      statusState = {
        myStatuses: res.myStatuses || [],
        groups: res.groups || [],
        maxPerUser: res.maxPerUser || 10,
        ttlHours: res.ttlHours || 24,
      };
      updateRailStatusDot();
      renderStatusSidebar();
      if (statusViewer) {
        // Refresh view count in open viewer if watching own status
        const curList = statusViewer.lists[statusViewer.listIdx];
        if (curList?.isMine) {
          const curItem = curList.statuses[statusViewer.itemIdx];
          const updated = statusState.myStatuses.find((s) => s.id === curItem?.id);
          if (updated && $("sv-views")) {
            curItem.viewCount = updated.viewCount || 0;
            $("sv-views").textContent = formatStatusViews(curItem.viewCount);
          }
        }
      }
    } catch {}
  }

  function renderStatusSidebar() {
    const myCard = $("status-my-card");
    if (!myCard || !me) return;
    const myList = statusState.myStatuses || [];
    const maxN = statusState.maxPerUser || 10;

    const quotaPill = $("status-quota-pill");
    if (quotaPill) quotaPill.textContent = `${myList.length} / ${maxN}`;

    // My Avatar + segmented ring (if active) + "+" badge
    const wrap = $("status-my-avatar-wrap");
    wrap.querySelectorAll(".status-ring-svg").forEach((el) => el.remove());
    if (myList.length > 0) {
      wrap.insertAdjacentHTML("afterbegin", buildStatusRingSVG(myList.length, true));
    }
    renderAvatar($("status-my-avatar"), me, false);

    const plusBtn = $("btn-add-status-plus");
    if (plusBtn) {
      plusBtn.disabled = myList.length >= maxN;
      plusBtn.title = myList.length >= maxN ? I18N.t("statusLimitReached") : I18N.t("statusAdd");
    }

    const sub = $("status-my-sub");
    if (myList.length === 0) {
      sub.textContent = I18N.t("statusTapToAdd");
    } else {
      const latest = myList[myList.length - 1];
      sub.textContent = `${formatStatusCountLabel(myList.length)} · ${fmtClock(latest.createdAt)}`;
    }

    // Other avatars who currently have an active 24h status
    const listEl = $("status-list");
    listEl.innerHTML = "";
    const groups = statusState.groups || [];
    if (!groups.length) {
      listEl.innerHTML = `<div class="list-empty">${escapeHtml(I18N.t("statusNoOthers"))}</div>`;
      return;
    }

    const recent = groups.filter((g) => g.hasUnviewed);
    const viewed = groups.filter((g) => !g.hasUnviewed);

    const appendSection = (labelKey, arr) => {
      if (!arr.length) return;
      const hdr = document.createElement("div");
      hdr.className = "list-section-label";
      hdr.textContent = I18N.t(labelKey);
      listEl.appendChild(hdr);

      for (const grp of arr) {
        const latest = grp.statuses[grp.statuses.length - 1];
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "status-user-row";

        let thumbHtml = "";
        if (latest.kind === "image" && latest.mediaUrl) {
          thumbHtml = `<div class="status-mini-thumb"><img src="${escapeHtml(latest.mediaUrl)}" alt="" /></div>`;
        } else if (latest.kind === "video") {
          thumbHtml = `<div class="status-mini-thumb bg-midnight">🎬</div>`;
        } else {
          const bgCls = /^bg-[a-z]+$/.test("bg-" + (latest.bg || "emerald")) ? "bg-" + (latest.bg || "emerald") : "bg-emerald";
          thumbHtml = `<div class="status-mini-thumb ${bgCls}">Aa</div>`;
        }

        btn.innerHTML = `
          <div class="status-avatar-wrap">
            ${buildStatusRingSVG(grp.statuses.length, grp.hasUnviewed)}
            <div class="avatar md"></div>
          </div>
          <div class="status-row-body">
            <strong>${escapeHtml(grp.user.nickname)}</strong>
            <span class="muted">${escapeHtml(formatStatusCountLabel(grp.statuses.length))} · ${escapeHtml(fmtClock(grp.latestAt))}</span>
          </div>
          ${thumbHtml}
        `;
        renderAvatar(btn.querySelector(".avatar"), grp.user, false);
        btn.addEventListener("click", () => openStatusViewerForUser(grp.user.id));
        listEl.appendChild(btn);
      }
    };

    appendSection("statusRecent", recent);
    appendSection("statusViewed", viewed);
  }

  $("btn-add-status-plus")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openStatusComposer();
  });
  $("status-my-card")?.addEventListener("click", () => {
    if ((statusState.myStatuses || []).length > 0) {
      openStatusViewerForMine();
    } else {
      openStatusComposer();
    }
  });
  $("status-my-card")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      $("status-my-card").click();
    }
  });

  // --- Add Status Composer ---
  function clearStatusComposeMedia() {
    statusComposeFile = null;
    if (statusComposePreviewUrl) {
      try { URL.revokeObjectURL(statusComposePreviewUrl); } catch {}
      statusComposePreviewUrl = "";
    }
    const prev = $("status-media-preview");
    if (prev) {
      prev.innerHTML = "";
      prev.hidden = true;
    }
    const ph = $("status-media-placeholder");
    if (ph) ph.hidden = false;
    const inp = $("status-media-input");
    if (inp) inp.value = "";
  }

  function setStatusComposeMode(mode) {
    statusComposeMode = mode === "media" ? "media" : "text";
    document.querySelectorAll(".status-mode-btn").forEach((b) => {
      const on = b.dataset.statusMode === statusComposeMode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    $("status-text-pane").hidden = statusComposeMode !== "text";
    $("status-media-pane").hidden = statusComposeMode !== "media";
    showErr($("status-compose-err"), "");
  }

  function setStatusComposeBg(bg) {
    statusComposeBg = bg || "emerald";
    const stage = $("status-text-stage");
    stage.className = "status-text-stage bg-" + statusComposeBg;
    document.querySelectorAll(".status-bg-swatch").forEach((s) => {
      s.classList.toggle("active", s.dataset.statusBg === statusComposeBg);
    });
  }

  function attachStatusMediaFile(file) {
    if (!file) return;
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
      showErr($("status-compose-err"), "Please choose an image or video file.");
      return;
    }
    if (file.size > 32 * 1024 * 1024) {
      showErr($("status-compose-err"), "File exceeds 32 MiB limit.");
      return;
    }
    clearStatusComposeMedia();
    statusComposeFile = file;
    statusComposePreviewUrl = URL.createObjectURL(file);
    const prev = $("status-media-preview");
    if (file.type.startsWith("video/")) {
      prev.innerHTML = `<video src="${statusComposePreviewUrl}" controls muted playsinline></video>`;
    } else {
      prev.innerHTML = `<img src="${statusComposePreviewUrl}" alt="Status preview" />`;
    }
    prev.hidden = false;
    $("status-media-placeholder").hidden = true;
    showErr($("status-compose-err"), "");
  }

  function openStatusComposer() {
    const count = (statusState.myStatuses || []).length;
    const maxN = statusState.maxPerUser || 10;
    if (count >= maxN) {
      showToast(I18N.t("statusLimitReached"));
      return;
    }
    $("status-text-input").value = "";
    $("status-caption-input").value = "";
    clearStatusComposeMedia();
    setStatusComposeMode("text");
    setStatusComposeBg("emerald");
    $("status-compose-quota").textContent = I18N.t("statusActiveCount")
      .replace("{n}", String(count))
      .replace("{max}", String(maxN));
    showErr($("status-compose-err"), "");
    $("status-compose-dialog").showModal();
    setTimeout(() => $("status-text-input")?.focus(), 40);
  }

  document.querySelectorAll(".status-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => setStatusComposeMode(btn.dataset.statusMode));
  });
  document.querySelectorAll(".status-bg-swatch").forEach((btn) => {
    btn.addEventListener("click", () => setStatusComposeBg(btn.dataset.statusBg));
  });
  $("btn-status-pick-file")?.addEventListener("click", () => $("status-media-input")?.click());
  $("status-media-drop")?.addEventListener("click", () => {
    if (!statusComposeFile) $("status-media-input")?.click();
  });
  $("status-media-drop")?.addEventListener("dragover", (e) => {
    e.preventDefault();
    $("status-media-drop").classList.add("drag");
  });
  $("status-media-drop")?.addEventListener("dragleave", () => {
    $("status-media-drop").classList.remove("drag");
  });
  $("status-media-drop")?.addEventListener("drop", (e) => {
    e.preventDefault();
    $("status-media-drop").classList.remove("drag");
    const f = e.dataTransfer?.files?.[0];
    if (f) attachStatusMediaFile(f);
  });
  $("status-media-input")?.addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    if (f) attachStatusMediaFile(f);
  });

  $("status-compose-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("status-compose-err"), "");
    const btn = $("btn-status-submit");
    const origText = btn.textContent;
    try {
      if (statusComposeMode === "text") {
        const text = $("status-text-input").value.trim();
        if (!text) {
          showErr($("status-compose-err"), "Please enter status text.");
          return;
        }
        btn.disabled = true;
        btn.textContent = I18N.t("statusPosting");
        await api("/api/statuses", {
          method: "POST",
          body: JSON.stringify({ kind: "text", text, bg: statusComposeBg }),
        });
      } else {
        if (!statusComposeFile) {
          showErr($("status-compose-err"), "Please choose a photo or video.");
          return;
        }
        const kind = statusComposeFile.type.startsWith("video/") ? "video" : "image";
        const fd = new FormData();
        fd.append("kind", kind);
        fd.append("text", $("status-caption-input").value.trim());
        fd.append("file", statusComposeFile);
        btn.disabled = true;
        btn.textContent = I18N.t("statusPosting");
        await api("/api/statuses", { method: "POST", body: fd });
      }
      clearStatusComposeMedia();
      $("status-compose-dialog").close();
      await refreshStatuses();
    } catch (err) {
      showErr($("status-compose-err"), err.message || "Could not post status");
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  // --- Full-Screen Status Story Viewer ---
  function stopStatusProgressTimer() {
    if (statusViewer?.rafId) {
      cancelAnimationFrame(statusViewer.rafId);
      statusViewer.rafId = null;
    }
    if (statusViewer?.videoEl) {
      try { statusViewer.videoEl.pause(); } catch {}
    }
  }

  function closeStatusViewer() {
    stopStatusProgressTimer();
    statusViewer = null;
    const el = $("status-viewer");
    if (el) el.hidden = true;
    const content = $("sv-content");
    if (content) content.innerHTML = "";
  }

  function openStatusViewerForMine() {
    if (!statusState.myStatuses.length || !me) return;
    const lists = [{ user: me, statuses: statusState.myStatuses.slice(), isMine: true }];
    openStatusViewer(lists, 0, 0);
  }

  function openStatusViewerForUser(userId) {
    const groups = statusState.groups || [];
    const idx = groups.findIndex((g) => g.user.id === userId);
    if (idx < 0) return;
    const lists = groups.map((g) => ({ user: g.user, statuses: g.statuses.slice(), isMine: false }));
    const firstUnviewed = lists[idx].statuses.findIndex((s) => !s.viewed);
    openStatusViewer(lists, idx, firstUnviewed >= 0 ? firstUnviewed : 0);
  }

  function openStatusViewer(lists, listIdx, itemIdx) {
    stopStatusProgressTimer();
    statusViewer = {
      lists,
      listIdx,
      itemIdx,
      paused: false,
      rafId: null,
      startedAt: 0,
      elapsedMs: 0,
      durationMs: 6000,
      videoEl: null,
    };
    $("status-viewer").hidden = false;
    showCurrentStatusSlide();
  }

  function stepStatusSlide(delta) {
    if (!statusViewer) return;
    const curList = statusViewer.lists[statusViewer.listIdx];
    const nextItem = statusViewer.itemIdx + delta;
    if (nextItem >= 0 && nextItem < curList.statuses.length) {
      statusViewer.itemIdx = nextItem;
      showCurrentStatusSlide();
      return;
    }
    const nextList = statusViewer.listIdx + (delta > 0 ? 1 : -1);
    if (nextList >= 0 && nextList < statusViewer.lists.length) {
      statusViewer.listIdx = nextList;
      statusViewer.itemIdx = delta > 0 ? 0 : statusViewer.lists[nextList].statuses.length - 1;
      showCurrentStatusSlide();
      return;
    }
    if (delta > 0) closeStatusViewer();
  }

  function startStatusSlideTimer() {
    if (!statusViewer) return;
    stopStatusProgressTimer();
    const fill = document.querySelector(`#sv-progress .sv-bar[data-idx="${statusViewer.itemIdx}"] .sv-bar-fill`);
    if (statusViewer.videoEl) {
      const vid = statusViewer.videoEl;
      if (!statusViewer.paused) {
        vid.play().catch(() => {});
      }
      const tickVideo = () => {
        if (!statusViewer || statusViewer.videoEl !== vid) return;
        if (vid.duration && isFinite(vid.duration) && fill) {
          fill.style.width = `${Math.min(100, (vid.currentTime / vid.duration) * 100)}%`;
        }
        statusViewer.rafId = requestAnimationFrame(tickVideo);
      };
      statusViewer.rafId = requestAnimationFrame(tickVideo);
      return;
    }
    if (statusViewer.paused) return;
    statusViewer.startedAt = performance.now();
    const tick = (t) => {
      if (!statusViewer || statusViewer.paused) return;
      const total = statusViewer.elapsedMs + (t - statusViewer.startedAt);
      const pct = Math.min(100, (total / statusViewer.durationMs) * 100);
      if (fill) fill.style.width = `${pct}%`;
      if (total >= statusViewer.durationMs) {
        stepStatusSlide(1);
        return;
      }
      statusViewer.rafId = requestAnimationFrame(tick);
    };
    statusViewer.rafId = requestAnimationFrame(tick);
  }

  function showCurrentStatusSlide() {
    if (!statusViewer) return;
    stopStatusProgressTimer();
    const curList = statusViewer.lists[statusViewer.listIdx];
    const item = curList?.statuses?.[statusViewer.itemIdx];
    if (!item) {
      closeStatusViewer();
      return;
    }

    statusViewer.paused = false;
    statusViewer.elapsedMs = 0;
    statusViewer.durationMs = 6000;
    statusViewer.videoEl = null;
    $("sv-pause").textContent = "⏸";

    // Segmented top progress bars
    const prog = $("sv-progress");
    prog.innerHTML = curList.statuses.map((_, i) =>
      `<div class="sv-bar ${i < statusViewer.itemIdx ? "done" : ""}" data-idx="${i}"><div class="sv-bar-fill"></div></div>`
    ).join("");

    // Header
    renderAvatar($("sv-avatar"), curList.user, false);
    $("sv-name").textContent = curList.isMine ? I18N.t("statusMyStatus") : curList.user.nickname;
    $("sv-time").textContent = `${fmtClock(item.createdAt)} · ${formatStatusExpiry(item.expiresAt)}`;
    $("sv-delete").hidden = !curList.isMine;

    // Prev / Next arrow states
    $("sv-prev").disabled = statusViewer.listIdx === 0 && statusViewer.itemIdx === 0;
    $("sv-next").disabled = statusViewer.listIdx === statusViewer.lists.length - 1 && statusViewer.itemIdx === curList.statuses.length - 1;

    // Content
    const content = $("sv-content");
    content.innerHTML = "";
    const capEl = $("sv-caption");
    if (item.kind === "text") {
      const bgCls = /^bg-[a-z]+$/.test("bg-" + (item.bg || "emerald")) ? "bg-" + (item.bg || "emerald") : "bg-emerald";
      const card = document.createElement("div");
      card.className = `sv-text-card ${bgCls}`;
      card.textContent = item.text || "";
      content.appendChild(card);
      capEl.hidden = true;
      capEl.textContent = "";
    } else if (item.kind === "image") {
      const img = document.createElement("img");
      img.src = item.mediaUrl;
      img.alt = item.text || "Status photo";
      content.appendChild(img);
      capEl.hidden = !item.text;
      capEl.textContent = item.text || "";
    } else if (item.kind === "video") {
      const vid = document.createElement("video");
      vid.src = item.mediaUrl;
      vid.playsInline = true;
      vid.autoplay = true;
      vid.controls = true;
      vid.addEventListener("ended", () => {
        if (statusViewer && statusViewer.videoEl === vid) stepStatusSlide(1);
      });
      content.appendChild(vid);
      statusViewer.videoEl = vid;
      capEl.hidden = !item.text;
      capEl.textContent = item.text || "";
    }

    // Footer actions
    const viewsEl = $("sv-views");
    const addMoreBtn = $("sv-add-more");
    const replyBtn = $("sv-reply");
    if (curList.isMine) {
      viewsEl.hidden = false;
      viewsEl.textContent = formatStatusViews(item.viewCount || 0);
      addMoreBtn.hidden = (statusState.myStatuses || []).length >= (statusState.maxPerUser || 10);
      replyBtn.hidden = true;
    } else {
      viewsEl.hidden = true;
      addMoreBtn.hidden = true;
      replyBtn.hidden = false;
    }

    // Mark as viewed on server if another user's unviewed status
    if (!curList.isMine && !item.viewed) {
      item.viewed = true;
      const g = (statusState.groups || []).find((x) => x.user.id === curList.user.id);
      if (g) {
        const s = g.statuses.find((x) => x.id === item.id);
        if (s) s.viewed = true;
        g.hasUnviewed = g.statuses.some((x) => !x.viewed);
      }
      updateRailStatusDot();
      renderStatusSidebar();
      api(`/api/statuses/${encodeURIComponent(item.id)}/view`, { method: "POST" }).catch(() => {});
    }

    startStatusSlideTimer();
  }

  $("sv-close")?.addEventListener("click", closeStatusViewer);
  $("sv-backdrop")?.addEventListener("click", closeStatusViewer);
  $("sv-prev")?.addEventListener("click", () => stepStatusSlide(-1));
  $("sv-next")?.addEventListener("click", () => stepStatusSlide(1));
  $("sv-tap-left")?.addEventListener("click", () => stepStatusSlide(-1));
  $("sv-tap-right")?.addEventListener("click", () => stepStatusSlide(1));
  $("sv-pause")?.addEventListener("click", () => {
    if (!statusViewer) return;
    statusViewer.paused = !statusViewer.paused;
    $("sv-pause").textContent = statusViewer.paused ? "▶" : "⏸";
    if (statusViewer.paused) {
      if (statusViewer.videoEl) {
        try { statusViewer.videoEl.pause(); } catch {}
      } else {
        statusViewer.elapsedMs += performance.now() - statusViewer.startedAt;
      }
      if (statusViewer.rafId) {
        cancelAnimationFrame(statusViewer.rafId);
        statusViewer.rafId = null;
      }
    } else {
      startStatusSlideTimer();
    }
  });
  $("sv-delete")?.addEventListener("click", async () => {
    if (!statusViewer) return;
    const curList = statusViewer.lists[statusViewer.listIdx];
    const item = curList?.statuses?.[statusViewer.itemIdx];
    if (!curList?.isMine || !item) return;
    if (!confirm(I18N.t("statusDeleteConfirm"))) return;
    try {
      await api(`/api/statuses/${encodeURIComponent(item.id)}`, { method: "DELETE" });
      curList.statuses.splice(statusViewer.itemIdx, 1);
      await refreshStatuses();
      if (curList.statuses.length === 0) {
        closeStatusViewer();
      } else {
        statusViewer.itemIdx = Math.min(statusViewer.itemIdx, curList.statuses.length - 1);
        showCurrentStatusSlide();
      }
    } catch (err) {
      showToast(err.message || "Could not delete status");
    }
  });
  $("sv-add-more")?.addEventListener("click", () => {
    closeStatusViewer();
    openStatusComposer();
  });
  const STATUS_BG_STOPS = {
    emerald: ["#065f46", "#10b981"],
    midnight: ["#020617", "#1e293b"],
    ocean: ["#0c4a6e", "#38bdf8"],
    sunset: ["#7c2d12", "#f59e0b"],
    violet: ["#3b0764", "#c084fc"],
    crimson: ["#7f1d1d", "#fb7185"],
  };

  function renderTextStatusThumbData(text, bg) {
    try {
      const size = 144;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      const [c0, c1] = STATUS_BG_STOPS[bg] || STATUS_BG_STOPS.emerald;
      const grad = ctx.createLinearGradient(0, 0, size, size);
      grad.addColorStop(0, c0);
      grad.addColorStop(1, c1);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);

      ctx.fillStyle = "#ffffff";
      ctx.font = "700 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const words = String(text || "").trim().split(/\s+/).filter(Boolean);
      const lines = [];
      let line = "";
      for (const w of words) {
        const test = line ? line + " " + w : w;
        if (ctx.measureText(test).width > size - 22 && line) {
          lines.push(line);
          line = w;
          if (lines.length >= 4) break;
        } else {
          line = test;
        }
      }
      if (line && lines.length < 4) lines.push(line);
      const lh = 21;
      const startY = size / 2 - ((lines.length - 1) * lh) / 2;
      lines.forEach((ln, i) => ctx.fillText(ln, size / 2, startY + i * lh, size - 18));
      return canvas.toDataURL("image/jpeg", 0.82);
    } catch {
      return "";
    }
  }

  function captureMediaElementThumbData(el) {
    try {
      const sw = el.videoWidth || el.naturalWidth || 0;
      const sh = el.videoHeight || el.naturalHeight || 0;
      if (!sw || !sh) return "";
      const size = 144;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      const scale = Math.max(size / sw, size / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      ctx.drawImage(el, (size - dw) / 2, (size - dh) / 2, dw, dh);
      return canvas.toDataURL("image/jpeg", 0.78);
    } catch {
      return "";
    }
  }

  function captureStatusReplySnapshot(curList, item) {
    if (!curList || !item) return null;
    let thumbData = "";
    if (item.kind === "image") {
      const img = $("sv-content")?.querySelector("img");
      if (img) thumbData = captureMediaElementThumbData(img);
    } else if (item.kind === "video") {
      const vid = $("sv-content")?.querySelector("video");
      if (vid) thumbData = captureMediaElementThumbData(vid);
    } else {
      thumbData = renderTextStatusThumbData(item.text || "", item.bg || "emerald");
    }
    return {
      id: item.id,
      userId: curList.user.id,
      authorName: curList.user.nickname || "Status",
      kind: item.kind,
      text: String(item.text || "").slice(0, 180),
      bg: item.bg || "emerald",
      thumbData,
    };
  }

  function openStatusById(statusId, userId) {
    if (!statusId) return false;
    const myIdx = (statusState.myStatuses || []).findIndex((s) => s.id === statusId);
    if (myIdx >= 0 && me) {
      openStatusViewer([{ user: me, statuses: statusState.myStatuses.slice(), isMine: true }], 0, myIdx);
      return true;
    }
    const groups = statusState.groups || [];
    const gIdx = groups.findIndex((g) => g.user.id === userId || g.statuses.some((s) => s.id === statusId));
    if (gIdx >= 0) {
      const sIdx = groups[gIdx].statuses.findIndex((s) => s.id === statusId);
      if (sIdx >= 0) {
        const lists = groups.map((g) => ({ user: g.user, statuses: g.statuses.slice(), isMine: false }));
        openStatusViewer(lists, gIdx, sIdx);
        return true;
      }
    }
    return false;
  }

  $("sv-reply")?.addEventListener("click", async () => {
    if (!statusViewer) return;
    const curList = statusViewer.lists[statusViewer.listIdx];
    const item = curList?.statuses?.[statusViewer.itemIdx];
    const uid = curList?.user?.id;
    const snap = captureStatusReplySnapshot(curList, item);
    closeStatusViewer();
    if (uid) {
      setNavTab("chat");
      await startDMWith(uid);
      if (snap) startStatusReply(snap);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (!statusViewer) return;
    if (e.key === "Escape") closeStatusViewer();
    else if (e.key === "ArrowRight") stepStatusSlide(1);
    else if (e.key === "ArrowLeft") stepStatusSlide(-1);
    else if (e.key === " ") {
      e.preventDefault();
      $("sv-pause")?.click();
    }
  });

  $("search-input").addEventListener("input", (e) => {
    searchQuery = e.target.value;
    renderSidebar();
  });

  // --- Opening & Loading Conversations ---
  async function startDMWith(peerId) {
    try {
      const res = await api("/api/conversations/dm", {
        method: "POST",
        body: JSON.stringify({ peerId }),
      });
      const conv = res.conversation;
      const idx = conversations.findIndex((c) => c.id === conv.id);
      if (idx >= 0) conversations[idx] = conv;
      else conversations.unshift(conv);
      // Switch to All tab
      sideTab = "all";
      document.querySelector('[data-side-tab="all"]')?.click();
      await openConversation(conv.id);
    } catch (err) {
      showToast(err.message);
    }
  }

  function paintActiveHeader(conv) {
    if (!conv) return;
    const grp = isGroupConv(conv);
    activePeer = grp ? null : (conv.peer || null);
    renderConvAvatar($("peer-avatar"), conv, true);
    $("peer-name").textContent = convTitle(conv);
    if ($("peer-verified-shield")) {
      $("peer-verified-shield").hidden = grp || !activePeer?.verified;
    }
    if ($("btn-verify-peer-qr")) {
      const canVerify = !grp && !!activePeer && !activePeer.isDemo && !activePeer.verified;
      $("btn-verify-peer-qr").hidden = !canVerify;
    }
    $("peer-demo-tag").hidden = grp || !activePeer?.isDemo;
    $("peer-group-tag").hidden = !grp;
    $("peer-p2ponly-tag").hidden = !conv.p2pOnly;
    $("btn-group-info").hidden = !grp;
    if ($("btn-channel-polls")) $("btn-channel-polls").hidden = !grp;
    if ($("btn-poll")) $("btn-poll").hidden = !grp;
    updateChannelPollsBadge(conv);
    $("btn-call-audio").hidden = false;
    $("btn-call-video").hidden = false;
    $("btn-call-audio").title = grp
      ? `${I18N.t("callAudio")} (${I18N.t("callControllerRelay")})`
      : `${I18N.t("callAudio")} (${I18N.t("callDirectP2P")})`;
    $("btn-call-video").title = grp
      ? `${I18N.t("callVideo")} (${I18N.t("callControllerRelay")})`
      : `${I18N.t("callVideo")} (${I18N.t("callDirectP2P")})`;
    updateHeaderFavorite();
    updateHeaderStatus();
    updateHeaderTransport();
    updateP2POnlyBanner();
    updateGroupCallBanner();
  }

  function updateP2POnlyBanner() {
    const conv = activeConv();
    const el = $("p2p-only-banner");
    const txt = $("p2p-only-banner-text");
    if (!conv || !conv.p2pOnly) {
      el.hidden = true;
      return;
    }
    const recips = convRecipients(conv).filter((r) => !r.isDemo);
    const directCount = recips.filter((r) => P2P.isDirect(r.id)).length;
    const allLive = recips.length > 0 && directCount === recips.length;
    el.classList.toggle("live", allLive);
    if (isGroupConv(conv)) {
      txt.textContent = allLive
        ? `${I18N.t("p2pOnlyBannerLive")} (${directCount}/${recips.length} P2P)`
        : `${I18N.t("p2pOnlyBannerWait")} (${directCount}/${recips.length} P2P)`;
    } else {
      txt.textContent = allLive ? I18N.t("p2pOnlyBannerLive") : I18N.t("p2pOnlyBannerWait");
    }
    el.hidden = false;
  }

  async function openConversation(convId) {
    const conv = conversations.find((c) => c.id === convId);
    if (!conv) return;
    if (activeConvId && activeConvId !== conv.id) {
      saveChatScrollPos(activeConvId);
    }
    if (typingActive && typingConvId && typingConvId !== conv.id) {
      sendTypingSignal(false);
    }
    activeConvId = conv.id;
    activePeer = isGroupConv(conv) ? null : (conv.peer || null);
    clearComposerContext();
    hideAISparkBar();
    setEmojiOpen(false);

    $("empty-state").hidden = true;
    $("active-chat").hidden = false;
    $("app-view").classList.add("in-chat");

    paintActiveHeader(conv);
    updateTypingUI();

    // Ask notification permission softly once user opens a chat
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }

    // Attempt Direct P2P WebRTC connection(s) with online non-demo peer(s)!
    ensureP2PForConv(conv);

    // Load relay messages from server + direct P2P messages from IndexedDB, merge & decrypt!
    try {
      const [srvRes, localP2P] = await Promise.all([
        api(`/api/conversations/${encodeURIComponent(convId)}/messages`),
        DB.listP2PMessages(convId).catch(() => []),
      ]);
      const byId = new Map();
      for (const m of (srvRes.messages || [])) byId.set(m.id, m);
      for (const m of (localP2P || [])) {
        if (!byId.has(m.id)) byId.set(m.id, m);
      }
      const merged = [...byId.values()].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      for (const m of merged) {
        m.payload = await decryptEnvelope(m, conv);
      }
      messagesByConv.set(convId, merged);
      if (merged.length) conv.lastMessage = merged[merged.length - 1];
      conv.unreadCount = 0;

      // Remember last visible scroll position per chat; only scroll down if a new message arrived!
      const savedPos = chatScrollPositions[convId];
      const newestId = merged.length ? merged[merged.length - 1].id : "";
      const hasNewMsg = !!(savedPos && savedPos.lastMsgId && newestId && newestId !== savedPos.lastMsgId);
      if (savedPos && !savedPos.atBottom && !hasNewMsg) {
        renderMessages(false, { restoreScrollTop: savedPos.scrollTop });
      } else if (hasNewMsg && savedPos && !savedPos.atBottom) {
        renderMessages(true, { startScrollTop: savedPos.scrollTop });
      } else {
        renderMessages(true, { instant: true });
      }
      renderSidebar();
      markCurrentRead();
    } catch (err) {
      showToast(err.message);
    }
  }

  function markCurrentRead() {
    if (!activeConvId) return;
    const conv = activeConv();
    if (!conv) return;
    conv.unreadCount = 0;
    const ts = new Date().toISOString();
    for (const r of convRecipients(conv)) {
      if (!r.isDemo && P2P.isDirect(r.id)) {
        P2P.sendPacket(r.id, { type: "read", data: { conversationId: activeConvId, readAt: ts } });
      }
    }
    if (!conv.p2pOnly) {
      api(`/api/conversations/${encodeURIComponent(activeConvId)}/read`, { method: "POST" }).catch(() => {});
    }
  }

  $("btn-back").addEventListener("click", () => {
    if (activeConvId) saveChatScrollPos(activeConvId);
    $("app-view").classList.remove("in-chat");
    resetViewportScroll();
  });

  $("btn-header-info").addEventListener("click", () => {
    const conv = activeConv();
    if (!conv) return;
    if (isGroupConv(conv)) openGroupInfoModal();
    else openSecurityModal();
  });

  function updateHeaderStatus() {
    const conv = activeConv();
    if (!conv) return;
    const el = $("peer-status");
    const typingText = formatTypingSummary(activeConvId, false);
    if (typingText) {
      el.textContent = typingText;
      el.className = "peer-status online";
      return;
    }
    if (isGroupConv(conv)) {
      const total = (conv.members || []).length;
      const online = (conv.members || []).filter((m) => m.id === me?.id || m.online || m.isDemo).length;
      el.textContent = `${total} ${I18N.t("membersCount")} · ${online} ${I18N.t("onlineCount")}`;
      el.className = "peer-status" + (online > 1 ? " online" : "");
      return;
    }
    if (!activePeer) return;
    if (activePeer.isDemo) {
      el.textContent = activePeer.bio || I18N.t("demoMode");
      el.className = "peer-status online";
      return;
    }
    if (activePeer.online) {
      el.textContent = I18N.t("online");
      el.className = "peer-status online";
    } else {
      el.textContent = activePeer.lastSeenAt
        ? `${I18N.t("offline")} · ${fmtClock(activePeer.lastSeenAt)}`
        : I18N.t("offline");
      el.className = "peer-status";
    }
  }

  function updateHeaderTransport() {
    const conv = activeConv();
    if (!conv) return;
    const pill = $("btn-transport-pill");
    const lbl = $("tp-label");
    if (isGroupConv(conv)) {
      const recips = convRecipients(conv).filter((r) => !r.isDemo);
      const directCount = recips.filter((r) => P2P.isDirect(r.id)).length;
      if (conv.p2pOnly) {
        pill.className = directCount > 0 && directCount === recips.length ? "transport-pill direct" : "transport-pill p2ponly";
        lbl.textContent = `🛡️ ${I18N.t("p2pOnly")} (${directCount}/${recips.length})`;
      } else if (recips.length > 0 && directCount === recips.length) {
        pill.className = "transport-pill direct";
        lbl.textContent = `⚡ ${I18N.t("p2pDirect")} (${directCount}/${recips.length})`;
      } else if (directCount > 0) {
        pill.className = "transport-pill direct";
        lbl.textContent = `⚡ ${directCount}/${recips.length} P2P`;
      } else {
        pill.className = "transport-pill relay";
        lbl.textContent = I18N.t("relayMode");
      }
      return;
    }
    if (!activePeer) return;
    if (activePeer.isDemo && !conv.p2pOnly) {
      pill.className = "transport-pill demo";
      lbl.textContent = I18N.t("demoMode");
      return;
    }
    const st = P2P.getState(activePeer.id);
    if (st === "direct") {
      pill.className = "transport-pill direct";
      lbl.textContent = conv.p2pOnly ? `🛡️⚡ ${I18N.t("p2pOnly")}` : ("⚡ " + I18N.t("p2pDirect"));
    } else if (conv.p2pOnly) {
      pill.className = "transport-pill p2ponly";
      lbl.textContent = "🛡️ " + I18N.t("p2pOnly");
    } else if (st === "connecting" && activePeer.online) {
      pill.className = "transport-pill connecting";
      lbl.textContent = I18N.t("p2pConnecting");
    } else {
      pill.className = "transport-pill relay";
      lbl.textContent = I18N.t("relayMode");
    }
  }

  // --- Per-Member Delivery Status Visualization (Server → User Device → Seen) ---
  function normalizeMessageReceipts(msg, conv) {
    const recips = convRecipients(conv);
    const byUid = new Map();
    for (const r of (msg.receipts || [])) byUid.set(r.userId, r);
    const out = [];
    for (const m of recips) {
      const existing = byUid.get(m.id);
      if (existing) {
        out.push(existing);
      } else {
        out.push({
          userId: m.id,
          nickname: m.nickname,
          hasPhoto: !!m.hasPhoto,
          photoUpdatedAt: m.photoUpdatedAt || "",
          serverAt: msg.transport === "relay" ? msg.createdAt : "",
          deliveredAt: "",
          deliveredVia: "",
          seenAt: "",
        });
      }
    }
    return out;
  }

  function receiptStage(r) {
    if (r.seenAt) return "seen";
    if (r.deliveredAt) return "device";
    if (r.serverAt) return "server";
    return "queued";
  }

  function buildDeliveryVisualization(msg, conv) {
    const receipts = normalizeMessageReceipts(msg, conv);
    if (!receipts.length) return null;

    const wrap = document.createElement("div");
    const isExpanded = expandedDeliveryMsgIds.has(msg.id);
    wrap.className = "delivery-wrap" + (isExpanded ? " expanded" : "");

    // Compact Mini-Avatar Ring Strip
    const strip = document.createElement("button");
    strip.type = "button";
    strip.className = "delivery-strip";
    strip.title = I18N.t("deliveryTitle");

    const avatars = document.createElement("div");
    avatars.className = "deliv-avatars";

    let seenCount = 0;
    let deviceCount = 0;
    let serverCount = 0;
    let queuedCount = 0;

    for (const r of receipts) {
      const st = receiptStage(r);
      if (st === "seen") seenCount++;
      else if (st === "device") deviceCount++;
      else if (st === "server") serverCount++;
      else queuedCount++;

      const chip = document.createElement("span");
      chip.className = `deliv-chip stage-${st}`;
      chip.style.background = avatarBg(r.userId || r.nickname);
      const badgeChar = st === "seen" ? "✓✓"
        : st === "device" ? (r.deliveredVia === "p2p" ? "⚡" : "📱")
        : st === "server" ? "☁"
        : "⏳";
      const stageLabel = st === "seen" ? `${I18N.t("stageSeen")} ${fmtClock(r.seenAt)}`
        : st === "device" ? `${I18N.t("stageDevice")} (${r.deliveredVia === "p2p" ? "P2P" : "Relay"}) ${fmtClock(r.deliveredAt)}`
        : st === "server" ? `${I18N.t("stageServer")} ${fmtClock(r.serverAt)}`
        : I18N.t("stageQueued");
      chip.title = `${r.nickname}: ${stageLabel}`;

      if (r.hasPhoto) {
        const img = document.createElement("img");
        const v = r.photoUpdatedAt ? `?v=${encodeURIComponent(r.photoUpdatedAt)}` : "";
        img.src = `/api/photos/${encodeURIComponent(r.userId)}${v}`;
        img.alt = r.nickname || "";
        chip.appendChild(img);
      } else {
        chip.textContent = initials(r.nickname);
      }
      const bdg = document.createElement("span");
      bdg.className = "deliv-badge";
      bdg.textContent = badgeChar;
      chip.appendChild(bdg);
      avatars.appendChild(chip);
    }

    const total = receipts.length;
    const parts = [];
    if (seenCount === total) parts.push(`${seenCount}/${total} ${I18N.t("stageSeen").toLowerCase()} ✓✓`);
    else {
      if (seenCount) parts.push(`${seenCount} ${I18N.t("stageSeen").toLowerCase()}`);
      if (deviceCount) parts.push(`${deviceCount} ${I18N.t("stageDevice").toLowerCase()}`);
      if (serverCount) parts.push(`${serverCount} ${I18N.t("stageServer").toLowerCase()}`);
      if (queuedCount) parts.push(`⏳ ${queuedCount} P2P`);
    }

    const summary = document.createElement("span");
    summary.className = "deliv-summary";
    summary.innerHTML = `<span>${escapeHtml(parts.join(" · "))}</span><span class="chev">▾</span>`;

    strip.append(avatars, summary);
    strip.addEventListener("click", () => {
      if (expandedDeliveryMsgIds.has(msg.id)) expandedDeliveryMsgIds.delete(msg.id);
      else expandedDeliveryMsgIds.add(msg.id);
      renderMessages(false);
    });
    wrap.appendChild(strip);

    // Expandable 3-Stage Per-Member Timeline Card (Server ━━━ User Device ━━━ Seen)
    if (isExpanded) {
      const card = document.createElement("div");
      card.className = "delivery-card";
      card.innerHTML = `
        <div class="delivery-card-head">
          <span>${escapeHtml(I18N.t("deliveryTitle"))}</span>
          <span>${seenCount}/${total} ${escapeHtml(I18N.t("stageSeen"))}</span>
        </div>
      `;

      for (const r of receipts) {
        const st = receiptStage(r);
        const row = document.createElement("div");
        row.className = "deliv-member-row";

        const viaClass = st === "queued" ? "queued" : (r.deliveredVia === "p2p" ? "p2p" : "");
        const viaText = st === "queued"
          ? "⏳ " + I18N.t("waitingP2P")
          : r.deliveredVia === "p2p"
            ? "⚡ " + I18N.t("viaP2P")
            : r.serverAt
              ? "☁ " + I18N.t("viaRelay")
              : I18N.t("notYet");

        const serverBypassed = !r.serverAt && (r.deliveredVia === "p2p" || conv.p2pOnly);
        const serverDone = !!r.serverAt;
        const deviceDone = !!r.deliveredAt;
        const seenDone = !!r.seenAt;

        const top = document.createElement("div");
        top.className = "deliv-member-top";
        top.innerHTML = `
          <div class="deliv-member-who">
            <span class="deliv-chip stage-${st}" style="width:20px;height:20px;font-size:.58rem;background:${avatarBg(r.userId || r.nickname)}">${escapeHtml(initials(r.nickname))}</span>
            <strong>${escapeHtml(r.nickname)}</strong>
          </div>
          <span class="deliv-via-pill ${viaClass}">${escapeHtml(viaText)}</span>
        `;
        if (r.hasPhoto) {
          const av = top.querySelector(".deliv-chip");
          av.innerHTML = `<img src="/api/photos/${encodeURIComponent(r.userId)}${r.photoUpdatedAt ? `?v=${encodeURIComponent(r.photoUpdatedAt)}` : ""}" alt="" />`;
        }

        const stepper = document.createElement("div");
        stepper.className = "deliv-stepper";
        stepper.innerHTML = `
          <div class="deliv-step ${serverBypassed ? "bypassed" : (serverDone ? "done" : "")}">
            <span class="deliv-step-ico">${serverBypassed ? "🛡️" : "☁️"}</span>
            <span class="deliv-step-lbl">${escapeHtml(I18N.t("stageServer"))}</span>
            <span class="deliv-step-time">${serverBypassed ? "Bypassed" : (serverDone ? fmtClock(r.serverAt) : "—")}</span>
          </div>
          <div class="deliv-line ${deviceDone ? "done" : ""}"></div>
          <div class="deliv-step ${deviceDone ? "done" : ""}">
            <span class="deliv-step-ico">${r.deliveredVia === "p2p" ? "⚡" : "📱"}</span>
            <span class="deliv-step-lbl">${escapeHtml(I18N.t("stageDevice"))}</span>
            <span class="deliv-step-time">${deviceDone ? fmtClock(r.deliveredAt) : (st === "queued" ? "Queued" : "—")}</span>
          </div>
          <div class="deliv-line ${seenDone ? "done" : ""}"></div>
          <div class="deliv-step ${seenDone ? "done seen" : ""}">
            <span class="deliv-step-ico">👁️</span>
            <span class="deliv-step-lbl">${escapeHtml(I18N.t("stageSeen"))}</span>
            <span class="deliv-step-time">${seenDone ? fmtClock(r.seenAt) : "—"}</span>
          </div>
        `;

        row.append(top, stepper);
        card.appendChild(row);
      }

      wrap.appendChild(card);
    }

    return wrap;
  }

  // --- Rendering Messages ---
  function renderMessages(scrollBottom, opts = {}) {
    const sc = $("messages-scroll");
    const listEl = $("messages-list");
    const prevScrollTop = sc ? sc.scrollTop : 0;
    const prevMaxScroll = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight) : 0;
    const wasNearBottom = sc ? (chatAutoFollowBottom || (prevMaxScroll - prevScrollTop) <= 110) : true;
    const conv = activeConv();
    if (!conv) {
      listEl.innerHTML = "";
      return;
    }
    const grp = isGroupConv(conv);
    const msgs = messagesByConv.get(activeConvId) || [];
    const readCutoff = peerReadAt.get(activeConvId);
    const frag = document.createDocumentFragment();
    let lastDay = "";

    for (const m of msgs) {
      const dayKey = new Date(m.createdAt).toDateString();
      if (dayKey !== lastDay) {
        lastDay = dayKey;
        const sep = document.createElement("div");
        sep.className = "date-sep";
        sep.textContent = fmtDateSep(m.createdAt);
        frag.appendChild(sep);
      }

      const mine = m.senderId === me.id;
      const row = document.createElement("div");
      row.className = `msg-row ${mine ? "out" : "in"}`;
      row.dataset.msgId = m.id;

      // Floating action bar (non-deleted messages)
      if (!m.deleted) {
        const actions = document.createElement("div");
        actions.className = "msg-actions";
        for (const em of QUICK_REACTIONS) {
          const rb = document.createElement("button");
          rb.type = "button";
          rb.className = "act-btn";
          rb.textContent = em;
          rb.addEventListener("click", () => toggleReaction(m, em));
          actions.appendChild(rb);
        }
        const replyBtn = document.createElement("button");
        replyBtn.type = "button";
        replyBtn.className = "act-btn";
        replyBtn.title = I18N.t("reply");
        replyBtn.textContent = "↩";
        replyBtn.addEventListener("click", () => startReply(m));
        actions.appendChild(replyBtn);

        if (m.payload?.text) {
          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "act-btn";
          copyBtn.title = I18N.t("copy");
          copyBtn.textContent = "📋";
          copyBtn.addEventListener("click", () => {
            navigator.clipboard?.writeText(m.payload.text).catch(() => {});
            showToast(I18N.t("copied"));
          });
          actions.appendChild(copyBtn);
        }
        if (mine && (m.payload?.kind === "text" || m.kind === "text")) {
          const editBtn = document.createElement("button");
          editBtn.type = "button";
          editBtn.className = "act-btn";
          editBtn.title = I18N.t("edit");
          editBtn.textContent = "✏️";
          editBtn.addEventListener("click", () => startEdit(m));
          actions.appendChild(editBtn);
        }
        if (mine) {
          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "act-btn";
          delBtn.title = I18N.t("del");
          delBtn.textContent = "🗑️";
          delBtn.addEventListener("click", () => deleteMessage(m));
          actions.appendChild(delBtn);
        }
        row.appendChild(actions);
      }

      // Bubble
      const isBombDetonated = !!(m.timebombDetonated || m.payload?.timebombDetonated || detonatedBombIds.has(m.id));
      const tbState = (!m.deleted && !isBombDetonated) ? computeTimebombState(m, conv) : null;
      const bubble = document.createElement("div");
      bubble.className = "msg-bubble"
        + (m.deleted || isBombDetonated ? " deleted" : "")
        + (tbState ? " is-timebomb" : "")
        + (tbState?.armed ? " is-armed" : "")
        + (tbState?.armed && tbState.remainingMs <= 3000 ? " is-critical" : "");

      if (m.deleted || isBombDetonated) {
        bubble.textContent = isBombDetonated ? "💥 Message self-destructed" : I18N.t("deletedMessage");
      } else {
        // Group incoming sender label
        if (grp && !mine) {
          const who = lookupPerson(conv, m.senderId);
          const sn = document.createElement("div");
          sn.className = "msg-sender-name";
          sn.style.color = senderColor(m.senderId);
          const senderVerified = !!(who?.verified || findContact(m.senderId)?.verified);
          sn.innerHTML = escapeHtml(m.senderName || who.nickname) + verifiedShieldHtml(senderVerified, true);
          bubble.appendChild(sn);
        }

        const p = m.payload || { kind: m.kind, text: "" };
        // Status reply preview card (E2EE snapshot with thumbnail)
        if (p.statusReply && (p.statusReply.id || p.statusReply.text || p.statusReply.thumbData)) {
          const sr = p.statusReply;
          const author = sr.authorName || lookupPerson(conv, sr.userId)?.nickname || I18N.t("navStatus");
          const snippet = sr.text || (sr.kind === "video" ? "🎬 " + I18N.t("video") : "📷 " + I18N.t("photo"));
          const card = document.createElement("button");
          card.type = "button";
          card.className = "msg-status-reply";
          let thumbHtml = "";
          if (sr.thumbData && /^data:image\//i.test(sr.thumbData)) {
            thumbHtml = `<div class="msr-thumb"><img src="${sr.thumbData}" alt="" />${sr.kind === "video" ? '<span class="msr-play">▶</span>' : ""}</div>`;
          } else if (sr.kind === "video") {
            thumbHtml = `<div class="msr-thumb bg-midnight">🎬</div>`;
          } else if (sr.kind === "image") {
            thumbHtml = `<div class="msr-thumb bg-midnight">🖼️</div>`;
          } else {
            const bgCls = /^bg-[a-z]+$/.test("bg-" + (sr.bg || "emerald")) ? "bg-" + (sr.bg || "emerald") : "bg-emerald";
            thumbHtml = `<div class="msr-thumb ${bgCls}">Aa</div>`;
          }
          card.innerHTML = `
            <div class="msr-body">
              <span class="msr-kicker">◎ ${escapeHtml(I18N.t("statusReplyLabel").replace("{name}", author))}</span>
              <span class="msr-text">${escapeHtml(snippet)}</span>
            </div>
            ${thumbHtml}
          `;
          card.addEventListener("click", () => {
            if (!openStatusById(sr.id, sr.userId)) {
              if (sr.thumbData && /^data:image\//i.test(sr.thumbData)) {
                openLightbox(sr.thumbData, "status-preview.jpg");
              } else {
                showToast(I18N.t("statusExpiredNote"));
              }
            }
          });
          bubble.appendChild(card);
        }

        // Reply quote
        const replyId = p.replyTo || m.replyTo;
        if (replyId) {
          const ref = msgs.find((x) => x.id === replyId);
          if (ref) {
            const refAuthor = ref.senderId === me.id ? me.nickname : lookupPerson(conv, ref.senderId).nickname;
            const q = document.createElement("button");
            q.type = "button";
            q.className = "msg-reply-quote";
            q.innerHTML = `<strong>${escapeHtml(refAuthor)}</strong><span>${escapeHtml(previewText(ref))}</span>`;
            q.addEventListener("click", () => jumpToMessage(ref.id));
            bubble.appendChild(q);
          }
        }

        const pol = effectiveMediaPolicy(m);
        const mediaExpired = !m.mediaGone && isMessageMediaExpired(m);
        if (mediaExpired) {
          destroyMessageAttachmentLocally(m);
        }

        if (m.mediaGone || mediaExpired) {
          const goneEl = document.createElement("div");
          goneEl.className = "msg-gone";
          goneEl.innerHTML = `
            <span class="msg-gone-icon" aria-label="${escapeHtml(I18N.t("policyGoneTitle"))}">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
            </span>
            <div class="msg-gone-text">
              <strong>${escapeHtml(I18N.t("policyGoneTitle"))}</strong>
              <span>${escapeHtml(I18N.t("policyGoneSub"))}</span>
            </div>
          `;
          bubble.appendChild(goneEl);
        } else if (pol.maxViews > 0 && m.mediaId) {
          const remaining = Math.max(0, pol.maxViews - pol.viewsUsed);
          const kindIcon = p.kind === "image" ? "🖼️" : (p.kind === "video" ? "🎬" : (p.kind === "voice" ? "🎙️" : "📎"));
          const kindLabel = p.kind === "image" ? I18N.t("photo") : (p.kind === "video" ? I18N.t("video") : (p.kind === "voice" ? I18N.t("voiceNote") : (p.fileName || I18N.t("file"))));
          const card = document.createElement("button");
          card.type = "button";
          card.className = "msg-ephem-card";
          const subTxt = mine
            ? I18N.t("policySentViews").replace("{used}", String(pol.viewsUsed)).replace("{max}", String(pol.maxViews))
            : `${I18N.t("policyViewsLeft").replace("{n}", String(remaining))} · ${I18N.t("policyTapToView")}`;
          card.innerHTML = `
            <span class="msg-ephem-orb">${kindIcon}</span>
            <div class="msg-ephem-body">
              <strong>${escapeHtml(kindLabel)}</strong>
              <span>👁️ ${escapeHtml(subTxt)}${pol.ttl ? " · ⏳ " + escapeHtml(formatPolicyTtlLabel(pol.ttl)) : ""}</span>
            </div>
          `;
          card.addEventListener("click", () => openEphemeralAttachment(m, p, conv));
          bubble.appendChild(card);
        } else if (p.kind === "image" && m.mediaId) {
          const img = document.createElement("img");
          img.className = "msg-img";
          img.alt = p.caption || p.fileName || "Photo";
          bubble.appendChild(img);
          resolveMediaUrl(m, conv).then((url) => {
            if (!url) return;
            img.src = url;
            img.addEventListener("click", () => openLightbox(url, p.fileName || "photo.png"));
          });
          if (p.caption) {
            const cap = document.createElement("div");
            cap.className = "msg-caption";
            cap.innerHTML = formatRichText(p.caption);
            bubble.appendChild(cap);
          }
          appendMediaPolicyBadges(bubble, pol);
        } else if (p.kind === "video" && m.mediaId) {
          const vid = document.createElement("video");
          vid.className = "msg-video";
          vid.controls = true;
          vid.playsInline = true;
          bubble.appendChild(vid);
          resolveMediaUrl(m, conv).then((url) => {
            if (url) vid.src = url;
          });
          if (p.caption) {
            const cap = document.createElement("div");
            cap.className = "msg-caption";
            cap.innerHTML = formatRichText(p.caption);
            bubble.appendChild(cap);
          }
          appendMediaPolicyBadges(bubble, pol);
        } else if (p.kind === "voice" && m.mediaId) {
          bubble.appendChild(buildVoicePlayer(m, p, conv));
          appendMediaPolicyBadges(bubble, pol);
        } else if (p.kind === "file" && m.mediaId) {
          bubble.appendChild(buildFileCard(m, p, conv));
          appendMediaPolicyBadges(bubble, pol);
        } else if (p.kind === "poll" && p.poll) {
          bubble.appendChild(buildPollCard(m, p, conv));
        } else {
          const txt = document.createElement("div");
          txt.className = "msg-text";
          txt.innerHTML = formatRichText(p.text || "");
          bubble.appendChild(txt);
          if (p.linkPreview && p.linkPreview.url) {
            bubble.appendChild(buildLinkPreviewCard(p.linkPreview));
          } else {
            const msgUrl = extractFirstURL(p.text || "");
            if (msgUrl) {
              if (linkPreviewCache.has(msgUrl)) {
                const cachedPrev = linkPreviewCache.get(msgUrl);
                if (cachedPrev) bubble.appendChild(buildLinkPreviewCard(cachedPrev));
              } else {
                const ytId = parseYouTubeId(msgUrl);
                if (ytId) {
                  bubble.appendChild(buildLinkPreviewCard({
                    url: msgUrl,
                    kind: "youtube",
                    videoId: ytId,
                    siteName: "YouTube",
                    domain: "youtube.com",
                    title: I18N.t("fetchingPreview"),
                  }));
                }
                if (!conv.p2pOnly || ytId) {
                  hydrateMessageLinkPreview(msgUrl);
                }
              }
            }
          }
        }

        if (tbState) {
          const tbBar = document.createElement("div");
          tbBar.className = "timebomb-bar" + (tbState.armed ? " is-armed" : "");
          tbBar.dataset.bombMsgId = m.id;
          const pct = tbState.armed
            ? Math.max(0, Math.min(100, (tbState.remainingMs / (tbState.durationSec * 1000)) * 100))
            : 100;
          const secLeft = Math.max(0, Math.ceil(tbState.remainingMs / 1000));
          const statusTxt = tbState.armed
            ? `💣 Exploding in ${secLeft}s`
            : (tbState.totalCount > 1
              ? `💣 Armed · ${tbState.seenCount}/${tbState.totalCount} viewed`
              : `💣 Armed · waiting for view`);
          tbBar.innerHTML = `
            <div class="timebomb-bar-row">
              <span class="timebomb-status">${escapeHtml(statusTxt)}</span>
              <span class="timebomb-clock">${tbState.armed ? `${secLeft}s` : `${tbState.durationSec}s`}</span>
            </div>
            <div class="timebomb-fuse-track"><div class="timebomb-fuse-fill" style="width:${pct.toFixed(1)}%"></div></div>
          `;
          bubble.appendChild(tbBar);
        }

        // Metadata footer
        const meta = document.createElement("div");
        meta.className = "msg-meta";
        const dmRec = !grp && mine ? normalizeMessageReceipts(m, conv)[0] : null;
        const dmQueued = dmRec && receiptStage(dmRec) === "queued";
        const isRead = mine && (
          (dmRec && !!dmRec.seenAt) ||
          (!grp && readCutoff && new Date(m.createdAt) <= new Date(readCutoff))
        );
        const tpIcon = dmQueued
          ? `<span class="msg-tp-ico" title="Queued locally — waiting for peer P2P">⏳</span>`
          : m.transport === "p2p"
            ? `<span class="msg-tp-ico" title="Sent Direct P2P (bypassed controller)">⚡</span>`
            : `<span class="msg-tp-ico" title="Encrypted Relay">🔒</span>`;
        meta.innerHTML = `
          ${m.editedAt ? `<span>${escapeHtml(I18N.t("edited"))}</span>` : ""}
          <span>${fmtClock(m.createdAt)}</span>
          ${tpIcon}
          ${mine && !grp ? `<span class="msg-ticks ${isRead ? "read" : ""}">${dmQueued ? "⏳" : (isRead ? "✓✓" : (dmRec?.deliveredAt ? "✓✓" : "✓"))}</span>` : ""}
        `;
        bubble.appendChild(meta);
      }

      row.appendChild(bubble);

      // Reactions
      if (m.reactions && m.reactions.length) {
        const rWrap = document.createElement("div");
        rWrap.className = "msg-reactions";
        for (const r of m.reactions) {
          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = "react-pill" + (r.mine ? " mine" : "");
          pill.textContent = `${r.emoji} ${r.count}`;
          pill.addEventListener("click", () => toggleReaction(m, r.emoji));
          rWrap.appendChild(pill);
        }
        row.appendChild(rWrap);
      }

      // Per-member delivery status visualization under outgoing group messages & P2P-Only chats!
      if (mine && !m.deleted && (grp || conv.p2pOnly)) {
        const deliv = buildDeliveryVisualization(m, conv);
        if (deliv) row.appendChild(deliv);
      }

      frag.appendChild(row);
    }

    listEl.replaceChildren(frag);

    if (!sc) return;
    const newMaxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    if (typeof opts.restoreScrollTop === "number") {
      cancelChatScrollAnim();
      chatAutoFollowBottom = false;
      const targetTop = Math.min(Math.max(0, opts.restoreScrollTop), newMaxScroll);
      sc.scrollTop = targetTop;
      requestAnimationFrame(() => {
        const m = Math.max(0, sc.scrollHeight - sc.clientHeight);
        sc.scrollTop = Math.min(Math.max(0, opts.restoreScrollTop), m);
        saveChatScrollPos(activeConvId);
      });
    } else if (scrollBottom) {
      if (opts.instant) {
        scrollToBottom(false);
      } else {
        const startTop = typeof opts.startScrollTop === "number" ? opts.startScrollTop : prevScrollTop;
        // Restore prior scroll position first so smooth ease-out starts right where the user was
        sc.scrollTop = Math.min(Math.max(0, startTop), newMaxScroll);
        scrollToBottom(true);
      }
    } else if (wasNearBottom) {
      sc.scrollTop = newMaxScroll;
      saveChatScrollPos(activeConvId);
    } else {
      sc.scrollTop = Math.min(prevScrollTop, newMaxScroll);
      saveChatScrollPos(activeConvId);
    }
    scanAndTickTimebombs();
    updateChannelPollsBadge(conv);
    if ($("channel-polls-dialog")?.open) {
      renderChannelPollsModalList();
    }
  }

  // --- Timebomb Messages (10s self-destruct after viewed by ALL receiving members) ---
  const DETONATED_BOMBS_KEY = "onlyus:detonatedBombs";
  const detonatedBombIds = new Set();
  const explodingBombIds = new Set();
  let timebombTickTimer = null;
  try {
    const rawBombs = JSON.parse(localStorage.getItem(DETONATED_BOMBS_KEY) || "[]");
    if (Array.isArray(rawBombs)) {
      for (const id of rawBombs) {
        if (typeof id === "string" && id) detonatedBombIds.add(id);
      }
    }
  } catch {}

  function recordDetonatedBomb(msgId) {
    if (!msgId) return;
    detonatedBombIds.add(msgId);
    try {
      const arr = Array.from(detonatedBombIds).slice(-300);
      localStorage.setItem(DETONATED_BOMBS_KEY, JSON.stringify(arr));
    } catch {}
  }

  function timebombRecipientsForMessage(msg, conv) {
    if (!conv || !msg) return [];
    if (isGroupConv(conv)) {
      return (conv.members || []).filter((m) => m && m.id && m.id !== msg.senderId);
    }
    if (msg.senderId === me?.id) {
      return conv.peer?.id ? [conv.peer] : [];
    }
    return me?.id ? [{ id: me.id, nickname: me.nickname }] : [];
  }

  function computeTimebombState(msg, conv) {
    const sec = Number(msg?.payload?.timebombSec || 0);
    if (!sec || sec <= 0 || !conv || msg.deleted || msg.timebombDetonated || detonatedBombIds.has(msg.id)) {
      return null;
    }
    const recips = timebombRecipientsForMessage(msg, conv);
    const totalCount = recips.length;
    if (totalCount === 0) {
      return { armed: false, totalCount: 0, seenCount: 0, remainingMs: sec * 1000, durationSec: sec };
    }

    const byUid = new Map();
    for (const r of (msg.receipts || [])) {
      if (r?.userId && r.seenAt) byUid.set(r.userId, r.seenAt);
    }

    // If this user is a recipient and is actively viewing this conversation right now, record local seenAt immediately
    if (msg.senderId !== me?.id && me?.id && activeConvId === conv.id && document.visibilityState === "visible") {
      if (!msg._mySeenAt) msg._mySeenAt = new Date().toISOString();
      if (!byUid.has(me.id)) byUid.set(me.id, msg._mySeenAt);
    }

    // 1:1 DM fallback via peerReadAt cutoff
    const readCutoff = !isGroupConv(conv) ? peerReadAt.get(conv.id) : "";
    let seenCount = 0;
    let maxSeenMs = 0;
    for (const r of recips) {
      let ts = byUid.get(r.id) || "";
      if (!ts && !isGroupConv(conv) && msg.senderId === me?.id && readCutoff && new Date(msg.createdAt) <= new Date(readCutoff)) {
        ts = readCutoff;
      }
      if (ts) {
        seenCount++;
        const ms = new Date(ts).getTime();
        if (Number.isFinite(ms) && ms > maxSeenMs) maxSeenMs = ms;
      }
    }

    const durationMs = sec * 1000;
    if (seenCount < totalCount) {
      return { armed: false, totalCount, seenCount, remainingMs: durationMs, durationSec: sec };
    }

    // All receiving members have viewed this message!
    const nowMs = Date.now();
    if (!msg._bombLocalStartMs) {
      // If history shows it was already seen long ago (> duration + 15s grace for clock skew), detonate immediately.
      if (maxSeenMs > 0 && nowMs - maxSeenMs > durationMs + 15000) {
        msg._bombLocalStartMs = maxSeenMs;
      } else {
        msg._bombLocalStartMs = nowMs;
      }
    }
    const elapsed = Math.max(0, nowMs - msg._bombLocalStartMs);
    const remainingMs = Math.max(0, durationMs - elapsed);
    return { armed: true, totalCount, seenCount, remainingMs, durationSec: sec };
  }

  function spawnExplosionOverlay(rowEl) {
    if (!rowEl) return;
    const bubble = rowEl.querySelector(".msg-bubble");
    const host = rowEl;
    host.classList.add("is-exploding");

    const burst = document.createElement("div");
    burst.className = "explosion-burst";
    if (bubble) {
      const br = bubble.getBoundingClientRect();
      const hr = host.getBoundingClientRect();
      burst.style.left = `${br.left - hr.left}px`;
      burst.style.top = `${br.top - hr.top}px`;
      burst.style.width = `${br.width}px`;
      burst.style.height = `${br.height}px`;
      burst.style.right = "auto";
      burst.style.bottom = "auto";
    }

    burst.innerHTML = `<span class="exp-ring"></span><span class="exp-flash"></span><span class="exp-boom">💥</span>`;
    const palette = ["#fde047", "#facc15", "#fb923c", "#f97316", "#ef4444", "#ffffff"];
    const sparkCount = 14;
    for (let i = 0; i < sparkCount; i++) {
      const angle = (Math.PI * 2 * i) / sparkCount + (Math.random() - 0.5) * 0.28;
      const dist = 48 + Math.random() * 58;
      const sp = document.createElement("span");
      sp.className = "exp-spark";
      sp.style.setProperty("--dx", `${Math.round(Math.cos(angle) * dist)}px`);
      sp.style.setProperty("--dy", `${Math.round(Math.sin(angle) * dist)}px`);
      sp.style.setProperty("--rot", `${Math.round((Math.random() - 0.5) * 320)}deg`);
      sp.style.setProperty("--col", palette[i % palette.length]);
      const sz = 5 + Math.round(Math.random() * 5);
      sp.style.width = `${sz}px`;
      sp.style.height = `${sz}px`;
      burst.appendChild(sp);
    }
    host.appendChild(burst);
  }

  async function detonateTimebombMessage(convId, msg) {
    if (!msg || explodingBombIds.has(msg.id) || detonatedBombIds.has(msg.id)) return;
    explodingBombIds.add(msg.id);
    const conv = conversations.find((c) => c.id === convId);

    const rowEl = activeConvId === convId
      ? $("messages-list")?.querySelector(`.msg-row[data-msg-id="${CSS.escape(msg.id)}"]`)
      : null;

    if (rowEl) {
      spawnExplosionOverlay(rowEl);
      try { navigator.vibrate?.([25, 30, 50]); } catch {}
    }

    const finalize = async () => {
      recordDetonatedBomb(msg.id);
      msg.deleted = true;
      msg.timebombDetonated = true;
      msg.iv = "";
      msg.ciphertext = "";
      msg.mediaId = "";
      msg.payload = { kind: "text", text: "", timebombDetonated: true };

      if (conv?.lastMessage?.id === msg.id) {
        conv.lastMessage = msg;
      }

      if (msg.transport === "p2p" || conv?.p2pOnly) {
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
      } else if (conv && msg.senderId === me?.id) {
        // Sender permanently deletes relayed ciphertext from controller database too!
        api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}`, {
          method: "DELETE",
        }).catch(() => {});
      }

      explodingBombIds.delete(msg.id);
      if (activeConvId === convId) renderMessages(false);
      renderSidebar();
    };

    if (rowEl) {
      setTimeout(() => { finalize(); }, 760);
    } else {
      await finalize();
    }
  }

  function scanAndTickTimebombs() {
    let anyArmed = false;
    for (const [convId, list] of messagesByConv.entries()) {
      const conv = conversations.find((c) => c.id === convId);
      if (!conv || !Array.isArray(list)) continue;
      for (const m of list) {
        const st = computeTimebombState(m, conv);
        if (!st || !st.armed) continue;
        anyArmed = true;

        if (st.remainingMs <= 0) {
          detonateTimebombMessage(convId, m);
          continue;
        }

        // Update live countdown badge & fuse width in-place without re-rendering scroll
        if (activeConvId === convId) {
          const bar = $("messages-list")?.querySelector(`.timebomb-bar[data-bomb-msg-id="${CSS.escape(m.id)}"]`);
          if (bar) {
            const secLeft = Math.max(0, Math.ceil(st.remainingMs / 1000));
            const pct = Math.max(0, Math.min(100, (st.remainingMs / (st.durationSec * 1000)) * 100));
            const stEl = bar.querySelector(".timebomb-status");
            const clkEl = bar.querySelector(".timebomb-clock");
            const fillEl = bar.querySelector(".timebomb-fuse-fill");
            if (stEl) stEl.textContent = `💣 Exploding in ${secLeft}s`;
            if (clkEl) clkEl.textContent = `${secLeft}s`;
            if (fillEl) fillEl.style.width = `${pct.toFixed(1)}%`;
            bar.classList.add("is-armed");
            const bubble = bar.closest(".msg-bubble");
            if (bubble) {
              bubble.classList.add("is-armed");
              bubble.classList.toggle("is-critical", st.remainingMs <= 3000);
            }
          }
        }
      }
    }

    if (anyArmed && !timebombTickTimer) {
      timebombTickTimer = setInterval(scanAndTickTimebombs, 200);
    } else if (!anyArmed && timebombTickTimer) {
      clearInterval(timebombTickTimer);
      timebombTickTimer = null;
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      scanAndTickTimebombs();
    }
  });

  function buildLinkPreviewCard(lp) {
    const card = document.createElement("div");
    card.className = "msg-link-card";
    const isYT = lp.kind === "youtube" && lp.videoId && /^[A-Za-z0-9_-]{11}$/.test(lp.videoId);

    if (lp.imageData || isYT) {
      const media = document.createElement("div");
      media.className = "msg-link-media";
      if (lp.imageData) {
        const img = document.createElement("img");
        img.src = lp.imageData;
        img.alt = lp.title || lp.domain || "Link preview";
        media.appendChild(img);
      }
      if (isYT) {
        const badge = document.createElement("span");
        badge.className = "yt-corner-badge";
        badge.textContent = "▶ YouTube";
        const playBtn = document.createElement("button");
        playBtn.type = "button";
        playBtn.className = "yt-play-btn";
        playBtn.title = I18N.t("playYouTube");
        playBtn.innerHTML = `<span class="yt-play-circle">▶</span>`;
        playBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          // Privacy-enhanced YouTube embed — only contacted on explicit user click!
          media.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(lp.videoId)}?autoplay=1&rel=0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
        });
        media.append(badge, playBtn);
      } else {
        media.addEventListener("click", () => {
          window.open(lp.url, "_blank", "noopener,noreferrer");
        });
      }
      card.appendChild(media);
    }

    const info = document.createElement("a");
    info.className = "msg-link-info";
    info.href = lp.url;
    info.target = "_blank";
    info.rel = "noopener noreferrer";
    const siteText = lp.siteName || lp.domain || "";
    const descText = isYT && lp.author ? lp.author : (lp.description || "");
    info.innerHTML = `
      ${siteText ? `<span class="msg-link-site">${escapeHtml(siteText)}</span>` : ""}
      ${lp.title ? `<span class="msg-link-title">${escapeHtml(lp.title)}</span>` : ""}
      ${descText && descText !== lp.title ? `<span class="msg-link-desc">${escapeHtml(descText)}</span>` : ""}
    `;
    card.appendChild(info);
    return card;
  }

  function buildVoicePlayer(msg, p, conv) {
    const wrap = document.createElement("div");
    const player = document.createElement("div");
    player.className = "voice-player";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "voice-play-btn";
    playBtn.textContent = "▶";

    const track = document.createElement("div");
    track.className = "voice-track";
    const barBg = document.createElement("div");
    barBg.className = "voice-bar-bg";
    const barFill = document.createElement("div");
    barFill.className = "voice-bar-fill";
    barBg.appendChild(barFill);

    const sub = document.createElement("div");
    sub.className = "voice-sub";
    const durEl = document.createElement("span");
    durEl.textContent = fmtDur(p.durationMs);
    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "voice-speed";
    speedBtn.textContent = "1x";
    sub.append(durEl, speedBtn);

    track.append(barBg, sub);
    player.append(playBtn, track);
    wrap.appendChild(player);

    const audio = new Audio();
    let loaded = false;
    const speeds = [1, 1.5, 2];
    let spIdx = 0;

    speedBtn.addEventListener("click", () => {
      spIdx = (spIdx + 1) % speeds.length;
      audio.playbackRate = speeds[spIdx];
      speedBtn.textContent = speeds[spIdx] + "x";
    });

    playBtn.addEventListener("click", async () => {
      if (!loaded) {
        const url = await resolveMediaUrl(msg, conv);
        if (!url) return;
        audio.src = url;
        loaded = true;
      }
      if (audio.paused) {
        audio.play().catch(() => {});
        playBtn.textContent = "❚❚";
      } else {
        audio.pause();
        playBtn.textContent = "▶";
      }
    });

    barBg.addEventListener("click", (e) => {
      if (!audio.duration) return;
      const rect = barBg.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      audio.currentTime = pct * audio.duration;
    });

    audio.addEventListener("timeupdate", () => {
      if (audio.duration) {
        barFill.style.width = `${(audio.currentTime / audio.duration) * 100}%`;
        durEl.textContent = fmtDur((audio.duration - audio.currentTime) * 1000);
      }
    });
    audio.addEventListener("ended", () => {
      playBtn.textContent = "▶";
      barFill.style.width = "0%";
      durEl.textContent = fmtDur(p.durationMs);
    });

    if (p.transcript) {
      const tr = document.createElement("div");
      tr.className = "voice-transcript";
      tr.textContent = p.transcript;
      wrap.appendChild(tr);
    } else if (config.serverTranscribe) {
      const tBtn = document.createElement("button");
      tBtn.type = "button";
      tBtn.className = "voice-transcribe-btn";
      tBtn.textContent = "📝 " + I18N.t("transcribe");
      tBtn.addEventListener("click", async () => {
        tBtn.disabled = true;
        tBtn.textContent = I18N.t("transcribing");
        try {
          const url = await resolveMediaUrl(msg, conv);
          const blob = await fetch(url).then((r) => r.blob());
          const fd = new FormData();
          fd.append("file", blob, "voice.webm");
          const res = await api("/api/transcribe", { method: "POST", body: fd });
          p.transcript = res.text;
          renderMessages(false);
        } catch (err) {
          tBtn.disabled = false;
          tBtn.textContent = "📝 " + I18N.t("transcribe");
          showToast(err.message);
        }
      });
      wrap.appendChild(tBtn);
    }

    return wrap;
  }

  function buildFileCard(msg, p, conv) {
    const wrap = document.createElement("div");
    const card = document.createElement("div");
    card.className = "msg-file-card";
    const ext = (p.fileName || "FILE").split(".").pop().slice(0, 4);
    card.innerHTML = `
      <div class="file-badge">${escapeHtml(ext)}</div>
      <div class="file-info">
        <span class="file-name">${escapeHtml(p.fileName || "Attachment")}</span>
        <span class="file-size">${humanBytes(p.fileSize || msg.mediaSize)}</span>
      </div>
      <button type="button" class="btn ghost" style="padding:6px 10px;font-size:.78rem">⬇</button>
    `;
    card.querySelector("button").addEventListener("click", async () => {
      const url = await resolveMediaUrl(msg, conv);
      if (!url) return;
      const a = document.createElement("a");
      a.href = url;
      a.download = p.fileName || "attachment";
      a.click();
    });
    wrap.appendChild(card);
    if (p.caption) {
      const cap = document.createElement("div");
      cap.className = "msg-caption";
      cap.innerHTML = formatRichText(p.caption);
      wrap.appendChild(cap);
    }
    return wrap;
  }

  function jumpToMessage(msgId) {
    const el = document.querySelector(`.msg-row[data-msg-id="${CSS.escape(msgId)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1100);
  }

  const CHAT_SCROLL_STORAGE_KEY = "onlyus.chatScrollPos";
  let chatScrollPositions = {};
  try {
    const rawPos = localStorage.getItem(CHAT_SCROLL_STORAGE_KEY);
    if (rawPos) {
      const parsed = JSON.parse(rawPos);
      if (parsed && typeof parsed === "object") chatScrollPositions = parsed;
    }
  } catch {}
  let chatScrollSaveTimer = 0;

  function persistChatScrollPositionsNow() {
    if (chatScrollSaveTimer) {
      clearTimeout(chatScrollSaveTimer);
      chatScrollSaveTimer = 0;
    }
    try {
      const keys = Object.keys(chatScrollPositions);
      if (keys.length > 100) {
        keys.sort((a, b) => (chatScrollPositions[b]?.ts || 0) - (chatScrollPositions[a]?.ts || 0));
        for (const k of keys.slice(100)) delete chatScrollPositions[k];
      }
      localStorage.setItem(CHAT_SCROLL_STORAGE_KEY, JSON.stringify(chatScrollPositions));
    } catch {}
  }

  function schedulePersistChatScrollPositions() {
    if (chatScrollSaveTimer) return;
    chatScrollSaveTimer = setTimeout(persistChatScrollPositionsNow, 250);
  }

  function saveChatScrollPos(convId) {
    if (!convId || convId !== activeConvId) return;
    const activeChatEl = $("active-chat");
    const sc = $("messages-scroll");
    if (!activeChatEl || activeChatEl.hidden || !sc || sc.clientHeight <= 0) return;
    const msgs = messagesByConv.get(convId) || [];
    const lastMsgId = msgs.length ? msgs[msgs.length - 1].id : "";
    chatScrollPositions[convId] = {
      scrollTop: Math.max(0, Math.round(sc.scrollTop)),
      atBottom: isChatNearBottom(70),
      lastMsgId,
      ts: Date.now(),
    };
    schedulePersistChatScrollPositions();
  }

  function restoreChatScrollPos(convId) {
    if (!convId || convId !== activeConvId) return;
    const sc = $("messages-scroll");
    if (!sc) return;
    const saved = chatScrollPositions[convId];
    const msgs = messagesByConv.get(convId) || [];
    const newestId = msgs.length ? msgs[msgs.length - 1].id : "";
    const hasNew = !!(saved && saved.lastMsgId && newestId && newestId !== saved.lastMsgId);

    requestAnimationFrame(() => {
      if (activeConvId !== convId) return;
      const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
      if (hasNew) {
        if (saved && !saved.atBottom) {
          sc.scrollTop = Math.min(Math.max(0, saved.scrollTop), maxScroll);
        }
        scrollToBottom(true);
      } else if (saved && !saved.atBottom) {
        cancelChatScrollAnim();
        chatAutoFollowBottom = false;
        sc.scrollTop = Math.min(Math.max(0, saved.scrollTop), maxScroll);
      } else {
        scrollToBottom(false);
      }
    });
  }

  let chatScrollAnimId = 0;
  let chatAutoFollowBottom = true;

  function cancelChatScrollAnim() {
    if (chatScrollAnimId) {
      cancelAnimationFrame(chatScrollAnimId);
      chatScrollAnimId = 0;
    }
  }

  function isChatNearBottom(threshold = 100) {
    const sc = $("messages-scroll");
    if (!sc) return true;
    return (sc.scrollHeight - sc.clientHeight - sc.scrollTop) <= threshold;
  }

  function scrollToBottom(smooth = true) {
    const sc = $("messages-scroll");
    if (!sc) return;
    chatAutoFollowBottom = true;
    cancelChatScrollAnim();

    const prefersReduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (!smooth || prefersReduced) {
      requestAnimationFrame(() => {
        sc.scrollTop = sc.scrollHeight;
        saveChatScrollPos(activeConvId);
      });
      return;
    }

    requestAnimationFrame(() => {
      const startTop = sc.scrollTop;
      const initialTarget = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const dist = initialTarget - startTop;
      if (dist <= 2) {
        sc.scrollTop = initialTarget;
        saveChatScrollPos(activeConvId);
        return;
      }
      // Smooth cubic ease-out duration scaled naturally to scroll distance (220ms .. 420ms)
      const duration = Math.max(220, Math.min(420, 190 + Math.sqrt(Math.abs(dist)) * 9));
      const t0 = performance.now();

      function step(nowMs) {
        const target = Math.max(0, sc.scrollHeight - sc.clientHeight);
        const t = Math.min(1, (nowMs - t0) / duration);
        // Cubic ease-out: quick gentle takeoff, soft deceleration into the bottom
        const ease = 1 - Math.pow(1 - t, 3);
        sc.scrollTop = startTop + (target - startTop) * ease;
        if (t < 1) {
          chatScrollAnimId = requestAnimationFrame(step);
        } else {
          sc.scrollTop = target;
          chatScrollAnimId = 0;
          saveChatScrollPos(activeConvId);
        }
      }
      chatScrollAnimId = requestAnimationFrame(step);
    });
  }

  (() => {
    const sc = $("messages-scroll");
    const listEl = $("messages-list");
    if (sc) {
      const onUserScrollIntent = () => cancelChatScrollAnim();
      sc.addEventListener("wheel", onUserScrollIntent, { passive: true });
      sc.addEventListener("touchstart", onUserScrollIntent, { passive: true });
      sc.addEventListener("pointerdown", onUserScrollIntent, { passive: true });
      sc.addEventListener("scroll", () => {
        if (!chatScrollAnimId) {
          chatAutoFollowBottom = isChatNearBottom(90);
          saveChatScrollPos(activeConvId);
        }
      }, { passive: true });
    }
    window.addEventListener("pagehide", () => {
      saveChatScrollPos(activeConvId);
      persistChatScrollPositionsNow();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        saveChatScrollPos(activeConvId);
        persistChatScrollPositionsNow();
      }
    });
    if (listEl && typeof ResizeObserver !== "undefined") {
      let lastH = 0;
      const ro = new ResizeObserver(() => {
        const h = listEl.scrollHeight;
        if (h > lastH + 4 && chatAutoFollowBottom && activeConvId) {
          scrollToBottom(true);
        }
        lastH = h;
      });
      ro.observe(listEl);
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", () => {
        resetViewportScroll();
        if (chatAutoFollowBottom && activeConvId && navTab === "chat") {
          scrollToBottom(true);
        }
      });
    }
    window.addEventListener("resize", () => {
      resetViewportScroll();
      if (locationMap && navTab === "location") {
        locationMap.resize();
      }
      if (chatAutoFollowBottom && activeConvId && navTab === "chat") {
        const scEl = $("messages-scroll");
        if (scEl) scEl.scrollTop = scEl.scrollHeight;
      }
    });
  })();

  function openLightbox(url, filename) {
    $("lightbox-img").src = url;
    const dl = $("lightbox-download");
    dl.href = url;
    dl.download = filename || "image.png";
    $("lightbox-dialog").showModal();
  }

  // --- Sending Messages (Strict P2P-Only when relay is disabled; otherwise Direct P2P first, Encrypted Relay fallback!) ---
  async function sendEncryptedPayload(payload, mediaBlob = null) {
    const conv = activeConv();
    if (!conv) return;
    if (replyToStatus && !payload.statusReply) {
      payload.statusReply = replyToStatus;
    }
    const key = await getConversationKey(conv);
    if (!key) {
      showToast("Waiting for E2EE encryption key.");
      return;
    }

    const recips = convRecipients(conv);
    let mediaId = "";
    let mediaIv = "";
    let mediaMime = payload.mime || "";
    let mediaSize = payload.fileSize || 0;
    let encMediaBytes = null;

    if (mediaBlob) {
      const plainBuf = await mediaBlob.arrayBuffer();
      mediaSize = plainBuf.byteLength;
      payload.fileSize = mediaSize;
      const encMedia = await CRYPTO.encryptMedia(key, conv.id, plainBuf);
      mediaIv = encMedia.iv;
      encMediaBytes = encMedia.bytes;
    }

    const nowDate = new Date();
    const nowIso = nowDate.toISOString();
    let mediaMaxViews = 0;
    let mediaTtl = "";
    let mediaExpiresAt = "";
    if (mediaBlob && payload.mediaPolicy) {
      const mv = Number(payload.mediaPolicy.maxViews || 0);
      mediaMaxViews = (mv === 1 || mv === 3) ? mv : 0;
      mediaTtl = String(payload.mediaPolicy.ttl || "").trim();
      mediaExpiresAt = computeMediaExpiresIso(mediaTtl, nowDate);
      payload.mediaPolicy = { maxViews: mediaMaxViews, ttl: mediaTtl, expiresAt: mediaExpiresAt };
    }

    const { iv, ciphertext } = await CRYPTO.encryptJSON(key, conv.id, payload);

    // --- MODE 1: Server Relay Disabled (Strict P2P-Only!) ---
    // Never upload media or post messages to the server; deliver P2P immediately to connected peers
    // and queue locally in IndexedDB outbox for offline peers until they become available over P2P!
    if (conv.p2pOnly) {
      if (encMediaBytes) {
        mediaId = newClientId();
        await DB.saveMedia(mediaId, mediaBlob, mediaMime).catch(() => {});
      }
      const msg = {
        id: newClientId(),
        conversationId: conv.id,
        senderId: me.id,
        senderName: me.nickname,
        e2ee: true,
        iv,
        ciphertext,
        kind: payload.kind || "text",
        mediaId,
        mediaIv,
        mediaMime,
        mediaSize,
        mediaMaxViews,
        mediaViewsUsed: 0,
        mediaTtl,
        mediaExpiresAt,
        mediaGone: false,
        replyTo: payload.replyTo || "",
        transport: "p2p",
        createdAt: nowIso,
        reactions: [],
        receipts: recips.map((r) => ({
          userId: r.id,
          nickname: r.nickname,
          hasPhoto: !!r.hasPhoto,
          photoUpdatedAt: r.photoUpdatedAt || "",
          serverAt: "",
          deliveredAt: "",
          deliveredVia: "",
          seenAt: "",
        })),
        payload,
      };

      let queuedCount = 0;
      for (const r of recips) {
        let sentDirect = false;
        if (!r.isDemo && P2P.isDirect(r.id)) {
          let mediaOk = true;
          if (encMediaBytes) {
            mediaOk = await P2P.sendMediaBlob(r.id, mediaId, encMediaBytes);
          }
          if (mediaOk && P2P.sendPacket(r.id, { type: "msg", data: stripTransient(msg) })) {
            sentDirect = true;
            // Wait for peer's real P2P receipt; if zombie channel drops it, watchdog re-queues & reconnects!
            armP2PAckWatchdog(conv, r.id, msg, encMediaBytes, mediaBlob);
          }
        }
        if (!sentDirect) {
          queuedCount++;
          await DB.enqueueP2POutbox(r.id, conv.id, stripTransient(msg), encMediaBytes).catch(() => {});
          if (!r.isDemo && r.online) P2P.ensureConnection(r.id, conv.id);
        }
      }
      await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
      await ingestIncomingMessage(msg, true);
      if (queuedCount > 0) {
        showToast(`🛡️ Queued locally for P2P delivery (${queuedCount} peer${queuedCount > 1 ? "s" : ""} unavailable)`);
      }
      return;
    }

    // --- MODE 2: Standard Mode (Direct P2P when all recipients are linked, otherwise Encrypted Relay) ---
    const allDirect = recips.length > 0 && recips.every((r) => !r.isDemo && P2P.isDirect(r.id));
    if (allDirect) {
      if (encMediaBytes) {
        mediaId = newClientId();
        await DB.saveMedia(mediaId, mediaBlob, mediaMime).catch(() => {});
      }
      const msg = {
        id: newClientId(),
        conversationId: conv.id,
        senderId: me.id,
        senderName: me.nickname,
        e2ee: true,
        iv,
        ciphertext,
        kind: payload.kind || "text",
        mediaId,
        mediaIv,
        mediaMime,
        mediaSize,
        mediaMaxViews,
        mediaViewsUsed: 0,
        mediaTtl,
        mediaExpiresAt,
        mediaGone: false,
        replyTo: payload.replyTo || "",
        transport: "p2p",
        createdAt: nowIso,
        reactions: [],
        receipts: recips.map((r) => ({
          userId: r.id,
          nickname: r.nickname,
          hasPhoto: !!r.hasPhoto,
          photoUpdatedAt: r.photoUpdatedAt || "",
          serverAt: "",
          deliveredAt: "",
          deliveredVia: "",
          seenAt: "",
        })),
        payload,
      };
      let okAll = true;
      for (const r of recips) {
        if (encMediaBytes) {
          const okM = await P2P.sendMediaBlob(r.id, mediaId, encMediaBytes);
          if (!okM) { okAll = false; break; }
        }
        if (!P2P.sendPacket(r.id, { type: "msg", data: stripTransient(msg) })) {
          okAll = false;
          break;
        }
        // Watchdog guarantees fallback to Encrypted Relay if peer's DataChannel was stale/dead!
        armP2PAckWatchdog(conv, r.id, msg, encMediaBytes, mediaBlob);
      }
      if (okAll) {
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        await ingestIncomingMessage(msg, true);
        return;
      }
    }

    // Encrypted Relay fallback (for offline peers, @nova Demo, or mixed online/offline Groups)
    if (encMediaBytes) {
      const up = await api(`/api/conversations/${encodeURIComponent(conv.id)}/media`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: encMediaBytes,
      });
      mediaId = up.mediaId;
      await DB.saveMedia(mediaId, mediaBlob, mediaMime).catch(() => {});
    }

    const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        e2ee: true,
        iv,
        ciphertext,
        kind: payload.kind || "text",
        mediaId,
        mediaIv,
        mediaMime,
        mediaSize,
        mediaMaxViews,
        mediaTtl,
        mediaExpiresAt,
        replyTo: payload.replyTo || "",
      }),
    });
    const saved = res.message;
    saved.payload = payload;
    await ingestIncomingMessage(saved, false);
  }

  async function submitTextComposer(opts = {}) {
    const input = $("msg-input");
    const text = input.value.trim();
    if (!text || !activeConv()) return;

    // If user pasted a link and hit Enter immediately while preview is prefetching, wait up to 3.5s!
    const detectedUrl = extractFirstURL(text);
    if (detectedUrl && !dismissedPreviewUrls.has(detectedUrl)) {
      if (!draftLinkPreview || draftPreviewUrl !== detectedUrl) {
        if (!draftPreviewPromise || draftPreviewUrl !== detectedUrl) {
          fetchDraftLinkPreview(detectedUrl);
        }
        if (draftPreviewPromise) {
          await Promise.race([draftPreviewPromise, new Promise((r) => setTimeout(r, 3500))]).catch(() => {});
        }
      }
    }
    let attachedPreview = (draftLinkPreview && detectedUrl && draftPreviewUrl === detectedUrl)
      ? draftLinkPreview
      : null;
    if (!attachedPreview && detectedUrl && !dismissedPreviewUrls.has(detectedUrl)) {
      const ytId = parseYouTubeId(detectedUrl);
      if (ytId) {
        attachedPreview = {
          url: detectedUrl,
          kind: "youtube",
          videoId: ytId,
          siteName: "YouTube",
          domain: "youtube.com",
          title: "YouTube",
        };
      }
    }

    input.value = "";
    autoResizeInput();
    updateSendButtonMode();
    sendTypingSignal(false);
    clearDraftLinkPreview();

    if (editingMsg) {
      const target = editingMsg;
      clearComposerContext();
      await saveEdit(target, text, attachedPreview);
      return;
    }

    const payload = {
      kind: "text",
      text,
      replyTo: replyToMsg ? replyToMsg.id : "",
    };
    if (opts.timebombSec > 0) payload.timebombSec = Number(opts.timebombSec);
    if (replyToStatus) payload.statusReply = replyToStatus;
    if (attachedPreview) payload.linkPreview = attachedPreview;
    clearComposerContext();
    try {
      await sendEncryptedPayload(payload);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function saveEdit(msg, newText, linkPreview = null) {
    const conv = activeConv();
    if (!conv) return;
    try {
      const key = await getConversationKey(conv);
      const nextPayload = Object.assign({}, msg.payload || { kind: "text" }, { text: newText });
      if (linkPreview) nextPayload.linkPreview = linkPreview;
      else if (!extractFirstURL(newText)) delete nextPayload.linkPreview;
      const { iv, ciphertext } = await CRYPTO.encryptJSON(key, conv.id, nextPayload);
      if (msg.transport === "p2p" || conv.p2pOnly) {
        msg.iv = iv;
        msg.ciphertext = ciphertext;
        msg.editedAt = new Date().toISOString();
        msg.payload = nextPayload;
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        for (const r of convRecipients(conv)) {
          P2P.sendPacket(r.id, {
            type: "msgUpdate",
            data: { conversationId: conv.id, messageId: msg.id, action: "edit", iv, ciphertext, editedAt: msg.editedAt },
          });
        }
        renderMessages(false);
        renderSidebar();
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ iv, ciphertext }),
        });
        res.message.payload = nextPayload;
        const list = messagesByConv.get(conv.id) || [];
        const i = list.findIndex((x) => x.id === msg.id);
        if (i >= 0) list[i] = res.message;
        renderMessages(false);
        renderSidebar();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function deleteMessage(msg) {
    const conv = activeConv();
    if (!conv) return;
    try {
      if (msg.transport === "p2p" || conv.p2pOnly) {
        msg.deleted = true;
        msg.iv = "";
        msg.ciphertext = "";
        msg.mediaId = "";
        msg.payload = { kind: msg.kind, text: "" };
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        for (const r of convRecipients(conv)) {
          P2P.sendPacket(r.id, {
            type: "msgUpdate",
            data: { conversationId: conv.id, messageId: msg.id, action: "delete" },
          });
        }
        renderMessages(false);
        renderSidebar();
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}`, {
          method: "DELETE",
        });
        const list = messagesByConv.get(conv.id) || [];
        const i = list.findIndex((x) => x.id === msg.id);
        if (i >= 0) list[i] = res.message;
        renderMessages(false);
        renderSidebar();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function toggleReaction(msg, emoji) {
    const conv = activeConv();
    if (!conv) return;
    try {
      if (msg.transport === "p2p" || conv.p2pOnly) {
        toggleLocalReaction(msg, emoji, true);
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        for (const r of convRecipients(conv)) {
          P2P.sendPacket(r.id, {
            type: "msgUpdate",
            data: { conversationId: conv.id, messageId: msg.id, action: "react", emoji },
          });
        }
        renderMessages(false);
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}/react`, {
          method: "POST",
          body: JSON.stringify({ emoji }),
        });
        res.message.payload = msg.payload;
        const list = messagesByConv.get(conv.id) || [];
        const i = list.findIndex((x) => x.id === msg.id);
        if (i >= 0) list[i] = res.message;
        renderMessages(false);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  // --- Group Polls (Render, Vote, Close & Create Modal) ---
  function formatPollDateOption(opt) {
    if (!opt || !opt.date) return String(opt?.text || "");
    const parts = String(opt.date).split("-").map(Number);
    let dateLabel = opt.date;
    if (parts.length === 3 && !parts.some(Number.isNaN)) {
      const dt = new Date(parts[0], parts[1] - 1, parts[2]);
      try {
        dateLabel = dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: dt.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined });
      } catch {}
    }
    let timePart = "";
    if (opt.allDay) {
      timePart = "All day";
    } else if (opt.startTime) {
      timePart = opt.endTime ? `${opt.startTime}–${opt.endTime}` : opt.startTime;
    }
    const base = timePart ? `${dateLabel} · ${timePart}` : dateLabel;
    return opt.note ? `${base} (${opt.note})` : base;
  }

  function pollOptionToCalendarEvent(opt, title, location, notes) {
    const dateStr = String(opt?.date || "").trim();
    const allDay = !!opt?.allDay || !opt?.startTime;
    if (allDay) {
      return {
        title: opt?.note ? `${title} — ${opt.note}` : title,
        start: dateStr,
        end: "",
        allDay: true,
        location: location || "",
        description: notes || "",
      };
    }
    // Construct local Date -> RFC3339 UTC timestamp so server stores exact instant regardless of TZ
    const [y, mo, d] = dateStr.split("-").map(Number);
    const [sh, sm] = String(opt.startTime || "09:00").split(":").map(Number);
    const startDt = new Date(y, (mo || 1) - 1, d || 1, sh || 0, sm || 0, 0);
    let endDt = new Date(startDt.getTime() + 60 * 60 * 1000);
    if (opt.endTime) {
      const [eh, em] = String(opt.endTime).split(":").map(Number);
      const cand = new Date(y, (mo || 1) - 1, d || 1, eh || 0, em || 0, 0);
      if (cand.getTime() > startDt.getTime()) endDt = cand;
    }
    return {
      title: opt?.note ? `${title} — ${opt.note}` : title,
      start: startDt.toISOString(),
      end: endDt.toISOString(),
      allDay: false,
      location: location || "",
      description: notes || "",
    };
  }

  function buildPollCard(m, p, conv) {
    const poll = p.poll || {};
    const options = Array.isArray(poll.options) ? poll.options : [];
    const allowMultiple = !!poll.allowMultiple;
    const anonymous = !!poll.anonymous;
    const closed = !!m.pollClosed;
    const isDatePoll = poll.pollType === "datetime" || options.some((o) => o && typeof o === "object" && !!o.date);
    const finalSet = new Set(Array.isArray(m.pollFinalOptions) ? m.pollFinalOptions.map(Number) : []);
    const hasExplicitFinal = closed && finalSet.size > 0;
    const closeComment = (m._pollCloseComment || m.pollCloseComment || "").trim();

    const voteMap = new Map();
    let totalVotes = 0;
    const uniqueVoters = new Set();
    let maxVotes = 0;
    for (const s of (m.pollVotes || [])) {
      const cnt = Number(s.count || 0);
      voteMap.set(s.optionIdx, s);
      totalVotes += cnt;
      if (cnt > maxVotes) maxVotes = cnt;
      for (const v of (s.voters || [])) {
        if (v?.userId) uniqueVoters.add(v.userId);
      }
    }
    const groupSize = Math.max((conv?.members || []).length, uniqueVoters.size);

    const card = document.createElement("div");
    card.className = "msg-poll-card";

    // Header badges
    const head = document.createElement("div");
    head.className = "poll-head";
    head.innerHTML = `
      <span class="poll-kicker">${isDatePoll ? "📅 Date Poll" : "📊 Poll"}</span>
      <span class="poll-badge">${allowMultiple ? "Multiple choice" : "Single choice"}</span>
      ${anonymous ? `<span class="poll-badge">Anonymous</span>` : ""}
      ${closed ? `<span class="poll-badge closed">Closed</span>` : ""}
    `;
    card.appendChild(head);

    // Question
    const qEl = document.createElement("div");
    qEl.className = "poll-question";
    qEl.innerHTML = formatRichText(poll.question || "Poll");
    card.appendChild(qEl);

    // Options list
    const listEl = document.createElement("div");
    listEl.className = "poll-options";
    options.forEach((rawOpt, idx) => {
      const optObj = typeof rawOpt === "string" ? { id: idx, text: rawOpt } : (rawOpt || { id: idx, text: "" });
      const label = optObj.text || formatPollDateOption(optObj);
      const summary = voteMap.get(idx);
      const count = summary ? Number(summary.count || 0) : 0;
      const mine = !!(summary && summary.mine);
      const pctDenom = groupSize > 0 ? groupSize : (uniqueVoters.size > 0 ? uniqueVoters.size : totalVotes);
      const pct = pctDenom > 0 ? Math.min(100, Math.round((count / pctDenom) * 100)) : 0;
      const isFinalChoice = hasExplicitFinal && finalSet.has(idx);
      const isWinner = closed && !hasExplicitFinal && maxVotes > 0 && count === maxVotes;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "poll-opt-btn"
        + (mine ? " is-voted" : "")
        + (isFinalChoice ? " is-final-result" : (isWinner ? " is-winner" : ""));
      btn.disabled = closed;

      const fill = document.createElement("span");
      fill.className = "poll-opt-fill";
      fill.style.width = `${pct}%`;
      btn.appendChild(fill);

      const row = document.createElement("div");
      row.className = "poll-opt-row";
      row.innerHTML = `
        <span class="poll-opt-check ${allowMultiple ? "is-multi" : ""}">${isFinalChoice ? "🏆" : (mine ? "✓" : "")}</span>
        <span class="poll-opt-label">${escapeHtml(label)}${isFinalChoice ? `<span class="poll-final-pill">Final Result</span>` : ""}</span>
        <span class="poll-opt-stats">${count > 0 ? `${groupSize > 0 ? `${count}/${groupSize}` : count} · ${pct}%` : "0"}</span>
      `;
      if (isDatePoll && optObj.date) {
        const miniCal = document.createElement("span");
        miniCal.className = "poll-opt-cal-mini";
        miniCal.setAttribute("role", "button");
        miniCal.tabIndex = 0;
        miniCal.title = "Add this date to calendar";
        miniCal.textContent = "📅";
        const onPick = (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          openPollCalendarModal(m, poll, [idx]);
        };
        miniCal.addEventListener("click", onPick);
        miniCal.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") onPick(ev);
        });
        row.appendChild(miniCal);
      }
      btn.appendChild(row);

      if (!anonymous && summary?.voters?.length) {
        const votersEl = document.createElement("div");
        votersEl.className = "poll-opt-voters";
        const maxShow = 6;
        summary.voters.slice(0, maxShow).forEach((v) => {
          const chip = document.createElement("span");
          chip.className = "poll-voter-chip";
          chip.textContent = v.userId === me?.id ? "You" : (v.nickname || "Member");
          votersEl.appendChild(chip);
        });
        if (summary.voters.length > maxShow) {
          const more = document.createElement("span");
          more.className = "poll-voter-chip";
          more.textContent = `+${summary.voters.length - maxShow}`;
          votersEl.appendChild(more);
        }
        btn.appendChild(votersEl);
      }

      if (!closed) {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          voteOnPoll(m, idx, allowMultiple);
        });
      }
      listEl.appendChild(btn);
    });
    card.appendChild(listEl);

    // Optional closing comment callout
    if (closed && closeComment) {
      const commEl = document.createElement("div");
      commEl.className = "poll-close-comment";
      const closer = m.pollClosedBy ? lookupPerson(conv, m.pollClosedBy)?.nickname : "";
      commEl.innerHTML = `
        <div class="poll-close-comment-by">🏁 Final note${closer ? ` · ${escapeHtml(closer)}` : ""}</div>
        <div>${formatRichText(closeComment)}</div>
      `;
      card.appendChild(commEl);
    }

    // Footer (vote count + Add to Calendar + Close Poll button for creator / group admin)
    const foot = document.createElement("div");
    foot.className = "poll-footer";
    const summarySpan = document.createElement("span");
    if (totalVotes === 0) {
      summarySpan.textContent = closed ? "No votes cast" : (groupSize > 0 ? `0 of ${groupSize} voted` : "Tap an option to vote");
    } else if (groupSize > 0 && uniqueVoters.size > 0) {
      summarySpan.textContent = allowMultiple
        ? `${uniqueVoters.size} of ${groupSize} voted · ${totalVotes} choice${totalVotes === 1 ? "" : "s"}`
        : `${uniqueVoters.size} of ${groupSize} voted`;
    } else if (allowMultiple && uniqueVoters.size > 0) {
      summarySpan.textContent = `${uniqueVoters.size} voter${uniqueVoters.size === 1 ? "" : "s"} · ${totalVotes} choice${totalVotes === 1 ? "" : "s"}`;
    } else {
      summarySpan.textContent = `${totalVotes} vote${totalVotes === 1 ? "" : "s"}`;
    }
    foot.appendChild(summarySpan);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "poll-footer-actions";

    if (isDatePoll) {
      const calBtn = document.createElement("button");
      calBtn.type = "button";
      calBtn.className = "poll-cal-btn";
      calBtn.textContent = "📅 Add to Calendar";
      calBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        let defaultIdxs = [];
        if (hasExplicitFinal) {
          defaultIdxs = Array.from(finalSet);
        } else if (closed && maxVotes > 0) {
          options.forEach((_, i) => {
            if (Number(voteMap.get(i)?.count || 0) === maxVotes) defaultIdxs.push(i);
          });
        }
        if (!defaultIdxs.length) defaultIdxs = [0];
        openPollCalendarModal(m, poll, defaultIdxs);
      });
      actionsWrap.appendChild(calBtn);
    }

    const canClose = !closed && me && (m.senderId === me.id || isGroupAdmin(conv, me.id));
    if (canClose) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "poll-close-btn";
      closeBtn.textContent = "Close Poll";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openClosePollModal(m, poll, voteMap, totalVotes, maxVotes, groupSize);
      });
      actionsWrap.appendChild(closeBtn);
    }

    if (actionsWrap.childElementCount > 0) foot.appendChild(actionsWrap);
    card.appendChild(foot);
    return card;
  }

  async function voteOnPoll(msg, optionIdx, allowMultiple) {
    const conv = activeConv();
    if (!conv || !me || msg.pollClosed) return;
    try {
      if (msg.transport === "p2p" || conv.p2pOnly) {
        applyLocalPollVote(msg, me.id, me.nickname, optionIdx, allowMultiple);
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        for (const r of convRecipients(conv)) {
          P2P.sendPacket(r.id, {
            type: "msgUpdate",
            data: {
              conversationId: conv.id,
              messageId: msg.id,
              action: "pollVote",
              optionIdx,
              allowMultiple: !!allowMultiple,
              nickname: me.nickname,
            },
          });
        }
        renderMessages(false);
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}/poll-vote`, {
          method: "POST",
          body: JSON.stringify({ optionIdx, allowMultiple: !!allowMultiple }),
        });
        res.message.payload = msg.payload;
        res.message.transport = msg.transport || res.message.transport;
        if (!res.message.receipts?.length && msg.receipts?.length) res.message.receipts = msg.receipts;
        const list = messagesByConv.get(conv.id) || [];
        const i = list.findIndex((x) => x.id === msg.id);
        if (i >= 0) list[i] = res.message;
        syncChannelPollCacheItem(conv.id, res.message);
        renderMessages(false);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  let closingPollState = null;

  function openClosePollModal(msg, poll, voteMap, totalVotes, maxVotes, groupSize = 0) {
    const dlg = $("poll-close-dialog");
    if (!dlg) return;
    closingPollState = { msg, poll };
    $("poll-close-question").textContent = poll.question || "Poll";
    $("poll-close-comment").value = "";
    showErr($("poll-close-err"), "");
    const list = $("poll-close-options");
    list.innerHTML = "";
    const options = Array.isArray(poll.options) ? poll.options : [];
    const pctDenom = groupSize > 0 ? groupSize : totalVotes;
    options.forEach((rawOpt, idx) => {
      const optObj = typeof rawOpt === "string" ? { text: rawOpt } : (rawOpt || {});
      const label = optObj.text || formatPollDateOption(optObj);
      const count = Number(voteMap.get(idx)?.count || 0);
      const pct = pctDenom > 0 ? Math.min(100, Math.round((count / pctDenom) * 100)) : 0;
      const precheck = maxVotes > 0 && count === maxVotes;

      const row = document.createElement("label");
      row.className = "poll-close-opt-row";
      row.innerHTML = `
        <input type="checkbox" value="${idx}" ${precheck ? "checked" : ""} />
        <div class="poll-close-opt-meta">
          <span>${escapeHtml(label)}</span>
          <span class="poll-close-opt-stats">${groupSize > 0 ? `${count}/${groupSize}` : `${count} vote${count === 1 ? "" : "s"}`}${pctDenom > 0 ? ` · ${pct}%` : ""}</span>
        </div>
      `;
      list.appendChild(row);
    });
    dlg.showModal();
  }

  async function closePollMessage(msg, finalOptions = [], comment = "") {
    const conv = activeConv();
    if (!conv || !me || msg.pollClosed) return;
    const cleanFinal = Array.isArray(finalOptions) ? finalOptions.map(Number).filter(Number.isInteger) : [];
    const cleanComment = String(comment || "").trim();
    try {
      if (msg.transport === "p2p" || conv.p2pOnly) {
        msg.pollClosed = true;
        msg.pollClosedBy = me.id;
        msg.pollFinalOptions = cleanFinal;
        if (cleanComment) msg.pollCloseComment = cleanComment;
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        for (const r of convRecipients(conv)) {
          P2P.sendPacket(r.id, {
            type: "msgUpdate",
            data: {
              conversationId: conv.id,
              messageId: msg.id,
              action: "pollClose",
              finalOptions: cleanFinal,
              comment: cleanComment,
            },
          });
        }
        renderMessages(false);
      } else {
        const body = { finalOptions: cleanFinal };
        if (cleanComment) {
          const key = await getConversationKey(conv);
          if (key) {
            const enc = await CRYPTO.encryptJSON(key, conv.id, { comment: cleanComment });
            body.commentCt = enc.ciphertext;
            body.commentIv = enc.iv;
          } else {
            body.comment = cleanComment;
          }
        }
        const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}/poll-close`, {
          method: "POST",
          body: JSON.stringify(body),
        });
        res.message.payload = msg.payload;
        res.message._pollCloseComment = cleanComment;
        res.message.transport = msg.transport || res.message.transport;
        if (!res.message.receipts?.length && msg.receipts?.length) res.message.receipts = msg.receipts;
        const list = messagesByConv.get(conv.id) || [];
        const i = list.findIndex((x) => x.id === msg.id);
        if (i >= 0) list[i] = res.message;
        syncChannelPollCacheItem(conv.id, res.message);
        renderMessages(false);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  // --- Channel Polls Overview Modal ---
  const channelPollsCache = new Map(); // convId -> Map(msgId -> Message)
  let channelPollsFilter = "all"; // "all" | "open" | "closed"

  function syncChannelPollCacheItem(convId, msg) {
    if (!convId || !msg?.id) return;
    let mp = channelPollsCache.get(convId);
    if (!mp) {
      mp = new Map();
      channelPollsCache.set(convId, mp);
    }
    mp.set(msg.id, msg);
  }

  function getChannelPollsList(conv) {
    if (!conv || !isGroupConv(conv)) return [];
    const byId = new Map();
    const cached = channelPollsCache.get(conv.id);
    if (cached) {
      for (const [id, m] of cached.entries()) {
        if (!m.deleted) byId.set(id, m);
      }
    }
    // Live timeline messages always take precedence over cached snapshots
    for (const m of (messagesByConv.get(conv.id) || [])) {
      if (!m.deleted && (m.kind === "poll" || m.payload?.kind === "poll")) {
        byId.set(m.id, m);
      }
    }
    return Array.from(byId.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  function updateChannelPollsBadge(conv) {
    const badge = $("channel-polls-badge");
    if (!badge) return;
    if (!conv || !isGroupConv(conv)) {
      badge.hidden = true;
      return;
    }
    const polls = getChannelPollsList(conv);
    const openCount = polls.filter((m) => !m.pollClosed).length;
    badge.textContent = openCount > 99 ? "99+" : String(openCount);
    badge.hidden = openCount === 0;
  }

  function renderChannelPollsModalList() {
    const conv = activeConv();
    const listEl = $("ch-polls-list");
    if (!conv || !listEl) return;

    const prevScroll = listEl.scrollTop;
    const allPolls = getChannelPollsList(conv);
    const openPolls = allPolls.filter((m) => !m.pollClosed);
    const closedPolls = allPolls.filter((m) => !!m.pollClosed);

    if ($("ch-polls-cnt-all")) $("ch-polls-cnt-all").textContent = String(allPolls.length);
    if ($("ch-polls-cnt-open")) $("ch-polls-cnt-open").textContent = String(openPolls.length);
    if ($("ch-polls-cnt-closed")) $("ch-polls-cnt-closed").textContent = String(closedPolls.length);

    document.querySelectorAll(".ch-poll-filter").forEach((b) => {
      b.classList.toggle("active", b.dataset.pollFilter === channelPollsFilter);
    });

    const filtered = channelPollsFilter === "open"
      ? openPolls
      : (channelPollsFilter === "closed" ? closedPolls : allPolls);

    const loadedIds = new Set((messagesByConv.get(conv.id) || []).map((x) => x.id));
    listEl.innerHTML = "";

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "cqr-empty";
      empty.textContent = channelPollsFilter === "open"
        ? "No open polls in this channel."
        : (channelPollsFilter === "closed" ? "No closed polls in this channel." : "No polls in this channel yet. Click + New Poll to create one!");
      listEl.appendChild(empty);
      return;
    }

    for (const m of filtered) {
      const item = document.createElement("div");
      item.className = "ch-poll-item";

      const who = m.senderId === me?.id ? me : lookupPerson(conv, m.senderId);
      const head = document.createElement("div");
      head.className = "ch-poll-item-head";
      head.innerHTML = `
        <div class="avatar xs"></div>
        <div class="ch-poll-item-meta">
          <strong>${escapeHtml(m.senderId === me?.id ? "You" : (m.senderName || who?.nickname || "Member"))}</strong>
          <span>${escapeHtml(fmtDateSep(m.createdAt) + " · " + fmtClock(m.createdAt))}</span>
        </div>
      `;
      renderAvatar(head.querySelector(".avatar"), who || { nickname: m.senderName || "M" }, false);

      if (loadedIds.has(m.id)) {
        const jumpBtn = document.createElement("button");
        jumpBtn.type = "button";
        jumpBtn.className = "ch-poll-jump-btn";
        jumpBtn.textContent = "Jump to chat ↗";
        jumpBtn.addEventListener("click", () => {
          $("channel-polls-dialog")?.close();
          jumpToMessage(m.id);
        });
        head.appendChild(jumpBtn);
      }

      item.appendChild(head);
      item.appendChild(buildPollCard(m, m.payload || { kind: "poll", poll: {} }, conv));
      listEl.appendChild(item);
    }

    listEl.scrollTop = prevScroll;
  }

  async function openChannelPollsModal() {
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) {
      showToast("Polls are available in group channels.");
      return;
    }
    const dlg = $("channel-polls-dialog");
    if (!dlg) return;
    if ($("ch-polls-sub")) {
      $("ch-polls-sub").textContent = convTitle(conv);
    }
    channelPollsFilter = "all";
    renderChannelPollsModalList();
    if (!dlg.open) dlg.showModal();

    // Fetch full server poll history (including polls older than the 200-msg chat window) + P2P polls
    try {
      const [srvRes, localP2P] = await Promise.all([
        api(`/api/conversations/${encodeURIComponent(conv.id)}/polls`).catch(() => ({ polls: [] })),
        DB.listP2PMessages(conv.id).catch(() => []),
      ]);
      const mp = new Map();
      for (const m of (srvRes.polls || [])) {
        m.payload = await decryptEnvelope(m, conv);
        mp.set(m.id, m);
      }
      for (const m of (localP2P || [])) {
        if (!m.deleted && (m.kind === "poll" || m.payload?.kind === "poll") && !mp.has(m.id)) {
          m.payload = await decryptEnvelope(m, conv);
          mp.set(m.id, m);
        }
      }
      channelPollsCache.set(conv.id, mp);
      updateChannelPollsBadge(conv);
      if (dlg.open && activeConvId === conv.id) {
        renderChannelPollsModalList();
      }
    } catch {}
  }

  // --- Add Date Poll Option(s) to Connected Calendars ---
  let pollCalModalState = null;

  async function openPollCalendarModal(msg, poll, preselectIdxs = []) {
    const dlg = $("poll-cal-dialog");
    if (!dlg) return;
    showErr($("poll-cal-err"), "");
    const options = Array.isArray(poll.options) ? poll.options : [];
    const dateOpts = options
      .map((rawOpt, idx) => ({ idx, opt: typeof rawOpt === "string" ? { text: rawOpt } : (rawOpt || {}) }))
      .filter((x) => !!x.opt.date);
    if (!dateOpts.length) {
      showToast("This poll has no date/time options.");
      return;
    }

    const preSet = new Set(preselectIdxs.map(Number));
    pollCalModalState = { msg, poll, dateOpts };

    const datesBox = $("poll-cal-dates");
    datesBox.innerHTML = "";
    for (const item of dateOpts) {
      const checked = preSet.has(item.idx);
      const row = document.createElement("label");
      row.className = "poll-cal-check-row";
      row.innerHTML = `
        <input type="checkbox" value="${item.idx}" ${checked ? "checked" : ""} />
        <span>${escapeHtml(item.opt.text || formatPollDateOption(item.opt))}</span>
      `;
      datesBox.appendChild(row);
    }

    $("poll-cal-title").value = poll.question || "Group Event";
    $("poll-cal-location").value = "";
    $("poll-cal-notes").value = (msg._pollCloseComment || msg.pollCloseComment || "").trim();

    // Load fresh connected calendars list from server
    let cals = calendarsList;
    try {
      const data = await api("/api/calendars");
      cals = Array.isArray(data.calendars) ? data.calendars : [];
      calendarsList = cals;
    } catch {}

    const calBox = $("poll-cal-list");
    calBox.innerHTML = "";
    if (!cals.length) {
      calBox.innerHTML = '<div class="cqr-empty">No calendars connected yet — enable the local calendar below or download .ics.</div>';
      $("poll-cal-create-new").checked = true;
      $("poll-cal-new-name").hidden = false;
    } else {
      cals.forEach((cal, i) => {
        const row = document.createElement("label");
        row.className = "poll-cal-check-row";
        row.innerHTML = `
          <input type="checkbox" value="${escapeHtml(cal.id)}" ${i === 0 ? "checked" : ""} />
          <span class="poll-cal-dot" style="background:${escapeHtml(cal.color || "#10b981")}"></span>
          <span>${escapeHtml(cal.name)}</span>
          <span class="muted small" style="margin-left:auto">${cal.sourceType === "url" ? "iCal URL" : "Local"}</span>
        `;
        calBox.appendChild(row);
      });
      $("poll-cal-create-new").checked = false;
      $("poll-cal-new-name").hidden = true;
    }

    dlg.showModal();
  }

  function downloadPollEventsICS(events, filenameBase) {
    const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,");
    const fmtUTC = (iso) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//OnlyUs//Date Poll//EN",
    ];
    events.forEach((ev, i) => {
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:onlyus-poll-${Date.now()}-${i}@onlyus.local`);
      lines.push(`DTSTAMP:${fmtUTC(new Date().toISOString())}`);
      if (ev.allDay) {
        const d1 = String(ev.start).replace(/-/g, "");
        const [y, m, d] = String(ev.start).split("-").map(Number);
        const next = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + 1));
        const d2 = next.toISOString().slice(0, 10).replace(/-/g, "");
        lines.push(`DTSTART;VALUE=DATE:${d1}`);
        lines.push(`DTEND;VALUE=DATE:${d2}`);
      } else {
        lines.push(`DTSTART:${fmtUTC(ev.start)}`);
        lines.push(`DTEND:${fmtUTC(ev.end || new Date(new Date(ev.start).getTime() + 3600000).toISOString())}`);
      }
      lines.push(`SUMMARY:${esc(ev.title)}`);
      if (ev.location) lines.push(`LOCATION:${esc(ev.location)}`);
      if (ev.description) lines.push(`DESCRIPTION:${esc(ev.description)}`);
      lines.push("END:VEVENT");
    });
    lines.push("END:VCALENDAR");
    const blob = new Blob([lines.join("\r\n") + "\r\n"], { type: "text/calendar;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${String(filenameBase || "onlyus-event").replace(/[^a-z0-9-_]+/gi, "-").slice(0, 48)}.ics`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 500);
  }

  let pollDraftType = "text"; // "text" | "datetime"
  let pollDraftOptions = ["", ""];
  let pollDraftDateOptions = [];

  function defaultDateStr(offsetDays = 1) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function makeDefaultDateOption(offsetDays = 1) {
    return { date: defaultDateStr(offsetDays), startTime: "18:00", endTime: "20:00", allDay: false, note: "" };
  }

  function renderPollOptionInputs(focusIdx = -1) {
    const container = $("poll-options-list");
    if (!container) return;
    container.innerHTML = "";
    const isDT = pollDraftType === "datetime";
    if ($("poll-opts-label")) {
      $("poll-opts-label").textContent = isDT ? "Date & Time Options (2–10)" : "Options (2–10)";
    }

    if (isDT) {
      pollDraftDateOptions.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = "poll-dt-edit-row";

        const top = document.createElement("div");
        top.className = "poll-dt-top";

        const badge = document.createElement("span");
        badge.className = "poll-opt-edit-idx";
        badge.textContent = String(idx + 1);

        const dateIn = document.createElement("input");
        dateIn.type = "date";
        dateIn.value = item.date || "";
        dateIn.addEventListener("input", () => { item.date = dateIn.value; });

        const startIn = document.createElement("input");
        startIn.type = "time";
        startIn.value = item.startTime || "";
        startIn.hidden = !!item.allDay;
        startIn.title = "Start time";
        startIn.addEventListener("input", () => { item.startTime = startIn.value; });

        const dash = document.createElement("span");
        dash.className = "poll-dt-dash";
        dash.textContent = "–";
        dash.hidden = !!item.allDay;

        const endIn = document.createElement("input");
        endIn.type = "time";
        endIn.value = item.endTime || "";
        endIn.hidden = !!item.allDay;
        endIn.title = "End time (optional)";
        endIn.addEventListener("input", () => { item.endTime = endIn.value; });

        top.appendChild(badge);
        top.appendChild(dateIn);
        top.appendChild(startIn);
        top.appendChild(dash);
        top.appendChild(endIn);

        if (pollDraftDateOptions.length > 2) {
          const rm = document.createElement("button");
          rm.type = "button";
          rm.className = "icon-btn xs";
          rm.title = "Remove option";
          rm.textContent = "✕";
          rm.addEventListener("click", () => {
            pollDraftDateOptions.splice(idx, 1);
            renderPollOptionInputs();
          });
          top.appendChild(rm);
        }

        const bot = document.createElement("div");
        bot.className = "poll-dt-bottom";

        const noteIn = document.createElement("input");
        noteIn.type = "text";
        noteIn.maxLength = 60;
        noteIn.placeholder = "Optional note (e.g. Dinner, Zoom, Backup)";
        noteIn.value = item.note || "";
        noteIn.addEventListener("input", () => { item.note = noteIn.value; });

        const allDayLbl = document.createElement("label");
        allDayLbl.className = "poll-dt-allday";
        const allDayCb = document.createElement("input");
        allDayCb.type = "checkbox";
        allDayCb.checked = !!item.allDay;
        allDayCb.addEventListener("change", () => {
          item.allDay = allDayCb.checked;
          startIn.hidden = item.allDay;
          dash.hidden = item.allDay;
          endIn.hidden = item.allDay;
        });
        allDayLbl.appendChild(allDayCb);
        allDayLbl.appendChild(document.createTextNode("All day"));

        bot.appendChild(noteIn);
        bot.appendChild(allDayLbl);

        row.appendChild(top);
        row.appendChild(bot);
        container.appendChild(row);
      });
      const addBtn = $("btn-poll-add-opt");
      if (addBtn) addBtn.disabled = pollDraftDateOptions.length >= 10;
      return;
    }

    pollDraftOptions.forEach((val, idx) => {
      const row = document.createElement("div");
      row.className = "poll-opt-edit-row";

      const badge = document.createElement("span");
      badge.className = "poll-opt-edit-idx";
      badge.textContent = String(idx + 1);

      const input = document.createElement("input");
      input.type = "text";
      input.maxLength = 100;
      input.placeholder = `Option ${idx + 1}`;
      input.value = val;
      input.autocomplete = "off";
      input.addEventListener("input", () => {
        pollDraftOptions[idx] = input.value;
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const next = container.querySelectorAll("input")[idx + 1];
          if (next) {
            next.focus();
          } else if (pollDraftOptions.length < 10 && input.value.trim()) {
            pollDraftOptions.push("");
            renderPollOptionInputs(pollDraftOptions.length - 1);
          }
        }
      });

      row.appendChild(badge);
      row.appendChild(input);

      if (pollDraftOptions.length > 2) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "icon-btn xs";
        rm.title = "Remove option";
        rm.textContent = "✕";
        rm.addEventListener("click", () => {
          pollDraftOptions.splice(idx, 1);
          renderPollOptionInputs();
        });
        row.appendChild(rm);
      }
      container.appendChild(row);
    });
    const addBtn = $("btn-poll-add-opt");
    if (addBtn) addBtn.disabled = pollDraftOptions.length >= 10;
    if (focusIdx >= 0) {
      const target = container.querySelectorAll("input")[focusIdx];
      if (target) target.focus();
    }
  }

  function setPollDraftType(nextType) {
    pollDraftType = nextType === "datetime" ? "datetime" : "text";
    document.querySelectorAll(".poll-type-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.pollType === pollDraftType);
    });
    if ($("poll-question-input")) {
      $("poll-question-input").placeholder = pollDraftType === "datetime"
        ? "e.g. When should we meet for dinner?"
        : "e.g. Where should we meet on Friday?";
    }
    if (pollDraftType === "datetime") {
      if (pollDraftDateOptions.length < 2) {
        pollDraftDateOptions = [makeDefaultDateOption(1), makeDefaultDateOption(2)];
      }
      $("poll-multi").checked = true;
    }
    renderPollOptionInputs();
  }

  function openCreatePollModal() {
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) {
      showToast("Polls are available in group chats.");
      return;
    }
    $("poll-question-input").value = "";
    $("poll-multi").checked = false;
    $("poll-anon").checked = false;
    $("poll-form-err").hidden = true;
    pollDraftOptions = ["", ""];
    pollDraftDateOptions = [makeDefaultDateOption(1), makeDefaultDateOption(2)];
    setPollDraftType("text");
    $("poll-dialog").showModal();
    $("poll-question-input").focus();
  }

  // --- Reply / Edit Context Bar ---
  function setComposerCtxThumb(snap) {
    const el = $("ctx-thumb");
    if (!el) return;
    if (!snap) {
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    el.hidden = false;
    if (snap.thumbData && /^data:image\//i.test(snap.thumbData)) {
      el.innerHTML = `<img src="${snap.thumbData}" alt="" />${snap.kind === "video" ? '<span class="msr-play">▶</span>' : ""}`;
    } else if (snap.kind === "video") {
      el.innerHTML = "🎬";
    } else if (snap.kind === "image") {
      el.innerHTML = "🖼️";
    } else {
      const bgCls = /^bg-[a-z]+$/.test("bg-" + (snap.bg || "emerald")) ? "bg-" + (snap.bg || "emerald") : "bg-emerald";
      el.innerHTML = `<span class="${bgCls}" style="width:100%;height:100%;display:grid;place-items:center;">Aa</span>`;
    }
  }

  function startStatusReply(snap) {
    editingMsg = null;
    replyToMsg = null;
    replyToStatus = snap;
    const name = snap.authorName || I18N.t("navStatus");
    $("ctx-title").textContent = I18N.t("statusReplyingTo").replace("{name}", name);
    $("ctx-preview").textContent = snap.text || (snap.kind === "video" ? "🎬 " + I18N.t("video") : "📷 " + I18N.t("photo"));
    setComposerCtxThumb(snap);
    $("composer-context").hidden = false;
    $("msg-input").focus();
  }

  function startReply(msg) {
    const conv = activeConv();
    editingMsg = null;
    replyToStatus = null;
    replyToMsg = msg;
    setComposerCtxThumb(null);
    const author = msg.senderId === me.id ? me.nickname : lookupPerson(conv, msg.senderId).nickname;
    $("ctx-title").textContent = `${I18N.t("replyingTo")} ${author}`;
    $("ctx-preview").textContent = previewText(msg);
    $("composer-context").hidden = false;
    $("msg-input").focus();
  }

  function startEdit(msg) {
    replyToMsg = null;
    replyToStatus = null;
    editingMsg = msg;
    setComposerCtxThumb(null);
    $("ctx-title").textContent = I18N.t("editingMsg");
    $("ctx-preview").textContent = msg.payload?.text || "";
    $("composer-context").hidden = false;
    $("msg-input").value = msg.payload?.text || "";
    autoResizeInput();
    updateSendButtonMode();
    $("msg-input").focus();
  }

  function clearComposerContext() {
    replyToMsg = null;
    replyToStatus = null;
    editingMsg = null;
    setComposerCtxThumb(null);
    $("composer-context").hidden = true;
    clearDraftLinkPreview();
    updateSendButtonMode();
  }

  // --- Link Preview Prefetching (YouTube & Websites, E2EE inside message payload) ---
  let hydratingPreviewUrls = new Set();

  function extractFirstURL(text) {
    const s = String(text || "");
    const m = s.match(/(?:https?:\/\/|www\.|youtu\.be\/)[^\s<>"{}|\\^`[\]]+/i);
    if (!m) return "";
    let u = m[0].replace(/[.,!?;:)\]]+$/, "");
    if (!/^https?:\/\//i.test(u)) u = "https://" + u;
    return u;
  }

  function parseYouTubeId(urlStr) {
    try {
      const u = new URL(urlStr);
      const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
      if (host === "youtu.be") {
        const seg = u.pathname.replace(/^\/+/, "").split("/")[0];
        return /^[A-Za-z0-9_-]{11}$/.test(seg) ? seg : "";
      }
      if (host !== "youtube.com" && host !== "youtube-nocookie.com") return "";
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.replace(/^\/+/, "").split("/");
      if (parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0]) && /^[A-Za-z0-9_-]{11}$/.test(parts[1])) {
        return parts[1];
      }
    } catch {}
    return "";
  }

  function hydrateMessageLinkPreview(url) {
    if (!url || linkPreviewCache.has(url) || hydratingPreviewUrls.has(url)) return;
    hydratingPreviewUrls.add(url);
    api(`/api/link-preview?url=${encodeURIComponent(url)}`)
      .then((res) => {
        hydratingPreviewUrls.delete(url);
        const prev = res.preview || null;
        if (prev) {
          linkPreviewCache.set(url, prev);
          if (activeConvId) renderMessages(false);
        }
      })
      .catch(() => {
        hydratingPreviewUrls.delete(url);
      });
  }

  function renderDraftLinkPreview(state, prev = null) {
    const bar = $("composer-link-preview");
    const thumb = $("clp-thumb");
    if (!bar) return;
    if (state === "hidden") {
      bar.hidden = true;
      bar.classList.remove("loading");
      return;
    }
    bar.hidden = false;
    if (state === "loading") {
      bar.classList.add("loading");
      thumb.hidden = true;
      thumb.innerHTML = "";
      $("clp-site").textContent = "🔗";
      $("clp-title").textContent = I18N.t("fetchingPreview");
      $("clp-desc").textContent = draftPreviewUrl;
      return;
    }
    bar.classList.remove("loading");
    if (prev?.imageData) {
      thumb.hidden = false;
      thumb.innerHTML = `<img src="${prev.imageData}" alt="" />${prev.kind === "youtube" ? '<span class="yt-mini-play">▶</span>' : ""}`;
    } else {
      thumb.hidden = true;
      thumb.innerHTML = "";
    }
    $("clp-site").textContent = prev?.siteName || prev?.domain || "";
    $("clp-title").textContent = prev?.title || prev?.domain || prev?.url || "";
    $("clp-desc").textContent = prev?.kind === "youtube" && prev?.author ? prev.author : (prev?.description || prev?.url || "");
  }

  function clearDraftLinkPreview() {
    clearTimeout(draftPreviewTimer);
    if (draftPreviewAbort) {
      try { draftPreviewAbort.abort(); } catch {}
      draftPreviewAbort = null;
    }
    draftLinkPreview = null;
    draftPreviewUrl = "";
    draftPreviewPromise = null;
    renderDraftLinkPreview("hidden");
  }

  function fetchDraftLinkPreview(url) {
    if (!url || dismissedPreviewUrls.has(url)) {
      clearDraftLinkPreview();
      return null;
    }
    draftPreviewUrl = url;
    if (linkPreviewCache.has(url)) {
      const cached = linkPreviewCache.get(url);
      draftLinkPreview = cached;
      if (cached) renderDraftLinkPreview("ready", cached);
      else renderDraftLinkPreview("hidden");
      return Promise.resolve(cached);
    }
    if (draftPreviewAbort) {
      try { draftPreviewAbort.abort(); } catch {}
    }
    const ac = new AbortController();
    draftPreviewAbort = ac;
    draftLinkPreview = null;
    renderDraftLinkPreview("loading");

    const p = api(`/api/link-preview?url=${encodeURIComponent(url)}`, { signal: ac.signal })
      .then((res) => {
        const prev = res.preview || null;
        linkPreviewCache.set(url, prev);
        if (draftPreviewUrl === url && !dismissedPreviewUrls.has(url)) {
          draftLinkPreview = prev;
          if (prev) renderDraftLinkPreview("ready", prev);
          else renderDraftLinkPreview("hidden");
        }
        return prev;
      })
      .catch((err) => {
        if (err?.name !== "AbortError") {
          if (draftPreviewUrl === url) renderDraftLinkPreview("hidden");
        }
        return null;
      });
    draftPreviewPromise = p;
    return p;
  }

  function scheduleLinkPreview(text, immediate = false) {
    const url = extractFirstURL(text);
    clearTimeout(draftPreviewTimer);
    if (!url || dismissedPreviewUrls.has(url)) {
      if (draftPreviewUrl && draftPreviewUrl !== url) clearDraftLinkPreview();
      else if (!url) clearDraftLinkPreview();
      return;
    }
    if (url === draftPreviewUrl && (draftLinkPreview || draftPreviewPromise)) return;
    if (immediate) {
      fetchDraftLinkPreview(url);
    } else {
      draftPreviewTimer = setTimeout(() => fetchDraftLinkPreview(url), 420);
    }
  }

  $("clp-dismiss")?.addEventListener("click", () => {
    if (draftPreviewUrl) dismissedPreviewUrls.add(draftPreviewUrl);
    clearDraftLinkPreview();
  });
  $("ctx-cancel").addEventListener("click", () => {
    if (editingMsg) $("msg-input").value = "";
    clearComposerContext();
    autoResizeInput();
    updateSendButtonMode();
  });

  // --- Composer Input & Typing ---
  const msgInput = $("msg-input");
  function autoResizeInput() {
    msgInput.style.height = "auto";
    msgInput.style.height = Math.min(msgInput.scrollHeight, 130) + "px";
  }

  function updateSendButtonMode() {
    const hasText = msgInput.value.trim().length > 0;
    const btn = $("btn-voice-or-send");
    btn.classList.toggle("send-mode", hasText);
    btn.classList.toggle("mic-mode", !hasText);
    const bombBtn = $("btn-send-bomb");
    if (bombBtn) {
      bombBtn.hidden = !hasText || !!editingMsg;
    }
  }

  function getComposerCharCount() {
    return Array.from(msgInput.value || "").length;
  }

  function emitP2PTypingProgress(force = false) {
    if (!typingActive || !typingConvId) return;
    const conv = conversations.find((c) => c.id === typingConvId);
    if (!conv) return;
    const charCount = getComposerCharCount();
    if (charCount === 0) {
      sendTypingSignal(false);
      return;
    }
    let sentAny = false;
    for (const r of convRecipients(conv)) {
      if (!r.isDemo && P2P.isDirect(r.id)) {
        P2P.sendPacket(r.id, {
          type: "typing",
          data: { conversationId: conv.id, active: true, charCount, direct: true },
        });
        sentAny = true;
      }
    }
    if (sentAny || force) {
      lastP2PTypingChars = charCount;
    }
  }

  function sendTypingSignal(active) {
    const targetConvId = active ? activeConvId : (typingConvId || activeConvId);
    const conv = conversations.find((c) => c.id === targetConvId);
    if (!conv) {
      if (!active) {
        clearInterval(typingP2PInterval);
        typingP2PInterval = null;
        clearTimeout(typingSentTimer);
        typingActive = false;
        typingConvId = null;
        lastP2PTypingChars = -1;
      }
      return;
    }
    if (!isGroupConv(conv) && conv.peer?.isDemo) return;

    if (active) {
      if (typingActive && typingConvId === conv.id) return;
      if (typingActive && typingConvId && typingConvId !== conv.id) {
        sendTypingSignal(false);
      }
      typingActive = true;
      typingConvId = conv.id;
      const charCount = getComposerCharCount();
      lastP2PTypingChars = charCount;

      let sentP2P = false;
      for (const r of convRecipients(conv)) {
        if (!r.isDemo && P2P.isDirect(r.id)) {
          P2P.sendPacket(r.id, {
            type: "typing",
            data: { conversationId: conv.id, active: true, charCount, direct: true },
          });
          sentP2P = true;
        }
      }
      if (!conv.p2pOnly && (!sentP2P || isGroupConv(conv))) {
        // Server relay NEVER receives charCount — only direct P2P peers get live character progress!
        wsSend({ type: "typing", data: { conversationId: conv.id, active: true } });
      }
      clearInterval(typingP2PInterval);
      typingP2PInterval = setInterval(() => emitP2PTypingProgress(false), TYPING_P2P_INTERVAL_MS);
    } else {
      if (!typingActive) return;
      clearInterval(typingP2PInterval);
      typingP2PInterval = null;
      clearTimeout(typingSentTimer);
      typingActive = false;
      typingConvId = null;
      lastP2PTypingChars = -1;

      let sentP2P = false;
      for (const r of convRecipients(conv)) {
        if (!r.isDemo && P2P.isDirect(r.id)) {
          P2P.sendPacket(r.id, {
            type: "typing",
            data: { conversationId: conv.id, active: false, charCount: 0, direct: true },
          });
          sentP2P = true;
        }
      }
      if (!conv.p2pOnly && (!sentP2P || isGroupConv(conv))) {
        wsSend({ type: "typing", data: { conversationId: conv.id, active: false } });
      }
    }
  }

  msgInput.addEventListener("input", () => {
    autoResizeInput();
    updateSendButtonMode();
    scheduleLinkPreview(msgInput.value, false);
    if (msgInput.value.trim()) {
      if (activeConvId && !isChatNearBottom(40)) {
        scrollToBottom(true);
      }
      sendTypingSignal(true);
      clearTimeout(typingSentTimer);
      typingSentTimer = setTimeout(() => sendTypingSignal(false), TYPING_IDLE_STOP_MS);
    } else {
      sendTypingSignal(false);
    }
  });

  msgInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitTextComposer();
    } else if (e.altKey && e.code === "Space") {
      e.preventDefault();
      triggerAICompose();
    }
  });

  // Paste image directly from clipboard — ONLY when no plain text/URL is being pasted!
  // When pasting a URL (e.g., YouTube), immediately prefetch its rich E2EE link preview!
  msgInput.addEventListener("paste", (e) => {
    const pastedText = e.clipboardData?.getData("text/plain") || "";
    if (pastedText.trim()) {
      setTimeout(() => scheduleLinkPreview(msgInput.value, true), 0);
      return;
    }
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) {
          e.preventDefault();
          openAttachmentPolicyModal(f);
          return;
        }
      }
    }
  });

  $("btn-voice-or-send").addEventListener("click", () => {
    if (msgInput.value.trim().length > 0) {
      submitTextComposer();
    } else {
      startVoiceRecording();
    }
  });

  $("btn-send-bomb")?.addEventListener("click", () => {
    if (msgInput.value.trim().length > 0 && !editingMsg) {
      submitTextComposer({ timebombSec: 10 });
    }
  });

  // --- Full Categorized & Searchable Emoji Picker ---
  const RECENT_EMOJI_KEY = "onlyus.recentEmojis";
  const EMOJI_TONE_KEY = "onlyus.emojiTone";
  let recentEmojis = [];
  let selectedEmojiTone = "";
  let emojiSearchQuery = "";
  try {
    const rawRec = JSON.parse(localStorage.getItem(RECENT_EMOJI_KEY) || "[]");
    if (Array.isArray(rawRec)) recentEmojis = rawRec.filter((x) => typeof x === "string" && x.length <= 16).slice(0, 36);
    selectedEmojiTone = localStorage.getItem(EMOJI_TONE_KEY) || "";
  } catch {}

  function recordRecentEmoji(em) {
    recentEmojis = [em, ...recentEmojis.filter((x) => x !== em)].slice(0, 36);
    try { localStorage.setItem(RECENT_EMOJI_KEY, JSON.stringify(recentEmojis)); } catch {}
  }

  function insertEmojiAtCursor(em) {
    const start = msgInput.selectionStart ?? msgInput.value.length;
    const end = msgInput.selectionEnd ?? msgInput.value.length;
    msgInput.value = msgInput.value.slice(0, start) + em + msgInput.value.slice(end);
    msgInput.selectionStart = msgInput.selectionEnd = start + em.length;
    autoResizeInput();
    updateSendButtonMode();
    if (activeConvId && !isChatNearBottom(40)) {
      scrollToBottom(true);
    }
    recordRecentEmoji(em);
    if (activeEmojiCat === "recent" && !emojiSearchQuery) {
      renderEmojiGrid();
    }
    msgInput.focus();
  }

  function renderEmojiTones() {
    const wrap = $("emoji-tones");
    if (!wrap) return;
    wrap.innerHTML = "";
    for (const tone of EMOJIS.SKIN_TONES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emoji-tone-btn" + (tone.id === selectedEmojiTone ? " active" : "");
      b.textContent = tone.swatch;
      b.title = `Skin tone: ${tone.label}`;
      b.setAttribute("aria-label", `Skin tone: ${tone.label}`);
      b.addEventListener("click", () => {
        selectedEmojiTone = tone.id;
        try { localStorage.setItem(EMOJI_TONE_KEY, selectedEmojiTone); } catch {}
        renderEmojiTones();
        renderEmojiGrid();
      });
      wrap.appendChild(b);
    }
  }

  function initEmojiPicker() {
    const catsEl = $("emoji-cats");
    if (!catsEl) return;
    catsEl.innerHTML = "";
    activeEmojiCat = recentEmojis.length ? "recent" : (EMOJIS.CATEGORIES[0]?.id || "smileys");

    const tabs = [
      { id: "recent", icon: "🕒", title: "Recently Used" },
      ...EMOJIS.CATEGORIES.map((c) => ({ id: c.id, icon: c.icon, title: c.title })),
    ];

    for (const tab of tabs) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emoji-cat-btn" + (tab.id === activeEmojiCat ? " active" : "");
      b.dataset.emojiCat = tab.id;
      b.textContent = tab.icon;
      b.title = tab.title;
      b.setAttribute("aria-label", tab.title);
      b.addEventListener("click", () => {
        activeEmojiCat = tab.id;
        emojiSearchQuery = "";
        const inp = $("emoji-search-input");
        if (inp) inp.value = "";
        const clr = $("emoji-search-clear");
        if (clr) clr.hidden = true;
        renderEmojiGrid();
      });
      catsEl.appendChild(b);
    }

    const searchInp = $("emoji-search-input");
    const searchClr = $("emoji-search-clear");
    if (searchInp && !searchInp.dataset.wired) {
      searchInp.dataset.wired = "1";
      searchInp.addEventListener("input", () => {
        emojiSearchQuery = searchInp.value.trim();
        if (searchClr) searchClr.hidden = !emojiSearchQuery;
        renderEmojiGrid();
      });
      searchInp.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          setEmojiOpen(false);
          msgInput.focus();
        }
      });
    }
    if (searchClr && !searchClr.dataset.wired) {
      searchClr.dataset.wired = "1";
      searchClr.addEventListener("click", () => {
        emojiSearchQuery = "";
        if (searchInp) {
          searchInp.value = "";
          searchInp.focus();
        }
        searchClr.hidden = true;
        renderEmojiGrid();
      });
    }

    renderEmojiTones();
    renderEmojiGrid();
  }

  function renderEmojiGrid() {
    const grid = $("emoji-grid");
    const titleEl = $("emoji-cat-title");
    if (!grid) return;

    document.querySelectorAll(".emoji-cat-btn").forEach((b) => {
      b.classList.toggle("active", !emojiSearchQuery && b.dataset.emojiCat === activeEmojiCat);
    });

    let list = [];
    let label = "";
    let applyTone = true;

    if (emojiSearchQuery) {
      list = EMOJIS.search(emojiSearchQuery);
      label = list.length ? `Results (${list.length})` : "No matches";
    } else if (activeEmojiCat === "recent") {
      list = recentEmojis;
      label = "Recently Used";
      applyTone = false;
    } else {
      const cat = EMOJIS.CATEGORIES.find((c) => c.id === activeEmojiCat) || EMOJIS.CATEGORIES[0];
      list = cat ? cat.items.map((it) => it[0]) : [];
      label = cat ? cat.title : "Emojis";
    }

    if (titleEl) titleEl.textContent = label;
    grid.innerHTML = "";
    grid.scrollTop = 0;

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "emoji-empty";
      empty.textContent = emojiSearchQuery
        ? `No emojis found for “${emojiSearchQuery}”`
        : "No recently used emojis yet — pick any category above!";
      grid.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const rawEm of list) {
      const em = applyTone ? EMOJIS.applySkinTone(rawEm, selectedEmojiTone) : rawEm;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emoji-btn";
      b.textContent = em;
      b.addEventListener("click", () => insertEmojiAtCursor(em));
      frag.appendChild(b);
    }
    grid.appendChild(frag);
  }

  function setEmojiOpen(open) {
    const picker = $("emoji-picker");
    if (!picker) return;
    picker.hidden = !open;
    if (open) {
      if (activeEmojiCat === "recent" && !recentEmojis.length && !emojiSearchQuery) {
        activeEmojiCat = EMOJIS.CATEGORIES[0]?.id || "smileys";
      }
      renderEmojiGrid();
      if (window.innerWidth > 820) {
        setTimeout(() => {
          try { $("emoji-search-input")?.focus({ preventScroll: true }); } catch {}
        }, 30);
      }
    }
  }

  $("btn-emoji").addEventListener("click", (e) => {
    e.stopPropagation();
    setEmojiOpen($("emoji-picker").hidden);
  });
  document.addEventListener("click", (e) => {
    if (!$("emoji-picker").hidden && !e.target.closest("#emoji-picker") && !e.target.closest("#btn-emoji")) {
      setEmojiOpen(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("emoji-picker").hidden) {
      setEmojiOpen(false);
      msgInput.focus();
    }
  });

  // --- File Attachments + Drag & Drop + View Limit / Survival Policy Picker ---
  function formatPolicyTtlLabel(ttl) {
    switch (String(ttl || "").toLowerCase()) {
      case "1d": return I18N.t("policyTtl1d");
      case "1w": return I18N.t("policyTtl1w");
      case "1m": return I18N.t("policyTtl1m");
      case "3m": return I18N.t("policyTtl3m");
      case "6m": return I18N.t("policyTtl6m");
      case "12m": return I18N.t("policyTtl12m");
      default: return I18N.t("policyTtlLifetime");
    }
  }

  function appendMediaPolicyBadges(bubble, pol) {
    if (!pol || (!pol.maxViews && !pol.ttl)) return;
    const wrap = document.createElement("div");
    wrap.className = "msg-policy-badges";
    if (pol.maxViews > 0) {
      const left = Math.max(0, pol.maxViews - pol.viewsUsed);
      wrap.innerHTML += `<span class="msg-policy-tag">👁️ ${left}/${pol.maxViews}</span>`;
    }
    if (pol.ttl) {
      wrap.innerHTML += `<span class="msg-policy-tag">⏳ ${escapeHtml(formatPolicyTtlLabel(pol.ttl))}</span>`;
    }
    bubble.appendChild(wrap);
  }

  async function openEphemeralAttachment(m, p, conv) {
    if (!m || m.mediaGone || isMessageMediaExpired(m)) {
      await destroyMessageAttachmentLocally(m);
      renderMessages(false);
      return;
    }
    const pol = effectiveMediaPolicy(m);
    const mine = m.senderId === me?.id;
    const url = await resolveMediaUrl(m, conv, { ephemeral: !mine });
    if (!url) {
      await destroyMessageAttachmentLocally(m);
      renderMessages(false);
      showToast(I18N.t("policyGoneSub"));
      return;
    }

    const body = $("ephem-viewer-body");
    body.innerHTML = "";
    if (p.kind === "image") {
      const img = document.createElement("img");
      img.src = url;
      img.alt = p.caption || p.fileName || "Photo";
      body.appendChild(img);
    } else if (p.kind === "video") {
      const v = document.createElement("video");
      v.src = url;
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      body.appendChild(v);
    } else if (p.kind === "voice") {
      const a = document.createElement("audio");
      a.src = url;
      a.controls = true;
      a.autoplay = true;
      body.appendChild(a);
    } else {
      const box = document.createElement("div");
      box.className = "att-preview-file";
      const dl = document.createElement("a");
      dl.href = url;
      dl.download = p.fileName || "attachment";
      dl.className = "btn primary";
      dl.textContent = `⬇ ${p.fileName || I18N.t("file")}`;
      box.innerHTML = `<span class="att-ico">📎</span>`;
      box.appendChild(dl);
      body.appendChild(box);
    }

    const capEl = $("ephem-viewer-caption");
    if (p.caption) {
      capEl.textContent = p.caption;
      capEl.hidden = false;
    } else {
      capEl.hidden = true;
    }

    const remainingAfter = mine ? Math.max(0, pol.maxViews - pol.viewsUsed) : Math.max(0, pol.maxViews - pol.viewsUsed - 1);
    $("ephem-viewer-pill").textContent = mine
      ? I18N.t("policySentViews").replace("{used}", String(pol.viewsUsed)).replace("{max}", String(pol.maxViews))
      : (remainingAfter === 0 ? "🔥 Last view — will be destroyed on close" : `👁️ ${I18N.t("policyViewsLeft").replace("{n}", String(remainingAfter))}`);
    $("ephem-viewer-title").textContent = p.fileName || (p.kind === "image" ? I18N.t("photo") : p.kind);

    ephemViewerState = { msg: m, conv, url, revokeOnClose: !mine, willDestroy: false };
    $("ephem-viewer-dialog").showModal();

    // Consume view on the server / DB (for recipients)
    if (!mine) {
      if (m.transport === "p2p") {
        m.mediaViewsUsed = Number(m.mediaViewsUsed || 0) + 1;
        const exhausted = pol.maxViews > 0 && m.mediaViewsUsed >= pol.maxViews;
        ephemViewerState.willDestroy = exhausted;
        if (exhausted) {
          await destroyMessageAttachmentLocally(m);
        } else {
          await DB.saveP2PMessage(stripTransient(m)).catch(() => {});
        }
        // Notify sender over P2P so sender's DB & bubble also mirror views / Gone icon!
        for (const r of convRecipients(conv)) {
          if (!r.isDemo && P2P.isDirect(r.id)) {
            P2P.sendPacket(r.id, {
              type: "msgUpdate",
              data: {
                conversationId: conv.id,
                messageId: m.id,
                action: "mediaView",
                mediaViewsUsed: m.mediaViewsUsed,
                mediaGone: exhausted,
              },
            });
          }
        }
      } else {
        try {
          const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(m.id)}/view`, {
            method: "POST",
          });
          if (res?.message) {
            m.mediaViewsUsed = res.message.mediaViewsUsed;
            if (res.message.mediaGone) {
              ephemViewerState.willDestroy = true;
              await destroyMessageAttachmentLocally(m);
            }
          }
        } catch {}
      }
    }
  }

  function closeEphemeralViewer() {
    const st = ephemViewerState;
    ephemViewerState = null;
    if ($("ephem-viewer-dialog").open) $("ephem-viewer-dialog").close();
    $("ephem-viewer-body").innerHTML = "";
    if (st?.url && st.revokeOnClose) {
      try { URL.revokeObjectURL(st.url); } catch {}
    }
    if (activeConvId) renderMessages(false);
    renderSidebar();
  }
  $("ephem-viewer-close")?.addEventListener("click", closeEphemeralViewer);
  $("ephem-viewer-dialog")?.addEventListener("close", () => {
    if (ephemViewerState) closeEphemeralViewer();
  });

  $("btn-attach").addEventListener("click", () => $("file-input").click());
  $("file-input").addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f) openAttachmentPolicyModal(f);
  });

  function clearPendingAttachment() {
    pendingAttachFile = null;
    if (pendingAttachPreviewUrl) {
      try { URL.revokeObjectURL(pendingAttachPreviewUrl); } catch {}
      pendingAttachPreviewUrl = "";
    }
    $("att-preview").innerHTML = "";
  }

  function setAttachPolicyPill(groupSelector, attr, value) {
    document.querySelectorAll(`${groupSelector} .policy-pill`).forEach((b) => {
      b.classList.toggle("active", b.dataset[attr] === String(value));
    });
  }

  document.querySelectorAll("#att-views-pills .policy-pill").forEach((b) => {
    b.addEventListener("click", () => setAttachPolicyPill("#att-views-pills", "views", b.dataset.views));
  });
  document.querySelectorAll("#att-ttl-pills .policy-pill").forEach((b) => {
    b.addEventListener("click", () => setAttachPolicyPill("#att-ttl-pills", "ttl", b.dataset.ttl));
  });
  $("attach-policy-dialog")?.addEventListener("close", clearPendingAttachment);

  function openAttachmentPolicyModal(file) {
    if (!activeConv()) return;
    const lowerName = (file.name || "").toLowerCase();
    if (file.type === "image/gif" || lowerName.endsWith(".gif")) {
      showToast(I18N.t("errGifBlocked"));
      return;
    }
    if (file.size > 60 * 1024 * 1024) {
      showToast("File is too large (max 60 MB)");
      return;
    }
    clearPendingAttachment();
    pendingAttachFile = file;
    $("att-caption").value = "";
    setAttachPolicyPill("#att-views-pills", "views", "0");
    setAttachPolicyPill("#att-ttl-pills", "ttl", "");

    const prev = $("att-preview");
    prev.innerHTML = "";
    if (file.type.startsWith("image/")) {
      pendingAttachPreviewUrl = URL.createObjectURL(file);
      const img = document.createElement("img");
      img.src = pendingAttachPreviewUrl;
      prev.appendChild(img);
    } else if (file.type.startsWith("video/")) {
      pendingAttachPreviewUrl = URL.createObjectURL(file);
      const vid = document.createElement("video");
      vid.src = pendingAttachPreviewUrl;
      vid.controls = true;
      vid.playsInline = true;
      prev.appendChild(vid);
    } else if (file.type.startsWith("audio/")) {
      pendingAttachPreviewUrl = URL.createObjectURL(file);
      const aud = document.createElement("audio");
      aud.src = pendingAttachPreviewUrl;
      aud.controls = true;
      prev.appendChild(aud);
    } else {
      prev.innerHTML = `<div class="att-preview-file"><span class="att-ico">📎</span><strong>${escapeHtml(file.name || "attachment")}</strong></div>`;
    }
    $("att-file-meta").textContent = `${file.name || "attachment"} · ${humanBytes(file.size)}`;
    $("attach-policy-dialog").showModal();
  }

  $("attach-policy-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = pendingAttachFile;
    if (!file) return;
    const caption = $("att-caption").value.trim();
    const maxViews = Number(document.querySelector("#att-views-pills .policy-pill.active")?.dataset.views || 0);
    const ttl = document.querySelector("#att-ttl-pills .policy-pill.active")?.dataset.ttl || "";
    $("attach-policy-dialog").close();
    await handleFileSend(file, caption, { maxViews, ttl });
  });

  async function handleFileSend(file, caption = "", mediaPolicy = null) {
    if (!activeConv()) return;
    const lowerName = (file.name || "").toLowerCase();
    if (file.type === "image/gif" || lowerName.endsWith(".gif")) {
      showToast(I18N.t("errGifBlocked"));
      return;
    }
    if (file.size > 60 * 1024 * 1024) {
      showToast("File is too large (max 60 MB)");
      return;
    }
    let kind = "file";
    if (file.type.startsWith("image/")) kind = "image";
    else if (file.type.startsWith("video/")) kind = "video";
    else if (file.type.startsWith("audio/")) kind = "voice";

    const payload = {
      kind,
      caption,
      fileName: file.name || "attachment",
      fileSize: file.size,
      mime: file.type || "application/octet-stream",
      replyTo: replyToMsg ? replyToMsg.id : "",
      mediaPolicy: mediaPolicy || { maxViews: 0, ttl: "" },
    };
    clearComposerContext();
    try {
      await sendEncryptedPayload(payload, file);
    } catch (err) {
      showToast(err.message);
    }
  }

  // Drag & Drop on active chat
  const activeChatEl = $("active-chat");
  let dragDepth = 0;
  activeChatEl.addEventListener("dragenter", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault();
      dragDepth++;
      $("drop-overlay").hidden = false;
    }
  });
  activeChatEl.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  activeChatEl.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $("drop-overlay").hidden = true;
  });
  activeChatEl.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    $("drop-overlay").hidden = true;
    const files = e.dataTransfer?.files;
    if (files?.length === 1) {
      openAttachmentPolicyModal(files[0]);
    } else if (files?.length > 1) {
      for (const f of files) handleFileSend(f);
    }
  });

  // --- Voice Recording + Live Waveform + On-Device Speech-to-Text ---
  function pickAudioMime() {
    if (!window.MediaRecorder) return "";
    for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
      if (MediaRecorder.isTypeSupported(t)) return t;
    }
    return "";
  }

  async function startVoiceRecording() {
    if (!activeConv()) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      showToast(I18N.t("errVoiceUnsupported"));
      return;
    }
    setEmojiOpen(false);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      showToast(I18N.t("errMediaDenied"));
      return;
    }

    const mime = pickAudioMime();
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    const chunks = [];
    const started = Date.now();

    // Live Web Audio Analyser for smooth animated waveform bars
    let audioCtx = null;
    let rafId = 0;
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      src.connect(analyser);
      const dataArr = new Uint8Array(analyser.frequencyBinCount);
      const canvas = $("rec-wave");
      const ctx = canvas.getContext("2d");
      const drawWave = () => {
        rafId = requestAnimationFrame(drawWave);
        analyser.getByteFrequencyData(dataArr);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const bars = 24;
        const gap = 3;
        const bw = (canvas.width - gap * (bars - 1)) / bars;
        ctx.fillStyle = "#10b981";
        for (let i = 0; i < bars; i++) {
          const val = dataArr[i % dataArr.length] / 255;
          const h = Math.max(4, val * (canvas.height - 4));
          const x = i * (bw + gap);
          const y = (canvas.height - h) / 2;
          ctx.beginPath();
          ctx.roundRect ? ctx.roundRect(x, y, bw, h, 3) : ctx.fillRect(x, y, bw, h);
          ctx.fill();
        }
      };
      drawWave();
    } catch {}

    // On-device SpeechRecognition for instant private voice-to-text!
    let speech = null;
    let liveTranscript = "";
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const trEl = $("rec-live-transcript");
    trEl.textContent = "";
    trEl.hidden = true;
    if (SR) {
      try {
        speech = new SR();
        speech.continuous = true;
        speech.interimResults = true;
        speech.lang = I18N.getLang() === "de" ? "de-DE" : "en-US";
        speech.onresult = (ev) => {
          let txt = "";
          for (let i = 0; i < ev.results.length; i++) txt += ev.results[i][0].transcript + " ";
          liveTranscript = txt.trim();
          if (liveTranscript) {
            trEl.textContent = "“" + liveTranscript + "”";
            trEl.hidden = false;
          }
        };
        speech.start();
      } catch {}
    }

    recorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    recorder.onstop = async () => {
      cancelAnimationFrame(rafId);
      try { speech?.stop(); } catch {}
      try { audioCtx?.close(); } catch {}
      stream.getTracks().forEach((t) => t.stop());
      const discard = !voiceRec || voiceRec.discard;
      const ms = Date.now() - started;
      const type = recorder.mimeType || mime || "audio/webm";
      voiceRec = null;
      $("composer-main").hidden = false;
      $("voice-rec-bar").hidden = true;
      if (discard || ms < 350 || !chunks.length) return;
      const blob = new Blob(chunks, { type });
      const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
      const recMaxViews = Number($("rec-max-views")?.value || 0);
      const recTtl = $("rec-ttl")?.value || "";
      if ($("rec-max-views")) $("rec-max-views").value = "0";
      if ($("rec-ttl")) $("rec-ttl").value = "";
      await sendEncryptedPayload({
        kind: "voice",
        fileName: `voice.${ext}`,
        mime: type,
        durationMs: Math.round(ms),
        transcript: liveTranscript,
        replyTo: replyToMsg ? replyToMsg.id : "",
        mediaPolicy: { maxViews: recMaxViews, ttl: recTtl },
      }, blob);
      clearComposerContext();
    };

    voiceRec = {
      recorder,
      discard: false,
      timer: setInterval(() => {
        const ms = Date.now() - started;
        $("rec-timer").textContent = fmtDur(ms);
        if (ms >= 120000) stopVoiceRecording(false);
      }, 200),
    };

    $("composer-main").hidden = true;
    $("voice-rec-bar").hidden = false;
    $("rec-timer").textContent = "0:00";
    recorder.start(250);
  }

  function stopVoiceRecording(discard) {
    if (!voiceRec) return;
    clearInterval(voiceRec.timer);
    voiceRec.discard = discard;
    if (voiceRec.recorder.state !== "inactive") voiceRec.recorder.stop();
  }

  $("btn-rec-cancel").addEventListener("click", () => stopVoiceRecording(true));
  $("btn-rec-send").addEventListener("click", () => stopVoiceRecording(false));

  // --- In-App Camera (Take Photo or Record Video) ---
  $("btn-camera").addEventListener("click", () => openCameraModal());
  if ($("btn-poll")) {
    $("btn-poll").addEventListener("click", () => openCreatePollModal());
  }
  if ($("btn-channel-polls")) {
    $("btn-channel-polls").addEventListener("click", () => openChannelPollsModal());
  }
  if ($("btn-ch-polls-new")) {
    $("btn-ch-polls-new").addEventListener("click", () => {
      $("channel-polls-dialog")?.close();
      openCreatePollModal();
    });
  }
  document.querySelectorAll(".ch-poll-filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      channelPollsFilter = btn.dataset.pollFilter || "all";
      renderChannelPollsModalList();
    });
  });
  document.querySelectorAll(".poll-type-btn").forEach((btn) => {
    btn.addEventListener("click", () => setPollDraftType(btn.dataset.pollType || "text"));
  });
  if ($("btn-poll-add-opt")) {
    $("btn-poll-add-opt").addEventListener("click", () => {
      if (pollDraftType === "datetime") {
        if (pollDraftDateOptions.length >= 10) return;
        pollDraftDateOptions.push(makeDefaultDateOption(pollDraftDateOptions.length + 1));
        renderPollOptionInputs();
      } else {
        if (pollDraftOptions.length >= 10) return;
        pollDraftOptions.push("");
        renderPollOptionInputs(pollDraftOptions.length - 1);
      }
    });
  }
  if ($("poll-form")) {
    $("poll-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("poll-form-err");
      errEl.hidden = true;
      const conv = activeConv();
      if (!conv || !isGroupConv(conv)) {
        errEl.textContent = "Polls can only be sent in group chats.";
        errEl.hidden = false;
        return;
      }
      const question = $("poll-question-input").value.trim();
      if (!question) {
        errEl.textContent = "Please enter a poll question.";
        errEl.hidden = false;
        $("poll-question-input").focus();
        return;
      }
      let builtOptions = [];
      if (pollDraftType === "datetime") {
        const cleanDates = pollDraftDateOptions.filter((d) => d && String(d.date || "").trim());
        if (cleanDates.length < 2) {
          errEl.textContent = "Please enter at least 2 date options.";
          errEl.hidden = false;
          return;
        }
        builtOptions = cleanDates.map((d, idx) => {
          const item = {
            id: idx,
            date: String(d.date).trim(),
            startTime: d.allDay ? "" : String(d.startTime || "").trim(),
            endTime: d.allDay ? "" : String(d.endTime || "").trim(),
            allDay: !!d.allDay || !String(d.startTime || "").trim(),
            note: String(d.note || "").trim(),
          };
          item.text = formatPollDateOption(item);
          return item;
        });
      } else {
        const cleanOpts = pollDraftOptions.map((s) => s.trim()).filter(Boolean);
        if (cleanOpts.length < 2) {
          errEl.textContent = "Please enter at least 2 poll options.";
          errEl.hidden = false;
          return;
        }
        builtOptions = cleanOpts.map((text, idx) => ({ id: idx, text }));
      }
      const payload = {
        kind: "poll",
        text: (pollDraftType === "datetime" ? "📅 " : "📊 ") + question,
        poll: {
          question,
          pollType: pollDraftType,
          options: builtOptions,
          allowMultiple: $("poll-multi").checked,
          anonymous: $("poll-anon").checked,
        },
      };
      $("poll-dialog").close();
      await sendEncryptedPayload(payload);
    });
  }
  if ($("poll-close-form")) {
    $("poll-close-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!closingPollState?.msg) return;
      const checked = Array.from($("poll-close-options").querySelectorAll('input[type="checkbox"]:checked'))
        .map((cb) => Number(cb.value))
        .filter(Number.isInteger);
      const comment = ($("poll-close-comment").value || "").trim();
      const targetMsg = closingPollState.msg;
      closingPollState = null;
      $("poll-close-dialog").close();
      await closePollMessage(targetMsg, checked, comment);
    });
  }
  if ($("poll-cal-create-new")) {
    $("poll-cal-create-new").addEventListener("change", () => {
      $("poll-cal-new-name").hidden = !$("poll-cal-create-new").checked;
    });
  }
  function collectSelectedPollCalendarEvents() {
    if (!pollCalModalState) return [];
    const title = ($("poll-cal-title").value || "").trim();
    const location = ($("poll-cal-location").value || "").trim();
    const notes = ($("poll-cal-notes").value || "").trim();
    const chosenIdxs = new Set(
      Array.from($("poll-cal-dates").querySelectorAll('input[type="checkbox"]:checked')).map((cb) => Number(cb.value))
    );
    return pollCalModalState.dateOpts
      .filter((x) => chosenIdxs.has(x.idx))
      .map((x) => pollOptionToCalendarEvent(x.opt, title, location, notes));
  }
  if ($("btn-poll-cal-ics")) {
    $("btn-poll-cal-ics").addEventListener("click", () => {
      showErr($("poll-cal-err"), "");
      const events = collectSelectedPollCalendarEvents();
      if (!events.length) {
        showErr($("poll-cal-err"), "Select at least one date option.");
        return;
      }
      downloadPollEventsICS(events, $("poll-cal-title").value || "onlyus-event");
      showToast(`Downloaded ${events.length} event${events.length === 1 ? "" : "s"} (.ics)`);
    });
  }
  if ($("poll-cal-form")) {
    $("poll-cal-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showErr($("poll-cal-err"), "");
      const events = collectSelectedPollCalendarEvents();
      if (!events.length) {
        showErr($("poll-cal-err"), "Select at least one date option.");
        return;
      }
      const calendarIds = Array.from($("poll-cal-list").querySelectorAll('input[type="checkbox"]:checked'))
        .map((cb) => cb.value)
        .filter(Boolean);
      const createCalendarName = $("poll-cal-create-new").checked
        ? (($("poll-cal-new-name").value || "").trim() || "My Calendar")
        : "";
      if (!calendarIds.length && !createCalendarName) {
        showErr($("poll-cal-err"), "Select at least one connected calendar (or create a local calendar).");
        return;
      }
      const btn = $("btn-poll-cal-submit");
      btn.disabled = true;
      try {
        const res = await api("/api/calendars/events", {
          method: "POST",
          body: JSON.stringify({ calendarIds, createCalendarName, events }),
        });
        $("poll-cal-dialog").close();
        const calCount = (res.calendars || []).length;
        showToast(`📅 Added ${events.length} event${events.length === 1 ? "" : "s"} to ${calCount} calendar${calCount === 1 ? "" : "s"}`);
        if (typeof loadCalendars === "function") {
          loadCalendars().catch(() => {});
        }
      } catch (err) {
        showErr($("poll-cal-err"), err.message || "Could not add to calendar");
      } finally {
        btn.disabled = false;
      }
    });
  }
  $("cam-close").addEventListener("click", closeCameraModal);
  $("camera-dialog").addEventListener("close", cleanupCamera);

  document.querySelectorAll(".cam-mode-btn").forEach((b) => {
    b.addEventListener("click", () => {
      if (!camState || camState.recording) return;
      camState.mode = b.dataset.camMode;
      document.querySelectorAll(".cam-mode-btn").forEach((x) => x.classList.toggle("active", x === b));
      resetCameraPreview();
    });
  });

  $("cam-flip").addEventListener("click", async () => {
    if (!camState || camState.recording) return;
    camState.facing = camState.facing === "user" ? "environment" : "user";
    await startCameraStream();
  });

  $("cam-shutter").addEventListener("click", () => {
    if (!camState) return;
    if (camState.mode === "photo") {
      captureCameraPhoto();
    } else if (!camState.recording) {
      startCameraVideo();
    } else {
      stopCameraVideo();
    }
  });

  $("cam-retake").addEventListener("click", () => resetCameraPreview());

  $("cam-send").addEventListener("click", async () => {
    if (!camState?.capturedBlob) return;
    const blob = camState.capturedBlob;
    const kind = camState.mode === "video" ? "video" : "image";
    const ext = kind === "video" ? (blob.type.includes("mp4") ? "mp4" : "webm") : "jpg";
    const caption = $("cam-caption").value.trim();
    const camMaxViews = Number($("cam-max-views")?.value || 0);
    const camTtl = $("cam-ttl")?.value || "";
    if ($("cam-max-views")) $("cam-max-views").value = "0";
    if ($("cam-ttl")) $("cam-ttl").value = "";
    closeCameraModal();
    await sendEncryptedPayload({
      kind,
      caption,
      fileName: `capture.${ext}`,
      mime: blob.type || (kind === "video" ? "video/webm" : "image/jpeg"),
      replyTo: replyToMsg ? replyToMsg.id : "",
      mediaPolicy: { maxViews: camMaxViews, ttl: camTtl },
    }, blob);
    clearComposerContext();
  });

  async function openCameraModal() {
    showErr($("cam-error"), "");
    camState = { mode: "photo", facing: "user", stream: null, recorder: null, recording: false, capturedBlob: null, timer: null };
    document.querySelectorAll(".cam-mode-btn").forEach((b) => b.classList.toggle("active", b.dataset.camMode === "photo"));
    resetCameraPreview();
    $("camera-dialog").showModal();
    await startCameraStream();
  }

  async function startCameraStream() {
    if (!camState) return;
    if (camState.stream) camState.stream.getTracks().forEach((t) => t.stop());
    try {
      camState.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: camState.facing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: true,
      });
      const v = $("cam-preview");
      v.srcObject = camState.stream;
      v.play().catch(() => {});
    } catch {
      showErr($("cam-error"), I18N.t("errMediaDenied"));
    }
  }

  function resetCameraPreview() {
    if (camState) camState.capturedBlob = null;
    $("cam-preview").hidden = false;
    $("cam-photo-preview").hidden = true;
    $("cam-video-preview").hidden = true;
    $("cam-caption-wrap").hidden = true;
    $("cam-caption").value = "";
    $("cam-shutter").hidden = false;
    $("cam-shutter").classList.remove("recording");
    $("cam-flip").hidden = false;
    $("cam-retake").hidden = true;
    $("cam-send").hidden = true;
    $("cam-rec-badge").hidden = true;
  }

  function captureCameraPhoto() {
    const v = $("cam-preview");
    if (!v.videoWidth) return;
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0);
    c.toBlob((blob) => {
      if (!blob || !camState) return;
      camState.capturedBlob = blob;
      $("cam-photo-preview").src = URL.createObjectURL(blob);
      $("cam-preview").hidden = true;
      $("cam-photo-preview").hidden = false;
      $("cam-caption-wrap").hidden = false;
      $("cam-shutter").hidden = true;
      $("cam-flip").hidden = true;
      $("cam-retake").hidden = false;
      $("cam-send").hidden = false;
    }, "image/jpeg", 0.88);
  }

  function startCameraVideo() {
    if (!camState?.stream || !window.MediaRecorder) return;
    let mime = "";
    for (const t of ["video/webm;codecs=vp9,opus", "video/webm", "video/mp4"]) {
      if (MediaRecorder.isTypeSupported(t)) { mime = t; break; }
    }
    const rec = mime ? new MediaRecorder(camState.stream, { mimeType: mime }) : new MediaRecorder(camState.stream);
    const chunks = [];
    const started = Date.now();
    rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    rec.onstop = () => {
      if (!camState) return;
      clearInterval(camState.timer);
      camState.recording = false;
      $("cam-rec-badge").hidden = true;
      $("cam-shutter").classList.remove("recording");
      const blob = new Blob(chunks, { type: rec.mimeType || mime || "video/webm" });
      camState.capturedBlob = blob;
      const vp = $("cam-video-preview");
      vp.src = URL.createObjectURL(blob);
      $("cam-preview").hidden = true;
      vp.hidden = false;
      $("cam-caption-wrap").hidden = false;
      $("cam-shutter").hidden = true;
      $("cam-flip").hidden = true;
      $("cam-retake").hidden = false;
      $("cam-send").hidden = false;
    };
    camState.recorder = rec;
    camState.recording = true;
    $("cam-shutter").classList.add("recording");
    $("cam-rec-badge").hidden = false;
    $("cam-rec-badge").textContent = "● 0:00";
    camState.timer = setInterval(() => {
      const ms = Date.now() - started;
      $("cam-rec-badge").textContent = "● " + fmtDur(ms);
      if (ms >= 60000) stopCameraVideo();
    }, 250);
    rec.start(250);
  }

  function stopCameraVideo() {
    if (camState?.recorder && camState.recorder.state !== "inactive") {
      camState.recorder.stop();
    }
  }

  function closeCameraModal() {
    $("camera-dialog").close();
    cleanupCamera();
  }

  function cleanupCamera() {
    if (!camState) return;
    clearInterval(camState.timer);
    if (camState.recorder && camState.recorder.state !== "inactive") {
      try { camState.recorder.stop(); } catch {}
    }
    if (camState.stream) camState.stream.getTracks().forEach((t) => t.stop());
    camState = null;
  }

  // --- Groups: Create Group & Group Info / Members Modals ---
  function renderMemberPickList(container, people, disabledIds = new Set()) {
    container.innerHTML = "";
    const eligible = people.filter((p) => !disabledIds.has(p.id));
    if (!eligible.length) {
      container.innerHTML = `<p class="muted small" style="padding:6px 2px">No other contacts available.</p>`;
      return;
    }
    for (const p of eligible) {
      const hasKey = !!p.publicKeyJwk;
      const row = document.createElement("label");
      row.className = "member-pick-row" + (hasKey ? "" : " disabled");
      row.innerHTML = `
        <input type="checkbox" value="${escapeHtml(p.id)}" ${hasKey ? "" : "disabled"} />
        <div class="avatar sm"></div>
        <div class="member-pick-meta">
          <strong>${escapeHtml(p.nickname)}${p.isDemo ? " (Demo)" : ""}</strong>
          <small>@${escapeHtml(p.handle)}${hasKey ? (p.online || p.isDemo ? " · Online · E2EE Ready" : " · E2EE Ready") : " · Waiting for first login"}</small>
        </div>
      `;
      renderAvatar(row.querySelector(".avatar"), p, true);
      container.appendChild(row);
    }
  }

  $("btn-new-group").addEventListener("click", () => {
    $("cg-title").value = "";
    $("cg-p2p-only").checked = false;
    showErr($("cg-error"), "");
    renderMemberPickList($("cg-member-list"), contacts);
    $("create-group-dialog").showModal();
  });

  $("create-group-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("cg-error"), "");
    const title = $("cg-title").value.trim();
    const p2pOnly = $("cg-p2p-only").checked;
    const checkedIds = [...$("cg-member-list").querySelectorAll("input:checked")].map((i) => i.value);
    if (!title) {
      showErr($("cg-error"), "Please enter a group name.");
      return;
    }
    if (!checkedIds.length) {
      showErr($("cg-error"), "Select at least one contact.");
      return;
    }
    try {
      const b = crypto.getRandomValues(new Uint8Array(12));
      const convId = "grp:" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      const { rawBytes } = await CRYPTO.generateGroupKey(convId);

      // Wrap the AES-256-GCM group key for ourselves AND every selected member!
      const memberKeys = [];
      const selfWrapped = await CRYPTO.wrapGroupKeyForMember(myPrivKey, myPubJwk, convId, rawBytes);
      memberKeys.push({ userId: me.id, encryptedKey: selfWrapped.encryptedKey, iv: selfWrapped.iv });

      for (const uid of checkedIds) {
        const c = findContact(uid);
        if (!c?.publicKeyJwk) continue;
        const wrapped = await CRYPTO.wrapGroupKeyForMember(myPrivKey, c.publicKeyJwk, convId, rawBytes);
        memberKeys.push({ userId: uid, encryptedKey: wrapped.encryptedKey, iv: wrapped.iv });
      }

      const res = await api("/api/conversations/group", {
        method: "POST",
        body: JSON.stringify({ id: convId, title, p2pOnly, members: memberKeys }),
      });
      const conv = res.conversation;
      const idx = conversations.findIndex((c) => c.id === conv.id);
      if (idx >= 0) conversations[idx] = conv;
      else conversations.unshift(conv);
      $("create-group-dialog").close();
      sideTab = "all";
      document.querySelector('[data-side-tab="all"]')?.click();
      await openConversation(conv.id);
    } catch (err) {
      showErr($("cg-error"), err.message);
    }
  });

  $("btn-group-info").addEventListener("click", openGroupInfoModal);

  function openGroupInfoModal() {
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) return;
    renderGroupInfoModal(conv);
    $("group-info-dialog").showModal();
  }

  function renderGroupInfoModal(conv) {
    showErr($("gi-error"), "");
    $("gi-title-input").value = conv.title || "";
    $("gi-p2p-only").checked = !!conv.p2pOnly;

    const list = $("gi-members-list");
    list.innerHTML = "";
    const existingIds = new Set();
    const myMember = (conv.members || []).find((m) => m.id === me.id);
    const amAdmin = myMember?.role === "admin";

    for (const m of (conv.members || [])) {
      existingIds.add(m.id);
      const row = document.createElement("div");
      row.className = "gi-member-row";
      const isMe = m.id === me.id;
      const isDirect = !isMe && !m.isDemo && P2P.isDirect(m.id);
      row.innerHTML = `
        <div class="avatar sm"></div>
        <div class="member-pick-meta">
          <strong>${escapeHtml(m.nickname)}${!isMe && m.verified ? verifiedShieldHtml(true, true) : ""}${isMe ? " (You)" : ""}</strong>
          <small>@${escapeHtml(m.handle)}${m.online || m.isDemo || isMe ? " · Online" : " · Offline"}</small>
        </div>
        <div class="gi-member-badges">
          ${m.role === "admin" ? `<span class="group-tag">${escapeHtml(I18N.t("groupAdmin"))}</span>` : ""}
          ${isDirect ? `<span class="pill pill-p2p" style="padding:2px 7px;font-size:.68rem">⚡ P2P</span>` : ""}
        </div>
      `;
      renderAvatar(row.querySelector(".avatar"), m, true);
      if (amAdmin && !isMe) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "icon-btn xs danger";
        rm.title = I18N.t("removeMember");
        rm.textContent = "✕";
        rm.addEventListener("click", async () => {
          try {
            const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/members/${encodeURIComponent(m.id)}`, { method: "DELETE" });
            if (res.conversation) {
              const i = conversations.findIndex((c) => c.id === conv.id);
              if (i >= 0) conversations[i] = res.conversation;
              paintActiveHeader(res.conversation);
              renderGroupInfoModal(res.conversation);
              renderSidebar();
            }
          } catch (err) {
            showErr($("gi-error"), err.message);
          }
        });
        row.querySelector(".gi-member-badges").appendChild(rm);
      }
      list.appendChild(row);
    }

    const addable = contacts.filter((c) => !existingIds.has(c.id));
    $("gi-add-section").hidden = addable.length === 0;
    renderMemberPickList($("gi-add-list"), contacts, existingIds);
  }

  $("group-rename-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) return;
    showErr($("gi-error"), "");
    try {
      const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ title: $("gi-title-input").value.trim() }),
      });
      const i = conversations.findIndex((c) => c.id === conv.id);
      if (i >= 0) conversations[i] = res.conversation;
      paintActiveHeader(res.conversation);
      renderSidebar();
      showToast("Group updated");
    } catch (err) {
      showErr($("gi-error"), err.message);
    }
  });

  async function toggleConversationP2POnly(nextVal) {
    const conv = activeConv();
    if (!conv) return;
    try {
      const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ p2pOnly: !!nextVal }),
      });
      const i = conversations.findIndex((c) => c.id === conv.id);
      if (i >= 0) {
        const prevLast = conversations[i].lastMessage;
        conversations[i] = res.conversation;
        if (prevLast && !conversations[i].lastMessage) conversations[i].lastMessage = prevLast;
      }
      paintActiveHeader(conversations[i] || res.conversation);
      renderMessages(false);
      renderSidebar();
      if ($("security-dialog").open) {
        $("sec-p2p-only").checked = !!nextVal;
        refreshSecurityStats();
      }
      if ($("group-info-dialog").open) {
        $("gi-p2p-only").checked = !!nextVal;
      }
      showToast(nextVal ? "🛡️ Server relay disabled — P2P-Only active" : "Encrypted server relay re-enabled");
      if (nextVal) ensureP2PForConv(conversations[i] || res.conversation);
    } catch (err) {
      showToast(err.message);
    }
  }

  $("gi-p2p-only").addEventListener("change", (e) => toggleConversationP2POnly(e.target.checked));
  $("sec-p2p-only").addEventListener("change", (e) => toggleConversationP2POnly(e.target.checked));

  $("btn-gi-add").addEventListener("click", async () => {
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) return;
    showErr($("gi-error"), "");
    const checkedIds = [...$("gi-add-list").querySelectorAll("input:checked")].map((i) => i.value);
    if (!checkedIds.length) return;
    try {
      // Ensure we have the raw AES-256-GCM group key unwrapped so we can wrap it for new members
      let entry = CRYPTO.getCachedGroupKey(conv.id);
      if (!entry && conv.myGroupKey) {
        entry = await CRYPTO.unwrapGroupKey(myPrivKey, conv.myGroupKey, conv.id);
      }
      if (!entry?.rawBytes) {
        showErr($("gi-error"), "Group key unavailable on this device.");
        return;
      }
      const memberKeys = [];
      for (const uid of checkedIds) {
        const c = findContact(uid);
        if (!c?.publicKeyJwk) continue;
        const w = await CRYPTO.wrapGroupKeyForMember(myPrivKey, c.publicKeyJwk, conv.id, entry.rawBytes);
        memberKeys.push({ userId: uid, encryptedKey: w.encryptedKey, iv: w.iv });
      }
      const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/members`, {
        method: "POST",
        body: JSON.stringify({ members: memberKeys }),
      });
      const i = conversations.findIndex((c) => c.id === conv.id);
      if (i >= 0) conversations[i] = res.conversation;
      paintActiveHeader(res.conversation);
      renderGroupInfoModal(res.conversation);
      renderSidebar();
      ensureP2PForConv(res.conversation);
      showToast(`Added ${memberKeys.length} contact${memberKeys.length > 1 ? "s" : ""} to group`);
    } catch (err) {
      showErr($("gi-error"), err.message);
    }
  });

  $("btn-gi-leave").addEventListener("click", async () => {
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) return;
    try {
      await api(`/api/conversations/${encodeURIComponent(conv.id)}/members/${encodeURIComponent(me.id)}`, { method: "DELETE" });
      $("group-info-dialog").close();
      conversations = conversations.filter((c) => c.id !== conv.id);
      messagesByConv.delete(conv.id);
      activeConvId = "";
      activePeer = null;
      $("active-chat").hidden = true;
      $("empty-state").hidden = false;
      $("app-view").classList.remove("in-chat");
      renderSidebar();
    } catch (err) {
      showErr($("gi-error"), err.message);
    }
  });

  // --- Security & P2P Transport Inspector Modal ---
  $("btn-transport-pill").addEventListener("click", openSecurityModal);
  $("btn-retry-p2p").addEventListener("click", async () => {
    const conv = activeConv();
    if (!conv) return;
    ensureP2PForConv(conv, true);
    showToast(I18N.t("p2pConnecting"));
    setTimeout(refreshSecurityStats, 800);
  });

  async function openSecurityModal() {
    const conv = activeConv();
    if (!conv) return;
    $("sec-p2p-only").checked = !!conv.p2pOnly;
    await refreshSecurityStats();

    let sn = "";
    if (isGroupConv(conv)) {
      $("sec-safety-label").textContent = I18N.t("groupSafetyNumber");
      let entry = CRYPTO.getCachedGroupKey(conv.id);
      if (!entry && conv.myGroupKey) {
        entry = await CRYPTO.unwrapGroupKey(myPrivKey, conv.myGroupKey, conv.id).catch(() => null);
      }
      if (entry?.rawBytes) sn = await CRYPTO.groupSafetyNumber(entry.rawBytes, conv.id);
    } else if (activePeer) {
      $("sec-safety-label").textContent = I18N.t("safetyNumber");
      sn = await CRYPTO.safetyNumber(myPubJwk, activePeer.publicKeyJwk);
    }

    const grid = $("sec-safety-number");
    grid.innerHTML = "";
    for (const grp of sn.split(" ").filter(Boolean)) {
      const sp = document.createElement("span");
      sp.textContent = grp;
      grid.appendChild(sp);
    }
    $("security-dialog").showModal();
  }

  async function refreshSecurityStats() {
    const conv = activeConv();
    if (!conv) return;
    const badge = $("sec-transport-badge");
    const desc = $("sec-transport-desc");
    const retryBtn = $("btn-retry-p2p");
    const iceGrid = $("sec-ice-grid");

    if (isGroupConv(conv)) {
      const recips = convRecipients(conv).filter((r) => !r.isDemo);
      const directRecips = recips.filter((r) => P2P.isDirect(r.id));
      iceGrid.hidden = true;
      retryBtn.hidden = !recips.some((r) => r.online);
      if (conv.p2pOnly) {
        badge.className = "pill pill-p2p-only";
        badge.textContent = `🛡️ ${I18N.t("p2pOnly")} · ${directRecips.length}/${recips.length} P2P`;
        desc.textContent = I18N.t("transportP2POnly");
      } else if (recips.length > 0 && directRecips.length === recips.length) {
        badge.className = "pill pill-p2p";
        badge.textContent = `⚡ ${I18N.t("p2pDirect")} (${directRecips.length}/${recips.length})`;
        desc.textContent = I18N.t("transportBypass");
      } else {
        badge.className = "pill";
        badge.textContent = `${I18N.t("relayMode")} · ${directRecips.length}/${recips.length} P2P`;
        desc.textContent = I18N.t("transportRelay");
      }
      return;
    }

    if (!activePeer) return;
    if (activePeer.isDemo && !conv.p2pOnly) {
      badge.className = "pill pill-e2ee";
      badge.textContent = I18N.t("demoMode");
      desc.textContent = I18N.t("transportDemo");
      iceGrid.hidden = true;
      retryBtn.hidden = true;
      return;
    }
    iceGrid.hidden = false;
    retryBtn.hidden = activePeer.isDemo || !activePeer.online;
    const st = await P2P.getConnectionStats(activePeer.id);
    if (st.state === "direct") {
      badge.className = "pill pill-p2p";
      badge.textContent = conv.p2pOnly ? `🛡️⚡ ${I18N.t("p2pOnly")}` : ("⚡ " + I18N.t("p2pDirect"));
      desc.textContent = conv.p2pOnly ? I18N.t("transportP2POnly") : I18N.t("transportBypass");
    } else if (conv.p2pOnly) {
      badge.className = "pill pill-p2p-only";
      badge.textContent = "🛡️ " + I18N.t("p2pOnly");
      desc.textContent = I18N.t("transportP2POnly");
    } else {
      badge.className = "pill";
      badge.textContent = I18N.t("relayMode");
      desc.textContent = I18N.t("transportRelay");
    }
    $("ice-local").textContent = st.localType + (st.protocol !== "-" ? ` (${st.protocol})` : "");
    $("ice-remote").textContent = st.remoteType;
    $("ice-rtt").textContent = st.rttMs != null ? `${st.rttMs} ms` : "-";
    $("ice-bytes").textContent = humanBytes(st.bytesSent + st.bytesReceived);
  }

  // --- Profile Modal ---
  function openProfileDialog() {
    if (!me) return;
    renderAvatar($("prof-avatar"), me, false);
    $("prof-nick").value = me.nickname || "";
    $("prof-bio").value = me.bio || "";
    $("btn-prof-photo-del").hidden = !me.hasPhoto;
    const mode = myLocationState.shareMode || "off";
    document.querySelectorAll('input[name="prof-loc-mode"]').forEach((r) => {
      r.checked = r.value === mode;
    });
    paintProfileLocationStatus();
    showErr($("prof-error"), "");
    $("profile-dialog").showModal();
  }

  $("btn-my-profile").addEventListener("click", openProfileDialog);

  $("btn-prof-photo").addEventListener("click", () => $("prof-photo-input").click());
  $("prof-photo-input").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    const fd = new FormData();
    fd.append("file", f);
    try {
      const res = await api("/api/me/photo", { method: "POST", body: fd });
      me = res.user;
      paintMe();
      renderAvatar($("prof-avatar"), me, false);
      $("btn-prof-photo-del").hidden = !me.hasPhoto;
    } catch (err) {
      showErr($("prof-error"), err.message);
    }
  });

  $("btn-prof-photo-del").addEventListener("click", async () => {
    try {
      const res = await api("/api/me/photo", { method: "DELETE" });
      me = res.user;
      paintMe();
      renderAvatar($("prof-avatar"), me, false);
      $("btn-prof-photo-del").hidden = true;
    } catch (err) {
      showErr($("prof-error"), err.message);
    }
  });

  $("profile-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("prof-error"), "");
    try {
      const res = await api("/api/me/profile", {
        method: "PATCH",
        body: JSON.stringify({ nickname: $("prof-nick").value.trim(), bio: $("prof-bio").value.trim() }),
      });
      me = res.user;
      paintMe();
      const pickedMode = document.querySelector('input[name="prof-loc-mode"]:checked')?.value || "off";
      if (pickedMode !== (myLocationState.shareMode || "off")) {
        await applyMyLocationShareMode(pickedMode);
      }
      $("profile-dialog").close();
    } catch (err) {
      showErr($("prof-error"), err.message);
    }
  });

  // --- Audio & Video Calls (1:1 Direct P2P via WebSocket + Controller-Routed Group E2EE) ---
  $("btn-call-audio").addEventListener("click", () => startCall("audio"));
  $("btn-call-video").addEventListener("click", () => startCall("video"));
  $("btn-join-group-call")?.addEventListener("click", () => {
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) return;
    const room = activeGroupCalls.get(conv.id);
    startGroupCall(conv, room?.kind === "video" ? "video" : "audio");
  });
  $("btn-call-accept").addEventListener("click", acceptIncomingCall);
  $("btn-call-decline").addEventListener("click", declineIncomingCall);
  $("btn-call-hangup").addEventListener("click", () => endCall(true));
  $("btn-call-mute").addEventListener("click", toggleCallMute);
  $("btn-call-cam").addEventListener("click", toggleCallCam);
  $("btn-call-screen").addEventListener("click", toggleScreenShare);

  function formatCallDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function startRingtone() {
    stopRingtone();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const chime = () => {
      try {
        if (!ringAudioCtx) ringAudioCtx = new AudioCtx();
        if (ringAudioCtx.state === "suspended") ringAudioCtx.resume().catch(() => {});
        const now = ringAudioCtx.currentTime;
        const osc = ringAudioCtx.createOscillator();
        const gain = ringAudioCtx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.16);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.exponentialRampToValueAtTime(0.08, now + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.48);
        osc.connect(gain);
        gain.connect(ringAudioCtx.destination);
        osc.start(now);
        osc.stop(now + 0.5);
      } catch {}
    };
    chime();
    ringToneTimer = setInterval(chime, 1900);
  }

  function stopRingtone() {
    if (ringToneTimer) {
      clearInterval(ringToneTimer);
      ringToneTimer = null;
    }
    if (ringAudioCtx) {
      try { ringAudioCtx.close(); } catch {}
      ringAudioCtx = null;
    }
  }

  async function refreshCalls() {
    if (!me) return;
    try {
      const res = await api("/api/calls");
      callLogs = Array.isArray(res.logs) ? res.logs : [];
      activeGroupCalls.clear();
      for (const room of (res.activeGroupCalls || [])) {
        if (room && room.conversationId && room.activeCount > 0) {
          activeGroupCalls.set(room.conversationId, room);
        }
      }
      updateCallRailDots();
      updateGroupCallBanner();
      if (navTab === "call" || navTab === "video") renderCallsSidebar();
    } catch {}
  }

  function updateCallRailDots() {
    let anyAudio = false;
    let anyVideo = false;
    for (const r of activeGroupCalls.values()) {
      if (r.kind === "video") anyVideo = true;
      else anyAudio = true;
    }
    const cd = $("rail-call-dot");
    const vd = $("rail-video-dot");
    if (cd) cd.hidden = !anyAudio;
    if (vd) vd.hidden = !anyVideo;
  }

  function updateGroupCallBanner() {
    const banner = $("group-call-banner");
    if (!banner) return;
    const conv = activeConv();
    if (!conv || !isGroupConv(conv)) {
      banner.hidden = true;
      return;
    }
    const room = activeGroupCalls.get(conv.id);
    if (!room || room.activeCount <= 0 || (callState?.mode === "controller" && callState.convId === conv.id)) {
      banner.hidden = true;
      return;
    }
    $("gcb-title").textContent = I18N.t(room.kind === "video" ? "callGroupLiveVideo" : "callGroupLiveAudio");
    $("gcb-sub").textContent = I18N.t("callGroupParticipants").replace("{n}", String(room.activeCount));
    banner.hidden = false;
  }

  function renderCallsSidebar() {
    const kind = navTab === "video" ? "video" : "audio";
    const titleEl = $("calls-pane-title");
    if (titleEl) titleEl.textContent = I18N.t(kind === "video" ? "callsVideoTitle" : "callsAudioTitle");

    const activeWrap = $("calls-active-wrap");
    const activeList = $("calls-active-list");
    const quickList = $("calls-quick-list");
    const histList = $("calls-history-list");
    if (!activeList || !quickList || !histList) return;

    // 1. Live Controller-Routed Group Calls
    const liveRooms = Array.from(activeGroupCalls.values());
    activeList.innerHTML = "";
    activeWrap.hidden = liveRooms.length === 0;
    for (const room of liveRooms) {
      const conv = conversations.find((c) => c.id === room.conversationId);
      const row = document.createElement("div");
      row.className = "call-row live-room";
      const av = document.createElement("div");
      av.className = "avatar sm";
      if (conv) renderConvAvatar(av, conv, false);
      else av.textContent = "👥";

      const body = document.createElement("div");
      body.className = "call-row-body";
      const t = document.createElement("div");
      t.className = "call-row-title";
      t.textContent = conv ? convTitle(conv) : "Group Call";
      const sub = document.createElement("div");
      sub.className = "call-row-sub";
      sub.innerHTML = `<span class="call-route-tag controller">🔀 ${room.kind === "video" ? "Video" : "Audio"}</span><span>${I18N.t("callGroupParticipants").replace("{n}", String(room.activeCount))}</span>`;
      body.append(t, sub);

      const joinBtn = document.createElement("button");
      joinBtn.type = "button";
      joinBtn.className = "btn primary xs-btn";
      joinBtn.textContent = I18N.t("callJoin");
      joinBtn.addEventListener("click", () => {
        if (conv) startGroupCall(conv, room.kind === "video" ? "video" : "audio");
      });

      row.append(av, body, joinBtn);
      activeList.appendChild(row);
    }

    // 2. Quick-Dial: Groups (Controller-routed) + Contacts (1:1 Direct P2P)
    quickList.innerHTML = "";
    const groups = conversations.filter((c) => isGroupConv(c));
    const peerList = contacts.filter((c) => c.id !== me?.id);
    const dialIcon = kind === "video"
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2.5"/></svg>'
      : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72 12.84 12.84 0 00.7 2.81 2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45 12.84 12.84 0 002.81.7A2 2 0 0122 16.92z"/></svg>';

    if (groups.length === 0 && peerList.length === 0) {
      quickList.innerHTML = `<div class="calls-empty">${I18N.t("callsNoTargets")}</div>`;
    } else {
      for (const grp of groups) {
        const row = document.createElement("div");
        row.className = "call-row";
        const av = document.createElement("div");
        av.className = "avatar sm";
        renderConvAvatar(av, grp, false);
        const body = document.createElement("div");
        body.className = "call-row-body";
        const t = document.createElement("div");
        t.className = "call-row-title";
        t.textContent = convTitle(grp);
        const sub = document.createElement("div");
        sub.className = "call-row-sub";
        sub.innerHTML = `<span class="call-route-tag controller">🔀 Controller</span><span>${(grp.members || []).length} members</span>`;
        body.append(t, sub);

        const acts = document.createElement("div");
        acts.className = "call-row-actions";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "call-action-btn";
        btn.title = `${I18N.t(kind === "video" ? "callVideo" : "callAudio")} (${I18N.t("callControllerRelay")})`;
        btn.innerHTML = dialIcon;
        btn.addEventListener("click", () => startGroupCall(grp, kind));
        acts.appendChild(btn);

        row.append(av, body, acts);
        quickList.appendChild(row);
      }

      for (const p of peerList) {
        const row = document.createElement("div");
        row.className = "call-row";
        const av = document.createElement("div");
        av.className = "avatar sm";
        renderAvatar(av, p, true);
        const body = document.createElement("div");
        body.className = "call-row-body";
        const t = document.createElement("div");
        t.className = "call-row-title";
        t.textContent = p.nickname;
        const sub = document.createElement("div");
        sub.className = "call-row-sub";
        const statusTxt = p.isDemo ? "Demo Loopback" : (p.online ? "Online" : "Offline");
        sub.innerHTML = `<span class="call-route-tag p2p">⚡ P2P</span><span>${statusTxt}</span>`;
        body.append(t, sub);

        const acts = document.createElement("div");
        acts.className = "call-row-actions";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "call-action-btn";
        btn.title = `${I18N.t(kind === "video" ? "callVideo" : "callAudio")} (${I18N.t("callDirectP2P")})`;
        btn.innerHTML = dialIcon;
        btn.addEventListener("click", () => {
          const dm = conversations.find((c) => !isGroupConv(c) && c.peer?.id === p.id);
          startDirectCall(p, kind, dm?.id || "");
        });
        acts.appendChild(btn);

        row.append(av, body, acts);
        quickList.appendChild(row);
      }
    }

    // 3. Recent Call Logs (filtered by audio/video tab)
    histList.innerHTML = "";
    const filtered = callLogs.filter((l) => l.kind === kind);
    if (filtered.length === 0) {
      histList.innerHTML = `<div class="calls-empty">${I18N.t("callsNoneRecent")}</div>`;
      return;
    }
    for (const log of filtered.slice(0, 30)) {
      const row = document.createElement("div");
      row.className = "call-row";
      const isCtrl = log.mode === "controller";
      const conv = log.conversationId ? conversations.find((c) => c.id === log.conversationId) : null;
      const peerId = log.callerId === me?.id ? log.peerId : log.callerId;
      const peer = peerId ? findContact(peerId) : null;

      const av = document.createElement("div");
      av.className = "avatar sm";
      if (isCtrl && conv) renderConvAvatar(av, conv, false);
      else if (peer) renderAvatar(av, peer, false);
      else av.textContent = isCtrl ? "👥" : "📞";

      const body = document.createElement("div");
      body.className = "call-row-body";
      const t = document.createElement("div");
      t.className = "call-row-title";
      t.textContent = isCtrl
        ? (conv ? convTitle(conv) : "Group Call")
        : (peer?.nickname || "Contact");
      const sub = document.createElement("div");
      sub.className = "call-row-sub";
      const dir = isCtrl ? "👥" : (log.callerId === me?.id ? "↗" : "↙");
      const dur = log.durationSec > 0 ? formatCallDuration(log.durationSec) : (log.status || "ended");
      const when = log.createdAt ? new Date(log.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      sub.innerHTML = `<span class="call-route-tag ${isCtrl ? "controller" : "p2p"}">${isCtrl ? "🔀 Controller" : "⚡ P2P"}</span><span>${dir} ${dur} · ${when}</span>`;
      body.append(t, sub);

      const acts = document.createElement("div");
      acts.className = "call-row-actions";
      const cb = document.createElement("button");
      cb.type = "button";
      cb.className = "call-action-btn";
      cb.innerHTML = dialIcon;
      cb.addEventListener("click", () => {
        if (isCtrl && conv) startGroupCall(conv, kind);
        else if (peer) startDirectCall(peer, kind, conv?.id || "");
      });
      acts.appendChild(cb);

      row.append(av, body, acts);
      histList.appendChild(row);
    }
  }

  async function recordDirectCallLog(state, status) {
    if (!state || state.mode !== "p2p" || !state.peerId) return;
    const dur = state.startedAt ? Math.max(0, Math.round((Date.now() - state.startedAt) / 1000)) : 0;
    try {
      await api("/api/calls", {
        method: "POST",
        body: JSON.stringify({
          conversationId: state.convId || "",
          peerId: state.peerId,
          kind: state.kind || "audio",
          mode: "p2p",
          status: status || (dur > 0 ? "completed" : "ended"),
          durationSec: dur,
        }),
      });
      refreshCalls();
    } catch {}
  }

  async function startCall(kind) {
    const conv = activeConv();
    if (!conv || callState) return;
    if (isGroupConv(conv)) {
      return startGroupCall(conv, kind);
    }
    if (activePeer) {
      return startDirectCall(activePeer, kind, conv.id);
    }
  }

  async function startDirectCall(peer, kind, convId) {
    if (!peer || callState) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: kind === "video" ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
    } catch {
      showToast(I18N.t("errMediaDenied"));
      return;
    }

    // Demo loopback test so user can verify audio/video right away with Nova!
    if (peer.isDemo) {
      callState = {
        mode: "p2p",
        convId: convId || "",
        peerId: peer.id,
        peer,
        kind,
        demo: true,
        local: stream,
        startedAt: Date.now(),
        muted: false,
        camOff: false,
        logged: false,
      };
      showCallOverlay(I18N.t("callDemoLoopback"));
      $("call-local").srcObject = stream;
      $("call-remote").srcObject = stream;
      $("call-remote").muted = true; // prevent audio feedback on single device
      $("call-audio-stage").hidden = kind === "video";
      startCallClock();
      return;
    }

    if (!peer.online) {
      stream.getTracks().forEach((t) => t.stop());
      showToast(`${peer.nickname} is offline`);
      return;
    }

    const pc = new RTCPeerConnection(P2P.ICE_CONFIG);
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    callState = {
      mode: "p2p",
      convId: convId || "",
      peerId: peer.id,
      peer,
      kind,
      pc,
      local: stream,
      pendingIce: [],
      startedAt: null,
      muted: false,
      camOff: false,
      logged: false,
    };
    bindCallPC(pc, peer.id);
    showCallOverlay(I18N.t("callCalling"));
    $("call-local").srcObject = stream;
    $("call-audio-stage").hidden = kind === "video";

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      wsSend({ type: "callInvite", data: { to: peer.id, kind, sdp: pc.localDescription } });
    } catch {
      endCall(true);
    }
  }

  // --- Controller-Routed Group Audio & Video Calls (/ws/group-call/{convId}) ---
  async function startGroupCall(conv, kind) {
    if (!conv || !isGroupConv(conv) || callState) return;
    if (!window.MAppGroupCall) {
      showToast("Group call engine unavailable");
      return;
    }
    const groupKey = await getConversationKey(conv);
    let joined;
    try {
      callState = {
        mode: "controller",
        convId: conv.id,
        conv,
        kind: kind === "video" ? "video" : "audio",
        startedAt: Date.now(),
        muted: false,
        camOff: kind !== "video",
        participants: [],
        speakingIds: new Set(),
        videoFrames: new Map(),
      };
      joined = await window.MAppGroupCall.join({
        convId: conv.id,
        kind: callState.kind,
        groupKey,
        myUserId: me.id,
        onRoomState: (room) => {
          if (!callState || callState.mode !== "controller" || callState.convId !== conv.id) return;
          callState.participants = room.participants || [];
          const count = callState.participants.length;
          $("call-status").textContent = count > 1
            ? I18N.t("callGroupParticipants").replace("{n}", String(count))
            : I18N.t("callGroupWaiting");
          renderGroupCallGrid();
        },
        onSpeaking: (uid, isSpeaking) => {
          if (!callState || callState.mode !== "controller") return;
          if (isSpeaking) callState.speakingIds.add(uid);
          else callState.speakingIds.delete(uid);
          const tile = document.querySelector(`.gc-tile[data-uid="${CSS.escape(uid)}"]`);
          if (tile) tile.classList.toggle("speaking", isSpeaking);
        },
        onVideoFrame: (uid, blobUrl) => {
          if (!callState || callState.mode !== "controller") return;
          callState.videoFrames.set(uid, blobUrl);
          const tile = document.querySelector(`.gc-tile[data-uid="${CSS.escape(uid)}"]`);
          if (!tile) return;
          let img = tile.querySelector("img.gc-tile-img");
          if (!img) {
            img = document.createElement("img");
            img.className = "gc-tile-img";
            tile.prepend(img);
          }
          img.src = blobUrl;
          img.hidden = false;
          const av = tile.querySelector(".gc-tile-avatar");
          if (av) av.hidden = true;
        },
        onClose: () => {
          if (callState?.mode === "controller" && callState.convId === conv.id) {
            endCall(false);
          }
        },
      });
    } catch {
      callState = null;
      showToast(I18N.t("errMediaDenied"));
      return;
    }

    callState.local = joined.localStream;
    callState.camOff = !joined.hasVideo;
    if (!callState.participants.length) {
      callState.participants = [{
        userId: me.id,
        nickname: me.nickname,
        handle: me.handle,
        muted: false,
        camOff: callState.camOff,
      }];
    }
    showCallOverlay(I18N.t("callGroupWaiting"));
    $("btn-call-cam").classList.toggle("off", callState.camOff);
    renderGroupCallGrid();
    updateGroupCallBanner();
    startCallClock();
  }

  function renderGroupCallGrid() {
    const grid = $("call-group-grid");
    if (!grid || !callState || callState.mode !== "controller") return;
    grid.innerHTML = "";
    const parts = callState.participants.length
      ? callState.participants
      : [{ userId: me.id, nickname: me.nickname, handle: me.handle, muted: callState.muted, camOff: callState.camOff }];

    for (const p of parts) {
      const isMe = p.userId === me?.id;
      const tile = document.createElement("div");
      tile.className = "gc-tile" + (callState.speakingIds.has(p.userId) ? " speaking" : "");
      tile.dataset.uid = p.userId;

      const userObj = isMe ? me : (findContact(p.userId) || { id: p.userId, nickname: p.nickname || "Member" });
      const av = document.createElement("div");
      av.className = "avatar lg gc-tile-avatar";
      renderAvatar(av, userObj, false);

      if (isMe && !callState.camOff && callState.local?.getVideoTracks().length) {
        const v = document.createElement("video");
        v.className = "gc-tile-video";
        v.autoplay = true;
        v.playsInline = true;
        v.muted = true;
        v.srcObject = new MediaStream(callState.local.getVideoTracks());
        tile.appendChild(v);
        av.hidden = true;
      } else if (!isMe && !p.camOff && callState.videoFrames.has(p.userId)) {
        const img = document.createElement("img");
        img.className = "gc-tile-img";
        img.src = callState.videoFrames.get(p.userId);
        tile.appendChild(img);
        av.hidden = true;
      }
      tile.appendChild(av);

      const foot = document.createElement("div");
      foot.className = "gc-tile-footer";
      const nm = document.createElement("span");
      nm.className = "gc-tile-name";
      nm.textContent = isMe ? `${me.nickname} (${I18N.t("callYou")})` : (p.nickname || userObj.nickname);
      const badges = document.createElement("span");
      badges.className = "gc-tile-badges";
      if (p.muted) badges.innerHTML += `<span title="${I18N.t("callMuted")}">🔇</span>`;
      if (!p.camOff) badges.innerHTML += `<span title="Video">📹</span>`;
      foot.append(nm, badges);
      tile.appendChild(foot);
      grid.appendChild(tile);
    }
  }

  function bindCallPC(pc, peerId) {
    pc.onicecandidate = (e) => {
      if (e.candidate) wsSend({ type: "callIce", data: { to: peerId, candidate: e.candidate } });
    };
    pc.ontrack = (e) => {
      const remote = $("call-remote");
      remote.muted = false;
      remote.srcObject = (e.streams && e.streams[0]) ? e.streams[0] : new MediaStream([e.track]);
      remote.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        $("call-status").textContent = "⚡ " + I18N.t("callConnected");
        if (callState && !callState.startedAt) {
          callState.startedAt = Date.now();
          startCallClock();
        }
      } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        endCall(false);
      }
    };
  }

  async function handleCallSignal(type, data) {
    const from = data?.from;
    if (!from || from === me?.id) return;
    switch (type) {
      case "callInvite": {
        if (callState) {
          wsSend({ type: "callBusy", data: { to: from } });
          return;
        }
        const peer = findContact(from) || { id: from, nickname: data.nickname || "Contact" };
        const dm = conversations.find((c) => !isGroupConv(c) && c.peer?.id === from);
        callState = {
          mode: "p2p",
          convId: dm?.id || "",
          peerId: from,
          peer,
          kind: data.kind === "video" ? "video" : "audio",
          offer: data.sdp,
          pendingIce: [],
          incoming: true,
        };
        renderAvatar($("ring-avatar"), peer, false);
        $("ring-name").textContent = peer.nickname;
        $("ring-kind").textContent = `${I18N.t(callState.kind === "video" ? "callIncomingVideo" : "callIncomingAudio")} · ⚡ Direct P2P`;
        $("incoming-call-dialog").showModal();
        startRingtone();
        break;
      }
      case "callAnswer": {
        if (!callState?.pc || callState.peerId !== from) return;
        await callState.pc.setRemoteDescription(data.sdp);
        for (const c of callState.pendingIce) await callState.pc.addIceCandidate(c).catch(() => {});
        callState.pendingIce = [];
        $("call-status").textContent = I18N.t("callConnecting");
        break;
      }
      case "callIce": {
        if (!callState || callState.peerId !== from || !data.candidate) return;
        if (callState.pc?.remoteDescription) {
          await callState.pc.addIceCandidate(data.candidate).catch(() => {});
        } else {
          callState.pendingIce.push(data.candidate);
        }
        break;
      }
      case "callDecline":
      case "callBusy":
      case "callHangup":
      case "callCancel": {
        if (callState && callState.peerId === from) {
          stopRingtone();
          const status = type === "callDecline" ? "declined" : (type === "callBusy" ? "missed" : undefined);
          endCall(false, status);
          showToast(type === "callBusy" ? "Peer is busy or offline" : "Call ended");
        }
        break;
      }
    }
  }

  async function acceptIncomingCall() {
    stopRingtone();
    if (!callState?.incoming) return;
    $("incoming-call-dialog").close();
    const { convId, peerId, peer, kind, offer, pendingIce } = callState;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: kind === "video" ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
    } catch {
      wsSend({ type: "callDecline", data: { to: peerId } });
      endCall(false, "declined");
      showToast(I18N.t("errMediaDenied"));
      return;
    }
    const pc = new RTCPeerConnection(P2P.ICE_CONFIG);
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    callState = {
      mode: "p2p",
      convId: convId || "",
      peerId,
      peer,
      kind,
      pc,
      local: stream,
      pendingIce,
      startedAt: null,
      muted: false,
      camOff: false,
      logged: false,
    };
    bindCallPC(pc, peerId);
    showCallOverlay(I18N.t("callConnecting"));
    $("call-local").srcObject = stream;
    $("call-audio-stage").hidden = kind === "video";
    try {
      await pc.setRemoteDescription(offer);
      for (const c of pendingIce) await pc.addIceCandidate(c).catch(() => {});
      callState.pendingIce = [];
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      wsSend({ type: "callAnswer", data: { to: peerId, kind, sdp: pc.localDescription } });
    } catch {
      endCall(true);
    }
  }

  function declineIncomingCall() {
    stopRingtone();
    $("incoming-call-dialog").close();
    if (callState?.peerId) wsSend({ type: "callDecline", data: { to: callState.peerId } });
    callState = null;
  }

  function showCallOverlay(statusText) {
    const isCtrl = callState.mode === "controller";
    $("call-peer-name").textContent = isCtrl ? convTitle(callState.conv) : callState.peer.nickname;
    $("call-status").textContent = statusText;
    $("call-timer").textContent = "00:00";

    const pill = $("call-transport-pill");
    if (pill) {
      pill.className = "call-transport-pill " + (isCtrl ? "controller" : "p2p");
      pill.textContent = I18N.t(isCtrl ? "callModeController" : "callModeP2P");
    }

    $("call-1to1-stage").hidden = isCtrl;
    $("call-group-grid").hidden = !isCtrl;

    if (!isCtrl) {
      renderAvatar($("call-peer-avatar"), callState.peer, false);
      $("btn-call-cam").hidden = callState.kind !== "video";
      $("btn-call-screen").hidden = callState.kind !== "video" || !navigator.mediaDevices?.getDisplayMedia;
      $("call-local").hidden = callState.kind !== "video";
    } else {
      // Group calls allow turning camera on/off anytime!
      $("btn-call-cam").hidden = false;
      $("btn-call-screen").hidden = true;
    }
    $("call-overlay").hidden = false;
  }

  function startCallClock() {
    if (!callState) return;
    clearInterval(callState.clock);
    callState.clock = setInterval(() => {
      if (!callState?.startedAt) return;
      const s = Math.floor((Date.now() - callState.startedAt) / 1000);
      $("call-timer").textContent = formatCallDuration(s);
    }, 500);
  }

  function toggleCallMute() {
    if (!callState) return;
    if (callState.mode === "controller") {
      callState.muted = window.MAppGroupCall.setMuted(!callState.muted);
      $("btn-call-mute").classList.toggle("off", callState.muted);
      renderGroupCallGrid();
      return;
    }
    if (!callState.local) return;
    callState.muted = !callState.muted;
    callState.local.getAudioTracks().forEach((t) => { t.enabled = !callState.muted; });
    $("btn-call-mute").classList.toggle("off", callState.muted);
  }

  async function toggleCallCam() {
    if (!callState) return;
    if (callState.mode === "controller") {
      try {
        callState.camOff = await window.MAppGroupCall.setCamOff(!callState.camOff);
        callState.local = window.MAppGroupCall.getLocalStream();
        $("btn-call-cam").classList.toggle("off", callState.camOff);
        renderGroupCallGrid();
      } catch {
        showToast(I18N.t("errMediaDenied"));
      }
      return;
    }
    if (!callState.local) return;
    callState.camOff = !callState.camOff;
    callState.local.getVideoTracks().forEach((t) => { t.enabled = !callState.camOff; });
    $("btn-call-cam").classList.toggle("off", callState.camOff);
  }

  async function toggleScreenShare() {
    if (!callState?.pc || !navigator.mediaDevices?.getDisplayMedia) return;
    try {
      const ds = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = ds.getVideoTracks()[0];
      const sender = callState.pc.getSenders().find((s) => s.track?.kind === "video");
      if (sender && track) {
        await sender.replaceTrack(track);
        track.onended = () => {
          const orig = callState?.local?.getVideoTracks()[0];
          if (orig) sender.replaceTrack(orig).catch(() => {});
        };
      }
    } catch {}
  }

  function endCall(notifyPeer, logStatus) {
    stopRingtone();
    if ($("incoming-call-dialog").open) $("incoming-call-dialog").close();
    if (!callState) return;
    const prev = callState;
    clearInterval(prev.clock);

    if (prev.mode === "controller") {
      window.MAppGroupCall?.leave();
      $("call-group-grid").innerHTML = "";
      $("call-overlay").hidden = true;
      $("btn-call-mute").classList.remove("off");
      $("btn-call-cam").classList.remove("off");
      callState = null;
      updateGroupCallBanner();
      setTimeout(() => { refreshCalls(); }, 350);
      return;
    }

    if (notifyPeer && !prev.demo && prev.peerId) {
      wsSend({ type: "callHangup", data: { to: prev.peerId } });
    }
    if (!prev.logged && !prev.incoming) {
      prev.logged = true;
      recordDirectCallLog(prev, logStatus);
    }
    try { prev.pc?.close(); } catch {}
    prev.local?.getTracks().forEach((t) => t.stop());
    $("call-remote").srcObject = null;
    $("call-local").srcObject = null;
    $("call-overlay").hidden = true;
    $("btn-call-mute").classList.remove("off");
    $("btn-call-cam").classList.remove("off");
    callState = null;
  }

  // --- Live & Planned Streams (Host Go Live Studio + Viewer Stage & Waiting Room) ---
  let createStreamKind = "video";
  let createStreamMode = "live";

  function formatStreamSchedule(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const nowMs = Date.now();
    const diffMin = Math.round((d.getTime() - nowMs) / 60000);
    const dateStr = d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    if (diffMin > 0 && diffMin < 60) return `${dateStr} · in ${diffMin}m`;
    if (diffMin >= 60 && diffMin < 1440) return `${dateStr} · in ${Math.round(diffMin / 60)}h`;
    return dateStr;
  }

  function updateStreamRailDot() {
    const dot = $("rail-streams-dot");
    if (!dot) return;
    const anyLive = streamsList.some((s) => s.status === "live");
    dot.hidden = !anyLive;
  }

  function upsertStreamItem(st) {
    if (!st || !st.id) return;
    st.isMine = !!(me && st.hostId === me.id);
    if (st.status === "ended") {
      streamsList = streamsList.filter((x) => x.id !== st.id);
      if (streamState && streamState.stream.id === st.id) {
        closeStreamStage(false);
        showToast(I18N.t("streamEndedToast"));
      }
    } else {
      const idx = streamsList.findIndex((x) => x.id === st.id);
      if (idx >= 0) streamsList[idx] = st;
      else streamsList.unshift(st);
      if (streamState && streamState.stream.id === st.id) {
        streamState.stream = st;
        paintStreamStageHeader();
      }
    }
    updateStreamRailDot();
    if (navTab === "streams") renderStreamsSidebar();
  }

  async function refreshStreams() {
    if (!me) return;
    try {
      const res = await api("/api/streams");
      streamsList = Array.isArray(res.streams) ? res.streams : [];
      updateStreamRailDot();
      if (navTab === "streams") renderStreamsSidebar();
    } catch {}
  }

  function renderStreamsSidebar() {
    const liveWrap = $("streams-live-wrap");
    const liveList = $("streams-live-list");
    const planWrap = $("streams-planned-wrap");
    const planList = $("streams-planned-list");
    const emptyEl = $("streams-empty");
    if (!liveList || !planList) return;

    const live = streamsList.filter((s) => s.status === "live");
    const planned = streamsList.filter((s) => s.status === "planned");

    liveWrap.hidden = live.length === 0;
    planWrap.hidden = planned.length === 0;
    emptyEl.hidden = live.length > 0 || planned.length > 0;

    liveList.innerHTML = "";
    for (const st of live) {
      liveList.appendChild(buildStreamCard(st));
    }
    planList.innerHTML = "";
    for (const st of planned) {
      planList.appendChild(buildStreamCard(st));
    }
  }

  function buildStreamCard(st) {
    const card = document.createElement("div");
    card.className = "stream-card" + (st.status === "live" ? " is-live" : "");

    const top = document.createElement("div");
    top.className = "stream-card-top";

    const av = document.createElement("div");
    av.className = "avatar sm";
    const hostUser = st.isMine ? me : (findContact(st.hostId) || { id: st.hostId, nickname: st.hostName || "Host", hasPhoto: st.hostHasPhoto });
    renderAvatar(av, hostUser, false);

    const info = document.createElement("div");
    info.className = "stream-card-info";
    const title = document.createElement("div");
    title.className = "stream-card-title";
    title.textContent = st.title;
    const meta = document.createElement("div");
    meta.className = "stream-card-meta";
    const kindTag = st.kind === "audio" ? "🎙️ Audio" : "📹 Video";
    const subExtra = st.status === "live"
      ? `👁️ ${st.viewerCount || 0}`
      : `📅 ${formatStreamSchedule(st.scheduledAt)}`;
    meta.innerHTML = `<span>${escapeHtml(st.hostName || "Host")}</span><span>·</span><span>${kindTag}</span><span>·</span><span>${escapeHtml(subExtra)}</span>`;
    info.append(title, meta);

    const pill = document.createElement("span");
    pill.className = "stream-live-pill " + (st.status === "live" ? "live" : "planned");
    pill.textContent = st.status === "live" ? "LIVE" : "PLANNED";

    top.append(av, info, pill);
    card.appendChild(top);

    if (st.description) {
      const desc = document.createElement("div");
      desc.className = "stream-card-desc";
      desc.textContent = st.description;
      card.appendChild(desc);
    }

    const actions = document.createElement("div");
    actions.className = "stream-card-actions";
    if (st.isMine) {
      if (st.status === "planned") {
        const goBtn = document.createElement("button");
        goBtn.type = "button";
        goBtn.className = "btn primary xs-btn";
        goBtn.textContent = I18N.t("streamGoLiveBtn");
        goBtn.addEventListener("click", () => goLiveAndBroadcast(st));
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn ghost xs-btn danger";
        delBtn.textContent = I18N.t("cancel");
        delBtn.addEventListener("click", async () => {
          try {
            await api(`/api/streams/${encodeURIComponent(st.id)}`, { method: "DELETE" });
            refreshStreams();
          } catch (err) { showToast(err.message); }
        });
        actions.append(goBtn, delBtn);
      } else {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "btn primary xs-btn";
        openBtn.textContent = "Studio";
        openBtn.addEventListener("click", () => openHostStreamStage(st));
        const endBtn = document.createElement("button");
        endBtn.type = "button";
        endBtn.className = "btn ghost xs-btn danger";
        endBtn.textContent = I18N.t("streamEndBtn");
        endBtn.addEventListener("click", async () => {
          try {
            await api(`/api/streams/${encodeURIComponent(st.id)}/end`, { method: "POST" });
            refreshStreams();
          } catch (err) { showToast(err.message); }
        });
        actions.append(openBtn, endBtn);
      }
    } else {
      const joinBtn = document.createElement("button");
      joinBtn.type = "button";
      joinBtn.className = "btn primary xs-btn";
      joinBtn.textContent = st.status === "live" ? I18N.t("streamJoinBtn") : I18N.t("streamWaitingBtn");
      joinBtn.addEventListener("click", () => openViewerStreamStage(st));
      actions.append(joinBtn);
    }
    card.appendChild(actions);
    return card;
  }

  // Create Stream Modal
  $("btn-new-stream")?.addEventListener("click", () => {
    $("stream-title-input").value = "";
    $("stream-desc-input").value = "";
    showErr($("stream-create-error"), "");
    setCreateStreamKind("video");
    setCreateStreamMode("live");
    // Default planned time = +1 hour from now in local datetime-local format
    const d = new Date(Date.now() + 3600 * 1000);
    d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
    const localIso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $("stream-sched-input").value = localIso;
    $("stream-create-dialog").showModal();
  });

  function setCreateStreamKind(kind) {
    createStreamKind = kind === "audio" ? "audio" : "video";
    document.querySelectorAll("#stream-kind-pills .policy-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.streamKind === createStreamKind);
    });
  }

  function setCreateStreamMode(mode) {
    createStreamMode = mode === "planned" ? "planned" : "live";
    document.querySelectorAll("#stream-mode-pills .policy-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.streamMode === createStreamMode);
    });
    $("stream-sched-wrap").hidden = createStreamMode !== "planned";
    $("stream-create-submit").textContent = I18N.t(createStreamMode === "planned" ? "streamScheduleBtn" : "streamStartNowBtn");
  }

  document.querySelectorAll("#stream-kind-pills .policy-pill").forEach((b) => {
    b.addEventListener("click", () => setCreateStreamKind(b.dataset.streamKind));
  });
  document.querySelectorAll("#stream-mode-pills .policy-pill").forEach((b) => {
    b.addEventListener("click", () => setCreateStreamMode(b.dataset.streamMode));
  });

  $("stream-create-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("stream-create-error"), "");
    const title = $("stream-title-input").value.trim();
    const description = $("stream-desc-input").value.trim();
    if (!title) {
      showErr($("stream-create-error"), "Title is required");
      return;
    }
    let scheduledAt = "";
    if (createStreamMode === "planned") {
      const val = $("stream-sched-input").value;
      if (!val) {
        showErr($("stream-create-error"), "Please pick a planned date and time");
        return;
      }
      const parsed = new Date(val);
      if (Number.isNaN(parsed.getTime())) {
        showErr($("stream-create-error"), "Invalid date/time");
        return;
      }
      scheduledAt = parsed.toISOString();
    }
    try {
      const res = await api("/api/streams", {
        method: "POST",
        body: JSON.stringify({
          title,
          description,
          kind: createStreamKind,
          mode: createStreamMode,
          scheduledAt,
        }),
      });
      $("stream-create-dialog").close();
      const st = res.stream;
      upsertStreamItem(st);
      if (st.status === "live") {
        openHostStreamStage(st);
      } else {
        showToast("Stream scheduled! Push Go Live when ready.");
      }
    } catch (err) {
      showErr($("stream-create-error"), err.message);
    }
  });

  async function goLiveAndBroadcast(st) {
    try {
      const res = await api(`/api/streams/${encodeURIComponent(st.id)}/go-live`, { method: "POST" });
      const liveSt = res.stream;
      upsertStreamItem(liveSt);
      await openHostStreamStage(liveSt);
    } catch (err) {
      showToast(err.message);
    }
  }

  function paintStreamStageHeader() {
    if (!streamState) return;
    const st = streamState.stream;
    const isLive = st.status === "live";
    const pill = $("stream-live-pill");
    pill.className = "stream-live-pill " + (isLive ? "live" : "planned");
    pill.textContent = isLive ? "🔴 LIVE" : "📅 PLANNED";
    $("stream-stage-title").textContent = st.title;
    $("stream-stage-host").textContent = `${st.hostName || "Host"} · ${st.kind === "audio" ? "🎙️ Audio" : "📹 Video"}`;
    $("stream-viewer-badge").textContent = `👁️ ${streamState.viewerCount || st.viewerCount || 0}`;
    const showGoLive = streamState.role === "host" && !isLive;
    $("btn-stream-go-live").hidden = !showGoLive;
    $("btn-stream-stage-golive").hidden = !showGoLive;
  }

  function appendStreamChatMessage(msg) {
    const list = $("stream-chat-list");
    if (!list) return;
    const row = document.createElement("div");
    row.className = "stream-chat-msg" + (msg.isHost ? " host" : "");
    row.innerHTML = `<strong>${escapeHtml(msg.nickname || "Viewer")}${msg.isHost ? " (Host)" : ""}</strong><span>${escapeHtml(msg.text || "")}</span>`;
    list.appendChild(row);
    list.scrollTop = list.scrollHeight;
  }

  function showStreamFloatReact(emoji) {
    const box = $("stream-react-float");
    if (!box) return;
    const el = document.createElement("span");
    el.className = "stream-float-item";
    el.textContent = emoji;
    box.appendChild(el);
    setTimeout(() => el.remove(), 1850);
  }

  async function openHostStreamStage(st) {
    if (callState) endCall(true);
    if (streamState) closeStreamStage(false);
    $("stream-chat-list").innerHTML = "";
    const hostUser = me;
    renderAvatar($("stream-host-avatar"), hostUser, false);

    streamState = {
      role: "host",
      stream: st,
      startedAt: st.startedAt ? new Date(st.startedAt).getTime() : Date.now(),
      viewerCount: st.viewerCount || 0,
      muted: false,
      camOff: st.kind === "audio",
      clock: null,
    };
    paintStreamStageHeader();
    $("btn-stream-mute").hidden = false;
    $("btn-stream-cam").hidden = false;
    $("btn-stream-screen").hidden = !navigator.mediaDevices?.getDisplayMedia;
    $("btn-stream-viewer-mute").hidden = true;
    $("btn-stream-end").textContent = I18N.t("streamEndBtn");
    $("stream-viewer-img").hidden = true;
    $("stream-overlay").hidden = false;

    try {
      const res = await window.MAppStream.startHost({
        streamId: st.id,
        kind: st.kind,
        onRoomState: (rs) => {
          if (!streamState) return;
          streamState.viewerCount = rs.viewerCount || 0;
          if (rs.status) streamState.stream.status = rs.status;
          paintStreamStageHeader();
        },
        onChat: appendStreamChatMessage,
        onReact: (r) => showStreamFloatReact(r.emoji),
        onClose: () => {
          if (streamState?.stream.id === st.id) closeStreamStage(false);
        },
      });
      streamState.camOff = !res.hasVideo;
      $("btn-stream-cam").classList.toggle("off", streamState.camOff);
      if (res.hasVideo) {
        $("stream-host-video").srcObject = res.localStream;
        $("stream-host-video").hidden = false;
        $("stream-placeholder").hidden = true;
      } else {
        $("stream-host-video").hidden = true;
        $("stream-placeholder").hidden = false;
        $("stream-placeholder-title").textContent = "🎙️ Broadcasting Audio Live";
        $("stream-placeholder-sub").textContent = st.title;
      }
      startStreamClock();
    } catch {
      closeStreamStage(false);
      showToast(I18N.t("errMediaDenied"));
    }
  }

  async function openViewerStreamStage(st) {
    if (callState) endCall(true);
    if (streamState) closeStreamStage(false);
    $("stream-chat-list").innerHTML = "";
    const hostUser = findContact(st.hostId) || { id: st.hostId, nickname: st.hostName || "Host", hasPhoto: st.hostHasPhoto };
    renderAvatar($("stream-host-avatar"), hostUser, false);

    streamState = {
      role: "viewer",
      stream: st,
      startedAt: st.startedAt ? new Date(st.startedAt).getTime() : null,
      viewerCount: st.viewerCount || 0,
      viewerMuted: false,
      clock: null,
    };
    paintStreamStageHeader();
    $("btn-stream-mute").hidden = true;
    $("btn-stream-cam").hidden = true;
    $("btn-stream-screen").hidden = true;
    $("btn-stream-go-live").hidden = true;
    $("btn-stream-stage-golive").hidden = true;
    $("btn-stream-viewer-mute").hidden = false;
    $("btn-stream-viewer-mute").classList.remove("off");
    $("btn-stream-end").textContent = I18N.t("streamLeaveBtn");
    $("stream-host-video").hidden = true;
    $("stream-viewer-img").hidden = true;
    $("stream-placeholder").hidden = false;
    $("stream-placeholder-title").textContent = st.status === "live" ? "Connecting to stream…" : I18N.t("streamWaitingForHost");
    $("stream-placeholder-sub").textContent = st.status === "planned" && st.scheduledAt ? formatStreamSchedule(st.scheduledAt) : st.title;
    $("stream-overlay").hidden = false;

    await window.MAppStream.joinViewer({
      streamId: st.id,
      onRoomState: (rs) => {
        if (!streamState) return;
        streamState.viewerCount = rs.viewerCount || 0;
        if (rs.status) streamState.stream.status = rs.status;
        if (rs.status === "live" && !streamState.startedAt) {
          streamState.startedAt = Date.now();
          startStreamClock();
        }
        if (rs.status === "live" && rs.hostCamOff) {
          $("stream-viewer-img").hidden = true;
          $("stream-placeholder").hidden = false;
          $("stream-placeholder-title").textContent = "🎙️ Live Audio Broadcast";
          $("stream-placeholder-sub").textContent = streamState.stream.title;
        } else if (rs.status === "planned") {
          $("stream-placeholder-title").textContent = I18N.t("streamWaitingForHost");
        } else if (rs.status === "ended") {
          closeStreamStage(false);
          showToast(I18N.t("streamEndedToast"));
          return;
        }
        paintStreamStageHeader();
      },
      onVideoFrame: (blobUrl) => {
        if (!streamState) return;
        const img = $("stream-viewer-img");
        img.src = blobUrl;
        img.hidden = false;
        $("stream-placeholder").hidden = true;
      },
      onChat: appendStreamChatMessage,
      onReact: (r) => showStreamFloatReact(r.emoji),
      onClose: () => {
        if (streamState?.stream.id === st.id) closeStreamStage(false);
      },
    });
    if (st.status === "live") startStreamClock();
  }

  function startStreamClock() {
    if (!streamState) return;
    clearInterval(streamState.clock);
    streamState.clock = setInterval(() => {
      if (!streamState?.startedAt) {
        $("stream-timer").textContent = "00:00";
        return;
      }
      const s = Math.floor((Date.now() - streamState.startedAt) / 1000);
      $("stream-timer").textContent = formatCallDuration(s);
    }, 500);
  }

  async function closeStreamStage(endOnServer) {
    const prev = streamState;
    if (!prev) return;
    streamState = null;
    clearInterval(prev.clock);
    window.MAppStream?.stop();
    $("stream-host-video").srcObject = null;
    $("stream-viewer-img").src = "";
    $("stream-overlay").hidden = true;
    $("btn-stream-mute").classList.remove("off");
    $("btn-stream-cam").classList.remove("off");
    $("btn-stream-viewer-mute").classList.remove("off");
    if (endOnServer && prev.role === "host") {
      try {
        await api(`/api/streams/${encodeURIComponent(prev.stream.id)}/end`, { method: "POST" });
      } catch {}
      refreshStreams();
    }
  }

  $("btn-stream-mute")?.addEventListener("click", () => {
    if (!streamState || streamState.role !== "host") return;
    streamState.muted = window.MAppStream.setHostMuted(!streamState.muted);
    $("btn-stream-mute").classList.toggle("off", streamState.muted);
  });
  $("btn-stream-cam")?.addEventListener("click", async () => {
    if (!streamState || streamState.role !== "host") return;
    try {
      streamState.camOff = await window.MAppStream.setHostCamOff(!streamState.camOff);
      $("btn-stream-cam").classList.toggle("off", streamState.camOff);
      $("stream-host-video").hidden = streamState.camOff;
      $("stream-placeholder").hidden = !streamState.camOff;
    } catch { showToast(I18N.t("errMediaDenied")); }
  });
  $("btn-stream-screen")?.addEventListener("click", async () => {
    if (!streamState || streamState.role !== "host") return;
    try {
      await window.MAppStream.toggleHostScreenShare((s, sharing) => {
        $("stream-host-video").srcObject = s;
        $("stream-host-video").hidden = false;
        $("stream-placeholder").hidden = true;
        $("btn-stream-screen").classList.toggle("active", sharing);
      });
    } catch {}
  });
  $("btn-stream-go-live")?.addEventListener("click", () => {
    if (streamState?.role === "host") goLiveAndBroadcast(streamState.stream);
  });
  $("btn-stream-stage-golive")?.addEventListener("click", () => {
    if (streamState?.role === "host") goLiveAndBroadcast(streamState.stream);
  });
  $("btn-stream-viewer-mute")?.addEventListener("click", () => {
    if (!streamState || streamState.role !== "viewer") return;
    streamState.viewerMuted = window.MAppStream.setViewerMuted(!streamState.viewerMuted);
    $("btn-stream-viewer-mute").classList.toggle("off", streamState.viewerMuted);
    $("btn-stream-viewer-mute").textContent = streamState.viewerMuted ? "🔇" : "🔊";
  });
  $("btn-stream-end")?.addEventListener("click", () => {
    closeStreamStage(streamState?.role === "host");
  });
  $("stream-chat-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = $("stream-chat-input");
    const txt = inp.value.trim();
    if (!txt) return;
    inp.value = "";
    window.MAppStream?.sendChat(txt);
  });
  document.querySelectorAll(".stream-react-btn").forEach((b) => {
    b.addEventListener("click", () => {
      window.MAppStream?.sendReact(b.dataset.streamEmoji);
    });
  });

  // --- Private Web Search (Brave Search) ---
  function loadSearchHistory() {
    try {
      const raw = localStorage.getItem(SEARCH_HIST_KEY);
      const arr = JSON.parse(raw || "[]");
      searchHistory = Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x.trim()).slice(0, 15) : [];
    } catch {
      searchHistory = [];
    }
  }
  loadSearchHistory();

  function saveSearchHistory() {
    try {
      localStorage.setItem(SEARCH_HIST_KEY, JSON.stringify(searchHistory.slice(0, 15)));
    } catch {}
  }

  function renderSearchHistory() {
    const sec = $("sp-history-section");
    const list = $("sp-history-list");
    if (!sec || !list) return;
    list.innerHTML = "";
    sec.hidden = searchHistory.length === 0;
    for (const q of searchHistory) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sp-history-item";
      btn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg><span>${escapeHtml(q)}</span>`;
      btn.addEventListener("click", () => runBraveSearch(q));
      list.appendChild(btn);
    }
  }

  async function runBraveSearch(rawQuery) {
    const q = String(rawQuery || "").trim();
    if (!q) return;
    lastSearchQuery = q;
    if ($("sp-side-input")) $("sp-side-input").value = q;
    if ($("sp-main-input")) $("sp-main-input").value = q;
    if ($("sp-hero-input")) $("sp-hero-input").value = q;

    // Record locally on device
    searchHistory = [q, ...searchHistory.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 15);
    saveSearchHistory();
    renderSearchHistory();

    // Ensure Search tab & right pane are active (including mobile slide-in)
    if (navTab !== "search") setNavTab("search");
    $("app-view").classList.add("in-chat");

    const braveUrl = `https://search.brave.com/search?q=${encodeURIComponent(q)}`;
    const ext = $("sp-open-external");
    if (ext) {
      ext.href = braveUrl;
      ext.hidden = false;
    }

    const emptyEl = $("search-empty");
    const loadEl = $("search-loading");
    const frame = $("search-results-frame");
    if (emptyEl) emptyEl.hidden = true;

    // When no server-side BRAVE_API_KEY is configured, Brave blocks server HTML proxies with a
    // browser PoW CAPTCHA and forbids direct iframe embedding (frame-ancestors 'self').
    // Open https://search.brave.com synchronously inside this click/submit gesture so the browser
    // never blocks the tab, and show a clean Brave Search card inside OnlyUs!
    if (!config?.braveApiConfigured) {
      window.open(braveUrl, "_blank", "noopener,noreferrer");
      if (loadEl) loadEl.hidden = true;
      if (frame) {
        frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b1118;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;padding:24px;}
.card{max-width:480px;text-align:center;background:#121b26;border:1px solid rgba(255,255,255,0.1);border-radius:18px;padding:28px 24px;}
h2{margin:0 0 8px;font-size:19px;color:#fb542b;}
p{margin:0 0 18px;color:#94a3b8;font-size:14px;line-height:1.5;}
a{display:inline-block;padding:11px 20px;border-radius:999px;background:#fb542b;color:#fff;font-weight:700;text-decoration:none;}
a:hover{filter:brightness(1.08);}
code{background:rgba(255,255,255,0.08);padding:2px 6px;border-radius:6px;font-size:12px;}
</style></head><body><div class="card">
<h2>🦁 Brave Search · “${escapeHtml(q)}”</h2>
<p>Opened directly on <strong>search.brave.com</strong> in a new browser tab.<br><small>Tip: set <code>BRAVE_API_KEY</code> on the server to render Brave Search results inline inside OnlyUs.</small></p>
<a href="${escapeHtml(braveUrl)}" target="_blank" rel="noopener noreferrer">Open on search.brave.com ↗</a>
</div></body></html>`;
        frame.hidden = false;
      }
      return;
    }

    if (frame) frame.hidden = true;
    if (loadEl) loadEl.hidden = false;

    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { credentials: "same-origin" });
      const html = await res.text();
      if (frame) {
        frame.srcdoc = html;
        frame.hidden = false;
      }
    } catch (err) {
      if (frame) {
        frame.srcdoc = `<!doctype html><html><body style="font-family:system-ui;background:#0b1118;color:#e2e8f0;padding:32px;text-align:center;"><h3>Search failed</h3><p>${escapeHtml(err.message || "Network error")}</p></body></html>`;
        frame.hidden = false;
      }
    } finally {
      if (loadEl) loadEl.hidden = true;
    }
  }

  $("sp-side-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    runBraveSearch($("sp-side-input")?.value);
  });
  $("sp-main-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    runBraveSearch($("sp-main-input")?.value);
  });
  $("sp-hero-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    runBraveSearch($("sp-hero-input")?.value);
  });
  $("btn-sp-clear-history")?.addEventListener("click", () => {
    searchHistory = [];
    saveSearchHistory();
    renderSearchHistory();
  });
  $("btn-search-back")?.addEventListener("click", () => {
    $("app-view").classList.remove("in-chat");
    resetViewportScroll();
  });

  // --- Local AI Assistant (PocketAI · Ministral 3 3B) ---
  let lastAICompletion = "";
  let lastAIMode = "suggest";
  let lastSummaryText = "";

  function paintAIButtons() {
    const st = AI.loadSettings();
    const on = !!st.enabled;
    $("btn-ai-settings")?.classList.toggle("active", on);
    $("btn-ai-summary")?.classList.toggle("active", on);
    $("btn-ai-compose")?.classList.toggle("active", on);
  }

  function gatherConversationTurns(limit = 40) {
    const conv = activeConv();
    const msgs = (messagesByConv.get(activeConvId) || []).filter((m) => !m.deleted);
    return msgs.slice(-limit).map((m) => {
      const sender = m.senderId === me.id ? me.nickname : lookupPerson(conv, m.senderId).nickname;
      const p = m.payload || {};
      let text = "";
      if (p.kind === "voice") text = p.transcript ? `[Voice note transcript]: ${p.transcript}` : "[Voice note]";
      else if (p.kind === "image") text = p.caption ? `[Photo]: ${p.caption}` : "[Photo]";
      else if (p.kind === "video") text = p.caption ? `[Video]: ${p.caption}` : "[Video]";
      else if (p.kind === "file") text = `[File: ${p.fileName || "attachment"}]` + (p.caption ? ` ${p.caption}` : "");
      else if (p.kind === "poll" && p.poll) {
        const opts = (p.poll.options || []).map((o) => (typeof o === "string" ? o : o.text)).filter(Boolean);
        text = `[Poll]: ${p.poll.question || ""}` + (opts.length ? ` (Options: ${opts.join(", ")})` : "");
      }
      else text = p.text || "";
      return { sender, text };
    }).filter((t) => t.text);
  }

  function hideAISparkBar() {
    $("ai-spark-bar").hidden = true;
    $("ai-chips").innerHTML = "";
    $("ai-completion-box").hidden = true;
    lastAICompletion = "";
  }

  function syncAIModeFields() {
    const mode = $("ai-mode").value;
    if ($("ai-browser-fields")) $("ai-browser-fields").hidden = mode !== "browser";
    if ($("ai-direct-fields")) $("ai-direct-fields").hidden = mode !== "direct";
    const testBtn = $("btn-ai-test");
    if (testBtn) testBtn.hidden = mode === "browser";
  }

  function paintBrowserAIStatus(status) {
    const txtEl = $("ai-browser-status-text");
    const pctEl = $("ai-browser-progress-pct");
    const wrapEl = $("ai-browser-progress-wrap");
    const fillEl = $("ai-browser-progress-fill");
    const loadBtn = $("btn-ai-browser-load");
    if (!status) return;
    const pct = Math.round((status.progress || 0) * 100);
    if (txtEl) txtEl.textContent = status.text || "";
    if (pctEl) pctEl.textContent = status.phase === "loading" ? `${pct}%` : (status.phase === "ready" ? "✓ Ready" : "");
    if (wrapEl) wrapEl.hidden = status.phase !== "loading" && status.phase !== "ready";
    if (fillEl) fillEl.style.width = `${status.phase === "ready" ? 100 : Math.max(3, pct)}%`;
    if (loadBtn) {
      loadBtn.disabled = status.phase === "loading";
      loadBtn.textContent = status.phase === "loading"
        ? `⏳ Loading (${pct}%)…`
        : (status.phase === "ready" ? "✓ Model Running" : "⬇️ Download & Start Now");
    }
    // Also mirror live download / ready status inside chat spark bar if open
    const sparkBar = $("ai-spark-bar");
    const sparkStatus = $("ai-spark-status");
    if (sparkBar && !sparkBar.hidden && sparkStatus) {
      const mLabel = AI.formatModelName && status.modelId ? AI.formatModelName(status.modelId) : activeAIModelLabel();
      if (status.phase === "loading") {
        sparkStatus.textContent = `🧠 Loading ${mLabel}… ${pct}%`;
      } else if (status.phase === "ready" && $("btn-ai-compose")?.classList.contains("loading")) {
        sparkStatus.textContent = "✨ " + I18N.t("aiProposing").replace("{model}", mLabel);
      }
    }
  }

  AI.subscribeBrowserStatus(paintBrowserAIStatus);

  function populateBrowserModels(selectedId) {
    const sel = $("ai-browser-model");
    if (!sel) return;
    if (!sel.options.length) {
      for (const m of (AI.BROWSER_MODELS || [])) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.label;
        sel.appendChild(opt);
      }
    }
    sel.value = selectedId || AI.DEFAULT_BROWSER_MODEL;
    if (!sel.value && sel.options.length) sel.selectedIndex = 0;
  }

  function activeAIModelLabel(st = AI.loadSettings()) {
    const raw = st.mode === "browser"
      ? (st.browserModel || AI.DEFAULT_BROWSER_MODEL)
      : (st.model || AI.DEFAULT_MODEL);
    return AI.formatModelName ? AI.formatModelName(raw) : raw.split("-q4")[0];
  }

  async function refreshBrowserModelCacheHint() {
    if ($("ai-mode")?.value !== "browser") return;
    if (AI.getBrowserStatus().phase === "loading") return;
    const selId = $("ai-browser-model")?.value || AI.DEFAULT_BROWSER_MODEL;
    const gpu = await AI.checkWebGPU();
    if (!gpu.supported) {
      paintBrowserAIStatus({ phase: "error", progress: 0, text: gpu.reason, modelId: "" });
      return;
    }
    const cur = AI.getBrowserStatus();
    if (cur.phase === "ready" && cur.modelId && (cur.modelId === selId || cur.modelId.startsWith(selId.replace("-q4f16_1-MLC", "")))) {
      paintBrowserAIStatus(cur);
      return;
    }
    const cached = await AI.isBrowserModelCached(selId);
    const label = AI.formatModelName ? AI.formatModelName(selId) : selId;
    paintBrowserAIStatus({
      phase: "idle",
      progress: 0,
      text: cached
        ? `✓ ${label} is cached on this device — click Save or Start to warm up.`
        : `WebGPU ready (${gpu.hasF16 ? "FP16 fast" : "FP32"}). Enabling will download & cache ${label} on this device.`,
      modelId: "",
    });
  }

  async function openAISettingsModal() {
    const st = AI.loadSettings();
    $("ai-enabled").checked = !!st.enabled;
    $("ai-autosuggest").checked = !!st.autoSuggest;
    $("ai-mode").value = st.mode || "browser";
    $("ai-url").value = st.baseUrl || "http://127.0.0.1:8080/v1";
    $("ai-model").value = st.model || AI.DEFAULT_MODEL;
    $("ai-key").value = st.apiKey || "";
    populateBrowserModels(st.browserModel || AI.DEFAULT_BROWSER_MODEL);
    syncAIModeFields();
    paintBrowserAIStatus(AI.getBrowserStatus());
    showErr($("ai-test-err"), "");
    showErr($("ai-test-ok"), "");
    $("ai-settings-dialog").showModal();

    if ($("ai-mode").value === "browser" && AI.getBrowserStatus().phase === "idle") {
      await refreshBrowserModelCacheHint();
    }
  }

  $("btn-ai-settings").addEventListener("click", openAISettingsModal);

  $("ai-mode").addEventListener("change", () => {
    syncAIModeFields();
    if ($("ai-mode").value === "browser") refreshBrowserModelCacheHint();
  });

  $("ai-browser-model")?.addEventListener("change", () => {
    refreshBrowserModelCacheHint();
  });

  document.querySelectorAll("[data-ai-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = AI.PRESETS[btn.dataset.aiPreset];
      if (!p) return;
      $("ai-enabled").checked = true;
      $("ai-mode").value = p.mode;
      if (p.mode === "browser") {
        populateBrowserModels(p.model || AI.DEFAULT_BROWSER_MODEL);
      } else {
        if (p.baseUrl) $("ai-url").value = p.baseUrl;
        if (p.model) $("ai-model").value = p.model;
      }
      syncAIModeFields();
      showErr($("ai-test-err"), "");
      showErr($("ai-test-ok"), "");
    });
  });

  $("btn-ai-browser-load")?.addEventListener("click", async () => {
    const okEl = $("ai-test-ok");
    const errEl = $("ai-test-err");
    showErr(okEl, "");
    showErr(errEl, "");
    $("ai-enabled").checked = true;
    const modelId = $("ai-browser-model")?.value || AI.DEFAULT_BROWSER_MODEL;
    AI.saveSettings({
      ...AI.loadSettings(),
      enabled: true,
      mode: "browser",
      browserModel: modelId,
    });
    paintAIButtons();
    try {
      const { modelId: resolved } = await AI.ensureBrowserEngine(modelId);
      okEl.textContent = `✓ In-Browser AI ready on GPU (${resolved})`;
      okEl.hidden = false;
    } catch (err) {
      showErr(errEl, err.message);
    }
  });

  $("btn-ai-browser-clear")?.addEventListener("click", async () => {
    const modelId = $("ai-browser-model")?.value || AI.DEFAULT_BROWSER_MODEL;
    await AI.unloadBrowserEngine(true, modelId);
    showToast("Cleared cached in-browser AI model");
  });

  $("btn-ai-test").addEventListener("click", async () => {
    const okEl = $("ai-test-ok");
    const errEl = $("ai-test-err");
    showErr(okEl, "");
    showErr(errEl, "");
    const draftCfg = {
      enabled: true,
      mode: $("ai-mode").value,
      baseUrl: $("ai-url").value.trim(),
      model: $("ai-model").value.trim() || AI.DEFAULT_MODEL,
      browserModel: $("ai-browser-model")?.value || AI.DEFAULT_BROWSER_MODEL,
      apiKey: $("ai-key").value.trim(),
    };
    const btn = $("btn-ai-test");
    btn.disabled = true;
    try {
      const res = await AI.testConnection(draftCfg);
      const list = $("ai-model-list");
      if (res.models?.length) {
        list.innerHTML = "";
        for (const m of res.models) {
          const opt = document.createElement("option");
          opt.value = m;
          list.appendChild(opt);
        }
        // Auto-select Ministral if detected and current field is empty or default
        const ministral = res.models.find((m) => m.toLowerCase().includes("ministral"));
        if (ministral) $("ai-model").value = ministral;
      }
      okEl.textContent = `Connected in ${res.elapsedMs} ms` + (res.models?.length ? ` · Models: ${res.models.slice(0, 4).join(", ")}` : "");
      okEl.hidden = false;
    } catch (err) {
      showErr(errEl, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("ai-settings-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const saved = AI.saveSettings({
      enabled: $("ai-enabled").checked,
      autoSuggest: $("ai-autosuggest").checked,
      mode: $("ai-mode").value,
      baseUrl: $("ai-url").value.trim() || "http://127.0.0.1:8080/v1",
      model: $("ai-model").value.trim() || AI.DEFAULT_MODEL,
      browserModel: $("ai-browser-model")?.value || AI.DEFAULT_BROWSER_MODEL,
      apiKey: $("ai-key").value.trim(),
    });
    paintAIButtons();
    $("ai-settings-dialog").close();

    // When In-Browser Local AI is enabled, automatically download & start the model right away!
    if (saved.enabled && saved.mode === "browser") {
      showToast("Downloading & starting In-Browser AI on your GPU… 🧠");
      AI.ensureBrowserEngine(saved.browserModel)
        .then(({ modelId }) => showToast(`In-Browser AI ready ✨ (${modelId.split("-q4")[0]})`))
        .catch((err) => showToast("In-Browser AI error: " + (err?.message || "WebGPU unavailable")));
    } else {
      if (!saved.enabled && AI.getBrowserStatus().phase === "ready") {
        AI.unloadBrowserEngine(false).catch(() => {});
      }
      showToast("Local AI settings saved ✨");
    }
  });

  async function triggerAICompose(forcedMode = "") {
    const conv = activeConv();
    if (!conv) return;
    const st = AI.loadSettings();
    if (!st.enabled) {
      openAISettingsModal();
      return;
    }
    const draft = msgInput.value.trim();
    const mode = forcedMode || (draft ? "complete" : "suggest");
    lastAIMode = mode;
    const modelLabel = activeAIModelLabel(st);

    $("ai-spark-bar").hidden = false;
    $("ai-spark-status").textContent = "✨ " + I18N.t("aiProposing").replace("{model}", modelLabel);
    $("ai-chips").innerHTML = "";
    $("ai-completion-box").hidden = true;
    $("btn-ai-compose").classList.add("loading");

    try {
      const res = await AI.assist(mode, {
        turns: gatherConversationTurns(24),
        draft,
        lang: I18N.getLang(),
        selfName: me.nickname,
        peerName: convTitle(conv),
      });
      const routeTag = res.route === "browser" ? "In-Browser GPU" : (res.route === "local" ? "Local" : "Controller");
      const shortModel = AI.formatModelName
        ? AI.formatModelName(res.model || (st.mode === "browser" ? st.browserModel : st.model))
        : (res.model || (st.mode === "browser" ? st.browserModel : st.model) || "").split("-q4")[0];
      $("ai-spark-status").textContent = `✨ ${shortModel} · ${(res.elapsedMs / 1000).toFixed(1)}s · ${routeTag}`;

      if (mode === "suggest") {
        const sugs = res.suggestions || [];
        if (!sugs.length) {
          hideAISparkBar();
          showToast("No suggestions returned");
          return;
        }
        const chipsEl = $("ai-chips");
        chipsEl.innerHTML = "";
        for (const text of sugs) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "ai-chip";
          b.textContent = text;
          b.addEventListener("click", () => {
            msgInput.value = text;
            autoResizeInput();
            updateSendButtonMode();
            hideAISparkBar();
            msgInput.focus();
          });
          chipsEl.appendChild(b);
        }
      } else {
        lastAICompletion = res.text || "";
        $("ai-completion-text").textContent = lastAICompletion;
        $("ai-completion-box").hidden = !lastAICompletion;
      }
    } catch (err) {
      hideAISparkBar();
      showToast(`Local AI (${modelLabel}): ${err.message}`);
    } finally {
      $("btn-ai-compose").classList.remove("loading");
    }
  }

  function maybeAutoSuggestReplies() {
    const st = AI.loadSettings();
    if (!st.enabled || !st.autoSuggest || msgInput.value.trim()) return;
    triggerAICompose("suggest");
  }

  $("btn-ai-compose").addEventListener("click", () => triggerAICompose());
  $("btn-ai-retry").addEventListener("click", () => triggerAICompose(lastAIMode));
  $("btn-ai-dismiss").addEventListener("click", hideAISparkBar);
  $("btn-ai-accept").addEventListener("click", () => {
    if (!lastAICompletion) return;
    msgInput.value = lastAICompletion;
    autoResizeInput();
    updateSendButtonMode();
    hideAISparkBar();
    msgInput.focus();
  });

  async function runChatSummary() {
    const conv = activeConv();
    if (!conv) return;
    const st = AI.loadSettings();
    if (!st.enabled) {
      openAISettingsModal();
      return;
    }
    const dlg = $("ai-summary-dialog");
    if (!dlg.open) dlg.showModal();
    const activeModelLabel = activeAIModelLabel(st);
    $("ai-summary-meta").innerHTML = `<span class="pill pill-p2p">✨ ${escapeHtml(activeModelLabel)}</span>`;
    $("ai-summary-body").textContent = st.mode === "browser" && AI.getBrowserStatus().phase !== "ready"
      ? `Loading ${activeModelLabel} on GPU…`
      : I18N.t("aiSummarizing").replace("{model}", activeModelLabel);
    showErr($("ai-summary-err"), "");
    lastSummaryText = "";

    try {
      const turns = gatherConversationTurns(50);
      if (!turns.length) {
        $("ai-summary-body").textContent = "No messages to summarize yet.";
        return;
      }
      const res = await AI.assist("summarize", {
        turns,
        lang: I18N.getLang(),
        selfName: me.nickname,
        peerName: convTitle(conv),
      });
      lastSummaryText = res.text || "";
      const sumRoute = res.route === "browser" ? "In-Browser GPU" : (res.route === "local" ? "On-Device / Local" : "Controller Local");
      const usedLabel = AI.formatModelName
        ? AI.formatModelName(res.model || (st.mode === "browser" ? st.browserModel : st.model))
        : (res.model || st.model || "").split("-q4")[0];
      $("ai-summary-meta").innerHTML = `
        <span class="pill pill-p2p">✨ ${escapeHtml(usedLabel)}</span>
        <span class="pill">${(res.elapsedMs / 1000).toFixed(1)}s</span>
        <span class="pill pill-e2ee">${sumRoute}</span>
      `;
      $("ai-summary-body").textContent = lastSummaryText;
    } catch (err) {
      $("ai-summary-body").textContent = "";
      showErr($("ai-summary-err"), err.message);
    }
  }

  $("btn-ai-summary").addEventListener("click", runChatSummary);
  $("btn-ai-summary-regen").addEventListener("click", runChatSummary);
  $("btn-ai-summary-copy").addEventListener("click", () => {
    if (!lastSummaryText) return;
    navigator.clipboard?.writeText(lastSummaryText).catch(() => {});
    showToast(I18N.t("copied"));
  });

  // =========================================================================
  // EMAIL MODULE (Gmail GIS + REST API · Outlook MSAL.js + Graph · SMTP/IMAP)
  // =========================================================================
  let emailAccounts = [];
  let activeEmailAccountId = null;
  let emailMessagesByAcc = new Map(); // accountId -> Array<EmailMessage>
  let activeEmailMessageId = null;
  let emailFilterQuery = "";
  let emailModalProvider = "gmail";

  function emailProviderLabel(p) {
    if (p === "gmail") return "GMAIL API";
    if (p === "outlook") return "OUTLOOK / GRAPH";
    return "IMAP / SMTP";
  }

  function emailProviderShort(p) {
    if (p === "gmail") return "Gmail";
    if (p === "outlook") return "Outlook";
    return "SMTP";
  }

  function activeEmailAccount() {
    return emailAccounts.find((a) => a.id === activeEmailAccountId) || null;
  }

  function emailCacheEnabled() {
    const cb = $("email-cache-checkbox");
    return cb ? !!cb.checked : true;
  }

  function setEmailStatus(msg, isError = false) {
    const bar = $("email-status-bar");
    if (!bar) return;
    if (!msg) {
      bar.hidden = true;
      bar.textContent = "";
      bar.classList.remove("is-error");
      return;
    }
    bar.hidden = false;
    bar.textContent = msg;
    bar.classList.toggle("is-error", !!isError);
  }

  async function refreshEmailAccounts() {
    if (!me) return;
    try {
      const data = await api("/api/email/accounts");
      emailAccounts = Array.isArray(data.accounts) ? data.accounts : [];
      if (activeEmailAccountId && !emailAccounts.some((a) => a.id === activeEmailAccountId)) {
        activeEmailAccountId = null;
        activeEmailMessageId = null;
      }
      renderEmailSidebar();
      renderEmailReader();
    } catch (err) {
      setEmailStatus(err.message, true);
    }
  }

  function renderEmailSidebar() {
    const listEl = $("email-channels-list");
    const emptyEl = $("email-channels-empty");
    if (!listEl) return;
    listEl.innerHTML = "";
    if (emptyEl) emptyEl.hidden = emailAccounts.length > 0;

    for (const acc of emailAccounts) {
      const row = document.createElement("div");
      row.className = "email-channel-row" + (acc.id === activeEmailAccountId ? " active" : "");
      row.setAttribute("role", "button");
      row.tabIndex = 0;

      const badgeClass = acc.provider === "gmail" ? "prov-gmail" : acc.provider === "outlook" ? "prov-outlook" : "prov-smtp";
      const iconChar = acc.provider === "gmail" ? "G" : acc.provider === "outlook" ? "O" : "@";
      const cachedCount = (emailMessagesByAcc.get(acc.id) || []).length;

      row.innerHTML = `
        <div class="email-ch-ico ${badgeClass}">${iconChar}</div>
        <div class="email-ch-body">
          <div class="email-ch-top">
            <strong>${escapeHtml(acc.name)}</strong>
            <span class="email-ch-prov ${badgeClass}">${emailProviderShort(acc.provider)}</span>
          </div>
          <div class="email-ch-sub muted">${escapeHtml(acc.emailAddress)}${cachedCount ? ` · ${cachedCount}` : ""}</div>
        </div>
        <button type="button" class="icon-btn xs email-ch-del" title="Remove channel" aria-label="Remove channel">✕</button>
      `;

      row.addEventListener("click", (e) => {
        if (e.target.closest(".email-ch-del")) return;
        openEmailChannel(acc.id);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openEmailChannel(acc.id);
        }
      });
      row.querySelector(".email-ch-del").addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Remove email channel "${acc.name}"?`)) return;
        try {
          await api(`/api/email/accounts/${encodeURIComponent(acc.id)}`, { method: "DELETE" });
          await window.MAPP_EMAIL?.clearCache(acc.id);
          emailMessagesByAcc.delete(acc.id);
          if (activeEmailAccountId === acc.id) {
            activeEmailAccountId = null;
            activeEmailMessageId = null;
          }
          await refreshEmailAccounts();
          showToast("Email channel removed");
        } catch (err) {
          showToast(err.message);
        }
      });
      listEl.appendChild(row);
    }
  }

  async function openEmailChannel(accountId) {
    activeEmailAccountId = accountId;
    activeEmailMessageId = null;
    emailFilterQuery = "";
    const filterInp = $("email-filter-input");
    if (filterInp) filterInp.value = "";
    setEmailStatus("");

    const appShell = $("app-view");
    if (appShell) appShell.classList.add("in-chat");

    renderEmailSidebar();
    renderEmailReader();

    const acc = activeEmailAccount();
    if (!acc) return;

    // 1. Hydrate instantly from IndexedDB local email cache if enabled
    if (emailCacheEnabled() && window.MAPP_EMAIL?.readCache) {
      const cached = await window.MAPP_EMAIL.readCache(acc.id);
      if (cached && Array.isArray(cached.messages) && cached.messages.length) {
        emailMessagesByAcc.set(acc.id, cached.messages);
        if (!activeEmailMessageId) activeEmailMessageId = cached.messages[0].id;
        const when = cached.syncedAt ? new Date(cached.syncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
        setEmailStatus(`💾 Loaded ${cached.messages.length} cached emails from IndexedDB${when ? ` (synced ${when})` : ""}.`);
        renderEmailSidebar();
        renderEmailReader();
      }
    }

    // 2. Attempt silent / direct sync automatically
    await syncActiveEmailChannel(false);
  }

  async function syncActiveEmailChannel(interactive = false) {
    const acc = activeEmailAccount();
    if (!acc || !window.MAPP_EMAIL) return;
    const syncBtn = $("btn-email-auth");
    if (syncBtn) syncBtn.disabled = true;
    try {
      setEmailStatus(`Syncing "${acc.name}" via ${emailProviderLabel(acc.provider)}…`);
      const res = await window.MAPP_EMAIL.syncChannel(acc, {
        interactive,
        useCache: emailCacheEnabled(),
      });
      emailMessagesByAcc.set(acc.id, res.messages || []);
      if (res.messages?.length && !res.messages.some((m) => m.id === activeEmailMessageId)) {
        activeEmailMessageId = res.messages[0].id;
      }
      if (res.note) {
        setEmailStatus(res.note);
      } else {
        const cacheHint = emailCacheEnabled() ? " · Saved to IndexedDB" : "";
        setEmailStatus(`✓ Synced ${(res.messages || []).length} messages via ${emailProviderLabel(acc.provider)}${cacheHint}`);
      }
      renderEmailSidebar();
      renderEmailReader();
    } catch (err) {
      if (err.message === "SIGN_IN_REQUIRED") {
        const sdk = acc.provider === "gmail" ? "Google Identity Services" : "Microsoft MSAL.js";
        setEmailStatus(`Click "Sign In & Sync" to authorize ${sdk}, or click "Sample Mail" to preview the Email Reader & IndexedDB cache.`);
      } else {
        setEmailStatus(err.message || "Email sync failed", true);
      }
    } finally {
      if (syncBtn) syncBtn.disabled = false;
    }
  }

  function formatEmailDateShort(dStr) {
    if (!dStr) return "";
    const d = new Date(dStr);
    if (isNaN(d)) return dStr.slice(0, 16);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function renderEmailReader() {
    const emptyStage = $("email-empty-stage");
    const readerShell = $("email-reader-shell");
    if (!emptyStage || !readerShell) return;
    const acc = activeEmailAccount();
    if (!acc) {
      emptyStage.hidden = false;
      readerShell.hidden = true;
      return;
    }
    emptyStage.hidden = true;
    readerShell.hidden = false;

    $("email-channel-title").textContent = acc.name;
    $("email-channel-sub").textContent = acc.emailAddress || "";
    const badge = $("email-provider-badge");
    badge.textContent = emailProviderLabel(acc.provider);
    badge.className = "email-prov-badge " + (acc.provider === "gmail" ? "prov-gmail" : acc.provider === "outlook" ? "prov-outlook" : "prov-smtp");

    const authBtn = $("btn-email-auth");
    if (authBtn) {
      authBtn.textContent = (acc.provider === "gmail" || acc.provider === "outlook")
        ? I18N.t("emailSignInSync")
        : I18N.t("emailSync");
    }

    const allMsgs = emailMessagesByAcc.get(acc.id) || [];
    const q = emailFilterQuery.trim().toLowerCase();
    const filtered = q
      ? allMsgs.filter((m) =>
        (m.subject || "").toLowerCase().includes(q) ||
        (m.from || "").toLowerCase().includes(q) ||
        (m.snippet || "").toLowerCase().includes(q))
      : allMsgs;

    $("email-msg-count").textContent = String(filtered.length);
    const msgListEl = $("email-msg-list");
    msgListEl.innerHTML = "";

    if (!filtered.length) {
      const emptyNote = document.createElement("div");
      emptyNote.className = "calls-empty";
      emptyNote.textContent = allMsgs.length
        ? "No messages match your filter."
        : 'Inbox empty. Click "Sign In & Sync" / "Sync Inbox", or click "Sample Mail" to test the reader.';
      msgListEl.appendChild(emptyNote);
    } else {
      for (const m of filtered) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "email-msg-row" + (m.id === activeEmailMessageId ? " active" : "") + (m.unread ? " unread" : "");
        item.innerHTML = `
          <div class="email-msg-row-top">
            <strong class="email-msg-sender">${escapeHtml(m.from || "Unknown")}</strong>
            <span class="email-msg-date muted">${escapeHtml(formatEmailDateShort(m.date))}</span>
          </div>
          <div class="email-msg-subj">${escapeHtml(m.subject || "(No subject)")}</div>
          <div class="email-msg-snip muted">${escapeHtml(m.snippet || "")}</div>
        `;
        item.addEventListener("click", () => {
          activeEmailMessageId = m.id;
          m.unread = false;
          renderEmailReader();
        });
        msgListEl.appendChild(item);
      }
    }

    // Render selected email body in the reading pane
    const selected = allMsgs.find((m) => m.id === activeEmailMessageId) || null;
    const detailEmpty = $("email-detail-empty");
    const detailView = $("email-detail-view");
    if (!selected) {
      detailEmpty.hidden = false;
      detailView.hidden = true;
      return;
    }
    detailEmpty.hidden = true;
    detailView.hidden = false;
    $("email-msg-subject").textContent = selected.subject || "(No subject)";
    $("email-msg-from").textContent = selected.from || "Unknown";
    $("email-msg-to").textContent = selected.to || acc.emailAddress || "";
    const parsedDate = selected.date ? new Date(selected.date) : null;
    $("email-msg-date").textContent = parsedDate && !isNaN(parsedDate) ? parsedDate.toLocaleString() : (selected.date || "");

    const bodyWrap = $("email-msg-body-wrap");
    bodyWrap.innerHTML = "";
    if (selected.bodyHtml) {
      // Sandboxed iframe safely isolates HTML emails from the app DOM/origin
      const iframe = document.createElement("iframe");
      iframe.className = "email-html-frame";
      iframe.setAttribute("sandbox", "");
      iframe.setAttribute("title", "Email content");
      iframe.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6;color:#111827;background:#ffffff;word-break:break-word;}img{max-width:100%;height:auto;}a{color:#0f766e;}</style></head><body>${selected.bodyHtml}</body></html>`;
      bodyWrap.appendChild(iframe);
    } else {
      const pre = document.createElement("pre");
      pre.className = "email-plain-body";
      pre.textContent = selected.bodyText || selected.snippet || "(Empty message)";
      bodyWrap.appendChild(pre);
    }
  }

  function setEmailModalProvider(prov) {
    emailModalProvider = prov || "gmail";
    document.querySelectorAll(".email-prov-card").forEach((c) => {
      c.classList.toggle("active", c.dataset.emailProv === emailModalProvider);
    });
    const oauthWrap = $("email-oauth-fields");
    const smtpWrap = $("email-smtp-fields");
    const originEl = $("email-origin-hint");
    if (originEl) originEl.textContent = window.location.origin;

    if (emailModalProvider === "smtp") {
      if (oauthWrap) oauthWrap.hidden = true;
      if (smtpWrap) smtpWrap.hidden = false;
    } else {
      if (oauthWrap) oauthWrap.hidden = false;
      if (smtpWrap) smtpWrap.hidden = true;
      const lbl = $("email-oauth-label");
      const inp = $("email-in-client-id");
      const hint = $("email-oauth-hint");
      if (emailModalProvider === "gmail") {
        if (lbl) lbl.textContent = "Google OAuth Client ID (Google Identity Services)";
        if (inp) inp.placeholder = "1234567890-xxxx.apps.googleusercontent.com";
        if (hint) hint.innerHTML = `Authorized JS origin in Google Cloud Console: <code>${escapeHtml(window.location.origin)}</code> (leave blank to add channel now &amp; test with Sample Mail)`;
      } else {
        if (lbl) lbl.textContent = "Microsoft Entra (Azure AD) Client ID (MSAL.js)";
        if (inp) inp.placeholder = "00000000-0000-0000-0000-000000000000";
        if (hint) hint.innerHTML = `SPA Redirect URI in Entra ID App Registration: <code>${escapeHtml(window.location.origin)}</code> (leave blank to add channel now &amp; test with Sample Mail)`;
      }
    }
  }

  function openAddEmailModal() {
    const dlg = $("email-account-dialog");
    if (!dlg) return;
    $("email-account-form").reset();
    showErr($("email-account-error"), "");
    setEmailModalProvider("gmail");
    if (!dlg.open) dlg.showModal();
    $("email-in-name")?.focus();
  }

  document.querySelectorAll(".email-prov-card").forEach((btn) => {
    btn.addEventListener("click", () => setEmailModalProvider(btn.dataset.emailProv));
  });
  $("btn-add-email-account")?.addEventListener("click", openAddEmailModal);
  $("btn-email-empty-add")?.addEventListener("click", openAddEmailModal);
  $("btn-email-back")?.addEventListener("click", () => $("app-view")?.classList.remove("in-chat"));

  $("email-account-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("email-account-error");
    showErr(errEl, "");
    const payload = {
      name: ($("email-in-name").value || "").trim(),
      provider: emailModalProvider,
      emailAddress: ($("email-in-address").value || "").trim(),
    };
    if (emailModalProvider === "smtp") {
      payload.imapHost = ($("email-in-imap-host").value || "").trim();
      payload.imapPort = Number($("email-in-imap-port").value || 993);
      payload.smtpHost = ($("email-in-smtp-host").value || "").trim();
      payload.smtpPort = Number($("email-in-smtp-port").value || 587);
      payload.username = ($("email-in-user").value || "").trim();
      payload.password = $("email-in-pass").value || "";
      payload.useTls = !!$("email-in-tls").checked;
    } else {
      payload.oauthClientId = ($("email-in-client-id").value || "").trim();
    }

    const saveBtn = $("btn-email-account-save");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api("/api/email/accounts", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      $("email-account-dialog")?.close();
      await refreshEmailAccounts();
      if (res.account?.id) {
        await openEmailChannel(res.account.id);
      }
      showToast(`Email channel "${payload.name}" added`);
    } catch (err) {
      showErr(errEl, err.message);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  $("btn-email-auth")?.addEventListener("click", () => syncActiveEmailChannel(true));

  $("btn-email-sample")?.addEventListener("click", async () => {
    const acc = activeEmailAccount();
    if (!acc || !window.MAPP_EMAIL) return;
    const samples = window.MAPP_EMAIL.buildSampleInbox(acc);
    emailMessagesByAcc.set(acc.id, samples);
    activeEmailMessageId = samples[0]?.id || null;
    if (emailCacheEnabled()) {
      await window.MAPP_EMAIL.writeCache(acc.id, samples);
      setEmailStatus(`💾 Loaded ${samples.length} sample emails and cached locally in IndexedDB.`);
    } else {
      setEmailStatus(`Loaded ${samples.length} sample emails (IndexedDB caching paused).`);
    }
    renderEmailSidebar();
    renderEmailReader();
  });

  $("btn-email-clear-cache")?.addEventListener("click", async () => {
    const acc = activeEmailAccount();
    if (!acc) return;
    await window.MAPP_EMAIL?.clearCache(acc.id);
    emailMessagesByAcc.delete(acc.id);
    activeEmailMessageId = null;
    setEmailStatus("Local IndexedDB cache cleared for this channel.");
    renderEmailSidebar();
    renderEmailReader();
  });

  $("email-filter-input")?.addEventListener("input", (e) => {
    emailFilterQuery = e.target.value || "";
    renderEmailReader();
  });

  // =========================================================================
  // SOCIAL MODULE (Personal & Named Pages · Articles, Photos, Videos, Reactions & Comments)
  // =========================================================================
  const SOCIAL_EMOJIS = ["❤️", "👍", "🔥", "😂", "😮", "👏"];
  let socialPages = [];
  let socialPosts = [];
  let activeSocialPageId = ""; // "" => Home Feed
  let socialComposerKind = "article";
  let socialSelectedFile = null;
  let socialPreviewObjectUrl = null;
  let socialModalKind = "personal";
  let socialModalCover = "linear-gradient(135deg,#0f766e,#10b981)";

  function mySocialPages() {
    return socialPages.filter((p) => p.isMine);
  }

  function activeSocialPage() {
    if (!activeSocialPageId) return null;
    return socialPages.find((p) => p.id === activeSocialPageId) || null;
  }

  async function refreshSocial(silent = false) {
    if (!me) return;
    try {
      const feedUrl = activeSocialPageId
        ? `/api/social/feed?pageId=${encodeURIComponent(activeSocialPageId)}`
        : "/api/social/feed";
      const [pgRes, feedRes] = await Promise.all([
        api("/api/social/pages"),
        api(feedUrl),
      ]);
      socialPages = Array.isArray(pgRes.pages) ? pgRes.pages : [];
      socialPosts = Array.isArray(feedRes.posts) ? feedRes.posts : [];
      if (activeSocialPageId && !socialPages.some((p) => p.id === activeSocialPageId)) {
        activeSocialPageId = "";
      }
      renderSocialSidebar();
      renderSocialStage();
    } catch (err) {
      if (!silent) showToast(err.message);
    }
  }

  function renderSocialSidebar() {
    const homeBtn = $("btn-social-home-feed");
    if (homeBtn) homeBtn.classList.toggle("active", !activeSocialPageId);

    const myWrap = $("social-my-pages-list");
    const otherWrap = $("social-other-pages-list");
    if (!myWrap || !otherWrap) return;
    myWrap.innerHTML = "";
    otherWrap.innerHTML = "";

    const mine = socialPages.filter((p) => p.isMine);
    const others = socialPages.filter((p) => !p.isMine);

    const buildPageRow = (pg) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "social-page-row" + (pg.id === activeSocialPageId ? " active" : "");
      btn.innerHTML = `
        <span class="social-page-dot" style="background:${escapeHtml(pg.coverBg || "linear-gradient(135deg,#0f766e,#10b981)")}">${pg.kind === "personal" ? "👤" : "✨"}</span>
        <div class="social-nav-body">
          <strong>${escapeHtml(pg.name)}</strong>
          <span class="muted">${pg.kind === "personal" ? "Personal" : "Page"} · ${pg.postCount || 0} posts</span>
        </div>
      `;
      btn.addEventListener("click", () => openSocialPage(pg.id));
      return btn;
    };

    if (!mine.length) {
      const cta = document.createElement("button");
      cta.type = "button";
      cta.className = "social-quick-create-btn";
      cta.textContent = "+ Create My Personal Page";
      cta.addEventListener("click", () => createQuickPersonalPage());
      myWrap.appendChild(cta);
    } else {
      for (const pg of mine) myWrap.appendChild(buildPageRow(pg));
    }

    if (!others.length) {
      const empty = document.createElement("div");
      empty.className = "calls-empty";
      empty.textContent = "No community pages yet.";
      otherWrap.appendChild(empty);
    } else {
      for (const pg of others) otherWrap.appendChild(buildPageRow(pg));
    }
  }

  async function openSocialPage(pageId) {
    activeSocialPageId = pageId || "";
    const appShell = $("app-view");
    if (appShell) appShell.classList.add("in-chat");
    renderSocialSidebar();
    await refreshSocial();
  }

  function renderSocialStage() {
    const pg = activeSocialPage();
    const hero = $("social-page-hero");
    const delBtn = $("btn-social-delete-page");
    if (pg) {
      $("social-stage-name").textContent = pg.name;
      $("social-stage-sub").textContent = `${pg.kind === "personal" ? "Personal Page" : "Named Page"} · ${pg.postCount || 0} posts`;
      if (delBtn) delBtn.hidden = !pg.isMine;
      if (hero) {
        hero.hidden = false;
        $("social-hero-cover").style.background = pg.coverBg || "linear-gradient(135deg,#0f766e,#10b981)";
        renderAvatar($("social-hero-avatar"), {
          id: pg.ownerId,
          nickname: pg.name,
          hasPhoto: pg.ownerHasPhoto,
          photoUpdatedAt: pg.ownerPhotoAt,
        });
        $("social-hero-title").textContent = pg.name;
        $("social-hero-kind").textContent = pg.kind === "personal" ? "👤 Personal Page" : "✨ Named Page";
        $("social-hero-handle").textContent = `@${pg.handle} · by ${pg.ownerName}`;
        const bioEl = $("social-hero-bio");
        bioEl.textContent = pg.bio || "";
        bioEl.hidden = !pg.bio;
      }
    } else {
      $("social-stage-name").textContent = I18N.t("socialHomeFeed");
      $("social-stage-sub").textContent = I18N.t("socialHomeFeedSub");
      if (delBtn) delBtn.hidden = true;
      if (hero) hero.hidden = true;
    }

    // Composer visibility & page target selector
    const composerCard = $("social-composer-card");
    const postForm = $("social-post-form");
    const noPageCta = $("social-no-page-cta");
    const pickerWrap = $("social-page-picker-wrap");
    const pageSelect = $("social-post-page-select");
    const mine = mySocialPages();

    if (pg && !pg.isMine) {
      if (composerCard) composerCard.hidden = true;
    } else {
      if (composerCard) composerCard.hidden = false;
      if (!mine.length) {
        if (noPageCta) noPageCta.hidden = false;
        if (postForm) postForm.hidden = true;
        if (pickerWrap) pickerWrap.hidden = true;
      } else {
        if (noPageCta) noPageCta.hidden = true;
        if (postForm) postForm.hidden = false;
        if (pickerWrap) pickerWrap.hidden = !!pg;
        if (pageSelect) {
          const prevVal = pageSelect.value;
          pageSelect.innerHTML = "";
          for (const mp of mine) {
            const opt = document.createElement("option");
            opt.value = mp.id;
            opt.textContent = `${mp.kind === "personal" ? "👤 " : "✨ "}${mp.name}`;
            pageSelect.appendChild(opt);
          }
          if (pg && pg.isMine) pageSelect.value = pg.id;
          else if (mine.some((m) => m.id === prevVal)) pageSelect.value = prevVal;
        }
      }
    }

    renderSocialFeed();
  }

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const sec = Math.floor((Date.now() - d.getTime()) / 1000);
    if (sec < 60) return "Just now";
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function renderSocialFeed() {
    const feedEl = $("social-feed-list");
    if (!feedEl) return;
    feedEl.innerHTML = "";
    if (!socialPosts.length) {
      const empty = document.createElement("div");
      empty.className = "social-empty-feed";
      empty.innerHTML = `
        <div class="social-empty-ico">📸</div>
        <h3>No posts yet</h3>
        <p class="muted">Publish an article, photo, or video above to kick off the feed.</p>
      `;
      feedEl.appendChild(empty);
      return;
    }

    for (const post of socialPosts) {
      const card = document.createElement("article");
      card.className = "social-post-card";

      // Header
      const head = document.createElement("header");
      head.className = "social-post-head";
      const av = document.createElement("div");
      av.className = "avatar sm";
      renderAvatar(av, {
        id: post.authorId,
        nickname: post.authorName,
        hasPhoto: post.authorHasPhoto,
        photoUpdatedAt: post.authorPhotoAt,
      });

      const meta = document.createElement("div");
      meta.className = "social-post-meta";
      const kindPill = post.kind === "image" ? "🖼️ Photo" : post.kind === "video" ? "🎬 Video" : "📝 Article";
      meta.innerHTML = `
        <div class="social-post-author-row">
          <button type="button" class="social-post-page-link">${escapeHtml(post.pageName)}</button>
          <span class="social-post-kind-pill">${kindPill}</span>
        </div>
        <div class="muted social-post-sub">${escapeHtml(post.authorName)} · ${escapeHtml(formatRelativeTime(post.createdAt))}</div>
      `;
      meta.querySelector(".social-post-page-link").addEventListener("click", () => openSocialPage(post.pageId));

      head.appendChild(av);
      head.appendChild(meta);
      if (post.isMine) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "icon-btn xs";
        del.title = "Delete post";
        del.textContent = "🗑️";
        del.addEventListener("click", async () => {
          if (!confirm("Delete this post?")) return;
          try {
            await api(`/api/social/posts/${encodeURIComponent(post.id)}`, { method: "DELETE" });
            await refreshSocial(true);
            showToast("Post deleted");
          } catch (err) {
            showToast(err.message);
          }
        });
        head.appendChild(del);
      }
      card.appendChild(head);

      // Content (Title + Body)
      if (post.title || post.body) {
        const content = document.createElement("div");
        content.className = "social-post-content" + (post.kind === "article" ? " is-article" : "");
        if (post.title) {
          const h3 = document.createElement("h3");
          h3.className = "social-post-title";
          h3.textContent = post.title;
          content.appendChild(h3);
        }
        if (post.body) {
          const p = document.createElement("p");
          p.className = "social-post-body";
          p.innerHTML = formatRichText(post.body);
          content.appendChild(p);
        }
        card.appendChild(content);
      }

      // Media (Instagram-style photo or native Range-streamed video)
      if (post.mediaUrl) {
        const mediaWrap = document.createElement("div");
        mediaWrap.className = "social-post-media";
        if (post.kind === "video" || (post.mediaMime || "").startsWith("video/")) {
          const vid = document.createElement("video");
          vid.src = post.mediaUrl;
          vid.controls = true;
          vid.playsInline = true;
          vid.preload = "metadata";
          mediaWrap.appendChild(vid);
        } else {
          const img = document.createElement("img");
          img.src = post.mediaUrl;
          img.alt = post.title || "Photo";
          img.loading = "lazy";
          mediaWrap.appendChild(img);
        }
        card.appendChild(mediaWrap);
      }

      // Reactions Bar (❤️ 👍 🔥 😂 😮 👏)
      const reactBar = document.createElement("div");
      reactBar.className = "social-react-bar";
      const reactionMap = new Map((post.reactions || []).map((r) => [r.emoji, r]));
      for (const em of SOCIAL_EMOJIS) {
        const rec = reactionMap.get(em);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "social-react-btn" + (rec?.mine ? " active" : "");
        btn.innerHTML = `<span>${em}</span>${rec?.count ? `<span class="sr-cnt">${rec.count}</span>` : ""}`;
        btn.addEventListener("click", async () => {
          try {
            const res = await api(`/api/social/posts/${encodeURIComponent(post.id)}/react`, {
              method: "POST",
              body: JSON.stringify({ emoji: em }),
            });
            if (res.post) {
              const idx = socialPosts.findIndex((x) => x.id === post.id);
              if (idx >= 0) socialPosts[idx] = res.post;
              renderSocialFeed();
            }
          } catch (err) {
            showToast(err.message);
          }
        });
        reactBar.appendChild(btn);
      }
      const cmtCount = document.createElement("span");
      cmtCount.className = "social-cmt-count muted";
      const cc = (post.comments || []).length;
      cmtCount.textContent = `💬 ${cc} ${cc === 1 ? "comment" : "comments"}`;
      reactBar.appendChild(cmtCount);
      card.appendChild(reactBar);

      // Comments Section
      const cmtSection = document.createElement("div");
      cmtSection.className = "social-comments-section";
      if (post.comments?.length) {
        const cList = document.createElement("div");
        cList.className = "social-comments-list";
        for (const c of post.comments) {
          const row = document.createElement("div");
          row.className = "social-comment-row";
          const cav = document.createElement("div");
          cav.className = "avatar xs";
          renderAvatar(cav, {
            id: c.authorId,
            nickname: c.authorName,
            hasPhoto: c.authorHasPhoto,
            photoUpdatedAt: c.authorPhotoAt,
          });
          const cb = document.createElement("div");
          cb.className = "social-comment-bubble";
          cb.innerHTML = `
            <div class="social-comment-head">
              <strong>${escapeHtml(c.authorName)}</strong>
              <span class="muted">${escapeHtml(formatRelativeTime(c.createdAt))}</span>
            </div>
            <div class="social-comment-text">${formatRichText(c.body)}</div>
          `;
          row.appendChild(cav);
          row.appendChild(cb);
          if (c.isMine || post.isMine) {
            const cDel = document.createElement("button");
            cDel.type = "button";
            cDel.className = "icon-btn xs social-cmt-del";
            cDel.title = "Delete comment";
            cDel.textContent = "✕";
            cDel.addEventListener("click", async () => {
              try {
                const res = await api(`/api/social/posts/${encodeURIComponent(post.id)}/comments/${encodeURIComponent(c.id)}`, {
                  method: "DELETE",
                });
                if (res.post) {
                  const idx = socialPosts.findIndex((x) => x.id === post.id);
                  if (idx >= 0) socialPosts[idx] = res.post;
                  renderSocialFeed();
                }
              } catch (err) {
                showToast(err.message);
              }
            });
            row.appendChild(cDel);
          }
          cList.appendChild(row);
        }
        cmtSection.appendChild(cList);
      }

      const cForm = document.createElement("form");
      cForm.className = "social-comment-form";
      cForm.innerHTML = `
        <input type="text" maxlength="1000" placeholder="Write a comment…" autocomplete="off" />
        <button type="submit" class="btn ghost xs-btn">Send</button>
      `;
      cForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const inp = cForm.querySelector("input");
        const body = (inp.value || "").trim();
        if (!body) return;
        inp.disabled = true;
        try {
          const res = await api(`/api/social/posts/${encodeURIComponent(post.id)}/comments`, {
            method: "POST",
            body: JSON.stringify({ body }),
          });
          if (res.post) {
            const idx = socialPosts.findIndex((x) => x.id === post.id);
            if (idx >= 0) socialPosts[idx] = res.post;
            renderSocialFeed();
          }
        } catch (err) {
          showToast(err.message);
        } finally {
          inp.disabled = false;
        }
      });
      cmtSection.appendChild(cForm);
      card.appendChild(cmtSection);

      feedEl.appendChild(card);
    }
  }

  function setSocialComposerKind(kind) {
    socialComposerKind = kind || "article";
    document.querySelectorAll(".social-comp-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.socialKind === socialComposerKind);
    });
    const drop = $("social-media-drop");
    const fileInp = $("social-media-file");
    const pickLbl = $("social-pick-label");
    if (socialComposerKind === "article") {
      if (drop) drop.hidden = true;
      clearSocialMediaPick();
    } else if (socialComposerKind === "image") {
      if (drop) drop.hidden = false;
      if (fileInp) fileInp.accept = "image/*";
      if (pickLbl) pickLbl.textContent = "Choose Photo";
    } else {
      if (drop) drop.hidden = false;
      if (fileInp) fileInp.accept = "video/*";
      if (pickLbl) pickLbl.textContent = "Choose Video";
    }
  }

  function clearSocialMediaPick() {
    socialSelectedFile = null;
    const fileInp = $("social-media-file");
    if (fileInp) fileInp.value = "";
    const fn = $("social-media-filename");
    if (fn) fn.textContent = "";
    const clr = $("btn-social-clear-media");
    if (clr) clr.hidden = true;
    const prev = $("social-media-preview");
    if (prev) {
      prev.innerHTML = "";
      prev.hidden = true;
    }
    if (socialPreviewObjectUrl) {
      URL.revokeObjectURL(socialPreviewObjectUrl);
      socialPreviewObjectUrl = null;
    }
  }

  async function createQuickPersonalPage() {
    if (!me) return;
    try {
      const res = await api("/api/social/pages", {
        method: "POST",
        body: JSON.stringify({
          kind: "personal",
          name: `${me.nickname}'s Page`,
          bio: me.bio || "",
          coverBg: "linear-gradient(135deg,#0f766e,#10b981)",
        }),
      });
      await refreshSocial();
      if (res.page?.id) await openSocialPage(res.page.id);
      showToast("Personal page ready!");
    } catch (err) {
      showToast(err.message);
    }
  }

  function openNewSocialPageModal() {
    const dlg = $("social-page-dialog");
    if (!dlg) return;
    $("social-page-form").reset();
    showErr($("social-page-error"), "");
    const hasPersonal = mySocialPages().some((p) => p.kind === "personal");
    setSocialModalKind(hasPersonal ? "named" : "personal");
    if (!dlg.open) dlg.showModal();
    $("social-page-name")?.focus();
  }

  function setSocialModalKind(kind) {
    socialModalKind = kind === "named" ? "named" : "personal";
    document.querySelectorAll(".social-type-card").forEach((c) => {
      c.classList.toggle("active", c.dataset.socialPageKind === socialModalKind);
    });
    const nameInp = $("social-page-name");
    if (nameInp && socialModalKind === "personal" && !nameInp.value.trim() && me) {
      nameInp.value = `${me.nickname}'s Page`;
    }
  }

  $("btn-social-home-feed")?.addEventListener("click", () => openSocialPage(""));
  $("btn-social-back")?.addEventListener("click", () => $("app-view")?.classList.remove("in-chat"));
  $("btn-new-social-page")?.addEventListener("click", openNewSocialPageModal);
  $("btn-social-stage-new-page")?.addEventListener("click", openNewSocialPageModal);
  $("btn-social-quick-personal")?.addEventListener("click", createQuickPersonalPage);

  document.querySelectorAll(".social-type-card").forEach((btn) => {
    btn.addEventListener("click", () => setSocialModalKind(btn.dataset.socialPageKind));
  });
  document.querySelectorAll(".cover-swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      socialModalCover = sw.dataset.cover;
      document.querySelectorAll(".cover-swatch").forEach((x) => x.classList.toggle("active", x === sw));
    });
  });

  $("social-page-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("social-page-error");
    showErr(errEl, "");
    const btn = $("btn-social-page-save");
    if (btn) btn.disabled = true;
    try {
      const res = await api("/api/social/pages", {
        method: "POST",
        body: JSON.stringify({
          kind: socialModalKind,
          name: ($("social-page-name").value || "").trim(),
          bio: ($("social-page-bio").value || "").trim(),
          coverBg: socialModalCover,
        }),
      });
      $("social-page-dialog")?.close();
      await refreshSocial();
      if (res.page?.id) await openSocialPage(res.page.id);
      showToast("Social page created!");
    } catch (err) {
      showErr(errEl, err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("btn-social-delete-page")?.addEventListener("click", async () => {
    const pg = activeSocialPage();
    if (!pg || !pg.isMine) return;
    if (!confirm(`Delete page "${pg.name}" and all its posts?`)) return;
    try {
      await api(`/api/social/pages/${encodeURIComponent(pg.id)}`, { method: "DELETE" });
      activeSocialPageId = "";
      await refreshSocial();
      showToast("Page deleted");
    } catch (err) {
      showToast(err.message);
    }
  });

  document.querySelectorAll(".social-comp-tab").forEach((t) => {
    t.addEventListener("click", () => setSocialComposerKind(t.dataset.socialKind));
  });
  $("btn-social-pick-media")?.addEventListener("click", () => $("social-media-file")?.click());
  $("btn-social-clear-media")?.addEventListener("click", clearSocialMediaPick);

  $("social-media-file")?.addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    clearSocialMediaPick();
    socialSelectedFile = f;
    $("social-media-filename").textContent = `${f.name} (${(f.size / (1024 * 1024)).toFixed(2)} MB)`;
    $("btn-social-clear-media").hidden = false;
    const prev = $("social-media-preview");
    socialPreviewObjectUrl = URL.createObjectURL(f);
    prev.innerHTML = "";
    if (f.type.startsWith("video/")) {
      const v = document.createElement("video");
      v.src = socialPreviewObjectUrl;
      v.controls = true;
      v.muted = true;
      prev.appendChild(v);
    } else {
      const img = document.createElement("img");
      img.src = socialPreviewObjectUrl;
      img.alt = "Preview";
      prev.appendChild(img);
    }
    prev.hidden = false;
  });

  $("social-post-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("social-post-error");
    showErr(errEl, "");
    const pg = activeSocialPage();
    const targetPageId = (pg && pg.isMine) ? pg.id : ($("social-post-page-select")?.value || "");
    if (!targetPageId) {
      showErr(errEl, "Select or create a page first.");
      return;
    }
    const title = ($("social-post-title").value || "").trim();
    const body = ($("social-post-body").value || "").trim();
    if ((socialComposerKind === "image" || socialComposerKind === "video") && !socialSelectedFile) {
      showErr(errEl, `Choose a ${socialComposerKind} file to upload.`);
      return;
    }
    if (socialComposerKind === "article" && !title && !body) {
      showErr(errEl, "Write a title or message for your article.");
      return;
    }

    const pubBtn = $("btn-social-publish");
    if (pubBtn) pubBtn.disabled = true;
    try {
      let fetchOpts;
      if (socialSelectedFile) {
        const fd = new FormData();
        fd.append("kind", socialComposerKind);
        fd.append("title", title);
        fd.append("body", body);
        fd.append("file", socialSelectedFile);
        fetchOpts = { method: "POST", body: fd };
      } else {
        fetchOpts = {
          method: "POST",
          body: JSON.stringify({ kind: socialComposerKind, title, body }),
        };
      }
      await api(`/api/social/pages/${encodeURIComponent(targetPageId)}/posts`, fetchOpts);
      $("social-post-title").value = "";
      $("social-post-body").value = "";
      clearSocialMediaPick();
      await refreshSocial();
      showToast("Post published!");
    } catch (err) {
      showErr(errEl, err.message);
    } finally {
      if (pubBtn) pubBtn.disabled = false;
    }
  });

  // =========================================================================
  // CALENDAR MODULE (iCal / .ics / webcal:// Subscriptions · Month & Agenda)
  // =========================================================================
  let calendarsList = [];
  let activeCalendarId = "all"; // "all" or specific calendar id
  let calEvents = [];
  let calViewMode = "month"; // "month" | "agenda"
  const calNow = new Date();
  let calCursorYear = calNow.getFullYear();
  let calCursorMonth = calNow.getMonth(); // 0..11
  let calSelectedDateKey = formatLocalDateKey(calNow);
  let calModalSource = "url";
  let calModalColor = "#10b981";
  let calModalICSData = "";

  function formatLocalDateKey(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function setCalStatus(msg, isError = false) {
    const bar = $("cal-status-bar");
    if (!bar) return;
    if (!msg) {
      bar.hidden = true;
      bar.textContent = "";
      bar.classList.remove("is-error");
      return;
    }
    bar.hidden = false;
    bar.textContent = msg;
    bar.classList.toggle("is-error", !!isError);
  }

  function calendarHostLabel(cal) {
    if (!cal.url) return "Local .ics file";
    try {
      return new URL(cal.url).hostname;
    } catch {
      return "iCal URL";
    }
  }

  async function refreshCalendars() {
    if (!me) return;
    try {
      const data = await api("/api/calendars");
      calendarsList = Array.isArray(data.calendars) ? data.calendars : [];
      if (activeCalendarId !== "all" && !calendarsList.some((c) => c.id === activeCalendarId)) {
        activeCalendarId = "all";
      }
      renderCalendarSidebar();
      if (calendarsList.length > 0) {
        await fetchCalendarEvents();
      } else {
        calEvents = [];
        renderCalendarStage();
      }
    } catch (err) {
      setCalStatus(err.message, true);
    }
  }

  function calendarFetchWindow() {
    // Cover the 6-week month grid cleanly (from 1 week before month start to 2 weeks after month end)
    const start = new Date(calCursorYear, calCursorMonth, 1);
    start.setDate(start.getDate() - 7);
    const end = new Date(calCursorYear, calCursorMonth + 1, 0);
    end.setDate(end.getDate() + 14);
    return { from: formatLocalDateKey(start), to: formatLocalDateKey(end) };
  }

  async function fetchCalendarEvents() {
    if (!calendarsList.length) {
      calEvents = [];
      renderCalendarStage();
      return;
    }
    const { from, to } = calendarFetchWindow();
    const qs = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    const url = activeCalendarId === "all"
      ? `/api/calendars/events?${qs}`
      : `/api/calendars/${encodeURIComponent(activeCalendarId)}/events?${qs}`;

    setCalStatus("Syncing iCal events…");
    try {
      const data = await api(url);
      calEvents = Array.isArray(data.events) ? data.events : [];
      if (Array.isArray(data.warnings) && data.warnings.length) {
        setCalStatus(`Synced with warnings: ${data.warnings.join(" · ")}`, true);
      } else {
        setCalStatus("");
      }
    } catch (err) {
      calEvents = [];
      setCalStatus(err.message || "Failed to load calendar feed", true);
    }
    renderCalendarStage();
  }

  function renderCalendarSidebar() {
    const allBtn = $("btn-cal-all");
    const listEl = $("cal-channels-list");
    const emptyEl = $("cal-channels-empty");
    if (!listEl) return;

    listEl.innerHTML = "";
    const hasAny = calendarsList.length > 0;
    if (emptyEl) emptyEl.hidden = hasAny;
    if (allBtn) {
      allBtn.hidden = !hasAny;
      allBtn.classList.toggle("active", activeCalendarId === "all");
      const sub = $("cal-all-sub");
      if (sub) sub.textContent = `${calendarsList.length} ${calendarsList.length === 1 ? "calendar" : "calendars"}`;
    }

    for (const cal of calendarsList) {
      const row = document.createElement("div");
      row.className = "cal-channel-row" + (activeCalendarId === cal.id ? " active" : "");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.innerHTML = `
        <span class="cal-ch-dot" style="background:${escapeHtml(cal.color || "#10b981")}"></span>
        <div class="cal-ch-body">
          <strong>${escapeHtml(cal.name)}</strong>
          <span class="muted">${escapeHtml(calendarHostLabel(cal))}</span>
        </div>
        <button type="button" class="icon-btn xs email-ch-del" title="Remove calendar" aria-label="Remove calendar">✕</button>
      `;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".email-ch-del")) return;
        selectCalendarChannel(cal.id);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectCalendarChannel(cal.id);
        }
      });
      row.querySelector(".email-ch-del").addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Remove calendar "${cal.name}"?`)) return;
        try {
          await api(`/api/calendars/${encodeURIComponent(cal.id)}`, { method: "DELETE" });
          if (activeCalendarId === cal.id) activeCalendarId = "all";
          await refreshCalendars();
          showToast("Calendar removed");
        } catch (err) {
          showToast(err.message);
        }
      });
      listEl.appendChild(row);
    }
  }

  async function selectCalendarChannel(id) {
    activeCalendarId = id || "all";
    $("app-view")?.classList.add("in-chat");
    renderCalendarSidebar();
    await fetchCalendarEvents();
  }

  function formatCalEventTime(ev) {
    if (ev.allDay) return "All day";
    const s = new Date(ev.start);
    const e = new Date(ev.end);
    if (isNaN(s)) return "";
    const st = s.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (!isNaN(e) && e > s) {
      const et = e.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return `${st} – ${et}`;
    }
    return st;
  }

  function formatCalEventShortTime(ev) {
    if (ev.allDay) return "";
    const s = new Date(ev.start);
    if (isNaN(s)) return "";
    return s.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function renderCalendarStage() {
    const emptyStage = $("cal-empty-stage");
    const shell = $("cal-stage-shell");
    if (!emptyStage || !shell) return;

    if (!calendarsList.length) {
      emptyStage.hidden = false;
      shell.hidden = true;
      return;
    }
    emptyStage.hidden = true;
    shell.hidden = false;

    const selCal = activeCalendarId === "all"
      ? null
      : calendarsList.find((c) => c.id === activeCalendarId) || null;
    const swatch = $("cal-active-swatch");
    if (selCal) {
      $("cal-active-name").textContent = selCal.name;
      $("cal-active-sub").textContent = calendarHostLabel(selCal);
      if (swatch) swatch.style.background = selCal.color || "#10b981";
    } else {
      $("cal-active-name").textContent = I18N.t("calAllCalendars");
      $("cal-active-sub").textContent = `${calendarsList.length} iCal ${calendarsList.length === 1 ? "feed" : "feeds"}`;
      if (swatch) swatch.style.background = "linear-gradient(135deg,#10b981,#3b82f6)";
    }

    const locale = I18N.getLang() === "de" ? "de-DE" : "en-US";
    const monthTitle = new Date(calCursorYear, calCursorMonth, 1).toLocaleDateString(locale, { month: "long", year: "numeric" });
    $("cal-month-label").textContent = monthTitle;

    document.querySelectorAll(".cal-view-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.calView === calViewMode);
    });
    const monthView = $("cal-month-view");
    const agendaView = $("cal-agenda-view");
    if (monthView) monthView.hidden = calViewMode !== "month";
    if (agendaView) agendaView.hidden = calViewMode !== "agenda";

    // Index events by YYYY-MM-DD (preferring local date for timed events!)
    const byDay = new Map();
    for (const ev of calEvents) {
      let key = ev.dateKey;
      if (!ev.allDay && ev.start) {
        const dt = new Date(ev.start);
        if (!isNaN(dt)) key = formatLocalDateKey(dt);
      }
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(ev);
    }

    if (calViewMode === "month") {
      renderCalendarMonthGrid(byDay, locale);
    } else {
      renderCalendarAgenda(byDay, locale);
    }
    renderCalendarDetailPanel(byDay, locale);
  }

  function renderCalendarMonthGrid(byDay, locale) {
    const wdEl = $("cal-weekdays");
    const gridEl = $("cal-month-grid");
    if (!wdEl || !gridEl) return;

    // Mon..Sun header
    wdEl.innerHTML = "";
    const baseMon = new Date(2024, 0, 1); // Monday
    for (let i = 0; i < 7; i++) {
      const d = new Date(baseMon);
      d.setDate(baseMon.getDate() + i);
      const cell = document.createElement("div");
      cell.className = "cal-weekday-cell";
      cell.textContent = d.toLocaleDateString(locale, { weekday: "short" });
      wdEl.appendChild(cell);
    }

    gridEl.innerHTML = "";
    const first = new Date(calCursorYear, calCursorMonth, 1);
    const startOffset = (first.getDay() + 6) % 7; // Monday = 0
    const startDate = new Date(calCursorYear, calCursorMonth, 1 - startOffset);
    const todayKey = formatLocalDateKey(new Date());

    for (let i = 0; i < 42; i++) {
      const d = new Date(startDate);
      d.setDate(startDate.getDate() + i);
      const key = formatLocalDateKey(d);
      const inMonth = d.getMonth() === calCursorMonth;
      const evs = byDay.get(key) || [];

      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "cal-day-cell" +
        (inMonth ? "" : " is-out") +
        (key === todayKey ? " is-today" : "") +
        (key === calSelectedDateKey ? " is-selected" : "");

      const num = document.createElement("span");
      num.className = "cal-day-num";
      num.textContent = String(d.getDate());
      cell.appendChild(num);

      const evWrap = document.createElement("div");
      evWrap.className = "cal-day-events";
      const maxVisible = 3;
      for (const ev of evs.slice(0, maxVisible)) {
        const pill = document.createElement("div");
        pill.className = "cal-ev-pill";
        pill.style.borderLeftColor = ev.calendarColor || "#10b981";
        pill.style.background = `${ev.calendarColor || "#10b981"}22`;
        const t = formatCalEventShortTime(ev);
        pill.textContent = t ? `${t} ${ev.title}` : ev.title;
        pill.title = `${ev.title}${ev.location ? ` · ${ev.location}` : ""}`;
        evWrap.appendChild(pill);
      }
      if (evs.length > maxVisible) {
        const more = document.createElement("div");
        more.className = "cal-ev-more muted";
        more.textContent = `+${evs.length - maxVisible} more`;
        evWrap.appendChild(more);
      }
      cell.appendChild(evWrap);

      cell.addEventListener("click", () => {
        calSelectedDateKey = key;
        renderCalendarStage();
      });
      gridEl.appendChild(cell);
    }
  }

  function renderCalendarAgenda(byDay, locale) {
    const agendaEl = $("cal-agenda-view");
    if (!agendaEl) return;
    agendaEl.innerHTML = "";

    const monthPrefix = `${calCursorYear}-${String(calCursorMonth + 1).padStart(2, "0")}`;
    const keys = Array.from(byDay.keys()).filter((k) => k.startsWith(monthPrefix)).sort();
    if (!keys.length) {
      agendaEl.innerHTML = `<div class="calls-empty">No events scheduled in this month.</div>`;
      return;
    }

    for (const key of keys) {
      const [y, m, d] = key.split("-").map(Number);
      const dt = new Date(y, m - 1, d);
      const group = document.createElement("section");
      group.className = "cal-agenda-day";
      const h = document.createElement("h4");
      h.textContent = dt.toLocaleDateString(locale, { weekday: "long", month: "short", day: "numeric" });
      group.appendChild(h);

      for (const ev of byDay.get(key)) {
        const card = document.createElement("div");
        card.className = "cal-agenda-card";
        card.style.borderLeftColor = ev.calendarColor || "#10b981";
        card.innerHTML = `
          <div class="cal-agenda-top">
            <strong>${escapeHtml(ev.title)}</strong>
            <span class="cal-agenda-time">${escapeHtml(formatCalEventTime(ev))}</span>
          </div>
          <div class="cal-agenda-meta muted">
            <span class="cal-meta-tag" style="color:${escapeHtml(ev.calendarColor || "#10b981")}">● ${escapeHtml(ev.calendarName)}</span>
            ${ev.location ? `<span>📍 ${escapeHtml(ev.location)}</span>` : ""}
            ${ev.recurring ? `<span>🔁 Recurring</span>` : ""}
          </div>
          ${ev.description ? `<p class="cal-agenda-desc">${escapeHtml(ev.description)}</p>` : ""}
          ${ev.url ? `<a class="cal-agenda-link" href="${escapeHtml(ev.url)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>` : ""}
        `;
        card.addEventListener("click", () => {
          calSelectedDateKey = key;
          renderCalendarDetailPanel(byDay, locale);
        });
        group.appendChild(card);
      }
      agendaEl.appendChild(group);
    }
  }

  function renderCalendarDetailPanel(byDay, locale) {
    const dayEl = $("cal-detail-day");
    const cntEl = $("cal-detail-count");
    const listEl = $("cal-detail-list");
    if (!dayEl || !listEl) return;

    const [y, m, d] = calSelectedDateKey.split("-").map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1);
    dayEl.textContent = dt.toLocaleDateString(locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" });

    const evs = byDay.get(calSelectedDateKey) || [];
    if (cntEl) cntEl.textContent = `${evs.length} ${evs.length === 1 ? "event" : "events"}`;
    listEl.innerHTML = "";

    if (!evs.length) {
      const empty = document.createElement("div");
      empty.className = "calls-empty";
      empty.textContent = "No events on this day.";
      listEl.appendChild(empty);
      return;
    }

    for (const ev of evs) {
      const card = document.createElement("article");
      card.className = "cal-detail-card";
      card.style.borderLeftColor = ev.calendarColor || "#10b981";
      card.innerHTML = `
        <div class="cal-detail-time">${escapeHtml(formatCalEventTime(ev))}${ev.recurring ? " · 🔁" : ""}</div>
        <h4 class="cal-detail-title">${escapeHtml(ev.title)}</h4>
        <div class="cal-detail-cal muted" style="color:${escapeHtml(ev.calendarColor || "#10b981")}">● ${escapeHtml(ev.calendarName)}</div>
        ${ev.location ? `<div class="cal-detail-loc">📍 ${escapeHtml(ev.location)}</div>` : ""}
        ${ev.description ? `<p class="cal-detail-desc">${escapeHtml(ev.description)}</p>` : ""}
        ${ev.url ? `<a class="cal-agenda-link" href="${escapeHtml(ev.url)}" target="_blank" rel="noopener noreferrer">Open event link ↗</a>` : ""}
      `;
      listEl.appendChild(card);
    }
  }

  function setCalModalSource(src) {
    calModalSource = src === "file" ? "file" : "url";
    document.querySelectorAll(".cal-src-card").forEach((c) => {
      c.classList.toggle("active", c.dataset.calSrc === calModalSource);
    });
    const urlWrap = $("cal-url-wrap");
    const fileWrap = $("cal-file-wrap");
    if (urlWrap) urlWrap.hidden = calModalSource !== "url";
    if (fileWrap) fileWrap.hidden = calModalSource !== "file";
  }

  function openAddCalendarModal() {
    const dlg = $("calendar-add-dialog");
    if (!dlg) return;
    $("calendar-add-form").reset();
    calModalICSData = "";
    $("cal-file-info").textContent = "Select an exported iCalendar (.ics) file from your device.";
    showErr($("cal-add-error"), "");
    setCalModalSource("url");
    if (!dlg.open) dlg.showModal();
    $("cal-in-name")?.focus();
  }

  $("btn-add-calendar")?.addEventListener("click", openAddCalendarModal);
  $("btn-cal-empty-add")?.addEventListener("click", openAddCalendarModal);
  $("btn-cal-all")?.addEventListener("click", () => selectCalendarChannel("all"));
  $("btn-cal-back")?.addEventListener("click", () => $("app-view")?.classList.remove("in-chat"));
  $("btn-cal-refresh")?.addEventListener("click", () => fetchCalendarEvents());

  $("btn-cal-prev")?.addEventListener("click", () => {
    calCursorMonth--;
    if (calCursorMonth < 0) { calCursorMonth = 11; calCursorYear--; }
    fetchCalendarEvents();
  });
  $("btn-cal-next")?.addEventListener("click", () => {
    calCursorMonth++;
    if (calCursorMonth > 11) { calCursorMonth = 0; calCursorYear++; }
    fetchCalendarEvents();
  });
  $("btn-cal-today")?.addEventListener("click", () => {
    const now = new Date();
    calCursorYear = now.getFullYear();
    calCursorMonth = now.getMonth();
    calSelectedDateKey = formatLocalDateKey(now);
    fetchCalendarEvents();
  });

  document.querySelectorAll(".cal-view-btn").forEach((b) => {
    b.addEventListener("click", () => {
      calViewMode = b.dataset.calView === "agenda" ? "agenda" : "month";
      renderCalendarStage();
    });
  });

  document.querySelectorAll(".cal-src-card").forEach((b) => {
    b.addEventListener("click", () => setCalModalSource(b.dataset.calSrc));
  });
  document.querySelectorAll(".cal-color-btn").forEach((b) => {
    b.addEventListener("click", () => {
      calModalColor = b.dataset.calColor || "#10b981";
      document.querySelectorAll(".cal-color-btn").forEach((x) => x.classList.toggle("active", x === b));
    });
  });

  $("cal-in-file")?.addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      calModalICSData = await f.text();
      $("cal-file-info").textContent = `Loaded ${f.name} (${(f.size / 1024).toFixed(1)} KB)`;
      const nameInp = $("cal-in-name");
      if (nameInp && !nameInp.value.trim()) {
        nameInp.value = f.name.replace(/\.ics$/i, "");
      }
    } catch {
      calModalICSData = "";
      showErr($("cal-add-error"), "Could not read selected .ics file.");
    }
  });

  $("calendar-add-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("cal-add-error");
    showErr(errEl, "");
    const name = ($("cal-in-name").value || "").trim();
    const urlVal = calModalSource === "url" ? ($("cal-in-url").value || "").trim() : "";
    const icsData = calModalSource === "file" ? calModalICSData : "";
    if (!name) {
      showErr(errEl, "Calendar name is required.");
      return;
    }
    if (calModalSource === "url" && !urlVal) {
      showErr(errEl, "Enter an iCal URL (https:// or webcal://).");
      return;
    }
    if (calModalSource === "file" && !icsData) {
      showErr(errEl, "Select a local .ics file first.");
      return;
    }
    const saveBtn = $("btn-cal-save");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api("/api/calendars", {
        method: "POST",
        body: JSON.stringify({ name, url: urlVal, icsData, color: calModalColor }),
      });
      $("calendar-add-dialog")?.close();
      await refreshCalendars();
      if (res.calendar?.id) {
        await selectCalendarChannel(res.calendar.id);
      }
      showToast(`Calendar "${name}" added`);
    } catch (err) {
      showErr(errEl, err.message);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  // =========================================================================
  // ENCRYPTED CHAT BACKUP & BIOMETRIC (TOUCH ID / FACE ID / FINGERPRINT) LOCK
  // =========================================================================
  let bioSupport = { available: false, label: "Platform Biometrics", reason: "" };
  let bioCredentials = [];
  let appLockedByBiometric = false;

  async function refreshBiometricState() {
    if (!window.MAPP_BACKUP) return;
    bioSupport = await window.MAPP_BACKUP.detectBiometricSupport();
    if (me) {
      try {
        const res = await api("/api/biometric/credentials");
        bioCredentials = Array.isArray(res.credentials) ? res.credentials : [];
      } catch {
        bioCredentials = [];
      }
    }
    renderBiometricUI();
  }

  function renderBiometricUI() {
    const badge = $("backup-bio-badge");
    const desc = $("backup-bio-desc");
    const listEl = $("backup-bio-list");
    const regBtn = $("btn-bio-register");
    const lockBtn = $("btn-bio-lock-now");
    const unlockRow = $("backup-bio-unlock-row");
    const unlockCb = $("backup-bio-unlock-cb");
    const signoffPill = $("backup-signoff-pill");

    const hasCreds = bioCredentials.length > 0;
    if (badge) {
      if (hasCreds) {
        badge.textContent = `✓ ${bioCredentials.length} Registered`;
        badge.className = "backup-bio-badge is-ok";
      } else if (bioSupport.available) {
        badge.textContent = `${bioSupport.label} Ready`;
        badge.className = "backup-bio-badge is-ready";
      } else {
        badge.textContent = "Not Available";
        badge.className = "backup-bio-badge is-warn";
      }
    }
    if (desc && !bioSupport.available && bioSupport.reason) {
      desc.textContent = `${bioSupport.reason} Account password encryption for backups still works normally.`;
    }
    if (regBtn) {
      regBtn.disabled = !bioSupport.available;
      regBtn.textContent = `👆 Register ${bioSupport.label}`;
    }
    if (lockBtn) lockBtn.hidden = !hasCreds;
    if (unlockRow) unlockRow.hidden = !hasCreds;
    if (unlockCb && me && window.MAPP_BACKUP) {
      unlockCb.checked = window.MAPP_BACKUP.loadBioPrefs(me.id).unlockOnStartup;
    }
    if (signoffPill) {
      if (hasCreds && bioSupport.available) {
        signoffPill.textContent = `Password + ${bioSupport.label} Required`;
        signoffPill.className = "backup-signoff-pill is-strong";
      } else if (bioSupport.available) {
        signoffPill.textContent = "Password (Register Fingerprint for 2-Factor Sign-Off)";
        signoffPill.className = "backup-signoff-pill";
      } else {
        signoffPill.textContent = "Account Password (AES-256-GCM)";
        signoffPill.className = "backup-signoff-pill";
      }
    }

    if (listEl) {
      listEl.innerHTML = "";
      for (const c of bioCredentials) {
        const row = document.createElement("div");
        row.className = "backup-bio-row";
        const used = c.lastUsedAt ? ` · Last used ${formatRelativeTime(c.lastUsedAt)}` : "";
        row.innerHTML = `
          <span class="bio-row-ico">👆</span>
          <div class="bio-row-meta">
            <strong>${escapeHtml(c.label)}</strong>
            <span class="muted">Registered ${escapeHtml(formatRelativeTime(c.createdAt))}${escapeHtml(used)}</span>
          </div>
          <button type="button" class="icon-btn xs email-ch-del" title="Revoke credential" aria-label="Revoke credential">✕</button>
        `;
        row.querySelector(".email-ch-del").addEventListener("click", async () => {
          if (!confirm(`Remove "${c.label}" from this account?`)) return;
          try {
            await api(`/api/biometric/credentials/${encodeURIComponent(c.id)}`, { method: "DELETE" });
            await refreshBiometricState();
            showToast("Biometric device removed");
          } catch (err) {
            showToast(err.message);
          }
        });
        listEl.appendChild(row);
      }
    }
  }

  let controllerBackups = [];
  let selectedControllerBackupId = "";
  let backupRestoreSource = "controller";

  function formatBytesShort(n) {
    if (!n || n < 1024) return `${n || 0} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function setBackupRestoreSource(src) {
    backupRestoreSource = src === "local" ? "local" : "controller";
    document.querySelectorAll(".backup-restore-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.restoreSrc === backupRestoreSource);
    });
    const ctrlWrap = $("backup-restore-ctrl-wrap");
    const fileWrap = $("backup-restore-file-wrap");
    if (ctrlWrap) ctrlWrap.hidden = backupRestoreSource !== "controller";
    if (fileWrap) fileWrap.hidden = backupRestoreSource !== "local";
    showErr($("backup-restore-error"), "");
  }

  async function refreshControllerBackups() {
    try {
      const res = await api("/api/backups");
      controllerBackups = Array.isArray(res.backups) ? res.backups : [];
    } catch {
      controllerBackups = [];
    }
    if (controllerBackups.length && !controllerBackups.some((b) => b.id === selectedControllerBackupId)) {
      selectedControllerBackupId = controllerBackups[0].id;
    } else if (!controllerBackups.length) {
      selectedControllerBackupId = "";
    }
    renderControllerBackups();
  }

  function renderControllerBackups() {
    const list = $("backup-ctrl-list");
    const empty = $("backup-ctrl-empty");
    if (!list) return;
    list.innerHTML = "";
    if (empty) empty.hidden = controllerBackups.length > 0;
    for (const b of controllerBackups) {
      const row = document.createElement("div");
      row.className = "backup-ctrl-row" + (b.id === selectedControllerBackupId ? " selected" : "");
      row.addEventListener("click", () => {
        selectedControllerBackupId = b.id;
        renderControllerBackups();
      });

      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "ctrl-backup-pick";
      radio.className = "backup-ctrl-radio";
      radio.checked = b.id === selectedControllerBackupId;
      radio.addEventListener("change", () => {
        selectedControllerBackupId = b.id;
        renderControllerBackups();
      });

      const meta = document.createElement("div");
      meta.className = "backup-ctrl-meta";
      const when = new Date(b.createdAt).toLocaleString([], {
        month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit",
      });
      const bioBadge = b.biometricSigned ? ` · 👆 ${b.biometricDevice || "Biometric"}` : "";
      meta.innerHTML = `<strong>☁️ ${escapeHtml(b.label || b.fileName || "Encrypted Backup")}</strong>
        <span>${escapeHtml(when)} · ${b.convCount || 0} chats, ${b.msgCount || 0} msgs · ${formatBytesShort(b.sizeBytes)}${escapeHtml(bioBadge)}</span>`;

      const acts = document.createElement("div");
      acts.className = "backup-ctrl-actions";

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "icon-btn xs";
      dlBtn.title = "Download encrypted backup file locally";
      dlBtn.textContent = "💾";
      dlBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        try {
          const resp = await fetch(`/api/backups/${encodeURIComponent(b.id)}`, { credentials: "same-origin" });
          if (!resp.ok) throw new Error("Download failed");
          const blob = await resp.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = b.fileName || `onlyus-backup-${b.id}.onlyus-backup`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 3000);
          showToast("Downloaded backup copy");
        } catch (err) {
          showErr($("backup-restore-error"), err.message || "Download failed");
        }
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn xs";
      delBtn.title = "Delete backup from Controller";
      delBtn.textContent = "✕";
      delBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        if (!confirm(`Delete Controller backup "${b.label || b.fileName}"?`)) return;
        try {
          await api(`/api/backups/${encodeURIComponent(b.id)}`, { method: "DELETE" });
          showToast("Controller backup deleted");
          await refreshControllerBackups();
        } catch (err) {
          showErr($("backup-restore-error"), err.message || "Failed to delete backup");
        }
      });

      acts.append(dlBtn, delBtn);
      row.append(radio, meta, acts);
      list.appendChild(row);
    }
  }

  async function openBackupModal() {
    const dlg = $("backup-dialog");
    if (!dlg) return;
    showErr($("backup-bio-error"), "");
    showErr($("backup-export-error"), "");
    showErr($("backup-restore-error"), "");
    $("backup-restore-summary").hidden = true;
    $("backup-export-status").textContent = "";
    $("backup-restore-status").textContent = "";
    $("backup-export-pw").value = "";
    $("backup-restore-pw").value = "";
    const labelInput = $("backup-export-label");
    if (labelInput && !labelInput.value) {
      labelInput.placeholder = `${window.MAPP_BACKUP?.detectDeviceLabel?.() || "Device"} Snapshot`;
    }
    setBackupRestoreSource(backupRestoreSource);
    if (!dlg.open) dlg.showModal();
    await Promise.all([refreshBiometricState(), refreshControllerBackups()]);
  }

  function showBiometricLockScreen(autoTrigger = false) {
    const overlay = $("biometric-lock-screen");
    if (!overlay || !me) return;
    appLockedByBiometric = true;
    showErr($("bio-lock-error"), "");
    $("bio-lock-pw-input").value = "";
    renderAvatar($("bio-lock-avatar"), me);
    $("bio-unlock-btn-label").textContent = `Unlock with ${bioSupport.label || "Fingerprint / Face ID"}`;
    overlay.hidden = false;
    if (autoTrigger && bioSupport.available && bioCredentials.length > 0) {
      setTimeout(() => { triggerBiometricAppUnlock(); }, 180);
    }
  }

  function hideBiometricLockScreen() {
    const overlay = $("biometric-lock-screen");
    if (overlay) overlay.hidden = true;
    appLockedByBiometric = false;
    showErr($("bio-lock-error"), "");
  }

  async function triggerBiometricAppUnlock() {
    const btn = $("btn-bio-unlock-trigger");
    showErr($("bio-lock-error"), "");
    if (btn) btn.disabled = true;
    try {
      await window.MAPP_BACKUP.verifyBiometric("unlock");
      hideBiometricLockScreen();
      showToast("Unlocked with biometrics");
    } catch (err) {
      showErr($("bio-lock-error"), err.message || "Biometric verification failed — try again or use your account password.");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function maybePromptBiometricLockOnBoot() {
    if (!me || !window.MAPP_BACKUP) return;
    // Skip lock immediately after an interactive password login in this same page load
    if (lastEnteredPassword) {
      lastEnteredPassword = "";
      refreshBiometricState();
      return;
    }
    const prefs = window.MAPP_BACKUP.loadBioPrefs(me.id);
    await refreshBiometricState();
    if (prefs.unlockOnStartup && bioCredentials.length > 0 && bioSupport.available) {
      showBiometricLockScreen(true);
    }
  }

  async function collectChatBackupPayload(onProgress) {
    const convExports = [];
    let totalMsgs = 0;
    let totalP2P = 0;

    for (let i = 0; i < conversations.length; i++) {
      const c = conversations[i];
      if (onProgress) onProgress(`Decrypting chat ${i + 1} / ${conversations.length}: ${convTitle(c)}…`);

      let serverMsgs = [];
      try {
        const res = await api(`/api/conversations/${encodeURIComponent(c.id)}/messages?limit=500`);
        serverMsgs = Array.isArray(res.messages) ? res.messages : [];
      } catch {}

      const p2pMsgs = await DB.listP2PMessages(c.id).catch(() => []);
      totalP2P += p2pMsgs.length;

      const byId = new Map();
      for (const m of serverMsgs) byId.set(m.id, { raw: m, source: "server" });
      for (const m of p2pMsgs) {
        if (!byId.has(m.id)) byId.set(m.id, { raw: m, source: "p2p" });
      }

      const sorted = Array.from(byId.values()).sort((a, b) =>
        new Date(a.raw.createdAt) - new Date(b.raw.createdAt)
      );
      const decryptedMsgs = [];
      for (const entry of sorted) {
        const m = entry.raw;
        let plain = null;
        try {
          plain = await decryptEnvelope(m, c);
        } catch {}
        decryptedMsgs.push({
          id: m.id,
          senderId: m.senderId,
          createdAt: m.createdAt,
          kind: m.kind,
          source: entry.source,
          plaintext: plain,
          rawEnvelope: entry.source === "p2p" ? m : undefined,
        });
      }
      totalMsgs += decryptedMsgs.length;
      convExports.push({
        id: c.id,
        kind: c.kind,
        name: convTitle(c),
        p2pOnly: !!c.p2pOnly,
        peer: c.peer ? { id: c.peer.id, nickname: c.peer.nickname, handle: c.peer.handle } : null,
        members: (c.members || []).map((x) => ({ id: x.id, nickname: x.nickname, handle: x.handle })),
        messages: decryptedMsgs,
      });
    }

    const allP2PRaw = await DB.listAllP2PMessages().catch(() => []);
    let savedEmails = [];
    let savedCalendars = [];
    try { savedEmails = (await api("/api/email/accounts")).accounts || []; } catch {}
    try { savedCalendars = (await api("/api/calendars")).calendars || []; } catch {}

    return {
      stats: {
        conversations: convExports.length,
        messages: totalMsgs,
        p2pMessages: allP2PRaw.length || totalP2P,
        emailChannels: savedEmails.length,
        calendars: savedCalendars.length,
      },
      payload: {
        exportedAt: new Date().toISOString(),
        user: { id: me.id, email: me.email, handle: me.handle, nickname: me.nickname },
        identityKeys: { pubJwk: myPubJwk, privJwk: myPrivJwk },
        conversations: convExports,
        p2pRawMessages: allP2PRaw,
        emailChannels: savedEmails,
        calendars: savedCalendars,
      },
    };
  }

  $("btn-backup-menu")?.addEventListener("click", openBackupModal);

  $("btn-bio-register")?.addEventListener("click", async () => {
    const btn = $("btn-bio-register");
    showErr($("backup-bio-error"), "");
    if (btn) btn.disabled = true;
    try {
      const cred = await window.MAPP_BACKUP.registerBiometric();
      await refreshBiometricState();
      showToast(`Registered ${cred.label}!`);
    } catch (err) {
      showErr($("backup-bio-error"), err.message || "Biometric enrollment cancelled or failed.");
    } finally {
      if (btn) btn.disabled = !bioSupport.available;
    }
  });

  $("backup-bio-unlock-cb")?.addEventListener("change", (e) => {
    if (!me || !window.MAPP_BACKUP) return;
    window.MAPP_BACKUP.saveBioPrefs(me.id, { unlockOnStartup: !!e.target.checked });
    showToast(e.target.checked ? "Biometric startup unlock enabled" : "Biometric startup unlock disabled");
  });

  $("btn-bio-lock-now")?.addEventListener("click", () => {
    $("backup-dialog")?.close();
    showBiometricLockScreen(false);
  });

  $("btn-bio-unlock-trigger")?.addEventListener("click", triggerBiometricAppUnlock);

  $("bio-lock-pw-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("bio-lock-error"), "");
    const pw = $("bio-lock-pw-input").value || "";
    if (!pw) return;
    try {
      await api("/api/auth/verify-password", { method: "POST", body: JSON.stringify({ password: pw }) });
      hideBiometricLockScreen();
      showToast("Unlocked");
    } catch (err) {
      showErr($("bio-lock-error"), err.message || "Incorrect account password");
    }
  });

  document.querySelectorAll(".backup-restore-tab").forEach((btn) => {
    btn.addEventListener("click", () => setBackupRestoreSource(btn.dataset.restoreSrc));
  });

  $("backup-export-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("backup-export-error");
    const stEl = $("backup-export-status");
    const btnLocal = $("btn-backup-export-local");
    const btnCtrl = $("btn-backup-export-controller");
    const dest = e.submitter?.dataset?.backupDest === "local" ? "local" : "controller";

    showErr(errEl, "");
    const pw = $("backup-export-pw").value || "";
    const customLabel = ($("backup-export-label")?.value || "").trim();
    if (!pw) {
      showErr(errEl, "Account password is required.");
      return;
    }

    if (btnLocal) btnLocal.disabled = true;
    if (btnCtrl) btnCtrl.disabled = true;
    try {
      // 1. Verify the real account password first!
      stEl.textContent = "Verifying account password…";
      await api("/api/auth/verify-password", {
        method: "POST",
        body: JSON.stringify({ password: pw }),
      });

      // 2. Require Biometric Sign-Off (Touch ID / Face ID / Android Fingerprint) when registered!
      let biometricProof = null;
      if (bioCredentials.length > 0 && bioSupport.available) {
        stEl.textContent = `Waiting for ${bioSupport.label} sign-off…`;
        biometricProof = await window.MAPP_BACKUP.verifyBiometric("backup");
      }

      // 3. Collect and decrypt all client chat contents
      const { stats, payload } = await collectChatBackupPayload((msg) => {
        stEl.textContent = msg;
      });

      // 4. Encrypt archive client-side with AES-256-GCM (PBKDF2 310k iterations)
      stEl.textContent = "Encrypting backup archive (AES-256-GCM)…";
      const label = customLabel || `${window.MAPP_BACKUP.detectDeviceLabel()} · ${new Date().toISOString().slice(0, 10)}`;
      const archive = await window.MAPP_BACKUP.encryptBackupArchive(
        payload,
        pw,
        {
          label,
          account: { id: me.id, email: me.email, handle: me.handle, nickname: me.nickname },
          stats,
        },
        biometricProof
      );
      const stamp = new Date().toISOString().slice(0, 10);
      const fileName = `onlyus-backup-${me.handle || "chats"}-${stamp}.onlyus-backup`;
      const archiveJSON = JSON.stringify(archive, null, 2);
      const bioTag = biometricProof?.verified ? ` · Signed off with ${biometricProof.deviceLabel}` : "";

      if (dest === "controller") {
        stEl.textContent = "Pushing encrypted archive to Controller…";
        const upRes = await fetch("/api/backups", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "X-Backup-Label": label,
            "X-Backup-Filename": fileName,
          },
          body: archiveJSON,
        });
        const upData = await upRes.json().catch(() => ({}));
        if (!upRes.ok) throw new Error(upData.error || `Controller upload failed (${upRes.status})`);

        $("backup-export-pw").value = "";
        if ($("backup-export-label")) $("backup-export-label").value = "";
        stEl.textContent = `✓ Pushed to Controller: ${stats.conversations} chats (${stats.messages} msgs)${bioTag}`;
        showToast("Encrypted backup pushed to Controller!");
        setBackupRestoreSource("controller");
        await refreshControllerBackups();
        if (upData.backup?.id) {
          selectedControllerBackupId = upData.backup.id;
          renderControllerBackups();
        }
      } else {
        // Trigger local file download
        const blob = new Blob([archiveJSON], { type: "application/json" });
        const dlUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = dlUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(dlUrl), 3000);

        $("backup-export-pw").value = "";
        stEl.textContent = `✓ Downloaded locally: ${stats.conversations} chats (${stats.messages} msgs)${bioTag}`;
        showToast("Encrypted backup downloaded!");
      }
    } catch (err) {
      stEl.textContent = "";
      showErr(errEl, err.message || "Backup failed.");
    } finally {
      if (btnLocal) btnLocal.disabled = false;
      if (btnCtrl) btnCtrl.disabled = false;
    }
  });

  $("backup-restore-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("backup-restore-error");
    const stEl = $("backup-restore-status");
    const sumEl = $("backup-restore-summary");
    const btn = $("btn-backup-restore");
    showErr(errEl, "");
    if (sumEl) sumEl.hidden = true;

    const pw = $("backup-restore-pw").value || "";
    if (!pw) {
      showErr(errEl, "Enter the account password used to encrypt this backup.");
      return;
    }

    let rawText = "";
    let sourceDesc = "";
    if (backupRestoreSource === "controller") {
      if (!selectedControllerBackupId) {
        showErr(errEl, "Select a Controller backup to restore (or switch to Local File).");
        return;
      }
    } else {
      const file = $("backup-restore-file").files?.[0];
      if (!file) {
        showErr(errEl, "Choose a local .onlyus-backup file first.");
        return;
      }
    }

    if (btn) btn.disabled = true;
    try {
      if (bioCredentials.length > 0 && bioSupport.available) {
        stEl.textContent = `Waiting for ${bioSupport.label} approval…`;
        await window.MAPP_BACKUP.verifyBiometric("backup");
      }

      if (backupRestoreSource === "controller") {
        stEl.textContent = "Downloading encrypted backup from Controller…";
        const resp = await fetch(`/api/backups/${encodeURIComponent(selectedControllerBackupId)}`, {
          credentials: "same-origin",
        });
        if (!resp.ok) throw new Error(`Failed to fetch Controller backup (${resp.status})`);
        rawText = await resp.text();
        const picked = controllerBackups.find((b) => b.id === selectedControllerBackupId);
        sourceDesc = `☁️ Controller backup "${picked?.label || picked?.fileName || selectedControllerBackupId}"`;
      } else {
        const file = $("backup-restore-file").files[0];
        rawText = await file.text();
        sourceDesc = `📂 Local file "${file.name}"`;
      }

      stEl.textContent = "Decrypting backup archive…";
      const { envelope, payload } = await window.MAPP_BACKUP.decryptBackupArchive(rawText, pw);

      // Restore identity keys if backup matches current user and local key is present
      let restoredKeys = false;
      if (payload.identityKeys?.pubJwk && payload.identityKeys?.privJwk && payload.user?.id === me.id) {
        await DB.saveIdentity(me.id, payload.identityKeys.pubJwk, payload.identityKeys.privJwk);
        myPubJwk = payload.identityKeys.pubJwk;
        myPrivJwk = payload.identityKeys.privJwk;
        myPrivKey = await CRYPTO.importPrivateJWK(myPrivJwk);
        restoredKeys = true;
      }

      // Restore all P2P-only IndexedDB messages
      let restoredP2P = 0;
      for (const m of (payload.p2pRawMessages || [])) {
        if (m && m.id && m.conversationId) {
          await DB.saveP2PMessage(m);
          restoredP2P++;
        }
      }

      await decryptConversationPreviews();
      renderSidebar();
      if (activeConvId) await loadMessages(activeConvId);

      const bioInfo = envelope.biometricSignOff?.verified
        ? `✓ Biometrically signed off by ${envelope.biometricSignOff.deviceLabel} (${new Date(envelope.biometricSignOff.signedAt).toLocaleString()})`
        : "Password-encrypted backup (no biometric sign-off attached)";
      const convCount = (payload.conversations || []).length;
      const msgCount = (payload.conversations || []).reduce((acc, c) => acc + (c.messages?.length || 0), 0);

      if (sumEl) {
        sumEl.hidden = false;
        sumEl.innerHTML = `
          <strong>✓ Backup Decrypted &amp; Restored</strong>
          <div class="muted">${escapeHtml(sourceDesc)}</div>
          <div class="muted">${escapeHtml(bioInfo)}</div>
          <div>Restored <strong>${restoredP2P}</strong> local P2P messages${restoredKeys ? " + E2EE identity key" : ""}. Archive contains <strong>${convCount}</strong> chats and <strong>${msgCount}</strong> decrypted messages.</div>
        `;
      }
      stEl.textContent = "Restore complete";
      $("backup-restore-pw").value = "";
      showToast("Backup restored!");
    } catch (err) {
      stEl.textContent = "";
      showErr(errEl, err.message || "Restore failed.");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // =========================================================================
  // FRIENDS LOCATION MAP (P2P Online Beacons + Controller Offline Storage)
  // =========================================================================
  const p2pLocations = new Map(); // userId -> { lat, lng, accuracy, source, updatedAt }
  let controllerLocations = [];
  let onlineLocationSharers = [];
  let myLocationState = {
    shareMode: "off",
    lat: null,
    lng: null,
    accuracy: null,
    source: "",
    updatedAt: "",
    error: "",
  };
  let locationMap = null;
  let selectedLocationUserId = "";
  let geoWatchId = null;
  let lastControllerLocPushMs = 0;

  function ensureLocationMap() {
    if (locationMap || !window.MAPP_MAP) return;
    const stage = $("loc-map-stage");
    if (!stage) return;
    locationMap = window.MAPP_MAP.create(stage, {
      style: "dark",
      renderAvatar: (el, userObj) => renderAvatar(el, userObj, false),
      onPinClick: (pin) => {
        selectedLocationUserId = pin ? pin.userId : "";
        renderLocationDetailCard(pin);
        renderLocationSidebarList();
      },
    });
  }

  function formatLocationSource(src) {
    if (src === "gps") return "GPS";
    if (src === "ip") return "IP";
    if (src === "tag") return "Manual Tag";
    return "Wi-Fi";
  }

  let tagPickActive = false;

  function setTagPickMode(enabled) {
    tagPickActive = !!enabled && myLocationState.shareMode === "tag";
    const banner = $("loc-tag-banner");
    const tagBtn = $("btn-loc-tag");
    if (banner) banner.hidden = !tagPickActive;
    if (tagBtn) tagBtn.classList.toggle("is-active", tagPickActive);
    ensureLocationMap();
    locationMap?.setPickMode(tagPickActive, (lat, lng) => {
      saveManualTagLocation(lat, lng, 0);
    });
  }

  async function saveManualTagLocation(lat, lng, accuracy = 0) {
    if (myLocationState.shareMode !== "tag") return;
    try {
      const res = await api("/api/locations/me", {
        method: "PUT",
        body: JSON.stringify({ lat, lng, accuracy, source: "tag" }),
      });
      const saved = res.mySetting || {};
      myLocationState.lat = saved.lat ?? lat;
      myLocationState.lng = saved.lng ?? lng;
      myLocationState.accuracy = saved.accuracy ?? accuracy;
      myLocationState.source = "tag";
      myLocationState.place = "";
      myLocationState.updatedAt = saved.updatedAt || new Date().toISOString();
      myLocationState.error = "";
      setTagPickMode(false);
      paintProfileLocationStatus();
      paintLocationModePill();
      await refreshLocations(false);
      ensureLocationMap();
      locationMap?.focus(myLocationState.lat, myLocationState.lng, 13);
      showToast("📌 Location tagged! Sticks until next tag or Delete.");
    } catch (err) {
      showToast(err.message || "Failed to save location tag");
    }
  }

  async function deleteManualTagLocation() {
    try {
      await api("/api/locations/me", { method: "DELETE" });
      myLocationState.lat = null;
      myLocationState.lng = null;
      myLocationState.accuracy = null;
      myLocationState.source = "";
      myLocationState.place = "";
      myLocationState.updatedAt = "";
      setTagPickMode(false);
      paintProfileLocationStatus();
      paintLocationModePill();
      await refreshLocations(false);
      showToast("🗑️ Location tag deleted");
    } catch (err) {
      showToast(err.message || "Failed to delete location tag");
    }
  }

  async function tagWithCurrentPosition() {
    if (myLocationState.shareMode !== "tag") return;
    showToast("Detecting current position for tag…");
    const tryIP = async () => {
      try {
        const res = await api("/api/locations/ip-approx");
        if (typeof res.lat === "number" && typeof res.lng === "number") {
          await saveManualTagLocation(res.lat, res.lng, Number(res.accuracy) || 10000);
          return;
        }
      } catch {}
      showToast("Click anywhere on the map to drop your tag");
    };
    if (!navigator.geolocation) {
      await tryIP();
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => saveManualTagLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy || 0),
      () => {
        navigator.geolocation.getCurrentPosition(
          (pos) => saveManualTagLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy || 0),
          () => { tryIP(); },
          { enableHighAccuracy: false, maximumAge: 60000, timeout: 8000 }
        );
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 7000 }
    );
  }

  function paintProfileLocationStatus() {
    const stEl = $("prof-loc-status");
    const btnNow = $("btn-prof-loc-now");
    const mode = document.querySelector('input[name="prof-loc-mode"]:checked')?.value || myLocationState.shareMode || "off";
    if (btnNow) btnNow.hidden = mode === "off" || mode === "tag";
    if (!stEl) return;
    if (mode === "off") {
      stEl.textContent = "Location sharing is disabled (default).";
    } else if (mode === "tag") {
      if (myLocationState.shareMode === "tag" && myLocationState.lat !== null && myLocationState.lng !== null) {
        stEl.textContent = `📌 Sticky tag active · ${myLocationState.lat.toFixed(4)}, ${myLocationState.lng.toFixed(4)} (use Tag / Delete on the Map)`;
      } else {
        stEl.textContent = "Tag Mode: no auto-tracking. Open the Map tab and press 📌 Tag to set a sticky location.";
      }
    } else if (myLocationState.lat !== null && myLocationState.lng !== null) {
      const src = formatLocationSource(myLocationState.source);
      const acc = myLocationState.accuracy
        ? (myLocationState.accuracy >= 1000
          ? `~${(myLocationState.accuracy / 1000).toFixed(0)} km`
          : `±${Math.round(myLocationState.accuracy)} m`)
        : "";
      const place = myLocationState.place ? ` · ${myLocationState.place}` : "";
      stEl.textContent = `✓ Active (${src}${place}${acc ? " · " + acc : ""}) · ${myLocationState.lat.toFixed(4)}, ${myLocationState.lng.toFixed(4)}`;
    } else if (myLocationState.error) {
      stEl.textContent = `⚠️ ${myLocationState.error}`;
    } else {
      stEl.textContent = "Acquiring GPS / Wi-Fi / IP location…";
    }
  }

  function paintLocationModePill() {
    const pill = $("loc-my-mode-pill");
    const btnRef = $("btn-loc-refresh-gps");
    const tagBar = $("loc-tag-actions");
    const tagDelBtn = $("btn-loc-tag-delete");
    if (!pill) return;
    const mode = myLocationState.shareMode || "off";
    pill.className = "loc-mode-pill " + (
      mode === "online" ? "is-online" :
      mode === "offline" ? "is-offline" :
      mode === "tag" ? "is-tag" : "is-off"
    );
    if (mode === "online") pill.textContent = "⚡ Sharing Online (P2P)";
    else if (mode === "offline") pill.textContent = "☁️ Sharing Offline (Controller)";
    else if (mode === "tag") pill.textContent = "📌 Tag Mode";
    else pill.textContent = "🚫 Sharing Off";
    if (btnRef) btnRef.hidden = mode === "off" || mode === "tag";
    if (tagBar) tagBar.hidden = mode !== "tag";
    if (tagDelBtn) tagDelBtn.hidden = !(mode === "tag" && myLocationState.lat !== null && myLocationState.lng !== null);
    if (mode !== "tag" && tagPickActive) setTagPickMode(false);
  }

  function sendMyLocationP2PToPeer(peerId) {
    if (!peerId || !me) return;
    const mode = myLocationState.shareMode;
    if (mode !== "online" && mode !== "offline") return;
    if (myLocationState.lat === null || myLocationState.lng === null) return;
    P2P.sendPacket(peerId, {
      type: "location",
      data: {
        lat: myLocationState.lat,
        lng: myLocationState.lng,
        accuracy: myLocationState.accuracy || 0,
        source: myLocationState.source || "wifi",
        shareMode: mode,
        updatedAt: myLocationState.updatedAt || new Date().toISOString(),
      },
    });
  }

  function broadcastMyLocationP2P() {
    if (!me) return;
    const mode = myLocationState.shareMode;
    for (const c of contacts) {
      if (c.isDemo || !c.online) continue;
      if (mode === "off") {
        P2P.sendPacket(c.id, { type: "locationClear", data: {} });
      } else {
        sendMyLocationP2PToPeer(c.id);
      }
    }
  }

  function connectP2PForOnlineLocations() {
    if (!me) return;
    const targets = new Set(onlineLocationSharers || []);
    // If we ourselves are sharing online/offline, connect to online contacts so they receive our P2P beacon!
    if (myLocationState.shareMode === "online" || myLocationState.shareMode === "offline") {
      for (const c of contacts) {
        if (!c.isDemo && c.online) targets.add(c.id);
      }
    }
    for (const uid of targets) {
      if (!uid || uid === me.id) continue;
      const contact = findContact(uid);
      if (contact?.isDemo) continue;
      if (P2P.stateOf(uid) === "direct") {
        sendMyLocationP2PToPeer(uid);
        P2P.sendPacket(uid, { type: "locationReq", data: {} });
      } else if (contact?.online || onlineLocationSharers.includes(uid)) {
        const dm = conversations.find((cv) => !isGroupConv(cv) && cv.peer?.id === uid);
        P2P.ensureConnection(uid, dm?.id || "loc");
      }
    }
  }

  function onP2PPeerDirectForLocation(peerId) {
    sendMyLocationP2PToPeer(peerId);
    if (onlineLocationSharers.includes(peerId) || navTab === "location") {
      P2P.sendPacket(peerId, { type: "locationReq", data: {} });
    }
  }

  function handleIncomingP2PLocation(peerId, data) {
    if (!peerId || !data || typeof data.lat !== "number" || typeof data.lng !== "number") return;
    if (!Number.isFinite(data.lat) || !Number.isFinite(data.lng)) return;
    if (data.lat < -90 || data.lat > 90 || data.lng < -180 || data.lng > 180) return;
    p2pLocations.set(peerId, {
      lat: data.lat,
      lng: data.lng,
      accuracy: Number(data.accuracy) || 0,
      source: data.source === "gps" ? "gps" : (data.source === "ip" ? "ip" : "wifi"),
      shareMode: data.shareMode || "online",
      updatedAt: data.updatedAt || new Date().toISOString(),
    });
    renderLocationUI(false);
  }

  async function pushMyLocationController(force = false) {
    if (myLocationState.shareMode !== "offline") return;
    if (myLocationState.lat === null || myLocationState.lng === null) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastControllerLocPushMs < 20000) return;
    lastControllerLocPushMs = nowMs;
    try {
      await api("/api/locations/me", {
        method: "PUT",
        body: JSON.stringify({
          lat: myLocationState.lat,
          lng: myLocationState.lng,
          accuracy: myLocationState.accuracy || 0,
          source: myLocationState.source || "wifi",
        }),
      });
    } catch {}
  }

  let ipFallbackInFlight = false;

  async function resolveIPFallbackLocation(forceControllerPush = false, geoReason = "") {
    if (ipFallbackInFlight) return;
    if (myLocationState.shareMode === "off") return;
    // Never downgrade an already acquired GPS/Wi-Fi fix to coarse IP
    if (myLocationState.lat !== null && (myLocationState.source === "gps" || myLocationState.source === "wifi")) {
      return;
    }
    ipFallbackInFlight = true;
    try {
      const res = await api("/api/locations/ip-approx");
      if (myLocationState.shareMode === "off") return;
      if (typeof res.lat !== "number" || typeof res.lng !== "number") {
        throw new Error("Invalid IP location response");
      }
      myLocationState.lat = res.lat;
      myLocationState.lng = res.lng;
      myLocationState.accuracy = Number(res.accuracy) || 10000;
      myLocationState.source = "ip";
      myLocationState.place = [res.city, res.country].filter(Boolean).join(", ");
      myLocationState.updatedAt = new Date().toISOString();
      myLocationState.error = "";
      paintProfileLocationStatus();
      broadcastMyLocationP2P();
      if (myLocationState.shareMode === "offline") {
        pushMyLocationController(forceControllerPush);
      }
      renderLocationUI(false);
    } catch (err) {
      myLocationState.error = geoReason || err?.message || "Unable to determine GPS, Wi-Fi, or IP location.";
      paintProfileLocationStatus();
    } finally {
      ipFallbackInFlight = false;
    }
  }

  function onGeoPosition(pos) {
    const { latitude, longitude, accuracy } = pos.coords || {};
    if (typeof latitude !== "number" || typeof longitude !== "number") return;
    myLocationState.lat = latitude;
    myLocationState.lng = longitude;
    myLocationState.accuracy = typeof accuracy === "number" ? accuracy : 0;
    myLocationState.source = accuracy && accuracy <= 65 ? "gps" : "wifi";
    myLocationState.place = "";
    myLocationState.updatedAt = new Date().toISOString();
    myLocationState.error = "";
    paintProfileLocationStatus();
    broadcastMyLocationP2P();
    if (myLocationState.shareMode === "offline") {
      pushMyLocationController(false);
    }
    renderLocationUI(false);
  }

  function onGeoError(err) {
    const reason = err?.message || "GPS / Wi-Fi geolocation unavailable.";
    if (myLocationState.shareMode !== "off") {
      resolveIPFallbackLocation(true, reason);
    } else {
      myLocationState.error = reason;
      paintProfileLocationStatus();
    }
  }

  function stopGeoWatch() {
    if (geoWatchId !== null && navigator.geolocation) {
      try { navigator.geolocation.clearWatch(geoWatchId); } catch {}
    }
    geoWatchId = null;
  }

  function startGeoWatch() {
    stopGeoWatch();
    if (!navigator.geolocation) {
      resolveIPFallbackLocation(true, "Browser GPS unavailable — using IP approximation.");
      return;
    }
    requestSingleGeoFix(false);
    try {
      geoWatchId = navigator.geolocation.watchPosition(onGeoPosition, onGeoError, {
        enableHighAccuracy: true,
        maximumAge: 15000,
        timeout: 20000,
      });
    } catch {
      resolveIPFallbackLocation(true);
    }
  }

  function requestSingleGeoFix(forceControllerPush = true) {
    if (!navigator.geolocation) {
      resolveIPFallbackLocation(forceControllerPush, "Browser GPS unavailable — using IP approximation.");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        onGeoPosition(pos);
        if (forceControllerPush && myLocationState.shareMode === "offline") {
          pushMyLocationController(true);
        }
      },
      () => {
        // Fallback 1: network / Wi-Fi coarse accuracy when high-accuracy GPS isn't available
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            onGeoPosition(pos);
            if (forceControllerPush && myLocationState.shareMode === "offline") {
              pushMyLocationController(true);
            }
          },
          (err) => {
            // Fallback 2: approximate location from public IP when GPS/Wi-Fi is disabled or denied
            resolveIPFallbackLocation(forceControllerPush, err?.message || "GPS / Wi-Fi disabled");
          },
          { enableHighAccuracy: false, maximumAge: 60000, timeout: 10000 }
        );
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 8000 }
    );
  }

  async function applyMyLocationShareMode(mode) {
    const res = await api("/api/locations/settings", {
      method: "PUT",
      body: JSON.stringify({ shareMode: mode }),
    });
    const saved = res.mySetting || { shareMode: mode };
    myLocationState.shareMode = saved.shareMode || "off";
    myLocationState.error = "";
    if (myLocationState.shareMode === "off" || myLocationState.shareMode === "tag") {
      stopGeoWatch();
      if (myLocationState.shareMode === "tag" && saved.hasFix) {
        myLocationState.lat = saved.lat;
        myLocationState.lng = saved.lng;
        myLocationState.accuracy = saved.accuracy || 0;
        myLocationState.source = "tag";
        myLocationState.updatedAt = saved.updatedAt || "";
      } else {
        myLocationState.lat = null;
        myLocationState.lng = null;
        myLocationState.accuracy = null;
        myLocationState.source = "";
        myLocationState.place = "";
        myLocationState.updatedAt = "";
      }
      // Clear any previous live P2P beacon when leaving online/offline live modes
      for (const c of contacts) {
        if (!c.isDemo && c.online) P2P.sendPacket(c.id, { type: "locationClear", data: {} });
      }
      showToast(
        myLocationState.shareMode === "tag"
          ? "Tag Mode enabled — press 📌 Tag in the Map submenu to set your location"
          : "Location sharing turned off"
      );
    } else {
      startGeoWatch();
      connectP2PForOnlineLocations();
      showToast(
        myLocationState.shareMode === "online"
          ? "Sharing live location P2P while online"
          : "Sharing live P2P + offline location via Controller"
      );
    }
    paintLocationModePill();
    paintProfileLocationStatus();
    await refreshLocations(navTab === "location");
  }

  async function refreshLocations(autoFit = false) {
    if (!me) return;
    try {
      const res = await api("/api/locations");
      const my = res.mySetting || { shareMode: "off" };
      const prevMode = myLocationState.shareMode;
      myLocationState.shareMode = my.shareMode || "off";
      if (my.shareMode === "tag") {
        stopGeoWatch();
        if (my.hasFix) {
          myLocationState.lat = my.lat;
          myLocationState.lng = my.lng;
          myLocationState.accuracy = my.accuracy || 0;
          myLocationState.source = "tag";
          myLocationState.updatedAt = my.updatedAt || "";
        } else {
          myLocationState.lat = null;
          myLocationState.lng = null;
          myLocationState.accuracy = null;
          myLocationState.source = "";
          myLocationState.updatedAt = "";
        }
      } else if (my.shareMode === "offline" && my.hasFix && myLocationState.lat === null) {
        myLocationState.lat = my.lat;
        myLocationState.lng = my.lng;
        myLocationState.accuracy = my.accuracy;
        myLocationState.source = my.source || "wifi";
        myLocationState.updatedAt = my.updatedAt || "";
      }
      controllerLocations = Array.isArray(res.controllerLocations) ? res.controllerLocations : [];
      onlineLocationSharers = Array.isArray(res.onlineSharers) ? res.onlineSharers : [];

      if ((myLocationState.shareMode === "online" || myLocationState.shareMode === "offline") && geoWatchId === null) {
        startGeoWatch();
      } else if ((myLocationState.shareMode === "off" || myLocationState.shareMode === "tag") && prevMode !== myLocationState.shareMode) {
        stopGeoWatch();
      }
      connectP2PForOnlineLocations();
      paintLocationModePill();
      renderLocationUI(autoFit);
    } catch {}
  }

  function getMergedLocations() {
    if (!me) return [];
    const byUser = new Map();

    // 1. Offline & manual Tag locations served by the Controller
    for (const c of controllerLocations) {
      byUser.set(c.userId, {
        ...c,
        transport: c.transport || (c.shareMode === "tag" ? "tag" : "controller"),
      });
    }

    // 2. Live online P2P beacons (override controller snapshot when peer is online!)
    for (const [uid, loc] of p2pLocations.entries()) {
      const person = findContact(uid);
      if (!person || !person.online) continue;
      byUser.set(uid, {
        userId: uid,
        handle: person.handle || "",
        nickname: person.nickname || "Friend",
        bio: person.bio || "",
        hasPhoto: !!person.hasPhoto,
        shareMode: loc.shareMode || "online",
        online: true,
        isSelf: false,
        transport: "p2p",
        lat: loc.lat,
        lng: loc.lng,
        accuracy: loc.accuracy || 0,
        source: loc.source || "wifi",
        updatedAt: loc.updatedAt || "",
      });
    }

    // 3. Our own pin (live GPS/Wi-Fi/IP or manual sticky Tag)
    if (
      (myLocationState.shareMode === "online" || myLocationState.shareMode === "offline" || myLocationState.shareMode === "tag") &&
      myLocationState.lat !== null &&
      myLocationState.lng !== null
    ) {
      byUser.set(me.id, {
        userId: me.id,
        handle: me.handle || "",
        nickname: me.nickname || "Me",
        bio: me.bio || "",
        hasPhoto: !!me.hasPhoto,
        shareMode: myLocationState.shareMode,
        online: true,
        isSelf: true,
        transport: myLocationState.shareMode === "tag" ? "tag" : (myLocationState.shareMode === "online" ? "p2p" : "controller"),
        lat: myLocationState.lat,
        lng: myLocationState.lng,
        accuracy: myLocationState.accuracy || 0,
        source: myLocationState.shareMode === "tag" ? "tag" : (myLocationState.source || "wifi"),
        updatedAt: myLocationState.updatedAt || new Date().toISOString(),
      });
    }

    return Array.from(byUser.values()).sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (a.nickname || "").localeCompare(b.nickname || "");
    });
  }

  function formatRelativeAgo(iso) {
    if (!iso) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 45) return "Just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }

  function renderLocationDetailCard(pin) {
    const card = $("loc-detail-card");
    if (!card) return;
    if (!pin) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    renderAvatar($("loc-detail-av"), { id: pin.userId, nickname: pin.nickname, hasPhoto: pin.hasPhoto }, false);
    $("loc-detail-name").textContent = pin.isSelf ? `${pin.nickname} (You)` : pin.nickname;
    $("loc-detail-handle").textContent = pin.handle ? `@${pin.handle}` : "";

    const isP2P = pin.transport === "p2p";
    const isTag = pin.transport === "tag";
    const srcLabel = formatLocationSource(pin.source);
    const statusLabel = pin.online ? "Online" : "Offline";
    const accLabel = pin.accuracy
      ? (pin.accuracy >= 1000 ? `~${(pin.accuracy / 1000).toFixed(0)} km` : `±${Math.round(pin.accuracy)} m`)
      : "";
    const badges = $("loc-detail-badges");
    badges.innerHTML = `
      <span class="loc-badge ${isTag ? "is-tag" : (isP2P ? "is-p2p" : "is-ctrl")}">${isTag ? "📌 Sticky Tag" : (isP2P ? "⚡ P2P Live" : "☁️ Controller")}</span>
      <span class="loc-badge ${pin.online ? "is-p2p" : "is-ctrl"}">${statusLabel} · ${srcLabel}</span>
      ${accLabel ? `<span class="loc-badge is-ctrl">${accLabel}</span>` : ""}
      ${pin.updatedAt ? `<span class="loc-badge is-ctrl">${escapeHtml(formatRelativeAgo(pin.updatedAt))}</span>` : ""}
    `;
    $("loc-detail-coords").textContent = `${pin.lat.toFixed(5)}, ${pin.lng.toFixed(5)}`;
    const chatBtn = $("btn-loc-detail-chat");
    if (chatBtn) {
      chatBtn.hidden = !!pin.isSelf;
      chatBtn.dataset.uid = pin.userId;
    }
    const osmLink = $("btn-loc-detail-osm");
    if (osmLink) {
      osmLink.href = `https://www.openstreetmap.org/?mlat=${encodeURIComponent(pin.lat)}&mlon=${encodeURIComponent(pin.lng)}#map=14/${encodeURIComponent(pin.lat)}/${encodeURIComponent(pin.lng)}`;
    }
  }

  function renderLocationSidebarList() {
    const list = $("loc-friends-list");
    const empty = $("loc-empty");
    const pins = getMergedLocations();
    if (!list) return;
    list.innerHTML = "";
    if (empty) empty.hidden = pins.length > 0;

    for (const p of pins) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "loc-friend-row" + (p.userId === selectedLocationUserId ? " selected" : "");
      const av = document.createElement("div");
      av.className = "avatar sm";
      renderAvatar(av, { id: p.userId, nickname: p.nickname, hasPhoto: p.hasPhoto }, false);

      let distStr = "";
      if (!p.isSelf && myLocationState.lat !== null && myLocationState.lng !== null && window.MAPP_MAP) {
        const km = window.MAPP_MAP.haversineKm(myLocationState.lat, myLocationState.lng, p.lat, p.lng);
        distStr = km < 1 ? `${Math.round(km * 1000)} m away · ` : `${km < 10 ? km.toFixed(1) : Math.round(km)} km away · `;
      }
      const isP2P = p.transport === "p2p";
      const isTag = p.transport === "tag";
      const body = document.createElement("div");
      body.className = "loc-friend-body";
      body.innerHTML = `
        <div class="loc-friend-top">
          <strong>${escapeHtml(p.isSelf ? `${p.nickname} (You)` : p.nickname)}</strong>
          <span class="loc-badge ${isTag ? "is-tag" : (isP2P ? "is-p2p" : "is-ctrl")}">${isTag ? "📌 Tag" : (isP2P ? "⚡ P2P" : (p.online ? "☁️ Online" : "☁️ Offline"))}</span>
        </div>
        <div class="loc-friend-meta">${escapeHtml(distStr)}${formatLocationSource(p.source)}${p.updatedAt ? " · " + escapeHtml(formatRelativeAgo(p.updatedAt)) : ""}</div>
      `;
      btn.append(av, body);
      btn.addEventListener("click", () => {
        selectedLocationUserId = p.userId;
        ensureLocationMap();
        $("app-view").classList.add("in-chat");
        locationMap?.setSelected(p.userId);
        locationMap?.focus(p.lat, p.lng, 13);
        renderLocationDetailCard(p);
        renderLocationSidebarList();
      });
      list.appendChild(btn);
    }
  }

  function renderLocationUI(autoFit = false) {
    const pins = getMergedLocations();
    const dot = $("rail-location-dot");
    if (dot) dot.hidden = pins.length === 0;
    const countEl = $("loc-pane-count");
    if (countEl) {
      countEl.textContent = pins.length === 1 ? "1 person advertising" : `${pins.length} people advertising`;
    }
    paintLocationModePill();
    renderLocationSidebarList();
    if (navTab === "location") {
      ensureLocationMap();
      locationMap?.setPins(pins, autoFit);
      const selected = pins.find((p) => p.userId === selectedLocationUserId) || null;
      if (!selected && selectedLocationUserId) {
        selectedLocationUserId = "";
        renderLocationDetailCard(null);
      } else if (selected) {
        renderLocationDetailCard(selected);
      }
    }
  }

  document.querySelectorAll('input[name="prof-loc-mode"]').forEach((r) => {
    r.addEventListener("change", paintProfileLocationStatus);
  });
  $("btn-prof-loc-now")?.addEventListener("click", () => requestSingleGeoFix(true));
  $("btn-loc-refresh-gps")?.addEventListener("click", () => {
    requestSingleGeoFix(true);
    showToast("Updating GPS / Wi-Fi location…");
  });
  $("btn-loc-tag")?.addEventListener("click", () => {
    $("app-view").classList.add("in-chat");
    setTagPickMode(!tagPickActive);
  });
  $("btn-loc-tag-gps")?.addEventListener("click", () => tagWithCurrentPosition());
  $("btn-loc-tag-cancel")?.addEventListener("click", () => setTagPickMode(false));
  $("btn-loc-tag-delete")?.addEventListener("click", () => deleteManualTagLocation());
  $("btn-loc-open-profile")?.addEventListener("click", openProfileDialog);
  $("btn-loc-back")?.addEventListener("click", () => $("app-view").classList.remove("in-chat"));
  $("btn-loc-detail-close")?.addEventListener("click", () => {
    selectedLocationUserId = "";
    locationMap?.setSelected("");
    renderLocationDetailCard(null);
    renderLocationSidebarList();
  });
  $("btn-loc-detail-chat")?.addEventListener("click", async () => {
    const uid = $("btn-loc-detail-chat")?.dataset?.uid;
    if (!uid || uid === me?.id) return;
    setNavTab("chat");
    const existing = conversations.find((c) => !isGroupConv(c) && c.peer?.id === uid);
    if (existing) {
      openConversation(existing.id);
    } else {
      try {
        const res = await api("/api/conversations/dm", {
          method: "POST",
          body: JSON.stringify({ peerId: uid }),
        });
        await refreshLists();
        if (res.conversation?.id) openConversation(res.conversation.id);
      } catch (err) {
        showToast(err.message || "Could not open chat");
      }
    }
  });

  $("btn-map-zoom-in")?.addEventListener("click", () => locationMap?.zoomIn());
  $("btn-map-zoom-out")?.addEventListener("click", () => locationMap?.zoomOut());
  $("btn-map-fit")?.addEventListener("click", () => locationMap?.fitToPins());
  $("btn-map-me")?.addEventListener("click", () => {
    if (myLocationState.lat !== null && myLocationState.lng !== null) {
      locationMap?.focus(myLocationState.lat, myLocationState.lng, 13.5);
    } else if (myLocationState.shareMode === "off") {
      showToast("Enable Location Sharing in your Profile popup first");
      openProfileDialog();
    } else {
      requestSingleGeoFix(true);
      showToast("Acquiring GPS / Wi-Fi location…");
    }
  });
  document.querySelectorAll(".loc-style-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const style = btn.dataset.mapStyle || "dark";
      document.querySelectorAll(".loc-style-btn").forEach((b) => b.classList.toggle("active", b === btn));
      ensureLocationMap();
      locationMap?.setStyle(style);
    });
  });

  // ===========================================================================
  // CONTACTS, EMAIL REQUESTS & IN-PERSON QR VERIFICATION (SHIELD BADGE)
  // ===========================================================================
  let qrCamStream = null;
  let qrScanRaf = 0;
  let qrScanBusy = false;
  let myQrCachedPayload = "";

  function updateContactRequestBadges() {
    const incoming = contactRequests?.incoming || [];
    const n = incoming.length;
    const hdrBadge = $("req-header-badge");
    if (hdrBadge) {
      hdrBadge.textContent = n > 99 ? "99+" : String(n);
      hdrBadge.hidden = n === 0;
    }
    const tabBadge = $("cqr-req-count");
    if (tabBadge) {
      tabBadge.textContent = String(n);
      tabBadge.hidden = n === 0;
    }
    const banner = $("contact-req-banner");
    const bannerText = $("contact-req-banner-text");
    if (banner && bannerText) {
      if (n > 0) {
        bannerText.textContent = n === 1
          ? `1 incoming contact request (${incoming[0].nickname || incoming[0].handle || "User"})`
          : `${n} incoming contact requests`;
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    }
  }

  async function refreshContactRequests() {
    try {
      const res = await api("/api/contacts/requests");
      contactRequests = {
        incoming: res.incoming || [],
        outgoing: res.outgoing || [],
      };
      updateContactRequestBadges();
      if ($("contacts-qr-dialog")?.open) {
        renderContactRequestsLists();
      }
    } catch {}
  }

  function renderContactRequestsLists() {
    const incList = $("cqr-incoming-list");
    const outList = $("cqr-outgoing-list");
    if (!incList || !outList) return;

    const incoming = contactRequests?.incoming || [];
    const outgoing = contactRequests?.outgoing || [];

    incList.innerHTML = "";
    if (!incoming.length) {
      incList.innerHTML = '<div class="cqr-empty">No incoming contact requests.</div>';
    } else {
      for (const req of incoming) {
        const u = {
          id: req.userId,
          nickname: req.nickname,
          handle: req.handle,
          hasPhoto: req.hasPhoto,
          photoUpdatedAt: req.photoUpdatedAt,
        };
        const row = document.createElement("div");
        row.className = "cqr-req-row";
        row.innerHTML = `
          <div class="avatar sm"></div>
          <div class="cqr-req-meta">
            <strong>${escapeHtml(u.nickname || u.handle || "User")}</strong>
            <span>@${escapeHtml(u.handle || "")}</span>
          </div>
          <div class="cqr-req-actions">
            <button type="button" class="btn primary sm" data-act="accept">Accept</button>
            <button type="button" class="btn ghost sm" data-act="ignore">Ignore</button>
          </div>
        `;
        renderAvatar(row.querySelector(".avatar"), u, false);
        row.querySelector('[data-act="accept"]').addEventListener("click", () => respondToContactRequest(req.id, true, row));
        row.querySelector('[data-act="ignore"]').addEventListener("click", () => respondToContactRequest(req.id, false, row));
        incList.appendChild(row);
      }
    }

    outList.innerHTML = "";
    if (!outgoing.length) {
      outList.innerHTML = '<div class="cqr-empty">No pending sent requests.</div>';
    } else {
      for (const req of outgoing) {
        const u = {
          id: req.userId,
          nickname: req.nickname,
          handle: req.handle,
          hasPhoto: req.hasPhoto,
          photoUpdatedAt: req.photoUpdatedAt,
        };
        const row = document.createElement("div");
        row.className = "cqr-req-row";
        row.innerHTML = `
          <div class="avatar sm"></div>
          <div class="cqr-req-meta">
            <strong>${escapeHtml(u.nickname || u.handle || "User")}</strong>
            <span>@${escapeHtml(u.handle || "")} · Waiting for approval</span>
          </div>
        `;
        renderAvatar(row.querySelector(".avatar"), u, false);
        outList.appendChild(row);
      }
    }
  }

  async function respondToContactRequest(reqId, accept, rowEl) {
    if (rowEl) rowEl.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try {
      const res = await api(`/api/contacts/requests/${encodeURIComponent(reqId)}/respond`, {
        method: "POST",
        body: JSON.stringify({ accept }),
      });
      await Promise.all([refreshContactRequests(), refreshLists()]);
      if (accept) {
        showToast("Contact request accepted");
        if (res.conversation?.id) {
          $("contacts-qr-dialog")?.close();
          await openConversation(res.conversation.id);
        }
      } else {
        showToast("Request ignored");
      }
    } catch (err) {
      showErr($("cqr-email-err"), err.message);
      if (rowEl) rowEl.querySelectorAll("button").forEach((b) => { b.disabled = false; });
    }
  }

  function formatFingerprintGroups(fp) {
    const clean = String(fp || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    if (!clean) return "";
    return clean.match(/.{1,4}/g).join(" · ");
  }

  async function loadMyQrCode() {
    const canvas = $("cqr-canvas");
    if (!canvas) return;
    try {
      const res = await api("/api/contacts/my-qr");
      myQrCachedPayload = res.qrText || "";
      if ($("cqr-my-name")) $("cqr-my-name").textContent = res.nickname || me?.nickname || "OnlyUs";
      if ($("cqr-my-handle")) $("cqr-my-handle").textContent = "@" + (res.handle || me?.handle || "");
      if ($("cqr-my-fp")) {
        $("cqr-my-fp").textContent = res.fingerprint
          ? "🔑 " + formatFingerprintGroups(res.fingerprint)
          : "🔑 Pending key sync";
      }
      if (window.ONLYUS_QR && myQrCachedPayload) {
        window.ONLYUS_QR.renderToCanvas(canvas, myQrCachedPayload, { size: 240, quiet: 4 });
      }
    } catch (err) {
      showToast(err.message || "Could not load QR code");
    }
  }

  function stopQrCamera() {
    if (qrScanRaf) {
      cancelAnimationFrame(qrScanRaf);
      qrScanRaf = 0;
    }
    if (qrCamStream) {
      try { qrCamStream.getTracks().forEach((t) => t.stop()); } catch {}
      qrCamStream = null;
    }
    const video = $("cqr-video");
    if (video) {
      video.srcObject = null;
      video.hidden = true;
    }
    if ($("btn-cqr-start-cam")) $("btn-cqr-start-cam").hidden = false;
    if ($("btn-cqr-stop-cam")) $("btn-cqr-stop-cam").hidden = true;
  }

  async function submitQrPayload(rawPayload) {
    const qrText = String(rawPayload || "").trim();
    if (!qrText || qrScanBusy) return;
    qrScanBusy = true;
    showErr($("cqr-scan-err"), "");
    if ($("cqr-scan-ok")) $("cqr-scan-ok").hidden = true;
    try {
      const res = await api("/api/contacts/qr-scan", {
        method: "POST",
        body: JSON.stringify({ qrText }),
      });
      stopQrCamera();
      await Promise.all([refreshLists(), refreshContactRequests()]);
      const name = res.user?.nickname || "Contact";
      const msg = `🛡️ Verified ${name} in person`;
      if ($("cqr-scan-ok")) {
        $("cqr-scan-ok").textContent = msg;
        $("cqr-scan-ok").hidden = false;
      }
      if ($("cqr-manual-input")) $("cqr-manual-input").value = "";
      showToast(msg);
      if (res.conversation?.id) {
        setTimeout(async () => {
          $("contacts-qr-dialog")?.close();
          await openConversation(res.conversation.id);
        }, 550);
      }
    } catch (err) {
      showErr($("cqr-scan-err"), err.message || "Invalid QR code");
    } finally {
      qrScanBusy = false;
    }
  }

  async function startQrCamera() {
    showErr($("cqr-scan-err"), "");
    if ($("cqr-scan-ok")) $("cqr-scan-ok").hidden = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showErr($("cqr-scan-err"), "Camera access is unavailable in this browser. Use Scan from Photo or paste the QR code text below.");
      return;
    }
    if (!("BarcodeDetector" in window)) {
      showErr($("cqr-scan-err"), "Live QR scanning requires a browser with BarcodeDetector (Chrome/Edge/Android). You can paste the user’s QR code text below instead.");
      return;
    }
    let detector;
    try {
      detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch {
      showErr($("cqr-scan-err"), "QR detector unavailable in this browser. Paste the QR code text below.");
      return;
    }
    try {
      qrCamStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      const video = $("cqr-video");
      video.srcObject = qrCamStream;
      video.hidden = false;
      await video.play();
      if ($("btn-cqr-start-cam")) $("btn-cqr-start-cam").hidden = true;
      if ($("btn-cqr-stop-cam")) $("btn-cqr-stop-cam").hidden = false;

      let lastTick = 0;
      const scanLoop = async (ts) => {
        if (!qrCamStream) return;
        if (ts - lastTick >= 220 && video.readyState >= 2 && !qrScanBusy) {
          lastTick = ts;
          try {
            const codes = await detector.detect(video);
            for (const c of codes) {
              if (c.rawValue && c.rawValue.includes("onlyus://contact")) {
                await submitQrPayload(c.rawValue);
                return;
              }
            }
          } catch {}
        }
        if (qrCamStream) qrScanRaf = requestAnimationFrame(scanLoop);
      };
      qrScanRaf = requestAnimationFrame(scanLoop);
    } catch (err) {
      stopQrCamera();
      showErr($("cqr-scan-err"), "Could not start camera: " + (err.message || "permission denied"));
    }
  }

  function switchContactsQrTab(tabName) {
    if (tabName !== "scan") stopQrCamera();
    document.querySelectorAll(".cqr-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.cqrTab === tabName);
    });
    if ($("cqr-panel-requests")) $("cqr-panel-requests").hidden = tabName !== "requests";
    if ($("cqr-panel-scan")) $("cqr-panel-scan").hidden = tabName !== "scan";
    if ($("cqr-panel-myqr")) $("cqr-panel-myqr").hidden = tabName !== "myqr";
    if (tabName === "requests") {
      refreshContactRequests();
    } else if (tabName === "myqr") {
      loadMyQrCode();
    }
  }

  function openContactsQrDialog(initialTab = "requests") {
    const dlg = $("contacts-qr-dialog");
    if (!dlg) return;
    showErr($("cqr-email-err"), "");
    showErr($("cqr-scan-err"), "");
    if ($("cqr-email-ok")) $("cqr-email-ok").hidden = true;
    if ($("cqr-scan-ok")) $("cqr-scan-ok").hidden = true;
    if (!dlg.open) dlg.showModal();
    switchContactsQrTab(initialTab);
  }

  $("btn-contacts-qr")?.addEventListener("click", () => openContactsQrDialog("requests"));
  $("contact-req-banner")?.addEventListener("click", () => openContactsQrDialog("requests"));
  $("btn-verify-peer-qr")?.addEventListener("click", () => openContactsQrDialog("scan"));

  $("contacts-qr-dialog")?.addEventListener("close", () => stopQrCamera());

  document.querySelectorAll(".cqr-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchContactsQrTab(btn.dataset.cqrTab || "requests"));
  });

  $("cqr-email-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("cqr-email-err"), "");
    if ($("cqr-email-ok")) $("cqr-email-ok").hidden = true;
    const email = ($("cqr-email-input")?.value || "").trim();
    if (!email) return;
    try {
      const res = await api("/api/contacts/request-by-email", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      if ($("cqr-email-input")) $("cqr-email-input").value = "";
      if ($("cqr-email-ok")) {
        $("cqr-email-ok").textContent = res.autoAccepted
          ? `Connected with ${res.request?.nickname || "contact"}!`
          : `Contact request sent to ${res.request?.nickname || email}.`;
        $("cqr-email-ok").hidden = false;
      }
      await Promise.all([refreshContactRequests(), refreshLists()]);
      if (res.autoAccepted) {
        showToast(`Connected with ${res.request?.nickname || "contact"}!`);
        if (res.conversation?.id) {
          $("contacts-qr-dialog")?.close();
          await openConversation(res.conversation.id);
        }
      }
    } catch (err) {
      showErr($("cqr-email-err"), err.message || "Could not send request");
    }
  });

  $("btn-cqr-start-cam")?.addEventListener("click", () => startQrCamera());
  $("btn-cqr-stop-cam")?.addEventListener("click", () => stopQrCamera());

  $("cqr-file-input")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    showErr($("cqr-scan-err"), "");
    if (!("BarcodeDetector" in window)) {
      showErr($("cqr-scan-err"), "Image QR decoding requires BarcodeDetector in this browser. Paste the QR code text below instead.");
      return;
    }
    try {
      const bmp = await createImageBitmap(file);
      const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      const codes = await detector.detect(bmp);
      if (bmp.close) bmp.close();
      const match = codes.find((c) => c.rawValue && c.rawValue.includes("onlyus://contact"));
      if (!match) {
        showErr($("cqr-scan-err"), "No OnlyUs QR code found in that image.");
        return;
      }
      await submitQrPayload(match.rawValue);
    } catch (err) {
      showErr($("cqr-scan-err"), "Could not scan image: " + (err.message || "error"));
    }
  });

  $("cqr-manual-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = ($("cqr-manual-input")?.value || "").trim();
    if (!val) return;
    await submitQrPayload(val);
  });

  $("btn-cqr-copy")?.addEventListener("click", async () => {
    if (!myQrCachedPayload) await loadMyQrCode();
    if (!myQrCachedPayload) return;
    try {
      await navigator.clipboard.writeText(myQrCachedPayload);
      showToast("QR code copied to clipboard");
    } catch {
      showToast(myQrCachedPayload);
    }
  });

  // --- Init ---
  initPWA();
  initEmojiPicker();
  paintAIButtons();
  boot();
})();
