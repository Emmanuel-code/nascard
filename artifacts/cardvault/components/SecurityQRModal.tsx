import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import type { Card } from '@/types/card';
import { API_BASE_URL } from '@/lib/shareLinks';
import { useAuth } from '@/contexts/AuthContext';

interface SecurityQRModalProps {
  card: Card | null;
  visible: boolean;
  onClose: () => void;
}

// Signed rolling tokens are re-fetched every 45s. The countdown shown is
// derived from the server-provided expiry when present, otherwise from the
// 45s refresh cycle — never invented.
const REFRESH_MS = 45000;

type QrStatus = 'loading' | 'signed' | 'unsigned';

export function SecurityQRModal({ card, visible, onClose }: SecurityQRModalProps) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const accessToken = useAuth()?.accessToken ?? null;
  const [status, setStatus] = useState<QrStatus>('loading');
  const [signedToken, setSignedToken] = useState<string | null>(null);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  const [nextRefreshMs, setNextRefreshMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  // Holographic security sweep animation
  const sweepAnim = useRef(new Animated.Value(0)).current;
  const pulseBadge = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (!visible) return;
    const sweepLoop = Animated.loop(
      Animated.timing(sweepAnim, {
        toValue: 1,
        duration: 2400,
        easing: Easing.linear,
        useNativeDriver: true,
      })
    );
    const pulseLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseBadge, { toValue: 1.08, duration: 800, useNativeDriver: true }),
        Animated.timing(pulseBadge, { toValue: 1, duration: 800, useNativeDriver: true }),
      ])
    );
    sweepLoop.start();
    pulseLoop.start();
    return () => {
      sweepLoop.stop();
      pulseLoop.stop();
    };
  }, [visible, sweepAnim, pulseBadge]);

  // Fetch a server-signed rolling token for org passes and refresh it every
  // 45s. Contract: POST /organizations/:id/qr-token
  // { memberId, verificationToken } -> { token, expiresAt }.
  // If the card is not an org pass, has no verification token, or the fetch
  // fails for any reason, fall back to a static unsigned QR that is labelled
  // as such — never presented as verified.
  useEffect(() => {
    if (!visible || !card) return;
    let cancelled = false;

    const orgId = card.orgId;
    const verificationToken = (card as any).verificationToken as string | undefined;
    const memberId = ((card as any).memberId as string | undefined) || card.id;

    if (!orgId || !verificationToken) {
      setStatus('unsigned');
      setSignedToken(null);
      setExpiresAtMs(null);
      setNextRefreshMs(null);
      return;
    }

    async function fetchSignedToken() {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        let res: Response;
        try {
          res = await fetch(
            `${API_BASE_URL}/organizations/${encodeURIComponent(orgId!)}/qr-token`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
              },
              body: JSON.stringify({ memberId, verificationToken }),
              signal: controller.signal,
            },
          );
        } finally {
          clearTimeout(timer);
        }
        const json = await res.json().catch(() => null);
        const token = json?.token || json?.qrToken || json?.signedToken;
        if (!res.ok || !token || typeof token !== 'string') {
          throw new Error(json?.error || 'Signed QR token was not issued.');
        }
        if (cancelled) return;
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
                : null;
        setSignedToken(token);
        setExpiresAtMs(expiryMs && !isNaN(expiryMs) ? expiryMs : null);
        setNextRefreshMs(Date.now() + REFRESH_MS);
        setStatus('signed');
      } catch (err) {
        if (cancelled) return;
        console.warn('[SecurityQRModal] Signed QR token fetch failed:', err);
        setSignedToken(null);
        setExpiresAtMs(null);
        setNextRefreshMs(null);
        setStatus('unsigned');
      }
    }

    setStatus('loading');
    setSignedToken(null);
    fetchSignedToken();
    const refresh = setInterval(() => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      fetchSignedToken();
    }, REFRESH_MS);

    return () => {
      cancelled = true;
      clearInterval(refresh);
    };
  }, [visible, card, accessToken]);

  // 1s tick for the live clock and honest countdown.
  useEffect(() => {
    if (!visible || !card) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [visible, card]);

  if (!card) return null;

  const isSigned = status === 'signed' && !!signedToken;
  // Static fallback payload: NOT signed or encrypted, plain JSON, no expiry.
  // It must never be presented as proof of identity; venues should check it
  // against their member list.
  const unsignedPayload = JSON.stringify({
    v: 'nascard_static_unsigned_v1',
    cid: card.id,
    cardId: card.id,
    type: card.cardType,
    orgId: card.orgId || '',
    org: card.orgName || card.title,
    displayName: card.nameOnCard || card.title,
    ref: card.idNumber ? `***${card.idNumber.slice(-4)}` : '',
  });
  const qrPayload = isSigned ? (signedToken as string) : unsignedPayload;

  const countdownTargetMs = isSigned ? (expiresAtMs ?? nextRefreshMs) : null;
  const timeLeft = countdownTargetMs
    ? Math.max(0, Math.ceil((countdownTargetMs - nowMs) / 1000))
    : 0;
  const progressPercent = isSigned
    ? Math.max(0, Math.min(100, (timeLeft / (REFRESH_MS / 1000)) * 100))
    : 0;
  const liveTime = new Date(nowMs);
  const topPad = Platform.OS === 'web' ? 20 : insets.top;
  const sweepTranslateX = sweepAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [-250, 250],
  });

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={[styles.modalBox, { backgroundColor: colors.card, paddingTop: topPad + 12 }]}>
          {/* Header */}
          <View style={styles.header}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={[styles.badgeIcon, { backgroundColor: colors.primary + '1F' }]}>
                <Ionicons name="shield-checkmark" size={18} color={colors.primary} />
              </View>
              <View>
                <Text style={[styles.modalTitle, { color: colors.foreground }]}>Card QR Code</Text>
                <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
                  {status === 'loading'
                    ? 'Requesting a signed QR from the server…'
                    : isSigned
                      ? 'Server-signed · refreshes every 45 seconds'
                      : 'Unsigned QR · not verified'}
                </Text>
              </View>
            </View>

            <TouchableOpacity
              onPress={onClose}
              style={styles.closeBtn}
              accessibilityLabel="Close QR code"
              accessibilityRole="button"
            >
              <Ionicons name="close" size={22} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          {/* Live clock banner (visual freshness cue only) */}
          <View style={[styles.liveBadgeRow, { backgroundColor: colors.primary + '14', borderColor: colors.primary + '35' }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Animated.View style={[styles.pulseDot, { transform: [{ scale: pulseBadge }] }]} />
              <Text style={[styles.liveBadgeText, { color: colors.primary }]}>
                {isSigned
                  ? 'SIGNED — SHOW AT CHECK-IN'
                  : status === 'loading'
                    ? 'LOADING SIGNED QR…'
                    : 'UNSIGNED — NOT VERIFIED'}
              </Text>
            </View>
            <Text style={[styles.liveClockText, { color: colors.foreground }]}>
              {liveTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </Text>
          </View>

          {/* QR Display Frame with Holographic Security Sweep */}
          <View style={[styles.qrContainer, { backgroundColor: '#FFFFFF', borderColor: colors.border }]}>
            {status === 'loading' ? (
              <View style={{ width: 210, height: 210, alignItems: 'center', justifyContent: 'center', padding: 16 }}>
                <Text style={{ color: '#0F172A', fontSize: 13, textAlign: 'center' }}>
                  Requesting a signed QR from the server…
                </Text>
              </View>
            ) : (
              <QRCode value={qrPayload} size={210} color="#0F172A" backgroundColor="#FFFFFF" />
            )}
            <View style={styles.logoWatermark}>
              <Ionicons name="shield-checkmark" size={20} color={colors.primary} />
            </View>

            {/* Dynamic Holographic Sweep Beam */}
            <Animated.View
              pointerEvents="none"
              style={[
                styles.holographicBeam,
                { transform: [{ translateX: sweepTranslateX }, { rotate: '25deg' }] },
              ]}
            />
          </View>

          {/* Countdown only for a signed token: to its server expiry when
              provided, otherwise to the next 45s refresh. */}
          {isSigned ? (
            <View style={styles.timerSection}>
              <View style={styles.timerRow}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Ionicons name="timer-outline" size={16} color={colors.primary} />
                  <Text style={[styles.timerLabel, { color: colors.foreground }]}>
                    {expiresAtMs ? 'Signed QR expires in' : 'QR refreshes in'}
                  </Text>
                </View>
                <Text style={[styles.timerValue, { color: colors.primary }]}>{timeLeft}s</Text>
              </View>

              <View style={[styles.progressTrack, { backgroundColor: colors.muted }]}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      width: `${progressPercent}%`,
                      backgroundColor: timeLeft < 10 ? '#EF4444' : colors.primary,
                    },
                  ]}
                />
              </View>
            </View>
          ) : null}

          {/* Security Features List */}
          <View style={[styles.infoBox, { backgroundColor: colors.background, borderColor: colors.border }]}>
            {isSigned ? (
              <>
                <View style={styles.infoRow}>
                  <Ionicons name="shield-checkmark" size={14} color="#10B981" />
                  <Text style={[styles.infoText, { color: colors.mutedForeground }]}>
                    Signed by the nascard server for this pass and refreshed every 45 seconds
                  </Text>
                </View>
                <View style={styles.infoRow}>
                  <Ionicons name="refresh-circle" size={14} color={colors.primary} />
                  <Text style={[styles.infoText, { color: colors.mutedForeground }]}>
                    Screenshots expire — show this live screen at check-in
                  </Text>
                </View>
              </>
            ) : (
              <>
                <View style={styles.infoRow}>
                  <Ionicons name="alert-circle" size={14} color="#EF4444" />
                  <Text style={[styles.infoText, { color: colors.mutedForeground }]}>
                    {status === 'loading'
                      ? 'Waiting for a signed QR from the server. Until it arrives this QR is unsigned and not verified.'
                      : 'This is a static unsigned QR. It is not verified, does not prove membership, and gate scanners will reject it. Reconnect and reopen to get a signed QR.'}
                  </Text>
                </View>
                <View style={styles.infoRow}>
                  <Ionicons name="lock-closed" size={14} color={colors.primary} />
                  <Text style={[styles.infoText, { color: colors.mutedForeground }]}>
                    Only the card name and last 4 ID digits are in this QR. Venues should check it against their member list.
                  </Text>
                </View>
              </>
            )}
          </View>

          {/* Done Button */}
          <TouchableOpacity
            style={[styles.doneBtn, { backgroundColor: colors.primary }]}
            onPress={onClose}
            accessibilityLabel="Done, close QR code"
            accessibilityRole="button"
          >
            <Text style={[styles.doneBtnText, { color: colors.primaryForeground }]}>Done</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    justifyContent: 'flex-end',
  },
  modalBox: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingBottom: 36,
    gap: 18,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  badgeIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  modalSub: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 1 },
  liveBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
  },
  pulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#10B981',
  },
  liveBadgeText: {
    fontSize: 10,
    fontFamily: 'Inter_700Bold',
    letterSpacing: 0.8,
  },
  liveClockText: {
    fontSize: 11,
    fontFamily: 'Inter_600SemiBold',
    letterSpacing: 0.5,
  },
  qrContainer: {
    alignSelf: 'center',
    padding: 18,
    borderRadius: 20,
    borderWidth: 1,
    position: 'relative',
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 10,
    elevation: 4,
  },
  holographicBeam: {
    position: 'absolute',
    top: -60,
    bottom: -60,
    width: 44,
    backgroundColor: 'rgba(255, 255, 255, 0.42)',
    shadowColor: '#FFFFFF',
    shadowOpacity: 0.6,
    shadowRadius: 14,
  },
  logoWatermark: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    marginTop: -16,
    marginLeft: -16,
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
    elevation: 3,
  },
  timerSection: { gap: 8 },
  timerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  timerLabel: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  timerValue: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  progressTrack: { height: 6, borderRadius: 3, overflow: 'hidden' },
  progressFill: { height: '100%', borderRadius: 3 },
  infoBox: {
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
  },
  infoRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  infoText: { fontSize: 12, fontFamily: 'Inter_400Regular' },
  doneBtn: {
    height: 50,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneBtnText: { fontSize: 16, fontFamily: 'Inter_700Bold' },
});
