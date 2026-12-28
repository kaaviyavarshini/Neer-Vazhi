/**
 * web/js/rain.js
 * High-performance raindrop simulation over the exaggerated terrain slab.
 *
 * Rendering architecture:
 * - Single persistent Cesium.PointPrimitiveCollection reused across init/start/stop.
 * - Pre-allocated Float64Array (pPositions) updated in-place each frame.
 * - Zero getHeightAt(), zero Cartesian3.fromDegrees(), and zero heap allocations
 *   inside the animation loop.
 * - Aligns directly to terrain.js's local ENU frame (pointCollection.modelMatrix = frame.enu)
 *   so drops land and roll cleanly on the slab in both Satellite and Google 3D Tiles modes.
 */

import { grid, getExaggeration, getFrame } from './terrain.js';

// Configuration constants
const FALL_ALTITUDE_M = 400.0;
const FALL_SPEED_MPS = 500.0;     // Metres per second vertical fall
const ROLL_MS_PER_CELL = 80.0;    // ~80 ms to cross one cell
const SETTLE_DURATION_MS = 600.0; // Stay in pit briefly before respawn

// Preallocated colors
const COLOR_FALLING = Cesium.Color.fromCssColorString('#ffffff').withAlpha(0.9);
const COLOR_ROLLING = Cesium.Color.fromCssColorString('#80d8ff').withAlpha(0.95);
const COLOR_POOLED  = Cesium.Color.fromCssColorString('#00b0ff').withAlpha(0.95);

// Simulation State
let viewer = null;
let pointCollection = null;
let ptRefs = null; // Direct PointPrimitive handles (avoids pointCollection.get(i) per frame)
let numDrops = 3000;
let isRunning = false;
let animFrameId = null;
let lastTimestamp = 0;
let lastExag = -1;

// Precomputed D8 Flow Graph & Fallback ECEF Lookup (built once per grid)
let graphGridRef = null;
let d8NextCell = null;   // Int32Array(cols * rows) -> index of downhill neighbor, or -1
let arrivals = null;     // Uint32Array(cols * rows) -> counts of drops trapped per cell
let cellBaseEcef = null; // Float64Array(n * 3) -> WGS84 ellipsoid surface point (fallback when no ENU frame)
let cellUp = null;       // Float32Array(n * 3) -> unit surface normal per cell (fallback)

// Pre-allocated Particle Typed Arrays (Length = numDrops)
let pPositions = null; // Float64Array(numDrops * 3): live [x, y, z] updated in-place
let pPhase = null;     // Uint8Array: 0=inactive, 1=falling, 2=rolling, 3=settling
let pCurrIdx = null;   // Int32Array: current grid cell index
let pNextIdx = null;   // Int32Array: target downhill grid cell index
let pFallH = null;     // Float32Array: current drop altitude offset above surface (m)
let pRollT = null;     // Float32Array: progress along current cell-to-cell segment [0, 1]
let pSettleT = null;   // Float32Array: elapsed time settled in pit (ms)

// Reusable scratch objects (strictly zero allocations in frame loop)
const scratchCartesian3 = new Cesium.Cartesian3();
const scratchNormal = new Cesium.Cartesian3();

// FPS Telemetry
let fps = 60.0;
let frameCount = 0;
let fpsLastTime = 0;

/** Precomputes D8 steepest descent lookup table and fallback ECEF surface vectors. */
function buildD8Graph() {
  if (graphGridRef === grid && d8NextCell) return;
  graphGridRef = grid;

  const { west, east, south, north, cols, rows, heights } = grid;
  const n = cols * rows;
  d8NextCell = new Int32Array(n);
  arrivals = new Uint32Array(n);
  cellBaseEcef = new Float64Array(n * 3);
  cellUp = new Float32Array(n * 3);

  const dLon = (east - west) / cols;
  const dLat = (north - south) / rows;

  // Precompute fallback WGS84 ellipsoid base position & up normal once
  for (let r = 0; r < rows; r++) {
    const lat = north - (r + 0.5) * dLat;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const idx3 = idx * 3;
      const lon = west + (c + 0.5) * dLon;
      Cesium.Cartesian3.fromDegrees(lon, lat, 0.0, Cesium.Ellipsoid.WGS84, scratchCartesian3);
      cellBaseEcef[idx3]     = scratchCartesian3.x;
      cellBaseEcef[idx3 + 1] = scratchCartesian3.y;
      cellBaseEcef[idx3 + 2] = scratchCartesian3.z;

      Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(scratchCartesian3, scratchNormal);
      cellUp[idx3]     = scratchNormal.x;
      cellUp[idx3 + 1] = scratchNormal.y;
      cellUp[idx3 + 2] = scratchNormal.z;
    }
  }

  // D8 neighbor offsets (dr, dc, distance metric)
  const SQRT2 = Math.SQRT2;
  const neighbors = [
    [-1,  0, 1.0],
    [ 1,  0, 1.0],
    [ 0, -1, 1.0],
    [ 0,  1, 1.0],
    [-1, -1, SQRT2],
    [-1,  1, SQRT2],
    [ 1, -1, SQRT2],
    [ 1,  1, SQRT2],
  ];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (r === 0 || r === rows - 1 || c === 0 || c === cols - 1) {
        d8NextCell[idx] = -1;
        continue;
      }

      const h0 = heights[idx];
      let maxSlope = 0.0;
      let steepestIdx = -1;

      for (let i = 0; i < 8; i++) {
        const nIdx = (r + neighbors[i][0]) * cols + (c + neighbors[i][1]);
        const slope = (h0 - heights[nIdx]) / neighbors[i][2];
        if (slope > maxSlope) {
          maxSlope = slope;
          steepestIdx = nIdx;
        }
      }

      d8NextCell[idx] = maxSlope > 0 ? steepestIdx : -1;
    }
  }
}

/** Respawns a particle at a random interior grid cell. */
function spawnDrop(i) {
  const { cols, rows } = grid;
  const r = 1 + Math.floor(Math.random() * (rows - 2));
  const c = 1 + Math.floor(Math.random() * (cols - 2));
  const idx = r * cols + c;

  pCurrIdx[i] = idx;
  pNextIdx[i] = idx;
  pFallH[i] = FALL_ALTITUDE_M;
  pRollT[i] = 0.0;
  pSettleT[i] = 0.0;
  pPhase[i] = 1; // Falling

  const pt = ptRefs[i];
  pt.color = COLOR_FALLING;
  pt.pixelSize = 4.0;
  pt.show = true;
}

/** Initializes the rain subsystem, reusing the PointPrimitiveCollection if already created. */
export async function initRain(v, dropCount = 3000) {
  viewer = v;
  numDrops = dropCount;

  if (!grid) {
    throw new Error('terrain.grid must be initialized before initRain');
  }

  buildD8Graph();

  // Allocate or resize particle typed arrays only when needed
  if (!pPhase || pPhase.length !== numDrops) {
    pPositions = new Float64Array(numDrops * 3);
    pPhase = new Uint8Array(numDrops);
    pCurrIdx = new Int32Array(numDrops);
    pNextIdx = new Int32Array(numDrops);
    pFallH = new Float32Array(numDrops);
    pRollT = new Float32Array(numDrops);
    pSettleT = new Float32Array(numDrops);
  }

  // Create PointPrimitiveCollection once; reuse on subsequent calls
  if (!pointCollection || pointCollection.isDestroyed()) {
    pointCollection = viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection({
      blendOption: Cesium.BlendOption.OPAQUE_AND_TRANSLUCENT,
      show: false,
    }));
    ptRefs = new Array(numDrops);
    for (let i = 0; i < numDrops; i++) {
      ptRefs[i] = pointCollection.add({
        position: Cesium.Cartesian3.ZERO,
        color: COLOR_FALLING,
        pixelSize: 4.0,
        show: false,
      });
    }
  } else {
    const existing = pointCollection.length;
    if (existing < numDrops) {
      for (let i = existing; i < numDrops; i++) {
        ptRefs[i] = pointCollection.add({
          position: Cesium.Cartesian3.ZERO,
          color: COLOR_FALLING,
          pixelSize: 4.0,
          show: false,
        });
      }
    } else if (existing > numDrops) {
      for (let i = numDrops; i < existing; i++) {
        ptRefs[i].show = false;
      }
    }
    pointCollection.show = false;
  }

  return true;
}

/** Main simulation step executed every animation frame (strictly zero allocations). */
function tick(timestamp) {
  if (!isRunning) return;

  if (!lastTimestamp) lastTimestamp = timestamp;
  const dtMs = Math.min(timestamp - lastTimestamp, 100.0);
  lastTimestamp = timestamp;

  // FPS tracking
  frameCount++;
  if (timestamp - fpsLastTime >= 1000.0) {
    fps = Math.round((frameCount * 1000.0) / (timestamp - fpsLastTime));
    frameCount = 0;
    fpsLastTime = timestamp;
  }

  const currentExag = getExaggeration() || 1.0;
  const exagChanged = currentExag !== lastExag;
  lastExag = currentExag;

  const rollStep = dtMs / ROLL_MS_PER_CELL;
  const fallStep = (FALL_SPEED_MPS * dtMs) / 1000.0;

  // Height datum: when terrain.js ENU frame is ready, frame.pos stores [x, y, demH - minH]
  // relative to frame.enu (baseHeight = tileH + 2 m). Scaling Z by exag places drops directly
  // on the terrain slab on both Esri Satellite (0 m) and Google 3D Tiles (~ -85 m).
  const frame = getFrame();
  const useEnu = frame !== null;
  const enuPos = useEnu ? frame.pos : null;
  const heights = grid.heights;

  if (useEnu) {
    if (pointCollection.modelMatrix !== frame.enu) {
      pointCollection.modelMatrix = frame.enu;
    }
  } else if (!Cesium.Matrix4.equals(pointCollection.modelMatrix, Cesium.Matrix4.IDENTITY)) {
    pointCollection.modelMatrix = Cesium.Matrix4.IDENTITY;
  }

  for (let i = 0; i < numDrops; i++) {
    const phase = pPhase[i];
    if (phase === 0) continue;

    const pt = ptRefs[i];
    const i3 = i * 3;

    // ── Phase 1: Falling ───────────────────────────────────────────
    if (phase === 1) {
      pFallH[i] -= fallStep;
      const cIdx = pCurrIdx[i];

      if (pFallH[i] <= 0.0) {
        pFallH[i] = 0.0;
        const nextIdx = d8NextCell[cIdx];
        if (nextIdx !== -1) {
          pPhase[i] = 2; // Rolling
          pNextIdx[i] = nextIdx;
          pRollT[i] = 0.0;
          pt.color = COLOR_ROLLING;
          pt.pixelSize = 3.5;
        } else {
          pPhase[i] = 3; // Immediately in a pit
          pSettleT[i] = 0.0;
          arrivals[cIdx]++;
          pt.color = COLOR_POOLED;
          pt.pixelSize = 4.0;
        }
      }

      const c3 = cIdx * 3;
      let x, y, z;
      if (useEnu) {
        x = enuPos[c3];
        y = enuPos[c3 + 1];
        z = enuPos[c3 + 2] * currentExag + pFallH[i] + 0.5;
      } else {
        const h = heights[cIdx] * currentExag + pFallH[i] + 0.5;
        x = cellBaseEcef[c3]     + cellUp[c3]     * h;
        y = cellBaseEcef[c3 + 1] + cellUp[c3 + 1] * h;
        z = cellBaseEcef[c3 + 2] + cellUp[c3 + 2] * h;
      }

      pPositions[i3] = x;
      pPositions[i3 + 1] = y;
      pPositions[i3 + 2] = z;
      scratchCartesian3.x = x;
      scratchCartesian3.y = y;
      scratchCartesian3.z = z;
      pt.position = scratchCartesian3;
      continue;
    }

    // ── Phase 2: Rolling (D8 Steepest Descent) ──────────────────────
    if (phase === 2) {
      pRollT[i] += rollStep;
      let cIdx = pCurrIdx[i];
      let nIdx = pNextIdx[i];

      if (pRollT[i] >= 1.0) {
        cIdx = nIdx;
        pCurrIdx[i] = cIdx;
        const nextDownhill = d8NextCell[cIdx];
        if (nextDownhill !== -1) {
          nIdx = nextDownhill;
          pNextIdx[i] = nIdx;
          pRollT[i] -= 1.0;
        } else {
          pPhase[i] = 3; // Settled in pit or boundary
          pSettleT[i] = 0.0;
          pRollT[i] = 0.0;
          arrivals[cIdx]++;
          pt.color = COLOR_POOLED;
          pt.pixelSize = 4.0;
          nIdx = cIdx;
        }
      }

      const t = pRollT[i] < 0.0 ? 0.0 : (pRollT[i] > 1.0 ? 1.0 : pRollT[i]);
      const c3 = cIdx * 3;
      const n3 = nIdx * 3;
      let x, y, z;
      if (useEnu) {
        const x0 = enuPos[c3],     y0 = enuPos[c3 + 1], z0 = enuPos[c3 + 2];
        const x1 = enuPos[n3],     y1 = enuPos[n3 + 1], z1 = enuPos[n3 + 2];
        x = x0 + t * (x1 - x0);
        y = y0 + t * (y1 - y0);
        z = (z0 + t * (z1 - z0)) * currentExag + 0.5;
      } else {
        const h = (heights[cIdx] + t * (heights[nIdx] - heights[cIdx])) * currentExag + 0.5;
        x = cellBaseEcef[c3]     + t * (cellBaseEcef[n3]     - cellBaseEcef[c3])     + cellUp[c3]     * h;
        y = cellBaseEcef[c3 + 1] + t * (cellBaseEcef[n3 + 1] - cellBaseEcef[c3 + 1]) + cellUp[c3 + 1] * h;
        z = cellBaseEcef[c3 + 2] + t * (cellBaseEcef[n3 + 2] - cellBaseEcef[c3 + 2]) + cellUp[c3 + 2] * h;
      }

      pPositions[i3] = x;
      pPositions[i3 + 1] = y;
      pPositions[i3 + 2] = z;
      scratchCartesian3.x = x;
      scratchCartesian3.y = y;
      scratchCartesian3.z = z;
      pt.position = scratchCartesian3;
      continue;
    }

    // ── Phase 3: Settled in Pit ────────────────────────────────────
    if (phase === 3) {
      pSettleT[i] += dtMs;
      if (pSettleT[i] >= SETTLE_DURATION_MS) {
        spawnDrop(i);
      } else if (exagChanged) {
        const cIdx = pCurrIdx[i];
        const c3 = cIdx * 3;
        let x, y, z;
        if (useEnu) {
          x = enuPos[c3];
          y = enuPos[c3 + 1];
          z = enuPos[c3 + 2] * currentExag + 0.5;
        } else {
          const h = heights[cIdx] * currentExag + 0.5;
          x = cellBaseEcef[c3]     + cellUp[c3]     * h;
          y = cellBaseEcef[c3 + 1] + cellUp[c3 + 1] * h;
          z = cellBaseEcef[c3 + 2] + cellUp[c3 + 2] * h;
        }
        pPositions[i3] = x;
        pPositions[i3 + 1] = y;
        pPositions[i3 + 2] = z;
        scratchCartesian3.x = x;
        scratchCartesian3.y = y;
        scratchCartesian3.z = z;
        pt.position = scratchCartesian3;
      }
    }
  }

  if (viewer && !viewer.isDestroyed()) viewer.scene.requestRender();
  animFrameId = requestAnimationFrame(tick);
}

/** Starts the rain simulation using the existing PointPrimitiveCollection. */
export function start() {
  if (isRunning || !pointCollection || pointCollection.isDestroyed()) return;
  isRunning = true;
  lastTimestamp = 0;
  lastExag = -1;
  fpsLastTime = performance.now();
  frameCount = 0;

  const frame = getFrame();
  pointCollection.modelMatrix = frame ? frame.enu : Cesium.Matrix4.IDENTITY;
  pointCollection.show = true;

  for (let i = 0; i < numDrops; i++) {
    spawnDrop(i);
    pFallH[i] = Math.random() * FALL_ALTITUDE_M;
  }

  if (viewer && !viewer.isDestroyed()) viewer.scene.requestRender();
  animFrameId = requestAnimationFrame(tick);
  console.log(`[Rain] Started simulation with ${numDrops} drops.`);
}

/** Stops the rain simulation and hides the collection without destroying it. */
export function stop() {
  isRunning = false;
  if (animFrameId) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
  if (pPhase) pPhase.fill(0);
  if (pointCollection && !pointCollection.isDestroyed()) {
    pointCollection.show = false;
  }
  if (viewer && !viewer.isDestroyed()) viewer.scene.requestRender();
  console.log('[Rain] Stopped simulation.');
}

/** Whether the rain simulation is currently running. */
export function isRainRunning() {
  return isRunning;
}

/** Returns the cell accumulation counts. */
export function getArrivals() {
  return arrivals;
}

/** Returns current rendering FPS. */
export function getFps() {
  return fps;
}
