# Setup Guide — Neer Vazhi (நீர் வழி)

This guide covers every way to run, configure, rebuild, and test **Neer Vazhi** locally—from a zero-key quick start to full Google Photorealistic 3D Tiles, Street View, Geocoding, and the Next.js wrapper.

---

## Prerequisites

| Requirement | Purpose | Notes |
|---|---|---|
| **WebGL2 browser** | 3D rendering (CesiumJS / Three.js) | Enable hardware acceleration. Developed and tested in Chromium-based browsers. |
| **Python 3.10+** | Config scripts, dev server (`scripts/serve.py`), and data pipeline | Developed on Python 3.12. |
| **Node.js 18+** | `node server.js`, unit tests, scoring scripts, or Next.js wrapper | Developed on Node 22. Optional if you only use `python scripts/serve.py`. |
| **Google Maps API key** *(optional)* | Photorealistic 3D Tiles, Street View, and Google road names | Requires a Google Cloud project with billing enabled. Without it, `google3d.html` falls back to Esri satellite imagery and `story.html` works fully keyless. |
| **OpenTopography API key** *(optional)* | Re-downloading the DEM (`scripts/fetch_dem.py`) | Free key. Not required to run the app—prepared files are already committed in `web/data/`. |

---

## Option 1: Fastest Start (Zero API Keys, No `npm install`)

Prepared datasets are already committed under `web/data/`. You can launch the app immediately with either Node.js or Python:

```bash
# Using Node.js (zero dependencies, auto-increments port if 8765 is busy):
node server.js

# Or using Python standard library only (no virtualenv needed):
python scripts/serve.py
```

Then open:

- **Keyless Three.js view:** <http://localhost:8765/story.html>
- **Main Cesium view (Esri satellite fallback without Google key):** <http://localhost:8765/google3d.html>

To choose a custom port:

- Node.js (PowerShell): `$env:PORT=9000; node server.js`
- Node.js (macOS / Linux): `PORT=9000 node server.js`
- Python: `python scripts/serve.py 9000`

> [!TIP]
> Use `node server.js` or `python scripts/serve.py` instead of plain `python -m http.server`. The standard Python server sends no `Cache-Control` headers (so browsers may execute stale JavaScript after edits) and can serve `.js` files with the wrong MIME type on Windows. Also never double-click `.html` files directly (`file://` blocks ES modules and `fetch()` due to CORS).

---

## Option 2: Full Setup (Google 3D Tiles, Street View & Geocoding)

### 1. Create a Python virtual environment

```bash
python -m venv .venv

# Windows PowerShell:
.venv\Scripts\Activate.ps1

# macOS / Linux:
source .venv/bin/activate

pip install -r requirements.txt
```

### 2. Configure `.env`

Create a `.env` file in the repository root (it is git-ignored—never commit it):

```ini
GOOGLE_MAPS_KEY=your_google_maps_api_key_here
OPENTOPO_KEY=your_opentopography_api_key_here
```

### 3. Generate browser config

```bash
python scripts/write_config.py
```

This generates the git-ignored `web/js/config.js` from `.env` and copies `config/area.json` to `web/data/area.json`.

> [!NOTE]
> `npm run config` invokes `scripts/make_config.py`, which writes `web/js/config.js` **without** copying `config/area.json` into `web/data/area.json`. Prefer `python scripts/write_config.py` whenever you edit `config/area.json`.

### 4. Configure Google Cloud Console APIs & restrictions

In your Google Cloud project:

1. **Enable Billing** and create a **Budget & Alert** (*Billing → Budgets & alerts*) so tile streaming cannot cause unexpected charges.
2. **Enable APIs** (*APIs & Services → Library*):
   - **Map Tiles API** — required for Google Photorealistic 3D Tiles.
   - **Maps JavaScript API** — optional; required for the **Street View** side panel (`streetview.js`).
   - **Geocoding API** — optional; used to name tapped roads (`road-name.js`). If disabled, road names automatically fall back to local OpenStreetMap data.
3. **Restrict your API key** (*APIs & Services → Credentials → your key*):
   - **Application restrictions → Websites:** add `http://localhost:8765/*` (and any alternate port you use, such as `http://localhost:8766/*`).
   - **API restrictions:** restrict the key to only the APIs you enabled above (at minimum **Map Tiles API**, plus **Maps JavaScript API** and **Geocoding API** if using Street View and Google road names).

> [!WARNING]
> Because `web/js/config.js` is loaded by the browser, your key is visible to client devtools on localhost. Always apply both website and API restrictions in Google Cloud Console.

### 5. Start the server and verify live connections

```bash
node server.js
# or:
python scripts/serve.py
```

Open <http://localhost:8765/google3d.html> and click the **Data connections** button in the top-right Layers panel to verify Map Tiles, Maps JS, Geocoding, Street View, RainViewer radar, and Open-Meteo pin readings.

> [!NOTE]
> **First load takes 20–40 seconds** while Google streams initial 3D tile meshes for the study area.

---

## Option 3: Running via the Next.js Wrapper (`app/` + `public/`)

The repository also contains a Next.js wrapper (`app/page.js` and `app/story/page.js`) that embeds `public/google3d.html` and `public/story.html` inside full-viewport iframes.

> [!IMPORTANT]
> `public/` is a static mirror of `web/`. Because `scripts/write_config.py` and the Python data scripts write only to `web/`, you must copy `web/js/config.js` (and any updated files in `web/data/`) into `public/` before running Next.js.

```bash
npm install

# If using a Google Maps key (after running python scripts/write_config.py):
# Windows PowerShell:
Copy-Item web/js/config.js public/js/config.js
Copy-Item web/data/area.json public/data/area.json

# macOS / Linux:
cp web/js/config.js public/js/config.js
cp web/data/area.json public/data/area.json

# Development server on http://localhost:8765:
npm run dev

# Or production build + server on http://localhost:8765:
npm run build
npm start
```

Open:

- <http://localhost:8765/> (embeds `/google3d.html`)
- <http://localhost:8765/story> (embeds `/story.html`)

---

## Rebuilding Data & Validation Scores (Optional)

All derived JSON files are already committed in `web/data/`. Run the pipeline below (with your Python virtual environment activated) only if you want to re-fetch source datasets or change `config/area.json`:

```bash
python scripts/fetch_dem.py                 # Copernicus GLO-30 DEM -> data/raw/dem_COP30.tif (needs OPENTOPO_KEY)
python scripts/fetch_roads.py               # OSM roads, labels, wetland -> data/raw/*.geojson
python scripts/fetch_rain.py                # Open-Meteo archive presets -> web/data/rain.json
python scripts/fetch_places.py              # OSM road-sign pins -> web/data/places.json
python scripts/build_grid.py                # DEM + OSM -> web/data/{grid,roads,labels,marsh}.json
python -I scripts/build_validation.py       # data/validation/*.kml -> web/data/validation.json
python -I scripts/build_validation_zones.py # GCC flood-zone KML -> web/data/validation_zones.json
node scripts/score_presets.mjs              # Score static model presets -> docs/scores.md
node scripts/compute_scores.mjs             # Compare static vs time-step stats -> docs/scores.json
```

Useful script flags:

- `python scripts/fetch_dem.py --demtype SRTMGL1_E` fetches an alternate OpenTopography DEM product.
- `python scripts/build_grid.py --dem data/raw/<file>.tif` builds `web/data/grid.json` from a specific GeoTIFF.

If you use the Next.js wrapper (`Option 3`), mirror updated files from `web/data/` into `public/data/`.

---

## Running Tests

### Automated Node.js unit tests

```bash
# Static Priority-Flood & MinHeap tests (pooling-core.js):
npm test
# equivalent to: node web/test/pooling.test.mjs

# Time-stepping shallow-water conservation & drainage tests (flow-core.js):
node web/test/flow.test.mjs
```

### Interactive browser test pages

With `node server.js` or `python scripts/serve.py` running on port `8765`:

- <http://localhost:8765/test/test-pooling.html>
- <http://localhost:8765/test/test-rain.html>
- <http://localhost:8765/test/test-roads.html>

---

## Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| **Red error box at top of page** | Reported by `web/js/boot-guard.js` when a script/data file fails to load, throws an uncaught error, or takes longer than 25 seconds. Read the message—if it mentions `cdn.jsdelivr.net`, check your network, VPN, or ad/content blocker. |
| **Black or empty 3D view** | Wait 20–40 s on first load for Google 3D tiles. Confirm WebGL2 works at <https://get.webgl.org> and hardware acceleration is enabled. Press `F12` → Console for errors. |
| **HTTP 403 / "3D buildings unavailable"** | Google rejected `GOOGLE_MAPS_KEY`. Confirm **Billing** and **Map Tiles API** are enabled, and that your website restrictions include the exact origin and port (e.g. `http://localhost:8765/*` or `http://localhost:8766/*`). Allow a few minutes for Console changes to propagate. The app falls back to Esri satellite imagery in the meantime. |
| **Street View or Google road names fail** | Enable **Maps JavaScript API** (for Street View) and **Geocoding API** (for Google road names) and include them in your key's API restrictions. Open the in-app **Data connections** panel for exact error codes. |
| **Blank page or CORS errors** | Opened via `file://`. Always serve over `http://localhost:...` using `node server.js` or `python scripts/serve.py`. |
| **Changes don't appear after editing JS** | Hard-refresh (`Ctrl+Shift+R`) and ensure you are not using plain `python -m http.server` (which omits `Cache-Control`). If running Next.js, remember `app/` serves `public/`, not `web/`. |
| **`ERR_CONNECTION_CLOSED` for `.glb` tiles** | Occasional transient drop from Google's tile servers; Cesium retries automatically. |
| **`Address already in use` on port 8765** | `node server.js` automatically tries 8766, 8767, etc. For `serve.py`, pass a free port (`python scripts/serve.py 8766`). Add that port to your Google key's website restrictions. |
| **`ModuleNotFoundError: dotenv` or `scipy`** | Activate `.venv` and run `pip install -r requirements.txt`. |
| **`fetch_dem.py` returns HTTP 401** | Missing or invalid `OPENTOPO_KEY` in `.env`. |
| **Flooded roads missing on older GPUs** | `Cesium.GroundPolylinePrimitive` requires WebGL depth-texture support; the layer is skipped cleanly if unsupported. |
