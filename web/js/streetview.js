/**
 * web/js/streetview.js
 * Google Street View in a resizable side panel (bottom sheet on small screens).
 * The Maps JavaScript API is loaded only when the panel is first opened and is
 * used for the panorama only; the map itself stays CesiumJS.
 * Needs "Maps JavaScript API" enabled for the key (dynamic Street View is billed).
 */
import { importGoogle, googleProblem } from './google-maps.js';
import { pickLonLat } from './geo.js';

const $ = (id) => document.getElementById(id);
const ENABLE_HINT = 'Check that billing and “Maps JavaScript API” are enabled for your key in Google Cloud Console, then reload.';

/** Compass heading in degrees from one { lat, lon } to another (short distances). */
const heading = (from, to) => (Math.atan2((to.lon - from.lon) * Math.cos((from.lat * Math.PI) / 180), to.lat - from.lat) * 180) / Math.PI;

export function initStreetView(viewer, { openOnInit = false, initialSpot = null } = {}) {
  const btn = $('btn-streetview'), panel = $('sv-panel'), status = $('sv-status'), handle = $('sv-resize');
  let pano = null, request = 0;
  const isOpen = () => !panel.hidden;

  async function lookAt(spot) {
    const mine = ++request;
    status.textContent = 'Looking for Street View imagery…';
    try {
      const { StreetViewService, StreetViewPanorama } = await importGoogle('streetView');
      const { data } = await new StreetViewService().getPanorama({ location: { lat: spot.lat, lng: spot.lon }, radius: 150 });
      if (mine !== request) return;
      pano ??= new StreetViewPanorama($('sv-pano'), { addressControl: true, fullscreenControl: true, motionTracking: false });
      pano.setPano(data.location.pano);
      const at = data.location.latLng;
      if (at) pano.setPov({ heading: heading({ lat: at.lat(), lon: at.lng() }, spot), pitch: 0 });
      pano.setVisible(true);
      const problem = googleProblem();
      status.textContent = problem ? `${problem.code}. ${problem.fix}`
        : [data.location.description, data.imageDate && `imagery from ${data.imageDate}`].filter(Boolean).join(', ') || 'Tap the map to move.';
    } catch (e) {
      if (mine !== request) return;
      status.textContent = /ZERO_RESULTS/.test(`${e.code} ${e.message}`)
        ? 'No Street View imagery within 150 m. Tap a nearby road.'
        : `Street View unavailable: ${e.message}. ${ENABLE_HINT}`;
    }
  }

  function setOpen(open, spot) {
    panel.hidden = !open;
    btn.classList.toggle('active', open);
    document.body.classList.toggle('sv-open', open);
    if (!open) return btn.focus();
    const { clientWidth: w, clientHeight: h } = viewer.scene.canvas;
    const target = spot || pickLonLat(viewer, new Cesium.Cartesian2(w / 2, h / 2));
    if (target) lookAt(target);
  }

  btn.addEventListener('click', () => setOpen(!isOpen()));
  $('sv-close').addEventListener('click', () => setOpen(false));
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  window.addEventListener('open-streetview', (e) => {
    setOpen(true, e.detail);
    $('sv-close').focus();
  });
  for (const type of ['spot-chosen', 'place-chosen']) {
    window.addEventListener(type, (e) => { if (isOpen()) lookAt(e.detail); });
  }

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

  if (openOnInit) {
    setOpen(true, initialSpot || undefined);
    if (initialSpot) $('sv-close').focus();
  }
}
