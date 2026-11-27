/**
 * web/js/search.js
 * Local place/road search over data/labels.json and data/roads.json (OSM).
 * No external geocoder. Keyboard: arrows, Enter, Escape.
 */

const MAX_RESULTS = 7;
const $ = (id) => document.getElementById(id);

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  return res.json();
}

async function buildIndex() {
  const [labels, roads] = await Promise.all([getJson('data/labels.json'), getJson('data/roads.json')]);
  const index = new Map();
  for (const l of labels) index.set(l.name.toLowerCase(), { name: l.name, kind: 'Locality', lon: l.lon, lat: l.lat });
  for (const r of roads) {
    const key = r.name?.toLowerCase();
    if (!key || index.has(key) || !r.coords?.length) continue;
    const [lon, lat] = r.coords[Math.floor(r.coords.length / 2)];
    index.set(key, { name: r.name, kind: 'Road', lon, lat });
  }
  return [...index.values()];
}

export function initSearch(viewer) {
  const input = $('place-search'), list = $('search-results'), status = $('search-status');
  let index = null, matches = [], active = -1, marker = null;

  const close = () => {
    list.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const render = (message) => {
    list.replaceChildren(...matches.map((m, i) => {
      const li = document.createElement('li');
      li.id = `sr-${i}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === active));
      const name = document.createElement('span'), kind = document.createElement('small');
      name.textContent = m.name;
      kind.textContent = m.kind;
      li.append(name, kind);
      li.addEventListener('pointerdown', (e) => { e.preventDefault(); choose(m); });
      return li;
    }));
    if (message) {
      const li = document.createElement('li');
      li.className = 'search-empty';
      li.textContent = message;
      list.append(li);
    }
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (active >= 0) input.setAttribute('aria-activedescendant', `sr-${active}`);
    status.textContent = message || `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`;
  };

  function choose(m) {
    input.value = m.name;
    close();
    if (marker) viewer.entities.remove(marker);
    marker = viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(m.lon, m.lat),
      point: {
        pixelSize: 12, color: Cesium.Color.fromCssColorString('#ffb454'),
        outlineColor: Cesium.Color.BLACK, outlineWidth: 2,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    // Look north, 40 degrees down, from about 900 m away.
    viewer.camera.flyToBoundingSphere(
      new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(m.lon, m.lat, 0), 120),
      { offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-40), 900), duration: 1.5 });
    window.dispatchEvent(new CustomEvent('place-chosen', { detail: m }));
  }

  async function update() {
    const q = input.value.trim().toLowerCase();
    if (!q) return close();
    try {
      index ??= await buildIndex();
    } catch (e) {
      matches = [];
      return render(`Search unavailable: ${e.message}. Reload to retry.`);
    }
    matches = index.filter((m) => m.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q))
      .slice(0, MAX_RESULTS);
    active = -1;
    render(matches.length ? '' : 'No match in the study area. Try a locality or road name.');
  }

  // Deep link: ?place=Name
  const wanted = new URLSearchParams(location.search).get('place')?.toLowerCase();
  if (wanted) {
    buildIndex().then((all) => {
      index = all;
      const hit = all.find((m) => m.name.toLowerCase() === wanted);
      if (hit) choose(hit);
    }).catch((e) => { status.textContent = `Search unavailable: ${e.message}. Reload to retry.`; });
  }

  input.addEventListener('input', update);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return close();
    if (!matches.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
      render('');
    } else if (e.key === 'Enter') {
      choose(matches[Math.max(active, 0)]);
    }
  });
}
