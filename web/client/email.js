// OnlyUs Email Client Engine:
// - Google Identity Services (GIS) + Gmail REST API (https://gmail.googleapis.com/gmail/v1)
// - Microsoft MSAL.js + Microsoft Graph REST API (https://graph.microsoft.com/v1.0)
// - Native IMAP/SMTP via OnlyUs backend (/api/email/accounts/:id/messages)
// - Optional local IndexedDB email caching via window.MAPP_DB
window.MAPP_EMAIL = (() => {
  const loadedScripts = new Map();
  const gmailTokens = new Map(); // accountId -> { accessToken, expiresAt }
  const msalApps = new Map();    // clientId -> msal.PublicClientApplication

  function loadScript(src, globalCheck) {
    if (globalCheck && globalCheck()) return Promise.resolve();
    if (loadedScripts.has(src)) return loadedScripts.get(src);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => {
        loadedScripts.delete(src);
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(s);
    });
    loadedScripts.set(src, p);
    return p;
  }

  // --- Base64url decoder for Gmail MIME parts ---
  function decodeBase64Url(str) {
    if (!str) return "";
    try {
      const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
      const bin = atob(b64 + pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return "";
    }
  }

  function extractGmailBodies(payload) {
    let text = "";
    let html = "";
    function walk(part) {
      if (!part) return;
      const mime = (part.mimeType || "").toLowerCase();
      if (part.body?.data) {
        if (mime === "text/plain" && !text) text = decodeBase64Url(part.body.data);
        else if (mime === "text/html" && !html) html = decodeBase64Url(part.body.data);
      }
      if (Array.isArray(part.parts)) {
        for (const child of part.parts) walk(child);
      }
    }
    walk(payload);
    return { text, html };
  }

  // --- 1. Google Identity Services + Gmail REST API ---
  async function connectGmail(account) {
    const clientId = (account.oauthClientId || "").trim();
    if (!clientId) {
      throw new Error("Add your Google OAuth Client ID on this channel to sign in with Google Identity Services.");
    }
    await loadScript("https://accounts.google.com/gsi/client", () => !!(window.google && window.google.accounts && window.google.accounts.oauth2));
    return new Promise((resolve, reject) => {
      try {
        const tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: "https://www.googleapis.com/auth/gmail.readonly",
          hint: account.emailAddress || undefined,
          callback: (resp) => {
            if (resp.error) {
              reject(new Error(resp.error_description || resp.error));
              return;
            }
            const expiresIn = Number(resp.expires_in || 3500);
            gmailTokens.set(account.id, {
              accessToken: resp.access_token,
              expiresAt: Date.now() + expiresIn * 1000 - 30000,
            });
            resolve(resp.access_token);
          },
          error_callback: (err) => {
            reject(new Error(err?.message || "Google sign-in popup was closed or blocked"));
          },
        });
        tokenClient.requestAccessToken({ prompt: "" });
      } catch (err) {
        reject(err);
      }
    });
  }

  function hasGmailToken(accountId) {
    const t = gmailTokens.get(accountId);
    return !!(t && t.accessToken && t.expiresAt > Date.now());
  }

  async function fetchGmailMessages(account, { interactive = false, maxResults = 25 } = {}) {
    let entry = gmailTokens.get(account.id);
    if (!entry || entry.expiresAt <= Date.now()) {
      if (!interactive) {
        throw new Error("SIGN_IN_REQUIRED");
      }
      await connectGmail(account);
      entry = gmailTokens.get(account.id);
    }
    const headers = { Authorization: `Bearer ${entry.accessToken}` };
    const listRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}&labelIds=INBOX`,
      { headers }
    );
    if (listRes.status === 401) {
      gmailTokens.delete(account.id);
      throw new Error("SIGN_IN_REQUIRED");
    }
    if (!listRes.ok) {
      const errTxt = await listRes.text().catch(() => "");
      throw new Error(`Gmail API error (${listRes.status}): ${errTxt.slice(0, 140)}`);
    }
    const listData = await listRes.json();
    const refs = Array.isArray(listData.messages) ? listData.messages.slice(0, maxResults) : [];
    const results = await Promise.all(refs.map(async (ref) => {
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=full`,
        { headers }
      );
      if (!msgRes.ok) return null;
      const m = await msgRes.json();
      const hdrs = m.payload?.headers || [];
      const getHdr = (name) => (hdrs.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "");
      const { text, html } = extractGmailBodies(m.payload);
      return {
        id: m.id,
        from: getHdr("From") || "Unknown sender",
        to: getHdr("To") || account.emailAddress || "",
        subject: getHdr("Subject") || "(No subject)",
        date: getHdr("Date") || (m.internalDate ? new Date(Number(m.internalDate)).toISOString() : ""),
        snippet: m.snippet || "",
        bodyText: text,
        bodyHtml: html,
        unread: Array.isArray(m.labelIds) && m.labelIds.includes("UNREAD"),
      };
    }));
    return results.filter(Boolean);
  }

  // --- 2. Microsoft MSAL.js + Microsoft Graph REST API ---
  async function getMsalApp(clientId) {
    await loadScript("https://alcdn.msauth.net/browser/2.38.3/js/msal-browser.min.js", () => !!window.msal);
    if (!msalApps.has(clientId)) {
      const pca = new window.msal.PublicClientApplication({
        auth: {
          clientId,
          authority: "https://login.microsoftonline.com/common",
          redirectUri: window.location.origin,
        },
        cache: {
          cacheLocation: "localStorage",
          storeAuthStateInCookie: false,
        },
      });
      msalApps.set(clientId, pca);
    }
    return msalApps.get(clientId);
  }

  async function connectOutlook(account) {
    const clientId = (account.oauthClientId || "").trim();
    if (!clientId) {
      throw new Error("Add your Microsoft Entra (Azure AD) Client ID on this channel to sign in with MSAL.js.");
    }
    const pca = await getMsalApp(clientId);
    const scopes = ["Mail.Read", "User.Read"];
    const accounts = pca.getAllAccounts();
    const matched = accounts.find((a) =>
      account.emailAddress && a.username?.toLowerCase() === account.emailAddress.toLowerCase()
    ) || accounts[0];
    if (matched) {
      try {
        const silent = await pca.acquireTokenSilent({ scopes, account: matched });
        return silent.accessToken;
      } catch {
        // Fallback to interactive popup below
      }
    }
    const resp = await pca.loginPopup({
      scopes,
      loginHint: account.emailAddress || undefined,
    });
    const tok = await pca.acquireTokenSilent({ scopes, account: resp.account });
    return tok.accessToken;
  }

  async function fetchOutlookMessages(account, { interactive = false, maxResults = 25 } = {}) {
    const clientId = (account.oauthClientId || "").trim();
    if (!clientId) {
      throw new Error("SIGN_IN_REQUIRED");
    }
    let accessToken = "";
    if (interactive) {
      accessToken = await connectOutlook(account);
    } else {
      const pca = await getMsalApp(clientId);
      const accounts = pca.getAllAccounts();
      const matched = accounts.find((a) =>
        account.emailAddress && a.username?.toLowerCase() === account.emailAddress.toLowerCase()
      ) || accounts[0];
      if (!matched) throw new Error("SIGN_IN_REQUIRED");
      try {
        const silent = await pca.acquireTokenSilent({ scopes: ["Mail.Read", "User.Read"], account: matched });
        accessToken = silent.accessToken;
      } catch {
        throw new Error("SIGN_IN_REQUIRED");
      }
    }
    const url = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${maxResults}&$select=id,subject,from,toRecipients,receivedDateTime,bodyPreview,body,isRead&$orderby=receivedDateTime desc`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) throw new Error("SIGN_IN_REQUIRED");
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`Microsoft Graph error (${res.status}): ${errTxt.slice(0, 140)}`);
    }
    const data = await res.json();
    const list = Array.isArray(data.value) ? data.value : [];
    return list.map((m) => {
      const fromName = m.from?.emailAddress?.name || "";
      const fromAddr = m.from?.emailAddress?.address || "";
      const fromStr = fromName && fromAddr ? `${fromName} <${fromAddr}>` : (fromAddr || fromName || "Unknown");
      const toStr = (m.toRecipients || []).map((r) => r.emailAddress?.address).filter(Boolean).join(", ");
      const isHtml = (m.body?.contentType || "").toLowerCase() === "html";
      return {
        id: m.id,
        from: fromStr,
        to: toStr || account.emailAddress || "",
        subject: m.subject || "(No subject)",
        date: m.receivedDateTime || "",
        snippet: m.bodyPreview || "",
        bodyText: isHtml ? "" : (m.body?.content || m.bodyPreview || ""),
        bodyHtml: isHtml ? (m.body?.content || "") : "",
        unread: !m.isRead,
      };
    });
  }

  // --- 3. Native IMAP/SMTP via OnlyUs Server ---
  async function fetchNativeMessages(account) {
    const res = await fetch(`/api/email/accounts/${encodeURIComponent(account.id)}/messages`, {
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Sync failed (${res.status})`);
    }
    return { messages: Array.isArray(data.messages) ? data.messages : [], note: data.note || "" };
  }

  // --- IndexedDB Optional Local Caching ---
  async function readCache(accountId) {
    try {
      if (!window.MAPP_DB?.getEmailCache) return null;
      return await window.MAPP_DB.getEmailCache(accountId);
    } catch {
      return null;
    }
  }

  async function writeCache(accountId, messages) {
    try {
      if (!window.MAPP_DB?.saveEmailCache) return;
      await window.MAPP_DB.saveEmailCache(accountId, messages);
    } catch {
      // Ignore storage quota errors
    }
  }

  async function clearCache(accountId) {
    try {
      if (!window.MAPP_DB?.deleteEmailCache) return;
      await window.MAPP_DB.deleteEmailCache(accountId);
    } catch {}
  }

  // Sample inbox generator so users can immediately inspect the Email Reader & IndexedDB caching
  // before wiring OAuth Client IDs or live IMAP credentials.
  function buildSampleInbox(account) {
    const now = Date.now();
    const provLabel = account.provider === "gmail"
      ? "Gmail REST API + Google Identity Services"
      : account.provider === "outlook"
        ? "Microsoft Graph REST API + MSAL.js"
        : "Native IMAP/SMTP";
    const to = account.emailAddress || "you@onlyus.app";
    return [
      {
        id: `sample-${account.id}-1`,
        from: "OnlyUs Mail Team <mail@onlyus.app>",
        to,
        subject: `Welcome to "${account.name}" (${provLabel})`,
        date: new Date(now - 5 * 60 * 1000).toISOString(),
        snippet: "Your named email channel is ready inside OnlyUs with IndexedDB local caching.",
        unread: true,
        bodyHtml: `<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.6;color:#1f2937;padding:8px;">
          <h2 style="margin-top:0;color:#0f766e;">Welcome to ${escapeHtml(account.name)}</h2>
          <p>This channel is configured for <strong>${escapeHtml(provLabel)}</strong>.</p>
          <ul>
            <li><strong>Gmail</strong>: Uses <em>Google Identity Services</em> OAuth2 token client and calls the <code>Gmail REST API</code> directly from your browser.</li>
            <li><strong>Outlook</strong>: Uses <em>Microsoft MSAL.js</em> popup sign-in and fetches your inbox via the <code>Microsoft Graph REST API</code>.</li>
            <li><strong>Native SMTP/IMAP</strong>: Connects directly over TLS to your mail server.</li>
          </ul>
          <p style="background:#f0fdf4;border:1px solid #bbf7d0;padding:10px 12px;border-radius:8px;color:#166534;">
            💾 <strong>IndexedDB Caching Active:</strong> These messages are cached locally in your browser's IndexedDB so reopening this channel renders instantly.
          </p>
        </div>`,
      },
      {
        id: `sample-${account.id}-2`,
        from: "Design Review <design@studio.example>",
        to,
        subject: "Q1 Release Notes & Social Launch Checklist",
        date: new Date(now - 2 * 3600 * 1000).toISOString(),
        snippet: "Quick recap of the upcoming milestones for Email Reader and Social Pages…",
        unread: true,
        bodyText: `Hi,\n\nHere is our quick checklist for this week's milestone:\n\n1. Verify Gmail OAuth Client ID origin (${window.location.origin})\n2. Verify Microsoft Entra redirect URI (${window.location.origin})\n3. Test native IMAP/SMTP TLS connection\n4. Share launch photos on the new Social page!\n\nBest,\nDesign Team`,
      },
      {
        id: `sample-${account.id}-3`,
        from: "Security Digest <security@onlyus.app>",
        to,
        subject: "Local Email Cache Summary (IndexedDB)",
        date: new Date(now - 26 * 3600 * 1000).toISOString(),
        snippet: "You can toggle or clear local IndexedDB email cache per channel anytime.",
        unread: false,
        bodyText: "All cached email messages stay strictly in your browser's local IndexedDB database (`directapp_local_v2` -> `emailCache`). You can disable or clear the local cache right from the reader toolbar at any time.",
      },
    ];
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  async function syncChannel(account, { interactive = false, useCache = true } = {}) {
    let messages = [];
    let note = "";
    if (account.provider === "gmail") {
      messages = await fetchGmailMessages(account, { interactive });
    } else if (account.provider === "outlook") {
      messages = await fetchOutlookMessages(account, { interactive });
    } else {
      const r = await fetchNativeMessages(account);
      messages = r.messages;
      note = r.note;
    }
    if (useCache) {
      await writeCache(account.id, messages);
    }
    return { messages, note, syncedAt: Date.now() };
  }

  return {
    connectGmail,
    hasGmailToken,
    connectOutlook,
    syncChannel,
    readCache,
    writeCache,
    clearCache,
    buildSampleInbox,
  };
})();
