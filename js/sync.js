// Sincronizzazione tra dispositivi tramite un file JSON in un repository GitHub PRIVATO
// dell'utente. Ogni salvataggio è un commit: GitHub conserva anche tutte le versioni
// precedenti (backup con cronologia). Nessun altro server coinvolto.

import { deserialize, serialize, mergeStates, emptyState } from './core.js';

const API = 'https://api.github.com';
export const DATA_PATH = 'archivio-targhe.json';

export class SyncError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

function b64encodeUtf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export class GitHubRemote {
  /** @param {{owner:string, repo:string, token:string, branch?:string}} cfg */
  constructor(cfg, fetchImpl = (...a) => fetch(...a)) {
    this.cfg = { branch: 'main', ...cfg };
    this.fetch = fetchImpl;
  }

  #headers(accept = 'application/vnd.github+json') {
    return {
      Accept: accept,
      Authorization: `Bearer ${this.cfg.token}`,
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  #url(path = DATA_PATH) {
    const { owner, repo } = this.cfg;
    return `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path}`;
  }

  async #call(url, init) {
    let res;
    try {
      res = await this.fetch(url, { cache: 'no-store', ...init });
    } catch {
      throw new SyncError('Rete non disponibile: la sincronizzazione riprenderà da sola.', 'offline');
    }
    return res;
  }

  static async errorFor(res) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    switch (res.status) {
      case 401: return new SyncError('Token GitHub non valido o scaduto: creane uno nuovo e inseriscilo nelle impostazioni.', 'auth');
      case 403:
        if (/rate limit/i.test(detail)) return new SyncError('Troppe richieste a GitHub: nuovo tentativo tra poco.', 'retry');
        return new SyncError('Il token non ha il permesso di scrivere nel repository (serve "Contents: Read and write").', 'auth');
      case 404: return new SyncError('Repository non trovato: controlla nome utente, nome del repository e permessi del token.', 'config');
      default:
        if (res.status >= 500) return new SyncError('GitHub non risponde al momento: nuovo tentativo automatico.', 'retry');
        return new SyncError(`Errore GitHub ${res.status}${detail ? ': ' + detail : ''}`, 'other');
    }
  }

  /** Verifica che repository e token funzionino. */
  async check() {
    const { owner, repo } = this.cfg;
    const res = await this.#call(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { headers: this.#headers() });
    if (!res.ok) throw await GitHubRemote.errorFor(res);
    const info = await res.json();
    if (info.permissions && !info.permissions.push) {
      throw new SyncError('Il token può leggere ma non scrivere nel repository.', 'auth');
    }
    if (!info.private) {
      throw new SyncError('Il repository dei dati è PUBBLICO: rendilo privato prima di usarlo (i tuoi dati sarebbero visibili a tutti).', 'config');
    }
    if (info.default_branch) this.cfg.branch = info.default_branch;
    return info;
  }

  /** @returns {{state: object, sha: string|null}} */
  async load() {
    const url = `${this.#url()}?ref=${encodeURIComponent(this.cfg.branch)}`;
    const res = await this.#call(url, { headers: this.#headers() });
    if (res.status === 404) {
      // 404 = file non ancora creato oppure repository inesistente: lo distingue il primo salvataggio.
      return { state: emptyState(), sha: null };
    }
    if (!res.ok) throw await GitHubRemote.errorFor(res);
    const meta = await res.json();
    let text;
    if (meta.content && meta.encoding === 'base64') {
      text = b64decodeUtf8(meta.content);
    } else {
      // File > 1 MB: l'API restituisce il contenuto solo in formato "raw".
      const raw = await this.#call(url, { headers: this.#headers('application/vnd.github.raw+json') });
      if (!raw.ok) throw await GitHubRemote.errorFor(raw);
      text = await raw.text();
    }
    return { state: deserialize(text), sha: meta.sha };
  }

  /** Scrive il file. Restituisce il nuovo sha; lancia 'conflict' se nel frattempo è cambiato. */
  async save(state, sha, message) {
    const body = { message, content: b64encodeUtf8(serialize(state)), branch: this.cfg.branch };
    if (sha) body.sha = sha;
    const res = await this.#call(this.#url(), {
      method: 'PUT',
      headers: { ...this.#headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (res.status === 409 || (res.status === 422 && sha)) {
      throw new SyncError('Il file remoto è cambiato nel frattempo.', 'conflict');
    }
    if (!res.ok) throw await GitHubRemote.errorFor(res);
    return (await res.json()).content?.sha ?? null;
  }
}

/**
 * Coordina la sincronizzazione: scarica, unisce (per campo, vince la modifica più recente),
 * salva in locale e carica su GitHub. In caso di modifica concorrente riprova.
 *
 * hooks:
 *  getState()            → stato locale corrente
 *  applyMerged(merged)   → sostituisce lo stato locale (sincrono) e lo salva su disco
 *  localVersion()        → contatore incrementato a ogni modifica locale
 *  onStatus(status)      → aggiornamento interfaccia
 */
export class SyncEngine {
  constructor(remote, hooks, persistStatus = () => {}) {
    this.remote = remote;
    this.hooks = hooks;
    this.persistStatus = persistStatus;
    this.running = null;
    this.again = false;
    this.status = { state: 'idle', lastSuccess: 0, lastError: '', lastErrorAt: 0, syncedVersion: -1 };
  }

  get hasPendingChanges() {
    return this.hooks.localVersion() !== this.status.syncedVersion;
  }

  #set(patch) {
    Object.assign(this.status, patch);
    this.hooks.onStatus?.({ ...this.status, pending: this.hasPendingChanges });
    this.persistStatus(this.status);
  }

  /** Avvia una sincronizzazione (se ne è già in corso una, ne accoda un'altra). */
  sync(deviceName = 'dispositivo') {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.#run(deviceName).finally(() => {
      this.running = null;
      if (this.again) { this.again = false; this.sync(deviceName); }
    });
    return this.running;
  }

  async #run(deviceName) {
    this.#set({ state: 'syncing' });
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const { state: remoteState, sha } = await this.remote.load();
        // Unione e applicazione locale nello stesso istante (nessuna attesa in mezzo):
        // le modifiche fatte durante il download non vengono perse.
        const version = this.hooks.localVersion();
        const merged = mergeStates(this.hooks.getState(), remoteState);
        this.hooks.applyMerged(merged);
        const finalState = this.hooks.getState();
        if (serialize(finalState) === serialize(remoteState)) {
          this.#set({ state: 'idle', lastSuccess: Date.now(), lastError: '', syncedVersion: version });
          return true;
        }
        try {
          const when = new Date().toLocaleString('it-IT');
          await this.remote.save(finalState, sha, `Archivio aggiornato da ${deviceName} (${when})`);
          this.#set({ state: 'idle', lastSuccess: Date.now(), lastError: '', syncedVersion: version });
          return true;
        } catch (e) {
          if (e.kind === 'conflict' && attempt < 4) continue;
          throw e;
        }
      }
    } catch (e) {
      const offline = e.kind === 'offline';
      this.#set({
        state: offline ? 'offline' : 'error',
        lastError: e.message || String(e),
        lastErrorAt: Date.now()
      });
      return false;
    }
    return false;
  }
}
