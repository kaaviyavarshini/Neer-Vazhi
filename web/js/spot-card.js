/**
 * web/js/spot-card.js
 * Tap the map (or a sign) to see the road's name and the rain there.
 * Dispatches 'open-streetview' for the Street View panel.
 */
import { pickLonLat, groundHeight } from './geo.js';
import { el, signBoard } from './place-signs.js';
import { fetchRain, formatRate } from './live-rain.js';
import { roadName } from './road-name.js';

export function initSpotCard(viewer) {
  const card = document.getElementById('spot-card'), head = document.getElementById('spot-head');
  const sub = document.getElementById('spot-sub');
  const field = (id) => document.getElementById(`spot-${id}`);
  let spot = null, probe = null, request = 0;

  function close() {
    request++;
    card.hidden = true;
    document.body.classList.remove('card-open');
    if (probe) viewer.entities.remove(probe);
    probe = null;
    if (!viewer.isDestroyed()) viewer.scene.requestRender();
  }

  function mark({ lon, lat }) {
    if (probe) viewer.entities.remove(probe);
    probe = viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(lon, lat, groundHeight(viewer)),
      point: {
        pixelSize: 12, color: Cesium.Color.fromCssColorString('#3fe0ff'),
        outlineColor: Cesium.Color.WHITE, outlineWidth: 3,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    if (!viewer.isDestroyed()) viewer.scene.requestRender();
  }

  async function open(detail) {
    const mine = ++request;
    spot = detail;
    card.hidden = false;
    document.body.classList.add('card-open');
    mark(detail);
    head.replaceChildren(signBoard(detail.pinned ? detail : { kind: 'area', label: 'Finding the road…' }, true));
    sub.textContent = detail.pinned ? detail.about : '';
    field('rain').textContent = 'Loading…';
    field('chance').textContent = '…';
    field('time').textContent = '…';
    field('coords').textContent = `${detail.lat.toFixed(5)}, ${detail.lon.toFixed(5)}`;
    field('named').textContent = detail.pinned ? `OpenStreetMap (${detail.osm})` : '…';

    fetchRain([detail]).then(([r]) => {
      if (mine !== request) return;
      field('rain').textContent = r ? `${formatRate(r)}${r.level ? `, ${r.label.toLowerCase()}` : ''}` : 'No reading';
      field('chance').textContent = r?.chance != null ? `${r.chance}% chance of rain` : 'No forecast';
      field('time').textContent = r?.time ? `${r.time.slice(11, 16)} IST, Open-Meteo model` : 'No reading';
    }).catch((e) => {
      if (mine !== request) return;
      field('rain').textContent = `Couldn’t load: ${e.message}`;
      field('chance').textContent = 'No forecast';
      field('time').textContent = 'No reading';
    });

    if (detail.pinned) return;
    try {
      const name = await roadName(detail);
      if (mine !== request) return;
      spot = { ...detail, label: name.main };
      head.replaceChildren(signBoard({ kind: name.isRoad ? 'road' : 'area', label: name.main, sub: name.second }, true));
      sub.textContent = name.address;
      field('named').textContent = name.source;
    } catch (e) {
      if (mine !== request) return;
      head.replaceChildren(signBoard({ kind: 'area', label: 'Road name unavailable' }, true));
      field('named').textContent = e.message;
    }
  }

  window.addEventListener('spot-chosen', (e) => open(e.detail));
  new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas).setInputAction((click) => {
    const at = pickLonLat(viewer, click.position);
    if (at) window.dispatchEvent(new CustomEvent('spot-chosen', { detail: at }));
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  document.getElementById('spot-close').addEventListener('click', close);
  card.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.getElementById('spot-streetview').addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('open-streetview', { detail: spot }));
  });
  document.getElementById('spot-zoom').addEventListener('click', () => {
    viewer.camera.flyToBoundingSphere(
      new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(spot.lon, spot.lat, groundHeight(viewer)), 60),
      { offset: new Cesium.HeadingPitchRange(viewer.camera.heading, Cesium.Math.toRadians(-40), 450), duration: 1.2 });
  });
}
