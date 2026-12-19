// Biliárd app v2 – kamerás golyókövetés
// Ez a modul a kameranézet „gazdája”: forrás (élő kamera / videófájl), felvétel,
// feldolgozó ciklus, debug overlay, OpenCV.js lusta betöltése, és a pipeline-modulok
// (calib.js, később golyódetektálás stb.) futtatása.
// A kézi vezérlés az index.html-ben változatlanul működik; ez csak kiegészítés.
(() => {
  'use strict';

  const PROC_W = 640;          // a feldolgozott képkockák szélessége
  const PROC_FPS = 8;          // feldolgozási ütem (a terv szerint 5–10 fps elég)
  const DIFF_THR = 25;         // szürkeárnyalat-különbség küszöb a mozgásmaszkhoz
  const DBG_KEY = 'bill-cam-debug';
  const CV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.12.0-release.1/dist/opencv.js';

  let root, main, stage, video, overlay, octx, statusEl, bar, recBtn, srcBtn, dbgBtn, calBtn, playBtn, seek, fileIn;
  let proc, pctx;
  let stream = null, fileURL = null, fileInfo = null, mode = null; // mode: 'live' | 'file' | null
  let recorder = null, recChunks = [], recStart = 0, recTimer = null;
  let loopTimer = null, prevGray = null, frameNo = 0, lastT = 0, fps = 0;
  let energy = 0, mask = null;
  let debug = localStorage.getItem(DBG_KEY) === '1';
  let wl = null, cvPromise = null;
  let srcGen = 0;   // minden forrásváltás növeli; a késve befutó kamera így nem írja felül a videót

  const api = {
    open, close, loadCV,
    isOpen: () => !!root && root.style.display !== 'none',
    // Események az app felé (M5-től lesznek valódiak):
    onPot: null,      // ({cls, number?, pocket}) => void
    onScratch: null,  // () => void
    onShotEnd: null,  // ({pottedOwn}) => void
    // Képkocka-hook (img: ImageData a feldolgozott méretben, info: {w,h,gray,energy,t,mode})
    onFrame: null,
    // Pipeline-modulok. Mindegyik objektum, opcionális metódusokkal:
    //   onFrame(img, info), draw(ctx, w, h, debug), onSource(key), debugText() → string
    modules: [],
    state: 'IDLE',    // M4 állapotgép; most csak kijelzés
    cv: null, cvState: 'nincs betöltve',
    // A modulok ezeket használhatják:
    get video() { return video; },
    get main() { return main; },
    get bar() { return bar; },
    get debug() { return debug; },
    get procSize() { return { w: proc ? proc.width : 0, h: proc ? proc.height : 0 }; },
    sourceKey,
    setCalibLabel: t => { if (calBtn) calBtn.textContent = t; },
    calibrate: null,  // a calib.js állítja be
  };
  window.BillCamera = api;

  function sourceKey() {
    if (mode === 'live') return 'live';
    if (mode === 'file' && fileInfo) return `file:${fileInfo.name}:${fileInfo.size}`;
    return null;
  }

  // ---------- UI ----------
  function build() {
    const css = document.createElement('style');
    css.textContent = `
#cam{position:fixed;inset:0;z-index:50;background:#000;color:#f1f5f2;display:none;flex-direction:column;font:14px/1.3 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
#cam .cam-main{flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative}
#cam .cam-stage{position:relative}
#cam video,#cam canvas.ov{position:absolute;inset:0;width:100%;height:100%}
#cam video{object-fit:fill;background:#111}
#cam canvas.ov{pointer-events:none}
#cam .cam-msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;color:#a9c4b8}
#cam .cam-bar{display:flex;flex-wrap:wrap;gap:6px;padding:8px 8px calc(8px + env(safe-area-inset-bottom));background:#0b3d2e}
#cam .cam-bar button{flex:1 1 auto;min-width:72px;padding:10px 8px;font:inherit;font-weight:600;border:0;border-radius:10px;background:#1b6b4f;color:#f1f5f2}
#cam .cam-bar button.on{background:#ffb703;color:#111}
#cam .cam-bar button.rec{background:#e63946}
#cam .cam-bar button:disabled{opacity:.4}
#cam .cam-seek{flex:1 1 100%;display:none;align-items:center;gap:8px}
#cam .cam-seek input{flex:1}
#cam .cam-seek button{flex:0 0 56px;min-width:0}
#cam .cam-status{position:absolute;top:calc(6px + env(safe-area-inset-top));left:8px;right:8px;font-size:12px;color:#a9c4b8;text-shadow:0 1px 2px #000;pointer-events:none}`;
    document.head.appendChild(css);

    root = document.createElement('div');
    root.id = 'cam';
    root.innerHTML = `
<div class="cam-main">
  <div class="cam-stage">
    <video playsinline muted autoplay></video>
    <canvas class="ov"></canvas>
  </div>
  <div class="cam-msg"></div>
  <div class="cam-status"></div>
</div>
<div class="cam-bar">
  <div class="cam-seek"><button data-a="play">⏸</button><input type="range" min="0" max="1000" value="0"></div>
  <button data-a="close">✕ Bezár</button>
  <button data-a="src">📁 Videó</button>
  <button data-a="rec">⏺ Felvétel</button>
  <button data-a="cal">📐 Kalibrálás</button>
  <button data-a="dbg">Debug</button>
  <input type="file" accept="video/*" hidden>
</div>`;
    document.body.appendChild(root);

    main = root.querySelector('.cam-main');
    stage = root.querySelector('.cam-stage');
    video = root.querySelector('video');
    overlay = root.querySelector('canvas.ov');
    octx = overlay.getContext('2d');
    statusEl = root.querySelector('.cam-status');
    bar = root.querySelector('.cam-bar');
    recBtn = root.querySelector('[data-a=rec]');
    srcBtn = root.querySelector('[data-a=src]');
    dbgBtn = root.querySelector('[data-a=dbg]');
    calBtn = root.querySelector('[data-a=cal]');
    playBtn = root.querySelector('[data-a=play]');
    seek = root.querySelector('.cam-seek input');
    fileIn = root.querySelector('input[type=file]');

    proc = document.createElement('canvas');
    pctx = proc.getContext('2d', { willReadFrequently: true });

    bar.addEventListener('click', e => {
      const b = e.target.closest('button[data-a]');
      if (!b) return;
      ({
        close: close,
        src: () => (mode === 'file' ? startLive() : fileIn.click()),
        rec: toggleRec,
        dbg: toggleDebug,
        cal: () => { if (api.calibrate) api.calibrate(); },
        play: () => (video.paused ? video.play() : video.pause()),
      })[b.dataset.a]();
    });
    fileIn.addEventListener('change', () => {
      const f = fileIn.files && fileIn.files[0];
      fileIn.value = '';
      if (f) startFile(f);
    });
    seek.addEventListener('input', () => {
      if (mode === 'file' && isFinite(video.duration)) video.currentTime = (seek.value / 1000) * video.duration;
    });
    video.addEventListener('timeupdate', () => {
      if (mode === 'file' && isFinite(video.duration) && video.duration > 0 && document.activeElement !== seek)
        seek.value = Math.round((video.currentTime / video.duration) * 1000);
    });
    video.addEventListener('play', () => (playBtn.textContent = '⏸'));
    video.addEventListener('pause', () => (playBtn.textContent = '▶'));
    video.addEventListener('loadedmetadata', () => { fixDuration(); fit(); });
    window.addEventListener('resize', fit);
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && api.isOpen()) close(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && api.isOpen()) wake();
    });
    updateButtons();
  }

  // A MediaRecorderrel (Chrome) rögzített WebM fejlécében nincs hossz, a böngésző
  // Infinity-t ad. Ismert kerülőút: a végére tekerünk, amitől kiszámolja, majd vissza.
  function fixDuration() {
    if (mode !== 'file' || isFinite(video.duration)) return;
    const wasPaused = video.paused;
    const done = () => {
      if (!isFinite(video.duration)) return;
      video.removeEventListener('durationchange', done);
      video.currentTime = 0;
      if (!wasPaused) video.play().catch(() => {});
    };
    video.addEventListener('durationchange', done);
    video.currentTime = 1e101;
  }

  function msg(t) {
    const m = root.querySelector('.cam-msg');
    m.textContent = t || '';
    m.style.display = t ? 'flex' : 'none';
  }

  // A videót és az overlay-t pontosan a videó képarányával rakjuk egymásra,
  // így az overlay koordinátái = a feldolgozott kép koordinátái.
  function fit() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    const W = main.clientWidth, H = main.clientHeight;
    const s = Math.min(W / vw, H / vh);
    stage.style.width = Math.round(vw * s) + 'px';
    stage.style.height = Math.round(vh * s) + 'px';
    const ph = Math.round((PROC_W * vh) / vw);
    if (proc.width !== PROC_W || proc.height !== ph) {
      proc.width = overlay.width = PROC_W;
      proc.height = overlay.height = ph;
      prevGray = null;
    }
  }

  function updateButtons() {
    srcBtn.textContent = mode === 'file' ? '📷 Élő kamera' : '📁 Videó';
    recBtn.disabled = mode !== 'live';
    recBtn.classList.toggle('rec', !!recorder);
    if (!recorder) recBtn.textContent = '⏺ Felvétel';
    dbgBtn.classList.toggle('on', debug);
    calBtn.disabled = !mode;
    root.querySelector('.cam-seek').style.display = mode === 'file' ? 'flex' : 'none';
  }

  function emitSource() {
    const key = sourceKey();
    for (const m of api.modules) if (m.onSource) try { m.onSource(key); } catch (e) { console.error(e); }
  }

  // ---------- Megnyitás / bezárás ----------
  function open() {
    if (!root) build();
    root.style.display = 'flex';
    wake();
    loadCV().catch(() => {});
    if (!mode) startLive();
    startLoop();
  }

  function close() {
    if (!root) return;
    for (const m of api.modules) if (m.onClose) try { m.onClose(); } catch (e) {}
    stopRec();
    stopSource();
    stopLoop();
    release();
    root.style.display = 'none';
  }

  // ---------- OpenCV.js (lusta betöltés) ----------
  function loadCV() {
    if (api.cv) return Promise.resolve(api.cv);
    if (cvPromise) return cvPromise;
    api.cvState = 'töltődik…';
    cvPromise = new Promise((resolve, reject) => {
      const fail = e => { api.cvState = 'hiba: ' + ((e && e.message) || e); cvPromise = null; s.remove(); reject(e); };
      const s = document.createElement('script');
      s.src = CV_URL;
      s.async = true;
      s.onload = async () => {
        try {
          const c = window.cv;
          if (!c) throw new Error('nincs cv objektum');
          // Az Emscripten-modul „thenable”: await-elni végtelen ciklus, ezért
          // az onRuntimeInitialized-ra várunk, és utána levesszük a then-t.
          if (!c.Mat) await new Promise(r => { c.onRuntimeInitialized = r; });
          try { delete c.then; } catch (e) {}
          api.cv = c;
          api.cvState = 'kész';
          resolve(c);
        } catch (e) { fail(e); }
      };
      s.onerror = () => fail(new Error('nem sikerült letölteni'));
      document.head.appendChild(s);
    });
    return cvPromise;
  }

  // ---------- Források ----------
  function stopSource() {
    srcGen++;
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (fileURL) { URL.revokeObjectURL(fileURL); fileURL = null; }
    if (video) {
      video.pause();
      video.srcObject = null;
      video.removeAttribute('src');
      video.load();
    }
    mode = null;
    fileInfo = null;
    prevGray = null;
    updateButtons();
    emitSource();
  }

  async function startLive() {
    stopRec();
    stopSource();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      msg('Ez a böngésző nem ad kamerahozzáférést (HTTPS kell hozzá). Videófájlt be tudsz tölteni.');
      return;
    }
    msg('Kamera indítása…');
    const gen = srcGen;
    try {
      var s = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (e) {
      if (gen !== srcGen) return;
      msg(e && e.name === 'NotAllowedError'
        ? 'A kamerához nincs engedély. Engedélyezd a böngészőben, vagy tölts be videót.'
        : 'Nem sikerült elindítani a kamerát: ' + ((e && e.message) || e));
      return;
    }
    if (gen !== srcGen || !api.isOpen()) { s.getTracks().forEach(t => t.stop()); return; }
    stream = s;
    mode = 'live';
    video.loop = false;
    video.srcObject = stream;
    try { await video.play(); } catch (e) {}
    msg('');
    updateButtons();
    emitSource();
  }

  async function startFile(f) {
    stopRec();
    stopSource();
    fileURL = URL.createObjectURL(f);
    fileInfo = { name: f.name, size: f.size };
    mode = 'file';
    video.loop = true;
    video.src = fileURL;
    updateButtons();
    emitSource();
    msg('');
    try { await video.play(); } catch (e) { msg('A videót nem sikerült lejátszani (formátum?).'); }
  }

  // ---------- Felvétel ----------
  function pickMime() {
    if (!window.MediaRecorder) return null;
    const c = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
    return c.find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
  }

  function toggleRec() { recorder ? stopRec() : startRec(); }

  function startRec() {
    if (mode !== 'live' || !stream) return;
    const mime = pickMime();
    if (mime === null) { alert('Ez a böngésző nem tud videót rögzíteni.'); return; }
    try {
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 4e6 } : undefined);
    } catch (e) { alert('A felvétel nem indult el: ' + e.message); recorder = null; return; }
    recChunks = [];
    recorder.ondataavailable = e => { if (e.data && e.data.size) recChunks.push(e.data); };
    recorder.onstop = () => {
      const type = (recorder && recorder.mimeType) || mime || 'video/webm';
      const blob = new Blob(recChunks, { type });
      recChunks = [];
      recorder = null;
      updateButtons();
      if (blob.size) download(blob, type);
    };
    recorder.start(1000);
    recStart = Date.now();
    recTimer = setInterval(() => {
      const s = Math.floor((Date.now() - recStart) / 1000);
      recBtn.textContent = `⏹ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }, 500);
    updateButtons();
    recBtn.textContent = '⏹ 0:00';
  }

  function stopRec() {
    clearInterval(recTimer);
    recTimer = null;
    if (recorder && recorder.state !== 'inactive') recorder.stop(); // az onstop tölti le
  }

  function download(blob, type) {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    const name = `bill-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ---------- Feldolgozó ciklus ----------
  // Ugyanaz fut élő kamerán és betöltött videón: mozgásenergia, majd a modulok.
  function startLoop() {
    stopLoop();
    const step = () => {
      loopTimer = setTimeout(step, 1000 / PROC_FPS);
      processFrame();
    };
    step();
  }
  function stopLoop() { clearTimeout(loopTimer); loopTimer = null; }

  function processFrame() {
    if (!mode || video.readyState < 2 || !proc.height) { drawOverlay(); return; }
    if (mode === 'file' && video.paused && prevGray && !api.forceFrame) { drawOverlay(); return; }
    api.forceFrame = false;
    const w = proc.width, h = proc.height;
    pctx.drawImage(video, 0, 0, w, h);
    const img = pctx.getImageData(0, 0, w, h);
    const d = img.data, n = w * h;
    const gray = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) gray[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;

    if (prevGray && prevGray.length === n) {
      if (!mask || mask.width !== w || mask.height !== h) mask = new ImageData(w, h);
      const m = mask.data;
      let moved = 0;
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        const on = Math.abs(gray[i] - prevGray[i]) > DIFF_THR;
        if (on) moved++;
        m[j] = 230; m[j + 1] = 57; m[j + 2] = 70; m[j + 3] = on ? 150 : 0;
      }
      energy = moved / n;
    }
    prevGray = gray;

    const t = performance.now();
    if (lastT) fps = fps ? fps * 0.8 + (1000 / (t - lastT)) * 0.2 : 1000 / (t - lastT);
    lastT = t;
    frameNo++;

    const info = { w, h, gray, energy, t, mode };
    for (const m of api.modules) if (m.onFrame) try { m.onFrame(img, info); } catch (e) { console.error(e); }
    if (typeof api.onFrame === 'function') {
      try { api.onFrame(img, info); } catch (e) { console.error(e); }
    }
    drawOverlay();
  }

  function drawOverlay() {
    if (!overlay) return;
    const w = overlay.width, h = overlay.height;
    octx.clearRect(0, 0, w, h);
    const src = mode === 'live' ? 'élő kamera' : mode === 'file' ? 'videófájl' : 'nincs forrás';
    statusEl.textContent = `${src}${recorder ? ' · ● felvétel' : ''}`;
    if (!h) return;

    if (debug && mask && mask.width === w && mask.height === h) octx.putImageData(mask, 0, 0);

    for (const m of api.modules) if (m.draw) try { m.draw(octx, w, h, debug); } catch (e) { console.error(e); }
    if (typeof api.onDebugDraw === 'function' && debug) {
      try { api.onDebugDraw(octx, w, h); } catch (e) { console.error(e); }
    }
    if (!debug) return;

    const lines = [
      `#${frameNo} · ${fps.toFixed(1)} fps · ${proc.width}×${proc.height}`,
      `állapot: ${api.state} · mozgás ${(energy * 100).toFixed(1)}%`,
      `OpenCV: ${api.cvState}`,
    ];
    for (const m of api.modules) if (m.debugText) try { const t = m.debugText(); if (t) lines.push(t); } catch (e) {}
    const bw = Math.min(200, w * 0.4), lh = 14, boxH = lines.length * lh + 22;
    octx.fillStyle = 'rgba(0,0,0,.6)';
    octx.fillRect(6, h - boxH - 6, Math.max(bw, 230) + 12, boxH);
    octx.fillStyle = '#f1f5f2';
    octx.font = '11px system-ui,sans-serif';
    lines.forEach((l, i) => octx.fillText(l, 12, h - boxH + 8 + i * lh));
    octx.fillStyle = '#2ec4b6';
    octx.fillRect(12, h - 18, Math.min(1, energy * 20) * bw, 6);
    octx.strokeStyle = '#a9c4b8';
    octx.strokeRect(12, h - 18, bw, 6);
  }

  function toggleDebug() {
    debug = !debug;
    try { localStorage.setItem(DBG_KEY, debug ? '1' : '0'); } catch (e) {}
    updateButtons();
    drawOverlay();
  }

  // ---------- Wake lock ----------
  async function wake() {
    try {
      if ('wakeLock' in navigator && !wl) {
        wl = await navigator.wakeLock.request('screen');
        wl.addEventListener('release', () => (wl = null));
      }
    } catch (e) {}
  }
  function release() {
    // Az index.html saját wake lockja a következő érintésre visszakapcsol, ha kell.
    if (wl) { wl.release().catch(() => {}); wl = null; }
  }
})();
