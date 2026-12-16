import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { LinearGradient } from 'expo-linear-gradient';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  KeyboardAvoidingView,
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
import { useOrg } from '@/contexts/OrgContext';
import { useColors } from '@/hooks/useColors';
import type { GateSnapshot } from '@/lib/orgGate';

type VerificationResult = {
  valid: boolean;
  reason?: string;
  message?: string;
  member?: any;
  organization?: any;
  verifiedAt?: string;
  offline?: boolean;
};

export default function StaffScannerScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { orgId: orgIdParam } = useLocalSearchParams<{ orgId?: string }>();
  const {
    verifyMemberQR,
    managedOrgs,
    getStaffCode,
    saveStaffCode,
    clearStaffCode,
    downloadGateSnapshot,
    getCachedGateSnapshot,
  } = useOrg();
  // Verification is per-organization with manager authorization; there is
  // no global verify. Manage passes orgId; opened without one, the staff
  // member picks an organization this device manages.
  const [selectedOrgId, setSelectedOrgId] = useState<string | undefined>(orgIdParam || undefined);
  const selectedOrg = managedOrgs.find((o) => o.id === selectedOrgId);

  // Gate staff (non-manager) access: organization ID + staff/scanner
  // code, stored on this device only and sent as x-staff-code.
  const [orgIdInput, setOrgIdInput] = useState('');
  const [staffCodeInput, setStaffCodeInput] = useState('');
  const [savedStaffCode, setSavedStaffCode] = useState<string | null>(null);
  const [staffNotice, setStaffNotice] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<GateSnapshot | null>(null);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [offlineMode, setOfflineMode] = useState(false);

  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationResult, setVerificationResult] = useState<VerificationResult | null>(null);

  // Animations
  const laserAnim = useRef(new Animated.Value(0)).current;
  const resultScale = useRef(new Animated.Value(0.8)).current;
  const resultOpacity = useRef(new Animated.Value(0)).current;
  const pulseAnim = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const loopLaser = () => {
      Animated.sequence([
        Animated.timing(laserAnim, { toValue: 1, duration: 1800, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(laserAnim, { toValue: 0, duration: 1800, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ]).start(loopLaser);
    };
    loopLaser();
  }, [laserAnim]);

  useEffect(() => {
    if (verificationResult) {
      Animated.parallel([
        Animated.spring(resultScale, { toValue: 1, friction: 7, tension: 90, useNativeDriver: true }),
        Animated.timing(resultOpacity, { toValue: 1, duration: 200, useNativeDriver: true }),
      ]).start();
      if (verificationResult.valid) {
        const pulseCycle = () => {
          Animated.sequence([
            Animated.timing(pulseAnim, { toValue: 1.18, duration: 600, useNativeDriver: true }),
            Animated.timing(pulseAnim, { toValue: 1, duration: 600, useNativeDriver: true }),
          ]).start(pulseCycle);
        };
        pulseCycle();
      }
    } else {
      resultScale.setValue(0.8);
      resultOpacity.setValue(0);
      pulseAnim.setValue(1);
    }
  }, [verificationResult]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedOrgId) {
      setSavedStaffCode(null);
      setSnapshot(null);
      return;
    }
    Promise.all([getStaffCode(selectedOrgId), getCachedGateSnapshot(selectedOrgId)])
      .then(([code, cached]) => {
        if (cancelled) return;
        setSavedStaffCode(code);
        setSnapshot(cached);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedOrgId, getStaffCode, getCachedGateSnapshot]);

  const handleSaveStaffAccess = async () => {
    const orgId = (selectedOrgId || orgIdInput.trim()) || undefined;
    const code = staffCodeInput.trim();
    if (!orgId) {
      setStaffNotice('Enter the organization ID your manager gave you, then the staff code.');
      return;
    }
    if (!code) {
      setStaffNotice('Enter the staff/scanner code your manager created for you.');
      return;
    }
    try {
      await saveStaffCode(orgId, code);
      setSelectedOrgId(orgId);
      setSavedStaffCode(code);
      setStaffCodeInput('');
      setStaffNotice('Staff code saved on this device. It will be sent with each verification for this organization.');
    } catch {
      setStaffNotice('The staff code could not be saved on this device. Verification will need manager sign-in instead.');
    }
  };

  const handleClearStaffCode = async () => {
    if (!selectedOrgId) return;
    await clearStaffCode(selectedOrgId).catch(() => {});
    setSavedStaffCode(null);
    setStaffNotice('Staff code removed from this device.');
  };

  const handleDownloadSnapshot = async () => {
    const orgId = selectedOrgId || orgIdInput.trim();
    if (!orgId || snapshotBusy) {
      if (!orgId) setStaffNotice('Choose or enter the organization first, then download its gate snapshot.');
      return;
    }
    setSnapshotBusy(true);
    setStaffNotice(null);
    try {
      const downloaded = await downloadGateSnapshot(orgId, savedStaffCode || staffCodeInput.trim() || null);
      setSelectedOrgId(orgId);
      setSnapshot(downloaded);
      setStaffNotice(
        `Gate snapshot downloaded: ${downloaded.members.length} member${downloaded.members.length === 1 ? '' : 's'} cached for offline verification.`,
      );
    } catch (e: any) {
      setStaffNotice(
        e?.message ||
          'The gate snapshot could not be downloaded. Offline verification still uses any older snapshot on this device.',
      );
    } finally {
      setSnapshotBusy(false);
    }
  };

  const performVerify = async (token: string) => {
    // Online, the scanned token is passed to the server exactly as
    // scanned — signed nq1. tokens are verified server-side. Offline
    // (explicit offline mode, or the server is unreachable), the token
    // is only accepted if its signature verifies against the downloaded
    // gate snapshot and the member is active, not revoked, not expired
    // (lib/orgGate). Anything unverifiable denies access.
    if (!token) return;
    if (!selectedOrgId) {
      setVerificationResult({
        valid: false,
        reason: 'ORG_REQUIRED',
        message: 'Choose the organization first. Do not grant access.',
      });
      return;
    }
    setIsVerifying(true);
    try {
      const res = await verifyMemberQR(token, selectedOrgId, {
        staffCode: savedStaffCode,
        offline: offlineMode,
      });
      setVerificationResult(res);
      await Haptics.notificationAsync(
        res?.valid ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error
      );
    } catch {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setVerificationResult({ valid: false, reason: 'ERROR', message: 'Verification failed. Do not grant access; check the connection and try again.' });
    } finally {
      setIsVerifying(false);
    }
  };

  const handleBarCodeScanned = async ({ data }: { data: string }) => {
    if (scanned || isVerifying) return;
    setScanned(true);
    await performVerify(data);
  };

  const handleManualVerify = async () => {
    const code = manualCode.trim();
    if (!code || isVerifying) return;
    // Manual entry only works with the member's current signed QR code
    // (nq1.…), which expires in about 60 seconds. Member codes and old
    // static tokens are not accepted — do not grant access for them.
    if (!code.startsWith('nq1.')) {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setVerificationResult({
        valid: false,
        reason: 'STATIC_QR_REVOKED',
        message:
          'That is not a current signed QR code. Member codes and old static tokens are no longer accepted — ask the member to open their pass in the app and scan the live QR code. Do not grant access.',
      });
      return;
    }
    await performVerify(code);
  };

  const handleResetScan = () => {
    setVerificationResult(null);
    setScanned(false);
    setManualCode('');
  };

  const topPad = Platform.OS === 'web' ? 67 : insets.top;
  const isValid = verificationResult?.valid;
  const reasonCode = (verificationResult?.reason || '').toUpperCase();
  const isExpiredResult = !isValid && reasonCode.includes('EXPIRED');
  const isRevokedResult = !isValid && reasonCode.includes('REVOKED');
  const resultTitle = isValid
    ? '✅  ACCESS GRANTED'
    : isExpiredResult
      ? '⏰  PASS EXPIRED — ACCESS DENIED'
      : isRevokedResult
        ? '🚫  PASS REVOKED — ACCESS DENIED'
        : '🚫  ACCESS DENIED';
  const accentColor = isValid ? '#10B981' : '#EF4444';
  const bgTop = isValid ? '#022c22' : '#450a0a';
  const bgBot = isValid ? '#064E3B' : '#7F1D1D';
  const member = verificationResult?.member;
  const org = verificationResult?.organization;
  // Photo + custom fields as returned by the verify response (field
  // names have varied: photoUri/photoUrl, customFieldsData/customFields).
  const memberPhotoUri: string | null =
    member?.photoUri || member?.photoUrl || member?.photo || member?.imageUri || null;
  const rawCustomFields =
    member?.customFieldsData || member?.customFields || member?.fields || null;
  const memberCustomFields: [string, string][] =
    rawCustomFields && typeof rawCustomFields === 'object'
      ? Object.entries(rawCustomFields)
          .filter(([k, v]) => v !== null && v !== undefined && String(v).trim() !== '' && !/token|secret|password|pin/i.test(k))
          .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)])
      : [];
  const memberDisplayName = member?.memberName || member?.name || member?.displayName || 'Member';
  const memberCodeSuffix = member?.id ? String(member.id).slice(-6) : null;
  const verifiedTime = verificationResult?.verifiedAt
    ? new Date(verificationResult.verifiedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const laserTranslate = laserAnim.interpolate({ inputRange: [0, 1], outputRange: [0, 216] });

  return (
    <KeyboardAvoidingView style={styles.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {/* Camera / Fallback */}
      {Platform.OS !== 'web' && permission?.granted ? (
        <CameraView
          style={StyleSheet.absoluteFillObject}
          facing="back"
          onBarcodeScanned={scanned ? undefined : handleBarCodeScanned}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        />
      ) : (
        <View style={[StyleSheet.absoluteFillObject, styles.webFallback]}>
          <Ionicons name="scan-outline" size={72} color="#1E3A5F" />
          <Text style={styles.webFallbackText}>Gate Scanner Ready</Text>
          <Text style={styles.webFallbackSub}>Point camera at the member's live signed QR code{`\n`}or paste that signed code manually below. Verification uses the server, or the downloaded gate snapshot when offline.</Text>
        </View>
      )}

      {/* Dark gradient vignettes */}
      <LinearGradient colors={['rgba(0,0,0,0.75)', 'transparent']} style={styles.topVignette} pointerEvents="none" />
      <LinearGradient colors={['transparent', 'rgba(0,0,0,0.82)']} style={styles.bottomVignette} pointerEvents="none" />

      {/* Header */}
      <View style={[styles.headerOverlay, { paddingTop: topPad + 6 }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.closeBtn} hitSlop={12} accessibilityLabel="Close scanner" accessibilityRole="button">
          <Ionicons name="chevron-back-circle" size={34} color="#FFFFFF" />
        </TouchableOpacity>
        <View style={styles.headerTitleBox}>
          <View style={styles.headerBadge}>
            <Ionicons name="shield-checkmark" size={13} color="#38BDF8" />
            <Text style={styles.headerBadgeText}>STAFF CHECK-IN</Text>
          </View>
          <Text style={styles.headerTitle}>{selectedOrg ? `${selectedOrg.name} Scanner` : 'Gate Scanner'}</Text>
        </View>
        <View style={{ width: 34 }} />
      </View>

      {/* Viewfinder */}
      <View style={styles.viewfinderContainer}>
        <View style={styles.viewfinderFrame}>
          <View style={[styles.corner, styles.topLeft]} />
          <View style={[styles.corner, styles.topRight]} />
          <View style={[styles.corner, styles.bottomLeft]} />
          <View style={[styles.corner, styles.bottomRight]} />
          {!scanned && (
            <Animated.View style={[styles.laserLine, { transform: [{ translateY: laserTranslate }] }]} />
          )}
          {isVerifying && (
            <View style={styles.verifyingOverlay}>
              <Ionicons name="sync" size={28} color="#38BDF8" />
              <Text style={styles.verifyingText}>Verifying…</Text>
            </View>
          )}
        </View>
        <Text style={styles.viewfinderHint}>
          {isVerifying ? 'Checking with the server… this can take up to a minute' : 'Align QR code within frame'}
        </Text>
      </View>

      {/* Footer Manual Entry */}
      <ScrollView
        style={[styles.footerOverlay, { maxHeight: '58%' }]}
        contentContainerStyle={{ gap: 10, paddingBottom: insets.bottom + 16 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {!permission?.granted && Platform.OS !== 'web' ? (
          <TouchableOpacity style={styles.permBtn} onPress={requestPermission} accessibilityLabel="Allow camera access" accessibilityRole="button">
            <Ionicons name="camera" size={18} color="#000000" />
            <Text style={styles.permBtnText}>Allow Camera Access</Text>
          </TouchableOpacity>
        ) : null}
        {!orgIdParam && managedOrgs.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {managedOrgs.map((o) => (
              <TouchableOpacity
                key={o.id}
                onPress={() => setSelectedOrgId(o.id)}
                accessibilityLabel={`Verify passes for ${o.name}`}
                accessibilityRole="button"
                accessibilityState={{ selected: selectedOrgId === o.id }}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 9,
                  borderRadius: 20,
                  backgroundColor: selectedOrgId === o.id ? '#38BDF8' : 'rgba(15,23,42,0.9)',
                  borderWidth: 1,
                  borderColor: '#1E3A5F',
                }}
              >
                <Text style={{ color: selectedOrgId === o.id ? '#0F172A' : '#FFFFFF', fontSize: 13, fontFamily: 'Inter_700Bold' }}>
                  {o.name}
                </Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        ) : null}
        {!selectedOrgId ? (
          <Text style={{ color: '#FCA5A5', fontSize: 13, fontFamily: 'Inter_600SemiBold', textAlign: 'center' }}>
            {managedOrgs.length === 0
              ? 'Passes are verified per organization. Managers: open the scanner from your dashboard. Gate staff: enter the organization ID and staff code below.'
              : 'Choose the organization above, or enter an organization ID and staff code below.'}
          </Text>
        ) : null}

        {/* Gate staff access + offline snapshot */}
        <View
          style={{
            backgroundColor: 'rgba(15,23,42,0.92)',
            borderWidth: 1,
            borderColor: '#1E3A5F',
            borderRadius: 14,
            padding: 10,
            gap: 8,
          }}
        >
          {!orgIdParam ? (
            <TextInput
              style={[styles.manualInput, { height: 42 }]}
              placeholder="Organization ID (gate staff)"
              accessibilityLabel="Organization ID for gate staff verification"
              placeholderTextColor="#64748B"
              value={orgIdInput}
              onChangeText={setOrgIdInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
          ) : null}
          {savedStaffCode ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Ionicons name="key" size={15} color="#38BDF8" />
              <Text style={{ flex: 1, color: '#E2E8F0', fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>
                Staff code saved on this device for this organization.
              </Text>
              <TouchableOpacity
                onPress={handleClearStaffCode}
                accessibilityLabel="Remove saved staff code"
                accessibilityRole="button"
                style={{ padding: 4 }}
              >
                <Text style={{ color: '#FCA5A5', fontSize: 12, fontFamily: 'Inter_700Bold' }}>Remove</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.manualRow}>
              <TextInput
                style={[styles.manualInput, { height: 42 }]}
                placeholder="Staff / scanner code"
                accessibilityLabel="Staff scanner code from your manager"
                placeholderTextColor="#64748B"
                value={staffCodeInput}
                onChangeText={setStaffCodeInput}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
              />
              <TouchableOpacity
                style={[styles.verifyBtn, { height: 42 }]}
                onPress={handleSaveStaffAccess}
                accessibilityLabel="Save staff code on this device"
                accessibilityRole="button"
              >
                <Text style={styles.verifyBtnText}>SAVE</Text>
              </TouchableOpacity>
            </View>
          )}
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TouchableOpacity
              style={[styles.verifyBtn, { flex: 1, height: 42, opacity: snapshotBusy ? 0.6 : 1 }]}
              onPress={handleDownloadSnapshot}
              disabled={snapshotBusy}
              accessibilityLabel="Download offline gate snapshot"
              accessibilityRole="button"
            >
              <Ionicons name="download-outline" size={16} color="#0F172A" />
              <Text style={styles.verifyBtnText}>
                {snapshotBusy ? 'Downloading…' : 'Download Gate Snapshot'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.verifyBtn,
                {
                  height: 42,
                  backgroundColor: offlineMode ? '#F59E0B' : 'rgba(15,23,42,0.9)',
                  borderWidth: 1,
                  borderColor: offlineMode ? '#F59E0B' : '#1E3A5F',
                },
              ]}
              onPress={() => setOfflineMode((v) => !v)}
              accessibilityLabel="Verify offline against downloaded snapshot"
              accessibilityRole="switch"
              accessibilityState={{ checked: offlineMode }}
            >
              <Text style={[styles.verifyBtnText, { color: offlineMode ? '#0F172A' : '#E2E8F0' }]}>
                Offline {offlineMode ? 'ON' : 'OFF'}
              </Text>
            </TouchableOpacity>
          </View>
          <Text style={{ color: 'rgba(255,255,255,0.65)', fontSize: 11, fontFamily: 'Inter_400Regular', lineHeight: 15 }}>
            {snapshot
              ? `Snapshot on this device: ${snapshot.members.length} member${snapshot.members.length === 1 ? '' : 's'}${
                  snapshot.downloadedAt || snapshot.generatedAt
                    ? ` · downloaded ${new Date(snapshot.downloadedAt || snapshot.generatedAt || '').toLocaleString()}`
                    : ''
                }. Offline checks deny revoked, pending and expired passes.`
              : 'No gate snapshot downloaded yet. Download one while online (manager sign-in or staff code) so passes can be verified without a connection.'}
          </Text>
          {staffNotice ? (
            <Text style={{ color: '#7DD3FC', fontSize: 12, fontFamily: 'Inter_600SemiBold', lineHeight: 16 }}>
              {staffNotice}
            </Text>
          ) : null}
        </View>
        <View style={styles.manualRow}>
          <TextInput
            style={styles.manualInput}
            placeholder="Or paste the signed QR code (nq1.…)…"
            accessibilityLabel="Signed QR code from the member's live pass"
            placeholderTextColor="#64748B"
            value={manualCode}
            onChangeText={setManualCode}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={handleManualVerify}
          />
          <TouchableOpacity
            accessibilityLabel="Verify entered code"
            accessibilityRole="button"
            style={[styles.verifyBtn, isVerifying && { opacity: 0.6 }]}
            onPress={handleManualVerify}
            disabled={isVerifying}
          >
            <Ionicons name="checkmark" size={20} color="#0F172A" />
            <Text style={styles.verifyBtnText}>{isVerifying ? '…' : 'GO'}</Text>
          </TouchableOpacity>
        </View>
        <Text style={{ color: 'rgba(255,255,255,0.65)', fontSize: 12, fontFamily: 'Inter_400Regular', textAlign: 'center', lineHeight: 17 }}>
          Manual entry only works with the current signed QR code from the member's live
          pass (starts with nq1., expires in about 60 seconds). Member codes and old
          static tokens will be rejected.
        </Text>
      </ScrollView>

      {/* Verification Result Modal */}
      <Modal visible={!!verificationResult} transparent animationType="none">
        <View style={styles.modalOverlay}>
          <Animated.View style={{ transform: [{ scale: resultScale }], opacity: resultOpacity, width: '100%', maxWidth: 400, maxHeight: '92%' }}>
            <ScrollView showsVerticalScrollIndicator={false}>
            <LinearGradient colors={[bgTop, bgBot]} style={styles.resultCard} start={{ x: 0, y: 0 }} end={{ x: 0.3, y: 1 }}>
              {/* Result header */}
              <View style={styles.resultHeader}>
                <Animated.View style={[styles.iconRing, { borderColor: accentColor, transform: [{ scale: pulseAnim }] }]}>
                  <Ionicons name={isValid ? 'checkmark-circle' : 'close-circle'} size={52} color={accentColor} />
                </Animated.View>
                <Text style={[styles.resultStatusText, { color: accentColor }]}>
                  {resultTitle}
                </Text>
                {verificationResult?.message ? (
                  <Text style={styles.resultMessage}>{verificationResult.message}</Text>
                ) : null}
              </View>

              {/* Member card */}
              {member && (
                <View style={styles.memberCard}>
                  <View style={styles.memberPhotoRow}>
                    {memberPhotoUri ? (
                      <Image
                        source={{ uri: memberPhotoUri }}
                        style={[styles.memberPhoto, { borderColor: accentColor }]}
                        contentFit="cover"
                      />
                    ) : (
                      <View style={[styles.memberPhotoPlaceholder, { borderColor: accentColor }]}>
                        <Ionicons name="person" size={28} color={accentColor} />
                      </View>
                    )}
                    <View style={styles.memberNameBlock}>
                      <Text style={styles.memberName}>{memberDisplayName}</Text>
                      {memberCodeSuffix ? (
                        <Text style={styles.memberOrg}>Member code ····{memberCodeSuffix}</Text>
                      ) : null}
                      {org?.name ? <Text style={styles.memberOrg}>{org.name}</Text> : null}
                      <View style={[styles.statusPill, { backgroundColor: isValid ? '#10B981' : '#EF4444' }]}>
                        <Text style={styles.statusPillText}>
                          {(member.status || (isValid ? 'ACTIVE' : 'NOT VERIFIED')).toUpperCase()}
                        </Text>
                      </View>
                    </View>
                  </View>

                  <View style={[styles.divider, { backgroundColor: `${accentColor}30` }]} />

                  {memberCustomFields.length > 0 ? (
                    <View style={styles.fieldsGrid}>
                      {memberCustomFields.map(([k, v]) => (
                        <View key={k} style={styles.fieldItem}>
                          <Text style={styles.fieldLabel}>{k}</Text>
                          <Text style={styles.fieldVal}>{v}</Text>
                        </View>
                      ))}
                    </View>
                  ) : isValid ? (
                    <Text style={{ color: 'rgba(255,255,255,0.55)', fontSize: 12, fontFamily: 'Inter_400Regular' }}>
                      No custom fields were returned for this member — check the photo
                      and name above against the person in front of you.
                    </Text>
                  ) : null}
                  {member.expiresAt ? (
                    <View style={styles.fieldItem}>
                      <Text style={styles.fieldLabel}>Pass expires</Text>
                      <Text style={styles.fieldVal}>{new Date(member.expiresAt).toLocaleDateString()}</Text>
                    </View>
                  ) : null}

                  <View style={styles.timestampRow}>
                    <Ionicons name="time-outline" size={13} color="rgba(255,255,255,0.5)" />
                    <Text style={styles.timestampText}>
                      {isValid ? 'Verified' : 'Checked'} at {verifiedTime}
                      {verificationResult?.offline ? ' · offline snapshot' : ''}
                    </Text>
                  </View>
                </View>
              )}

              <TouchableOpacity style={styles.nextScanBtn} onPress={handleResetScan} accessibilityLabel="Scan next member" accessibilityRole="button">
                <Ionicons name="scan" size={18} color="#0F172A" />
                <Text style={styles.nextScanBtnText}>Scan Next Member</Text>
              </TouchableOpacity>
            </LinearGradient>
            </ScrollView>
          </Animated.View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
  webFallback: { alignItems: 'center', justifyContent: 'center', flex: 1, backgroundColor: '#020817', gap: 14, padding: 24 },
  webFallbackText: { fontSize: 20, fontFamily: 'Inter_700Bold', color: '#CBD5E1' },
  webFallbackSub: { fontSize: 14, fontFamily: 'Inter_400Regular', color: '#475569', textAlign: 'center', lineHeight: 22 },
  topVignette: { position: 'absolute', top: 0, left: 0, right: 0, height: 180, zIndex: 2 },
  bottomVignette: { position: 'absolute', bottom: 0, left: 0, right: 0, height: 260, zIndex: 2 },
  headerOverlay: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 12, zIndex: 10 },
  closeBtn: { padding: 2 },
  headerTitleBox: { alignItems: 'center', gap: 3 },
  headerBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: 'rgba(56,189,248,0.15)', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 20, borderWidth: 1, borderColor: 'rgba(56,189,248,0.3)' },
  headerBadgeText: { fontSize: 10, fontFamily: 'Inter_700Bold', color: '#38BDF8', letterSpacing: 1.5 },
  headerTitle: { fontSize: 17, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  viewfinderContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', zIndex: 5, gap: 20 },
  viewfinderFrame: { width: 240, height: 240, position: 'relative', overflow: 'hidden' },
  corner: { position: 'absolute', width: 28, height: 28, borderColor: '#38BDF8' },
  topLeft: { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 10 },
  topRight: { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 10 },
  bottomLeft: { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 10 },
  bottomRight: { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 10 },
  laserLine: { position: 'absolute', left: 4, right: 4, height: 2, backgroundColor: '#38BDF8', borderRadius: 2, shadowColor: '#38BDF8', shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.9, shadowRadius: 8, elevation: 4 },
  verifyingOverlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.55)', gap: 8 },
  verifyingText: { fontSize: 14, fontFamily: 'Inter_700Bold', color: '#38BDF8' },
  viewfinderHint: { fontSize: 13, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.65)', textAlign: 'center' },
  footerOverlay: { position: 'absolute', bottom: 0, left: 0, right: 0, paddingHorizontal: 16, gap: 10, zIndex: 10 },
  permBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 46, backgroundColor: '#38BDF8', borderRadius: 12 },
  permBtnText: { fontSize: 14, fontFamily: 'Inter_700Bold', color: '#000000' },
  manualRow: { flexDirection: 'row', gap: 10 },
  manualInput: { flex: 1, height: 50, backgroundColor: 'rgba(15,23,42,0.9)', borderRadius: 14, paddingHorizontal: 16, color: '#FFFFFF', fontSize: 14, fontFamily: 'Inter_400Regular', borderWidth: 1, borderColor: '#1E3A5F' },
  verifyBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 18, height: 50, backgroundColor: '#38BDF8', borderRadius: 14, justifyContent: 'center' },
  verifyBtnText: { fontSize: 14, fontFamily: 'Inter_700Bold', color: '#0F172A' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.88)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  resultCard: { width: '100%', borderRadius: 28, padding: 24, gap: 20, borderWidth: 1, borderColor: 'rgba(255,255,255,0.08)' },
  resultHeader: { alignItems: 'center', gap: 12 },
  iconRing: { width: 90, height: 90, borderRadius: 45, borderWidth: 2, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.3)' },
  resultStatusText: { fontSize: 18, fontFamily: 'Inter_700Bold', letterSpacing: 0.5 },
  resultMessage: { fontSize: 13, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.75)', textAlign: 'center', lineHeight: 20 },
  memberCard: { backgroundColor: 'rgba(0,0,0,0.3)', borderRadius: 18, padding: 16, gap: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)' },
  memberPhotoRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  memberPhoto: { width: 84, height: 84, borderRadius: 42, borderWidth: 2.5 },
  memberPhotoPlaceholder: { width: 84, height: 84, borderRadius: 42, borderWidth: 2.5, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.06)' },
  memberNameBlock: { flex: 1, gap: 4 },
  memberName: { fontSize: 18, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  memberOrg: { fontSize: 12, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.6)' },
  statusPill: { alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 3, borderRadius: 20, marginTop: 2 },
  statusPillText: { fontSize: 10, fontFamily: 'Inter_700Bold', color: '#FFFFFF', letterSpacing: 1 },
  divider: { height: 1, borderRadius: 1 },
  fieldsGrid: { gap: 8 },
  fieldItem: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  fieldLabel: { fontSize: 12, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.55)', flex: 1 },
  fieldVal: { fontSize: 13, fontFamily: 'Inter_700Bold', color: '#FFFFFF', flex: 1, textAlign: 'right' },
  timestampRow: { flexDirection: 'row', alignItems: 'center', gap: 5, justifyContent: 'flex-end' },
  timestampText: { fontSize: 11, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.4)' },
  nextScanBtn: { flexDirection: 'row', height: 52, backgroundColor: '#FFFFFF', borderRadius: 14, alignItems: 'center', justifyContent: 'center', gap: 8 },
  nextScanBtnText: { fontSize: 15, fontFamily: 'Inter_700Bold', color: '#0F172A' },
});
