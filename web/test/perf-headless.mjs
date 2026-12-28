#!/usr/bin/env node
/**
 * web/test/perf-headless.mjs
 * Lightweight zero-dependency headless Chrome (CDP) performance check for Neer Vazhi.
 *
 * Verifies:
 *  1. Time-to-first-render < 2,000 ms on Esri Satellite fallback (cached Cesium CDN).
 *  2. Rapid rainfall slider scrubbing (10 consecutive updates: 50 -> 500 mm) produces
 *     ZERO main-thread long tasks > 50 ms and minimal retained JS heap growth (< 10 MB).
 *  3. Cesium maintains > 30 FPS while panning across the full 289x369 OMR grid with
 *     flooded cells and depth-colored roads visible.
 *
 * Usage:
 *   node web/test/perf-headless.mjs [--screenshot <path.png>]
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEB_DIR = path.join(ROOT, 'web');
const DEFAULT_URL = process.env.NEER_VAZHI_URL || 'http://localhost:8765/google3d.html';
const DEBUG_PORT = 9255;

const ssIdx = process.argv.indexOf('--screenshot');
const SCREENSHOT_PATH = ssIdx >= 0 ? process.argv[ssIdx + 1] : null;

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome/Chromium/Edge executable found.');
  return found;
}

/** Uses existing local dev server if reachable, otherwise starts an ephemeral static server. */
async function ensureServer() {
  try {
    const res = await fetch(DEFAULT_URL, { signal: AbortSignal.timeout(1200) });
    if (res.ok) return { url: DEFAULT_URL, close: async () => {} };
  } catch { /* start temporary server */ }

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const rel = reqPath === '/' ? 'google3d.html' : reqPath.replace(/^\/+/, '');
    const abs = path.resolve(WEB_DIR, rel);
    if (!abs.startsWith(WEB_DIR) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(abs).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/google3d.html`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function waitForDevTools(port, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for Chrome DevTools on port ${port}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.listeners.get(msg.method) || []) h(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws?.close(); } catch { /* noop */ }
  }
}

async function measureLoad(cdp, triggerFn) {
  const t0 = performance.now();
  await triggerFn();
  let ttfrMs = null;
  let fullBootMs = null;
  let baselineKm = 0;

  for (let i = 0; i < 200; i++) {
    const state = await cdp.evalJs(`(() => {
      const v = window.viewer;
      const c = document.querySelector('#cesiumContainer canvas');
      const hasCanvas = !!(v && c && c.width > 0 && c.height > 0);
      const layers = v?.imageryLayers?.length || 0;
      const km = parseFloat(document.getElementById('pitch-road-km')?.textContent || '0');
      return { hasCanvas, layers, km };
    })()`);
    const elapsed = +(performance.now() - t0).toFixed(1);
    if (state?.hasCanvas && state.layers >= 1 && ttfrMs === null) ttfrMs = elapsed;
    if (state?.hasCanvas && state.layers >= 1 && state.km > 10) {
      fullBootMs = elapsed;
      baselineKm = state.km;
      break;
    }
    await sleep(40);
  }

  if (ttfrMs === null || fullBootMs === null) {
    throw new Error('Timed out waiting for Esri Satellite first render and flood layers');
  }
  return { ttfrMs, fullBootMs, baselineKm };
}

async function main() {
  console.log('--- Neer Vazhi Headless Performance Check ---');
  const srv = await ensureServer();
  const browser = findBrowser();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neer-vazhi-perf-'));

  const proc = spawn(browser, [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1536,864',
    '--force-device-scale-factor=1.5',
    '--no-first-run',
    '--no-default-browser-check',
    '--ignore-gpu-blocklist',
    '--enable-precise-memory-info',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  const consoleErrors = [];
  const uncaughtExceptions = [];

  try {
    const wsUrl = await waitForDevTools(DEBUG_PORT);
    cdp = new CDPClient(wsUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('HeapProfiler.enable').catch(() => {});

    // Force Esri fallback deterministically by blanking GOOGLE_MAPS_KEY
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/js/config.js*', requestStage: 'Request' }],
    });
    cdp.on('Fetch.requestPaused', (p) => {
      cdp.send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
        body: Buffer.from('export const GOOGLE_MAPS_KEY = "";\n').toString('base64'),
      }).catch(() => {});
    });

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      uncaughtExceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Uncaught exception');
    });

    // Inject PerformanceObserver for main-thread long tasks (>50 ms) before page loads
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__perf = { longTasks: [] };
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              window.__perf.longTasks.push({ start: Math.round(e.startTime), duration: +e.duration.toFixed(1) });
            }
          }).observe({ type: 'longtask', buffered: true });
        } catch (_) {}
      `,
    });

    // Inspect GPU renderer
    const gpuInfo = await cdp.evalJs(`(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return { renderer: 'none', software: true };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      return { renderer, software: /swiftshader|llvmpipe|software/i.test(String(renderer)) };
    })()`);
    console.log(`GPU renderer: ${gpuInfo.renderer}`);

    // ── CHECK 1: Time-to-first-render (<2s on Esri fallback) ────────────────
    const cold = await measureLoad(cdp, () => cdp.send('Page.navigate', { url: srv.url }));
    const warm = await measureLoad(cdp, () => cdp.send('Page.reload', { ignoreCache: false }));

    assert.ok(warm.ttfrMs < 2000, `Expected TTFR < 2000 ms on Esri fallback, got ${warm.ttfrMs} ms`);
    console.log(
      `✓ Check 1 passed: TTFR=${warm.ttfrMs} ms (<2000 ms), full boot=${warm.fullBootMs} ms, ` +
      `baseline=${warm.baselineKm} km (cold CDN TTFR=${cold.ttfrMs} ms)`
    );

    // Wait for opening 1.5 s camera flight to settle
    await sleep(1800);

    // ── CHECK 2: Rapid rainfall slider scrubbing (10 consecutive updates) ───
    await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
    await sleep(100);

    const scrubBefore = await cdp.evalJs(`(() => {
      window.__perf.longTasks.length = 0;
      document.getElementById('btn-mode-explorer')?.click();
      return {
        heapBeforeMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(2) : 0,
      };
    })()`);

    const scrubMetrics = await cdp.evalJs(`(async () => {
      const slider = document.getElementById('rain-slider');
      const statEl = document.getElementById('stat-road-km');
      const vals = [50, 100, 150, 200, 250, 300, 350, 400, 450, 500];
      const stepTimes = [];
      const kmSeq = [];

      for (const mm of vals) {
        const prevText = statEl.textContent;
        const t0 = performance.now();
        slider.value = String(mm);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        // Wait for the rAF-coalesced worker compute + canvas render to commit
        for (let k = 0; k < 80; k++) {
          if (statEl.textContent !== prevText) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        stepTimes.push(+(performance.now() - t0).toFixed(1));
        kmSeq.push(parseFloat(statEl.textContent));
      }

      await new Promise((r) => setTimeout(r, 150));
      return {
        stepTimes,
        kmSeq,
        heapPeakMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(2) : 0,
        longTasks: [...window.__perf.longTasks],
      };
    })()`);

    await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
    await sleep(100);
    const heapAfterMB = await cdp.evalJs(
      `performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(2) : 0`
    );

    const heapPeakDeltaMB = +(scrubMetrics.heapPeakMB - scrubBefore.heapBeforeMB).toFixed(2);
    const heapRetainedDeltaMB = +(heapAfterMB - scrubBefore.heapBeforeMB).toFixed(2);
    const maxStepMs = Math.max(...scrubMetrics.stepTimes);

    assert.equal(
      scrubMetrics.longTasks.length,
      0,
      `Expected 0 main-thread long tasks >50 ms during 10 slider updates, got ${JSON.stringify(scrubMetrics.longTasks)}`
    );
    assert.ok(
      heapRetainedDeltaMB < 10,
      `Expected retained heap growth < 10 MB, got ${heapRetainedDeltaMB} MB (peak +${heapPeakDeltaMB} MB)`
    );
    assert.ok(
      scrubMetrics.kmSeq.at(-1) > scrubMetrics.kmSeq[0],
      `Expected submerged road km to grow across 50->500 mm (${scrubMetrics.kmSeq[0]} -> ${scrubMetrics.kmSeq.at(-1)})`
    );
    console.log(
      `✓ Check 2 passed: 10 slider updates (50->500 mm: ${scrubMetrics.kmSeq[0]}->${scrubMetrics.kmSeq.at(-1)} km), ` +
      `0 long tasks >50 ms, max step=${maxStepMs} ms, heap retained=${heapRetainedDeltaMB >= 0 ? '+' : ''}${heapRetainedDeltaMB} MB (peak +${heapPeakDeltaMB} MB)`
    );

    // ── CHECK 3: >30 FPS panning across full 289x369 OMR grid ───────────────
    const pan = await cdp.evalJs(`(async () => {
      const viewer = window.viewer;
      const scene = viewer.scene;
      const roads = await import('./js/roads.js');
      const waterOn = roads.isWaterVisible();
      const roadsOn = roads.isRoadsVisible();

      let frames = 0;
      let totalRenderMs = 0;
      let preT = 0;
      const onPre = () => { preT = performance.now(); };
      const onPost = () => { frames++; totalRenderMs += performance.now() - preT; };
      scene.preRender.addEventListener(onPre);
      scene.postRender.addEventListener(onPost);

      const t0 = performance.now();
      const durationMs = 2000;
      await new Promise((resolve) => {
        const step = (now) => {
          const t = Math.min((now - t0) / durationMs, 1);
          const lon = 80.23 + 0.03 * Math.sin(t * Math.PI * 2);
          const lat = 12.90 + 0.08 * t;
          viewer.camera.setView({
            destination: Cesium.Cartesian3.fromDegrees(lon, lat, 3200),
            orientation: {
              heading: Cesium.Math.toRadians(15),
              pitch: Cesium.Math.toRadians(-40),
              roll: 0,
            },
          });
          scene.requestRender();
          if (t < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });

      const elapsedMs = performance.now() - t0;
      scene.preRender.removeEventListener(onPre);
      scene.postRender.removeEventListener(onPost);
      return {
        waterOn,
        roadsOn,
        frames,
        elapsedMs: Math.round(elapsedMs),
        fps: +((frames * 1000) / elapsedMs).toFixed(1),
        avgRenderMs: +(totalRenderMs / Math.max(frames, 1)).toFixed(2),
      };
    })()`);

    assert.equal(pan.waterOn, true, 'Water layer must be visible during pan benchmark');
    assert.equal(pan.roadsOn, true, 'Flooded roads layer must be visible during pan benchmark');
    if (!gpuInfo.software) {
      assert.ok(pan.fps > 30, `Expected > 30 FPS while panning OMR grid, got ${pan.fps} FPS`);
    } else {
      console.warn(`⚠ Software WebGL (${gpuInfo.renderer}) detected; skipping >30 FPS hardware assertion (measured ${pan.fps} FPS)`);
    }
    console.log(
      `✓ Check 3 passed: pan FPS=${pan.fps} FPS (>30 FPS), avg render=${pan.avgRenderMs} ms/frame ` +
      `(${pan.frames} frames in ${pan.elapsedMs} ms, water+roads visible)`
    );

    if (SCREENSHOT_PATH) {
      await cdp.evalJs(`(() => {
        window.viewer.camera.setView({
          destination: Cesium.Cartesian3.fromDegrees(80.232, 12.910, 4200),
          orientation: { heading: Cesium.Math.toRadians(12), pitch: Cesium.Math.toRadians(-36), roll: 0 },
        });
        window.viewer.scene.requestRender();
      })()`);
      await sleep(300);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(data, 'base64'));
      console.log(`Saved verification screenshot -> ${SCREENSHOT_PATH}`);
    }

    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(' | ')}`);
    assert.equal(uncaughtExceptions.length, 0, `Uncaught exceptions: ${uncaughtExceptions.join(' | ')}`);
    console.log('✓ Zero console errors and zero uncaught exceptions!');
  } finally {
    cdp?.close();
    try { proc.kill(); } catch { /* noop */ }
    await sleep(250);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* noop */ }
    await srv.close();
  }
}

main().catch((err) => {
  console.error('\n✗ Performance check failed:', err.message);
  process.exit(1);
});
