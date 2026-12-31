import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Card, ProfileType } from '@/types/card';
import { migrateCardImages, persistCardImages } from '@/lib/cardImages';
import { getDaysUntilExpiry } from '@/types/card';
import {
  VAULT_CARDS_KEY,
  decryptVaultJson,
  encryptVaultJson,
  isVaultEncryptionAvailable,
} from '@/lib/vaultCrypto';

// Native: cards live encrypted under VAULT_CARDS_KEY (@nascard:cards_enc_v3),
// key wrapped in expo-secure-store (see lib/vaultCrypto.ts). CARDS_KEY /
// CARDS_KEY_LEGACY are the old plaintext keys, read once for migration and
// deleted only after the encrypted copy is written and verified.
// Web: SecureStore is unavailable, so cards stay plaintext in AsyncStorage
// (localStorage) under CARDS_KEY. That is an honest fallback — the vault is
// NOT encrypted on web and must not be described as encrypted there.
const CARDS_KEY = '@nascard:cards_v2';
const CARDS_KEY_LEGACY = '@nascard:cards';
// Raw corrupt vault data is copied here before any later write may replace
// it, so corruption is never a silent wipe.
const VAULT_CORRUPT_BACKUP_KEY = '@nascard:cards_enc_v3_corrupt_backup';
const SEEDED_SAMPLES_KEY = '@nascard:seeded_samples_v1';
const DEBOUNCE_MS = 600;

// Free-plan limit, enforced here so EVERY path that adds cards (manual add,
// share import, backup restore, org join) respects it — not just add-card UI.
export const FREE_CARD_LIMIT = 5;
const PRO_STATUS_KEY = '@nascard:pro_status';
const PRO_EXPIRES_AT_KEY = '@nascard:pro_expires_at';

/** Real cards counting toward the free quota: TOTAL across every
 * profile/category (personal/work/student) and card type. Category or
 * profile creation/switching never resets it. Samples never count. */
export function countFreeCards(all: Card[]): number {
  return all.filter((c) => !c.isSample && !c.id.startsWith('sample-')).length;
}

async function assertWithinFreeLimit(resultingCards: Card[]): Promise<void> {
  const realCount = countFreeCards(resultingCards);
  if (realCount <= FREE_CARD_LIMIT) return;
  const [pro, expiresAt] = await AsyncStorage.multiGet([
    PRO_STATUS_KEY,
    PRO_EXPIRES_AT_KEY,
  ]).catch(() => [] as [string, string | null][]);
  const expiryMs = Number(expiresAt?.[1]);
  // Pro is unlimited only while unexpired; a stale flag must not bypass.
  if (pro?.[1] === 'true' && Number.isFinite(expiryMs) && expiryMs > Date.now()) return;
  throw new Error(
    `Free plan limit reached: nascard Free holds ${FREE_CARD_LIMIT} cards and this would make ${realCount}. ` +
      'That is 5 total across personal, work and student. Delete a card or upgrade to Pro (GH₵19/month) — nothing was added or removed.',
  );
}

// Flip to false to disable/hide demo cards across ALL installs
const SHOW_DEMO_CARDS = false;

interface CardContextValue {
  cards: Card[];
  isLoading: boolean;
  // Non-null when the stored vault could not be opened/written (corruption,
  // secure-storage failure, failed migration). Cards are empty in that state
  // but the raw stored data is preserved, never silently wiped.
  vaultError: string | null;
  // True only where the at-rest vault is actually encrypted (native).
  // False on web — UI copy must not claim encryption there.
  vaultEncrypted: boolean;
  addCard: (card: Omit<Card, 'id' | 'createdAt' | 'updatedAt'>) => Promise<Card>;
  updateCard: (id: string, updates: Partial<Card>) => Promise<void>;
  deleteCard: (id: string) => Promise<void>;
  getCard: (id: string) => Card | undefined;
  getCardsByProfile: (profileId: ProfileType) => Card[];
  getExpiringCards: (withinDays?: number) => Card[];
  searchCards: (query: string, profileId?: ProfileType) => Card[];
  importCards: (incoming: Card[], mode: 'merge' | 'replace') => Promise<void>;
  clearSampleCards: () => Promise<void>;
  togglePinCard: (id: string) => Promise<void>;
  revokeCardsByOrgId: (orgId: string) => Promise<void>;
}

const CardContext = createContext<CardContextValue>({} as CardContextValue);

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

const INITIAL_SAMPLE_CARDS: Card[] = [
  {
    id: 'sample-demo-id',
    title: 'Demo Citizen ID Card',
    orgName: 'Demo National Authority',
    nameOnCard: 'Winifred Esinam',
    idNumber: 'DEMO-721948291-A',
    cardType: 'id',
    profileId: 'personal',
    primaryColor: '#0B132B',
    secondaryColor: '#1C2541',
    accentColor: '#F59E0B',
    expiryDate: '2030-12-31',
    frontImageUri: 'sample_anastasia',
    backImageUri: null,
    barcodeFormat: 'qr',
    barcodeValue: 'DEMO721948291A',
    notes: 'Demo National Identity Card · Vault Demonstration Record',
    isPartnerIssued: true,
    isSample: true,
    customFields: {
      'NATIONALITY': 'Ghanaian',
      'STATUS': 'VERIFIED CITIZEN',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'sample-demo-student',
    title: 'Demo University Pass',
    orgName: 'Demo University Campus',
    nameOnCard: 'Anastasia Adam',
    idNumber: 'STU-2026-9041',
    cardType: 'membership',
    profileId: 'personal',
    primaryColor: '#0C2340',
    secondaryColor: '#1D3557',
    accentColor: '#38BDF8',
    expiryDate: '2028-08-31',
    frontImageUri: null,
    backImageUri: null,
    barcodeFormat: 'code128',
    barcodeValue: 'STU20269041',
    notes: 'Berekuso Campus · Academic & Library Access Demo',
    isPartnerIssued: true,
    isSample: true,
    customFields: {
      'FACULTY': 'Biomedical Science',
      'LEVEL': '300 / B.Sc',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'sample-demo-gym',
    title: 'Demo VIP Fitness Pass',
    orgName: 'Demo Fitness Club',
    nameOnCard: 'Kojo Mensah',
    idNumber: 'VIP-8820-99',
    cardType: 'health',
    profileId: 'personal',
    primaryColor: '#064E3B',
    secondaryColor: '#022C22',
    accentColor: '#10B981',
    expiryDate: '2026-11-15',
    frontImageUri: null,
    backImageUri: null,
    barcodeFormat: 'qr',
    barcodeValue: 'VIP882099',
    notes: 'Airport City Branch · All-Hours VIP Locker & Sauna Access',
    isPartnerIssued: true,
    isSample: true,
    customFields: {
      'TIER': 'Platinum Member',
      'LOCKER': 'LOCKER #402',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'sample-demo-corp',
    title: 'Demo Security Pass',
    orgName: 'Demo Tech Solutions',
    nameOnCard: 'Frank Atadana',
    idNumber: 'CORP-5021-FK',
    cardType: 'membership',
    profileId: 'personal',
    primaryColor: '#280F4A',
    secondaryColor: '#0F172A',
    accentColor: '#C084FC',
    expiryDate: '2027-05-30',
    frontImageUri: 'sample_frank',
    backImageUri: null,
    barcodeFormat: 'code128',
    barcodeValue: 'CORP5021FK',
    notes: 'Headquarters Access · Engineering & Infrastructure Division',
    isPartnerIssued: true,
    isSample: true,
    customFields: {
      'ROLE': 'Cloud Architect',
      'SITE': 'Accra HQ Floor 4',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
];

export function CardProvider({ children }: { children: React.ReactNode }) {
  const [cards, setCardsState] = useState<Card[]>([]);
  const cardsRef = useRef<Card[]>([]);
  const setCards = useCallback((next: Card[]) => { cardsRef.current = next; setCardsState(next); }, []);
  const [isLoading, setIsLoading] = useState(true);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCards = useRef<Card[] | null>(null);
  // Raw stored value that failed to open. Kept so the first later write
  // copies it to VAULT_CORRUPT_BACKUP_KEY instead of overwriting it.
  const corruptRaw = useRef<string | null>(null);
  const vaultEncrypted = isVaultEncryptionAvailable();

  // Write cards to storage: encrypted envelope on native, plaintext JSON on
  // web (see fallback note at the top of this file). Throws on failure so
  // callers can surface it; never falls back to plaintext on native.
  const writeCards = useCallback(async (cardsToSave: Card[]) => {
    if (corruptRaw.current) {
      const existingBackup = await AsyncStorage.getItem(VAULT_CORRUPT_BACKUP_KEY).catch(
        () => null,
      );
      if (!existingBackup) {
        await AsyncStorage.setItem(VAULT_CORRUPT_BACKUP_KEY, corruptRaw.current);
      }
      corruptRaw.current = null;
    }
    if (vaultEncrypted) {
      const envelope = await encryptVaultJson(JSON.stringify(cardsToSave));
      await AsyncStorage.setItem(VAULT_CARDS_KEY, envelope);
    } else {
      await AsyncStorage.setItem(CARDS_KEY, JSON.stringify(cardsToSave));
    }
  }, [vaultEncrypted]);

  useEffect(() => {
    async function loadCards() {
      try {
        let loadedCards: Card[] = [];
        let needsWrite = false;

        if (vaultEncrypted) {
          const encryptedRaw = await AsyncStorage.getItem(VAULT_CARDS_KEY);
          if (encryptedRaw) {
            // Throws VaultCorruptionError on damage/MAC failure — handled
            // below by preserving the raw value and surfacing vaultError.
            try {
              const parsed = JSON.parse(await decryptVaultJson(encryptedRaw));
              if (!Array.isArray(parsed)) {
                throw new Error('Decrypted vault is not a card list.');
              }
              loadedCards = parsed;
              // Encrypted copy verified — remove any plaintext left behind
              // by an interrupted migration so cards never sit in both.
              await AsyncStorage.multiRemove([CARDS_KEY, CARDS_KEY_LEGACY]).catch(() => {});
            } catch (err) {
              corruptRaw.current = encryptedRaw;
              throw err;
            }
          } else {
            // Migrate plaintext v2/legacy into the encrypted vault. The
            // plaintext keys are deleted ONLY after the encrypted copy is
            // written and read back successfully.
            const [v2Raw, legacyRaw] = await Promise.all([
              AsyncStorage.getItem(CARDS_KEY),
              AsyncStorage.getItem(CARDS_KEY_LEGACY),
            ]);
            const plaintextRaw = v2Raw ?? legacyRaw;
            if (plaintextRaw) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(plaintextRaw);
              } catch {
                corruptRaw.current = plaintextRaw;
                throw new Error(
                  'Your saved cards appear to be damaged and could not be opened. Nothing was deleted.',
                );
              }
              if (!Array.isArray(parsed)) {
                corruptRaw.current = plaintextRaw;
                throw new Error(
                  'Your saved cards are in an unrecognised format and could not be opened. Nothing was deleted.',
                );
              }
              loadedCards = parsed;
              try {
                const envelope = await encryptVaultJson(JSON.stringify(loadedCards));
                await AsyncStorage.setItem(VAULT_CARDS_KEY, envelope);
                const readBack = await AsyncStorage.getItem(VAULT_CARDS_KEY);
                const verified = readBack ? JSON.parse(await decryptVaultJson(readBack)) : null;
                if (!Array.isArray(verified) || verified.length !== loadedCards.length) {
                  throw new Error('Encrypted vault verification failed after migration.');
                }
                await AsyncStorage.multiRemove([CARDS_KEY, CARDS_KEY_LEGACY]);
              } catch (err) {
                // Cards are loaded in memory; plaintext stays on disk so
                // nothing is lost, and the next persist retries encryption.
                console.warn('[CardContext] Vault migration failed, plaintext kept:', err);
                setVaultError(
                  'Your cards could not be moved into the encrypted vault yet. They are still saved on this device; please restart the app to try again.',
                );
              }
            } else {
              needsWrite = true; // fresh install: create the encrypted vault
            }
          }
        } else {
          // Web plaintext path (honest fallback, not encrypted).
          let raw = await AsyncStorage.getItem(CARDS_KEY);
          if (!raw) {
            const legacyRaw = await AsyncStorage.getItem(CARDS_KEY_LEGACY);
            if (legacyRaw) {
              raw = legacyRaw;
              await AsyncStorage.setItem(CARDS_KEY, legacyRaw);
              await AsyncStorage.removeItem(CARDS_KEY_LEGACY);
            }
          }
          if (raw) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              corruptRaw.current = raw;
              throw new Error(
                'Your saved cards appear to be damaged and could not be opened. Nothing was deleted.',
              );
            }
            if (!Array.isArray(parsed)) {
              corruptRaw.current = raw;
              throw new Error(
                'Your saved cards are in an unrecognised format and could not be opened. Nothing was deleted.',
              );
            }
            loadedCards = parsed;
          }
        }

        const alreadySeeded = (await AsyncStorage.getItem(SEEDED_SAMPLES_KEY)) === 'true';
        if (!alreadySeeded) {
          if (SHOW_DEMO_CARDS) {
            loadedCards = [...loadedCards, ...INITIAL_SAMPLE_CARDS];
          }
          await AsyncStorage.setItem(SEEDED_SAMPLES_KEY, 'true');
          needsWrite = true;
        }

        // Force-filter out demo cards on existing installs if SHOW_DEMO_CARDS is false
        if (!SHOW_DEMO_CARDS) {
          const filtered = loadedCards.filter(
            (c) => !c.isSample && !c.id.startsWith('sample-'),
          );
          if (filtered.length !== loadedCards.length) needsWrite = true;
          loadedCards = filtered;
        }

        // Older builds stored temporary picker-cache image URIs, which
        // Android can clear. Copy surviving card photos into permanent
        // app storage once, then re-save the vault with the new URIs.
        const imageMigration = await migrateCardImages(loadedCards).catch(() => null);
        if (imageMigration?.changed) {
          loadedCards = imageMigration.cards;
          needsWrite = true;
        }

        if (needsWrite) {
          await writeCards(loadedCards);
        }

        setCards(loadedCards);
      } catch (err: any) {
        // Corruption / secure-storage failure: surface it, keep the raw
        // stored value untouched, and show an empty vault. Never wipe.
        console.warn('[CardContext] Failed to load cards:', err);
        setVaultError(
          err?.message ||
            'Your saved cards could not be opened. Nothing was deleted; please restart the app.',
        );
        setCards([]);
      } finally {
        setIsLoading(false);
      }
    }
    loadCards();

    return () => {
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current);
      }
    };
  }, [vaultEncrypted, writeCards]);

  const persist = useCallback(
    async (updated: Card[]) => {
      setCards(updated);
      pendingCards.current = updated;

      if (debounceTimer.current) clearTimeout(debounceTimer.current);
      debounceTimer.current = setTimeout(async () => {
        if (pendingCards.current) {
          const cardsToSave = pendingCards.current;
          pendingCards.current = null;

          try {
            await writeCards(cardsToSave);
            setVaultError(null);
          } catch (err: any) {
            console.warn('[CardContext] Failed to persist cards:', err);
            setVaultError(
              'Your latest card changes could not be saved to the vault on this device. Keep the app open and try again.',
            );
          }

          // Cloud sync is disabled until authenticated cloud backup ships;
          // cards stay on this device (use the password-encrypted file backup).
        }
      }, DEBOUNCE_MS);
    },
    [writeCards],
  );

  const addCard = useCallback(
    async (data: any): Promise<Card> => {
      const now = new Date().toISOString();
      const cardId = data.id || generateId();
      // Copy scanned/picked photos into permanent app storage before
      // saving — picker cache URIs do not survive cache clears/restarts.
      const card: Card = await persistCardImages({
        ...data,
        id: cardId,
        createdAt: data.createdAt || now,
        updatedAt: data.updatedAt || now,
      });
      const current = cardsRef.current;
      const updated = [...current.filter((c) => c.id !== cardId), card];
      // Only a genuinely new card can breach the limit; edits/re-issues of
      // an existing card always go through.
      if (!current.some((c) => c.id === cardId)) {
        await assertWithinFreeLimit(updated);
      }
      await persist(updated);
      return card;
    },
    [cards, persist],
  );

  const updateCard = useCallback(
    async (id: string, updates: Partial<Card>) => {
      const existing = cardsRef.current.find((c) => c.id === id);
      const merged: Card | null = existing
        ? await persistCardImages({
            ...existing,
            ...updates,
            updatedAt: new Date().toISOString(),
          })
        : null;
      const updated = cardsRef.current.map((c) => (c.id === id && merged ? merged : c));
      await persist(updated);
    },
    [persist],
  );

  const deleteCard = useCallback(
    async (id: string) => {
      await persist(cards.filter((c) => c.id !== id));
    },
    [cards, persist],
  );

  const getCard = useCallback((id: string) => cards.find((c) => c.id === id), [cards]);

  const getCardsByProfile = useCallback(
    (profileId: ProfileType) => cards.filter((c) => c.profileId === profileId),
    [cards],
  );

  const getExpiringCards = useCallback(
    (withinDays = 30) =>
      cards
        .filter((c) => {
          if (!c.expiryDate) return false;
          const days = getDaysUntilExpiry(c.expiryDate);
          return !isNaN(days) && days >= 0 && days <= withinDays;
        })
        .sort((a, b) => {
          const dA = getDaysUntilExpiry(a.expiryDate);
          const dB = getDaysUntilExpiry(b.expiryDate);
          return (isNaN(dA) ? 0 : dA) - (isNaN(dB) ? 0 : dB);
        }),
    [cards],
  );

  const searchCards = useCallback(
    (query: string, profileId?: ProfileType) => {
      const q = query.toLowerCase().trim();
      let pool = profileId ? cards.filter((c) => c.profileId === profileId) : cards;
      if (!q) return pool;
      return pool.filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          (c.nameOnCard && c.nameOnCard.toLowerCase().includes(q)) ||
          (c.idNumber && c.idNumber.toLowerCase().includes(q)),
      );
    },
    [cards],
  );

  const importCards = useCallback(
    async (incoming: Card[], mode: 'merge' | 'replace') => {
      const now = new Date().toISOString();
      if (mode === 'replace') {
        const refreshed = incoming.map((c) => ({ ...c, updatedAt: now }));
        await assertWithinFreeLimit(refreshed);
        await persist(refreshed);
      } else {
        const current = cardsRef.current;
        const existingIds = new Set(current.map((c) => c.id));
        const toAdd = incoming
          .filter((c) => !existingIds.has(c.id))
          .map((c) => ({ ...c, updatedAt: now }));
        await assertWithinFreeLimit([...current, ...toAdd]);
        await persist([...current, ...toAdd]);
      }
    },
    [cards, persist],
  );

  const togglePinCard = useCallback(
    async (id: string) => {
      const target = cards.find((c) => c.id === id);
      if (!target) return;
      const isPinned = !target.isPinned;
      const updated = cards.map((c) =>
        c.id === id ? { ...c, isPinned, updatedAt: new Date().toISOString() } : c,
      );
      const sorted = [...updated].sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
      await persist(sorted);
    },
    [cards, persist],
  );

  const clearSampleCards = useCallback(async () => {
    const withoutSamples = cards.filter((c) => !c.isSample && !c.id.startsWith('sample-'));
    await persist(withoutSamples);
  }, [cards, persist]);

  const revokeCardsByOrgId = useCallback(
    async (orgId: string) => {
      const now = new Date().toISOString();
      const updated = cards.map((c) => {
        if (c.orgId === orgId) {
          return {
            ...c,
            status: 'revoked' as const,
            notes: (c.notes ? c.notes + '\n' : '') + '[CARD REVOKED / ORG CLOSED]',
            updatedAt: now,
          };
        }
        return c;
      });
      await persist(updated);
    },
    [cards, persist],
  );

  return (
    <CardContext.Provider
      value={{
        cards,
        isLoading,
        vaultError,
        vaultEncrypted,
        addCard,
        updateCard,
        deleteCard,
        getCard,
        getCardsByProfile,
        getExpiringCards,
        searchCards,
        importCards,
        clearSampleCards,
        togglePinCard,
        revokeCardsByOrgId,
      }}
    >
      {children}
    </CardContext.Provider>
  );
}

export function useCards() {
  const context = useContext(CardContext);
  if (!context || Object.keys(context).length === 0) {
    throw new Error('useCards must be used within a CardProvider');
  }
  return context;
}