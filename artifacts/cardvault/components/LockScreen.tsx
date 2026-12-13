import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { PinPad } from '@/components/PinPad';
import { verifyPin } from '@/lib/pin';
import { useColors } from '@/hooks/useColors';
import { useProfile } from '@/contexts/ProfileContext';

interface Props {
  onUnlocked: () => void;
}

async function getLocalAuth() {
  if (Platform.OS === 'web') return null;
  try { return await import('expo-local-authentication'); } catch { return null; }
}

/**
 * Gate for sensitive actions such as DISABLING the app lock: the profile
 * screen must call this (or verify the app PIN) before turning the lock off,
 * so anyone holding an unlocked phone cannot simply switch protection off.
 * Returns true only after successful biometric / device-passcode auth.
 */
export async function authenticateForSensitiveAction(
  promptMessage = 'Confirm it is you',
): Promise<boolean> {
  const LA = await getLocalAuth();
  if (!LA) return false;
  try {
    const result = await LA.authenticateAsync({
      promptMessage,
      fallbackLabel: 'Use Passcode',
      cancelLabel: 'Cancel',
      disableDeviceFallback: false,
    });
    return result.success;
  } catch {
    return false;
  }
}

// Lockout state survives app restarts — in-memory counters let an attacker
// reset the limit by force-closing the app.
const FAILED_ATTEMPTS_KEY = '@nascard:lock_failed_attempts';
const LOCKOUT_UNTIL_KEY = '@nascard:lockout_until';

async function loadLockout(): Promise<{ attempts: number; until: number | null }> {
  try {
    const [a, u] = await Promise.all([
      AsyncStorage.getItem(FAILED_ATTEMPTS_KEY),
      AsyncStorage.getItem(LOCKOUT_UNTIL_KEY),
    ]);
    return { attempts: Number(a) || 0, until: u ? Number(u) || null : null };
  } catch {
    return { attempts: 0, until: null };
  }
}

async function saveLockout(attempts: number, until: number | null): Promise<void> {
  try {
    await AsyncStorage.multiSet([
      [FAILED_ATTEMPTS_KEY, String(attempts)],
      [LOCKOUT_UNTIL_KEY, until ? String(until) : ''],
    ]);
  } catch {}
}

async function clearLockout(): Promise<void> {
  try {
    await AsyncStorage.multiRemove([FAILED_ATTEMPTS_KEY, LOCKOUT_UNTIL_KEY]);
  } catch {}
}

type Mode = 'checking' | 'biometric' | 'pin' | 'blocked';

export function LockScreen({ onUnlocked }: Props) {
  const colors = useColors();
  const { profile, isLoading: profileLoading } = useProfile();
  const [mode, setMode] = useState<Mode>('checking');
  const [biometricType, setBiometricType] = useState<'face' | 'fingerprint' | 'none'>('none');
  const [pinError, setPinError] = useState<string | null>(null);
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [lockoutUntil, setLockoutUntil] = useState<number | null>(null);
  const unlockedRef = useRef(false);

  const hasBiometrics = biometricType !== 'none';
  const hasPin = !!profile.pinHash;

  const unlock = useCallback(async () => {
    if (unlockedRef.current) return;
    unlockedRef.current = true;
    await clearLockout();
    setFailedAttempts(0);
    setLockoutUntil(null);
    onUnlocked();
  }, [onUnlocked]);

  useEffect(() => {
    loadLockout().then(({ attempts, until }) => {
      setFailedAttempts(attempts);
      setLockoutUntil(until && until > Date.now() ? until : null);
    });
  }, []);

  const detect = useCallback(async () => {
    if (profileLoading) return;
    // Lock not enabled: nothing to enforce.
    if (!profile.appLockEnabled) {
      unlock();
      return;
    }
    const LA = await getLocalAuth();
    if (!LA) {
      // Fail closed: with the lock enabled and no way to authenticate on
      // this platform, stay locked instead of waving the user through.
      setMode(hasPin ? 'pin' : 'blocked');
      return;
    }
    try {
      const enrolled = await LA.isEnrolledAsync();
      const types = await LA.supportedAuthenticationTypesAsync();
      if (types.includes(LA.AuthenticationType.FACIAL_RECOGNITION)) setBiometricType('face');
      else if (types.includes(LA.AuthenticationType.FINGERPRINT)) setBiometricType('fingerprint');

      if (enrolled) {
        setMode('biometric');
      } else if (hasPin) {
        setMode('pin');
      } else {
        // No biometrics enrolled and no app PIN: device passcode is the
        // only gate left. Offer it; never auto-unlock.
        setMode('biometric');
      }
    } catch {
      setMode(hasPin ? 'pin' : 'blocked');
    }
  }, [profileLoading, profile.appLockEnabled, hasPin, unlock]);

  useEffect(() => { detect(); }, [detect]);

  const tryBiometric = useCallback(async () => {
    const LA = await getLocalAuth();
    if (!LA) {
      setMode(hasPin ? 'pin' : 'blocked');
      return;
    }
    try {
      const result = await LA.authenticateAsync({
        promptMessage: 'Unlock nascard',
        fallbackLabel: hasPin ? 'Use PIN' : 'Use Passcode',
        cancelLabel: 'Cancel',
        disableDeviceFallback: hasPin,
      });
      if (result.success) {
        unlock();
      } else if (result.error === 'user_fallback' && hasPin) {
        setMode('pin');
      } else if (
        (result.error === 'not_enrolled' || result.error === 'not_available') &&
        !hasPin
      ) {
        setMode('blocked');
      }
    } catch {
      setMode(hasPin ? 'pin' : 'blocked');
    }
  }, [hasPin, unlock]);

  useEffect(() => {
    if (mode === 'biometric') tryBiometric();
  }, [mode, tryBiometric]);

  const handlePinComplete = useCallback(async (pin: string) => {
    if (lockoutUntil && Date.now() < lockoutUntil) {
      const secondsLeft = Math.ceil((lockoutUntil - Date.now()) / 1000);
      setPinError(`Too many failed attempts. Please wait ${secondsLeft}s.`);
      return;
    }

    if (!profile.pinHash) {
      // Lock enabled but no PIN on file: fail closed, do not unlock.
      setMode('blocked');
      return;
    }
    const ok = await verifyPin(pin, profile.pinHash);
    if (ok) {
      setPinError(null);
      unlock();
    } else {
      const nextCount = failedAttempts + 1;
      setFailedAttempts(nextCount);
      if (nextCount % 3 === 0) {
        // Escalating lockout: 30s, 60s, 120s, ... capped at 15 minutes.
        const lockoutMs = Math.min(30000 * 2 ** (nextCount / 3 - 1), 15 * 60 * 1000);
        const until = Date.now() + lockoutMs;
        setLockoutUntil(until);
        await saveLockout(nextCount, until);
        setPinError(
          `Too many incorrect PIN entries. Locked for ${Math.round(lockoutMs / 1000)} seconds.`,
        );
      } else {
        await saveLockout(nextCount, null);
        const remaining = 3 - (nextCount % 3);
        setPinError(`Incorrect PIN. ${remaining} attempt(s) before a lockout.`);
      }
    }
  }, [profile.pinHash, unlock, failedAttempts, lockoutUntil]);

  const icon = biometricType === 'face' ? 'scan-outline' : biometricType === 'fingerprint' ? 'finger-print-outline' : 'lock-closed-outline';
  const label = biometricType === 'face' ? 'Face ID' : biometricType === 'fingerprint' ? 'Touch ID' : 'Passcode';

  if (mode === 'pin') {
    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View style={[styles.shieldWrap, { backgroundColor: colors.primary + '18', borderColor: colors.primary + '44' }]}>
          <Ionicons name="keypad-outline" size={34} color={colors.primary} />
        </View>
        <PinPad
          title="Enter PIN"
          subtitle="Enter your nascard PIN to unlock"
          onComplete={handlePinComplete}
          error={pinError}
        />
        {hasBiometrics && (
          <TouchableOpacity
            onPress={() => { setMode('biometric'); }}
            style={styles.switchBtn}
            accessibilityLabel={`Use ${label} instead`}
            accessibilityRole="button"
          >
            <Ionicons name={icon as any} size={18} color={colors.primary} />
            <Text style={[styles.switchText, { color: colors.primary }]}>Use {label} instead</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <View style={styles.center}>
        <View style={[styles.iconWrap, { backgroundColor: colors.primary + '18', borderColor: colors.primary + '44' }]}>
          <Ionicons name="shield-checkmark-outline" size={48} color={colors.primary} />
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>nascard is locked</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]}>
          {mode === 'blocked'
            ? 'App lock is on, but no PIN or biometrics are set up on this device, so nascard stays locked. Set up a device passcode or biometrics in your phone settings, then reopen nascard.'
            : 'Authenticate to access your cards'}
        </Text>

        {mode === 'checking' ? (
          <ActivityIndicator color={colors.primary} style={{ marginTop: 32 }} />
        ) : mode === 'blocked' ? (
          <TouchableOpacity
            onPress={() => { setMode('checking'); detect(); }}
            style={[styles.unlockBtn, { backgroundColor: colors.primary }]}
            activeOpacity={0.8}
            accessibilityLabel="Try unlocking again"
            accessibilityRole="button"
          >
            <Ionicons name="refresh-outline" size={20} color={colors.primaryForeground} />
            <Text style={[styles.unlockText, { color: colors.primaryForeground }]}>Try Again</Text>
          </TouchableOpacity>
        ) : (
          <>
            <TouchableOpacity
              onPress={tryBiometric}
              style={[styles.unlockBtn, { backgroundColor: colors.primary }]}
              activeOpacity={0.8}
              accessibilityLabel={`Unlock with ${label}`}
              accessibilityRole="button"
            >
              <Ionicons name={icon as any} size={20} color={colors.primaryForeground} />
              <Text style={[styles.unlockText, { color: colors.primaryForeground }]}>
                Unlock with {label}
              </Text>
            </TouchableOpacity>

            {hasPin && (
              <TouchableOpacity
                onPress={() => setMode('pin')}
                style={styles.switchBtn}
                accessibilityLabel="Use PIN instead"
                accessibilityRole="button"
              >
                <Ionicons name="keypad-outline" size={18} color={colors.primary} />
                <Text style={[styles.switchText, { color: colors.primary }]}>Use PIN instead</Text>
              </TouchableOpacity>
            )}
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { ...StyleSheet.absoluteFillObject, zIndex: 999, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 24 },
  center: { alignItems: 'center', paddingHorizontal: 40 },
  shieldWrap: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 32,
  },
  iconWrap: {
    width: 100,
    height: 100,
    borderRadius: 50,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 24,
  },
  title: { fontSize: 22, fontFamily: 'Inter_700Bold', marginBottom: 8, textAlign: 'center' },
  sub: { fontSize: 15, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 22 },
  unlockBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 28,
    paddingVertical: 15,
    borderRadius: 14,
    marginTop: 36,
  },
  unlockText: { fontSize: 16, fontFamily: 'Inter_600SemiBold' },
  switchBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 20, paddingVertical: 8 },
  switchText: { fontSize: 14, fontFamily: 'Inter_500Medium' },
});
