import {
  Archive, FIELDS, FILTERABLE, LABELS, SORTS, COLOR_PRESETS, COLOR_FINISHES, plateKey, checkPlate, filterCars,
  distinctValues, sortCars, colorHex, formatDateTime, mergeStates, serialize, deserialize, fold,
  normalizeCar, suggest, valueCounts
} from './core.js';
import { BRANDS, BRAND_NAMES } from './vehicles.js';
import { LocalDB, requestPersistentStorage } from './db.js';
import { GitHubRemote, SyncEngine } from './sync.js';
import { toCSV, toXLSX, exportFileName } from './export.js';
import { currentPlace, describePoint, reverseGeocode, comuniNames, mapsLink, getBestPosition, isAtHome } from './location.js';
import { showMap, centerMap, showAccuracy, mapCenter, showArchiveMap, fitAll, closeArchivePopup } from './map.js';
import { lock } from './lock.js';

export const APP_VERSION = '1.4.0';

// ───────────────────────── Utilità DOM ─────────────────────────

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/** Costruisce elementi in modo sicuro (i testi dell'utente non vengono mai interpretati come HTML). */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else if (typeof v !== 'string' && k in el) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const plateBadge = (plate, big = false) =>
  h('span', { class: big ? 'plate big' : 'plate' }, h('span', { class: 'plate-eu' }), h('span', { class: 'plate-text' }, plate || '—'));

const colorDot = (name) => {
  const hex = colorHex(name);
  return h('span', { class: hex ? 'dot' : 'dot none', style: hex ? `background:${hex}` : '', title: name || '' });
};

const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isTouch = matchMedia('(pointer: coarse)').matches;

// ───────────────────────── Preferenze (per dispositivo) ─────────────────────────

const prefs = {
  get(key, def) { const v = localStorage.getItem('pref.' + key); return v === null ? def : JSON.parse(v); },
  set(key, v) { localStorage.setItem('pref.' + key, JSON.stringify(v)); }
};
const preciseAddress = () => prefs.get('preciseAddress', true);
const openAfterSave = () => prefs.get('openAfterSave', true);
const autoLocation = () => prefs.get('autoLocation', true);
const lockInterval = () => prefs.get('lockInterval', 60);
/** Posizione di casa { lat, lon, r }: solo su questo dispositivo, mai sincronizzata né inviata. */
const homeZone = () => prefs.get('home', null);
const HOME_NOTE = '🏠 Vicino a casa: luogo non registrato';

// ───────────────────────── Dati ─────────────────────────

const archive = new Archive();
let db = null;
let dbError = null;
let localVersion = Number(localStorage.getItem('sync.localVersion') || 0);
let engine = null;
let syncTimer = null;

const ready = (async () => {
  try {
    db = await LocalDB.open();
    archive.state = await db.loadState();
    Object.values(archive.state.cars).forEach(normalizeCar);
  } catch (e) {
    dbError = e;
    showFatal('Database del browser non disponibile: in questa sessione i dati NON vengono salvati. ' +
      'Chiudi e riapri l\'app; su iPhone non usare la navigazione privata.');
  }
})();

/** Scrive subito su disco ciò che è cambiato. `edit` = modifica dell'utente (da sincronizzare). */
async function commit({ edit = true } = {}) {
  const changes = archive.takeChanges();
  if (!changes.cars.size && !changes.history.size) return;
  if (edit) {
    localVersion++;
    localStorage.setItem('sync.localVersion', String(localVersion));
  }
  refreshViews();
  if (!db) return;
  try {
    await db.persist(archive.state, changes);
    localStorage.setItem('local.lastSave', String(Date.now()));
  } catch (e) {
    showBanner({ error: true, msg: 'Salvataggio non riuscito', note: e?.message || String(e) });
  }
  if (edit) scheduleSync(3000);
}

function showFatal(msg) {
  const el = $('#fatal');
  el.textContent = '⚠︎ ' + msg;
  el.hidden = false;
}

// ───────────────────────── Navigazione ─────────────────────────

let currentView = 'home';
const panelStack = [];

function showView(name) {
  currentView = name;
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  if (name === 'search') renderSearch();
  if (name === 'archive') renderArchive();
  if (name === 'map') renderMapView();
  if (name === 'home') focusPlate();
}

function openPanel(id) {
  const p = $('#' + id);
  if (!panelStack.includes(id)) panelStack.push(id);
  p.classList.add('open');
  p.setAttribute('aria-hidden', 'false');
}

function closePanel() {
  const id = panelStack.pop();
  if (!id) return;
  const p = $('#' + id);
  document.activeElement?.blur?.();         // salva il campo in modifica
  p.classList.remove('open');
  p.setAttribute('aria-hidden', 'true');
  if (id === 'panel-detail') detailId = null;
  if (!panelStack.length) { refreshViews(); if (currentView === 'home') focusPlate(); }
}

// ───────────────────────── Dialoghi e banner ─────────────────────────

function ask({ title, message, buttons }) {
  const dlg = $('#dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-msg').textContent = message || '';
  const box = $('#dialog-buttons');
  box.replaceChildren(...buttons.map(b => h('button', { value: b.value, class: b.role || '' }, b.label)));
  return new Promise(resolve => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue || 'cancel'), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
  });
}

let bannerTimer = null;
let bannerCarId = null;
let bannerUndo = null;
function showBanner({ msg, note = '', carId = null, error = false, ms, undo = null }) {
  const b = $('#banner');
  bannerCarId = carId;
  bannerUndo = undo;
  b.classList.toggle('error', error);
  $('#banner-icon').textContent = error ? '!' : '✓';
  $('#banner-msg').textContent = msg;
  $('#banner-note').textContent = note;
  $('#banner-undo').hidden = !carId;
  $('#banner-open').hidden = !carId;
  b.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(hideBanner, ms ?? (carId ? 5000 : error ? 6000 : 2200));
}
function hideBanner() { $('#banner').hidden = true; bannerCarId = null; bannerUndo = null; }

// ───────────────────────── HOME: inserimento rapido ─────────────────────────

const plateInput = $('#plate-input');

function focusPlate() {
  if (!$('#lock').hidden || panelStack.length) return;
  // Su iPhone la tastiera si apre solo dopo un tocco: dopo il primo resta aperta tra un inserimento e l'altro.
  plateInput.focus({ preventScroll: true });
}

/** Controllo dal vivo mentre si scrive: formato e presenza in archivio. Il salvataggio avviene solo con Invio. */
function updateHint() {
  const key = plateKey(plateInput.value);
  const hint = $('#home-hint');
  const chk = checkPlate(plateInput.value);
  const existing = chk.ok ? archive.findByKey(key) : null;
  plateInput.classList.toggle('ok', chk.ok && !existing);
  plateInput.classList.toggle('bad', !chk.ok && !!chk.msg && (chk.complete || /lettera|numero/.test(chk.msg)));
  plateInput.classList.toggle('dup', !!existing);
  hint.className = 'small center ' + (existing ? 'warn' : chk.ok ? 'ok-text' : chk.msg && !/^Manca/.test(chk.msg) ? 'bad-text' : 'muted');
  hint.textContent = !key ? 'Scrivi la targa e premi Invio per salvarla'
    : existing ? `Già in archivio (${timesSeen(archive.sightings(existing.id).length + 1)}) · Invio = nuovo avvistamento`
    : chk.ok ? '✓ Targa valida · premi Invio per salvare'
    : chk.msg;
}

plateInput.addEventListener('input', () => {
  const pos = plateInput.selectionStart;
  const up = plateInput.value.toUpperCase();
  if (up !== plateInput.value) { plateInput.value = up; plateInput.setSelectionRange(pos, pos); }
  updateHint();
});

$('#plate-form').addEventListener('submit', (e) => { e.preventDefault(); savePlate(); });
$('#home-body').addEventListener('click', (e) => { if (e.target === e.currentTarget) focusPlate(); });

async function savePlate() {
  const raw = plateInput.value;
  const key = plateKey(raw);
  if (!key) { plateInput.value = ''; updateHint(); return; }
  await ready;
  const existing = archive.findByKey(key);
  if (existing) { plateInput.value = ''; updateHint(); await recordSighting(existing); return; }
  const chk = checkPlate(raw);
  if (!chk.ok) {
    navigator.vibrate?.(60);
    const choice = await ask({
      title: 'Targa non valida',
      message: `${chk.msg}. Le targhe italiane hanno il formato AA 123 AA (senza le lettere I, O, Q, U). ` +
        'Se è una targa estera, d\'epoca, di una moto o speciale puoi salvarla lo stesso.',
      buttons: [{ label: 'Correggi', value: 'fix', role: 'primary' }, { label: 'Salva comunque', value: 'force' }]
    });
    if (choice !== 'force') { focusPlate(); return; }
  }
  plateInput.value = '';
  updateHint();
  const r = archive.create(raw);
  if (r.status !== 'created') return;
  await commit();
  navigator.vibrate?.(15);
  if (autoLocation()) acquireLocation(r.car.id);
  if (openAfterSave()) {
    // Completa subito: si apre la scheda con il cursore su Marca. Ogni campo si salva mentre scrivi.
    hideBanner();
    openDetail(r.car.id, 'brand', true);
  } else {
    showBanner({ msg: `Salvata ${r.car.plate}`, note: autoLocation() ? 'Rilevamento luogo…' : '', carId: r.car.id, ms: 6000 });
    focusPlate();
  }
}

/** Targa già in archivio: nuovo avvistamento (data, ora e luogo), annullabile dal banner. */
async function recordSighting(car) {
  const e = archive.addSighting(car.id);
  if (!e) return;
  await commit();
  navigator.vibrate?.([15, 60, 15]);
  const n = archive.sightings(car.id).length + 1;
  showBanner({
    msg: `${car.plate} vista di nuovo`, note: `${n}° avvistamento` + (autoLocation() ? ' · rilevamento luogo…' : ''),
    carId: car.id, ms: 6000,
    undo: async () => {
      archive.removeSighting(e.id);
      await commit();
      showBanner({ msg: 'Avvistamento annullato' });
      focusPlate();
    }
  });
  focusPlate();
  if (!autoLocation()) return;
  const loc = await currentPlace({ precise: preciseAddress(), home: homeZone() });
  if (loc.error) {
    if (loc.error === 'home' && bannerCarId === car.id) $('#banner-note').textContent = `${n}° avvistamento · ${HOME_NOTE}`;
    return;
  }
  const { lat, lon, acc, place, address } = loc;
  if (archive.setSightingLocation(e.id, { lat, lon, acc, place, address })) await commit();
  if (bannerCarId === car.id && $('#banner-note')) {
    $('#banner-note').textContent = `${n}° avvistamento · 📍 ` + [address, place].filter(Boolean).join(', ');
  }
}

const timesSeen = (n) => n === 1 ? 'vista 1 volta' : `vista ${n} volte`;
const placeText = (car) => [car.address, car.place].filter(Boolean).join(', ');

async function acquireLocation(carId) {
  const loc = await currentPlace({ precise: preciseAddress(), home: homeZone() });
  if (loc.error) {
    if (bannerCarId === carId) {
      $('#banner-note').textContent = loc.error === 'home' ? HOME_NOTE : loc.error === 'denied'
        ? 'Posizione non autorizzata: luogo da inserire a mano' : 'Luogo non disponibile';
    }
    if (loc.error === 'home' && detailId === carId && $('#place-status')) $('#place-status').textContent = HOME_NOTE + '. Puoi aggiungerlo a mano se vuoi.';
    return;
  }
  if (archive.setLocation(carId, loc, true)) await commit();
  const car = archive.get(carId);
  if (bannerCarId === carId && car) $('#banner-note').textContent = '📍 ' + placeText(car) + (loc.acc ? ` (±${loc.acc} m)` : '');
}

/** Completa via e civico delle schede registrate senza rete, appena la connessione torna. */
const addressTried = new Set();
let fillingAddresses = false;
async function fillMissingAddresses() {
  if (fillingAddresses || !preciseAddress() || !navigator.onLine || dbError) return;
  fillingAddresses = true;
  let budget = 30;                   // al massimo 30 richieste per giro (una al secondo); il resto al giro dopo
  try {
    for (const c of archive.activeCars()) {
      if (c.address || c.placeIsManual || c.lat === null || c.lat === undefined || addressTried.has(c.id)) continue;
      if (budget-- <= 0) return;
      const r = await reverseGeocode(c.lat, c.lon);
      if (!r) return;                // rete o servizio non disponibili: si riprova al prossimo giro
      addressTried.add(c.id);
      if (archive.setLocation(c.id, { address: r.address, place: r.place || undefined }, true)) await commit();
    }
    for (const e of Object.values(archive.state.history)) {
      if (e.field !== 'sighting' || e.deleted || e.address || typeof e.lat !== 'number' || addressTried.has(e.id)) continue;
      if (!archive.get(e.carId)) continue;
      if (budget-- <= 0) return;
      const r = await reverseGeocode(e.lat, e.lon);
      if (!r) return;
      addressTried.add(e.id);
      if (archive.setSightingLocation(e.id, { address: r.address, place: r.place || e.place })) await commit();
    }
  } finally {
    fillingAddresses = false;
  }
}

$('#banner-undo').addEventListener('click', async () => {
  const id = bannerCarId, undo = bannerUndo;
  if (!id) return;
  if (undo) { await undo(); return; }
  archive.remove(id);
  await commit();
  if (detailId === id) closePanel();
  showBanner({ msg: 'Inserimento annullato' });
  focusPlate();
});
$('#banner-open').addEventListener('click', () => { const id = bannerCarId; hideBanner(); if (id) openDetail(id); });

// ───────────────────────── Righe e schede ─────────────────────────

function carRow(car) {
  const meta = [];
  if (car.color) meta.push(colorDot(car.color), h('span', {}, car.color));
  if (car.place || car.address) meta.push(h('span', {}, (car.color ? '· ' : '') + '📍 ' + (car.place || car.address)));
  const subtitle = [car.customName, [car.brand, car.modelName].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  return h('button', { class: 'car-row', type: 'button', onclick: () => openDetail(car.id) },
    plateBadge(car.plate),
    h('span', { class: 'info' },
      subtitle ? h('span', { class: 'title' }, subtitle) : null,
      meta.length ? h('span', { class: 'meta' }, meta) : h('span', { class: 'meta' }, formatDateTime(car.createdAt))),
    h('span', { class: 'chev' }, '›'));
}

function carCard(car) {
  const hex = colorHex(car.color);
  return h('button', { class: 'car-card', type: 'button', onclick: () => openDetail(car.id) },
    hex ? h('span', { class: 'stripe', style: `background:${hex}` }) : null,
    plateBadge(car.plate),
    h('span', { class: 'name line' }, car.customName || ' '),
    h('span', { class: 'sub line' }, [car.brand, car.modelName].filter(Boolean).join(' ') || ' '),
    h('span', { class: 'sub line' }, colorDot(car.color), ' ', car.color || ''));
}

// ───────────────────────── RICERCA ─────────────────────────

const searchState = { text: '', sel: {} };
const searchInput = $('#search-input');
searchInput.addEventListener('input', () => { searchState.text = searchInput.value; renderSearch(); });

function renderFilters(cars) {
  const box = $('#filters');
  const chips = FILTERABLE.map(field => {
    const values = distinctValues(cars, field);
    const selected = searchState.sel[field] || '';
    const select = h('select', {
      'aria-label': 'Filtra per ' + LABELS[field],
      onchange: (e) => { if (e.target.value) searchState.sel[field] = e.target.value; else delete searchState.sel[field]; renderSearch(); }
    },
    h('option', { value: '' }, `${LABELS[field]}: tutti`),
    values.map(v => h('option', { value: v, selected: fold(v) === fold(selected) }, v)));
    return h('span', { class: selected ? 'chip on' : 'chip' },
      field === 'color' && selected ? colorDot(selected) : null,
      selected ? `${LABELS[field]}: ${selected}` : LABELS[field], ' ▾', select);
  });
  if (Object.keys(searchState.sel).length) {
    chips.push(h('button', { class: 'chip clear', type: 'button', onclick: () => { searchState.sel = {}; renderSearch(); } }, 'Azzera filtri'));
  }
  box.replaceChildren(...chips);
}

/** Vie e comuni degli avvistamenti, per trovarli con la ricerca: Map(id auto → testo). */
function sightingPlaces() {
  const m = new Map();
  for (const e of Object.values(archive.state.history)) {
    if (e.field !== 'sighting' || e.deleted) continue;
    const t = [e.address, e.place].filter(Boolean).join(' ');
    if (t) m.set(e.carId, (m.get(e.carId) || '') + ' ' + t);
  }
  return m;
}

function renderSearch() {
  const cars = archive.activeCars();
  renderFilters(cars);
  const active = searchState.text.trim() || Object.keys(searchState.sel).length;
  const list = $('#search-results'), empty = $('#search-empty'), count = $('#search-count');
  if (!active) {
    list.replaceChildren(); count.textContent = '';
    empty.replaceChildren(h('div', { class: 'empty-icon' }, '🔍'), h('b', {}, cars.length ? 'Cerca nell\'archivio' : 'Archivio vuoto'),
      h('p', {}, cars.length ? 'Targa, nome, marca, modello, colore, note o luogo. Puoi combinare i filtri qui sopra.'
        : 'Le targhe inserite compariranno qui.'));
    return;
  }
  const extra = sightingPlaces();
  const results = sortCars(filterCars(cars, searchState.text, searchState.sel, (c) => extra.get(c.id)), 'createdDesc');
  count.textContent = results.length === 1 ? '1 risultato' : `${results.length} risultati`;
  const shown = results.slice(0, 300);
  list.replaceChildren(...shown.map(carRow));
  if (results.length > shown.length) list.append(h('p', { class: 'footnote center' }, `Mostrati i primi 300: affina la ricerca.`));
  empty.replaceChildren(...(results.length ? [] : [h('b', {}, 'Nessun risultato'), h('p', {}, 'Prova con un altro testo o togli un filtro.')]));
}

// ───────────────────────── ARCHIVIO ─────────────────────────

const sortSelect = $('#sort-select');
sortSelect.append(...Object.entries(SORTS).map(([k, v]) => h('option', { value: k }, v)));
sortSelect.value = prefs.get('archiveSort', 'createdDesc');
sortSelect.addEventListener('change', () => { prefs.set('archiveSort', sortSelect.value); renderArchive(); });
$('#mode-toggle').addEventListener('click', () => {
  prefs.set('archiveMode', prefs.get('archiveMode', 'list') === 'list' ? 'cards' : 'list');
  renderArchive();
});

let archiveItems = [], archiveShown = 0;
const PAGE = 120;

function renderArchive() {
  const mode = prefs.get('archiveMode', 'list');
  $('#mode-toggle').textContent = mode === 'list' ? '▦' : '☰';
  $('#mode-toggle').setAttribute('aria-label', mode === 'list' ? 'Mostra schede' : 'Mostra elenco');
  archiveItems = sortCars(archive.activeCars(), sortSelect.value, archive.lastSeenMap());
  $('#archive-count').textContent = archiveItems.length === 1 ? '1 automobile' : `${archiveItems.length} automobili`;
  $('#archive-empty').hidden = archiveItems.length > 0;
  const list = $('#archive-list');
  list.className = mode === 'list' ? 'list' : 'grid';
  list.replaceChildren();
  archiveShown = 0;
  appendArchivePage();
}

function appendArchivePage() {
  const mode = prefs.get('archiveMode', 'list');
  const next = archiveItems.slice(archiveShown, archiveShown + PAGE);
  $('#archive-list').append(...next.map(mode === 'list' ? carRow : carCard));
  archiveShown += next.length;
}

new IntersectionObserver((entries) => {
  if (entries.some(e => e.isIntersecting) && archiveShown < archiveItems.length) appendArchivePage();
}, { root: $('#archive-scroll'), rootMargin: '600px' }).observe($('#archive-sentinel'));

// ───────────────────────── SCHEDA ─────────────────────────

let detailId = null;

function openDetail(id, focusField = null, justSaved = false) {
  if (!archive.get(id)) return;
  detailId = id;
  renderDetail(justSaved);
  openPanel('panel-detail');
  $('#detail-body').scrollTop = 0;
  if (focusField) $(`[data-field="${focusField}"]`, $('#detail-body'))?.focus({ preventScroll: true });
}

function editableField(car, field, label, opts = {}) {
  const multiline = field === 'notes';
  const input = h(multiline ? 'textarea' : 'input', {
    value: car[field], placeholder: opts.placeholder || '', dataset: { field },
    class: field === 'plate' ? 'plate-field' : '', rows: multiline ? 4 : null,
    autocapitalize: field === 'plate' ? 'characters' : 'sentences',
    autocorrect: field === 'plate' || opts.suggest ? 'off' : null, spellcheck: field === 'plate' || opts.suggest ? 'false' : null,
    autocomplete: 'off', enterkeyhint: multiline ? null : 'done', 'aria-label': label
  });
  if (multiline) input.value = car[field];

  if (field === 'plate') {
    const commitPlate = async () => {
      const c = archive.get(detailId);
      if (!c) return;
      if (plateKey(input.value) && plateKey(input.value) !== c.plateKey && !archive.findByKey(plateKey(input.value), c.id)) {
        const chk = checkPlate(input.value);
        if (!chk.ok) {
          const choice = await ask({ title: 'Targa non valida',
            message: `${chk.msg}. Le targhe italiane hanno il formato AA 123 AA. Vuoi salvarla lo stesso?`,
            buttons: [{ label: 'Correggi', value: 'fix', role: 'primary' }, { label: 'Salva comunque', value: 'force' }] });
          if (choice !== 'force') { input.value = c.plate; return; }
        }
      }
      const r = archive.update(c.id, 'plate', input.value);
      if (r.status === 'duplicate') {
        input.value = c.plate;
        const choice = await ask({ title: 'Targa già presente',
          message: `${r.car.plate} appartiene già a un'altra scheda. La targa di questa scheda non è stata modificata.`,
          buttons: [{ label: 'Apri quella scheda', value: 'open', role: 'primary' }, { label: 'OK', value: 'ok' }] });
        if (choice === 'open') { detailId = r.car.id; renderDetail(); }
      } else if (r.status === 'invalid') {
        input.value = c.plate;
      } else if (r.status === 'updated') {
        input.value = c.plate;
        await commit();
      }
    };
    input.addEventListener('change', commitPlate);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  } else {
    input.addEventListener('input', () => {
      if (multiline) autoGrow(input);
      setField(field, input.value);
    });
    if (!multiline) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  }
  const row = h('label', { class: multiline ? 'field notes' : 'field' }, h('span', {}, label), input, opts.after || null);
  if (!opts.suggest) return row;
  return [row, attachSuggestions(input, field)];
}

/** Scrive un campo della scheda aperta (salvataggio immediato) e aggiorna ciò che ne dipende. */
function setField(field, value) {
  const r = archive.update(detailId, field, value);
  if (r.status === 'updated') commit();
  if (field === 'color') updateColorDot();
  if ((field === 'place' || field === 'address') && r.status === 'updated') updatePlaceInfo();
  return r;
}

// ───────────── Completamento automatico ─────────────

let comuniCache = null;
function comuniList() {
  if (!comuniCache) {
    comuniCache = [];
    comuniNames().then(list => { comuniCache = list; });
  }
  return comuniCache;
}

const knownBrand = (brand) => BRAND_NAMES.find(b => fold(b) === fold(brand)) || null;

/** Valori proponibili per un campo: quelli già usati (prima i più frequenti) + gli elenchi interni. */
function candidates(field, car, query) {
  const cars = archive.activeCars().filter(c => c.id !== car.id);
  const used = (f, filter) => [...valueCounts(cars, f, filter).values()].map(e => ({ value: e.value, weight: e.count }));
  switch (field) {
    case 'brand':
      return [...used('brand'), ...BRAND_NAMES.map(b => ({ value: b }))];
    case 'modelName': {
      const brand = knownBrand(car.brand);
      if (car.brand.trim()) {
        const same = (c) => fold(c.brand) === fold(car.brand);
        return [...used('modelName', same), ...(brand ? BRANDS[brand].map(m => ({ value: m, showEmpty: true })) : [])];
      }
      // Marca non ancora scritta: "pand" propone "Fiat Panda" e compila anche la marca.
      const all = [];
      for (const b of BRAND_NAMES) for (const m of BRANDS[b]) all.push({ value: m, label: `${b} ${m}`, brand: b });
      return [...used('modelName'), ...all];
    }
    case 'color': {
      const list = [...used('color'), ...COLOR_PRESETS.map(([n]) => ({ value: n }))];
      const base = COLOR_PRESETS.find(([n]) => fold(n) === fold(query));
      if (base) list.push(...COLOR_FINISHES.map(f => ({ value: `${base[0]} ${f}`, weight: -1 })));
      return list;
    }
    case 'customName':
      return used('customName');
    case 'place':
      return [...used('place'), ...comuniList().map(v => ({ value: v }))];
    default:
      return [];
  }
}

const NEXT_FIELD = { brand: 'modelName', modelName: 'color' };

function attachSuggestions(input, field) {
  const box = h('div', { class: 'suggest', hidden: true, role: 'listbox', 'aria-label': 'Suggerimenti' });
  const render = () => {
    const car = archive.get(detailId);
    if (!car || document.activeElement !== input) { box.hidden = true; return; }
    let items = candidates(field, car, input.value);
    if (!input.value.trim()) items = items.filter(it => (it.weight || 0) > 0 || it.showEmpty);
    const list = suggest(input.value, items, field === 'place' ? 8 : 14)
      .filter(it => fold(it.label || it.value) !== fold(input.value));
    box.replaceChildren(...list.map(it => h('button', {
      type: 'button', class: 'sug', role: 'option',
      onpointerdown: (e) => e.preventDefault(),          // non chiude la tastiera
      onclick: () => pick(it)
    }, field === 'color' ? colorDot(it.value) : null, it.label || it.value)));
    box.hidden = list.length === 0;
  };
  const pick = (it) => {
    input.value = it.value;
    setField(field, it.value);
    const car = archive.get(detailId);
    if (it.brand && car && !car.brand.trim()) {
      setField('brand', it.brand);
      const b = $('[data-field="brand"]', $('#detail-body'));
      if (b) b.value = it.brand;
    }
    navigator.vibrate?.(10);
    const next = NEXT_FIELD[field] && $(`[data-field="${NEXT_FIELD[field]}"]`, $('#detail-body'));
    if (next && !next.value) next.focus();
    else if (field === 'color' && !COLOR_FINISHES.some(f => fold(it.value).endsWith(f))) render();   // propone le finiture
    else input.blur();
  };
  input.addEventListener('focus', render);
  input.addEventListener('input', render);
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) box.hidden = true; }, 150));
  // Uscendo dal campo, "fiat" diventa "Fiat" se corrisponde esattamente a un valore noto.
  input.addEventListener('change', () => {
    const car = archive.get(detailId);
    if (!car) return;
    const exact = candidates(field, car, input.value).find(it => it.value && fold(it.value) === fold(input.value));
    if (exact && exact.value !== input.value.trim()) { input.value = exact.value; setField(field, exact.value); }
    if (exact?.brand && !car.brand.trim()) {
      setField('brand', exact.brand);
      const b = $('[data-field="brand"]', $('#detail-body'));
      if (b) b.value = exact.brand;
    }
  });
  return box;
}

function autoGrow(t) { t.style.height = 'auto'; t.style.height = Math.max(90, t.scrollHeight) + 'px'; }

function updateColorDot() {
  const car = archive.get(detailId);
  const old = $('#detail-color-dot');
  if (car && old) old.replaceWith(Object.assign(colorDot(car.color), { id: 'detail-color-dot' }));
}

function renderDetail(justSaved = false) {
  const car = archive.get(detailId);
  const body = $('#detail-body');
  if (!car) {
    $('#detail-title').textContent = '';
    body.replaceChildren(h('div', { class: 'empty' }, h('b', {}, 'Scheda eliminata')));
    return;
  }
  $('#detail-title').textContent = car.plate;
  const dot = Object.assign(colorDot(car.color), { id: 'detail-color-dot' });
  const swatches = h('div', { class: 'swatches', 'aria-label': 'Scegli colore' },
    swatchOrder().map(([name, hex]) => h('button', {
      type: 'button', title: name, 'aria-label': name, style: `background:${hex}`,
      onclick: () => {
        setField('color', name);
        $('[data-field="color"]', body).value = name;
      }
    })));
  const historyCount = archive.historyFor(car.id).filter(e => e.field !== 'sighting').length;
  const placeStatus = h('p', { class: 'footnote', id: 'place-status' });

  body.replaceChildren(
    h('div', { class: 'detail-head' }, plateBadge(car.plate, true)),
    justSaved ? h('p', { class: 'saved-note', id: 'saved-note' }, '✓ Salvata. Completa i dati oppure torna indietro: tutto si salva da solo. ',
      h('button', { class: 'link', type: 'button', onclick: async () => {
        const id = detailId;
        archive.remove(id);
        await commit();
        closePanel();
        showBanner({ msg: 'Inserimento annullato' });
      } }, 'Annulla inserimento')) : null,
    h('div', { class: 'group' }, editableField(car, 'plate', 'Targa')),
    h('h2', { class: 'section-label' }, 'Automobile'),
    h('div', { class: 'group' },
      editableField(car, 'customName', 'Nome', { placeholder: 'Nome personalizzato', suggest: true }),
      editableField(car, 'brand', 'Marca', { placeholder: 'Es. Fiat', suggest: true }),
      editableField(car, 'modelName', 'Modello', { placeholder: 'Es. Panda', suggest: true }),
      editableField(car, 'color', 'Colore', { placeholder: 'Es. Rosso', after: dot, suggest: true }),
      swatches),
    h('h2', { class: 'section-label' }, 'Note'),
    h('div', { class: 'group' }, editableField(car, 'notes', 'Note', { placeholder: 'Note' })),
    h('h2', { class: 'section-label' }, 'Luogo di registrazione'),
    h('div', { class: 'group' },
      editableField(car, 'address', 'Via', { placeholder: 'Via e numero civico' }),
      editableField(car, 'place', 'Comune', { placeholder: 'Comune', suggest: true }),
      h('div', { class: 'row-item' }, h('span', {}, 'Punto GPS'), h('span', { id: 'd-coords' })),
      h('button', { class: 'row-btn', type: 'button', id: 'btn-locate', onclick: useCurrentLocation }, '📍 Usa posizione attuale'),
      h('button', { class: 'row-btn', type: 'button', onclick: openMapPicker }, '🗺️ Scegli il punto sulla mappa'),
      h('a', { class: 'row-btn', id: 'd-maps', target: '_blank', rel: 'noopener' }, 'Apri in Mappe ›'),
      h('button', { class: 'row-btn danger', type: 'button', id: 'btn-clear-place', onclick: clearCurrentPlace }, 'Rimuovi luogo')),
    placeStatus,
    h('h2', { class: 'section-label' }, 'Informazioni'),
    h('div', { class: 'group' },
      h('div', { class: 'row-item' }, h('span', {}, 'Registrata il'), h('span', { id: 'd-created' }, formatDateTime(car.createdAt, true))),
      h('div', { class: 'row-item' }, h('span', {}, 'Ultima modifica'), h('span', { id: 'd-updated' }, formatDateTime(car.updatedAt, true))),
      h('button', { class: 'row-btn', type: 'button', onclick: openSightings }, `Avvistamenti (${archive.sightings(car.id).length + 1}) ›`),
      h('button', { class: 'row-btn', type: 'button', onclick: openHistory }, `Cronologia modifiche (${historyCount}) ›`)),
    h('div', { class: 'group', style: 'margin-top:24px' },
      h('button', { class: 'row-btn danger', type: 'button', onclick: deleteCurrent }, 'Elimina automobile'))
  );
  autoGrow($('textarea', body));
  updatePlaceInfo();
}

const COMMON_COLORS = ['Bianco', 'Nero', 'Grigio', 'Argento', 'Grigio antracite', 'Blu', 'Rosso', 'Azzurro', 'Blu scuro',
  'Bordeaux', 'Verde', 'Giallo', 'Arancione', 'Marrone', 'Beige', 'Panna', 'Bianco perla', 'Oro', 'Viola', 'Rosa'];
/** Cerchi colore: prima i più comuni sulle auto, poi tutti gli altri. */
function swatchOrder() {
  const first = COMMON_COLORS.map(n => COLOR_PRESETS.find(([x]) => x === n)).filter(Boolean);
  return [...first, ...COLOR_PRESETS.filter(p => !COMMON_COLORS.includes(p[0]))];
}

/** Riga con coordinate e precisione, link a Mappe e nota sull'origine del luogo. */
function updatePlaceInfo() {
  const car = archive.get(detailId);
  const coords = $('#d-coords'), link = $('#d-maps'), status = $('#place-status');
  if (!car || !coords) return;
  const has = typeof car.lat === 'number' && typeof car.lon === 'number';
  coords.textContent = has ? `${car.lat.toFixed(5)}, ${car.lon.toFixed(5)}${car.acc ? ` · ±${car.acc} m` : ''}` : 'non registrato';
  link.hidden = !has;
  const clr = $('#btn-clear-place'); if (clr) clr.hidden = !has && !car.place && !car.address;
  if (has) link.href = mapsLink(car.lat, car.lon, car.plate, isIOS);
  if (status.dataset.busy) return;
  status.textContent = !has ? 'Nessun punto registrato: usa la posizione attuale o sceglilo sulla mappa. Via e comune si possono sempre scrivere a mano.'
    : car.placeIsManual ? 'Luogo confermato o corretto a mano.'
    : !car.address && preciseAddress() ? 'Rilevato dal GPS. La via verrà completata appena c\'è connessione.'
    : 'Rilevato dal GPS. Via e comune si possono correggere a mano.';
}

/** Aggiorna i campi della scheda aperta con dati arrivati dalla sync, senza toccare il campo in modifica. */
function refreshDetailInPlace() {
  const car = archive.get(detailId);
  if (!car) { renderDetail(); return; }
  for (const f of FIELDS) {
    const el = $(`[data-field="${f}"]`, $('#detail-body'));
    if (el && el !== document.activeElement && el.value !== car[f]) el.value = car[f];
  }
  $('#detail-title').textContent = car.plate;
  const badge = $('.detail-head', $('#detail-body'));
  badge?.replaceChildren(plateBadge(car.plate, true));
  const upd = $('#d-updated'); if (upd) upd.textContent = formatDateTime(car.updatedAt, true);
  updateColorDot();
  updatePlaceInfo();
}

async function clearCurrentPlace() {
  const car = archive.get(detailId);
  if (!car) return;
  const c = await ask({ title: 'Rimuovere il luogo?', message: 'Vengono tolti via, comune e punto GPS di questa auto, anche dalla cronologia e dagli altri dispositivi. Gli avvistamenti non cambiano.',
    buttons: [{ label: 'Rimuovi', value: 'yes', role: 'danger' }, { label: 'Annulla', value: 'no' }] });
  if (c !== 'yes') return;
  archive.clearLocation(car.id);
  await commit();
  for (const f of ['place', 'address']) { const el = $(`[data-field="${f}"]`, $('#detail-body')); if (el) el.value = ''; }
  updatePlaceInfo();
  $('#place-status').textContent = 'Luogo rimosso.';
}

async function useCurrentLocation() {
  const btn = $('#btn-locate'), status = $('#place-status');
  btn.disabled = true; btn.textContent = 'Rilevamento preciso in corso…';
  status.dataset.busy = '1';
  status.textContent = 'Attendo che il GPS si stabilizzi (fino a 10 secondi)…';
  const id = detailId;
  const loc = await currentPlace({ precise: preciseAddress() });
  btn.disabled = false; btn.textContent = '📍 Usa posizione attuale';
  delete status.dataset.busy;
  if (loc.error) {
    status.textContent = loc.error === 'denied'
      ? 'Accesso alla posizione negato. Su iPhone: Impostazioni › Privacy › Localizzazione › Siti web di Safari. Oppure scrivi il luogo a mano.'
      : 'Posizione non disponibile in questo momento. Puoi scegliere il punto sulla mappa o scrivere il luogo a mano.';
    return;
  }
  await applyLocation(id, loc);
}

/** Salva un luogo scelto dall'utente (GPS o mappa) e aggiorna la scheda. */
async function applyLocation(id, loc) {
  const data = { lat: loc.lat, lon: loc.lon, acc: loc.acc ?? null, place: loc.place };
  // La via del punto precedente non vale più: se quella nuova non è disponibile resta vuota e si completa dopo.
  data.address = loc.addressResolved ? (loc.address || '') : '';
  addressTried.delete(id);
  archive.setLocation(id, data, false);
  const car = archive.get(id);
  // Via non trovata perché offline: resta da completare in automatico.
  if (car && !loc.addressResolved && preciseAddress() && !car.address) car.placeIsManual = false;
  archive.changes.cars.add(id);
  await commit();
  if (detailId === id && car) {
    for (const f of ['place', 'address']) { const el = $(`[data-field="${f}"]`, $('#detail-body')); if (el) el.value = car[f]; }
    updatePlaceInfo();
    if (!loc.addressResolved && preciseAddress()) $('#place-status').textContent = 'Comune rilevato. Via non disponibile ora (connessione assente): verrà completata appena possibile, oppure scrivila a mano.';
  }
}

// ───────────── Scelta del punto sulla mappa ─────────────

let mapPoint = null;      // { lat, lon, place, address, addressResolved }
let mapTimer = null;
let mapSeq = 0;

async function openMapPicker() {
  const car = archive.get(detailId);
  if (!car) return;
  openPanel('panel-map');
  $('#map-address').textContent = 'Sposta la mappa sotto il mirino';
  $('#map-use').disabled = true;
  let start = typeof car.lat === 'number' ? { lat: car.lat, lon: car.lon, zoom: 18, acc: car.acc } : null;
  if (!start) {
    $('#map-address').textContent = 'Cerco la tua posizione…';
    try {
      const p = await getBestPosition({ maxWait: 5000, target: 30 });
      start = { lat: p.coords.latitude, lon: p.coords.longitude, zoom: 18, acc: Math.round(p.coords.accuracy) };
    } catch {
      start = { lat: 42.8, lon: 12.6, zoom: 6 };   // Italia
    }
  }
  try {
    await showMap($('#map'), start, onMapMove);
    onMapMove(+start.lat.toFixed(6), +start.lon.toFixed(6));
  } catch {
    $('#map-address').textContent = 'Mappa non disponibile senza connessione. Puoi scrivere via e comune a mano.';
  }
}

function onMapMove(lat, lon) {
  mapPoint = null;
  $('#map-use').disabled = true;
  $('#map-address').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)} · cerco l'indirizzo…`;
  clearTimeout(mapTimer);
  const seq = ++mapSeq;
  mapTimer = setTimeout(async () => {
    const d = await describePoint(lat, lon, preciseAddress());
    if (seq !== mapSeq) return;
    mapPoint = { lat, lon, ...d };
    $('#map-address').textContent = [d.address, d.place].filter(Boolean).join(', ') +
      (preciseAddress() && !d.addressResolved ? ' (via non disponibile)' : '');
    $('#map-use').disabled = false;
  }, 600);
}

$('#map-use').addEventListener('click', async () => {
  const id = detailId;
  if (!mapPoint || !id) return;
  const point = mapPoint;
  closePanel();
  const car = archive.get(id);
  const same = car && typeof car.lat === 'number' && Math.abs(car.lat - point.lat) < 1e-6 && Math.abs(car.lon - point.lon) < 1e-6;
  await applyLocation(id, { ...point, acc: same ? car.acc : null });
  showBanner({ msg: 'Luogo aggiornato', note: [point.address, point.place].filter(Boolean).join(', ') });
});

$('#map-locate').addEventListener('click', async () => {
  $('#map-address').textContent = 'Cerco la tua posizione…';
  try {
    const p = await getBestPosition({ maxWait: 8000, target: 15 });
    centerMap(p.coords.latitude, p.coords.longitude, 18);
    showAccuracy(p.coords.latitude, p.coords.longitude, Math.round(p.coords.accuracy));
  } catch (e) {
    $('#map-address').textContent = e?.code === 1 ? 'Accesso alla posizione negato.' : 'Posizione non disponibile.';
    const c = mapCenter(); if (c) onMapMove(c.lat, c.lon);
  }
});

async function deleteCurrent() {
  const car = archive.get(detailId);
  if (!car) return;
  const choice = await ask({ title: `Eliminare ${car.plate}?`,
    message: 'La scheda e la sua cronologia verranno eliminate definitivamente, anche sugli altri dispositivi collegati.',
    buttons: [{ label: 'Elimina', value: 'delete', role: 'danger' }, { label: 'Annulla', value: 'cancel' }] });
  if (choice !== 'delete') return;
  archive.remove(car.id);
  await commit();
  closePanel();
  showBanner({ msg: `${car.plate} eliminata` });
}

function openHistory() {
  renderHistory();
  openPanel('panel-history');
}

function renderHistory() {
  const icons = { sighting: '👁', creation: '＋', plate: '🔤', customName: '🏷', brand: '🚗', modelName: '🚙', color: '🎨', notes: '📝', place: '📍', address: '🏠', merge: '⇄' };
  const items = archive.historyFor(detailId).filter(e => e.field !== 'sighting').map(e => {
    let what;
    if (e.field === 'creation') what = h('div', { class: 'what' }, `Scheda creata con targa ${e.new}`);
    else if (e.field === 'merge') what = h('div', { class: 'what' }, e.new);
    else what = h('div', { class: 'what' }, h('div', { class: 'old' }, e.old || '(vuoto)'), h('div', {}, e.new || '(vuoto)'));
    return h('div', { class: 'history-item' }, h('span', { class: 'h-icon' }, icons[e.field] || '•'),
      h('div', {}, h('b', {}, LABELS[e.field] || e.field), what, h('div', { class: 'when' }, formatDateTime(e.date, true))));
  });
  $('#history-body').replaceChildren(items.length ? h('div', { class: 'group', style: 'margin-top:12px' }, items)
    : h('div', { class: 'empty' }, 'Nessuna modifica'));
}

function openSightings() {
  renderSightings();
  openPanel('panel-sightings');
}

function renderSightings() {
  const car = archive.get(detailId);
  if (!car) return;
  const entries = [
    ...archive.sightings(car.id).map(e => ({ date: e.date, place: [e.address, e.place].filter(Boolean).join(', '), lat: e.lat, lon: e.lon, acc: e.acc, id: e.id })),
    { date: car.createdAt, place: [car.address, car.place].filter(Boolean).join(', '), lat: car.lat, lon: car.lon, acc: car.acc, first: true }
  ];
  const rows = entries.map((e, i) => h('div', { class: 'history-item' },
    h('span', { class: 'h-icon' }, e.first ? '＋' : '👁'),
    h('div', { class: 'grow' },
      h('b', {}, e.first ? 'Prima registrazione' : `${entries.length - i}° avvistamento`),
      h('div', { class: 'what' }, e.place || (typeof e.lat === 'number' ? `${e.lat.toFixed(5)}, ${e.lon.toFixed(5)}` : 'Luogo non registrato')),
      h('div', { class: 'when' }, formatDateTime(e.date, true) + (e.acc ? ` · ±${e.acc} m` : '')),
      typeof e.lat === 'number' ? h('a', { class: 'link', href: mapsLink(e.lat, e.lon, car.plate, isIOS), target: '_blank', rel: 'noopener' }, 'Apri in Mappe ›') : null),
    e.first ? null : h('button', { class: 'link danger-text', type: 'button', 'aria-label': 'Elimina avvistamento', onclick: async () => {
      const c = await ask({ title: 'Eliminare questo avvistamento?', message: formatDateTime(e.date, true),
        buttons: [{ label: 'Elimina', value: 'yes', role: 'danger' }, { label: 'Annulla', value: 'no' }] });
      if (c !== 'yes') return;
      archive.removeSighting(e.id);
      await commit();
      renderSightings();
    } }, 'Elimina')));
  $('#sightings-body').replaceChildren(
    h('p', { class: 'footnote', style: 'margin-top:14px' }, `${car.plate}: vista ${entries.length} ${entries.length === 1 ? 'volta' : 'volte'}. Per aggiungere un avvistamento, inserisci di nuovo la targa nella schermata Inserisci.`),
    h('div', { class: 'group', style: 'margin-top:8px' }, rows));
}

// ───────────────────────── MAPPA DELL'ARCHIVIO ─────────────────────────

function renderMapView() {
  const cars = archive.activeCars();
  const groups = new Map();
  let placed = 0;
  for (const c of cars) {
    const p = archive.lastPosition(c.id);
    if (!p) continue;
    placed++;
    const key = `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`;      // circa 10 metri
    const g = groups.get(key) || { key, lat: p.lat, lon: p.lon, ids: [], color: null };
    g.ids.push(c.id);
    g.color = colorHex(c.color);
    groups.set(key, g);
  }
  const missing = cars.length - placed;
  $('#map-count').textContent = `${placed} auto sulla mappa` + (missing ? ` · ${missing} senza posizione` : '');
  const list = [...groups.values()];
  showArchiveMap($('#archive-map'), list, (ids) => {
    const items = ids.map(id => archive.get(id)).filter(Boolean)
      .sort((a, b) => (archive.lastPosition(b.id)?.date || 0) - (archive.lastPosition(a.id)?.date || 0));
    const p = archive.lastPosition(items[0]?.id);
    return h('div', { class: 'map-popup' },
      p ? h('div', { class: 'small muted' }, p.place || '') : null,
      items.slice(0, 30).map(c => h('button', { class: 'map-car', type: 'button', onclick: () => { closeArchivePopup(); openDetail(c.id); } },
        plateBadge(c.plate),
        h('span', { class: 'small' }, [c.customName, [c.brand, c.modelName].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || formatDateTime(archive.lastPosition(c.id)?.date)),
        h('span', { class: 'chev' }, '›'))),
      items.length > 30 ? h('div', { class: 'small muted' }, `e altre ${items.length - 30}: avvicina la mappa`) : null);
  }).then(() => { $('#map-offline').hidden = true; }).catch(() => { $('#map-offline').hidden = false; });
}
$('#map-fit').addEventListener('click', () => {
  const pts = archive.activeCars().map(c => archive.lastPosition(c.id)).filter(Boolean);
  fitAll(pts);
});

function refreshViews() {
  if (currentView === 'search') renderSearch();
  if (currentView === 'archive' && !panelStack.length) renderArchive();
  if (currentView === 'map' && !panelStack.length) renderMapView();
  if (panelStack.includes('panel-sightings')) renderSightings();
  if (panelStack.includes('panel-detail')) refreshDetailInPlace();
  if (panelStack.includes('panel-history')) renderHistory();
  if (panelStack.includes('panel-settings')) renderSettings();
}

// ───────────────────────── SINCRONIZZAZIONE ─────────────────────────

function syncConfig() {
  try { return JSON.parse(localStorage.getItem('sync.config') || 'null'); } catch { return null; }
}
function deviceName() {
  return syncConfig()?.device || (isIOS ? 'iPhone' : 'PC');
}

function setupEngine() {
  const cfg = syncConfig();
  engine = null;
  if (!cfg) { renderSyncStatus(); return; }
  engine = new SyncEngine(new GitHubRemote(cfg), {
    getState: () => archive.state,
    applyMerged: (merged) => {
      archive.replaceState(merged);
      archive.mergeDuplicates();
      commit({ edit: false });
    },
    localVersion: () => localVersion,
    onStatus: renderSyncStatus
  }, (st) => localStorage.setItem('sync.status', JSON.stringify(st)));
  try { Object.assign(engine.status, JSON.parse(localStorage.getItem('sync.status') || '{}'), { state: 'idle' }); } catch { /* */ }
  renderSyncStatus();
}

function scheduleSync(delay = 0) {
  if (!engine) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    await ready;
    if (!engine || dbError) return;
    await engine.sync(deviceName());
    if (engine?.hasPendingChanges && engine.status.state === 'idle') scheduleSync(3000);
  }, delay);
}

function renderSyncStatus() {
  const st = $('#st-sync'), time = $('#st-sync-time'), errRow = $('#st-sync-error-row');
  if (!engine) {
    st.textContent = 'Non configurata'; time.textContent = '—'; errRow.hidden = true;
    $('#btn-sync-now').disabled = true;
    return;
  }
  const s = engine.status;
  const pending = engine.hasPendingChanges;
  $('#btn-sync-now').disabled = s.state === 'syncing';
  st.textContent = s.state === 'syncing' ? 'Sincronizzazione in corso…'
    : s.state === 'offline' ? (pending ? 'Offline · modifiche in attesa di invio' : 'Offline')
    : s.state === 'error' ? 'Errore (dati al sicuro sul dispositivo)'
    : pending ? 'Modifiche in attesa di invio' : s.lastSuccess ? 'Sincronizzato' : 'Mai sincronizzato';
  st.className = s.state === 'error' || pending ? 'warn' : '';
  time.textContent = s.lastSuccess ? formatDateTime(s.lastSuccess, true) : '—';
  errRow.hidden = !s.lastError;
  $('#st-sync-error').textContent = s.lastError ? `${s.lastError} (${formatDateTime(s.lastErrorAt)})` : '';
}

// ───────────────────────── IMPOSTAZIONI ─────────────────────────

async function renderSettings() {
  $('#st-local').textContent = dbError ? 'NON disponibile' : 'Attivo';
  $('#st-local').className = dbError ? 'warn' : '';
  const last = Number(localStorage.getItem('local.lastSave') || 0);
  $('#st-local-time').textContent = last ? formatDateTime(last, true) : '—';
  $('#st-count').textContent = String(archive.activeCars().length);
  const persisted = await navigator.storage?.persisted?.().catch(() => null);
  $('#st-persist').textContent = persisted ? 'Attiva' : isIOS && isStandalone ? 'Gestita da iOS (app sulla Home)' : 'Non garantita';
  renderSyncStatus();
  const cfg = syncConfig();
  $('#cfg-owner').value = cfg?.owner || '';
  $('#cfg-repo').value = cfg?.repo || '';
  $('#cfg-token').value = cfg?.token ? '••••••••' : '';
  $('#cfg-device').value = cfg?.device || (isIOS ? 'iPhone' : 'PC');
  $('#sync-config').open = !cfg;
  $('#lock-toggle').checked = lock.enabled;
  $('#lock-interval').value = String(lockInterval());
  $('#lock-interval').disabled = !lock.enabled;
  $('#precise-address').checked = preciseAddress();
  $('#open-after-save').checked = openAfterSave();
  $('#auto-location').checked = autoLocation();
  renderHome();
  $('#version-info').textContent = `Versione ${APP_VERSION} · ${isStandalone ? 'app installata' : 'nel browser'}`;
}

$$('.gear').forEach(b => b.addEventListener('click', () => { renderSettings(); openPanel('panel-settings'); }));
$$('.back-btn').forEach(b => b.addEventListener('click', closePanel));
$$('.tabbar button').forEach(b => b.addEventListener('click', () => {
  while (panelStack.length) closePanel();
  showView(b.dataset.view);
}));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panelStack.length && !$('#dialog').open) closePanel(); });

$('#btn-sync-now').addEventListener('click', () => scheduleSync(0));

$('#btn-cfg-save').addEventListener('click', async () => {
  const old = syncConfig();
  const tokenField = $('#cfg-token').value.trim();
  const cfg = {
    owner: $('#cfg-owner').value.trim(), repo: $('#cfg-repo').value.trim(),
    token: tokenField === '••••••••' ? old?.token : tokenField,
    device: $('#cfg-device').value.trim() || (isIOS ? 'iPhone' : 'PC')
  };
  const msg = $('#cfg-msg');
  if (!cfg.owner || !cfg.repo || !cfg.token) { msg.textContent = 'Compila utente, repository e token.'; return; }
  msg.textContent = 'Verifica in corso…';
  try {
    const remote = new GitHubRemote(cfg);
    await remote.check();
    cfg.branch = remote.cfg.branch;
    localStorage.setItem('sync.config', JSON.stringify(cfg));
    localStorage.removeItem('sync.status');
    setupEngine();
    msg.textContent = 'Collegato. Prima sincronizzazione in corso…';
    $('#sync-config').open = false;
    await engine.sync(deviceName());
    msg.textContent = engine.status.lastError ? '' : 'Collegamento riuscito.';
    refreshViews();
  } catch (e) {
    msg.textContent = '✗ ' + (e.message || e);
  }
});

$('#btn-cfg-remove').addEventListener('click', async () => {
  const c = await ask({ title: 'Scollegare la sincronizzazione?', message: 'I dati restano su questo dispositivo e su GitHub. Il token viene rimosso da questo dispositivo.',
    buttons: [{ label: 'Scollega', value: 'yes', role: 'danger' }, { label: 'Annulla', value: 'no' }] });
  if (c !== 'yes') return;
  localStorage.removeItem('sync.config'); localStorage.removeItem('sync.status');
  setupEngine(); renderSettings();
});

$('#open-after-save').addEventListener('change', (e) => prefs.set('openAfterSave', e.target.checked));
$('#precise-address').addEventListener('change', (e) => { prefs.set('preciseAddress', e.target.checked); if (e.target.checked) fillMissingAddresses(); });
$('#auto-location').addEventListener('change', (e) => prefs.set('autoLocation', e.target.checked));
function renderHome() {
  const home = homeZone();
  $('#home-status').textContent = home ? `Impostata${home.acc ? ` (±${home.acc} m)` : ''}` : 'Non impostata';
  $('#home-radius').value = String(home?.r || prefs.get('homeRadius', 150));
  $('#btn-home-remove').hidden = !home;
  const n = home ? homeMatches(home) : null;
  const total = n ? n.cars.length + n.sightings.length : 0;
  $('#btn-home-clean').hidden = !total;
  if (total) $('#btn-home-clean').textContent = `Togli il luogo da ${describeCount(n)} registrati vicino a casa`;
  $('#btn-home-set').textContent = home ? '🏠 Sono a casa: aggiorna la posizione' : '🏠 Sono a casa: imposta questa posizione';
}
/** Auto e avvistamenti con un punto GPS dentro la zona di casa. */
function homeMatches(home) {
  // Stessa regola del salvataggio: conta anche l'incertezza del punto (es. posizione del PC poco precisa).
  const inZone = (lat, lon, acc) => typeof lat === 'number' && typeof lon === 'number' && isAtHome(home, lat, lon, acc || 0);
  const cars = archive.activeCars().filter(c => inZone(c.lat, c.lon, c.acc));
  const sightings = Object.values(archive.state.history)
    .filter(e => e.field === 'sighting' && !e.deleted && archive.get(e.carId) && inZone(e.lat, e.lon, e.acc));
  return { cars, sightings };
}
function describeCount({ cars, sightings }) {
  const parts = [];
  if (cars.length) parts.push(cars.length === 1 ? '1 auto' : `${cars.length} auto`);
  if (sightings.length) parts.push(sightings.length === 1 ? '1 avvistamento' : `${sightings.length} avvistamenti`);
  return parts.join(' e ');
}
$('#btn-home-clean').addEventListener('click', async () => {
  const home = homeZone();
  if (!home) return;
  const n = homeMatches(home);
  if (!n.cars.length && !n.sightings.length) { renderHome(); return; }
  const c = await ask({ title: `Togliere il luogo da ${describeCount(n)}?`,
    message: `Per ${describeCount(n)} con il punto GPS entro ${home.r} m da casa vengono tolti via, comune e coordinate, anche dalla cronologia e dagli altri dispositivi. Targhe, dati delle auto e date restano.`,
    buttons: [{ label: 'Togli il luogo', value: 'yes', role: 'danger' }, { label: 'Annulla', value: 'no' }] });
  if (c !== 'yes') return;
  for (const car of n.cars) archive.clearLocation(car.id);
  for (const e of n.sightings) archive.clearSightingLocation(e.id);
  await commit();
  $('#home-msg').textContent = `Luogo tolto da ${describeCount(n)}.`;
  renderHome();
});

$('#home-radius').addEventListener('change', (e) => {
  const r = Number(e.target.value);
  prefs.set('homeRadius', r);
  const home = homeZone();
  if (home) prefs.set('home', { ...home, r });
  renderHome();
});
$('#btn-home-set').addEventListener('click', async () => {
  const btn = $('#btn-home-set'), msg = $('#home-msg');
  btn.disabled = true; btn.textContent = 'Rilevamento preciso in corso…';
  try {
    const p = await getBestPosition({ maxWait: 12000, target: 10 });
    const home = { lat: +p.coords.latitude.toFixed(6), lon: +p.coords.longitude.toFixed(6),
      acc: Math.round(p.coords.accuracy), r: Number($('#home-radius').value) || 150 };
    prefs.set('home', home);
    msg.textContent = `Casa impostata (precisione ±${home.acc} m). Entro ${home.r} m da qui il luogo non viene registrato.` +
      (home.acc > 50 ? ' La precisione è bassa: se puoi, riprova vicino a una finestra o all\'aperto.' : '');
  } catch (e) {
    msg.textContent = e?.code === 1 ? 'Accesso alla posizione negato: consentilo in Impostazioni › Privacy › Localizzazione.' : 'Posizione non disponibile ora: riprova tra poco.';
  }
  btn.disabled = false;
  renderHome();
});
$('#btn-home-remove').addEventListener('click', async () => {
  const c = await ask({ title: 'Rimuovere la posizione di casa?', message: 'Da ora il luogo verrà registrato anche vicino a casa.',
    buttons: [{ label: 'Rimuovi', value: 'yes', role: 'danger' }, { label: 'Annulla', value: 'no' }] });
  if (c !== 'yes') return;
  localStorage.removeItem('pref.home');
  $('#home-msg').textContent = 'Posizione di casa rimossa.';
  renderHome();
});

$('#lock-interval').addEventListener('change', (e) => prefs.set('lockInterval', Number(e.target.value)));

$('#lock-toggle').addEventListener('change', async (e) => {
  const want = e.target.checked;
  const msg = $('#lock-msg');
  try {
    if (want) {
      if (!(await lock.available())) throw new Error('Face ID / Windows Hello non disponibile su questo dispositivo o browser.');
      await lock.enable();
      msg.textContent = 'Blocco attivo su questo dispositivo.';
    } else if (!(await lock.disable())) {
      throw new Error('Autenticazione non riuscita: il blocco resta attivo.');
    } else {
      msg.textContent = 'Blocco disattivato su questo dispositivo.';
    }
  } catch (err) {
    msg.textContent = err?.name === 'NotAllowedError' ? 'Operazione annullata.' : (err.message || String(err));
  }
  renderSettings();
});

// ───────────── Esportazione / backup ─────────────

async function deliverFile(bytes, name, mime) {
  const file = new File([bytes], name, { type: mime });
  if (isTouch && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e?.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(file);
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20_000);
}

const exportCars = () => {
  const last = archive.lastSeenMap();
  return sortCars(archive.activeCars(), 'createdDesc').reverse()
    .map(c => ({ ...c, seenCount: archive.sightings(c.id).length + 1, lastSeen: last.get(c.id) }));
};
$('#btn-export-xlsx').addEventListener('click', () =>
  deliverFile(toXLSX(exportCars()), exportFileName('xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
$('#btn-export-csv').addEventListener('click', () => deliverFile(toCSV(exportCars()), exportFileName('csv'), 'text/csv'));
$('#btn-export-json').addEventListener('click', () =>
  deliverFile(new TextEncoder().encode(serialize(archive.state)), exportFileName('json').replace('Archivio-targhe', 'Backup-targhe'), 'application/json'));

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const incoming = deserialize(await file.text());
    await ready;
    const before = archive.activeCars().length;
    archive.replaceState(mergeStates(archive.state, incoming));
    archive.mergeDuplicates();
    await commit();
    showBanner({ msg: 'Backup unito', note: ((n) => n === 1 ? '1 automobile aggiunta' : `${n} automobili aggiunte`)(archive.activeCars().length - before) });
  } catch (err) {
    showBanner({ error: true, msg: 'Ripristino non riuscito', note: err.message || String(err) });
  }
});

// ───────────────────────── BLOCCO ─────────────────────────

let hiddenAt = 0;
let verifying = false;

async function unlock(auto = false) {
  if (verifying) return;
  verifying = true;
  $('#lock-error').textContent = '';
  const ok = await lock.verify();
  verifying = false;
  if (ok) {
    $('#lock').hidden = true;
    document.body.classList.remove('privacy');
    if (!panelStack.length && currentView === 'home') focusPlate();
  } else {
    $('#lock-error').textContent = auto ? 'Tocca Sblocca per usare Face ID.' : 'Autenticazione non riuscita o annullata.';
  }
}
$('#lock-btn').addEventListener('click', () => unlock());

function lockNow() {
  if (!lock.enabled) return;
  $('#lock').hidden = false;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now();
    if (lock.enabled) {
      document.body.classList.add('privacy');          // nasconde i dati nel selettore app
      if (lockInterval() === 0) lockNow();
    }
  } else {
    if (lock.enabled && hiddenAt && Date.now() - hiddenAt >= lockInterval() * 1000) lockNow();
    if ($('#lock').hidden) document.body.classList.remove('privacy');
    else unlock(true);
    scheduleSync(500);
    fillMissingAddresses();
  }
});

// ───────────────────────── Avvio ─────────────────────────

function start() {
  updateHint();
  if (isIOS && !isStandalone) $('#install-hint').hidden = false;
  if (lock.enabled) { lockNow(); unlock(true); }
  focusPlate();
  setupEngine();
  ready.then(() => {
    if (dbError) return;
    requestPersistentStorage();
    refreshViews();
    updateHint();
    scheduleSync(300);
    setTimeout(fillMissingAddresses, 4000);
  });
  window.addEventListener('online', () => { scheduleSync(500); fillMissingAddresses(); });
  setInterval(() => { if (document.visibilityState === 'visible') { scheduleSync(0); fillMissingAddresses(); } }, 60_000);
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(() => { /* l'app funziona comunque online */ });
    // Nuova versione pubblicata: si ricarica da sola, ma solo se non stai scrivendo nulla.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      const reload = () => {
        if (!plateKey(plateInput.value) && !panelStack.length && !$('#dialog').open) location.reload();
        else setTimeout(reload, 5000);
      };
      reload();
    });
  }
}

start();

// Accesso per i test automatici.
window.__app = { archive, ready, commit, get engine() { return engine; }, setupEngine, fillMissingAddresses, openDetail };
