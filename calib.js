// Biliárd app v2 – M1: asztal kalibrálása
// - A felhasználó a kimerevített képen az asztal 4 belső sarkára teszi a pontokat
//   (a sarok kilóghat a képből: a kép körül szürke sávba is húzható).
// - Homográfia → felülnézeti téglalap (TOP_W széles, a képarány az asztal méretéből).
// - 6 lyuk a téglalapból, posztószín-minta (HSV medián + MAD), várható golyósugár.
// - Mentés localStorage-be forrásonként (élő kamera / adott videófájl).
// - Képkockánként (ha van OpenCV): warpPerspective → felülnézet, HSV → posztómaszk.
//   Ezt a későbbi lépések a BillCamera.table-ből érik el.
(() => {
  'use strict';
  const cam = window.BillCamera;
  if (!cam) return;

  const TOP_W = 800;
  const BALL_MM = 57.2;
  const DEFAULT_MM = { w: 2235, h: 1118 };   // 8 láb belső mérete
  const KEY = 'bill-cam-calib:';
  const DIM_KEY = 'bill-cam-table-mm';
  const MARGIN = 0.25;                       // a kép körüli „kilógó” sáv aránya

  // ---------- Geometria ----------
  // 4 pontpárból a src→dst homográfia (3×3, sorfolytonos, h33 = 1).
  function homography(src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = solve(A, b);
    return h ? [...h, 1] : null;
  }
  function solve(A, b) {
    const n = b.length, M = A.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((r, i) => r[n] / r[i]);
  }
  function apply(H, x, y) {
    const w = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
  }
  const dstRect = (W, Hh) => [[0, 0], [W, 0], [W, Hh], [0, Hh]];
  // Lyukak a felülnézetben: 0,2,3,5 sarok, 1,4 hosszanti oldalközép.
  const pocketsFor = (W, Hh) => [[0, 0], [W / 2, 0], [W, 0], [W, Hh], [W / 2, Hh], [0, Hh]];
  // Átlósan szemközti lyuk (a 8-as szabályához): 0↔3, 2↔5, 1↔4.
  const OPP = [3, 4, 5, 0, 1, 2];

  cam.geo = { homography, apply, oppositePocket: i => OPP[i] };

  // OpenCV-konvenciójú HSV (H 0–180, S,V 0–255)
  function rgb2hsv(r, g, b) {
    const v = Math.max(r, g, b), mn = Math.min(r, g, b), d = v - mn;
    let h = 0;
    if (d) {
      if (v === r) h = (60 * (g - b)) / d;
      else if (v === g) h = 120 + (60 * (b - r)) / d;
      else h = 240 + (60 * (r - g)) / d;
      if (h < 0) h += 360;
    }
    return [h / 2, v ? (255 * d) / v : 0, v];
  }
  const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const hueDist = (a, b) => { const d = Math.abs(a - b) % 180; return Math.min(d, 180 - d); };

  // ---------- Állapot ----------
  let srcKey = null, cal = null, table = null;
  let mats = null, warpMs = 0, feltPct = 0, topCanvas = null, topImg = null;

  function loadDims() {
    try { const d = JSON.parse(localStorage.getItem(DIM_KEY)); if (d && d.w > 0 && d.h > 0) return d; } catch (e) {}
    return { ...DEFAULT_MM };
  }
  function loadCal(key) {
    if (!key) return null;
    try { const c = JSON.parse(localStorage.getItem(KEY + key)); if (c && c.pts && c.pts.length === 4) return c; } catch (e) {}
    return null;
  }
  function saveCal(key, c) { try { localStorage.setItem(KEY + key, JSON.stringify(c)); } catch (e) {} }

  function feltRanges(f) {
    const dh = Math.max(8, 3 * f.mh), ds = Math.max(50, 3 * f.ms), dv = Math.max(90, 3 * f.mv);
    return { h0: f.h - dh, h1: f.h + dh, s0: Math.max(0, f.s - ds), s1: 255, v0: Math.max(20, f.v - dv), v1: 255 };
  }

  // A kalibrációból a feldolgozott képméretre vonatkozó tábla-leírás.
  function derive(w, h) {
    freeMats();
    if (!cal) { table = null; cam.table = null; return; }
    const W = TOP_W, Hh = Math.round((TOP_W * cal.mm.h) / cal.mm.w);
    const src = cal.pts.map(([x, y]) => [x * w, y * h]);
    const dst = dstRect(W, Hh);
    table = {
      w, h, W, H: Hh,
      Hm: homography(src, dst),       // feldolgozott kép (px) → felülnézet (px)
      Hinv: homography(dst, src),     // felülnézet → feldolgozott kép
      pockets: pocketsFor(W, Hh),
      ballR: (BALL_MM / 2) * (W / cal.mm.w),
      pxPerMm: W / cal.mm.w,
      felt: cal.felt,
      range: feltRanges(cal.felt),
      top: null, hsv: null, feltMask: null, feltPct: 0, frameT: 0,
    };
    cam.table = table;
  }

  function freeMats() {
    if (!mats) return;
    for (const k in mats) try { mats[k].delete(); } catch (e) {}
    mats = null;
  }

  function ensureMats(cv) {
    if (mats) return mats;
    const { W, H, range: r } = table;
    const sc = (a, b, c) => new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(a, b, c, 0));
    mats = {
      top: new cv.Mat(), rgb: new cv.Mat(), hsv: new cv.Mat(), mask: new cv.Mat(), mask2: new cv.Mat(),
      M: cv.matFromArray(3, 3, cv.CV_64F, table.Hm),
      lo: sc(Math.max(0, r.h0), r.s0, r.v0), hi: sc(Math.min(180, r.h1), r.s1, r.v1),
    };
    // Árnyalat-körbefordulás (piros posztó esetén) – második tartomány
    if (r.h0 < 0) { mats.lo2 = sc(180 + r.h0, r.s0, r.v0); mats.hi2 = sc(180, r.s1, r.v1); }
    if (r.h1 > 180) { mats.lo2 = sc(0, r.s0, r.v0); mats.hi2 = sc(r.h1 - 180, r.s1, r.v1); }
    return mats;
  }

  // ---------- Pipeline-modul ----------
  const mod = {
    onSource(key) {
      srcKey = key;
      cancelUI();
      cal = loadCal(key);
      table = null; cam.table = null; freeMats();
      cam.setCalibLabel(cal ? '📐 Újrakalibrálás' : '📐 Kalibrálás');
    },
    onClose() { cancelUI(); },
    onFrame(img, info) {
      if (!cal) return;
      if (!table || table.w !== info.w || table.h !== info.h) derive(info.w, info.h);
      const cv = cam.cv;
      if (!cv || !table) return;
      const t0 = performance.now();
      const m = ensureMats(cv);
      const src = cv.matFromImageData(img);
      try {
        cv.warpPerspective(src, m.top, m.M, new cv.Size(table.W, table.H), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0, 255));
      } finally { src.delete(); }
      cv.cvtColor(m.top, m.rgb, cv.COLOR_RGBA2RGB);
      cv.cvtColor(m.rgb, m.hsv, cv.COLOR_RGB2HSV);
      cv.inRange(m.hsv, m.lo, m.hi, m.mask);
      if (m.lo2) { cv.inRange(m.hsv, m.lo2, m.hi2, m.mask2); cv.bitwise_or(m.mask, m.mask2, m.mask); }
      feltPct = cv.countNonZero(m.mask) / (table.W * table.H);
      table.top = m.top; table.hsv = m.hsv; table.feltMask = m.mask; table.feltPct = feltPct; table.frameT = info.t;
      const dt = performance.now() - t0;
      warpMs = warpMs ? warpMs * 0.8 + dt * 0.2 : dt;
      if (cam.debug) buildTopImage();
    },
    draw(ctx, w, h, debug) {
      if (!debug || !table || table.w !== w || table.h !== h) return;
      const P = (x, y) => apply(table.Hinv, x, y);
      // asztal körvonala a kamera képén
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#2ec4b6';
      ctx.beginPath();
      dstRect(table.W, table.H).forEach(([x, y], i) => { const [u, v] = P(x, y); i ? ctx.lineTo(u, v) : ctx.moveTo(u, v); });
      ctx.closePath();
      ctx.stroke();
      table.pockets.forEach(([x, y], i) => {
        const [u, v] = P(x, y), [u2, v2] = P(x + table.ballR * 2, y);
        ctx.strokeStyle = i === 1 || i === 4 ? '#ffb703' : '#f1f5f2';
        ctx.beginPath(); ctx.arc(u, v, Math.max(4, Math.hypot(u2 - u, v2 - v)), 0, 7); ctx.stroke();
      });
      // felülnézeti betét
      if (topCanvas && table.top) {
        const iw = w * 0.94, ih = (iw * table.H) / table.W, ix = (w - iw) / 2, iy = 26, s = iw / table.W;
        ctx.drawImage(topCanvas, ix, iy, iw, ih);
        ctx.strokeStyle = '#2ec4b6'; ctx.lineWidth = 1; ctx.strokeRect(ix, iy, iw, ih);
        table.pockets.forEach(([x, y], i) => {
          ctx.strokeStyle = i === 1 || i === 4 ? '#ffb703' : '#f1f5f2';
          ctx.beginPath(); ctx.arc(ix + x * s, iy + y * s, table.ballR * 2 * s, 0, 7); ctx.stroke();
        });
        // referenciagolyó a várható mérettel
        ctx.strokeStyle = '#ffb703';
        ctx.beginPath(); ctx.arc(ix + 14 + table.ballR * s, iy + ih - 14 - table.ballR * s, table.ballR * s, 0, 7); ctx.stroke();
        ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(ix, iy + ih + 2, 230, 16);
        ctx.fillStyle = '#f1f5f2'; ctx.font = '11px system-ui,sans-serif';
        ctx.fillText(`felülnézet · posztó ${(feltPct * 100).toFixed(0)}% · piros = nem posztó`, ix + 4, iy + ih + 14);
      }
    },
    debugText() {
      if (!cal) return 'kalibráció: nincs (📐)';
      const r = table ? table.ballR.toFixed(1) : '?';
      return `kalibráció: ${cal.mm.w}×${cal.mm.h} mm · golyó r≈${r}px · warp ${warpMs.toFixed(0)} ms`;
    },
  };
  cam.modules.push(mod);

  // Debug-betéthez: felülnézet, a nem-posztó pixelek pirosra színezve.
  function buildTopImage() {
    const m = mats, W = table.W, H = table.H;
    if (!topCanvas || topCanvas.width !== W || topCanvas.height !== H) {
      topCanvas = document.createElement('canvas'); topCanvas.width = W; topCanvas.height = H;
      topImg = new ImageData(W, H);
    }
    const d = topImg.data, s = m.top.data, k = m.mask.data;
    for (let i = 0, j = 0; i < W * H; i++, j += 4) {
      if (k[i]) { d[j] = s[j]; d[j + 1] = s[j + 1]; d[j + 2] = s[j + 2]; }
      else { d[j] = (s[j] + 230) >> 1; d[j + 1] = s[j + 1] >> 1; d[j + 2] = s[j + 2] >> 1; }
      d[j + 3] = 255;
    }
    topCanvas.getContext('2d').putImageData(topImg, 0, 0);
  }

  // ---------- Kalibráló felület ----------
  let ui = null;

  function cancelUI() {
    if (!ui) return;
    ui.el.remove();
    cam.bar.style.display = '';
    if (ui.resume) cam.video.play().catch(() => {});
    window.removeEventListener('resize', ui.onResize);
    if (ui.ro) ui.ro.disconnect();
    ui = null;
  }

  function start() {
    const v = cam.video;
    if (!v || !v.videoWidth) { alert('Előbb legyen kép (kamera vagy videó).'); return; }
    cancelUI();
    const vw = v.videoWidth, vh = v.videoHeight;
    const freeze = document.createElement('canvas');
    freeze.width = vw; freeze.height = vh;
    freeze.getContext('2d').drawImage(v, 0, 0, vw, vh);
    const resume = cam.sourceKey() !== 'live' && !v.paused;
    if (resume) v.pause();

    const dims = cal ? { ...cal.mm } : loadDims();
    const el = document.createElement('div');
    el.className = 'cal';
    el.innerHTML = `
<style>
.cal{position:fixed;inset:0;z-index:60;background:#000;color:#f1f5f2;display:flex;flex-direction:column;font:14px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.cal .ci{padding:calc(8px + env(safe-area-inset-top)) 10px 8px;background:#0b3d2e;font-size:13px}
.cal .ci b{color:#ffb703}
.cal .ct{min-height:5.6em}
.cal .cd{display:flex;align-items:center;gap:6px;margin-top:6px;color:#a9c4b8}
.cal .cd input{width:72px;padding:6px;border-radius:8px;border:0;font:inherit;background:#e9f2ee;color:#111}
.cal .cc{flex:1;position:relative;touch-action:none}
.cal canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none}
.cal .cb{display:flex;gap:6px;padding:8px 8px calc(8px + env(safe-area-inset-bottom));background:#0b3d2e}
.cal .cb button{flex:1;padding:12px 6px;font:inherit;font-weight:600;border:0;border-radius:10px;background:#1b6b4f;color:#f1f5f2}
.cal .cb button.ok{background:#ffb703;color:#111}
.cal .cb button:disabled{opacity:.4}
</style>
<div class="ci"><div class="ct"></div>
  <div class="cd">Asztal belső mérete (mm): <input type="number" data-d="w" min="500" max="4000"> × <input type="number" data-d="h" min="250" max="2000"></div></div>
<div class="cc"><canvas></canvas></div>
<div class="cb">
  <button data-a="cancel">Mégse</button><button data-a="clear">Törlés</button>
  <button data-a="rot">↻ Forgat</button><button data-a="ok" class="ok">✓ Kész</button>
</div>`;
    document.body.appendChild(el);
    cam.bar.style.display = 'none';

    const canvas = el.querySelector('canvas'), ctx = canvas.getContext('2d');
    const area = el.querySelector('.cc');
    const st = {
      el, resume, freeze, vw, vh, dims,
      pts: cal ? cal.pts.map(p => [...p]) : [],
      rot: 0, drag: null, lay: null,
    };
    ui = st;

    el.querySelectorAll('[data-d]').forEach(inp => {
      inp.value = dims[inp.dataset.d];
      inp.onchange = () => { const x = +inp.value; if (x > 0) dims[inp.dataset.d] = Math.round(x); draw(); };
    });

    const layout = () => {
      const dpr = window.devicePixelRatio || 1, AW = area.clientWidth, AH = area.clientHeight;
      canvas.width = Math.round(AW * dpr); canvas.height = Math.round(AH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const s = Math.min(AW / (vw * (1 + 2 * MARGIN)), AH / (vh * (1 + 2 * MARGIN)));
      const dw = vw * s, dh = vh * s;
      st.lay = { AW, AH, dw, dh, ox: (AW - dw) / 2, oy: (AH - dh) / 2 };
      draw();
    };
    st.onResize = layout;
    window.addEventListener('resize', layout);
    // A vászon mérete a fejléc szövegétől is függ: bármilyen méretváltozásra újrarendezünk.
    if (window.ResizeObserver) { st.ro = new ResizeObserver(layout); st.ro.observe(area); }

    const toCss = ([nx, ny]) => [st.lay.ox + nx * st.lay.dw, st.lay.oy + ny * st.lay.dh];
    const toNorm = (x, y) => {
      const nx = (x - st.lay.ox) / st.lay.dw, ny = (y - st.lay.oy) / st.lay.dh;
      return [Math.min(1 + MARGIN, Math.max(-MARGIN, nx)), Math.min(1 + MARGIN, Math.max(-MARGIN, ny))];
    };

    // A 4 pontot körbejáró sorrendbe tesszük; az o0→o1 él lesz a hosszú oldal.
    // Alapból a jobban összetartó (a kamerától távolodó) élpárt vesszük hosszúnak;
    // a Forgat gomb a másik élpárra vált.
    function ordered() {
      if (st.pts.length < 4) return null;
      const P = st.pts.map(([x, y]) => [x * vw, y * vh]);
      const cx = P.reduce((a, p) => a + p[0], 0) / 4, cy = P.reduce((a, p) => a + p[1], 0) / 4;
      const idx = [0, 1, 2, 3].sort((a, b) => Math.atan2(P[a][1] - cy, P[a][0] - cx) - Math.atan2(P[b][1] - cy, P[b][0] - cx));
      const S = idx.map(i => P[i]);
      const dir = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; };
      // conv(k): az e_k = S[k]→S[k+1] él és a szemközti e_{k+2} él egyenesei közti szög szinusza
      const conv = k => { const a = dir(S[k], S[(k + 1) % 4]), b = dir(S[(k + 2) % 4], S[(k + 3) % 4]); return Math.abs(a[0] * b[1] - a[1] * b[0]); };
      const base = conv(0) >= conv(1) ? 0 : 1;
      const k = (base + st.rot) % 2;
      return [0, 1, 2, 3].map(i => st.pts[idx[(k + i) % 4]]);
    }

    function draw() {
      const L = st.lay;
      if (!L) return;
      ctx.clearRect(0, 0, L.AW, L.AH);
      ctx.fillStyle = '#1d2b26';
      ctx.fillRect(L.ox - MARGIN * L.dw, L.oy - MARGIN * L.dh, L.dw * (1 + 2 * MARGIN), L.dh * (1 + 2 * MARGIN));
      ctx.drawImage(freeze, L.ox, L.oy, L.dw, L.dh);
      const n = st.pts.length;
      const o = ordered();
      if (o) {
        const W = 800, Hh = Math.round((800 * dims.h) / dims.w);
        const Hn = homography(dstRect(W, Hh), o.map(toCss));
        if (Hn) {
          ctx.lineWidth = 2; ctx.strokeStyle = '#2ec4b6';
          ctx.beginPath(); o.map(toCss).forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.stroke();
          // a hosszú oldal kiemelése
          const [a, b] = [toCss(o[0]), toCss(o[1])], [c, d] = [toCss(o[2]), toCss(o[3])];
          ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(255,183,3,.6)';
          ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.moveTo(...c); ctx.lineTo(...d); ctx.stroke();
          pocketsFor(W, Hh).forEach(([x, y], i) => {
            const [u, v] = apply(Hn, x, y), mid = i === 1 || i === 4;
            ctx.lineWidth = 2; ctx.strokeStyle = mid ? '#ffb703' : '#f1f5f2';
            ctx.beginPath(); ctx.arc(u, v, mid ? 11 : 9, 0, 7); ctx.stroke();
          });
        }
      } else if (n > 1) {
        ctx.lineWidth = 2; ctx.strokeStyle = '#2ec4b6';
        ctx.beginPath(); st.pts.map(toCss).forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
      }
      st.pts.forEach((p, i) => {
        const [x, y] = toCss(p);
        ctx.lineWidth = 3; ctx.strokeStyle = st.drag && st.drag.i === i ? '#ffb703' : '#fff';
        ctx.beginPath(); ctx.arc(x, y, 13, 0, 7); ctx.stroke();
        ctx.fillStyle = '#e63946'; ctx.beginPath(); ctx.arc(x, y, 2.5, 0, 7); ctx.fill();
      });
      if (st.drag) loupe(toCss(st.pts[st.drag.i]), st.pts[st.drag.i]);

      el.querySelector('.ct').innerHTML = n < 4
        ? `Bökj az asztal <b>belső sarkaira</b> (a posztó sarka, a mandinák belső élénél), körbe haladva. <b>${n}/4</b><br>Ha egy sarok kilóg a képből, tedd a szürke sávba, oda, ahol lenne.`
        : `Húzással finomíthatsz (a nagyító segít). A <b>sárga</b> karikák a középső lyukak és a sárga vonal a hosszú oldal: ha a rövid oldalra kerültek, nyomd meg a <b>Forgat</b> gombot.`;
      el.querySelector('[data-a=ok]').disabled = n < 4;
      el.querySelector('[data-a=rot]').disabled = n < 4;
    }

    function loupe([x, y], [nx, ny]) {
      const L = st.lay, R = 58, Z = 3;
      let cy = y - 100;
      if (cy - R < 0) cy = y + 100;
      const cx = Math.min(L.AW - R - 4, Math.max(R + 4, x));
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.clip();
      ctx.fillStyle = '#1d2b26'; ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R);
      const sx = nx * vw, sy = ny * vh, sw = (2 * R) / (Z * (L.dw / vw)), sh = sw;
      ctx.drawImage(freeze, sx - sw / 2, sy - sh / 2, sw, sh, cx - R, cy - R, 2 * R, 2 * R);
      ctx.restore();
      ctx.lineWidth = 2; ctx.strokeStyle = '#ffb703';
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.stroke();
      ctx.lineWidth = 1; ctx.strokeStyle = '#e63946';
      ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke();
    }

    const pos = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    canvas.addEventListener('pointerdown', e => {
      e.preventDefault();
      const [x, y] = pos(e);
      if (st.pts.length < 4) {
        st.pts.push(toNorm(x, y));
        st.drag = { i: st.pts.length - 1, dx: 0, dy: 0 };
      } else {
        let best = -1, bd = 1e9;
        st.pts.forEach((p, i) => { const [u, v] = toCss(p), d = Math.hypot(u - x, v - y); if (d < bd) { bd = d; best = i; } });
        if (bd > 70) return;
        const [u, v] = toCss(st.pts[best]);
        st.drag = { i: best, dx: u - x, dy: v - y };
      }
      canvas.setPointerCapture(e.pointerId);
      draw();
    });
    canvas.addEventListener('pointermove', e => {
      if (!st.drag) return;
      const [x, y] = pos(e);
      st.pts[st.drag.i] = toNorm(x + st.drag.dx, y + st.drag.dy);
      draw();
    });
    const up = () => { if (st.drag) { st.drag = null; draw(); } };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);

    el.querySelector('.cb').addEventListener('click', e => {
      const b = e.target.closest('button[data-a]');
      if (!b) return;
      const a = b.dataset.a;
      if (a === 'cancel') cancelUI();
      else if (a === 'clear') { st.pts = []; st.rot = 0; draw(); }
      else if (a === 'rot') { st.rot = 1 - st.rot; draw(); }
      else if (a === 'ok') finish();
    });

    function finish() {
      const o = ordered();
      if (!o) return;
      const felt = sampleFelt(o);
      if (!felt) { alert('Nem sikerült posztót mintázni a téglalap közepén. Biztosan jók a sarkok?'); return; }
      const key = cam.sourceKey();
      const c = { pts: o, mm: { ...dims }, felt, at: new Date().toISOString(), frame: [vw, vh] };
      try { localStorage.setItem(DIM_KEY, JSON.stringify(dims)); } catch (e) {}
      if (key) saveCal(key, c);
      cal = c;
      table = null; cam.table = null; freeMats();
      cam.setCalibLabel('📐 Újrakalibrálás');
      cancelUI();
      cam.forceFrame = true;
    }

    // Posztóminta a téglalap középső részéről, a golyókat kiszűrve.
    function sampleFelt(o) {
      const W = 800, Hh = Math.round((800 * dims.h) / dims.w);
      const Hn = homography(dstRect(W, Hh), o);
      if (!Hn) return null;
      const id = freeze.getContext('2d').getImageData(0, 0, vw, vh).data;
      const S = [];
      for (let gy = 0; gy < 24; gy++) for (let gx = 0; gx < 48; gx++) {
        const [nx, ny] = apply(Hn, W * (0.15 + (0.7 * gx) / 47), Hh * (0.15 + (0.7 * gy) / 23));
        const px = Math.round(nx * vw), py = Math.round(ny * vh);
        if (px < 0 || py < 0 || px >= vw || py >= vh) continue;
        const j = (py * vw + px) * 4;
        S.push(rgb2hsv(id[j], id[j + 1], id[j + 2]));
      }
      if (S.length < 60) return null;
      // árnyalat-medián körkörösen: a leggyakoribb 6°-os rekesz körül
      const hist = new Array(30).fill(0);
      S.forEach(([h, s]) => { if (s > 40) hist[Math.floor(h / 6) % 30]++; });
      const hb = hist.indexOf(Math.max(...hist)) * 6 + 3;
      const F = S.filter(([h, s]) => s > 40 && hueDist(h, hb) <= 15);
      if (F.length < 40) return null;
      const hs = F.map(([h]) => { let d = h - hb; if (d > 90) d -= 180; if (d < -90) d += 180; return d; });
      const mhv = median(hs), h = (hb + mhv + 180) % 180;
      const s = median(F.map(p => p[1])), v = median(F.map(p => p[2]));
      const mad = (arr, m) => 1.4826 * median(arr.map(x => Math.abs(x - m)));
      return {
        h: +h.toFixed(1), s: Math.round(s), v: Math.round(v),
        mh: +mad(hs, mhv).toFixed(1), ms: +mad(F.map(p => p[1]), s).toFixed(1), mv: +mad(F.map(p => p[2]), v).toFixed(1),
        n: F.length,
      };
    }

    requestAnimationFrame(layout);
  }

  cam.calibrate = start;
})();
