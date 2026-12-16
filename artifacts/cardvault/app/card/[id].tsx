import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter } from 'expo-router';
import QRCode from 'react-native-qrcode-svg';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BarcodeDisplay } from '@/components/BarcodeDisplay';
import { BarcodeModal } from '@/components/BarcodeModal';
import { PrivacyField } from '@/components/PrivacyField';
import {
  ActivityIndicator,
  Dimensions,
  FlatList,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { showCustomAlert } from '@/components/StyledAlert';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CardTypeIcon } from '@/components/CardTypeIcon';
import { WalletCard3D } from '@/components/WalletCard3D';
import { useCards } from '@/contexts/CardContext';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';
import type { SharedCardPayload } from '@/app/share/[token]';
import { API_BASE_URL, createShareLink, revokeShareLink } from '@/lib/shareLinks';
import type { Card } from '@/types/card';
import { formatExpiry, getDaysUntilExpiry, getExpiryStatus } from '@/types/card';


const { width } = Dimensions.get('window');

const CARD_TYPE_LABELS: Record<string, string> = {
  id: 'ID Card',
  health: 'Health Card',
  loyalty: 'Loyalty Card',
  membership: 'Membership',
};

const PROFILE_LABELS: Record<string, string> = {
  personal: 'Personal',
  work: 'Work',
  student: 'Student',
};

// Share links are created on the server (see @/lib/shareLinks) with an
// expiry and a revoke secret. The old permanent token — the whole card
// payload base64-encoded into the URL, valid forever — is gone; legacy
// links are rejected by the share screen.
function buildShareUrl(token: string): string {
  const safeToken = encodeURIComponent(token);
  if (typeof window !== 'undefined') {
    const origin = window.location.origin;
    return `${origin}/share/${safeToken}`;
  }
  const domain = process.env.EXPO_PUBLIC_DOMAIN;
  if (domain) return `https://${domain}/share/${safeToken}`;
  return `nascard://share/${safeToken}`;
}

const SHARE_EXPIRY_OPTIONS = [
  { label: '1 hour', hours: 1 },
  { label: '24 hours', hours: 24 },
  { label: '3 days', hours: 72 },
];

// Signed rolling gate-pass QR for organization passes.
//
// The card's static verificationToken is a live credential: it is only
// ever sent to the server (POST /organizations/:id/qr-token
// { memberId, verificationToken }) and is NEVER rendered as a QR code or
// as plain text. What is shown is the short-lived (60s) server-signed
// token returned by that call, refreshed before it expires. There is no
// static/offline fallback QR: while loading, or if the server cannot be
// reached, the honest state is shown instead of a scannable code.
function SignedGatePassQR({
  card,
  accessToken,
  size = 180,
  active = true,
}: {
  card: Card;
  accessToken: string | null;
  size?: number;
  active?: boolean;
}) {
  const colors = useColors();
  const [signedToken, setSignedToken] = useState<string | null>(null);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());
  const generationRef = useRef(0);

  const orgId = card.orgId;
  const verificationToken = card.verificationToken;
  const memberId = (card as any).memberId as string | undefined;

  const fetchSignedToken = useCallback(async () => {
    if (!orgId || !verificationToken) {
      setStatus('error');
      setErrorMessage(
        'This pass has no server verification credential on this device, so no gate QR can be shown. Re-claim the pass from your organization invite.',
      );
      return;
    }
    const generation = ++generationRef.current;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      let res: Response;
      try {
        res = await fetch(`${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/qr-token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          },
          // memberId falls back to the card id for older issued cards;
          // the server then looks the member up by verificationToken.
          body: JSON.stringify({ memberId: memberId || card.id, verificationToken }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const json = await res.json().catch(() => null);
      const token = json?.token || json?.qrToken || json?.signedToken;
      if (!res.ok || !token || typeof token !== 'string') {
        throw new Error(json?.error || 'The server did not issue a signed QR code.');
      }
      if (generation !== generationRef.current) return;
      const expiryRaw = json?.expiresAt;
      const expiryMs =
        typeof expiryRaw === 'number'
          ? expiryRaw < 1e12
            ? expiryRaw * 1000
            : expiryRaw
          : typeof expiryRaw === 'string'
            ? Date.parse(expiryRaw)
            : typeof json?.expiresInSeconds === 'number'
              ? Date.now() + json.expiresInSeconds * 1000
              : Date.now() + 60000;
      setSignedToken(token);
      setExpiresAtMs(expiryMs && !isNaN(expiryMs) ? expiryMs : Date.now() + 60000);
      setErrorMessage(null);
      setStatus('ready');
    } catch (e: any) {
      if (generation !== generationRef.current) return;
      // Keep a still-valid token on screen until it expires; after that
      // show the honest offline/error state — never a static fallback.
      setStatus((prev) => (prev === 'ready' ? 'ready' : 'error'));
      setErrorMessage(
        e?.name === 'AbortError'
          ? 'The server took too long to respond. No QR code is shown until a signed one arrives — check your connection and retry.'
          : e?.message ||
              'Could not reach the server for a signed QR code. No QR code is shown offline — reconnect and retry.',
      );
    }
  }, [orgId, verificationToken, memberId, card.id, accessToken]);

  // Fetch on mount / when re-activated, then refresh every 45s — before
  // the 60s server expiry.
  useEffect(() => {
    if (!active) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const run = async () => {
      await fetchSignedToken();
      if (cancelled) return;
      refreshTimer = setTimeout(run, 45000);
    };
    run();
    return () => {
      cancelled = true;
      generationRef.current++;
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [active, fetchSignedToken]);

  // 1s tick for the countdown; drop the token the moment it expires so
  // an expired (screenshot-able) code is never left on screen.
  useEffect(() => {
    if (!active) return;
    const interval = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (expiresAtMs && now >= expiresAtMs) {
        setSignedToken(null);
        setExpiresAtMs(null);
        setStatus('loading');
        fetchSignedToken();
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [active, expiresAtMs, fetchSignedToken]);

  const secondsLeft = expiresAtMs
    ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000))
    : null;
  const memberCodeSuffix = (memberId || card.id || '').slice(-6);

  return (
    <View style={{ alignItems: 'center', gap: 10 }}>
      {status === 'ready' && signedToken ? (
        <View style={{ padding: 16, borderRadius: 12, backgroundColor: '#fff' }}>
          <QRCode value={signedToken} size={size} color="#111" backgroundColor="#ffffff" />
        </View>
      ) : (
        <View
          style={{
            width: size + 32,
            minHeight: size + 32,
            padding: 16,
            borderRadius: 12,
            borderWidth: 1,
            borderStyle: 'dashed',
            borderColor: colors.border,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
          }}
        >
          {status === 'loading' ? (
            <>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={{ color: colors.mutedForeground, fontSize: 13, textAlign: 'center', fontFamily: 'Inter_400Regular' }}>
                Requesting a signed QR code from the server…
              </Text>
            </>
          ) : (
            <>
              <Ionicons name="cloud-offline-outline" size={32} color={colors.expired} />
              <Text style={{ color: colors.mutedForeground, fontSize: 13, textAlign: 'center', fontFamily: 'Inter_400Regular', lineHeight: 19 }}>
                {errorMessage || 'No signed QR code available right now.'}
              </Text>
              <TouchableOpacity
                onPress={fetchSignedToken}
                accessibilityLabel="Retry fetching signed QR code"
                accessibilityRole="button"
                style={{ backgroundColor: colors.primary, paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10 }}
              >
                <Text style={{ color: colors.primaryForeground, fontFamily: 'Inter_600SemiBold', fontSize: 13 }}>Retry</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      )}
      <Text style={{ color: colors.mutedForeground, fontSize: 12, textAlign: 'center', fontFamily: 'Inter_400Regular' }}>
        {status === 'ready' && secondsLeft !== null
          ? `Server-signed QR · expires in ${secondsLeft}s · refreshes automatically`
          : 'Signed QR codes need a connection — there is no offline code.'}
      </Text>
      {memberCodeSuffix ? (
        <Text style={{ color: colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_500Medium' }}>
          Member code ····{memberCodeSuffix}
        </Text>
      ) : null}
      {status === 'ready' && errorMessage ? (
        <Text style={{ color: colors.warning, fontSize: 12, textAlign: 'center', fontFamily: 'Inter_400Regular' }}>
          Refresh failed — this code stops working when the countdown ends.
        </Text>
      ) : null}
    </View>
  );
}

export default function CardDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { getCard, deleteCard, togglePinCard } = useCards();
  const accessToken = useAuth()?.accessToken ?? null;
  const [localCard, setLocalCard] = useState<Card | null>(null);
  const card = getCard(id ?? '') || localCard;
  const [imageIndex, setImageIndex] = useState(0);
  const [shareModalVisible, setShareModalVisible] = useState(false);
  const [barcodeModalVisible, setBarcodeModalVisible] = useState(false);
  const [securityQrVisible, setSecurityQrVisible] = useState(false);
  const [fullImageModalVisible, setFullImageModalVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shareHours, setShareHours] = useState(24);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  // Kept in state while this screen is open so the link can be revoked.
  // The revoke secret is never put in the shared URL.
  const [shareLink, setShareLink] = useState<{
    token: string;
    expiresAt: string;
    revokeSecret: string;
    url: string;
  } | null>(null);

  useEffect(() => {
    if (!getCard(id ?? '') && id) {
      AsyncStorage.getItem('@nascard:cards').then((raw) => {
        if (raw) {
          try {
            const list: Card[] = JSON.parse(raw);
            const found = list.find((c) => c.id === id);
            if (found) setLocalCard(found);
          } catch {}
        }
      });
    }
  }, [id, getCard]);

  const topPad = Platform.OS === 'web' ? 67 : insets.top;
  const bottomPad = Platform.OS === 'web' ? 34 : insets.bottom;

  if (!card) {
    return (
      <View style={[styles.notFound, { backgroundColor: colors.background }]}>
        <Ionicons name="alert-circle-outline" size={48} color={colors.mutedForeground} />
        <Text style={[styles.notFoundText, { color: colors.mutedForeground }]}>Card not found</Text>
        <TouchableOpacity onPress={() => router.back()}>
          <Text style={[styles.backLink, { color: colors.primary }]}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const status = getExpiryStatus(card.expiryDate);
  const days = getDaysUntilExpiry(card.expiryDate);
  const expiryColor =
    status === 'expired' ? colors.expired : status === 'expiring' ? colors.warning : colors.verified;

  const images = [card.frontImageUri, card.backImageUri].filter(Boolean) as string[];
  // Organization passes carry a static verificationToken (also stored as
  // barcodeValue by the server). It is a live credential: never render
  // it as a barcode/QR or plain text, and never export it in a slip.
  const isOrgPass = Boolean(card.orgId);
  const hasVerificationCredential = Boolean(card.orgId && card.verificationToken);
  const barcodeIsSecret = Boolean(
    isOrgPass || (card.verificationToken && card.barcodeValue === card.verificationToken),
  );

  // Minimal payload only: no image URIs, no notes, no barcode value.
  const sharePayload: SharedCardPayload = {
    v: 2,
    title: card.title,
    nameOnCard: card.nameOnCard,
    idNumber: card.idNumber,
    expiryDate: card.expiryDate,
    cardType: card.cardType,
    sharedAt: Date.now(),
  };

  const handleShare = async () => {
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setShareError(null);
    setShareModalVisible(true);
  };

  const handleCreateShareLink = async () => {
    if (shareBusy) return;
    setShareBusy(true);
    setShareError(null);
    try {
      const created = await createShareLink(sharePayload, shareHours, accessToken);
      if (!created?.token || !created?.revokeSecret) {
        throw new Error('The server did not return a share link. Nothing was shared.');
      }
      setShareLink({
        token: created.token,
        expiresAt: created.expiresAt,
        revokeSecret: created.revokeSecret,
        url: buildShareUrl(created.token),
      });
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e: any) {
      // No offline/permanent fallback: if the server cannot create an
      // expiring link, nothing is shared.
      setShareError(e?.message || 'Could not create a share link. Nothing was shared — check your connection and try again.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleRevokeShareLink = async () => {
    if (!shareLink || shareBusy) return;
    setShareBusy(true);
    setShareError(null);
    try {
      await revokeShareLink(shareLink.token, shareLink.revokeSecret, accessToken);
      setShareLink(null);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showCustomAlert('Link Revoked', 'That share link no longer works.', [{ text: 'OK' }], { type: 'success', icon: 'checkmark-circle' });
    } catch (e: any) {
      setShareError(e?.message || 'Could not revoke the link. It may still work until it expires — try again.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleShareLinkNative = async () => {
    if (!shareLink) return;
    try {
      const { Share } = await import('react-native');
      await Share.share({
        title: `Share ${card.title}`,
        message: `${card.title} on nascard (link expires ${new Date(shareLink.expiresAt).toLocaleString()}): ${shareLink.url}`,
      });
    } catch {
      // Share sheet dismissed — the link stays visible in the modal.
    }
  };

  const handleCopyLink = async () => {
    if (!shareLink) return;
    try {
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(shareLink.url);
      } else {
        const Clipboard = await import('expo-clipboard');
        await Clipboard.setStringAsync(shareLink.url);
      }
    } catch {
      // fallback: link is shown in the modal so user can copy manually
      return;
    }
    setCopied(true);
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleDelete = () => {
    showCustomAlert(
      'Delete Card',
      `Remove "${card.title}" from nascard? This cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            await deleteCard(card.id);
            router.back();
          },
        },
      ],
      { type: 'error', icon: 'trash' },
    );
  };

  const handleExportSlip = async () => {
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      // pauseAppLock(120000);

      const lines = [
        `╔════════════════════════════════════════╗`,
        `║        NASCARD DIGITAL PASS SLIP       ║`,
        `╚════════════════════════════════════════╝`,
        ``,
        `TITLE:        ${card.title}`,
        card.nameOnCard ? `NAME:         ${card.nameOnCard}` : '',
        card.idNumber ? `ID NUMBER:    ${card.idNumber}` : '',
        card.expiryDate ? `EXPIRY DATE:  ${card.expiryDate}` : '',
        `CATEGORY:     ${card.cardType.toUpperCase()}`,
        card.barcodeValue && !barcodeIsSecret ? `BARCODE:      ${card.barcodeValue} (${card.barcodeFormat?.toUpperCase()})` : '',
        card.notes ? `NOTES:        ${card.notes}` : '',
        ``,
        `STATUS:       ${(card.status || 'active').toUpperCase()}`,
        `TIMESTAMP:    ${new Date().toLocaleString()}`,
        isOrgPass
          ? 'VERIFICATION: Show the live signed QR in the nascard app at check-in (this slip alone does not grant access).'
          : '',
      ].filter(Boolean).join('\n');

      if (Platform.OS === 'web') {
        const Clipboard = await import('expo-clipboard');
        await Clipboard.setStringAsync(lines);
        showCustomAlert('Slip Copied', 'Pass slip details copied to clipboard, ready to paste or print.', [{ text: 'OK' }], { type: 'success', icon: 'clipboard' });
      } else {
        const { Share } = await import('react-native');
        await Share.share({
          title: `${card.title} - Pass Slip`,
          message: lines,
        });
      }
    } catch (e) {
      console.warn('Export slip failed:', e);
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      {/* Header */}
      <View style={[styles.header, { paddingTop: topPad + 8 }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.iconBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]} numberOfLines={1}>
          {card.title}
        </Text>
        <TouchableOpacity
          onPress={async () => {
            await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            await togglePinCard(card.id);
          }}
          style={styles.iconBtn}
        >
          <Ionicons
            name={card.isPinned ? 'pin' : 'pin-outline'}
            size={22}
            color={card.isPinned ? '#F59E0B' : colors.foreground}
          />
        </TouchableOpacity>
        <TouchableOpacity onPress={() => router.push({ pathname: '/edit-card', params: { id: card.id } })} style={styles.iconBtn}>
          <Ionicons name="create-outline" size={22} color={colors.primary} />
        </TouchableOpacity>
        <TouchableOpacity onPress={handleDelete} style={styles.iconBtn}>
          <Ionicons name="trash-outline" size={22} color={colors.expired} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.scroll,
          { paddingBottom: Platform.OS === 'web' ? 34 + 24 : bottomPad + 24 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {/* 3D Digital Card Pass */}
        <View style={{ alignItems: 'center', marginVertical: 12 }}>
          <WalletCard3D card={card} onPress={() => (isOrgPass ? setSecurityQrVisible(true) : setBarcodeModalVisible(true))} />
        </View>

        {/* Full Photo Viewer Trigger */}
        {images.length > 0 && (
          <TouchableOpacity
            style={[styles.fullPhotoBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            onPress={() => setFullImageModalVisible(true)}
            activeOpacity={0.8}
          >
            <Ionicons name="images-outline" size={18} color={colors.primary} />
            <Text style={[styles.fullPhotoBtnText, { color: colors.foreground }]}>
              View Document Photo ({images.length})
            </Text>
            <Ionicons name="chevron-forward" size={14} color={colors.mutedForeground} />
          </TouchableOpacity>
        )}

        {/* Card info */}
        <View style={[styles.infoCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.typeRow}>
            <CardTypeIcon cardType={card.cardType} size={36} />
            <View style={styles.typeInfo}>
              <Text style={[styles.typeLabel, { color: colors.mutedForeground }]}>
                {card.orgName ? card.orgName : CARD_TYPE_LABELS[card.cardType]}
              </Text>
              <Text style={[styles.profileLabel, { color: card.primaryColor || colors.foreground }]}>
                {card.isPartnerIssued ? 'Official Partner Pass' : PROFILE_LABELS[card.profileId]}
              </Text>
            </View>
            {card.isPartnerIssued && (
              <View style={[styles.verifiedBadge, { backgroundColor: (card.primaryColor || colors.verified) + '22' }]}>
                <Ionicons name="shield-checkmark" size={12} color={card.primaryColor || colors.verified} />
                <Text style={[styles.verifiedText, { color: card.primaryColor || colors.verified }]}>Verified Pass</Text>
              </View>
            )}
          </View>

          <View style={[styles.divider, { backgroundColor: colors.border }]} />

          {card.nameOnCard ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Name on card</Text>
              <Text style={[styles.fieldValue, { color: colors.foreground }]}>{card.nameOnCard}</Text>
            </View>
          ) : null}

          {/* Custom Org Fields */}
          {card.customFields
            ? Object.entries(card.customFields)
                .filter(([key]) => !/token|secret|password|pin/i.test(key))
                .map(([key, val]) => (
              <View key={key} style={styles.field}>
                <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>{key}</Text>
                <Text style={[styles.fieldValue, { color: colors.foreground }]}>{String(val)}</Text>
              </View>
            ))
            : null}

          {card.idNumber ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>ID Number</Text>
              <PrivacyField value={card.idNumber} />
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
                <TouchableOpacity
                  onPress={() => router.push({ pathname: '/edit-card', params: { id: card.id } })}
                  style={[styles.quickRenewBtn, { backgroundColor: colors.primary + '18', borderColor: colors.primary + '40' }]}
                  activeOpacity={0.75}
                >
                  <Ionicons name="calendar-outline" size={11} color={colors.primary} />
                  <Text style={[styles.quickRenewText, { color: colors.primary }]}>Update</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {card.notes ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Notes</Text>
              <Text style={[styles.fieldValue, { color: colors.foreground }]}>{card.notes}</Text>
            </View>
          ) : null}
        </View>

        {/* Gate pass QR (org) / Barcode (personal). The static
            verificationToken is never shown here. */}
        {isOrgPass ? (
          <View
            style={[styles.barcodeCard, { backgroundColor: colors.card, borderColor: colors.border }]}
          >
            <View style={styles.barcodeTitleRow}>
              <Text style={[styles.barcodeTitle, { color: colors.mutedForeground }]}>Gate Pass QR</Text>
              <View style={[styles.expandBadge, { backgroundColor: colors.primary + '18' }]}>
                <Ionicons name="shield-checkmark-outline" size={13} color={colors.primary} />
                <Text style={[styles.expandBadgeText, { color: colors.primary }]}>Signed · 60 seconds</Text>
              </View>
            </View>
            {hasVerificationCredential ? (
              <SignedGatePassQR card={card} accessToken={accessToken} active={!securityQrVisible} />
            ) : (
              <Text style={{ color: colors.mutedForeground, fontSize: 13, textAlign: 'center', fontFamily: 'Inter_400Regular', lineHeight: 19 }}>
                This pass has no server verification credential on this device, so no gate QR
                can be shown. Re-claim the pass from your organization invite.
              </Text>
            )}
          </View>
        ) : card.barcodeValue && !barcodeIsSecret ? (
          <TouchableOpacity
            onPress={async () => {
              await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              setBarcodeModalVisible(true);
            }}
            activeOpacity={0.85}
            style={[styles.barcodeCard, { backgroundColor: colors.card, borderColor: colors.border }]}
          >
            <View style={styles.barcodeTitleRow}>
              <Text style={[styles.barcodeTitle, { color: colors.mutedForeground }]}>Barcode</Text>
              <View style={[styles.expandBadge, { backgroundColor: colors.primary + '18' }]}>
                <Ionicons name="expand-outline" size={13} color={colors.primary} />
                <Text style={[styles.expandBadgeText, { color: colors.primary }]}>Show full screen</Text>
              </View>
            </View>
            <View style={[styles.barcodeWrap, { backgroundColor: '#fff' }]}>
              <BarcodeDisplay
                value={card.barcodeValue}
                format={card.barcodeFormat ?? 'qr'}
                size={160}
                color="#111"
                backgroundColor="#ffffff"
              />
            </View>
            <Text style={[styles.barcodeValueText, { color: colors.mutedForeground }]}>
              {card.barcodeValue}
            </Text>
          </TouchableOpacity>
        ) : null}

        {/* Action buttons — unified, no duplication */}
        <View style={styles.actionRow}>
          <TouchableOpacity
            onPress={async () => {
              await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
              if (isOrgPass) setSecurityQrVisible(true);
              else if (card.barcodeValue && !barcodeIsSecret) setBarcodeModalVisible(true);
            }}
            disabled={!isOrgPass && !(card.barcodeValue && !barcodeIsSecret)}
            accessibilityLabel={isOrgPass ? 'Show gate pass QR code' : 'Show card barcode'}
            accessibilityRole="button"
            accessibilityState={{ disabled: !isOrgPass && !(card.barcodeValue && !barcodeIsSecret) }}
            style={[
              styles.verifyBtn,
              {
                backgroundColor: colors.primary,
                opacity: !isOrgPass && !(card.barcodeValue && !barcodeIsSecret) ? 0.5 : 1,
              },
            ]}
            activeOpacity={0.85}
          >
            <Ionicons name="shield-checkmark" size={20} color={colors.primaryForeground} />
            <Text style={[styles.verifyBtnText, { color: colors.primaryForeground }]}>
              {isOrgPass ? 'Show Gate Pass QR 🛡️' : 'Show Card Barcode'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={handleShare}
            style={[styles.shareBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            activeOpacity={0.85}
          >
            <Ionicons name="share-outline" size={20} color={colors.foreground} />
          </TouchableOpacity>
        </View>

        {/* Quick Utility Actions: Digital Wallet Pass, NFC Beam & Print Slip */}
        <View style={styles.quickUtilityRow}>
          {/* Wallet export and NFC presentment are not built yet —
              honest disabled states, never a fake success. */}
          <TouchableOpacity
            disabled
            accessibilityLabel="Add to Wallet, not available yet"
            accessibilityRole="button"
            accessibilityState={{ disabled: true }}
            style={[styles.utilityBtn, { backgroundColor: colors.card, borderColor: colors.border, opacity: 0.5 }]}
          >
            <Ionicons name="wallet-outline" size={16} color={colors.mutedForeground} />
            <Text style={[styles.utilityBtnText, { color: colors.mutedForeground }]}>Wallet</Text>
          </TouchableOpacity>

          <TouchableOpacity
            disabled
            accessibilityLabel="NFC Beam, not available yet"
            accessibilityRole="button"
            accessibilityState={{ disabled: true }}
            style={[styles.utilityBtn, { backgroundColor: colors.card, borderColor: colors.border, opacity: 0.5 }]}
          >
            <Ionicons name="radio-outline" size={16} color={colors.mutedForeground} />
            <Text style={[styles.utilityBtnText, { color: colors.mutedForeground }]}>NFC Beam</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={handleExportSlip}
            style={[styles.utilityBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            activeOpacity={0.8}
          >
            <Ionicons name="print-outline" size={16} color="#EC4899" />
            <Text style={[styles.utilityBtnText, { color: colors.foreground }]}>Print Slip</Text>
          </TouchableOpacity>
        </View>

        <Text style={[styles.verifyHint, { color: colors.mutedForeground }]}>
          {isOrgPass
            ? 'Show the live signed QR code to guards · It expires in 60 seconds and refreshes automatically · Screenshots will not work'
            : 'Apple/Google Wallet export and NFC presentment are not available yet.'}
        </Text>
        {isOrgPass ? (
          <Text style={[styles.verifyHint, { color: colors.mutedForeground }]}>
            Apple/Google Wallet export and NFC presentment are not available yet.
          </Text>
        ) : null}
      </ScrollView>

      {/* Barcode full-screen modal */}
      {card.barcodeValue && !barcodeIsSecret ? (
        <BarcodeModal
          visible={barcodeModalVisible}
          onClose={() => setBarcodeModalVisible(false)}
          value={card.barcodeValue}
          format={card.barcodeFormat ?? 'qr'}
          cardTitle={card.title}
        />
      ) : null}

      {/* Full-screen signed gate-pass QR (no static fallback) */}
      <Modal
        visible={securityQrVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setSecurityQrVisible(false)}
      >
        <TouchableOpacity
          style={styles.modalBackdrop}
          activeOpacity={1}
          onPress={() => setSecurityQrVisible(false)}
        />
        <View style={[styles.modalSheet, { backgroundColor: colors.card, paddingBottom: bottomPad + 24 }]}>
          <View style={[styles.modalHandle, { backgroundColor: colors.border }]} />
          <Text style={[styles.modalTitle, { color: colors.foreground }]}>Gate Pass QR</Text>
          <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
            Show this live code at check-in. It is signed by the server, expires in 60
            seconds, and refreshes automatically.
          </Text>
          {securityQrVisible && hasVerificationCredential ? (
            <SignedGatePassQR card={card} accessToken={accessToken} size={220} />
          ) : (
            <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
              This pass has no server verification credential on this device, so no gate QR
              can be shown. Re-claim the pass from your organization invite.
            </Text>
          )}
          <TouchableOpacity onPress={() => setSecurityQrVisible(false)} style={styles.dismissBtn}>
            <Text style={[styles.dismissText, { color: colors.mutedForeground }]}>Done</Text>
          </TouchableOpacity>
        </View>
      </Modal>

      {/* Share modal */}
      <Modal
        visible={shareModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setShareModalVisible(false)}
      >
        <TouchableOpacity
          style={styles.modalBackdrop}
          activeOpacity={1}
          onPress={() => setShareModalVisible(false)}
        />
        <View style={[styles.modalSheet, { backgroundColor: colors.card, paddingBottom: bottomPad + 24 }]}>
          <View style={[styles.modalHandle, { backgroundColor: colors.border }]} />

          <Text style={[styles.modalTitle, { color: colors.foreground }]}>Share Card</Text>
          <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
            Creates an expiring link on the nascard server. Anyone with the link can view this
            card's name, ID number and expiry until it expires or you revoke it. No images or
            notes are shared.
          </Text>

          {shareError ? (
            <Text style={{ color: colors.expired, fontSize: 13, fontFamily: 'Inter_500Medium', textAlign: 'center' }}>
              {shareError}
            </Text>
          ) : null}

          {!shareLink ? (
            <>
              <View style={{ flexDirection: 'row', gap: 8, justifyContent: 'center' }}>
                {SHARE_EXPIRY_OPTIONS.map((opt) => (
                  <TouchableOpacity
                    key={opt.hours}
                    onPress={() => setShareHours(opt.hours)}
                    accessibilityLabel={`Link expires in ${opt.label}`}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: shareHours === opt.hours }}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: shareHours === opt.hours ? colors.primary : colors.border,
                      backgroundColor: shareHours === opt.hours ? colors.primary : colors.background,
                    }}
                  >
                    <Text style={{
                      fontSize: 13,
                      fontFamily: 'Inter_600SemiBold',
                      color: shareHours === opt.hours ? colors.primaryForeground : colors.foreground,
                    }}>
                      {opt.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
              <TouchableOpacity
                onPress={handleCreateShareLink}
                disabled={shareBusy}
                accessibilityLabel="Create expiring share link"
                accessibilityRole="button"
                style={[styles.copyBtn, { backgroundColor: colors.primary, opacity: shareBusy ? 0.6 : 1 }]}
                activeOpacity={0.85}
              >
                <Ionicons name="link-outline" size={18} color={colors.primaryForeground} />
                <Text style={[styles.copyBtnText, { color: colors.primaryForeground }]}>
                  {shareBusy ? 'Creating…' : 'Create Share Link'}
                </Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
                Expires {new Date(shareLink.expiresAt).toLocaleString()}
              </Text>
              {/* QR code of the share URL */}
              <View style={[styles.shareQrWrap, { borderColor: colors.border }]}>
                <QRCode
                  value={shareLink.url}
                  size={180}
                  color={colors.foreground}
                  backgroundColor={colors.card}
                />
              </View>

              {/* Link row */}
              <View style={[styles.linkRow, { backgroundColor: colors.background, borderColor: colors.border }]}>
                <Text
                  style={[styles.linkText, { color: colors.mutedForeground }]}
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
                  {shareLink.url}
                </Text>
              </View>

              <TouchableOpacity
                onPress={handleCopyLink}
                accessibilityLabel="Copy share link"
                accessibilityRole="button"
                style={[
                  styles.copyBtn,
                  { backgroundColor: copied ? colors.verified : colors.primary },
                ]}
                activeOpacity={0.85}
              >
                <Ionicons
                  name={copied ? 'checkmark' : 'copy-outline'}
                  size={18}
                  color={copied ? '#fff' : colors.primaryForeground}
                />
                <Text style={[styles.copyBtnText, { color: copied ? '#fff' : colors.primaryForeground }]}>
                  {copied ? 'Copied!' : 'Copy Link'}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={handleShareLinkNative}
                accessibilityLabel="Share link with another app"
                accessibilityRole="button"
                style={[styles.copyBtn, { backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border }]}
                activeOpacity={0.85}
              >
                <Ionicons name="share-outline" size={18} color={colors.foreground} />
                <Text style={[styles.copyBtnText, { color: colors.foreground }]}>Share…</Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={handleRevokeShareLink}
                disabled={shareBusy}
                accessibilityLabel="Revoke this share link"
                accessibilityRole="button"
                style={[styles.copyBtn, { backgroundColor: colors.expired, opacity: shareBusy ? 0.6 : 1 }]}
                activeOpacity={0.85}
              >
                <Ionicons name="ban-outline" size={18} color="#fff" />
                <Text style={[styles.copyBtnText, { color: '#fff' }]}>
                  {shareBusy ? 'Revoking…' : 'Revoke Link'}
                </Text>
              </TouchableOpacity>
            </>
          )}

          <TouchableOpacity onPress={() => setShareModalVisible(false)} style={styles.dismissBtn}>
            <Text style={[styles.dismissText, { color: colors.mutedForeground }]}>Dismiss</Text>
          </TouchableOpacity>
        </View>
      </Modal>

      {/* Full Document / Selfie Image Modal */}
      <Modal
        visible={fullImageModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setFullImageModalVisible(false)}
      >
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.95)', justifyContent: 'center', alignItems: 'center', padding: 20 }}>
          <TouchableOpacity
            style={{ position: 'absolute', top: topPad + 12, right: 20, zIndex: 10, padding: 8 }}
            onPress={() => setFullImageModalVisible(false)}
          >
            <Ionicons name="close-circle" size={32} color="#FFFFFF" />
          </TouchableOpacity>

          <View style={{ marginBottom: 16, backgroundColor: 'rgba(255,255,255,0.12)', paddingHorizontal: 16, paddingVertical: 6, borderRadius: 20 }}>
            <Text style={{ color: '#38BDF8', fontSize: 13, fontFamily: 'Inter_600SemiBold', letterSpacing: 0.5 }}>
              {imageIndex === 0 ? 'FRONT OF PASS' : 'BACK OF PASS'}
            </Text>
          </View>

          {images[imageIndex] ? (
            <View style={{ width: width - 36, aspectRatio: 1.585, borderRadius: 16, overflow: 'hidden', borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.25)', backgroundColor: '#0A0A0A' }}>
              <Image
                source={{ uri: images[imageIndex] }}
                style={{ width: '100%', height: '100%' }}
                contentFit="contain"
              />
            </View>
          ) : null}

          {images.length > 1 && (
            <View style={{ flexDirection: 'row', gap: 12, marginTop: 24 }}>
              {images.map((img, i) => (
                <TouchableOpacity
                  key={i}
                  onPress={() => setImageIndex(i)}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: 20,
                    paddingVertical: 10,
                    borderRadius: 22,
                    backgroundColor: i === imageIndex ? '#38BDF8' : 'rgba(255,255,255,0.15)',
                  }}
                >
                  <Ionicons name="card-outline" size={16} color={i === imageIndex ? '#000000' : '#FFFFFF'} />
                  <Text style={{ color: i === imageIndex ? '#000000' : '#FFFFFF', fontSize: 14, fontFamily: 'Inter_600SemiBold' }}>
                    {i === 0 ? 'Front Side' : 'Back Side'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  fullPhotoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    gap: 10,
  },
  fullPhotoBtnText: {
    flex: 1,
    fontSize: 14,
    fontFamily: 'Inter_600SemiBold',
  },
  notFound: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  notFoundText: { fontSize: 16, fontFamily: 'Inter_400Regular' },
  backLink: { fontSize: 15, fontFamily: 'Inter_500Medium' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  iconBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, fontSize: 17, fontFamily: 'Inter_600SemiBold', textAlign: 'center' },
  scroll: { paddingHorizontal: 20, gap: 14 },
  carouselWrap: { position: 'relative' },
  cardImage: {
    height: (width - 40) / 1.585,
    borderRadius: 14,
  },
  imageDots: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
    marginTop: 10,
  },
  imageDot: { width: 6, height: 6, borderRadius: 3 },
  imageLabel: {
    position: 'absolute',
    bottom: 18,
    right: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  imageLabelText: { fontSize: 12, fontFamily: 'Inter_500Medium' },
  noImageCard: {
    height: 140,
    borderRadius: 14,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  noImageText: { fontSize: 14, fontFamily: 'Inter_400Regular' },
  infoCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  typeRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  typeInfo: { flex: 1 },
  typeLabel: { fontSize: 12, fontFamily: 'Inter_500Medium' },
  profileLabel: { fontSize: 15, fontFamily: 'Inter_600SemiBold', marginTop: 2 },
  verifiedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 10,
  },
  verifiedText: { fontSize: 11, fontFamily: 'Inter_600SemiBold' },
  divider: { height: 1 },
  field: { gap: 2 },
  fieldLabel: { fontSize: 11, fontFamily: 'Inter_500Medium', textTransform: 'uppercase', letterSpacing: 0.6 },
  fieldValue: { fontSize: 16, fontFamily: 'Inter_500Medium' },
  expiryRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  expiryChip: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  expiryChipText: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  quickRenewBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
    marginLeft: 'auto',
  },
  quickRenewText: { fontSize: 11, fontFamily: 'Inter_600SemiBold' },
  barcodeCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 20,
    alignItems: 'center',
    gap: 12,
  },
  barcodeTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
  },
  barcodeTitle: {
    fontSize: 11,
    fontFamily: 'Inter_600SemiBold',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
  },
  expandBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  expandBadgeText: { fontSize: 11, fontFamily: 'Inter_500Medium' },
  barcodeWrap: { padding: 16, borderRadius: 12 },
  barcodeValueText: { fontSize: 13, fontFamily: 'Inter_400Regular', letterSpacing: 1.5 },
  actionRow: { flexDirection: 'row', gap: 10 },
  verifyBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 54,
    borderRadius: 27,
  },
  verifyBtnText: { fontSize: 16, fontFamily: 'Inter_600SemiBold' },
  shareBtn: {
    width: 54,
    height: 54,
    borderRadius: 27,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickUtilityRow: {
    flexDirection: 'row',
    gap: 12,
  },
  utilityBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderRadius: 14,
    borderWidth: 1,
  },
  utilityBtnText: {
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
  },
  verifyHint: { fontSize: 12, fontFamily: 'Inter_400Regular', textAlign: 'center' },
  // Modal
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  modalSheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 24,
    paddingTop: 12,
    alignItems: 'center',
    gap: 14,
  },
  modalHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    marginBottom: 8,
  },
  modalTitle: { fontSize: 20, fontFamily: 'Inter_700Bold' },
  modalSub: { fontSize: 13, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 19 },
  shareQrWrap: {
    padding: 16,
    borderRadius: 16,
    borderWidth: 1,
  },
  linkRow: {
    width: '100%',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  linkText: { fontSize: 13, fontFamily: 'Inter_400Regular' },
  copyBtn: {
    width: '100%',
    height: 50,
    borderRadius: 25,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  copyBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold' },
  dismissBtn: { paddingVertical: 4 },
  dismissText: { fontSize: 14, fontFamily: 'Inter_500Medium' },
});
