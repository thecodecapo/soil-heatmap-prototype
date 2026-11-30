// Soil heatmap client: receives GNSS fixes over SSE, averages antenna height
// into a grid over the predefined field, fills unmeasured cells (push-pull
// interpolation), and draws a weather-map style overlay on a Leaflet base map.

const $ = (id) => document.getElementById(id);

const EARTH_R = 6378137;
const GGA_QUALITY = {
  0: 'Invalid', 1: 'GPS', 2: 'DGPS', 3: 'PPS', 4: 'RTK fixed', 5: 'RTK float', 6: 'Estimated',
};
const GAP_SEC = 1.0;        // readings further apart than this count as a data gap
const NO_SIGNAL_MS = 2000;  // show "no signal" after this long without a reading
const FADE_METRES = 8;      // estimated areas reach minimum opacity this far from a reading
const AUTO_FIELD_PAD = 2;   // margin around the data when no boundary file exists
const SCALE_CM = 25;        // colour scale runs from -25 to +25 cm
const RENDER_MS = 300;

const COLORS = {
  darkBlue: [8, 48, 107], lightBlue: [66, 146, 214], green: [49, 163, 84],
  amber: [253, 174, 43], darkRed: [177, 0, 38],
};

// Ordered high → low; `test` gets deviation in cm, green half-width and outer limit.
const BANDS = [
  { name: 'Dark red', meaning: 'high', rgb: COLORS.darkRed, test: (d, g, o) => d >= o },
  { name: 'Amber', meaning: 'slightly high', rgb: COLORS.amber, test: (d, g) => d > g },
  { name: 'Green', meaning: 'level', rgb: COLORS.green, test: (d, g) => d >= -g },
  { name: 'Light blue', meaning: 'slightly low', rgb: COLORS.lightBlue, test: (d, g, o) => d > -o },
  { name: 'Dark blue', meaning: 'low', rgb: COLORS.darkBlue, test: () => true },
];

// --- Map ------------------------------------------------------------------

const map = L.map('map', { preferCanvas: true, zoomControl: true, maxZoom: 23 }).setView([22.527, 72.919], 17);
const BASEMAPS = {
  satellite: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    // Rural imagery often stops at z18 (z19 returns "Map data not yet available").
    maxNativeZoom: 18, maxZoom: 23, attribution: 'Imagery © Esri',
  }),
  streets: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxNativeZoom: 19, maxZoom: 23, attribution: '© OpenStreetMap contributors',
  }),
};
BASEMAPS.satellite.addTo(map);

const layers = {
  heat: null,
  boundary: L.polygon([], { color: '#fff', weight: 2, fill: false, interactive: false }).addTo(map),
  track: L.polyline([], { color: '#111', weight: 1.5, opacity: 0.55, interactive: false }).addTo(map),
  machine: L.marker([0, 0], {
    interactive: false,
    icon: L.divIcon({
      className: 'machine',
      iconSize: [22, 22],
      html: '<svg viewBox="0 0 24 24"><path d="M12 2 L20 21 L12 16 L4 21 Z" fill="#fff" stroke="#000" stroke-width="1.5"/></svg>',
    }),
  }),
  high: L.marker([0, 0], { interactive: false }),
  deep: L.marker([0, 0], { interactive: false }),
};

const raster = document.createElement('canvas');
const rctx = raster.getContext('2d');

let source = null;
let fieldDef = null; // boundary loaded from the server, in lat/lon
let userMovedMap = false;
let state;

// Keep the field in view until the user pans or zooms themselves.
for (const ev of ['mousedown', 'wheel', 'touchstart']) {
  map.getContainer().addEventListener(ev, () => (userMovedMap = true), { passive: true });
}

function reset() {
  state = {
    all: [],          // every fix received
    fixes: [],        // fixes that pass the quality filter, with local x/y
    segments: [[]],   // track split at data gaps, as lat/lon
    rejected: 0,
    gaps: 0,
    dist: 0,
    origin: null,
    bins: new Map(),  // "i,j" -> {i, j, sum, n}
    cell: 0.5,
    field: null,      // {name, poly: [{x, y}], auto}
    dataBounds: null,
    lastWall: 0,
    grid: null,       // last computed grid, used for hover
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

// Grid cell size: the chosen value, or for "auto" one that keeps the grid
// around 150k cells (0.25 m for small plots, coarser for large fields).
function chooseCell(poly) {
  const v = $('cell').value;
  if (v !== 'auto') return Number(v);
  const area = poly ? polygonArea(poly) : 100;
  return Math.max(0.25, Math.ceil(Math.sqrt(area / 150000) * 4) / 4);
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

// --- Ingest ---------------------------------------------------------------

function accepts(fix) {
  return $('rtk-only').checked ? fix.q === 4 : fix.q > 0 && fix.q !== 6;
}

function ingest(fix) {
  const p = { ...fix, ...toLocal(fix.lat, fix.lon) };
  const prev = state.fixes[state.fixes.length - 1];
  if (prev) {
    p.gapBefore = !(p.t - prev.t <= GAP_SEC); // also true on NaN / clock rollover
    if (p.gapBefore) {
      state.gaps++;
      state.segments.push([]);
    } else {
      state.dist += Math.hypot(p.x - prev.x, p.y - prev.y);
    }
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
  updateField();
  state.dirty = true;
}

// Recomputes everything derived from the raw fixes (after a settings change).
function rebuild() {
  const { all, lastWall, origin } = state;
  const field = state.field && !state.field.auto ? state.field : null;
  reset();
  Object.assign(state, { all, lastWall, origin, field });
  state.cell = chooseCell(field && field.poly);
  for (const fix of all) {
    if (accepts(fix)) ingest(fix);
    else state.rejected++;
  }
  $('empty').hidden = state.fixes.length > 0;
  updateStreamStats();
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

  let est = levels[levels.length - 1].w[0] ? [levels[levels.length - 1].v[0] / levels[levels.length - 1].w[0]] : [0];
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
  const g = { cell: c, i0, j0, x0: i0 * c, y0: j0 * c, nx, ny, wt };
  g.filled = fillGrid(val, wt, nx, ny);
  g.dist = distanceToData(wt, nx, ny, c);
  g.mask = fieldMask(g);
  return g;
}

// --- Reference & colour ---------------------------------------------------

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
  return { mean, median, ref, high, deep, ...bandLimits() };
}

function bandLimits() {
  const outer = Math.min(SCALE_CM - 1, Math.max(2, Number($('band-outer').value) || 12));
  const green = Math.min(outer - 1, Math.max(0.5, Number($('band-green').value) || 5));
  return { green, outer };
}

// Smooth scale anchored on the client's bands: -25 dark blue, -12 light blue,
// ±green band flat green, +12 amber, +25 dark red.
function scaleStops(s) {
  return [
    [-SCALE_CM, COLORS.darkBlue], [-s.outer, COLORS.lightBlue], [-s.green, COLORS.green],
    [s.green, COLORS.green], [s.outer, COLORS.amber], [SCALE_CM, COLORS.darkRed],
  ];
}

function smoothColor(dcm, stops) {
  if (dcm <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (dcm <= stops[i][0]) {
      const [a, ca] = stops[i - 1], [b, cb] = stops[i];
      const f = b === a ? 0 : (dcm - a) / (b - a);
      return [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f, ca[2] + (cb[2] - ca[2]) * f];
    }
  }
  return stops[stops.length - 1][1];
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

function render() {
  if (!state.fixes.length || !state.field) return;
  const s = computeStats();
  const g = buildGrid();
  state.stats = s;
  state.grid = g;

  const smooth = $('style').value === 'smooth';
  const fade = $('fade').checked;
  const opacity = Number($('opacity').value);
  const stops = scaleStops(s);
  const shown = smooth ? blur(blur(g.filled, g.nx, g.ny, 1), g.nx, g.ny, 1) : g.filled;
  const counts = BANDS.map(() => 0);
  let inside = 0, measured = 0;

  raster.width = g.nx;
  raster.height = g.ny;
  const img = rctx.createImageData(g.nx, g.ny);
  for (let y = 0; y < g.ny; y++) {
    for (let x = 0; x < g.nx; x++) {
      const k = y * g.nx + x;
      if (!g.mask[k]) continue;
      inside++;
      if (g.wt[k]) measured++;
      counts[bandIndex(g.filled[k], s)]++;
      const rgb = smooth ? smoothColor((shown[k] - s.ref) * 100, stops) : BANDS[bandIndex(shown[k], s)].rgb;
      const conf = g.wt[k] || !fade ? 1 : Math.max(0.35, 1 - (g.dist[k] / FADE_METRES) * 0.65);
      const o = ((g.ny - 1 - y) * g.nx + x) * 4; // image row 0 is the north edge
      img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2];
      img.data[o + 3] = Math.round(conf * opacity * 255);
    }
  }
  rctx.putImageData(img, 0, 0);

  const bounds = L.latLngBounds(toLatLng(g.x0, g.y0), toLatLng(g.x0 + g.nx * g.cell, g.y0 + g.ny * g.cell));
  const url = raster.toDataURL();
  if (!layers.heat) {
    layers.heat = L.imageOverlay(url, bounds, { interactive: false, className: '' }).addTo(map);
    layers.heat.bringToBack();
  } else {
    layers.heat.setUrl(url);
    layers.heat.setBounds(bounds);
  }
  const el = layers.heat.getElement();
  if (el) el.classList.toggle('heat-bands', !smooth);

  drawVectors(s);
  updateLegend(s, counts, inside);
  updateFieldStats(s, g, inside, measured);
}

function drawVectors(s) {
  const poly = state.field.poly.map((p) => toLatLng(p.x, p.y));
  layers.boundary.setLatLngs(poly);
  layers.boundary.setStyle({ dashArray: state.field.auto ? '6 4' : null });

  if ($('show-track').checked) {
    layers.track.setLatLngs(state.segments);
    if (!map.hasLayer(layers.track)) layers.track.addTo(map);
  } else if (map.hasLayer(layers.track)) {
    map.removeLayer(layers.track);
  }

  const last = state.fixes[state.fixes.length - 1];
  layers.machine.setLatLng([last.lat, last.lon]);
  if (!map.hasLayer(layers.machine)) layers.machine.addTo(map);
  const heading = machineHeading();
  if (heading !== null) {
    const svg = layers.machine.getElement() && layers.machine.getElement().querySelector('svg');
    if (svg) svg.style.transform = `rotate(${heading}deg)`;
  }

  placeExtreme(layers.high, s.high, s, '▲', 'high');
  placeExtreme(layers.deep, s.deep, s, '▼', 'deep');

  if (!userMovedMap) map.fitBounds(L.latLngBounds(poly), { padding: [20, 20], animate: false });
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

function placeExtreme(marker, ext, s, glyph, cls) {
  marker.setLatLng(toLatLng((ext.b.i + 0.5) * state.cell, (ext.b.j + 0.5) * state.cell));
  marker.setIcon(L.divIcon({
    className: `extreme ${cls}`,
    iconSize: null,
    iconAnchor: [6, 9],
    html: `<b>${glyph}</b> ${cm(ext.v - s.ref)}`,
  }));
  if (!map.hasLayer(marker)) marker.addTo(map);
}

function updateLegend(s, counts, inside) {
  const stops = scaleStops(s);
  const pos = (d) => ((d + SCALE_CM) / (2 * SCALE_CM)) * 100;
  if ($('style').value === 'smooth') {
    $('gradient').style.background = `linear-gradient(to right, ${stops.map(([d, c]) => `rgb(${c}) ${pos(d)}%`).join(', ')})`;
  } else {
    const edges = [-SCALE_CM, -s.outer, -s.green, s.green, s.outer, SCALE_CM];
    const cols = [COLORS.darkBlue, COLORS.lightBlue, COLORS.green, COLORS.amber, COLORS.darkRed];
    $('gradient').style.background = `linear-gradient(to right, ${cols.map((c, i) => `rgb(${c}) ${pos(edges[i])}% ${pos(edges[i + 1])}%`).join(', ')})`;
  }
  $('ticks').innerHTML = [-SCALE_CM, -s.outer, -s.green, s.green, s.outer, SCALE_CM]
    .map((d) => `<span style="left:${pos(d)}%">${d > 0 ? '+' : ''}${d}</span>`).join('');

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

function updateFieldStats(s, g, inside, measured) {
  const cellArea = g.cell * g.cell;
  $('f-name').textContent = state.field.name;
  $('f-area').textContent = fmtArea(polygonArea(state.field.poly));
  $('f-measured').textContent = inside ? `${((measured / inside) * 100).toFixed(0)}% (${fmtArea(measured * cellArea)})` : '–';
  $('f-ref').textContent = `${s.ref.toFixed(3)} m · ${$('ref-mode').value}`;
  $('f-high').textContent = cm(s.high.v - s.ref);
  $('f-deep').textContent = cm(s.deep.v - s.ref);
  $('f-dist').textContent = state.dist > 1000 ? `${(state.dist / 1000).toFixed(2)} km` : `${state.dist.toFixed(0)} m`;
}

const fmtArea = (m2) => (m2 >= 10000 ? `${(m2 / 10000).toFixed(2)} ha` : `${m2.toFixed(0)} m²`);

function updateStreamStats() {
  $('s-count').textContent = state.fixes.length.toLocaleString();
  $('s-rejected').textContent = state.rejected.toLocaleString();
  $('s-gaps').textContent = state.gaps;
}

let lastRender = 0;
function loop(now) {
  if (state.dirty && now - lastRender > RENDER_MS) {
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
  const prev = state.all[state.all.length - 2];
  $('s-time').textContent = fmtTime(fix.t);
  $('s-quality').textContent = `${GGA_QUALITY[fix.q] || '?'} (${fix.q})`;
  $('s-sats').textContent = `${fix.sats} / ${fix.hdop}`;
  $('s-height').textContent = `${fix.h.toFixed(3)} m`;
  if (prev && fix.t > prev.t && fix.t - prev.t <= GAP_SEC) {
    const a = toLocal(prev.lat, prev.lon), b = toLocal(fix.lat, fix.lon);
    $('s-speed').textContent = `${((Math.hypot(b.x - a.x, b.y - a.y) / (fix.t - prev.t)) * 3.6).toFixed(1)} km/h`;
  }
}

function setRunning(running, status) {
  $('start').disabled = running;
  $('stop').disabled = !running;
  $('s-status').textContent = status;
}

// --- Sources & movement patterns -------------------------------------------

const PATTERN_LABELS = {
  serpentine: 'Lanes with U-turns (∪∪∪)',
  zigzag: 'Zigzag (VVV)',
  'z-pattern': 'Z passes (Z)',
};
let sources = [];

const currentSource = () => sources.find((s) => s.id === $('source').value);
const currentFile = () => {
  const src = currentSource();
  return src && (src.patterns.find((p) => p.id === $('pattern').value) || src.patterns[0]).file;
};

function fillPatterns() {
  const src = currentSource();
  const multi = src && src.patterns.length > 1;
  $('pattern-wrap').hidden = !multi;
  $('pattern').innerHTML = multi
    ? src.patterns.map((p) => `<option value="${p.id}">${PATTERN_LABELS[p.id] || p.id}</option>`).join('')
    : '';
}

// Switching source or pattern after a run has started replays the new data
// straight away, so patterns can be compared quickly.
function restartIfRunning() {
  if (source || state.fixes.length) start();
}

async function start() {
  stop();
  reset();
  userMovedMap = false;
  const file = currentFile();
  if (!file) return;
  fieldDef = await fetch(`/field?file=${encodeURIComponent(file)}`).then((r) => r.json()).catch(() => null);
  if (fieldDef) {
    const [lat, lon] = fieldDef.boundary[0];
    setOrigin(lat, lon);
    updateField();
  }
  state.cell = chooseCell(state.field && state.field.poly);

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

map.on('mousemove', (e) => {
  const tip = $('tooltip');
  const g = state.grid;
  if (!g || !state.stats) return (tip.hidden = true);
  const { x, y } = toLocal(e.latlng.lat, e.latlng.lng);
  const gx = Math.floor((x - g.x0) / g.cell), gy = Math.floor((y - g.y0) / g.cell);
  const k = gy * g.nx + gx;
  if (gx < 0 || gy < 0 || gx >= g.nx || gy >= g.ny || !g.mask[k]) return (tip.hidden = true);
  const h = g.filled[k];
  const s = state.stats;
  const how = g.wt[k] ? 'measured' : `estimated, nearest reading ${g.dist[k].toFixed(1)} m away`;
  tip.textContent = `${h.toFixed(3)} m · ${cm(h - s.ref)} · ${BANDS[bandIndex(h, s)].name} (${how})`;
  tip.style.left = `${e.containerPoint.x + 14}px`;
  tip.style.top = `${e.containerPoint.y + 14}px`;
  tip.hidden = false;
});
map.on('mouseout', () => ($('tooltip').hidden = true));

$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
$('cell').addEventListener('change', rebuild);
$('rtk-only').addEventListener('change', rebuild);
$('ref-mode').addEventListener('change', () => {
  $('ref-manual-wrap').hidden = $('ref-mode').value !== 'manual';
  if ($('ref-mode').value === 'manual' && !$('ref').value && state.stats) $('ref').value = state.stats.mean.toFixed(3);
  state.dirty = true;
});
for (const id of ['ref', 'band-green', 'band-outer', 'fade', 'style', 'opacity', 'show-track']) {
  $(id).addEventListener('input', () => {
    state.dirty = true;
    if (id === 'style' || id === 'band-green' || id === 'band-outer') updateLegend(state.stats || bandLimits());
  });
}
$('basemap').addEventListener('change', () => {
  Object.values(BASEMAPS).forEach((l) => map.removeLayer(l));
  const chosen = BASEMAPS[$('basemap').value];
  if (chosen) chosen.addTo(map);
});

$('source').addEventListener('change', () => {
  fillPatterns();
  restartIfRunning();
});
$('pattern').addEventListener('change', restartIfRunning);

fetch('/sources')
  .then((r) => r.json())
  .then((list) => {
    sources = list;
    $('source').innerHTML = list
      .map((s) => `<option value="${s.id}">${s.patterns.length > 1 ? s.name : `Recording: ${s.name}`}</option>`)
      .join('');
    if (!list.length) return ($('empty').textContent = 'No data in data/. Add a sensor log and reload.');

    // Shareable links: ?source=field-a&pattern=zigzag&speed=50&autostart
    const q = new URLSearchParams(location.search);
    if (list.some((s) => s.id === q.get('source'))) $('source').value = q.get('source');
    fillPatterns();
    if (currentSource().patterns.some((p) => p.id === q.get('pattern'))) $('pattern').value = q.get('pattern');
    if (q.has('speed')) $('speed').value = q.get('speed');
    if (q.has('autostart')) start();
  });

reset();
updateLegend(bandLimits());
requestAnimationFrame(loop);
