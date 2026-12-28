/**
 * web/js/connections.js
 * "Data connections" panel: every live source, checked from this browser.
 * Free checks run on load. The Google checks are billed requests, so they run
 * only when the panel is opened (or "Check again" is pressed).
 */
import { getJson } from './geo.js';
import { importGoogle, loadMapsApi, googleProblem } from './google-maps.js';
import { googleRoadName } from './road-name.js';
import { el } from './place-signs.js';

const WORDS = { idle: 'Not checked', checking: 'Checking', ok: 'Connected', warn: 'Needs attention', bad: 'Not working' };
const RADAR_API = 'https://api.rainviewer.com/public/weather-maps.json';
const checks = {
  tiles: { name: 'Google 3D city (Map Tiles API)' },
  maps: { name: 'Google Maps key' },
  geocode: { name: 'Road names (Geocoding API)' },
  streetview: { name: 'Street View' },
  radar: { name: 'Rain radar (RainViewer)' },
  rain: { name: 'Rain at each pin (Open-Meteo)' },
};
for (const c of Object.values(checks)) Object.assign(c, { state: 'idle', detail: 'Checked when you open this panel.' });
const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const $ = (id) => document.getElementById(id);

function render() {
  $('status-list').replaceChildren(...Object.values(checks).map((c) => {
    const li = el('li', `check is-${c.state}`);
    const head = el('div', 'check-name', c.name);
    head.append(el('span', 'check-state', WORDS[c.state]));
    li.append(head, el('div', 'check-detail', c.detail));
    if (c.at) li.append(el('div', 'check-time', `Checked at ${c.at} IST`));
    return li;
  }));
  const all = Object.values(checks);
  const bad = all.filter((c) => c.state === 'bad').length;
  const ok = all.filter((c) => c.state === 'ok').length;
  $('status-btn').dataset.state = bad ? 'bad' : ok === all.length ? 'ok' : 'warn';
  $('status-summary').textContent = bad ? `${bad} not working` : `${ok} of ${all.length} live`;
}

function set(id, state, detail) {
  const at = state === 'ok' || state === 'warn' || state === 'bad' ? clock.format(new Date()) : null;
  Object.assign(checks[id], { state, detail, at });
  render();
}

async function checkRadar() {
  set('radar', 'checking', 'Fetching the frame list…');
  try {
    const past = (await getJson(RADAR_API)).radar?.past || [];
    if (!past.length) throw new Error('no radar frames in the reply');
    const age = Math.round((Date.now() / 1000 - past.at(-1).time) / 60);
    set('radar', age > 40 ? 'warn' : 'ok', `${past.length} frames. Newest is ${age} min old.`);
  } catch (e) {
    set('radar', 'bad', `Couldn’t load radar: ${e.message}. Check your connection or blockers.`);
  }
}

async function checkGoogle() {
  for (const id of ['maps', 'geocode', 'streetview']) set(id, 'checking', 'Asking Google…');
  let spot;
  try {
    await loadMapsApi();
    spot = (await getJson('data/places.json')).find((p) => p.sub === 'Thoraipakkam');
  } catch (e) {
    for (const id of ['maps', 'geocode', 'streetview']) set(id, 'bad', e.message);
    return;
  }
  const geocode = googleRoadName(spot)
    .then((r) => set('geocode', 'ok', `The test spot comes back as “${r.road || r.address}”.`))
    .catch((e) => set('geocode', 'bad', `Lookup refused (${e.code || e.message}). Road names fall back to OpenStreetMap.`));
  const street = importGoogle('streetView')
    .then(({ StreetViewService }) => new StreetViewService().getPanorama({ location: { lat: spot.lat, lng: spot.lon }, radius: 150 }))
    .then(() => set('streetview', 'ok', 'Imagery found near the test spot.'))
    .catch((e) => set('streetview', 'bad', `Lookup failed (${e.code || e.message}).`));
  await Promise.allSettled([geocode, street]);
  setTimeout(() => {
    const p = googleProblem();
    if (!p) return set('maps', 'ok', 'Key accepted.');
    set('maps', 'bad', `${p.code}. ${p.fix}`);
    if (checks.streetview.state === 'ok') set('streetview', 'warn', 'Imagery found, but Google shows it watermarked until the key problem is fixed.');
  }, 1500);
}

export function initConnections(viewer) {
  const btn = $('status-btn'), panel = $('status-panel');
  let askedGoogle = false;
  const tiles = viewer.imageryLayers.length === 0 && !viewer.scene.globe?.show;
  set('tiles', tiles ? 'ok' : 'checking', tiles ? 'Streaming the 3D city.'
    : 'Loading 3D city in background (satellite mode active)\u2026');
  window.addEventListener('tiles-status', (e) => set('tiles', e.detail.state, e.detail.detail));
  window.addEventListener('rain-status', (e) => set('rain', e.detail.state, e.detail.detail));
  window.addEventListener('google-problem', (e) => set('maps', 'bad', `${e.detail.code}. ${e.detail.fix}`));

  const setOpen = (open) => {
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open && !askedGoogle) {
      askedGoogle = true;
      checkRadar();
      checkGoogle();
    }
  };
  btn.addEventListener('click', () => setOpen(panel.hidden));
  $('status-close').addEventListener('click', () => { setOpen(false); btn.focus(); });
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { setOpen(false); btn.focus(); } });
  $('status-recheck').addEventListener('click', () => {
    checkRadar();
    checkGoogle();
    window.dispatchEvent(new CustomEvent('recheck-connections'));
  });
  render();
}
