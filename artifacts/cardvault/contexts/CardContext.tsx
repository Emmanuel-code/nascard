import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Card, ProfileType } from '@/types/card';
import { getDaysUntilExpiry } from '@/types/card';

const CARDS_KEY = '@nascard:cards_v2';
const CARDS_KEY_LEGACY = '@nascard:cards';
const SEEDED_SAMPLES_KEY = '@nascard:seeded_samples_v1';
const DEBOUNCE_MS = 600;

// Free-plan limit, enforced here so EVERY path that adds cards (manual add,
// share import, backup restore, org join) respects it — not just add-card UI.
export const FREE_CARD_LIMIT = 5;
const PRO_STATUS_KEY = '@nascard:pro_status';

async function assertWithinFreeLimit(resultingCards: Card[]): Promise<void> {
  const realCount = resultingCards.filter((c) => !c.isSample).length;
  if (realCount <= FREE_CARD_LIMIT) return;
  const pro = await AsyncStorage.getItem(PRO_STATUS_KEY).catch(() => null);
  if (pro === 'true') return;
  throw new Error(
    `Free plan limit reached: nascard Free holds ${FREE_CARD_LIMIT} cards and this would make ${realCount}. ` +
      'Delete a card or upgrade to Pro (GH₵19/month) — nothing was added or removed.',
  );
}

// Flip to false to disable/hide demo cards across ALL installs
const SHOW_DEMO_CARDS = false;

interface CardContextValue {
  cards: Card[];
  isLoading: boolean;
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
  const [cards, setCards] = useState<Card[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCards = useRef<Card[] | null>(null);

  useEffect(() => {
    async function loadCards() {
      try {
        let raw = await AsyncStorage.getItem(CARDS_KEY);
        if (!raw) {
          const legacyRaw = await AsyncStorage.getItem(CARDS_KEY_LEGACY);
          if (legacyRaw) {
            raw = legacyRaw;
            await AsyncStorage.setItem(CARDS_KEY, legacyRaw);
            await AsyncStorage.removeItem(CARDS_KEY_LEGACY);
          }
        }

        let loadedCards: Card[] = [];
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            loadedCards = parsed;
          }
        }

        const alreadySeeded = (await AsyncStorage.getItem(SEEDED_SAMPLES_KEY)) === 'true';
        if (!alreadySeeded) {
          if (SHOW_DEMO_CARDS) {
            loadedCards = [...loadedCards, ...INITIAL_SAMPLE_CARDS];
          }
          await AsyncStorage.setItem(SEEDED_SAMPLES_KEY, 'true');
          await AsyncStorage.setItem(CARDS_KEY, JSON.stringify(loadedCards));
        }

        // Force-filter out demo cards on existing installs if SHOW_DEMO_CARDS is false
        if (!SHOW_DEMO_CARDS) {
          loadedCards = loadedCards.filter((c) => !c.isSample && !c.id.startsWith('sample-'));
        }

        setCards(loadedCards);
      } catch (err) {
        console.warn('[CardContext] Failed to load cards:', err);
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
  }, []);

  const persist = useCallback(async (updated: Card[]) => {
    setCards(updated);
    pendingCards.current = updated;

    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(async () => {
      if (pendingCards.current) {
        const cardsToSave = pendingCards.current;
        pendingCards.current = null;

        try {
          await AsyncStorage.setItem(CARDS_KEY, JSON.stringify(cardsToSave));
        } catch (err) {
          console.warn('[CardContext] Failed to persist cards:', err);
        }

        // Cloud sync is disabled until authenticated cloud backup ships;
        // cards stay on this device (use the password-encrypted file backup).
      }
    }, DEBOUNCE_MS);
  }, []);

  const addCard = useCallback(
    async (data: any): Promise<Card> => {
      const now = new Date().toISOString();
      const cardId = data.id || generateId();
      const card: Card = {
        ...data,
        id: cardId,
        createdAt: data.createdAt || now,
        updatedAt: data.updatedAt || now,
      };
      const updated = [...cards.filter((c) => c.id !== cardId), card];
      // Only a genuinely new card can breach the limit; edits/re-issues of
      // an existing card always go through.
      if (!cards.some((c) => c.id === cardId)) {
        await assertWithinFreeLimit(updated);
      }
      await persist(updated);
      return card;
    },
    [cards, persist],
  );

  const updateCard = useCallback(
    async (id: string, updates: Partial<Card>) => {
      const updated = cards.map((c) =>
        c.id === id ? { ...c, ...updates, updatedAt: new Date().toISOString() } : c,
      );
      await persist(updated);
    },
    [cards, persist],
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
        const existingIds = new Set(cards.map((c) => c.id));
        const toAdd = incoming
          .filter((c) => !existingIds.has(c.id))
          .map((c) => ({ ...c, updatedAt: now }));
        await assertWithinFreeLimit([...cards, ...toAdd]);
        await persist([...cards, ...toAdd]);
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