/**
 * web/js/streetview.js
 * Google Street View in a resizable side panel (bottom sheet on small screens).
 * The Maps JavaScript API is loaded only when the panel is first opened and is
 * used for the panorama only; the map itself stays CesiumJS.
 * Needs "Maps JavaScript API" enabled for the key (dynamic Street View is billed).
 */
import { GOOGLE_MAPS_KEY } from './config.js';

const $ = (id) => document.getElementById(id);
const ENABLE_HINT = 'Check that billing and “Maps JavaScript API” are enabled for your key in Google Cloud Console, then reload.';
let loading = null, authFailed = false;

function loadMapsApi() {
  loading ??= new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Google Maps did not load in time')), 15000);
    window.__gmReady = () => { clearTimeout(t); resolve(); };
    window.gm_authFailure = () => {
      authFailed = true;
      $('sv-status').textContent = `Google rejected the API key. ${ENABLE_HINT}`;
    };
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(GOOGLE_MAPS_KEY)}&loading=async&callback=__gmReady`;
    s.onerror = () => { clearTimeout(t); loading = null; reject(new Error('Google Maps script was blocked or offline')); };
    document.head.append(s);
  });
  return loading;
}

export function initStreetView(viewer) {
  const btn = $('btn-streetview'), panel = $('sv-panel'), status = $('sv-status'), handle = $('sv-resize');
  let pano = null, request = 0;
  const isOpen = () => !panel.hidden;

  async function lookAt(lon, lat) {
    const mine = ++request;
    status.textContent = 'Looking for Street View imagery…';
    try {
      await loadMapsApi();
      const { StreetViewService, StreetViewPanorama } = await google.maps.importLibrary('streetView');
      const { data } = await new StreetViewService().getPanorama({ location: { lat, lng: lon }, radius: 150 });
      if (mine !== request || authFailed) return;
      pano ??= new StreetViewPanorama($('sv-pano'), { addressControl: true, fullscreenControl: true, motionTracking: false });
      pano.setPano(data.location.pano);
      pano.setVisible(true);
      status.textContent = data.location.description || 'Tap the map to move.';
    } catch (e) {
      if (mine !== request || authFailed) return;
      status.textContent = /ZERO_RESULTS/.test(`${e.code} ${e.message}`)
        ? 'No Street View imagery within 150 m. Tap a nearby road.'
        : `Street View unavailable: ${e.message}. ${ENABLE_HINT}`;
    }
  }

  /** [lon, lat] under a screen point, or null when it misses the ground. */
  function pick(pos) {
    const ray = viewer.camera.getPickRay(pos);
    const hit = (viewer.scene.pickPositionSupported && viewer.scene.pickPosition(pos))
      || (ray && viewer.camera.pickEllipsoid(pos));
    if (!hit) return null;
    const c = Cesium.Cartographic.fromCartesian(hit);
    return [Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude)];
  }

  function setOpen(open) {
    panel.hidden = !open;
    btn.classList.toggle('active', open);
    document.body.classList.toggle('sv-open', open);
    if (!open) return btn.focus();
    const { clientWidth: w, clientHeight: h } = viewer.scene.canvas;
    const centre = pick(new Cesium.Cartesian2(w / 2, h / 2));
    if (centre) lookAt(...centre);
  }

  btn.addEventListener('click', () => setOpen(!isOpen()));
  $('sv-close').addEventListener('click', () => setOpen(false));
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas).setInputAction((click) => {
    const at = isOpen() && pick(click.position);
    if (at) lookAt(...at);
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  window.addEventListener('place-chosen', (e) => { if (isOpen()) lookAt(e.detail.lon, e.detail.lat); });

  // Resize: width on wide screens, height as a bottom sheet. Drag or arrow keys.
  const sheet = window.matchMedia('(max-width: 720px)');
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const resize = (px) => {
    const root = document.documentElement.style;
    const full = sheet.matches ? innerHeight : innerWidth;
    const size = clamp(px, sheet.matches ? 200 : 300, full * (sheet.matches ? 0.8 : 0.6));
    root.setProperty(sheet.matches ? '--sv-h' : '--sv-w', `${size}px`);
    handle.setAttribute('aria-valuenow', String(Math.round((size / full) * 100)));
  };
  const orient = () => handle.setAttribute('aria-orientation', sheet.matches ? 'horizontal' : 'vertical');
  sheet.addEventListener('change', orient);
  orient();
  handle.addEventListener('pointerdown', (e) => {
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => resize(sheet.matches ? innerHeight - ev.clientY : innerWidth - ev.clientX);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', () => handle.removeEventListener('pointermove', move), { once: true });
  });
  handle.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: 24, ArrowUp: 24, ArrowRight: -24, ArrowDown: -24 }[e.key];
    if (!step) return;
    e.preventDefault();
    resize((sheet.matches ? panel.offsetHeight : panel.offsetWidth) + step);
  });
}
