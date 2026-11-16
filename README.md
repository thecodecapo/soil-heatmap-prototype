# Soil level heatmap prototype

Streams a GNSS sensor log line by line and builds a live heatmap of soil height
over a predefined field. See [PROTOTYPE.md](PROTOTYPE.md) for the client-facing
explanation.

## Run

    npm start            # http://localhost:3000

Put sensor logs in `data/`, then pick one in the UI and press **Start**.

- **Replay** plays the file back at its recorded timing (1×, 5×, 20×, max).
- **Live (tail file)** follows a file that is still being written, like `tail -f`.

Shareable link that starts on its own: `/?file=8.csv&speed=5&autostart`

## Field boundary

For a log `data/<name>.<ext>`, the server serves `data/<name>.field.json`, or
falls back to `data/field.json`. Without either, the client draws a rectangle
around the data.

```json
{
  "name": "North plot",
  "boundary": [[22.527948, 72.919465], [22.528085, 72.919465], [22.528085, 72.919641]]
}
```

`boundary` is a polygon of `[lat, lon]` points in decimal degrees.

## How it works

- `server.js` (Node, no dependencies) finds `$GPGGA` sentences in each line
  (timestamp prefixes and other sentences such as `$PTNL,PJK` are ignored) and
  pushes `{t, lat, lon, h, q, sats, hdop}` to the browser over Server-Sent Events.
- `public/app.js`:
  - projects lat/lon into local metres
  - averages height into grid cells (default 0.5 m)
  - shows measured cells as-is
  - estimates the rest of the field with IDW from the 8 nearest cells
    (ring search over the cell grid)
  - colours everything in 5 bands relative to the mean, median or a manual
    reference
- Readings more than 1 s apart count as a gap. After 2 s without data a
  "No data" banner shows. By default only RTK fixed (`q = 4`) readings are used.
