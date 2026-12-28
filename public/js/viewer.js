/**
 * web/js/viewer.js
 * Configures the CesiumJS Viewer with a fast-boot loading pipeline:
 * 1. Mounts Esri World Imagery immediately so the scene, water, and roads render in <2s.
 * 2. Streams Google Photorealistic 3D Tiles asynchronously in the background (10s timeout).
 * 3. Crossfades to Google 3D Tiles on ready, or stays cleanly in Satellite Mode with a
 *    manual "Retry 3D" button without triggering boot-guard.js.
 */

import { GOOGLE_MAPS_KEY } from './config.js';

const TILES_TIMEOUT_MS = 10000;
const CROSSFADE_MS = 450;
const ESRI_URL = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer';
const perfControllers = new WeakMap();

/**
 * Toggles Performance Mode on the viewer: lowers Google 3D Tiles LOD & VRAM cap
 * and caps DPR at 1.0x while keeping draped water depths and flooded roads crisp.
 */
export function setTilesPerformanceMode(viewer, enabled) {
  const ctrl = perfControllers.get(viewer);
  if (ctrl) ctrl.setPerformanceMode(!!enabled);
}

function emitTilesStatus(state, detail) {
  window.dispatchEvent(new CustomEvent('tiles-status', { detail: { state, detail } }));
}

/**
 * Clean, non-blocking top-center status pill for background 3D Tiles loading.
 * pointer-events: none on the pill wrapper; interactive controls opt in and blur on click
 * so map interactions and keyboard shortcuts (T, W, P, Esc) are never blocked.
 */
function createTilesPill(onRetry) {
  if (!document.getElementById('tiles-pill-keyframes')) {
    const st = document.createElement('style');
    st.id = 'tiles-pill-keyframes';
    st.textContent = '@keyframes nv-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.85)}}';
    document.head.appendChild(st);
  }

  let pill = document.getElementById('tiles-status-pill');
  if (pill) pill.remove();

  pill = document.createElement('div');
  pill.id = 'tiles-status-pill';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');
  pill.style.cssText =
    'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:60;' +
    'max-width:calc(100vw - 32px);display:flex;align-items:center;gap:10px;' +
    'padding:7px 14px;border-radius:999px;background:rgba(6,11,15,0.94);' +
    'border:1px solid rgba(63,224,255,0.35);color:#e9f0f2;' +
    'font:12px/1.3 "DM Mono",ui-monospace,Consolas,monospace;' +
    'box-shadow:0 8px 24px rgba(0,0,0,0.5);' +
    'opacity:0;transition:opacity 0.35s ease,border-color 0.25s ease;pointer-events:none;white-space:nowrap;';

  const dot = document.createElement('span');
  dot.style.cssText = 'width:8px;height:8px;border-radius:50%;flex:none;background:#3fe0ff;animation:nv-pulse 1.5s ease-in-out infinite;';

  const label = document.createElement('span');
  label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.textContent = 'Retry 3D';
  retryBtn.hidden = true;
  retryBtn.style.cssText =
    'pointer-events:auto;margin-left:2px;padding:3px 10px;border-radius:999px;cursor:pointer;' +
    'background:rgba(255,180,84,0.14);border:1px solid rgba(255,180,84,0.65);color:#ffb454;' +
    'font:500 11px/1.3 inherit;transition:background-color 0.2s ease;';
  retryBtn.addEventListener('click', () => {
    retryBtn.blur();
    onRetry();
  });

  pill.append(dot, label, retryBtn);
  document.body.appendChild(pill);

  let removeTimer = null;
  const showPill = () => {
    if (removeTimer) { clearTimeout(removeTimer); removeTimer = null; }
    if (!pill.isConnected) document.body.appendChild(pill);
    requestAnimationFrame(() => { pill.style.opacity = '1'; });
  };

  return {
    loading() {
      pill.style.borderColor = 'rgba(63,224,255,0.35)';
      dot.style.background = '#3fe0ff';
      dot.style.animation = 'nv-pulse 1.5s ease-in-out infinite';
      label.textContent = 'Loading 3D city\u2026 Satellite mode active';
      retryBtn.hidden = true;
      showPill();
    },
    paused() {
      pill.style.borderColor = 'rgba(255,180,84,0.45)';
      dot.style.background = '#ffb454';
      dot.style.animation = 'none';
      label.textContent = 'Satellite Mode (3D Tiles paused)';
      retryBtn.hidden = false;
      showPill();
    },
    dismiss() {
      pill.style.opacity = '0';
      if (removeTimer) clearTimeout(removeTimer);
      removeTimer = setTimeout(() => { pill.remove(); removeTimer = null; }, 360);
    },
  };
}

export async function createViewer(containerId = 'cesiumContainer') {
  if (!window.CESIUM_BASE_URL) {
    window.CESIUM_BASE_URL = 'https://cdn.jsdelivr.net/npm/cesium@1.117.0/Build/Cesium/';
  }

  Cesium.Ion.defaultAccessToken = '';
  Cesium.GoogleMaps.defaultApiKey = GOOGLE_MAPS_KEY;

  const viewer = new Cesium.Viewer(containerId, {
    // NOTE: `globe` accepts a Globe instance or `false` only — `true` crashes
    // CesiumWidget ("reading 'addEventListener'"). Omit it for the default globe.
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    shadows: false,
    terrainShadows: Cesium.ShadowMode.DISABLED,
    baseLayer: false,
    baseLayerPicker: false,
    geocoder: false,
    timeline: false,
    animation: false,
    fullscreenButton: false,
    vrButton: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    infoBox: false,
    selectionIndicator: false,
    skyBox: false,
    skyAtmosphere: false,
  });

  // Cap DPR scaling at 1.5x and disable post-processing / shadows / lighting not needed for flood maps.
  viewer.useBrowserRecommendedResolution = true;
  viewer.shadows = false;
  if (viewer.scene.postProcessStages?.fxaa) {
    viewer.scene.postProcessStages.fxaa.enabled = false;
  }
  if ('fxaa' in viewer.scene) {
    viewer.scene.fxaa = false;
  }
  viewer.scene.highDynamicRange = false;
  viewer.scene.msaaSamples = 1;
  viewer.scene.backgroundColor = Cesium.Color.fromCssColorString('#0a0e17');
  if (viewer.scene.globe) {
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString('#0f172a');
    viewer.scene.globe.enableLighting = false;
    viewer.scene.globe.showGroundAtmosphere = false;
    viewer.scene.globe.show = true;
  }

  let perfModeEnabled = false;
  const fitResolution = () => {
    if (viewer.isDestroyed()) return;
    // Cap pixel budget so Windows 125-200% HiDPI scaling never oversamples integrated laptop GPUs
    const pixelBudget = perfModeEnabled ? 1.1e6 : 1.6e6;
    const area = Math.max(1, window.innerWidth * window.innerHeight);
    const maxScale = perfModeEnabled ? 0.85 : 1.0;
    viewer.resolutionScale = Math.min(maxScale, Math.sqrt(pixelBudget / area));
    viewer.scene.requestRender();
  };
  fitResolution();
  window.addEventListener('resize', fitResolution);

  let satelliteLayer = null;
  let satellitePromise = null;
  let tilesActive = false;
  let activeTileset = null;
  let attemptId = 0;
  let activeAbort = null;
  let activeTimeout = null;
  let crossfadeRaf = 0;

  function applyTilesPerfSettings(ts, perfOn) {
    if (!ts || ts.isDestroyed()) return;
    ts.maximumScreenSpaceError = perfOn ? 48 : 28;
    ts.skipLevelOfDetail = true;
    ts.baseScreenSpaceError = 1024;
    ts.skipScreenSpaceErrorFactor = 16;
    ts.skipLevels = perfOn ? 2 : 1;
    ts.dynamicScreenSpaceError = !!perfOn;
    ts.cacheBytes = (perfOn ? 128 : 256) * 1024 * 1024;
    ts.maximumCacheOverflowBytes = (perfOn ? 64 : 128) * 1024 * 1024;
  }

  perfControllers.set(viewer, {
    setPerformanceMode(enabled) {
      perfModeEnabled = !!enabled;
      applyTilesPerfSettings(activeTileset, perfModeEnabled);
      fitResolution();
    },
  });

  // Mount Esri World Imagery immediately (with OSM fallback) so the scene renders in <2s.
  function mountSatelliteImagery() {
    if (viewer.isDestroyed()) return Promise.resolve();
    if (crossfadeRaf) { cancelAnimationFrame(crossfadeRaf); crossfadeRaf = 0; }
    if (viewer.scene.globe) {
      viewer.scene.globe.show = true;
      viewer.scene.globe.translucency.enabled = false;
      viewer.scene.globe.translucency.frontFaceAlpha = 1.0;
    }
    if (satelliteLayer && viewer.imageryLayers.contains(satelliteLayer)) {
      satelliteLayer.show = true;
      satelliteLayer.alpha = 1.0;
      viewer.scene.requestRender();
      return Promise.resolve();
    }
    if (satellitePromise) return satellitePromise;

    satellitePromise = (async () => {
      try {
        const esri = await Cesium.ArcGisMapServerImageryProvider.fromUrl(ESRI_URL, { enablePickFeatures: false });
        if (!tilesActive && !viewer.isDestroyed() && viewer.imageryLayers.length === 0) {
          satelliteLayer = viewer.imageryLayers.addImageryProvider(esri);
          viewer.scene.requestRender();
        }
      } catch (e) {
        console.warn('Esri imagery unavailable, using OpenStreetMap:', e);
        try {
          if (!tilesActive && !viewer.isDestroyed() && viewer.imageryLayers.length === 0) {
            satelliteLayer = viewer.imageryLayers.addImageryProvider(
              new Cesium.OpenStreetMapImageryProvider({ url: 'https://tile.openstreetmap.org/' })
            );
            viewer.scene.requestRender();
          }
        } catch (e2) {
          console.warn('Fallback imagery provider error:', e2);
        }
      } finally {
        satellitePromise = null;
      }
    })();
    return satellitePromise;
  }

  function removeActiveTileset() {
    if (!activeTileset) return;
    const ts = activeTileset;
    activeTileset = null;
    try {
      if (!viewer.isDestroyed() && viewer.scene.primitives.contains(ts)) {
        viewer.scene.primitives.remove(ts);
        viewer.scene.requestRender();
      } else if (!ts.isDestroyed()) {
        ts.destroy();
      }
    } catch (_) { /* already removed or destroyed */ }
  }

  function waitForTilesReady(ts, signal) {
    if (ts.tilesLoaded) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const clean = () => {
        if (done) return;
        done = true;
        try { ts.initialTilesLoaded?.removeEventListener(onReady); } catch (_) { /* noop */ }
        try { ts.allTilesLoaded?.removeEventListener(onReady); } catch (_) { /* noop */ }
        try { ts.errorEvent?.removeEventListener(onError); } catch (_) { /* noop */ }
        signal?.removeEventListener('abort', onAbort);
      };
      const onReady = () => { clean(); resolve(); };
      const onError = (err) => { clean(); reject(err || new Error('3D Tiles error')); };
      const onAbort = () => { clean(); reject(new Error('3D Tiles load timed out')); };

      if (signal?.aborted) return onAbort();
      ts.initialTilesLoaded?.addEventListener(onReady);
      ts.allTilesLoaded?.addEventListener(onReady);
      ts.errorEvent?.addEventListener(onError);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function crossfadeTo3DTiles(ts, myAttempt) {
    if (myAttempt !== attemptId || viewer.isDestroyed() || ts.isDestroyed()) return;
    // Restore photorealistic rendering; Cesium CreditDisplay keeps Google Maps attribution intact.
    ts.style = undefined;
    tilesActive = true;
    viewer.scene.requestRender();

    const globe = viewer.scene.globe;
    if (!globe || !globe.show) {
      pill.dismiss();
      emitTilesStatus('ok', 'Streaming the 3D city.');
      return;
    }

    globe.translucency.enabled = true;
    globe.translucency.frontFaceAlpha = 1.0;
    const t0 = performance.now();

    const step = (now) => {
      if (!tilesActive || myAttempt !== attemptId || viewer.isDestroyed()) {
        crossfadeRaf = 0;
        return;
      }
      const p = Math.min((now - t0) / CROSSFADE_MS, 1.0);
      const alpha = 1.0 - p;
      globe.translucency.frontFaceAlpha = alpha;
      if (satelliteLayer && viewer.imageryLayers.contains(satelliteLayer)) {
        satelliteLayer.alpha = alpha;
      }
      viewer.scene.requestRender();
      if (p < 1.0) {
        crossfadeRaf = requestAnimationFrame(step);
      } else {
        crossfadeRaf = 0;
        globe.show = false;
        globe.translucency.enabled = false;
        globe.translucency.frontFaceAlpha = 1.0;
        if (satelliteLayer && viewer.imageryLayers.contains(satelliteLayer)) {
          viewer.imageryLayers.remove(satelliteLayer, true);
        }
        satelliteLayer = null;
        viewer.scene.requestRender();
        pill.dismiss();
        emitTilesStatus('ok', 'Streaming the 3D city.');
      }
    };
    crossfadeRaf = requestAnimationFrame(step);
  }

  const pill = createTilesPill(() => start3DTilesLoad());

  function pauseTiles(reason) {
    if (activeTimeout) { clearTimeout(activeTimeout); activeTimeout = null; }
    if (activeAbort) { activeAbort.abort(); activeAbort = null; }
    tilesActive = false;
    removeActiveTileset();
    void mountSatelliteImagery();
    if (!viewer.isDestroyed()) viewer.scene.requestRender();
    pill.paused();
    emitTilesStatus('warn', `3D Tiles paused (${reason}); showing satellite imagery. Click Retry 3D to try again.`);
  }

  function start3DTilesLoad() {
    const myAttempt = ++attemptId;
    if (activeTimeout) { clearTimeout(activeTimeout); activeTimeout = null; }
    if (activeAbort) { activeAbort.abort(); activeAbort = null; }
    tilesActive = false;
    removeActiveTileset();
    void mountSatelliteImagery();

    pill.loading();
    emitTilesStatus('checking', 'Loading 3D city in background (satellite mode active)\u2026');

    if (!GOOGLE_MAPS_KEY) {
      pauseTiles('no Google Maps API key');
      return;
    }

    const controller = new AbortController();
    activeAbort = controller;
    activeTimeout = setTimeout(() => {
      if (myAttempt !== attemptId || tilesActive) return;
      console.warn(`Google 3D Tiles exceeded ${TILES_TIMEOUT_MS / 1000}s timeout; staying in Satellite Mode.`);
      pauseTiles('timed out after 10 s');
    }, TILES_TIMEOUT_MS);

    (async () => {
      try {
        const probeRes = await fetch(
          `https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(GOOGLE_MAPS_KEY)}`,
          { method: 'GET', mode: 'cors', signal: controller.signal }
        );
        if (!probeRes.ok) {
          throw new Error(`Map Tiles API HTTP ${probeRes.status}`);
        }
        if (myAttempt !== attemptId || viewer.isDestroyed()) return;

        const ts = await Cesium.createGooglePhotorealistic3DTileset();
        if (myAttempt !== attemptId || viewer.isDestroyed()) {
          if (!ts.isDestroyed()) ts.destroy();
          return;
        }

        // Performance & VRAM tuning for laptops at 2-8 km viewing range (respects Performance Mode)
        applyTilesPerfSettings(ts, perfModeEnabled);
        // Keep invisible during background preload; insert at index 0 so terrain.js detects it.
        ts.style = new Cesium.Cesium3DTileStyle({ color: "color('white', 0.0)" });
        viewer.scene.primitives.add(ts, 0);
        activeTileset = ts;
        // Trigger initial tile traversal immediately under requestRenderMode
        viewer.scene.requestRender();

        await waitForTilesReady(ts, controller.signal);
        if (myAttempt !== attemptId || viewer.isDestroyed()) {
          removeActiveTileset();
          return;
        }

        if (activeTimeout) { clearTimeout(activeTimeout); activeTimeout = null; }
        activeAbort = null;

        // Post-swap runtime error guard: fall back cleanly to Satellite Mode without boot-guard.
        ts.errorEvent?.addEventListener((err) => {
          if (myAttempt !== attemptId) return;
          console.warn('Google 3D Tiles runtime error:', err?.message || err);
          pauseTiles('runtime tile error');
        });

        crossfadeTo3DTiles(ts, myAttempt);
      } catch (err) {
        if (myAttempt !== attemptId) return;
        const msg = err?.name === 'AbortError' ? 'timed out after 10 s' : (err?.message || 'load failed');
        console.warn('Google 3D Tiles paused:', msg);
        pauseTiles(msg);
      }
    })();
  }

  // Boot immediately in Satellite Mode and stream 3D Tiles in the background.
  void mountSatelliteImagery();
  start3DTilesLoad();

  return { viewer, tileset: null };
}

/**
 * Adds a thin white bounding box outline that hugs 3D tiles using ground polyline
 */
export function addBoundingBoxOutline(viewer, bbox) {
  const { west, south, east, north } = bbox;

  // Closed rectangle coordinates: SW -> NW -> NE -> SE -> SW
  const degreesArray = [
    west, south,
    west, north,
    east, north,
    east, south,
    west, south,
  ];

  const entity = viewer.entities.add({
    polyline: {
      positions: Cesium.Cartesian3.fromDegreesArray(degreesArray),
      width: 2.0,
      material: new Cesium.ColorMaterialProperty(Cesium.Color.WHITE.withAlpha(0.85)),
      clampToGround: true,
      classificationType: Cesium.ClassificationType.BOTH,
    },
  });
  viewer.scene.requestRender();
  return entity;
}

/**
 * Animates the white bounding box outline drawing itself around the 4 edges.
 */
export function animateBoundingBoxOutline(viewer, bbox, durationMs = 2800) {
  const { west, south, east, north } = bbox;
  const corners = [
    [west, south],
    [west, north],
    [east, north],
    [east, south],
    [west, south],
  ];

  const segLens = [
    north - south,
    east - west,
    north - south,
    east - west,
  ];
  const totalPerimeter = segLens.reduce((a, b) => a + b, 0);

  const t0 = performance.now();
  let completed = false;

  const positionsCallback = new Cesium.CallbackProperty(() => {
    if (completed) {
      return Cesium.Cartesian3.fromDegreesArray([
        west, south,
        west, north,
        east, north,
        east, south,
        west, south,
      ]);
    }

    const elapsed = performance.now() - t0;
    const progress = Math.min(elapsed / durationMs, 1.0);
    const targetDist = progress * totalPerimeter;

    const coords = [corners[0][0], corners[0][1]];
    let accumulated = 0;

    for (let i = 0; i < 4; i++) {
      const segLen = segLens[i];
      if (accumulated + segLen <= targetDist) {
        coords.push(corners[i + 1][0], corners[i + 1][1]);
        accumulated += segLen;
      } else {
        const segRemain = targetDist - accumulated;
        const frac = segLen > 0 ? segRemain / segLen : 0;
        const curLon = corners[i][0] + frac * (corners[i + 1][0] - corners[i][0]);
        const curLat = corners[i][1] + frac * (corners[i + 1][1] - corners[i][1]);
        coords.push(curLon, curLat);
        break;
      }
    }

    if (progress >= 1.0) {
      completed = true;
    }

    return Cesium.Cartesian3.fromDegreesArray(coords);
  }, false);

  const entity = viewer.entities.add({
    polyline: {
      positions: positionsCallback,
      width: 2.0,
      material: new Cesium.ColorMaterialProperty(Cesium.Color.WHITE.withAlpha(0.9)),
      clampToGround: true,
      classificationType: Cesium.ClassificationType.BOTH,
    },
  });

  // Drive on-demand renders only while the outline is animating; stops once completed
  const pump = () => {
    if (viewer.isDestroyed()) return;
    viewer.scene.requestRender();
    if (!completed && performance.now() - t0 <= durationMs + 50) {
      requestAnimationFrame(pump);
    }
  };
  requestAnimationFrame(pump);
  return entity;
}

/**
 * Flies camera to the study box centre with heading ~20°, pitch ~ -35°, range ~6 km
 */
export function flyToStudyArea(viewer, centreLat, centreLon) {
  const target = Cesium.Cartesian3.fromDegrees(centreLon, centreLat, 0);
  const heading = Cesium.Math.toRadians(20.0);
  const pitch = Cesium.Math.toRadians(-35.0);
  const range = 6500.0;

  viewer.camera.flyToBoundingSphere(
    new Cesium.BoundingSphere(target, 800.0),
    {
      offset: new Cesium.HeadingPitchRange(heading, pitch, range),
      duration: 2.5,
    }
  );
}
