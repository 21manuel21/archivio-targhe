// Luogo di registrazione: posizione GPS → comune italiano più vicino.
// La conversione avviene OFFLINE con l'elenco dei comuni incluso nell'app:
// nessuna posizione viene inviata a servizi esterni.

let comuniPromise = null;

function loadComuni() {
  comuniPromise ??= fetch(new URL('../comuni.json', import.meta.url))
    .then(r => { if (!r.ok) throw new Error('comuni'); return r.json(); })
    .catch(e => { comuniPromise = null; throw e; });
  return comuniPromise;
}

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
  return best[1] ? `${best[0]} (${best[1]})` : best[0];
}

export function getPosition(timeout = 15000) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(Object.assign(new Error('unsupported'), { code: 0 }));
    navigator.geolocation.getCurrentPosition(resolve, reject,
      { enableHighAccuracy: false, timeout, maximumAge: 60_000 });
  });
}

/**
 * @returns {{name, lat, lon} | {error: 'denied'|'unavailable'}}
 */
export async function currentPlace() {
  let pos;
  try {
    pos = await getPosition();
  } catch (e) {
    return { error: e?.code === 1 ? 'denied' : 'unavailable' };
  }
  const lat = +pos.coords.latitude.toFixed(5);
  const lon = +pos.coords.longitude.toFixed(5);
  let name = null;
  try { name = nearestComune(await loadComuni(), lat, lon); } catch { /* elenco non disponibile */ }
  return { name: name || `${lat.toFixed(5)}, ${lon.toFixed(5)}`, lat, lon };
}
