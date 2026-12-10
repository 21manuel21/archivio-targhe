// Mappa per scegliere il punto esatto (Leaflet incluso nell'app, mappe di OpenStreetMap).
// Si sposta la mappa sotto il mirino centrale: più preciso del trascinare un segnaposto col dito.

let leafletPromise = null;

export function loadLeaflet() {
  leafletPromise ??= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = new URL('../vendor/leaflet.css', import.meta.url).href;
    document.head.append(css);
    const s = document.createElement('script');
    s.src = new URL('../vendor/leaflet.js', import.meta.url).href;
    s.onload = () => resolve(window.L);
    s.onerror = () => { leafletPromise = null; reject(new Error('Mappa non disponibile')); };
    document.head.append(s);
  });
  return leafletPromise;
}

let map = null;
let accuracyCircle = null;

/**
 * Mostra la mappa nel contenitore e la centra. onMove(lat, lon) viene chiamata quando
 * l'utente smette di spostarla.
 */
export async function showMap(container, { lat, lon, zoom = 18, acc = null }, onMove) {
  const L = await loadLeaflet();
  if (!map) {
    map = L.map(container, { zoomControl: false, attributionControl: true, maxZoom: 19 });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '© OpenStreetMap'
    }).addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
  }
  map.off('moveend');
  map.setView([lat, lon], zoom, { animate: false });
  setTimeout(() => map.invalidateSize(), 50);
  showAccuracy(lat, lon, acc);
  map.on('moveend', () => { const c = map.getCenter(); onMove(+c.lat.toFixed(6), +c.lng.toFixed(6)); });
}

export function showAccuracy(lat, lon, acc) {
  if (!map || !window.L) return;
  accuracyCircle?.remove();
  accuracyCircle = acc ? window.L.circle([lat, lon], { radius: acc, weight: 1, fillOpacity: .12 }).addTo(map) : null;
}

export function centerMap(lat, lon, zoom = 18) {
  map?.setView([lat, lon], zoom);
}

export function mapCenter() {
  if (!map) return null;
  const c = map.getCenter();
  return { lat: +c.lat.toFixed(6), lon: +c.lng.toFixed(6) };
}

// ───────── Mappa dell'archivio: tutte le auto nella loro ultima posizione nota ─────────

let archiveMap = null;
let archiveLayer = null;
let fitted = false;

/**
 * groups = [{ key, lat, lon, ids: [...], color }] — auto vicine (stesso punto) raggruppate in un segnaposto
 * con il numero. popup(ids) restituisce l'elemento DOM del fumetto.
 */
export async function showArchiveMap(container, groups, popup) {
  const L = await loadLeaflet();
  if (!archiveMap) {
    archiveMap = L.map(container, { zoomControl: false, maxZoom: 19 });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(archiveMap);
    L.control.zoom({ position: 'bottomright' }).addTo(archiveMap);
    archiveLayer = L.layerGroup().addTo(archiveMap);
  }
  archiveLayer.clearLayers();
  for (const g of groups) {
    const el = document.createElement('span');
    el.className = 'car-pin' + (g.ids.length > 1 ? ' many' : '');
    if (g.ids.length === 1 && g.color) el.style.background = g.color;
    el.textContent = g.ids.length > 1 ? String(g.ids.length) : '';
    const size = g.ids.length > 1 ? 30 : 22;
    L.marker([g.lat, g.lon], {
      icon: L.divIcon({ html: el, className: 'car-pin-wrap', iconSize: [size, size] }),
      keyboard: false, title: g.ids.length > 1 ? `${g.ids.length} auto` : ''
    }).bindPopup(() => popup(g.ids), { closeButton: false, maxWidth: 260 }).addTo(archiveLayer);
  }
  setTimeout(() => {
    archiveMap.invalidateSize();
    if (!fitted) fitAll(groups);
  }, 60);
}

export function fitAll(points) {
  if (!archiveMap) return;
  if (points.length) {
    archiveMap.fitBounds(points.map(p => [p.lat, p.lon]), { padding: [40, 40], maxZoom: 16 });
    fitted = true;
  } else {
    archiveMap.setView([42.8, 12.6], 6);
  }
}

export function closeArchivePopup() { archiveMap?.closePopup(); }
