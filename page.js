/*
 * YT Audio Only — page-context logic.
 *
 * Runs in the page's own JS world (manifest "world": "MAIN") so it can talk to
 * YouTube's player object directly. It does not have access to chrome.* APIs,
 * so it talks to content.js (isolated world) through window.postMessage.
 *
 * YouTube enforces Trusted Types, so this file never uses innerHTML,
 * insertAdjacentHTML, DOMParser or eval — only createElement/textContent.
 *
 * Audio visuals use HTMLMediaElement.captureStream(), which taps a copy of the
 * audio. The element keeps playing to the speakers normally (createMediaElementSource
 * would reroute the audio and can silence it, so it is deliberately not used).
 */
(() => {
  'use strict';

  if (window.__yaoLoaded) return;
  window.__yaoLoaded = true;

  const SELF_SRC = 'yao';
  const EXT_SRC = 'yao-ext';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const TAU = Math.PI * 2;

  // Ordered from lowest to highest. 'tiny' = 144p, 'small' = 240p.
  const QUALITY_ORDER = ['tiny', 'small', 'medium', 'large'];

  const CONTROLS_SELECTORS = [
    '.ytp-right-controls',
    '.ytp-chrome-controls .ytp-right-controls',
    '.ytp-chrome-bottom .ytp-chrome-controls'
  ];

  const BARS = 64; // spectrum resolution

  // Set to false for a plain, static "Audio only" screen (no audio analysis,
  // no canvas, no per-frame drawing).
  const SHOW_VISUALS = true;

  let enabled = false;
  let overlay = null;
  let overlayTitle = '';
  let lastTitleCheck = 0;
  let lastQualityTarget = '';
  let lastQualityApply = 0;

  const post = (msg) => {
    try {
      window.postMessage(Object.assign({ source: SELF_SRC }, msg), location.origin);
    } catch (_) {
      /* ignore */
    }
  };

  const getPlayer = () => document.getElementById('movie_player');

  const getVideo = () => {
    const player = getPlayer();
    return (
      (player && player.querySelector('video.html5-main-video')) ||
      (player && player.querySelector('video')) ||
      document.querySelector('video.html5-main-video')
    );
  };

  /* ------------------------------------------------------------------ *
   * Small DOM helpers (Trusted-Types safe)
   * ------------------------------------------------------------------ */

  const svgEl = (name, attrs) => {
    const node = document.createElementNS(SVG_NS, name);
    for (const key in attrs) node.setAttribute(key, attrs[key]);
    return node;
  };

  const createIcon = () => {
    const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
    svg.appendChild(svgEl('path', { d: 'M4 14.5v-2.5a8 8 0 0 1 16 0v2.5' }));
    svg.appendChild(svgEl('rect', { x: '2.6', y: '13.4', width: '4.4', height: '7.2', rx: '2.2' }));
    svg.appendChild(svgEl('rect', { x: '17', y: '13.4', width: '4.4', height: '7.2', rx: '2.2' }));
    return svg;
  };

  const div = (className, text) => {
    const node = document.createElement('div');
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  /* ------------------------------------------------------------------ *
   * Quality lock
   * ------------------------------------------------------------------ */

  const getVideoTitle = () => {
    const selectors = [
      'ytd-watch-metadata h1 yt-formatted-string',
      'ytd-watch-metadata h1',
      'h1.ytd-watch-metadata yt-formatted-string',
      'ytd-reel-player-header-renderer h2'
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      const text = el && el.textContent && el.textContent.trim();
      if (text) return text;
    }
    return (document.title || '').replace(/\s*-\s*YouTube\s*$/, '').trim() || 'YouTube';
  };

  // YouTube lists available levels from highest to lowest.
  const pickLowest = (player) => {
    let levels = [];
    try {
      levels = player.getAvailableQualityLevels() || [];
    } catch (_) {
      levels = [];
    }
    for (const quality of QUALITY_ORDER) {
      if (levels.includes(quality)) return quality;
    }
    const adaptive = levels.filter((quality) => quality && quality !== 'auto');
    return adaptive.length ? adaptive[adaptive.length - 1] : 'tiny';
  };

  const applyQualityLock = () => {
    const player = getPlayer();
    if (!player || typeof player.setPlaybackQualityRange !== 'function') return;

    const target = pickLowest(player);
    let current = '';
    try {
      current = player.getPlaybackQuality() || '';
    } catch (_) {
      current = '';
    }
    if (current === target) {
      lastQualityTarget = target;
      return;
    }

    // Give YouTube time to actually switch before asking again; otherwise
    // re-requesting on every tick can keep resetting the buffer.
    const now = Date.now();
    if (target === lastQualityTarget && now - lastQualityApply < 4000) return;
    lastQualityTarget = target;
    lastQualityApply = now;

    try {
      player.setPlaybackQualityRange(target, target);
    } catch (_) {
      /* ignore */
    }
    try {
      if (typeof player.setPlaybackQuality === 'function') player.setPlaybackQuality(target);
    } catch (_) {
      /* ignore */
    }
  };

  const releaseQualityLock = () => {
    lastQualityTarget = '';
    lastQualityApply = 0;
    const player = getPlayer();
    if (!player) return;
    try {
      player.setPlaybackQualityRange('default', 'default');
    } catch (_) {
      /* ignore */
    }
    try {
      if (typeof player.setPlaybackQuality === 'function') player.setPlaybackQuality('default');
    } catch (_) {
      /* ignore */
    }
  };

  /* ------------------------------------------------------------------ *
   * Audio visuals
   * ------------------------------------------------------------------ */

  const viz = {
    canvas: null,
    g: null,
    w: 0,
    h: 0,
    scale: 1,
    cx: 0,
    cy: 0,
    r0: 48,
    rMax: 46,
    showEq: true,
    ringVar: '',
    spec: new Float32Array(BARS),
    smooth: new Float32Array(BARS),
    audioCtx: null,
    source: null,
    analyser: null,
    stream: null,
    streamVideo: null,
    freq: null,
    synthetic: false,
    sawSignal: false,
    zeroSince: 0,
    raf: 0,
    running: false,
    lastFrame: 0,
    lastMeasure: 0,
    video: null,
    reduced: false
  };

  try {
    viz.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (_) {
    viz.reduced = false;
  }

  // Tap a copy of the audio. Never reroutes the element's own output.
  const vizSetupAudio = () => {
    if (!SHOW_VISUALS) return;
    const video = getVideo();
    if (!video) return;
    viz.video = video;
    if (viz.stream && viz.streamVideo === video) return;

    // A different player element: release the old tap.
    if (viz.stream && viz.streamVideo !== video) {
      try {
        viz.stream.getTracks().forEach((track) => track.stop());
      } catch (_) {
        /* ignore */
      }
      viz.stream = null;
      viz.streamVideo = null;
    }

    const tracks = viz.stream ? viz.stream.getAudioTracks() : [];
    if (viz.stream && tracks.length && tracks[0].readyState === 'live') return;

    let stream = null;
    try {
      if (typeof video.captureStream === 'function') stream = video.captureStream();
      else if (typeof video.mozCaptureStream === 'function') stream = video.mozCaptureStream();
    } catch (_) {
      stream = null;
    }
    if (!stream || !stream.getAudioTracks().length) return;

    try {
      if (!viz.audioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        viz.audioCtx = new Ctor();
      }
      if (viz.audioCtx.state === 'suspended') viz.audioCtx.resume().catch(() => {});

      if (viz.source) {
        try {
          viz.source.disconnect();
        } catch (_) {
          /* ignore */
        }
      }
      if (viz.analyser) {
        try {
          viz.analyser.disconnect();
        } catch (_) {
          /* ignore */
        }
      }

      viz.source = viz.audioCtx.createMediaStreamSource(stream);
      viz.analyser = viz.audioCtx.createAnalyser();
      viz.analyser.fftSize = 2048;
      viz.analyser.smoothingTimeConstant = 0.78;
      viz.source.connect(viz.analyser);

      viz.freq = new Uint8Array(viz.analyser.frequencyBinCount);
      viz.stream = stream;
      viz.streamVideo = video;
      viz.sawSignal = false;
      viz.zeroSince = 0;
      viz.synthetic = false;
    } catch (_) {
      viz.analyser = null;
      viz.freq = null;
    }
  };

  const syntheticFill = (out, playing) => {
    const t = performance.now() / 1000;
    const amp = playing ? 1 : 0.3;
    const pulse = 0.65 + 0.35 * Math.sin(t * 3.1);
    for (let i = 0; i < out.length; i++) {
      const p = i / (out.length - 1);
      const a = Math.sin(t * (1.4 + p * 4.6) + p * 12);
      const b = Math.sin(t * 0.6 + p * 3.4);
      const env = Math.max(0.08, 1 - Math.abs(p - 0.12) * 0.85);
      out[i] =
        amp * env * pulse * (0.14 + 0.4 * (0.5 + 0.5 * a) * (0.55 + 0.45 * (0.5 + 0.5 * b)));
    }
  };

  const readSpectrum = (out, playing) => {
    const analyser = viz.analyser;
    if (analyser && viz.freq) {
      analyser.getByteFrequencyData(viz.freq);
      const freq = viz.freq;
      const top = Math.max(8, Math.floor(freq.length * 0.55));
      let peakAll = 0;

      for (let i = 0; i < out.length; i++) {
        const a = Math.floor(Math.pow(i / out.length, 1.7) * top);
        const b = Math.max(a + 1, Math.floor(Math.pow((i + 1) / out.length, 1.7) * top));
        let peak = 0;
        let sum = 0;
        let count = 0;
        for (let j = a; j < b && j < top; j++) {
          const value = freq[j];
          if (value > peak) peak = value;
          sum += value;
          count++;
        }
        const level = count ? (peak * 0.65 + (sum / count) * 0.35) / 255 : 0;
        out[i] = level;
        if (level > peakAll) peakAll = level;
      }

      if (peakAll > 0.02) {
        viz.sawSignal = true;
        viz.zeroSince = 0;
        viz.synthetic = false;
        return;
      }
      if (viz.sawSignal) return; // real audio, just quiet — let the bars fall

      if (playing) {
        const now = performance.now();
        if (!viz.zeroSince) viz.zeroSince = now;
        else if (now - viz.zeroSince > 3500) viz.synthetic = true;
      }
      if (!viz.synthetic) return;
    }
    syntheticFill(out, playing);
  };

  const roundRect = (g, x, y, w, h, r) => {
    const rr = Math.min(r, w / 2, h / 2);
    g.beginPath();
    if (typeof g.roundRect === 'function') {
      g.roundRect(x, y, w, h, rr);
    } else {
      g.moveTo(x + rr, y);
      g.arcTo(x + w, y, x + w, y + h, rr);
      g.arcTo(x + w, y + h, x, y + h, rr);
      g.arcTo(x, y + h, x, y, rr);
      g.arcTo(x, y, x + w, y, rr);
      g.closePath();
    }
  };

  const vizMeasure = () => {
    const canvas = viz.canvas;
    if (!canvas || !overlay || !overlay.isConnected) return;

    const rect = overlay.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (!w || !h) return;

    let scale = Math.min(window.devicePixelRatio || 1, 1.5);
    if (w * scale > 1400) scale = 1400 / w;

    viz.w = w;
    viz.h = h;
    viz.scale = scale;

    const bw = Math.round(w * scale);
    const bh = Math.round(h * scale);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    viz.g.setTransform(scale, 0, 0, scale, 0, 0);

    const icon = overlay.querySelector('.yao-overlay-icon');
    const irect = icon ? icon.getBoundingClientRect() : null;
    if (irect && irect.width) {
      viz.cx = irect.left - rect.left + irect.width / 2;
      viz.cy = irect.top - rect.top + irect.height / 2;
      viz.r0 = irect.width / 2 + Math.max(8, Math.min(w, h) * 0.018);
    } else {
      viz.cx = w / 2;
      viz.cy = h / 2;
      viz.r0 = 48;
    }
    viz.rMax = Math.max(18, Math.min(Math.min(w, h) * 0.1, 78));
    viz.showEq = w > 480 && h > 340;
    viz.video = getVideo() || viz.video;

    // Keep the text block clear of the ring bars.
    const ring = Math.round(viz.rMax) + 'px';
    if (viz.ringVar !== ring) {
      viz.ringVar = ring;
      overlay.style.setProperty('--yao-ring', ring);
    }
  };

  const vizDraw = () => {
    const g = viz.g;
    if (!g) return;
    const w = viz.w;
    const h = viz.h;
    g.clearRect(0, 0, w, h);

    const smooth = viz.smooth;
    let bass = 0;
    for (let i = 0; i < 7; i++) bass += smooth[i];
    bass /= 7;

    const cx = viz.cx;
    const cy = viz.cy;
    const r0 = viz.r0;

    // Soft bass glow behind the icon.
    const glowR = r0 + viz.rMax * (0.7 + bass * 1.8);
    const glow = g.createRadialGradient(cx, cy, r0 * 0.2, cx, cy, glowR);
    glow.addColorStop(0, 'rgba(255, 92, 92, ' + (0.09 + bass * 0.16).toFixed(3) + ')');
    glow.addColorStop(0.55, 'rgba(150, 92, 255, ' + (0.05 + bass * 0.1).toFixed(3) + ')');
    glow.addColorStop(1, 'rgba(10, 10, 15, 0)');
    g.fillStyle = glow;
    g.beginPath();
    g.arc(cx, cy, glowR, 0, TAU);
    g.fill();

    // Base ring.
    g.beginPath();
    g.arc(cx, cy, r0, 0, TAU);
    g.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    g.lineWidth = 1;
    g.stroke();

    // Radial spectrum around the icon.
    const ringCount = Math.max(36, Math.min(96, Math.round(r0 * 1.05)));
    g.lineCap = 'round';
    for (let i = 0; i < ringCount; i++) {
      const t = i / ringCount;
      const index = Math.min(BARS - 1, Math.floor(t * BARS));
      const v = smooth[index];
      const angle = -Math.PI / 2 + t * TAU;
      const len = viz.rMax * (0.05 + v * 0.95);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      g.beginPath();
      g.moveTo(cx + cos * r0, cy + sin * r0);
      g.lineTo(cx + cos * (r0 + len), cy + sin * (r0 + len));
      g.strokeStyle = 'hsla(' + (350 - t * 70).toFixed(1) + ', 90%, ' + (58 + v * 14).toFixed(0) + '%, ' + (0.16 + v * 0.75).toFixed(3) + ')';
      g.lineWidth = 2.2 + v * 1.8;
      g.stroke();
    }

    // Mirrored equalizer near the bottom (bass in the middle).
    if (viz.showEq) {
      const n = 44;
      const total = Math.min(w * 0.42, 520);
      const gap = 3;
      const barW = Math.max(2, total / n - gap);
      const x0 = (w - total) / 2;
      const baseY = h - Math.max(86, h * 0.12);
      const maxH = Math.max(18, Math.min(58, h * 0.1));

      for (let i = 0; i < n; i++) {
        const t = i / (n - 1);
        const index = Math.round(Math.abs(t - 0.5) * 2 * (BARS - 1));
        const v = smooth[index];
        const bh = Math.max(1.5, maxH * (0.07 + v * 0.93));
        const x = x0 + i * (barW + gap);
        roundRect(g, x, baseY - bh, barW, bh, barW / 2);
        g.fillStyle = 'hsla(' + (350 - t * 70).toFixed(1) + ', 90%, 62%, ' + (0.3 + v * 0.45).toFixed(3) + ')';
        g.fill();
      }
    }
  };

  const vizFrame = (ts) => {
    if (!viz.running) return;
    viz.raf = requestAnimationFrame(vizFrame);
    if (document.hidden) return;

    const step = viz.reduced ? 400 : 30;
    if (ts - viz.lastFrame < step) return;
    viz.lastFrame = ts;

    if (ts - viz.lastMeasure > 500) {
      viz.lastMeasure = ts;
      vizMeasure();
    }
    if (!viz.g || !viz.w || !viz.h) return;

    const video = viz.video;
    const playing = Boolean(video && !video.paused && !video.ended);

    readSpectrum(viz.spec, playing);
    for (let i = 0; i < BARS; i++) {
      const target = viz.spec[i];
      const current = viz.smooth[i];
      viz.smooth[i] = current + (target - current) * (target > current ? 0.5 : 0.13);
    }

    vizDraw();
  };

  const vizStart = () => {
    if (!viz.canvas || viz.running) return;
    viz.running = true;
    viz.lastFrame = 0;
    viz.lastMeasure = 0;
    viz.raf = requestAnimationFrame(vizFrame);
  };

  const vizStop = () => {
    viz.running = false;
    if (viz.raf) cancelAnimationFrame(viz.raf);
    viz.raf = 0;
    for (let i = 0; i < BARS; i++) viz.smooth[i] = 0;
  };

  /* ------------------------------------------------------------------ *
   * Overlay (what you see instead of the video)
   * ------------------------------------------------------------------ */

  const ensureOverlay = () => {
    if (!enabled) return;
    if (overlay && overlay.isConnected) return;

    const player = getPlayer();
    if (!player) return;

    const canvas = document.createElement('canvas');
    canvas.id = 'yao-viz';
    canvas.setAttribute('aria-hidden', 'true');
    if (!SHOW_VISUALS) canvas.style.display = 'none';

    const content = div('yao-overlay-content');

    const icon = div('yao-overlay-icon');
    icon.appendChild(createIcon());

    content.appendChild(icon);
    content.appendChild(div('yao-overlay-label', 'Audio only'));
    content.appendChild(div('yao-overlay-title'));
    content.appendChild(div('yao-overlay-note', 'Video hidden · quality locked low to save data'));

    overlay = div('');
    overlay.id = 'yao-overlay';
    overlay.appendChild(canvas);
    overlay.appendChild(content);

    const container = player.querySelector('.html5-video-container');
    if (container) {
      container.insertAdjacentElement('afterend', overlay);
    } else {
      player.appendChild(overlay);
    }

    viz.canvas = canvas;
    viz.g = SHOW_VISUALS ? canvas.getContext('2d') : null;
    viz.w = 0;
    viz.h = 0;

    overlayTitle = '';
    updateOverlayTitle(true);

    vizSetupAudio();
    vizStart();
  };

  const updateOverlayTitle = (force) => {
    if (!overlay || !overlay.isConnected) return;
    const title = getVideoTitle();
    if (!force && title === overlayTitle) return;
    overlayTitle = title;
    const node = overlay.querySelector('.yao-overlay-title');
    if (node) node.textContent = title;
  };

  const removeOverlay = () => {
    if (!overlay) return;
    vizStop();
    viz.canvas = null;
    viz.g = null;
    overlay.remove();
    overlay = null;
    overlayTitle = '';
  };

  /* ------------------------------------------------------------------ *
   * Toggle button inside the player controls
   * ------------------------------------------------------------------ */

  const syncButton = (btn) => {
    const node = btn || document.querySelector('.yao-btn');
    if (!node) return;
    node.classList.toggle('yao-active', enabled);
    node.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    const label = enabled
      ? 'Audio only: ON — video hidden, data saved'
      : 'Audio only: OFF — click to hide the video and save data';
    node.title = label;
    node.setAttribute('aria-label', label);
  };

  const findControls = () => {
    for (const selector of CONTROLS_SELECTORS) {
      const el = document.querySelector(selector);
      if (el) return el;
    }
    return null;
  };

  const ensureButton = () => {
    const controls = findControls();
    if (!controls) return;

    let btn = document.querySelector('.yao-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytp-button yao-btn';
      btn.appendChild(createIcon());
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        setEnabled(!enabled, true);
      });
      controls.insertBefore(btn, controls.firstElementChild);
    }
    syncButton(btn);
  };

  /* ------------------------------------------------------------------ *
   * State
   * ------------------------------------------------------------------ */

  const setEnabled = (next, persist) => {
    enabled = Boolean(next);
    document.documentElement.classList.toggle('yao-on', enabled);

    if (enabled) {
      ensureOverlay();
      applyQualityLock();
    } else {
      removeOverlay();
      releaseQualityLock();
    }

    syncButton();
    if (persist) post({ type: 'set', enabled });
  };

  const tick = () => {
    ensureButton();
    if (!enabled) return;
    ensureOverlay();
    applyQualityLock();
    vizSetupAudio();
    if (!viz.running) vizStart();

    const now = Date.now();
    if (now - lastTitleCheck > 2000) {
      lastTitleCheck = now;
      updateOverlayTitle(false);
    }
  };

  setInterval(tick, 1000);

  /* ------------------------------------------------------------------ *
   * Messaging with content.js
   * ------------------------------------------------------------------ */

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== EXT_SRC) return;
    if (data.type === 'init' && typeof data.enabled === 'boolean' && data.enabled !== enabled) {
      setEnabled(data.enabled, false);
    }
  });

  // An AudioContext created outside a gesture starts suspended: retry on the
  // first real interaction so the bars react to sound instead of synthetic data.
  document.addEventListener(
    'pointerdown',
    () => {
      if (!enabled) return;
      if (viz.audioCtx && viz.audioCtx.state === 'suspended') {
        viz.audioCtx.resume().catch(() => {});
      }
      vizSetupAudio();
    },
    true
  );

  // Re-run the checks whenever YouTube swaps the page or starts a new video.
  for (const name of ['yt-navigate-finish', 'yt-page-data-updated', 'load']) {
    window.addEventListener(name, () => setTimeout(tick, 300), true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(tick, 100));
  }

  post({ type: 'ready' });
})();
