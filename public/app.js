// Soil heatmap client: receives GNSS fixes over SSE, bins antenna height into
// a grid in local metres, estimates unmeasured ground inside the predefined
// field boundary with IDW, and colours it in bands relative to a reference.

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const raster = document.createElement('canvas');
const rctx = raster.getContext('2d');

const EARTH_R = 6378137;
const GGA_QUALITY = {
  0: 'Invalid', 1: 'GPS', 2: 'DGPS', 3: 'PPS', 4: 'RTK fixed', 5: 'RTK float', 6: 'Estimated',
};
const GAP_SEC = 1.0;        // readings further apart than this count as a data gap
const NO_SIGNAL_MS = 2000;  // show "no signal" after this long without a reading
const IDW_NEIGHBOURS = 8;
const FADE_METRES = 4;      // estimated areas reach minimum opacity this far from a reading
const AUTO_FIELD_PAD = 1;   // margin around the data when no boundary file exists

// Ordered high → low; `test` gets deviation in cm, green half-width and outer limit.
const BANDS = [
  { name: 'Dark red', meaning: 'high', rgb: [178, 24, 43], test: (d, g, o) => d >= o },
  { name: 'Amber', meaning: 'slightly high', rgb: [244, 166, 42], test: (d, g) => d > g },
  { name: 'Green', meaning: 'level', rgb: [44, 162, 95], test: (d, g) => d >= -g },
  { name: 'Light blue', meaning: 'slightly low', rgb: [107, 174, 214], test: (d, g, o) => d > -o },
  { name: 'Dark blue', meaning: 'low', rgb: [8, 81, 156], test: () => true },
];

let source = null;
let fieldDef = null; // boundary loaded from the server, in lat/lon
let state;

function reset() {
  state = {
    all: [],          // every fix received
    fixes: [],        // fixes that pass the quality filter, with local x/y
    rejected: 0,
    gaps: 0,
    dist: 0,
    origin: null,
    bins: new Map(),  // "i,j" -> {i, j, sum, n}
    cell: Number($('cell').value) || 0.5,
    field: null,      // {name, poly: [{x, y}], auto}
    dataBounds: null,
    lastWall: 0,
    stats: null,
    dirty: true,
  };
  $('empty').hidden = false;
  $('signal').hidden = true;
}

// --- Geometry -------------------------------------------------------------

function setOrigin(lat, lon) {
  state.origin = { lat, lon, cosLat: Math.cos((lat * Math.PI) / 180) };
}

function toLocal(lat, lon) {
  const o = state.origin;
  return {
    x: ((lon - o.lon) * Math.PI / 180) * EARTH_R * o.cosLat,
    y: ((lat - o.lat) * Math.PI / 180) * EARTH_R,
  };
}

function polygonArea(poly) {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += (poly[j].x + poly[i].x) * (poly[j].y - poly[i].y);
  }
  return Math.abs(a / 2);
}

function insidePolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function polyBounds(poly) {
  const xs = poly.map((p) => p.x), ys = poly.map((p) => p.y);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

// Predefined boundary if one was loaded, otherwise a rectangle around the data.
function updateField() {
  if (fieldDef) {
    if (!state.field) {
      state.field = { name: fieldDef.name || 'Field file', poly: fieldDef.boundary.map(([lat, lon]) => toLocal(lat, lon)), auto: false };
    }
    return;
  }
  const b = state.dataBounds;
  if (!b) return;
  const p = AUTO_FIELD_PAD;
  state.field = {
    name: 'Auto (around data)',
    auto: true,
    poly: [
      { x: b.minX - p, y: b.minY - p }, { x: b.minX - p, y: b.maxY + p },
      { x: b.maxX + p, y: b.maxY + p }, { x: b.maxX + p, y: b.minY - p },
    ],
  };
}

// --- Binning & interpolation ---------------------------------------------

function accepts(fix) {
  return $('rtk-only').checked ? fix.q === 4 : fix.q > 0 && fix.q !== 6;
}

function ingest(fix) {
  const p = { ...fix, ...toLocal(fix.lat, fix.lon) };
  const prev = state.fixes[state.fixes.length - 1];
  if (prev) {
    p.gapBefore = !(p.t - prev.t <= GAP_SEC); // also true on NaN / clock rollover
    if (p.gapBefore) state.gaps++;
    else state.dist += Math.hypot(p.x - prev.x, p.y - prev.y);
  }
  state.fixes.push(p);

  const i = Math.floor(p.x / state.cell);
  const j = Math.floor(p.y / state.cell);
  const key = `${i},${j}`;
  let bin = state.bins.get(key);
  if (!bin) state.bins.set(key, (bin = { i, j, sum: 0, n: 0 }));
  bin.sum += p.h;
  bin.n += 1;

  const b = state.dataBounds;
  state.dataBounds = b
    ? { minX: Math.min(b.minX, p.x), maxX: Math.max(b.maxX, p.x), minY: Math.min(b.minY, p.y), maxY: Math.max(b.maxY, p.y) }
    : { minX: p.x, maxX: p.x, minY: p.y, maxY: p.y };
  updateField();
  state.dirty = true;
}

// Recomputes everything derived from the raw fixes (after a settings change).
function rebuild() {
  const { all, lastWall, origin } = state;
  const field = state.field && !state.field.auto ? state.field : null;
  reset();
  Object.assign(state, { all, lastWall, origin, field });
  for (const fix of all) {
    if (accepts(fix)) ingest(fix);
    else state.rejected++;
  }
  $('empty').hidden = state.fixes.length > 0;
  updateStreamStats();
}

// Height at (x, y): the cell's own average when it was driven over (measured),
// otherwise inverse-distance-weighted from the nearest bins (estimated). The
// search goes outward ring by ring over the bin grid, so cost stays local even
// when the field is large. Returns {h, measured, nearest} or null.
function estimate(x, y) {
  if (!state.bins.size) return null;
  const c = state.cell;
  const own = state.bins.get(`${Math.floor(x / c)},${Math.floor(y / c)}`);
  if (own) return { h: own.sum / own.n, measured: true, nearest: 0 };
  let found = [];
  const add = (b) => {
    if (b) found.push({ d2: ((b.i + 0.5) * c - x) ** 2 + ((b.j + 0.5) * c - y) ** 2, v: b.sum / b.n });
  };

  if (state.bins.size <= IDW_NEIGHBOURS * 8) {
    state.bins.forEach(add); // few bins: checking them all is cheapest
  } else {
    const ci = Math.floor(x / c), cj = Math.floor(y / c);
    const at = (di, dj) => state.bins.get(`${ci + di},${cj + dj}`);
    for (let r = 0; ; r++) {
      if (r === 0) add(at(0, 0));
      for (let d = -r; d <= r && r > 0; d++) {
        add(at(d, -r));
        add(at(d, r));
        if (d > -r && d < r) {
          add(at(-r, d));
          add(at(r, d));
        }
      }
      if (found.length >= IDW_NEIGHBOURS) {
        found.sort((a, b) => a.d2 - b.d2);
        found = found.slice(0, IDW_NEIGHBOURS);
        // Bins in later rings are at least r * c away; stop once none can be closer.
        if ((r * c) ** 2 >= found[found.length - 1].d2) break;
      }
    }
  }
  found.sort((a, b) => a.d2 - b.d2);
  found = found.slice(0, IDW_NEIGHBOURS);
  let wsum = 0, vsum = 0;
  for (const f of found) {
    wsum += 1 / f.d2;
    vsum += f.v / f.d2;
  }
  return { h: vsum / wsum, measured: false, nearest: Math.sqrt(found[0].d2) };
}

// --- Reference & bands ----------------------------------------------------

function computeStats() {
  const vals = [];
  let high = null, deep = null;
  for (const b of state.bins.values()) {
    const v = b.sum / b.n;
    vals.push(v);
    if (!high || v > high.v) high = { v, b };
    if (!deep || v < deep.v) deep = { v, b };
  }
  const mean = vals.reduce((a, v) => a + v, 0) / vals.length;
  vals.sort((a, b) => a - b);
  const mid = vals.length >> 1;
  const median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;

  const mode = $('ref-mode').value;
  const manual = parseFloat($('ref').value);
  const ref = mode === 'median' ? median : mode === 'manual' && Number.isFinite(manual) ? manual : mean;
  const outer = Math.max(2, Number($('band-outer').value) || 12);
  const green = Math.min(outer - 1, Math.max(0.5, Number($('band-green').value) || 5));
  return { mean, median, ref, green, outer, high, deep };
}

function bandIndex(h, s) {
  const d = (h - s.ref) * 100;
  return BANDS.findIndex((band) => band.test(d, s.green, s.outer));
}

function bandRange(i, s) {
  const g = s.green, o = s.outer;
  return [`+${o} cm and above`, `+${g} to +${o} cm`, `−${g} to +${g} cm`, `−${o} to −${g} cm`, `−${o} cm and below`][i];
}

const cm = (m) => `${m >= 0 ? '+' : '−'}${Math.abs(m * 100).toFixed(1)} cm`;

// --- Rendering ------------------------------------------------------------

function view() {
  const fb = polyBounds(state.field.poly);
  const b = state.dataBounds;
  const minX = Math.min(fb.minX, b.minX), maxX = Math.max(fb.maxX, b.maxX);
  const minY = Math.min(fb.minY, b.minY), maxY = Math.max(fb.maxY, b.maxY);
  const pad = 1;
  const w = canvas.width, h = canvas.height;
  const wx = maxX - minX + pad * 2;
  const wy = maxY - minY + pad * 2;
  const scale = Math.min(w / wx, h / wy);
  const ox = (w - wx * scale) / 2 - (minX - pad) * scale;
  const oy = (h - wy * scale) / 2 + (maxY + pad) * scale;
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
  render(); // resizing clears the canvas, so redraw right away
}

function render() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!state.fixes.length || !state.field) return;

  const s = computeStats();
  state.stats = s;
  const v = view();
  const poly = state.field.poly;
  const fb = polyBounds(poly);
  const res = state.cell / 2;
  // Snap the raster to the bin grid so each raster pixel sits in exactly one bin.
  const x0 = Math.floor(fb.minX / state.cell) * state.cell;
  const y1 = Math.ceil(fb.maxY / state.cell) * state.cell;
  const nx = Math.ceil((fb.maxX - x0) / res);
  const ny = Math.ceil((y1 - fb.minY) / res);
  const fade = $('fade').checked;
  const counts = BANDS.map(() => 0);
  let inside = 0, measured = 0;

  raster.width = nx;
  raster.height = ny;
  const img = rctx.createImageData(nx, ny);
  for (let gy = 0; gy < ny; gy++) {
    const wy = y1 - (gy + 0.5) * res; // raster row 0 is the north edge
    for (let gx = 0; gx < nx; gx++) {
      const wx = x0 + (gx + 0.5) * res;
      if (!insidePolygon(wx, wy, poly)) continue;
      const e = estimate(wx, wy);
      if (!e) continue;
      inside++;
      if (e.measured) measured++;
      const bi = bandIndex(e.h, s);
      counts[bi]++;
      const alpha = e.measured || !fade ? 1 : Math.max(0.3, 1 - (e.nearest / FADE_METRES) * 0.7);
      const o = (gy * nx + gx) * 4;
      const [r, g, b] = BANDS[bi].rgb;
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = Math.round(alpha * 255);
    }
  }
  rctx.putImageData(img, 0, 0);

  const [sx, sy] = v.toScreen(x0, y1);
  ctx.save();
  tracePolygon(v, poly);
  ctx.clip();
  ctx.imageSmoothingEnabled = false; // keep band edges crisp
  ctx.drawImage(raster, sx, sy, nx * res * v.scale, ny * res * v.scale);
  ctx.restore();

  drawGrid(v);
  drawBoundary(v);
  drawTrack(v);
  drawExtreme(v, s.high, s, '▲', '#ff8a80');
  drawExtreme(v, s.deep, s, '▼', '#82b1ff');

  updateLegend(s, counts, inside);
  updateFieldStats(s, inside, measured);
}

function tracePolygon(v, poly) {
  ctx.beginPath();
  poly.forEach((p, i) => {
    const [px, py] = v.toScreen(p.x, p.y);
    i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
  });
  ctx.closePath();
}

function drawBoundary(v) {
  const dpr = window.devicePixelRatio || 1;
  ctx.strokeStyle = 'rgba(255,255,255,.8)';
  ctx.lineWidth = 1.5 * dpr;
  ctx.setLineDash(state.field.auto ? [6 * dpr, 4 * dpr] : []);
  tracePolygon(v, state.field.poly);
  ctx.stroke();
  ctx.setLineDash([]);
}

// Vehicle track (broken at data gaps) and current position.
function drawTrack(v) {
  const dpr = window.devicePixelRatio || 1;
  ctx.strokeStyle = 'rgba(0,0,0,.45)';
  ctx.lineWidth = dpr;
  ctx.beginPath();
  state.fixes.forEach((p, i) => {
    const [px, py] = v.toScreen(p.x, p.y);
    i && !p.gapBefore ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
  });
  ctx.stroke();

  const last = state.fixes[state.fixes.length - 1];
  const [lx, ly] = v.toScreen(last.x, last.y);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(lx, ly, 6 * dpr, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

function drawExtreme(v, ext, s, glyph, color) {
  if (!ext) return;
  const dpr = window.devicePixelRatio || 1;
  const [px, py] = v.toScreen((ext.b.i + 0.5) * state.cell, (ext.b.j + 0.5) * state.cell);
  ctx.font = `bold ${14 * dpr}px system-ui`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 3 * dpr;
  ctx.strokeStyle = 'rgba(0,0,0,.8)';
  ctx.strokeText(glyph, px, py);
  ctx.fillStyle = color;
  ctx.fillText(glyph, px, py);
  ctx.font = `${11 * dpr}px system-ui`;
  ctx.textAlign = 'left';
  const label = cm(ext.v - s.ref);
  ctx.strokeText(label, px + 10 * dpr, py);
  ctx.fillStyle = '#fff';
  ctx.fillText(label, px + 10 * dpr, py);
  ctx.textBaseline = 'alphabetic';
}

// Reference grid with a scale label.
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
  ctx.textAlign = 'left';
  ctx.fillText(`grid ${step} m · N ↑`, 10 * dpr, canvas.height - 10 * dpr);
}

function updateLegend(s, counts, inside) {
  const share = (n) => {
    if (!counts || !inside) return '–';
    const pct = (n / inside) * 100;
    return n && pct < 1 ? '<1%' : `${pct.toFixed(0)}%`;
  };
  $('legend').innerHTML = BANDS.map((b, i) => `
    <li>
      <span class="swatch" style="background:rgb(${b.rgb})"></span>
      <span>${b.name} · ${b.meaning}<br /><span class="range">${bandRange(i, s)}</span></span>
      <span class="pct">${share(counts && counts[i])}</span>
    </li>`).join('');
}

function updateFieldStats(s, inside, measured) {
  const res = state.cell / 2;
  $('f-name').textContent = state.field.name;
  $('f-area').textContent = `${polygonArea(state.field.poly).toFixed(0)} m²`;
  $('f-measured').textContent = inside ? `${((measured / inside) * 100).toFixed(0)}% (${(measured * res * res).toFixed(0)} m²)` : '–';
  $('f-ref').textContent = `${s.ref.toFixed(3)} m · ${$('ref-mode').value}`;
  $('f-high').textContent = cm(s.high.v - s.ref);
  $('f-deep').textContent = cm(s.deep.v - s.ref);
  $('f-dist').textContent = `${state.dist.toFixed(1)} m`;
}

function updateStreamStats() {
  $('s-count').textContent = state.fixes.length;
  $('s-rejected').textContent = state.rejected;
  $('s-gaps').textContent = state.gaps;
}

let lastRender = 0;
function loop(now) {
  if (state.dirty && now - lastRender > 150) {
    state.dirty = false;
    lastRender = now;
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
  state.lastWall = performance.now();
  $('signal').hidden = true;
  if (!state.origin) setOrigin(fix.lat, fix.lon);
  state.all.push(fix);
  if (accepts(fix)) {
    ingest(fix);
    $('empty').hidden = true;
  } else {
    state.rejected++;
  }
  updateStreamStats();
  $('s-time').textContent = fmtTime(fix.t);
  $('s-quality').textContent = `${GGA_QUALITY[fix.q] || '?'} (${fix.q})`;
  $('s-sats').textContent = `${fix.sats} / ${fix.hdop}`;
  $('s-height').textContent = `${fix.h.toFixed(3)} m`;
}

function setRunning(running, status) {
  $('start').disabled = running;
  $('stop').disabled = !running;
  $('s-status').textContent = status;
}

async function start() {
  stop();
  reset();
  const file = $('file').value;
  fieldDef = await fetch(`/field?file=${encodeURIComponent(file)}`).then((r) => r.json()).catch(() => null);
  if (fieldDef) {
    const [lat, lon] = fieldDef.boundary[0];
    setOrigin(lat, lon);
    updateField();
  }

  const params = new URLSearchParams({ file, mode: $('mode').value, speed: $('speed').value });
  source = new EventSource(`/stream?${params}`);
  state.lastWall = performance.now();
  source.addEventListener('fix', (e) => onFix(JSON.parse(e.data)));
  source.addEventListener('end', () => {
    source.close();
    source = null;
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
  $('signal').hidden = true;
  setRunning(false, state && state.fixes.length ? 'Stopped' : 'Idle');
}

// Data may not arrive continuously: flag when the stream goes quiet.
setInterval(() => {
  if (!source) return;
  const quiet = performance.now() - state.lastWall;
  if (quiet > NO_SIGNAL_MS) {
    $('signal').textContent = `No data for ${(quiet / 1000).toFixed(0)} s, map shows last known state`;
    $('signal').hidden = false;
  }
}, 500);

// --- UI wiring ------------------------------------------------------------

canvas.addEventListener('mousemove', (e) => {
  const tip = $('tooltip');
  if (!state.fixes.length || !state.stats) return (tip.hidden = true);
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  const [x, y] = view().toWorld((e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr);
  if (!insidePolygon(x, y, state.field.poly)) return (tip.hidden = true);
  const est = estimate(x, y);
  if (!est) return (tip.hidden = true);
  const s = state.stats;
  const how = est.measured ? 'measured' : `estimated, nearest reading ${est.nearest.toFixed(1)} m away`;
  tip.textContent = `${est.h.toFixed(3)} m · ${cm(est.h - s.ref)} · ${BANDS[bandIndex(est.h, s)].name} (${how})`;
  tip.style.left = `${e.clientX - r.left + 12}px`;
  tip.style.top = `${e.clientY - r.top + 12}px`;
  tip.hidden = false;
});
canvas.addEventListener('mouseleave', () => ($('tooltip').hidden = true));

$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
$('cell').addEventListener('change', () => {
  $('cell').value = Math.max(0.1, Number($('cell').value) || 0.5);
  rebuild();
});
$('rtk-only').addEventListener('change', rebuild);
$('ref-mode').addEventListener('change', () => {
  $('ref-manual-wrap').hidden = $('ref-mode').value !== 'manual';
  if ($('ref-mode').value === 'manual' && !$('ref').value && state.stats) $('ref').value = state.stats.mean.toFixed(3);
  state.dirty = true;
});
for (const id of ['ref', 'band-green', 'band-outer', 'fade']) {
  $(id).addEventListener('input', () => (state.dirty = true));
}
window.addEventListener('resize', resizeCanvas);

fetch('/files')
  .then((r) => r.json())
  .then((files) => {
    $('file').innerHTML = files.map((f) => `<option>${f}</option>`).join('');
    if (!files.length) return ($('empty').textContent = 'No files in data/. Add a sensor log and reload.');

    // Shareable links: ?file=8.csv&speed=5&autostart
    const q = new URLSearchParams(location.search);
    if (files.includes(q.get('file'))) $('file').value = q.get('file');
    if (q.has('speed')) $('speed').value = q.get('speed');
    if (q.has('autostart')) start();
  });

reset();
updateLegend({ green: 5, outer: 12 });
resizeCanvas();
requestAnimationFrame(loop);
