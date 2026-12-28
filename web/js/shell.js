/**
 * web/js/shell.js
 * Map-app chrome: gesture setup, layer button state, and wiring of the
 * search, radar and Street View modules.
 */
import { initSearch } from './search.js';
import { initPlaceSigns } from './place-signs.js';
import { initSpotCard } from './spot-card.js';
import { initConnections } from './connections.js';

/** Lazy-loads radar.js and RainViewer data only when the user clicks Rain radar. */
function wireLazyRadar(viewer) {
  const btn = document.getElementById('btn-radar');
  if (!btn) return;
  let promise = null;
  const onFirstClick = async () => {
    btn.removeEventListener('click', onFirstClick);
    promise ??= import('./radar.js').then(({ initRadar }) => initRadar(viewer, { autoOpen: true }));
    await promise;
  };
  btn.addEventListener('click', onFirstClick);
}

/** Lazy-loads streetview.js (and Maps JS API) only when the user opens Street View. */
function wireLazyStreetView(viewer) {
  const btn = document.getElementById('btn-streetview');
  let promise = null;
  const load = (spot = null) => {
    btn?.removeEventListener('click', onBtn);
    window.removeEventListener('open-streetview', onEvent);
    promise ??= import('./streetview.js').then(({ initStreetView }) =>
      initStreetView(viewer, { openOnInit: true, initialSpot: spot })
    );
    return promise;
  };
  const onBtn = () => { void load(null); };
  const onEvent = (e) => { void load(e.detail || null); };
  btn?.addEventListener('click', onBtn);
  window.addEventListener('open-streetview', onEvent);
}

/** All gestures go to the map: wheel, pinch, and trackpad pinch (arrives as Ctrl+wheel). */
function setupGestures(viewer) {
  const ctl = viewer.scene.screenSpaceCameraController;
  const T = Cesium.CameraEventType;
  ctl.zoomEventTypes = [
    T.RIGHT_DRAG, T.WHEEL, T.PINCH,
    { eventType: T.WHEEL, modifier: Cesium.KeyboardEventModifier.CTRL },
  ];
  // Stop the browser page-zooming when a trackpad pinch happens over the map.
  viewer.scene.canvas.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
}

/** Keep aria-pressed in step with the .active class that other modules toggle. */
function syncPressed() {
  for (const btn of document.querySelectorAll('.layer-btn')) {
    const sync = () => btn.setAttribute('aria-pressed', String(btn.classList.contains('active')));
    new MutationObserver(sync).observe(btn, { attributes: true, attributeFilter: ['class'] });
    sync();
  }
}

const LAYERS = { radar: 'btn-radar', water: 'btn-collects', roads: 'btn-roads', signs: 'btn-places', spots: 'btn-validate', street: 'btn-streetview' };

/** Layers and chosen place live in the URL, so a view can be shared or reloaded. */
function syncUrl() {
  const url = new URL(location.href);
  const wanted = url.searchParams.get('layers')?.split(',');
  const isOn = (id) => document.getElementById(id).classList.contains('active');
  const save = () => {
    url.searchParams.set('layers', Object.keys(LAYERS).filter((k) => isOn(LAYERS[k])).join(','));
    history.replaceState(null, '', url);
  };
  for (const [key, id] of Object.entries(LAYERS)) {
    const btn = document.getElementById(id);
    if (wanted && wanted.includes(key) !== isOn(id)) btn.click();
    btn.addEventListener('click', () => setTimeout(save));
  }
  document.getElementById('sv-close').addEventListener('click', () => setTimeout(save));
  window.addEventListener('place-chosen', (e) => {
    url.searchParams.set('place', e.detail.name);
    history.replaceState(null, '', url);
  });
}

/**
 * Pitch Mode (default ON) vs. Explorer Mode toggle + Advanced Controls drawer.
 * Switching to Explorer Mode (or clicking Advanced Controls) reveals all existing
 * exploratory controls unchanged. Returning to Pitch Mode closes open side drawers cleanly.
 */
function initUiMode() {
  const btnPitch = document.getElementById('btn-mode-pitch');
  const btnExplorer = document.getElementById('btn-mode-explorer');
  const btnAdvDrawer = document.getElementById('btn-advanced-drawer');
  const btnPitchAdv = document.getElementById('btn-pitch-advanced');

  function setMode(mode, { updateUrl = true } = {}) {
    const isPitch = mode !== 'explorer';
    document.body.classList.toggle('pitch-mode', isPitch);

    if (btnPitch) {
      btnPitch.classList.toggle('active', isPitch);
      btnPitch.setAttribute('aria-pressed', String(isPitch));
    }
    if (btnExplorer) {
      btnExplorer.classList.toggle('active', !isPitch);
      btnExplorer.setAttribute('aria-pressed', String(!isPitch));
    }
    if (btnAdvDrawer) {
      btnAdvDrawer.setAttribute('aria-expanded', String(!isPitch));
    }

    if (isPitch) {
      // Close open Explorer overlays cleanly so body.sv-open / body.radar-open reset
      const svPanel = document.getElementById('sv-panel');
      if (svPanel && !svPanel.hidden) document.getElementById('sv-close')?.click();
      const statusPanel = document.getElementById('status-panel');
      if (statusPanel && !statusPanel.hidden) document.getElementById('status-close')?.click();
      const btnRadar = document.getElementById('btn-radar');
      if (btnRadar && btnRadar.classList.contains('active')) btnRadar.click();
    }

    if (updateUrl) {
      const url = new URL(location.href);
      if (isPitch) url.searchParams.delete('mode');
      else url.searchParams.set('mode', 'explorer');
      history.replaceState(null, '', url);
    }

    window.dispatchEvent(new CustomEvent('ui-mode-change', { detail: { mode: isPitch ? 'pitch' : 'explorer' } }));
  }

  btnPitch?.addEventListener('click', () => { btnPitch.blur(); setMode('pitch'); });
  btnExplorer?.addEventListener('click', () => { btnExplorer.blur(); setMode('explorer'); });
  btnAdvDrawer?.addEventListener('click', () => { btnAdvDrawer.blur(); setMode('explorer'); });
  btnPitchAdv?.addEventListener('click', () => { btnPitchAdv.blur(); setMode('explorer'); });

  const params = new URLSearchParams(location.search);
  const startExplorer = params.get('mode') === 'explorer' || location.hash.includes('validate');
  setMode(startExplorer ? 'explorer' : 'pitch', { updateUrl: false });
}

export function initShell(viewer) {
  setupGestures(viewer);
  syncPressed();
  wireLazyRadar(viewer);
  wireLazyStreetView(viewer);
  initConnections(viewer); // before the signs, so it hears their rain status
  initPlaceSigns(viewer);
  initSpotCard(viewer);
  syncUrl(); // every layer button now has its handler
  initSearch(viewer); // after syncUrl so a ?place= link is recorded
  initUiMode();
}
