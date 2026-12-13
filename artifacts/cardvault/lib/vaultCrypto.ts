import { Platform } from 'react-native';

// Encrypted-at-rest local vault (native only).
//
// Scheme (mirrors lib/backup.ts v2, encrypt-then-MAC):
//   - A random 32-byte vault key is generated once with expo-crypto's CSPRNG
//     and stored in expo-secure-store (iOS Keychain / Android Keystore-backed
//     storage). The key never goes into AsyncStorage.
//   - Card JSON is encrypted with AES-256-CBC (random 16-byte IV per write)
//     and authenticated with HMAC-SHA256 over `iv.ciphertext`, using a MAC
//     key derived from the vault key so encryption and authentication never
//     share a key directly.
//   - The envelope stored in AsyncStorage is:
//       nascard-vault-v3:{"v":3,"iv":"<hex>","ct":"<hex>","mac":"<hex>"}
//
// WEB FALLBACK (honest, deliberate): expo-secure-store has no web
// implementation, so there is nowhere safe to keep a vault key in a browser
// (any key stored next to the ciphertext would be theatre). On web this
// module reports encryption as unavailable and CardContext keeps the previous
// plaintext AsyncStorage (localStorage) behaviour. Do NOT claim the vault is
// encrypted on web in UI copy, store listings, or diligence material.

export const VAULT_CARDS_KEY = '@nascard:cards_enc_v3';
// SecureStore keys may only contain alphanumerics, '.', '-' and '_'.
const VAULT_KEY_NAME = 'nascard_vault_key_v3';
const ENVELOPE_PREFIX = 'nascard-vault-v3:';

export class VaultCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultCorruptionError';
  }
}

export function isVaultEncryptionAvailable(): boolean {
  return Platform.OS !== 'web';
}

async function getCryptoJS() {
  const CJS = await import('crypto-js');
  return CJS.default ?? CJS;
}

async function randomBytes(byteCount: number): Promise<Uint8Array> {
  // Prefer the platform CSPRNG; CryptoJS WordArray.random is Math.random.
  try {
    const Crypto = await import('expo-crypto');
    return await Crypto.getRandomBytesAsync(byteCount);
  } catch {}
  const g: any = globalThis as any;
  if (g.crypto?.getRandomValues) {
    const bytes = new Uint8Array(byteCount);
    g.crypto.getRandomValues(bytes);
    return bytes;
  }
  throw new Error(
    'Secure random generation is not available on this device, so the vault was not written.',
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Cache the key in memory for the session so every debounced persist does
// not hit SecureStore. The cached promise is dropped on failure so a later
// attempt can retry.
let vaultKeyPromise: Promise<string> | null = null;

async function getOrCreateVaultKeyHex(): Promise<string> {
  if (!isVaultEncryptionAvailable()) {
    throw new Error('Vault encryption is not available on web.');
  }
  if (!vaultKeyPromise) {
    vaultKeyPromise = (async () => {
      const SecureStore = await import('expo-secure-store');
      const available = await SecureStore.isAvailableAsync().catch(() => false);
      if (!available) {
        throw new Error(
          'Secure storage is not available on this device, so the encrypted vault cannot be opened or written.',
        );
      }
      const existing = await SecureStore.getItemAsync(VAULT_KEY_NAME);
      if (existing && /^[0-9a-fA-F]{64}$/.test(existing)) {
        return existing.toLowerCase();
      }
      if (existing) {
        // A malformed stored key means we cannot decrypt anything written
        // with a previous key. Never silently replace it: that would orphan
        // the existing ciphertext. Surface it as corruption instead.
        throw new VaultCorruptionError(
          'The vault key in secure storage is damaged, so your saved cards could not be opened. Nothing was deleted.',
        );
      }
      const keyHex = bytesToHex(await randomBytes(32));
      await SecureStore.setItemAsync(VAULT_KEY_NAME, keyHex);
      return keyHex;
    })().catch((err) => {
      vaultKeyPromise = null;
      throw err;
    });
  }
  return vaultKeyPromise;
}

function deriveKeys(CJS: any, keyHex: string) {
  const encKey = CJS.enc.Hex.parse(keyHex);
  const macKey = CJS.HmacSHA256('nascard-vault-v3-mac', encKey);
  return { encKey, macKey };
}

/** Encrypt a JSON string into a v3 envelope string. Native only. */
export async function encryptVaultJson(plaintext: string): Promise<string> {
  const CJS = await getCryptoJS();
  const keyHex = await getOrCreateVaultKeyHex();
  const { encKey, macKey } = deriveKeys(CJS, keyHex);
  const ivHex = bytesToHex(await randomBytes(16));
  const encrypted = CJS.AES.encrypt(plaintext, encKey, {
    iv: CJS.enc.Hex.parse(ivHex),
    mode: CJS.mode.CBC,
    padding: CJS.pad.Pkcs7,
  });
  const ciphertextHex = encrypted.ciphertext.toString(CJS.enc.Hex);
  const mac = CJS.HmacSHA256(`${ivHex}.${ciphertextHex}`, macKey).toString(CJS.enc.Hex);
  return ENVELOPE_PREFIX + JSON.stringify({ v: 3, iv: ivHex, ct: ciphertextHex, mac });
}

/**
 * Decrypt a v3 envelope back to its JSON string. Throws
 * VaultCorruptionError on any format/MAC/decrypt failure so callers can
 * preserve the raw stored value instead of silently wiping the vault.
 */
export async function decryptVaultJson(envelope: string): Promise<string> {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) {
    throw new VaultCorruptionError(
      'Your saved cards are in an unrecognised format and could not be opened. Nothing was deleted.',
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(envelope.slice(ENVELOPE_PREFIX.length));
  } catch {
    throw new VaultCorruptionError(
      'Your saved cards appear to be damaged and could not be opened. Nothing was deleted.',
    );
  }
  const { iv: ivHex, ct, mac } = parsed || {};
  if (
    typeof ivHex !== 'string' ||
    typeof ct !== 'string' ||
    typeof mac !== 'string' ||
    !ivHex ||
    !ct ||
    !mac
  ) {
    throw new VaultCorruptionError(
      'Your saved cards appear to be damaged and could not be opened. Nothing was deleted.',
    );
  }
  const CJS = await getCryptoJS();
  const keyHex = await getOrCreateVaultKeyHex();
  const { encKey, macKey } = deriveKeys(CJS, keyHex);
  const expectedMac = CJS.HmacSHA256(`${ivHex}.${ct}`, macKey).toString(CJS.enc.Hex);
  if (!timingSafeEqualHex(expectedMac, mac)) {
    throw new VaultCorruptionError(
      'Your saved cards failed their integrity check and could not be opened. Nothing was deleted.',
    );
  }
  const decrypted = CJS.AES.decrypt({ ciphertext: CJS.enc.Hex.parse(ct) } as any, encKey, {
    iv: CJS.enc.Hex.parse(ivHex),
    mode: CJS.mode.CBC,
    padding: CJS.pad.Pkcs7,
  });
  const json = decrypted.toString(CJS.enc.Utf8);
  if (!json) {
    throw new VaultCorruptionError(
      'Your saved cards could not be decrypted. Nothing was deleted.',
    );
  }
  return json;
}
