// Soil level map client.
//
// Replay: loads a whole log (/fixes) and plays it back locally, so the run can
// be paused, scrubbed and rewound. Live: subscribes to the server stream
// (/stream?mode=live) and applies readings as they arrive.
//
// Readings are averaged into a grid over the predefined field, gaps are filled
// by push-pull interpolation, and the result is drawn as a heatmap overlay on a
// Leaflet base map. Only ground near the machine's path is shown (see
// revealDistance), so the map grows as the machine drives.

const $ = (id) => document.getElementById(id);

const EARTH_R = 6378137;
const GAP_SEC = 1.0;        // readings further apart than this count as a dropout
const NO_SIGNAL_MS = 2000;  // live: no reading for this long = no GPS signal
const REVEAL_M = 7;         // show estimated ground up to this far from a reading…
const REVEAL_FRAC = 0.1;    // …but at most 10% of the field's short side (small plots)
const AUTO_FIELD_PAD = 2;   // margin around the data when no boundary file exists
const SCALE_CM = 25;        // colour scale runs from -25 to +25 cm
const RENDER_MS = 250;
const SPEEDS = [1, 5, 20, 50];

const COL = { hi: '#C4262E', shi: '#F2A93C', lvl: '#48A95C', slo: '#4A95DC', lo: '#1F3F8F' };
const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];

// Ordered high → low; `test` gets deviation in cm, level band and outer limit.
const BANDS = [
  { label: 'High', color: COL.hi, range: (b, o) => `+${o} cm and above`, test: (d, b, o) => d > o },
  { label: 'Slightly high', color: COL.shi, range: (b, o) => `+${b} to +${o} cm`, test: (d, b) => d > b },
  { label: 'Level', color: COL.lvl, range: (b) => `−${b} to +${b} cm`, test: (d, b) => d >= -b },
  { label: 'Slightly low', color: COL.slo, range: (b, o) => `−${o} to −${b} cm`, test: (d, b, o) => d >= -o },
  { label: 'Low', color: COL.lo, range: (b, o) => `−${o} cm and below`, test: () => true },
];

const PATTERNS = {
  serpentine: { label: 'Lanes', name: 'Lanes with U-turns', d: 'M2 3H17a2.5 2.5 0 0 1 0 5H3a2.5 2.5 0 0 0 0 5H18' },
  zigzag: { label: 'Zigzag', name: 'Zigzag', d: 'M2 2L6 12L10 2L14 12L18 2' },
  'z-pattern': { label: 'Z passes', name: 'Z passes', d: 'M2 3H18L2 11H18' },
};

// Display settings, changed from the panel.
const ui = {
  mode: 'replay', speed: 20, base: 'sat', display: 'smooth', refMode: 'mean', manualOffCm: 0,
  band: 5, outer: 12, opacity: 88, fade: true, showPath: true, rtk: true,
};

// --- Map ------------------------------------------------------------------

const map = L.map('map', { preferCanvas: true, zoomControl: false, maxZoom: 23, zoomSnap: 0.25 }).setView([22.571, 72.882], 17);
L.control.scale({ position: 'bottomright', imperial: false, maxWidth: 120 }).addTo(map);
map.attributionControl.setPosition('bottomleft');

// Labels sit above the heatmap (overlay pane is 400) but below markers (600).
map.createPane('labels');
map.getPane('labels').style.zIndex = 450;
map.getPane('labels').style.pointerEvents = 'none';

const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
const BASEMAPS = {
  // Rural imagery often stops at z18 (z19 returns "Map data not yet available").
  sat: L.layerGroup([
    L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, { maxNativeZoom: 18, maxZoom: 23, attribution: 'Imagery © Esri' }),
    ...['World_Transportation', 'World_Boundaries_and_Places'].map((s) =>
      L.tileLayer(`${ESRI}/Reference/${s}/MapServer/tile/{z}/{y}/{x}`, { maxNativeZoom: 18, maxZoom: 23, pane: 'labels' })),
  ]),
  streets: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxNativeZoom: 19, maxZoom: 23, attribution: '© OpenStreetMap contributors',
  }),
  none: L.layerGroup(),
};

const layers = {
  heat: null,
  boundary: L.polygon([], { color: '#fff', weight: 2, fill: false, interactive: false }).addTo(map),
  track: L.polyline([], { color: '#0c1014', weight: 1, opacity: 0.55, interactive: false }).addTo(map),
  machine: L.marker([0, 0], { interactive: false, icon: L.divIcon({ className: 'machine', iconSize: [28, 28], html: machineSvg(false) }) }),
  high: L.marker([0, 0], { interactive: false }),
  low: L.marker([0, 0], { interactive: false }),
};

function machineSvg(lost) {
  return `<svg width="28" height="28" viewBox="0 0 28 28"><circle cx="14" cy="14" r="12" fill="rgba(255,255,255,.28)"/>
    <path d="M14 5 L20 21 L14 17 L8 21 Z" fill="${lost ? '#B8BEC6' : '#fff'}" stroke="#15191E" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
}

const raster = document.createElement('canvas');
const rctx = raster.getContext('2d');
let userMovedMap = false;
for (const ev of ['mousedown', 'wheel', 'touchstart']) {
  map.getContainer().addEventListener(ev, () => (userMovedMap = true), { passive: true });
}

// --- Run (what is loaded) and map state (what has been applied) -------------

let sources = [];
let run = null;   // {file, source, patternId, fieldDef, timeline, cursor, playT, playing, es, marks}
let state = null;

function newState() {
  state = {
    fixes: [],        // accepted readings with local x/y
    segments: [[]],   // track split at dropouts, as lat/lon
    rejected: 0,
    dist: 0,
    origin: null,
    bins: new Map(),  // "i,j" -> {i, j, sum, n}
    cell: 0.5,
    field: null,      // {poly: [{x, y}], auto}
    dataBounds: null,
    lastFix: null,    // latest reading of any quality
    grid: null,
    stats: null,
    dirty: true,
  };
  const def = run && run.fieldDef;
  if (def) {
    setOrigin(def.boundary[0][0], def.boundary[0][1]);
    state.field = { poly: def.boundary.map(([lat, lon]) => toLocal(lat, lon)), auto: false };
  }
  state.cell = chooseCell(state.field && state.field.poly);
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

function toLatLng(x, y) {
  const o = state.origin;
  return L.latLng(o.lat + (y / EARTH_R) * (180 / Math.PI), o.lon + (x / (EARTH_R * o.cosLat)) * (180 / Math.PI));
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

// Cell size that keeps the grid around 150k cells (0.25 m for small plots).
function chooseCell(poly) {
  const area = poly ? polygonArea(poly) : 100;
  return Math.max(0.25, Math.ceil(Math.sqrt(area / 150000) * 4) / 4);
}

// How far from a reading estimated ground is shown, in metres.
function revealDistance() {
  const fb = polyBounds(state.field.poly);
  return Math.max(1.5, Math.min(REVEAL_M, REVEAL_FRAC * Math.min(fb.maxX - fb.minX, fb.maxY - fb.minY)));
}

function updateAutoField() {
  if (state.field && !state.field.auto) return;
  const b = state.dataBounds, p = AUTO_FIELD_PAD;
  state.field = {
    auto: true,
    poly: [
      { x: b.minX - p, y: b.minY - p }, { x: b.minX - p, y: b.maxY + p },
      { x: b.maxX + p, y: b.maxY + p }, { x: b.maxX + p, y: b.minY - p },
    ],
  };
}

// --- Applying readings ----------------------------------------------------

const accepts = (fix) => (ui.rtk ? fix.q === 4 : fix.q > 0 && fix.q !== 6);

function ingest(fix) {
  if (!state.origin) setOrigin(fix.lat, fix.lon);
  const p = { ...fix, ...toLocal(fix.lat, fix.lon) };
  const prev = state.fixes[state.fixes.length - 1];
  if (prev) {
    p.gapBefore = !(p.t - prev.t <= GAP_SEC); // also true on NaN / clock rollover
    if (p.gapBefore) state.segments.push([]);
    else state.dist += Math.hypot(p.x - prev.x, p.y - prev.y);
  }
  state.fixes.push(p);
  state.segments[state.segments.length - 1].push([fix.lat, fix.lon]);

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
  updateAutoField();
}

// Applies timeline readings up to (not including) index n.
function applyUpTo(n) {
  for (; run.cursor < n; run.cursor++) {
    const fix = run.timeline[run.cursor];
    state.lastFix = fix;
    if (accepts(fix)) ingest(fix);
    else state.rejected++;
    state.dirty = true;
  }
}

function rebuildTo(n) {
  newState();
  run.cursor = 0;
  applyUpTo(n);
  state.dirty = true;
}

// Number of readings at or before playback time t (seconds from start).
function indexFor(t) {
  const tl = run.timeline, t0 = run.t0;
  let lo = 0, hi = tl.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tl[mid].t - t0 <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// --- Grid & gap filling ---------------------------------------------------

// Fills every cell of the grid. Measured cells keep their own average; empty
// cells get a smooth estimate by "push-pull": the grid is repeatedly halved
// (averaging what data there is), then expanded back, with each empty cell
// taking the bilinear value from the coarser level above it.
function fillGrid(val, wt, nx, ny) {
  const levels = [{ v: Float64Array.from(val, (x, k) => x * wt[k]), w: Float64Array.from(wt), nx, ny }];
  while (levels[levels.length - 1].nx > 1 || levels[levels.length - 1].ny > 1) {
    const f = levels[levels.length - 1];
    const cx = Math.ceil(f.nx / 2), cy = Math.ceil(f.ny / 2);
    const v = new Float64Array(cx * cy), w = new Float64Array(cx * cy);
    for (let y = 0; y < f.ny; y++) {
      for (let x = 0; x < f.nx; x++) {
        const c = (y >> 1) * cx + (x >> 1), k = y * f.nx + x;
        v[c] += f.v[k];
        w[c] += f.w[k];
      }
    }
    levels.push({ v, w, nx: cx, ny: cy });
  }

  const top = levels[levels.length - 1];
  let est = [top.w[0] ? top.v[0] / top.w[0] : 0];
  for (let l = levels.length - 2; l >= 0; l--) {
    const f = levels[l], c = levels[l + 1];
    const out = new Float64Array(f.nx * f.ny);
    for (let y = 0; y < f.ny; y++) {
      for (let x = 0; x < f.nx; x++) {
        const k = y * f.nx + x;
        const a = Math.min(1, f.w[k]);
        if (a >= 1) { out[k] = f.v[k] / f.w[k]; continue; }
        // bilinear sample of the coarser estimate
        const sx = Math.min(c.nx - 1, Math.max(0, (x + 0.5) / 2 - 0.5));
        const sy = Math.min(c.ny - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(c.nx - 1, x0 + 1), y1 = Math.min(c.ny - 1, y0 + 1);
        const fx = sx - x0, fy = sy - y0;
        const up = (est[y0 * c.nx + x0] * (1 - fx) + est[y0 * c.nx + x1] * fx) * (1 - fy)
          + (est[y1 * c.nx + x0] * (1 - fx) + est[y1 * c.nx + x1] * fx) * fy;
        out[k] = a > 0 ? a * (f.v[k] / f.w[k]) + (1 - a) * up : up;
      }
    }
    est = out;
  }
  return est;
}

// Distance (m) from each cell to the nearest measured cell (two-pass chamfer).
function distanceToData(wt, nx, ny, cell) {
  const d = new Float32Array(nx * ny);
  for (let k = 0; k < d.length; k++) d[k] = wt[k] ? 0 : 1e9;
  const D = cell, DD = cell * Math.SQRT2;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const k = y * nx + x;
      if (x > 0) d[k] = Math.min(d[k], d[k - 1] + D);
      if (y > 0) {
        d[k] = Math.min(d[k], d[k - nx] + D);
        if (x > 0) d[k] = Math.min(d[k], d[k - nx - 1] + DD);
        if (x < nx - 1) d[k] = Math.min(d[k], d[k - nx + 1] + DD);
      }
    }
  }
  for (let y = ny - 1; y >= 0; y--) {
    for (let x = nx - 1; x >= 0; x--) {
      const k = y * nx + x;
      if (x < nx - 1) d[k] = Math.min(d[k], d[k + 1] + D);
      if (y < ny - 1) {
        d[k] = Math.min(d[k], d[k + nx] + D);
        if (x < nx - 1) d[k] = Math.min(d[k], d[k + nx + 1] + DD);
        if (x > 0) d[k] = Math.min(d[k], d[k + nx - 1] + DD);
      }
    }
  }
  return d;
}

// Box blur (radius r) in both directions; applied twice it approximates a
// Gaussian and gives the weather-map look.
function blur(src, nx, ny, r) {
  const tmp = new Float64Array(src.length), out = new Float64Array(src.length);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      let s = 0, n = 0;
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < nx) { s += src[y * nx + xx]; n++; }
      }
      tmp[y * nx + x] = s / n;
    }
  }
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      let s = 0, n = 0;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < ny) { s += tmp[yy * nx + x]; n++; }
      }
      out[y * nx + x] = s / n;
    }
  }
  return out;
}

let maskCache = { key: '', mask: null };
function fieldMask(g) {
  const key = `${g.x0},${g.y0},${g.nx},${g.ny},${g.cell},${state.field.poly.map((p) => `${p.x},${p.y}`).join(';')}`;
  if (maskCache.key !== key) {
    const mask = new Uint8Array(g.nx * g.ny);
    for (let y = 0; y < g.ny; y++) {
      for (let x = 0; x < g.nx; x++) {
        mask[y * g.nx + x] = insidePolygon(g.x0 + (x + 0.5) * g.cell, g.y0 + (y + 0.5) * g.cell, state.field.poly) ? 1 : 0;
      }
    }
    maskCache = { key, mask };
  }
  return maskCache.mask;
}

function buildGrid() {
  const c = state.cell;
  const fb = polyBounds(state.field.poly);
  const i0 = Math.floor(fb.minX / c), j0 = Math.floor(fb.minY / c);
  const nx = Math.ceil(fb.maxX / c) - i0, ny = Math.ceil(fb.maxY / c) - j0;
  const val = new Float64Array(nx * ny), wt = new Float64Array(nx * ny);
  for (const b of state.bins.values()) {
    const x = b.i - i0, y = b.j - j0;
    if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
    val[y * nx + x] = b.sum / b.n;
    wt[y * nx + x] = 1;
  }
  const g = { cell: c, x0: i0 * c, y0: j0 * c, nx, ny, wt, fb };
  g.filled = fillGrid(val, wt, nx, ny);
  g.dist = distanceToData(wt, nx, ny, c);
  g.mask = fieldMask(g);
  return g;
}

// --- Reference & colour ---------------------------------------------------

function computeStats() {
  const vals = [];
  let high = null, low = null;
  for (const b of state.bins.values()) {
    const v = b.sum / b.n;
    vals.push(v);
    if (!high || v > high.v) high = { v, b };
    if (!low || v < low.v) low = { v, b };
  }
  const mean = vals.reduce((a, v) => a + v, 0) / vals.length;
  vals.sort((a, b) => a - b);
  const mid = vals.length >> 1;
  const median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  const ref = ui.refMode === 'median' ? median : ui.refMode === 'manual' ? mean + ui.manualOffCm / 100 : mean;
  return { mean, median, ref, high, low };
}

const bandIndex = (dcm) => BANDS.findIndex((band) => band.test(dcm, ui.band, ui.outer));

function scaleStops() {
  const b = ui.band, o = ui.outer;
  return [[-SCALE_CM, '#17357F'], [-o, '#3F8FD8'], [-b, '#5DB96A'], [0, '#45A65A'], [b, '#9CC54A'], [o, '#F0A23A'], [SCALE_CM, '#C0272D']];
}

// Colour lookup table in 0.1 cm steps from -40 to +40 cm.
let lutCache = { key: '', lut: null };
function lut() {
  const key = [ui.display, ui.band, ui.outer].join();
  if (lutCache.key === key) return lutCache.lut;
  const stops = scaleStops().map(([v, c]) => [v, hex(c)]);
  const table = new Uint8Array(801 * 3);
  for (let i = 0; i <= 800; i++) {
    const v = (i - 400) / 10;
    let c;
    if (ui.display === 'bands') {
      c = hex(BANDS[bandIndex(v)].color);
    } else {
      const vv = Math.max(-SCALE_CM, Math.min(SCALE_CM, v));
      let k = 0;
      while (k < stops.length - 2 && vv > stops[k + 1][0]) k++;
      const [a, ca] = stops[k], [b, cb] = stops[k + 1];
      const t = (vv - a) / (b - a || 1);
      c = ca.map((x, m) => x + (cb[m] - x) * t);
    }
    table.set(c, i * 3);
  }
  lutCache = { key, lut: table };
  return table;
}

const fmtCm = (cm) => `${cm >= 0 ? '+' : '−'}${Math.abs(cm).toFixed(1)} cm`;
const fmtArea = (m2) => (m2 >= 10000 ? `${(m2 / 10000).toFixed(2)} ha` : `${m2.toFixed(0)} m²`);

// --- Rendering ------------------------------------------------------------

function render() {
  if (!state.fixes.length || !state.field) {
    clearOverlay();
    updatePanel(null, null);
    return;
  }
  const s = computeStats();
  const g = buildGrid();
  state.stats = s;
  state.grid = g;

  const colors = lut();
  const shown = ui.display === 'smooth' ? blur(blur(g.filled, g.nx, g.ny, 1), g.nx, g.ny, 1) : g.filled;
  const counts = BANDS.map(() => 0);
  const reveal = revealDistance();
  let inside = 0, mapped = 0;

  raster.width = g.nx;
  raster.height = g.ny;
  const img = rctx.createImageData(g.nx, g.ny);
  const P = img.data;
  for (let y = 0; y < g.ny; y++) {
    for (let x = 0; x < g.nx; x++) {
      const k = y * g.nx + x;
      if (!g.mask[k]) continue;
      inside++;
      const d = g.dist[k];
      if (d > reveal) continue;
      mapped++;
      counts[bandIndex((g.filled[k] - s.ref) * 100)]++;
      let li = Math.round((shown[k] - s.ref) * 1000) + 400;
      li = li < 0 ? 0 : li > 800 ? 800 : li;
      const measured = g.wt[k] > 0;
      const a = !ui.fade ? 232 : measured ? 240 : Math.max(70, 215 - 130 * (d / reveal));
      const o = ((g.ny - 1 - y) * g.nx + x) * 4; // image row 0 is the north edge
      P[o] = colors[li * 3]; P[o + 1] = colors[li * 3 + 1]; P[o + 2] = colors[li * 3 + 2];
      P[o + 3] = Math.round(a * (ui.opacity / 100));
    }
  }
  rctx.putImageData(img, 0, 0);

  const bounds = L_bounds(g);
  const url = raster.toDataURL();
  if (!layers.heat) {
    layers.heat = L.imageOverlay(url, bounds, { interactive: false }).addTo(map);
    layers.heat.bringToBack();
  } else {
    layers.heat.setUrl(url);
    layers.heat.setBounds(bounds);
  }
  const el = layers.heat.getElement();
  if (el) el.style.imageRendering = ui.display === 'bands' ? 'pixelated' : 'auto';

  drawVectors(s);
  if (state.field.auto) updateHeader(); // size of an auto boundary changes as data arrives
  updatePanel(s, { counts, inside, mapped, cellArea: g.cell * g.cell });
}

const L_bounds = (g) => L.latLngBounds(toLatLng(g.x0, g.y0), toLatLng(g.x0 + g.nx * g.cell, g.y0 + g.ny * g.cell));

function clearOverlay() {
  if (layers.heat) { map.removeLayer(layers.heat); layers.heat = null; }
  layers.track.setLatLngs([]);
  layers.boundary.setLatLngs(state && state.field && state.origin ? state.field.poly.map((p) => toLatLng(p.x, p.y)) : []);
  for (const m of [layers.machine, layers.high, layers.low]) if (map.hasLayer(m)) map.removeLayer(m);
}

function drawVectors(s) {
  const poly = state.field.poly.map((p) => toLatLng(p.x, p.y));
  layers.boundary.setLatLngs(poly);
  layers.boundary.setStyle({ dashArray: state.field.auto ? '6 4' : null });

  layers.track.setLatLngs(ui.showPath ? state.segments : []);

  const last = state.fixes[state.fixes.length - 1];
  layers.machine.setLatLng([last.lat, last.lon]);
  if (!map.hasLayer(layers.machine)) layers.machine.addTo(map);
  const el = layers.machine.getElement();
  if (el) {
    const lost = signalState().kind === 'bad';
    if (el.dataset.lost !== String(lost)) { el.innerHTML = machineSvg(lost); el.dataset.lost = String(lost); }
    const heading = machineHeading();
    if (heading !== null) el.firstChild.style.transform = `rotate(${heading}deg)`;
  }

  placePin(layers.high, s.high, s, COL.hi, 'M5 0 10 9H0z');
  placePin(layers.low, s.low, s, COL.lo, 'M5 9 10 0H0z');

  if (!userMovedMap) fitField(false);
}

// Compass heading of the machine from its last ~1 m of travel.
function machineHeading() {
  const f = state.fixes;
  const last = f[f.length - 1];
  for (let i = f.length - 2; i >= 0 && i > f.length - 60; i--) {
    const dx = last.x - f[i].x, dy = last.y - f[i].y;
    if (Math.hypot(dx, dy) > 1) return (Math.atan2(dx, dy) * 180) / Math.PI;
  }
  return null;
}

function placePin(marker, ext, s, color, tri) {
  marker.setLatLng(toLatLng((ext.b.i + 0.5) * state.cell, (ext.b.j + 0.5) * state.cell));
  marker.setIcon(L.divIcon({
    className: '',
    iconSize: [0, 0],
    html: `<div class="pin"><div class="pin-label"><svg width="10" height="9" viewBox="0 0 10 9"><path d="${tri}" fill="${color}"/></svg>${fmtCm((ext.v - s.ref) * 100)}</div>
      <div class="pin-stem"></div><div class="pin-dot" style="background:${color}"></div></div>`,
  }));
  if (!map.hasLayer(marker)) marker.addTo(map);
}

function fitField(animate) {
  if (!state || !state.field || !state.origin) return;
  const poly = state.field.poly.map((p) => toLatLng(p.x, p.y));
  // keep the field clear of the legend card (left) and player (bottom)
  map.fitBounds(L.latLngBounds(poly), { paddingTopLeft: [340, 40], paddingBottomRight: [80, 110], animate });
}

// --- Panel & chrome -------------------------------------------------------

const fieldPos = (x, y) => {
  const fb = polyBounds(state.field.poly);
  return { x: x - fb.minX, y: y - fb.minY };
};

function updatePanel(s, r) {
  // legend
  const b = ui.band, o = ui.outer, pct = (v) => `${((v + SCALE_CM) / (2 * SCALE_CM)) * 100}%`;
  $('legend-gradient').style.background = ui.display === 'bands'
    ? `linear-gradient(90deg,${COL.lo} 0 ${pct(-o)},${COL.slo} ${pct(-o)} ${pct(-b)},${COL.lvl} ${pct(-b)} ${pct(b)},${COL.shi} ${pct(b)} ${pct(o)},${COL.hi} ${pct(o)} 100%)`
    : `linear-gradient(90deg,${scaleStops().map(([v, c]) => `${c} ${pct(v)}`).join(',')})`;
  $('legend-ticks').innerHTML = [-SCALE_CM, -o, -b, 0, b, o, SCALE_CM]
    .map((v) => `<span style="left:${pct(v)}">${v > 0 ? '+' + v : v < 0 ? '−' + Math.abs(v) : '0'}</span>`).join('');

  // distribution
  const total = r && r.mapped ? r.mapped : 0;
  const inM2 = r && total * r.cellArea < 1000; // small plots read better in m²
  const rows = BANDS.map((band, i) => {
    const n = r ? r.counts[i] : 0;
    const f = total ? n / total : 0;
    const m2 = n * (r ? r.cellArea : 0);
    return { ...band, pct: `${Math.round(f * 100)}%`, ha: inM2 ? `${Math.round(m2)} m²` : `${(m2 / 10000).toFixed(2)} ha`, f };
  });
  $('dist-bar').innerHTML = rows.map((row) => `<div style="background:${row.color};width:${row.f * 100}%"></div>`).join('');
  $('dist-rows').innerHTML = rows.map((row) => `
    <div class="dist-row"><span class="sw" style="background:${row.color}"></span>
      <div class="col"><b>${row.label}</b><span class="faint small">${row.range(b, o)}</span></div>
      <span class="pct">${row.pct}</span><span class="ha">${row.ha}</span></div>`).join('');

  // tiles, extremes
  $('t-mapped').textContent = r && r.inside ? `${Math.round((r.mapped / r.inside) * 100)}%` : '0%';
  const n = state ? state.fixes.length : 0;
  $('t-readings').textContent = n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  $('t-ref').textContent = { mean: 'Mean', median: 'Median', manual: 'Manual' }[ui.refMode];
  const ext = (e, id) => {
    if (!s || !e) {
      $(id).textContent = '—';
      $(`${id}-pos`).textContent = 'Not yet measured';
      return;
    }
    const p = fieldPos((e.b.i + 0.5) * state.cell, (e.b.j + 0.5) * state.cell);
    $(id).textContent = fmtCm((e.v - s.ref) * 100);
    $(`${id}-pos`).textContent = `x ${Math.round(p.x)} m · y ${Math.round(p.y)} m`;
  };
  ext(s && s.high, 'x-high');
  ext(s && s.low, 'x-low');

  // display section
  $('manual-label').textContent = s ? `${s.ref.toFixed(2)} m` : '–';
  $('band-label').textContent = `± ${b} cm`;
  $('outer-label').textContent = `± ${o} cm`;
  $('opacity-label').textContent = `${ui.opacity}%`;
  $('footnote').textContent = `Grid ${state ? state.cell : 0.5} m (auto). RTK height accuracy is about 3–5 cm, so the level band also absorbs measurement noise.`;
  const hint = $('rtk-hint');
  if (hint) hint.textContent = rtkHint();
}

const rtkHint = () => (ui.rtk ? `${(state ? state.rejected : 0).toLocaleString()} float readings excluded` : 'Using all valid readings');

function seg(containerId, items, current, onSelect) {
  const c = $(containerId);
  c.innerHTML = items.map(([id, label, icon]) => `<button data-id="${id}" class="${id === current ? 'on' : ''}">${
    icon ? `<svg width="20" height="14" viewBox="0 0 20 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${icon}"/></svg>` : ''}${label}</button>`).join('');
  c.onclick = (e) => {
    const btn = e.target.closest('button');
    if (btn) onSelect(btn.dataset.id);
  };
}

function renderControls() {
  const src = run && run.source;
  const multi = src && src.patterns.length > 1;
  $('pattern-wrap').classList.toggle('disabled', !multi);
  seg('patterns', Object.entries(PATTERNS).filter(([id]) => !src || !multi || src.patterns.some((p) => p.id === id))
    .map(([id, p]) => [id, p.label, p.d]), multi ? run.patternId : '', (id) => load(src, id));
  seg('modes', [['replay', 'Replay'], ['live', 'Live']], ui.mode, (id) => {
    if (id === ui.mode) return;
    ui.mode = id;
    load(run.source, run.patternId);
  });
  seg('speeds', SPEEDS.map((v) => [String(v), `${v}×`]), ui.mode === 'replay' ? String(ui.speed) : '', (id) => {
    ui.speed = Number(id);
    if (ui.mode !== 'replay') {
      ui.mode = 'replay';
      load(run.source, run.patternId);
    }
    renderControls();
  });
  seg('bases', [['sat', 'Satellite'], ['streets', 'Streets'], ['none', 'None']], ui.base, (id) => setBase(id));
  seg('displays', [['smooth', 'Smooth'], ['bands', 'Bands']], ui.display, (id) => change({ display: id }));
  seg('refs', [['mean', 'Mean'], ['median', 'Median'], ['manual', 'Manual']], ui.refMode, (id) => change({ refMode: id }));
  $('manual-row').hidden = ui.refMode !== 'manual';

  const toggles = [
    ['fade', 'Fade estimated areas', 'Faded = estimated from nearby readings'],
    ['showPath', 'Show machine path', 'Breaks where the signal dropped'],
    ['rtk', 'RTK fixed readings only', rtkHint()],
  ];
  $('toggles').innerHTML = toggles.map(([k, label, hint]) => `
    <button class="toggle ${ui[k] ? 'on' : ''}" data-k="${k}">
      <span class="col"><span>${label}</span><span class="faint xsmall" ${k === 'rtk' ? 'id="rtk-hint"' : ''}>${hint}</span></span><span class="switch"></span>
    </button>`).join('');
}

$('toggles').onclick = (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const k = btn.dataset.k;
  change({ [k]: !ui[k] });
  if (k === 'rtk' && run) {
    rebuildTo(run.cursor);
    updateMarks();
  }
};

function change(patch) {
  Object.assign(ui, patch);
  if (state) state.dirty = true;
  renderControls();
  if (!state || !state.fixes.length) updatePanel(null, null); // otherwise the next render updates it
}

function setBase(id) {
  Object.values(BASEMAPS).forEach((l) => map.removeLayer(l));
  BASEMAPS[id].addTo(map);
  $('map').className = `base-${id}`;
  ui.base = id;
  renderControls();
}

// GPS status at the current playback position.
function signalState() {
  if (!run || !run.timeline.length || !state.lastFix) return { kind: '', label: 'No data' };
  const f = state.lastFix;
  let lost;
  if (ui.mode === 'live') {
    lost = performance.now() - run.lastWall > NO_SIGNAL_MS;
  } else {
    const next = run.timeline[run.cursor];
    lost = !!next && next.t - f.t > GAP_SEC && run.playT > f.t - run.t0 + GAP_SEC;
  }
  if (lost) return { kind: 'bad', label: 'No GPS signal' };
  if (f.q === 4) return { kind: 'ok', label: `RTK fixed · ${f.sats} satellites` };
  if (f.q === 5) return { kind: 'warn', label: `RTK float · ${ui.rtk ? 'filtered' : 'used'}` };
  return { kind: 'warn', label: `Fix quality ${f.q}${ui.rtk ? ' · filtered' : ''}` };
}

const mmss = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};

// Player bar, GPS chip and status, refreshed every frame (cheap DOM writes).
function updateChrome() {
  if (!run) return;
  const live = ui.mode === 'live';
  const dur = run.timeline.length ? run.timeline[run.timeline.length - 1].t - run.t0 : 0;
  const t = live ? dur : run.playT;
  const done = !live && dur > 0 && run.playT >= dur;
  const sig = signalState();

  $('elapsed').textContent = mmss(t);
  $('total').textContent = live ? 'live' : mmss(dur);
  const pct = live ? 100 : dur ? (run.playT / dur) * 100 : 0;
  $('tl-progress').style.width = `${pct}%`;
  $('tl-knob').style.left = `${pct}%`;
  $('timeline').classList.toggle('live', live);
  $('back30').disabled = live;

  const patternName = run.patternId ? PATTERNS[run.patternId].name : 'Recorded run';
  $('status-label').textContent = sig.kind === 'bad' && run.playing ? 'Signal lost — path paused'
    : live ? 'Live stream' : `${patternName} · ${ui.speed}×`;
  $('play-icon').setAttribute('d', run.playing ? 'M4 2.5h3v11H4zM9 2.5h3v11H9z' : 'M4.5 2.2v11.6L13.5 8z');

  const chip = $('status-chip');
  const [label, cls] = done ? ['Run complete', 'ok'] : run.playing ? [live ? '● Live' : 'Replaying', 'info'] : [run.loading ? 'Loading' : 'Paused', ''];
  chip.textContent = label;
  chip.className = `chip small ${cls}`;

  $('gps').className = `chip ${sig.kind}`;
  $('gps-label').textContent = sig.label;
  const n = state.fixes.length;
  $('readings-label').textContent = `${n.toLocaleString()} readings${run.hz ? ` · ${run.hz} Hz` : ''}`;
}

// Dropout and low-quality markers on the timeline.
function updateMarks() {
  const tl = run.timeline;
  const drops = [], lowq = [];
  for (let i = 1; i < tl.length; i++) if (!(tl[i].t - tl[i - 1].t <= GAP_SEC)) drops.push(tl[i - 1].t);
  for (let i = 0; i < tl.length; i++) {
    if (tl[i].q === 4) continue;
    const a = tl[i].t;
    while (i + 1 < tl.length && tl[i + 1].q !== 4) i++;
    lowq.push([a, tl[i].t]);
  }
  const dur = tl.length ? tl[tl.length - 1].t - run.t0 : 0;
  const at = (t) => (dur ? ((t - run.t0) / dur) * 100 : 0);
  $('tl-marks').innerHTML = lowq.map(([a, b]) => `<div class="tl-lowq" style="left:${at(a)}%;width:${at(b) - at(a)}%"></div>`).join('')
    + drops.map((t) => `<div class="tl-drop" style="left:${at(t)}%"></div>`).join('');
  $('drop-count').textContent = drops.length;
  $('lowq-count').textContent = lowq.length;
  $('lowq-filtered').hidden = !ui.rtk;
}

function updateHeader() {
  const src = run.source, def = run.fieldDef;
  const name = (def && def.name) || src.name;
  $('crumb-field').textContent = def && def.place ? `${name}, ${def.place}` : name;
  const start = run.timeline.length ? run.timeline[0].t : null;
  const startLabel = start === null ? '' : ` · ${String(Math.floor(start / 3600) % 24).padStart(2, '0')}:${String(Math.floor(start / 60) % 60).padStart(2, '0')} UTC`;
  const patternName = run.patternId ? PATTERNS[run.patternId].name : 'Recorded run';
  $('crumb-run').textContent = `${patternName}${startLabel}`;
  $('p-title').textContent = name;
  if (state.field) {
    const fb = polyBounds(state.field.poly);
    $('p-sub').textContent = `${fmtArea(polygonArea(state.field.poly))} · ${Math.round(fb.maxX - fb.minX)} × ${Math.round(fb.maxY - fb.minY)} m · ${patternName}`;
  } else {
    $('p-sub').textContent = patternName;
  }
}

// --- Loading & playback ---------------------------------------------------

async function load(src, patternId, startAt = 0) {
  if (run && run.es) run.es.close();
  const pattern = src.patterns.find((p) => p.id === patternId) || src.patterns[0];
  run = {
    source: src, patternId: pattern.id || '', file: pattern.file, fieldDef: null,
    timeline: [], cursor: 0, playT: 0, t0: 0, playing: false, loading: true, lastWall: performance.now(), hz: 0,
  };
  const myRun = run;
  userMovedMap = false;
  $('hover').hidden = true;
  newState();
  clearOverlay();
  $('empty').textContent = 'Loading data…';
  $('empty').hidden = false;
  renderControls();
  updatePanel(null, null);

  const fieldDef = await fetch(`/field?file=${encodeURIComponent(pattern.file)}`).then((r) => r.json()).catch(() => null);
  if (run !== myRun) return;
  run.fieldDef = fieldDef;
  newState();
  fitField(false);

  if (ui.mode === 'live') {
    run.es = new EventSource(`/stream?${new URLSearchParams({ file: pattern.file, mode: 'live', speed: 1 })}`);
    run.es.addEventListener('fix', (e) => {
      const fix = JSON.parse(e.data);
      const first = !run.timeline.length;
      if (first) run.t0 = fix.t;
      run.timeline.push(fix);
      if (first) updateHeader();
      run.lastWall = performance.now();
      if (run.timeline.length === 30) estimateRate();
      if (run.playing) applyUpTo(run.timeline.length);
    });
    run.loading = false;
    run.playing = true;
    $('empty').textContent = 'Waiting for data…';
  } else {
    const rows = await fetch(`/fixes?file=${encodeURIComponent(pattern.file)}`).then((r) => r.json());
    if (run !== myRun) return;
    run.timeline = rows.map(([t, lat, lon, h, q, sats, hdop]) => ({ t, lat, lon, h, q, sats, hdop }));
    run.t0 = run.timeline.length ? run.timeline[0].t : 0;
    estimateRate();
    run.loading = false;
    run.playing = true;
    seek(startAt);
  }
  updateMarks();
  updateHeader();
  state.dirty = true;
}

function estimateRate() {
  const tl = run.timeline, dts = [];
  for (let i = 1; i < Math.min(tl.length, 60); i++) dts.push(tl[i].t - tl[i - 1].t);
  dts.sort((a, b) => a - b);
  const dt = dts[dts.length >> 1];
  run.hz = dt > 0 ? Math.round(1 / dt) : 0;
}

function seek(t) {
  if (!run || ui.mode !== 'replay' || !run.timeline.length) return;
  const dur = run.timeline[run.timeline.length - 1].t - run.t0;
  run.playT = Math.max(0, Math.min(dur, t));
}

$('play').onclick = () => {
  if (!run || run.loading) return;
  if (ui.mode === 'replay') {
    const dur = run.timeline.length ? run.timeline[run.timeline.length - 1].t - run.t0 : 0;
    if (!run.playing && run.playT >= dur) seek(0);
  }
  run.playing = !run.playing;
};
$('back30').onclick = () => run && seek(run.playT - 30);

$('timeline').onmousedown = (e) => {
  if (!run || ui.mode !== 'replay' || !run.timeline.length) return;
  const el = $('timeline');
  const dur = run.timeline[run.timeline.length - 1].t - run.t0;
  const go = (ev) => {
    const r = el.getBoundingClientRect();
    seek(((ev.clientX - r.left) / r.width) * dur);
  };
  go(e);
  const up = () => {
    window.removeEventListener('mousemove', go);
    window.removeEventListener('mouseup', up);
  };
  window.addEventListener('mousemove', go);
  window.addEventListener('mouseup', up);
};

let last = performance.now(), lastRender = 0, lastLive = 0;
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (run && !run.loading) {
    if (ui.mode === 'replay' && run.timeline.length) {
      const dur = run.timeline[run.timeline.length - 1].t - run.t0;
      if (run.playing) {
        run.playT += dt * ui.speed;
        if (run.playT >= dur) { run.playT = dur; run.playing = false; }
      }
      const n = indexFor(run.playT);
      if (n < run.cursor) rebuildTo(n);
      else applyUpTo(n);
    } else if (ui.mode === 'live' && run.playing) {
      applyUpTo(run.timeline.length);
      if (now - lastLive > 1000) { lastLive = now; updateMarks(); }
    }
    if (state.fixes.length) $('empty').hidden = true;
    updateChrome();
  }
  if (state && state.dirty && now - lastRender > RENDER_MS) {
    state.dirty = false;
    lastRender = now;
    render();
  }
}

// --- Hover, header actions, settings -------------------------------------

map.on('mousemove', (e) => {
  const card = $('hover');
  const g = state && state.grid, s = state && state.stats;
  if (!g || !s) return (card.hidden = true);
  const { x, y } = toLocal(e.latlng.lat, e.latlng.lng);
  const gx = Math.floor((x - g.x0) / g.cell), gy = Math.floor((y - g.y0) / g.cell);
  const k = gy * g.nx + gx;
  if (gx < 0 || gy < 0 || gx >= g.nx || gy >= g.ny || !g.mask[k] || g.dist[k] > revealDistance()) return (card.hidden = true);
  const h = g.filled[k], dcm = (h - s.ref) * 100;
  const band = BANDS[bandIndex(dcm)];
  const measured = g.wt[k] > 0;
  const p = fieldPos(x, y);
  $('hv-diff').textContent = fmtCm(dcm);
  $('hv-tag').textContent = measured ? 'Measured' : 'Estimated';
  $('hv-tag').className = `tag ${measured ? 'measured' : ''}`;
  $('hv-swatch').style.background = band.color;
  $('hv-band').textContent = band.label + (dcm > ui.band ? ' · cut' : dcm < -ui.band ? ' · fill' : '');
  $('hv-elev').textContent = `${h.toFixed(3)} m`;
  $('hv-pos').textContent = `${p.x.toFixed(1)}, ${p.y.toFixed(1)} m`;
  card.style.left = `${e.containerPoint.x + 14}px`;
  card.style.top = `${e.containerPoint.y + 14}px`;
  card.hidden = false;
});
map.on('mouseout', () => ($('hover').hidden = true));

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 2000);
}

$('share').onclick = async () => {
  if (!run) return;
  const q = new URLSearchParams({ source: run.source.id });
  if (run.patternId) q.set('pattern', run.patternId);
  q.set('mode', ui.mode);
  q.set('speed', ui.speed);
  if (ui.mode === 'replay' && run.playT > 0) q.set('t', Math.round(run.playT)); // open at this moment
  const link = `${location.origin}${location.pathname}?${q}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('Link copied');
  } catch {
    window.prompt('Copy this link', link);
  }
};

// Export: the heatmap with path, extremes and legend as a PNG.
$('export').onclick = () => {
  const g = state && state.grid, s = state && state.stats;
  if (!g || !s) return toast('Nothing to export yet');
  const scale = Math.max(1, Math.floor(1400 / g.nx));
  const W = g.nx * scale, H = g.ny * scale, pad = 24, head = 64, foot = 64;
  const c = document.createElement('canvas');
  c.width = W + pad * 2;
  c.height = H + head + foot;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.fillStyle = '#15191E';
  x.font = '600 20px "Public Sans", sans-serif';
  x.fillText(`${$('crumb-field').textContent} — ${$('crumb-run').textContent}`, pad, 36);
  x.font = '13px "Public Sans", sans-serif';
  x.fillStyle = '#545D69';
  x.fillText(`Height vs ${ui.refMode} reference (${s.ref.toFixed(3)} m) · ${state.fixes.length.toLocaleString()} readings`, pad, 56);
  x.imageSmoothingEnabled = ui.display === 'smooth';
  x.drawImage(raster, pad, head, W, H);
  const toPx = (lx, ly) => [pad + ((lx - g.x0) / g.cell) * scale, head + H - ((ly - g.y0) / g.cell) * scale];
  if (ui.showPath) {
    x.strokeStyle = 'rgba(12,16,20,.55)';
    x.lineWidth = 1;
    x.beginPath();
    state.fixes.forEach((p, i) => {
      const [px, py] = toPx(p.x, p.y);
      i && !p.gapBefore ? x.lineTo(px, py) : x.moveTo(px, py);
    });
    x.stroke();
  }
  for (const [e, color] of [[s.high, COL.hi], [s.low, COL.lo]]) {
    const [px, py] = toPx((e.b.i + 0.5) * g.cell, (e.b.j + 0.5) * g.cell);
    x.fillStyle = color;
    x.beginPath();
    x.arc(px, py, 6, 0, Math.PI * 2);
    x.fill();
    x.fillStyle = '#15191E';
    x.font = '700 13px "Public Sans", sans-serif';
    x.fillText(fmtCm((e.v - s.ref) * 100), px + 10, py + 4);
  }
  const ly = head + H + 24, lw = Math.min(400, W);
  const grad = x.createLinearGradient(pad, 0, pad + lw, 0);
  scaleStops().forEach(([v, col]) => grad.addColorStop((v + SCALE_CM) / (2 * SCALE_CM), col));
  x.fillStyle = grad;
  x.fillRect(pad, ly, lw, 10);
  x.fillStyle = '#545D69';
  x.font = '11px "Public Sans", sans-serif';
  x.fillText('−25 cm · low (fill)', pad, ly + 26);
  x.fillText('+25 cm · high (cut)', pad + lw - 100, ly + 26);
  const a = document.createElement('a');
  a.download = `soil-map-${run.source.id}${run.patternId ? '-' + run.patternId : ''}.png`;
  a.href = c.toDataURL('image/png');
  a.click();
};

$('source').onchange = () => {
  const src = sources.find((s) => s.id === $('source').value);
  load(src, src.patterns[0].id);
};
$('zoom-in').onclick = () => { userMovedMap = true; map.zoomIn(); };
$('zoom-out').onclick = () => { userMovedMap = true; map.zoomOut(); };
$('zoom-fit').onclick = () => { userMovedMap = false; fitField(true); };
$('band-down').onclick = () => change({ band: Math.max(1, ui.band - 1) });
$('band-up').onclick = () => change({ band: Math.min(ui.outer - 1, ui.band + 1) });
$('outer-down').onclick = () => change({ outer: Math.max(ui.band + 1, ui.outer - 1) });
$('outer-up').onclick = () => change({ outer: Math.min(SCALE_CM - 1, ui.outer + 1) });
$('manual-down').onclick = () => change({ manualOffCm: ui.manualOffCm - 1 });
$('manual-up').onclick = () => change({ manualOffCm: ui.manualOffCm + 1 });
$('opacity').oninput = (e) => change({ opacity: Number(e.target.value) });

// --- Start ----------------------------------------------------------------

fetch('/sources')
  .then((r) => r.json())
  .then((list) => {
    sources = list;
    $('source').innerHTML = list
      .map((s) => `<option value="${s.id}">${s.kind === 'simulated' ? `${s.name} · simulated` : `${s.name} · recorded`}</option>`)
      .join('');
    if (!list.length) return ($('empty').textContent = 'No data in data/. Add a sensor log and reload.');

    // Shareable links: ?source=field-a&pattern=zigzag&mode=replay&speed=50&t=600
    const q = new URLSearchParams(location.search);
    const src = list.find((s) => s.id === q.get('source')) || list[0];
    $('source').value = src.id;
    if (q.get('mode') === 'live') ui.mode = 'live';
    if (SPEEDS.includes(Number(q.get('speed')))) ui.speed = Number(q.get('speed'));
    load(src, q.get('pattern'), Number(q.get('t')) || 0);
  });

setBase('sat');
newState();
renderControls();
updatePanel(null, null);
requestAnimationFrame(tick);
