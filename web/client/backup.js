// OnlyUs Encrypted Chat Backup & WebAuthn Biometric Engine
// - Platform Authenticator (macOS Touch ID, iOS Face ID / Touch ID, Android Fingerprint)
// - Server-verified WebAuthn ECDSA/RSA challenges (UV=required)
// - AES-256-GCM + PBKDF2-SHA256 (310,000 iterations) client-side encrypted backup archives
window.MAPP_BACKUP = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function bufToB64Url(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function b64UrlToBuf(str) {
    const b64 = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const bin = atob(b64 + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bufToB64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function b64ToBuf(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function defaultDeviceLabel() {
    const ua = navigator.userAgent || "";
    if (/iPhone/i.test(ua)) return "iPhone Face ID / Touch ID";
    if (/iPad/i.test(ua)) return "iPad Touch ID / Face ID";
    if (/Macintosh|Mac OS X/i.test(ua)) return "Mac Touch ID";
    if (/Android/i.test(ua)) return "Android Fingerprint";
    if (/Windows/i.test(ua)) return "Windows Hello";
    return "Platform Biometrics";
  }

  async function detectBiometricSupport() {
    const label = defaultDeviceLabel();
    if (!window.isSecureContext) {
      return {
        available: false,
        secureContext: false,
        label,
        reason: "Biometrics require HTTPS or localhost.",
      };
    }
    if (!window.PublicKeyCredential || typeof navigator.credentials?.create !== "function") {
      return {
        available: false,
        secureContext: true,
        label,
        reason: "WebAuthn is not supported in this browser.",
      };
    }
    try {
      const ok = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      return {
        available: !!ok,
        secureContext: true,
        label,
        reason: ok ? "" : "No fingerprint or Face ID sensor detected on this device.",
      };
    } catch {
      return {
        available: false,
        secureContext: true,
        label,
        reason: "Unable to query platform biometric hardware.",
      };
    }
  }

  async function apiJson(path, opts = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
    const res = await fetch(path, Object.assign({ credentials: "same-origin" }, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText || "Request failed");
    return data;
  }

  async function registerBiometric(customLabel) {
    const begin = await apiJson("/api/biometric/register/begin", { method: "POST", body: "{}" });
    const publicKey = {
      challenge: b64UrlToBuf(begin.challenge),
      rp: { name: begin.rpName || "OnlyUs", id: begin.rpId },
      user: {
        id: b64UrlToBuf(begin.userId),
        name: begin.userName || "user",
        displayName: begin.userDisplayName || "OnlyUs User",
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },   // ES256 (ECDSA P-256 — Apple Touch ID / Face ID & Android)
        { type: "public-key", alg: -257 }, // RS256 fallback
      ],
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        userVerification: "required",
        residentKey: "preferred",
      },
      timeout: 90000,
      attestation: "none",
      excludeCredentials: (begin.excludeCredentials || []).map((id) => ({
        type: "public-key",
        id: b64UrlToBuf(id),
        transports: ["internal"],
      })),
    };

    const cred = await navigator.credentials.create({ publicKey });
    if (!cred || !cred.response) {
      throw new Error("Biometric enrollment was cancelled.");
    }
    const resp = cred.response;
    if (typeof resp.getPublicKey !== "function") {
      throw new Error("Browser does not expose WebAuthn public key (requires Safari 16+, Chrome 95+, or Firefox 119+).");
    }
    const spkiBuf = resp.getPublicKey();
    if (!spkiBuf) {
      throw new Error("Could not extract platform authenticator public key.");
    }
    const authDataBuf = typeof resp.getAuthenticatorData === "function" ? resp.getAuthenticatorData() : null;
    const alg = typeof resp.getPublicKeyAlgorithm === "function" ? resp.getPublicKeyAlgorithm() : -7;

    const finish = await apiJson("/api/biometric/register/finish", {
      method: "POST",
      body: JSON.stringify({
        id: cred.id,
        label: (customLabel || "").trim() || defaultDeviceLabel(),
        clientDataJSON: bufToB64Url(resp.clientDataJSON),
        authenticatorData: authDataBuf ? bufToB64Url(authDataBuf) : "",
        spkiDer: bufToB64(spkiBuf),
        alg,
      }),
    });
    return finish.credential;
  }

  async function verifyBiometric(purpose = "backup") {
    const begin = await apiJson("/api/biometric/verify/begin", {
      method: "POST",
      body: JSON.stringify({ purpose }),
    });
    const publicKey = {
      challenge: b64UrlToBuf(begin.challenge),
      rpId: begin.rpId,
      userVerification: "required",
      timeout: 90000,
      allowCredentials: (begin.allowCredentials || []).map((id) => ({
        type: "public-key",
        id: b64UrlToBuf(id),
        transports: ["internal"],
      })),
    };

    const assertion = await navigator.credentials.get({ publicKey });
    if (!assertion || !assertion.response) {
      throw new Error("Fingerprint / Face ID verification was cancelled.");
    }
    const resp = assertion.response;
    const clientDataB64 = bufToB64Url(resp.clientDataJSON);
    const authDataB64 = bufToB64Url(resp.authenticatorData);
    const sigB64 = bufToB64Url(resp.signature);

    const res = await apiJson("/api/biometric/verify/finish", {
      method: "POST",
      body: JSON.stringify({
        id: assertion.id,
        purpose,
        clientDataJSON: clientDataB64,
        authenticatorData: authDataB64,
        signature: sigB64,
      }),
    });
    return {
      verified: true,
      purpose,
      credentialId: res.credentialId || assertion.id,
      deviceLabel: res.deviceLabel || defaultDeviceLabel(),
      signedAt: res.signedAt || new Date().toISOString(),
      authenticatorData: authDataB64,
      clientDataJSON: clientDataB64,
      signature: sigB64,
    };
  }

  // --- Client-Side AES-256-GCM Encrypted Backup Archive ---
  async function encryptBackupArchive(payloadObj, password, meta = {}, biometricProof = null) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const iterations = 310000;
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    );
    const pt = enc.encode(JSON.stringify(payloadObj));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, pt);

    return {
      format: "onlyus-encrypted-backup",
      version: 1,
      label: meta.label || "",
      createdAt: new Date().toISOString(),
      account: meta.account || {},
      stats: meta.stats || {},
      biometricSignOff: biometricProof || { verified: false },
      kdf: {
        name: "PBKDF2-SHA256",
        iterations,
        salt: bufToB64(salt),
      },
      cipher: {
        name: "AES-256-GCM",
        iv: bufToB64(iv),
        ct: bufToB64(ct),
      },
    };
  }

  async function decryptBackupArchive(rawText, password) {
    let envelope;
    try {
      envelope = JSON.parse(rawText);
    } catch {
      throw new Error("Invalid backup file (not valid JSON).");
    }
    if (envelope.format !== "onlyus-encrypted-backup" || !envelope.kdf?.salt || !envelope.cipher?.iv || !envelope.cipher?.ct) {
      throw new Error("Unrecognized OnlyUs backup file format.");
    }
    const salt = b64ToBuf(envelope.kdf.salt);
    const iv = b64ToBuf(envelope.cipher.iv);
    const ct = b64ToBuf(envelope.cipher.ct);
    const iterations = Number(envelope.kdf.iterations || 310000);
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    let pt;
    try {
      pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct);
    } catch {
      throw new Error("Incorrect password or corrupted backup archive.");
    }
    const payload = JSON.parse(dec.decode(pt));
    return { envelope, payload };
  }

  // --- Per-User Biometric Lock Preferences (localStorage on this device) ---
  function prefKey(userId) {
    return `onlyus_biolock_v1_${userId || "anon"}`;
  }

  function loadBioPrefs(userId) {
    try {
      const raw = localStorage.getItem(prefKey(userId));
      const p = raw ? JSON.parse(raw) : {};
      return {
        unlockOnStartup: !!p.unlockOnStartup,
      };
    } catch {
      return { unlockOnStartup: false };
    }
  }

  function saveBioPrefs(userId, prefs) {
    try {
      localStorage.setItem(prefKey(userId), JSON.stringify({
        unlockOnStartup: !!prefs.unlockOnStartup,
      }));
    } catch {}
  }

  return {
    detectBiometricSupport,
    defaultDeviceLabel,
    detectDeviceLabel: defaultDeviceLabel,
    registerBiometric,
    verifyBiometric,
    encryptBackupArchive,
    decryptBackupArchive,
    loadBioPrefs,
    saveBioPrefs,
  };
})();
