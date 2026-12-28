#!/usr/bin/env node
/**
 * web/test/smoke-headless.mjs
 * Zero-dependency headless Chrome (CDP) verification for Neer Vazhi.
 * Requires the local dev server running on http://localhost:8765 (node server.js).
 *
 * Verifies:
 *  1. web/google3d.html renders Cesium canvas, Esri base imagery, and water/roads
 *     even when GOOGLE_MAPS_KEY is blank/blocked (simulated via CDP Fetch interception).
 *  2. Clicking "Live Storm + High Tide -> Safe Route" completes with 0 console errors,
 *     enables High Tide Lock, updates submerged road km upward, and shows the route badge.
 *  3. Toggling "Advanced Controls" reveals REPLAY, COLLECTS, ROADS, rainfall slider,
 *     hourly chart, RainViewer radar, VALIDATE, and Street View with zero regressions.
 *
 * Usage: node web/test/smoke-headless.mjs [--screenshots-dir <path>]
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TARGET_URL = process.env.NEER_VAZHI_URL || 'http://localhost:8765/google3d.html';
const DEBUG_PORT = 9229;
const ssIdx = process.argv.indexOf('--screenshots-dir');
const SCREENSHOTS_DIR = ssIdx >= 0 ? process.argv[ssIdx + 1] : null;

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome or Edge executable found.');
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    await sleep(250);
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
        const handlers = this.listeners.get(msg.method) || [];
        for (const h of handlers) h(msg.params);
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
      throw new Error(`Page eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async waitFor(expression, label, timeoutMs = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const val = await this.evalJs(expression);
      if (val) return val;
      await sleep(250);
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  async saveScreenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }

  close() {
    try { this.ws?.close(); } catch { /* noop */ }
  }
}

async function main() {
  // Confirm dev server is reachable
  const ping = await fetch(TARGET_URL);
  assert.equal(ping.status, 200, `Dev server must return 200 at ${TARGET_URL}`);

  const browserPath = findBrowser();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neer-vazhi-cdp-'));
  const chrome = spawn(browserPath, [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1440,900',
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
    await cdp.send('Network.enable');
    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: '*js/config.js*' },
        { urlPattern: '*tile.googleapis.com*' },
        { urlPattern: '*routes.googleapis.com*' },
      ],
    });

    // Simulate blank GOOGLE_MAPS_KEY & blocked Google 3D Tiles / Routes API
    cdp.on('Fetch.requestPaused', async (ev) => {
      try {
        if (ev.request.url.includes('js/config.js')) {
          const body = Buffer.from('export const GOOGLE_MAPS_KEY = "";\n').toString('base64');
          await cdp.send('Fetch.fulfillRequest', {
            requestId: ev.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'application/javascript; charset=utf-8' }],
            body,
          });
        } else {
          await cdp.send('Fetch.failRequest', {
            requestId: ev.requestId,
            errorReason: 'TimedOut',
          });
        }
      } catch { /* request may already be closed */ }
    });

    cdp.on('Runtime.consoleAPICalled', (ev) => {
      if (ev.type === 'error') {
        const text = (ev.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text);
      }
    });

    cdp.on('Runtime.exceptionThrown', (ev) => {
      const ex = ev.exceptionDetails;
      uncaughtExceptions.push(ex?.exception?.description || ex?.text || 'Unknown exception');
    });

    console.log('--- Headless Verification: Neer Vazhi (Blank/Blocked GOOGLE_MAPS_KEY) ---');
    const tBoot = Date.now();
    await cdp.send('Page.navigate', { url: TARGET_URL });

    // ── CHECK 1: Fast-boot Cesium + Esri satellite + water & roads ──────────
    const bootState = await cdp.waitFor(`(() => {
      const v = window.viewer;
      const canvas = document.querySelector('#cesiumContainer canvas');
      const kmText = document.getElementById('pitch-road-km')?.textContent || '';
      const kmVal = parseFloat(kmText);
      if (!v || !canvas || canvas.width === 0 || canvas.height === 0) return null;
      if (v.imageryLayers.length < 1 || v.scene.primitives.length < 2) return null;
      if (!(kmVal > 0)) return null;
      return {
        canvasW: canvas.width,
        canvasH: canvas.height,
        globeShow: v.scene.globe?.show,
        imageryCount: v.imageryLayers.length,
        primCount: v.scene.primitives.length,
        kmText: kmText.trim(),
        kmVal,
        pillText: document.getElementById('tiles-status-pill')?.textContent?.trim() || '',
        retryVisible: !document.querySelector('#tiles-status-pill button')?.hidden,
        bootErrorPresent: Boolean(document.getElementById('boot-error')),
        pitchModeOn: document.body.classList.contains('pitch-mode'),
      };
    })()`, 'Cesium canvas + Esri imagery + flood layers', 25000);

    const bootMs = Date.now() - tBoot;
    assert.equal(bootState.globeShow, true, 'Globe must stay visible in Satellite Mode');
    assert.ok(bootState.imageryCount >= 1, 'Esri base imagery layer must be mounted');
    assert.ok(bootState.primCount >= 2, 'Merged flood/roads primitive must be mounted');
    assert.equal(bootState.bootErrorPresent, false, '#boot-error red box must NOT appear');
    assert.equal(bootState.pitchModeOn, true, 'Pitch Mode should be ON by default');
    assert.match(bootState.pillText, /Satellite Mode \(3D Tiles paused\)/, 'Top-center pill should show paused satellite mode');
    assert.equal(bootState.retryVisible, true, 'Retry 3D button must be visible');
    console.log(`✓ Check 1 passed (${bootMs} ms): canvas ${bootState.canvasW}x${bootState.canvasH}, Esri layers=${bootState.imageryCount}, primitives=${bootState.primCount}, baseline=${bootState.kmText}, pill="${bootState.pillText}"`);

    // ── CHECK 2: Click "Live Storm + High Tide -> Safe Route" ───────────────
    await cdp.evalJs(`document.getElementById('btn-pitch-cta').click()`);

    const ctaState = await cdp.waitFor(`(() => {
      const btn = document.getElementById('btn-pitch-cta');
      const badge = document.getElementById('pitch-route-badge');
      if (!btn || btn.disabled || !badge || badge.hidden) return null;
      const kmText = document.getElementById('pitch-road-km')?.textContent?.trim() || '';
      return {
        kmText,
        kmVal: parseFloat(kmText),
        tideLocked: document.getElementById('pitch-tide-lock')?.checked,
        tsMarshFull: document.getElementById('ts-marsh-full')?.checked,
        summary: document.getElementById('pitch-route-summary')?.textContent?.trim() || '',
        meta: document.getElementById('pitch-route-meta')?.textContent?.trim() || '',
        status: document.getElementById('pitch-status')?.textContent?.trim() || '',
        entityCount: window.viewer?.entities?.values?.length || 0,
      };
    })()`, 'Safe Route CTA completion', 20000);

    assert.equal(ctaState.tideLocked, true, 'High Tide Lock toggle must be ON');
    assert.equal(ctaState.tsMarshFull, true, 'Explorer #ts-marsh-full must stay synced ON');
    assert.ok(ctaState.kmVal > bootState.kmVal, `Expected submerged km to rise with High Tide Lock (${bootState.kmVal} -> ${ctaState.kmVal})`);
    assert.match(ctaState.summary, /Route avoids \d+ flooded segments? • \+\d+ min detour/, `Unexpected route badge summary: ${ctaState.summary}`);
    assert.equal(consoleErrors.length, 0, `Console errors during CTA: ${consoleErrors.join(' | ')}`);
    assert.equal(uncaughtExceptions.length, 0, `Uncaught exceptions during CTA: ${uncaughtExceptions.join(' | ')}`);
    console.log(`✓ Check 2 passed: submerged km ${bootState.kmText} -> ${ctaState.kmText}, badge="${ctaState.summary}" (${ctaState.meta})`);

    if (SCREENSHOTS_DIR) {
      await sleep(1200); // allow camera flight & frame render
      await cdp.saveScreenshot(path.join(SCREENSHOTS_DIR, 'verify_pitch.png'));
    }

    // ── CHECK 3: Toggle "Advanced Controls" -> all Explorer controls visible ─
    await cdp.evalJs(`document.getElementById('btn-advanced-drawer').click()`);

    const explorerState = await cdp.evalJs(`(() => {
      const ids = [
        'btn-replay', 'btn-collects', 'btn-roads', 'rain-slider',
        'rain-chart', 'btn-validate', 'btn-radar', 'btn-streetview'
      ];
      const vis = {};
      for (const id of ids) {
        const el = document.getElementById(id);
        const st = el ? getComputedStyle(el) : null;
        vis[id] = Boolean(el && st && st.display !== 'none' && st.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0);
      }
      return {
        pitchModeOn: document.body.classList.contains('pitch-mode'),
        explorerActive: document.getElementById('btn-mode-explorer')?.classList.contains('active'),
        vis,
      };
    })()`);

    assert.equal(explorerState.pitchModeOn, false, 'Pitch Mode should turn OFF when Advanced Controls clicked');
    assert.equal(explorerState.explorerActive, true, 'Explorer Mode pill button should be active');
    for (const [id, ok] of Object.entries(explorerState.vis)) {
      assert.equal(ok, true, `Expected #${id} to be visible in Explorer Mode`);
    }

    // Click VALIDATE (Known spots) to confirm validation card works with zero regressions
    await cdp.evalJs(`document.getElementById('btn-validate').click()`);
    const valCard = await cdp.waitFor(`(() => {
      const el = document.getElementById('validation-card');
      return el && !el.hidden ? el.textContent.trim() : null;
    })()`, 'Validation score card', 5000);
    assert.match(valCard, /Model caught \d+ of \d+ known waterlogging spots/, 'Validation card should display GCC score');

    if (SCREENSHOTS_DIR) {
      await sleep(400);
      await cdp.saveScreenshot(path.join(SCREENSHOTS_DIR, 'verify_explorer.png'));
    }

    assert.equal(consoleErrors.length, 0, `Console errors found: ${consoleErrors.join(' | ')}`);
    assert.equal(uncaughtExceptions.length, 0, `Uncaught exceptions found: ${uncaughtExceptions.join(' | ')}`);
    console.log('✓ Check 3 passed: Advanced Controls revealed all 8 controls + Known spots validation card');
    console.log('✓ Zero console errors and zero uncaught exceptions across full run!');
  } finally {
    cdp?.close();
    try { chrome.kill('SIGKILL'); } catch { /* noop */ }
    await sleep(300);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

main().catch((err) => {
  console.error('✗ Headless verification failed:', err.message);
  process.exit(1);
});
