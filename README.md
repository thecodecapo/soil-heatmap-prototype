# Soil level heatmap prototype

Streams a GNSS sensor log line by line and draws a live, weather-map style
heatmap of soil height over a predefined field on a satellite base map. See
[PROTOTYPE.md](PROTOTYPE.md) for the client-facing explanation.

## Run

    npm start            # http://localhost:3000

Pick a **data source** (and, for simulated sources, a **movement pattern**),
then press **Start**. Changing either replays straight away.

- **Replay** plays the file back at its recorded timing (1× – 100×, max).
- **Live (tail file)** follows a file that is still being written, like `tail -f`.

Shareable link that starts on its own: `/?source=field-a&pattern=zigzag&speed=50&autostart`

## Data

| File | What it is |
|---|---|
| `data/8.csv`, `data/sensor_data.txt` | Real recordings. Each single file in `data/` is a source. |
| `data/field-a/` | Simulated source. Each log in a folder is a movement pattern (`serpentine`, `zigzag`, `z-pattern`). |
| `field.json` / `<name>.field.json` | Field boundary, looked up next to the log, then `data/field.json` |

Regenerate the simulated runs (deterministic):

    node tools/generate-sample.js

Field boundary format: a polygon of `[lat, lon]` points in decimal degrees.

```json
{ "name": "North plot", "boundary": [[22.527948, 72.919465], [22.528085, 72.919465], [22.528085, 72.919641]] }
```

## How it works

- `server.js` (Node, no dependencies) finds `$GPGGA` sentences in each line
  (timestamp prefixes and other sentences are ignored) and pushes
  `{t, lat, lon, h, q, sats, hdop}` to the browser over Server-Sent Events.
- `public/app.js` (Leaflet from cdnjs):
  - averages height into grid cells
  - fills empty cells by push-pull (pyramid down-sampling, then bilinear
    up-sampling into the gaps)
  - fades estimated cells by chamfer distance to the nearest measured cell
  - blurs for display and colours on a −25…+25 cm scale anchored on the
    client's bands
  - renders the result as an image overlay
- Base maps: Esri World Imagery (capped at native z18, because rural tiles
  stop there) and OpenStreetMap.
- Readings more than 1 s apart count as a gap. After 2 s without data a
  "No data" banner shows. By default only RTK fixed (`q = 4`) readings are used.
