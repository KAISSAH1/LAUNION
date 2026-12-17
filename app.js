// Escáner de expedientes: cámara -> recorte/enderezado de perspectiva -> OCR -> PDF con texto buscable
// Sin dependencias pesadas de visión por computador: la perspectiva se corrige con una
// transformación homográfica calculada a mano y aplicada pixel a pixel sobre un canvas.

const state = {
  stream: null,
  // cada página solo guarda la foto cruda + las esquinas elegidas; el enderezado, la
  // corrección de iluminación y el OCR se hacen recién al pedir una vista previa o el PDF
  // final (así el celular no se queda esperando entre foto y foto)
  pages: [], // { img, realCorners: {tl,tr,br,bl}, thumbDataUrl, processed: {imgDataUrl,width,height,ocrWords}|null, processing: Promise|null }
  corners: null, // {tl,tr,br,bl} en coords del canvas de recorte (pantalla)
  rawImage: null, // ImageBitmap/Image de la captura actual
};

const els = {
  video: document.getElementById('video'),
  camCanvas: document.getElementById('camCanvas'),
  cropCanvas: document.getElementById('cropCanvas'),
  cropWrap: document.getElementById('cropWrap'),
  resultCanvas: document.getElementById('resultCanvas'),
  camView: document.getElementById('camView'),
  cropView: document.getElementById('cropView'),
  resultView: document.getElementById('resultView'),
  footerCam: document.getElementById('footerCam'),
  footerCrop: document.getElementById('footerCrop'),
  footerResult: document.getElementById('footerResult'),
  btnCapture: document.getElementById('btnCapture'),
  btnPickFile: document.getElementById('btnPickFile'),
  fileInputFallback: document.getElementById('fileInputFallback'),
  btnFinishPdf: document.getElementById('btnFinishPdf'),
  btnRetake: document.getElementById('btnRetake'),
  btnConfirmCrop: document.getElementById('btnConfirmCrop'),
  btnNewScan: document.getElementById('btnNewScan'),
  btnDownload: document.getElementById('btnDownload'),
  pagesStrip: document.getElementById('pagesStrip'),
  pageCount: document.getElementById('pageCount'),
  status: document.getElementById('status'),
  progressWrap: document.getElementById('progressWrap'),
  progressText: document.getElementById('progressText'),
  hintLine: document.getElementById('hintLine'),
};

function showView(name) {
  for (const v of ['camView', 'cropView', 'resultView']) els[v].classList.toggle('active', v === name);
  els.footerCam.style.display = name === 'camView' ? 'flex' : 'none';
  els.footerCrop.style.display = name === 'cropView' ? 'flex' : 'none';
  els.footerResult.style.display = name === 'resultView' ? 'flex' : 'none';
  els.hintLine.style.display = name === 'cropView' ? 'block' : 'none';
}

function setProgress(active, text) {
  els.progressWrap.classList.toggle('active', !!active);
  if (text) els.progressText.textContent = text;
}

// ---------- Cámara ----------
async function startCamera() {
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1920 } },
      audio: false,
    });
    els.video.srcObject = state.stream;
    els.status.textContent = 'Apunta a la hoja completa y toca Capturar';
  } catch (err) {
    els.status.textContent = 'No se pudo abrir la cámara (' + err.message + '). Usa "Elegir foto".';
  }
}

els.btnPickFile.addEventListener('click', () => els.fileInputFallback.click());
els.fileInputFallback.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => { state.rawImage = img; enterCropView(img); };
  img.src = URL.createObjectURL(file);
});

els.btnCapture.addEventListener('click', () => {
  const v = els.video;
  const c = els.camCanvas;
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const img = new Image();
  img.onload = () => { state.rawImage = img; enterCropView(img); };
  img.src = c.toDataURL('image/jpeg', 0.95);
});

// ---------- Vista de recorte con 4 esquinas arrastrables ----------
let cropScale = 1;
function enterCropView(img) {
  showView('cropView');
  const maxW = window.innerWidth - 20;
  const maxH = window.innerHeight - 180;
  const scale = Math.min(maxW / img.width, maxH / img.height, 1);
  cropScale = scale;
  const cw = Math.round(img.width * scale), ch = Math.round(img.height * scale);
  els.cropCanvas.width = cw; els.cropCanvas.height = ch;
  const ctx = els.cropCanvas.getContext('2d');
  ctx.drawImage(img, 0, 0, cw, ch);

  // esquinas por defecto (mientras se detectan solas, o si falla la detección): 6% de margen
  const mx = cw * 0.06, my = ch * 0.06;
  state.corners = {
    tl: { x: mx, y: my },
    tr: { x: cw - mx, y: my },
    br: { x: cw - mx, y: ch - my },
    bl: { x: mx, y: ch - my },
  };
  renderCropOverlay();
  setupHandles();

  // intenta encuadrar solo la hoja con visión por computador; si lo logra, mueve los puntos ahí
  // de forma gradual (no de un salto), para que se vea cómo se va ajustando
  detectDocumentCorners(ctx, cw, ch).then(detected => {
    if (detected) {
      animateCorners(detected, 700, () => {
        els.hintLine.textContent = 'Hoja detectada automáticamente — ajusta las esquinas si hace falta';
      });
    } else {
      els.hintLine.textContent = 'No se detectó la hoja sola — arrastra las 4 esquinas amarillas a sus bordes';
    }
  });
}

function animateCorners(target, durationMs, onDone) {
  const names = ['tl', 'tr', 'br', 'bl'];
  const start = {};
  for (const n of names) start[n] = { ...state.corners[n] };
  const t0 = performance.now();
  function easeInOutQuad(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  function step(now) {
    const t = Math.min(1, (now - t0) / durationMs);
    const e = easeInOutQuad(t);
    for (const n of names) {
      state.corners[n] = {
        x: start[n].x + (target[n].x - start[n].x) * e,
        y: start[n].y + (target[n].y - start[n].y) * e,
      };
    }
    renderCropOverlay();
    document.querySelectorAll('.handle').forEach(h => positionHandle(h, h.dataset.corner));
    if (t < 1) requestAnimationFrame(step); else if (onDone) onDone();
  }
  requestAnimationFrame(step);
}

// ---------- Detección automática de la hoja (OpenCV.js: Canny + contornos) ----------
// opencv.js pesa varios MB: se descarga recién al entrar a la primera pantalla de recorte,
// no al cargar la página, para no competir por el ancho de banda con el lector de texto
// (Tesseract), que es más importante y se necesita antes.
let cvScriptRequested = false;
function ensureCvScriptLoading() {
  if (cvScriptRequested) return;
  cvScriptRequested = true;
  const s = document.createElement('script');
  s.src = 'https://unpkg.com/@techstark/opencv-js/dist/opencv.js';
  s.async = true;
  document.head.appendChild(s);
}

function waitForCv(timeoutMs = 6000) {
  ensureCvScriptLoading();
  return new Promise(resolve => {
    const start = Date.now();
    (function check() {
      if (window.cv && window.cv.Mat) return resolve(true);
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(check, 150);
    })();
  });
}

function medianOf(mat) {
  // histograma rápido de un Mat de 8 bits, 1 canal
  const hist = new Array(256).fill(0);
  const data = mat.data;
  for (let i = 0; i < data.length; i++) hist[data[i]]++;
  const total = data.length;
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total / 2) return v; }
  return 128;
}

async function detectDocumentCorners(ctx, cw, ch) {
  const ready = await waitForCv();
  if (!ready || !window.cv) return null;
  const cv = window.cv;
  let src, gray, eq, blurred, edged, contours, hierarchy, kernel;
  try {
    src = cv.matFromImageData(ctx.getImageData(0, 0, cw, ch));
    gray = new cv.Mat(); eq = new cv.Mat(); blurred = new cv.Mat(); edged = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.equalizeHist(gray, eq); // resalta el contraste sutil entre hoja blanca y fondo claro
    cv.GaussianBlur(eq, blurred, new cv.Size(5, 5), 0);

    const med = medianOf(blurred);
    const lower = Math.max(0, 0.66 * med);
    const upper = Math.min(255, 1.33 * med);
    cv.Canny(blurred, edged, lower, upper);
    kernel = cv.Mat.ones(3, 3, cv.CV_8U);
    cv.dilate(edged, edged, kernel, new cv.Point(-1, -1), 2);

    contours = new cv.MatVector();
    hierarchy = new cv.Mat();
    cv.findContours(edged, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

    const minArea = cw * ch * 0.1; // ignora contornos muy chicos (ruido)
    // ordena los contornos candidatos por área, de mayor a menor
    const candidates = [];
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const area = Math.abs(cv.contourArea(c));
      if (area > minArea) candidates.push({ c, area });
    }
    candidates.sort((a, b) => b.area - a.area);

    let result = null;
    let fallbackPts = null;
    for (const { c } of candidates.slice(0, 6)) {
      const peri = cv.arcLength(c, true);
      let found = null;
      for (let eps = 0.01; eps <= 0.08 && !found; eps += 0.01) {
        const approx = new cv.Mat();
        cv.approxPolyDP(c, approx, eps * peri, true);
        if (approx.rows === 4) {
          const pts = [];
          for (let i = 0; i < 4; i++) pts.push({ x: approx.data32S[i * 2], y: approx.data32S[i * 2 + 1] });
          found = pts;
        }
        approx.delete();
      }
      if (found) { result = orderCorners(found); break; }
      if (!fallbackPts) {
        // ninguna aproximación dio 4 puntos limpios: usa el rectángulo rotado mínimo como respaldo
        const rect = cv.minAreaRect(c);
        const box = cv.RotatedRect.points(rect);
        fallbackPts = orderCorners(box.map(p => ({ x: p.x, y: p.y })));
      }
    }
    if (!result) result = fallbackPts;

    for (const { c } of candidates) c.delete();
    return result;
  } catch (e) {
    console.error('Detección automática falló', e);
    return null;
  } finally {
    [src, gray, eq, blurred, edged, contours, hierarchy, kernel].forEach(m => { try { m && m.delete(); } catch (_) {} });
  }
}

function orderCorners(pts) {
  // tl: menor suma x+y; br: mayor suma; tr: menor diferencia y-x; bl: mayor diferencia
  const bySum = [...pts].sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const byDiff = [...pts].sort((a, b) => (a.y - a.x) - (b.y - b.x));
  return { tl: bySum[0], br: bySum[3], tr: byDiff[0], bl: byDiff[3] };
}

function renderCropOverlay() {
  const ctx = els.cropCanvas.getContext('2d');
  const img = state.rawImage;
  const cw = els.cropCanvas.width, ch = els.cropCanvas.height;
  ctx.clearRect(0, 0, cw, ch);
  ctx.drawImage(img, 0, 0, cw, ch);
  const { tl, tr, br, bl } = state.corners;
  ctx.strokeStyle = 'rgba(201,166,70,0.9)'; // dorado de marca (--dorado-claro)
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(tl.x, tl.y); ctx.lineTo(tr.x, tr.y); ctx.lineTo(br.x, br.y); ctx.lineTo(bl.x, bl.y); ctx.closePath();
  ctx.stroke();
  ctx.fillStyle = 'rgba(201,166,70,0.15)';
  ctx.fill();
}

function setupHandles() {
  document.querySelectorAll('.handle').forEach(h => h.remove());
  const names = ['tl', 'tr', 'br', 'bl'];
  for (const name of names) {
    const h = document.createElement('div');
    h.className = 'handle';
    h.dataset.corner = name;
    els.cropWrap.appendChild(h);
    positionHandle(h, name);
    attachDrag(h, name);
  }
}
function positionHandle(h, name) {
  const p = state.corners[name];
  h.style.left = p.x + 'px';
  h.style.top = p.y + 'px';
}
function attachDrag(handle, name) {
  function onMove(clientX, clientY) {
    const rect = els.cropCanvas.getBoundingClientRect();
    let x = clientX - rect.left, y = clientY - rect.top;
    x = Math.max(0, Math.min(els.cropCanvas.width, x));
    y = Math.max(0, Math.min(els.cropCanvas.height, y));
    state.corners[name] = { x, y };
    positionHandle(handle, name);
    renderCropOverlay();
  }
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => onMove(ev.clientX, ev.clientY);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}

els.btnRetake.addEventListener('click', () => { showView('camView'); });

els.btnConfirmCrop.addEventListener('click', () => {
  // esquinas convertidas a coordenadas reales de la foto cruda (sin el escalado de pantalla)
  const realCorners = {};
  for (const k of ['tl', 'tr', 'br', 'bl']) {
    realCorners[k] = { x: state.corners[k].x / cropScale, y: state.corners[k].y / cropScale };
  }
  const page = {
    img: state.rawImage,
    realCorners,
    thumbDataUrl: makeQuickThumb(state.rawImage, realCorners),
    processed: null, // se llena recién al abrir la vista previa o generar el PDF
    processing: null,
  };
  state.pages.push(page);
  renderPagesStrip();
  showView('camView'); // listo para la siguiente foto al toque, sin esperar enderezado ni OCR
});

// ---------- Transformación de perspectiva (homografía manual) ----------
function computeHomography(src, dst) {
  // Resuelve la matriz 3x3 que lleva src[i] -> dst[i] para 4 puntos (DLT simplificado)
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const { x: X, y: Y } = src[i];
    const { x: x, y: y } = dst[i];
    A.push([X, Y, 1, 0, 0, 0, -X * x, -Y * x]); b.push(x);
    A.push([0, 0, 0, X, Y, 1, -X * y, -Y * y]); b.push(y);
  }
  const h = solveLinearSystem(A, b); // 8 incógnitas
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}
function solveLinearSystem(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const pv = M[col][col] || 1e-12;
    for (let c = col; c <= n; c++) M[col][c] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map(row => row[n]);
}
function applyH(h, x, y) {
  const w = h[6] * x + h[7] * y + h[8];
  return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
}
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function warpPerspective(img, cornersOnScreen, scale) {
  // corners vienen en coords del canvas mostrado; los pasamos a coords reales de la imagen
  const real = {};
  for (const k of ['tl', 'tr', 'br', 'bl']) real[k] = { x: cornersOnScreen[k].x / scale, y: cornersOnScreen[k].y / scale };

  const widthTop = dist(real.tl, real.tr), widthBottom = dist(real.bl, real.br);
  const heightLeft = dist(real.tl, real.bl), heightRight = dist(real.tr, real.br);
  const outW = Math.round(Math.max(widthTop, widthBottom));
  const outH = Math.round(Math.max(heightLeft, heightRight));

  const srcPts = [real.tl, real.tr, real.br, real.bl];
  const dstPts = [{ x: 0, y: 0 }, { x: outW, y: 0 }, { x: outW, y: outH }, { x: 0, y: outH }];
  const hFwd = computeHomography(srcPts, dstPts); // src(img) -> dst(salida)
  const hInv = computeHomography(dstPts, srcPts); // dst(salida) -> src(img), para muestreo inverso

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = img.width; srcCanvas.height = img.height;
  srcCanvas.getContext('2d').drawImage(img, 0, 0);
  const srcData = srcCanvas.getContext('2d').getImageData(0, 0, img.width, img.height).data;

  const out = document.createElement('canvas');
  out.width = outW; out.height = outH;
  const outCtx = out.getContext('2d');
  const outImgData = outCtx.createImageData(outW, outH);
  const od = outImgData.data;

  const sw = img.width, sh = img.height;
  function sampleBilinear(x, y, channel) {
    // muestreo con interpolación bilineal (en vez de redondear al pixel más cercano):
    // evita que el enderezado salga borroso/con bloques, sobre todo donde la hoja se estira
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1);
    const fx = x - x0, fy = y - y0;
    const i00 = (y0 * sw + x0) * 4 + channel, i10 = (y0 * sw + x1) * 4 + channel;
    const i01 = (y1 * sw + x0) * 4 + channel, i11 = (y1 * sw + x1) * 4 + channel;
    const top = srcData[i00] * (1 - fx) + srcData[i10] * fx;
    const bot = srcData[i01] * (1 - fx) + srcData[i11] * fx;
    return top * (1 - fy) + bot * fy;
  }

  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const p = applyH(hInv, x, y);
      const di = (y * outW + x) * 4;
      if (p.x >= 0 && p.x <= sw - 1 && p.y >= 0 && p.y <= sh - 1) {
        od[di] = sampleBilinear(p.x, p.y, 0);
        od[di + 1] = sampleBilinear(p.x, p.y, 1);
        od[di + 2] = sampleBilinear(p.x, p.y, 2);
        od[di + 3] = 255;
      } else {
        od[di] = 255; od[di + 1] = 255; od[di + 2] = 255; od[di + 3] = 255;
      }
    }
  }
  outCtx.putImageData(outImgData, 0, 0);
  enhanceContrast(outCtx, outW, outH);
  return out;
}

function enhanceContrast(ctx, w, h) {
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const n = w * h;

  // escala de grises + estiramiento global de contraste ("auto niveles"), el mismo enfoque
  // que usan casi todas las apps de escaneo. Se abandonó la corrección por zona (comparar
  // cada pixel contra el fondo de su propio entorno): esa técnica amplificaba el grano de
  // la foto y dejaba un halo claro alrededor del texto, además de haber causado antes una
  // página completamente negra y un patrón de mosaico — tres fallas distintas de la misma
  // idea. El estiramiento global es mucho más simple y no puede producir esos artefactos,
  // porque el valor nuevo de cada pixel depende solo de sí mismo, nunca de sus vecinos.
  const gray = new Float32Array(n);
  const hist = new Array(256).fill(0);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    gray[p] = g;
    hist[Math.max(0, Math.min(255, Math.round(g)))]++;
  }

  // recorta el 1% más oscuro y el 1% más claro antes de fijar los extremos: así un puñado
  // de pixeles de ruido (una mota de polvo, un reflejo) no arruina el estiramiento
  const cut = Math.max(1, Math.round(n * 0.01));
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= cut) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= cut) { hi = v; break; } }
  const range = Math.max(1, hi - lo);

  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const v = Math.min(255, Math.max(0, ((gray[p] - lo) / range) * 255));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(imgData, 0, 0);
}

// ---------- Vista previa rápida (miniatura) ----------
// Reutiliza warpPerspective pero sobre una copia chica de la foto: el doble bucle de
// muestreo y la corrección de iluminación pesan según la resolución, así que en una
// imagen reducida salen casi al instante — perfecto para la tira de páginas.
function makeQuickThumb(img, realCorners) {
  const THUMB_TARGET_W = 260;
  const f = Math.min(1, THUMB_TARGET_W / img.width);
  const smallW = Math.max(1, Math.round(img.width * f));
  const smallH = Math.max(1, Math.round(img.height * f));
  const smallCanvas = document.createElement('canvas');
  smallCanvas.width = smallW; smallCanvas.height = smallH;
  smallCanvas.getContext('2d').drawImage(img, 0, 0, smallW, smallH);
  const scaledCorners = {};
  for (const k of ['tl', 'tr', 'br', 'bl']) {
    scaledCorners[k] = { x: realCorners[k].x * f, y: realCorners[k].y * f };
  }
  return warpPerspective(smallCanvas, scaledCorners, 1).toDataURL('image/jpeg', 0.7);
}

// ---------- Procesamiento completo bajo demanda ----------
// El enderezado a resolución real + la corrección de iluminación + el OCR recién se hacen
// la primera vez que hacen falta (vista previa de una página o el PDF final); el resultado
// se guarda en la página para no repetir el trabajo si se vuelve a pedir.
function ensureProcessed(page) {
  if (page.processed) return Promise.resolve(page.processed);
  if (page.processing) return page.processing;
  page.processing = (async () => {
    const warped = warpPerspective(page.img, page.realCorners, 1);
    const ocrWords = await runOcr(warped);
    const result = {
      imgDataUrl: warped.toDataURL('image/jpeg', 0.92),
      width: warped.width, height: warped.height,
      ocrWords,
    };
    page.processed = result;
    return result;
  })();
  return page.processing;
}

// ---------- OCR ----------
// Un grupo de workers de Tesseract (no solo uno), creados una vez y reutilizados: así, si se
// escanean varias páginas seguidas, se leen dos a la vez en vez de hacer fila una por una.
const OCR_POOL_SIZE = 2;
let ocrPool = null;
function getOcrPool() {
  if (!ocrPool) {
    ocrPool = Array.from({ length: OCR_POOL_SIZE }, () => ({
      workerPromise: Tesseract.createWorker('spa').then(async w => {
        // asume que la hoja es un solo bloque de texto (carta/memorial típico): se salta el
        // análisis de columnas y diseño de página, que es uno de los pasos más lentos
        await w.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK });
        return w;
      }),
      queue: Promise.resolve(), // encadena los trabajos asignados a este worker
    }));
  }
  return ocrPool;
}
// se arrancan de una vez al cargar la app (en segundo plano), para que ya estén listos
// -o casi- cuando se confirme la primera página
getOcrPool();
let nextOcrSlot = 0;

function binarizeForSpeed(ctx, w, h) {
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  // umbral simple a blanco/negro puro (la imagen ya viene con contraste estirado desde
  // enhanceContrast); una imagen binaria es más rápida de leer para Tesseract que una en grises
  const threshold = 150;
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i] < threshold ? 0 : 255; // ya está en escala de grises (R=G=B)
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(imgData, 0, 0);
}

function runOcr(canvas) {
  // el OCR no necesita la resolución completa: leer sobre una copia más chica es mucho
  // más rápido, y luego se reescalan las posiciones de las palabras a la imagen real
  const OCR_MAX_WIDTH = 750;
  const scale = Math.min(1, OCR_MAX_WIDTH / canvas.width);
  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = Math.round(canvas.width * scale);
  ocrCanvas.height = Math.round(canvas.height * scale);
  const ocrCtx = ocrCanvas.getContext('2d');
  ocrCtx.drawImage(canvas, 0, 0, ocrCanvas.width, ocrCanvas.height);
  binarizeForSpeed(ocrCtx, ocrCanvas.width, ocrCanvas.height); // blanco/negro puro: Tesseract lee mas rapido

  // reparte el trabajo entre los workers del grupo (round-robin), así dos páginas se
  // pueden leer al mismo tiempo en vez de ponerse en una sola fila
  const pool = getOcrPool();
  const slot = pool[nextOcrSlot];
  nextOcrSlot = (nextOcrSlot + 1) % pool.length;

  const job = slot.queue.then(async () => {
    try {
      const worker = await slot.workerPromise;
      const { data } = await worker.recognize(ocrCanvas);
      const inv = 1 / scale;
      return (data.words || []).map(w => ({
        text: w.text,
        x0: w.bbox.x0 * inv, y0: w.bbox.y0 * inv, x1: w.bbox.x1 * inv, y1: w.bbox.y1 * inv,
      }));
    } catch (e) {
      console.error('OCR falló', e);
      return [];
    }
  });
  slot.queue = job.catch(() => {}); // mantiene la fila de este worker viva aunque algo falle
  return job;
}

// ---------- Tira de páginas ----------
let previewIndex = null;
const previewOverlay = document.getElementById('pagePreviewOverlay');
const previewImg = document.getElementById('pagePreviewImg');

function renderPagesStrip() {
  els.pagesStrip.innerHTML = '';
  state.pages.forEach((p, i) => {
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = i + 1;
    const img = document.createElement('img');
    img.src = p.thumbDataUrl;
    thumb.appendChild(img);
    thumb.appendChild(num);
    thumb.addEventListener('click', () => openPagePreview(i));
    els.pagesStrip.appendChild(thumb);
  });
  els.pageCount.textContent = state.pages.length + (state.pages.length === 1 ? ' página' : ' páginas');
  els.btnFinishPdf.disabled = state.pages.length === 0;
}

function openPagePreview(i) {
  previewIndex = i;
  previewImg.src = state.pages[i].thumbDataUrl; // vista rápida; compartir/descargar usan la versión a resolución real
  previewOverlay.classList.add('active');
  document.getElementById('btnSharePage').style.display = 'inline-block';
}
function closePagePreview() {
  previewOverlay.classList.remove('active');
  previewIndex = null;
}
document.getElementById('btnClosePreview').addEventListener('click', closePagePreview);
// ---------- Compartir (menú nativo de Android, lista OneDrive como destino) ----------
// Compartir un PDF con el share sheet del sistema deja al usuario elegir OneDrive directo,
// cosa que el selector de "dónde guardar" de varios navegadores de Android no permite.
// ---------- Aviso flotante (toast) ----------
let toastTimer = null;
function showToast(text) {
  const el = document.getElementById('toast');
  document.getElementById('toastText').textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function trySharePdf(blob, fname) {
  if (!navigator.share) {
    alert('Este navegador no tiene la función de Compartir archivos. Use "Descargar PDF" y súbalo a mano desde la app de OneDrive.');
    return false;
  }
  const file = new File([blob], fname, { type: 'application/pdf' });
  if (navigator.canShare && !navigator.canShare({ files: [file] })) {
    alert('Este navegador no puede compartir archivos PDF directamente. Use "Descargar PDF" y súbalo a mano desde la app de OneDrive.');
    return false;
  }
  // navigator.share() se resuelve cuando Android entrega el archivo a la app elegida (p. ej.
  // OneDrive), no cuando esa app termina de subirlo a la nube: eso ya pasa fuera del
  // navegador y la página no tiene forma de saberlo. El aviso confirma la entrega, que es
  // lo que antes no se veía (la pantalla solo volvía atrás sin ningún mensaje).
  navigator.share({ files: [file], title: fname }).then(() => {
    showToast('Enviado a OneDrive');
  }).catch((e) => {
    if (e && e.name !== 'AbortError') alert('No se pudo abrir el menú de compartir: ' + e.message);
  });
  return true;
}

document.getElementById('btnSharePage').addEventListener('click', async () => {
  if (previewIndex === null) return;
  const page = state.pages[previewIndex];
  setProgress(true, 'Procesando página...');
  await new Promise(r => setTimeout(r, 20)); // deja pintar el aviso antes de bloquear con el enderezado
  const result = await ensureProcessed(page);
  setProgress(false);
  const blob = buildSinglePagePdf(result);
  const guessed = suggestFilename(result.ocrWords, result.height);
  const fname = (sanitizeFilename(guessed) || ('Pagina-' + (previewIndex + 1))) + '-' + new Date().toISOString().slice(0, 10) + '.pdf';
  trySharePdf(blob, fname);
});

document.getElementById('btnDownloadPage').addEventListener('click', async () => {
  if (previewIndex === null) return;
  const page = state.pages[previewIndex];
  setProgress(true, 'Procesando página...');
  await new Promise(r => setTimeout(r, 20)); // deja pintar el aviso antes de bloquear con el enderezado
  const result = await ensureProcessed(page);
  setProgress(false);
  const blob = buildSinglePagePdf(result);
  const guessed = suggestFilename(result.ocrWords, result.height);
  const fname = (sanitizeFilename(guessed) || ('Pagina-' + (previewIndex + 1))) + '-' + new Date().toISOString().slice(0, 10) + '.pdf';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
});

function buildSinglePagePdf(page) {
  const { jsPDF } = window.jspdf;
  const orientation = page.width > page.height ? 'l' : 'p';
  const pdf = new jsPDF({ orientation, unit: 'pt', format: [page.width, page.height] });
  pdf.addImage(page.imgDataUrl, 'JPEG', 0, 0, page.width, page.height);
  pdf.setTextColor(255, 255, 255);
  pdf.setFontSize(10);
  page.ocrWords.forEach(w => {
    if (!w.text || !w.text.trim()) return;
    const boxW = w.x1 - w.x0, boxH = w.y1 - w.y0;
    if (boxW <= 0 || boxH <= 0) return;
    try { pdf.text(w.text, w.x0, w.y1, { renderingMode: 'invisible', maxWidth: boxW }); } catch (e) {}
  });
  return pdf.output('blob');
}
document.getElementById('btnDeletePage').addEventListener('click', () => {
  if (previewIndex === null) return;
  state.pages.splice(previewIndex, 1);
  renderPagesStrip();
  closePagePreview();
});

// ---------- Nombre de archivo sugerido a partir del OCR de la primera página ----------
function suggestFilename(words, pageHeight) {
  if (!words || !words.length) return '';
  // agrupa palabras en líneas según su posición vertical (y0), con tolerancia a la altura del texto
  const sorted = [...words].sort((a, b) => a.y0 - b.y0);
  const lines = [];
  for (const w of sorted) {
    const h = Math.max(8, w.y1 - w.y0);
    let line = lines.find(l => Math.abs(l.y - w.y0) < h * 0.6);
    if (!line) { line = { y: w.y0, items: [] }; lines.push(line); }
    line.items.push(w);
  }
  lines.sort((a, b) => a.y - b.y);
  // el membrete (logo, dirección, teléfonos) suele ocupar el tramo superior de la hoja;
  // se ignora esa zona para que el nombre salga del título real del documento, no del membrete
  const headerLimit = pageHeight ? pageHeight * 0.18 : 0;
  const candidateLines = lines.filter(l => l.y >= headerLimit);
  const searchLines = candidateLines.length ? candidateLines : lines; // si todo cayó en el membrete, igual intenta

  const lineTexts = searchLines.map(line => ({
    y: line.y,
    text: line.items.sort((a, b) => a.x0 - b.x0).map(w => w.text).join(' ').trim(),
  })).filter(l => (l.text.match(/[A-Za-zÁÉÍÓÚÑáéíóúñ]/g) || []).length >= 3);
  if (!lineTexts.length) return '';

  // el título de un memorial/carta suele ir en mayúsculas, corto, y cerca del inicio del
  // cuerpo (no la primera línea del párrafo); se busca esa línea en vez de tomar la primera
  const titleZoneLimit = pageHeight ? pageHeight * 0.42 : Infinity;
  for (const l of lineTexts) {
    if (l.y > titleZoneLimit) break;
    const letters = l.text.match(/[A-Za-zÁÉÍÓÚÑáéíóúñ]/g) || [];
    const upper = l.text.match(/[A-ZÁÉÍÓÚÑ]/g) || [];
    const wordCount = l.text.split(/\s+/).length;
    const isMostlyCaps = letters.length >= 4 && upper.length / letters.length > 0.7;
    const isTitleShaped = isMostlyCaps && wordCount <= 10;
    if (isTitleShaped) return sanitizeFilename(l.text);
  }
  // si no hay una línea con forma de título, usa la primera línea con texto real como antes
  return sanitizeFilename(lineTexts[0].text);
}

function sanitizeFilename(text) {
  return text
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // quita tildes
    .replace(/[^A-Za-z0-9 _-]/g, '') // solo caracteres seguros para nombre de archivo
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60);
}

// ---------- Generar PDF con capa de texto invisible (buscable) ----------
let lastPdfBlob = null;
els.btnFinishPdf.addEventListener('click', async () => {
  const total = state.pages.length;
  let done = 0;
  setProgress(true, 'Procesando 0 de ' + total + ' página(s)...');
  await new Promise(r => setTimeout(r, 20)); // deja pintar el aviso antes de bloquear con el enderezado

  // enderezado + corrección de iluminación + OCR de cada página, recién ahora. El enderezado
  // de cada página es pesado y síncrono, así que se deja un respiro entre una y otra para que
  // el contador de abajo se vea avanzar (si no, el toque de "Generar PDF" parece no responder
  // hasta que termina TODO el trabajo); el OCR, en cambio, sigue yendo en paralelo con el pool
  const promises = [];
  for (const p of state.pages) {
    promises.push(ensureProcessed(p).then(r => {
      done++;
      setProgress(true, 'Procesando ' + done + ' de ' + total + ' página(s)...');
      return r;
    }));
    await new Promise(r => setTimeout(r, 0)); // deja pintar antes del enderezado de la siguiente página
  }
  await Promise.all(promises);

  setProgress(true, 'Generando PDF...');
  await new Promise(r => setTimeout(r, 30));
  const { jsPDF } = window.jspdf;
  const first = state.pages[0].processed;
  const orientation = first.width > first.height ? 'l' : 'p';
  const pdf = new jsPDF({ orientation, unit: 'pt', format: [first.width, first.height] });

  state.pages.forEach((page, idx) => {
    const result = page.processed;
    if (idx > 0) pdf.addPage([result.width, result.height], result.width > result.height ? 'l' : 'p');
    pdf.addImage(result.imgDataUrl, 'JPEG', 0, 0, result.width, result.height);
    // capa de texto invisible, palabra por palabra, en su posición real (hace el PDF buscable)
    pdf.setTextColor(255, 255, 255);
    pdf.setFontSize(10);
    result.ocrWords.forEach(w => {
      if (!w.text || !w.text.trim()) return;
      const boxW = w.x1 - w.x0, boxH = w.y1 - w.y0;
      if (boxW <= 0 || boxH <= 0) return;
      try {
        pdf.text(w.text, w.x0, w.y1, { renderingMode: 'invisible', maxWidth: boxW });
      } catch (e) { /* ignorar palabras problemáticas */ }
    });
  });

  lastPdfBlob = pdf.output('blob');
  const rc = document.getElementById('resultCanvas');
  rc.width = first.width; rc.height = first.height;
  const img = new Image();
  img.onload = () => rc.getContext('2d').drawImage(img, 0, 0, first.width, first.height);
  img.src = first.imgDataUrl;

  const dateStr = new Date().toISOString().slice(0, 10);
  const guessed = suggestFilename(first.ocrWords, first.height);
  document.getElementById('fileNameInput').value = (guessed || 'Expediente') + '-' + dateStr;
  document.getElementById('btnSharePdf').style.display = 'inline-block';

  setProgress(false);
  showView('resultView');
});

document.getElementById('btnSharePdf').addEventListener('click', () => {
  if (!lastPdfBlob) return;
  const raw = document.getElementById('fileNameInput').value.trim();
  const fname = (sanitizeFilename(raw) || 'Expediente') + '.pdf';
  trySharePdf(lastPdfBlob, fname);
});

els.btnDownload.addEventListener('click', () => {
  if (!lastPdfBlob) return;
  const raw = document.getElementById('fileNameInput').value.trim();
  const fname = (sanitizeFilename(raw) || 'Expediente') + '.pdf';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(lastPdfBlob);
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
});

els.btnNewScan.addEventListener('click', () => {
  state.pages = [];
  renderPagesStrip();
  showView('camView');
});

startCamera();

// el service worker es lo que hace que Android/Chrome instalen esto como una app de
// verdad (con su propio ícono) en vez de un simple acceso directo del navegador
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.error('Service worker falló', e));
}
