// Logica pura dell'archivio: nessun accesso a DOM, rete o database.
// Usata dall'app e dai test automatici (Node).

export const FIELDS = ['plate', 'customName', 'brand', 'modelName', 'color', 'notes', 'place', 'address'];
export const FILTERABLE = ['color', 'brand', 'modelName', 'customName', 'place'];
export const LABELS = {
  creation: 'Creazione', plate: 'Targa', customName: 'Nome', brand: 'Marca', modelName: 'Modello',
  color: 'Colore', notes: 'Note', place: 'Comune', address: 'Indirizzo', merge: 'Unione duplicato',
  sighting: 'Avvistamento'
};
/** Modifiche consecutive allo stesso campo entro questo intervallo = una sola voce di cronologia. */
export const HISTORY_COALESCE_MS = 60_000;

// ───────────────────────── Targhe ─────────────────────────

/** Testo da mostrare/salvare: maiuscolo, senza spazi superflui. */
export function displayPlate(raw) {
  return String(raw ?? '').toUpperCase().split(/\s+/).filter(Boolean).join(' ');
}

/** Chiave di confronto: solo A-Z e 0-9. "ab 123 cd", " Ab-123-Cd " → "AB123CD". */
export function plateKey(raw) {
  return String(raw ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Targhe italiane attuali: AA 000 AA. Le lettere I, O, Q, U non vengono usate.
const PLATE_LETTER = '[A-HJ-NPR-TV-Z]';
const ITALIAN_RE = new RegExp(`^${PLATE_LETTER}{2}\\d{3}${PLATE_LETTER}{2}$`);

export function isItalianFormat(key) {
  return ITALIAN_RE.test(key);
}

/**
 * Controllo della targa mentre viene scritta.
 * @returns {{ok:boolean, complete:boolean, msg:string}}
 */
export function checkPlate(raw) {
  const key = plateKey(raw);
  if (!key) return { ok: false, complete: false, msg: '' };
  const shape = ['L', 'L', 'D', 'D', 'D', 'L', 'L'];
  if (key.length > 7) return { ok: false, complete: true, msg: 'Troppi caratteri: il formato è AA 123 AA' };
  for (let i = 0; i < key.length; i++) {
    const ch = key[i];
    if (shape[i] === 'D' && !/\d/.test(ch)) {
      return { ok: false, complete: false, msg: `Il ${i + 1}° carattere deve essere un numero (formato AA 123 AA)` };
    }
    if (shape[i] === 'L') {
      if (!/[A-Z]/.test(ch)) return { ok: false, complete: false, msg: `Il ${i + 1}° carattere deve essere una lettera (formato AA 123 AA)` };
      if ('IOQU'.includes(ch)) return { ok: false, complete: false, msg: `La lettera ${ch} non si usa nelle targhe italiane` };
    }
  }
  if (key.length < 7) {
    const n = 7 - key.length;
    return { ok: false, complete: false, msg: n === 1 ? 'Manca 1 carattere' : `Mancano ${n} caratteri` };
  }
  return { ok: true, complete: true, msg: 'Targa valida' };
}

/** Formato di salvataggio: le targhe italiane senza spazi ("AB123CD"), le altre come scritte. */
export function normalizePlate(raw) {
  const key = plateKey(raw);
  return isItalianFormat(key) ? key : displayPlate(raw);
}

/** Versione per confronti senza maiuscole, accenti e spazi esterni. */
export function fold(s) {
  return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

export function uid() {
  return globalThis.crypto.randomUUID();
}

// ───────────────────────── Stato ─────────────────────────
//
// state = { cars: { [id]: Car }, history: { [id]: Entry } }
// Car   = { id, plate, plateKey, customName, brand, modelName, color, notes, place (comune),
//           address (via e civico), placeIsManual, lat, lon, acc (precisione GPS in metri),
//           createdAt, updatedAt, deleted, deletedAt,
//           ft: { [field]: ms } }   ← istante dell'ultima modifica di ogni campo (per la sync)
// Entry = { id, carId, date, field, old, new, updatedAt }
// Le schede eliminate restano come "lapide" (deleted=true, campi svuotati) così
// l'eliminazione si propaga agli altri dispositivi invece di essere annullata dalla sync.

export function emptyState() {
  return { cars: {}, history: {} };
}

/** Completa le schede salvate con versioni precedenti dell'app (campi aggiunti dopo). */
export function normalizeCar(c) {
  c.ft = c.ft || {};
  for (const f of FIELDS) if (typeof c[f] !== 'string') c[f] = c[f] == null ? '' : String(c[f]);
  if (!('acc' in c)) c.acc = null;
  if (!('lat' in c)) c.lat = null;
  if (!('lon' in c)) c.lon = null;
  return c;
}

function newCar(plate, key, now) {
  const ft = {};
  for (const f of FIELDS) ft[f] = now;
  return {
    id: uid(), plate, plateKey: key, customName: '', brand: '', modelName: '', color: '',
    notes: '', place: '', address: '', placeIsManual: false, lat: null, lon: null, acc: null,
    createdAt: now, updatedAt: now, deleted: false, deletedAt: 0, ft
  };
}

/**
 * Operazioni sull'archivio. Ogni operazione registra gli id modificati in `changes`,
 * che l'app usa per salvare subito su IndexedDB solo ciò che è cambiato.
 */
export class Archive {
  constructor(state = emptyState()) {
    this.state = state;
    this.changes = { cars: new Set(), history: new Set() };
  }

  takeChanges() {
    const c = this.changes;
    this.changes = { cars: new Set(), history: new Set() };
    return c;
  }

  activeCars() {
    return Object.values(this.state.cars).filter(c => !c.deleted);
  }

  get(id) {
    const c = this.state.cars[id];
    return c && !c.deleted ? c : null;
  }

  findByKey(key, excludeId = null) {
    let best = null;
    for (const c of Object.values(this.state.cars)) {
      if (c.deleted || c.plateKey !== key || c.id === excludeId) continue;
      if (!best || c.createdAt < best.createdAt) best = c;
    }
    return best;
  }

  /** @returns {{status:'created'|'duplicate'|'empty', car?:object}} */
  create(raw, now = Date.now()) {
    const key = plateKey(raw);
    if (!key) return { status: 'empty' };
    const existing = this.findByKey(key);
    if (existing) return { status: 'duplicate', car: existing };
    const car = newCar(normalizePlate(raw), key, now);
    this.state.cars[car.id] = car;
    this.changes.cars.add(car.id);
    this.#addHistory(car.id, 'creation', '', car.plate, now);
    return { status: 'created', car };
  }

  /** @returns {{status:'updated'|'unchanged'|'invalid'|'duplicate', car?:object}} */
  update(id, field, raw, now = Date.now()) {
    const car = this.get(id);
    if (!car || !FIELDS.includes(field)) return { status: 'invalid' };
    const old = car[field];
    let value;
    if (field === 'plate') {
      const key = plateKey(raw);
      if (!key) return { status: 'invalid' };
      value = normalizePlate(raw);
      if (value === old) return { status: 'unchanged' };
      if (key !== car.plateKey) {
        const other = this.findByKey(key, car.id);
        if (other) return { status: 'duplicate', car: other };
      }
      car.plateKey = key;
    } else {
      value = String(raw ?? '').trim();
      if (value === old) return { status: 'unchanged' };
    }
    car[field] = value;
    // Correggere a mano via o comune non cancella le coordinate GPS,
    // ma impedisce che il rilevamento automatico sovrascriva la correzione.
    if (field === 'place' || field === 'address') car.placeIsManual = true;
    car.ft[field] = now;
    car.updatedAt = Math.max(car.updatedAt, now);
    this.changes.cars.add(car.id);
    this.#recordHistory(car.id, field, old, value, now);
    return { status: 'updated' };
  }

  /**
   * Luogo da GPS o dalla mappa: { place, address, lat, lon, acc } (le chiavi assenti restano invariate).
   * automatic = rilevamento in background: non tocca mai un luogo corretto a mano
   * né un indirizzo già presente.
   */
  setLocation(id, loc, automatic, now = Date.now()) {
    const car = this.get(id);
    if (!car) return false;
    if (automatic && (car.placeIsManual || car.address)) return false;
    let changed = false;
    for (const f of ['place', 'address']) {
      if (loc[f] === undefined || loc[f] === null) continue;
      const v = String(loc[f]).trim();
      if (automatic && !v) continue;
      if (v !== car[f]) {
        this.#addHistory(car.id, f, car[f], v, now);
        car[f] = v;
        car.ft[f] = now;
        changed = true;
      }
    }
    for (const k of ['lat', 'lon', 'acc']) {
      if (loc[k] !== undefined && loc[k] !== car[k]) { car[k] = loc[k]; changed = true; }
    }
    if (!automatic && !car.placeIsManual) { car.placeIsManual = true; changed = true; }
    if (!changed) return false;
    car.ft.place = Math.max(car.ft.place || 0, now);
    car.updatedAt = Math.max(car.updatedAt, now);
    this.changes.cars.add(car.id);
    return true;
  }

  remove(id, now = Date.now()) {
    const car = this.state.cars[id];
    if (!car || car.deleted) return false;
    tombstone(car, now);
    this.changes.cars.add(id);
    for (const e of Object.values(this.state.history)) {
      if (e.carId === id) { delete this.state.history[e.id]; this.changes.history.add(e.id); }
    }
    return true;
  }

  historyFor(id) {
    return Object.values(this.state.history)
      .filter(e => e.carId === id && !e.deleted)
      .sort((a, b) => b.date - a.date || (a.field === 'creation') - (b.field === 'creation'));
  }

  // ───── Avvistamenti: la stessa auto vista di nuovo (data + luogo) ─────
  // Sono voci della cronologia (field 'sighting'), quindi si sincronizzano con il resto.

  addSighting(carId, now = Date.now()) {
    const car = this.get(carId);
    if (!car) return null;
    const e = this.#addHistory(carId, 'sighting', '', '', now);
    Object.assign(e, { place: '', address: '', lat: null, lon: null, acc: null });
    return e;
  }

  /** Luogo di un avvistamento (stesse chiavi di setLocation). */
  setSightingLocation(entryId, loc, now = Date.now()) {
    const e = this.state.history[entryId];
    if (!e || e.deleted || e.field !== 'sighting') return false;
    for (const k of ['place', 'address', 'lat', 'lon', 'acc']) if (loc[k] !== undefined) e[k] = loc[k];
    e.new = [e.address, e.place].filter(Boolean).join(', ');
    e.updatedAt = Math.max(e.updatedAt, now);
    this.changes.history.add(e.id);
    return true;
  }

  /**
   * Toglie completamente il luogo di un'auto: via, comune, coordinate e precisione.
   * Anche le voci di cronologia con vie e comuni precedenti vengono annullate (lapide),
   * così il luogo sparisce ovunque, anche sugli altri dispositivi dopo la sincronizzazione.
   */
  clearLocation(id, now = Date.now()) {
    const car = this.get(id);
    if (!car) return false;
    let changed = false;
    for (const f of ['place', 'address']) {
      if (car[f]) { car[f] = ''; changed = true; }
      car.ft[f] = Math.max((car.ft[f] || 0) + 1, now);
    }
    for (const k of ['lat', 'lon', 'acc']) if (car[k] !== null) { car[k] = null; changed = true; }
    car.placeIsManual = true;                         // il rilevamento automatico non lo rimette
    for (const e of Object.values(this.state.history)) {
      if (e.carId !== id || e.deleted || (e.field !== 'place' && e.field !== 'address')) continue;
      Object.assign(e, { deleted: true, updatedAt: Math.max(e.updatedAt + 1, now) });
      this.changes.history.add(e.id);
      changed = true;
    }
    car.updatedAt = Math.max(car.updatedAt, now);
    this.changes.cars.add(id);
    return changed;
  }

  /** Toglie il luogo da un avvistamento (resta la data). */
  clearSightingLocation(entryId, now = Date.now()) {
    const e = this.state.history[entryId];
    if (!e || e.deleted || e.field !== 'sighting') return false;
    if (!e.place && !e.address && e.lat == null) return false;
    Object.assign(e, { place: '', address: '', lat: null, lon: null, acc: null, new: '', updatedAt: Math.max(e.updatedAt + 1, now) });
    this.changes.history.add(e.id);
    return true;
  }

  /** Annulla un avvistamento (lapide, così l'annullamento arriva anche agli altri dispositivi). */
  removeSighting(entryId, now = Date.now()) {
    const e = this.state.history[entryId];
    if (!e || e.deleted) return false;
    Object.assign(e, { deleted: true, updatedAt: Math.max(e.updatedAt + 1, now) });
    this.changes.history.add(e.id);
    return true;
  }

  /** Avvistamenti successivi alla registrazione, dal più recente. */
  sightings(carId) {
    return this.historyFor(carId).filter(e => e.field === 'sighting');
  }

  /** Mappa id → istante dell'ultimo avvistamento (o della registrazione). */
  lastSeenMap() {
    const m = new Map();
    for (const c of this.activeCars()) m.set(c.id, c.createdAt);
    for (const e of Object.values(this.state.history)) {
      if (e.field !== 'sighting' || e.deleted || !m.has(e.carId)) continue;
      if (e.date > m.get(e.carId)) m.set(e.carId, e.date);
    }
    return m;
  }

  /** Ultima posizione nota dell'auto: avvistamento più recente con coordinate, altrimenti la registrazione. */
  lastPosition(carId) {
    const car = this.get(carId);
    if (!car) return null;
    const s = this.sightings(carId).find(e => typeof e.lat === 'number');
    if (s) return { lat: s.lat, lon: s.lon, date: s.date, place: [s.address, s.place].filter(Boolean).join(', ') };
    if (typeof car.lat === 'number') return { lat: car.lat, lon: car.lon, date: car.createdAt, place: [car.address, car.place].filter(Boolean).join(', ') };
    return null;
  }

  /**
   * Unisce le schede con la stessa targa (possono nascere offline su due dispositivi).
   * Deterministico: tiene la più vecchia (a parità, id minore). Nessuna informazione persa:
   * campi vuoti completati, valori diversi aggiunti alle note, cronologia spostata.
   */
  mergeDuplicates(now = Date.now()) {
    const groups = new Map();
    for (const c of this.activeCars()) {
      if (!groups.has(c.plateKey)) groups.set(c.plateKey, []);
      groups.get(c.plateKey).push(c);
    }
    let removed = 0;
    for (const cars of groups.values()) {
      if (cars.length < 2) continue;
      cars.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
      const keeper = cars[0];
      for (const other of cars.slice(1)) {
        const conflicts = [];
        for (const f of FIELDS) {
          if (f === 'plate') continue;
          const mine = keeper[f], theirs = other[f];
          if (!theirs) continue;
          if (!mine) {
            keeper[f] = theirs;
            keeper.ft[f] = now;
            if (f === 'place') Object.assign(keeper, { lat: other.lat, lon: other.lon, acc: other.acc ?? null, placeIsManual: other.placeIsManual });
          } else if (fold(mine) !== fold(theirs)) {
            conflicts.push(f === 'notes' ? theirs : `${LABELS[f]}: ${theirs}`);
          }
        }
        if (conflicts.length) {
          const extra = '[Da scheda unita] ' + conflicts.join(' · ');
          keeper.notes = keeper.notes ? keeper.notes + '\n' + extra : extra;
          keeper.ft.notes = now;
        }
        for (const e of Object.values(this.state.history)) {
          if (e.carId === other.id) { e.carId = keeper.id; e.updatedAt = now; this.changes.history.add(e.id); }
        }
        this.#addHistory(keeper.id, 'merge', other.plate,
          'Unita scheda duplicata registrata il ' + formatDateTime(other.createdAt), now);
        keeper.updatedAt = Math.max(keeper.updatedAt, other.updatedAt, now);
        tombstone(other, now);
        this.changes.cars.add(other.id);
        removed++;
      }
      this.changes.cars.add(keeper.id);
    }
    return removed;
  }

  /** Sostituisce lo stato con quello unito dalla sync, segnando come modificato solo ciò che cambia. */
  replaceState(next) {
    for (const kind of ['cars', 'history']) {
      const cur = this.state[kind], nxt = next[kind];
      for (const id of Object.keys(nxt)) {
        if (!cur[id] || JSON.stringify(cur[id]) !== JSON.stringify(nxt[id])) this.changes[kind].add(id);
      }
      for (const id of Object.keys(cur)) if (!nxt[id]) this.changes[kind].add(id);
    }
    this.state = next;
  }

  #recordHistory(carId, field, old, value, now) {
    const last = this.historyFor(carId)[0];
    if (last && last.field === field && now - last.date < HISTORY_COALESCE_MS) {
      if (last.old === value) {
        // Tornati al valore di partenza: la voce viene annullata ovunque (lapide, non cancellazione,
        // altrimenti la sincronizzazione la riporterebbe dagli altri dispositivi).
        Object.assign(last, { deleted: true, updatedAt: Math.max(last.updatedAt + 1, now) });
      } else {
        last.new = value;
        last.date = now;
        last.updatedAt = now;
      }
      this.changes.history.add(last.id);
      return;
    }
    this.#addHistory(carId, field, old, value, now);
  }

  #addHistory(carId, field, old, value, now) {
    const e = { id: uid(), carId, date: now, field, old, new: value, updatedAt: now };
    this.state.history[e.id] = e;
    this.changes.history.add(e.id);
    return e;
  }
}

function tombstone(car, now) {
  for (const f of FIELDS) car[f] = f === 'plate' ? car.plate : '';
  Object.assign(car, { deleted: true, deletedAt: now, lat: null, lon: null, acc: null, updatedAt: Math.max(car.updatedAt, now) });
}

// ───────────────────────── Unione per la sincronizzazione ─────────────────────────
//
// Regole (identiche su ogni dispositivo, quindi tutti convergono allo stesso risultato):
//  - per ogni campo vince la modifica più recente (timestamp per campo, non per scheda):
//    due persone che modificano campi diversi della stessa scheda non si sovrascrivono;
//  - un'eliminazione vince sempre;
//  - la cronologia è l'unione delle voci di entrambi.

export function mergeStates(a, b) {
  const out = emptyState();
  const ids = new Set([...Object.keys(a.cars), ...Object.keys(b.cars)]);
  for (const id of ids) {
    const x = a.cars[id], y = b.cars[id];
    out.cars[id] = clone(!x ? y : !y ? x : mergeCar(x, y));
  }
  const hids = new Set([...Object.keys(a.history), ...Object.keys(b.history)]);
  for (const id of hids) {
    const x = a.history[id], y = b.history[id];
    let e = !x ? y : !y ? x : (y.updatedAt > x.updatedAt ? y : x);
    const car = out.cars[e.carId];
    if (!car || car.deleted) continue;
    out.history[id] = clone(e);
  }
  return out;
}

function mergeCar(x, y) {
  if (x.deleted || y.deleted) {
    const d = x.deleted && (!y.deleted || x.deletedAt <= y.deletedAt) ? x : y;
    return { ...d, createdAt: Math.min(x.createdAt, y.createdAt) };
  }
  const r = { ...x, ft: { ...x.ft } };
  for (const f of FIELDS) {
    const tx = x.ft?.[f] ?? 0, ty = y.ft?.[f] ?? 0;
    const takeY = ty > tx || (ty === tx && String(y[f]) > String(x[f]));
    if (takeY) {
      r[f] = y[f];
      r.ft[f] = ty;
      if (f === 'plate') r.plateKey = y.plateKey;
      if (f === 'place') Object.assign(r, { lat: y.lat, lon: y.lon, acc: y.acc ?? null, placeIsManual: y.placeIsManual });
    }
  }
  r.createdAt = Math.min(x.createdAt, y.createdAt);
  r.updatedAt = Math.max(x.updatedAt, y.updatedAt);
  return r;
}

const clone = (o) => (o === undefined ? o : JSON.parse(JSON.stringify(o)));

/** Serializzazione stabile (stesso contenuto ⇒ stessa stringa), usata per file remoto e confronti. */
export function serialize(state) {
  const sortObj = (o) => Object.keys(o).sort().reduce((acc, k) => {
    const v = o[k];
    acc[k] = v && typeof v === 'object' && !Array.isArray(v) ? sortObj(v) : v;
    return acc;
  }, {});
  const cars = Object.keys(state.cars).sort().map(id => sortObj(state.cars[id]));
  const history = Object.keys(state.history).sort().map(id => sortObj(state.history[id]));
  return JSON.stringify({ format: 'archivio-targhe', version: 1, cars, history });
}

export function deserialize(text) {
  const data = JSON.parse(text);
  if (data?.format !== 'archivio-targhe' || !Array.isArray(data.cars) || !Array.isArray(data.history)) {
    throw new Error('Il file non è un archivio targhe valido.');
  }
  const state = emptyState();
  for (const c of data.cars) {
    if (!c?.id || typeof c.plateKey !== 'string') continue;
    state.cars[c.id] = normalizeCar(c);
  }
  for (const e of data.history) if (e?.id && e.carId) state.history[e.id] = e;
  return state;
}

// ───────────────────────── Ricerca, filtri, ordinamento ─────────────────────────

export function matches(car, text, selections = {}, extra = '') {
  for (const [field, value] of Object.entries(selections)) {
    if (value && fold(car[field]) !== fold(value)) return false;
  }
  const q = fold(text);
  if (!q) return true;
  // Targa scritta con o senza spazi ("AB 123 CD").
  const qk = plateKey(text);
  if (qk && car.plateKey.includes(qk)) return true;
  // Ogni parola cercata deve comparire da qualche parte, in qualsiasi ordine:
  // "Rossi Mario" trova "Mario Rossi", "panda rossa" trova Fiat Panda di colore Rossa.
  const hay = FIELDS.map(f => fold(car[f])).join(' \n ') + ' \n ' + fold(extra);
  return q.split(/\s+/).every(word => {
    if (hay.includes(word)) return true;
    const wk = plateKey(word);
    return wk.length > 0 && car.plateKey.includes(wk);
  });
}

// ───────────────────────── Suggerimenti (completamento) ─────────────────────────

/**
 * Sceglie i suggerimenti per ciò che si sta scrivendo.
 * items = [{ value, label?, hint?, weight? }]. Trova per inizio del testo o di una parola
 * ("rom" → "Alfa Romeo"), senza badare a maiuscole e accenti.
 * Ordine: inizio esatto, poi inizio di parola; a parità, i più usati; poi alfabetico.
 */
export function suggest(query, items, limit = 12) {
  const q = fold(query);
  const qWords = q.split(/\s+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const [idx, it] of items.entries()) {
    const key = fold(it.label || it.value);
    if (!key || seen.has(key)) continue;
    const val = fold(it.value);
    let rank, pos = 0;
    if (!q) rank = 2;
    else if (key === q || val === q) rank = -1;
    else if (key.startsWith(q) || val.startsWith(q)) rank = 0;
    else {
      const words = key.split(/[\s\-\/.()]+/).filter(Boolean);
      if (!qWords.every(qw => words.some(w => w.startsWith(qw)))) continue;
      rank = 1;
      pos = words.findIndex(w => w.startsWith(qWords[0]));
    }
    seen.add(key);
    out.push({ ...it, rank, pos, len: key.length, idx });
  }
  // Senza testo si mantiene l'ordine dell'elenco (i modelli più diffusi per primi).
  out.sort(!q
    ? (a, b) => (b.weight || 0) - (a.weight || 0) || a.idx - b.idx
    : (a, b) => a.rank - b.rank || (b.weight || 0) - (a.weight || 0) || a.pos - b.pos || a.len - b.len ||
      compareText(a.label || a.value, b.label || b.value));
  return out.slice(0, limit);
}

/** Quante volte ogni valore di un campo compare nell'archivio: Map(fold → {value, count}). */
export function valueCounts(cars, field, filter = null) {
  const m = new Map();
  for (const c of cars) {
    if (filter && !filter(c)) continue;
    const v = String(c[field] ?? '').trim();
    if (!v) continue;
    const k = fold(v);
    const e = m.get(k);
    if (e) e.count++; else m.set(k, { value: v, count: 1 });
  }
  return m;
}

export function filterCars(cars, text, selections, extraText = null) {
  const active = text.trim() || Object.values(selections || {}).some(Boolean);
  return active ? cars.filter(c => matches(c, text, selections, extraText?.(c) || '')) : cars;
}

export function distinctValues(cars, field) {
  const seen = new Map();
  for (const c of cars) {
    const v = String(c[field] ?? '').trim();
    if (v && !seen.has(fold(v))) seen.set(fold(v), v);
  }
  return [...seen.values()].sort(compareText);
}

const collator = new Intl.Collator('it', { numeric: true, sensitivity: 'base' });
export const compareText = (a, b) => collator.compare(a, b);

export const SORTS = {
  createdDesc: 'Data di inserimento',
  updatedDesc: 'Ultima modifica',
  plate: 'Targa (A-Z)',
  name: 'Nome (A-Z)',
  brand: 'Marca',
  model: 'Modello',
  color: 'Colore',
  seenDesc: 'Ultimo avvistamento'
};

export function sortCars(cars, sort, lastSeen = null) {
  const byText = (key) => [...cars].sort((a, b) => {
    const ka = key(a).trim(), kb = key(b).trim();
    if (!ka !== !kb) return ka ? -1 : 1;          // vuoti in fondo
    return compareText(ka, kb) || compareText(a.plateKey, b.plateKey);
  });
  switch (sort) {
    case 'updatedDesc': return [...cars].sort((a, b) => b.updatedAt - a.updatedAt);
    case 'seenDesc': {
      const t = (c) => lastSeen?.get(c.id) ?? c.createdAt;
      return [...cars].sort((a, b) => t(b) - t(a));
    }
    case 'plate': return byText(c => c.plateKey);
    case 'name': return byText(c => c.customName);
    case 'brand': return byText(c => `${c.brand} ${c.modelName}`);
    case 'model': return byText(c => c.modelName);
    case 'color': return byText(c => c.color);
    default: return [...cars].sort((a, b) => b.createdAt - a.createdAt);
  }
}

// ───────────────────────── Colori ─────────────────────────

export const COLOR_PRESETS = [
  ['Bianco', '#ffffff'], ['Bianco perla', '#f4f1e8'], ['Panna', '#f3e9cf'], ['Avorio', '#efe6cc'], ['Crema', '#f1e3b8'],
  ['Beige', '#ddcca6'], ['Sabbia', '#cdb78a'], ['Champagne', '#d8c49a'],
  ['Argento', '#c7c7cc'], ['Grigio chiaro', '#b4b4b9'], ['Grigio', '#8e8e93'], ['Grigio scuro', '#5a5a5f'],
  ['Grigio antracite', '#3b3e42'], ['Canna di fucile', '#4a4d52'], ['Titanio', '#8a8a85'], ['Nero', '#111111'],
  ['Rosso', '#e5322d'], ['Rosso scuro', '#a51d1d'], ['Bordeaux', '#7f0d26'], ['Amaranto', '#8b1a3a'], ['Granata', '#7a1f1f'],
  ['Corallo', '#ff7f61'], ['Arancione', '#f28c28'], ['Rame', '#b5653a'], ['Bronzo', '#8c6a3f'], ['Oro', '#d4af37'],
  ['Giallo', '#f5c518'], ['Giallo chiaro', '#f8e27a'], ['Senape', '#c9a227'],
  ['Verde', '#2e9e4f'], ['Verde chiaro', '#8fd18a'], ['Verde lime', '#a6d608'], ['Verde scuro', '#1f5e36'],
  ['Verde bottiglia', '#0f3d2a'], ['Verde militare', '#4b5320'], ['Verde oliva', '#6b7a2e'], ['Verde acqua', '#5fc9b5'],
  ['Turchese', '#2bb5b8'], ['Azzurro', '#6fb6ff'], ['Celeste', '#a7d3f2'], ['Blu', '#1f4fd8'], ['Blu elettrico', '#2a5cff'],
  ['Blu scuro', '#1b2f6b'], ['Blu notte', '#141c3a'], ['Blu petrolio', '#1f4f5f'],
  ['Viola', '#7d3cc8'], ['Lilla', '#b79be0'], ['Melanzana', '#4b2442'], ['Rosa', '#f08bb4'], ['Fucsia', '#e0218a'],
  ['Marrone', '#7b4b2a'], ['Marrone scuro', '#4a2c1a'], ['Cioccolato', '#5a3825'], ['Tortora', '#a39382'], ['Kaki', '#a89f6b'],
  ['Bicolore', 'linear-gradient(90deg,#fff 50%,#111 50%)'], ['Multicolore', 'conic-gradient(#e5322d,#f5c518,#2e9e4f,#1f4fd8,#7d3cc8,#e5322d)']
];
/** Finiture proposte dopo aver scelto un colore. */
export const COLOR_FINISHES = ['metallizzato', 'opaco', 'perlato', 'pastello'];
const COLOR_ALIASES = {
  white: 'bianco', black: 'nero', grey: 'grigio', gray: 'grigio', silver: 'argento', red: 'rosso',
  blue: 'blu', green: 'verde', yellow: 'giallo', orange: 'arancione', brown: 'marrone', purple: 'viola',
  pink: 'rosa', gold: 'oro', bianca: 'bianco', nera: 'nero', grigia: 'grigio', rossa: 'rosso',
  gialla: 'giallo', verdi: 'verde', antracite: 'grigio antracite', crema: 'crema', perla: 'bianco perla',
  ivory: 'avorio', cream: 'panna', beige: 'beige', marrone: 'marrone', mattone: 'rame', ocra: 'senape',
  vinaccia: 'bordeaux', porpora: 'bordeaux', cobalto: 'blu', navy: 'blu notte', petrolio: 'blu petrolio',
  acquamarina: 'verde acqua', menta: 'verde chiaro', smeraldo: 'verde', grafite: 'grigio scuro', piombo: 'grigio scuro',
  cenere: 'grigio chiaro', ghiaccio: 'bianco perla', latte: 'bianco', glicine: 'lilla', magenta: 'fucsia'
};

/** "Rosso Alfa", "grigio antracite metallizzato", "white" → colore CSS, oppure null. */
export function colorHex(name) {
  const n = fold(name);
  if (!n) return null;
  // Il nome più lungo che corrisponde all'inizio ("Grigio antracite" prima di "Grigio").
  let best = null;
  for (const [p, hex] of COLOR_PRESETS) {
    const fp = fold(p);
    if ((n === fp || n.startsWith(fp + ' ')) && (!best || fp.length > best[0].length)) best = [fp, hex];
  }
  if (best) return best[1];
  for (const word of n.split(/[^a-z]+/)) {
    const w = COLOR_ALIASES[word] || word;
    const p = COLOR_PRESETS.find(([x]) => fold(x) === w);
    if (p) return p[1];
  }
  return null;
}

// ───────────────────────── Date ─────────────────────────

export function formatDateTime(ms, withSeconds = false) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('it-IT', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {})
  });
}
