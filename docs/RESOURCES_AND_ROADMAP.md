# Neer Vazhi (நீர் வழி) — Learning Resources, Concepts & Roadmap

This document maps the core technical concepts, curated learning resources, open-source engineering upgrades, and hydrology improvements needed to evolve **Neer Vazhi** from a terrain-pooling visualiser into a trusted open-source flood-screening tool.

---

## 1. Concept Map: What You Need to Know (Across All 5 Pillars)

Just as Machine Learning rests on linear algebra, regression, SVMs, trees, and RL, **urban flood modelling & 3D GIS engineering** rests on five connected disciplines:

### Pillar A — Geodesy & Spatial Data Foundations
* **Coordinate Reference Systems (CRS):** Geographic (`EPSG:4326` WGS84 lon/lat degrees) vs. Projected metric grids (UTM Zone 44N for Chennai, `EPSG:32644`) so distance, cell area, and slope math stay physically exact.
* **Vertical Datums:** Ellipsoidal height (WGS84, used by GPS and Cesium/Google 3D Tiles) vs. Orthometric height above mean sea level (`EGM2008`, used by Copernicus GLO-30 DEM). In Chennai, the geoid undulation offset is roughly **−85 m**.
* **DSM vs. DTM:**
  * **DSM (Digital Surface Model)** — e.g., Copernicus GLO-30 (`dem_COP30.tif`): captures rooftops, flyovers, and tree canopies.
  * **DTM (Digital Terrain Model)** — bare-earth ground elevation (e.g., FABDEM or LiDAR). Essential so buildings do not look like hills or trap fake puddles.
* **Raster vs. Vector GIS:** GeoTIFFs, affine transforms, bilinear resampling, spatial rasterisation, Cohen–Sutherland clipping, and GeoJSON/KML vector geometries.

### Pillar B — Computational Hydrology & Flood Physics
* **DEM Conditioning:** Smoothing, **Priority-Flood depression filling** (Barnes et al., 2014), and **Least-Cost Depression Breaching** (cutting culverts/roads through false terrain barriers instead of flooding the whole upstream basin).
* **Flow Routing:**
  * **D8 (Deterministic 8-direction):** Steepest descent to one of 8 neighbours (fast, simple, used in `rain.js` and `pooling-core.js`).
  * **D-Infinity ($D_\infty$) / Multiple Flow Direction (MFD):** Splits flow proportionally across downslope neighbours to avoid grid-axis bias on flat floodplains like Pallikaranai.
* **Topographic Indices (Fast Screening):**
  * **HAND (Height Above Nearest Drainage):** Elevation relative to the nearest stream/drainage channel (Nobre et al., 2011).
  * **TWI (Topographic Wetness Index):** $\ln(a / \tan\beta)$ where $a$ is upslope contributing area per unit contour width and $\beta$ is local slope.
* **Hydrologic Losses (Effective Rainfall):**
  * **Runoff Coefficient ($C$)** vs. **SCS-CN (Curve Number)** method (maps soil type + imperviousness/land cover to infiltration vs. surface runoff) and **Green–Ampt infiltration**.
* **2D Hydrodynamics (Time-Stepping Flood Propagation):**
  * **2D Shallow-Water Equations (Saint-Venant):** Conservation of mass (continuity) + momentum.
  * **Local Inertial / Diffusive Wave approximations** (used in LISFLOOD-FP and SFINCS) with **Manning's roughness coefficient ($n$)** (smooth asphalt vs. vegetated marshland) and the **Courant–Friedrichs–Lewy (CFL)** time-step stability criterion ($\Delta t \le \Delta x / \sqrt{g h}$).
  * **1D–2D Coupling & Boundary Conditions:** Linking 1D stormwater drains, canals (Buckingham Canal, Okkiyam Madavu), pumps, and tidal sea-level tailwater to the 2D surface grid.
* **Design Storms & Return Periods:** Intensity–Duration–Frequency (**IDF**) curves (e.g., 1-in-10 yr, 1-in-50 yr, 1-in-100 yr monsoon events) rather than a single reanalysis archive event.

### Pillar C — Spatial Validation & Scientific Rigour
* **Point vs. Polygon Scoring:** Recall/Hit Rate, False Alarm Ratio (FAR), Critical Success Index (**CSI / Threat Score / IoU**), Root Mean Square Error (**RMSE**) / Mean Absolute Error (**MAE**) for depths.
* **Spatial Error Buffers & Sensitivity Analysis:** Testing parameter sweeps (e.g., `roadBurnM`, `runoffCoeff`, Manning's $n$) without overfitting to validation data.
* **Uncertainty Quantification:** Presenting confidence bands or multi-scenario ranges instead of a single deterministic centimetre number.

### Pillar D — Browser 3D Graphics & High-Performance JS
* **WebGL & Scene Graphs:** CesiumJS (`GroundPrimitive`, `GroundPolylinePrimitive`, `3D Tiles`, `maximumScreenSpaceError`) and Three.js (`BufferGeometry`, instanced/merged meshes).
* **Zero-Allocation Simulation Loops:** `Float32Array` / `Int32Array` / `Uint8Array`, `Transferable` buffers, Web Workers (`pooling.worker.js`, `flow.worker.js`), Binary Min-Heaps.
* **Web Accessibility & Progressive Resilience:** Error boundaries (`boot-guard.js`), timeouts, fallback basemaps, and URL state sharing.

### Pillar E — Geospatial Machine Learning / AI (Optional Hybrid Track)
* **Flood Susceptibility Mapping:** Using **Random Forest**, **XGBoost**, or **LightGBM** over terrain features (elevation, slope, TWI, HAND, distance to marsh/canal, imperviousness) trained against historical flood points.
* **Surrogate Modelling / Physics-Informed ML:** Using **U-Net CNNs** or **Graph Neural Networks (GNNs)** to predict 2D hydrodynamic flood depths in milliseconds in the browser from slow offline SFINCS/LISFLOOD-FP physics runs.

---

## 2. Curated Technical Resources

### Datasets (Chennai & Global Open Data)
| Resource | What It Gives You | Link / Access |
|---|---|---|
| **FABDEM** (Univ. of Bristol / Fathom) | Global ~30 m bare-earth DTM (forest & buildings removed from Copernicus GLO-30) | Search Bristol Research Data Repository / `data.bris.ac.uk` for *FABDEM V1-2* |
| **Copernicus GLO-30 DEM** | Current 30 m surface model used by `fetch_dem.py` | [OpenTopography Metadata](https://portal.opentopography.org/datasetMetadata?otCollectionID=OT.032021.4326.1) |
| **OpenCity Chennai** | Ward boundaries, GCC flood hotspots, CFLOWS hazard zones, return-period layers, SWD maps | [data.opencity.in](https://data.opencity.in) |
| **Greater Chennai Corporation (GCC)** | Official Stormwater Drain (SWD) network maps & civic portals | [chennaicorporation.gov.in](https://chennaicorporation.gov.in/) |
| **ESA WorldCover (10 m)** | Global 10 m land-use / land-cover (built-up, trees, water, wetland) to derive spatially varying runoff & Manning's $n$ | ESA WorldCover / Copernicus portals |
| **OpenStreetMap + Overpass API** | Roads, waterways, canals, culverts, building footprints, locality names | [openstreetmap.org](https://www.openstreetmap.org/copyright) |
| **Open-Meteo Archive & Forecast** | Hourly ERA5 reanalysis + live short-term forecasts | [open-meteo.com](https://open-meteo.com/en/docs/historical-weather-api) |

### Open-Source Hydrology & GIS Engines (For Calibration & Ground-Truth Physics)
| Tool | Why Use It | Link |
|---|---|---|
| **WhiteboxTools** | Fast Rust-backed GIS/hydrology in Python (`whitebox` / `whitebox_workflows`): depression breaching, Priority-Flood, D8, $D_\infty$, HAND, TWI | [whiteboxgeo.com](https://www.whiteboxgeo.com/) |
| **Deltares SFINCS** | Ultra-fast open-source (GPL-3.0) 2D compound urban/coastal flood model + Python `hydromt_sfincs` automation | [sfincs.readthedocs.io](https://sfincs.readthedocs.io/) / [GitHub](https://github.com/Deltares/SFINCS) |
| **LISFLOOD-FP** | Classic University of Bristol 2D local-inertial hydrodynamic flood model | [Bristol LISFLOOD-FP](http://www.bristol.ac.uk/geography/research/hydrology/models/lisflood/) / [Zenodo](https://zenodo.org/record/12739461) |
| **QGIS** | Visual inspection, overlaying KML/GeoTIFF/OSM layers, checking projection/datum alignment before writing code | [qgis.org](https://qgis.org/) |
| **Rasterio / GeoPandas / Shapely** | Standard Python geospatial I/O and raster-vector engineering | PyPI (`rasterio`, `geopandas`, `shapely`) |

### Key Academic Papers & Methods
1. **Priority-Flood:** Barnes, R., Lehman, C., Mulla, D. (2014). *Priority-flood: An optimal depression-filling and watershed-labeling algorithm for digital elevation models*. Computers & Geosciences 62, 117–127. [doi:10.1016/j.cageo.2013.04.024](https://doi.org/10.1016/j.cageo.2013.04.024)
2. **HAND Terrain Model:** Nobre, A. D., et al. (2011). *Height above the Nearest Drainage, a hydrologically relevant new terrain model*. Journal of Hydrology 404(1–2), 13–29. [doi:10.1016/j.jhydrol.2011.03.051](https://doi.org/10.1016/j.jhydrol.2011.03.051)
3. **Local Inertial Shallow-Water Solver:** Bates, P. D., Horritt, M. S., Fewtrell, T. J. (2010). *A simple inertial formulation of the shallow water equations for efficient two-dimensional flood inundation modelling*. Journal of Hydrology 387(1–2), 33–45.

### Keyless 3D Web Mapping Alternatives (For Zero-Cost Open-Source Deployment)
| Tool | Role | Notes |
|---|---|---|
| **MapLibre GL JS** | BSD-3-Clause 3D terrain + vector `fill-extrusion` buildings | Works with open PMTiles / AWS Terrarium elevation tiles without a billed Google key |
| **Three.js** | Stylised offline/keyless 3D model (already powering `story.html`) | Zero external API keys needed |
| **CesiumJS** | True 3D globe & 3D Tiles engine (already powering `google3d.html`) | Ideal when pairing with self-hosted 3D Tiles or BYO Google Maps key |

---

## 3. Open-Source & Property-Buyer Upgrade Roadmap

### Phase A — Clean Up the Repo for Open-Source Contributors
1. **Eliminate the `web/` vs `public/` vs `lib/` triplication:** Decide on one source of truth (either pure static ESM in `web/` served by `server.js`, or a real Vite/Next.js app that imports modules cleanly instead of `<iframe src="/google3d.html">` wrapping a copy of `web/`).
2. **Fix `npm start` vs `README.md` mismatch:** Align `package.json` scripts with the actual canonical entry point.
3. **Remove the 39.8 MB KML from git history / repo root:** Keep large KMLs out of git (add `data/validation/*.kml` to `.gitignore` and provide a fetch/checksum script) and verify/document the exact OpenCity licence before redistributing derived JSONs.
4. **Add community essentials:** Root `LICENSE` (MIT), `CONTRIBUTING.md`, GitHub Actions CI running `node web/test/pooling.test.mjs`, `node web/test/flow.test.mjs`, and `node scripts/score_presets.mjs`.
5. **Make the app work 100% keyless out-of-the-box:** Give `google3d.html` a clean MapLibre/OSM 3D-buildings mode or make `story.html` feature-complete (slider, presets, validation rings) so contributors never hit a Google billing wall.

### Phase B — Upgrade Hydrology Accuracy (Path Toward Real-World Decision Support)
1. **Swap Copernicus DSM for FABDEM (bare-earth DTM)** or locally blended survey/LiDAR elevation.
2. **Fix `flow-core.js` physics:**
   - Replace row-major in-place updates with Jacobi/double-buffered fluxes (eliminates directional bias).
   - Add Manning's $n$ friction + CFL-bounded velocity + infiltration (SCS-CN using ESA WorldCover).
   - Apply road/canal conditioning consistently to both static and time-step workers.
   - Replace hardcoded `outletCells` indices with lon/lat coordinates resolved dynamically from the grid.
3. **Integrate 1D Drainage & Waterbodies:** Model GCC stormwater drains, Buckingham Canal, Pallikaranai marsh storage volume, and tidal backwater levels.
4. **Calibrate against gauge rainfall & multi-event history:** Add IMD/GCC local rain-gauge records alongside ERA5 reanalysis, plus 1-in-10 / 1-in-50 / 1-in-100 year design storms.

### Phase C — What Is Needed Before Someone Can Refer to It When Buying Property
1. **Parcel / Building-Level Risk Report Card:** Enter an address or drop a pin and return:
   - Bare-earth ground elevation (m MSL) vs. nearest main road elevation.
   - Modelled depth across 10-yr, 50-yr, and 100-yr rainfall scenarios (plus marsh-full tailwater).
   - Distance to Pallikaranai marsh boundary, waterbodies, and historical GCC flood hotspots / CFLOWS hazard tier.
2. **Validated Accuracy & Calibration:** Aim for high recall (e.g., > 75–80% on held-out flood zones) with clearly reported false-positive rate and uncertainty range (e.g., *"Estimated ponding: 25–45 cm under a 1-in-50 year storm"*).
3. **Legal/Planning Context Layers:** Overlay official CMDA/GCC land-use, CRZ/wetland buffer zones, and plinth-height advisories (building floor level vs. street crown).
4. **Clear Scope Framing:** Always present as **preliminary flood-risk screening**, paired with a checklist for physical site inspection (plinth height, street drain connectivity, basement sump, patta/land-classification check).
