# Soil Level Heatmap: Prototype Overview

This prototype reads the GPS sensor log from the field machine as a live stream
and shows the soil level across the whole field as a **weather-map style
heatmap on a satellite map**. Blue is low, green is level and red is high.

**Version 4.** A redesigned interface, building on version 3 (feedback of
25–27/11/2026):
- A weather-map style view (smooth gradient over a real map), as in the MSN
  example you shared.
- Mock data driven in the **three movement patterns** you sketched.
- **Large sample data**: about 38,600 readings, roughly an hour of driving.
- **New in version 4:** a cleaner layout with playback controls (pause, rewind,
  drag along the run), a GPS status indicator, level distribution in hectares,
  and *Share* / *Export map* buttons.

---

## 1. What you see on screen

**Top bar**
- Field and run name, for example *Fields / Field A, Anand / Lanes with
  U-turns · 08:00 UTC*.
- **Share** copies a link that opens this exact run, at this moment.
- **Export map** downloads the heatmap as an image.

**Second bar**
- **Data source.**
- **Pattern**: Lanes, Zigzag or Z passes, for simulated data.
- **Mode**: *Replay* plays a recorded run with full playback controls. *Live*
  streams readings from the server in real time, as they would arrive from
  the machine.
- On the right: the **GPS status** (*RTK fixed · 32 satellites*, *RTK float ·
  filtered*, or *No GPS signal*) and the number of readings.

**Map**

| Element | Meaning |
|---|---|
| **Legend card** (top left) | Colour scale from −25 to +25 cm, with keys for measured, estimated and path. |
| **Coloured overlay** | Soil level compared with the reference. It **grows as the machine drives**: only ground near the path is shown. |
| **Strong vs faded colour** | Strong = measured (the machine drove there). Faded = estimated from nearby readings. |
| **Arrow** | The machine, pointing in its direction of travel. It turns grey when the GPS signal drops. |
| **Thin dark line** | The path driven. It breaks where the signal dropped out. |
| **▲ / ▼ pins** | The highest and deepest measured points. |
| **Hover card** | Height vs reference, band (with *cut* / *fill*), measured or estimated, elevation, and position in the field. |
| **Top right** | Satellite (with place and road names), Streets or None. Zoom in, zoom out, fit field. |

**Player** (bottom)
- Play / pause and **back 30 s**.
- Elapsed and total time.
- A **timeline you can click or drag** to jump through the run. Red ticks
  mark signal dropouts and amber spans mark low-quality GPS.
- Speeds of 1×, 5×, 20× and 50×.

**Side panel**
- Field size and run status.
- **Mapped** share of the field, number of readings, and the reference.
- **Level distribution**: the share and area (ha or m²) in each colour band.
- **Extremes**: the highest and deepest points, with their position.
- **Display settings**: Smooth or Bands colour; Mean, Median or Manual
  reference; the level band and outer limit; overlay opacity; switches for
  fading, the path, and RTK-only filtering.

### Colour scale (−25 to +25 cm)

```
 −25        −12        −5    0    +5        +12        +25 cm
 dark blue → light blue → ███ green ███ → amber → dark red
 low (fill)                level                high (cut)
```

- **Colour bands** (default) shows the five distinct bands from your earlier
  note, so each area's level can be read at a glance.
- **Smooth gradient** blends the colours like a weather map. It's useful for
  seeing gradual slopes.
- The green band (±5 cm) and the outer limit (±12 cm) can be changed live.
- The reference level is the field **mean (Σh / n)**, the **median**, or a
  **manual** target height.

---

## 2. Mock data: three movement patterns

Choose the data source **Field A · simulated**, then pick **Lanes**,
**Zigzag** or **Z passes**. Changing the pattern replays straight away.

All patterns drive over the **same simulated field** (196 × 134 m, 2.6 ha),
placed on real farmland near Anand. Because the ground is the same, you can
compare how each driving pattern affects the map.

| Movement pattern | How the machine drives | Readings | Driving time |
|---|---|---|---|
| Lanes with U-turns (∪∪∪) | Back and forth, 8 m apart, with U-turns at the ends | 12,154 | 21 min |
| Zigzag (VVV) | Diagonal legs sweeping across the field | 8,427 | 15 min |
| Z passes (Z) | Straight pass, diagonal return, next pass | 18,041 | 31 min |

**The simulated ground** includes:
- a **high mound** (north-west)
- a broad **high area** (south-east)
- the **deepest depression** (centre)
- a **low corner** (south-west)
- a shallow **channel**
- an old **bund (ridge)** running diagonally
- a gentle **slope**, as used for irrigation

**Realistic sensor behaviour** is built in:
- 10 readings per second, at about 9 km/h
- RTK GPS noise of about ±1.2 cm in height
- slight steering wobble
- **8 signal dropouts** of 2–8 seconds, and **3 short periods of lower-quality
  GPS**, which the app filters out

**What the comparison shows:** all three patterns find the same high and low
areas. **Lanes and Z-passes** give the cleanest map. **Zigzag** covers less
ground, so more of the map is estimated and shows as fainter streaks between
the legs.

The real recordings (`8.csv`, `sensor_data.txt`) are still available as data
sources. They have no pattern choice, because they show how the machine
actually drove.

---

## 3. How the map is built

1. **Grid.** The field is divided into small squares, 0.25–0.5 m depending on
   field size.
2. **Measured squares.** Each square the machine drove over gets the average
   height of its readings. These are never changed.
3. **Estimated squares.** Empty squares are filled using a
   **multi-resolution fill**:
   - The app makes coarser and coarser versions of the grid. At each step it
     merges 2 × 2 squares into one bigger square, averaging whatever
     measurements they contain, until the gaps disappear.
   - It then works back down to full detail. Each empty square takes a smooth
     value blended from the coarser level above it.
   - The result is an estimate that follows nearby measurements and changes
     smoothly over larger gaps.
4. **Smoothing.** A light blur gives the weather-map look. Hover values and
   statistics always use the unblurred numbers.
5. **Colour.** Each square's difference from the reference is coloured on the
   −25 to +25 cm scale. Estimated squares fade with distance from the nearest
   real reading.

It recalculates several times a second while data streams in, and stays fast
for large fields.

**Accuracy reminder:** RTK GPS is accurate to about **3–5 cm in height**, so
the ±5 cm green band also absorbs measurement noise.

---

## 4. Questions for you

1. **Green band width.** Is ±5 cm right?
2. **Reference.** Should the default be the mean or the median?
3. **Field boundary.** How will it be provided? For example corner
   coordinates, a KML/shapefile, or drawn in the app.
4. **Movement patterns.** Which pattern do your machines actually drive, and
   at what lane spacing? We can tune the mock data to match.
5. **Antenna mounting.** Is the antenna fixed to the machine, or on a blade
   that moves up and down?
6. **The `$$$$,06,D_248,…` line.** Which device sends it?
7. **Live data.** How will data reach the system in the field?

---

## 5. Possible next steps

- Cut/fill **volumes** (m³) against a target level.
- **Kriging** estimation with an uncertainty map.
- Draw or import the field boundary in the app.
- Merge several runs or days into one field map.
- Export as image, PDF or GIS file.
