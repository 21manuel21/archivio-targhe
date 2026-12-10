// Blocco con Face ID / Touch ID / Windows Hello tramite WebAuthn (passkey locale).
// Su iPhone usa Face ID, con il codice dell'iPhone come alternativa gestita da iOS.
// È uno schermo di protezione dell'app: i dati sono comunque cifrati da iOS
// quando l'iPhone è bloccato.

const KEY = 'lock.credentialId';

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

export const lock = {
  get enabled() { return !!localStorage.getItem(KEY); },

  async available() {
    try {
      return !!(window.PublicKeyCredential &&
        await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
    } catch { return false; }
  },

  /** Crea la chiave locale (chiede Face ID). Da chiamare dentro un tocco dell'utente. */
  async enable() {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: random(32),
        rp: { name: 'Archivio Targhe', id: location.hostname },
        user: { id: random(16), name: 'archivio-targhe', displayName: 'Archivio Targhe' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
        timeout: 60_000,
        attestation: 'none'
      }
    });
    localStorage.setItem(KEY, b64url(cred.rawId));
  },

  /** true se l'utente si è autenticato. */
  async verify() {
    const id = localStorage.getItem(KEY);
    if (!id) return true;
    try {
      await navigator.credentials.get({
        publicKey: {
          challenge: random(32),
          rpId: location.hostname,
          allowCredentials: [{ type: 'public-key', id: fromB64url(id) }],
          userVerification: 'required',
          timeout: 60_000
        }
      });
      return true;
    } catch {
      return false;
    }
  },

  async disable() {
    if (!(await this.verify())) return false;
    localStorage.removeItem(KEY);
    return true;
  }
};
