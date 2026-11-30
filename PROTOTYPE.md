# Soil Level Heatmap: Prototype Overview

This prototype reads the GPS sensor log from the field machine as a live stream
and shows the soil level across the whole field as a **weather-map style
heatmap on a satellite map**. Blue is low, green is level and red is high.

**Version 3.** Updated after your feedback of 25–27/11/2026:
- A weather-map style view (smooth gradient over a real map), as in the MSN
  example you shared.
- Mock data driven in the **three movement patterns** you sketched.
- **Large sample data**: about 38,600 readings, roughly an hour of driving.

---

## 1. What you see on screen

| Element | Meaning |
|---|---|
| **Satellite map** | The real location. Can be switched to a street map or turned off. |
| **Coloured overlay** | Soil level compared with the field reference, blended smoothly like a temperature map. |
| **White outline** | The field boundary, defined before the run. |
| **Arrow** | The machine, pointing in its direction of travel. |
| **Thin dark line** | The path driven. It breaks where the signal dropped out. |
| **Strong vs faded colour** | Strong = measured (the machine drove there). Faded = estimated from nearby readings. |
| **▲ / ▼** | The highest and deepest measured points, in cm above or below the reference. |
| **Hover** | Height, cm above or below the reference, and whether the spot was measured or estimated. |

### Colour scale (−25 to +25 cm)

```
 −25        −12        −5    0    +5        +12        +25 cm
 dark blue → light blue → ███ green ███ → amber → dark red
 low (fill)                level                high (cut)
```

- **Smooth gradient** (default) blends the colours like a weather map.
- **Colour bands** shows the five distinct bands from your earlier note.
- The green band (±5 cm) and the outer limit (±12 cm) can be changed live.
- The reference level is the field **mean (Σh / n)**, the **median**, or a
  **manual** target height.

---

## 2. Mock data: three movement patterns

Choose the data source **Field A (simulated)**, then pick a pattern from the
**Movement pattern** dropdown. Changing the pattern replays straight away.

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
