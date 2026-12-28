/**
 * web/js/live-rain.js
 * Current rain from the Open-Meteo forecast API (a weather-model estimate, not a
 * rain gauge). Display only: the flood model never reads it.
 * Intensity bands (mm per hour) come from data/area.json "rainBands".
 */
import { getJson } from './geo.js';

const API = 'https://api.open-meteo.com/v1/forecast';
const LABELS = ['Dry', 'Light rain', 'Moderate rain', 'Heavy rain', 'Very heavy rain'];
let bands = null;

export function rainLevel(rate, limits) {
  if (!(rate >= limits[0])) return 0;
  return limits.filter((limit) => rate >= limit).length;
}

/** One Open-Meteo location block. "current" is a sum over `interval` seconds. */
export function parseRain(d, limits) {
  const c = d?.current;
  if (!c || typeof c.precipitation !== 'number') return null; // missing is not "dry"
  const rate = (c.precipitation * 3600) / (c.interval || 900);
  const probs = (d.hourly?.precipitation_probability || []).filter((v) => typeof v === 'number');
  const level = rainLevel(rate, limits);
  return { rate, level, label: LABELS[level], time: c.time || null, chance: probs.length ? Math.max(...probs) : null };
}

export function formatRate(r) {
  if (!r) return 'n/a';
  if (r.level === 0) return 'Dry';
  return `${r.rate < 10 ? r.rate.toFixed(1) : Math.round(r.rate)} mm/h`;
}

/** Rain at each of [{lat, lon}]. Throws if the service fails. */
export async function fetchRain(points) {
  bands ??= (await getJson('data/area.json')).rainBands;
  if (!bands) throw new Error('data/area.json has no rainBands');
  const lat = points.map((p) => p.lat.toFixed(4)).join(',');
  const lon = points.map((p) => p.lon.toFixed(4)).join(',');
  const data = await getJson(`${API}?latitude=${lat}&longitude=${lon}`
    + '&current=precipitation&hourly=precipitation_probability&forecast_hours=3&timezone=Asia%2FKolkata');
  const list = Array.isArray(data) ? data : [data];
  if (list.length !== points.length) throw new Error('unexpected number of locations in the reply');
  return list.map((d) => parseRain(d, bands));
}

/**
 * Fetches current + 24-hour forecast precipitation from Open-Meteo (with a short timeout)
 * and falls back to the cached local storm preset in data/rain.json if offline, slow, or dry.
 * Never invents rainfall numbers: both Open-Meteo Forecast and rain.json are real recorded datasets.
 */
export async function fetchStormForecast({ lat = 12.94, lon = 80.23, minStormMm = 15, timeoutMs = 3000 } = {}) {
  let liveForecastMm = null;
  let failureReason = null;

  try {
    const url = `${API}?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`
      + '&current=precipitation&hourly=precipitation&forecast_hours=24&timezone=Asia%2FKolkata';
    const data = await getJson(url, timeoutMs);
    const hourly = (data?.hourly?.precipitation || []).filter((v) => typeof v === 'number');
    if (hourly.length > 0) {
      liveForecastMm = hourly.reduce((sum, v) => sum + v, 0);
      if (liveForecastMm >= minStormMm) {
        const rounded = Math.round(liveForecastMm);
        return {
          rainfallMm: rounded,
          liveForecastMm,
          usedFallback: false,
          source: 'Open-Meteo 24h forecast',
          label: `Live 24h forecast (${rounded} mm)`,
        };
      }
      failureReason = `Live 24h forecast dry (${liveForecastMm.toFixed(1)} mm)`;
    } else {
      failureReason = 'Live forecast missing hourly data';
    }
  } catch (e) {
    failureReason = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      ? 'Live forecast timed out'
      : 'Live forecast offline';
  }

  // Real cached local fallback (web/data/rain.json — Cyclone Michaung Open-Meteo ERA5 archive)
  const cached = await getJson('data/rain.json', 5000);
  const storm = cached.michaung_2023 || Object.values(cached)[0];
  const fallbackMm = Math.round(storm?.total_mm || 0);
  return {
    rainfallMm: fallbackMm,
    liveForecastMm,
    usedFallback: true,
    reason: failureReason,
    source: 'Cached rain.json (Cyclone Michaung)',
    label: `${failureReason} · cached Michaung (${fallbackMm} mm)`,
  };
}
