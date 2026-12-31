import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PRO_PRICE_ANNUAL_GHS, PRO_PRICE_MONTHLY_GHS, usePro } from '@/contexts/ProContext';
import { useProfile } from '@/contexts/ProfileContext';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';

const FEATURE_PILLARS = [
  {
    icon: 'shield-checkmark',
    title: 'PIN / Biometric Lock — Free',
    sub: 'Included free for everyone. You do not need Pro for the lock; cards are stored on this device.',
  },
  {
    icon: 'cube',
    title: 'Unlimited Cards',
    sub: 'Store IDs, loyalty, medical & work passes beyond the 5-card free limit.',
  },
  {
    icon: 'scan',
    title: 'On-Device Card Scanning — Free',
    sub: 'Included free for everyone. Scanning reads text on your phone; always check the fields before saving. Optional cloud AI is only used with your consent.',
  },
];

interface PlanOption {
  id: 'annual' | 'monthly';
  title: string;
  sub: string;
  amountGhs: number;
  priceDisplay: string;
  period: string;
  badge?: string;
}

// Price table: see ProContext.tsx — Pro is GH₵19/month
// (annual = GH₵228/year, i.e. GH₵19/month billed yearly).
const PRO_PLANS: PlanOption[] = [
  {
    id: 'monthly',
    title: 'Monthly Plan',
    sub: 'GH₵19 for one month of Pro',
    amountGhs: PRO_PRICE_MONTHLY_GHS,
    priceDisplay: 'GH₵ 19',
    period: '/mo',
  },
  {
    id: 'annual',
    title: 'Annual Plan',
    sub: 'GH₵19/month, billed GH₵228 once a year',
    amountGhs: PRO_PRICE_ANNUAL_GHS,
    priceDisplay: 'GH₵ 228',
    period: '/yr',
  },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Props {
  visible: boolean;
  onClose: () => void;
}

export function ProPaywall({ visible, onClose }: Props) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { checkProStatus } = usePro();
  const { profile } = useProfile();
  const { accessToken, user } = useAuth();

  const [selectedPlan, setSelectedPlan] = useState<PlanOption>(PRO_PLANS[0]!);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  // Checkout/restore identity: the email used at purchase. Prefilled from the
  // profile when set; never a hardcoded address.
  const [email, setEmail] = useState(profile.email || '');

  useEffect(() => {
    if (visible && profile.email) setEmail(profile.email);
  }, [visible, profile.email]);

  const validEmail = (): string | null => {
    const trimmed = email.trim().toLowerCase();
    if (!EMAIL_RE.test(trimmed)) {
      setMessage({
        text: 'Enter the email address you want Pro linked to — you will need the same email to restore it.',
        ok: false,
      });
      return null;
    }
    return trimmed;
  };

  const topPad = Platform.OS === 'web' ? 0 : insets.top;

  const handleSubscribe = async () => {
    setLoading(true);
    setMessage(null);
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

      const userEmail = validEmail();
      if (!userEmail) return;

      const apiBase = process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.vercel.app';

      const resp = await fetch(`${apiBase}/api/paystack/pro-checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: userEmail,
          plan: selectedPlan.id,
          // Display amount only — the server must charge its own catalog
          // price for this plan and ignore any client-sent amount.
          amount: selectedPlan.amountGhs,
        }),
      });

      if (resp.ok) {
        const data = await resp.json();
        if (!data.authorizationUrl || !data.reference) {
          // Never invent a reference: Pro can only be verified against the
          // server-issued Paystack reference.
          setMessage({ text: 'Payment gateway did not return a checkout reference. Please try again.', ok: false });
          return;
        }
        onClose();
        router.push({
          pathname: '/org/payment',
          params: {
            authorizationUrl: data.authorizationUrl || '',
            orgId: 'pro_pass',
            reference: data.reference,
            memberName: `CardVault Pro (${selectedPlan.title})`,
            memberEmail: userEmail,
          },
        } as any);
      } else {
        setMessage({ text: 'Failed to initialize payment gateway. Please try again.', ok: false });
      }
    } catch (e) {
      console.warn('[ProPaywall] Checkout error:', e);
      setMessage({ text: 'Network connection issue. Please check your internet connection.', ok: false });
    } finally {
      setLoading(false);
    }
  };

  const handleRestorePurchases = async () => {
    setLoading(true);
    setMessage(null);
    try {
      const userEmail = validEmail();
      if (!userEmail) return;
      // Restore requires signing in with the purchase email (the server
      // checks the account token against it).
      if (!accessToken) {
        setMessage({
          text: 'Sign in with the email you used to buy Pro first, then restore. Pro was not checked.',
          ok: false,
        });
        return;
      }
      if (user?.email && user.email.trim().toLowerCase() !== userEmail) {
        setMessage({
          text: `You are signed in as ${user.email}. Restore needs the signed-in email to be the purchase email.`,
          ok: false,
        });
        return;
      }
      await Haptics.selectionAsync();
      // Restore requires the email used at purchase.
      const isProActive = await checkProStatus(userEmail);
      if (isProActive) {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setMessage({ text: 'Pro Membership restored successfully!', ok: true });
        setTimeout(() => {
          onClose();
        }, 1800);
      } else {
        setMessage({
          text: `No active Pro subscription found for ${userEmail}. Check you entered the email used at purchase.`,
          ok: false,
        });
      }
    } catch {
      setMessage({ text: 'Restore check failed. Please try again.', ok: false });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.root, { backgroundColor: colors.background, paddingTop: topPad + 16 }]}>
        {/* Header */}
        <View style={styles.header}>
          <TouchableOpacity
            onPress={onClose}
            style={styles.closeBtn}
            accessibilityLabel="Close Pro paywall"
            accessibilityRole="button"
          >
            <Ionicons name="close" size={22} color={colors.mutedForeground} />
          </TouchableOpacity>
        </View>

        {/* Paywall Content */}
        <ScrollView
          style={{ flex: 1 }}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
        >
          {/* Crown badge */}
          <View style={[styles.crownBadge, { backgroundColor: colors.primary + '22' }]}>
            <Text style={styles.crownEmoji}>👑</Text>
          </View>

          <Text style={[styles.title, { color: colors.foreground }]}>Unlock CardVault Pro</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            Free holds 5 cards total. Pro removes that limit — the lock and scanner are already free.
          </Text>

          {/* Social Trust Badge */}
          <View style={[styles.trustBadge, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Ionicons name="shield-checkmark" size={14} color={colors.primary} />
            <Text style={[styles.trustText, { color: colors.foreground }]}>
              GH₵19/month · Pro = unlimited cards · Lock & scanning free
            </Text>
          </View>

          {/* Purchase email */}
          <Text style={[styles.emailLabel, { color: colors.mutedForeground }]}>
            EMAIL FOR PRO (USED TO RESTORE)
          </Text>
          <TextInput
            value={email}
            onChangeText={setEmail}
            placeholder="you@example.com"
            placeholderTextColor={colors.mutedForeground}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Email address for Pro subscription"
            style={[
              styles.emailInput,
              { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border },
            ]}
          />

          {/* Billing Tier Switcher */}
          <View style={styles.tierContainer}>
            {PRO_PLANS.map((plan) => {
              const isSelected = selectedPlan.id === plan.id;
              return (
                <TouchableOpacity
                  key={plan.id}
                  accessibilityLabel={`${plan.title}, ${plan.priceDisplay}${plan.period}`}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: isSelected }}
                  activeOpacity={0.88}
                  onPress={() => {
                    Haptics.selectionAsync();
                    setSelectedPlan(plan);
                  }}
                  style={[
                    styles.tierCard,
                    {
                      backgroundColor: colors.card,
                      borderColor: isSelected ? colors.primary : colors.border,
                      borderWidth: isSelected ? 2 : 1,
                    },
                  ]}
                >
                  {plan.badge && (
                    <View style={[styles.saveBadge, { backgroundColor: colors.accent }]}>
                      <Text style={styles.saveBadgeText}>{plan.badge}</Text>
                    </View>
                  )}

                  <View style={styles.tierRadioRow}>
                    <View
                      style={[
                        styles.radioOuter,
                        { borderColor: isSelected ? colors.primary : colors.mutedForeground },
                      ]}
                    >
                      {isSelected && <View style={[styles.radioInner, { backgroundColor: colors.primary }]} />}
                    </View>

                    <View style={{ flex: 1 }}>
                      <Text style={[styles.tierTitle, { color: colors.foreground }]}>{plan.title}</Text>
                      <Text style={[styles.tierSub, { color: colors.mutedForeground }]}>{plan.sub}</Text>
                    </View>

                    <Text style={[styles.tierPrice, { color: isSelected ? colors.primary : colors.foreground }]}>
                      {plan.priceDisplay}
                      <Text style={styles.tierUnit}>{plan.period}</Text>
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>

          {/* Feature Pillars */}
          <View style={[styles.pillarsCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {FEATURE_PILLARS.map((p, i) => (
              <View
                key={i}
                style={[
                  styles.pillarRow,
                  i < FEATURE_PILLARS.length - 1 && {
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: colors.border,
                  },
                ]}
              >
                <View style={[styles.pillarIcon, { backgroundColor: colors.primary + '1F' }]}>
                  <Ionicons name={p.icon as any} size={18} color={colors.primary} />
                </View>
                <View style={styles.pillarText}>
                  <Text style={[styles.pillarTitle, { color: colors.foreground }]}>{p.title}</Text>
                  <Text style={[styles.pillarSub, { color: colors.mutedForeground }]}>{p.sub}</Text>
                </View>
                <Ionicons name="checkmark-circle" size={20} color={colors.verified} />
              </View>
            ))}
          </View>

        </ScrollView>

        {/* Sticky footer: CTA + legal always reachable, even on small screens */}
        <View
          style={[
            styles.footer,
            { borderTopColor: colors.border, paddingBottom: Math.max(insets.bottom, 16) },
          ]}
        >
          {message && (
            <View
              style={[
                styles.messageBanner,
                {
                  backgroundColor: message.ok ? colors.verified + '22' : colors.expired + '22',
                  borderColor: message.ok ? colors.verified + '55' : colors.expired + '55',
                },
              ]}
            >
              <Ionicons
                name={message.ok ? 'checkmark-circle' : 'alert-circle'}
                size={16}
                color={message.ok ? colors.verified : colors.expired}
              />
              <Text style={[styles.messageText, { color: message.ok ? colors.verified : colors.expired }]}>
                {message.text}
              </Text>
            </View>
          )}

          <TouchableOpacity
            onPress={handleSubscribe}
            disabled={loading}
            accessibilityLabel={`Subscribe to Pro, ${selectedPlan.priceDisplay}${selectedPlan.period}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: loading }}
            style={[styles.cta, { backgroundColor: colors.primary, opacity: loading ? 0.7 : 1 }]}
            activeOpacity={0.88}
          >
            {loading ? (
              <ActivityIndicator color={colors.primaryForeground} />
            ) : (
              <Text style={[styles.ctaText, { color: colors.primaryForeground }]}>
                Subscribe — {selectedPlan.priceDisplay}
                {selectedPlan.period}
              </Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            onPress={handleRestorePurchases}
            disabled={loading}
            accessibilityLabel="Restore Pro using the email used at purchase"
            accessibilityRole="button"
            style={styles.alreadyLink}
          >
            <Text style={[styles.alreadyText, { color: colors.primary }]}>
              Already subscribed? Restore with purchase email
            </Text>
          </TouchableOpacity>

          <Text style={[styles.legalNote, { color: colors.mutedForeground }]}>
            GH₵19/month or GH₵228/year, paid via Paystack (Mobile Money & card). Pro runs for the
            period you pay for and does not renew automatically — renew in the app before it
            expires. Pro is linked to the email above; use the same email to restore.
          </Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', paddingHorizontal: 16, paddingBottom: 8 },
  closeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  scroll: { paddingHorizontal: 20, paddingBottom: 16 },
  footer: { paddingHorizontal: 20, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
  emailLabel: { fontSize: 11, fontFamily: 'Inter_700Bold', letterSpacing: 0.8, marginBottom: 6 },
  emailInput: {
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 14,
    fontFamily: 'Inter_500Medium',
    marginBottom: 16,
  },
  crownBadge: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginBottom: 12 },
  crownEmoji: { fontSize: 28 },
  title: { fontSize: 24, fontFamily: 'Inter_700Bold', textAlign: 'center', marginBottom: 6 },
  subtitle: { fontSize: 14, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 20, marginBottom: 16 },
  trustBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    alignSelf: 'center',
    marginBottom: 20,
  },
  trustText: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  tierContainer: { gap: 12, marginBottom: 20 },
  tierCard: { padding: 16, borderRadius: 16, position: 'relative' },
  saveBadge: { position: 'absolute', top: -10, right: 16, paddingHorizontal: 10, paddingVertical: 3, borderRadius: 10 },
  saveBadgeText: { fontSize: 10, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  tierRadioRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  radioOuter: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  radioInner: { width: 10, height: 10, borderRadius: 5 },
  tierTitle: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  tierSub: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 2 },
  tierPrice: { fontSize: 18, fontFamily: 'Inter_700Bold' },
  tierUnit: { fontSize: 12, fontFamily: 'Inter_400Regular' },
  pillarsCard: { borderRadius: 16, borderWidth: 1, overflow: 'hidden', marginBottom: 20 },
  pillarRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  pillarIcon: { width: 36, height: 36, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  pillarText: { flex: 1 },
  pillarTitle: { fontSize: 14, fontFamily: 'Inter_600SemiBold' },
  pillarSub: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 2, lineHeight: 16 },
  cta: { height: 54, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  ctaText: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  alreadyLink: { alignItems: 'center', paddingVertical: 10 },
  alreadyText: { fontSize: 14, fontFamily: 'Inter_500Medium' },
  legalNote: { fontSize: 11, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 16, marginTop: 12 },
  messageBanner: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, marginBottom: 12 },
  messageText: { flex: 1, fontSize: 13, fontFamily: 'Inter_400Regular' },
});
