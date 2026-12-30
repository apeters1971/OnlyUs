// OnlyUs Controller-Routed Group Audio & Video Call Engine (Group E2EE over WebSocket)
// In group calls, each participant uploads ONE E2EE stream to the Go controller,
// which fans it out to all other participants — avoiding N*(N-1) P2P mesh bandwidth explosion.
(function (global) {
  "use strict";

  const TARGET_SR = 16000;
  const FRAME_SAMPLES = 640; // 40ms @ 16kHz = 1280 bytes Int16 PCM
  const VAD_THRESHOLD = 0.0075;
  const VAD_HANGOVER_FRAMES = 8; // ~320ms tail so word endings never clip

  const te = new TextEncoder();
  const td = new TextDecoder();

  let session = null;

  function concatBytes(parts) {
    let total = 0;
    for (const p of parts) total += p.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  }

  async function encryptFrame(groupKey, kindByte, plainBytes) {
    if (!groupKey) {
      // Unencrypted fallback (never used when groupKey is present)
      const out = new Uint8Array(1 + 12 + plainBytes.byteLength);
      out[0] = kindByte;
      out.set(plainBytes, 13);
      return out;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, groupKey, plainBytes));
    const out = new Uint8Array(1 + 12 + ct.byteLength);
    out[0] = kindByte;
    out.set(iv, 1);
    out.set(ct, 13);
    return out;
  }

  async function decryptFrame(groupKey, payload) {
    if (!groupKey) {
      return payload.subarray(12);
    }
    if (payload.byteLength <= 12) return null;
    const iv = payload.subarray(0, 12);
    const ct = payload.subarray(12);
    try {
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, groupKey, ct);
      return new Uint8Array(pt);
    } catch {
      return null;
    }
  }

  function downsampleTo16k(float32, srcRate) {
    if (srcRate === TARGET_SR) {
      const out = new Int16Array(float32.length);
      for (let i = 0; i < float32.length; i++) {
        const s = Math.max(-1, Math.min(1, float32[i]));
        out[i] = s < 0 ? s * 32768 : s * 32767;
      }
      return out;
    }
    const ratio = srcRate / TARGET_SR;
    const newLen = Math.floor(float32.length / ratio);
    const out = new Int16Array(newLen);
    for (let i = 0; i < newLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(float32.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let cnt = 0;
      for (let j = start; j < end; j++) {
        sum += float32[j];
        cnt++;
      }
      const s = Math.max(-1, Math.min(1, cnt ? sum / cnt : 0));
      out[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return out;
  }

  function calcRMSInt16(int16) {
    let sum = 0;
    for (let i = 0; i < int16.length; i++) {
      const f = int16[i] / 32768;
      sum += f * f;
    }
    return Math.sqrt(sum / Math.max(1, int16.length));
  }

  function scheduleRemoteAudio(s, senderId, pcmBytes) {
    if (!s.audioCtx || pcmBytes.byteLength < 2) return;
    const sampleCount = Math.floor(pcmBytes.byteLength / 2);
    const dv = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
    const float32 = new Float32Array(sampleCount);
    let sumSq = 0;
    for (let i = 0; i < sampleCount; i++) {
      const f = dv.getInt16(i * 2, true) / 32768;
      float32[i] = f;
      sumSq += f * f;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, sampleCount));
    if (rms > VAD_THRESHOLD) {
      markSpeaking(s, senderId);
    }

    const buf = s.audioCtx.createBuffer(1, sampleCount, TARGET_SR);
    buf.getChannelData(0).set(float32);
    const src = s.audioCtx.createBufferSource();
    src.buffer = buf;
    src.connect(s.audioCtx.destination);

    const now = s.audioCtx.currentTime;
    let spk = s.speakers.get(senderId);
    if (!spk) {
      spk = { nextPlayAt: now + 0.045 };
      s.speakers.set(senderId, spk);
    }
    if (spk.nextPlayAt < now + 0.008 || spk.nextPlayAt > now + 0.28) {
      spk.nextPlayAt = now + 0.045;
    }
    src.start(spk.nextPlayAt);
    spk.nextPlayAt += buf.duration;
  }

  function markSpeaking(s, userId) {
    if (!s) return;
    const prev = s.speakingTimers.get(userId);
    if (!prev) {
      s.opts.onSpeaking?.(userId, true);
    } else {
      clearTimeout(prev);
    }
    s.speakingTimers.set(userId, setTimeout(() => {
      if (!session || session !== s) return;
      s.speakingTimers.delete(userId);
      s.opts.onSpeaking?.(userId, false);
    }, 520));
  }

  function startVideoCaptureLoop(s) {
    stopVideoCaptureLoop(s);
    if (!s.localStream || s.camOff) return;
    const vTracks = s.localStream.getVideoTracks();
    if (!vTracks.length) return;

    const vid = document.createElement("video");
    vid.muted = true;
    vid.playsInline = true;
    vid.srcObject = new MediaStream(vTracks);
    vid.play().catch(() => {});

    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");

    s.captureVideoEl = vid;
    let encoding = false;
    s.videoTimer = setInterval(() => {
      if (!session || session !== s || s.camOff || encoding) return;
      if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return;
      if (s.ws.bufferedAmount > 180000) return; // adaptive backpressure
      if (!vid.videoWidth || !vid.videoHeight) return;

      encoding = true;
      // Cover-crop into 320x180
      const scale = Math.max(320 / vid.videoWidth, 180 / vid.videoHeight);
      const dw = vid.videoWidth * scale;
      const dh = vid.videoHeight * scale;
      ctx.drawImage(vid, (320 - dw) / 2, (180 - dh) / 2, dw, dh);
      canvas.toBlob(async (blob) => {
        try {
          if (!blob || !session || session !== s || s.camOff) return;
          const raw = new Uint8Array(await blob.arrayBuffer());
          const framed = await encryptFrame(s.groupKey, 2, raw);
          if (s.ws && s.ws.readyState === WebSocket.OPEN) {
            s.ws.send(framed);
          }
        } catch {} finally {
          encoding = false;
        }
      }, "image/jpeg", 0.58);
    }, 125); // ~8 fps
  }

  function stopVideoCaptureLoop(s) {
    if (!s) return;
    if (s.videoTimer) {
      clearInterval(s.videoTimer);
      s.videoTimer = null;
    }
    if (s.captureVideoEl) {
      try { s.captureVideoEl.srcObject = null; } catch {}
      s.captureVideoEl = null;
    }
  }

  async function join(opts) {
    if (session) leave();
    const kind = opts.kind === "video" ? "video" : "audio";
    let localStream;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: kind === "video" ? { facingMode: "user", width: { ideal: 640 }, height: { ideal: 360 } } : false,
      });
    } catch (err) {
      if (kind === "video") {
        // Fallback to audio-only if camera isn't available
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        });
      } else {
        throw err;
      }
    }

    const hasVideo = localStream.getVideoTracks().length > 0;
    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    const audioCtx = new AudioCtx();
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${location.host}/ws/group-call/${encodeURIComponent(opts.convId)}?kind=${hasVideo ? "video" : "audio"}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";

    const s = {
      convId: opts.convId,
      kind: hasVideo ? "video" : "audio",
      groupKey: opts.groupKey || null,
      myUserId: opts.myUserId,
      opts,
      ws,
      localStream,
      audioCtx,
      muted: false,
      camOff: !hasVideo,
      speakers: new Map(),
      speakingTimers: new Map(),
      videoUrls: new Map(),
      videoTimer: null,
      captureVideoEl: null,
      pcmAccum: new Int16Array(0),
      vadHangover: 0,
      scriptNode: null,
      sourceNode: null,
      zeroGain: null,
      closed: false,
    };
    session = s;

    // Setup microphone PCM capture pipeline
    const sourceNode = audioCtx.createMediaStreamSource(localStream);
    const scriptNode = audioCtx.createScriptProcessor(2048, 1, 1);
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0; // prevent local mic feedback

    scriptNode.onaudioprocess = (ev) => {
      if (!session || session !== s || s.closed || s.muted) return;
      if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return;
      const input = ev.inputBuffer.getChannelData(0);
      const down = downsampleTo16k(input, audioCtx.sampleRate);
      const combined = new Int16Array(s.pcmAccum.length + down.length);
      combined.set(s.pcmAccum, 0);
      combined.set(down, s.pcmAccum.length);

      let offset = 0;
      while (offset + FRAME_SAMPLES <= combined.length) {
        const frame = combined.subarray(offset, offset + FRAME_SAMPLES);
        offset += FRAME_SAMPLES;
        const rms = calcRMSInt16(frame);
        if (rms > VAD_THRESHOLD) {
          s.vadHangover = VAD_HANGOVER_FRAMES;
          markSpeaking(s, s.myUserId);
        }
        if (s.vadHangover > 0) {
          s.vadHangover--;
          const rawBytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength).slice();
          encryptFrame(s.groupKey, 1, rawBytes).then((framed) => {
            if (session === s && !s.closed && s.ws.readyState === WebSocket.OPEN && s.ws.bufferedAmount < 120000) {
              s.ws.send(framed);
            }
          }).catch(() => {});
        }
      }
      s.pcmAccum = combined.slice(offset);
    };

    sourceNode.connect(scriptNode);
    scriptNode.connect(zeroGain);
    zeroGain.connect(audioCtx.destination);
    s.sourceNode = sourceNode;
    s.scriptNode = scriptNode;
    s.zeroGain = zeroGain;

    ws.onopen = () => {
      if (session !== s) return;
      sendState(s);
      if (!s.camOff) startVideoCaptureLoop(s);
    };

    ws.onmessage = async (ev) => {
      if (session !== s || s.closed) return;
      if (typeof ev.data === "string") {
        try {
          const env = JSON.parse(ev.data);
          if (env.type === "roomState" && env.data) {
            s.opts.onRoomState?.(env.data);
          }
        } catch {}
        return;
      }
      // Binary controller-routed frame: [1B kind] [1B senderIdLen] [senderId] [12B iv + ciphertext]
      const buf = new Uint8Array(ev.data);
      if (buf.byteLength < 15) return;
      const mediaKind = buf[0];
      const idLen = buf[1];
      if (2 + idLen >= buf.byteLength) return;
      const senderId = td.decode(buf.subarray(2, 2 + idLen));
      if (!senderId || senderId === s.myUserId) return;
      const payload = buf.subarray(2 + idLen);
      const plain = await decryptFrame(s.groupKey, payload);
      if (!plain || session !== s || s.closed) return;

      if (mediaKind === 1) {
        scheduleRemoteAudio(s, senderId, plain);
      } else if (mediaKind === 2) {
        const blob = new Blob([plain], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        const oldUrl = s.videoUrls.get(senderId);
        s.videoUrls.set(senderId, url);
        s.opts.onVideoFrame?.(senderId, url);
        if (oldUrl) {
          setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch {} }, 1000);
        }
      }
    };

    ws.onclose = () => {
      if (session === s && !s.closed) {
        leave();
        opts.onClose?.();
      }
    };
    ws.onerror = () => {
      opts.onError?.();
    };

    return { localStream, hasVideo };
  }

  function sendState(s) {
    if (!s?.ws || s.ws.readyState !== WebSocket.OPEN) return;
    s.ws.send(JSON.stringify({
      type: "state",
      data: { muted: s.muted, camOff: s.camOff },
    }));
  }

  function setMuted(muted) {
    if (!session) return false;
    session.muted = !!muted;
    session.localStream?.getAudioTracks().forEach((t) => { t.enabled = !session.muted; });
    sendState(session);
    return session.muted;
  }

  async function setCamOff(camOff) {
    if (!session) return true;
    const targetOff = !!camOff;
    if (!targetOff) {
      // Ensure we have a video track (allows upgrading an audio group call to video!)
      let vTracks = session.localStream?.getVideoTracks() || [];
      if (!vTracks.length) {
        const camStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 360 } },
        });
        for (const t of camStream.getVideoTracks()) {
          session.localStream.addTrack(t);
        }
        vTracks = session.localStream.getVideoTracks();
      }
      vTracks.forEach((t) => { t.enabled = true; });
      session.camOff = false;
      session.kind = "video";
      startVideoCaptureLoop(session);
    } else {
      session.camOff = true;
      session.localStream?.getVideoTracks().forEach((t) => { t.enabled = false; });
      stopVideoCaptureLoop(session);
    }
    sendState(session);
    return session.camOff;
  }

  function leave() {
    const s = session;
    if (!s) return;
    session = null;
    s.closed = true;
    stopVideoCaptureLoop(s);
    for (const t of s.speakingTimers.values()) clearTimeout(t);
    s.speakingTimers.clear();
    for (const url of s.videoUrls.values()) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    s.videoUrls.clear();
    try { s.sourceNode?.disconnect(); } catch {}
    try { s.scriptNode?.disconnect(); } catch {}
    try { s.zeroGain?.disconnect(); } catch {}
    try { s.audioCtx?.close(); } catch {}
    s.localStream?.getTracks().forEach((t) => t.stop());
    try { s.ws?.close(); } catch {}
  }

  function isActive() {
    return !!session;
  }

  function getLocalStream() {
    return session?.localStream || null;
  }

  global.MAppGroupCall = {
    join,
    leave,
    setMuted,
    setCamOff,
    isActive,
    getLocalStream,
  };
})(window);
