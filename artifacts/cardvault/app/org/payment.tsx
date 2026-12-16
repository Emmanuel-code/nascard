import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { WebView, type WebViewNavigation } from 'react-native-webview';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  clearPendingPayment,
  mergeServerOrg,
  savePendingPayment,
  useOrg,
} from '@/contexts/OrgContext';
import { usePro } from '@/contexts/ProContext';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';

const PAYSTACK_CHECKOUT_HOSTS = ['checkout.paystack.com', 'checkout.paystack.co'];

function isValidCheckoutUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && PAYSTACK_CHECKOUT_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
}

export default function PaymentScreen() {
  const {
    orgId,
    authorizationUrl,
    reference,
    memberName,
    memberEmail,
    inviteCode,
    photoUri,
    customFieldsData: rawFields,
    orgTier,
    billingCycle,
    amount,
  } = useLocalSearchParams<{
    orgId: string;
    authorizationUrl: string;
    reference: string;
    memberName: string;
    memberEmail: string;
    inviteCode: string;
    photoUri: string;
    customFieldsData: string;
    orgTier: string;
    billingCycle: string;
    amount: string;
  }>();

  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { verifyPaymentAndJoin, recoverPass } = useOrg();
  const { setProActive } = usePro();
  const accessToken = useAuth()?.accessToken ?? null;
  const authHeaders: Record<string, string> = accessToken
    ? { Authorization: `Bearer ${accessToken}` }
    : {};

  const [isVerifying, setIsVerifying] = useState(false);
  const [paymentDone, setPaymentDone] = useState(false);
  const [error, setError] = useState('');
  const [webViewError, setWebViewError] = useState('');
  const [webViewLoading, setWebViewLoading] = useState(true);
  const verifyCalledRef = useRef(false);
  const pollTickRef = useRef(0);
  const recoveringRef = useRef(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const [referenceCopied, setReferenceCopied] = useState(false);
  const amountNum = amount ? parseFloat(amount) : NaN;
  const isMemberPayment = !!orgId && orgId !== 'pro_pass' && !orgId.startsWith('org_plan_');
  const checkoutUrlValid = isValidCheckoutUrl(authorizationUrl) && !!reference;
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Warm up the Render server the moment the payment screen mounts ──────────
  // Render free-tier spins down after inactivity. By pinging it as soon as
  // the user sees the Paystack WebView, we give the server its 50-second
  // cold-start buffer before they finish paying and tap "Verify Now".
  React.useEffect(() => {
    const apiBase = process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com';
    const controller = new AbortController();
    fetch(`${apiBase}/healthz`, { signal: controller.signal })
      .then(() => console.log('✅ [RENDER WARM-UP]: Server is awake and ready.'))
      .catch(() => console.log('⏳ [RENDER WARM-UP]: Server is waking up in background...'));
    return () => controller.abort();
  }, []);

  // Persist the pending payment BEFORE the checkout is used, so recovery
  // is possible if the app is killed mid-payment. Member payments are
  // already persisted by initializePayment; this also covers org-plan
  // and Pro checkouts created elsewhere.
  React.useEffect(() => {
    if (!reference || !orgId) return;
    const kind = orgId === 'pro_pass' ? 'pro' : orgId.startsWith('org_plan_') ? 'org_plan' : 'member';
    savePendingPayment({
      reference,
      orgId: kind === 'org_plan' ? orgId.replace('org_plan_', '') : orgId,
      email: (memberEmail || '').trim().toLowerCase(),
      kind,
      memberName: memberName || undefined,
      inviteCode: inviteCode || undefined,
      amount: Number.isFinite(amountNum) ? amountNum : undefined,
      createdAt: new Date().toISOString(),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reference, orgId]);

  const handleCopyReference = async () => {
    if (!reference) return;
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(reference);
      setReferenceCopied(true);
    } catch {}
  };

  // Member-payment recovery: ask the server to re-check this reference
  // and issue the pass. Used by the error screen and the auto-poll.
  const handleRecoverPass = async (silent = false) => {
    if (!isMemberPayment || !reference || recoveringRef.current) return;
    recoveringRef.current = true;
    setIsRecovering(true);
    try {
      const result = await recoverPass(orgId, reference, memberEmail || '');
      if (result.pending) {
        // Paid and awaiting manager approval: no pass yet, and the
        // member must not pay again. Stop polling; recovery works
        // after approval with the same reference.
        verifyCalledRef.current = true;
        setError(
          result.message ||
            'Your payment was received and your application is awaiting manager approval. Your pass will be issued once approved — do not pay again.',
        );
        return;
      }
      verifyCalledRef.current = true;
      setError('');
      setPaymentDone(true);
      setTimeout(() => {
        router.replace(result?.card?.id ? `/card/${result.card.id}` as any : '/(tabs)' as any);
      }, 400);
    } catch (e: any) {
      if (!silent) {
        setError(
          e?.message ||
            'Your pass could not be recovered yet. If you completed payment, wait a minute and try again — do not pay again.',
        );
      }
    } finally {
      recoveringRef.current = false;
      setIsRecovering(false);
    }
  };

  // 30-second WebView timeout & background auto-verify poll
  React.useEffect(() => {
    if (checkoutUrlValid && !paymentDone) {
      timeoutRef.current = setTimeout(() => {
        if (webViewLoading) {
          setWebViewError('Paystack is taking too long to load. Please check your connection and try again.');
        }
      }, 30000);

      // Background auto-verify poll every 4 seconds — only triggers handleVerify which owns setPaymentDone
      const pollInterval = setInterval(async () => {
        if (verifyCalledRef.current || isVerifying || paymentDone) return;
        if (!reference) return;

        console.log('🔄 [PAYSTACK AUTO-POLL]: Checking payment status on server for ref:', reference);
        const apiBase = process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com';
        try {
          if (orgId === 'pro_pass') {
            const res = await fetch(`${apiBase}/api/paystack/verify-subscription`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders },
              body: JSON.stringify({ reference, email: memberEmail }),
            });
            const text = await res.text();
            let data: any = null;
            try { data = JSON.parse(text); } catch {}
            if (res.ok && data?.valid && !verifyCalledRef.current) {
              console.log('🎉 [PAYSTACK AUTO-POLL SUCCESS]: Payment verified via background poll!');
              verifyCalledRef.current = true;
              clearInterval(pollInterval);
              handleVerify(); // handleVerify owns setPaymentDone
            }
          } else if (orgId?.startsWith('org_plan_')) {
            const cleanOrgId = orgId.replace('org_plan_', '');
            if (orgTier !== 'pro' && orgTier !== 'enterprise') return;
            if (billingCycle !== 'monthly' && billingCycle !== 'yearly') return;
            const targetTier = orgTier;
            const targetBillingCycle = billingCycle;

            const verifyRes = await fetch(`${apiBase}/api/paystack/verify-org-payment`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                reference,
                orgId: cleanOrgId,
                tier: targetTier,
                billingCycle: targetBillingCycle,
                email: memberEmail,
              }),
            });
            const verifyText = await verifyRes.text();
            let verifyData: any = null;
            try { verifyData = JSON.parse(verifyText); } catch {}
            if (verifyRes.ok && verifyData?.valid && !verifyCalledRef.current) {
              console.log('🎉 [PAYSTACK AUTO-POLL SUCCESS]: Org payment verified via background poll!');
              verifyCalledRef.current = true;
              clearInterval(pollInterval);
              handleVerify(); // handleVerify owns setPaymentDone
            }
          } else if (orgId) {
            // Member payment: poll recovery every other tick (~8s),
            // starting after the member has had time in checkout.
            // recover-pass only issues once the server confirms the
            // charge, so an unpaid reference simply errors silently.
            pollTickRef.current += 1;
            if (pollTickRef.current >= 3 && pollTickRef.current % 2 === 1) {
              await handleRecoverPass(true);
            }
          }
        } catch {}
      }, 4000);

      return () => {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        clearInterval(pollInterval);
      };
    }
    return () => { if (timeoutRef.current) clearTimeout(timeoutRef.current); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorizationUrl, reference, paymentDone]);

  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  // Shown on checkout, error and fallback states: the amount being
  // charged (GHS) and the reference needed for recovery/support.
  const paymentMeta = reference ? (
    <View
      style={{
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.card,
        gap: 2,
      }}
    >
      {Number.isFinite(amountNum) && amountNum > 0 ? (
        <Text style={{ fontSize: 13, fontFamily: 'Inter_700Bold', color: colors.foreground }}>
          Amount: GH₵{amountNum.toLocaleString()} (charged in GHS via Paystack)
        </Text>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text
          selectable
          style={{ flex: 1, fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground }}
        >
          Payment reference: {reference}
        </Text>
        <TouchableOpacity
          onPress={handleCopyReference}
          accessibilityLabel="Copy payment reference"
          accessibilityRole="button"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 4, padding: 4 }}
        >
          <Ionicons name={referenceCopied ? 'checkmark' : 'copy-outline'} size={15} color={colors.primary} />
          <Text style={{ fontSize: 12, fontFamily: 'Inter_600SemiBold', color: colors.primary }}>
            {referenceCopied ? 'Copied' : 'Copy'}
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  ) : null;

  // A success-looking URL is only a hint to ask the server. It is never
  // proof of payment: Pro/org tiers/passes activate solely on the
  // server's verification response below.
  const handleNavigationChange = async (navState: WebViewNavigation) => {
    const url = navState.url || '';
    const looksFinished =
      url.includes('nascard://payment/') ||
      url.includes('/paystack/callback') ||
      url.includes('checkout.paystack.com/success') ||
      url.includes('checkout.paystack.co/success');
    if (looksFinished && !verifyCalledRef.current) {
      verifyCalledRef.current = true;
      handleVerify();
    }
  };

  const handleVerify = async (retryCount = 0) => {
    if (isVerifying && retryCount === 0) return;
    setIsVerifying(true);
    setError('');
    const apiBase = process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com';

    // Helper: check if we should auto-retry based on Paystack status
    const shouldRetry = (status?: string) =>
      status === 'processing' || status === 'pending' || status === 'queued';

    try {
      if (orgId === 'pro_pass') {
        let data: any = null;
        let rawResponse = '';
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 65000); // 65s — longer than Render cold start
          const res = await fetch(`${apiBase}/api/paystack/verify-subscription`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ reference, email: memberEmail }),
            signal: controller.signal,
          });
          clearTimeout(timeoutId);
          rawResponse = await res.text();
          try { data = JSON.parse(rawResponse); } catch {
            console.warn('[PAYSTACK VERIFY]: Non-JSON response from server (possible route 404 or cold start):', rawResponse.slice(0, 200));
          }
        } catch (fetchErr: any) {
          if (fetchErr?.name === 'AbortError') {
            console.warn('[PAYSTACK VERIFY]: Request timed out after 65s.');
          }
          console.warn('[PAYSTACK VERIFY]: Network error:', fetchErr);
        }

        console.log('💳 [PAYSTACK VERIFY-SUB RESPONSE]:', JSON.stringify(data));

        // Server confirmation is the ONLY path to Pro. There is no
        // WebView/DOM "Successful" fallback.
        if (data?.valid) {
          const activated = await setProActive(memberEmail, reference);
          if (activated) {
            await clearPendingPayment(reference);
            setPaymentDone(true);
            setTimeout(() => router.replace('/(tabs)/profile' as any), 400);
            return;
          }
          setPaymentDone(false);
          setError(
            'Payment was reported by the server but Pro could not be activated on this device. Tap Verify Now to retry — do not pay again.',
          );
          verifyCalledRef.current = false;
          setIsVerifying(false);
          return;
        }

        // Auto-retry up to 4× if Paystack says processing/pending
        if (shouldRetry(data?.paystackStatus) && retryCount < 4) {
          const delay = [2000, 3000, 5000, 8000][retryCount] ?? 5000;
          console.log(`⏳ [PAYSTACK VERIFY]: Status is ${data.paystackStatus}, retrying in ${delay}ms (attempt ${retryCount + 1})...`);
          setTimeout(() => handleVerify(retryCount + 1), delay);
          return;
        }

        setPaymentDone(false);
        setError(data?.error || 'Verification could not be confirmed. If payment was completed, please tap Verify Now to retry.');
        verifyCalledRef.current = false;
        setIsVerifying(false);
        return;
      }

      if (orgId.startsWith('org_plan_')) {
        const cleanOrgId = orgId.replace('org_plan_', '');
        if (
          (orgTier !== 'pro' && orgTier !== 'enterprise') ||
          (billingCycle !== 'monthly' && billingCycle !== 'yearly')
        ) {
          setError('This upgrade link is missing its plan details, so it cannot be verified. If you paid, contact support with your payment reference — do not pay again.');
          verifyCalledRef.current = false;
          setIsVerifying(false);
          return;
        }
        const targetTier = orgTier;
        const targetBillingCycle = billingCycle;

        let verifyData: any = null;
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 65000);
          const verifyRes = await fetch(`${apiBase}/api/paystack/verify-org-payment`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reference, orgId: cleanOrgId, tier: targetTier, billingCycle: targetBillingCycle, email: memberEmail }),
            signal: controller.signal,
          });
          clearTimeout(timeoutId);
          const text = await verifyRes.text();
          try { verifyData = JSON.parse(text); } catch {}
        } catch (fetchErr: any) {
          console.warn('[PAYSTACK VERIFY ORG]: Network error:', fetchErr);
        }

        console.log('💳 [PAYSTACK VERIFY-ORG RESPONSE]:', JSON.stringify(verifyData));

        if (verifyData?.valid) {
          // Store only what the server returned; never fabricate the tier
          // locally. Preserve the manager PIN known on this device.
          if (verifyData?.organization) {
            const rawOrgs = await AsyncStorage.getItem('@nascard:managed_orgs');
            let list: any[] = [];
            try { list = rawOrgs ? JSON.parse(rawOrgs) : []; } catch { list = []; }
            const idx = list.findIndex((o: any) => o.id === cleanOrgId);
            // Server tier wins; invite/bank/manager fields the DTO omits
            // are preserved from the local copy.
            const merged = mergeServerOrg(
              idx >= 0 ? list[idx] : undefined,
              verifyData.organization,
            );
            if (idx >= 0) list[idx] = merged;
            else list.push(merged);
            await AsyncStorage.setItem('@nascard:managed_orgs', JSON.stringify(list));
          }
          await clearPendingPayment(reference);
          setPaymentDone(true);
          setTimeout(() => router.replace(`/org/manage/${cleanOrgId}` as any), 400);
          return;
        }

        // Auto-retry for processing/pending
        if (shouldRetry(verifyData?.paystackStatus) && retryCount < 4) {
          const delay = [2000, 3000, 5000, 8000][retryCount] ?? 5000;
          console.log(`⏳ [PAYSTACK VERIFY-ORG]: Status is ${verifyData.paystackStatus}, retrying in ${delay}ms...`);
          setTimeout(() => handleVerify(retryCount + 1), delay);
          return;
        }

        setPaymentDone(false);
        setError(verifyData?.error || 'Org payment verification failed. Please try again.');
        verifyCalledRef.current = false;
        setIsVerifying(false);
        return;
      }

      // Org membership join payment
      const fields = rawFields ? JSON.parse(rawFields) : {};
      const result = await verifyPaymentAndJoin(orgId || '', reference || '', {
        memberName: memberName || '',
        memberEmail: memberEmail || '',
        inviteCode: inviteCode || '',
        photoUri: photoUri || null,
        customFieldsData: fields,
      });

      if (result.pending) {
        setPaymentDone(false);
        setError(
          result.message ||
            'Your payment was received and your application is awaiting manager approval. Your pass will be issued once approved — do not pay again.',
        );
        verifyCalledRef.current = true;
        setIsVerifying(false);
        return;
      }

      setPaymentDone(true);
      setTimeout(() => {
        router.replace(result?.card?.id ? `/card/${result.card.id}` as any : '/(tabs)' as any);
      }, 400);
    } catch (e: any) {
      const errMsg: string = e?.message || '';
      console.error('💳 [PAYSTACK VERIFY ERROR]:', errMsg);

      // Auto-retry on network failure or processing status
      if ((errMsg.toLowerCase().includes('processing') || errMsg.toLowerCase().includes('pending') || errMsg.toLowerCase().includes('network')) && retryCount < 3) {
        const delay = [2500, 4000, 7000][retryCount] ?? 4000;
        console.log(`⏳ [PAYSTACK VERIFY]: Retrying after error in ${delay}ms...`);
        setTimeout(() => handleVerify(retryCount + 1), delay);
        return;
      }

      setPaymentDone(false);
      setError(errMsg || 'Payment verification failed. Please tap Verify Now to try again.');
      verifyCalledRef.current = false;
      setIsVerifying(false);
    }
  };


  // Web platform fallback (no WebView available)
  if (Platform.OS === 'web') {
    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View style={[styles.topBar, { paddingTop: topPad + 8, borderColor: colors.border }]}>
          <TouchableOpacity onPress={() => router.back()} style={styles.closeBtn}>
            <Ionicons name="close" size={24} color={colors.foreground} />
          </TouchableOpacity>
          <Text style={[styles.topTitle, { color: colors.foreground }]}>Complete Payment</Text>
          <View style={{ width: 24 }} />
        </View>
        {paymentMeta}

        <View style={styles.webFallbackContainer}>
          <Ionicons name="card" size={48} color={colors.primary} />
          <Text style={[styles.webFallbackTitle, { color: colors.foreground }]}>Paystack Checkout</Text>
          <Text style={[styles.webFallbackSub, { color: colors.mutedForeground }]}>
            Paystack payment is only available on the mobile app.{"\n\n"}Please open nascard on your Android or iOS device to complete this payment.
          </Text>

          {error ? <Text style={styles.errorText}>{error}</Text> : null}

          <TouchableOpacity
            style={[styles.verifyBtn, { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1 }]}
            onPress={() => router.back()}
          >
            <Ionicons name="arrow-back" size={20} color={colors.foreground} />
            <Text style={[styles.verifyBtnText, { color: colors.foreground }]}>Go Back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      {/* Header */}
      <View style={[styles.topBar, { paddingTop: topPad + 8, borderColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.closeBtn}>
          <Ionicons name="close" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.topTitle, { color: colors.foreground }]}>Paystack Checkout</Text>
        <TouchableOpacity
          onPress={() => router.back()}
          style={{ backgroundColor: colors.secondary, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}
        >
          <Text style={{ color: colors.foreground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Cancel</Text>
        </TouchableOpacity>
      </View>
      {paymentMeta}

      {/* Verifying overlay */}
      {(isVerifying || paymentDone) && (
        <View style={styles.verifyingOverlay}>
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={[styles.verifyingText, { color: colors.foreground }]}>
            {paymentDone ? 'Payment confirmed! Redirecting...' : 'Verifying transaction with Paystack...'}
          </Text>
        </View>
      )}

      {/* Error state */}
      {error ? (
        <View style={styles.errorContainer}>
          <Ionicons name="alert-circle" size={32} color="#EF4444" />
          <Text style={styles.errorText}>{error}</Text>
          {reference ? (
            <Text
              selectable
              style={{ fontSize: 12, fontFamily: 'Inter_600SemiBold', color: colors.foreground, textAlign: 'center' }}
            >
              Payment reference: {reference}
            </Text>
          ) : null}
          <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground, textAlign: 'center' }}>
            If you were charged, do not pay again — recover your pass or contact support with the
            reference above.
          </Text>
          {isMemberPayment ? (
            <TouchableOpacity
              style={[styles.verifyBtn, { backgroundColor: colors.primary }]}
              accessibilityLabel="Recover my paid pass"
              accessibilityRole="button"
              disabled={isRecovering}
              onPress={() => handleRecoverPass(false)}
            >
              {isRecovering ? (
                <ActivityIndicator size="small" color={colors.primaryForeground} />
              ) : (
                <Ionicons name="shield-checkmark-outline" size={18} color={colors.primaryForeground} />
              )}
              <Text style={[styles.verifyBtnText, { color: colors.primaryForeground }]}>
                {isRecovering ? 'Checking Payment...' : 'Recover My Pass'}
              </Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity
            style={[styles.verifyBtn, { backgroundColor: colors.primary }]}
            accessibilityLabel="Verify payment again"
            accessibilityRole="button"
            onPress={() => {
              verifyCalledRef.current = false;
              setError('');
              setPaymentDone(false);
              setIsVerifying(false);
              handleVerify();
            }}
          >
            <Ionicons name="refresh" size={18} color={colors.primaryForeground} />
            <Text style={[styles.verifyBtnText, { color: colors.primaryForeground }]}>Try Again</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.verifyBtn, { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }]}
            onPress={() => router.back()}
          >
            <Ionicons name="arrow-back" size={18} color={colors.foreground} />
            <Text style={[styles.verifyBtnText, { color: colors.foreground }]}>Go Back</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Paystack WebView */}
      {!paymentDone && !error && checkoutUrlValid ? (
        <>
          {webViewError ? (
            <View style={styles.webFallbackContainer}>
              <Ionicons name="cloud-offline" size={48} color={colors.mutedForeground} />
              <Text style={[styles.webFallbackTitle, { color: colors.foreground }]}>Connection Error</Text>
              <Text style={[styles.webFallbackSub, { color: colors.mutedForeground }]}>{webViewError}</Text>
              <TouchableOpacity
                style={[styles.verifyBtn, { backgroundColor: colors.primary }]}
                onPress={() => { setWebViewError(''); setWebViewLoading(true); }}
              >
                <Ionicons name="refresh" size={18} color={colors.primaryForeground} />
                <Text style={[styles.verifyBtnText, { color: colors.primaryForeground }]}>Retry</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.verifyBtn, { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }]}
                onPress={() => router.back()}
              >
                <Ionicons name="arrow-back" size={18} color={colors.foreground} />
                <Text style={[styles.verifyBtnText, { color: colors.foreground }]}>Go Back</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={{ flex: 1 }}>
              <WebView
                source={{ uri: authorizationUrl }}
                onNavigationStateChange={handleNavigationChange}
                onShouldStartLoadWithRequest={(request) => {
                  const url = request.url || '';
                  if (
                    url.includes('nascard://payment/') ||
                    url.includes('/paystack/callback') ||
                    url.includes('checkout.paystack.com/success') ||
                    url.includes('checkout.paystack.co/success')
                  ) {
                    // Hint only: ask the server; never grant on URL alone.
                    if (!verifyCalledRef.current) {
                      verifyCalledRef.current = true;
                      handleVerify();
                    }
                    return false;
                  }
                  return true;
                }}
                onLoadStart={() => setWebViewLoading(true)}
                onLoadEnd={() => {
                  setWebViewLoading(false);
                  if (timeoutRef.current) clearTimeout(timeoutRef.current);
                }}
                onError={(e) => setWebViewError(e.nativeEvent.description || 'Failed to load Paystack payment page.')}
                onHttpError={(e) => {
                  if (e.nativeEvent.statusCode >= 500) {
                    setWebViewError(`Paystack returned an error (${e.nativeEvent.statusCode}). Please try again later.`);
                  }
                }}
                startInLoadingState
                renderLoading={() => (
                  <View style={styles.webviewLoading}>
                    <ActivityIndicator size="large" color={colors.primary} />
                    <Text style={[styles.loadingText, { color: colors.mutedForeground }]}>
                      Loading Paystack Mobile Money & Card Gateway...
                    </Text>
                  </View>
                )}
                style={{ flex: 1 }}
              />

              {/* Bottom Sticky Action Banner */}
              <TouchableOpacity
                style={{
                  backgroundColor: isVerifying ? colors.secondary : colors.primary,
                  paddingVertical: 14,
                  paddingHorizontal: 20,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                }}
                disabled={isVerifying}
                accessibilityLabel="I have completed payment, verify now"
                accessibilityRole="button"
                onPress={() => {
                  handleVerify();
                }}
              >
                {isVerifying ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <Ionicons name="shield-checkmark-outline" size={20} color={colors.primaryForeground} />
                )}
                <Text
                  style={{
                    color: isVerifying ? colors.foreground : colors.primaryForeground,
                    fontSize: 15,
                    fontFamily: 'Inter_700Bold',
                  }}
                >
                  {isVerifying ? 'Checking with Paystack...' : "I've Completed Payment · Verify Now"}
                </Text>
              </TouchableOpacity>
            </View>
          )}
        </>
      ) : !paymentDone && !error ? (
        <View style={styles.webFallbackContainer}>
          <Ionicons name="alert-circle-outline" size={48} color={"#EF4444"} />
          <Text style={[styles.webFallbackTitle, { color: colors.foreground }]}>Payment Not Initialized</Text>
          <Text style={[styles.webFallbackSub, { color: colors.mutedForeground }]}>
            This payment link is missing or invalid, so no payment was started. Please go back and try again.
          </Text>
          <TouchableOpacity
            style={[styles.verifyBtn, { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }]}
            onPress={() => router.back()}
          >
            <Ionicons name="arrow-back" size={18} color={colors.foreground} />
            <Text style={[styles.verifyBtnText, { color: colors.foreground }]}>Go Back</Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  closeBtn: { padding: 4 },
  topTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  webFallbackContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    gap: 16,
  },
  webFallbackTitle: { fontSize: 20, fontFamily: 'Inter_700Bold' },
  webFallbackSub: { fontSize: 14, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 22 },
  verifyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 50,
    borderRadius: 12,
    paddingHorizontal: 24,
    marginTop: 8,
  },
  verifyBtnText: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  verifyingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.7)',
    zIndex: 10,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  verifyingText: { fontSize: 16, fontFamily: 'Inter_600SemiBold' },
  errorContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24 },
  errorText: { fontSize: 13, color: '#EF4444', fontFamily: 'Inter_500Medium', textAlign: 'center' },
  webviewLoading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  loadingText: { fontSize: 14, fontFamily: 'Inter_400Regular' },
});
