// Logica pura dell'archivio: nessun accesso a DOM, rete o database.
// Usata dall'app e dai test automatici (Node).

export const FIELDS = ['plate', 'customName', 'brand', 'modelName', 'color', 'notes', 'place'];
export const FILTERABLE = ['color', 'brand', 'modelName', 'customName', 'place'];
export const LABELS = {
  creation: 'Creazione', plate: 'Targa', customName: 'Nome', brand: 'Marca', modelName: 'Modello',
  color: 'Colore', notes: 'Note', place: 'Luogo', merge: 'Unione duplicato'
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

/** Targa italiana attuale (AA000AA): usata solo per anticipare il salvataggio. */
export function isItalianFormat(key) {
  return /^[A-Z]{2}\d{3}[A-Z]{2}$/.test(key);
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
// Car   = { id, plate, plateKey, customName, brand, modelName, color, notes, place,
//           placeIsManual, lat, lon, createdAt, updatedAt, deleted, deletedAt,
//           ft: { [field]: ms } }   ← istante dell'ultima modifica di ogni campo (per la sync)
// Entry = { id, carId, date, field, old, new, updatedAt }
// Le schede eliminate restano come "lapide" (deleted=true, campi svuotati) così
// l'eliminazione si propaga agli altri dispositivi invece di essere annullata dalla sync.

export function emptyState() {
  return { cars: {}, history: {} };
}

function newCar(plate, key, now) {
  const ft = {};
  for (const f of FIELDS) ft[f] = now;
  return {
    id: uid(), plate, plateKey: key, customName: '', brand: '', modelName: '', color: '',
    notes: '', place: '', placeIsManual: false, lat: null, lon: null,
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
    const car = newCar(displayPlate(raw), key, now);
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
      value = displayPlate(raw);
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
    if (field === 'place') {
      car.placeIsManual = true;
      car.lat = null;
      car.lon = null;
    }
    car.ft[field] = now;
    car.updatedAt = Math.max(car.updatedAt, now);
    this.changes.cars.add(car.id);
    this.#recordHistory(car.id, field, old, value, now);
    return { status: 'updated' };
  }

  /** Luogo da GPS. Se automatic, non sovrascrive mai un luogo già presente. */
  setLocation(id, { name, lat, lon }, automatic, now = Date.now()) {
    const car = this.get(id);
    if (!car) return false;
    if (automatic && (car.placeIsManual || car.place)) return false;
    const old = car.place;
    Object.assign(car, { place: name, lat, lon, placeIsManual: !automatic });
    car.ft.place = now;
    car.updatedAt = Math.max(car.updatedAt, now);
    this.changes.cars.add(car.id);
    if (old !== name) this.#addHistory(car.id, 'place', old, name, now);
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
      .filter(e => e.carId === id)
      .sort((a, b) => b.date - a.date || (a.field === 'creation') - (b.field === 'creation'));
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
            if (f === 'place') Object.assign(keeper, { lat: other.lat, lon: other.lon, placeIsManual: other.placeIsManual });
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
        delete this.state.history[last.id];        // tornati al valore di partenza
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
  Object.assign(car, { deleted: true, deletedAt: now, lat: null, lon: null, updatedAt: Math.max(car.updatedAt, now) });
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
      if (f === 'place') Object.assign(r, { lat: y.lat, lon: y.lon, placeIsManual: y.placeIsManual });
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
    c.ft = c.ft || {};
    state.cars[c.id] = c;
  }
  for (const e of data.history) if (e?.id && e.carId) state.history[e.id] = e;
  return state;
}

// ───────────────────────── Ricerca, filtri, ordinamento ─────────────────────────

export function matches(car, text, selections = {}) {
  for (const [field, value] of Object.entries(selections)) {
    if (value && fold(car[field]) !== fold(value)) return false;
  }
  const q = fold(text);
  if (!q) return true;
  const qk = plateKey(text);
  if (qk && car.plateKey.includes(qk)) return true;
  return FIELDS.some(f => fold(car[f]).includes(q));
}

export function filterCars(cars, text, selections) {
  const active = text.trim() || Object.values(selections || {}).some(Boolean);
  return active ? cars.filter(c => matches(c, text, selections)) : cars;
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
  color: 'Colore'
};

export function sortCars(cars, sort) {
  const byText = (key) => [...cars].sort((a, b) => {
    const ka = key(a).trim(), kb = key(b).trim();
    if (!ka !== !kb) return ka ? -1 : 1;          // vuoti in fondo
    return compareText(ka, kb) || compareText(a.plateKey, b.plateKey);
  });
  switch (sort) {
    case 'updatedDesc': return [...cars].sort((a, b) => b.updatedAt - a.updatedAt);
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
  ['Bianco', '#ffffff'], ['Nero', '#111111'], ['Grigio', '#8e8e93'], ['Argento', '#c7c7cc'],
  ['Rosso', '#e5322d'], ['Bordeaux', '#7f0d26'], ['Blu', '#1f4fd8'], ['Azzurro', '#6fb6ff'],
  ['Verde', '#2e9e4f'], ['Giallo', '#f5c518'], ['Arancione', '#f28c28'], ['Marrone', '#7b4b2a'],
  ['Beige', '#ddcca6'], ['Oro', '#d4af37'], ['Viola', '#7d3cc8'], ['Rosa', '#f08bb4']
];
const COLOR_ALIASES = {
  white: 'bianco', black: 'nero', grey: 'grigio', gray: 'grigio', silver: 'argento', red: 'rosso',
  blue: 'blu', green: 'verde', yellow: 'giallo', orange: 'arancione', brown: 'marrone', purple: 'viola',
  pink: 'rosa', gold: 'oro', bianca: 'bianco', nera: 'nero', grigia: 'grigio', rossa: 'rosso',
  gialla: 'giallo', celeste: 'azzurro', amaranto: 'bordeaux', antracite: 'grigio', crema: 'beige'
};

/** "Rosso Alfa", "grigio metallizzato", "white" → codice colore, oppure null. */
export function colorHex(name) {
  for (const word of fold(name).split(/[^a-z]+/)) {
    const w = COLOR_ALIASES[word] || word;
    const p = COLOR_PRESETS.find(([n]) => fold(n) === w);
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
