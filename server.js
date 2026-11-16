// Streams GNSS sensor logs (NMEA $GPGGA) to the browser over Server-Sent Events.
// Usage: node server.js [--port 3000] [--data ./data]
// Stream URL: /stream?file=8.csv&speed=5&mode=replay|tail
// Field boundary: /field?file=8.csv -> data/8.field.json (or data/field.json)

const http = require('http');
const fs = require('fs');
const path = require('path');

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
  if (!file.startsWith(DATA_DIR + path.sep) || !fs.existsSync(file)) return null;
  return file;
}

// Replays the file, pacing fixes by their GNSS timestamps divided by `speed`.
function streamReplay(file, speed, send, isClosed) {
  const fixes = fs.readFileSync(file, 'utf8').split(/\r?\n/).map(parseGGA).filter(Boolean);
  let i = 0;
  const next = () => {
    if (isClosed()) return;
    if (i >= fixes.length) return send('end', { count: fixes.length });
    const fix = fixes[i++];
    send('fix', fix);
    const nxt = fixes[i];
    let gap = nxt ? (nxt.t - fix.t) * 1000 : 0;
    if (!Number.isFinite(gap) || gap < 0 || gap > 5000) gap = 100;
    setTimeout(next, speed > 0 ? gap / speed : 0);
  };
  next();
}

// Follows a file that another process is appending to (like `tail -f`).
function streamTail(file, send, isClosed) {
  let pos = 0;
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
  const mode = url.searchParams.get('mode') === 'tail' ? 'tail' : 'replay';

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

  if (mode === 'tail') streamTail(file, send, () => closed);
  else streamReplay(file, speed, send, () => closed);
}

// --- HTTP -----------------------------------------------------------------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/stream') return handleStream(req, res, url);

    if (url.pathname === '/files') {
      const files = fs.existsSync(DATA_DIR)
        ? fs.readdirSync(DATA_DIR).filter((f) => !f.startsWith('.') && !f.endsWith('.json'))
        : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(files));
    }

    // Predefined field boundary for a log: data/<name>.field.json, else data/field.json.
    if (url.pathname === '/field') {
      const base = path.parse(url.searchParams.get('file') || '').name;
      const file = resolveDataFile(`${base}.field.json`) || resolveDataFile('field.json');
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
