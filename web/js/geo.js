/**
 * web/js/geo.js
 * Small shared helpers: screen point to lon/lat, ground height, JSON fetch.
 */

/** { lon, lat } under a screen point, or null when it misses the ground. */
export function pickLonLat(viewer, pos) {
  const ray = viewer.camera.getPickRay(pos);
  if (!ray) return null;
  // Satellite fallback: depth picking is unreliable on the globe, so intersect the globe itself.
  // Google 3D Tiles: the depth buffer is the only surface to pick.
  const surface = viewer.scene.globe?.show
    ? viewer.scene.globe.pick(ray, viewer.scene)
    : viewer.scene.pickPositionSupported && viewer.scene.pickPosition(pos);
  const hit = surface || viewer.camera.pickEllipsoid(pos);
  if (!hit) return null;
  const c = Cesium.Cartographic.fromCartesian(hit);
  return { lon: Cesium.Math.toDegrees(c.longitude), lat: Cesium.Math.toDegrees(c.latitude) };
}

/**
 * Approximate ground height for markers, in metres above the WGS84 ELLIPSOID.
 * Satellite fallback draws a smooth globe at 0 m. Google 3D Tiles follow real
 * terrain, which in Chennai sits roughly 85 m BELOW the ellipsoid.
 */
export const groundHeight = (viewer) => (viewer.scene.globe?.show ? 0 : -85);

export async function getJson(url, timeoutMs = 10000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
