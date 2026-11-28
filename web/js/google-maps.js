/**
 * web/js/google-maps.js
 * Lazy loader for the Maps JavaScript API (Street View, road names, key checks)
 * and plain-language explanations of Google's key errors. The map itself is
 * CesiumJS; this API is loaded only when one of those features is used.
 * The key comes from config.js (generated from .env).
 */
import { GOOGLE_MAPS_KEY } from './config.js';

const FIXES = {
  ApiNotActivatedMapError: 'Turn on “Maps JavaScript API” for this key’s project (APIs & Services, Library).',
  ApiTargetBlockedMapError: 'The key’s API restrictions leave out Maps JavaScript API. Add it under Credentials.',
  InvalidKeyMapError: 'The key is mistyped or deleted. Copy it again into .env and run scripts/make_config.py.',
  RefererNotAllowedMapError: 'Add this page’s address to the key’s allowed websites (Credentials, Application restrictions).',
  BillingNotEnabledMapError: 'Billing isn’t turned on for the Google Cloud project. Link a billing account.',
  OverQuotaMapError: 'The project has used up its quota. Check quotas and billing in Cloud Console.',
  ExpiredKeyMapError: 'Google doesn’t recognise this key yet. Wait five minutes and reload.',
};
const GENERIC = 'Check that billing and the API are enabled for your key in Google Cloud Console, then reload.';

let loading = null;
let problem = null; // { code, fix } once Google reports a key or billing problem

function note(code) {
  problem = { code, fix: FIXES[code] || GENERIC };
  window.dispatchEvent(new CustomEvent('google-problem', { detail: problem }));
}

/** Google reports key errors only on the console and through gm_authFailure. */
function watchErrors() {
  for (const level of ['error', 'warn']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      const text = args.map((a) => (typeof a === 'string' ? a : a?.message || '')).join(' ');
      const code = text.match(/\b([A-Z][A-Za-z]+MapError)\b/)?.[1]
        || (/must enable Billing/i.test(text) ? 'BillingNotEnabledMapError' : null);
      if (code) note(code);
      original(...args);
    };
  }
  window.gm_authFailure = () => note(problem?.code || 'KeyRejected');
}

export const googleProblem = () => problem;

export function loadMapsApi() {
  if (!GOOGLE_MAPS_KEY) {
    return Promise.reject(new Error('No GOOGLE_MAPS_KEY: add it to .env and run scripts/make_config.py'));
  }
  loading ??= new Promise((resolve, reject) => {
    watchErrors();
    const fail = (message) => { loading = null; reject(new Error(message)); };
    const t = setTimeout(() => fail('Google Maps did not load in time'), 15000);
    window.__gmReady = () => { clearTimeout(t); resolve(); };
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(GOOGLE_MAPS_KEY)}&loading=async&callback=__gmReady`;
    s.onerror = () => { clearTimeout(t); fail('Google Maps script was blocked or offline'); };
    document.head.append(s);
  });
  return loading;
}

export async function importGoogle(library) {
  await loadMapsApi();
  return google.maps.importLibrary(library);
}
