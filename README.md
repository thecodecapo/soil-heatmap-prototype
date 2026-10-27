# Soil level heatmap prototype

Streams a GNSS sensor log line by line and builds a live heatmap of soil height
over the field.

## Run

    npm start            # http://localhost:3000

pick one sensor log in the UI and press **Start**.

- **Replay** plays the file back at its recorded timing (1×, 5×, 20×, max).
- **Live (tail file)** follows a file that is still being written, like `tail -f`.

## How it works

- `server.js` (Node, no dependencies) finds `$GPGGA` sentences in each line
  (timestamp prefixes and other sentences such as `$PTNL,PJK` are ignored) and
  pushes `{time, lat, lon, height, quality, sats, hdop}` to the browser over
  Server-Sent Events.
- `public/app.js` projects lat/lon into local metres around the first fix,
  averages height into grid cells (default 0.5 m), and fills between cells with
  inverse-distance weighting. Ground more than ~2.5 cells from any reading is
  left blank.
- Colour = height relative to a reference level (field mean by default, or a
  value you type in). Green = lower / less soil, red = higher / more soil.

## Assumptions to confirm with the client

- Soil level = GGA altitude (field 9) of the antenna. Any fixed antenna/blade
  offset cancels out because the map is relative.
- Only fixes with quality > 0 are used; RTK fixed (4) is what the samples contain.
