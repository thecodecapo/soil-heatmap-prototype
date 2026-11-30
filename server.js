// Streams GNSS sensor logs (NMEA $GPGGA) to the browser over Server-Sent Events.
// Usage: node server.js [--port 3000] [--data ./data]
// Sources:  /sources -> data sources and their movement patterns
// Fixes:    /fixes?file=field-a/zigzag.nmea -> whole log, for replay with seeking
// Stream:   /stream?file=...&mode=live&speed=1 -> SSE: play the log at `speed`,
//           then keep following the file as it grows (mode=tail: follow only)
// Boundary: /field?file=field-a/zigzag.nmea -> data/field-a/field.json

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, [])
);
const PORT = Number(args.port || process.env.PORT || 3000);
const DATA_DIR = path.resolve(args.data || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');

// --- NMEA parsing ---------------------------------------------------------

// ddmm.mmmm -> decimal degrees
function nmeaToDeg(value, hemi) {
  const v = parseFloat(value);
  if (!Number.isFinite(v)) return NaN;
  const deg = Math.floor(v / 100);
  const dec = deg + (v - deg * 100) / 60;
  return hemi === 'S' || hemi === 'W' ? -dec : dec;
}

// hhmmss.ss (leading zero may be stripped, e.g. "74558.1") -> seconds of day
function nmeaTimeToSec(value) {
  const v = parseFloat(value);
  if (!Number.isFinite(v)) return NaN;
  const hh = Math.floor(v / 10000);
  const mm = Math.floor(v / 100) % 100;
  return hh * 3600 + mm * 60 + (v % 100);
}

// Finds a $GPGGA / $GNGGA sentence anywhere in the line (logs may prefix a
// local timestamp) and returns a fix, or null.
function parseGGA(line) {
  const idx = line.search(/\$G[PN]GGA,/);
  if (idx < 0) return null;
  const f = line.slice(idx).split('*')[0].split(',');
  const fix = {
    t: nmeaTimeToSec(f[1]),
    lat: nmeaToDeg(f[2], f[3]),
    lon: nmeaToDeg(f[4], f[5]),
    q: parseInt(f[6], 10),
    sats: parseInt(f[7], 10),
    hdop: parseFloat(f[8]),
    h: parseFloat(f[9]),
  };
  if (!fix.q || !Number.isFinite(fix.lat) || !Number.isFinite(fix.lon) || !Number.isFinite(fix.h)) {
    return null;
  }
  return fix;
}

// --- Streaming ------------------------------------------------------------

function resolveDataFile(name) {
  const file = path.resolve(DATA_DIR, name || '');
  if (!file.startsWith(DATA_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  return file;
}

const isLog = (f) => !f.startsWith('.') && !f.endsWith('.json');
const PATTERN_ORDER = ['serpentine', 'zigzag', 'z-pattern'];

// A data source is either a single log in data/ (e.g. a real recording), or a
// folder in data/ holding one log per movement pattern plus a field.json.
// Returns [{id, name, kind: 'simulated' | 'recorded', patterns: [{id, file}]}].
function listSources() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs.readdirSync(DATA_DIR, { withFileTypes: true })
    .filter((e) => isLog(e.name))
    .map((e) => {
      if (!e.isDirectory()) return { id: e.name, name: e.name, kind: 'recorded', patterns: [{ id: '', file: e.name }] };
      const dir = path.join(DATA_DIR, e.name);
      const patterns = fs.readdirSync(dir)
        .filter(isLog)
        .map((f) => ({ id: path.parse(f).name, file: `${e.name}/${f}` }))
        .sort((a, b) => {
          const ia = PATTERN_ORDER.indexOf(a.id), ib = PATTERN_ORDER.indexOf(b.id);
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.id.localeCompare(b.id);
        });
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'field.json'), 'utf8')); } catch {}
      return { id: e.name, name: meta.name || e.name, kind: meta.simulated ? 'simulated' : 'recorded', patterns };
    })
    .filter((s) => s.patterns.length)
    // simulated multi-pattern sources first, then single recordings
    .sort((a, b) => (b.patterns.length > 1) - (a.patterns.length > 1) || a.id.localeCompare(b.id));
}

const readFixes = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).map(parseGGA).filter(Boolean);

// Replays the file, pacing fixes by their GNSS timestamps divided by `speed`.
// `onDone(bytesRead)` runs at the end instead of sending 'end'.
function streamReplay(file, speed, send, isClosed, onDone) {
  const size = fs.statSync(file).size;
  const fixes = readFixes(file);
  let i = 0;
  const next = () => {
    if (isClosed()) return;
    if (i >= fixes.length) return onDone ? onDone(size) : send('end', { count: fixes.length });
    const fix = fixes[i++];
    send('fix', fix);
    const nxt = fixes[i];
    let gap = nxt ? (nxt.t - fix.t) * 1000 : 0;
    if (!Number.isFinite(gap) || gap < 0 || gap > 5000) gap = 100;
    setTimeout(next, speed > 0 ? gap / speed : 0);
  };
  next();
}

// Follows a file that another process is appending to (like `tail -f`),
// starting at byte `startPos`.
function streamTail(file, send, isClosed, startPos = 0) {
  let pos = startPos;
  let partial = '';
  const poll = () => {
    if (isClosed()) return;
    fs.stat(file, (err, st) => {
      if (err) return setTimeout(poll, 500);
      if (st.size < pos) pos = 0; // file was truncated / rotated
      if (st.size === pos) return setTimeout(poll, 200);
      const stream = fs.createReadStream(file, { start: pos, end: st.size - 1, encoding: 'utf8' });
      pos = st.size;
      stream.on('data', (chunk) => {
        const lines = (partial + chunk).split(/\r?\n/);
        partial = lines.pop();
        for (const line of lines) {
          const fix = parseGGA(line);
          if (fix) send('fix', fix);
        }
      });
      stream.on('end', () => setTimeout(poll, 200));
    });
  };
  poll();
}

function handleStream(req, res, url) {
  const file = resolveDataFile(url.searchParams.get('file'));
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Unknown data file');
  }
  const speed = Number(url.searchParams.get('speed') || 1);
  const mode = ['tail', 'live'].includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'replay';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  let closed = false;
  req.on('close', () => (closed = true));
  const send = (event, data) => {
    if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('start', { file: path.basename(file), mode, speed });

  const isClosed = () => closed;
  if (mode === 'tail') streamTail(file, send, isClosed);
  else if (mode === 'live') streamReplay(file, speed, send, isClosed, (pos) => streamTail(file, send, isClosed, pos));
  else streamReplay(file, speed, send, isClosed);
}

// Whole log as compact rows [t, lat, lon, h, q, sats, hdop], gzipped when the
// browser accepts it (the larger simulated runs are ~1.5 MB uncompressed).
function handleFixes(req, res, url) {
  const file = resolveDataFile(url.searchParams.get('file'));
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Unknown data file');
  }
  const rows = readFixes(file).map((f) => [
    +f.t.toFixed(2), +f.lat.toFixed(9), +f.lon.toFixed(9), +f.h.toFixed(4), f.q, f.sats, f.hdop,
  ]);
  const body = JSON.stringify(rows);
  const headers = { 'Content-Type': 'application/json' };
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    return res.end(zlib.gzipSync(body));
  }
  res.writeHead(200, headers);
  res.end(body);
}

// --- HTTP -----------------------------------------------------------------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/stream') return handleStream(req, res, url);
    if (url.pathname === '/fixes') return handleFixes(req, res, url);

    if (url.pathname === '/sources') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(listSources()));
    }

    // Predefined field boundary for a log: <dir>/<name>.field.json, else
    // <dir>/field.json, else data/field.json.
    if (url.pathname === '/field') {
      const { dir, name } = path.parse(url.searchParams.get('file') || '');
      const file = resolveDataFile(path.join(dir, `${name}.field.json`))
        || resolveDataFile(path.join(dir, 'field.json'))
        || resolveDataFile('field.json');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(file ? fs.readFileSync(file) : 'null');
    }

    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, () => {
    console.log(`Soil heatmap prototype: http://localhost:${PORT}`);
    console.log(`Data directory: ${DATA_DIR}`);
  });
