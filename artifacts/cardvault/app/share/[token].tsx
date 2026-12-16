import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { showCustomAlert } from '@/components/StyledAlert';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useCards } from '@/contexts/CardContext';
import { fetchShareLink } from '@/lib/shareLinks';
import { useColors } from '@/hooks/useColors';
import type { CardType } from '@/types/card';
import { formatExpiry, getExpiryStatus, getDaysUntilExpiry } from '@/types/card';

export interface SharedCardPayload {
  v: number;
  title: string;
  nameOnCard: string;
  idNumber: string;
  expiryDate: string;
  cardType: CardType;
  sharedAt: number;
}

const TYPE_LABELS: Record<CardType, string> = {
  id: 'ID Card',
  health: 'Health Card',
  loyalty: 'Loyalty Card',
  membership: 'Membership',
};

const TYPE_COLORS: Record<CardType, string> = {
  id: '#4F8EF7',
  health: '#22C55E',
  loyalty: '#F59E0B',
  membership: '#9B6DFF',
};

const TYPE_ICONS: Record<CardType, { icon: string; lib: 'ionicons' | 'mci' }> = {
  id: { icon: 'card-account-details', lib: 'mci' },
  health: { icon: 'medical-bag', lib: 'mci' },
  loyalty: { icon: 'star', lib: 'ionicons' },
  membership: { icon: 'shield-checkmark', lib: 'ionicons' },
};

type ShareState =
  | { kind: 'loading' }
  | { kind: 'legacy' }
  | { kind: 'gone'; title: string; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; card: SharedCardPayload; expiresAt: string | null };

// Old permanent links carried the whole card base64-encoded in the URL.
// They never expired and could not be revoked, so they are rejected
// outright — the sender must create a new expiring link.
function isLegacyEncodedToken(token: string): boolean {
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded));
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      typeof parsed.title === 'string' &&
      ('idNumber' in parsed || 'sharedAt' in parsed)
    );
  } catch {
    return false;
  }
}

function normalizeShareResult(result: any): { card: SharedCardPayload; expiresAt: string | null } | null {
  const payload = result?.payload ?? result?.card ?? result?.data ?? result;
  if (!payload || typeof payload !== 'object' || typeof payload.title !== 'string') return null;
  const cardTypes: CardType[] = ['id', 'health', 'loyalty', 'membership'];
  return {
    card: {
      v: typeof payload.v === 'number' ? payload.v : 2,
      title: payload.title,
      nameOnCard: typeof payload.nameOnCard === 'string' ? payload.nameOnCard : '',
      idNumber: typeof payload.idNumber === 'string' ? payload.idNumber : '',
      expiryDate: typeof payload.expiryDate === 'string' ? payload.expiryDate : '',
      cardType: cardTypes.includes(payload.cardType) ? payload.cardType : 'id',
      sharedAt: typeof payload.sharedAt === 'number' ? payload.sharedAt : Date.now(),
    },
    expiresAt:
      typeof result?.expiresAt === 'string'
        ? result.expiresAt
        : typeof payload.expiresAt === 'string'
          ? payload.expiresAt
          : null,
  };
}

export default function SharePage() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { addCard } = useCards();
  const [isSaved, setIsSaved] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [state, setState] = useState<ShareState>({ kind: 'loading' });

  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  const load = useCallback(async () => {
    if (!token) {
      setState({ kind: 'gone', title: 'Invalid link', message: 'This share link is missing its code.' });
      return;
    }
    if (isLegacyEncodedToken(token)) {
      setState({ kind: 'legacy' });
      return;
    }
    setState({ kind: 'loading' });
    try {
      // The payload lives on the server; the token alone reveals nothing
      // and stops working at expiry or when the sender revokes it.
      const result: any = await fetchShareLink(token);
      if (result?.revoked) {
        setState({ kind: 'gone', title: 'Link revoked', message: 'The sender revoked this share link, so it no longer works.' });
        return;
      }
      if (result?.expired) {
        setState({ kind: 'gone', title: 'Link expired', message: 'This share link has expired. Ask the sender to create a new one.' });
        return;
      }
      const normalized = normalizeShareResult(result);
      if (!normalized) {
        setState({ kind: 'error', message: 'The server returned a share link we could not read. Nothing was imported.' });
        return;
      }
      if (normalized.expiresAt && new Date(normalized.expiresAt).getTime() <= Date.now()) {
        setState({
          kind: 'gone',
          title: 'Link expired',
          message: 'This share link has expired. Ask the sender to create a new one.',
        });
        return;
      }
      setState({ kind: 'ready', card: normalized.card, expiresAt: normalized.expiresAt });
    } catch (e: any) {
      const detail = `${e?.code ?? ''} ${e?.status ?? ''} ${e?.message ?? ''}`.toLowerCase();
      if (detail.includes('revoked')) {
        setState({
          kind: 'gone',
          title: 'Link revoked',
          message: 'The sender revoked this share link, so it no longer works.',
        });
      } else if (detail.includes('expired') || detail.includes('410')) {
        setState({
          kind: 'gone',
          title: 'Link expired',
          message: 'This share link has expired. Ask the sender to create a new one.',
        });
      } else if (detail.includes('not found') || detail.includes('404')) {
        setState({
          kind: 'gone',
          title: 'Link not found',
          message: 'This share link does not exist or has already been removed.',
        });
      } else {
        setState({
          kind: 'error',
          message: e?.message || 'Could not load this share link. Check your connection and try again.',
        });
      }
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  if (state.kind !== 'ready') {
    const title =
      state.kind === 'loading'
        ? 'Loading shared card…'
        : state.kind === 'legacy'
          ? 'Old link no longer works'
          : state.kind === 'gone'
            ? state.title
            : 'Could not load link';
    const message =
      state.kind === 'loading'
        ? 'Checking this link with the nascard server.'
        : state.kind === 'legacy'
          ? 'Permanent share links have been revoked for security — they never expired and anyone holding one could view the card forever. Ask the sender to create a new expiring link from the card in their app.'
          : state.message;
    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View style={[styles.header, { paddingTop: topPad + 8 }]}>
          <TouchableOpacity
            onPress={() => router.canGoBack() ? router.back() : router.replace('/')}
            style={styles.iconBtn}
            accessibilityLabel="Go back"
            accessibilityRole="button"
          >
            <Ionicons name="arrow-back" size={24} color={colors.foreground} />
          </TouchableOpacity>
        </View>
        <View style={styles.errorState}>
          {state.kind === 'loading' ? (
            <ActivityIndicator size="large" color={colors.primary} />
          ) : (
            <Ionicons name="alert-circle-outline" size={48} color={colors.mutedForeground} />
          )}
          <Text style={[styles.errorTitle, { color: colors.foreground }]}>{title}</Text>
          <Text style={[styles.errorSub, { color: colors.mutedForeground }]}>{message}</Text>
          {state.kind === 'error' ? (
            <TouchableOpacity
              onPress={load}
              accessibilityLabel="Try loading the share link again"
              accessibilityRole="button"
              style={[styles.saveVaultBtn, { backgroundColor: colors.primary, paddingHorizontal: 24 }]}
            >
              <Text style={styles.saveVaultBtnText}>Try Again</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
    );
  }

  const card = state.card;
  const linkExpiresAt = state.expiresAt;

  const status = getExpiryStatus(card.expiryDate);
  const days = getDaysUntilExpiry(card.expiryDate);
  const expiryColor =
    status === 'expired' ? colors.expired : status === 'expiring' ? colors.warning : colors.verified;

  const typeColor = TYPE_COLORS[card.cardType] ?? colors.primary;
  const typeIcon = TYPE_ICONS[card.cardType];
  const sharedDate = new Date(card.sharedAt).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

  const handleSaveToVault = async () => {
    if (isSaving || isSaved) return;
    setIsSaving(true);
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      await addCard({
        title: card.title,
        nameOnCard: card.nameOnCard,
        idNumber: card.idNumber,
        expiryDate: card.expiryDate,
        cardType: card.cardType,
        profileId: 'personal',
        frontImageUri: null,
        backImageUri: null,
        barcodeFormat: 'qr',
        barcodeValue: card.idNumber || card.title,
        isPartnerIssued: false,
      });
      setIsSaved(true);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showCustomAlert('Saved to Vault! 🎉', `"${card.title}" is now in your cards tab.`, [
        { text: 'View Cards', onPress: () => router.push('/(tabs)/cards' as any) },
        { text: 'OK' },
      ], { type: 'success', icon: 'checkmark-circle' });
    } catch (e: any) {
      // CardContext enforces the free-plan limit on every add path,
      // including share import — show its exact reason (e.g. limit
      // reached) instead of a generic failure.
      showCustomAlert('Save Failed', e?.message || 'Unable to save this card to your local vault.', undefined, { type: 'error' });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: topPad + 8 }]}>
        <TouchableOpacity
          onPress={() => router.canGoBack() ? router.back() : router.replace('/')}
          style={styles.iconBtn}
        >
          <Ionicons name="arrow-back" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Shared Card</Text>
        <View style={styles.iconBtn} />
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Platform.OS === 'web' ? 40 : insets.bottom + 32 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {/* Card hero */}
        <View
          style={[
            styles.hero,
            {
              backgroundColor: typeColor + '14',
              borderColor: typeColor + '33',
            },
          ]}
        >
          <View style={[styles.heroIcon, { backgroundColor: typeColor + '22' }]}>
            {typeIcon.lib === 'ionicons' ? (
              <Ionicons name={typeIcon.icon as any} size={36} color={typeColor} />
            ) : (
              <MaterialCommunityIcons name={typeIcon.icon as any} size={36} color={typeColor} />
            )}
          </View>
          <Text style={[styles.heroType, { color: typeColor }]}>{TYPE_LABELS[card.cardType]}</Text>
          <Text style={[styles.heroTitle, { color: colors.foreground }]}>{card.title}</Text>
          {card.nameOnCard ? (
            <Text style={[styles.heroName, { color: colors.mutedForeground }]}>{card.nameOnCard}</Text>
          ) : null}
        </View>

        {/* Action Button: One-Tap Save to Vault */}
        <TouchableOpacity
          style={[
            styles.saveVaultBtn,
            { backgroundColor: isSaved ? '#10B981' : colors.primary },
          ]}
          onPress={handleSaveToVault}
          activeOpacity={0.85}
          disabled={isSaving || isSaved}
        >
          <Ionicons
            name={isSaved ? 'checkmark-circle' : 'add-circle-outline'}
            size={20}
            color="#FFFFFF"
          />
          <Text style={styles.saveVaultBtnText}>
            {isSaved ? 'Saved to Your Vault ✓' : isSaving ? 'Saving…' : 'Add to My nascard Vault'}
          </Text>
        </TouchableOpacity>

        {/* Fields */}
        <View style={[styles.infoCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {card.idNumber ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>ID Number</Text>
              <Text style={[styles.fieldValue, { color: colors.foreground }]}>{card.idNumber}</Text>
            </View>
          ) : null}

          {card.expiryDate ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Expiry</Text>
              <View style={styles.expiryRow}>
                <Text style={[styles.fieldValue, { color: colors.foreground }]}>
                  {formatExpiry(card.expiryDate)}
                </Text>
                <View style={[styles.expiryChip, { backgroundColor: expiryColor + '22' }]}>
                  <Text style={[styles.expiryChipText, { color: expiryColor }]}>
                    {status === 'expired'
                      ? `Expired ${Math.abs(days)}d ago`
                      : status === 'expiring'
                        ? `${days}d left`
                        : 'Valid'}
                  </Text>
                </View>
              </View>
            </View>
          ) : null}

          <View style={styles.field}>
            <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Shared on</Text>
            <Text style={[styles.fieldValue, { color: colors.foreground }]}>{sharedDate}</Text>
          </View>

          {linkExpiresAt ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Link expires</Text>
              <Text style={[styles.fieldValue, { color: colors.foreground }]}>
                {new Date(linkExpiresAt).toLocaleString()}
              </Text>
            </View>
          ) : null}
        </View>

        {/* Disclaimer */}
        <View style={[styles.disclaimer, { backgroundColor: colors.muted, borderColor: colors.border }]}>
          <Ionicons name="information-circle-outline" size={16} color={colors.mutedForeground} />
          <Text style={[styles.disclaimerText, { color: colors.mutedForeground }]}>
            These details were provided by the sender and are not verified by nascard. This link expires and the sender can revoke it at any time. Anyone with the link can view the details above until then — only save it if you trust the sender.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  iconBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 17, fontFamily: 'Inter_600SemiBold' },
  content: { paddingHorizontal: 20, gap: 14 },
  hero: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 28,
    alignItems: 'center',
    gap: 8,
  },
  heroIcon: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  heroType: { fontSize: 12, fontFamily: 'Inter_600SemiBold', textTransform: 'uppercase', letterSpacing: 1 },
  heroTitle: { fontSize: 22, fontFamily: 'Inter_700Bold', textAlign: 'center' },
  heroName: { fontSize: 15, fontFamily: 'Inter_400Regular' },
  saveVaultBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
  },
  saveVaultBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontFamily: 'Inter_600SemiBold',
  },
  infoCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 14,
  },
  field: { gap: 3 },
  fieldLabel: { fontSize: 11, fontFamily: 'Inter_500Medium', textTransform: 'uppercase', letterSpacing: 0.6 },
  fieldValue: { fontSize: 16, fontFamily: 'Inter_500Medium' },
  expiryRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  expiryChip: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  expiryChipText: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  qrCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 20,
    alignItems: 'center',
    gap: 12,
  },
  qrLabel: { fontSize: 11, fontFamily: 'Inter_600SemiBold', textTransform: 'uppercase', letterSpacing: 0.8, alignSelf: 'flex-start' },
  qrWrap: { padding: 12, borderRadius: 12 },
  qrHint: { fontSize: 12, fontFamily: 'Inter_400Regular', textAlign: 'center' },
  disclaimer: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  disclaimerText: { flex: 1, fontSize: 12, fontFamily: 'Inter_400Regular', lineHeight: 17 },
  errorState: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 40 },
  errorTitle: { fontSize: 20, fontFamily: 'Inter_600SemiBold' },
  errorSub: { fontSize: 14, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 20 },
});
