/**
 * web/js/pooling-core.js
 * Pure functions for Priority-Flood depression filling (Barnes et al., 2014)
 * and level-pool volume filling with catchment runoff accumulation.
 *
 * Pre-allocated memory model (createPoolingWorkspace + preparePoolingWorkspace):
 * - Allocates fixed Float32Array / Int32Array / Uint8Array buffers once per grid.
 * - Precomputes static terrain hydrology (Priority-Flood spill surface, D8 routing,
 *   topological elevation order, and flat CSR depression basins) once per DEM.
 * - Mutates pre-allocated buffers in-place on every rainfall update with zero
 *   inner-loop allocations and zero Array.prototype.push() calls.
 *
 * Works in both Node.js (ESM) and the browser. Zero external dependencies.
 */

// Module-level 8-neighborhood offsets (hoisted to avoid per-call allocations)
const DR = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const DC = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const DIST = new Float32Array([
  Math.SQRT2, 1.0, Math.SQRT2,
  1.0,             1.0,
  Math.SQRT2, 1.0, Math.SQRT2,
]);

/**
 * Binary Min-Heap Priority Queue holding cell indices ordered by key elevation.
 */
export class MinHeap {
  constructor(initialCapacity = 1024) {
    this.indices = new Int32Array(initialCapacity);
    this.keys = new Float32Array(initialCapacity);
    this.size = 0;
  }

  reset() {
    this.size = 0;
  }

  _grow() {
    const newCap = this.indices.length * 2;
    const newIndices = new Int32Array(newCap);
    const newKeys = new Float32Array(newCap);
    newIndices.set(this.indices);
    newKeys.set(this.keys);
    this.indices = newIndices;
    this.keys = newKeys;
  }

  push(idx, key) {
    if (this.size >= this.indices.length) this._grow();
    let i = this.size++;
    this.indices[i] = idx;
    this.keys[i] = key;

    // Sift up
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[i] < this.keys[p]) {
        const ti = this.indices[i];
        const tk = this.keys[i];
        this.indices[i] = this.indices[p];
        this.keys[i] = this.keys[p];
        this.indices[p] = ti;
        this.keys[p] = tk;
        i = p;
      } else {
        break;
      }
    }
  }

  pop() {
    if (this.size === 0) return -1;
    const minIdx = this.indices[0];
    const last = --this.size;
    if (last > 0) {
      this.indices[0] = this.indices[last];
      this.keys[0] = this.keys[last];

      // Sift down
      let i = 0;
      while (true) {
        let best = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < this.size && this.keys[l] < this.keys[best]) best = l;
        if (r < this.size && this.keys[r] < this.keys[best]) best = r;
        if (best !== i) {
          const ti = this.indices[i];
          const tk = this.keys[i];
          this.indices[i] = this.indices[best];
          this.keys[i] = this.keys[best];
          this.indices[best] = ti;
          this.keys[best] = tk;
          i = best;
        } else {
          break;
        }
      }
    }
    return minIdx;
  }
}

/**
 * Iterative in-place heapsort of indices[start..end-1] ordered by elev[indices[i]].
 * Guaranteed O(m log m) even on flat marsh terrain; zero recursion and zero allocations.
 */
function sortIndicesByElev(indices, start, end, elev, ascending) {
  const len = end - start;
  if (len <= 1) return;

  // For ascending sort build a max-heap; for descending sort build a min-heap
  const siftDown = (rootRel, count) => {
    let root = rootRel;
    while (true) {
      const child = (root << 1) + 1;
      if (child >= count) break;
      let swap = root;
      const eSwap = elev[indices[start + swap]];
      const eChild = elev[indices[start + child]];
      if (ascending ? (eSwap < eChild) : (eSwap > eChild)) {
        swap = child;
      }
      const right = child + 1;
      if (right < count) {
        const eBest = elev[indices[start + swap]];
        const eRight = elev[indices[start + right]];
        if (ascending ? (eBest < eRight) : (eBest > eRight)) {
          swap = right;
        }
      }
      if (swap === root) break;
      const a = start + root;
      const b = start + swap;
      const tmp = indices[a];
      indices[a] = indices[b];
      indices[b] = tmp;
      root = swap;
    }
  };

  for (let i = (len >> 1) - 1; i >= 0; i--) {
    siftDown(i, len);
  }
  for (let last = len - 1; last > 0; last--) {
    const a = start;
    const b = start + last;
    const tmp = indices[a];
    indices[a] = indices[b];
    indices[b] = tmp;
    siftDown(0, last);
  }
}

/**
 * Allocates all fixed-size typed arrays once for a cols x rows grid.
 * Reusing this workspace eliminates per-run GC and typed-array allocations.
 */
export function createPoolingWorkspace(cols, rows) {
  const n = cols * rows;
  return {
    cols,
    rows,
    size: n,
    prepared: false,
    basinCount: 0,
    elevation: new Float32Array(n),
    filled: new Float32Array(n),
    depth: new Float32Array(n),
    runoff: new Float32Array(n),
    visited: new Uint8Array(n),
    queue: new Int32Array(n),
    heap: new MinHeap(Math.max(1024, n)),
    d8Downstream: new Int32Array(n),
    depressionId: new Int32Array(n),
    order: new Int32Array(n),
    basinOffsets: new Int32Array(n + 1),
    basinCells: new Int32Array(n),
    basinCellElevs: new Float32Array(n),
    basinPrefixRelief: new Float32Array(n),
    basinSpillH: new Float32Array(n),
    basinMinH: new Float32Array(n),
    basinMaxCapH: new Float32Array(n),
    basinInflow: new Float32Array(n),
    validOutlets: new Int32Array(1024),
  };
}

/**
 * 1. Priority-Flood algorithm (Barnes et al., 2014)
 * Computes filled[i] = level water would reach if every depression filled to its spill point.
 * Grid boundary cells are treated as the outside outlet / ocean.
 *
 * When `workspace` is passed, mutates workspace.filled in-place with zero allocations.
 *
 * @param {Float32Array|number[]} heights - Elevation array (row-major)
 * @param {number} cols - Number of grid columns
 * @param {number} rows - Number of grid rows
 * @param {Object|null} [workspace=null] - Optional pre-allocated workspace
 * @returns {Float32Array} filled - Elevation of water spill surface
 */
export function priorityFlood(heights, cols, rows, workspace = null) {
  const n = cols * rows;
  const useWs = workspace && workspace.size === n;
  const filled = useWs ? workspace.filled : new Float32Array(n);
  const visited = useWs ? workspace.visited : new Uint8Array(n);
  const pq = useWs ? workspace.heap : new MinHeap(Math.max(1024, (cols + rows) * 2));

  if (useWs) {
    visited.fill(0);
    pq.reset();
  }

  // Initialize boundary cells into the min-heap
  for (let c = 0; c < cols; c++) {
    const top = c;
    const bot = (rows - 1) * cols + c;
    visited[top] = 1;
    filled[top] = heights[top];
    pq.push(top, heights[top]);

    if (rows > 1) {
      visited[bot] = 1;
      filled[bot] = heights[bot];
      pq.push(bot, heights[bot]);
    }
  }

  for (let r = 1; r < rows - 1; r++) {
    const left = r * cols;
    const right = left + (cols - 1);
    visited[left] = 1;
    filled[left] = heights[left];
    pq.push(left, heights[left]);

    visited[right] = 1;
    filled[right] = heights[right];
    pq.push(right, heights[right]);
  }

  while (pq.size > 0) {
    const idx = pq.pop();
    const r = (idx / cols) | 0;
    const c = idx - r * cols;
    const floodLvl = filled[idx];

    for (let i = 0; i < 8; i++) {
      const nr = r + DR[i];
      const nc = c + DC[i];
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;

      const nIdx = nr * cols + nc;
      if (visited[nIdx] === 0) {
        visited[nIdx] = 1;
        const nh = heights[nIdx];
        const nSpill = nh > floodLvl ? nh : floodLvl;
        filled[nIdx] = nSpill;
        pq.push(nIdx, nSpill);
      }
    }
  }

  return filled;
}

/**
 * Precomputes all static terrain hydrology structures inside a pre-allocated workspace:
 * - elevation, Priority-Flood spill surface (filled), D8 downstream links,
 *   flat CSR depression basins (sorted ascending + prefix relief sums), and
 *   topological descending cell order.
 *
 * Runs once per terrain DEM; subsequent rainfall updates mutate only runoff/inflow/depth.
 */
export function preparePoolingWorkspace(ws, heights, cols, rows, precomputedFilled = null) {
  const n = cols * rows;
  const H = ws.elevation;
  if (heights && heights !== H) {
    H.set(heights);
  }

  const F = ws.filled;
  if (precomputedFilled) {
    if (precomputedFilled !== F) F.set(precomputedFilled);
  } else {
    priorityFlood(H, cols, rows, ws);
  }

  // 1. Static D8 steepest descent graph
  const d8 = ws.d8Downstream;
  d8.fill(-1);
  for (let r = 1; r < rows - 1; r++) {
    const rowOff = r * cols;
    for (let c = 1; c < cols - 1; c++) {
      const idx = rowOff + c;
      const h0 = H[idx];
      let maxSlope = 0.0;
      let steepest = -1;

      for (let i = 0; i < 8; i++) {
        const nIdx = (r + DR[i]) * cols + (c + DC[i]);
        const s = (h0 - H[nIdx]) / DIST[i];
        if (s > maxSlope) {
          maxSlope = s;
          steepest = nIdx;
        }
      }
      d8[idx] = maxSlope > 0 ? steepest : -1;
    }
  }

  // 2. Static CSR depression basins via flat Int32Array BFS queue (zero .push() / JS arrays)
  const depId = ws.depressionId;
  const queue = ws.queue;
  const basinOffsets = ws.basinOffsets;
  const basinCells = ws.basinCells;
  const basinCellElevs = ws.basinCellElevs;
  const basinPrefixRelief = ws.basinPrefixRelief;
  const basinSpillH = ws.basinSpillH;
  const basinMinH = ws.basinMinH;
  const basinMaxCapH = ws.basinMaxCapH;

  depId.fill(-1);
  let bCount = 0;
  let cursor = 0;

  for (let i = 0; i < n; i++) {
    if (F[i] > H[i] + 1e-4 && depId[i] === -1) {
      const bId = bCount++;
      const start = cursor;
      basinOffsets[bId] = start;

      const targetSpill = F[i];
      let minElev = H[i];
      let maxCapH = 0.0;

      depId[i] = bId;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;

      while (head < tail) {
        const curr = queue[head++];
        basinCells[cursor++] = curr;
        const hc = H[curr];
        if (hc < minElev) minElev = hc;
        maxCapH += F[curr] - hc;

        const cr = (curr / cols) | 0;
        const cc = curr - cr * cols;
        for (let k = 0; k < 8; k++) {
          const nr = cr + DR[k];
          const nc = cc + DC[k];
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
          const nIdx = nr * cols + nc;
          if (depId[nIdx] === -1 && F[nIdx] > H[nIdx] + 1e-4 && Math.abs(F[nIdx] - targetSpill) < 1e-3) {
            depId[nIdx] = bId;
            queue[tail++] = nIdx;
          }
        }
      }

      // Sort basin cells ascending by elevation in-place & precompute prefix relief sums
      sortIndicesByElev(basinCells, start, cursor, H, true);
      let accRelief = 0.0;
      for (let k = start; k < cursor; k++) {
        const e = H[basinCells[k]];
        basinCellElevs[k] = e;
        accRelief += e - minElev;
        basinPrefixRelief[k] = accRelief;
      }

      basinSpillH[bId] = targetSpill;
      basinMinH[bId] = minElev;
      basinMaxCapH[bId] = maxCapH;
    }
  }
  basinOffsets[bCount] = cursor;
  ws.basinCount = bCount;

  // 3. Static topological cell order (descending by elevation, sorted once in-place)
  const order = ws.order;
  for (let i = 0; i < n; i++) order[i] = i;
  sortIndicesByElev(order, 0, n, H, false);

  ws.prepared = true;
  return ws;
}

/**
 * 3. High-tide tailwater backwater from coastal/canal outlet cells (e.g. Okkiyam Madavu).
 * Flood-fills 8-connected cells hydraulically linked to outletCells below
 * (maxOutletHeight + tailwaterOffsetM) so downstream drainage backs up visibly.
 *
 * When `workspace` and `inPlace = true` are provided, mutates `depth` in-place with zero allocations.
 *
 * @param {Float32Array} heights
 * @param {Float32Array} depth
 * @param {number} cols
 * @param {number} rows
 * @param {number[]} outletCells
 * @param {number} tailwaterOffsetM
 * @param {Object|null} [workspace=null]
 * @param {boolean} [inPlace=false]
 * @returns {Float32Array}
 */
export function applyTailwaterBackwater(
  heights,
  depth,
  cols,
  rows,
  outletCells,
  tailwaterOffsetM,
  workspace = null,
  inPlace = false
) {
  if (!(tailwaterOffsetM > 0) || !outletCells || outletCells.length === 0) return depth;
  const n = cols * rows;
  const useWs = workspace && workspace.size === n;

  let validOutlets;
  if (useWs) {
    if (outletCells.length > workspace.validOutlets.length) {
      workspace.validOutlets = new Int32Array(outletCells.length);
    }
    validOutlets = workspace.validOutlets;
  } else {
    validOutlets = new Int32Array(outletCells.length);
  }

  let outletBase = -Infinity;
  let validCount = 0;
  for (let i = 0; i < outletCells.length; i++) {
    const idx = outletCells[i];
    if (idx >= 0 && idx < n) {
      validOutlets[validCount++] = idx;
      if (heights[idx] > outletBase) outletBase = heights[idx];
    }
  }
  if (validCount === 0) return depth;

  const tailLevel = outletBase + tailwaterOffsetM;
  const out = inPlace ? depth : new Float32Array(depth);
  const visited = useWs ? workspace.visited : new Uint8Array(n);
  const queue = useWs ? workspace.queue : new Int32Array(n);
  if (useWs) visited.fill(0);

  let head = 0;
  let tail = 0;

  for (let i = 0; i < validCount; i++) {
    const idx = validOutlets[i];
    if (visited[idx] === 0) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  }

  while (head < tail) {
    const curr = queue[head++];
    const backDepth = tailLevel - heights[curr];
    if (backDepth > out[curr]) out[curr] = backDepth > 0 ? backDepth : 0;

    const r = (curr / cols) | 0;
    const c = curr - r * cols;
    for (let k = 0; k < 8; k++) {
      const nr = r + DR[k];
      const nc = c + DC[k];
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const nIdx = nr * cols + nc;
      if (visited[nIdx] === 0 && heights[nIdx] < tailLevel) {
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  return out;
}

/**
 * 2. Level-pool water accumulation based on rainfall R (mm) and runoff coefficient C.
 * Routes runoff to depressions and fills them from bottom up.
 *
 * When a pre-prepared `workspace` and `outDepth` Float32Array are supplied, this entire
 * simulation pass executes in-place with ZERO heap allocations and ZERO `.push()` calls.
 *
 * @param {Object} options
 * @param {Float32Array|number[]} [options.heights] - Original terrain heights (m)
 * @param {Float32Array} [options.filled] - Output from priorityFlood (optional)
 * @param {number} options.cols - Grid columns
 * @param {number} options.rows - Grid rows
 * @param {number} [options.cellSizeM=30] - Grid cell dimension in metres
 * @param {number} [options.rainfallMm=100] - Total rainfall depth in mm
 * @param {number} [options.runoffCoeff=0.8] - Runoff coefficient C
 * @param {number[]} [options.outletCells] - Optional outlet indices for high-tide backwater
 * @param {number} [options.tailwaterOffsetM=0] - Optional high-tide tailwater offset (m)
 * @param {Object|null} [options.workspace=null] - Pre-allocated workspace from createPoolingWorkspace
 * @param {Float32Array|null} [options.outDepth=null] - Optional pre-allocated output depth buffer
 * @returns {Float32Array} depth - Water depth per cell in metres
 */
export function computeWaterDepth({
  heights,
  filled,
  cols,
  rows,
  cellSizeM = 30,
  rainfallMm = 100,
  runoffCoeff = 0.8,
  outletCells = [],
  tailwaterOffsetM = 0,
  workspace = null,
  outDepth = null,
}) {
  // cellSizeM cancels out because both runoff depth and basin storage capacity are in cell-metres
  void cellSizeM;

  let ws = workspace;
  if (!ws || ws.cols !== cols || ws.rows !== rows) {
    ws = createPoolingWorkspace(cols, rows);
  }
  if (!ws.prepared) {
    preparePoolingWorkspace(ws, heights, cols, rows, filled || null);
  }

  const n = ws.size;
  const H = ws.elevation;
  const F = ws.filled;
  const depth = outDepth || ws.depth;
  const runoff = ws.runoff;
  const order = ws.order;
  const depId = ws.depressionId;
  const d8 = ws.d8Downstream;
  const basinCount = ws.basinCount;
  const basinOffsets = ws.basinOffsets;
  const basinCells = ws.basinCells;
  const basinCellElevs = ws.basinCellElevs;
  const basinPrefixRelief = ws.basinPrefixRelief;
  const basinMinH = ws.basinMinH;
  const basinMaxCapH = ws.basinMaxCapH;
  const basinInflow = ws.basinInflow;

  // Reset dynamic buffers in-place
  depth.fill(0);
  const rainDepth = (rainfallMm / 1000.0) * runoffCoeff;
  runoff.fill(rainDepth);
  if (basinCount > 0) basinInflow.fill(0, 0, basinCount);

  // 1. Topological catchment runoff accumulation (highest -> lowest, in-place)
  for (let i = 0; i < n; i++) {
    const idx = order[i];
    const bId = depId[idx];
    if (bId !== -1) {
      basinInflow[bId] += runoff[idx];
    } else {
      const nxt = d8[idx];
      if (nxt !== -1) {
        runoff[nxt] += runoff[idx];
      }
    }
  }

  // 2. Analytical O(log m) level-pool filling per basin (zero allocations)
  for (let b = 0; b < basinCount; b++) {
    const inflowH = basinInflow[b];
    if (inflowH <= 0) continue;

    const start = basinOffsets[b];
    const end = basinOffsets[b + 1];
    const m = end - start;
    if (m <= 0) continue;

    if (inflowH >= basinMaxCapH[b]) {
      // Basin is 100% full to spill point
      for (let k = start; k < end; k++) {
        const c = basinCells[k];
        const d = F[c] - H[c];
        depth[c] = d > 0 ? d : 0;
      }
    } else {
      // Exact piecewise-linear level-pool root via binary search over pre-sorted elevations
      const minH = basinMinH[b];
      let lo = 0;
      let hi = m - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        const vMid = (mid + 1) * (basinCellElevs[start + mid] - minH) - basinPrefixRelief[start + mid];
        if (vMid <= inflowH) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }

      const waterLevel = minH + (inflowH + basinPrefixRelief[start + lo]) / (lo + 1);
      const fillEnd = start + lo + 1;
      for (let k = start; k < fillEnd; k++) {
        const e = basinCellElevs[k];
        if (e >= waterLevel) break;
        depth[basinCells[k]] = waterLevel - e;
      }
    }
  }

  // 3. Optional high-tide tailwater backwater (in-place)
  if (tailwaterOffsetM > 0 && outletCells && outletCells.length > 0) {
    applyTailwaterBackwater(H, depth, cols, rows, outletCells, tailwaterOffsetM, ws, true);
  }

  return depth;
}
