// Direct Point-to-Point WebRTC DataChannel Manager
// Bypasses the Go controller completely for messages, reactions, typing, read/delivery receipts,
// link previews, and chunked media — with automatic large-packet chunking and zombie-channel recovery!
window.MAPP_P2P = (() => {
  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
    ],
  };

  const CHUNK_SIZE = 14000; // <= 14 KiB stays safely below Safari/Firefox/Chrome 16 KiB SCTP limits
  const peers = new Map();  // peerId -> { pc, dc, state, conversationId, pendingIce, incomingMedia, incomingPackets, bytesSent, bytesReceived }
  let myUserId = "";
  let sendSignal = null;
  let handlers = {};
  let chunkSeq = 1;

  function init(userId, signalFn, cbHandlers) {
    myUserId = userId;
    sendSignal = signalFn;
    handlers = cbHandlers || {};
  }

  function getState(peerId) {
    const p = peers.get(peerId);
    if (!p) return "disconnected";
    if (p.dc && p.dc.readyState === "open") return "direct";
    return p.state || "disconnected";
  }

  function isDirect(peerId) {
    const p = peers.get(peerId);
    return !!(p && p.dc && p.dc.readyState === "open");
  }

  function emitState(peerId, state) {
    const p = peers.get(peerId);
    if (p) p.state = state;
    handlers.onStateChange?.(peerId, state);
  }

  function createPeer(peerId, conversationId) {
    closePeer(peerId, true);
    const pc = new RTCPeerConnection(ICE_CONFIG);
    const entry = {
      peerId,
      conversationId,
      pc,
      dc: null,
      state: "connecting",
      pendingIce: [],
      incomingMedia: new Map(),
      incomingPackets: new Map(),
      bytesSent: 0,
      bytesReceived: 0,
    };
    peers.set(peerId, entry);
    emitState(peerId, "connecting");

    pc.onicecandidate = (e) => {
      if (e.candidate && sendSignal) {
        sendSignal({
          type: "p2pIce",
          data: { to: peerId, conversationId, candidate: e.candidate },
        });
      }
    };

    pc.onconnectionstatechange = () => {
      const cs = pc.connectionState;
      if (cs === "connected" && entry.dc?.readyState === "open") {
        emitState(peerId, "direct");
      } else if (cs === "failed" || cs === "closed") {
        if (peers.get(peerId) === entry) {
          emitState(peerId, "disconnected");
        }
      } else if (cs === "disconnected") {
        emitState(peerId, "connecting");
      }
    };

    pc.ondatachannel = (e) => {
      bindDataChannel(entry, e.channel);
    };

    return entry;
  }

  function bindDataChannel(entry, dc) {
    entry.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = 65536;

    dc.onopen = () => {
      emitState(entry.peerId, "direct");
    };

    dc.onclose = () => {
      if (peers.get(entry.peerId) === entry) {
        emitState(entry.peerId, "disconnected");
      }
    };

    dc.onerror = () => {
      if (peers.get(entry.peerId) === entry && dc.readyState !== "open") {
        emitState(entry.peerId, "disconnected");
      }
    };

    dc.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      entry.bytesReceived += e.data.length;
      let packet;
      try {
        packet = JSON.parse(e.data);
      } catch {
        return;
      }
      handlePacket(entry, packet);
    };
  }

  function handlePacket(entry, pkt) {
    switch (pkt.type) {
      case "pktChunk": {
        let slot = entry.incomingPackets.get(pkt.id);
        if (!slot) {
          slot = { total: pkt.total, parts: new Array(pkt.total), received: 0 };
          entry.incomingPackets.set(pkt.id, slot);
        }
        if (slot.parts[pkt.index] === undefined) {
          slot.parts[pkt.index] = pkt.data;
          slot.received++;
        }
        if (slot.received === slot.total) {
          const joined = slot.parts.join("");
          entry.incomingPackets.delete(pkt.id);
          try {
            handlePacket(entry, JSON.parse(joined));
          } catch {}
        }
        break;
      }
      case "msg":
        handlers.onMessage?.(entry.peerId, pkt.data);
        break;
      case "msgUpdate":
        handlers.onMessageUpdate?.(entry.peerId, pkt.data);
        break;
      case "typing":
        handlers.onTyping?.(entry.peerId, pkt.data);
        break;
      case "read":
        handlers.onRead?.(entry.peerId, pkt.data);
        break;
      case "receipt":
        handlers.onReceipt?.(entry.peerId, pkt.data);
        break;
      case "location":
        handlers.onLocation?.(entry.peerId, pkt.data);
        break;
      case "locationClear":
        handlers.onLocationClear?.(entry.peerId);
        break;
      case "locationReq":
        handlers.onLocationReq?.(entry.peerId);
        break;
      case "mediaStart": {
        entry.incomingMedia.set(pkt.mediaId, {
          totalChunks: pkt.totalChunks,
          chunks: new Array(pkt.totalChunks),
          received: 0,
        });
        break;
      }
      case "mediaChunk": {
        const slot = entry.incomingMedia.get(pkt.mediaId);
        if (!slot) break;
        if (!slot.chunks[pkt.index]) {
          slot.chunks[pkt.index] = window.MAPP_CRYPTO.fromB64(pkt.data);
          slot.received++;
        }
        if (slot.received === slot.totalChunks) {
          let totalLen = 0;
          for (const c of slot.chunks) totalLen += c.length;
          const full = new Uint8Array(totalLen);
          let off = 0;
          for (const c of slot.chunks) {
            full.set(c, off);
            off += c.length;
          }
          entry.incomingMedia.delete(pkt.mediaId);
          handlers.onMediaBlob?.(entry.peerId, pkt.mediaId, full);
        }
        break;
      }
    }
  }

  async function ensureConnection(peerId, conversationId, force = false) {
    if (!myUserId || !peerId || peerId === myUserId || !window.RTCPeerConnection) return;
    const existing = peers.get(peerId);
    if (!force && existing && (existing.dc?.readyState === "open" || existing.pc.connectionState === "connecting")) {
      return;
    }
    // Deterministic initiator avoids SDP offer glare; if force=true we initiate anyway.
    const shouldOffer = force || myUserId < peerId;
    if (!shouldOffer) {
      // Poke the initiator peer to send a fresh offer (even if they hold a stale zombie channel!).
      sendSignal?.({ type: "p2pPing", data: { to: peerId, conversationId } });
      return;
    }
    const entry = createPeer(peerId, conversationId);
    const dc = entry.pc.createDataChannel("mapp-p2p", { ordered: true });
    bindDataChannel(entry, dc);
    try {
      const offer = await entry.pc.createOffer();
      await entry.pc.setLocalDescription(offer);
      sendSignal?.({
        type: "p2pOffer",
        data: { to: peerId, conversationId, sdp: entry.pc.localDescription },
      });
    } catch {
      emitState(peerId, "disconnected");
    }
  }

  async function handleSignal(type, data) {
    const from = data?.from;
    const convId = data?.conversationId || "";
    if (!from || from === myUserId || !window.RTCPeerConnection) return;

    if (type === "p2pPing") {
      // Peer explicitly requested a fresh link (e.g., after page reload or phone wake).
      // Always re-offer so any stale zombie DataChannel on our side is replaced!
      await ensureConnection(from, convId, true);
      return;
    }

    if (type === "p2pOffer") {
      const existing = peers.get(from);
      // Glare handling: polite peer (higher userId) yields to incoming offer.
      if (existing && existing.pc.signalingState === "have-local-offer" && myUserId < from) {
        return;
      }
      const entry = createPeer(from, convId);
      try {
        await entry.pc.setRemoteDescription(data.sdp);
        for (const cand of entry.pendingIce) {
          await entry.pc.addIceCandidate(cand).catch(() => {});
        }
        entry.pendingIce = [];
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        sendSignal?.({
          type: "p2pAnswer",
          data: { to: from, conversationId: convId, sdp: entry.pc.localDescription },
        });
      } catch {
        emitState(from, "disconnected");
      }
      return;
    }

    if (type === "p2pAnswer") {
      const entry = peers.get(from);
      if (!entry || entry.pc.signalingState !== "have-local-offer") return;
      try {
        await entry.pc.setRemoteDescription(data.sdp);
        for (const cand of entry.pendingIce) {
          await entry.pc.addIceCandidate(cand).catch(() => {});
        }
        entry.pendingIce = [];
      } catch {
        emitState(from, "disconnected");
      }
      return;
    }

    if (type === "p2pIce" && data.candidate) {
      const entry = peers.get(from);
      if (!entry) return;
      if (entry.pc.remoteDescription) {
        await entry.pc.addIceCandidate(data.candidate).catch(() => {});
      } else {
        entry.pendingIce.push(data.candidate);
      }
    }
  }

  function sendPacket(peerId, pkt) {
    const entry = peers.get(peerId);
    if (!entry || !entry.dc || entry.dc.readyState !== "open") return false;
    const raw = JSON.stringify(pkt);
    try {
      if (raw.length <= CHUNK_SIZE) {
        entry.dc.send(raw);
        entry.bytesSent += raw.length;
        return true;
      }
      // Automatically chunk larger packets (e.g., E2EE messages carrying prefetched link preview thumbnails)
      const id = `${Date.now().toString(36)}_${chunkSeq++}`;
      const total = Math.ceil(raw.length / CHUNK_SIZE);
      for (let i = 0; i < total; i++) {
        if (entry.dc.readyState !== "open") return false;
        const frame = JSON.stringify({
          type: "pktChunk",
          id,
          index: i,
          total,
          data: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
        });
        entry.dc.send(frame);
        entry.bytesSent += frame.length;
      }
      return true;
    } catch {
      closePeer(peerId);
      return false;
    }
  }

  async function waitBuffer(dc) {
    if (dc.bufferedAmount <= 131072) return;
    await new Promise((resolve) => {
      const onLow = () => {
        dc.removeEventListener("bufferedamountlow", onLow);
        resolve();
      };
      dc.addEventListener("bufferedamountlow", onLow);
      setTimeout(onLow, 1500);
    });
  }

  // Send encrypted media bytes directly peer-to-peer in chunks, bypassing the Go controller!
  async function sendMediaBlob(peerId, mediaId, encryptedBytes) {
    const entry = peers.get(peerId);
    if (!entry || !entry.dc || entry.dc.readyState !== "open") return false;
    const totalChunks = Math.max(1, Math.ceil(encryptedBytes.length / CHUNK_SIZE));
    if (!sendPacket(peerId, { type: "mediaStart", mediaId, totalChunks })) return false;
    for (let i = 0; i < totalChunks; i++) {
      if (entry.dc.readyState !== "open") return false;
      await waitBuffer(entry.dc);
      const slice = encryptedBytes.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      const ok = sendPacket(peerId, {
        type: "mediaChunk",
        mediaId,
        index: i,
        data: window.MAPP_CRYPTO.toB64(slice),
      });
      if (!ok) return false;
    }
    return true;
  }

  async function getConnectionStats(peerId) {
    const entry = peers.get(peerId);
    if (!entry || !entry.pc) {
      return { state: "disconnected", localType: "-", remoteType: "-", rttMs: null, bytesSent: 0, bytesReceived: 0 };
    }
    const res = {
      state: getState(peerId),
      localType: "-",
      remoteType: "-",
      protocol: "-",
      rttMs: null,
      bytesSent: entry.bytesSent,
      bytesReceived: entry.bytesReceived,
    };
    try {
      const stats = await entry.pc.getStats();
      let selectedPair = null;
      const locals = new Map();
      const remotes = new Map();
      stats.forEach((s) => {
        if (s.type === "local-candidate") locals.set(s.id, s);
        if (s.type === "remote-candidate") remotes.set(s.id, s);
        if (s.type === "candidate-pair" && (s.selected || s.nominated) && s.state === "succeeded") {
          selectedPair = s;
        }
      });
      if (selectedPair) {
        const l = locals.get(selectedPair.localCandidateId);
        const r = remotes.get(selectedPair.remoteCandidateId);
        if (l) {
          res.localType = l.candidateType || "-";
          res.protocol = l.protocol || "-";
        }
        if (r) res.remoteType = r.candidateType || "-";
        if (typeof selectedPair.currentRoundTripTime === "number") {
          res.rttMs = Math.round(selectedPair.currentRoundTripTime * 1000);
        }
      }
    } catch {}
    return res;
  }

  function closePeer(peerId, silent = false) {
    const entry = peers.get(peerId);
    if (!entry) return;
    peers.delete(peerId);
    try { entry.dc?.close(); } catch {}
    try { entry.pc?.close(); } catch {}
    if (!silent) handlers.onStateChange?.(peerId, "disconnected");
  }

  function closeAll() {
    for (const id of [...peers.keys()]) closePeer(id, true);
  }

  return {
    ICE_CONFIG,
    init,
    getState,
    isDirect,
    ensureConnection,
    handleSignal,
    sendPacket,
    sendMediaBlob,
    getConnectionStats,
    closePeer,
    closeAll,
  };
})();
