import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Only internal routes may be used as a post-sign-in destination.
function safeReturnTo(raw?: string): string | null {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return null;
  return raw;
}

export default function AuthScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ returnTo?: string }>();
  const returnTo = safeReturnTo(params.returnTo);
  const { user, isLoading, isConfigured, signIn, signUp, signOut, resendConfirmation } = useAuth();

  const [mode, setMode] = useState<'signIn' | 'signUp'>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Set after sign-up when Supabase wants the email confirmed first.
  const [confirmationEmail, setConfirmationEmail] = useState('');

  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/org' as any);
  };

  const finishSignedIn = () => {
    if (returnTo) router.replace(returnTo as any);
    else goBack();
  };

  const handleSubmit = async () => {
    if (isSubmitting) return;
    const cleanEmail = email.trim().toLowerCase();
    setError('');
    setNotice('');
    if (!EMAIL_RE.test(cleanEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    setIsSubmitting(true);
    try {
      if (mode === 'signUp') {
        const result = await signUp(cleanEmail, password);
        if (result.needsEmailConfirmation) {
          setConfirmationEmail(result.email);
          setPassword('');
          return;
        }
        finishSignedIn();
      } else {
        await signIn(cleanEmail, password);
        finishSignedIn();
      }
    } catch (e: any) {
      setError(
        e?.message ||
          (mode === 'signUp'
            ? 'Your account could not be created. Please try again.'
            : 'You could not be signed in. Check your email and password and try again.'),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (!confirmationEmail || isSubmitting) return;
    setError('');
    setNotice('');
    setIsSubmitting(true);
    try {
      await resendConfirmation(confirmationEmail);
      setNotice(`Confirmation email re-sent to ${confirmationEmail}. Check your inbox and spam folder.`);
    } catch (e: any) {
      setError(e?.message || 'The confirmation email could not be re-sent. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    if (isSubmitting) return;
    setError('');
    setIsSubmitting(true);
    try {
      await signOut();
      setNotice('You have been signed out on this device.');
    } catch (e: any) {
      setError(e?.message || 'Sign out failed. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.root, { backgroundColor: colors.background }]}
    >
      <View style={[styles.topBar, { paddingTop: topPad + 8, borderColor: colors.border }]}>
        <TouchableOpacity
          onPress={goBack}
          style={styles.backBtn}
          accessibilityLabel="Go back"
          accessibilityRole="button"
        >
          <Ionicons name="arrow-back" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.topTitle, { color: colors.foreground }]}>
          {user ? 'Your Account' : mode === 'signUp' ? 'Create Account' : 'Sign In'}
        </Text>
        <View style={{ width: 24 }} />
      </View>

      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 48 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {isLoading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>
              Checking your account…
            </Text>
          </View>
        ) : !isConfigured ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Ionicons name="cloud-offline-outline" size={32} color={colors.mutedForeground} />
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              Accounts are not available in this build
            </Text>
            <Text style={[styles.cardSub, { color: colors.mutedForeground }]}>
              Cloud accounts are not configured in this version of nascard, so you cannot sign in
              here. Your wallet and passes on this device still work.
            </Text>
            <TouchableOpacity
              style={[styles.secondaryBtn, { borderColor: colors.border }]}
              onPress={goBack}
              accessibilityLabel="Go back"
              accessibilityRole="button"
            >
              <Text style={[styles.secondaryBtnText, { color: colors.foreground }]}>Go Back</Text>
            </TouchableOpacity>
          </View>
        ) : user ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={[styles.avatar, { backgroundColor: colors.primary + '18' }]}>
              <Ionicons name="person" size={28} color={colors.primary} />
            </View>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>Signed in</Text>
            <Text
              selectable
              style={[styles.cardSub, { color: colors.mutedForeground, textAlign: 'center' }]}
            >
              {user.email}
            </Text>
            <Text style={[styles.cardSub, { color: colors.mutedForeground, textAlign: 'center' }]}>
              Organizations you create are tied to this account, so you can manage them again when
              you sign in on another device.
            </Text>
            {error ? <Text style={styles.errorText}>{error}</Text> : null}
            {notice ? (
              <Text style={[styles.noticeText, { color: colors.verified }]}>{notice}</Text>
            ) : null}
            <TouchableOpacity
              style={[styles.primaryBtn, { backgroundColor: colors.primary }]}
              onPress={finishSignedIn}
              accessibilityLabel={returnTo ? 'Continue' : 'Done'}
              accessibilityRole="button"
            >
              <Text style={[styles.primaryBtnText, { color: colors.primaryForeground }]}>
                {returnTo ? 'Continue' : 'Done'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.secondaryBtn, { borderColor: colors.border }]}
              onPress={handleSignOut}
              disabled={isSubmitting}
              accessibilityLabel="Sign out"
              accessibilityRole="button"
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color={colors.foreground} />
              ) : (
                <Text style={[styles.secondaryBtnText, { color: colors.foreground }]}>Sign Out</Text>
              )}
            </TouchableOpacity>
          </View>
        ) : confirmationEmail ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Ionicons name="mail-outline" size={36} color={colors.primary} />
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>Confirm your email</Text>
            <Text style={[styles.cardSub, { color: colors.mutedForeground, textAlign: 'center' }]}>
              We sent a confirmation link to {confirmationEmail}. Open it to confirm your account,
              then come back here and sign in. You are not signed in yet.
            </Text>
            {error ? <Text style={styles.errorText}>{error}</Text> : null}
            {notice ? (
              <Text style={[styles.noticeText, { color: colors.verified }]}>{notice}</Text>
            ) : null}
            <TouchableOpacity
              style={[styles.primaryBtn, { backgroundColor: colors.primary }]}
              onPress={() => {
                setConfirmationEmail('');
                setMode('signIn');
                setEmail(confirmationEmail);
                setError('');
                setNotice('');
              }}
              accessibilityLabel="Go to sign in"
              accessibilityRole="button"
            >
              <Text style={[styles.primaryBtnText, { color: colors.primaryForeground }]}>
                I Confirmed — Sign In
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.secondaryBtn, { borderColor: colors.border }]}
              onPress={handleResend}
              disabled={isSubmitting}
              accessibilityLabel="Resend confirmation email"
              accessibilityRole="button"
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color={colors.foreground} />
              ) : (
                <Text style={[styles.secondaryBtnText, { color: colors.foreground }]}>
                  Resend Confirmation Email
                </Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity onPress={goBack} accessibilityLabel="Go back" accessibilityRole="button">
              <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}>Go Back</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              {mode === 'signUp' ? 'Create your nascard account' : 'Welcome back'}
            </Text>
            <Text style={[styles.cardSub, { color: colors.mutedForeground }]}>
              {mode === 'signUp'
                ? 'You need an account to create and manage an organization. Members claiming a pass do not need one.'
                : 'Sign in to create and manage your organizations, including on a new device.'}
            </Text>

            <View style={[styles.segment, { backgroundColor: colors.background, borderColor: colors.border }]}>
              {(
                [
                  { id: 'signIn', label: 'Sign In' },
                  { id: 'signUp', label: 'Create Account' },
                ] as const
              ).map((t) => (
                <TouchableOpacity
                  key={t.id}
                  onPress={() => {
                    setMode(t.id);
                    setError('');
                    setNotice('');
                  }}
                  accessibilityLabel={t.label}
                  accessibilityRole="button"
                  style={[
                    styles.segmentBtn,
                    mode === t.id && { backgroundColor: colors.primary },
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      { color: mode === t.id ? colors.primaryForeground : colors.mutedForeground },
                    ]}
                  >
                    {t.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: colors.foreground }]}>Email Address</Text>
              <TextInput
                style={[
                  styles.input,
                  { backgroundColor: colors.secondary, color: colors.foreground, borderColor: colors.border },
                ]}
                placeholder="e.g. manager@school.edu.gh"
                placeholderTextColor={colors.mutedForeground}
                value={email}
                onChangeText={setEmail}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                textContentType="emailAddress"
                accessibilityLabel="Email address"
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: colors.foreground }]}>Password</Text>
              <View
                style={[
                  styles.passwordWrap,
                  { backgroundColor: colors.secondary, borderColor: colors.border },
                ]}
              >
                <TextInput
                  style={[styles.passwordInput, { color: colors.foreground }]}
                  placeholder={mode === 'signUp' ? 'At least 6 characters' : 'Your password'}
                  placeholderTextColor={colors.mutedForeground}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry={!showPassword}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete={mode === 'signUp' ? 'new-password' : 'current-password'}
                  textContentType={mode === 'signUp' ? 'newPassword' : 'password'}
                  returnKeyType="go"
                  onSubmitEditing={handleSubmit}
                  accessibilityLabel="Password"
                />
                <TouchableOpacity
                  onPress={() => setShowPassword((v) => !v)}
                  accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                  accessibilityRole="button"
                  style={{ padding: 6 }}
                >
                  <Ionicons
                    name={showPassword ? 'eye-off-outline' : 'eye-outline'}
                    size={20}
                    color={colors.mutedForeground}
                  />
                </TouchableOpacity>
              </View>
            </View>

            {error ? <Text style={styles.errorText}>{error}</Text> : null}
            {notice ? (
              <Text style={[styles.noticeText, { color: colors.verified }]}>{notice}</Text>
            ) : null}

            <TouchableOpacity
              style={[styles.primaryBtn, { backgroundColor: colors.primary }]}
              onPress={handleSubmit}
              disabled={isSubmitting}
              accessibilityLabel={mode === 'signUp' ? 'Create account' : 'Sign in'}
              accessibilityRole="button"
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color={colors.primaryForeground} />
              ) : (
                <Text style={[styles.primaryBtnText, { color: colors.primaryForeground }]}>
                  {mode === 'signUp' ? 'Create Account' : 'Sign In'}
                </Text>
              )}
            </TouchableOpacity>

            <Text style={[styles.cardSub, { color: colors.mutedForeground, textAlign: 'center' }]}>
              {mode === 'signUp'
                ? 'After creating your account you may need to confirm your email before signing in.'
                : 'New to nascard? Switch to Create Account above.'}
            </Text>
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', gap: 12, paddingTop: 48 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  backBtn: { padding: 4 },
  topTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  scroll: { padding: 16 },
  card: { padding: 20, borderRadius: 18, borderWidth: 1, gap: 14, alignItems: 'stretch' },
  avatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  cardTitle: { fontSize: 19, fontFamily: 'Inter_700Bold', textAlign: 'center' },
  cardSub: { fontSize: 13, fontFamily: 'Inter_400Regular', lineHeight: 19 },
  segment: { flexDirection: 'row', padding: 4, borderRadius: 12, borderWidth: 1, gap: 6 },
  segmentBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 9,
  },
  segmentText: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  fieldGroup: { gap: 6 },
  label: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  input: {
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 15,
    fontFamily: 'Inter_400Regular',
  },
  passwordWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    paddingLeft: 14,
    paddingRight: 8,
  },
  passwordInput: { flex: 1, fontSize: 15, fontFamily: 'Inter_400Regular' },
  primaryBtn: {
    height: 50,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  primaryBtnText: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  secondaryBtn: {
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold' },
  errorText: { fontSize: 13, color: '#EF4444', fontFamily: 'Inter_500Medium', textAlign: 'center' },
  noticeText: { fontSize: 13, fontFamily: 'Inter_500Medium', textAlign: 'center' },
});
