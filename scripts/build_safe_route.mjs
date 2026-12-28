#!/usr/bin/env node
/**
 * scripts/build_safe_route.mjs
 * Pre-computes web/data/safe-route.geojson from real OpenStreetMap roads
 * (web/data/roads.json) and real OSM landmark coordinates (web/data/places.json):
 *   Origin:      Sholinganallur Junction (node/256197959)
 *   Destination: Tidel Park (node/1183430763)
 *
 * Produces two real OSM LineString features:
 *   1. "safe-route"   — flood-avoiding arterial/bypass path minimizing >15 cm submerged roads
 *   2. "direct-route" — shortest direct OMR arterial path for baseline comparison
 *
 * Zero invented coordinates: every vertex comes directly from web/data/roads.json.
 * Run: node scripts/build_safe_route.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeWaterDepth } from '../web/js/pooling-core.js';
import { burnRoads } from '../web/js/road-burn.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

const grid = rd('web/data/grid.json');
const roads = rd('web/data/roads.json');
const places = rd('web/data/places.json');
const rain = rd('web/data/rain.json');
const area = rd('config/area.json');

const shol = places.find((p) => p.sub === 'Sholinganallur') || { lon: 80.22783, lat: 12.89827 };
const tidel = places.find((p) => p.sub === 'Tidel Park') || { lon: 80.25104, lat: 12.98900 };

const H = burnRoads(grid.heights, grid, roads, area.roadBurnM ?? 1.0);
const rainfallMm = Math.round(rain.michaung_2023?.total_mm || 258);
const depth = computeWaterDepth({
  heights: H,
  cols: grid.cols,
  rows: grid.rows,
  cellSizeM: grid.cellSizeM || 30,
  rainfallMm,
  runoffCoeff: area.runoffCoeff ?? 0.8,
  outletCells: area.outletCells || [],
  tailwaterOffsetM: area.highTideTailwaterM ?? 2.0,
});

const { west, east, south, north, cols, rows } = grid;
const depthAt = (lon, lat) => {
  const c = Math.max(0, Math.min(cols - 1, Math.round(((lon - west) / (east - west)) * cols - 0.5)));
  const r = Math.max(0, Math.min(rows - 1, Math.round(((north - lat) / (north - south)) * rows - 0.5)));
  return depth[r * cols + c] || 0;
};

const metres = (a, b) => Math.hypot(
  (b[0] - a[0]) * 111320 * Math.cos(((a[1] + b[1]) * 0.5 * Math.PI) / 180),
  (b[1] - a[1]) * 110540
);

// Build undirected OSM road graph over drivable roads
const DRIVABLE = new Set([
  'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
  'unclassified', 'residential',
]);
const key = (lon, lat) => `${lon.toFixed(5)},${lat.toFixed(5)}`;
const nodes = new Map();
const adj = new Map();

for (const rdObj of roads) {
  if (!DRIVABLE.has(rdObj.highway)) continue;
  const pts = rdObj.coords || [];
  const rank = rdObj.highway.startsWith('trunk') || rdObj.highway.startsWith('primary')
    ? 1.0
    : rdObj.highway.startsWith('secondary')
      ? 1.1
      : rdObj.highway.startsWith('tertiary')
        ? 1.25
        : 1.65;

  for (let i = 0; i < pts.length; i++) {
    const k = key(pts[i][0], pts[i][1]);
    if (!nodes.has(k)) {
      nodes.set(k, [Number(pts[i][0].toFixed(5)), Number(pts[i][1].toFixed(5))]);
      adj.set(k, []);
    }
    if (i > 0) {
      const prev = key(pts[i - 1][0], pts[i - 1][1]);
      const d = metres(pts[i - 1], pts[i]);
      const wd = depthAt((pts[i - 1][0] + pts[i][0]) * 0.5, (pts[i - 1][1] + pts[i][1]) * 0.5);
      adj.get(prev).push({ to: k, dist: d, depth: wd, rank });
      adj.get(k).push({ to: prev, dist: d, depth: wd, rank });
    }
  }
}

const nearestNode = (lon, lat) => {
  let best = null;
  let bd = Infinity;
  for (const [k, pt] of nodes) {
    const d = Math.hypot(pt[0] - lon, pt[1] - lat);
    if (d < bd) { bd = d; best = k; }
  }
  return best;
};

const startKey = nearestNode(shol.lon, shol.lat);
const endKey = nearestNode(tidel.lon, tidel.lat);

// Binary min-heap for fast Dijkstra
function solveRoute(wetPenalty) {
  const dist = new Map([[startKey, 0]]);
  const prev = new Map();
  const heap = [[0, startKey]];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[i][0] >= heap[p][0]) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      while (true) {
        let best = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < heap.length && heap[l][0] < heap[best][0]) best = l;
        if (r < heap.length && heap[r][0] < heap[best][0]) best = r;
        if (best === i) break;
        [heap[i], heap[best]] = [heap[best], heap[i]];
        i = best;
      }
    }
    return top;
  };

  while (heap.length) {
    const [cd, u] = pop();
    if (u === endKey) break;
    if (cd > (dist.get(u) ?? Infinity)) continue;
    for (const e of adj.get(u) || []) {
      const floodCost = e.depth >= 0.15 ? e.dist * wetPenalty * (1 + e.depth * 3) : 0;
      const nd = cd + e.dist * e.rank + floodCost;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, { from: u, edge: e });
        push([nd, e.to]);
      }
    }
  }

  if (!prev.has(endKey)) throw new Error('No connected OSM route found between Sholinganallur and Tidel Park.');
  const coords = [];
  let cur = endKey;
  let totalM = 0;
  let wetM = 0;
  while (cur !== startKey) {
    coords.push(nodes.get(cur));
    const step = prev.get(cur);
    totalM += step.edge.dist;
    if (step.edge.depth >= 0.15) wetM += step.edge.dist;
    cur = step.from;
  }
  coords.push(nodes.get(startKey));
  coords.reverse();
  return { coords, distanceKm: Number((totalM / 1000).toFixed(2)), floodedM: Math.round(wetM) };
}

const direct = solveRoute(0);
const safe = solveRoute(45);

const geojson = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      id: 'safe-route',
      properties: {
        id: 'safe-route',
        name: 'Sholinganallur Junction to Tidel Park (Safe Bypass)',
        origin: 'Sholinganallur Junction',
        destination: 'Tidel Park',
        distanceKm: safe.distanceKm,
        source: 'OpenStreetMap (derived from web/data/roads.json)',
      },
      geometry: { type: 'LineString', coordinates: safe.coords },
    },
    {
      type: 'Feature',
      id: 'direct-route',
      properties: {
        id: 'direct-route',
        name: 'Sholinganallur Junction to Tidel Park (Direct OMR)',
        origin: 'Sholinganallur Junction',
        destination: 'Tidel Park',
        distanceKm: direct.distanceKm,
        source: 'OpenStreetMap (derived from web/data/roads.json)',
      },
      geometry: { type: 'LineString', coordinates: direct.coords },
    },
  ],
};

const outPath = path.join(ROOT, 'web/data/safe-route.geojson');
fs.writeFileSync(outPath, JSON.stringify(geojson));
console.log(`Wrote ${path.relative(ROOT, outPath)} (${(fs.statSync(outPath).size / 1024).toFixed(1)} KB)`);
console.log(`  Direct OMR : ${direct.distanceKm} km, ${direct.floodedM} m flooded (>15 cm)`);
console.log(`  Safe Route : ${safe.distanceKm} km, ${safe.floodedM} m flooded (>15 cm)`);
