import { Platform } from 'react-native';
import type { Card } from '@/types/card';

// v2 format: PBKDF2-HMAC-SHA256 (100k iterations, random 16-byte salt)
// deriving separate AES-256-CBC encryption and HMAC-SHA256 keys
// (encrypt-then-MAC). The old CryptoJS passphrase mode (MD5, 1 iteration,
// no integrity) is only kept to READ legacy v1 backups.
const BACKUP_VERSION = 2;
const FILE_EXT = 'nascard';
const V2_PREFIX = 'nascard-backup-v2:';
const PBKDF2_ITERATIONS = 100000;
const MAX_EMBEDDED_PHOTO_BYTES = 1.5 * 1024 * 1024;
export const MIN_BACKUP_PASSWORD_LENGTH = 8;

export interface BackupFile {
  version: number;
  app: string;
  createdAt: string;
  cardCount: number;
  data: string; // password-encrypted JSON (see format note above)
  warnings?: string[];
}

async function getCryptoJS() {
  const CJS = await import('crypto-js');
  return CJS.default ?? CJS;
}

async function randomHex(byteCount: number): Promise<string> {
  // Prefer the platform CSPRNG; CryptoJS WordArray.random is Math.random.
  try {
    const Crypto = await import('expo-crypto');
    const bytes = await Crypto.getRandomBytesAsync(byteCount);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {}
  const g: any = globalThis as any;
  if (g.crypto?.getRandomValues) {
    const bytes = new Uint8Array(byteCount);
    g.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b: number) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error('Secure random generation is not available on this device, so the backup was not created.');
}

function deriveKeys(CJS: any, password: string, saltHex: string) {
  const salt = CJS.enc.Hex.parse(saltHex);
  // 512 bits: first 256 encrypt, second 256 authenticate.
  const derived = CJS.PBKDF2(password, salt, {
    keySize: 512 / 32,
    iterations: PBKDF2_ITERATIONS,
    hasher: CJS.algo.SHA256,
  });
  const encKey = CJS.lib.WordArray.create(derived.words.slice(0, 8), 32);
  const macKey = CJS.lib.WordArray.create(derived.words.slice(8, 16), 32);
  return { encKey, macKey };
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function embedPhoto(
  uri: string | null | undefined,
  label: string,
  warnings: string[],
): Promise<string | null | undefined> {
  if (Platform.OS === 'web' || !uri || !uri.startsWith('file://')) return uri;
  try {
    let FS: any;
    try {
      FS = await import('expo-file-system/legacy');
    } catch {
      FS = await import('expo-file-system');
    }
    const fileInfo = await FS.getInfoAsync(uri);
    if (!fileInfo.exists) {
      warnings.push(`${label}: photo file was missing, so it is not in this backup.`);
      return null;
    }
    if ((fileInfo.size || 0) >= MAX_EMBEDDED_PHOTO_BYTES) {
      // Never silently drop a photo: the restored card would lose its image
      // with no explanation.
      warnings.push(
        `${label}: photo is larger than 1.5MB and was left out of this backup. The card details are backed up, but re-add this photo after restoring.`,
      );
      return null;
    }
    const base64 = await FS.readAsStringAsync(uri, {
      encoding: FS.EncodingType?.Base64 ?? 'base64',
    });
    return `data:image/jpeg;base64,${base64}`;
  } catch (e) {
    console.warn('[Backup] Could not encode local image:', e);
    warnings.push(`${label}: photo could not be read, so it is not in this backup.`);
    return null;
  }
}

export async function encryptCards(
  cards: Card[],
  password: string,
  warnings: string[] = [],
): Promise<string> {
  if (!password || password.length < MIN_BACKUP_PASSWORD_LENGTH) {
    throw new Error(
      `Choose a backup password of at least ${MIN_BACKUP_PASSWORD_LENGTH} characters.`,
    );
  }
  const CJS = await getCryptoJS();

  const processedCards = await Promise.all(
    cards.map(async (c) => ({
      ...c,
      frontImageUri: await embedPhoto(c.frontImageUri, `${c.title} (front photo)`, warnings),
      backImageUri: await embedPhoto(c.backImageUri, `${c.title} (back photo)`, warnings),
      logoUri: c.logoUri,
    })),
  );

  const json = JSON.stringify(processedCards);
  const saltHex = await randomHex(16);
  const ivHex = await randomHex(16);
  const { encKey, macKey } = deriveKeys(CJS, password, saltHex);
  const iv = CJS.enc.Hex.parse(ivHex);
  const encrypted = CJS.AES.encrypt(json, encKey, {
    iv,
    mode: CJS.mode.CBC,
    padding: CJS.pad.Pkcs7,
  });
  const ciphertextHex = encrypted.ciphertext.toString(CJS.enc.Hex);
  const mac = CJS.HmacSHA256(`${saltHex}.${ivHex}.${ciphertextHex}`, macKey).toString(CJS.enc.Hex);
  return (
    V2_PREFIX +
    JSON.stringify({ salt: saltHex, iv: ivHex, ct: ciphertextHex, mac, iter: PBKDF2_ITERATIONS })
  );
}

export async function decryptCards(ciphertext: string, password: string): Promise<Card[]> {
  const CJS = await getCryptoJS();

  if (ciphertext.startsWith(V2_PREFIX)) {
    let envelope: any;
    try {
      envelope = JSON.parse(ciphertext.slice(V2_PREFIX.length));
    } catch {
      throw new Error('This backup file is damaged and cannot be opened.');
    }
    const { salt, iv: ivHex, ct, mac } = envelope || {};
    if (!salt || !ivHex || !ct || !mac) {
      throw new Error('This backup file is damaged and cannot be opened.');
    }
    const { encKey, macKey } = deriveKeys(CJS, password, salt);
    const expectedMac = CJS.HmacSHA256(`${salt}.${ivHex}.${ct}`, macKey).toString(CJS.enc.Hex);
    if (!timingSafeEqualHex(expectedMac, String(mac))) {
      throw new Error('Incorrect password or corrupted backup.');
    }
    const decrypted = CJS.AES.decrypt(
      { ciphertext: CJS.enc.Hex.parse(ct) } as any,
      encKey,
      { iv: CJS.enc.Hex.parse(ivHex), mode: CJS.mode.CBC, padding: CJS.pad.Pkcs7 },
    );
    const json = decrypted.toString(CJS.enc.Utf8);
    if (!json) throw new Error('Incorrect password or corrupted backup.');
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) throw new Error('This backup file is damaged and cannot be opened.');
    return parsed as Card[];
  }

  // Legacy v1 (CryptoJS passphrase mode) — read-only support for old backups.
  const bytes = CJS.AES.decrypt(ciphertext, password);
  const json = bytes.toString(CJS.enc.Utf8);
  if (!json) throw new Error('Incorrect password or corrupted backup.');
  const parsed = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new Error('This backup file is damaged and cannot be opened.');
  return parsed as Card[];
}

export async function createBackupFile(cards: Card[], password: string): Promise<BackupFile> {
  const warnings: string[] = [];
  const encrypted = await encryptCards(cards, password, warnings);
  return {
    version: BACKUP_VERSION,
    app: 'nascard',
    createdAt: new Date().toISOString(),
    cardCount: cards.length,
    data: encrypted,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function exportBackup(
  cards: Card[],
  password: string,
): Promise<{ warnings: string[] }> {
  const backup = await createBackupFile(cards, password);
  const json = JSON.stringify(backup, null, 2);
  const filename = `nascard-backup-${new Date().toISOString().slice(0, 10)}.${FILE_EXT}`;

  if (Platform.OS === 'web') {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    return { warnings: backup.warnings || [] };
  }

  let FS: any;
  try {
    FS = await import('expo-file-system/legacy');
  } catch {
    FS = await import('expo-file-system');
  }
  const cacheDir = FS.cacheDirectory ?? `${require('expo-file-system').cacheDirectory}`;
  const path = `${cacheDir}${filename}`;
  await FS.writeAsStringAsync(path, json, { encoding: FS.EncodingType?.UTF8 ?? 'utf8' });

  const Sharing = await import('expo-sharing');
  const canShare = await Sharing.isAvailableAsync();
  if (!canShare) throw new Error('Sharing is not available on this device.');
  await Sharing.shareAsync(path, {
    mimeType: 'application/json',
    dialogTitle: 'Save nascard Backup',
    UTI: 'public.json',
  });
  return { warnings: backup.warnings || [] };
}

export async function importBackupFile(): Promise<BackupFile> {
  if (Platform.OS === 'web') {
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.nascard,.json';
      input.onchange = async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) { reject(new Error('No file selected.')); return; }
        const text = await file.text();
        try { resolve(JSON.parse(text) as BackupFile); }
        catch { reject(new Error('Invalid backup file.')); }
      };
      input.click();
    });
  }

  const DocPicker = await import('expo-document-picker');
  const result = await DocPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
  if (result.canceled || !result.assets?.[0]) throw new Error('No file selected.');
  const asset = result.assets[0];

  let FS: any;
  try {
    FS = await import('expo-file-system/legacy');
  } catch {
    FS = await import('expo-file-system');
  }
  const text = await FS.readAsStringAsync(asset.uri, { encoding: FS.EncodingType?.UTF8 ?? 'utf8' });
  try { return JSON.parse(text) as BackupFile; }
  catch { throw new Error('Invalid backup file.'); }
}
