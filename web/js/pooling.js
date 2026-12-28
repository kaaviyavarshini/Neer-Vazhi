/**
 * web/js/pooling.js
 * Visualizes the water depth layer over the 10x exaggerated terrain slab.
 *
 * Runs pooling.worker.js off the main thread.
 * Renders flooded cells (> 5 cm) using ONE persistent batched Cesium.Primitive
 * of aggregated 3x3 local-ENU quad GeometryInstances with per-instance color
 * and show attributes (1 draw call, updated in-place without destroy/recreate).
 * Vertical rise over 5 seconds animates solely via modelMatrix (0 per-frame
 * vertex work, stays aligned with terrain.js on both Satellite and 3D Tiles).
 */

import { burnRoads } from './road-burn.js';
import {
  grid,
  prepare as prepareTerrain,
  getFrame,
  getExaggeration,
} from './terrain.js';

// Color gradient for water depth
// Shallow: #80d8ff (alpha 0.65) -> Mid: #0091ea (0.80) -> Deep: #0d47a1 (0.90)
const COLOR_SHALLOW = Cesium.Color.fromCssColorString('#80d8ff').withAlpha(0.65);
const COLOR_MID     = Cesium.Color.fromCssColorString('#0091ea').withAlpha(0.80);
const COLOR_DEEP    = Cesium.Color.fromCssColorString('#0d47a1').withAlpha(0.90);

const DEPTH_THRESHOLD_M = 0.05; // 5 cm threshold
const ANIM_DURATION_MS = 5000.0; // 5-second rise animation
const BLOCK = 3; // 3x3 DEM cell aggregation (~90 m quads, ~11,931 instances)

// Precomputed 64-entry RGBA Uint8Array LUT for zero-allocation attribute updates
const POOL_LUT = (() => {
  const lut = new Array(64);
  const c = new Cesium.Color();
  for (let i = 0; i < 64; i++) {
    const t = i / 63;
    if (t < 0.5) Cesium.Color.lerp(COLOR_SHALLOW, COLOR_MID, t * 2.0, c);
    else Cesium.Color.lerp(COLOR_MID, COLOR_DEEP, (t - 0.5) * 2.0, c);
    lut[i] = Cesium.ColorGeometryInstanceAttribute.toValue(c);
  }
  return lut;
})();

const SHOW_TRUE_VAL  = Cesium.ShowGeometryInstanceAttribute.toValue(true);
const SHOW_FALSE_VAL = Cesium.ShowGeometryInstanceAttribute.toValue(false);

let viewer = null;
let worker = null;
let workerBound = false;
let workerInitPromise = null;
let workerInitReqId = 0;
let workerInitResolve = null;
let workerInitReject = null;
let nextReqId = 1;
let burnedHeights = null;

// Double-buffered Transferable ArrayBuffer ping-pong (strictly 2 fixed buffers, zero copy):
// - waterDepthArray: active Float32Array readable on main thread while worker computes
// - spareDepthBuffer: idle ArrayBuffer transferred to worker on next compute request
let waterDepthArray = null;
let spareDepthBuffer = null;
let expectedDepthBytes = 0;

// Single-in-flight latest-wins coalescing so rapid slider scrubs never queue stale worker runs
let inFlightJob = null;
let queuedJob = null;
let dispatchRafId = 0;

// Persistent batched Primitive state (built once, reused forever)
let waterPrim = null;
let bRows = 0;
let bCols = 0;
let blockState = null; // Int16Array: -1 = hidden, 0..63 = visible LUT bin
let poolingEnu = null;
let poolingVisible = false;
let animStartTime = 0;
let showGen = 0;
let preRenderAttached = false;
let riseRafId = 0;
const reqRender = () => { if (viewer && !viewer.isDestroyed()) viewer.scene.requestRender(); };

// Reusable matrix/vector scratch objects (zero allocations per frame)
const scratchTrans = new Cesium.Cartesian3();
const scratchScale = new Cesium.Cartesian3(1, 1, 1);
const scratchMatA  = new Cesium.Matrix4();
const scratchMatB  = new Cesium.Matrix4();

function ensureWorker() {
  if (!worker) {
    worker = new Worker('js/pooling.worker.js', { type: 'module' });
  }
  if (!workerBound) {
    workerBound = true;
    worker.addEventListener('message', onWorkerMessage);
    worker.addEventListener('error', onWorkerError);
  }
  return worker;
}

function takeSpareBuffer(byteLength) {
  if (spareDepthBuffer && spareDepthBuffer.byteLength === byteLength) {
    const buf = spareDepthBuffer;
    spareDepthBuffer = null;
    return buf;
  }
  return new ArrayBuffer(byteLength);
}

function recycleBuffer(buf) {
  if (!buf || buf.byteLength !== expectedDepthBytes) return;
  if (!spareDepthBuffer || spareDepthBuffer.byteLength === 0) {
    spareDepthBuffer = buf;
  }
}

function scheduleQueuedDispatch() {
  if (!queuedJob || inFlightJob || dispatchRafId) return;
  const run = () => {
    dispatchRafId = 0;
    if (!queuedJob || inFlightJob) return;
    const next = queuedJob;
    queuedJob = null;
    dispatchCompute(next.opts, next.waiters);
  };
  if (typeof requestAnimationFrame === 'function') {
    dispatchRafId = requestAnimationFrame(run);
  } else {
    run();
  }
}

function onWorkerMessage(e) {
  const msg = e.data;
  if (!msg) return;

  if (msg.type === 'init' && msg.id === workerInitReqId) {
    const res = workerInitResolve;
    const rej = workerInitReject;
    workerInitResolve = null;
    workerInitReject = null;
    if (msg.status === 'ok') {
      res?.();
    } else {
      workerInitPromise = null;
      rej?.(new Error(msg.error || 'Pooling worker init failed'));
    }
    return;
  }

  if (inFlightJob && msg.id === inFlightJob.id) {
    const job = inFlightJob;
    inFlightJob = null;
    clearTimeout(job.timeoutId);

    if (msg.status === 'ok' && msg.buffer) {
      const prevBuf = waterDepthArray ? waterDepthArray.buffer : null;
      waterDepthArray = new Float32Array(msg.buffer);
      if (prevBuf && prevBuf !== msg.buffer) recycleBuffer(prevBuf);
      for (let i = 0; i < job.waiters.length; i++) {
        job.waiters[i].resolve(waterDepthArray);
      }
    } else {
      if (msg.buffer) recycleBuffer(msg.buffer);
      const err = new Error(msg.error || 'Pooling computation failed');
      for (let i = 0; i < job.waiters.length; i++) {
        job.waiters[i].reject(err);
      }
    }

    if (queuedJob) scheduleQueuedDispatch();
  }
}

function onWorkerError(err) {
  if (workerInitReject) {
    const rej = workerInitReject;
    workerInitResolve = null;
    workerInitReject = null;
    workerInitPromise = null;
    rej(err);
  }
  if (inFlightJob) {
    const job = inFlightJob;
    inFlightJob = null;
    clearTimeout(job.timeoutId);
    for (let i = 0; i < job.waiters.length; i++) job.waiters[i].reject(err);
  }
  if (queuedJob) {
    const q = queuedJob;
    queuedJob = null;
    for (let i = 0; i < q.waiters.length; i++) q.waiters[i].reject(err);
  }
}

/** Initializes the pooling subsystem and worker. */
export function initPooling(v) {
  viewer = v;
  ensureWorker();
}

/** Transfers static burned DEM heights to the worker once and pre-allocates ping-pong buffer. */
async function ensureWorkerInitialized() {
  if (!grid) throw new Error('Terrain grid not initialized');
  if (workerInitPromise) return workerInitPromise;

  workerInitPromise = (async () => {
    const heights = await getModelHeights();
    const w = ensureWorker();
    const n = grid.cols * grid.rows;
    expectedDepthBytes = n * 4;
    if (!spareDepthBuffer || spareDepthBuffer.byteLength !== expectedDepthBytes) {
      spareDepthBuffer = new ArrayBuffer(expectedDepthBytes);
    }

    // Copy once into a Float32Array and transfer ownership to worker (zero copy)
    const heightsCopy = new Float32Array(heights);
    const reqId = nextReqId++;
    workerInitReqId = reqId;

    await new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        if (workerInitReject) {
          workerInitResolve = null;
          workerInitReject = null;
          workerInitPromise = null;
          reject(new Error('Pooling worker init timed out'));
        }
      }, 10000);

      workerInitResolve = () => { clearTimeout(timeoutId); resolve(); };
      workerInitReject = (err) => { clearTimeout(timeoutId); reject(err); };

      w.postMessage(
        {
          type: 'init',
          id: reqId,
          cols: grid.cols,
          rows: grid.rows,
          heightsBuffer: heightsCopy.buffer,
        },
        [heightsCopy.buffer]
      );
    });
  })();

  return workerInitPromise;
}

function dispatchCompute(opts, waiters) {
  const w = ensureWorker();
  const reqId = nextReqId++;
  const transferBuf = takeSpareBuffer(expectedDepthBytes);

  const timeoutId = setTimeout(() => {
    if (inFlightJob && inFlightJob.id === reqId) {
      const job = inFlightJob;
      inFlightJob = null;
      const err = new Error('Pooling calculation timed out');
      for (let i = 0; i < job.waiters.length; i++) job.waiters[i].reject(err);
      if (queuedJob) scheduleQueuedDispatch();
    }
  }, 10000);

  inFlightJob = { id: reqId, waiters, timeoutId };

  // Zero-copy Transferable ArrayBuffer handoff
  w.postMessage(
    {
      type: 'compute',
      id: reqId,
      cellSizeM: grid.cellSizeM || 30,
      rainfallMm: opts.rainfallMm ?? 0,
      runoffCoeff: opts.runoffCoeff ?? 0.8,
      outletCells: opts.outletCells || [],
      tailwaterOffsetM: opts.tailwaterOffsetM || 0,
      buffer: transferBuf,
    },
    [transferBuf]
  );
}

/**
 * Solves water pooling using the background Web Worker with zero-copy Transferable
 * ArrayBuffers and latest-wins coalescing when called rapidly during slider scrubbing.
 */
export async function computePooling(opts = {}) {
  await ensureWorkerInitialized();

  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    if (!inFlightJob && !queuedJob) {
      dispatchCompute(opts, [waiter]);
    } else if (queuedJob) {
      // Coalesce: overwrite stale intermediate params with latest slider value
      queuedJob.opts = opts;
      queuedJob.waiters.push(waiter);
    } else {
      queuedJob = { opts, waiters: [waiter] };
    }
  });
}

/** Terrain for the water model: grid heights with roads burned in (area.json roadBurnM; 0 = off). */
async function getModelHeights() {
  if (burnedHeights || !grid) return burnedHeights || grid.heights;
  const get = async (url) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000); // fetch timeout (Phase 2 rule 4)
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status} loading ${url}`);
      return await r.json();
    } finally { clearTimeout(t); }
  };
  const area = await get('data/area.json');
  const burn = area.roadBurnM ?? 0;
  const roads = burn > 0 ? await get('data/roads.json') : null;
  burnedHeights = burnRoads(grid.heights, grid, roads, burn);
  return burnedHeights;
}

/**
 * Builds ONE persistent batched Cesium.Primitive of 3x3 local-ENU quads aligned
 * to terrain.js's ENU frame (baseHeight = tileH + 2 m, local Z = demH - minH).
 * Scaling Z by exaggeration places the water mesh directly over the slab on
 * both Esri Satellite (0 m) and Google 3D Tiles (~ -85 m).
 */
async function ensurePoolingPrimitive() {
  if (waterPrim && !waterPrim.isDestroyed()) return;
  if (!getFrame()) await prepareTerrain();
  const frame = getFrame();
  if (!frame || !viewer) return;

  poolingEnu = frame.enu;
  const localPos = frame.pos;
  const { rows, cols } = grid;
  bRows = Math.ceil(rows / BLOCK);
  bCols = Math.ceil(cols / BLOCK);
  const totalBlocks = bRows * bCols;

  const instances = new Array(totalBlocks);
  const defaultColor = Cesium.ColorGeometryInstanceAttribute.fromColor(COLOR_SHALLOW);
  const defaultShow = new Cesium.ShowGeometryInstanceAttribute(false);
  const quadIndices = new Uint16Array([0, 1, 2, 0, 2, 3]);

  let bIdx = 0;
  for (let br = 0; br < bRows; br++) {
    const r0 = br * BLOCK;
    const r1 = Math.min(r0 + BLOCK, rows - 1);
    for (let bc = 0; bc < bCols; bc++) {
      const c0 = bc * BLOCK;
      const c1 = Math.min(c0 + BLOCK, cols - 1);

      // Four corner cell indices in terrain.js's local ENU vertex array
      const iNW = (r0 * cols + c0) * 3;
      const iNE = (r0 * cols + c1) * 3;
      const iSE = (r1 * cols + c1) * 3;
      const iSW = (r1 * cols + c0) * 3;

      // Local Z = max corner relief + 0.12 m clearance so water clears the DEM slab
      const z = Math.max(
        localPos[iNW + 2],
        localPos[iNE + 2],
        localPos[iSE + 2],
        localPos[iSW + 2]
      ) + 0.12;

      const verts = new Float64Array([
        localPos[iSW], localPos[iSW + 1], z,
        localPos[iSE], localPos[iSE + 1], z,
        localPos[iNE], localPos[iNE + 1], z,
        localPos[iNW], localPos[iNW + 1], z,
      ]);

      const geometry = new Cesium.Geometry({
        attributes: {
          position: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.DOUBLE,
            componentsPerAttribute: 3,
            values: verts,
          }),
        },
        indices: quadIndices,
        primitiveType: Cesium.PrimitiveType.TRIANGLES,
        boundingSphere: Cesium.BoundingSphere.fromVertices(verts),
      });

      instances[bIdx] = new Cesium.GeometryInstance({
        id: bIdx,
        geometry,
        attributes: { color: defaultColor, show: defaultShow },
      });
      bIdx++;
    }
  }

  blockState = new Int16Array(totalBlocks);
  blockState.fill(-1);

  waterPrim = viewer.scene.primitives.add(new Cesium.Primitive({
    geometryInstances: instances,
    appearance: new Cesium.PerInstanceColorAppearance({
      flat: true,
      translucent: true,
      closed: false,
    }),
    modelMatrix: Cesium.Matrix4.clone(poolingEnu),
    releaseGeometryInstances: false,
    asynchronous: false,
    show: false,
  }));
}

/** Updates per-instance color and show attributes in-place for changed blocks only. */
function applyDepthToPooling(depth) {
  if (!waterPrim || waterPrim.isDestroyed() || !waterPrim.ready) return 0;
  const { rows, cols } = grid;
  let wetBlocks = 0;

  let bIdx = 0;
  for (let br = 0; br < bRows; br++) {
    const r0 = br * BLOCK;
    const rEnd = Math.min(r0 + BLOCK, rows);
    for (let bc = 0; bc < bCols; bc++) {
      const c0 = bc * BLOCK;
      const cEnd = Math.min(c0 + BLOCK, cols);

      let maxD = 0.0;
      for (let r = r0; r < rEnd; r++) {
        const rowOff = r * cols;
        for (let c = c0; c < cEnd; c++) {
          const d = depth[rowOff + c];
          if (d > maxD) maxD = d;
        }
      }

      let nextState = -1;
      if (maxD > DEPTH_THRESHOLD_M) {
        wetBlocks++;
        let bin = Math.round(((maxD - 0.05) / 1.0) * 63);
        if (bin < 0) bin = 0;
        else if (bin > 63) bin = 63;
        nextState = bin;
      }

      if (blockState[bIdx] !== nextState) {
        const attr = waterPrim.getGeometryInstanceAttributes(bIdx);
        if (attr) {
          if (nextState >= 0) {
            attr.color = POOL_LUT[nextState];
            if (blockState[bIdx] < 0) attr.show = SHOW_TRUE_VAL;
          } else {
            attr.show = SHOW_FALSE_VAL;
          }
        }
        blockState[bIdx] = nextState;
      }
      bIdx++;
    }
  }
  return wetBlocks;
}

/** Updates modelMatrix once per frame while visible (smooth 5s rise + exag sync). */
function updatePoolingMatrix() {
  if (!poolingVisible || !waterPrim || waterPrim.isDestroyed() || !poolingEnu) return;
  const elapsed = performance.now() - animStartTime;
  const progress = Math.min(Math.max(elapsed / ANIM_DURATION_MS, 0.0), 1.0);
  const eased = 1.0 - (1.0 - progress) * (1.0 - progress);

  const exag = Math.max(getExaggeration() || 10.0, 1e-3);
  // Rise smoothly out of terrain depressions over 5 seconds; tracks exag down to 0 cleanly
  const riseOffsetM = (-0.30 * (1.0 - eased) + 0.15 * eased) * exag;

  Cesium.Cartesian3.fromElements(0, 0, riseOffsetM, scratchTrans);
  Cesium.Matrix4.multiplyByTranslation(poolingEnu, scratchTrans, scratchMatA);
  Cesium.Cartesian3.fromElements(1, 1, exag, scratchScale);
  Cesium.Matrix4.multiplyByScale(scratchMatA, scratchScale, scratchMatB);
  Cesium.Matrix4.clone(scratchMatB, waterPrim.modelMatrix);
}

function attachPreRender() {
  if (!viewer || viewer.isDestroyed() || preRenderAttached) return;
  viewer.scene.preRender.addEventListener(updatePoolingMatrix);
  preRenderAttached = true;
}

function detachPreRender() {
  if (!viewer || viewer.isDestroyed() || !preRenderAttached) return;
  viewer.scene.preRender.removeEventListener(updatePoolingMatrix);
  preRenderAttached = false;
}

function stopRisePump() {
  if (riseRafId) {
    cancelAnimationFrame(riseRafId);
    riseRafId = 0;
  }
}

function startRisePump(myGen) {
  stopRisePump();
  const step = () => {
    riseRafId = 0;
    if (!poolingVisible || myGen !== showGen || !viewer || viewer.isDestroyed()) return;
    updatePoolingMatrix();
    reqRender();
    if (performance.now() - animStartTime < ANIM_DURATION_MS) {
      riseRafId = requestAnimationFrame(step);
    }
  };
  riseRafId = requestAnimationFrame(step);
}

function waitForPrimitiveReady(prim, myGen) {
  if (prim.ready) return Promise.resolve(true);
  reqRender();
  return new Promise((resolve) => {
    const check = () => {
      if (myGen !== showGen || !prim || prim.isDestroyed()) return resolve(false);
      if (prim.ready) return resolve(true);
      reqRender();
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}

/**
 * Computes water depth and shows the persistent batched water mesh over the
 * terrain slab, animating vertical rise smoothly over 5 seconds.
 */
export async function showPooling({ rainfallMm = 0, runoffCoeff = 0.8 } = {}) {
  const myGen = ++showGen;
  poolingVisible = false;
  stopRisePump();
  detachPreRender();
  if (waterPrim && !waterPrim.isDestroyed()) {
    waterPrim.show = false;
    reqRender();
  }

  console.log(`[Pooling] Computing water model: ${rainfallMm} mm rain (C=${runoffCoeff})...`);
  const depth = await computePooling({ rainfallMm, runoffCoeff });
  if (myGen !== showGen) return;

  await ensurePoolingPrimitive();
  if (myGen !== showGen || !waterPrim || waterPrim.isDestroyed()) return;

  // Trigger at least one frame so synchronous Primitive finishes WebGL initialization
  if (!waterPrim.ready) {
    waterPrim.show = true;
    const ok = await waitForPrimitiveReady(waterPrim, myGen);
    if (!ok || myGen !== showGen) return;
  }

  const wetBlocks = applyDepthToPooling(depth);
  console.log(`[Pooling] Flooded 3x3 blocks (>5cm): ${wetBlocks} / ${bRows * bCols}`);

  if (wetBlocks === 0) {
    waterPrim.show = false;
    reqRender();
    return;
  }

  animStartTime = performance.now();
  poolingVisible = true;
  updatePoolingMatrix();
  waterPrim.show = true;
  attachPreRender();
  reqRender();
  startRisePump(myGen);
}

/** Hides the water mesh without destroying the persistent batched primitive. */
export function hidePooling() {
  showGen++;
  poolingVisible = false;
  stopRisePump();
  detachPreRender();
  if (waterPrim && !waterPrim.isDestroyed()) {
    waterPrim.show = false;
    reqRender();
  }
}

/** Gets raw water depth array from last computation. */
export function getWaterDepth() {
  return waterDepthArray;
}
