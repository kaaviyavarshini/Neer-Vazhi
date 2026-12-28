# Neer Vazhi (நீர் வழி) — OMR Floods

**An interactive 3D browser visualisation of where monsoon rainwater pools along Chennai's Old Mahabalipuram Road (OMR) and the Pallikaranai marsh — rendered on Google Photorealistic 3D Tiles and a keyless Three.js terrain model.**

![OMR and Pallikaranai marsh in Google Photorealistic 3D, with modelled water pooling and flooded roads drawn on top](docs/google3d.png)

> [!IMPORTANT]
> **This is a visualisation, not an engineering flood model.** It models surface runoff and pooling over a 30 m radar surface elevation grid without Chennai's stormwater drain network or pumps. When scored against Greater Chennai Corporation (GCC) flood records in [docs/scores.md](docs/scores.md), the static model catches **44–50%** of known waterlogging spots and **21–34%** of High/Very High flood-zone cells. Do not use it for urban planning, property purchases, insurance, evacuation, or safety decisions. See [Validation & Limitations](#validation--limitations).

---

## What It Shows

Click **Replay tour** on the main page (`google3d.html`) to run a 7-step guided tour with kinetic captions:

| # | Caption on screen | What happens |
|:-:|---|---|
| 1 | *Old Mahabalipuram Road and Pallikaranai Marsh, Chennai.* | Slow orbit over the real 3D city. |
| 2 | *This box is our study area: OMR corridor and Pallikaranai basin.* | A white outline draws around the study box (`12.89–12.99 °N`, `80.19–80.27 °E`). |
| 3 | *Underneath is the land's real shape, mapped from space by radar.* | A flat elevation slab built from the Copernicus GLO-30 DEM fades in. |
| 4 | *Stretch it 10x and the dips appear.* | Vertical exaggeration animates smoothly to 10×. |
| 5 | *Let it rain. Every drop runs downhill.* | 3,000 drops fall and roll downhill along D8 steepest paths until they reach a hollow. |
| 6 | *Low ground fills first — monsoonal runoff pools into the marsh basin.* | Water rises in low-lying hollows on the terrain slab. |
| 7 | *Back on the real map, these arterial roads go under.* | The slab fades out; modelled water, the Pallikaranai wetland outline, and depth-coloured roads drape onto the 3D city. |

### Interactive Controls

- **Left panel (Flood reading & Rain controls):**
  - Live metric of **kilometres of road under more than 15 cm of water** (`15–30 cm` yellow, `30–60 cm` orange, `> 60 cm` red).
  - **Rain event** presets from `web/data/rain.json` plus a **Rainfall** slider (`0–500 mm`) and hourly precipitation bar chart.
  - **Replay tour** button and **Mode: Static / Mode: Time-step** toggle. In **Time-step** mode, an hourly slider, play/pause button, `Re-simulate` button, and **Marsh full (block Okkiyam outlet)** checkbox step through the storm hour by hour.
- **Top-right Layers panel:**
  - Toggle **Rain radar** (live past-2-hour RainViewer overlay with timeline), **Flood water**, **Flooded roads**, **Place signs** (14 OSM pins with Tamil/English labels and live Open-Meteo rain rates), **Known spots** (GCC validation rings and live score card), **Street View** (resizable side panel / mobile bottom sheet), and **Data connections** (live API health checks).
- **Search, Spot Card & Sharing:**
  - Local **place and road search** over OSM data (`labels.json`, `roads.json`) with no external geocoder required.
  - **Tap anywhere on the map** (or a road-sign pin) to open a Spot Card with the road name (Google Geocoding with OSM fallback), current Open-Meteo rain rate, 3-hour rain chance, coordinates, and quick **Open Street View** / **Zoom in here** actions.
  - Active layers and selected place sync to the URL (`?layers=...&place=...`; `#validate` opens Known spots on load).
- **Keyboard shortcuts:** `Esc` skips the tour to the final scene, `T` toggles the terrain slab, `W` toggles Flood water, `P` toggles Flooded roads, and `+` / `-` zoom the camera.

### Keyless Three.js Story View (`story.html`)

A standalone **keyless** page (`story.html`) built with Three.js requires no Google API key. It renders the terrain mesh, OSM roads, Pallikaranai marsh outline, locality labels, falling rain streaks, and static pooled water computed at the `michaung_2023` total (**258 mm**, without road burning).

![Stylised Three.js version: dark terrain model with roads, marsh, locality labels, falling rain and cyan pooled water](docs/story.png)

---

## How It Works

```mermaid
flowchart LR
    subgraph SRC["Data sources"]
        OT["OpenTopography<br/>Copernicus GLO-30 DEM"]
        OSM["OpenStreetMap<br/>Overpass API"]
        OM["Open-Meteo<br/>Archive & Forecast"]
        GCC["OpenCity / GCC<br/>Flood KMLs"]
        LIVE["Google 3D Tiles, Street View,<br/>Geocoding & RainViewer"]
    end

    subgraph PY["Python prep (scripts/)"]
        FD["fetch_dem.py"]
        FR["fetch_roads.py &<br/>fetch_places.py"]
        FM["fetch_rain.py"]
        BG["build_grid.py<br/>30 m grid, 3x3 median"]
        BV["build_validation*.py"]
        CFG["write_config.py"]
    end

    subgraph WD["web/data/ (served JSON)"]
        GJ["grid.json & area.json"]
        RJ["roads.json, labels.json,<br/>marsh.json, places.json"]
        RN["rain.json"]
        VJ["validation.json &<br/>validation_zones.json"]
    end

    subgraph BR["Browser (web/js/)"]
        VW["viewer.js & terrain.js<br/>Cesium + 10x slab"]
        RB["road-burn.js &<br/>pooling.worker.js<br/>Static Priority-Flood"]
        FW["flow.worker.js<br/>Time-step shallow water"]
        RD["roads.js & rain.js<br/>Draped flood + D8 drops"]
        VL["validation.js<br/>Known spots scoring"]
        OV["shell.js, radar.js, search.js,<br/>streetview.js, spot-card.js"]
        MN["main.js<br/>Controls & Replay tour"]
    end

    OT --> FD --> BG --> GJ
    OSM --> FR --> BG --> RJ
    OM --> FM --> RN
    GCC --> BV --> VJ
    CFG -. "API key" .-> VW
    LIVE --> VW
    LIVE --> OV
    GJ --> VW & RB & FW
    RJ --> RB & RD & OV
    RN --> MN
    VJ --> VL
    RB --> RD & VL
    FW --> RD
    VW & RD & VL & OV --> MN
```

### The Two Water Models

Both models run off the main thread in Web Workers (`Float32Array` grids):

1. **Static Mode (default — `pooling-core.js` + `pooling.worker.js`):**
   - **Terrain & road burn:** Starts from the `289 × 369` 30 m `3×3` median-filtered DEM (`grid.json`). On `google3d.html`, `road-burn.js` lowers OSM road cells by `roadBurnM` (`1.0 m`) so water channels along streets rather than getting trapped behind rooftop bumps.
   - **Priority-Flood:** Finds every cell's depression spill elevation (`filled[i]`) using a binary Min-Heap (Barnes et al., 2014), treating grid boundaries as outlets.
   - **D8 catchment routing & level-pool filling:** Each cell generates `rainfall (mm) / 1000 × runoffCoeff (0.8) × cell area` of water, routed along D8 steepest descent into connected depressions. Each basin fills horizontally from its lowest cell upward via binary search; once full, depth caps at the basin's spill level (excess volume does not cascade downstream into further basins).
2. **Time-Step Mode (`flow-core.js` + `flow.worker.js`):**
   - Steps through the selected preset's hourly rainfall series (`60` sub-steps per hour) using an explicit 4-neighbour water-surface flux rule on the unburned DEM heights.
   - Drains freely through 4 cells representing the **Okkiyam Madavu** outlet channel to Buckingham Canal (`outletCells` in `config/area.json`), unless **Marsh full (block Okkiyam outlet)** is checked.
   - Streams hourly depth snapshots back to the draped water and road layers (downsampling to every 2nd hour if snapshots exceed 50 MB).

Cells deeper than `5 cm` are rendered on the slab (`pooling.js`), cells deeper than `8 cm` are draped on the 3D map (`roads.js`), and road segments whose midpoint exceeds `15 cm` are coloured and summed into the flooded-kilometre readout.

---

## Validation & Limitations

The **Known spots** layer (`validation.js`) and `node scripts/score_presets.mjs` score the static model against **167 GCC waterlogging/inundation points** and **7,453 rasterised GCC flood-zone polygons** inside the study box. Validation datasets are strictly for scoring and never feed the water model.

### Current Reality-Check Scores ([docs/scores.md](docs/scores.md))

| Rain preset (Open-Meteo ERA5) | Total rain | Spot hits (of 167) | Spot hit rate | Avg depth error (71 pts) | Very High/High zones flooded | Very Low zones flooded |
|---|---:|---:|---:|---:|---:|---:|
| **Cyclone Michaung (Dec 2023)** | 257.7 mm (120 h) | 84 | 50% | 37 cm | 34% | 14% |
| **Chennai Floods (Nov–Dec 2015)** | 142.1 mm (96 h) | 73 | 44% | 31 cm | 21% | 10% |

### Key Limitations

- **No stormwater drains, culverts, canals, or pumps:** Chennai's drainage infrastructure is not modelled (aside from the 4-cell Okkiyam Madavu sink in time-step mode).
- **30 m surface model (DSM), not bare earth (DTM):** Copernicus GLO-30 includes rooftops, flyovers, and tree canopy. The `3×3` median filter and `1.0 m` road burn soften this, but road burning is a trade-off: it lifts road-point hits (`37% → 50%`) while slightly lowering flood-zone recall (`36% → 34%`) and increasing reported flooded road length.
- **Static vs. Time-step differences:** Static mode applies `roadBurnM: 1.0` and caps full basins at their spill height; time-step mode currently runs on unburned terrain heights with a simplified explicit flux scheme and uncalibrated outlet capacity (`outletCapacityM3h: null`).
- **Uniform runoff (`0.8`):** No spatially varying land cover, soil infiltration, evaporation, or tidal backwater.
- **Coarse reanalysis rainfall:** Open-Meteo ERA5 presets average over ~11–25 km cells at a single centre point (`12.94 °N, 80.23 °E`), under-recording intense localised cloudbursts.
- **Separate 3D height sources:** Flood depths come from the `EGM2008` DEM, while buildings underneath come from Google Photorealistic 3D Tiles (WGS84 ellipsoid), so exact alignment is not guaranteed.

---

## Quick Start

Prepared data is already committed in `web/data/`. To launch immediately with **zero API keys and no `npm install`**:

```bash
# Node.js (auto port fallback starting at 8765):
node server.js

# Or Python 3 standard library only:
python scripts/serve.py
```

Open:

- **Main 3D page:** <http://localhost:8765/google3d.html> *(falls back to Esri satellite imagery if no Google key is configured)*
- **Keyless Three.js story page:** <http://localhost:8765/story.html>

> [!TIP]
> For **full setup instructions**—including `.env` / Google Cloud API setup (Map Tiles, Street View, Geocoding), running the Next.js wrapper (`npm run dev` / `npm run build && npm start`), rebuilding datasets from scratch, running unit tests (`npm test` and `node web/test/flow.test.mjs`), and troubleshooting—see **[docs/SETUP.md](docs/SETUP.md)**.

---

## Configuration

Edit [config/area.json](config/area.json) and run `python scripts/write_config.py` to refresh the browser copy at `web/data/area.json` (and copy to `public/data/area.json` if using Next.js).

| Field | Default | Used by | Purpose |
|---|---:|---|---|
| `south`, `west`, `north`, `east` | `12.89`, `80.19`, `12.99`, `80.27` | Python scripts, browser | Study area bounds (WGS84 degrees). Also accepts a nested `bbox` object. |
| `cellSizeM` | `30` | `build_grid.py` | Grid cell size in metres (re-run `build_grid.py` to apply). |
| `drops` | `3000` | `main.js`, `rain.js` | Simultaneous raindrops animated during the Replay tour. |
| `runoffCoeff` | `0.8` | `main.js`, workers, scorers | Fraction of rainfall converted to runoff (`0–1`). |
| `roadBurnM` | `1.0` | `pooling.js`, `score_presets.mjs` | Metres terrain is lowered along OSM road cells in static mode (`0` disables). |
| `outletCells` | `[71284, 71285, 71573, 71574]` | `main.js`, `flow.worker.js` | Flat grid indices for the Okkiyam Madavu outlet in time-step mode. |
| `outletCapacityM3h` | `null` | *reserved* | Planned outlet capacity cap (not yet wired in `flow-core.js`). |
| `marshFull` | `false` | `main.js`, `flow.worker.js` | Default state for blocking the Okkiyam outlet in time-step mode. |
| `exaggeration` | `10` | *reserved* | Not yet wired—`terrain.js` currently uses constant `TARGET_EXAG = 10`. |
| `pinPlaces`, `pinSearchBox` | 14 South Chennai places | `fetch_places.py` | OSM queries for road-sign pin coordinates and Tamil names (display only). |
| `rainBands` | `[0.1, 2.5, 7.6, 50]` | `live-rain.js` | Rain-rate thresholds (mm/h) for live pin colour bands (display only). |

---

## Data Sources & Attribution

Full download dates, exact queries, and provenance notes live in [data/SOURCES.md](data/SOURCES.md).

| Data / Service | Provider | Terms & Attribution |
|---|---|---|
| **3D city imagery (live)** | Google Photorealistic 3D Tiles (Map Tiles API) | [Map Tiles API policies](https://developers.google.com/maps/documentation/tile/policies). Billed service; no caching, pre-fetching, or deriving model data from tiles. Google attribution is shown automatically by Cesium. |
| **Terrain DEM** | Copernicus GLO-30 via OpenTopography | Copernicus licence ([dataset metadata](https://portal.opentopography.org/datasetMetadata?otCollectionID=OT.032021.4326.1)). © DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018. Cite: *ESA (2024), doi:10.5069/G9028PQB*. |
| **Roads, labels, wetland, pins** | OpenStreetMap (Overpass API) | [ODbL](https://www.openstreetmap.org/copyright) — "© OpenStreetMap contributors". Derived JSON files carry ODbL terms. |
| **Historical & live rain** | Open-Meteo Archive & Forecast APIs | [CC BY 4.0](https://open-meteo.com/en/terms) (free tier non-commercial). Cite: *Zippenfenig, P. (2023), doi:10.5281/ZENODO.7970649*. Contains Copernicus Climate Change Service (ERA5) information. |
| **Validation points & zones** | Greater Chennai Corporation via [OpenCity](https://opencity.in) | Scoring only (never model inputs). Check source dataset licences on OpenCity before redistributing raw KMLs. |
| **Live rain radar** | [RainViewer](https://www.rainviewer.com/) | Free for personal/educational use; display only. Attribution: "Weather data by RainViewer". |
| **Street View & Geocoding** | Google Maps JavaScript API | Google Maps Platform terms (billed). Display/road naming only; never model inputs. |
| **Fallback imagery** | Esri World Imagery | Used only when Google 3D Tiles are unavailable. |

**Libraries & Fonts:** [CesiumJS](https://github.com/CesiumGS/cesium) 1.117 (Apache-2.0) and [Three.js](https://threejs.org/) r160 (MIT) via jsDelivr CDN; `DM Mono`, `Instrument Serif`, and `Noto Serif Tamil` fonts in `web/` (`Oswald` and `Fira Code` in the Next.js wrapper `app/layout.js`) via Google Fonts (SIL OFL).

> [!NOTE]
> Flood water, road colouring, validation rings, and km statistics are generated by Neer Vazhi's own model and are **not** Google data.

---

## Project Structure

```text
Neer-Vazhi/
├── app/                        # Next.js App Router wrapper (embeds public/google3d.html & story.html)
├── config/
│   └── area.json               # Study bbox, model parameters, pin definitions, assumption _notes
├── data/
│   ├── SOURCES.md              # Provenance ledger for every dataset & runtime service
│   ├── raw/                    # Downloaded DEM & OSM GeoJSONs (git-ignored)
│   └── validation/             # GCC flood KMLs (scoring only, never model inputs)
├── docs/
│   ├── SETUP.md                # Full setup, API key, Next.js, data-rebuild & troubleshooting guide
│   ├── RESOURCES_AND_ROADMAP.md # Hydrology/GIS concept map, datasets & upgrade roadmap
│   ├── CHAT_NOTES_AND_ANALYSIS.md # Full project review, data acquisition guide, README audit & study prompt
│   ├── NEER_VAZHI_DATA_GUIDE.pdf # Live-verified data links, download steps & project destruction analysis
│   ├── scores.md / scores.json # Reality-check validation & model comparison outputs
│   ├── google3d.png, story.png # README screenshots
├── lib/                        # Legacy copies of viewer/terrain/rain/pooling/roads modules
├── public/                     # Static mirror of web/ served by Next.js
├── scripts/
│   ├── write_config.py         # .env -> web/js/config.js + copies area.json -> web/data/area.json
│   ├── make_config.py          # .env -> web/js/config.js only (npm run config)
│   ├── fetch_dem.py            # OpenTopography COP30/SRTM -> data/raw/dem_*.tif
│   ├── fetch_roads.py          # Overpass -> data/raw/{roads,labels}.geojson
│   ├── fetch_rain.py           # Open-Meteo archive -> web/data/rain.json
│   ├── fetch_places.py         # Overpass -> web/data/places.json
│   ├── build_grid.py           # DEM + OSM -> web/data/{grid,roads,labels,marsh}.json
│   ├── build_safe_route.mjs    # OSM roads + places -> web/data/safe-route.geojson (fallback safe route)
│   ├── build_validation.py     # data/validation/*.kml -> web/data/validation.json
│   ├── build_validation_zones.py # GCC flood-zone KML -> web/data/validation_zones.json
│   ├── score_presets.mjs       # Runs static model vs GCC validation -> docs/scores.md
│   ├── compute_scores.mjs      # Compares static vs time-step stats -> docs/scores.json
│   ├── validate_gcc.py         # Legacy validation stub (superseded by score_presets.mjs)
│   └── serve.py                # No-cache Python dev server for web/ (stdlib only)
├── web/
│   ├── google3d.html           # Main CesiumJS + Google 3D Tiles app
│   ├── story.html              # Keyless Three.js stylised 3D view
│   ├── index.html              # Legacy entry page (unlinked)
│   ├── css/                    # style.css, places.css
│   ├── data/                   # Served JSON files (area, grid, roads, labels, marsh, places, rain, safe-route, validation*)
│   ├── js/                     # ES modules (main, viewer, terrain, rain, pooling*, flow*, road-burn,
│   │                           #   roads, safe-route, validation*, shell, search, radar, streetview, place-signs,
│   │                           #   spot-card, road-name, live-rain, connections, google-maps, geo, boot-guard)
│   └── test/                   # pooling.test.mjs, flow.test.mjs, interactive HTML test pages
├── server.js                   # Zero-dependency Node.js dev server for web/ (no-cache, port fallback)
├── next.config.js              # Next.js configuration
├── package.json                # npm scripts & Next.js/React/Three dependencies
├── requirements.txt            # Python dependencies (requests, numpy, rasterio, python-dotenv, scipy)
└── CLAUDE.md                   # AI coding agent conventions & Phase 2 data rules
```

---

## Roadmap

- [x] **Validation layer:** GCC waterlogging point & flood-zone raster scoring (`validation.js`, `score_presets.mjs`, `docs/scores.md`).
- [x] **Initial time-stepping model:** Hourly cellular routing (`flow-core.js`, `flow.worker.js`) with Okkiyam Madavu outlet and *Marsh full* toggle.
- [ ] **Calibrated hydrodynamics & drainage:** Replace heuristic flux stepping with double-buffered local-inertial routing (Manning's $n$, CFL stability), add stormwater drains/canals, and apply terrain conditioning consistently across modes.
- [ ] **Bare-earth terrain & land cover:** Move from Copernicus GLO-30 DSM to a bare-earth DTM (e.g. FABDEM) and vary runoff by land cover (e.g. ESA WorldCover).
- [ ] **Architecture tidy-up:** Consolidate `web/`, `public/`, `app/`, and `lib/` into a single source of truth, wire `exaggeration` from `config/area.json`, and remove `web/index.html` and `scripts/validate_gcc.py`.

See [docs/RESOURCES_AND_ROADMAP.md](docs/RESOURCES_AND_ROADMAP.md) for the detailed technical upgrade path and learning resources.

---

## Credits

- **Hydrological methods:** Barnes, R., Lehman, C., Mulla, D. (2014), *"Priority-flood: An optimal depression-filling and watershed-labeling algorithm for digital elevation models"*, Computers & Geosciences 62, 117–127 (<https://doi.org/10.1016/j.cageo.2013.04.024>), and D8 steepest-descent flow routing.
- **Engines:** Built with [CesiumJS](https://github.com/CesiumGS/cesium) and [Three.js](https://threejs.org/).
- **Data:** Google, ESA / Copernicus (DLR, Airbus) via OpenTopography, OpenStreetMap contributors, Open-Meteo, RainViewer, Esri, and Greater Chennai Corporation data via OpenCity.
