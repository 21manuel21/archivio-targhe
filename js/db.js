// Database locale nel browser (IndexedDB). Ogni modifica viene scritta subito,
// solo per i record cambiati, con transazioni "strict" (scrittura su disco confermata).

const DB_NAME = 'archivio-targhe';
const DB_VERSION = 1;

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export class LocalDB {
  static async open() {
    const open = indexedDB.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      // Migrazioni future: aggiungere qui nuovi store/indici in base a event.oldVersion,
      // senza mai cancellare quelli esistenti.
      if (!db.objectStoreNames.contains('cars')) db.createObjectStore('cars', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    const db = await req(open);
    db.onversionchange = () => db.close();
    return new LocalDB(db);
  }

  constructor(db) { this.db = db; }

  async loadState() {
    const tx = this.db.transaction(['cars', 'history'], 'readonly');
    const [cars, history] = await Promise.all([
      req(tx.objectStore('cars').getAll()),
      req(tx.objectStore('history').getAll())
    ]);
    const state = { cars: {}, history: {} };
    for (const c of cars) state.cars[c.id] = c;
    for (const e of history) state.history[e.id] = e;
    return state;
  }

  /** Scrive su disco i record indicati in `changes` (presenti → put, assenti → delete). */
  persist(state, changes) {
    if (!changes.cars.size && !changes.history.size) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = this.db.transaction(['cars', 'history'], 'readwrite', { durability: 'strict' });
      } catch {
        tx = this.db.transaction(['cars', 'history'], 'readwrite');
      }
      for (const kind of ['cars', 'history']) {
        const store = tx.objectStore(kind);
        for (const id of changes[kind]) {
          const rec = state[kind][id];
          if (rec) store.put(rec); else store.delete(id);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Scrittura annullata'));
    });
  }

  async getMeta(key) {
    return req(this.db.transaction('meta').objectStore('meta').get(key));
  }

  async setMeta(key, value) {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(value, key);
    return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }
}

/** Chiede al browser di non cancellare mai i dati per mancanza di spazio. */
export async function requestPersistentStorage() {
  try {
    if (!navigator.storage?.persist) return null;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch { return null; }
}
