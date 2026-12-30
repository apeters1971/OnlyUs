// OnlyUs Live & Planned Streams Broadcast Engine (1-to-Many Controller Relay over WebSocket)
(function (global) {
  "use strict";

  const TARGET_SR = 16000;
  const FRAME_SAMPLES = 640; // 40ms @ 16kHz Int16 PCM
  const VAD_THRESHOLD = 0.006;
  const VAD_HANGOVER_FRAMES = 10;

  let active = null;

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

  function startHostVideoLoop(s) {
    stopHostVideoLoop(s);
    if (!s.videoStream || s.camOff) return;
    const vTracks = s.videoStream.getVideoTracks();
    if (!vTracks.length) return;

    const vid = document.createElement("video");
    vid.muted = true;
    vid.playsInline = true;
    vid.srcObject = new MediaStream(vTracks);
    vid.play().catch(() => {});

    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext("2d");

    s.captureVideoEl = vid;
    let encoding = false;
    s.videoTimer = setInterval(() => {
      if (!active || active !== s || s.camOff || encoding) return;
      if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return;
      if (s.ws.bufferedAmount > 320000) return;
      if (!vid.videoWidth || !vid.videoHeight) return;

      encoding = true;
      const scale = Math.max(640 / vid.videoWidth, 360 / vid.videoHeight);
      const dw = vid.videoWidth * scale;
      const dh = vid.videoHeight * scale;
      ctx.drawImage(vid, (640 - dw) / 2, (360 - dh) / 2, dw, dh);
      canvas.toBlob(async (blob) => {
        try {
          if (!blob || !active || active !== s || s.camOff) return;
          const raw = new Uint8Array(await blob.arrayBuffer());
          const framed = new Uint8Array(1 + raw.byteLength);
          framed[0] = 2; // video
          framed.set(raw, 1);
          if (s.ws && s.ws.readyState === WebSocket.OPEN) {
            s.ws.send(framed);
          }
        } catch {} finally {
          encoding = false;
        }
      }, "image/jpeg", 0.68);
    }, 100); // ~10 fps crisp broadcast
  }

  function stopHostVideoLoop(s) {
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

  function sendHostState(s) {
    if (!s?.ws || s.ws.readyState !== WebSocket.OPEN) return;
    s.ws.send(JSON.stringify({
      type: "hostState",
      data: { muted: s.muted, camOff: s.camOff },
    }));
  }

  async function startHost(opts) {
    if (active) stop();
    const kind = opts.kind === "audio" ? "audio" : "video";
    let localStream;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: kind === "video" ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
    } catch (err) {
      if (kind === "video") {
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
    if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws/streams/${encodeURIComponent(opts.streamId)}?role=host`);
    ws.binaryType = "arraybuffer";

    const s = {
      role: "host",
      streamId: opts.streamId,
      kind: hasVideo ? "video" : "audio",
      opts,
      ws,
      localStream,
      videoStream: localStream,
      screenStream: null,
      audioCtx,
      muted: false,
      camOff: !hasVideo,
      pcmAccum: new Int16Array(0),
      vadHangover: 0,
      videoTimer: null,
      captureVideoEl: null,
      closed: false,
    };
    active = s;

    const sourceNode = audioCtx.createMediaStreamSource(localStream);
    const scriptNode = audioCtx.createScriptProcessor(2048, 1, 1);
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;

    scriptNode.onaudioprocess = (ev) => {
      if (!active || active !== s || s.closed || s.muted) return;
      if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return;
      const down = downsampleTo16k(ev.inputBuffer.getChannelData(0), audioCtx.sampleRate);
      const combined = new Int16Array(s.pcmAccum.length + down.length);
      combined.set(s.pcmAccum, 0);
      combined.set(down, s.pcmAccum.length);

      let offset = 0;
      while (offset + FRAME_SAMPLES <= combined.length) {
        const frame = combined.subarray(offset, offset + FRAME_SAMPLES);
        offset += FRAME_SAMPLES;
        const rms = calcRMSInt16(frame);
        if (rms > VAD_THRESHOLD) s.vadHangover = VAD_HANGOVER_FRAMES;
        if (s.vadHangover > 0) {
          s.vadHangover--;
          const raw = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
          const out = new Uint8Array(1 + raw.byteLength);
          out[0] = 1; // audio
          out.set(raw, 1);
          if (s.ws.readyState === WebSocket.OPEN && s.ws.bufferedAmount < 180000) {
            s.ws.send(out);
          }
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
      if (active !== s) return;
      sendHostState(s);
      if (!s.camOff) startHostVideoLoop(s);
    };
    ws.onmessage = (ev) => handleCommonText(s, ev);
    ws.onclose = () => {
      if (active === s && !s.closed) {
        stop();
        opts.onClose?.();
      }
    };
    return { localStream, hasVideo };
  }

  async function joinViewer(opts) {
    if (active) stop();
    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    const audioCtx = new AudioCtx();
    if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws/streams/${encodeURIComponent(opts.streamId)}?role=viewer`);
    ws.binaryType = "arraybuffer";

    const s = {
      role: "viewer",
      streamId: opts.streamId,
      opts,
      ws,
      audioCtx,
      viewerMuted: false,
      nextPlayAt: 0,
      lastVideoUrl: "",
      closed: false,
    };
    active = s;

    ws.onmessage = (ev) => {
      if (active !== s || s.closed) return;
      if (typeof ev.data === "string") {
        handleCommonText(s, ev);
        return;
      }
      const buf = new Uint8Array(ev.data);
      if (buf.byteLength < 3) return;
      const mediaKind = buf[0];
      const payload = buf.subarray(1);
      if (mediaKind === 1) {
        if (s.viewerMuted || !s.audioCtx) return;
        if (s.audioCtx.state === "suspended") s.audioCtx.resume().catch(() => {});
        const sampleCount = Math.floor(payload.byteLength / 2);
        if (sampleCount <= 0) return;
        const dv = new DataView(payload.buffer, payload.byteOffset, sampleCount * 2);
        const float32 = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          float32[i] = dv.getInt16(i * 2, true) / 32768;
        }
        const ab = s.audioCtx.createBuffer(1, sampleCount, TARGET_SR);
        ab.getChannelData(0).set(float32);
        const src = s.audioCtx.createBufferSource();
        src.buffer = ab;
        src.connect(s.audioCtx.destination);
        const now = s.audioCtx.currentTime;
        if (s.nextPlayAt < now + 0.01 || s.nextPlayAt > now + 0.35) {
          s.nextPlayAt = now + 0.05;
        }
        src.start(s.nextPlayAt);
        s.nextPlayAt += ab.duration;
        s.opts.onAudioActivity?.();
      } else if (mediaKind === 2) {
        const blob = new Blob([payload], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        const old = s.lastVideoUrl;
        s.lastVideoUrl = url;
        s.opts.onVideoFrame?.(url);
        if (old) setTimeout(() => { try { URL.revokeObjectURL(old); } catch {} }, 1000);
      }
    };
    ws.onclose = () => {
      if (active === s && !s.closed) {
        stop();
        opts.onClose?.();
      }
    };
  }

  function handleCommonText(s, ev) {
    if (typeof ev.data !== "string") return;
    try {
      const env = JSON.parse(ev.data);
      if (env.type === "streamRoomState" && env.data) s.opts.onRoomState?.(env.data);
      else if (env.type === "streamChat" && env.data) s.opts.onChat?.(env.data);
      else if (env.type === "streamReact" && env.data) s.opts.onReact?.(env.data);
    } catch {}
  }

  function setHostMuted(muted) {
    if (!active || active.role !== "host") return false;
    active.muted = !!muted;
    active.localStream?.getAudioTracks().forEach((t) => { t.enabled = !active.muted; });
    sendHostState(active);
    return active.muted;
  }

  async function setHostCamOff(camOff) {
    if (!active || active.role !== "host") return true;
    const off = !!camOff;
    if (!off) {
      let tracks = active.videoStream?.getVideoTracks() || [];
      if (!tracks.length) {
        const cam = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        for (const t of cam.getVideoTracks()) active.localStream.addTrack(t);
        active.videoStream = active.localStream;
        tracks = active.videoStream.getVideoTracks();
      }
      tracks.forEach((t) => { t.enabled = true; });
      active.camOff = false;
      startHostVideoLoop(active);
    } else {
      active.camOff = true;
      active.videoStream?.getVideoTracks().forEach((t) => { t.enabled = false; });
      stopHostVideoLoop(active);
    }
    sendHostState(active);
    return active.camOff;
  }

  async function toggleHostScreenShare(onStreamChange) {
    if (!active || active.role !== "host" || !navigator.mediaDevices?.getDisplayMedia) return false;
    if (active.screenStream) {
      active.screenStream.getTracks().forEach((t) => t.stop());
      active.screenStream = null;
      active.videoStream = active.localStream;
      if (!active.camOff) startHostVideoLoop(active);
      onStreamChange?.(active.videoStream, false);
      return false;
    }
    const ds = await navigator.mediaDevices.getDisplayMedia({ video: true });
    active.screenStream = ds;
    active.videoStream = ds;
    active.camOff = false;
    startHostVideoLoop(active);
    sendHostState(active);
    onStreamChange?.(ds, true);
    const vTrack = ds.getVideoTracks()[0];
    if (vTrack) {
      vTrack.onended = () => {
        if (active && active.screenStream === ds) {
          active.screenStream = null;
          active.videoStream = active.localStream;
          if (!active.camOff) startHostVideoLoop(active);
          onStreamChange?.(active.videoStream, false);
        }
      };
    }
    return true;
  }

  function setViewerMuted(muted) {
    if (!active || active.role !== "viewer") return false;
    active.viewerMuted = !!muted;
    return active.viewerMuted;
  }

  function sendChat(text) {
    if (!active?.ws || active.ws.readyState !== WebSocket.OPEN) return;
    const t = String(text || "").trim();
    if (!t) return;
    active.ws.send(JSON.stringify({ type: "chat", data: { text: t } }));
  }

  function sendReact(emoji) {
    if (!active?.ws || active.ws.readyState !== WebSocket.OPEN) return;
    active.ws.send(JSON.stringify({ type: "react", data: { emoji } }));
  }

  function stop() {
    const s = active;
    if (!s) return;
    active = null;
    s.closed = true;
    stopHostVideoLoop(s);
    if (s.lastVideoUrl) {
      try { URL.revokeObjectURL(s.lastVideoUrl); } catch {}
    }
    try { s.sourceNode?.disconnect(); } catch {}
    try { s.scriptNode?.disconnect(); } catch {}
    try { s.zeroGain?.disconnect(); } catch {}
    try { s.audioCtx?.close(); } catch {}
    s.screenStream?.getTracks().forEach((t) => t.stop());
    s.localStream?.getTracks().forEach((t) => t.stop());
    try { s.ws?.close(); } catch {}
  }

  global.MAppStream = {
    startHost,
    joinViewer,
    setHostMuted,
    setHostCamOff,
    toggleHostScreenShare,
    setViewerMuted,
    sendChat,
    sendReact,
    stop,
    isActive: () => !!active,
  };
})(window);
