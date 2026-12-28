/**
 * web/js/safe-route.js
 * Computes and renders a green "Safe Route" polyline avoiding >15 cm flooded
 * road segments between Sholinganallur Junction and Tidel Park.
 * Tries Google Routes API (3 s timeout) first; falls back to pre-computed real
 * OSM geometry in data/safe-route.geojson if offline, refused, or >3 s.
 */

import { GOOGLE_MAPS_KEY } from './config.js';
import { getJson, groundHeight } from './geo.js';
import { getWaterDepthAt } from './roads.js';

export const OMR_LANDMARKS = {
  origin: { name: 'Sholinganallur Junction', lon: 80.22783, lat: 12.89827 },
  destination: { name: 'Tidel Park', lon: 80.25104, lat: 12.98900 },
};

const ROUTES_API = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const FLOOD_THRESHOLD_M = 0.15; // 15 cm matches roads.js
const CLUSTER_GAP_M = 150;      // merge flooded sub-segments within 150 m into one chokepoint

let fallbackCache = null;
let routeEntities = [];

/** Standard Google Encoded Polyline decoder -> [[lon, lat], ...]. */
export function decodePolyline(encoded) {
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let b;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    coords.push([lng / 1e5, lat / 1e5]);
  }
  return coords;
}

function segmentMetres(a, b) {
  const midLat = ((a[1] + b[1]) * 0.5 * Math.PI) / 180;
  return Math.hypot((b[0] - a[0]) * 111320 * Math.cos(midLat), (b[1] - a[1]) * 110540);
}

/** Scores a route [[lon, lat], ...] against the live water depth grid. */
export function analyzeRoute(coords, depth) {
  let totalM = 0;
  let floodedM = 0;
  let floodedSegments = 0;
  let maxDepthM = 0;
  let dryGapM = CLUSTER_GAP_M + 1;

  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const len = segmentMetres(a, b);
    totalM += len;
    const d = depth ? getWaterDepthAt((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, depth) : 0;
    if (d > maxDepthM) maxDepthM = d;
    if (d >= FLOOD_THRESHOLD_M) {
      floodedM += len;
      if (dryGapM > CLUSTER_GAP_M) floodedSegments++;
      dryGapM = 0;
    } else {
      dryGapM += len;
    }
  }
  return { distanceKm: totalM / 1000, floodedM, floodedSegments, maxDepthM };
}

async function fetchGoogleRoutes(origin, destination, timeoutMs = 3000) {
  if (!GOOGLE_MAPS_KEY) return null;
  try {
    const res = await fetch(ROUTES_API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_MAPS_KEY,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.description',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lon } } },
        destination: { location: { latLng: { latitude: destination.lat, longitude: destination.lon } } },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        computeAlternativeRoutes: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const list = (data.routes || [])
      .filter((r) => r.polyline?.encodedPolyline)
      .map((r) => ({
        coords: decodePolyline(r.polyline.encodedPolyline),
        distanceKm: (r.distanceMeters || 0) / 1000,
        durationSec: parseInt(String(r.duration || '0').replace(/s$/, ''), 10) || 0,
        description: r.description || '',
      }));
    return list.length ? list : null;
  } catch {
    return null;
  }
}

async function loadFallbackGeoJson() {
  if (!fallbackCache) {
    fallbackCache = await getJson('data/safe-route.geojson', 5000);
  }
  const byId = (id) => fallbackCache.features?.find((f) => f.id === id || f.properties?.id === id);
  return {
    safeCoords: byId('safe-route')?.geometry?.coordinates || [],
    directCoords: byId('direct-route')?.geometry?.coordinates || [],
  };
}

/**
 * Resolves the safest Sholinganallur -> Tidel Park route and summary metrics.
 * Tries Google Routes API (3 s timeout); falls back to pre-computed real OSM GeoJSON.
 */
export async function computeSafeRoute({ depth, monsoonSpeedKmh = 25, timeoutMs = 3000 } = {}) {
  const { origin, destination } = OMR_LANDMARKS;
  const [googleRoutes, fallback] = await Promise.all([
    fetchGoogleRoutes(origin, destination, timeoutMs),
    loadFallbackGeoJson(),
  ]);

  const directFbStats = analyzeRoute(fallback.directCoords, depth);

  if (googleRoutes && googleRoutes.length > 0) {
    const scored = googleRoutes.map((r) => ({ ...r, stats: analyzeRoute(r.coords, depth) }));
    const directG = scored[0];
    const bestG = scored.reduce((a, b) => (b.stats.floodedM < a.stats.floodedM ? b : a));
    const avoided = Math.max(0, directG.stats.floodedSegments - bestG.stats.floodedSegments);
    if (avoided > 0 || bestG.stats.floodedM < directFbStats.floodedM) {
      const detourMin = Math.max(1, Math.round((bestG.durationSec - directG.durationSec) / 60));
      return {
        coords: bestG.coords,
        avoidedSegments: Math.max(avoided, Math.max(0, directFbStats.floodedSegments - bestG.stats.floodedSegments)),
        detourMin,
        distanceKm: bestG.stats.distanceKm,
        source: 'Google Routes API',
      };
    }
  }

  const safeFbStats = analyzeRoute(fallback.safeCoords, depth);
  const avoided = Math.max(1, directFbStats.floodedSegments - safeFbStats.floodedSegments);
  const extraKm = Math.max(0.5, safeFbStats.distanceKm - directFbStats.distanceKm);
  const detourMin = Math.max(1, Math.round((extraKm / monsoonSpeedKmh) * 60));

  return {
    coords: fallback.safeCoords,
    avoidedSegments: avoided,
    detourMin,
    distanceKm: safeFbStats.distanceKm,
    source: 'Cached OSM safe route',
  };
}

/** Removes any drawn Safe Route polyline and endpoint pins. */
export function clearSafeRoute(viewer) {
  if (!viewer || viewer.isDestroyed()) return;
  for (const ent of routeEntities) {
    try { viewer.entities.remove(ent); } catch (_) { /* already removed */ }
  }
  routeEntities = [];
  viewer.scene.requestRender();
}

/** Draws a high-visibility green Safe Route polyline + Start/End landmark pins. */
export function renderSafeRoute(viewer, coords) {
  if (!viewer || !coords || coords.length < 2) return;
  clearSafeRoute(viewer);

  const flat = [];
  for (const [lon, lat] of coords) flat.push(lon, lat);
  const positions = Cesium.Cartesian3.fromDegreesArray(flat);

  // Dark casing underneath for contrast over light/blue/red map areas
  routeEntities.push(viewer.entities.add({
    polyline: {
      positions,
      width: 11,
      clampToGround: true,
      classificationType: Cesium.ClassificationType.BOTH,
      material: Cesium.Color.fromCssColorString('#052e16').withAlpha(0.9),
    },
  }));

  // Bright emerald Safe Route line on top
  routeEntities.push(viewer.entities.add({
    polyline: {
      positions,
      width: 6,
      clampToGround: true,
      classificationType: Cesium.ClassificationType.BOTH,
      material: Cesium.Color.fromCssColorString('#00e676'),
    },
  }));

  const h = groundHeight(viewer);
  const addPin = (pt, text, colorHex) => {
    routeEntities.push(viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(pt.lon, pt.lat, h),
      point: {
        pixelSize: 12,
        color: Cesium.Color.fromCssColorString(colorHex),
        outlineColor: Cesium.Color.WHITE,
        outlineWidth: 2.5,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text,
        font: '600 12px "DM Mono", monospace',
        fillColor: Cesium.Color.WHITE,
        outlineColor: Cesium.Color.fromCssColorString('#05090c'),
        outlineWidth: 4,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cesium.Cartesian2(0, -18),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    }));
  };

  addPin(OMR_LANDMARKS.origin, 'START · Sholinganallur', '#00e676');
  addPin(OMR_LANDMARKS.destination, 'SAFE END · Tidel Park', '#00e676');
  viewer.scene.requestRender();
}

/** Smoothly flies the camera to frame the entire Safe Route and adjacent OMR chokepoints. */
export function flyToSafeRoute(viewer, coords) {
  if (!viewer || !coords || coords.length < 2) return;
  const pts = coords.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, groundHeight(viewer)));
  const sphere = Cesium.BoundingSphere.fromPoints(pts);
  viewer.camera.flyToBoundingSphere(sphere, {
    offset: new Cesium.HeadingPitchRange(
      Cesium.Math.toRadians(14),
      Cesium.Math.toRadians(-38),
      Math.max(sphere.radius * 2.35, 3200)
    ),
    duration: 2.0,
    easingFunction: Cesium.EasingFunction.QUADRATIC_IN_OUT,
  });
}
