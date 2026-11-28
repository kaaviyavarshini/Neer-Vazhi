/**
 * web/js/shell.js
 * Map-app chrome: gesture setup, layer button state, and wiring of the
 * search, radar and Street View modules.
 */
import { initSearch } from './search.js';
import { initRadar } from './radar.js';
import { initStreetView } from './streetview.js';
import { initPlaceSigns } from './place-signs.js';
import { initSpotCard } from './spot-card.js';
import { initConnections } from './connections.js';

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

export function initShell(viewer) {
  setupGestures(viewer);
  syncPressed();
  initRadar(viewer);
  initStreetView(viewer);
  initConnections(viewer); // before the signs, so it hears their rain status
  initPlaceSigns(viewer);
  initSpotCard(viewer);
  syncUrl(); // every layer button now has its handler
  initSearch(viewer); // after syncUrl so a ?place= link is recorded
}
