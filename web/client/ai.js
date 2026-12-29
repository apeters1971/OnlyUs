// Local AI Client for PocketAI / PocketPal / Ollama running Ministral 3 3B.
// Supports Direct Browser -> Local PocketAI (100% private, zero plaintext to MApp controller)
// AND optional Controller Proxy mode (for HTTPS mobile browsers avoiding mixed-content blocks).
window.MAPP_AI = (() => {
  const STORAGE_KEY = "mapp-pocketai-v1";
  const DEFAULT_MODEL = "Ministral-3-3B-Instruct-2512";

  const PRESETS = {
    pocketai_local: {
      label: "PocketAI / PocketPal (Local)",
      mode: "direct",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: DEFAULT_MODEL,
    },
    pocketai_phone: {
      label: "PocketAI Server (Phone)",
      mode: "direct",
      baseUrl: "https://api.pocketaiserver.app/v1",
      model: DEFAULT_MODEL,
    },
    ollama_local: {
      label: "Ollama Local",
      mode: "direct",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "ministral-3:3b",
    },
    controller_proxy: {
      label: "Controller Local AI",
      mode: "controller",
      baseUrl: "",
      model: DEFAULT_MODEL,
    },
  };

  function defaultSettings() {
    return {
      enabled: false,
      mode: "direct", // "direct" | "controller"
      baseUrl: "http://127.0.0.1:8080/v1",
      model: DEFAULT_MODEL,
      apiKey: "",
      autoSuggest: false,
    };
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultSettings();
      return Object.assign(defaultSettings(), JSON.parse(raw));
    } catch {
      return defaultSettings();
    }
  }

  function saveSettings(next) {
    const merged = Object.assign(defaultSettings(), next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    } catch {}
    return merged;
  }

  function normalizeBase(raw) {
    let u = String(raw || "").trim() || "http://127.0.0.1:8080/v1";
    u = u.replace(/\/+$/, "");
    if (!u.endsWith("/v1") && !u.includes("/v1/")) u += "/v1";
    return u;
  }

  function headersFor(apiKey) {
    const h = { "Content-Type": "application/json" };
    if (String(apiKey || "").trim()) {
      h["Authorization"] = "Bearer " + String(apiKey).trim();
    }
    return h;
  }

  async function testConnection(settings) {
    const started = performance.now();
    if (settings.mode === "controller") {
      const res = await fetch("/api/ai/status", { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Controller AI status failed");
      if (!data.controllerAiEnabled) {
        throw new Error("Controller PocketAI proxy is disabled in /controller → Settings");
      }
      return {
        ok: true,
        models: [data.model || DEFAULT_MODEL],
        elapsedMs: Math.round(performance.now() - started),
      };
    }

    const url = normalizeBase(settings.baseUrl) + "/models";
    const res = await fetch(url, {
      method: "GET",
      headers: settings.apiKey ? { Authorization: "Bearer " + settings.apiKey.trim() } : {},
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`PocketAI ${res.status}: ${txt.slice(0, 140) || res.statusText}`);
    }
    const data = await res.json().catch(() => ({}));
    const list = (data.data || data.models || []).map((m) => m.id).filter(Boolean);
    return {
      ok: true,
      models: list,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  async function directChat(settings, messages, maxTokens, temperature) {
    const url = normalizeBase(settings.baseUrl) + "/chat/completions";
    const model = String(settings.model || "").trim() || DEFAULT_MODEL;
    const body = {
      model,
      messages,
      max_tokens: maxTokens,
      temperature,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    };
    const started = performance.now();
    let res = await fetch(url, {
      method: "POST",
      headers: headersFor(settings.apiKey),
      body: JSON.stringify(body),
    });
    if (res.status === 400) {
      delete body.chat_template_kwargs;
      res = await fetch(url, {
        method: "POST",
        headers: headersFor(settings.apiKey),
        body: JSON.stringify(body),
      });
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`PocketAI ${res.status}: ${txt.slice(0, 160) || res.statusText}`);
    }
    const data = await res.json();
    const content = (data.choices?.[0]?.message?.content || data.choices?.[0]?.text || "").trim();
    if (!content) throw new Error("Model returned empty text");
    return {
      text: content,
      model,
      elapsedMs: Math.round(performance.now() - started),
      route: "local",
    };
  }

  function parseSuggestions(raw) {
    let s = String(raw || "").trim();
    if (s.startsWith("```")) {
      const nl = s.indexOf("\n");
      if (nl >= 0) s = s.slice(nl + 1);
      const end = s.lastIndexOf("```");
      if (end >= 0) s = s.slice(0, end);
      s = s.trim();
    }
    const tryParse = (str) => {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) return parsed;
      } catch {}
      return null;
    };
    let arr = tryParse(s);
    if (!arr) {
      const l = s.indexOf("[");
      const r = s.lastIndexOf("]");
      if (l >= 0 && r > l) arr = tryParse(s.slice(l, r + 1));
    }
    if (!arr) arr = s.split("\n");
    const out = [];
    const seen = new Set();
    for (let item of arr) {
      item = String(item || "").trim()
        .replace(/^[-•*\d.)\s]+/, "")
        .replace(/^["'“]+|["'”]+$/g, "")
        .trim();
      if (!item || item.length > 160 || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length === 3) break;
    }
    return out;
  }

  function formatTranscript(turns) {
    return (turns || [])
      .slice(-45)
      .filter((m) => m && m.text && m.text.trim())
      .map((m) => `${m.sender}: ${m.text.trim()}`)
      .join("\n");
  }

  async function assist(mode, { turns, draft, lang, selfName, peerName }) {
    const settings = loadSettings();
    if (!settings.enabled) throw new Error("Local AI is disabled");

    if (settings.mode === "controller") {
      const res = await fetch("/api/ai/assist", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          lang,
          selfName,
          peerName,
          draft: draft || "",
          messages: (turns || []).slice(-50),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      data.route = "controller";
      return data;
    }

    const langName = lang === "de" ? "German" : "English";
    const transcript = formatTranscript(turns) || "(empty conversation)";
    const meLabel = selfName || "Me";
    const peerLabel = peerName || "Contact";

    if (mode === "suggest") {
      const r = await directChat(settings, [
        {
          role: "system",
          content:
            `You are a concise local messaging assistant (Ministral 3B). ` +
            `Reply ONLY with a JSON array of 3 short, natural, distinct reply proposals in ${langName} that ${meLabel} could send next to ${peerLabel}. ` +
            `Keep each proposal under 14 words, no markdown fences, no commentary.`,
        },
        {
          role: "user",
          content: `Recent chat:\n${transcript}\n\nReturn JSON array of 3 reply proposals:`,
        },
      ], 180, 0.6);
      return { suggestions: parseSuggestions(r.text), model: r.model, elapsedMs: r.elapsedMs, route: "local" };
    }

    if (mode === "complete") {
      const r = await directChat(settings, [
        {
          role: "system",
          content:
            `You are a helpful local messaging assistant (Ministral 3B). ` +
            `Complete and gently polish the user's partial message draft in ${langName} so it fits naturally into the conversation. ` +
            `Output ONLY the finished message text — no quotes, no prefixes, no explanations.`,
        },
        {
          role: "user",
          content: `Recent chat:\n${transcript}\n\n${meLabel}'s draft to complete:\n${draft}`,
        },
      ], 180, 0.4);
      return {
        text: r.text.replace(/^["“]+|["”]+$/g, "").trim(),
        model: r.model,
        elapsedMs: r.elapsedMs,
        route: "local",
      };
    }

    if (mode === "summarize") {
      const r = await directChat(settings, [
        {
          role: "system",
          content:
            `You are a privacy-first local messaging assistant (Ministral 3B). ` +
            `Summarize the chat concisely in ${langName} using three clean sections:\n` +
            `TL;DR: (1–2 sentences)\n` +
            `Key Points:\n- bullet points\n` +
            `Action Items:\n- open tasks or questions (or 'None').\n` +
            `Keep it crisp and factual.`,
        },
        {
          role: "user",
          content: `Chat transcript:\n${transcript}`,
        },
      ], 480, 0.25);
      return { text: r.text, model: r.model, elapsedMs: r.elapsedMs, route: "local" };
    }

    throw new Error("Unknown AI mode");
  }

  return {
    DEFAULT_MODEL,
    PRESETS,
    loadSettings,
    saveSettings,
    testConnection,
    assist,
  };
})();
