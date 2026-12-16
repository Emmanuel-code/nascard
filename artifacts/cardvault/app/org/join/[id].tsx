import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
import { useCards } from '@/contexts/CardContext';
import {
  formatInviteExpiry,
  getPendingPayment,
  useOrg,
  type PendingPayment,
} from '@/contexts/OrgContext';
import { useColors } from '@/hooks/useColors';
import type { Organization } from '@/types/card';

import * as ImagePicker from 'expo-image-picker';
import { Image } from 'expo-image';
import { pauseAppLock } from '@/lib/appLock';

export default function MemberJoinScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { cards } = useCards();
  const { getOrgDetails, joinOrg, initializePayment, recoverPass } = useOrg();

  const [org, setOrg] = useState<Organization | null>(null);
  const [isLoadingOrg, setIsLoadingOrg] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);

  // Form State
  const [memberName, setMemberName] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  // Invite code: echoed by getOrgDetails when the route param was the
  // invite code. An org-id link carries no code (public DTO omits it),
  // so the member is prompted for it below.
  const [inviteCode, setInviteCode] = useState('');
  const [needsInviteCode, setNeedsInviteCode] = useState(false);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [customFieldsData, setCustomFieldsData] = useState<Record<string, string>>({});
  // Consent + age declaration. Consent is required to join; a member
  // under 18 also needs a named parent/guardian who consents.
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [isMinor, setIsMinor] = useState(false);
  const [guardianName, setGuardianName] = useState('');
  const [guardianContact, setGuardianContact] = useState('');
  const [guardianConsent, setGuardianConsent] = useState(false);
  const joinConsent = {
    consentAccepted,
    isMinor,
    guardianName: isMinor ? guardianName.trim() : undefined,
    guardianContact: isMinor ? guardianContact.trim() : undefined,
    guardianConsent: isMinor ? guardianConsent : undefined,
  };
  const [isSubmitting, setIsSubmitting] = useState(false);
  // A member payment started earlier on this device that never verified
  // (app killed / checkout died). Offer recovery instead of paying twice.
  const [pendingPayment, setPendingPayment] = useState<PendingPayment | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);

  const handlePickPhoto = async () => {
    pauseAppLock(180000);
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission Needed', 'nascard needs camera roll access to let you upload a photo for your card.');
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.7,
    });
    if (!res.canceled && res.assets[0]?.uri) {
      setPhotoUri(res.assets[0].uri);
    }
  };

  useEffect(() => {
    if (!id) return;
    setIsLoadingOrg(true);
    getOrgDetails(id)
      .then((res) => {
        if (res) {
          setOrg(res);
          if (res.inviteCode) {
            setInviteCode(res.inviteCode);
            setNeedsInviteCode(false);
          } else if (id && id.toLowerCase() !== res.id.toLowerCase()) {
            // Route param was not the org id, so it was the invite code
            // the server just accepted for the lookup.
            setInviteCode(id);
            setNeedsInviteCode(false);
          } else {
            setNeedsInviteCode(true);
          }
          // initialize custom fields defaults
          const initData: Record<string, string> = {};
          res.customFields.forEach((field: any) => {
            const fKey = field.key || field.id || field.label;
            initData[fKey] = '';
          });
          setCustomFieldsData(initData);
        }
      })
      .catch(() => setOrg(null))
      .finally(() => setIsLoadingOrg(false));
  }, [id, getOrgDetails, loadAttempt]);

  useEffect(() => {
    if (!org) return;
    let cancelled = false;
    getPendingPayment().then((pending) => {
      if (!cancelled && pending?.kind === 'member' && pending.orgId === org.id) {
        setPendingPayment(pending);
        if (pending.email) setMemberEmail((prev) => prev || pending.email);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [org]);

  const handleRecoverPass = async () => {
    if (!org || !pendingPayment || isRecovering) return;
    setIsRecovering(true);
    try {
      const result = await recoverPass(
        org.id,
        pendingPayment.reference,
        memberEmail.trim() || pendingPayment.email,
      );
      if (result.pending) {
        // Paid, awaiting manager approval — no pass yet. Keep the
        // recovery reference; do not pay again.
        Alert.alert(
          'Awaiting Approval',
          result.message ||
            'Your payment was received and your application is awaiting manager approval. Recover your pass here once approved — do not pay again.',
        );
        return;
      }
      setPendingPayment(null);
      Alert.alert(
        'Pass Recovered! 🎉',
        `Your ${result.organization?.name || org.name} Pass has been added to your nascard Wallet. You were not charged again.`,
        [{ text: 'View Card', onPress: () => router.replace(`/card/${result.card.id}` as any) }],
      );
    } catch (e: any) {
      Alert.alert(
        'Pass Not Recovered Yet',
        `${e?.message || 'Recovery could not be confirmed.'}\n\nPayment reference: ${pendingPayment.reference}\nKeep this reference and do not pay again until this is resolved.`,
      );
    } finally {
      setIsRecovering(false);
    }
  };

  const startPaidJoin = async () => {
    if (!org || isSubmitting) return;
    setIsSubmitting(true);
    try {
      // initializePayment persists the pending reference before checkout
      // opens and sends the photo + custom fields to the server.
      const payInit = await initializePayment(org.id, memberEmail.trim(), org.membershipFee, memberName.trim(), {
        inviteCode: inviteCode.trim(),
        customFieldsData,
        photoUri,
        ...joinConsent,
      });
      const authUrl = payInit.authorization_url || (payInit as any).authorizationUrl || '';
      router.push({
        pathname: '/org/payment' as any,
        params: {
          orgId: org.id,
          authorizationUrl: authUrl,
          reference: payInit.reference,
          amount: String(org.membershipFee),
          memberName: memberName.trim(),
          memberEmail: memberEmail.trim(),
          inviteCode: inviteCode.trim(),
          photoUri: photoUri || '',
          customFieldsData: JSON.stringify(customFieldsData),
        },
      });
    } catch (e: any) {
      console.error('💳 [CLAIM PASS ERROR]:', e);
      Alert.alert('Payment Not Started', e?.message || 'Payment could not be started, so no charge was made. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleJoinSubmit = async () => {
    if (isSubmitting) return;

    if (!memberName.trim()) {
      Alert.alert('Required', 'Please enter your full name as it should appear on the card.');
      return;
    }

    if (org) {
      // Prevent duplicate pass generation if member already has this org pass
      const existingCard = cards.find((c) => c.orgId === org.id);
      if (existingCard) {
        Alert.alert(
          'Already Claimed! 💳',
          `You already have an active pass for ${org.name} in your nascard Wallet.`,
          [{ text: 'View Card', onPress: () => router.replace(`/card/${existingCard.id}` as any) }]
        );
        return;
      }

      // Check passport photo requirement
      if ((org.requirePhoto ?? true) && !photoUri) {
        Alert.alert('Passport Photo Required', 'Please upload a passport photo or selfie for your digital ID pass.');
        return;
      }

      // Validate required custom fields
      for (const field of org.customFields) {
        const fKey = field.key || (field as any).id || field.label;
        if (field.required && !customFieldsData[fKey]?.trim()) {
          Alert.alert('Required Field', `Please enter your ${field.label}.`);
          return;
        }
      }
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(memberEmail.trim())) {
      Alert.alert('Email Required', 'Please enter a valid email address — it is required to claim your pass.');
      return;
    }
    if (!inviteCode.trim()) {
      Alert.alert(
        'Invite Code Required',
        'Enter the invite code from your organization to claim your pass. This link alone is not enough.',
      );
      return;
    }
    if (!consentAccepted) {
      Alert.alert(
        'Consent Required',
        'Please read the privacy notice and tick the consent box so the organization can receive your details and issue your pass.',
      );
      return;
    }
    if (isMinor && (!guardianName.trim() || !guardianContact.trim())) {
      Alert.alert(
        'Guardian Details Required',
        'For a member under 18, enter a parent/guardian name and a phone number or email for them.',
      );
      return;
    }
    if (isMinor && !guardianConsent) {
      Alert.alert(
        'Guardian Consent Required',
        'A parent/guardian must tick the guardian consent box for a member under 18 to join.',
      );
      return;
    }

    // Paid org → confirm the exact amount (charged in GHS) before any
    // payment is initialized.
    if (org && org.membershipFee > 0) {
      Alert.alert(
        'Confirm Payment',
        `You will pay GH₵${org.membershipFee.toLocaleString()} (${(org.membershipFeeInterval || 'one_time').replace('_', ' ')}) for your ${org.name} pass.\n\nThis is charged in Ghana cedis (GHS) via Paystack — Mobile Money or card.${org.joinApprovalRequired ? '\n\nThis organization requires manager approval: paying sends your application, and your pass is only issued if the manager approves it.' : ''} Continue?`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: `Pay GH₵${org.membershipFee.toLocaleString()}`, onPress: () => void startPaidJoin() },
        ],
      );
      return;
    }

    setIsSubmitting(true);
    try {

      if (!org) {
        Alert.alert(
          'Organization Not Found',
          'This invite code does not match a real nascard organization, so no pass was issued.',
        );
        return;
      }

      // Free org → server issues the card
      const result = await joinOrg(org.id, {
        memberName: memberName.trim(),
        memberEmail: memberEmail.trim(),
        inviteCode: inviteCode.trim(),
        photoUri,
        customFieldsData,
        ...joinConsent,
      });

      const orgName = result.organization?.name || org?.name || 'Organization';

      if (result.pending) {
        Alert.alert(
          'Application Sent — Awaiting Approval',
          result.message ||
            `Your application to join ${orgName} was sent. No pass has been issued yet — the organization manager must approve it first.`,
          [{ text: 'Done', onPress: () => router.back() }],
        );
        return;
      }

      Alert.alert(
        'Pass Claimed! 🎉',
        `Your ${orgName} Pass has been added to your nascard Wallet.`,
        [{ text: 'View Card', onPress: () => router.replace(`/card/${result.card.id}` as any) }],
      );
    } catch (e: any) {
      console.error('💳 [CLAIM PASS ERROR]:', e);
      Alert.alert('Pass Not Issued', e?.message || 'Failed to claim pass. Nothing was added to your wallet; please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  if (isLoadingOrg) {
    return (
      <View style={[styles.root, styles.center, { backgroundColor: colors.background }]}>
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={[styles.loadingText, { color: colors.foreground }]}>Loading Organization Details...</Text>
        <Text style={{ color: colors.mutedForeground, textAlign: 'center', paddingHorizontal: 32 }}>
          This can take up to a minute while the server wakes up.
        </Text>
      </View>
    );
  }

  if (!org) {
    return (
      <View style={[styles.root, styles.center, { backgroundColor: colors.background, paddingHorizontal: 32 }]}>
        <Ionicons name="alert-circle-outline" size={40} color={colors.primary} />
        <Text style={[styles.loadingText, { color: colors.foreground, textAlign: 'center' }]}>
          Organization not found
        </Text>
        <Text style={{ color: colors.mutedForeground, textAlign: 'center' }}>
          This invite code does not match a real nascard organization, or the server could not be
          reached. No pass can be issued until the organization is confirmed.
        </Text>
        <TouchableOpacity
          onPress={() => setLoadAttempt((n) => n + 1)}
          accessibilityLabel="Try loading the organization again"
          accessibilityRole="button"
          style={{ backgroundColor: colors.primary, paddingHorizontal: 24, paddingVertical: 12, borderRadius: 12 }}
        >
          <Text style={{ color: colors.primaryForeground, fontFamily: 'Inter_700Bold' }}>Try Again</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => router.back()}
          accessibilityLabel="Go back"
          accessibilityRole="button"
        >
          <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}>Go Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const primaryColor = org?.primaryColor || colors.primary;
  const accentColor = org?.accentColor || colors.primaryForeground;
  // Only an explicit server 'verified' counts. Anyone can create an org,
  // so unverified/pending/missing must read as NOT verified.
  const isOrgVerified = org.verificationStatus === 'verified';
  const verificationLabel = isOrgVerified
    ? 'Verified organization'
    : org.verificationStatus === 'pending'
      ? 'Verification pending — not yet verified'
      : 'Unverified organization';

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.root, { backgroundColor: colors.background }]}
    >
      {/* Top Bar */}
      <View style={[styles.topBar, { paddingTop: topPad + 8, borderColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} accessibilityLabel="Close join organization" accessibilityRole="button">
          <Ionicons name="close" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.topTitle, { color: colors.foreground }]}>Join Organization</Text>
        <View style={{ width: 24 }} />
      </View>

      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 180 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Org Banner Card */}
        <View style={[styles.orgBanner, { backgroundColor: primaryColor }]}>
          <View style={styles.badgeRow}>
            <View style={[styles.badgeTag, { backgroundColor: accentColor }]}>
              <Text style={[styles.badgeTagText, { color: primaryColor }]}>
                {org?.category.toUpperCase() || 'PARTNER PASS'}
              </Text>
            </View>
            <Ionicons name="shield-checkmark" size={20} color={accentColor} />
          </View>

          <Text style={styles.orgName}>{org?.name || 'Partner Pass'}</Text>
          <Text style={styles.orgLoc}>
            <Ionicons name="location-outline" size={13} color="rgba(255,255,255,0.8)" />{' '}
            {org?.location || 'Digital Pass'}
          </Text>

          <Text style={styles.orgDesc}>{org?.description || 'Receive your digital pass.'}</Text>

          {org?.membershipFee && org.membershipFee > 0 ? (
            <View style={[styles.feePill, { backgroundColor: 'rgba(255,255,255,0.2)' }]}>
              <Ionicons name="card" size={14} color="#FFFFFF" />
              <Text style={styles.feePillText}>
                GH₵{org.membershipFee.toLocaleString()} / {(org.membershipFeeInterval || 'one_time').replace('_', ' ')}
                {org.membershipFeeDescription ? `  •  ${org.membershipFeeDescription}` : ''}
              </Text>
            </View>
          ) : (
            <View style={[styles.feePill, { backgroundColor: 'rgba(255,255,255,0.2)' }]}>
              <Ionicons name="checkmark-circle" size={14} color="#FFFFFF" />
              <Text style={styles.feePillText}>Free Digital Pass</Text>
            </View>
          )}
          {formatInviteExpiry(org) ? (
            <View style={[styles.feePill, { backgroundColor: 'rgba(255,255,255,0.2)', flexDirection: 'row', alignItems: 'center', gap: 6 }]}>
              <Ionicons name="time-outline" size={14} color="#FFFFFF" />
              <Text style={styles.feePillText}>{formatInviteExpiry(org)}</Text>
            </View>
          ) : null}

          <View
            style={[
              styles.feePill,
              {
                backgroundColor: isOrgVerified ? 'rgba(16,185,129,0.35)' : 'rgba(245,158,11,0.35)',
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              },
            ]}
          >
            <Ionicons
              name={isOrgVerified ? 'shield-checkmark' : 'shield-outline'}
              size={14}
              color="#FFFFFF"
            />
            <Text style={styles.feePillText}>{verificationLabel}</Text>
          </View>
          {!isOrgVerified ? (
            <Text style={{ color: 'rgba(255,255,255,0.92)', fontSize: 12, fontFamily: 'Inter_400Regular', lineHeight: 17 }}>
              nascard has not verified this organization. Only share your details and photo —
              and only pay — if you know and trust the people who sent you this invite.
            </Text>
          ) : null}
          {org.joinApprovalRequired ? (
            <View style={[styles.feePill, { backgroundColor: 'rgba(255,255,255,0.2)', flexDirection: 'row', alignItems: 'center', gap: 6 }]}>
              <Ionicons name="hourglass-outline" size={14} color="#FFFFFF" />
              <Text style={styles.feePillText}>
                Approval required — a manager must approve your application before your pass is issued.
              </Text>
            </View>
          ) : null}
        </View>

        {/* Unfinished payment recovery */}
        {pendingPayment ? (
          <View style={[styles.formCard, { backgroundColor: colors.card, borderColor: colors.primary }]}>
            <Text style={[styles.formTitle, { color: colors.foreground }]}>Already paid for this pass?</Text>
            <Text style={[styles.formSub, { color: colors.mutedForeground }]}>
              A payment was started on this device and never finished verifying. If you completed
              it, recover your pass here — do not pay again.
            </Text>
            <Text selectable style={{ fontSize: 12, fontFamily: 'Inter_600SemiBold', color: colors.foreground }}>
              Payment reference: {pendingPayment.reference}
            </Text>
            <TouchableOpacity
              style={[styles.claimBtn, { backgroundColor: colors.primary }]}
              onPress={handleRecoverPass}
              disabled={isRecovering}
              accessibilityLabel="Recover my paid pass"
              accessibilityRole="button"
            >
              {isRecovering ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Ionicons name="shield-checkmark-outline" size={20} color="#FFFFFF" />
              )}
              <Text style={styles.claimBtnText}>
                {isRecovering ? 'Checking Payment...' : 'Recover My Pass'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {/* Member Details Form */}
        <View style={[styles.formCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.formTitle, { color: colors.foreground }]}>Enter Your Member Info</Text>
          <Text style={[styles.formSub, { color: colors.mutedForeground }]}>
            This information will appear on your digital card and be checked at check-in.
          </Text>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: colors.foreground }]}>Full Name (Name on Card) *</Text>
            <TextInput
              style={[styles.input, { backgroundColor: colors.secondary, color: colors.foreground, borderColor: colors.border }]}
              placeholder="e.g. John Doe"
              placeholderTextColor={colors.mutedForeground}
              value={memberName}
              onChangeText={setMemberName}
            />
          </View>

          {/* Member Selfie Photo Picker (Only if requirePhoto is enabled by Manager) */}
          {(org?.requirePhoto ?? true) && (
            <View style={styles.fieldGroup}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <Text style={[styles.label, { color: colors.foreground, marginBottom: 0 }]}>Passport Photo / Selfie *</Text>
                <View style={{ backgroundColor: colors.primary + '18', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 }}>
                  <Text style={{ fontSize: 10, fontFamily: 'Inter_700Bold', color: colors.primary }}>REQUIRED FOR ID PASS</Text>
                </View>
              </View>
              <TouchableOpacity
                accessibilityLabel="Upload passport photo"
                accessibilityRole="button"
                style={[styles.photoPickerBtn, { backgroundColor: photoUri ? colors.primary + '12' : colors.secondary, borderColor: photoUri ? colors.primary : colors.border }]}
                onPress={handlePickPhoto}
              >
                {photoUri ? (
                  <View style={styles.photoPreviewRow}>
                    <Image source={{ uri: photoUri }} style={styles.photoPreviewThumb} />
                    <Text style={[styles.photoPickerText, { color: colors.primary, fontFamily: 'Inter_700Bold' }]}>Passport Photo Uploaded ✓ (Tap to change)</Text>
                  </View>
                ) : (
                  <View style={styles.photoPickerRow}>
                    <Ionicons name="camera" size={22} color={colors.primary} />
                    <Text style={[styles.photoPickerText, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>Take Selfie or Upload Passport Photo</Text>
                  </View>
                )}
              </TouchableOpacity>
            </View>
          )}

          {/* Auto ID Generation Notice */}
          {org?.idGenerationMode === 'auto_generated' && (
            <View style={{ backgroundColor: colors.primary + '14', padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.primary + '33', marginBottom: 12 }}>
              <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: colors.primary }}>🤖 Auto-Generated Member ID</Text>
              <Text style={{ fontSize: 11, fontFamily: 'Inter_400Regular', color: colors.foreground, marginTop: 2 }}>
                Your Member ID / Pass Number will be assigned by the organization when your pass is issued.
              </Text>
            </View>
          )}

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: colors.foreground }]}>
              Email Address *
            </Text>
            <TextInput
              style={[styles.input, { backgroundColor: colors.secondary, color: colors.foreground, borderColor: colors.border }]}
              placeholder="e.g. jimah@example.com"
              placeholderTextColor={colors.mutedForeground}
              value={memberEmail}
              onChangeText={setMemberEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          {needsInviteCode ? (
            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: colors.foreground }]}>Invite Code *</Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.secondary, color: colors.foreground, borderColor: colors.border }]}
                placeholder="Enter the invite code from your organization"
                placeholderTextColor={colors.mutedForeground}
                value={inviteCode}
                onChangeText={setInviteCode}
                autoCapitalize="characters"
                autoCorrect={false}
                accessibilityLabel="Organization invite code"
              />
              <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground }}>
                This link opened the organization, but claiming a pass needs its invite code.
              </Text>
            </View>
          ) : null}

          {/* Dynamic Required Fields */}
          {org?.customFields && org.customFields.length > 0 ? (
            org.customFields.map((field: any) => {
              const fKey = field.key || field.id || field.label;
              return (
                <View key={fKey} style={styles.fieldGroup}>
                  <Text style={[styles.label, { color: colors.foreground }]}>
                    {field.label} {field.required ? '*' : '(Optional)'}
                  </Text>
                  <TextInput
                    style={[styles.input, { backgroundColor: colors.secondary, color: colors.foreground, borderColor: colors.border }]}
                    placeholder={field.placeholder || `Enter ${field.label}`}
                    placeholderTextColor={colors.mutedForeground}
                    value={customFieldsData[fKey] || ''}
                    onChangeText={(val) =>
                      setCustomFieldsData({ ...customFieldsData, [fKey]: val })
                    }
                    keyboardType={field.type === 'number' ? 'numeric' : field.type === 'phone' ? 'phone-pad' : 'default'}
                  />
                </View>
              );
            })
          ) : null}

          {/* Privacy notice + consent */}
          <View
            style={{
              backgroundColor: colors.secondary,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 12,
              padding: 12,
              gap: 8,
            }}
          >
            <Text style={{ fontSize: 13, fontFamily: 'Inter_700Bold', color: colors.foreground }}>
              Privacy notice
            </Text>
            <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground, lineHeight: 17 }}>
              The name, email{org.requirePhoto ?? true ? ', photo' : ''} and details you enter
              here are sent to {org.name} so they can issue and manage your pass. Their manager
              can see them, and gate staff checking your pass will see your name
              {org.requirePhoto ?? true ? ', photo' : ''} and pass details at check-in. Do not
              join an organization you do not trust with this information.
            </Text>
            <TouchableOpacity
              onPress={() => setConsentAccepted((v) => !v)}
              accessibilityLabel="I consent to my details being shared with this organization"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: consentAccepted }}
              style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}
            >
              <Ionicons
                name={consentAccepted ? 'checkbox' : 'square-outline'}
                size={22}
                color={consentAccepted ? colors.primary : colors.mutedForeground}
              />
              <Text style={{ flex: 1, fontSize: 13, fontFamily: 'Inter_600SemiBold', color: colors.foreground, lineHeight: 18 }}>
                I consent to my details above being shared with {org.name} to issue and manage
                my pass. *
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => setIsMinor((v) => !v)}
              accessibilityLabel="The member joining is under 18 years old"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: isMinor }}
              style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}
            >
              <Ionicons
                name={isMinor ? 'checkbox' : 'square-outline'}
                size={22}
                color={isMinor ? colors.primary : colors.mutedForeground}
              />
              <Text style={{ flex: 1, fontSize: 13, fontFamily: 'Inter_600SemiBold', color: colors.foreground, lineHeight: 18 }}>
                The member joining is under 18 years old.
              </Text>
            </TouchableOpacity>

            {isMinor ? (
              <View style={{ gap: 10 }}>
                <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground, lineHeight: 17 }}>
                  A parent or guardian must agree to this membership. Their name and contact
                  are shared with {org.name} for safeguarding and membership matters.
                </Text>
                <View style={styles.fieldGroup}>
                  <Text style={[styles.label, { color: colors.foreground }]}>Parent/Guardian Full Name *</Text>
                  <TextInput
                    style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                    placeholder="e.g. Ama Mensah"
                    placeholderTextColor={colors.mutedForeground}
                    value={guardianName}
                    onChangeText={setGuardianName}
                    accessibilityLabel="Parent or guardian full name"
                  />
                </View>
                <View style={styles.fieldGroup}>
                  <Text style={[styles.label, { color: colors.foreground }]}>Parent/Guardian Phone or Email *</Text>
                  <TextInput
                    style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                    placeholder="e.g. 0241234567 or guardian@example.com"
                    placeholderTextColor={colors.mutedForeground}
                    value={guardianContact}
                    onChangeText={setGuardianContact}
                    autoCapitalize="none"
                    autoCorrect={false}
                    accessibilityLabel="Parent or guardian phone number or email"
                  />
                </View>
                <TouchableOpacity
                  onPress={() => setGuardianConsent((v) => !v)}
                  accessibilityLabel="Parent or guardian consent for the member under 18 to join"
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: guardianConsent }}
                  style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}
                >
                  <Ionicons
                    name={guardianConsent ? 'checkbox' : 'square-outline'}
                    size={22}
                    color={guardianConsent ? colors.primary : colors.mutedForeground}
                  />
                  <Text style={{ flex: 1, fontSize: 13, fontFamily: 'Inter_600SemiBold', color: colors.foreground, lineHeight: 18 }}>
                    I am the parent/guardian and I consent to this member under 18 joining{' '}
                    {org.name} and to their details being shared as described above. *
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}
          </View>

          <TouchableOpacity
            style={[styles.claimBtn, { backgroundColor: primaryColor }]}
            onPress={handleJoinSubmit}
            disabled={isSubmitting}
            accessibilityLabel="Claim digital pass"
            accessibilityRole="button"
          >
            <Ionicons name="card-outline" size={20} color="#FFFFFF" />
            <Text style={styles.claimBtnText}>
              {isSubmitting
                ? org.joinApprovalRequired
                  ? 'Sending Application...'
                  : 'Issuing Digital Pass...'
                : org.membershipFee > 0
                  ? org.joinApprovalRequired
                    ? `Pay GH₵${org.membershipFee.toLocaleString()} & Apply`
                    : `Pay GH₵${org.membershipFee.toLocaleString()} & Claim Pass`
                  : org.joinApprovalRequired
                    ? 'Apply to Join'
                    : 'Claim Digital Pass'}
            </Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          onPress={() => router.push('/auth' as any)}
          accessibilityLabel="Organization manager sign in"
          accessibilityRole="button"
          style={{ alignItems: 'center', paddingVertical: 8 }}
        >
          <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: 13 }}>
            Organization manager? Sign in
          </Text>
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', gap: 12 },
  loadingText: { fontSize: 15, fontFamily: 'Inter_600SemiBold' },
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
  scroll: { padding: 16, gap: 16 },
  orgBanner: {
    padding: 20,
    borderRadius: 20,
    gap: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 10,
    elevation: 6,
  },
  badgeRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  badgeTag: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
  badgeTagText: { fontSize: 10, fontFamily: 'Inter_700Bold' },
  orgName: { fontSize: 22, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  orgLoc: { fontSize: 13, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.9)' },
  orgDesc: { fontSize: 14, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.85)', lineHeight: 20 },
  feePill: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 12, marginTop: 4 },
  feePillText: { fontSize: 12, fontFamily: 'Inter_600SemiBold', color: '#FFFFFF' },
  formCard: { padding: 16, borderRadius: 16, borderWidth: 1, gap: 14 },
  formTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  formSub: { fontSize: 13, fontFamily: 'Inter_400Regular', marginTop: -6 },
  fieldGroup: { gap: 6 },
  label: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  input: {
    height: 46,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 14,
    fontFamily: 'Inter_400Regular',
  },
  claimBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 50,
    borderRadius: 12,
    marginTop: 8,
  },
  claimBtnText: { fontSize: 16, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  photoPickerBtn: { height: 48, borderRadius: 10, borderWidth: 1, justifyContent: 'center', paddingHorizontal: 12 },
  photoPickerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  photoPreviewRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  photoPreviewThumb: { width: 32, height: 32, borderRadius: 16 },
  photoPickerText: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
});
