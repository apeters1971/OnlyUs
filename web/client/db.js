// IndexedDB local storage for E2EE identity keys, direct P2P messages, P2P-only outbox queue, media blobs, and local email cache.
window.MAPP_DB = (() => {
  const DB_NAME = "directapp_local_v2";
  const DB_VERSION = 2;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("keys")) {
          db.createObjectStore("keys", { keyPath: "userId" });
        }
        if (!db.objectStoreNames.contains("p2pMessages")) {
          const store = db.createObjectStore("p2pMessages", { keyPath: "id" });
          store.createIndex("byConv", "conversationId", { unique: false });
        }
        if (!db.objectStoreNames.contains("p2pOutbox")) {
          const out = db.createObjectStore("p2pOutbox", { keyPath: "key" }); // `${messageId}:${peerId}`
          out.createIndex("byPeer", "peerId", { unique: false });
          out.createIndex("byConv", "conversationId", { unique: false });
        }
        if (!db.objectStoreNames.contains("media")) {
          db.createObjectStore("media", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("emailCache")) {
          db.createObjectStore("emailCache", { keyPath: "accountId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function tx(storeName, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(storeName, mode);
      const store = t.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveIdentity(userId, pubJwk, privJwk) {
    return tx("keys", "readwrite", (s) => s.put({ userId, pubJwk, privJwk, updatedAt: Date.now() }));
  }

  async function getIdentity(userId) {
    return tx("keys", "readonly", (s) => s.get(userId));
  }

  async function saveP2PMessage(msg) {
    return tx("p2pMessages", "readwrite", (s) => s.put(msg));
  }

  async function getP2PMessage(id) {
    return tx("p2pMessages", "readonly", (s) => s.get(id));
  }

  async function listP2PMessages(conversationId) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction("p2pMessages", "readonly");
      const idx = t.objectStore("p2pMessages").index("byConv");
      const req = idx.getAll(IDBKeyRange.only(conversationId));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function listAllP2PMessages() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction("p2pMessages", "readonly");
      const req = t.objectStore("p2pMessages").getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // P2P-Only Outbox Queue: holds messages locally until target peer's direct WebRTC DataChannel opens!
  async function enqueueP2POutbox(peerId, conversationId, msg, encryptedMediaBytes = null) {
    const key = `${msg.id}:${peerId}`;
    return tx("p2pOutbox", "readwrite", (s) => s.put({
      key,
      messageId: msg.id,
      peerId,
      conversationId,
      msg,
      encryptedMediaBytes: encryptedMediaBytes || null,
      createdAt: Date.now(),
    }));
  }

  async function listOutboxForPeer(peerId) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction("p2pOutbox", "readonly");
      const idx = t.objectStore("p2pOutbox").index("byPeer");
      const req = idx.getAll(IDBKeyRange.only(peerId));
      req.onsuccess = () => {
        const items = (req.result || []).sort((a, b) => a.createdAt - b.createdAt);
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function removeOutboxItem(key) {
    return tx("p2pOutbox", "readwrite", (s) => s.delete(key));
  }

  async function saveMedia(id, blob, mime) {
    return tx("media", "readwrite", (s) => s.put({ id, blob, mime, savedAt: Date.now() }));
  }

  async function getMedia(id) {
    return tx("media", "readonly", (s) => s.get(id));
  }

  async function deleteMedia(id) {
    if (!id) return;
    return tx("media", "readwrite", (s) => s.delete(id));
  }

  async function saveEmailCache(accountId, messages) {
    if (!accountId) return;
    return tx("emailCache", "readwrite", (s) => s.put({
      accountId,
      messages: Array.isArray(messages) ? messages : [],
      syncedAt: Date.now(),
    }));
  }

  async function getEmailCache(accountId) {
    if (!accountId) return null;
    return tx("emailCache", "readonly", (s) => s.get(accountId));
  }

  async function deleteEmailCache(accountId) {
    if (!accountId) return;
    return tx("emailCache", "readwrite", (s) => s.delete(accountId));
  }

  return {
    saveIdentity,
    getIdentity,
    saveP2PMessage,
    getP2PMessage,
    listP2PMessages,
    listAllP2PMessages,
    enqueueP2POutbox,
    listOutboxForPeer,
    removeOutboxItem,
    saveMedia,
    getMedia,
    deleteMedia,
    saveEmailCache,
    getEmailCache,
    deleteEmailCache,
  };
})();
