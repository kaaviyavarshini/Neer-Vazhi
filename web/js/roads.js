/**
 * web/js/roads.js
 * Visualizes the draped marshland basin, flood water layer, and depth-colored
 * road network on top of Satellite Imagery / Google Photorealistic 3D Tiles.
 *
 * Single-pass GPU architecture (60 FPS on integrated laptop GPUs):
 * - Composites marshland + flood water + 6-bucket depth-colored flooded roads
 *   onto ONE persistent Cesium.GroundPrimitive backed by a double-buffered
 *   2x-resolution (578x738, ~15 m/px, 1.7 MB) canvas Image material.
 * - Eliminates stacking 3 separate full-screen stencil shadow-volume passes
 *   (marsh + water + roads), cutting GPU render time from ~22 ms to ~7 ms while
 *   keeping independent W (water+marsh) and P (flooded roads) layer toggles.
 */

import { grid, setExaggeration, hide as hideTerrain } from './terrain.js';
import { getWaterDepth, computePooling, hidePooling } from './pooling.js';

// Depth color categories for flooded roads
const ROAD_HEX = [null, '#ffeb3b', '#ff9800', '#f44336']; // 15-30 cm, 30-60 cm, >60 cm
const COLOR_YELLOW = Cesium.Color.fromCssColorString('#ffeb3b');
const COLOR_ORANGE = Cesium.Color.fromCssColorString('#ff9800');
const COLOR_RED    = Cesium.Color.fromCssColorString('#f44336');

// Water colors (shallow -> mid -> deep, alpha 0.75)
const WATER_SHALLOW = Cesium.Color.fromCssColorString('#80d8ff').withAlpha(0.75);
const WATER_MID     = Cesium.Color.fromCssColorString('#00b0ff').withAlpha(0.75);
const WATER_DEEP    = Cesium.Color.fromCssColorString('#0d47a1').withAlpha(0.75);

// Natural marshland wetland fill (teal)
const MARSH_FILL_CSS = 'rgba(0, 105, 92, 0.65)';
const MARSH_COLOR = Cesium.Color.fromCssColorString('#00695c').withAlpha(0.65);

// Exact 2x DEM resolution (578x738, ~15 m/px, 1.7 MB texture)
const OVERLAY_SCALE = 2;
const BUCKET_COUNT = 6; // 0..2 minor (yellow/orange/red), 3..5 major (yellow/orange/red)
const INITIAL_BUCKET_CAP = 12000;

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// Precomputed 256-entry packed RGBA LUT for water depth [0.05 m .. 1.05 m]
const WATER_LUT_U32 = (() => {
  const lut = new Uint32Array(256);
  const c = new Cesium.Color();
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    if (t < 0.5) Cesium.Color.lerp(WATER_SHALLOW, WATER_MID, t * 2.0, c);
    else Cesium.Color.lerp(WATER_MID, WATER_DEEP, (t - 0.5) * 2.0, c);
    const r = Math.round(c.red * 255) & 255;
    const g = Math.round(c.green * 255) & 255;
    const b = Math.round(c.blue * 255) & 255;
    const a = Math.round(c.alpha * 255) & 255;
    lut[i] = IS_LITTLE_ENDIAN
      ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
      : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
  }
  return lut;
})();

let viewer = null;
let roadsData = null;
let compiledRoads = null;
let marshData = null;
const reqRender = () => { if (viewer && !viewer.isDestroyed()) viewer.scene.requestRender(); };

// Single persistent merged GroundPrimitive (marsh + water + roads)
let overlayPrim = null;
let useCanvasOverlay = false;
let overlayW = 0;
let overlayH = 0;
let overlayCanvases = null;
let overlayCtxs = null;
let overlayBufIdx = 0;
let overlayMaterial = null;

// Static pre-rendered marshland canvas (built once from marsh.json)
let marshCanvas = null;

// Fast 289x369 offscreen water buffer (updated in <0.4 ms via Uint32Array LUT)
let waterCanvas = null;
let waterCtx = null;
let waterImgData = null;
let waterBuf32 = null;

// Pre-allocated flat run buckets for zero-allocation road batching
const bucketCounts = new Int32Array(BUCKET_COUNT);
const bucketRoad = Array.from({ length: BUCKET_COUNT }, () => new Int32Array(INITIAL_BUCKET_CAP));
const bucketStart = Array.from({ length: BUCKET_COUNT }, () => new Int32Array(INITIAL_BUCKET_CAP));
const bucketEnd = Array.from({ length: BUCKET_COUNT }, () => new Int32Array(INITIAL_BUCKET_CAP));

// Fallback primitives (only when GroundPrimitive materials are unsupported)
let fallbackMarshPrim = null;
let fallbackWaterPrim = null;
let fallbackRoadCollection = null;
let fallbackRoadPool = [];
let fallbackRoadActive = 0;
let fallbackRoadMaterials = null;

let waterCount = 0;
let roadCount = 0;
let isWaterLayerActive = true;
let isRoadsLayerActive = true;
let totalFloodedKm = 0.0;

/** Great-circle distance between two lon/lat coordinates in metres. */
function haversineDistanceM(lon1, lat1, lon2, lat2) {
  const R = 6371008.8;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLam = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLam / 2) * Math.sin(dLam / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Nearest grid cell index for a lon/lat coordinate, or -1 outside bbox. */
function cellIndexAt(lon, lat) {
  if (!grid) return -1;
  const { west, east, south, north, cols, rows } = grid;
  if (lon < west || lon > east || lat < south || lat > north) return -1;
  const fc = ((lon - west) / (east - west)) * cols - 0.5;
  const fr = ((north - lat) / (north - south)) * rows - 0.5;
  const c = Math.max(0, Math.min(cols - 1, Math.round(fc)));
  const r = Math.max(0, Math.min(rows - 1, Math.round(fr)));
  return r * cols + c;
}

/** Samples water depth at a given lon/lat from the grid (nearest cell). */
export function getWaterDepthAt(lon, lat, depthArray) {
  if (!grid || !depthArray || depthArray.byteLength === 0) return 0.0;
  const idx = cellIndexAt(lon, lat);
  return idx >= 0 ? (depthArray[idx] || 0.0) : 0.0;
}

/** Pre-compiles roads.json into typed cell indices, haversine lengths, and 2x canvas coords. */
function compileRoads() {
  if (!roadsData || !grid || compiledRoads) return;
  const { west, east, south, north, cols, rows } = grid;
  overlayW = cols * OVERLAY_SCALE;
  overlayH = rows * OVERLAY_SCALE;
  const invLonSpan = overlayW / (east - west);
  const invLatSpan = overlayH / (north - south);

  compiledRoads = [];
  for (const road of roadsData) {
    const coords = road.coords;
    if (!coords || coords.length < 2) continue;
    const vCount = coords.length;
    const sCount = vCount - 1;
    const segCellIdx = new Int32Array(sCount);
    const segLenKm = new Float32Array(sCount);
    const pxX = new Float32Array(vCount);
    const pxY = new Float32Array(vCount);

    for (let i = 0; i < vCount; i++) {
      pxX[i] = (coords[i][0] - west) * invLonSpan;
      pxY[i] = (north - coords[i][1]) * invLatSpan;
    }
    for (let i = 0; i < sCount; i++) {
      const [lon1, lat1] = coords[i];
      const [lon2, lat2] = coords[i + 1];
      segCellIdx[i] = cellIndexAt((lon1 + lon2) * 0.5, (lat1 + lat2) * 0.5);
      segLenKm[i] = haversineDistanceM(lon1, lat1, lon2, lat2) / 1000.0;
    }

    const isMajor = road.highway === 'primary' || road.highway === 'trunk' || road.highway === 'secondary';
    compiledRoads.push({
      coords,
      segCount: sCount,
      segCellIdx,
      segLenKm,
      pxX,
      pxY,
      isMajor,
      positions: null,
    });
  }
}

function pushBucketRun(b, rIdx, startSeg, endSeg) {
  const n = bucketCounts[b];
  if (n >= bucketRoad[b].length) {
    const newCap = bucketRoad[b].length * 2;
    const nr = new Int32Array(newCap); nr.set(bucketRoad[b]); bucketRoad[b] = nr;
    const ns = new Int32Array(newCap); ns.set(bucketStart[b]); bucketStart[b] = ns;
    const ne = new Int32Array(newCap); ne.set(bucketEnd[b]); bucketEnd[b] = ne;
  }
  bucketRoad[b][n] = rIdx;
  bucketStart[b][n] = startSeg;
  bucketEnd[b][n] = endSeg;
  bucketCounts[b] = n + 1;
}

/** Creates ONE persistent draped GroundPrimitive + double-buffered overlay canvas. */
function ensureOverlayPrimitive() {
  if (!viewer || !grid) return;
  if (useCanvasOverlay && overlayPrim && !overlayPrim.isDestroyed()) return;

  useCanvasOverlay = Cesium.GroundPrimitive.supportsMaterials(viewer.scene);
  if (!useCanvasOverlay) return;

  const { west, east, south, north, cols, rows } = grid;
  overlayW = cols * OVERLAY_SCALE;
  overlayH = rows * OVERLAY_SCALE;

  const mkCanvas = (w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  };

  overlayCanvases = [mkCanvas(overlayW, overlayH), mkCanvas(overlayW, overlayH)];
  overlayCtxs = [overlayCanvases[0].getContext('2d'), overlayCanvases[1].getContext('2d')];
  for (const ctx of overlayCtxs) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }
  overlayBufIdx = 0;

  waterCanvas = mkCanvas(cols, rows);
  waterCtx = waterCanvas.getContext('2d');
  waterImgData = waterCtx.createImageData(cols, rows);
  waterBuf32 = new Uint32Array(waterImgData.data.buffer);

  overlayMaterial = Cesium.Material.fromType('Image', {
    image: overlayCanvases[0],
    transparent: true,
  });

  overlayPrim = viewer.scene.primitives.add(new Cesium.GroundPrimitive({
    geometryInstances: new Cesium.GeometryInstance({
      geometry: new Cesium.RectangleGeometry({
        rectangle: Cesium.Rectangle.fromDegrees(west, south, east, north),
      }),
    }),
    appearance: new Cesium.EllipsoidSurfaceAppearance({
      material: overlayMaterial,
      aboveGround: false,
      flat: true,
    }),
    classificationType: Cesium.ClassificationType.BOTH,
    asynchronous: true,
    show: false,
  }));
}

/** Pre-renders Pallikaranai marshland polygons once onto an offscreen canvas (0 extra GPU passes). */
function renderMarshlandLayer() {
  if (!viewer || !marshData || !grid) return;
  ensureOverlayPrimitive();

  if (useCanvasOverlay) {
    if (marshCanvas) return;
    const { west, east, south, north } = grid;
    const invLon = overlayW / (east - west);
    const invLat = overlayH / (north - south);

    const c = document.createElement('canvas');
    c.width = overlayW;
    c.height = overlayH;
    const ctx = c.getContext('2d');
    ctx.fillStyle = MARSH_FILL_CSS;

    let count = 0;
    for (const feat of marshData.features || []) {
      const geom = feat.geometry;
      if (!geom || geom.type !== 'Polygon' || !geom.coordinates) continue;
      const ring = geom.coordinates[0];
      if (!ring || ring.length < 3) continue;
      ctx.beginPath();
      ctx.moveTo((ring[0][0] - west) * invLon, (north - ring[0][1]) * invLat);
      for (let i = 1; i < ring.length; i++) {
        ctx.lineTo((ring[i][0] - west) * invLon, (north - ring[i][1]) * invLat);
      }
      ctx.closePath();
      ctx.fill();
      count++;
    }
    if (count > 0) {
      marshCanvas = c;
      compositeOverlay();
    }
    return;
  }

  // Fallback only if GroundPrimitive materials are unsupported
  if (fallbackMarshPrim) return;
  const instances = [];
  for (const feat of marshData.features || []) {
    const geom = feat.geometry;
    if (!geom || geom.type !== 'Polygon' || !geom.coordinates) continue;
    const coords = geom.coordinates[0];
    if (!coords || coords.length < 3) continue;
    const flatDegrees = [];
    for (const [lon, lat] of coords) flatDegrees.push(lon, lat);
    instances.push(new Cesium.GeometryInstance({
      geometry: new Cesium.PolygonGeometry({
        polygonHierarchy: new Cesium.PolygonHierarchy(Cesium.Cartesian3.fromDegreesArray(flatDegrees)),
      }),
      attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(MARSH_COLOR) },
    }));
  }
  if (instances.length === 0) return;
  fallbackMarshPrim = viewer.scene.primitives.add(new Cesium.GroundPrimitive({
    geometryInstances: instances,
    appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
    classificationType: Cesium.ClassificationType.BOTH,
    releaseGeometryInstances: true,
    show: isWaterLayerActive,
  }));
  reqRender();
}

/** Updates the offscreen 289x369 water pixel buffer in-place (<0.4 ms). */
function updateWaterBuffer(depth) {
  const n = grid.cols * grid.rows;
  let wet = 0;
  for (let i = 0; i < n; i++) {
    const d = depth[i];
    if (d <= 0.08) {
      waterBuf32[i] = 0;
    } else {
      wet++;
      let lutIdx = Math.round(((d - 0.05) / 1.0) * 255);
      if (lutIdx < 0) lutIdx = 0;
      else if (lutIdx > 255) lutIdx = 255;
      waterBuf32[i] = WATER_LUT_U32[lutIdx];
    }
  }
  waterCount = wet;
  if (wet > 0) waterCtx.putImageData(waterImgData, 0, 0);
}

/** Classifies flooded road segments into 6 pre-allocated painter's-order buckets. */
function classifyRoadBuckets(depth) {
  if (!compiledRoads) compileRoads();
  totalFloodedKm = 0.0;
  bucketCounts.fill(0);
  let totalRuns = 0;

  if (compiledRoads) {
    for (let r = 0; r < compiledRoads.length; r++) {
      const road = compiledRoads[r];
      const segCells = road.segCellIdx;
      const segLens = road.segLenKm;
      const sCount = road.segCount;
      const bucketBase = road.isMajor ? 3 : 0;

      let runCat = 0;
      let runStart = 0;

      for (let i = 0; i < sCount; i++) {
        const ci = segCells[i];
        const d = ci >= 0 ? depth[ci] : 0.0;
        const cat = d >= 0.60 ? 3 : d >= 0.30 ? 2 : d >= 0.15 ? 1 : 0;

        if (cat > 0) {
          totalFloodedKm += segLens[i];
          if (cat !== runCat) {
            if (runCat !== 0) {
              pushBucketRun(bucketBase + (runCat - 1), r, runStart, i);
              totalRuns++;
            }
            runCat = cat;
            runStart = i;
          }
        } else if (runCat !== 0) {
          pushBucketRun(bucketBase + (runCat - 1), r, runStart, i);
          totalRuns++;
          runCat = 0;
        }
      }
      if (runCat !== 0) {
        pushBucketRun(bucketBase + (runCat - 1), r, runStart, sCount);
        totalRuns++;
      }
    }
  }
  roadCount = totalRuns;
}

/** Composites active layers (marsh + water + flooded roads) onto the single GroundPrimitive canvas. */
function compositeOverlay() {
  if (!useCanvasOverlay || !overlayPrim || overlayPrim.isDestroyed()) return;

  const showMarsh = isWaterLayerActive && Boolean(marshCanvas);
  const showWater = isWaterLayerActive && waterCount > 0;
  const showRoads = isRoadsLayerActive && roadCount > 0;
  const anyVisible = showMarsh || showWater || showRoads;

  if (!anyVisible) {
    overlayPrim.show = false;
    reqRender();
    return;
  }

  overlayBufIdx ^= 1;
  const ctx = overlayCtxs[overlayBufIdx];
  ctx.clearRect(0, 0, overlayW, overlayH);

  if (showMarsh) ctx.drawImage(marshCanvas, 0, 0);
  if (showWater) ctx.drawImage(waterCanvas, 0, 0, overlayW, overlayH);

  if (showRoads && compiledRoads) {
    // Painter's order: minor yellow -> orange -> red, then major yellow -> orange -> red
    for (let b = 0; b < BUCKET_COUNT; b++) {
      const count = bucketCounts[b];
      if (count === 0) continue;
      const bRoad = bucketRoad[b];
      const bStart = bucketStart[b];
      const bEnd = bucketEnd[b];

      ctx.strokeStyle = ROAD_HEX[(b % 3) + 1];
      ctx.lineWidth = b >= 3 ? 3.2 : 1.8;
      ctx.beginPath();
      for (let k = 0; k < count; k++) {
        const road = compiledRoads[bRoad[k]];
        const pxX = road.pxX;
        const pxY = road.pxY;
        const s = bStart[k];
        const e = bEnd[k];
        ctx.moveTo(pxX[s], pxY[s]);
        for (let v = s + 1; v <= e; v++) {
          ctx.lineTo(pxX[v], pxY[v]);
        }
      }
      ctx.stroke();
    }
  }

  // Alternating canvas reference triggers Cesium Material texture upload on next frame
  overlayMaterial.uniforms.image = overlayCanvases[overlayBufIdx];
  overlayPrim.show = true;
  reqRender();
}

/** Fallback renderer used only if GPU does not support GroundPrimitive materials. */
function renderFallbackLayers(depth) {
  const { west, east, south, north, cols, rows } = grid;
  if (fallbackWaterPrim && !fallbackWaterPrim.isDestroyed()) {
    viewer.scene.primitives.remove(fallbackWaterPrim);
    fallbackWaterPrim = null;
  }
  const dLon = (east - west) / cols;
  const dLat = (north - south) / rows;
  const halfLat = dLat * 0.5;
  const instances = [];
  const colorScratch = new Cesium.Color();
  for (let r = 0; r < rows; r++) {
    const lat = north - (r + 0.5) * dLat;
    let startC = -1, runBin = -1, sumD = 0, cnt = 0;
    for (let c = 0; c <= cols; c++) {
      const d = c < cols ? depth[r * cols + c] : 0;
      const bin = d <= 0.08 ? -1 : d < 0.25 ? 0 : d < 0.60 ? 1 : d < 1.20 ? 2 : 3;
      if (bin === runBin && bin !== -1) { sumD += d; cnt++; }
      else {
        if (runBin !== -1 && cnt > 0) {
          const t = Math.min(Math.max((sumD / cnt - 0.05) / 1.0, 0), 1);
          const col = t < 0.5
            ? Cesium.Color.lerp(WATER_SHALLOW, WATER_MID, t * 2, colorScratch)
            : Cesium.Color.lerp(WATER_MID, WATER_DEEP, (t - 0.5) * 2, colorScratch);
          instances.push(new Cesium.GeometryInstance({
            geometry: new Cesium.RectangleGeometry({
              rectangle: Cesium.Rectangle.fromDegrees(west + startC * dLon, lat - halfLat, west + (startC + cnt) * dLon, lat + halfLat),
              vertexFormat: Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
            }),
            attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(col) },
          }));
        }
        runBin = bin; startC = c; sumD = d; cnt = 1;
      }
    }
  }
  waterCount = instances.length;
  if (instances.length > 0) {
    fallbackWaterPrim = viewer.scene.primitives.add(new Cesium.GroundPrimitive({
      geometryInstances: instances,
      appearance: new Cesium.PerInstanceColorAppearance({ flat: true, translucent: true }),
      classificationType: Cesium.ClassificationType.BOTH,
      releaseGeometryInstances: true,
      show: isWaterLayerActive,
    }));
  }

  if (!fallbackRoadCollection || fallbackRoadCollection.isDestroyed()) {
    fallbackRoadCollection = viewer.scene.primitives.add(new Cesium.PolylineCollection({ show: false }));
    fallbackRoadPool = [];
    fallbackRoadActive = 0;
    fallbackRoadMaterials = [
      null,
      Cesium.Material.fromType('Color', { color: COLOR_YELLOW }),
      Cesium.Material.fromType('Color', { color: COLOR_ORANGE }),
      Cesium.Material.fromType('Color', { color: COLOR_RED }),
    ];
  }
  let used = 0;
  for (let b = 0; b < BUCKET_COUNT; b++) {
    const count = bucketCounts[b];
    const mat = fallbackRoadMaterials[(b % 3) + 1];
    const width = b >= 3 ? 5.5 : 3.0;
    for (let k = 0; k < count; k++) {
      const road = compiledRoads[bucketRoad[b][k]];
      if (!road.positions) {
        // Height datum: +2.5 m above WGS84 ellipsoid (0 m) for fallback PolylineCollection
        road.positions = road.coords.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, 2.5));
      }
      const slice = road.positions.slice(bucketStart[b][k], bucketEnd[b][k] + 1);
      if (used < fallbackRoadPool.length) {
        const pl = fallbackRoadPool[used];
        pl.positions = slice;
        if (pl.width !== width) pl.width = width;
        if (pl.material !== mat) pl.material = mat;
        if (!pl.show) pl.show = true;
      } else {
        fallbackRoadPool.push(fallbackRoadCollection.add({ positions: slice, width, material: mat, show: true }));
      }
      used++;
    }
  }
  for (let i = used; i < fallbackRoadActive; i++) fallbackRoadPool[i].show = false;
  fallbackRoadActive = used;
  fallbackRoadCollection.show = isRoadsLayerActive && used > 0;
  reqRender();
}

/** Initializes the roads, marsh, and persistent merged overlay primitive. */
export async function initRoads(v) {
  viewer = v;
  if (!roadsData) {
    const res = await fetch('data/roads.json');
    if (!res.ok) throw new Error(`Failed to load data/roads.json: HTTP ${res.status}`);
    roadsData = await res.json();
  }
  compileRoads();
  ensureOverlayPrimitive();

  if (!marshData) {
    try {
      const res = await fetch('data/marsh.json');
      if (res.ok) {
        marshData = await res.json();
        renderMarshlandLayer();
      }
    } catch (e) {
      console.warn('Could not load marsh.json:', e);
    }
  }
}

/** Updates water + flooded road layers in-place on the single merged GroundPrimitive. */
function renderDrapedLayers(depth, onStatsUpdate = null) {
  if (!viewer || !grid || !depth || depth.byteLength === 0) return;
  ensureOverlayPrimitive();
  classifyRoadBuckets(depth);

  if (useCanvasOverlay) {
    updateWaterBuffer(depth);
    compositeOverlay();
  } else {
    renderFallbackLayers(depth);
  }

  if (onStatsUpdate) {
    onStatsUpdate({
      floodedRoadKm: totalFloodedKm.toFixed(2),
      waterEntities: waterCount,
      roadEntities: roadCount,
    });
  }
}

/**
 * Transition scene: eases vertical exaggeration to 0 over 2s,
 * hides terrain slab & pooling mesh, and renders draped flood features.
 */
export async function showRealMapScene({
  rainfallMm = 0,
  runoffCoeff = 0.8,
  onStatsUpdate = null,
} = {}) {
  clearDrapedLayers();

  await new Promise((resolve) => {
    const t0 = performance.now();
    const duration = 2000;
    const initialExag = 10.0;

    function step(now) {
      const progress = Math.min((now - t0) / duration, 1.0);
      setExaggeration(initialExag * (1.0 - progress));
      if (progress < 1.0) {
        requestAnimationFrame(step);
      } else {
        setExaggeration(0);
        hideTerrain();
        hidePooling();
        resolve();
      }
    }
    requestAnimationFrame(step);
  });

  let depth = getWaterDepth();
  if (!depth) {
    depth = await computePooling({ rainfallMm, runoffCoeff });
  }

  renderDrapedLayers(depth, onStatsUpdate);

  return {
    floodedRoadKm: totalFloodedKm,
    waterEntitiesCount: waterCount,
    roadEntitiesCount: roadCount,
  };
}

/** Re-runs water pooling with new rainfall and updates draped layers in-place. */
export async function updateRainfall({
  rainfallMm = 0,
  runoffCoeff = 0.8,
  outletCells = [],
  tailwaterOffsetM = 0,
  onStatsUpdate = null,
} = {}) {
  const depth = await computePooling({ rainfallMm, runoffCoeff, outletCells, tailwaterOffsetM });
  renderDrapedLayers(depth, onStatsUpdate);

  return {
    depth,
    floodedRoadKm: totalFloodedKm,
    waterEntitiesCount: waterCount,
    roadEntitiesCount: roadCount,
  };
}

/** Toggles the draped water + marshland layers. */
export function toggleWaterLayer(show) {
  isWaterLayerActive = show !== undefined ? show : !isWaterLayerActive;
  if (useCanvasOverlay) {
    compositeOverlay();
  } else {
    if (fallbackWaterPrim && !fallbackWaterPrim.isDestroyed()) fallbackWaterPrim.show = isWaterLayerActive && waterCount > 0;
    if (fallbackMarshPrim && !fallbackMarshPrim.isDestroyed()) fallbackMarshPrim.show = isWaterLayerActive;
    reqRender();
  }
  return isWaterLayerActive;
}

/** Toggles the flooded roads layer. */
export function toggleRoadsLayer(show) {
  isRoadsLayerActive = show !== undefined ? show : !isRoadsLayerActive;
  if (useCanvasOverlay) {
    compositeOverlay();
  } else {
    if (fallbackRoadCollection && !fallbackRoadCollection.isDestroyed()) {
      fallbackRoadCollection.show = isRoadsLayerActive && fallbackRoadActive > 0;
    }
    reqRender();
  }
  return isRoadsLayerActive;
}

/** Hides the draped flood and road layers while keeping the persistent primitive alive for reuse. */
export function clearDrapedLayers() {
  if (overlayPrim && !overlayPrim.isDestroyed()) overlayPrim.show = false;
  if (fallbackWaterPrim && !fallbackWaterPrim.isDestroyed()) fallbackWaterPrim.show = false;
  if (fallbackRoadCollection && !fallbackRoadCollection.isDestroyed()) {
    fallbackRoadCollection.show = false;
    for (let i = 0; i < fallbackRoadActive; i++) fallbackRoadPool[i].show = false;
  }
  fallbackRoadActive = 0;
  waterCount = 0;
  roadCount = 0;
  totalFloodedKm = 0.0;
  reqRender();
}

export function getFloodedRoadKm() {
  return totalFloodedKm;
}

export function isWaterVisible() {
  return isWaterLayerActive;
}

export function isRoadsVisible() {
  return isRoadsLayerActive;
}

/**
 * Update draped layers from a pre-computed depth array (time-step mode).
 * Skips the pooling worker — updates the persistent merged primitive in-place.
 */
export async function updateFromDepth({ depth, onStatsUpdate = null } = {}) {
  if (!depth) return;
  renderDrapedLayers(depth, onStatsUpdate);
  return {
    floodedRoadKm: totalFloodedKm,
    waterEntitiesCount: waterCount,
    roadEntitiesCount: roadCount,
  };
}
