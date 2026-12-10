// Luogo di registrazione.
//  1. GPS ad alta precisione: si aspetta qualche secondo finché la posizione si stabilizza.
//  2. Comune: calcolato OFFLINE con l'elenco dei comuni incluso nell'app.
//  3. Via e numero civico (facoltativo, attivo di serie): chiesti a OpenStreetMap (Nominatim)
//     inviando solo le coordinate. Senza rete resta il comune e la via viene completata più tardi.

let comuniPromise = null;

export function loadComuni() {
  comuniPromise ??= fetch(new URL('../comuni.json', import.meta.url))
    .then(r => { if (!r.ok) throw new Error('comuni'); return r.json(); })
    .catch(e => { comuniPromise = null; throw e; });
  return comuniPromise;
}

const comuneLabel = (c) => (c[1] ? `${c[0]} (${c[1]})` : c[0]);

/** Comune più vicino a (lat, lon) entro maxKm, altrimenti null. comuni = [[nome, sigla, lat, lon], …] */
export function nearestComune(comuni, lat, lon, maxKm = 20) {
  const rad = Math.PI / 180;
  const cosLat = Math.cos(lat * rad);
  let best = null, bestD = Infinity;
  for (const c of comuni) {
    const dx = (c[3] - lon) * cosLat, dy = c[2] - lat;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = c; }
  }
  const km = Math.sqrt(bestD) * 111.32;
  if (!best || km > maxKm) return null;
  return comuneLabel(best);
}

/** Nomi dei comuni per i suggerimenti: ["Alba Adriatica (TE)", …] */
export async function comuniNames() {
  try { return (await loadComuni()).map(comuneLabel); } catch { return []; }
}

/**
 * Posizione il più precisa possibile: ascolta il GPS fino a `maxWait` ms o finché la
 * precisione scende sotto `target` metri, e restituisce la lettura migliore.
 */
export function getBestPosition({ maxWait = 9000, target = 15 } = {}) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(Object.assign(new Error('unsupported'), { code: 0 }));
    let best = null, done = false, watch = null, lastErr = null;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (watch !== null) navigator.geolocation.clearWatch(watch);
      if (best) resolve(best); else reject(err || lastErr || Object.assign(new Error('timeout'), { code: 3 }));
    };
    const timer = setTimeout(() => finish(), maxWait);
    watch = navigator.geolocation.watchPosition((pos) => {
      if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos;
      if (pos.coords.accuracy <= target) finish();
    }, (err) => {
      if (err.code === 1) finish(err);      // permesso negato: inutile aspettare. Altri errori sono spesso momentanei:
      else lastErr = err;                   // si continua ad ascoltare fino allo scadere del tempo
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: maxWait });
  });
}

// ───────── Indirizzo da coordinate (OpenStreetMap / Nominatim) ─────────

let lastCall = 0;
let chain = Promise.resolve();

/** Massimo una richiesta al secondo, come chiede il regolamento di Nominatim. */
function throttled(fn) {
  const run = chain.then(async () => {
    const wait = lastCall + 1100 - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastCall = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

/** Converte la risposta di Nominatim in { address: "Via Roma 12", place: "Alba Adriatica (TE)" }. */
export function parseNominatim(data) {
  const a = data?.address;
  if (!a) return null;
  const street = a.road || a.pedestrian || a.footway || a.square || a.cycleway || a.path ||
    a.residential || a.industrial || a.commercial || a.neighbourhood || a.quarter || '';
  const address = [street, a.house_number].filter(Boolean).join(' ');
  const town = a.city || a.town || a.village || a.municipality || a.hamlet || '';
  const prov = (a['ISO3166-2-lvl6'] || '').match(/^IT-([A-Z]{2})$/)?.[1] || '';
  const place = town ? (prov ? `${town} (${prov})` : town) : '';
  return { address, place };
}

export async function reverseGeocode(lat, lon, { timeout = 8000 } = {}) {
  if (!navigator.onLine) return null;
  return throttled(async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18' +
        `&accept-language=it&lat=${lat}&lon=${lon}`;
      const r = await fetch(url, { signal: ctrl.signal, referrerPolicy: 'strict-origin-when-cross-origin' });
      if (!r.ok) return null;
      return parseNominatim(await r.json());
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  });
}

/** Distanza in metri tra due punti (formula dell'emisenoverso). */
export function distanceM(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * true se il punto è nella zona di casa. Si tiene conto anche dell'incertezza del GPS
 * (fino a 150 m): nel dubbio il punto è considerato "a casa" e non viene registrato.
 * home = { lat, lon, r } (r = raggio in metri)
 */
export function isAtHome(home, lat, lon, acc = 0) {
  if (!home || typeof home.lat !== 'number' || typeof home.lon !== 'number') return false;
  return distanceM(home.lat, home.lon, lat, lon) <= (home.r || 100) + Math.min(Math.max(acc || 0, 0), 150);
}

/**
 * Luogo completo dalla posizione attuale.
 * Con `home` impostata, un punto vicino a casa restituisce {error: 'home'} senza alcuna richiesta di rete.
 * @returns {{place, address, lat, lon, acc, addressResolved} | {error: 'denied'|'unavailable'|'home'}}
 */
export async function currentPlace({ precise = true, home = null } = {}) {
  let pos;
  try {
    pos = await getBestPosition();
  } catch (e) {
    return { error: e?.code === 1 ? 'denied' : 'unavailable' };
  }
  const lat = +pos.coords.latitude.toFixed(6);
  const lon = +pos.coords.longitude.toFixed(6);
  const acc = Math.round(pos.coords.accuracy);
  if (isAtHome(home, lat, lon, acc)) return { error: 'home' };
  return { lat, lon, acc, ...(await describePoint(lat, lon, precise)) };
}

/** Comune (offline) e, se possibile, via e civico per un punto. */
export async function describePoint(lat, lon, precise = true) {
  let place = null;
  try { place = nearestComune(await loadComuni(), lat, lon); } catch { /* elenco non disponibile */ }
  let address = '', addressResolved = false;
  if (precise) {
    const r = await reverseGeocode(lat, lon);
    if (r) {
      addressResolved = true;
      address = r.address;
      if (r.place) place = r.place;
    }
  }
  return { place: place || `${lat.toFixed(5)}, ${lon.toFixed(5)}`, address, addressResolved };
}

/** Link per aprire il punto nell'app Mappe (iPhone) o in Google Maps (PC). */
export function mapsLink(lat, lon, label = '', apple = false) {
  return apple
    ? `https://maps.apple.com/?ll=${lat},${lon}&q=${encodeURIComponent(label || 'Auto')}`
    : `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
}
