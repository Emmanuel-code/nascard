import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import * as ImagePicker from 'expo-image-picker';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CustomFieldSchema, savePendingPayment, THEME_PRESETS, useOrg } from '@/contexts/OrgContext';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';
import { pauseAppLock } from '@/lib/appLock';

/**
 * 6-digit manager PIN from a CSPRNG (expo-crypto). Math.random is only a
 * last-resort fallback if the native crypto module is unavailable in this
 * build — PINs guard manager actions, so predictable generation is not
 * acceptable when a secure source exists.
 */
async function generateManagerPin(): Promise<string> {
  try {
    const Crypto = await import('expo-crypto');
    // Rejection sampling so every PIN in [100000, 999999] is equally likely.
    const range = 900000;
    const limit = Math.floor(0x100000000 / range) * range;
    for (let attempt = 0; attempt < 16; attempt++) {
      const bytes = await Crypto.getRandomBytesAsync(4);
      const value =
        ((bytes[0]! << 24) >>> 0) + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!;
      if (value < limit) return String(100000 + (value % range));
    }
    throw new Error('Could not draw an unbiased PIN');
  } catch (err) {
    console.warn('expo-crypto unavailable for manager PIN; falling back to Math.random:', err);
    return String(Math.floor(100000 + Math.random() * 900000));
  }
}

interface CreatedNotice {
  title: string;
  message: string;
  pin: string;
  inviteCode?: string;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

export default function CreateOrgScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { createOrg } = useOrg();
  const { accessToken, user, isLoading: authLoading } = useAuth();

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [maxStep, setMaxStep] = useState<1 | 2 | 3 | 4>(1);
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [fieldsEdited, setFieldsEdited] = useState(false);
  const [themeEdited, setThemeEdited] = useState(false);
  const [errors, setErrors] = useState<Record<string,string>>({});
  const [editingFieldKey, setEditingFieldKey] = useState<string | null>(null);
  const [deletedField, setDeletedField] = useState<{field: CustomFieldSchema; index: number} | null>(null);
  const [createRequestId, setCreateRequestId] = useState('');
  const [draftPin, setDraftPin] = useState('');
  const scrollRef = useRef<ScrollView>(null);

  // Form State
  const [name, setName] = useState('');
  const [category, setCategory] = useState<'school' | 'gym' | 'corporate' | 'community' | 'church' | 'event'>('school');
  const [description, setDescription] = useState('');
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState(user?.email || '');
  // Session may load after mount; prefill once it does (manager email must
  // be the signed-in email).
  useEffect(() => {
    if (user?.email) setAdminEmail(user.email);
  }, [user?.email]);

  // Step 2 State: Member Requirements & Custom Fields
  const [requirePhoto, setRequirePhoto] = useState(true);
  const [idGenerationMode, setIdGenerationMode] = useState<'member_provided' | 'auto_generated'>('member_provided');
  const [customFields, setCustomFields] = useState<CustomFieldSchema[]>([
    { key: 'studentId', label: 'Index / Student ID #', type: 'text', required: true },
    { key: 'department', label: 'Faculty / Department', type: 'text', required: false },
  ]);
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldRequired, setNewFieldRequired] = useState(true);
  const [newFieldType, setNewFieldType] = useState<'text' | 'number' | 'email' | 'phone' | 'date'>('text');

  // Step 3 State: Theme & Branding
  const [selectedTheme, setSelectedTheme] = useState(THEME_PRESETS[4] || THEME_PRESETS[0]!);
  const [logoUri, setLogoUri] = useState<string | null>(null);

  // Step 4 State: Billing & Launch
  const [membershipFee, setMembershipFee] = useState('0');
  const [feeInterval, setFeeInterval] = useState<'free' | 'one_time' | 'monthly' | 'yearly'>('free');
  const [orgTier, setOrgTier] = useState<'starter' | 'pro' | 'enterprise'>('starter');
  const [planBillingCycle, setPlanBillingCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Post-creation notice shown as a modal (not a dismissible alert) so the
  // manager PIN can be copied/saved before continuing.
  const [createdNotice, setCreatedNotice] = useState<CreatedNotice | null>(null);
  const [pinCopied, setPinCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  const DRAFT_KEY = '@nascard:org_create_draft_v1';
  const isDirty = !!(name.trim() || description.trim() || adminName.trim() || logoUri || parseFloat(membershipFee) > 0 || step > 1);
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(DRAFT_KEY);
        if (raw) {
          const d = JSON.parse(raw);
          if (d && typeof d === 'object') {
            if (d.name) setName(d.name); if (d.category) setCategory(d.category);
            if (d.description) setDescription(d.description); if (d.adminName) setAdminName(d.adminName);
            if (typeof d.requirePhoto === 'boolean') setRequirePhoto(d.requirePhoto);
            if (d.idGenerationMode) setIdGenerationMode(d.idGenerationMode);
            if (Array.isArray(d.customFields) && d.customFields.length) setCustomFields(d.customFields);
            const t = THEME_PRESETS.find((x) => x.name === d.themeName); if (t) setSelectedTheme(t);
            if (d.logoUri) setLogoUri(d.logoUri);
            if (d.membershipFee) setMembershipFee(d.membershipFee);
            if (d.feeInterval) setFeeInterval(d.feeInterval);
            if (d.orgTier) setOrgTier(d.orgTier);
            if (d.planBillingCycle) setPlanBillingCycle(d.planBillingCycle);
            if (d.step >= 1 && d.step <= 4) { setStep(d.step); setMaxStep(d.step); }
            if (d.createRequestId) setCreateRequestId(d.createRequestId);
            if (d.draftPin) setDraftPin(d.draftPin);
            setFieldsEdited(!!d.fieldsEdited); setThemeEdited(!!d.themeEdited);
          }
        }
      } catch {}
      setDraftLoaded(true);
    })();
  }, []);
  useEffect(() => {
    if (!draftLoaded) return;
    const t = setTimeout(() => {
      AsyncStorage.setItem(DRAFT_KEY, JSON.stringify({name, category, description, adminName, requirePhoto, idGenerationMode, customFields, themeName: selectedTheme.name, logoUri, membershipFee, feeInterval, orgTier, planBillingCycle, step, createRequestId, draftPin, fieldsEdited, themeEdited})).catch(() => {});
    }, 400);
    return () => clearTimeout(t);
  }, [draftLoaded, name, category, description, adminName, requirePhoto, idGenerationMode, customFields, selectedTheme, logoUri, membershipFee, feeInterval, orgTier, planBillingCycle, step, createRequestId, draftPin, fieldsEdited, themeEdited]);
  const clearDraft = () => { AsyncStorage.removeItem(DRAFT_KEY).catch(() => {}); };
  const confirmLeave = () => {
    if (isSubmitting) return;
    if (!isDirty) { router.back(); return; }
    Alert.alert('Leave creation?', 'Your draft is saved on this device, so you can finish later.', [
      { text: 'Stay', style: 'cancel' },
      { text: 'Discard Draft', style: 'destructive', onPress: () => { clearDraft(); router.back(); } },
      { text: 'Keep Draft & Leave', onPress: () => router.back() },
    ]);
  };
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (createdNotice || isSubmitting) return true;
      if (step > 1) { setStep((step - 1) as any); return true; }
      confirmLeave(); return true;
    });
    return () => sub.remove();
  }, [step, isSubmitting, createdNotice, isDirty]);


  const topPad = Platform.OS === 'web' ? 67 : insets.top;
  const bottomPad = Platform.OS === 'web' ? 34 : Math.max(insets.bottom, 20);

  const applyCategoryPreset = (cat: 'school' | 'gym' | 'corporate' | 'community' | 'church' | 'event') => {
    setCategory(cat);
    if (cat === 'school') {
      setSelectedTheme(THEME_PRESETS[4] || THEME_PRESETS[0]!);
      setCustomFields([
        { key: 'studentId', label: 'Index / Student ID #', type: 'text', required: true },
        { key: 'department', label: 'Faculty / Department', type: 'text', required: false },
      ]);
    } else if (cat === 'gym') {
      setSelectedTheme(THEME_PRESETS[1] || THEME_PRESETS[0]!);
      setCustomFields([
        { key: 'memberId', label: 'Membership ID / Locker #', type: 'text', required: true },
        { key: 'emergencyPhone', label: 'Emergency Contact Phone', type: 'phone', required: true },
      ]);
    } else if (cat === 'corporate') {
      setSelectedTheme(THEME_PRESETS[0]!);
      setCustomFields([
        { key: 'employeeId', label: 'Employee ID #', type: 'text', required: true },
        { key: 'accessGroup', label: 'Access Group / Department', type: 'text', required: false },
      ]);
    } else if (cat === 'church') {
      setSelectedTheme(THEME_PRESETS[3] || THEME_PRESETS[0]!);
      setCustomFields([
        { key: 'memberId', label: 'Member ID / Tithe Number', type: 'text', required: true },
        { key: 'cellGroup', label: 'Cell Group / Ministry', type: 'text', required: false },
      ]);
    } else if (cat === 'event') {
      setSelectedTheme(THEME_PRESETS[2] || THEME_PRESETS[0]!);
      setCustomFields([
        { key: 'ticketId', label: 'Ticket / Registration #', type: 'text', required: true },
        { key: 'tableNumber', label: 'Table / Seat Number', type: 'text', required: false },
      ]);
    } else {
      // community
      setSelectedTheme(THEME_PRESETS[3] || THEME_PRESETS[0]!);
      setCustomFields([
        { key: 'memberId', label: 'Member ID #', type: 'text', required: true },
      ]);
    }
  };

  const handleCategoryChange = (cat: typeof category) => {
    if (cat === category) return;
    if (fieldsEdited || themeEdited) {
      Alert.alert('Change category?', 'Applying the new category preset would replace your edited member fields and theme.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Keep My Fields & Theme', onPress: () => setCategory(cat) },
        { text: 'Apply Preset', onPress: () => { applyCategoryPreset(cat); setFieldsEdited(false); setThemeEdited(false); } },
      ]);
      return;
    }
    applyCategoryPreset(cat);
  };

  const addCustomField = () => {
    const label = newFieldLabel.trim();
    if (!label) { setErrors((e) => ({ ...e, newField: 'Enter a field title.' })); return; }
    if (customFields.some((f) => f.key !== editingFieldKey && f.label.trim().toLowerCase() === label.toLowerCase())) { setErrors((e) => ({ ...e, newField: 'A field with this title already exists.' })); return; }
    if (!editingFieldKey && customFields.length >= 10) { setErrors((e) => ({ ...e, newField: 'Maximum 10 member fields.' })); return; }
    setErrors((e) => ({ ...e, newField: '' }));
    if (editingFieldKey) {
      setCustomFields(customFields.map((f) => f.key === editingFieldKey ? { ...f, label, type: newFieldType, required: newFieldRequired } : f));
      setEditingFieldKey(null);
    } else {
      setCustomFields([...customFields, { key: `field_${Date.now()}`, label, type: newFieldType, required: newFieldRequired }]);
    }
    setFieldsEdited(true); setNewFieldLabel('');
  };
  const editCustomField = (f: CustomFieldSchema) => { setEditingFieldKey(f.key); setNewFieldLabel(f.label); setNewFieldType(f.type); setNewFieldRequired(f.required); };
  const moveCustomField = (index: number, dir: -1 | 1) => {
    const j = index + dir; if (j < 0 || j >= customFields.length) return;
    const next = [...customFields]; const tmp = next[index]!; next[index] = next[j]!; next[j] = tmp;
    setCustomFields(next); setFieldsEdited(true);
  };
  const removeCustomField = (key: string) => {
    const index = customFields.findIndex((f) => f.key === key); if (index < 0) return;
    setDeletedField({ field: customFields[index]!, index });
    setCustomFields(customFields.filter((f) => f.key !== key)); setFieldsEdited(true);
  };

  const handlePickLogo = async () => {
    try {
      pauseAppLock(180000);
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission required', 'Photo library permission is needed to upload your logo.');
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.75,
        allowsEditing: true,
        aspect: [1, 1],
      });
      if (!res.canceled && res.assets[0]?.uri) {
        setLogoUri(res.assets[0].uri);
      }
    } catch {
      Alert.alert('Image Error', 'Failed to pick logo.');
    }
  };

  const feeNum = parseFloat(membershipFee) || 0;
  const planAmount = orgTier === 'starter' ? 0 : orgTier === 'pro' ? (planBillingCycle === 'yearly' ? 1430 : 149) : (planBillingCycle === 'yearly' ? 4790 : 499);
  const feeSummary = feeNum <= 0 ? 'Members join free.' : `Members pay GH₵${feeNum.toLocaleString()} ${feeInterval === 'monthly' ? 'every 30 days' : feeInterval === 'yearly' ? 'every year' : feeInterval === 'one_time' ? 'once, for a lifetime pass' : 'for a lifetime pass'}.`;
  const validateStep = (targetStep: 1 | 2 | 3 | 4): boolean => {
    const e: Record<string,string> = {};
    if (targetStep > 1) {
      if (!name.trim()) e.name = 'Organization name is required.';
      if (!adminName.trim()) e.adminName = 'Admin name is required.';
      if (!user?.email) e.adminEmail = 'Sign in first — the manager email is your sign-in email.';
    }
    if (targetStep > 3) {
      if (membershipFee.trim() && (!/^\d+(\.\d{1,2})?$/.test(membershipFee.trim()) || feeNum > 100000)) e.fee = 'Enter a fee up to GH₵100,000, with at most 2 decimals.';
    }
    setErrors((prev) => ({ ...prev, ...e, ...(Object.keys(e).length ? {} : { name: '', adminName: '', fee: '' }) }));
    if (Object.keys(e).length) { setStep(e.fee && targetStep > 3 && !e.name ? 4 : 1); scrollRef.current?.scrollTo({ y: 0, animated: true }); return false; }
    return true;
  };
  const goToStep = (targetStep: 1 | 2 | 3 | 4) => {
    if (isSubmitting) return;
    if (targetStep > maxStep) return; // no skipping ahead; use Continue
    setStep(targetStep); scrollRef.current?.scrollTo({ y: 0, animated: false });
  };
  const continueStep = () => {
    if (step === 4) { handleLaunchOrg(); return; }
    const next = (step + 1) as 2 | 3 | 4;
    if (!validateStep(next)) return;
    setMaxStep((m) => (next > m ? next : m)); setStep(next);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const handleLaunchOrg = async () => {
    if (!validateStep(4)) return;
    // Creation requires a signed-in account and the manager email must be
    // the signed-in email (server-enforced; say so before trying).
    if (!accessToken) {
      Alert.alert(
        'Sign In Required',
        'Creating an organization requires a signed-in account, and the manager email must be the email you signed in with. Sign in first — nothing was created.',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Sign In',
            onPress: () =>
              router.push({ pathname: '/auth', params: { returnTo: '/org/create' } } as any),
          },
        ],
      );
      return;
    }
    if (user?.email && user.email.trim().toLowerCase() !== adminEmail.trim().toLowerCase()) {
      Alert.alert(
        'Manager Email Must Match Sign-In',
        `You are signed in as ${user.email}, so the manager email must be that address. Change the manager email or sign in with the manager account. Nothing was created.`,
        [
          { text: 'Use My Sign-In Email', onPress: () => setAdminEmail(user.email!) },
          {
            text: 'Switch Account',
            onPress: () =>
              router.push({ pathname: '/auth', params: { returnTo: '/org/create' } } as any),
          },
          { text: 'Cancel', style: 'cancel' },
        ],
      );
      return;
    }

    setIsSubmitting(true);
    try {
      // Idempotency: same request id + PIN across retries (persisted in
      // the draft), so a retry after a timeout returns the same org
      // instead of a duplicate / name-taken dead end.
      const managerPin = draftPin || (await generateManagerPin());
      const requestId = createRequestId || `create_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;
      if (!draftPin) setDraftPin(managerPin);
      if (!createRequestId) setCreateRequestId(requestId);
      // Logo: convert the local file to a capped data URI so it actually
      // reaches the server (a file:// URI is broken on other devices).
      let logoToSend: string | undefined;
      if (logoUri) {
        if (logoUri.startsWith('data:') || logoUri.startsWith('https://')) logoToSend = logoUri;
        else {
          try {
            const { manipulateAsync, SaveFormat } = await import('expo-image-manipulator');
            const r = await manipulateAsync(logoUri, [{ resize: { width: 512 } }], { compress: 0.8, format: SaveFormat.JPEG, base64: true });
            if (r.base64 && r.base64.length <= 400000) logoToSend = `data:image/jpeg;base64,${r.base64}`;
          } catch {}
        }
      }
      const created = await createOrg({
        name: name.trim(),
        category,
        description: description.trim(),
        managerName: adminName.trim(),
        managerEmail: adminEmail.trim(),
        managerPin,
        logoUri: logoToSend,
        createIdempotencyKey: requestId,
        primaryColor: selectedTheme.primary,
        secondaryColor: selectedTheme.secondary,
        accentColor: selectedTheme.accent || '#F59E0B',
        customFields,
        requirePhoto,
        idGenerationMode,
        // Always created on Starter; a paid tier activates only after a
        // verified payment for that tier (see below).
        tier: 'starter',
        billingCycle: planBillingCycle,
        membershipFee: feeNum,
        membershipFeeInterval: feeNum === 0 ? 'free' : (feeInterval as any),
        membershipFeeDescription: feeNum > 0 ? `${feeInterval} membership fee` : 'Free Membership',
        // Org fees are charged in Ghana cedis only (Paystack GHS).
        // Do not promise NGN/USD/GBP charging the server cannot do.
        country: 'GH',
        currency: 'GHS',
      });

      // The PIN is presented in a copyable modal below, not buried in a
      // dismissible alert.
      clearDraft();
      setPinCopied(false);
      setInviteCopied(false);

      if (orgTier !== 'starter') {
        // Server price table: Pro GH₵149/mo or GH₵1,430/yr;
        // Enterprise GH₵499/mo or GH₵4,790/yr.
        const amount = orgTier === 'pro'
          ? (planBillingCycle === 'yearly' ? 1430 : 149)
          : (planBillingCycle === 'yearly' ? 4790 : 499);

        let checkoutData: any = null;
        let checkoutError = '';
        try {
          const apiBase = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(/\/+$/, '');
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 60000);
          try {
            const checkoutRes = await fetch(`${apiBase}/api/paystack/org-checkout`, {
              method: 'POST',
              // Org checkout requires manager auth: PIN header and/or the
              // signed-in JWT, with email = managerEmail.
              headers: {
                'Content-Type': 'application/json',
                'x-manager-pin': managerPin,
                ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
              },
              signal: controller.signal,
              body: JSON.stringify({
                email: adminEmail.trim(),
                orgId: created.id,
                tier: orgTier,
                billingCycle: planBillingCycle,
                amount,
              }),
            });
            checkoutData = await checkoutRes.json().catch(() => null);
            if (!checkoutRes.ok) {
              checkoutError = checkoutData?.error || 'Checkout could not be started.';
              checkoutData = null;
            }
          } finally {
            clearTimeout(timer);
          }
        } catch {
          checkoutError = 'Could not reach the payment server (it can take up to a minute to wake up).';
        }

        if (!checkoutData?.authorizationUrl || !checkoutData?.reference) {
          // Org exists on Starter; the paid plan is NOT active. Say so.
          setCreatedNotice({
            title: 'Organization Created on Starter',
            message: `${created.name} is live on the free Starter plan. The ${orgTier} plan was not activated because payment did not start${checkoutError ? `: ${checkoutError}` : '.'} You can upgrade later from the manager dashboard — you have not been charged.`,
            pin: managerPin,
            inviteCode: created.inviteCode,
            primaryLabel: 'Open Manager Dashboard',
            onPrimary: () => router.replace(`/org/manage/${created.id}` as any),
          });
          return;
        }

        // Persist the pending plan payment before checkout opens.
        await savePendingPayment({
          reference: checkoutData.reference,
          orgId: created.id,
          email: adminEmail.trim().toLowerCase(),
          kind: 'org_plan',
          amount,
          createdAt: new Date().toISOString(),
        });
        setCreatedNotice({
          title: 'Organization Created',
          message: `${created.name} is live on Starter. Continue to payment of GH₵${amount.toLocaleString()} (charged in GHS) to activate the ${orgTier} plan. Save your manager PIN below first.`,
          pin: managerPin,
          inviteCode: created.inviteCode,
          primaryLabel: `Continue to Payment · GH₵${amount.toLocaleString()}`,
          onPrimary: () =>
            router.push({
              pathname: '/org/payment',
              params: {
                orgId: `org_plan_${created.id}`,
                orgTier,
                billingCycle: planBillingCycle,
                authorizationUrl: checkoutData.authorizationUrl,
                reference: checkoutData.reference,
                amount: String(amount),
                memberName: `${name.trim()} (${orgTier.toUpperCase()} Plan)`,
                memberEmail: adminEmail.trim(),
              },
            } as any),
          secondaryLabel: 'Pay Later',
          onSecondary: () => router.replace(`/org/manage/${created.id}` as any),
        });
        return;
      }

      setCreatedNotice({
        title: 'Organization Launched!',
        message: 'Your organization is live on the Starter plan! Save your manager PIN below — you need it for payouts and manager actions.',
        pin: managerPin,
        inviteCode: created.inviteCode,
        primaryLabel: 'Open Manager Dashboard',
        onPrimary: () => router.replace(`/org/manage/${created.id}` as any),
      });
    } catch (err: any) {
      Alert.alert(
        'Organization Not Launched',
        err?.message ||
          'The organization could not be created, so nothing was launched. Check your connection and try again.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.container, { backgroundColor: colors.background }]}
    >
      {/* Header Bar */}
      <View style={[styles.header, { paddingTop: topPad + 8, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={confirmLeave} disabled={isSubmitting} style={styles.closeBtn} accessibilityLabel="Close create organization" accessibilityRole="button">
          <Ionicons name="close" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Create Organization</Text>
        <View style={{ width: 24 }} />
      </View>

      {/* 4-Step Stepper */}
      <View style={[styles.stepperContainer, { borderBottomColor: colors.border }]}>
        {[
          { num: 1, label: 'Info' },
          { num: 2, label: 'Fields' },
          { num: 3, label: 'Design' },
          { num: 4, label: 'Launch' },
        ].map((s) => (
          <TouchableOpacity
            key={s.num}
            style={styles.stepItem}
            disabled={s.num > maxStep || isSubmitting}
            accessibilityLabel={`Step ${s.num}: ${s.label}${step === s.num ? ', current' : s.num < step ? ', completed' : ''}`}
            accessibilityRole="button"
            accessibilityState={{ selected: step === s.num, disabled: s.num > maxStep }}
            onPress={() => goToStep(s.num as any)}
          >
            <View
              style={[
                styles.stepBadge,
                {
                  backgroundColor: step === s.num ? colors.primary : colors.muted,
                },
              ]}
            >
              <Text style={[styles.stepBadgeText, { color: step === s.num ? colors.primaryForeground : colors.mutedForeground }]}>
                {s.num < step ? '✓' : s.num}
              </Text>
            </View>
            <Text
              style={[
                styles.stepLabel,
                {
                  color: step === s.num ? colors.foreground : colors.mutedForeground,
                  fontFamily: step === s.num ? 'Inter_700Bold' : 'Inter_400Regular',
                },
              ]}
            >
              {s.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[styles.content, { paddingBottom: 24 }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
      {/* ── COMPACT LIVE PREVIEW (scrolls with form) ── */}
      <View style={[styles.previewSection, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <LinearGradient
          colors={[selectedTheme.primary, selectedTheme.secondary]}
          style={styles.cardPreview}
        >
          {/* Top Row: Logo & Category */}
          <View style={styles.cardTopRow}>
            {logoUri ? (
              <Image source={{ uri: logoUri }} style={styles.previewLogo} contentFit="contain" />
            ) : (
              <View style={styles.previewLogoFallback}>
                <Ionicons name="business" size={18} color="#FFFFFF" />
              </View>
            )}

            <View style={styles.previewCatBadge}>
              <Text style={styles.previewCatText}>{category.toUpperCase()} PASS</Text>
            </View>
          </View>

          {/* Org Title & Name */}
          <View style={styles.cardBodyRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.previewOrgName} numberOfLines={2}>
                {name.trim() || 'Your Organization Name'}
              </Text>
              <Text style={styles.previewMemberName} numberOfLines={1}>
                Member Name (example)
              </Text>
            </View>

            {requirePhoto && (
              <View style={styles.previewPhotoBox}>
                <Ionicons name="person" size={20} color="rgba(255,255,255,0.7)" />
              </View>
            )}
          </View>

          {/* Live Custom Field Ledger Preview */}
          {customFields.length > 0 && (
            <View style={styles.previewLedgerGrid}>
              {customFields.slice(0, 2).map((f) => (
                <View key={f.key} style={{ width: '50%' }}>
                  <Text style={styles.previewLedgerLabel}>{f.label.toUpperCase()}</Text>
                  <Text style={styles.previewLedgerVal}>{f.type === 'phone' ? '024 000 0000' : f.type === 'email' ? 'member@example.com' : f.type === 'date' ? '2026-01-01' : f.type === 'number' ? '1001' : 'Example'}</Text>
                </View>
              ))}
            </View>
          )}

          {/* Bottom Barcode Mock */}
          <View style={styles.cardBotRow}>
            <Text style={styles.previewCodeText}>
              {idGenerationMode === 'auto_generated' ? 'ID: AUTO-GENERATED' : 'ID: GHA-2026-XXXX'}
            </Text>
            <View style={[styles.qrMock, { borderColor: selectedTheme.accent || '#F59E0B' }]}>
              <Ionicons name="qr-code" size={26} color="#FFFFFF" />
            </View>
          </View>
        </LinearGradient>
      </View>


        {authLoading || !draftLoaded ? (
          <View style={{ paddingVertical: 40, alignItems: 'center', gap: 12 }}>
            <ActivityIndicator color={colors.primary} />
            <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>Loading…</Text>
          </View>
        ) : !user ? (
          <View style={[styles.settingBox, { backgroundColor: colors.card, borderColor: colors.primary, alignItems: 'center', paddingVertical: 28 }]}>
            <Ionicons name="person-circle-outline" size={44} color={colors.primary} />
            <Text style={[styles.stepTitle, { color: colors.foreground, textAlign: 'center' }]}>Sign in first</Text>
            <Text style={[styles.stepSub, { color: colors.mutedForeground, textAlign: 'center' }]}>
              Creating an organization requires an account, so you can manage it again on any device.
              Sign in before filling the form — nothing you type will be lost.
            </Text>
            <TouchableOpacity
              onPress={() => router.push({ pathname: '/auth', params: { returnTo: '/org/create' } } as any)}
              accessibilityLabel="Sign in or create account" accessibilityRole="button"
              style={{ backgroundColor: colors.primary, paddingHorizontal: 28, minHeight: 50, justifyContent: 'center', borderRadius: 14 }}
            >
              <Text style={{ color: colors.primaryForeground, fontFamily: 'Inter_700Bold', fontSize: 15 }}>Sign In / Create Account</Text>
            </TouchableOpacity>
          </View>
        ) : (<>

        {/* STEP 1: Basic Info & Category */}
        {step === 1 && (
          <View style={styles.stepContainer}>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>1. Organization Profile</Text>

            {user ? (
              <View style={[styles.settingRow, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <Ionicons name="person-circle" size={22} color={colors.primary} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.settingTitle, { color: colors.foreground }]} numberOfLines={1}>
                    Signed in as {user.email}
                  </Text>
                  <Text style={[styles.settingSub, { color: colors.mutedForeground }]}>
                    The manager email must be this address.
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => router.push({ pathname: '/auth', params: { returnTo: '/org/create' } } as any)}
                  accessibilityLabel="Switch account"
                  accessibilityRole="button"
                >
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: 13 }}>
                    Switch
                  </Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={[styles.settingRow, { backgroundColor: colors.card, borderColor: colors.primary }]}>
                <Ionicons name="person-circle-outline" size={22} color={colors.primary} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.settingTitle, { color: colors.foreground }]}>Sign in required</Text>
                  <Text style={[styles.settingSub, { color: colors.mutedForeground }]}>
                    Creating an organization requires an account, so you can manage it again on any
                    device.
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => router.push({ pathname: '/auth', params: { returnTo: '/org/create' } } as any)}
                  accessibilityLabel="Sign in or create account"
                  accessibilityRole="button"
                  style={{ backgroundColor: colors.primary, paddingHorizontal: 14, paddingVertical: 9, borderRadius: 10 }}
                >
                  <Text style={{ color: colors.primaryForeground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>
                    Sign In
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            <View style={styles.catGrid}>
              {[
                { id: 'school', title: 'School / Campus ID' },
                { id: 'gym', title: 'Fitness Gym / Sports Club' },
                { id: 'corporate', title: 'Corporate Office Access' },
                { id: 'event', title: 'VIP Event & Concert' },
                { id: 'church', title: 'Church & Ministry' },
                { id: 'community', title: 'Club & Association' },
              ].map((c) => {
                const sel = category === c.id;
                return (
                  <TouchableOpacity
                    key={c.id}
                    accessibilityLabel={c.title} accessibilityRole="button" accessibilityState={{ selected: sel }}
                    style={[
                      styles.catCard,
                      {
                        backgroundColor: sel ? colors.primary + '18' : colors.card,
                        borderColor: sel ? colors.primary : colors.border,
                        borderWidth: 2,
                      },
                    ]}
                    onPress={() => handleCategoryChange(c.id as any)}
                  >
                    <Text style={[styles.catLabel, { color: colors.foreground }]}>{sel ? '✓ ' : ''}{c.title}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: colors.foreground }]}>Organization Name *</Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.card, color: colors.foreground, borderColor: colors.border }]}
                placeholder="e.g. Lincoln High School or Apex Fitness"
                placeholderTextColor={colors.mutedForeground}
                value={name}
                onChangeText={(v) => { setName(v); if (errors.name) setErrors((e) => ({ ...e, name: '' })); }}
                maxLength={80} returnKeyType="next" autoComplete="organization"
                accessibilityLabel="Organization name"
              />
              {errors.name ? <Text style={styles.errorText}>{errors.name}</Text> : null}
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: colors.foreground }]}>Description & Welcome Note</Text>
              <TextInput
                style={[
                  styles.input,
                  {
                    backgroundColor: colors.card,
                    color: colors.foreground,
                    borderColor: colors.border,
                    height: 72,
                    textAlignVertical: 'top',
                    paddingTop: 10,
                  },
                ]}
                placeholder="Brief description or instructions shown to members when claiming their pass..."
                placeholderTextColor={colors.mutedForeground}
                multiline
                numberOfLines={3}
                value={description}
                onChangeText={setDescription}
                maxLength={300}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: colors.foreground }]}>Admin Name *</Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.card, color: colors.foreground, borderColor: colors.border, marginBottom: 8 }]}
                placeholder="Admin Full Name"
                placeholderTextColor={colors.mutedForeground}
                value={adminName}
                onChangeText={(v) => { setAdminName(v); if (errors.adminName) setErrors((e) => ({ ...e, adminName: '' })); }}
                maxLength={80} returnKeyType="done" autoComplete="name" textContentType="name"
                accessibilityLabel="Admin name"
              />
              {errors.adminName ? <Text style={styles.errorText}>{errors.adminName}</Text> : null}
              <Text style={[styles.label, { color: colors.foreground, marginTop: 6 }]}>Manager Email (your sign-in)</Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.card, color: colors.foreground, borderColor: colors.border }]}
                placeholder="admin@school.edu.gh"
                placeholderTextColor={colors.mutedForeground}
                keyboardType="email-address"
                autoCapitalize="none"
                value={user?.email || adminEmail}
                editable={false}
                accessibilityLabel="Manager email, locked to your sign-in email"
              />
              <Text style={[styles.settingSub, { color: colors.mutedForeground }]}>Locked to your sign-in email. Use Switch above to change account.</Text>
            </View>

            <View style={[styles.addFieldCard, { backgroundColor: colors.card, borderColor: colors.primary }]}>
              <Text style={[styles.addFieldTitle, { color: colors.foreground }]}>Review before launch</Text>
              <Text style={[styles.settingSub, { color: colors.foreground }]}>Organization: {name.trim() || '—'} ({category})</Text>
              <Text style={[styles.settingSub, { color: colors.foreground }]}>Manager: {adminName.trim() || '—'} · {user?.email || ''}</Text>
              <Text style={[styles.settingSub, { color: colors.foreground }]}>Member fields: {customFields.map((f) => f.label).join(', ') || 'none'}{requirePhoto ? ' · photo required' : ''}</Text>
              <Text style={[styles.settingSub, { color: colors.foreground }]}>{feeSummary}</Text>
              <Text style={[styles.settingSub, { color: colors.foreground }]}>Plan: {orgTier === 'starter' ? 'Starter, free' : `${orgTier} ${planBillingCycle}, GH₵${planAmount.toLocaleString()} due after launch`}. Invite link lasts 30 days, then rotate it in the dashboard.</Text>
              <Text style={[styles.settingSub, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>Due today: {planAmount > 0 ? `GH₵${planAmount.toLocaleString()}` : 'GH₵0'}</Text>
            </View>
          </View>
        )}

        {/* STEP 2: Required Member Fields & Security Rules */}
        {step === 2 && (
          <View style={styles.stepContainer}>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>2. Required Member Fields</Text>
            <Text style={[styles.stepSub, { color: colors.mutedForeground }]}>
              Define what information members must submit when claiming their digital card.
            </Text>

            {/* Passport Photo Toggle */}
            <View style={[styles.settingRow, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.settingTitle, { color: colors.foreground }]}>Require Passport Photo</Text>
                <Text style={[styles.settingSub, { color: colors.mutedForeground }]}>Members must upload a headshot photo for ID verification.</Text>
              </View>
              <Switch value={requirePhoto} onValueChange={(v) => { setRequirePhoto(v); setFieldsEdited(true); }} trackColor={{ true: colors.primary }} accessibilityLabel="Require passport photo" />
            </View>

            {/* ID Generation Mode */}
            <View style={[styles.settingBox, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.settingTitle, { color: colors.foreground }]}>Member ID Number Mode</Text>
              <View style={styles.modeGrid}>
                <TouchableOpacity
                  onPress={() => { setIdGenerationMode('member_provided'); setFieldsEdited(true); }} accessibilityLabel="Member-provided ID" accessibilityRole="button" accessibilityState={{ selected: idGenerationMode === 'member_provided' }}
                  style={[
                    styles.modeOption,
                    {
                      backgroundColor: idGenerationMode === 'member_provided' ? colors.primary + '1A' : colors.background,
                      borderColor: idGenerationMode === 'member_provided' ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.modeTitle, { color: colors.foreground }]}>Member-Provided ID</Text>
                  <Text style={[styles.modeSub, { color: colors.mutedForeground }]}>Member types their existing Index/Student or Locker #</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => { setIdGenerationMode('auto_generated'); setFieldsEdited(true); }} accessibilityLabel="Auto-generated ID" accessibilityRole="button" accessibilityState={{ selected: idGenerationMode === 'auto_generated' }}
                  style={[
                    styles.modeOption,
                    {
                      backgroundColor: idGenerationMode === 'auto_generated' ? colors.primary + '1A' : colors.background,
                      borderColor: idGenerationMode === 'auto_generated' ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.modeTitle, { color: colors.foreground }]}>Auto-Generated ID</Text>
                  <Text style={[styles.modeSub, { color: colors.mutedForeground }]}>App generates sequential code (e.g. APEX-1001)</Text>
                </TouchableOpacity>
              </View>
            </View>

            {idGenerationMode === 'member_provided' && customFields.some((f) => /\bid\b|index|student|member|employee|ticket/i.test(f.label)) ? (
              <Text style={[styles.settingSub, { color: colors.mutedForeground }]}>
                Note: members will type their existing ID number for the ID field below — that is their member ID, so they are not asked twice.
              </Text>
            ) : null}

            {/* Custom Field List Builder */}
            <View style={styles.fieldSection}>
              <Text style={[styles.label, { color: colors.foreground }]}>Form Input Fields Required from Members</Text>

              {customFields.map((f, idx) => (
                <View key={f.key} style={[styles.fieldRow, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.fieldRowTitle, { color: colors.foreground }]}>{f.label}</Text>
                    <Text style={[styles.fieldRowSub, { color: colors.mutedForeground }]}>
                      Type: {f.type.toUpperCase()} · {f.required ? 'REQUIRED' : 'OPTIONAL'}
                    </Text>
                  </View>
                  <TouchableOpacity onPress={() => moveCustomField(idx, -1)} disabled={idx === 0} style={styles.iconBtn} accessibilityLabel={`Move ${f.label} up`} accessibilityRole="button">
                    <Ionicons name="chevron-up" size={18} color={idx === 0 ? colors.mutedForeground : colors.foreground} />
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => moveCustomField(idx, 1)} disabled={idx === customFields.length - 1} style={styles.iconBtn} accessibilityLabel={`Move ${f.label} down`} accessibilityRole="button">
                    <Ionicons name="chevron-down" size={18} color={idx === customFields.length - 1 ? colors.mutedForeground : colors.foreground} />
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => editCustomField(f)} style={styles.iconBtn} accessibilityLabel={`Edit ${f.label}`} accessibilityRole="button">
                    <Ionicons name="pencil-outline" size={18} color={colors.primary} />
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => removeCustomField(f.key)} style={styles.iconBtn} accessibilityLabel={`Delete ${f.label}`} accessibilityRole="button">
                    <Ionicons name="trash-outline" size={18} color="#EF4444" />
                  </TouchableOpacity>
                </View>
              ))}

              {deletedField ? (
                <View style={[styles.settingRow, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <Text style={[styles.settingSub, { color: colors.foreground, flex: 1 }]}>Deleted “{deletedField.field.label}”.</Text>
                  <TouchableOpacity style={styles.iconBtn} accessibilityLabel="Undo delete field" accessibilityRole="button"
                    onPress={() => { const next = [...customFields]; next.splice(Math.min(deletedField.index, next.length), 0, deletedField.field); setCustomFields(next); setDeletedField(null); }}>
                    <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold' }}>Undo</Text>
                  </TouchableOpacity>
                </View>
              ) : null}

              {/* Add New Custom Field Control */}
              <View style={[styles.addFieldCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <Text style={[styles.addFieldTitle, { color: colors.foreground }]}>{editingFieldKey ? 'Edit Member Field' : '+ Add New Custom Member Field'} ({customFields.length}/10)</Text>
                <TextInput
                  style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                  placeholder="Field Title (e.g. Faculty, Locker #, Year)"
                  placeholderTextColor={colors.mutedForeground}
                  value={newFieldLabel}
                  onChangeText={setNewFieldLabel}
                  maxLength={60} returnKeyType="done" onSubmitEditing={addCustomField}
                  accessibilityLabel="New field title"
                />
                {errors.newField ? <Text style={styles.errorText}>{errors.newField}</Text> : null}
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {(['text','number','email','phone','date'] as const).map((t) => (
                    <TouchableOpacity key={t} onPress={() => setNewFieldType(t)}
                      accessibilityLabel={`Field type ${t}`} accessibilityRole="button" accessibilityState={{ selected: newFieldType === t }}
                      style={[styles.chip, { borderColor: newFieldType === t ? colors.primary : colors.border, backgroundColor: newFieldType === t ? colors.primary + '20' : colors.background }]}>
                      <Text style={{ color: colors.foreground, fontFamily: 'Inter_600SemiBold', fontSize: 13 }}>{t}</Text>
                    </TouchableOpacity>
                  ))}
                </View>

                <View style={styles.addFieldFooter}>
                  <TouchableOpacity
                    onPress={() => setNewFieldRequired(!newFieldRequired)}
                    style={[
                      styles.reqToggle,
                      { backgroundColor: newFieldRequired ? colors.primary + '20' : colors.background, borderColor: newFieldRequired ? colors.primary : colors.border },
                    ]}
                  >
                    <Ionicons name={newFieldRequired ? 'checkbox' : 'square-outline'} size={18} color={newFieldRequired ? colors.primary : colors.mutedForeground} />
                    <Text style={[styles.reqToggleText, { color: colors.foreground }]}>Required</Text>
                  </TouchableOpacity>

                  <TouchableOpacity onPress={addCustomField} style={[styles.addFieldBtn, { backgroundColor: colors.primary }]}>
                    <Ionicons name="add" size={18} color={colors.primaryForeground} />
                    <Text style={[styles.addFieldBtnText, { color: colors.primaryForeground }]}>{editingFieldKey ? 'Save Field' : 'Add Field'}</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </View>

          </View>
        )}

        {/* STEP 3: Live Design & Branding */}
        {step === 3 && (
          <View style={styles.stepContainer}>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>3. Card Theme & Branding</Text>

            {/* Logo Upload */}
            <View style={[styles.uploadLogoBtn, { backgroundColor: colors.card, borderColor: colors.border }]}>
              {logoUri ? <Image source={{ uri: logoUri }} style={{ width: 48, height: 48, borderRadius: 10 }} contentFit="contain" /> : <Ionicons name="image-outline" size={26} color={colors.primary} />}
              <View style={{ flex: 1 }}>
                <Text style={[styles.uploadLogoText, { color: colors.foreground }]}>
                  {logoUri ? 'Logo selected' : 'Select Organization Logo'}
                </Text>
                <Text style={[styles.settingSub, { color: colors.mutedForeground }]}>
                  {logoUri ? 'It uploads when you launch. Square image works best.' : 'Optional. Square image works best.'}
                </Text>
              </View>
              <TouchableOpacity onPress={handlePickLogo} style={styles.chip} accessibilityLabel={logoUri ? 'Change logo' : 'Select logo'} accessibilityRole="button">
                <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold' }}>{logoUri ? 'Change' : 'Select'}</Text>
              </TouchableOpacity>
              {logoUri ? (
                <TouchableOpacity onPress={() => setLogoUri(null)} style={styles.chip} accessibilityLabel="Remove logo" accessibilityRole="button">
                  <Text style={{ color: '#EF4444', fontFamily: 'Inter_700Bold' }}>Remove</Text>
                </TouchableOpacity>
              ) : null}
            </View>

            {/* Theme Swatches */}
            <Text style={[styles.label, { color: colors.foreground, marginTop: 14 }]}>Color Theme Presets</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.themeRow}>
              {THEME_PRESETS.map((t, idx) => {
                const sel = selectedTheme.name === t.name;
                return (
                  <TouchableOpacity
                    key={idx}
                    onPress={() => { setSelectedTheme(t); setThemeEdited(true); }} accessibilityLabel={`Theme ${t.name}`} accessibilityRole="button" accessibilityState={{ selected: sel }}
                    style={[
                      styles.themeCard,
                      { borderColor: sel ? colors.primary : colors.border, borderWidth: 2 },
                    ]}
                  >
                    <LinearGradient colors={[t.primary, t.secondary]} style={styles.themePreview} />
                    <Text style={[styles.themeName, { color: colors.foreground }]}>{t.name}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        )}

        {/* STEP 4: Access Fees & Launch */}
        {step === 4 && (
          <View style={styles.stepContainer}>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>4. Member Dues, Plan & Launch</Text>
            <Text style={[styles.stepSub, { color: colors.mutedForeground }]}>Two separate things: what members pay your organization, and what you pay nascard for a plan.</Text>
            <Text style={[styles.label, { color: colors.foreground, fontSize: 15 }]}>A. What members pay you</Text>
            {/* Member Dues & Pass Duration Settings */}
            <View style={[styles.addFieldCard, { backgroundColor: colors.card, borderColor: colors.border, marginBottom: 16 }]}>
              <Text style={[styles.addFieldTitle, { color: colors.foreground }]}>Member Dues & Pass Duration</Text>
              <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground, marginBottom: 10 }}>
                Set what members pay to join and how long their digital pass stays active. Fees are
                charged in Ghana cedis (GH₵ / GHS) via Paystack.
              </Text>

              <View style={{ gap: 10 }}>
                <View>
                  <Text style={[styles.label, { color: colors.foreground, fontSize: 12 }]}>Dues Fee (GH₵)</Text>
                  <TextInput
                    style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                    placeholder="0 for Free Pass"
                    placeholderTextColor={colors.mutedForeground}
                    keyboardType="decimal-pad"
                    value={membershipFee}
                    maxLength={9}
                    accessibilityLabel="Member dues fee in Ghana cedis"
                    onChangeText={(val) => {
                      const clean = val.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1').replace(/^(\d+\.\d{2}).*$/, '$1');
                      setMembershipFee(clean);
                      if (errors.fee) setErrors((e) => ({ ...e, fee: '' }));
                      if (parseFloat(clean) > 0 && feeInterval === 'free') setFeeInterval('monthly');
                      if (!clean || parseFloat(clean) === 0) setFeeInterval('free');
                    }}
                  />
                  {errors.fee ? <Text style={styles.errorText}>{errors.fee}</Text> : null}
                </View>

                {parseFloat(membershipFee) > 0 && (
                  <View style={{ marginTop: 4 }}>
                    <Text style={[styles.label, { color: colors.foreground, fontSize: 12, marginBottom: 4 }]}>Paid Pass Renewal Duration</Text>
                    <View style={{ flexDirection: 'row', backgroundColor: colors.background, borderRadius: 8, padding: 2, borderWidth: 1, borderColor: colors.border }}>
                      {(['monthly', 'yearly', 'one_time'] as const).map((inter) => (
                        <TouchableOpacity
                          key={inter}
                          onPress={() => setFeeInterval(inter)}
                          style={{
                            flex: 1,
                            paddingVertical: 8,
                            alignItems: 'center',
                            borderRadius: 6,
                            backgroundColor: feeInterval === inter ? colors.primary : 'transparent',
                          }}
                        >
                          <Text style={{ fontSize: 11, fontFamily: 'Inter_700Bold', color: feeInterval === inter ? colors.primaryForeground : colors.mutedForeground }}>
                            {inter === 'monthly' ? '30 Days' : inter === 'yearly' ? '1 Year' : 'Lifetime'}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                )}
                <Text style={[styles.settingSub, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{feeSummary}</Text>
              </View>
            </View>

            <Text style={[styles.label, { color: colors.foreground, fontSize: 15, marginTop: 6 }]}>B. What you pay nascard (plan)</Text>
            {/* Monthly vs Yearly Billing Switcher */}
            <View style={{ flexDirection: 'row', backgroundColor: colors.card, borderRadius: 12, padding: 4, marginBottom: 16, borderWidth: 1, borderColor: colors.border }}>
              <TouchableOpacity
                onPress={() => setPlanBillingCycle('monthly')}
                style={{ flex: 1, paddingVertical: 10, borderRadius: 8, alignItems: 'center', backgroundColor: planBillingCycle === 'monthly' ? colors.primary : 'transparent' }}
              >
                <Text style={{ fontSize: 13, fontFamily: 'Inter_700Bold', color: planBillingCycle === 'monthly' ? colors.primaryForeground : colors.mutedForeground }}>
                  Monthly Billing
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() => setPlanBillingCycle('yearly')}
                style={{ flex: 1, paddingVertical: 10, borderRadius: 8, alignItems: 'center', backgroundColor: planBillingCycle === 'yearly' ? colors.primary : 'transparent' }}
              >
                <Text style={{ fontSize: 13, fontFamily: 'Inter_700Bold', color: planBillingCycle === 'yearly' ? colors.primaryForeground : colors.mutedForeground }}>
                  Annual (Save 20%)
                </Text>
              </TouchableOpacity>
            </View>

            <View style={styles.tierContainer}>
              {/* Starter Tier */}
              <TouchableOpacity
                onPress={() => setOrgTier('starter')}
                accessibilityLabel="Starter plan, free"
                accessibilityRole="button"
                style={[
                  styles.tierOption,
                  {
                    backgroundColor: colors.card,
                    borderColor: orgTier === 'starter' ? colors.primary : colors.border,
                    borderWidth: 2,
                  },
                ]}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={[styles.tierTitle, { color: colors.foreground }]}>Starter Plan</Text>
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: colors.foreground }}>FREE</Text>
                </View>
                <Text style={[styles.tierSub, { color: colors.mutedForeground }]}>
                  Up to 25 active digital pass members · Basic QR check-in & self-service registration.
                </Text>
              </TouchableOpacity>

              {/* Pro Studio Tier */}
              <TouchableOpacity
                onPress={() => setOrgTier('pro')}
                accessibilityLabel="Pro Studio plan, GH₵149 per month or GH₵1,430 per year"
                accessibilityRole="button"
                style={[
                  styles.tierOption,
                  {
                    backgroundColor: colors.card,
                    borderColor: orgTier === 'pro' ? colors.primary : colors.border,
                    borderWidth: 2,
                  },
                ]}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={[styles.tierTitle, { color: colors.primary }]}>
                    Pro Studio ({planBillingCycle === 'yearly' ? 'GH₵ 1,430/yr (GH₵ 119/mo)' : 'GH₵ 149/mo'})
                  </Text>
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: colors.primary }}>POPULAR</Text>
                </View>
                <Text style={[styles.tierSub, { color: colors.mutedForeground }]}>
                  Up to 500 members · Signed 60-second QR passes, manager dashboard, invite rotation and payment recovery.
                </Text>
              </TouchableOpacity>

              {/* Enterprise Campus Tier */}
              <TouchableOpacity
                onPress={() => setOrgTier('enterprise')}
                accessibilityLabel="Enterprise Campus plan, GH₵499 per month or GH₵4,790 per year"
                accessibilityRole="button"
                style={[
                  styles.tierOption,
                  {
                    backgroundColor: colors.card,
                    borderColor: orgTier === 'enterprise' ? colors.primary : colors.border,
                    borderWidth: 2,
                  },
                ]}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={[styles.tierTitle, { color: colors.foreground }]}>
                    Enterprise Campus ({planBillingCycle === 'yearly' ? 'GH₵ 4,790/yr (GH₵ 399/mo)' : 'GH₵ 499/mo'})
                  </Text>
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: colors.accent }}>10,000</Text>
                </View>
                <Text style={[styles.tierSub, { color: colors.mutedForeground }]}>
                  Up to 10,000 members · Signed QR passes and manager dashboard at campus scale. Payouts open after payment verification is complete.
                </Text>
              </TouchableOpacity>
            </View>

          </View>
        )}
        </>)}
      </ScrollView>

      {user && draftLoaded ? (
        <View style={[styles.footer, { backgroundColor: colors.background, borderTopColor: colors.border, paddingBottom: bottomPad }]}>
          {step > 1 ? (
            <TouchableOpacity style={[styles.footerBack, { borderColor: colors.border }]} disabled={isSubmitting}
              accessibilityLabel="Back" accessibilityRole="button"
              onPress={() => { setStep((step - 1) as any); scrollRef.current?.scrollTo({ y: 0, animated: false }); }}>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 15 }}>Back</Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity style={[styles.footerNext, { backgroundColor: colors.primary, opacity: isSubmitting ? 0.7 : 1 }]}
            disabled={isSubmitting} accessibilityRole="button"
            accessibilityLabel={step === 4 ? (planAmount > 0 ? `Launch organization, then pay GH₵${planAmount.toLocaleString()} for the plan` : 'Launch organization free') : 'Continue'}
            onPress={continueStep}>
            {isSubmitting ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator color={colors.primaryForeground} />
                <Text style={[styles.nextBtnText, { color: colors.primaryForeground }]}>Creating… server can take a minute. Don't close.</Text>
              </View>
            ) : (
              <Text style={[styles.nextBtnText, { color: colors.primaryForeground }]}>
                {step === 1 ? 'Continue to Fields' : step === 2 ? 'Continue to Design' : step === 3 ? 'Continue to Launch' : planAmount > 0 ? `Launch, then Pay GH₵${planAmount.toLocaleString()}` : 'Launch Organization · Free'}
              </Text>
            )}
          </TouchableOpacity>
        </View>
      ) : null}


      {/* Created notice: PIN/invite with copy affordances. Not dismissible
          by tapping outside — the manager must choose where to go next. */}
      <Modal
        visible={!!createdNotice}
        transparent
        animationType="fade"
        onRequestClose={() => {}}
      >
        <View style={styles.noticeOverlay}>
          <View style={[styles.noticeCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12 }}>
            <Text style={[styles.noticeTitle, { color: colors.foreground }]}>
              {createdNotice?.title}
            </Text>
            <Text style={[styles.noticeMessage, { color: colors.mutedForeground }]}>
              {createdNotice?.message}
            </Text>

            <View style={[styles.noticeSecretBox, { backgroundColor: colors.background, borderColor: colors.border }]}>
              <Text style={[styles.noticeSecretLabel, { color: colors.mutedForeground }]}>
                MANAGER PIN — SAVE IT NOW
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text
                  selectable
                  style={[styles.noticeSecretValue, { color: colors.foreground }]}
                >
                  {createdNotice?.pin}
                </Text>
                <TouchableOpacity
                  onPress={async () => {
                    if (!createdNotice) return;
                    try {
                      const Clipboard = await import('expo-clipboard');
                      await Clipboard.setStringAsync(createdNotice.pin);
                      setPinCopied(true);
                    } catch {}
                  }}
                  accessibilityLabel="Copy manager PIN"
                  accessibilityRole="button"
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4, padding: 6, minHeight: 44 }}
                >
                  <Ionicons
                    name={pinCopied ? 'checkmark' : 'copy-outline'}
                    size={18}
                    color={colors.primary}
                  />
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: 13 }}>
                    {pinCopied ? 'Copied' : 'Copy PIN'}
                  </Text>
                </TouchableOpacity>
              </View>
              <Text style={[styles.noticeSecretHint, { color: colors.mutedForeground }]}>
                You need this PIN for payouts and manager actions. It will not be shown again —
                copy it somewhere safe before continuing.
              </Text>
            </View>

            {createdNotice?.inviteCode ? (
              <View style={[styles.noticeSecretBox, { backgroundColor: colors.background, borderColor: colors.border }]}>
                <Text style={[styles.noticeSecretLabel, { color: colors.mutedForeground }]}>
                  INVITE CODE
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Text
                    selectable
                    style={[styles.noticeSecretValue, { color: colors.foreground, fontSize: 18 }]}
                  >
                    {createdNotice.inviteCode}
                  </Text>
                  <TouchableOpacity
                    onPress={async () => {
                      if (!createdNotice?.inviteCode) return;
                      try {
                        const Clipboard = await import('expo-clipboard');
                        await Clipboard.setStringAsync(createdNotice.inviteCode);
                        setInviteCopied(true);
                      } catch {}
                    }}
                    accessibilityLabel="Copy invite code"
                    accessibilityRole="button"
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 4, padding: 6, minHeight: 44 }}
                  >
                    <Ionicons
                      name={inviteCopied ? 'checkmark' : 'copy-outline'}
                      size={18}
                      color={colors.primary}
                    />
                    <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: 13 }}>
                      {inviteCopied ? 'Copied' : 'Copy'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : null}


            {createdNotice?.secondaryLabel ? (
              <TouchableOpacity
                style={[styles.noticeSecondaryBtn, { borderColor: colors.border }]}
                accessibilityLabel={createdNotice.secondaryLabel}
                accessibilityRole="button"
                onPress={() => {
                  const notice = createdNotice;
                  setCreatedNotice(null);
                  notice?.onSecondary?.();
                }}
              >
                <Text style={{ color: colors.foreground, fontFamily: 'Inter_600SemiBold', fontSize: 15 }}>
                  {createdNotice.secondaryLabel}
                </Text>
              </TouchableOpacity>
            ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: 1,
  },
  closeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },

  // Live Preview Section
  previewSection: { padding: 12, borderWidth: 1, borderRadius: 18, marginBottom: 4 },
  cardPreview: {
    width: '100%',
    minHeight: 132,
    borderRadius: 16,
    padding: 16,
    justifyContent: 'space-between',
  },
  cardTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  previewLogo: { width: 34, height: 34, borderRadius: 10, backgroundColor: '#FFFFFF' },
  previewLogoFallback: { width: 34, height: 34, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.2)', alignItems: 'center', justifyContent: 'center' },
  previewCatBadge: { backgroundColor: 'rgba(255,255,255,0.2)', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
  previewCatText: { fontSize: 10, fontFamily: 'Inter_700Bold', color: '#FFFFFF', letterSpacing: 0.8 },
  cardBodyRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  previewOrgName: { fontSize: 18, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  previewMemberName: { fontSize: 13, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.85)', marginTop: 2 },
  previewPhotoBox: { width: 44, height: 44, borderRadius: 8, backgroundColor: 'rgba(255,255,255,0.25)', alignItems: 'center', justifyContent: 'center' },
  previewLedgerGrid: {
    flexDirection: 'row',
    backgroundColor: 'rgba(0,0,0,0.25)',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    marginVertical: 2,
  },
  previewLedgerLabel: { fontSize: 9, fontFamily: 'Inter_600SemiBold', color: 'rgba(255,255,255,0.5)', letterSpacing: 0.4 },
  previewLedgerVal: { fontSize: 11, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  cardBotRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  previewCodeText: { fontSize: 11, fontFamily: 'Inter_600SemiBold', color: 'rgba(255,255,255,0.9)' },
  qrMock: { width: 44, height: 44, borderRadius: 8, borderWidth: 2, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.15)' },

  // Stepper
  stepperContainer: { flexDirection: 'row', borderBottomWidth: 1, paddingVertical: 2, paddingHorizontal: 8 },
  stepItem: { flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4 },
  stepBadge: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  stepBadgeText: { fontSize: 11, fontFamily: 'Inter_700Bold' },
  stepLabel: { fontSize: 12 },
  content: { padding: 16 },

  // Form
  stepContainer: { gap: 16, paddingVertical: 4 },
  stepTitle: { fontSize: 20, fontFamily: 'Inter_700Bold', letterSpacing: -0.2 },
  stepSub: { fontSize: 13, fontFamily: 'Inter_400Regular', lineHeight: 20, marginTop: -4, marginBottom: 2 },
  catGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  catCard: { width: '48.5%', minHeight: 56, justifyContent: 'center', padding: 12, borderRadius: 14, borderWidth: 2 },
  catLabel: { fontSize: 14, fontFamily: 'Inter_600SemiBold' },
  fieldGroup: { gap: 6 },
  label: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  input: { minHeight: 50, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, fontSize: 15, fontFamily: 'Inter_400Regular' },
  settingRow: { flexDirection: 'row', alignItems: 'center', padding: 14, borderRadius: 14, borderWidth: 1, gap: 12 },
  settingBox: { padding: 14, borderRadius: 14, borderWidth: 1, gap: 10 },
  settingTitle: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  settingSub: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 2 },
  modeGrid: { flexDirection: 'row', gap: 10 },
  modeOption: { flex: 1, padding: 12, borderRadius: 12, borderWidth: 1, gap: 4 },
  modeTitle: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  modeSub: { fontSize: 11, fontFamily: 'Inter_400Regular' },
  fieldSection: { gap: 10 },
  fieldRow: { flexDirection: 'row', alignItems: 'center', padding: 12, borderRadius: 12, borderWidth: 1, gap: 10 },
  fieldRowTitle: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  fieldRowSub: { fontSize: 11, fontFamily: 'Inter_500Medium', marginTop: 2 },
  removeBtn: { padding: 6 },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  chip: { minHeight: 44, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  errorText: { color: '#DC2626', fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  addFieldCard: { padding: 14, borderRadius: 14, borderWidth: 1, gap: 10 },
  addFieldTitle: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  addFieldFooter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  reqToggle: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, minHeight: 44, borderRadius: 10, borderWidth: 1 },
  reqToggleText: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  addFieldBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 14, minHeight: 44, borderRadius: 10 },
  addFieldBtnText: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  uploadLogoBtn: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, borderRadius: 12, borderWidth: 1 },
  uploadLogoText: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  themeRow: { gap: 12, paddingRight: 16 },
  themeCard: { width: 104, minHeight: 88, borderRadius: 14, padding: 8, gap: 6, borderWidth: 2 },
  themePreview: { width: '100%', height: 48, borderRadius: 10 },
  themeName: { fontSize: 11, fontFamily: 'Inter_600SemiBold', textAlign: 'center' },
  tierContainer: { gap: 10 },
  tierOption: { padding: 16, borderRadius: 14, borderWidth: 2, gap: 4 },
  tierTitle: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  tierSub: { fontSize: 12, fontFamily: 'Inter_400Regular' },
  nextBtn: { minHeight: 52, borderRadius: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  nextBtnText: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  launchBtn: { minHeight: 54, paddingHorizontal: 16, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  launchBtnText: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  noticeOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  noticeCard: { width: '100%', maxWidth: 480, maxHeight: '92%', borderRadius: 18, borderWidth: 1, padding: 20 },
  noticeTitle: { fontSize: 19, fontFamily: 'Inter_700Bold' },
  noticeMessage: { fontSize: 13, fontFamily: 'Inter_400Regular', lineHeight: 19 },
  noticeSecretBox: { borderRadius: 12, borderWidth: 1, padding: 14, gap: 6 },
  noticeSecretLabel: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 0.8 },
  noticeSecretValue: { fontSize: 28, fontFamily: 'Inter_700Bold', letterSpacing: 4 },
  noticeSecretHint: { fontSize: 11, fontFamily: 'Inter_400Regular', lineHeight: 15 },
  noticeSecondaryBtn: {
    minHeight: 50,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footer: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingTop: 10, borderTopWidth: 1 },
  footerBack: { minHeight: 54, paddingHorizontal: 20, borderRadius: 14, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  footerNext: { flex: 1, minHeight: 54, paddingHorizontal: 12, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
});
