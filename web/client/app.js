(() => {
  const I18N = window.MAPP_I18N;
  const DB = window.MAPP_DB;
  const CRYPTO = window.MAPP_CRYPTO;
  const P2P = window.MAPP_P2P;
  const AI = window.MAPP_AI;

  // Curated native emoji catalog (clean & tasteful, zero animated GIFs)
  const EMOJI_CATS = [
    { icon: "😊", list: ["😀","😁","😂","🤣","😊","😇","🙂","😉","😍","🥰","😘","😋","😜","🤪","😎","🤩","🥳","😏","😌","🤔","🤗","🫡","🤫","🤭","😮","😲","😳","🥺","😢","😭","😤","😡","🤯","😴","🤒","🤠","🥸","🤓","😈","👻"] },
    { icon: "👋", list: ["👍","👎","👏","🙌","🤝","🙏","🫶","❤️‍🔥","👋","✌️","🤞","🤟","🤘","👌","🤌","🤏","👈","👉","👆","👇","☝️","✋","🤚","🖐️","🖖","💪","✍️","🤳","💅","👂","👀","🧠"] },
    { icon: "❤️", list: ["❤️","🧡","💛","💚","💙","💜","🖤","🤍","🤎","💔","❣️","💕","💞","💓","💗","💖","💘","💝","✨","🌟","💫","🔥","⚡","💥","💯","🎉","🎊","🎈","🎁","🏆","🥇","🎯"] },
    { icon: "🌿", list: ["☀️","🌤️","⛅","🌧️","⛈️","🌈","❄️","🌙","⭐","🌍","🌊","🌸","🌺","🌻","🌹","🌷","🌿","🍀","🌲","🌵","🐶","🐱","🦊","🐻","🐼","🦁","🐸","🐧","🦋","🐝","🐢","🐬"] },
    { icon: "☕", list: ["☕","🍵","🍺","🍷","🥂","🧃","🥐","🍕","🍔","🍟","🌮","🍣","🍜","🥗","🥑","🍓","🍒","🍑","🍋","🍉","🍎","🍰","🧁","🍪","🍫","🍿","🥨","🧀","🍳","🥞","🍨","🍩"] },
    { icon: "🎵", list: ["🎵","🎶","🎸","🎹","🥁","🎺","🎻","🎤","🎧","🎬","📷","📹","🎮","🎲","♟️","⚽","🏀","🎾","🏐","🏊","🚴","🏃","🧘","✈️","🚗","🚆","⛵","🚀","🏕️","🏔️","🏖️","🗺️"] },
    { icon: "🔒", list: ["🔒","🔓","🔑","🛡️","💻","📱","⌚","🖥️","⌨️","📡","🔋","💡","🔦","📎","📌","📝","📚","📅","⏰","⏳","📦","✉️","📬","🗂️","📊","📈","✅","❌","⚠️","ℹ️","❓","💬"] },
  ];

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
  let typingPeers = new Map(); // convId -> timeoutId
  let peerReadAt = new Map();  // convId -> ISO string
  let sideTab = "chats";
  let searchQuery = "";
  let replyToMsg = null;
  let editingMsg = null;
  let ws = null;
  let wsReconnectTimer = null;
  let typingSentTimer = null;
  let typingActive = false;
  let installPrompt = null;
  let activeEmojiCat = 0;

  // Voice recording state
  let voiceRec = null;
  // Camera capture state
  let camState = null;
  // WebRTC call state
  let callState = null;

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
    if (!res.ok) throw new Error(data.error || res.statusText || "Request failed");
    return data;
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

  // --- Theme & Language ---
  function toggleTheme() {
    const cur = document.documentElement.dataset.theme;
    const next = cur === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("mapp-theme", next); } catch {}
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = next === "light" ? "#f1f5f9" : "#0b1117";
  }

  document.querySelectorAll("[data-theme-toggle]").forEach((b) => b.addEventListener("click", toggleTheme));
  document.querySelectorAll(".lang-btn").forEach((b) => b.addEventListener("click", () => {
    I18N.setLang(b.dataset.lang);
    renderSidebar();
    if (activeConvId) {
      updateHeaderTransport();
      renderMessages(false);
    }
  }));

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => btn.closest("dialog")?.close());
  });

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
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      installPrompt = e;
      $("install-now-btn").hidden = false;
    });
    window.addEventListener("appinstalled", () => {
      installPrompt = null;
      $("install-now-btn").hidden = true;
      $("install-dialog").close();
    });
    document.querySelectorAll(".install-open").forEach((b) => {
      b.addEventListener("click", () => {
        $("install-now-btn").hidden = !installPrompt;
        $("install-dialog").showModal();
      });
    });
    $("install-now-btn").addEventListener("click", async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      await installPrompt.userChoice.catch(() => null);
      installPrompt = null;
      $("install-now-btn").hidden = true;
      $("install-dialog").close();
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

  async function decryptEnvelope(msg, peerPubJwk) {
    if (!msg) return null;
    if (msg.deleted) return { kind: msg.kind || "text", text: "" };
    if (!msg.e2ee) return { kind: msg.kind || "text", text: msg.ciphertext || "" };
    const cached = decryptedCache.get(`${msg.id}|${msg.iv}|${msg.ciphertext?.slice(0, 16)}`);
    if (cached) return cached;
    if (!myPrivKey || !peerPubJwk) {
      return { kind: msg.kind || "text", text: "🔒 [Encrypted message — waiting for key]" };
    }
    try {
      const key = await CRYPTO.deriveConversationKey(myPrivKey, peerPubJwk, msg.conversationId);
      const payload = await CRYPTO.decryptJSON(key, msg.conversationId, msg.iv, msg.ciphertext);
      decryptedCache.set(`${msg.id}|${msg.iv}|${msg.ciphertext?.slice(0, 16)}`, payload);
      return payload;
    } catch {
      return { kind: msg.kind || "text", text: "🔒 [Unable to decrypt with current key]" };
    }
  }

  async function resolveMediaUrl(msg, peerPubJwk) {
    if (!msg.mediaId) return "";
    if (mediaUrlCache.has(msg.mediaId)) return mediaUrlCache.get(msg.mediaId);

    // 1. Check local IndexedDB decrypted media cache
    const cached = await DB.getMedia(msg.mediaId).catch(() => null);
    if (cached?.blob) {
      const url = URL.createObjectURL(cached.blob);
      mediaUrlCache.set(msg.mediaId, url);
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

    if (!myPrivKey || !peerPubJwk || !msg.mediaIv) return "";
    try {
      const key = await CRYPTO.deriveConversationKey(myPrivKey, peerPubJwk, msg.conversationId);
      const plainBuf = await CRYPTO.decryptMedia(key, msg.conversationId, msg.mediaIv, encBytes);
      const mime = msg.payload?.mime || msg.mediaMime || "application/octet-stream";
      const blob = new Blob([plainBuf], { type: mime });
      await DB.saveMedia(msg.mediaId, blob, mime).catch(() => {});
      const url = URL.createObjectURL(blob);
      mediaUrlCache.set(msg.mediaId, url);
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
    const identifier = $("login-ident").value.trim();
    const password = $("login-pw").value;
    try {
      await api("/api/login", { method: "POST", body: JSON.stringify({ identifier, password }) });
      lastEnteredPassword = password;
      await boot();
    } catch (err) {
      showErr($("login-error"), err.message);
    }
  });

  $("register-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr($("reg-error"), "");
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
      await boot();
    } catch (err) {
      showErr($("reg-error"), err.message);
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
    P2P.closeAll();
    if (ws) { try { ws.close(); } catch {} ws = null; }
    CRYPTO.clearCache();
    await api("/api/logout", { method: "POST" }).catch(() => {});
    me = null;
    activeConvId = "";
    activePeer = null;
    messagesByConv.clear();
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
      conversations = fresh.conversations || [];
      contacts = fresh.contacts || [];
      await decryptConversationPreviews();
      enterApp();
    } catch {
      showAuth("login");
    }
  }

  async function decryptConversationPreviews() {
    for (const c of conversations) {
      if (c.lastMessage && c.peer?.publicKeyJwk) {
        c.lastMessage.payload = await decryptEnvelope(c.lastMessage, c.peer.publicKeyJwk);
      }
      // Also check if a newer local direct-P2P message exists in IndexedDB!
      const p2pMsgs = await DB.listP2PMessages(c.id).catch(() => []);
      if (p2pMsgs.length) {
        p2pMsgs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        const newestP2P = p2pMsgs[p2pMsgs.length - 1];
        if (!c.lastMessage || new Date(newestP2P.createdAt) > new Date(c.lastMessage.createdAt)) {
          newestP2P.payload = await decryptEnvelope(newestP2P, c.peer?.publicKeyJwk);
          c.lastMessage = newestP2P;
          c.updatedAt = newestP2P.createdAt;
        }
      }
    }
    conversations.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  }

  function enterApp() {
    $("auth-view").hidden = true;
    $("app-view").hidden = false;
    paintMe();
    renderSidebar();
    initP2P();
    connectWS();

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
        if (activePeer && activePeer.id === peerId) {
          updateHeaderTransport();
        }
      },
      onMessage: async (peerId, msg) => {
        msg.transport = "p2p";
        const peer = findContact(peerId);
        if (peer?.publicKeyJwk) {
          msg.payload = await decryptEnvelope(msg, peer.publicKeyJwk);
        }
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        await ingestIncomingMessage(msg, true);
      },
      onMessageUpdate: async (peerId, upd) => {
        await applyP2PMessageUpdate(peerId, upd);
      },
      onTyping: (peerId, data) => {
        if (data?.conversationId) setPeerTyping(data.conversationId, !!data.active);
      },
      onRead: (peerId, data) => {
        if (data?.conversationId) {
          peerReadAt.set(data.conversationId, data.readAt || new Date().toISOString());
          if (activeConvId === data.conversationId) renderMessages(false);
        }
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

  // --- WebSocket ---
  function connectWS() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws/client`);
    ws.onopen = () => {
      $("ws-dot").classList.add("ok");
      $("ws-label").textContent = I18N.t("e2eeReady");
      // Try establishing direct P2P with active online peer right away
      if (activePeer && !activePeer.isDemo && activePeer.online) {
        P2P.ensureConnection(activePeer.id, activeConvId);
      }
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
    switch (type) {
      case "presence": {
        const { userId, online, lastSeenAt } = data || {};
        for (const c of contacts) {
          if (c.id === userId) { c.online = !!online; c.lastSeenAt = lastSeenAt; }
        }
        for (const conv of conversations) {
          if (conv.peer?.id === userId) { conv.peer.online = !!online; conv.peer.lastSeenAt = lastSeenAt; }
        }
        if (activePeer && activePeer.id === userId) {
          activePeer.online = !!online;
          activePeer.lastSeenAt = lastSeenAt;
          if (online && !activePeer.isDemo) {
            P2P.ensureConnection(activePeer.id, activeConvId);
          } else if (!online) {
            P2P.closePeer(activePeer.id);
          }
          updateHeaderStatus();
          updateHeaderTransport();
        }
        renderSidebar();
        break;
      }
      case "usersChanged": {
        await refreshLists();
        break;
      }
      case "messageNew": {
        const msg = data;
        if (!msg) break;
        msg.transport = msg.transport || "relay";
        await ensureConvInList(msg.conversationId);
        const conv = conversations.find((c) => c.id === msg.conversationId);
        if (conv?.peer?.publicKeyJwk) {
          msg.payload = await decryptEnvelope(msg, conv.peer.publicKeyJwk);
        }
        await ingestIncomingMessage(msg, false);
        break;
      }
      case "messageUpdated": {
        const msg = data;
        if (!msg) break;
        const conv = conversations.find((c) => c.id === msg.conversationId);
        if (conv?.peer?.publicKeyJwk) {
          msg.payload = await decryptEnvelope(msg, conv.peer.publicKeyJwk);
        }
        const list = messagesByConv.get(msg.conversationId);
        if (list) {
          const idx = list.findIndex((m) => m.id === msg.id);
          if (idx >= 0) {
            msg.transport = list[idx].transport || msg.transport;
            list[idx] = msg;
          }
        }
        if (conv?.lastMessage?.id === msg.id) conv.lastMessage = msg;
        if (activeConvId === msg.conversationId) renderMessages(false);
        renderSidebar();
        break;
      }
      case "typing": {
        if (data?.conversationId && data.userId !== me?.id) {
          setPeerTyping(data.conversationId, !!data.active);
        }
        break;
      }
      case "readReceipt": {
        if (data?.conversationId && data.userId !== me?.id) {
          peerReadAt.set(data.conversationId, data.readAt);
          if (activeConvId === data.conversationId) renderMessages(false);
        }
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
      if (activeConvId) {
        const c = conversations.find((x) => x.id === activeConvId);
        if (c?.peer) {
          activePeer = c.peer;
          renderAvatar($("peer-avatar"), activePeer, true);
          $("peer-name").textContent = activePeer.nickname;
          updateHeaderStatus();
          updateHeaderTransport();
        }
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

  function setPeerTyping(convId, active) {
    clearTimeout(typingPeers.get(convId));
    if (active) {
      typingPeers.set(convId, setTimeout(() => {
        typingPeers.delete(convId);
        if (activeConvId === convId) updateTypingUI();
        renderSidebar();
      }, 4500));
    } else {
      typingPeers.delete(convId);
    }
    if (activeConvId === convId) updateTypingUI();
    renderSidebar();
  }

  function updateTypingUI() {
    const on = typingPeers.has(activeConvId);
    $("typing-indicator").hidden = !on;
    updateHeaderStatus();
    if (on) scrollToBottom();
  }

  async function ingestIncomingMessage(msg, isP2P) {
    await ensureConvInList(msg.conversationId);
    let list = messagesByConv.get(msg.conversationId);
    if (list) {
      const idx = list.findIndex((m) => m.id === msg.id);
      if (idx >= 0) list[idx] = msg;
      else list.push(msg);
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
      renderMessages(true);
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
      if (conv?.peer?.publicKeyJwk) {
        target.payload = await decryptEnvelope(target, conv.peer.publicKeyJwk);
      }
    } else if (action === "delete") {
      target.deleted = true;
      target.iv = "";
      target.ciphertext = "";
      target.mediaId = "";
      target.payload = { kind: target.kind, text: "" };
    } else if (action === "react") {
      toggleLocalReaction(target, upd.emoji, false);
    }
    await DB.saveP2PMessage(stripTransient(target)).catch(() => {});
    if (activeConvId === conversationId) renderMessages(false);
    renderSidebar();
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
    const title = conv.peer?.nickname || "MApp";
    const body = previewText(msg);
    try {
      new Notification(title, { body, icon: "/static/icon-192.png", tag: conv.id });
    } catch {}
  }

  // --- Sidebar Rendering ---
  function previewText(msg) {
    if (!msg) return "";
    if (msg.deleted) return I18N.t("deletedMessage");
    const p = msg.payload;
    if (!p) return "🔒 Encrypted message";
    if (p.kind === "voice") return "🎙️ " + (p.transcript ? p.transcript : I18N.t("voiceNote"));
    if (p.kind === "image") return "🖼️ " + (p.caption || I18N.t("photo"));
    if (p.kind === "video") return "🎬 " + (p.caption || I18N.t("video"));
    if (p.kind === "file") return "📎 " + (p.fileName || I18N.t("file"));
    return p.text || "";
  }

  function renderSidebar() {
    const q = searchQuery.trim().toLowerCase();
    // Unread total
    const unreadSum = conversations.reduce((s, c) => s + (c.unreadCount || 0), 0);
    $("total-unread").textContent = String(unreadSum);
    $("total-unread").hidden = unreadSum === 0;
    $("contacts-count").textContent = String(contacts.length);

    // Chat list
    const chatList = $("chat-list");
    chatList.innerHTML = "";
    const filteredConvs = conversations.filter((c) => {
      if (!q) return true;
      const p = c.peer;
      return (p?.nickname || "").toLowerCase().includes(q) ||
        (p?.handle || "").toLowerCase().includes(q) ||
        previewText(c.lastMessage).toLowerCase().includes(q);
    });
    if (!filteredConvs.length) {
      chatList.innerHTML = `<div class="list-empty">${escapeHtml(I18N.t("noChats"))}</div>`;
    }
    for (const c of filteredConvs) {
      const p = c.peer || { id: c.id, nickname: c.title || "Chat" };
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "conv-item" + (c.id === activeConvId ? " active" : "");
      const isTyping = typingPeers.has(c.id);
      const prev = isTyping ? I18N.t("typing") : (previewText(c.lastMessage) || (p.bio || "@" + p.handle));
      const tpBadge = c.lastMessage?.transport === "p2p" ? "⚡ " : "";
      btn.innerHTML = `
        <div class="avatar md"></div>
        <div class="conv-body">
          <div class="conv-top">
            <div class="conv-title-wrap">
              <span class="conv-name">${escapeHtml(p.nickname)}</span>
              ${p.isDemo ? '<span class="demo-tag">Demo</span>' : ""}
            </div>
            <span class="conv-time">${fmtClock(c.lastMessage?.createdAt || c.updatedAt)}</span>
          </div>
          <div class="conv-bottom">
            <span class="conv-preview ${isTyping ? "typing" : ""}">${isTyping ? escapeHtml(prev) : escapeHtml(tpBadge + prev)}</span>
            ${c.unreadCount > 0 ? `<span class="badge">${c.unreadCount}</span>` : ""}
          </div>
        </div>`;
      renderAvatar(btn.querySelector(".avatar"), p, true);
      btn.addEventListener("click", () => openConversation(c.id));
      chatList.appendChild(btn);
    }

    // Contacts list
    const contactList = $("contact-list");
    contactList.innerHTML = "";
    const filteredContacts = contacts.filter((p) => {
      if (!q) return true;
      return (p.nickname || "").toLowerCase().includes(q) ||
        (p.handle || "").toLowerCase().includes(q) ||
        (p.bio || "").toLowerCase().includes(q);
    });
    for (const p of filteredContacts) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "conv-item";
      btn.innerHTML = `
        <div class="avatar md"></div>
        <div class="conv-body">
          <div class="conv-top">
            <div class="conv-title-wrap">
              <span class="conv-name">${escapeHtml(p.nickname)}</span>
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
      contactList.appendChild(btn);
    }
  }

  document.querySelectorAll(".side-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      sideTab = btn.dataset.sideTab;
      document.querySelectorAll(".side-tab").forEach((b) => {
        const on = b.dataset.sideTab === sideTab;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      });
      $("chat-list").hidden = sideTab !== "chats";
      $("contact-list").hidden = sideTab !== "contacts";
    });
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
      // Switch to chats tab
      sideTab = "chats";
      document.querySelector('[data-side-tab="chats"]').click();
      await openConversation(conv.id);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function openConversation(convId) {
    const conv = conversations.find((c) => c.id === convId);
    if (!conv || !conv.peer) return;
    activeConvId = conv.id;
    activePeer = conv.peer;
    clearComposerContext();
    hideAISparkBar();
    setEmojiOpen(false);

    $("empty-state").hidden = true;
    $("active-chat").hidden = false;
    $("app-view").classList.add("in-chat");

    renderAvatar($("peer-avatar"), activePeer, true);
    $("peer-name").textContent = activePeer.nickname;
    $("peer-demo-tag").hidden = !activePeer.isDemo;
    updateHeaderStatus();
    updateHeaderTransport();

    // Ask notification permission softly once user opens a chat
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }

    // Attempt Direct P2P WebRTC connection when chatting with an online non-demo peer!
    if (!activePeer.isDemo && activePeer.online) {
      P2P.ensureConnection(activePeer.id, activeConvId);
    }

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
        m.payload = await decryptEnvelope(m, activePeer.publicKeyJwk);
      }
      messagesByConv.set(convId, merged);
      if (merged.length) conv.lastMessage = merged[merged.length - 1];
      conv.unreadCount = 0;
      renderMessages(true);
      renderSidebar();
      markCurrentRead();
    } catch (err) {
      showToast(err.message);
    }
  }

  function markCurrentRead() {
    if (!activeConvId) return;
    const conv = conversations.find((c) => c.id === activeConvId);
    if (conv) conv.unreadCount = 0;
    const ts = new Date().toISOString();
    if (activePeer && P2P.isDirect(activePeer.id)) {
      P2P.sendPacket(activePeer.id, { type: "read", data: { conversationId: activeConvId, readAt: ts } });
    }
    api(`/api/conversations/${encodeURIComponent(activeConvId)}/read`, { method: "POST" }).catch(() => {});
  }

  $("btn-back").addEventListener("click", () => {
    $("app-view").classList.remove("in-chat");
  });

  function updateHeaderStatus() {
    if (!activePeer) return;
    const el = $("peer-status");
    if (typingPeers.has(activeConvId)) {
      el.textContent = I18N.t("typing");
      el.className = "peer-status online";
      return;
    }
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
    if (!activePeer) return;
    const pill = $("btn-transport-pill");
    const lbl = $("tp-label");
    if (activePeer.isDemo) {
      pill.className = "transport-pill demo";
      lbl.textContent = I18N.t("demoMode");
      return;
    }
    const st = P2P.getState(activePeer.id);
    if (st === "direct") {
      pill.className = "transport-pill direct";
      lbl.textContent = "⚡ " + I18N.t("p2pDirect");
    } else if (st === "connecting" && activePeer.online) {
      pill.className = "transport-pill connecting";
      lbl.textContent = I18N.t("p2pConnecting");
    } else {
      pill.className = "transport-pill relay";
      lbl.textContent = I18N.t("relayMode");
    }
  }

  // --- Rendering Messages ---
  function renderMessages(scrollBottom) {
    const listEl = $("messages-list");
    listEl.innerHTML = "";
    const msgs = messagesByConv.get(activeConvId) || [];
    const readCutoff = peerReadAt.get(activeConvId);
    let lastDay = "";

    for (const m of msgs) {
      const dayKey = new Date(m.createdAt).toDateString();
      if (dayKey !== lastDay) {
        lastDay = dayKey;
        const sep = document.createElement("div");
        sep.className = "date-sep";
        sep.textContent = fmtDateSep(m.createdAt);
        listEl.appendChild(sep);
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
      const bubble = document.createElement("div");
      bubble.className = "msg-bubble" + (m.deleted ? " deleted" : "");

      if (m.deleted) {
        bubble.textContent = I18N.t("deletedMessage");
      } else {
        const p = m.payload || { kind: m.kind, text: "" };
        // Reply quote
        const replyId = p.replyTo || m.replyTo;
        if (replyId) {
          const ref = msgs.find((x) => x.id === replyId);
          if (ref) {
            const q = document.createElement("button");
            q.type = "button";
            q.className = "msg-reply-quote";
            q.innerHTML = `<strong>${escapeHtml(ref.senderId === me.id ? me.nickname : activePeer.nickname)}</strong><span>${escapeHtml(previewText(ref))}</span>`;
            q.addEventListener("click", () => jumpToMessage(ref.id));
            bubble.appendChild(q);
          }
        }

        if (p.kind === "image" && m.mediaId) {
          const img = document.createElement("img");
          img.className = "msg-img";
          img.alt = p.caption || p.fileName || "Photo";
          bubble.appendChild(img);
          resolveMediaUrl(m, activePeer.publicKeyJwk).then((url) => {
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
        } else if (p.kind === "video" && m.mediaId) {
          const vid = document.createElement("video");
          vid.className = "msg-video";
          vid.controls = true;
          vid.playsInline = true;
          bubble.appendChild(vid);
          resolveMediaUrl(m, activePeer.publicKeyJwk).then((url) => {
            if (url) vid.src = url;
          });
          if (p.caption) {
            const cap = document.createElement("div");
            cap.className = "msg-caption";
            cap.innerHTML = formatRichText(p.caption);
            bubble.appendChild(cap);
          }
        } else if (p.kind === "voice" && m.mediaId) {
          bubble.appendChild(buildVoicePlayer(m, p));
        } else if (p.kind === "file" && m.mediaId) {
          bubble.appendChild(buildFileCard(m, p));
        } else {
          const txt = document.createElement("div");
          txt.className = "msg-text";
          txt.innerHTML = formatRichText(p.text || "");
          bubble.appendChild(txt);
        }

        // Metadata footer
        const meta = document.createElement("div");
        meta.className = "msg-meta";
        const isRead = mine && readCutoff && new Date(m.createdAt) <= new Date(readCutoff);
        const tpIcon = m.transport === "p2p"
          ? `<span class="msg-tp-ico" title="Sent Direct P2P (bypassed controller)">⚡</span>`
          : `<span class="msg-tp-ico" title="Encrypted Relay">🔒</span>`;
        meta.innerHTML = `
          ${m.editedAt ? `<span>${escapeHtml(I18N.t("edited"))}</span>` : ""}
          <span>${fmtClock(m.createdAt)}</span>
          ${tpIcon}
          ${mine ? `<span class="msg-ticks ${isRead ? "read" : ""}">${isRead ? "✓✓" : "✓"}</span>` : ""}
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

      listEl.appendChild(row);
    }

    if (scrollBottom) scrollToBottom();
  }

  function buildVoicePlayer(msg, p) {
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
        const url = await resolveMediaUrl(msg, activePeer.publicKeyJwk);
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
          const url = await resolveMediaUrl(msg, activePeer.publicKeyJwk);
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

  function buildFileCard(msg, p) {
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
      const url = await resolveMediaUrl(msg, activePeer.publicKeyJwk);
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

  function scrollToBottom() {
    const sc = $("messages-scroll");
    if (sc) sc.scrollTop = sc.scrollHeight;
  }

  function openLightbox(url, filename) {
    $("lightbox-img").src = url;
    const dl = $("lightbox-download");
    dl.href = url;
    dl.download = filename || "image.png";
    $("lightbox-dialog").showModal();
  }

  // --- Sending Messages (P2P Direct first, Encrypted Relay fallback!) ---
  async function sendEncryptedPayload(payload, mediaBlob = null) {
    if (!activeConvId || !activePeer) return;
    if (!activePeer.publicKeyJwk) {
      showToast("Waiting for contact's E2EE public key (they need to sign in once).");
      return;
    }

    const key = await CRYPTO.deriveConversationKey(myPrivKey, activePeer.publicKeyJwk, activeConvId);
    const useDirectP2P = !activePeer.isDemo && P2P.isDirect(activePeer.id);

    let mediaId = "";
    let mediaIv = "";
    let mediaMime = payload.mime || "";
    let mediaSize = payload.fileSize || 0;

    if (mediaBlob) {
      const plainBuf = await mediaBlob.arrayBuffer();
      mediaSize = plainBuf.byteLength;
      payload.fileSize = mediaSize;
      const encMedia = await CRYPTO.encryptMedia(key, activeConvId, plainBuf);
      mediaIv = encMedia.iv;

      if (useDirectP2P) {
        // Bypass Go controller completely! Send encrypted media chunks directly via WebRTC DataChannel.
        mediaId = newClientId();
        await DB.saveMedia(mediaId, mediaBlob, mediaMime).catch(() => {});
        const ok = await P2P.sendMediaBlob(activePeer.id, mediaId, encMedia.bytes);
        if (!ok) {
          // Fallback to relay upload if DataChannel dropped mid-transfer
          const up = await api(`/api/conversations/${encodeURIComponent(activeConvId)}/media`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: encMedia.bytes,
          });
          mediaId = up.mediaId;
          await DB.saveMedia(mediaId, mediaBlob, mediaMime).catch(() => {});
        }
      } else {
        const up = await api(`/api/conversations/${encodeURIComponent(activeConvId)}/media`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: encMedia.bytes,
        });
        mediaId = up.mediaId;
        await DB.saveMedia(mediaId, mediaBlob, mediaMime).catch(() => {});
      }
    }

    const { iv, ciphertext } = await CRYPTO.encryptJSON(key, activeConvId, payload);

    if (useDirectP2P) {
      const msg = {
        id: newClientId(),
        conversationId: activeConvId,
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
        replyTo: payload.replyTo || "",
        transport: "p2p",
        createdAt: new Date().toISOString(),
        reactions: [],
        payload,
      };
      if (P2P.sendPacket(activePeer.id, { type: "msg", data: stripTransient(msg) })) {
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        await ingestIncomingMessage(msg, true);
        return;
      }
    }

    // Encrypted relay fallback (or chatting with virtual Go Demo user)
    const res = await api(`/api/conversations/${encodeURIComponent(activeConvId)}/messages`, {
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
        replyTo: payload.replyTo || "",
      }),
    });
    const saved = res.message;
    saved.payload = payload;
    await ingestIncomingMessage(saved, false);
  }

  async function submitTextComposer() {
    const input = $("msg-input");
    const text = input.value.trim();
    if (!text || !activeConvId || !activePeer) return;
    input.value = "";
    autoResizeInput();
    updateSendButtonMode();
    sendTypingSignal(false);

    if (editingMsg) {
      const target = editingMsg;
      clearComposerContext();
      await saveEdit(target, text);
      return;
    }

    const payload = {
      kind: "text",
      text,
      replyTo: replyToMsg ? replyToMsg.id : "",
    };
    clearComposerContext();
    try {
      await sendEncryptedPayload(payload);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function saveEdit(msg, newText) {
    try {
      const key = await CRYPTO.deriveConversationKey(myPrivKey, activePeer.publicKeyJwk, activeConvId);
      const nextPayload = Object.assign({}, msg.payload || { kind: "text" }, { text: newText });
      const { iv, ciphertext } = await CRYPTO.encryptJSON(key, activeConvId, nextPayload);
      if (msg.transport === "p2p") {
        msg.iv = iv;
        msg.ciphertext = ciphertext;
        msg.editedAt = new Date().toISOString();
        msg.payload = nextPayload;
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        P2P.sendPacket(activePeer.id, {
          type: "msgUpdate",
          data: { conversationId: activeConvId, messageId: msg.id, action: "edit", iv, ciphertext, editedAt: msg.editedAt },
        });
        renderMessages(false);
        renderSidebar();
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(activeConvId)}/messages/${encodeURIComponent(msg.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ iv, ciphertext }),
        });
        res.message.payload = nextPayload;
        const list = messagesByConv.get(activeConvId) || [];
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
    try {
      if (msg.transport === "p2p") {
        msg.deleted = true;
        msg.iv = "";
        msg.ciphertext = "";
        msg.mediaId = "";
        msg.payload = { kind: msg.kind, text: "" };
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        P2P.sendPacket(activePeer.id, {
          type: "msgUpdate",
          data: { conversationId: activeConvId, messageId: msg.id, action: "delete" },
        });
        renderMessages(false);
        renderSidebar();
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(activeConvId)}/messages/${encodeURIComponent(msg.id)}`, {
          method: "DELETE",
        });
        const list = messagesByConv.get(activeConvId) || [];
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
    try {
      if (msg.transport === "p2p") {
        toggleLocalReaction(msg, emoji, true);
        await DB.saveP2PMessage(stripTransient(msg)).catch(() => {});
        P2P.sendPacket(activePeer.id, {
          type: "msgUpdate",
          data: { conversationId: activeConvId, messageId: msg.id, action: "react", emoji },
        });
        renderMessages(false);
      } else {
        const res = await api(`/api/conversations/${encodeURIComponent(activeConvId)}/messages/${encodeURIComponent(msg.id)}/react`, {
          method: "POST",
          body: JSON.stringify({ emoji }),
        });
        res.message.payload = msg.payload;
        const list = messagesByConv.get(activeConvId) || [];
        const i = list.findIndex((x) => x.id === msg.id);
        if (i >= 0) list[i] = res.message;
        renderMessages(false);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  // --- Reply / Edit Context Bar ---
  function startReply(msg) {
    editingMsg = null;
    replyToMsg = msg;
    $("ctx-title").textContent = `${I18N.t("replyingTo")} ${msg.senderId === me.id ? me.nickname : activePeer.nickname}`;
    $("ctx-preview").textContent = previewText(msg);
    $("composer-context").hidden = false;
    $("msg-input").focus();
  }

  function startEdit(msg) {
    replyToMsg = null;
    editingMsg = msg;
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
    editingMsg = null;
    $("composer-context").hidden = true;
  }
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
  }

  function sendTypingSignal(active) {
    if (!activeConvId || !activePeer || activePeer.isDemo) return;
    if (active === typingActive) return;
    typingActive = active;
    if (P2P.isDirect(activePeer.id)) {
      P2P.sendPacket(activePeer.id, { type: "typing", data: { conversationId: activeConvId, active } });
    } else {
      wsSend({ type: "typing", data: { conversationId: activeConvId, active } });
    }
  }

  msgInput.addEventListener("input", () => {
    autoResizeInput();
    updateSendButtonMode();
    if (msgInput.value.trim()) {
      sendTypingSignal(true);
      clearTimeout(typingSentTimer);
      typingSentTimer = setTimeout(() => sendTypingSignal(false), 2600);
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

  // Paste image directly from clipboard!
  msgInput.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) {
          e.preventDefault();
          handleFileSend(f);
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

  // --- Curated Emoji Picker ---
  function initEmojiPicker() {
    const catsEl = $("emoji-cats");
    catsEl.innerHTML = "";
    EMOJI_CATS.forEach((c, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emoji-cat-btn" + (i === activeEmojiCat ? " active" : "");
      b.textContent = c.icon;
      b.addEventListener("click", () => {
        activeEmojiCat = i;
        renderEmojiGrid();
      });
      catsEl.appendChild(b);
    });
    renderEmojiGrid();
  }

  function renderEmojiGrid() {
    document.querySelectorAll(".emoji-cat-btn").forEach((b, i) => b.classList.toggle("active", i === activeEmojiCat));
    const grid = $("emoji-grid");
    grid.innerHTML = "";
    for (const em of EMOJI_CATS[activeEmojiCat].list) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emoji-btn";
      b.textContent = em;
      b.addEventListener("click", () => {
        const start = msgInput.selectionStart ?? msgInput.value.length;
        const end = msgInput.selectionEnd ?? msgInput.value.length;
        msgInput.value = msgInput.value.slice(0, start) + em + msgInput.value.slice(end);
        msgInput.selectionStart = msgInput.selectionEnd = start + em.length;
        autoResizeInput();
        updateSendButtonMode();
        msgInput.focus();
      });
      grid.appendChild(b);
    }
  }

  function setEmojiOpen(open) {
    $("emoji-picker").hidden = !open;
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

  // --- File Attachments + Drag & Drop (No animated GIFs) ---
  $("btn-attach").addEventListener("click", () => $("file-input").click());
  $("file-input").addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f) handleFileSend(f);
  });

  async function handleFileSend(file, caption = "") {
    if (!activeConvId || !activePeer) return;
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
    if (files?.length) {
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
    if (!activeConvId || !activePeer) return;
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
      await sendEncryptedPayload({
        kind: "voice",
        fileName: `voice.${ext}`,
        mime: type,
        durationMs: Math.round(ms),
        transcript: liveTranscript,
        replyTo: replyToMsg ? replyToMsg.id : "",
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
    closeCameraModal();
    await sendEncryptedPayload({
      kind,
      caption,
      fileName: `capture.${ext}`,
      mime: blob.type || (kind === "video" ? "video/webm" : "image/jpeg"),
      replyTo: replyToMsg ? replyToMsg.id : "",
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

  // --- Security & P2P Transport Inspector Modal ---
  $("btn-transport-pill").addEventListener("click", openSecurityModal);
  $("btn-retry-p2p").addEventListener("click", async () => {
    if (!activePeer || activePeer.isDemo) return;
    await P2P.ensureConnection(activePeer.id, activeConvId, true);
    showToast(I18N.t("p2pConnecting"));
    setTimeout(refreshSecurityStats, 800);
  });

  async function openSecurityModal() {
    if (!activePeer) return;
    await refreshSecurityStats();
    const sn = await CRYPTO.safetyNumber(myPubJwk, activePeer.publicKeyJwk);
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
    if (!activePeer) return;
    const badge = $("sec-transport-badge");
    const desc = $("sec-transport-desc");
    const retryBtn = $("btn-retry-p2p");
    const iceGrid = $("sec-ice-grid");

    if (activePeer.isDemo) {
      badge.className = "pill pill-e2ee";
      badge.textContent = I18N.t("demoMode");
      desc.textContent = I18N.t("transportDemo");
      iceGrid.hidden = true;
      retryBtn.hidden = true;
      return;
    }
    iceGrid.hidden = false;
    retryBtn.hidden = !activePeer.online;
    const st = await P2P.getConnectionStats(activePeer.id);
    if (st.state === "direct") {
      badge.className = "pill pill-p2p";
      badge.textContent = "⚡ " + I18N.t("p2pDirect");
      desc.textContent = I18N.t("transportBypass");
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
  $("btn-my-profile").addEventListener("click", () => {
    if (!me) return;
    renderAvatar($("prof-avatar"), me, false);
    $("prof-nick").value = me.nickname || "";
    $("prof-bio").value = me.bio || "";
    $("btn-prof-photo-del").hidden = !me.hasPhoto;
    showErr($("prof-error"), "");
    $("profile-dialog").showModal();
  });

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
      $("profile-dialog").close();
    } catch (err) {
      showErr($("prof-error"), err.message);
    }
  });

  // --- 1:1 WebRTC Audio & Video Calls (Direct P2P + Demo Loopback Test) ---
  $("btn-call-audio").addEventListener("click", () => startCall("audio"));
  $("btn-call-video").addEventListener("click", () => startCall("video"));
  $("btn-call-accept").addEventListener("click", acceptIncomingCall);
  $("btn-call-decline").addEventListener("click", declineIncomingCall);
  $("btn-call-hangup").addEventListener("click", () => endCall(true));
  $("btn-call-mute").addEventListener("click", toggleCallMute);
  $("btn-call-cam").addEventListener("click", toggleCallCam);
  $("btn-call-screen").addEventListener("click", toggleScreenShare);

  async function startCall(kind) {
    if (!activePeer || callState) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: kind === "video" ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
    } catch {
      showToast(I18N.t("errMediaDenied"));
      return;
    }

    // Demo loopback test so user can verify audio/video right away with Nova!
    if (activePeer.isDemo) {
      callState = { peerId: activePeer.id, peer: activePeer, kind, demo: true, local: stream, startedAt: Date.now(), muted: false, camOff: false };
      showCallOverlay(I18N.t("callDemoLoopback"));
      $("call-local").srcObject = stream;
      $("call-remote").srcObject = stream;
      $("call-remote").muted = true; // prevent audio feedback on single device
      $("call-audio-stage").hidden = kind === "video";
      startCallClock();
      return;
    }

    if (!activePeer.online) {
      stream.getTracks().forEach((t) => t.stop());
      showToast(`${activePeer.nickname} is offline`);
      return;
    }

    const pc = new RTCPeerConnection(P2P.ICE_CONFIG);
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    callState = { peerId: activePeer.id, peer: activePeer, kind, pc, local: stream, pendingIce: [], startedAt: null, muted: false, camOff: false };
    bindCallPC(pc, activePeer.id);
    showCallOverlay(I18N.t("callCalling"));
    $("call-local").srcObject = stream;
    $("call-audio-stage").hidden = kind === "video";

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      wsSend({ type: "callInvite", data: { to: activePeer.id, kind, sdp: pc.localDescription } });
    } catch {
      endCall(true);
    }
  }

  function bindCallPC(pc, peerId) {
    pc.onicecandidate = (e) => {
      if (e.candidate) wsSend({ type: "callIce", data: { to: peerId, candidate: e.candidate } });
    };
    pc.ontrack = (e) => {
      const remote = $("call-remote");
      remote.muted = false;
      remote.srcObject = e.streams[0];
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
        callState = { peerId: from, peer, kind: data.kind === "video" ? "video" : "audio", offer: data.sdp, pendingIce: [], incoming: true };
        renderAvatar($("ring-avatar"), peer, false);
        $("ring-name").textContent = peer.nickname;
        $("ring-kind").textContent = I18N.t(callState.kind === "video" ? "callIncomingVideo" : "callIncomingAudio");
        $("incoming-call-dialog").showModal();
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
          endCall(false);
          showToast(type === "callBusy" ? "Peer is busy or offline" : "Call ended");
        }
        break;
      }
    }
  }

  async function acceptIncomingCall() {
    if (!callState?.incoming) return;
    $("incoming-call-dialog").close();
    const { peerId, peer, kind, offer, pendingIce } = callState;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === "video" });
    } catch {
      wsSend({ type: "callDecline", data: { to: peerId } });
      endCall(false);
      showToast(I18N.t("errMediaDenied"));
      return;
    }
    const pc = new RTCPeerConnection(P2P.ICE_CONFIG);
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    callState = { peerId, peer, kind, pc, local: stream, pendingIce, startedAt: null, muted: false, camOff: false };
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
    $("incoming-call-dialog").close();
    if (callState?.peerId) wsSend({ type: "callDecline", data: { to: callState.peerId } });
    callState = null;
  }

  function showCallOverlay(statusText) {
    $("call-peer-name").textContent = callState.peer.nickname;
    $("call-status").textContent = statusText;
    $("call-timer").textContent = "00:00";
    renderAvatar($("call-peer-avatar"), callState.peer, false);
    $("btn-call-cam").hidden = callState.kind !== "video";
    $("btn-call-screen").hidden = callState.kind !== "video" || !navigator.mediaDevices?.getDisplayMedia;
    $("call-local").hidden = callState.kind !== "video";
    $("call-overlay").hidden = false;
  }

  function startCallClock() {
    if (!callState) return;
    clearInterval(callState.clock);
    callState.clock = setInterval(() => {
      if (!callState?.startedAt) return;
      const s = Math.floor((Date.now() - callState.startedAt) / 1000);
      $("call-timer").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    }, 500);
  }

  function toggleCallMute() {
    if (!callState?.local) return;
    callState.muted = !callState.muted;
    callState.local.getAudioTracks().forEach((t) => { t.enabled = !callState.muted; });
    $("btn-call-mute").classList.toggle("off", callState.muted);
  }

  function toggleCallCam() {
    if (!callState?.local) return;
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

  function endCall(notifyPeer) {
    if ($("incoming-call-dialog").open) $("incoming-call-dialog").close();
    if (!callState) return;
    clearInterval(callState.clock);
    if (notifyPeer && !callState.demo && callState.peerId) {
      wsSend({ type: "callHangup", data: { to: callState.peerId } });
    }
    try { callState.pc?.close(); } catch {}
    callState.local?.getTracks().forEach((t) => t.stop());
    $("call-remote").srcObject = null;
    $("call-local").srcObject = null;
    $("call-overlay").hidden = true;
    $("btn-call-mute").classList.remove("off");
    $("btn-call-cam").classList.remove("off");
    callState = null;
  }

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
    const msgs = (messagesByConv.get(activeConvId) || []).filter((m) => !m.deleted);
    return msgs.slice(-limit).map((m) => {
      const sender = m.senderId === me.id ? me.nickname : (activePeer?.nickname || "Contact");
      const p = m.payload || {};
      let text = "";
      if (p.kind === "voice") text = p.transcript ? `[Voice note transcript]: ${p.transcript}` : "[Voice note]";
      else if (p.kind === "image") text = p.caption ? `[Photo]: ${p.caption}` : "[Photo]";
      else if (p.kind === "video") text = p.caption ? `[Video]: ${p.caption}` : "[Video]";
      else if (p.kind === "file") text = `[File: ${p.fileName || "attachment"}]` + (p.caption ? ` ${p.caption}` : "");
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

  function openAISettingsModal() {
    const st = AI.loadSettings();
    $("ai-enabled").checked = !!st.enabled;
    $("ai-autosuggest").checked = !!st.autoSuggest;
    $("ai-mode").value = st.mode || "direct";
    $("ai-url").value = st.baseUrl || "http://127.0.0.1:8080/v1";
    $("ai-model").value = st.model || AI.DEFAULT_MODEL;
    $("ai-key").value = st.apiKey || "";
    $("ai-direct-fields").hidden = $("ai-mode").value === "controller";
    showErr($("ai-test-err"), "");
    showErr($("ai-test-ok"), "");
    $("ai-settings-dialog").showModal();
  }

  $("btn-ai-settings").addEventListener("click", openAISettingsModal);

  $("ai-mode").addEventListener("change", () => {
    $("ai-direct-fields").hidden = $("ai-mode").value === "controller";
  });

  document.querySelectorAll("[data-ai-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = AI.PRESETS[btn.dataset.aiPreset];
      if (!p) return;
      $("ai-enabled").checked = true;
      $("ai-mode").value = p.mode;
      if (p.baseUrl) $("ai-url").value = p.baseUrl;
      if (p.model) $("ai-model").value = p.model;
      $("ai-direct-fields").hidden = p.mode === "controller";
      showErr($("ai-test-err"), "");
      showErr($("ai-test-ok"), "");
    });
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
    AI.saveSettings({
      enabled: $("ai-enabled").checked,
      autoSuggest: $("ai-autosuggest").checked,
      mode: $("ai-mode").value,
      baseUrl: $("ai-url").value.trim() || "http://127.0.0.1:8080/v1",
      model: $("ai-model").value.trim() || AI.DEFAULT_MODEL,
      apiKey: $("ai-key").value.trim(),
    });
    paintAIButtons();
    $("ai-settings-dialog").close();
    showToast("Local AI settings saved ✨");
  });

  async function triggerAICompose(forcedMode = "") {
    if (!activeConvId || !activePeer) return;
    const st = AI.loadSettings();
    if (!st.enabled) {
      openAISettingsModal();
      return;
    }
    const draft = msgInput.value.trim();
    const mode = forcedMode || (draft ? "complete" : "suggest");
    lastAIMode = mode;

    $("ai-spark-bar").hidden = false;
    $("ai-spark-status").textContent = "✨ " + I18N.t("aiProposing");
    $("ai-chips").innerHTML = "";
    $("ai-completion-box").hidden = true;
    $("btn-ai-compose").classList.add("loading");

    try {
      const res = await AI.assist(mode, {
        turns: gatherConversationTurns(24),
        draft,
        lang: I18N.getLang(),
        selfName: me.nickname,
        peerName: activePeer.nickname,
      });
      const routeTag = res.route === "local" ? "Local" : "Controller";
      $("ai-spark-status").textContent = `✨ ${res.model || st.model} · ${(res.elapsedMs / 1000).toFixed(1)}s · ${routeTag}`;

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
      showToast("PocketAI: " + err.message);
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
    if (!activeConvId || !activePeer) return;
    const st = AI.loadSettings();
    if (!st.enabled) {
      openAISettingsModal();
      return;
    }
    const dlg = $("ai-summary-dialog");
    if (!dlg.open) dlg.showModal();
    $("ai-summary-meta").innerHTML = `<span class="pill pill-p2p">✨ ${escapeHtml(st.model)}</span>`;
    $("ai-summary-body").textContent = I18N.t("aiSummarizing");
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
        peerName: activePeer.nickname,
      });
      lastSummaryText = res.text || "";
      $("ai-summary-meta").innerHTML = `
        <span class="pill pill-p2p">✨ ${escapeHtml(res.model || st.model)}</span>
        <span class="pill">${(res.elapsedMs / 1000).toFixed(1)}s</span>
        <span class="pill pill-e2ee">${res.route === "local" ? "On-Device / Local" : "Controller Local"}</span>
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

  // --- Init ---
  initPWA();
  initEmojiPicker();
  paintAIButtons();
  boot();
})();
