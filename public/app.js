// Soil heatmap client: receives GNSS fixes over SSE, bins antenna height into
// a grid in local metres and renders an interpolated (IDW) heatmap.

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const raster = document.createElement('canvas');
const rctx = raster.getContext('2d');

const EARTH_R = 6378137;
const GGA_QUALITY = {
  0: 'Invalid', 1: 'GPS', 2: 'DGPS', 3: 'PPS', 4: 'RTK fixed', 5: 'RTK float', 6: 'Estimated',
};
// Same stops as .legend-bar in style.css (low → high).
const RAMP = [
  [26, 152, 80], [166, 217, 106], [255, 255, 191], [253, 174, 97], [215, 48, 39],
];

let source = null;
let state;

function reset() {
  state = {
    fixes: [],      // {x, y, h, ...raw}
    origin: null,   // {lat, lon, cosLat}
    bins: new Map(), // "i,j" -> {i, j, sum, n}
    cell: Number($('cell').value) || 0.5,
    bounds: null,
    dist: 0,
    dirty: true,
  };
  $('empty').hidden = false;
}

// --- Geometry -------------------------------------------------------------

function toLocal(fix) {
  if (!state.origin) {
    state.origin = { lat: fix.lat, lon: fix.lon, cosLat: Math.cos((fix.lat * Math.PI) / 180) };
  }
  const o = state.origin;
  return {
    x: ((fix.lon - o.lon) * Math.PI / 180) * EARTH_R * o.cosLat,
    y: ((fix.lat - o.lat) * Math.PI / 180) * EARTH_R,
  };
}

function addToBin(p) {
  const i = Math.floor(p.x / state.cell);
  const j = Math.floor(p.y / state.cell);
  const key = `${i},${j}`;
  let b = state.bins.get(key);
  if (!b) state.bins.set(key, (b = { i, j, sum: 0, n: 0 }));
  b.sum += p.h;
  b.n += 1;
}

function rebin() {
  state.bins.clear();
  state.fixes.forEach(addToBin);
  state.dirty = true;
}

// Inverse-distance-weighted height at (x, y) from nearby bins, or null when
// no measurement is within `radius` metres (unsurveyed ground stays blank).
function interpolate(x, y) {
  const c = state.cell;
  const radius = c * 2.5;
  const k = Math.ceil(radius / c);
  const ci = Math.floor(x / c);
  const cj = Math.floor(y / c);
  let wsum = 0;
  let vsum = 0;
  for (let di = -k; di <= k; di++) {
    for (let dj = -k; dj <= k; dj++) {
      const b = state.bins.get(`${ci + di},${cj + dj}`);
      if (!b) continue;
      const bx = (b.i + 0.5) * c;
      const by = (b.j + 0.5) * c;
      const d2 = (bx - x) ** 2 + (by - y) ** 2;
      if (d2 > radius * radius) continue;
      if (d2 < 1e-6) return b.sum / b.n;
      const w = 1 / d2;
      wsum += w;
      vsum += w * (b.sum / b.n);
    }
  }
  return wsum ? vsum / wsum : null;
}

// --- Statistics & colour --------------------------------------------------

function fieldStats() {
  let min = Infinity, max = -Infinity, sum = 0;
  for (const b of state.bins.values()) {
    const v = b.sum / b.n;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  const mean = sum / state.bins.size;
  const manual = parseFloat($('ref').value);
  const ref = Number.isFinite(manual) ? manual : mean;
  const span = Math.max(Math.abs(max - ref), Math.abs(min - ref), 0.01);
  return { min, max, mean, ref, span };
}

function colorFor(h, s) {
  const t = Math.min(1, Math.max(0, ((h - s.ref) / s.span + 1) / 2));
  const pos = t * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(pos));
  const f = pos - i;
  const a = RAMP[i], b = RAMP[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

// --- Rendering ------------------------------------------------------------

function view() {
  const b = state.bounds;
  const pad = 1.5;
  const w = canvas.width, h = canvas.height;
  const wx = b.maxX - b.minX + pad * 2;
  const wy = b.maxY - b.minY + pad * 2;
  const scale = Math.min(w / wx, h / wy);
  const ox = (w - wx * scale) / 2 - (b.minX - pad) * scale;
  const oy = (h - wy * scale) / 2 + (b.maxY + pad) * scale;
  return {
    scale,
    toScreen: (x, y) => [ox + x * scale, oy - y * scale],
    toWorld: (sx, sy) => [(sx - ox) / scale, (oy - sy) / scale],
  };
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
  state.dirty = true;
}

function render() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!state.fixes.length) return;

  const s = fieldStats();
  const v = view();
  const b = state.bounds;
  const res = state.cell / 2;
  const x0 = b.minX - state.cell * 2, y0 = b.minY - state.cell * 2;
  const nx = Math.ceil((b.maxX - x0 + state.cell * 2) / res);
  const ny = Math.ceil((b.maxY - y0 + state.cell * 2) / res);

  raster.width = nx;
  raster.height = ny;
  const img = rctx.createImageData(nx, ny);
  for (let gy = 0; gy < ny; gy++) {
    const wy = y0 + (ny - gy - 0.5) * res; // raster row 0 is the north edge
    for (let gx = 0; gx < nx; gx++) {
      const h = interpolate(x0 + (gx + 0.5) * res, wy);
      if (h === null) continue;
      const [r, g, bl] = colorFor(h, s);
      const o = (gy * nx + gx) * 4;
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = bl; img.data[o + 3] = 235;
    }
  }
  rctx.putImageData(img, 0, 0);

  const [sx, sy] = v.toScreen(x0, y0 + ny * res);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(raster, sx, sy, nx * res * v.scale, ny * res * v.scale);

  drawGrid(v);

  // Vehicle track and current position.
  ctx.strokeStyle = 'rgba(0,0,0,.45)';
  ctx.lineWidth = 1 * (window.devicePixelRatio || 1);
  ctx.beginPath();
  state.fixes.forEach((p, i) => {
    const [px, py] = v.toScreen(p.x, p.y);
    i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
  });
  ctx.stroke();

  const last = state.fixes[state.fixes.length - 1];
  const [lx, ly] = v.toScreen(last.x, last.y);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(lx, ly, 6 * (window.devicePixelRatio || 1), 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  updateLegend(s);
}

// 1 m reference grid with a scale label.
function drawGrid(v) {
  const dpr = window.devicePixelRatio || 1;
  const step = v.scale > 40 * dpr ? 1 : v.scale > 8 * dpr ? 5 : 10;
  const [wx0, wy1] = v.toWorld(0, 0);
  const [wx1, wy0] = v.toWorld(canvas.width, canvas.height);
  ctx.strokeStyle = 'rgba(255,255,255,.07)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = Math.ceil(wx0 / step) * step; x <= wx1; x += step) {
    const [sx] = v.toScreen(x, 0);
    ctx.moveTo(sx, 0); ctx.lineTo(sx, canvas.height);
  }
  for (let y = Math.ceil(wy0 / step) * step; y <= wy1; y += step) {
    const [, sy] = v.toScreen(0, y);
    ctx.moveTo(0, sy); ctx.lineTo(canvas.width, sy);
  }
  ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,.5)';
  ctx.font = `${11 * dpr}px system-ui`;
  ctx.fillText(`grid ${step} m · N ↑`, 10 * dpr, canvas.height - 10 * dpr);
}

function updateLegend(s) {
  $('legend-min').textContent = `${(s.ref - s.span).toFixed(3)} m`;
  $('legend-ref').textContent = `${s.ref.toFixed(3)} m`;
  $('legend-max').textContent = `${(s.ref + s.span).toFixed(3)} m`;
  $('s-range').textContent = `${s.min.toFixed(3)} / ${s.max.toFixed(3)} m`;
  $('s-mean').textContent = `${s.mean.toFixed(3)} m`;
  $('s-area').textContent = `${(state.bins.size * state.cell ** 2).toFixed(1)} m²`;
}

function loop() {
  if (state.dirty) {
    state.dirty = false;
    render();
  }
  requestAnimationFrame(loop);
}

// --- Stream handling ------------------------------------------------------

function fmtTime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')} UTC`;
}

function onFix(fix) {
  const p = { ...fix, ...toLocal(fix) };
  const prev = state.fixes[state.fixes.length - 1];
  if (prev) state.dist += Math.hypot(p.x - prev.x, p.y - prev.y);
  state.fixes.push(p);
  addToBin(p);

  const b = state.bounds;
  state.bounds = b
    ? { minX: Math.min(b.minX, p.x), maxX: Math.max(b.maxX, p.x), minY: Math.min(b.minY, p.y), maxY: Math.max(b.maxY, p.y) }
    : { minX: p.x, maxX: p.x, minY: p.y, maxY: p.y };
  state.dirty = true;

  $('empty').hidden = true;
  $('s-count').textContent = state.fixes.length;
  $('s-time').textContent = fmtTime(fix.t);
  $('s-quality').textContent = `${GGA_QUALITY[fix.q] || '?'} (${fix.q})`;
  $('s-sats').textContent = fix.sats;
  $('s-hdop').textContent = fix.hdop;
  $('s-height').textContent = `${fix.h.toFixed(3)} m`;
  $('s-dist').textContent = `${state.dist.toFixed(1)} m`;
}

function setRunning(running, status) {
  $('start').disabled = running;
  $('stop').disabled = !running;
  $('s-status').textContent = status;
}

function start() {
  stop();
  reset();
  const params = new URLSearchParams({
    file: $('file').value,
    mode: $('mode').value,
    speed: $('speed').value,
  });
  source = new EventSource(`/stream?${params}`);
  source.addEventListener('fix', (e) => onFix(JSON.parse(e.data)));
  source.addEventListener('end', () => {
    source.close();
    setRunning(false, 'Finished');
  });
  source.onerror = () => {
    if (source && source.readyState === EventSource.CLOSED) setRunning(false, 'Disconnected');
  };
  setRunning(true, $('mode').value === 'tail' ? 'Live' : 'Replaying');
}

function stop() {
  if (source) source.close();
  source = null;
  setRunning(false, state && state.fixes.length ? 'Stopped' : 'Idle');
}

// --- UI wiring ------------------------------------------------------------

canvas.addEventListener('mousemove', (e) => {
  const tip = $('tooltip');
  if (!state.fixes.length) return (tip.hidden = true);
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  const [x, y] = view().toWorld((e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr);
  const h = interpolate(x, y);
  if (h === null) return (tip.hidden = true);
  const s = fieldStats();
  const d = h - s.ref;
  tip.textContent = `${h.toFixed(3)} m (${d >= 0 ? '+' : ''}${(d * 100).toFixed(1)} cm vs ref) · ${x.toFixed(1)}, ${y.toFixed(1)} m`;
  tip.style.left = `${e.clientX - r.left + 12}px`;
  tip.style.top = `${e.clientY - r.top + 12}px`;
  tip.hidden = false;
});
canvas.addEventListener('mouseleave', () => ($('tooltip').hidden = true));

$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
$('cell').addEventListener('change', () => {
  state.cell = Math.max(0.1, Number($('cell').value) || 0.5);
  rebin();
});
$('ref').addEventListener('input', () => (state.dirty = true));
window.addEventListener('resize', resizeCanvas);

fetch('/files')
  .then((r) => r.json())
  .then((files) => {
    $('file').innerHTML = files.map((f) => `<option>${f}</option>`).join('');
    if (!files.length) $('empty').textContent = 'No files in data/ — add a sensor log and reload.';
  });

reset();
resizeCanvas();
loop();
