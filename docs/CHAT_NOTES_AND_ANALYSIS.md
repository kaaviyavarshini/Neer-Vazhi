# Neer Vazhi (நீர் வழி) — Complete Project Analysis, Data Guide, README Audit & Learning Prompt

This document captures the full technical review, dataset acquisition guide, `README.md` audit, curated references, and learning prompt compiled for **Neer Vazhi**.

## Contents

1. [Project Analysis & Evaluation](#1-project-analysis--evaluation)
2. [Real-World Datasets Needed & How to Get Them](#2-real-world-datasets-needed--how-to-get-them)
3. [README.md Audit & Documentation Updates](#3-readmemd-audit--documentation-updates)
4. [ChatGPT Learning Prompt](#4-chatgpt-learning-prompt)
5. [References](#5-references)

---

## 1. Project Analysis & Evaluation

### What the Project Does

**Neer Vazhi** is a browser-based 3D terrain and monsoon rainwater-pooling visualiser for Chennai's **OMR corridor and Pallikaranai marsh basin** (`12.89–12.99 °N`, `80.19–80.27 °E`). It combines an offline Python GIS preprocessing pipeline with two interactive 3D web frontends:

- **Offline Data Pipeline (`scripts/`):**
  - `fetch_dem.py` downloads the 30 m Copernicus GLO-30 Digital Elevation Model (`dem_COP30.tif`) from OpenTopography.
  - `fetch_roads.py` and `fetch_places.py` fetch roads, locality labels, wetland polygons, and 14 road-sign pins from OpenStreetMap via Overpass.
  - `fetch_rain.py` downloads hourly Open-Meteo ERA5 reanalysis rainfall for two historical storms: **Cyclone Michaung (Dec 2023, 257.7 mm / 120 h)** and **Chennai Floods (Nov–Dec 2015, 142.1 mm / 96 h)**.
  - `build_grid.py` resamples the DEM into a `289 × 369` 30 m grid (`grid.json`), applies a `3×3` median filter to soften rooftops/trees, and clips/densifies OSM roads and marsh geometry.
  - `build_validation.py` and `build_validation_zones.py` convert Greater Chennai Corporation (GCC) KML flood datasets into scoring-only ground truth (`validation.json` with 167 points, `validation_zones.json` from 7,453 polygons).
- **Main 3D City App (`web/google3d.html` + `web/js/main.js`):**
  - Built on **CesiumJS 1.117** + **Google Photorealistic 3D Tiles** (with automatic fallback to Esri World Imagery / OpenStreetMap in `viewer.js`).
  - Includes a **7-step guided `Replay tour`** (orbit → study box outline → flat DEM slab → 10× vertical exaggeration → 3,000 falling & D8-rolling raindrops → rising water pools → draped water, marshland, and depth-coloured roads).
  - Runs **two Web Worker water models**:
    - **Static mode (`pooling-core.js` + `pooling.worker.js`):** Priority-Flood depression filling (Barnes et al., 2014) + D8 steepest-descent catchment routing + bottom-up level-pool filling, conditioned with `1.0 m` road burning (`road-burn.js`).
    - **Time-step mode (`flow-core.js` + `flow.worker.js`):** Hourly explicit 4-neighbour water-surface flux routing (`60` sub-steps/hour) with 4 outlet cells at Okkiyam Madavu (`outletCells` in `config/area.json`) and a **Marsh full** toggle.
  - Adds live overlays & tooling: RainViewer past-2-hour radar (`radar.js`), 14 Open-Meteo live rain road signs (`place-signs.js`), tap-to-inspect Spot Card (`spot-card.js`), Google Street View side panel (`streetview.js`), local OSM search (`search.js`), Data connections health checker (`connections.js`), URL state sync (`shell.js`), and GCC reality-check validation rings (`validation.js`).
- **Keyless Story View (`web/story.html`):**
  - Standalone Three.js r160 terrain + roads + marsh + locality labels + static pooling at the `michaung_2023` total (**258 mm**, without road burning), requiring zero API keys.
- **Automated Tests:** Both `node web/test/pooling.test.mjs` (3 checks) and `node web/test/flow.test.mjs` (8/8 checks) pass.

### Key Pain Points

1. **Duplicate / Divergent Architecture (`web/` vs `public/` vs `lib/` vs `app/`):**
   - `CLAUDE.md` specifies plain HTML + ES modules with no framework, yet `package.json` uses Next.js 16 + React 19 where `app/page.js` and `app/story/page.js` embed a duplicated copy of `web/` inside `public/` via iframes (while `lib/` keeps older copies of JS modules).
   - `package.json`'s `"start"` script runs `next start -p 8765` (serving `public/`), whereas the zero-dependency static server for `web/` is `node server.js`. Furthermore, `write_config.py` and `make_config.py` only write `web/js/config.js`, leaving `public/js/config.js` unsynced on fresh clones.
2. **Hydrological & Validation Accuracy Limits (from `docs/scores.md`):**
   - Against 167 GCC waterlogging spots: **50%** hit rate for `michaung_2023` (avg depth error **37 cm**) and **44%** for `nov_dec_2015` (**31 cm**).
   - Against GCC flood-zone polygons: **34%** (`michaung_2023`) and **21%** (`nov_dec_2015`) of `Very High / High` cells flooded, with **14% / 10%** false alarms in `Very Low` zones.
   - `roadBurnM: 1.0` lifts point hits (`37% → 50%`) but slightly lowers High-zone capture (`36% → 34%`) and inflates reported flooded road km (`~65 km → ~155 km`).
3. **Physics Simplifications & Mode Mismatches:**
   - **DSM ≠ Bare Earth:** Copernicus GLO-30 is a surface model (buildings/trees at 30 m), creating artificial dams/hollows.
   - **Static vs. Time-step mismatch:** `pooling.js` applies `burnRoads`, whereas `runFlowSimulation()` in `main.js` sends unburned `terrainGrid.heights` to `flow.worker.js` (and `compute_scores.mjs` also omits road burning).
   - **Time-step scheme bias (`flow-core.js`):** Row-major in-place updates introduce South/East directional bias; `ALPHA = 0.25` is heuristic rather than Manning's $n$ + CFL physics; `outletCells` uses hardcoded flat indices; `outletCapacityM3h: null` is unwired.
   - **Unwired / Stale items:** `exaggeration` in `config/area.json` is ignored by `terrain.js`; `scripts/validate_gcc.py` and `web/index.html` are legacy remnants.
4. **Open-Source Friction:**
   - Google Photorealistic 3D Tiles, Street View, and Geocoding require a billed Google Cloud project, and Map Tiles policies forbid caching or deriving data from tiles.
   - A 39.8 MB KML (`data/validation/chennai_flood_inundation_zones.kml`) is tracked in git, OpenCity dataset licences in `data/SOURCES.md` are marked *Not recorded*, and no root `LICENSE` file exists yet.

### How to Make It a Real-World Open-Source Project

1. **Unify the Repo:** Choose one canonical architecture—either pure static ESM in `web/` (free hosting on GitHub Pages / Cloudflare Pages) and remove duplicate `app/`, `public/`, and `lib/` trees, or migrate cleanly to a single bundled app without iframe duplication.
2. **Make It 100% Keyless by Default:** Keep Google 3D Tiles as an optional Bring-Your-Own-Key enhancement, and upgrade `story.html` or add a **MapLibre GL JS** + OSM 3D extruded buildings view so contributors never hit a billing wall.
3. **Generalise Beyond One Bounding Box:** Resolve outlet cells from `(lon, lat)` instead of flat array indices so contributors can run the pipeline for any city bbox in `config/area.json`.
4. **Open-Source Hygiene:** Move the 40 MB KML out of git (add a fetch script + `.gitignore`), verify OpenCity redistribution licences, add a root MIT `LICENSE` and `CONTRIBUTING.md`, and run `pooling.test.mjs`, `flow.test.mjs`, and `score_presets.mjs` in GitHub Actions CI.

### Benefits of the Project

- **Commuters & Residents:** Intuitive 3D view of low-lying OMR/Pallikaranai basins paired with live RainViewer radar, Open-Meteo rain pins, and Street View checks.
- **Civic & Urban Planning Communities:** Transparent open-data pipeline demonstrating how terrain alone compares to GCC records and why drainage / Okkiyam Madavu outlets matter.
- **Developers & Students:** Practical reference combining Python raster/vector GIS, browser Web Worker physics (`Float32Array`, Min-Heap Priority-Flood), CesiumJS, and Three.js.
- **Real Estate Due Diligence (Once Upgraded):** Foundation for an independent, transparent flood-risk screening check before buying or renting.

### Can Someone Refer to It Before Buying Property?

> [!WARNING]
> **Not reliably right now.** With a **44–50%** known-spot hit rate, **21–34%** High-zone capture, **10–14%** false alarms in Very Low zones, 30 m rooftop DSM artifacts, single-point reanalysis rainfall, and zero stormwater drains, buyers face both false confidence and false alarms.

To make it usable as a **preliminary flood-risk screening tool**, you need to:

1. **Swap DSM for Bare-Earth DTM:** Use **FABDEM** (forest & buildings removed) or local LiDAR/survey elevation.
2. **Upgrade Drainage & Hydrodynamics:** Incorporate GCC stormwater drains, Buckingham Canal / Okkiyam Madavu capacity, and tidal tailwater; replace the heuristic loop in `flow-core.js` with a double-buffered local-inertial / diffusive wave solver (e.g., **Deltares SFINCS** or **LISFLOOD-FP**) using **Manning's $n$**, **SCS-CN infiltration** (via **ESA WorldCover 10 m**), and **Least-Cost Depression Breaching**.
3. **Model Design Storms & Return Periods:** Simulate **1-in-10, 1-in-50, and 1-in-100 year** IDF rainfall scenarios and calibrated IMD/GCC gauge peaks alongside reanalysis archives.
4. **Add a Parcel-Level Risk Scorecard:** For any clicked address/pin, show bare-earth elevation vs. nearest main road elevation, modelled depth uncertainty bands across return periods + *marsh-full* tailwater, proximity to Pallikaranai wetland/CMDA restricted zones and historical GCC CFLOWS tiers, and a physical site-inspection checklist (plinth height, street drain connectivity, basement drainage).

### Project Rating

**Overall:** **7.0 / 10** as an engineering prototype & visualiser — **3.5 / 10** for property-buying decisions.

| Dimension | Score | Assessment |
|---|---:|---|
| **Storytelling, UI & 3D Graphics** | **8.5 / 10** | Strong 7-step Cesium tour, keyless Three.js view, road signs, Street View panel, boot-guard error handling, and batched primitives. |
| **Scientific Honesty & Provenance** | **8.5 / 10** | Rigorous `data/SOURCES.md`, strict validation-vs-input separation, and transparent reporting of low hit rates in `docs/scores.md`. |
| **Hydrology & Flood Accuracy** | **5.5 / 10** | Clean Priority-Flood/D8 core, but DSM rooftop artifacts, missing drains/infiltration, uncalibrated `flow-core.js`, and 21–50% scores limit predictive use. |
| **Code Architecture & OSS Readiness** | **5.5 / 10** | Clean modular ES code in `web/js/`, but duplicated `web/`/`public/`/`lib/` trees, Next.js iframe drift, 40 MB KML in git, and paid Google key friction. |

### Why Take Up This Project

1. **High-Impact Local Problem:** Urban flooding across Chennai (OMR, Pallikaranai, Velachery) directly impacts residents, renters, and homebuyers every northeast monsoon.
2. **Standout Engineering Portfolio:** Bridges Python GIS (`rasterio`/`scipy`), numerical simulation in browser Web Workers, 3D WebGL (CesiumJS/Three.js), and empirical validation.
3. **Gateway to Climate-Tech & GeoAI:** Natural path into climate resilience, GovTech, InsurTech, PropTech, and GeoAI flood surrogates.

### Core Concepts to Learn (5 Pillars)

1. **Geodesy & GIS:** CRS (`EPSG:4326` vs UTM `EPSG:32644`), Vertical Datums (WGS84 Ellipsoid vs `EGM2008` Geoid, ~−85 m offset in Chennai), DSM vs. DTM, raster resampling & vector clipping.
2. **Hydrology & Hydraulics:** Priority-Flood, Least-Cost Depression Breaching, D8 vs. $D_\infty$ routing, HAND (Height Above Nearest Drainage), TWI (Topographic Wetness Index), SCS-CN runoff/infiltration, 2D Shallow-Water (Saint-Venant) / Local Inertial equations, Manning's $n$, CFL stability, IDF design storms, 1D–2D drain coupling.
3. **Spatial Validation:** Flood confusion matrix, Critical Success Index (CSI/IoU), False Alarm Ratio, RMSE/MAE, held-out calibration vs. overfitting, uncertainty bands.
4. **3D Browser Engineering:** Batched WebGL primitives (`GroundPrimitive`, `BufferGeometry`), Web Workers + Transferable `Float32Array`s, zero-allocation animation loops, MapLibre GL JS / CesiumJS / Three.js.
5. **GeoAI / Surrogate ML (Optional):** Feature engineering (HAND, TWI, slope, imperviousness) with XGBoost/Random Forest, or U-Net/GNN fast surrogates trained on offline SFINCS/LISFLOOD-FP simulations.

---

## 2. Real-World Datasets Needed & How to Get Them

### Tier 1 — Highest Immediate Impact (Free & Downloadable Today)

1. **Bare-Earth Terrain (DTM) — FABDEM V1-2:**
   - Replaces Copernicus GLO-30 DSM (removes forest & building height bias at ~30 m).
   - **Download:** University of Bristol repository (`https://data.bris.ac.uk/data/dataset/s5hqmjcdj8yo2ibzi9b4ew3sn`, DOI `10.5523/bris.s5hqmjcdj8yo2ibzi9b4ew3sn`, `CC BY-NC-SA 4.0`). Download only the Chennai tile (`12°–13° N, 80°–81° E`).
   - **Integration:** Run `python scripts/build_grid.py --dem data/raw/<fabdem_tile>.tif` and re-score with `node scripts/score_presets.mjs`.
2. **Chennai Stormwater Drains (SWD), Canals & Culverts:**
   - **GCC SWD GIS Network:** `https://github.com/reclaimchennai/chennai-swd` (GeoJSON, GeoPackage, KML), official GCC SWD portal (`https://stormwaterdrain.chennaicorporation.gov.in/`), and OpenCity Chennai (`https://data.opencity.in`).
   - **OpenStreetMap Waterways & Culverts:** Extend `scripts/fetch_roads.py` Overpass query to also fetch `way["waterway"~"canal|drain|ditch|river|stream"]`, `way["natural"="water"]`, `relation["natural"="water"]`, `way["tunnel"="culvert"]`, and `way["bridge"="yes"]`.
3. **Land Cover, Imperviousness & Building Footprints:**
   - **ESA WorldCover 10 m (v200 / 2021):** `https://esa-worldcover.org`, AWS Open Data COGs (`s3://esa-worldcover-s1` / `s3://esa-worldcover-s2`), or Google Earth Engine (`ESA/ESA_WorldCover_v200`). Used to assign per-cell Manning's $n$ and SCS Curve Number instead of uniform `0.8`.
   - **Google Open Buildings v3:** `https://research.google.com/open-buildings/` or cloud-native GeoParquet mirrors on `https://source.coop/` (read with `geopandas.read_parquet()`).

### Tier 2 — Rainfall & Coastal Boundary Conditions

4. **High-Resolution & Local Rainfall:**
   - **NASA GPM IMERG V07 (`0.1° ≈ 10 km`, half-hourly):** Free account at `https://urs.earthdata.nasa.gov/`, install `pip install earthaccess xarray h5netcdf`, fetch `GPM_3IMERGHH` (half-hourly) or `GPM_3IMERGDF` (daily) for `2023-12-02..06` and `2015-11-30..12-03`.
   - **IMD Gridded Daily Rainfall (`0.25°`):** Install `pip install imdlib` and run `imd.load('rain', 2015, 2023)` sliced to Chennai (`12.94° N, 80.23° E`).
   - **IMD Operational API & AWS/ARG:** `https://api.imd.gov.in/` (public endpoints) and `http://aws.imd.gov.in` (raw ARG station logs require institutional access; RMC Chennai daily station bulletins provide public gauge totals).
5. **Sea Level & Tide Gauge Tailwater (Buckingham Canal / Muttukadu Backwater):**
   - **IOC Sea Level Monitoring:** `https://www.ioc-sealevelmonitoring.org` — Chennai station code **`chenn`**.
   - **PSMSL Historical Sea Level:** `https://psmsl.org` — Chennai / Madras Station ID **205**.
   - **INCOIS:** `https://incois.gov.in` — Indian coastal tide gauge & storm surge portal.

### Tier 3 — Validation & Property-Buyer Overlays (Scoring / Display Only)

6. **Satellite-Observed Flood Extents (Cyclone Michaung & 2015):**
   - **ISRO NRSC Bhuvan:** `https://bhuvan.nrsc.gov.in/`
   - **Humanitarian Data Exchange (HDX):** `https://data.humdata.org/`
   - **DIY Sentinel-1 SAR in Google Earth Engine:** Compare pre-event (late Nov 2023) vs. peak storm (Dec 4–5, 2023) Sentinel-1 GRD backscatter to export a 10 m flood mask.
7. **Zoning, Wards, Return-Period Maps & Wetland Buffers:**
   - **OpenCity Chennai:** `https://data.opencity.in` (CFLOWS hazard zones, 5/10/25/50/100/200-year return-period layers, 2015 hotspots; also verify and record exact licences for the 3 KMLs in `data/SOURCES.md`).
   - **CMDA Master Plan Land Use:** `https://cmdachennai.gov.in/LUMaps/Index` (Pallikaranai Swamp restricted zones & catchments).
   - **Data{Meet} Chennai Boundaries:** `https://github.com/datameet/Municipal_Spatial_Data` (`Wards.geojson`, `Zones.geojson`).
   - **TNGIS:** `https://tngis.tn.gov.in`.

### Hard / Paid / Restricted Data & Workarounds

| Data | Reality in Chennai | Practical Workaround |
|---|---|---|
| **Sub-meter Airborne LiDAR DTM** | Held by GCC / Survey of India / research groups; not publicly downloadable | Start with **FABDEM (30 m)** + road/canal conditioning + **Google Open Buildings** footprints |
| **Pipe Invert Elevations & Pump Capacities** | Engineering CAD drawings inside GCC SWD department | Use `reclaimchennai/chennai-swd` lines + standard drain size classes documented as assumptions in `config/area.json` |
| **Individual Building Plinth Heights** | Not in any public dataset | Compare bare-earth vs. street elevation + provide a buyer site-visit checklist + use the built-in Street View panel |

### Recommended 5-Step Integration Order

1. Swap in **FABDEM V1-2** → re-run `build_grid.py --dem ...` & `score_presets.mjs`.
2. Add **ESA WorldCover 10 m** → replace constant `runoffCoeff: 0.8` with per-cell runoff & Manning's $n$.
3. Add **`reclaimchennai/chennai-swd` + OSM waterways/culverts** → model real drainage channels & outlets.
4. Add **NASA GPM IMERG (`GPM_3IMERGHH`)** → replace single-point ERA5 presets with spatially varying half-hourly rainfall.
5. Overlay **CMDA / OpenCity CFLOWS return-period layers** + **Sentinel-1 SAR** as validation and buyer-reference layers.

---

## 3. `README.md` Audit & Documentation Updates

Using the `github/awesome-copilot` `create-readme` skill (`SKILL.md`), the original `README.md` was audited line-by-line against the codebase:

### What Was True
- Study bbox (`12.89–12.99 °N, 80.19–80.27 °E`), `289 × 369` 30 m grid, `3×3` median filter, Copernicus GLO-30 DEM, OSM roads/labels/marsh, Open-Meteo ERA5 presets (`michaung_2023` = 257.7 mm / 120 h, `nov_dec_2015` = 142.1 mm / 96 h).
- All 7 guided-tour captions in `web/js/main.js`.
- Road depth colour bands (`15–30 cm` yellow, `30–60 cm` orange, `> 60 cm` red) and water display thresholds (`> 5 cm` slab, `> 8 cm` draped).
- Core limitations (not an engineering model, no drains/pumps, uniform `0.8` runoff, 30 m DSM surface bias, coarse ERA5 rain, separate height datums).
- `exaggeration` in `config/area.json` remains unwired; `npm test` runs `node web/test/pooling.test.mjs`.

### What Was False, Outdated, or Misleading (Now Fixed)
1. **Disclaimer claimed no time dimension and no validation** — both exist (`Mode: Time-step` in `flow-core.js`/`flow.worker.js`, and GCC validation in `validation.js`/`docs/scores.md`).
2. **Wrong UI layout & button labels** — Rain & Flood controls are in the **left** panel and Layers are **top-right**; buttons are `Replay tour`, `Mode: Static`/`Mode: Time-step`, `Flood water`, `Flooded roads`, `Known spots` (not `REPLAY`, `COLLECTS`, `ROADS`, `VALIDATE`); search, Spot Card, place signs, RainViewer radar, Street View, Data connections, URL sync, and `+`/`-` zoom were missing.
3. **Wrong `story.html` rainfall** — claimed `150 mm`, actually uses `michaung_2023` (**258 mm**, without road burning).
4. **Inaccurate static water model description** — `pooling-core.js` caps full basins at their spill surface without cascading surplus downstream, and the README omitted `1.0 m` road burning (`road-burn.js`).
5. **Outdated validation scores** — claimed `32–44%`, actual `docs/scores.md` scores are **50% / 44%** on spots (37 cm / 31 cm depth error) and **34% / 21%** on High/Very High flood zones (14% / 10% Very Low false alarms).
6. **Broken `npm start` Quick Start** — `package.json` maps `"start"` to `next start -p 8765` (serving `public/`), not `server.js` (which serves `web/` via `node server.js` with port fallback). Also `write_config.py` writes only to `web/`, not `public/`.
7. **Incomplete Google Cloud API restrictions** — allowing only Map Tiles API breaks Street View (`Maps JavaScript API`) and Google road naming (`Geocoding API`).
8. **Outdated fonts** — `web/` loads `DM Mono`, `Instrument Serif`, and `Noto Serif Tamil` (`Oswald`/`Fira Code` are only in `app/layout.js`).
9. **Stale Project Structure, Config & Roadmap** — `data/validation/` holds 3 KMLs (not empty); `app/`, `public/`, `lib/`, `data/SOURCES.md`, `docs/scores.*`, `compute_scores.mjs`, `flow-*.js`, `flow.test.mjs`, and 7 newer `config/area.json` fields were missing.

### Documentation Deliverables Applied
- Updated `README.md` (preserving `# Neer Vazhi (நீர் வழி) — OMR Floods` and both screenshots `docs/google3d.png` and `docs/story.png`, applying GFM admonitions and removing standalone `LICENSE` and internal GIF-recording TODO sections).
- Created `docs/SETUP.md` covering zero-key start, full Google Cloud API setup, Next.js wrapper setup, data rebuilds, tests, and troubleshooting.
- Created `docs/RESOURCES_AND_ROADMAP.md` with the 5-pillar concept map, curated datasets/tools/papers, and open-source/property-buyer upgrade roadmap.

---

## 4. ChatGPT Learning Prompt

Copy and paste the prompt below into ChatGPT to learn all core concepts step-by-step:

```text
Act as a senior computational hydrologist, GIS engineer, and 3D WebGL architect. I am building and upgrading an open-source urban flood visualisation and risk-screening project (Neer Vazhi — OMR & Pallikaranai marsh, Chennai) using Python (rasterio, numpy, scipy), JavaScript (Web Workers, Float32Arrays, CesiumJS, Three.js / MapLibre GL JS), and real GIS datasets (DEMs, OpenStreetMap, rainfall archives, and municipal flood records).

Design a structured, hands-on 6-module learning curriculum for me—analogous to learning Regression, SVMs, and RL in AI—covering the exact concepts I need to master:
1. Geodesy & GIS Foundations: EPSG:4326 vs UTM metric projections, Ellipsoid vs EGM2008 Geoid vertical datums, DSM (Copernicus GLO-30) vs Bare-Earth DTM (FABDEM), raster resampling, and vector-to-raster burning/breaching.
2. Terrain Hydrology Algorithms: Priority-Flood depression filling (Barnes et al. 2014), Least-Cost Depression Breaching, D8 vs D-Infinity flow routing, HAND (Height Above Nearest Drainage), and TWI (Topographic Wetness Index).
3. Physical Flood Modelling & Hydraulics: Runoff coefficient vs SCS Curve Number (infiltration), 2D Shallow-Water (Saint-Venant) & Local Inertial equations, Manning's roughness n, CFL time-step stability, 1D stormwater drain coupling, and Intensity-Duration-Frequency (IDF) design storms (10/50/100-year return periods).
4. Model Calibration & Spatial Validation: Hit rate/Recall, False Alarm Ratio, Critical Success Index (CSI/IoU), depth RMSE/MAE, avoiding parameter leakage/overfitting, and communicating uncertainty ranges to non-technical users (like homebuyers).
5. High-Performance Browser Simulation & 3D Rendering: Zero-allocation simulation loops in Web Workers with Transferable TypedArrays, avoiding Gauss-Seidel directional bias in grid solvers, and rendering thousands of flooded cells/roads smoothly in CesiumJS or MapLibre GL JS.
6. GeoAI Hybrid Acceleration (Bonus): Using Random Forest / XGBoost or U-Net surrogates trained on offline SFINCS / LISFLOOD-FP hydrodynamic runs for instant browser flood screening.

Teaching rules for this session:
- Start with Module 1 only, wait for my response before moving on.
- For each concept: explain the intuition first, give the exact core math/equation, show a tiny 15–25 line Python or JavaScript code snippet (using simple NumPy or Float32Array grids), and point out common real-world pitfalls (like flat-marsh routing bugs or DSM rooftop dams).
- End every module with 2 short practical debugging/design exercises for me to solve before advancing.
```

---

## 5. References

### Project Files & Documentation

- [README.md](../README.md) — Updated project overview, architecture, validation summary, config, and credits
- [docs/SETUP.md](SETUP.md) — Complete local setup, API keys, Next.js wrapper, data rebuilds, tests, and troubleshooting
- [docs/RESOURCES_AND_ROADMAP.md](RESOURCES_AND_ROADMAP.md) — 5-pillar concept map, hydrology tools, and upgrade roadmap
- [docs/scores.md](scores.md) & [docs/scores.json](scores.json) — GCC reality-check scores and static vs. time-step comparison
- [data/SOURCES.md](../data/SOURCES.md) — Dataset provenance ledger
- [config/area.json](../config/area.json) — Study bbox, hydrology parameters, pins, and assumption notes
- [CLAUDE.md](../CLAUDE.md) — Repository conventions and Phase 2 data rules
- [package.json](../package.json) & [server.js](../server.js) — Next.js scripts and zero-dependency Node static server
- Core pipeline & simulation modules:
  - [scripts/build_grid.py](../scripts/build_grid.py), [scripts/fetch_roads.py](../scripts/fetch_roads.py), [scripts/score_presets.mjs](../scripts/score_presets.mjs), [scripts/compute_scores.mjs](../scripts/compute_scores.mjs)
  - [web/google3d.html](../web/google3d.html), [web/story.html](../web/story.html), [web/js/main.js](../web/js/main.js), [web/js/pooling-core.js](../web/js/pooling-core.js), [web/js/flow-core.js](../web/js/flow-core.js), [web/js/road-burn.js](../web/js/road-burn.js), [web/js/validation.js](../web/js/validation.js)

### External Datasets, Tools, Papers & Skills

- **FABDEM V1-2 (Bare-Earth 30 m DTM):** <https://data.bris.ac.uk/data/dataset/s5hqmjcdj8yo2ibzi9b4ew3sn> (DOI: <https://doi.org/10.5523/bris.s5hqmjcdj8yo2ibzi9b4ew3sn>)
- **Copernicus GLO-30 DEM (OpenTopography):** <https://portal.opentopography.org/datasetMetadata?otCollectionID=OT.032021.4326.1>
- **OpenCity Chennai (Flood zones, hotspots, SWD, CFLOWS):** <https://data.opencity.in>
- **Reclaim Chennai Stormwater Drain Network (GeoJSON/GPKG/KML):** <https://github.com/reclaimchennai/chennai-swd>
- **GCC Stormwater Drain Portal:** <https://stormwaterdrain.chennaicorporation.gov.in/>
- **CMDA Master Plan Land Use Maps:** <https://cmdachennai.gov.in/LUMaps/Index>
- **Data{Meet} Municipal Spatial Data (Chennai Wards/Zones):** <https://github.com/datameet/Municipal_Spatial_Data>
- **TNGIS (Tamil Nadu GIS):** <https://tngis.tn.gov.in>
- **ESA WorldCover 10 m:** <https://esa-worldcover.org>
- **Google Open Buildings v3:** <https://research.google.com/open-buildings/> & <https://source.coop/>
- **NASA Earthdata (GPM IMERG via `earthaccess`):** <https://urs.earthdata.nasa.gov/>
- **IMD Public API & AWS/ARG Portal:** <https://api.imd.gov.in/> & <http://aws.imd.gov.in>
- **IOC Sea Level Monitoring (Chennai station `chenn`):** <https://www.ioc-sealevelmonitoring.org>
- **PSMSL (Chennai / Madras Station ID 205):** <https://psmsl.org>
- **INCOIS:** <https://incois.gov.in>
- **ISRO NRSC Bhuvan & HDX:** <https://bhuvan.nrsc.gov.in/> & <https://data.humdata.org/>
- **Hydrology Engines:**
  - WhiteboxTools: <https://www.whiteboxgeo.com/>
  - Deltares SFINCS: <https://sfincs.readthedocs.io/> / <https://github.com/Deltares/SFINCS>
  - LISFLOOD-FP: <http://www.bristol.ac.uk/geography/research/hydrology/models/lisflood/> / <https://zenodo.org/record/12739461>
- **Key Papers:**
  - Barnes, R., Lehman, C., Mulla, D. (2014) — *Priority-Flood*: <https://doi.org/10.1016/j.cageo.2013.04.024>
  - Nobre, A. D., et al. (2011) — *Height Above the Nearest Drainage (HAND)*: <https://doi.org/10.1016/j.jhydrol.2011.03.051>
- **README Skill Used:** <https://github.com/github/awesome-copilot/blob/main/skills/create-readme/SKILL.md>
