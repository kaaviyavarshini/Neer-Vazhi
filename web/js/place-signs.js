/**
 * web/js/place-signs.js
 * Road-sign pins (green = road, blue = locality) with the rain at each one.
 * Real <button>s laid over the Cesium canvas, so they work by keyboard.
 * Positions come from data/places.json (OpenStreetMap, scripts/fetch_places.py).
 */
import { getJson, groundHeight } from './geo.js';
import { fetchRain, formatRate } from './live-rain.js';

const REFRESH_MS = 10 * 60000;
const report = (state, detail) => window.dispatchEvent(new CustomEvent('rain-status', { detail: { state, detail } }));

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The sign board itself; also used as the heading of the info card. */
export function signBoard({ kind, label, sub, ta }, large = false) {
  const board = el('span', `sign sign--${kind}${large ? ' sign--lg' : ''}`);
  board.append(el('span', 'sign-en', label));
  if (sub) board.append(el('span', 'sign-sub', sub));
  if (ta) {
    const tamil = el('span', 'sign-ta', ta);
    tamil.lang = 'ta';
    board.append(tamil);
  }
  return board;
}

export async function initPlaceSigns(viewer) {
  const layer = document.getElementById('place-signs'), toggle = document.getElementById('btn-places');
  // Attached before any await, so a shared link can switch the signs off.
  toggle.addEventListener('click', () => {
    layer.hidden = !toggle.classList.toggle('active');
    if (!layer.hidden && !viewer.isDestroyed()) viewer.scene.requestRender();
  });
  layer.hidden = !toggle.classList.contains('active');
  let pins = [];
  try {
    pins = (await getJson('data/places.json')).map((place) => {
      const node = el('button', 'pin');
      node.type = 'button';
      node.hidden = true;
      const chip = el('span', 'rain-chip', '…');
      node.append(signBoard(place), chip, el('span', 'pole'), el('span', 'base'));
      node.addEventListener('click', () => window.dispatchEvent(new CustomEvent('spot-chosen', { detail: { ...place, pinned: true } })));
      layer.append(node);
      return { place, node, chip, at: '' };
    });
  } catch (e) {
    report('bad', `Place signs unavailable: data/places.json ${e.message}. Run python scripts/fetch_places.py.`);
    return;
  }

  async function refresh() {
    try {
      const readings = await fetchRain(pins.map((p) => p.place));
      readings.forEach((r, i) => {
        pins[i].chip.textContent = formatRate(r);
        pins[i].node.dataset.level = r ? r.level : '';
      });
      const missing = readings.filter((r) => !r).length;
      const wet = readings.filter((r) => r?.level).length;
      const time = readings.find(Boolean)?.time?.slice(11, 16);
      report(missing ? 'warn' : 'ok', `${pins.length - missing} of ${pins.length} pins updated`
        + `${time ? ` (reading for ${time} IST)` : ''}. ${wet ? `Rain at ${wet}.` : 'No rain at any pin.'}`);
    } catch (e) {
      pins.forEach((p) => { p.chip.textContent = 'n/a'; });
      report('bad', `Couldn’t load rain readings: ${e.message}. It retries in 10 minutes.`);
    }
  }

  // Follow the camera. DOM is only touched when a pin actually moves.
  const world = new Cesium.Cartesian3(), toPin = new Cesium.Cartesian3(), screen = new Cesium.Cartesian2();
  viewer.scene.postRender.addEventListener(() => {
    if (layer.hidden) return;
    const { camera, canvas } = viewer.scene;
    const height = camera.positionCartographic.height;
    const detail = height > 6000 ? 'far' : height > 2500 ? 'mid' : 'near';
    if (layer.dataset.detail !== detail) layer.dataset.detail = detail;
    for (const pin of pins) {
      Cesium.Cartesian3.fromDegrees(pin.place.lon, pin.place.lat, groundHeight(viewer), undefined, world);
      Cesium.Cartesian3.subtract(world, camera.positionWC, toPin);
      const inFront = Cesium.Cartesian3.dot(toPin, camera.directionWC) > 0 && Cesium.Cartesian3.magnitude(toPin) < 15000;
      const p = inFront && Cesium.SceneTransforms.wgs84ToWindowCoordinates(viewer.scene, world, screen);
      const visible = p && p.x > 0 && p.x < canvas.clientWidth && p.y > 0 && p.y < canvas.clientHeight;
      const at = visible ? `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px) translate(-50%, -100%)` : '';
      if (at === pin.at) continue;
      pin.at = at;
      pin.node.hidden = !visible;
      pin.node.style.transform = at;
    }
  });

  // Scrolling over a sign must still zoom the map.
  layer.addEventListener('wheel', (e) => {
    e.preventDefault();
    viewer.scene.canvas.dispatchEvent(new WheelEvent('wheel', e));
  }, { passive: false });
  window.addEventListener('recheck-connections', refresh);
  setInterval(refresh, REFRESH_MS);
  refresh();
  if (!viewer.isDestroyed()) viewer.scene.requestRender();
}
