// Permanent card-image storage.
//
// Scanned/picked card photos arrive as temporary picker/camera cache URIs.
// Android may clear that cache at any time, which used to leave the card
// details saved but the photo broken. On save (and once on load, for cards
// saved by older builds) the image file is copied into the app's permanent
// document directory, so it survives restart, cache clears and offline use.
// It is still removed if the app is uninstalled or its data is cleared —
// the encrypted backup file / Pro cloud backup is the copy that survives
// that. Nothing here uploads anything.

import { Platform } from 'react-native';
import type { Card } from '@/types/card';

const CARD_IMAGES_DIR = 'card-images/';

async function loadFileSystem(): Promise<any | null> {
  try {
    return await import('expo-file-system/legacy');
  } catch {
    try {
      return await import('expo-file-system');
    } catch {
      return null;
    }
  }
}

function isLocalFileUri(uri: string): boolean {
  return uri.startsWith('file://') || uri.startsWith('content://');
}

function extensionFor(uri: string): string {
  const clean = uri.split('?')[0].split('#')[0];
  const match = clean.match(/\.([a-zA-Z0-9]{2,5})$/);
  const ext = match?.[1]?.toLowerCase();
  return ext && ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'].includes(ext) ? ext : 'jpg';
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'card';
}

/**
 * Copy one card image into permanent app storage. Returns the permanent
 * URI, or the original URI unchanged when there is nothing to copy
 * (sample/remote/data URIs, web) or the copy fails — saving the card must
 * never fail just because the photo copy did.
 */
export async function persistCardImage(
  uri: string | null | undefined,
  cardId: string,
  side: 'front' | 'back',
): Promise<string | null> {
  if (!uri) return null;
  if (Platform.OS === 'web') return uri;
  if (!isLocalFileUri(uri)) return uri; // sample_*, http(s):, data: — not ours to copy

  const FS = await loadFileSystem();
  const documentDirectory: string | undefined = FS?.documentDirectory;
  if (!FS || !documentDirectory) return uri;

  const dir = `${documentDirectory}${CARD_IMAGES_DIR}`;
  if (uri.startsWith(dir)) return uri; // already permanent

  try {
    const sourceInfo = await FS.getInfoAsync(uri).catch(() => null);
    if (sourceInfo && !sourceInfo.exists) return uri; // already gone; keep record honest

    await FS.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
    const destination = `${dir}${sanitize(cardId)}-${side}-${Date.now()}.${extensionFor(uri)}`;
    await FS.copyAsync({ from: uri, to: destination });

    const copiedInfo = await FS.getInfoAsync(destination).catch(() => null);
    if (copiedInfo && !copiedInfo.exists) return uri;
    return destination;
  } catch (err) {
    console.warn('[cardImages] Could not copy card image to permanent storage:', err);
    return uri;
  }
}

/** Persist both sides of a card; returns the same object if nothing changed. */
export async function persistCardImages<T extends Card>(card: T): Promise<T> {
  if (card.isSample) return card;
  const [frontImageUri, backImageUri] = await Promise.all([
    persistCardImage(card.frontImageUri, card.id, 'front'),
    persistCardImage(card.backImageUri, card.id, 'back'),
  ]);
  if (frontImageUri === card.frontImageUri && backImageUri === card.backImageUri) {
    return card;
  }
  return { ...card, frontImageUri, backImageUri };
}

/**
 * One-time migration for cards saved by older builds: copy any temporary
 * picker-cache image URIs into permanent storage where the file still
 * exists. Reports whether anything changed so the caller can re-save.
 */
export async function migrateCardImages(
  cards: Card[],
): Promise<{ cards: Card[]; changed: boolean }> {
  let changed = false;
  const migrated: Card[] = [];
  for (const card of cards) {
    const next = await persistCardImages(card);
    if (next !== card) changed = true;
    migrated.push(next);
  }
  return { cards: migrated, changed };
}
