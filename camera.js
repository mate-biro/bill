// Biliárd app v2 – kamerás golyókövetés
// M0: kamera / videó forrás, felvétel, feldolgozó ciklus váz, debug overlay.
// A kézi vezérlés az index.html-ben változatlanul működik; ez a modul csak kiegészítés.
(() => {
  'use strict';

  const PROC_W = 640;          // a feldolgozott képkockák szélessége
  const PROC_FPS = 8;          // feldolgozási ütem (a terv szerint 5–10 fps elég)
  const DIFF_THR = 25;         // szürkeárnyalat-különbség küszöb a mozgásmaszkhoz
  const DBG_KEY = 'bill-cam-debug';

  let root, stage, video, overlay, octx, statusEl, recBtn, srcBtn, dbgBtn, playBtn, seek, fileIn;
  let proc, pctx;
  let stream = null, fileURL = null, mode = null; // mode: 'live' | 'file' | null
  let recorder = null, recChunks = [], recStart = 0, recTimer = null;
  let loopTimer = null, prevGray = null, frameNo = 0, lastT = 0, fps = 0;
  let energy = 0, mask = null;
  let debug = localStorage.getItem(DBG_KEY) === '1';
  let wl = null;

  // A későbbi mérföldkövek ide kötnek be. Az index.html állítja be őket.
  const api = {
    open, close,
    isOpen: () => !!root && root.style.display !== 'none',
    // Események az app felé (M5-től lesznek valódiak):
    onPot: null,      // ({cls, number?, pocket}) => void
    onScratch: null,  // () => void
    onShotEnd: null,  // ({pottedOwn}) => void
    // Képkocka-hook a pipeline-nak: (imageData, info) => void
    onFrame: null,
    state: 'IDLE',    // M4 állapotgép; most csak kijelzés
  };
  window.BillCamera = api;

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
  <button data-a="dbg">Debug</button>
  <input type="file" accept="video/*" hidden>
</div>`;
    document.body.appendChild(root);

    stage = root.querySelector('.cam-stage');
    video = root.querySelector('video');
    overlay = root.querySelector('canvas.ov');
    octx = overlay.getContext('2d');
    statusEl = root.querySelector('.cam-status');
    recBtn = root.querySelector('[data-a=rec]');
    srcBtn = root.querySelector('[data-a=src]');
    dbgBtn = root.querySelector('[data-a=dbg]');
    playBtn = root.querySelector('[data-a=play]');
    seek = root.querySelector('.cam-seek input');
    fileIn = root.querySelector('input[type=file]');

    proc = document.createElement('canvas');
    pctx = proc.getContext('2d', { willReadFrequently: true });

    root.querySelector('.cam-bar').addEventListener('click', e => {
      const b = e.target.closest('button[data-a]');
      if (!b) return;
      ({
        close: close,
        src: () => (mode === 'file' ? startLive() : fileIn.click()),
        rec: toggleRec,
        dbg: toggleDebug,
        play: () => (video.paused ? video.play() : video.pause()),
      })[b.dataset.a]();
    });
    fileIn.addEventListener('change', () => {
      const f = fileIn.files && fileIn.files[0];
      fileIn.value = '';
      if (f) startFile(f);
    });
    seek.addEventListener('input', () => {
      if (mode === 'file' && video.duration) video.currentTime = (seek.value / 1000) * video.duration;
    });
    video.addEventListener('timeupdate', () => {
      if (mode === 'file' && video.duration && document.activeElement !== seek)
        seek.value = Math.round((video.currentTime / video.duration) * 1000);
    });
    video.addEventListener('play', () => (playBtn.textContent = '⏸'));
    video.addEventListener('pause', () => (playBtn.textContent = '▶'));
    video.addEventListener('loadedmetadata', fit);
    window.addEventListener('resize', fit);
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && api.isOpen()) close(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && api.isOpen()) wake();
    });
    updateButtons();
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
    const main = root.querySelector('.cam-main');
    const W = main.clientWidth, H = main.clientHeight;
    const s = Math.min(W / vw, H / vh);
    stage.style.width = Math.round(vw * s) + 'px';
    stage.style.height = Math.round(vh * s) + 'px';
    proc.width = overlay.width = PROC_W;
    proc.height = overlay.height = Math.round((PROC_W * vh) / vw);
    prevGray = null;
  }

  function updateButtons() {
    srcBtn.textContent = mode === 'file' ? '📷 Élő kamera' : '📁 Videó';
    recBtn.disabled = mode !== 'live';
    recBtn.classList.toggle('rec', !!recorder);
    if (!recorder) recBtn.textContent = '⏺ Felvétel';
    dbgBtn.classList.toggle('on', debug);
    root.querySelector('.cam-seek').style.display = mode === 'file' ? 'flex' : 'none';
  }

  // ---------- Megnyitás / bezárás ----------
  function open() {
    if (!root) build();
    root.style.display = 'flex';
    wake();
    if (!mode) startLive();
    startLoop();
  }

  function close() {
    if (!root) return;
    stopRec();
    stopSource();
    stopLoop();
    release();
    root.style.display = 'none';
  }

  // ---------- Források ----------
  function stopSource() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (fileURL) { URL.revokeObjectURL(fileURL); fileURL = null; }
    video.pause();
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
    mode = null;
    prevGray = null;
    updateButtons();
  }

  async function startLive() {
    stopRec();
    stopSource();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      msg('Ez a böngésző nem ad kamerahozzáférést (HTTPS kell hozzá). Videófájlt be tudsz tölteni.');
      return;
    }
    msg('Kamera indítása…');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (e) {
      msg(e && e.name === 'NotAllowedError'
        ? 'A kamerához nincs engedély. Engedélyezd a böngészőben, vagy tölts be videót.'
        : 'Nem sikerült elindítani a kamerát: ' + ((e && e.message) || e));
      return;
    }
    if (!api.isOpen()) { stream.getTracks().forEach(t => t.stop()); stream = null; return; }
    mode = 'live';
    video.loop = false;
    video.srcObject = stream;
    try { await video.play(); } catch (e) {}
    msg('');
    updateButtons();
  }

  async function startFile(f) {
    stopRec();
    stopSource();
    fileURL = URL.createObjectURL(f);
    mode = 'file';
    video.loop = true;
    video.src = fileURL;
    updateButtons();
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
  // Ugyanaz fut élő kamerán és betöltött videón. Most csak mozgásenergiát számol
  // (a későbbi M4 állapotgép alapja), és kiteszi a képkockát az onFrame hooknak.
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
    if (mode === 'file' && video.paused && prevGray) { drawOverlay(); return; }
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

    if (typeof api.onFrame === 'function') {
      try { api.onFrame(img, { w, h, gray, energy, t, mode }); } catch (e) { console.error(e); }
    }
    drawOverlay();
  }

  function drawOverlay() {
    const w = overlay.width, h = overlay.height;
    octx.clearRect(0, 0, w, h);
    const src = mode === 'live' ? 'élő kamera' : mode === 'file' ? 'videófájl' : 'nincs forrás';
    statusEl.textContent = `${src}${recorder ? ' · ● felvétel' : ''}`;
    if (!debug || !h) return;

    if (mask && mask.width === w && mask.height === h) octx.putImageData(mask, 0, 0);

    // Az egyes modulok (M1–M5) ide rajzolnak majd: asztal, golyók, lyukak.
    if (typeof api.onDebugDraw === 'function') {
      try { api.onDebugDraw(octx, w, h); } catch (e) { console.error(e); }
    }

    // energia-sáv
    const bw = Math.min(160, w * 0.3);
    octx.fillStyle = 'rgba(0,0,0,.55)';
    octx.fillRect(6, h - 52, bw + 12, 46);
    octx.fillStyle = '#2ec4b6';
    octx.fillRect(12, h - 18, Math.min(1, energy * 20) * bw, 8);
    octx.strokeStyle = '#a9c4b8';
    octx.strokeRect(12, h - 18, bw, 8);
    octx.fillStyle = '#f1f5f2';
    octx.font = '11px system-ui,sans-serif';
    octx.fillText(`#${frameNo} · ${fps.toFixed(1)} fps · ${proc.width}×${proc.height}`, 12, h - 38);
    octx.fillText(`állapot: ${api.state} · mozgás ${(energy * 100).toFixed(1)}%`, 12, h - 24);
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
