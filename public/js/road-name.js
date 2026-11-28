/**
 * web/js/road-name.js
 * Names the road at a tapped point. Google Geocoding first; if Google refuses or
 * is unreachable, the nearest road in the project's own OpenStreetMap data.
 */
import { importGoogle } from './google-maps.js';
import { getJson } from './geo.js';

// Google and OSM often return official names; these are the names people use.
const ALIASES = [
  [/rajiv gandhi (salai|it expressway)|old mahabalipuram/i, 'OMR'],
  [/grand southern trunk|\bgst road\b/i, 'GST Road'],
  [/east coast road/i, 'ECR'],
  [/\banna salai\b|mount road/i, 'Anna Salai'],
];
const aliasFor = (name) => ALIASES.find(([re]) => re.test(name || ''))?.[1] || null;
const NEAR_ROAD_M = 60, NEAR_PLACE_M = 1000;

function component(results, ...types) {
  for (const r of results) {
    const hit = r.address_components?.find((c) => c.types.some((t) => types.includes(t)));
    if (hit) return hit.long_name;
  }
  return null;
}

export async function googleRoadName({ lon, lat }) {
  const { Geocoder } = await importGoogle('geocoding');
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 8000));
  const { results } = await Promise.race([new Geocoder().geocode({ location: { lat, lng: lon } }), timeout]);
  return {
    road: component(results, 'route'),
    area: component(results, 'sublocality_level_1', 'sublocality', 'neighborhood'),
    address: (results[0]?.formatted_address || '').split(',').slice(0, 3).join(','),
  };
}

let osm = null;
const metres = (a, lon, lat) => Math.hypot((a[0] - lon) * 111320 * Math.cos((lat * Math.PI) / 180), (a[1] - lat) * 110540);

async function osmRoadName({ lon, lat }) {
  osm ??= await Promise.all([getJson('data/roads.json'), getJson('data/labels.json')]);
  const [roads, labels] = osm;
  let road = null, best = NEAR_ROAD_M;
  for (const r of roads) {
    if (!r.name) continue;
    for (const point of r.coords) { // points are at most one 30 m cell apart
      const d = metres(point, lon, lat);
      if (d < best) { best = d; road = r.name; }
    }
  }
  const near = labels.map((l) => [metres([l.lon, l.lat], lon, lat), l.name]).sort((a, b) => a[0] - b[0])[0];
  return { road, area: near && near[0] < NEAR_PLACE_M ? near[1] : null, address: '' };
}

/** { main, second, isRoad, source } — source says who named it, and why not Google. */
export async function roadName(point) {
  let found, source = 'Google';
  try {
    found = await googleRoadName(point);
  } catch (e) {
    const why = e.code || e.message;
    try {
      found = await osmRoadName(point);
      source = `OpenStreetMap (Google lookup failed: ${why})`;
    } catch (osmError) {
      throw new Error(`Google: ${why}; OpenStreetMap data: ${osmError.message}`);
    }
  }
  const alias = aliasFor(found.road);
  const main = alias || found.road || found.area || 'No road name here';
  const second = found.road ? (alias ? found.road : found.area) : null;
  return { main, second, isRoad: Boolean(found.road), source, address: found.address };
}
