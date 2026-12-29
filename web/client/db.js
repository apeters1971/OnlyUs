// IndexedDB local storage for E2EE identity keys, direct P2P message history, and media blobs.
window.MAPP_DB = (() => {
  const DB_NAME = "mapp_local_v1";
  const DB_VERSION = 1;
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
        if (!db.objectStoreNames.contains("media")) {
          db.createObjectStore("media", { keyPath: "id" });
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

  async function saveMedia(id, blob, mime) {
    return tx("media", "readwrite", (s) => s.put({ id, blob, mime, savedAt: Date.now() }));
  }

  async function getMedia(id) {
    return tx("media", "readonly", (s) => s.get(id));
  }

  return {
    saveIdentity,
    getIdentity,
    saveP2PMessage,
    listP2PMessages,
    saveMedia,
    getMedia,
  };
})();
