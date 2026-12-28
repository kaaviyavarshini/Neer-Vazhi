/**
 * web/js/radar.js
 * Live rain radar from RainViewer (https://www.rainviewer.com/, personal and
 * educational use, attribution shown in the radar bar). Past 2 h, 10 min steps.
 * Display only: the flood model never reads it.
 *
 * Google 3D Tiles cannot take imagery layers, so the radar image is drawn on a
 * flat rectangle above the city. Free tier max zoom is 7, so ONE tile covers
 * the study area and its surroundings (Web Mercator drawn as lon/lat; the
 * distortion across ~300 km at 13 N is small compared with radar detail).
 */

const API = 'https://api.rainviewer.com/public/weather-maps.json';
const ZOOM = 7, SIZE = 512, COLOR = 2 /* Universal Blue */, OPTIONS = '1_1';
// Height datum: metres above the WGS84 ELLIPSOID (not sea level). Chennai ground
// is roughly -85 m ellipsoidal, so 600 m floats well clear of buildings.
const HEIGHT_M = 600;
const CENTRE = { lon: 80.23, lat: 12.94 };
const $ = (id) => document.getElementById(id);

function tileFor(lon, lat) {
  const n = 2 ** ZOOM, rad = (lat * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n);
  const latAt = (ty) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return { x, y, west: (x / n) * 360 - 180, east: ((x + 1) / n) * 360 - 180, north: latAt(y), south: latAt(y + 1) };
}

const loadImage = (url) => new Promise((resolve, reject) => {
  const img = new Image();
  const t = setTimeout(() => reject(new Error('radar tile timed out')), 10000);
  img.crossOrigin = 'anonymous';
  img.onload = () => { clearTimeout(t); resolve(img); };
  img.onerror = () => { clearTimeout(t); reject(new Error('radar tile failed to load')); };
  img.src = url;
});

export function initRadar(viewer, { autoOpen = false } = {}) {
  const btn = $('btn-radar'), bar = $('radar-bar'), slider = $('radar-slider');
  const play = $('radar-play'), status = $('radar-status');
  const tile = tileFor(CENTRE.lon, CENTRE.lat);
  let frames = [], entity = null, timer = null, fetchedAt = 0, loading = false;

  const clear = () => {
    if (entity) viewer.entities.remove(entity);
    entity = null;
    if (!viewer.isDestroyed()) viewer.scene.requestRender();
  };

  const show = (i) => {
    const f = frames[i];
    if (!f) return;
    slider.value = i;
    slider.style.setProperty('--p', `${(i / Math.max(frames.length - 1, 1)) * 100}%`);
    const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(f.time * 1000);
    $('radar-time').textContent = time;
    slider.setAttribute('aria-valuetext', time);
    clear();
    entity = viewer.entities.add({
      rectangle: {
        coordinates: Cesium.Rectangle.fromDegrees(tile.west, tile.south, tile.east, tile.north),
        height: HEIGHT_M,
        material: new Cesium.ImageMaterialProperty({
          image: f.img, transparent: true, color: Cesium.Color.WHITE.withAlpha(0.7),
        }),
      },
    });
    if (!viewer.isDestroyed()) viewer.scene.requestRender();
  };

  const stop = () => {
    clearInterval(timer);
    timer = null;
    play.classList.remove('playing');
    play.setAttribute('aria-label', 'Play radar loop');
  };

  async function load() {
    if (loading) return;
    loading = true;
    status.textContent = 'Loading radar…';
    try {
      const res = await fetch(API, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const past = data.radar?.past ?? [];
      if (!past.length) throw new Error('no radar frames published');
      frames = await Promise.all(past.map(async (f) => ({
        time: f.time,
        img: await loadImage(`${data.host}${f.path}/${SIZE}/${ZOOM}/${tile.x}/${tile.y}/${COLOR}/${OPTIONS}.png`),
      })));
      fetchedAt = Date.now();
      slider.max = frames.length - 1;
      status.textContent = 'No colour on the map means no rain detected.';
      if (btn.classList.contains('active')) show(frames.length - 1);
    } catch (e) {
      frames = [];
      status.textContent = `Radar unavailable (${e.message}). Check your connection, then switch the layer off and on.`;
    } finally {
      loading = false;
    }
  }

  const toggleRadar = () => {
    const on = btn.classList.toggle('active');
    bar.hidden = !on;
    document.body.classList.toggle('radar-open', on);
    if (!on) {
      stop();
      clear();
    } else if (!frames.length || Date.now() - fetchedAt > 600000) load(); // cache 10 min
    else show(frames.length - 1);
  };

  btn.addEventListener('click', toggleRadar);
  slider.addEventListener('input', () => { stop(); show(Number(slider.value)); });
  play.addEventListener('click', () => {
    if (timer) return stop();
    if (!frames.length) return;
    play.classList.add('playing');
    play.setAttribute('aria-label', 'Pause radar loop');
    timer = setInterval(() => show((Number(slider.value) + 1) % frames.length), 700);
  });

  if (autoOpen) toggleRadar();
}
