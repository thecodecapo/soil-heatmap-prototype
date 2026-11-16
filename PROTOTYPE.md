# Soil Level Heatmap: Prototype Overview

This prototype reads the GPS sensor log from the field machine as a live stream
and colours the whole field by how high or low the soil is compared with the
field's average level. It covers the ground the machine drove over and
estimates the parts it hasn't reached yet.

**Version 2.** Updated after your feedback of 30/10/2026; section 2 shows how
each point was handled.

---

## 1. What you see on screen

| Element | Meaning |
|---|---|
| **White outline** | The field boundary, defined before the run (see 2.1). |
| **White dot** | The machine right now. |
| **Thin dark line** | The path driven. It breaks where data was missing. |
| **Solid colour** | **Measured:** the machine drove over this spot. |
| **Faded colour** | **Estimated:** no reading here. The value comes from the nearest readings, and the further away they are, the fainter it gets. |
| **▲ / ▼** | The **highest** and **deepest** measured points, with their height in cm above or below the reference. |
| **Legend %** | How much of the field falls in each colour band. |
| **Hover** | Height at that spot, cm above or below the reference, its band, and whether it was measured or estimated. |

### Colour bands (relative to the reference level)

| Colour | Meaning | Default range |
|---|---|---|
| Dark red | High | +12 cm and above (up to +25 and beyond) |
| Amber | Slightly high | +5 to +12 cm |
| Green | Level, at the centre reading | −5 to +5 cm |
| Light blue | Slightly low | −12 to −5 cm |
| Dark blue | Low | −12 cm and below (down to −25 and beyond) |

The **reference level** is the green centre. By default it is the field
average, **Σh / n** (the sum of all heights divided by their count). It can be
switched to the **median**, or to a **manual** target height.

Both band limits can be changed in the side panel (green width ±5 cm, outer
limit ±12 cm), and the map updates instantly.

---

## 2. How your feedback was handled

### 2.1 Field boundary is predefined; machine movement can be anything

- The field outline is loaded **before** the run starts, and the map always
  covers that whole area, whatever path the machine takes.
- For the demo we drew an **example boundary** around the sample run, with
  extra room on the east side to show the estimation working. It needs to be
  replaced with the real field corners.
- If no boundary is supplied, the prototype draws a dashed rectangle around
  the data as a fallback.

### 2.2 Estimating values where there is no data

Some ground has no readings, either because the machine hasn't driven there
or because the device couldn't be read. The prototype estimates those spots
with **Inverse Distance Weighting (IDW)**:

> The height at an unmeasured spot is the average of the **8 nearest
> readings**. Each reading counts more the closer it is (weight = 1 / distance²).

Why IDW for now:
- It's simple, fast and predictable, so the map can update live as data
  streams in.
- It never invents values higher or lower than anything actually measured.
- It's widely used in precision agriculture and surveying.

Safeguards:
- **Measured cells always show the real reading.** Estimation only fills
  gaps, so it never smooths away a real high or low point.
- Estimated areas are **faded** by distance from the nearest reading, so
  nobody mistakes a guess for a measurement. Hovering shows the exact
  distance. Fading can be turned off.
- The side panel shows the share of the field that was **measured**. In the
  sample, about 13% of the field was driven over and the rest is estimated.

**Recommended next step: Kriging.** This is the standard method in soil
science. It learns from the data how quickly the ground level changes with
distance, and it also gives an **uncertainty value** for every estimated spot,
for example "−8 cm ± 3 cm". It needs more computing, so it suits the final
map after a run rather than the live view.

### 2.3 Data may not arrive continuously or evenly

- The map is built from **where** readings were taken, not when, so pauses
  and uneven rates don't break it.
- A gap of more than 1 second between readings is counted, shown in the side
  panel, and the path line isn't drawn across it.
- If no data arrives for 2 seconds, a red **"No data for X s"** banner appears.
  The map stays on its last known state and continues when data returns.
- Low-quality GPS readings are rejected by default, and only **RTK fixed**
  readings are used. Rejected readings are counted. This can be relaxed in
  the settings.

### 2.4 Colour scheme: green = centre, blue = low, red = high

Implemented with the five bands above.

---

## 3. What the sample data shows (`8.csv`)

| | |
|---|---|
| Duration | ~1.5 minutes (07:45:58 – 07:47:35 UTC), 976 readings |
| Example field | ~275 m², of which ~13% was driven over |
| Reference (mean) | −9.856 m |
| Highest point | **+16.2 cm** (dark red) |
| Deepest point | **−24.4 cm** (dark blue) |
| Field share | 23% amber, 55% green, 16% light blue, 5% dark blue, <1% dark red |

**Accuracy:** the GPS works in RTK fixed mode, accurate to roughly **2 cm
horizontally and 3–5 cm vertically**. The default green band of ±5 cm
therefore also absorbs GPS noise. Anything inside it is effectively level.

`sensor_data.txt` is only 5 seconds of the machine coming to a stop, so it
shows as a single small green patch.

---

## 4. Questions for you

1. **Green band width.** Your sketch shows green around 0, but not exactly
   where amber and light blue start. We used **±5 cm**, matching the GPS
   accuracy. Is that right?
2. **Mean or median?** The note says both "median" and Σh / n. Both are
   available; which should be the default?
3. **Field boundary format.** How will the field outline be provided? For
   example corner coordinates, a KML/shapefile, or drawn on a map in the app.
4. **Antenna mounting.** Is the GPS antenna fixed to the machine, or on a
   blade or leveller that moves up and down?
5. **The `$$$$,06,D_248,…` line.** Which device sends it? If it's a soil
   sensor, it may be the value to map instead of GPS height.
6. **Live data connection.** How will data reach the system in the field? For
   example a file, a serial/USB connection, a network stream, or upload after
   each run.

---

## 5. Possible next steps

- Kriging estimation with an uncertainty map (see 2.2).
- Cut/fill **volumes** in m³ against a target level.
- Satellite map underneath the heatmap.
- Draw or import the field boundary in the app.
- Merge multiple runs or days into one field map.
- Export as image, PDF or GIS file.
