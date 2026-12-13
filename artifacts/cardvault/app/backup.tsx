import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
import { decryptCards, exportBackup, importBackupFile } from '@/lib/backup';
import { useColors } from '@/hooks/useColors';

const MIN_BACKUP_PASSWORD_LENGTH = 8;

type LocalStep = 'menu' | 'backup-pw' | 'backup-confirm' | 'restore-pick' | 'restore-pw' | 'restore-preview';

export default function BackupScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { cards, importCards } = useCards();

  // ── Local Backup state ──────────────────────────────────────────────────────
  const [step, setStep] = useState<LocalStep>('menu');
  const [password, setPassword] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingFile, setPendingFile] = useState<any>(null);
  const [pendingCards, setPendingCards] = useState<any[]>([]);
  const [showPw, setShowPw] = useState(false);

  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  const resetLocal = () => {
    setPassword(''); setConfirmPw('');
    setPendingFile(null); setPendingCards([]);
    setBusy(false); setShowPw(false);
  };

  // ── LOCAL BACKUP HANDLERS ──────────────────────────────────────────────────
  const handleLocalBackup = async () => {
    if (password.length < MIN_BACKUP_PASSWORD_LENGTH) {
      Alert.alert(
        'Password too short',
        `Use a backup password with at least ${MIN_BACKUP_PASSWORD_LENGTH} characters. Anyone with the file can try to guess a short password offline.`,
      );
      return;
    }
    if (password !== confirmPw) {
      Alert.alert('Passwords do not match', 'Please re-enter matching passwords.');
      return;
    }
    setBusy(true);
    try {
      const { warnings } = await exportBackup(cards, password);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Alert.alert(
        'Backup saved!',
        `${cards.length} card${cards.length !== 1 ? 's' : ''} backed up. Save the file somewhere safe.` +
          (warnings.length > 0 ? `\n\nPlease note:\n${warnings.join('\n')}` : ''),
        [
          { text: 'Done', onPress: () => { resetLocal(); setStep('menu'); } },
        ],
      );
    } catch (e: any) {
      Alert.alert('Export failed', e.message ?? 'Unknown error.');
    } finally {
      setBusy(false);
    }
  };

  const handleLocalRestore = async () => {
    resetLocal();
    setBusy(true);
    try {
      const file = await importBackupFile();
      if (file.app !== 'nascard' || !file.data) throw new Error('Not a valid nascard backup file.');
      setPendingFile(file);
      setStep('restore-pw');
    } catch (e: any) {
      if (!e.message?.includes('No file selected')) Alert.alert('Import failed', e.message ?? 'Could not read file.');
    } finally {
      setBusy(false);
    }
  };

  const handleDecryptRestore = async () => {
    if (!password || !pendingFile) return;
    setBusy(true);
    try {
      const decrypted = await decryptCards(pendingFile.data, password);
      setPendingCards(decrypted);
      setStep('restore-preview');
    } catch (e: any) {
      Alert.alert('Wrong password', e.message ?? 'Could not decrypt backup.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRestore = async (mode: 'merge' | 'replace') => {
    setBusy(true);
    try {
      await importCards(pendingCards, mode);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Alert.alert('Restore complete!', `${pendingCards.length} card${pendingCards.length !== 1 ? 's' : ''} restored.`, [
        { text: 'Done', onPress: () => { resetLocal(); setStep('menu'); } },
      ]);
    } catch (e: any) {
      Alert.alert('Restore failed', e.message ?? 'Unknown error.');
    } finally {
      setBusy(false);
    }
  };

  const s = styles(colors, topPad);

  // ─── RENDER HELPERS ────────────────────────────────────────────────────────

  const renderCloudSection = () => (
    <View style={s.cloudProGate}>
      <Ionicons name="cloud-offline-outline" size={36} color={colors.subtext} />
      <Text style={s.cloudProTitle}>Cloud Sync Temporarily Unavailable</Text>
      <Text style={s.cloudProSubtitle}>
        We turned cloud backup off while we rebuild it with proper account sign-in. Your cards stay
        on this device — use the password-encrypted file backup below to keep a copy you control.
      </Text>
    </View>
  );

  // ─── MAIN RENDER ──────────────────────────────────────────────────────────

  return (
    <ScrollView style={[s.container]} contentContainerStyle={{ paddingBottom: 40 }}>
      {/* Header */}
      <View style={s.header}>
        <TouchableOpacity style={s.backBtn} accessibilityLabel="Go back" accessibilityRole="button" onPress={() => { if (step !== 'menu') { resetLocal(); setStep('menu'); } else { router.back(); } }}>
          <Ionicons name="chevron-back" size={22} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Vault Backup</Text>
        <View style={{ width: 36 }} />
      </View>

      {/* ── CLOUD SYNC SECTION ── */}
      <View style={s.section}>
        <Text style={s.sectionLabel}>☁️  CLOUD SYNC</Text>
        {renderCloudSection()}
      </View>

      {/* ── LOCAL BACKUP SECTION ── */}
      <View style={s.section}>
        <Text style={s.sectionLabel}>📦  LOCAL FILE BACKUP</Text>

        {step === 'menu' && (
          <View style={s.localCard}>
            <Text style={s.localCardTitle}>Manual Backup</Text>
            <Text style={s.localCardSub}>Export a password-encrypted file to iCloud Drive, Google Drive, or email. Keep the password safe — without it the backup cannot be opened.</Text>
            <TouchableOpacity style={s.actionRow} onPress={() => setStep('backup-pw')} disabled={busy} accessibilityLabel="Export backup file" accessibilityRole="button">
              <Ionicons name="archive-outline" size={20} color={colors.accent} />
              <Text style={s.actionRowText}>Export Backup File</Text>
              <Ionicons name="chevron-forward" size={16} color={colors.subtext} />
            </TouchableOpacity>
            <TouchableOpacity style={s.actionRow} onPress={handleLocalRestore} disabled={busy} accessibilityLabel="Restore from backup file" accessibilityRole="button">
              {busy ? <ActivityIndicator size="small" color={colors.accent} /> : <Ionicons name="folder-open-outline" size={20} color={colors.accent} />}
              <Text style={s.actionRowText}>Restore from File</Text>
              <Ionicons name="chevron-forward" size={16} color={colors.subtext} />
            </TouchableOpacity>
          </View>
        )}

        {step === 'backup-pw' && (
          <View style={s.authCard}>
            <Text style={s.authTitle}>Set Export Password</Text>
            <Text style={s.authSubtitle}>At least {MIN_BACKUP_PASSWORD_LENGTH} characters. You will need this exact password to restore.</Text>
            <TextInput style={s.input} placeholder="Encryption password (min 8 characters)" placeholderTextColor={colors.subtext} secureTextEntry={!showPw} value={password} onChangeText={setPassword} accessibilityLabel="Backup encryption password" />
            <TouchableOpacity
              style={s.primaryBtn}
              accessibilityLabel="Continue to confirm backup password"
              accessibilityRole="button"
              onPress={() => {
                if (password.length < MIN_BACKUP_PASSWORD_LENGTH) {
                  Alert.alert('Password too short', `Use at least ${MIN_BACKUP_PASSWORD_LENGTH} characters.`);
                  return;
                }
                setStep('backup-confirm');
              }}
            >
              <Text style={s.primaryBtnText}>Continue</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { resetLocal(); setStep('menu'); }}><Text style={s.linkText}>Cancel</Text></TouchableOpacity>
          </View>
        )}

        {step === 'backup-confirm' && (
          <View style={s.authCard}>
            <Text style={s.authTitle}>Confirm Password</Text>
            <TextInput style={s.input} placeholder="Re-enter password" placeholderTextColor={colors.subtext} secureTextEntry={!showPw} value={confirmPw} onChangeText={setConfirmPw} />
            <TouchableOpacity style={s.primaryBtn} onPress={handleLocalBackup} disabled={busy}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryBtnText}>Export {cards.length} Cards</Text>}
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { resetLocal(); setStep('menu'); }}><Text style={s.linkText}>Cancel</Text></TouchableOpacity>
          </View>
        )}

        {step === 'restore-pw' && (
          <View style={s.authCard}>
            <Text style={s.authTitle}>Enter Backup Password</Text>
            <Text style={s.authSubtitle}>Found backup from {pendingFile?.createdAt ? new Date(pendingFile.createdAt).toLocaleDateString() : ''}. Enter the password you used to encrypt it.</Text>
            <TextInput style={s.input} placeholder="Decryption password" placeholderTextColor={colors.subtext} secureTextEntry value={password} onChangeText={setPassword} />
            <TouchableOpacity style={s.primaryBtn} onPress={handleDecryptRestore} disabled={busy}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryBtnText}>Decrypt</Text>}
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { resetLocal(); setStep('menu'); }}><Text style={s.linkText}>Cancel</Text></TouchableOpacity>
          </View>
        )}

        {step === 'restore-preview' && (
          <View style={s.authCard}>
            <Text style={s.authTitle}>Restore {pendingCards.length} Cards</Text>
            <Text style={s.authSubtitle}>How would you like to restore these cards?</Text>
            <TouchableOpacity style={s.primaryBtn} onPress={() => handleConfirmRestore('merge')} disabled={busy}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryBtnText}>Merge with Existing Cards</Text>}
            </TouchableOpacity>
            <TouchableOpacity style={[s.primaryBtn, { backgroundColor: '#7f1d1d', marginTop: 8 }]} onPress={() => handleConfirmRestore('replace')} disabled={busy}>
              <Text style={s.primaryBtnText}>Replace All Cards</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { resetLocal(); setStep('menu'); }}><Text style={s.linkText}>Cancel</Text></TouchableOpacity>
          </View>
        )}
      </View>
    </ScrollView>
  );
}

function styles(colors: any, topPad: number) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.bg },
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: topPad + 8, paddingHorizontal: 16, paddingBottom: 12 },
    backBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
    headerTitle: { fontSize: 17, fontWeight: '700', color: colors.text, fontFamily: 'Inter_700Bold' },
    section: { marginHorizontal: 16, marginTop: 20 },
    sectionLabel: { fontSize: 11, fontWeight: '700', color: colors.subtext, letterSpacing: 1.2, marginBottom: 10, fontFamily: 'Inter_700Bold' },

    // Cloud
    cloudProGate: { backgroundColor: colors.surface, borderRadius: 20, padding: 24, alignItems: 'center', borderWidth: 1, borderColor: colors.border },
    cloudProTitle: { fontSize: 17, fontWeight: '700', color: colors.text, marginTop: 12, marginBottom: 6, fontFamily: 'Inter_700Bold' },
    cloudProSubtitle: { fontSize: 13, color: colors.subtext, textAlign: 'center', lineHeight: 18, marginBottom: 16 },
    upgradeBtn: { backgroundColor: colors.accent, borderRadius: 14, paddingVertical: 13, paddingHorizontal: 28, width: '100%', alignItems: 'center' },
    upgradeBtnText: { color: '#fff', fontWeight: '700', fontSize: 15, fontFamily: 'Inter_700Bold' },
    cloudStatusCard: { backgroundColor: colors.surface, borderRadius: 20, padding: 20, borderWidth: 1, borderColor: '#10B98133' },
    cloudStatusHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 4 },
    cloudOnlineDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#10B981', marginRight: 8 },
    cloudStatusTitle: { fontSize: 15, fontWeight: '700', color: '#10B981', fontFamily: 'Inter_700Bold' },
    cloudStatusEmail: { fontSize: 12, color: colors.subtext, marginBottom: 16 },
    cloudMetaRow: { flexDirection: 'row', gap: 16, marginBottom: 16 },
    cloudMeta: { flex: 1, backgroundColor: colors.bg, borderRadius: 12, padding: 12, alignItems: 'center' },
    cloudMetaVal: { fontSize: 22, fontWeight: '700', color: colors.text, fontFamily: 'Inter_700Bold' },
    cloudMetaLabel: { fontSize: 11, color: colors.subtext, marginTop: 2 },

    // Auth
    authCard: { backgroundColor: colors.surface, borderRadius: 20, padding: 20, borderWidth: 1, borderColor: colors.border },
    authTitle: { fontSize: 17, fontWeight: '700', color: colors.text, marginBottom: 6, fontFamily: 'Inter_700Bold' },
    authSubtitle: { fontSize: 13, color: colors.subtext, lineHeight: 18, marginBottom: 16 },
    input: { backgroundColor: colors.bg, borderWidth: 1, borderColor: colors.border, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 13, fontSize: 14, color: colors.text, marginBottom: 10, fontFamily: 'Inter_400Regular' },
    showToggle: { alignSelf: 'flex-end', marginBottom: 10 },
    primaryBtn: { backgroundColor: colors.accent, borderRadius: 14, paddingVertical: 14, alignItems: 'center', justifyContent: 'center', flexDirection: 'row' },
    primaryBtnText: { color: '#fff', fontWeight: '700', fontSize: 15, fontFamily: 'Inter_700Bold' },
    linkText: { color: colors.accent, textAlign: 'center', marginTop: 12, fontSize: 13 },

    // Local
    localCard: { backgroundColor: colors.surface, borderRadius: 20, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
    localCardTitle: { fontSize: 15, fontWeight: '700', color: colors.text, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4, fontFamily: 'Inter_700Bold' },
    localCardSub: { fontSize: 12, color: colors.subtext, paddingHorizontal: 16, paddingBottom: 12, lineHeight: 16 },
    actionRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 14, gap: 12, borderTopWidth: 1, borderTopColor: colors.border },
    actionRowText: { flex: 1, fontSize: 14, color: colors.text, fontFamily: 'Inter_500Medium' },
  });
}
