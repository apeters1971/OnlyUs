(() => {
  const $ = (id) => document.getElementById(id);
  let state = { users: [], online: {}, settings: {}, stats: {} };
  let selectedId = "";
  let ws = null;

  async function api(path, opts = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
    const res = await fetch(path, Object.assign({ credentials: "same-origin" }, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  function showMsg(el, text) {
    el.textContent = text || "";
    el.hidden = !text;
  }

  function esc(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function loadState() {
    try {
      state = await api("/api/controller/state");
      $("gate").hidden = true;
      $("dash").hidden = false;
      paintAll();
      connectWS();
    } catch {
      $("gate").hidden = false;
      $("dash").hidden = true;
    }
  }

  function connectWS() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws/controller`);
    ws.onmessage = (e) => {
      try {
        const env = JSON.parse(e.data);
        if (env.type === "stats" && env.data) {
          state.stats = env.data;
          paintStats();
        } else if (env.type === "presence" || env.type === "usersChanged") {
          loadState();
        }
      } catch {}
    };
    ws.onclose = () => {
      ws = null;
      if (!$("dash").hidden) setTimeout(connectWS, 3000);
    };
  }

  function paintStats() {
    const s = state.stats || {};
    $("stat-users").textContent = String(s.users ?? state.users.length);
    $("stat-online").textContent = String(s.online ?? 0);
    $("stat-convs").textContent = String(s.conversations ?? 0);
    $("stat-msgs").textContent = String(s.messages ?? 0);
  }

  function paintAll() {
    paintStats();
    // Users table
    const tbody = $("users-body");
    tbody.innerHTML = "";
    for (const u of state.users) {
      const tr = document.createElement("tr");
      if (u.id === selectedId) tr.className = "selected";
      const isOn = u.isDemo || !!state.online?.[u.id];
      const verPill = u.isDemo || u.emailVerified
        ? ""
        : ' <span class="pill" style="background:rgba(245,158,11,0.18);color:#f59e0b">⏳ Unverified</span>';
      tr.innerHTML = `
        <td><strong>${esc(u.nickname)}</strong> ${u.isDemo ? '<span class="pill demo">Demo</span>' : ""}${verPill}</td>
        <td>@${esc(u.handle)}</td>
        <td>${esc(u.email)}</td>
        <td>${u.publicKeyJwk ? '<span class="pill ok">🔒 Ready</span>' : '<span class="pill">Pending</span>'}</td>
        <td>${isOn ? '<span class="pill ok">● Online</span>' : '<span class="muted">Offline</span>'}</td>
      `;
      tr.addEventListener("click", () => selectUser(u));
      tbody.appendChild(tr);
    }

    // Settings
    const st = state.settings || {};
    $("s-allow-reg").checked = !!st.allowRegistration;
    $("s-public-endpoint").checked = !!st.publicEndpoint;
    $("s-public-url").value = st.publicBaseUrl || "";
    $("s-smtp-host").value = st.smtpHost || "";
    $("s-smtp-port").value = String(st.smtpPort || 587);
    $("s-smtp-from").value = st.smtpFrom || "";
    $("s-smtp-user").value = st.smtpUser || "";
    $("s-smtp-tls").checked = !!st.smtpTls;
    const smtpPill = $("smtp-status");
    if (smtpPill) {
      smtpPill.textContent = st.smtpConfigured ? "Configured" : "Not configured";
      smtpPill.className = "pill" + (st.smtpConfigured ? " ok" : "");
    }
    $("s-demo-enabled").checked = !!st.demoEnabled;
    $("s-demo-name").value = st.demoName || "Nova · Demo";
    $("s-demo-bio").value = st.demoBio || "";
    $("s-ai-enabled").checked = !!st.aiEnabled;
    $("s-ai-url").value = st.aiBaseUrl || "http://127.0.0.1:8080/v1";
    $("s-ai-model").value = st.aiModel || "Ministral-3-3B-Instruct-2512";

    const wsEl = $("whisper-status");
    wsEl.textContent = state.serverTranscribe ? "Configured" : "Not set";
    wsEl.className = "pill" + (state.serverTranscribe ? " ok" : "");

    // Demo recipient dropdown
    const sel = $("demo-target");
    const prev = sel.value;
    sel.innerHTML = "";
    const realUsers = state.users.filter((u) => !u.isDemo);
    if (!realUsers.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No registered users yet";
      sel.appendChild(opt);
    } else {
      for (const u of realUsers) {
        const opt = document.createElement("option");
        opt.value = u.id;
        opt.textContent = `${u.nickname} (@${u.handle})${u.publicKeyJwk ? " 🔒" : " (pending key)"}`;
        sel.appendChild(opt);
      }
      if (prev) sel.value = prev;
    }
  }

  function resetUserForm() {
    selectedId = "";
    $("user-form-title").textContent = "Add User";
    $("u-id").value = "";
    $("u-nick").value = "";
    $("u-handle").value = "";
    $("u-email").value = "";
    $("u-bio").value = "";
    $("u-pw").value = "";
    $("u-pw").required = true;
    $("u-pw-hint").textContent = "(min 6 chars)";
    $("u-otp-wrap").hidden = false;
    $("u-otp").checked = true;
    if ($("btn-user-verify")) $("btn-user-verify").hidden = true;
    $("btn-user-del").disabled = true;
    showMsg($("user-error"), "");
    paintAll();
  }

  function selectUser(u) {
    selectedId = u.id;
    $("user-form-title").textContent = u.isDemo ? "Edit Demo Account" : "Edit User";
    $("u-id").value = u.id;
    $("u-nick").value = u.nickname;
    $("u-handle").value = u.handle;
    $("u-email").value = u.email;
    $("u-bio").value = u.bio || "";
    $("u-pw").value = "";
    $("u-pw").required = false;
    $("u-pw-hint").textContent = "(leave blank to keep)";
    $("u-otp-wrap").hidden = true;
    if ($("btn-user-verify")) $("btn-user-verify").hidden = !!(u.isDemo || u.emailVerified);
    $("btn-user-del").disabled = !!u.isDemo;
    showMsg($("user-error"), "");
    paintAll();
  }

  // Gate login
  $("gate-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg($("gate-error"), "");
    try {
      await api("/api/controller/login", { method: "POST", body: JSON.stringify({ secret: $("secret").value }) });
      $("secret").value = "";
      await loadState();
    } catch (err) {
      showMsg($("gate-error"), err.message);
    }
  });

  $("btn-logout").addEventListener("click", async () => {
    if (ws) { try { ws.close(); } catch {} ws = null; }
    await api("/api/controller/logout", { method: "POST" }).catch(() => {});
    $("dash").hidden = true;
    $("gate").hidden = false;
  });

  // Tabs
  document.querySelectorAll(".tab").forEach((t) => {
    t.addEventListener("click", () => {
      const name = t.dataset.tab;
      document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
      document.querySelectorAll(".panel").forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
    });
  });

  // User CRUD
  $("btn-user-new").addEventListener("click", resetUserForm);
  $("user-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg($("user-error"), "");
    const id = $("u-id").value;
    const body = {
      nickname: $("u-nick").value.trim(),
      handle: $("u-handle").value.trim(),
      email: $("u-email").value.trim(),
      bio: $("u-bio").value.trim(),
      password: $("u-pw").value,
      mustChangePassword: $("u-otp").checked,
    };
    try {
      if (id) {
        await api(`/api/controller/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) });
      } else {
        await api("/api/controller/users", { method: "POST", body: JSON.stringify(body) });
      }
      resetUserForm();
      await loadState();
    } catch (err) {
      showMsg($("user-error"), err.message);
    }
  });

  $("btn-user-verify")?.addEventListener("click", async () => {
    const id = $("u-id").value;
    if (!id) return;
    try {
      await api(`/api/controller/users/${encodeURIComponent(id)}/verify`, { method: "POST" });
      resetUserForm();
      await loadState();
    } catch (err) {
      showMsg($("user-error"), err.message);
    }
  });

  $("btn-user-del").addEventListener("click", async () => {
    const id = $("u-id").value;
    if (!id || !confirm("Delete this user and their conversations?")) return;
    try {
      await api(`/api/controller/users/${encodeURIComponent(id)}`, { method: "DELETE" });
      resetUserForm();
      await loadState();
    } catch (err) {
      showMsg($("user-error"), err.message);
    }
  });

  // Settings & Demo forms
  async function saveAllSettings(okEl) {
    const payload = {
      allowRegistration: $("s-allow-reg").checked,
      publicEndpoint: $("s-public-endpoint").checked,
      publicBaseUrl: $("s-public-url").value.trim(),
      smtpHost: $("s-smtp-host").value.trim(),
      smtpPort: Number($("s-smtp-port").value || 587),
      smtpFrom: $("s-smtp-from").value.trim(),
      smtpUser: $("s-smtp-user").value.trim(),
      smtpPass: $("s-smtp-pass").value.trim(),
      smtpTls: $("s-smtp-tls").checked,
      demoEnabled: $("s-demo-enabled").checked,
      demoName: $("s-demo-name").value.trim(),
      demoBio: $("s-demo-bio").value.trim(),
      aiEnabled: $("s-ai-enabled").checked,
      aiBaseUrl: $("s-ai-url").value.trim() || "http://127.0.0.1:8080/v1",
      aiModel: $("s-ai-model").value.trim() || "Ministral-3-3B-Instruct-2512",
      aiApiKey: $("s-ai-key").value.trim(),
    };
    const res = await api("/api/controller/settings", { method: "PATCH", body: JSON.stringify(payload) });
    state.settings = res.settings;
    $("s-ai-key").value = "";
    $("s-smtp-pass").value = "";
    showMsg(okEl, "Saved.");
    setTimeout(() => showMsg(okEl, ""), 2500);
    await loadState();
  }

  $("btn-smtp-test")?.addEventListener("click", async () => {
    showMsg($("set-ok"), "");
    showMsg($("set-err"), "");
    const to = prompt("Send test email to:", $("s-smtp-from").value.trim() || "");
    if (!to) return;
    try {
      const res = await api("/api/controller/smtp/test", {
        method: "POST",
        body: JSON.stringify({
          to: to.trim(),
          smtpHost: $("s-smtp-host").value.trim(),
          smtpPort: Number($("s-smtp-port").value || 587),
          smtpFrom: $("s-smtp-from").value.trim(),
          smtpUser: $("s-smtp-user").value.trim(),
          smtpPass: $("s-smtp-pass").value.trim(),
          smtpTls: $("s-smtp-tls").checked,
        }),
      });
      showMsg($("set-ok"), `Test email sent to ${res.sentTo}!`);
    } catch (err) {
      showMsg($("set-err"), err.message);
    }
  });

  $("btn-ai-ctrl-test").addEventListener("click", async () => {
    showMsg($("set-ok"), "");
    showMsg($("set-err"), "");
    try {
      const res = await api("/api/controller/ai/test", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: $("s-ai-url").value.trim(),
          model: $("s-ai-model").value.trim(),
          apiKey: $("s-ai-key").value.trim(),
        }),
      });
      const list = (res.models || []).slice(0, 4).join(", ") || "ready";
      showMsg($("set-ok"), `PocketAI reachable (${res.elapsedMs} ms) · Models: ${list}`);
    } catch (err) {
      showMsg($("set-err"), err.message);
    }
  });

  $("demo-settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await saveAllSettings($("demo-set-ok"));
  });
  $("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await saveAllSettings($("set-ok"));
  });

  $("demo-kind").addEventListener("change", () => {
    $("demo-text-wrap").hidden = $("demo-kind").value !== "text";
  });

  $("demo-send-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg($("demo-send-ok"), "");
    showMsg($("demo-send-err"), "");
    const userId = $("demo-target").value;
    const kind = $("demo-kind").value;
    const text = $("demo-text").value.trim();
    if (!userId) {
      showMsg($("demo-send-err"), "Select a user first.");
      return;
    }
    try {
      await api("/api/controller/demo/send", { method: "POST", body: JSON.stringify({ userId, kind, text }) });
      $("demo-text").value = "";
      showMsg($("demo-send-ok"), "Encrypted demo message sent!");
      setTimeout(() => showMsg($("demo-send-ok"), ""), 3000);
    } catch (err) {
      showMsg($("demo-send-err"), err.message);
    }
  });

  loadState();
})();
