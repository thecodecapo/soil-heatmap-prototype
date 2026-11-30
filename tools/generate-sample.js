// Generates large simulated sensor logs ($GPGGA at 10 Hz) for one field,
// driven in the three movement patterns the client sketched:
//   serpentine  back-and-forth lanes joined by U-turns   (∪∪∪)
//   zigzag      diagonal legs sweeping across the field   (VVV)
//   z-pattern   straight passes with diagonal returns     (Z / ≡)
// Same terrain for all three, so the patterns can be compared. Output is one
// data source folder: <outDir>/<pattern>.nmea plus a shared field.json.
//
// Usage: node tools/generate-sample.js [outDir]   (default: ./data/field-a)

const fs = require('fs');
const path = require('path');

const OUT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'data', 'field-a'));

// Field: 196 m x 134 m (2.6 ha) laid over a block of real farmland near
// Anand, Gujarat, so the satellite base map shows fields underneath.
const FIELD_W = 196;
const FIELD_H = 134;
const ORIGIN = { lat: 22.5709615, lon: 72.8812623 }; // south-west corner
const BASE_H = -9.85; // antenna height of a level field, m
const EARTH_R = 6378137;
const HZ = 10;
const SPEED = 2.5; // m/s (9 km/h)
const START_SEC = 8 * 3600; // 08:00:00 UTC

// Deterministic PRNG so the files are reproducible.
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand) {
  return Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
}

// --- Terrain (metres relative to a level field) ---------------------------

const bump = (x, y, cx, cy, sx, sy, amp) => amp * Math.exp(-(((x - cx) / sx) ** 2 + ((y - cy) / sy) ** 2) / 2);

// Features are laid out on a 240 x 160 design grid and scaled to the field.
function terrain(fx, fy) {
  const x = (fx * 240) / FIELD_W, y = (fy * 160) / FIELD_H;
  return (
    0.0006 * (x - FIELD_W / 2) - 0.0004 * (y - FIELD_H / 2) // gentle slope for irrigation
    + bump(x, y, 55, 112, 20, 16, 0.24)    // high mound (north-west)
    + bump(x, y, 195, 38, 28, 20, 0.17)    // broad high area (south-east)
    + bump(x, y, 150, 105, 18, 22, -0.27)  // deepest depression
    + bump(x, y, 38, 30, 14, 12, -0.16)    // low corner
    + bump(x, y, 110, 55, 40, 10, -0.08)   // shallow channel
    + 0.08 * Math.exp(-(((x - 0.45 * y - 160) / 3) ** 2) / 2) // old bund (ridge)
    + 0.025 * Math.sin(x / 9) * Math.cos(y / 13)              // small undulations
  );
}

// --- Paths (lists of waypoints in field metres) -----------------------------

function arc(cx, cy, r, a0, a1, steps = 16) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

function serpentine() {
  const spacing = 8, margin = 6, r = spacing / 2;
  const pts = [];
  let dir = 1;
  for (let y = margin, lane = 0; y <= FIELD_H - margin; y += spacing, lane++) {
    const xa = dir > 0 ? margin : FIELD_W - margin;
    const xb = dir > 0 ? FIELD_W - margin : margin;
    pts.push([xa, y], [xb, y]);
    if (y + spacing <= FIELD_H - margin) {
      // U-turn into the next lane
      pts.push(...(dir > 0 ? arc(xb, y + r, r, -Math.PI / 2, Math.PI / 2) : arc(xb, y + r, r, -Math.PI / 2, -1.5 * Math.PI)));
    }
    dir = -dir;
  }
  return pts;
}

function zigzag() {
  const step = 10, margin = 6;
  const pts = [];
  let up = true;
  for (let x = margin; x <= FIELD_W - margin; x += step) {
    pts.push([x, up ? margin : FIELD_H - margin]);
    up = !up;
  }
  return pts;
}

function zPattern() {
  const spacing = 10, margin = 6;
  const pts = [];
  for (let y = margin; y <= FIELD_H - margin; y += spacing) {
    pts.push([margin, y], [FIELD_W - margin, y]); // working pass, then diagonal return
  }
  return pts;
}

// Walk the waypoints at driving speed, sampling at 10 Hz, with a little
// steering wobble so the track looks like a real machine.
function drive(waypoints, rand) {
  const samples = [];
  const wobble = { a: 0.25 + rand() * 0.2, f: 0.05 + rand() * 0.04, p: rand() * 6 };
  let carry = 0;
  let travelled = 0;
  for (let k = 1; k < waypoints.length; k++) {
    const [x0, y0] = waypoints[k - 1];
    const [x1, y1] = waypoints[k];
    const len = Math.hypot(x1 - x0, y1 - y0);
    const nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
    let s = carry;
    while (s < len) {
      const lateral = wobble.a * Math.sin(wobble.f * (travelled + s) + wobble.p);
      samples.push([x0 + ((x1 - x0) * s) / len + nx * lateral, y0 + ((y1 - y0) * s) / len + ny * lateral]);
      s += (SPEED * (0.92 + rand() * 0.16)) / HZ;
    }
    carry = s - len;
    travelled += len;
  }
  return samples;
}

// --- NMEA output -------------------------------------------------------------

function checksum(body) {
  let c = 0;
  for (let i = 0; i < body.length; i++) c ^= body.charCodeAt(i);
  return c.toString(16).toUpperCase().padStart(2, '0');
}

function toLatLon(x, y) {
  return {
    lat: ORIGIN.lat + (y / EARTH_R) * (180 / Math.PI),
    lon: ORIGIN.lon + (x / (EARTH_R * Math.cos((ORIGIN.lat * Math.PI) / 180))) * (180 / Math.PI),
  };
}

function ddmm(deg, width) {
  const d = Math.floor(deg);
  return String(d).padStart(width, '0') + ((deg - d) * 60).toFixed(7).padStart(10, '0');
}

function hhmmss(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return `${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}${s.toFixed(2).padStart(5, '0')}`;
}

function gga(sec, lat, lon, q, sats, hdop, h, age) {
  const body = `GPGGA,${hhmmss(sec)},${ddmm(lat, 2)},N,${ddmm(lon, 3)},E,${q},${sats},${hdop.toFixed(1)},${h.toFixed(4)},M,0.000,M,${age.toFixed(1)},0004`;
  return `$${body}*${checksum(body)}`;
}

function generate(name, waypoints, seed) {
  const rand = rng(seed);
  const samples = drive(waypoints, rand);

  // Signal problems: dropouts (no data) and short RTK float periods.
  const dropouts = Array.from({ length: 8 }, () => {
    const at = Math.floor(rand() * samples.length);
    return [at, at + Math.floor((2 + rand() * 6) * HZ)];
  });
  const floats = Array.from({ length: 3 }, () => {
    const at = Math.floor(rand() * samples.length);
    return [at, at + Math.floor((5 + rand() * 8) * HZ)];
  });
  const within = (ranges, i) => ranges.some(([a, b]) => i >= a && i < b);

  const lines = [];
  let sats = 29;
  samples.forEach(([x, y], i) => {
    if (within(dropouts, i)) return;
    if (i % 50 === 0) sats = Math.max(22, Math.min(32, sats + Math.round(gauss(rand))));
    const isFloat = within(floats, i);
    const hNoise = isFloat ? 0.06 : 0.012;
    const pNoise = isFloat ? 0.15 : 0.008;
    const px = x + gauss(rand) * pNoise, py = y + gauss(rand) * pNoise;
    const { lat, lon } = toLatLon(px, py);
    const h = BASE_H + terrain(x, y) + gauss(rand) * hNoise;
    const hdop = isFloat ? 1.1 + rand() * 0.4 : 0.5 + rand() * 0.2;
    lines.push(gga(START_SEC + i / HZ, lat, lon, isFloat ? 5 : 4, sats, hdop, h, 0.5 + (i % 10) * 0.1));
  });

  fs.writeFileSync(path.join(OUT, `${name}.nmea`), lines.join('\n') + '\n');
  console.log(`${name}.nmea: ${lines.length} readings, ${(samples.length / HZ / 60).toFixed(1)} min of driving`);
}

fs.mkdirSync(OUT, { recursive: true });
const corners = [[0, 0], [0, FIELD_H], [FIELD_W, FIELD_H], [FIELD_W, 0]].map(([x, y]) => {
  const { lat, lon } = toLatLon(x, y);
  return [+lat.toFixed(8), +lon.toFixed(8)];
});
fs.writeFileSync(
  path.join(OUT, 'field.json'),
  JSON.stringify({ name: `Field A (simulated, ${FIELD_W} × ${FIELD_H} m)`, boundary: corners }, null, 2) + '\n'
);
generate('serpentine', serpentine(), 11);
generate('zigzag', zigzag(), 22);
generate('z-pattern', zPattern(), 33);
