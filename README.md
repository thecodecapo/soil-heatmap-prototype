# Soil level heatmap prototype

Streams a GNSS sensor log line by line and draws a live, weather-map style
heatmap of soil height over a predefined field on a satellite base map. See
[PROTOTYPE.md](PROTOTYPE.md) for the client-facing explanation.

## Run

    npm start            # http://localhost:3000

Pick a **data source** (and, for simulated sources, a **pattern**).

- **Replay** loads the whole log (`/fixes`) and plays it back in the browser.
  It supports pause, back 30 s, timeline scrubbing and 1×–50× speed.
- **Live** subscribes to `/stream?mode=live`. The server plays the log at real
  time over Server-Sent Events, then keeps following the file as it grows
  (`mode=tail` follows without the initial playback).

Shareable link (the **Share** button builds one):
`/?source=field-a&pattern=zigzag&mode=replay&speed=50&t=600`. Here `t` is
seconds into the run.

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

- `server.js` (Node, no dependencies):
  - finds `$GPGGA` sentences in each line; timestamp prefixes and other
    sentences are ignored
  - `/sources` lists data sources and their patterns
  - `/fixes` returns a whole log as compact gzipped rows
  - `/stream` sends readings over Server-Sent Events
- `public/app.js` (Leaflet from cdnjs):
  - averages height into grid cells
  - fills empty cells by push-pull (pyramid down-sampling, then bilinear
    up-sampling into the gaps)
  - shows estimated ground only within `revealDistance()` of a reading, and
    fades it by chamfer distance
  - blurs for display and colours on a −25…+25 cm scale anchored on the
    client's bands
  - renders the result as an image overlay
- The UI follows the "Soil Level Map UI Redesign" reference. It uses a light
  theme, Public Sans, and floating map cards.
- Base maps:
  - Esri World Imagery with Esri reference labels, capped at native z18
    because rural tiles stop there
  - OpenStreetMap
- Readings more than 1 s apart count as a dropout. By default only RTK fixed
  (`q = 4`) readings are used.
