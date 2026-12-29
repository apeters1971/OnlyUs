// Web Crypto API End-to-End Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)
// Supports both 1:1 DM conversations and AES-256-GCM E2EE Group Keys wrapped per member via ECDH.
// Byte-for-byte compatible with internal/demo/crypto.go.
window.MAPP_CRYPTO = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const SALT = "mapp-e2ee-v1";
  const keyCache = new Map();
  const groupKeyCache = new Map(); // convId -> { aesKey, rawBytes }

  function toB64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function fromB64(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function generateIdentity() {
    const kp = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits", "deriveKey"]
    );
    const rawPub = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const pubJwk = JSON.stringify({ kty: rawPub.kty, crv: rawPub.crv, x: rawPub.x, y: rawPub.y });
    const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    return { privateKey: kp.privateKey, publicKey: kp.publicKey, pubJwk, privJwk };
  }

  async function importPrivateJWK(privJwk) {
    return crypto.subtle.importKey(
      "jwk",
      privJwk,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits", "deriveKey"]
    );
  }

  async function importPublicJWK(pubJwkStr) {
    const obj = typeof pubJwkStr === "string" ? JSON.parse(pubJwkStr) : pubJwkStr;
    return crypto.subtle.importKey(
      "jwk",
      { kty: obj.kty, crv: obj.crv, x: obj.x, y: obj.y, ext: true },
      { name: "ECDH", namedCurve: "P-256" },
      true,
      []
    );
  }

  // Password-protected private key backup so signing in on a second device unlocks E2EE seamlessly.
  async function wrapPrivateKey(privJwk, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const iter = 150000;
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    const wrapKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: iter },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    );
    const pt = enc.encode(JSON.stringify(privJwk));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrapKey, pt);
    return JSON.stringify({ v: 1, iter, salt: toB64(salt), iv: toB64(iv), ct: toB64(ct) });
  }

  async function unwrapPrivateKey(backupStr, password) {
    const b = JSON.parse(backupStr);
    const salt = fromB64(b.salt);
    const iv = fromB64(b.iv);
    const ct = fromB64(b.ct);
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    const wrapKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: b.iter || 150000 },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, wrapKey, ct);
    const privJwk = JSON.parse(dec.decode(pt));
    const privateKey = await importPrivateJWK(privJwk);
    const pubJwk = JSON.stringify({ kty: privJwk.kty, crv: privJwk.crv, x: privJwk.x, y: privJwk.y });
    return { privateKey, privJwk, pubJwk };
  }

  async function deriveConversationKey(myPrivateKey, peerPubJwkStr, conversationId) {
    const cacheKey = `${conversationId}|${peerPubJwkStr}`;
    if (keyCache.has(cacheKey)) return keyCache.get(cacheKey);
    const peerPub = await importPublicJWK(peerPubJwkStr);
    const rawBits = await crypto.subtle.deriveBits({ name: "ECDH", public: peerPub }, myPrivateKey, 256);
    const hkdfKey = await crypto.subtle.importKey("raw", rawBits, "HKDF", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: enc.encode(SALT),
        info: enc.encode(conversationId),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    keyCache.set(cacheKey, aesKey);
    return aesKey;
  }

  // --- E2EE Group Key Management ---
  async function generateGroupKey(convId) {
    const rawBytes = crypto.getRandomValues(new Uint8Array(32));
    const aesKey = await crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    groupKeyCache.set(convId, { aesKey, rawBytes });
    return { aesKey, rawBytes };
  }

  async function wrapGroupKeyForMember(myPrivateKey, memberPubJwkStr, convId, rawGroupKeyBytes) {
    const info = "grpkey:" + convId;
    const pairKey = await deriveConversationKey(myPrivateKey, memberPubJwkStr, info);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(info) },
      pairKey,
      rawGroupKeyBytes
    );
    return { encryptedKey: toB64(ct), iv: toB64(iv) };
  }

  async function unwrapGroupKey(myPrivateKey, wrapped, convId) {
    if (!wrapped?.encryptedKey || !wrapped?.iv || !wrapped?.senderPublicKeyJwk) return null;
    if (groupKeyCache.has(convId)) return groupKeyCache.get(convId);
    const info = "grpkey:" + convId;
    const pairKey = await deriveConversationKey(myPrivateKey, wrapped.senderPublicKeyJwk, info);
    const rawBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(wrapped.iv), additionalData: enc.encode(info) },
      pairKey,
      fromB64(wrapped.encryptedKey)
    );
    const rawBytes = new Uint8Array(rawBuf);
    const aesKey = await crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const entry = { aesKey, rawBytes };
    groupKeyCache.set(convId, entry);
    return entry;
  }

  function getCachedGroupKey(convId) {
    return groupKeyCache.get(convId) || null;
  }

  async function encryptJSON(aesKey, conversationId, payload) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const pt = enc.encode(JSON.stringify(payload));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(conversationId) },
      aesKey,
      pt
    );
    return { iv: toB64(iv), ciphertext: toB64(ct) };
  }

  async function decryptJSON(aesKey, conversationId, ivB64, ctB64) {
    const iv = fromB64(ivB64);
    const ct = fromB64(ctB64);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(conversationId) },
      aesKey,
      ct
    );
    return JSON.parse(dec.decode(pt));
  }

  async function encryptMedia(aesKey, conversationId, arrayBuffer) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(conversationId + ":media") },
      aesKey,
      arrayBuffer
    );
    return { iv: toB64(iv), bytes: new Uint8Array(ct) };
  }

  async function decryptMedia(aesKey, conversationId, ivB64, arrayBuffer) {
    const iv = fromB64(ivB64);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(conversationId + ":media") },
      aesKey,
      arrayBuffer
    );
    return pt;
  }

  // Deterministic 60-digit Signal-style safety number for 1:1 or Group key verification.
  async function safetyNumber(pubJwkA, pubJwkB) {
    if (!pubJwkA || !pubJwkB) return "";
    const norm = (s) => {
      const o = typeof s === "string" ? JSON.parse(s) : s;
      return `${o.crv}:${o.x}:${o.y}`;
    };
    const pair = [norm(pubJwkA), norm(pubJwkB)].sort().join("|");
    return hashTo60Digits(enc.encode(pair));
  }

  async function groupSafetyNumber(rawGroupKeyBytes, convId) {
    if (!rawGroupKeyBytes) return "";
    const tag = enc.encode(convId + "|");
    const buf = new Uint8Array(tag.length + rawGroupKeyBytes.length);
    buf.set(tag, 0);
    buf.set(rawGroupKeyBytes, tag.length);
    return hashTo60Digits(buf);
  }

  async function hashTo60Digits(inputBytes) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", inputBytes));
    const digest2 = new Uint8Array(await crypto.subtle.digest("SHA-256", digest));
    const combined = new Uint8Array(64);
    combined.set(digest, 0);
    combined.set(digest2, 32);
    const groups = [];
    for (let i = 0; i < 12; i++) {
      const off = i * 5;
      const val =
        ((combined[off] << 24) >>> 0) +
        (combined[off + 1] << 16) +
        (combined[off + 2] << 8) +
        combined[off + 3];
      groups.push(String(val % 100000).padStart(5, "0"));
    }
    return groups.join(" ");
  }

  function clearCache() {
    keyCache.clear();
    groupKeyCache.clear();
  }

  return {
    toB64,
    fromB64,
    generateIdentity,
    importPrivateJWK,
    importPublicJWK,
    wrapPrivateKey,
    unwrapPrivateKey,
    deriveConversationKey,
    generateGroupKey,
    wrapGroupKeyForMember,
    unwrapGroupKey,
    getCachedGroupKey,
    encryptJSON,
    decryptJSON,
    encryptMedia,
    decryptMedia,
    safetyNumber,
    groupSafetyNumber,
    clearCache,
  };
})();
