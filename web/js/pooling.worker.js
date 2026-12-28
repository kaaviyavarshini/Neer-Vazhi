/**
 * web/js/pooling.worker.js
 * Web Worker for running Priority-Flood depression filling and level-pool
 * water routing off the main thread using pre-allocated typed arrays and
 * zero-copy Transferable ArrayBuffers.
 */

import {
  createPoolingWorkspace,
  preparePoolingWorkspace,
  computeWaterDepth,
} from './pooling-core.js';

let workspace = null;

self.onmessage = function (e) {
  const msg = e.data;
  const { id, type } = msg;

  try {
    // 1. One-time terrain initialization (transfers elevation ArrayBuffer once)
    if (type === 'init') {
      const { cols, rows, heightsBuffer, heights } = msg;
      const H = heightsBuffer
        ? new Float32Array(heightsBuffer)
        : (heights instanceof Float32Array ? heights : new Float32Array(heights));

      if (!workspace || workspace.cols !== cols || workspace.rows !== rows) {
        workspace = createPoolingWorkspace(cols, rows);
      }
      preparePoolingWorkspace(workspace, H, cols, rows);

      self.postMessage({
        type: 'init',
        id,
        status: 'ok',
        cols,
        rows,
        basinCount: workspace.basinCount,
      });
      return;
    }

    // 2. Per-update simulation compute (reuses workspace + transferred depth ArrayBuffer)
    const {
      heights,
      cols,
      rows,
      cellSizeM,
      rainfallMm,
      runoffCoeff,
      outletCells,
      tailwaterOffsetM,
      buffer,
    } = msg;

    // Graceful fallback if a legacy message arrives without a prior 'init'
    if (!workspace || (cols && rows && (workspace.cols !== cols || workspace.rows !== rows))) {
      if (!heights || !cols || !rows) {
        throw new Error('Pooling worker not initialized');
      }
      const H = heights instanceof Float32Array ? heights : new Float32Array(heights);
      workspace = createPoolingWorkspace(cols, rows);
      preparePoolingWorkspace(workspace, H, cols, rows);
    }

    const expectedBytes = workspace.size * 4;
    const outDepth = (buffer && buffer.byteLength === expectedBytes)
      ? new Float32Array(buffer)
      : new Float32Array(workspace.size);

    computeWaterDepth({
      workspace,
      outDepth,
      cols: workspace.cols,
      rows: workspace.rows,
      cellSizeM: cellSizeM || 30,
      rainfallMm: rainfallMm !== undefined ? rainfallMm : 100,
      runoffCoeff: runoffCoeff !== undefined ? runoffCoeff : 0.8,
      outletCells: outletCells || [],
      tailwaterOffsetM: tailwaterOffsetM || 0,
    });

    // Transfer depth ArrayBuffer back to main thread (zero memory copy)
    self.postMessage(
      {
        type: 'compute',
        id,
        buffer: outDepth.buffer,
        status: 'ok',
      },
      [outDepth.buffer]
    );
  } catch (err) {
    const retBuf = msg.buffer && msg.buffer.byteLength > 0 ? msg.buffer : null;
    if (retBuf) {
      self.postMessage(
        { type: type || 'compute', id, error: err.message, buffer: retBuf, status: 'error' },
        [retBuf]
      );
    } else {
      self.postMessage({
        type: type || 'compute',
        id,
        error: err.message,
        status: 'error',
      });
    }
  }
};
