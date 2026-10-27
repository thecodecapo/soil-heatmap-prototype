# Soil Level Heatmap: Prototype Overview

This prototype reads the GPS sensor log from the field machine as a live stream
and draws a colour map of the soil level while the machine drives. Green areas
are lower than average (less soil) and red areas are higher (more soil).

---

## 1. What you see on screen

| Element | Meaning |
|---|---|
| **White dot** | The machine (GPS antenna) right now. |
| **Thin dark line** | The path the machine has driven. Every point on it is a height measurement. |
| **Coloured area** | The soil level, built from those measurements. It grows as the machine drives. |
| **Blank area** | Ground the machine hasn't driven over yet, so its level is unknown. The map doesn't guess here. |
| **Side panel** | GPS quality, satellites, current height, height range, area covered, distance driven. |
| **Hover** | Shows the height at that spot and how far it is above or below the reference, in cm. |

### Colour scale

```
 green ──── light green ──── yellow ──── orange ──── red
 less soil                  reference                more soil
 (low, needs filling)       (field average)          (high, needs cutting)
```

By default the reference is the **average height of the field**. You can also
type in a **target level** to see how far each spot is from that target.

### How the dot moves

- **Dot moving:** the machine is driving and measuring new ground, and the map grows along its path.
- **Dot still:** the machine is stopped and keeps measuring the same spot, so nothing new is added.
- The dot's path shows how much of the field has been covered so far.

---

## 2. How it works

```
 Sensor log file  ──►  Server reads it line by line  ──►  Browser
 (GPS sentences)       and pushes each GPS reading         builds the map live
```

1. **Read.** The machine's log contains standard GPS messages. Each `$GPGGA`
   line gives a time, position (latitude/longitude) and height. Other line
   types are skipped for now.
2. **Stream.** The server sends each reading to the browser as it is read.
   There are two modes:
   - **Replay:** plays a recorded file back at its real speed (10 readings per
     second) or faster (5×, 20×, max).
   - **Live:** follows a file the machine is still writing, so the map updates
     in real time in the field.
3. **Map.** The field is split into small squares (0.5 m by default, adjustable).
   Each square takes the average height of the readings inside it. Gaps
   between nearby squares are smoothly filled in. Areas far from any reading
   stay blank.
4. **Colour.** Each square is coloured by how much higher or lower it is than
   the reference.

---

## 3. What the sample data shows

### `8.csv`: a real survey pass

| | |
|---|---|
| Duration | ~1.5 minutes (07:45:58 – 07:47:35 UTC) |
| Area covered | ~12 m × 12 m |
| Height range | −10.10 m to −9.69 m, a **~40 cm** difference across the area |
| GPS quality | RTK fixed (highest precision), 23–31 satellites |

The machine drives repeated loops over the area. This gives a clear heatmap
with distinct high and low zones.

### `sensor_data.txt`: machine coming to a stop

| | |
|---|---|
| Duration | ~5 seconds (09:01:31 – 09:01:37 UTC) |
| Movement | ~27 cm north-west, then stopped |
| Height range | −7.34 m to −7.27 m |

The machine was creeping to a halt. It measured essentially one spot, so this
file **can't produce a heatmap** by itself. It looks like a short excerpt.
**A longer recording would help.**

### How accurate is it?

- The GPS runs in **RTK fixed** mode, accurate to roughly **2 cm horizontally
  and 3–5 cm vertically**. The correction base station is about 12.6 km away.
- While the machine stood still, the height reading moved by about 5 cm.
  Differences **under ~5 cm** should therefore be treated as noise.
- The ~40 cm variation in `8.csv` is about 10 times larger than that, so it
  reflects **real differences in the ground**.

---

## 4. Questions for you

1. **Where is the GPS antenna mounted?** If it's fixed to the machine body, its
   height follows the ground. If it's on a blade or leveller that moves up and
   down, the readings show blade position, not soil level.
2. **Why do the two files differ by ~2.5 m in height?** They were recorded only
   about 1.5 m apart, but `sensor_data.txt` reads ~−7.3 m and `8.csv` reads
   ~−9.8 m. Was the antenna mounted at a different height, or was a different
   machine or setup used? We need to know before combining sessions in one map.
3. **Is there a target level?** If there's a design height for the field, we
   can colour the map as "cut X cm / fill Y cm" against it.
4. **What is the `$$$$,06,D_248,…` line?** It comes from another device on the
   machine. If it's a soil sensor reading, that may be the value to map
   instead of GPS height.
5. **Which coordinate system do the `$PTNL,PJK` lines use?** Their coordinates
   don't match plain metres, so we need to know the grid or projection.
6. **How will live data reach us?** For example a file on a laptop in the
   cabin, a serial/USB connection, a network stream, or upload after each run.

---

## 5. Possible next steps

- Ignore height changes under ~5 cm so noise doesn't show as colour.
- Show the volume of soil to cut or fill against a target level.
- Lay the heatmap over a satellite map of the field.
- Merge several runs or days into one field map.
- Connect directly to the machine's live data feed.
- Export the map as an image, PDF or GIS file.
