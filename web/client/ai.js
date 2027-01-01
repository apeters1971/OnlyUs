// Local AI Client for OnlyUs:
// 1. In-Browser Local AI (WebGPU / WebLLM) — auto-downloads & caches open weights on-device, 100% private
// 2. Direct Browser -> Local PocketAI / Ollama (zero plaintext to controller)
// 3. Optional Controller Proxy mode (for HTTPS mobile browsers avoiding mixed-content blocks)
window.MAPP_AI = (() => {
  const STORAGE_KEY = "mapp-pocketai-v1";
  const DEFAULT_MODEL = "Ministral-3-3B-Instruct-2512";
  const DEFAULT_BROWSER_MODEL = "Qwen2.5-1.5B-Instruct-q4f16_1-MLC";
  const WEBLLM_URLS = [
    "https://esm.run/@mlc-ai/web-llm@0.2.89",
    "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm",
  ];

  // All model IDs verified against @mlc-ai/web-llm@0.2.89 prebuiltAppConfig
  // Each also has a q4f32_1-MLC sibling used automatically if the GPU lacks shader-f16.
  const BROWSER_MODELS = [
    {
      id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
      label: "Qwen 2.5 1.5B Instruct (Recommended · ~950 MB · Fast EN/DE)",
    },
    {
      id: "Llama-3.2-1B-Instruct-q4f16_1-MLC",
      label: "Llama 3.2 1B Instruct (Ultra-Light · ~750 MB · Phones)",
    },
    {
      id: "SmolLM2-1.7B-Instruct-q4f16_1-MLC",
      label: "SmolLM2 1.7B Instruct (Compact · ~1.0 GB)",
    },
    {
      id: "Ministral-3-3B-Instruct-2512-BF16-q4f16_1-MLC",
      label: "Ministral 3 3B Instruct (~2.0 GB · High Quality)",
    },
    {
      id: "Qwen2.5-3B-Instruct-q4f16_1-MLC",
      label: "Qwen 2.5 3B Instruct (~1.9 GB · Best EN/DE)",
    },
    {
      id: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
      label: "Llama 3.2 3B Instruct (~1.9 GB · Rich Summaries)",
    },
  ];

  const PRESETS = {
    browser_webgpu: {
      label: "In-Browser Local AI (WebGPU)",
      mode: "browser",
      baseUrl: "",
      model: DEFAULT_BROWSER_MODEL,
    },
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
      mode: "browser", // "browser" | "direct" | "controller"
      baseUrl: "http://127.0.0.1:8080/v1",
      model: DEFAULT_MODEL,
      browserModel: DEFAULT_BROWSER_MODEL,
      apiKey: "",
      autoSuggest: false,
    };
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultSettings();
      const parsed = Object.assign(defaultSettings(), JSON.parse(raw));
      if (!parsed.browserModel) parsed.browserModel = DEFAULT_BROWSER_MODEL;
      return parsed;
    } catch {
      return defaultSettings();
    }
  }

  function saveSettings(next) {
    const merged = Object.assign(defaultSettings(), next);
    if (!merged.browserModel) merged.browserModel = DEFAULT_BROWSER_MODEL;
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

  // --- In-Browser WebGPU (WebLLM) Engine Lifecycle ---
  let webllmModPromise = null;
  let browserEngine = null;
  let loadedBrowserModelId = "";
  let browserInitPromise = null;
  let browserState = {
    phase: "idle", // "idle" | "loading" | "ready" | "error"
    progress: 0,
    text: "Model not loaded yet.",
    modelId: "",
  };
  const statusListeners = new Set();

  function emitBrowserStatus(patch) {
    browserState = Object.assign({}, browserState, patch);
    for (const fn of statusListeners) {
      try { fn(browserState); } catch {}
    }
  }

  function subscribeBrowserStatus(fn) {
    if (typeof fn !== "function") return () => {};
    statusListeners.add(fn);
    try { fn(browserState); } catch {}
    return () => statusListeners.delete(fn);
  }

  function getBrowserStatus() {
    return Object.assign({}, browserState);
  }

  async function checkWebGPU() {
    if (typeof navigator === "undefined" || !navigator.gpu) {
      return {
        supported: false,
        hasF16: false,
        reason: "WebGPU is not available in this browser. Use Chrome/Edge/Safari 18+ (macOS, Android, iOS) or switch to Direct Local / Controller mode.",
      };
    }
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        return {
          supported: false,
          hasF16: false,
          reason: "No WebGPU graphics adapter was detected on this device.",
        };
      }
      const hasF16 = !!adapter.features?.has?.("shader-f16");
      return { supported: true, hasF16, reason: "" };
    } catch (err) {
      return {
        supported: false,
        hasF16: false,
        reason: err?.message || "WebGPU initialization failed on this device.",
      };
    }
  }

  function resolveModelIdForGPU(modelId, hasF16) {
    const id = String(modelId || "").trim() || DEFAULT_BROWSER_MODEL;
    if (!hasF16 && id.includes("-q4f16_1-MLC")) {
      return id.replace("-q4f16_1-MLC", "-q4f32_1-MLC");
    }
    return id;
  }

  async function loadWebLLMModule() {
    if (!webllmModPromise) {
      webllmModPromise = (async () => {
        let lastErr = null;
        for (const url of WEBLLM_URLS) {
          try {
            return await import(url);
          } catch (err) {
            lastErr = err;
          }
        }
        webllmModPromise = null;
        throw new Error("Could not load WebLLM runtime: " + (lastErr?.message || "network error"));
      })();
    }
    return webllmModPromise;
  }

  async function isBrowserModelCached(modelId) {
    try {
      const gpu = await checkWebGPU();
      const resolved = resolveModelIdForGPU(modelId, gpu.hasF16);
      const webllm = await loadWebLLMModule();
      if (typeof webllm.hasModelInCache === "function") {
        return !!(await webllm.hasModelInCache(resolved));
      }
    } catch {}
    return false;
  }

  async function ensureBrowserEngine(requestedModelId) {
    const gpu = await checkWebGPU();
    if (!gpu.supported) {
      emitBrowserStatus({ phase: "error", progress: 0, text: gpu.reason, modelId: "" });
      throw new Error(gpu.reason);
    }

    const resolvedId = resolveModelIdForGPU(requestedModelId, gpu.hasF16);
    if (browserEngine && loadedBrowserModelId === resolvedId) {
      emitBrowserStatus({ phase: "ready", progress: 1, text: `Ready on GPU · ${resolvedId}`, modelId: resolvedId });
      return { engine: browserEngine, modelId: resolvedId };
    }

    if (browserInitPromise && browserState.modelId === resolvedId) {
      return browserInitPromise;
    }

    browserInitPromise = (async () => {
      try {
        emitBrowserStatus({
          phase: "loading",
          progress: 0.02,
          text: "Loading WebGPU AI runtime…",
          modelId: resolvedId,
        });

        const webllm = await loadWebLLMModule();

        // If switching to a different model, unload the previous engine first to free GPU VRAM
        if (browserEngine && loadedBrowserModelId !== resolvedId) {
          try { await browserEngine.unload(); } catch {}
          browserEngine = null;
          loadedBrowserModelId = "";
        }

        const engine = await webllm.CreateMLCEngine(resolvedId, {
          initProgressCallback: (report) => {
            const pct = typeof report?.progress === "number" ? Math.max(0, Math.min(1, report.progress)) : 0;
            const txt = String(report?.text || "Downloading & compiling model…");
            emitBrowserStatus({
              phase: "loading",
              progress: pct,
              text: txt,
              modelId: resolvedId,
            });
          },
        });

        browserEngine = engine;
        loadedBrowserModelId = resolvedId;
        emitBrowserStatus({
          phase: "ready",
          progress: 1,
          text: `Ready on device GPU · ${resolvedId}`,
          modelId: resolvedId,
        });
        return { engine, modelId: resolvedId };
      } catch (err) {
        const msg = err?.message || "Failed to download or initialize in-browser AI model";
        emitBrowserStatus({ phase: "error", progress: 0, text: msg, modelId: resolvedId });
        throw err;
      } finally {
        browserInitPromise = null;
      }
    })();

    return browserInitPromise;
  }

  async function unloadBrowserEngine(clearCache = false, modelIdToClear = "") {
    if (browserEngine) {
      try { await browserEngine.unload(); } catch {}
      browserEngine = null;
    }
    const prevId = loadedBrowserModelId || modelIdToClear;
    loadedBrowserModelId = "";
    if (clearCache) {
      try {
        const webllm = await loadWebLLMModule();
        if (typeof webllm.deleteModelAllInfoInCache === "function") {
          const targets = new Set();
          if (prevId) {
            targets.add(prevId);
            targets.add(prevId.replace("-q4f16_1-MLC", "-q4f32_1-MLC"));
            targets.add(prevId.replace("-q4f32_1-MLC", "-q4f16_1-MLC"));
          }
          for (const id of targets) {
            try { await webllm.deleteModelAllInfoInCache(id); } catch {}
          }
        }
      } catch {}
    }
    emitBrowserStatus({
      phase: "idle",
      progress: 0,
      text: clearCache ? "Cached model deleted from this device." : "Model unloaded from GPU memory.",
      modelId: "",
    });
  }

  async function browserChat(settings, messages, maxTokens, temperature) {
    const started = performance.now();
    const { engine, modelId } = await ensureBrowserEngine(settings.browserModel || DEFAULT_BROWSER_MODEL);
    const reply = await engine.chat.completions.create({
      messages,
      max_tokens: maxTokens,
      temperature,
    });
    let content = String(reply?.choices?.[0]?.message?.content || "").trim();
    // Strip optional <think>...</think> blocks if a reasoning model emits them
    content = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    if (!content) throw new Error("In-browser model returned empty text");
    return {
      text: content,
      model: modelId,
      elapsedMs: Math.round(performance.now() - started),
      route: "browser",
    };
  }

  async function testConnection(settings) {
    const started = performance.now();
    if (settings.mode === "browser") {
      const { modelId } = await ensureBrowserEngine(settings.browserModel || DEFAULT_BROWSER_MODEL);
      return {
        ok: true,
        models: [modelId],
        elapsedMs: Math.round(performance.now() - started),
      };
    }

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

    const runChat = settings.mode === "browser" ? browserChat : directChat;
    const langName = lang === "de" ? "German" : "English";
    const transcript = formatTranscript(turns) || "(empty conversation)";
    const meLabel = selfName || "Me";
    const peerLabel = peerName || "Contact";

    if (mode === "suggest") {
      const r = await runChat(settings, [
        {
          role: "system",
          content:
            `You are a concise private local messaging assistant. ` +
            `Reply ONLY with a JSON array of 3 short, natural, distinct reply proposals in ${langName} that ${meLabel} could send next to ${peerLabel}. ` +
            `Keep each proposal under 14 words, no markdown fences, no commentary.`,
        },
        {
          role: "user",
          content: `Recent chat:\n${transcript}\n\nReturn JSON array of 3 reply proposals:`,
        },
      ], 180, 0.6);
      return { suggestions: parseSuggestions(r.text), model: r.model, elapsedMs: r.elapsedMs, route: r.route };
    }

    if (mode === "complete") {
      const r = await runChat(settings, [
        {
          role: "system",
          content:
            `You are a helpful private local messaging assistant. ` +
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
        route: r.route,
      };
    }

    if (mode === "summarize") {
      const r = await runChat(settings, [
        {
          role: "system",
          content:
            `You are a privacy-first private local messaging assistant. ` +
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
      return { text: r.text, model: r.model, elapsedMs: r.elapsedMs, route: r.route };
    }

    throw new Error("Unknown AI mode");
  }

  return {
    DEFAULT_MODEL,
    DEFAULT_BROWSER_MODEL,
    BROWSER_MODELS,
    PRESETS,
    loadSettings,
    saveSettings,
    checkWebGPU,
    subscribeBrowserStatus,
    getBrowserStatus,
    isBrowserModelCached,
    ensureBrowserEngine,
    unloadBrowserEngine,
    testConnection,
    assist,
  };
})();
