// OnlyUs Interactive World Map Engine (zero external dependencies!)
// Supports ready-made CARTO Dark Matter & OpenStreetMap tiles PLUS a built-in
// simplified vector worldmap (shown seamlessly offline or via "Simple" style).
window.MAPP_MAP = (() => {
  const TILE_SIZE = 256;
  const MIN_ZOOM = 1.6;
  const MAX_ZOOM = 17;

  // Simplified low-poly continent polygons ([lng, lat] pairs) for instant offline / Simple map mode.
  const CONTINENTS = [
    // North America
    [[-168,66],[-162,71],[-140,70],[-125,70],[-95,70],[-82,66],[-78,61],[-65,60],[-53,48],[-60,44],[-70,42],[-76,35],[-81,25],[-83,30],[-90,29],[-97,26],[-97,19],[-88,21],[-83,10],[-78,8],[-85,11],[-93,15],[-105,20],[-112,28],[-117,32],[-124,41],[-125,49],[-136,58],[-152,60],[-165,60],[-168,66]],
    // Greenland
    [[-52,60],[-42,60],[-34,68],[-20,76],[-22,82],[-42,83],[-62,81],[-72,76],[-56,70],[-52,60]],
    // South America
    [[-78,9],[-72,12],[-62,10],[-50,1],[-35,-6],[-38,-14],[-41,-22],[-49,-28],[-54,-34],[-62,-40],[-66,-48],[-68,-55],[-74,-52],[-73,-41],[-71,-30],[-71,-18],[-81,-5],[-79,2],[-78,9]],
    // Europe
    [[-10,36],[-9,43],[-2,43],[-5,48],[2,51],[6,53],[9,55],[11,58],[5,61],[11,65],[20,70],[31,70],[42,67],[58,68],[60,55],[48,46],[39,47],[30,46],[28,41],[23,37],[19,40],[16,44],[13,45],[16,41],[15,38],[12,42],[8,44],[3,43],[-1,38],[-6,36],[-10,36]],
    // UK & Ireland
    [[-6,50],[1,51],[2,53],[-2,56],[-5,58],[-6,55],[-5,52],[-6,50]],
    // Africa
    [[-17,15],[-13,28],[-6,36],[10,37],[12,33],[25,32],[33,31],[40,18],[43,12],[51,11],[49,4],[41,-2],[40,-11],[35,-24],[28,-33],[18,-35],[15,-26],[12,-16],[12,-6],[9,4],[2,6],[-8,5],[-15,10],[-17,15]],
    // Madagascar
    [[44,-25],[47,-25],[50,-15],[49,-12],[45,-16],[44,-25]],
    // Asia
    [[26,41],[36,37],[35,31],[43,13],[53,16],[60,22],[56,26],[50,30],[62,25],[68,23],[73,19],[77,8],[81,14],[87,22],[92,22],[97,16],[101,13],[103,2],[105,10],[109,13],[108,21],[114,22],[121,25],[122,31],[120,38],[126,35],[129,35],[129,40],[135,44],[141,53],[143,59],[156,60],[163,60],[170,66],[179,66],[160,70],[135,72],[105,76],[82,73],[68,70],[60,68],[58,55],[50,46],[40,42],[26,41]],
    // Japan
    [[130,32],[136,34],[141,36],[141,41],[145,44],[141,45],[139,40],[136,37],[131,34],[130,32]],
    // Indonesia / Borneo / New Guinea
    [[96,5],[105,-6],[115,-8],[114,-6],[104,-2],[96,5]],
    [[109,1],[118,5],[118,-3],[110,-3],[109,1]],
    [[131,-2],[141,-3],[150,-10],[146,-9],[136,-5],[131,-2]],
    // Australia
    [[114,-22],[122,-18],[131,-12],[136,-12],[142,-11],[146,-18],[153,-26],[151,-34],[146,-38],[138,-35],[130,-32],[115,-34],[113,-26],[114,-22]],
    // New Zealand
    [[167,-46],[173,-42],[178,-37],[174,-35],[172,-41],[167,-46]],
  ];

  const TILE_PROVIDERS = {
    dark: {
      label: "Dark",
      bg: "#090d14",
      cacheGroup: "osm",
      filter: "invert(1) hue-rotate(188deg) brightness(0.74) contrast(1.14) saturate(0.42)",
      url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
      attribution: "© OpenStreetMap contributors",
    },
    street: {
      label: "Street",
      bg: "#cfe2f3",
      cacheGroup: "osm",
      filter: "none",
      url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
      attribution: "© OpenStreetMap contributors",
    },
    simple: {
      label: "Simple",
      bg: "#070a10",
      cacheGroup: "",
      filter: "none",
      url: null,
      attribution: "Simplified World Map (Offline)",
    },
  };

  function clampLat(lat) {
    return Math.max(-85.05112878, Math.min(85.05112878, lat));
  }

  function wrapLng(lng) {
    let x = ((lng + 180) % 360 + 360) % 360 - 180;
    return x === -180 && lng > 0 ? 180 : x;
  }

  function projectWorld(lat, lng, zoom) {
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const x = ((lng + 180) / 360) * scale;
    const sinLat = Math.sin((clampLat(lat) * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
    return { x, y };
  }

  function unprojectWorld(wx, wy, zoom) {
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const lng = wrapLng((wx / scale) * 360 - 180);
    const n = Math.PI - (2 * Math.PI * wy) / scale;
    const lat = clampLat((180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))));
    return { lat, lng };
  }

  function create(containerEl, opts = {}) {
    const canvas = document.createElement("canvas");
    canvas.className = "loc-map-canvas";
    const pinsLayer = document.createElement("div");
    pinsLayer.className = "loc-pins-layer";
    const scaleBar = document.createElement("div");
    scaleBar.className = "loc-scale-bar";
    const attrEl = document.createElement("div");
    attrEl.className = "loc-map-attr";

    containerEl.innerHTML = "";
    containerEl.append(canvas, pinsLayer, scaleBar, attrEl);

    const ctx = canvas.getContext("2d");
    const tileCache = new Map();
    const maxCacheTiles = 180;

    const state = {
      lat: 22,
      lng: 10,
      zoom: 2.2,
      style: opts.style || "dark",
      width: 600,
      height: 400,
      dpr: Math.min(window.devicePixelRatio || 1, 2),
      pins: [],
      selectedId: "",
      hasAutoFitted: false,
      pickMode: false,
      onPickLatLng: null,
    };

    let rafId = 0;
    let animId = 0;

    function requestRender() {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        render();
      });
    }

    function resize() {
      const rect = containerEl.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      state.width = Math.round(rect.width);
      state.height = Math.round(rect.height);
      state.dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(state.width * state.dpr);
      canvas.height = Math.round(state.height * state.dpr);
      canvas.style.width = `${state.width}px`;
      canvas.style.height = `${state.height}px`;
      requestRender();
    }

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    if (ro) ro.observe(containerEl);

    function latLngToScreen(lat, lng) {
      const c = projectWorld(state.lat, state.lng, state.zoom);
      const p = projectWorld(lat, lng, state.zoom);
      const worldW = TILE_SIZE * Math.pow(2, state.zoom);
      let dx = p.x - c.x;
      if (dx > worldW / 2) dx -= worldW;
      if (dx < -worldW / 2) dx += worldW;
      return {
        x: state.width / 2 + dx,
        y: state.height / 2 + (p.y - c.y),
      };
    }

    function getTile(styleKey, z, x, y) {
      const prov = TILE_PROVIDERS[styleKey];
      if (!prov || !prov.url) return null;
      const n = Math.pow(2, z);
      if (y < 0 || y >= n) return null;
      const wx = ((x % n) + n) % n;
      const key = `${prov.cacheGroup || styleKey}/${z}/${wx}/${y}`;
      let entry = tileCache.get(key);
      if (entry) return entry;
      if (tileCache.size > maxCacheTiles) {
        const oldest = tileCache.keys().next().value;
        tileCache.delete(oldest);
      }
      const img = new Image();
      img.crossOrigin = "anonymous";
      entry = { img, loaded: false, error: false };
      img.onload = () => {
        entry.loaded = true;
        requestRender();
      };
      img.onerror = () => {
        entry.error = true;
      };
      img.src = prov.url(z, wx, y);
      tileCache.set(key, entry);
      return entry;
    }

    function drawSimpleWorld(c) {
      const isLight = state.style === "street";
      const worldW = TILE_SIZE * Math.pow(2, state.zoom);
      const copies = [-1, 0, 1];

      // Subtle lat/lng graticule
      ctx.strokeStyle = isLight ? "rgba(30,64,100,0.12)" : "rgba(148,163,184,0.08)";
      ctx.lineWidth = 1;
      for (let lat = -60; lat <= 60; lat += 30) {
        const pt = projectWorld(lat, 0, state.zoom);
        const sy = state.height / 2 + (pt.y - c.y);
        if (sy < -10 || sy > state.height + 10) continue;
        ctx.beginPath();
        ctx.moveTo(0, sy);
        ctx.lineTo(state.width, sy);
        ctx.stroke();
      }
      for (let lng = -150; lng <= 180; lng += 30) {
        const pt = projectWorld(0, lng, state.zoom);
        for (const rep of copies) {
          const sx = state.width / 2 + (pt.x - c.x) + rep * worldW;
          if (sx < -10 || sx > state.width + 10) continue;
          ctx.beginPath();
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, state.height);
          ctx.stroke();
        }
      }

      // Simplified continent silhouettes (dark charcoal land + subtle deep-blue coastlines on near-black ocean)
      ctx.fillStyle = isLight ? "#dce8d5" : "#1a2029";
      ctx.strokeStyle = isLight ? "#9cb89a" : "rgba(59, 130, 246, 0.34)";
      ctx.lineWidth = 1.15;

      for (const rep of copies) {
        const offsetX = rep * worldW;
        for (const poly of CONTINENTS) {
          ctx.beginPath();
          for (let i = 0; i < poly.length; i++) {
            const p = projectWorld(poly[i][1], poly[i][0], state.zoom);
            const sx = state.width / 2 + (p.x - c.x) + offsetX;
            const sy = state.height / 2 + (p.y - c.y);
            if (i === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          }
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    function drawTiles(c) {
      const prov = TILE_PROVIDERS[state.style];
      if (!prov || !prov.url) return;
      const z = Math.max(1, Math.min(18, Math.round(state.zoom)));
      const scaleFactor = Math.pow(2, state.zoom - z);
      const drawTileSize = TILE_SIZE * scaleFactor;
      const zCenter = projectWorld(state.lat, state.lng, z);
      const leftTile = Math.floor((zCenter.x - state.width / (2 * scaleFactor)) / TILE_SIZE) - 1;
      const rightTile = Math.ceil((zCenter.x + state.width / (2 * scaleFactor)) / TILE_SIZE) + 1;
      const topTile = Math.floor((zCenter.y - state.height / (2 * scaleFactor)) / TILE_SIZE) - 1;
      const bottomTile = Math.ceil((zCenter.y + state.height / (2 * scaleFactor)) / TILE_SIZE) + 1;
      const n = Math.pow(2, z);

      ctx.save();
      if (prov.filter && prov.filter !== "none" && "filter" in ctx) {
        ctx.filter = prov.filter;
      }
      for (let ty = Math.max(0, topTile); ty <= Math.min(n - 1, bottomTile); ty++) {
        for (let tx = leftTile; tx <= rightTile; tx++) {
          const entry = getTile(state.style, z, tx, ty);
          if (!entry || !entry.loaded) continue;
          const dx = state.width / 2 + (tx * TILE_SIZE - zCenter.x) * scaleFactor;
          const dy = state.height / 2 + (ty * TILE_SIZE - zCenter.y) * scaleFactor;
          ctx.drawImage(entry.img, Math.floor(dx), Math.floor(dy), Math.ceil(drawTileSize) + 1, Math.ceil(drawTileSize) + 1);
        }
      }
      ctx.restore();
    }

    function drawAccuracyHalos() {
      const metersPerPx = (156543.03392 * Math.cos((state.lat * Math.PI) / 180)) / Math.pow(2, state.zoom);
      for (const pin of state.pins) {
        if (!pin.accuracy || pin.accuracy <= 0) continue;
        const radiusPx = pin.accuracy / Math.max(metersPerPx, 0.01);
        if (radiusPx < 10 || radiusPx > 260) continue;
        const pt = latLngToScreen(pin.lat, pin.lng);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, radiusPx, 0, Math.PI * 2);
        ctx.fillStyle = pin.transport === "p2p" ? "rgba(16, 185, 129, 0.14)" : "rgba(59, 130, 246, 0.14)";
        ctx.fill();
        ctx.strokeStyle = pin.transport === "p2p" ? "rgba(16, 185, 129, 0.42)" : "rgba(59, 130, 246, 0.42)";
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    }

    function updateScaleBar() {
      const metersPerPx = (156543.03392 * Math.cos((state.lat * Math.PI) / 180)) / Math.pow(2, state.zoom);
      const targetMeters = metersPerPx * 96;
      const steps = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 250000, 500000, 1000000, 2000000, 5000000];
      let chosen = steps[steps.length - 1];
      for (const s of steps) {
        if (s >= targetMeters * 0.6) {
          chosen = s;
          break;
        }
      }
      const px = Math.max(36, Math.min(130, Math.round(chosen / Math.max(metersPerPx, 0.01))));
      const label = chosen >= 1000 ? `${(chosen / 1000).toLocaleString()} km` : `${chosen} m`;
      scaleBar.innerHTML = `<span class="loc-scale-line" style="width:${px}px"></span><span>${label} · z${state.zoom.toFixed(1)}</span>`;
      const prov = TILE_PROVIDERS[state.style] || TILE_PROVIDERS.dark;
      attrEl.textContent = prov.attribution;
    }

    function syncPins() {
      const existing = new Map();
      for (const el of Array.from(pinsLayer.children)) {
        existing.set(el.dataset.uid, el);
      }
      const seen = new Set();
      for (const pin of state.pins) {
        seen.add(pin.userId);
        let el = existing.get(pin.userId);
        if (!el) {
          el = document.createElement("button");
          el.type = "button";
          el.className = "loc-pin";
          el.dataset.uid = pin.userId;
          el.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.selectedId = pin.userId;
            opts.onPinClick?.(pin);
            requestRender();
          });
          pinsLayer.appendChild(el);
        }
        const isP2P = pin.transport === "p2p";
        const isTag = pin.transport === "tag";
        const isOnline = !!pin.online;
        el.className =
          "loc-pin" +
          (isTag ? " is-tag" : (isP2P ? " is-p2p" : " is-ctrl")) +
          (isOnline ? " is-online" : " is-offline") +
          (pin.userId === state.selectedId ? " selected" : "") +
          (pin.isSelf ? " is-self" : "");

        if (el.dataset.renderedSig !== `${pin.nickname}|${pin.hasPhoto}|${isP2P}|${isTag}|${isOnline}`) {
          el.dataset.renderedSig = `${pin.nickname}|${pin.hasPhoto}|${isP2P}|${isTag}|${isOnline}`;
          el.innerHTML = `
            <span class="loc-pin-pulse"></span>
            <span class="loc-pin-av avatar xs"></span>
            <span class="loc-pin-tag"></span>
          `;
          const avEl = el.querySelector(".loc-pin-av");
          if (opts.renderAvatar) {
            opts.renderAvatar(avEl, { id: pin.userId, nickname: pin.nickname, hasPhoto: pin.hasPhoto }, false);
          } else {
            avEl.textContent = (pin.nickname || "?").slice(0, 1).toUpperCase();
          }
          const tag = el.querySelector(".loc-pin-tag");
          const prefix = isTag ? "📌 " : "";
          tag.textContent = prefix + (pin.isSelf ? `${pin.nickname} (You)` : pin.nickname);
        }

        const pt = latLngToScreen(pin.lat, pin.lng);
        const visible = pt.x >= -60 && pt.x <= state.width + 60 && pt.y >= -60 && pt.y <= state.height + 60;
        el.hidden = !visible;
        if (visible) {
          el.style.transform = `translate(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px)`;
        }
      }
      for (const [uid, el] of existing.entries()) {
        if (!seen.has(uid)) el.remove();
      }
    }

    function render() {
      const prov = TILE_PROVIDERS[state.style] || TILE_PROVIDERS.dark;
      ctx.save();
      ctx.scale(state.dpr, state.dpr);
      if (state.style === "simple") {
        const grad = ctx.createRadialGradient(
          state.width * 0.5, state.height * 0.45, 20,
          state.width * 0.5, state.height * 0.5, Math.max(state.width, state.height) * 0.75
        );
        grad.addColorStop(0, "#0c1424");
        grad.addColorStop(1, "#06080d");
        ctx.fillStyle = grad;
      } else {
        ctx.fillStyle = prov.bg;
      }
      ctx.fillRect(0, 0, state.width, state.height);

      const c = projectWorld(state.lat, state.lng, state.zoom);
      drawSimpleWorld(c);
      if (state.style !== "simple") {
        drawTiles(c);
      }
      drawAccuracyHalos();
      ctx.restore();

      syncPins();
      updateScaleBar();
    }

    function animateTo(targetLat, targetLng, targetZoom, durationMs = 340) {
      if (animId) cancelAnimationFrame(animId);
      const startLat = state.lat;
      const startLng = state.lng;
      const startZoom = state.zoom;
      const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
      const clampedLat = clampLat(targetLat);
      let dLng = wrapLng(targetLng) - startLng;
      if (dLng > 180) dLng -= 360;
      if (dLng < -180) dLng += 360;
      const t0 = performance.now();

      function step(nowMs) {
        const t = Math.min(1, (nowMs - t0) / durationMs);
        const ease = 1 - Math.pow(1 - t, 3);
        state.lat = clampLat(startLat + (clampedLat - startLat) * ease);
        state.lng = wrapLng(startLng + dLng * ease);
        state.zoom = startZoom + (clampedZoom - startZoom) * ease;
        render();
        if (t < 1) {
          animId = requestAnimationFrame(step);
        } else {
          animId = 0;
        }
      }
      animId = requestAnimationFrame(step);
    }

    function fitToPins(animate = true) {
      const pins = state.pins;
      if (!pins.length) {
        if (animate) animateTo(22, 10, 2.2);
        else {
          state.lat = 22;
          state.lng = 10;
          state.zoom = 2.2;
          requestRender();
        }
        return;
      }
      if (pins.length === 1) {
        const p = pins[0];
        if (animate) animateTo(p.lat, p.lng, 12);
        else {
          state.lat = clampLat(p.lat);
          state.lng = wrapLng(p.lng);
          state.zoom = 12;
          requestRender();
        }
        return;
      }

      // Compute tight Mercator bounds across all pins at reference zoom 0
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of pins) {
        const pt = projectWorld(p.lat, p.lng, 0);
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      const padX = Math.max(80, state.width * 0.22);
      const padY = Math.max(80, state.height * 0.24);
      const availW = Math.max(120, state.width - padX);
      const availH = Math.max(120, state.height - padY);
      const spanX = Math.max(maxX - minX, 0.0005);
      const spanY = Math.max(maxY - minY, 0.0005);

      const zoomX = Math.log2(availW / spanX);
      const zoomY = Math.log2(availH / spanY);
      const targetZoom = Math.max(MIN_ZOOM, Math.min(14.5, Math.min(zoomX, zoomY)));
      const center = unprojectWorld((minX + maxX) / 2, (minY + maxY) / 2, 0);

      if (animate) animateTo(center.lat, center.lng, targetZoom);
      else {
        state.lat = center.lat;
        state.lng = center.lng;
        state.zoom = targetZoom;
        requestRender();
      }
    }

    // --- Pointer Drag, Wheel Zoom, Double-Click Zoom, Touch Pinch Zoom ---
    let dragStart = null;
    let dragMoved = 0;
    let pinchStart = null;

    containerEl.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.target.closest(".loc-pin")) return;
      if (animId) { cancelAnimationFrame(animId); animId = 0; }
      dragMoved = 0;
      dragStart = { x: e.clientX, y: e.clientY, c: projectWorld(state.lat, state.lng, state.zoom) };
      containerEl.classList.add("is-dragging");
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragStart) return;
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      dragMoved = Math.max(dragMoved, Math.hypot(dx, dy));
      const next = unprojectWorld(dragStart.c.x - dx, dragStart.c.y - dy, state.zoom);
      state.lat = next.lat;
      state.lng = next.lng;
      requestRender();
    });

    window.addEventListener("mouseup", () => {
      if (!dragStart) return;
      dragStart = null;
      containerEl.classList.remove("is-dragging");
    });

    containerEl.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (animId) { cancelAnimationFrame(animId); animId = 0; }
      const rect = containerEl.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const beforeC = projectWorld(state.lat, state.lng, state.zoom);
      const anchor = unprojectWorld(beforeC.x + (mx - state.width / 2), beforeC.y + (my - state.height / 2), state.zoom);

      const delta = -Math.sign(e.deltaY) * Math.min(0.65, Math.abs(e.deltaY) * 0.004 + 0.25);
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom + delta));
      state.zoom = nextZoom;

      const afterA = projectWorld(anchor.lat, anchor.lng, state.zoom);
      const nextCenter = unprojectWorld(afterA.x - (mx - state.width / 2), afterA.y - (my - state.height / 2), state.zoom);
      state.lat = nextCenter.lat;
      state.lng = nextCenter.lng;
      requestRender();
    }, { passive: false });

    containerEl.addEventListener("dblclick", (e) => {
      if (e.target.closest(".loc-pin")) return;
      const rect = containerEl.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const c = projectWorld(state.lat, state.lng, state.zoom);
      const target = unprojectWorld(c.x + (mx - state.width / 2), c.y + (my - state.height / 2), state.zoom);
      animateTo(target.lat, target.lng, state.zoom + 1.5);
    });

    containerEl.addEventListener("touchstart", (e) => {
      if (e.target.closest(".loc-pin")) return;
      if (animId) { cancelAnimationFrame(animId); animId = 0; }
      if (e.touches.length === 1) {
        dragStart = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          c: projectWorld(state.lat, state.lng, state.zoom),
        };
        pinchStart = null;
      } else if (e.touches.length === 2) {
        dragStart = null;
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchStart = { dist: Math.max(10, dist), zoom: state.zoom };
      }
    }, { passive: true });

    containerEl.addEventListener("touchmove", (e) => {
      if (e.touches.length === 1 && dragStart) {
        e.preventDefault();
        const dx = e.touches[0].clientX - dragStart.x;
        const dy = e.touches[0].clientY - dragStart.y;
        const next = unprojectWorld(dragStart.c.x - dx, dragStart.c.y - dy, state.zoom);
        state.lat = next.lat;
        state.lng = next.lng;
        requestRender();
      } else if (e.touches.length === 2 && pinchStart) {
        e.preventDefault();
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const ratio = dist / pinchStart.dist;
        state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinchStart.zoom + Math.log2(ratio)));
        requestRender();
      }
    }, { passive: false });

    containerEl.addEventListener("touchend", () => {
      dragStart = null;
      pinchStart = null;
    }, { passive: true });

    containerEl.addEventListener("click", (e) => {
      if (state.pickMode && typeof state.onPickLatLng === "function") {
        if (dragMoved > 6) return;
        const rect = containerEl.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const c = projectWorld(state.lat, state.lng, state.zoom);
        const picked = unprojectWorld(c.x + (mx - state.width / 2), c.y + (my - state.height / 2), state.zoom);
        state.onPickLatLng(picked.lat, picked.lng);
        return;
      }
      if (!e.target.closest(".loc-pin") && state.selectedId) {
        state.selectedId = "";
        opts.onPinClick?.(null);
        requestRender();
      }
    });

    resize();

    return {
      resize,
      setPins(pins, autoFit = false) {
        const hadNone = state.pins.length === 0;
        state.pins = Array.isArray(pins) ? pins : [];
        if (autoFit || (!state.hasAutoFitted && state.pins.length > 0) || (hadNone && state.pins.length > 0)) {
          state.hasAutoFitted = true;
          fitToPins(false);
        } else {
          requestRender();
        }
      },
      setSelected(userId) {
        state.selectedId = userId || "";
        requestRender();
      },
      fitToPins() {
        state.hasAutoFitted = true;
        fitToPins(true);
      },
      focus(lat, lng, zoom = 13) {
        animateTo(lat, lng, zoom);
      },
      zoomIn() {
        animateTo(state.lat, state.lng, state.zoom + 1.2, 220);
      },
      zoomOut() {
        animateTo(state.lat, state.lng, state.zoom - 1.2, 220);
      },
      setStyle(styleKey) {
        if (!TILE_PROVIDERS[styleKey]) return;
        state.style = styleKey;
        requestRender();
      },
      getStyle() {
        return state.style;
      },
      setPickMode(enabled, onPick) {
        state.pickMode = !!enabled;
        state.onPickLatLng = enabled ? onPick : null;
        containerEl.classList.toggle("is-picking", state.pickMode);
      },
    };
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  return { create, haversineKm };
})();
