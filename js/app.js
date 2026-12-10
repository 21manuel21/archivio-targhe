import {
  Archive, FIELDS, FILTERABLE, LABELS, SORTS, COLOR_PRESETS, plateKey, isItalianFormat, filterCars,
  distinctValues, sortCars, colorHex, formatDateTime, mergeStates, serialize, deserialize, fold
} from './core.js';
import { LocalDB, requestPersistentStorage } from './db.js';
import { GitHubRemote, SyncEngine } from './sync.js';
import { toCSV, toXLSX, exportFileName } from './export.js';
import { currentPlace } from './location.js';
import { lock } from './lock.js';

export const APP_VERSION = '1.0.0';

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
const autoSaveDelay = () => prefs.get('autoSaveDelay', 1500);
const autoLocation = () => prefs.get('autoLocation', true);
const lockInterval = () => prefs.get('lockInterval', 60);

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
function showBanner({ msg, note = '', carId = null, error = false, ms }) {
  const b = $('#banner');
  bannerCarId = carId;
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
function hideBanner() { $('#banner').hidden = true; bannerCarId = null; }

// ───────────────────────── HOME: inserimento rapido ─────────────────────────

const plateInput = $('#plate-input');
let pendingSave = null;

function focusPlate() {
  if (!$('#lock').hidden || panelStack.length) return;
  // Su iPhone la tastiera si apre solo dopo un tocco: dopo il primo resta aperta tra un inserimento e l'altro.
  plateInput.focus({ preventScroll: true });
}

function updateHint() {
  const key = plateKey(plateInput.value);
  $('#home-hint').textContent = !key ? 'Salvataggio automatico · Invio per salvare subito'
    : isItalianFormat(key) ? 'Salvataggio…' : 'Salvataggio automatico tra un istante';
}

plateInput.addEventListener('input', () => {
  const pos = plateInput.selectionStart;
  const up = plateInput.value.toUpperCase();
  if (up !== plateInput.value) { plateInput.value = up; plateInput.setSelectionRange(pos, pos); }
  updateHint();
  clearTimeout(pendingSave);
  const key = plateKey(plateInput.value);
  if (key.length < 2) return;
  pendingSave = setTimeout(savePlate, isItalianFormat(key) ? 600 : Math.max(autoSaveDelay(), 500));
});

$('#plate-form').addEventListener('submit', (e) => { e.preventDefault(); savePlate(); });
$('#home-body').addEventListener('click', (e) => { if (e.target === e.currentTarget) focusPlate(); });

async function savePlate() {
  clearTimeout(pendingSave);
  const raw = plateInput.value;
  if (!plateKey(raw)) { plateInput.value = ''; updateHint(); return; }
  plateInput.value = '';
  updateHint();
  await ready;
  const r = archive.create(raw);
  if (r.status === 'duplicate') {
    navigator.vibrate?.(60);
    hideBanner();
    const choice = await ask({
      title: 'Targa già presente',
      message: `${r.car.plate} è già in archivio (registrata il ${formatDateTime(r.car.createdAt)}). Non è stata creata una seconda scheda.`,
      buttons: [{ label: 'Apri scheda', value: 'open', role: 'primary' }, { label: 'OK', value: 'ok' }]
    });
    if (choice === 'open') openDetail(r.car.id); else focusPlate();
    return;
  }
  if (r.status !== 'created') return;
  await commit();
  navigator.vibrate?.(15);
  showBanner({ msg: `Salvata ${r.car.plate}`, note: autoLocation() ? 'Rilevamento luogo…' : '', carId: r.car.id });
  focusPlate();
  if (autoLocation()) acquireLocation(r.car.id);
}

async function acquireLocation(carId) {
  const place = await currentPlace();
  if (place.error) {
    if (bannerCarId === carId) {
      $('#banner-note').textContent = place.error === 'denied'
        ? 'Posizione non autorizzata: luogo da inserire a mano' : 'Luogo non disponibile';
    }
    return;
  }
  if (archive.setLocation(carId, place, true)) await commit();
  if (bannerCarId === carId) $('#banner-note').textContent = 'Luogo: ' + place.name;
}

$('#banner-undo').addEventListener('click', async () => {
  const id = bannerCarId;
  if (!id) return;
  archive.remove(id);
  await commit();
  showBanner({ msg: 'Inserimento annullato' });
  focusPlate();
});
$('#banner-open').addEventListener('click', () => { const id = bannerCarId; hideBanner(); if (id) openDetail(id); });

// ───────────────────────── Righe e schede ─────────────────────────

function carRow(car) {
  const meta = [];
  if (car.color) meta.push(colorDot(car.color), h('span', {}, car.color));
  if (car.place) meta.push(h('span', {}, (car.color ? '· ' : '') + '📍 ' + car.place));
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
  const results = sortCars(filterCars(cars, searchState.text, searchState.sel), 'createdDesc');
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
  archiveItems = sortCars(archive.activeCars(), sortSelect.value);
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

function openDetail(id) {
  if (!archive.get(id)) return;
  detailId = id;
  renderDetail();
  openPanel('panel-detail');
  $('#detail-body').scrollTop = 0;
}

function editableField(car, field, label, opts = {}) {
  const multiline = field === 'notes';
  const input = h(multiline ? 'textarea' : 'input', {
    value: car[field], placeholder: opts.placeholder || '', dataset: { field },
    class: field === 'plate' ? 'plate-field' : '', rows: multiline ? 4 : null,
    autocapitalize: field === 'plate' ? 'characters' : 'sentences',
    autocorrect: field === 'plate' ? 'off' : null, spellcheck: field === 'plate' ? 'false' : null,
    list: field === 'color' ? 'color-list' : null, enterkeyhint: multiline ? null : 'done', 'aria-label': label
  });
  if (multiline) input.value = car[field];

  if (field === 'plate') {
    const commitPlate = async () => {
      const c = archive.get(detailId);
      if (!c) return;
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
      const r = archive.update(detailId, field, input.value);
      if (r.status === 'updated') commit();
      if (field === 'color') updateColorDot();
      if (field === 'place' && r.status === 'updated') $('#place-status').textContent = '';
    });
    if (!multiline) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  }
  return h('label', { class: multiline ? 'field notes' : 'field' }, h('span', {}, label), input, opts.after || null);
}

function autoGrow(t) { t.style.height = 'auto'; t.style.height = Math.max(90, t.scrollHeight) + 'px'; }

function updateColorDot() {
  const car = archive.get(detailId);
  const old = $('#detail-color-dot');
  if (car && old) old.replaceWith(Object.assign(colorDot(car.color), { id: 'detail-color-dot' }));
}

function renderDetail() {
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
    COLOR_PRESETS.map(([name, hex]) => h('button', {
      type: 'button', title: name, 'aria-label': name, style: `background:${hex}`,
      onclick: () => {
        const r = archive.update(detailId, 'color', name);
        if (r.status === 'updated') { commit(); $('[data-field="color"]', body).value = name; updateColorDot(); }
      }
    })));
  const historyCount = archive.historyFor(car.id).length;
  const placeStatus = h('p', { class: 'footnote', id: 'place-status' },
    car.lat !== null && !car.placeIsManual ? 'Rilevato tramite GPS. Puoi modificarlo a mano in qualsiasi momento.' : '');

  body.replaceChildren(
    h('div', { class: 'detail-head' }, plateBadge(car.plate, true)),
    h('div', { class: 'group' }, editableField(car, 'plate', 'Targa')),
    h('h2', { class: 'section-label' }, 'Automobile'),
    h('div', { class: 'group' },
      editableField(car, 'customName', 'Nome', { placeholder: 'Nome personalizzato' }),
      editableField(car, 'brand', 'Marca', { placeholder: 'Es. Fiat' }),
      editableField(car, 'modelName', 'Modello', { placeholder: 'Es. Panda' }),
      editableField(car, 'color', 'Colore', { placeholder: 'Es. Rosso', after: dot }),
      swatches),
    h('h2', { class: 'section-label' }, 'Note'),
    h('div', { class: 'group' }, editableField(car, 'notes', 'Note', { placeholder: 'Note' })),
    h('h2', { class: 'section-label' }, 'Luogo di registrazione'),
    h('div', { class: 'group' },
      editableField(car, 'place', 'Luogo', { placeholder: 'Città o comune' }),
      h('button', { class: 'row-btn', type: 'button', id: 'btn-locate', onclick: useCurrentLocation }, '📍 Usa posizione attuale')),
    placeStatus,
    h('h2', { class: 'section-label' }, 'Informazioni'),
    h('div', { class: 'group' },
      h('div', { class: 'row-item' }, h('span', {}, 'Registrata il'), h('span', { id: 'd-created' }, formatDateTime(car.createdAt, true))),
      h('div', { class: 'row-item' }, h('span', {}, 'Ultima modifica'), h('span', { id: 'd-updated' }, formatDateTime(car.updatedAt, true))),
      h('button', { class: 'row-btn', type: 'button', onclick: openHistory }, `Cronologia modifiche (${historyCount}) ›`)),
    h('div', { class: 'group', style: 'margin-top:24px' },
      h('button', { class: 'row-btn danger', type: 'button', onclick: deleteCurrent }, 'Elimina automobile'))
  );
  autoGrow($('textarea', body));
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
}

async function useCurrentLocation() {
  const btn = $('#btn-locate'), status = $('#place-status');
  btn.disabled = true; btn.textContent = 'Rilevamento in corso…';
  const id = detailId;
  const place = await currentPlace();
  btn.disabled = false; btn.textContent = '📍 Usa posizione attuale';
  if (place.error) {
    status.textContent = place.error === 'denied'
      ? 'Accesso alla posizione negato. Su iPhone: Impostazioni › Privacy › Localizzazione › Siti web di Safari. Oppure scrivi il luogo a mano.'
      : 'Posizione non disponibile in questo momento. Puoi scrivere il luogo a mano.';
    return;
  }
  if (archive.setLocation(id, place, false)) {
    await commit();
    $('[data-field="place"]', $('#detail-body')).value = place.name;
    status.textContent = 'Rilevato tramite GPS. Puoi modificarlo a mano in qualsiasi momento.';
  }
}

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
  const icons = { creation: '＋', plate: '🔤', customName: '🏷', brand: '🚗', modelName: '🚙', color: '🎨', notes: '📝', place: '📍', merge: '⇄' };
  const items = archive.historyFor(detailId).map(e => {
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

function refreshViews() {
  if (currentView === 'search') renderSearch();
  if (currentView === 'archive' && !panelStack.length) renderArchive();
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
  $('#autosave-delay').value = String(autoSaveDelay());
  $('#auto-location').checked = autoLocation();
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

$('#autosave-delay').addEventListener('change', (e) => prefs.set('autoSaveDelay', Number(e.target.value)));
$('#auto-location').addEventListener('change', (e) => prefs.set('autoLocation', e.target.checked));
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

const exportCars = () => sortCars(archive.activeCars(), 'createdDesc').reverse();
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
    showBanner({ msg: 'Backup unito', note: `${archive.activeCars().length - before} automobili aggiunte` });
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
    if (plateKey(plateInput.value)) savePlate();        // non perdere una targa digitata
  } else {
    if (lock.enabled && hiddenAt && Date.now() - hiddenAt >= lockInterval() * 1000) lockNow();
    if ($('#lock').hidden) document.body.classList.remove('privacy');
    else unlock(true);
    scheduleSync(500);
  }
});

// ───────────────────────── Avvio ─────────────────────────

function start() {
  $('#color-list').append(...COLOR_PRESETS.map(([n]) => h('option', { value: n })));
  if (isIOS && !isStandalone) $('#install-hint').hidden = false;
  if (lock.enabled) { lockNow(); unlock(true); }
  focusPlate();
  setupEngine();
  ready.then(() => {
    if (dbError) return;
    requestPersistentStorage();
    refreshViews();
    scheduleSync(300);
  });
  window.addEventListener('online', () => scheduleSync(500));
  setInterval(() => { if (document.visibilityState === 'visible') scheduleSync(0); }, 60_000);
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* l'app funziona comunque online */ });
  }
}

start();

// Accesso per i test automatici.
window.__app = { archive, ready, commit, get engine() { return engine; }, setupEngine };
