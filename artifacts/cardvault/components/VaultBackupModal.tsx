import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import React, { useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useCards } from '@/contexts/CardContext';
import { useColors } from '@/hooks/useColors';
import type { Card } from '@/types/card';
import { decryptCards, encryptCards } from '@/lib/backup';

interface Props {
  visible: boolean;
  onClose: () => void;
}

const MIN_BACKUP_PASSWORD_LENGTH = 8;

/**
 * Backup honesty rules (audit 2026-12-13):
 * - Cloud sync is DISABLED: the old flow encrypted with the user's email as
 *   the password and restored by email alone, so anyone who knew an email
 *   could pull the vault. It stays off until authenticated cloud backup
 *   exists. Do not re-enable email-as-password.
 * - File export is password-encrypted with a user-chosen password
 *   (>= 8 characters) via lib/backup. It is never plaintext labelled
 *   "encrypted", and we do not claim a specific AES key size: the current
 *   CryptoJS passphrase KDF is weak, so copy says "password-encrypted".
 * - Restore of an encrypted backup requires that password. Legacy plaintext
 *   backups can still be imported, with an explicit warning.
 */
export function VaultBackupModal({ visible, onClose }: Props) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { cards, importCards } = useCards();

  const [activeTab, setActiveTab] = useState<'cloud' | 'export' | 'restore'>('export');
  const [exportPassword, setExportPassword] = useState('');
  const [exportPasswordConfirm, setExportPasswordConfirm] = useState('');
  const [restorePassword, setRestorePassword] = useState('');
  const [importJsonText, setImportJsonText] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);

  const bottomPad = Platform.OS === 'web' ? 34 : Math.max(insets.bottom, 20);

  // Password-encrypted file export. The password never leaves the device.
  const handleExportBackup = async () => {
    if (cards.length === 0) {
      Alert.alert('Empty Vault', 'You currently have no cards saved to back up.');
      return;
    }
    if (exportPassword.length < MIN_BACKUP_PASSWORD_LENGTH) {
      Alert.alert(
        'Password Too Short',
        `Choose a backup password of at least ${MIN_BACKUP_PASSWORD_LENGTH} characters. You will need it to restore — we cannot recover it for you.`,
      );
      return;
    }
    if (exportPassword !== exportPasswordConfirm) {
      Alert.alert('Passwords Do Not Match', 'Re-enter the same backup password in both fields.');
      return;
    }

    setIsProcessing(true);
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      const encryptedData = await encryptCards(cards, exportPassword);
      const backupPayload = {
        app: 'nascard',
        format: 'password-encrypted-v1',
        exportedAt: new Date().toISOString(),
        totalCards: cards.length,
        encrypted: true,
        data: encryptedData,
      };
      const jsonString = JSON.stringify(backupPayload, null, 2);
      const fileName = `nascard_vault_backup_${new Date().toISOString().slice(0, 10)}.nascard`;

      if (Platform.OS === 'web') {
        const element = document.createElement('a');
        const file = new Blob([jsonString], { type: 'application/json' });
        element.href = URL.createObjectURL(file);
        element.download = fileName;
        document.body.appendChild(element);
        element.click();
        document.body.removeChild(element);
        Alert.alert('Backup Exported', `Saved ${cards.length} cards to ${fileName}. Keep your backup password safe.`);
      } else {
        await Share.share({
          title: `nascard password-encrypted backup (${cards.length} cards)`,
          message: jsonString,
        });
      }
      setExportPassword('');
      setExportPasswordConfirm('');
    } catch (e) {
      console.warn('Backup export error:', e);
      Alert.alert('Export Failed', 'Unable to create the backup. Please try again.');
    } finally {
      setIsProcessing(false);
    }
  };

  const doImport = async (incomingCards: Card[], mode: 'merge' | 'replace') => {
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    await importCards(incomingCards, mode);
    Alert.alert('Vault Restored', `Restored ${incomingCards.length} cards into your nascard wallet.`);
    setImportJsonText('');
    setRestorePassword('');
    onClose();
  };

  // Restore from a pasted backup. Encrypted backups need their password.
  const handleRestoreBackup = async (mode: 'merge' | 'replace') => {
    if (!importJsonText.trim()) {
      Alert.alert('Missing Backup Data', 'Paste your .nascard backup below first.');
      return;
    }

    setIsProcessing(true);
    try {
      const parsed = JSON.parse(importJsonText.trim());

      if (parsed && parsed.encrypted && typeof parsed.data === 'string') {
        if (!restorePassword) {
          Alert.alert(
            'Backup Password Required',
            'This backup is password-encrypted. Enter the password you chose when you exported it.',
          );
          return;
        }
        let incomingCards: Card[];
        try {
          incomingCards = await decryptCards(parsed.data, restorePassword);
        } catch {
          Alert.alert('Could Not Decrypt', 'Wrong backup password, or the backup data is damaged.');
          return;
        }
        if (!Array.isArray(incomingCards) || incomingCards.length === 0) {
          Alert.alert('Invalid Backup File', 'No valid card records were found in this backup.');
          return;
        }
        await doImport(incomingCards, mode);
        return;
      }

      // Legacy plaintext backup (pre-fix exports were not encrypted).
      const incomingCards: Card[] = Array.isArray(parsed) ? parsed : parsed?.cards || [];
      if (!Array.isArray(incomingCards) || incomingCards.length === 0) {
        Alert.alert('Invalid Backup File', 'No valid card records were found in this backup data.');
        return;
      }
      Alert.alert(
        'Unencrypted Backup',
        'This is an old backup that was NOT encrypted — anyone with the file can read it. Import it now, then export a new password-encrypted backup and delete the old file.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Import Anyway', onPress: () => doImport(incomingCards, mode) },
        ],
      );
    } catch {
      Alert.alert('Invalid Format', 'Could not parse backup data. Make sure you pasted a valid .nascard backup.');
    } finally {
      setIsProcessing(false);
    }
  };

  const passwordInputStyle = {
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 14,
    fontFamily: 'Inter_500Medium' as const,
    color: colors.foreground,
    backgroundColor: colors.background,
    borderColor: colors.border,
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.backdrop}
      >
        <View
          style={[
            styles.modalCard,
            { backgroundColor: colors.card, borderColor: colors.border, paddingBottom: bottomPad + 16 },
          ]}
        >
          {/* Header */}
          <View style={styles.header}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
              <LinearGradient
                colors={['#10B981', '#047857']}
                style={styles.headerIconBadge}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
              >
                <Ionicons name="shield-checkmark-outline" size={20} color="#FFFFFF" />
              </LinearGradient>
              <View style={{ flex: 1 }}>
                <Text style={[styles.title, { color: colors.foreground }]}>Vault Backup & Restore</Text>
                <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
                  Password-encrypted file backup you control
                </Text>
              </View>
            </View>
            <TouchableOpacity
              onPress={onClose}
              style={styles.closeBtn}
              accessibilityLabel="Close backup and restore"
              accessibilityRole="button"
            >
              <Ionicons name="close" size={22} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          {/* Tab Switcher */}
          <View style={[styles.tabRow, { backgroundColor: colors.background, borderColor: colors.border }]}>
            {(
              [
                { key: 'export', label: 'File Export', icon: 'download-outline' },
                { key: 'restore', label: 'File Import', icon: 'cloud-download-outline' },
                { key: 'cloud', label: 'Cloud Sync', icon: 'cloud-outline' },
              ] as const
            ).map((tab) => (
              <TouchableOpacity
                key={tab.key}
                style={[styles.tabBtn, activeTab === tab.key && { backgroundColor: colors.card }]}
                onPress={() => setActiveTab(tab.key)}
                accessibilityLabel={`${tab.label} tab`}
                accessibilityRole="tab"
                accessibilityState={{ selected: activeTab === tab.key }}
              >
                <Ionicons
                  name={tab.icon}
                  size={15}
                  color={activeTab === tab.key ? colors.primary : colors.mutedForeground}
                />
                <Text
                  style={[
                    styles.tabBtnText,
                    { color: activeTab === tab.key ? colors.foreground : colors.mutedForeground },
                  ]}
                >
                  {tab.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <ScrollView contentContainerStyle={{ gap: 16 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            {activeTab === 'cloud' ? (
              <View style={{ gap: 14 }}>
                <View style={[styles.infoBanner, { backgroundColor: colors.background, borderColor: colors.border }]}>
                  <Ionicons name="cloud-offline-outline" size={24} color={colors.mutedForeground} />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.infoBannerTitle, { color: colors.foreground }]}>
                      Cloud sync is temporarily unavailable
                    </Text>
                    <Text style={[styles.infoBannerSub, { color: colors.mutedForeground }]}>
                      We turned cloud backup off while we rebuild it with proper account sign-in.
                      Your cards stay on this device. Use File Export to make a password-encrypted
                      backup you can keep in Drive, iCloud or Files, and File Import to restore it
                      on a new phone.
                    </Text>
                  </View>
                </View>
                <TouchableOpacity
                  style={[styles.actionBtn, { backgroundColor: colors.primary }]}
                  onPress={() => setActiveTab('export')}
                  accessibilityLabel="Go to file export"
                  accessibilityRole="button"
                  activeOpacity={0.85}
                >
                  <Ionicons name="download-outline" size={16} color="#FFFFFF" />
                  <Text style={styles.actionBtnText}>Export a Backup File Instead</Text>
                </TouchableOpacity>
              </View>
            ) : activeTab === 'export' ? (
              <View style={{ gap: 14 }}>
                <View style={[styles.infoBanner, { backgroundColor: colors.background, borderColor: colors.border }]}>
                  <Ionicons name="shield-checkmark" size={24} color="#10B981" />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.infoBannerTitle, { color: colors.foreground }]}>
                      {cards.length} cards ready to back up
                    </Text>
                    <Text style={[styles.infoBannerSub, { color: colors.mutedForeground }]}>
                      The backup file is encrypted with a password you choose. Without that
                      password it cannot be opened — including by us — so keep it somewhere safe.
                      Very large card photos may not transfer.
                    </Text>
                  </View>
                </View>

                <View style={{ gap: 6 }}>
                  <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>
                    BACKUP PASSWORD (AT LEAST {MIN_BACKUP_PASSWORD_LENGTH} CHARACTERS)
                  </Text>
                  <TextInput
                    value={exportPassword}
                    onChangeText={setExportPassword}
                    placeholder="Choose a backup password"
                    placeholderTextColor={colors.mutedForeground}
                    secureTextEntry
                    autoCapitalize="none"
                    accessibilityLabel="Backup password"
                    style={passwordInputStyle}
                  />
                  <TextInput
                    value={exportPasswordConfirm}
                    onChangeText={setExportPasswordConfirm}
                    placeholder="Re-enter the backup password"
                    placeholderTextColor={colors.mutedForeground}
                    secureTextEntry
                    autoCapitalize="none"
                    accessibilityLabel="Confirm backup password"
                    style={passwordInputStyle}
                  />
                </View>

                <TouchableOpacity
                  style={[styles.actionBtn, { backgroundColor: '#10B981', opacity: isProcessing ? 0.7 : 1 }]}
                  onPress={handleExportBackup}
                  disabled={isProcessing}
                  accessibilityLabel="Export password-encrypted backup file"
                  accessibilityRole="button"
                  activeOpacity={0.85}
                >
                  <Ionicons name="share-outline" size={18} color="#FFFFFF" />
                  <Text style={styles.actionBtnText}>Export Encrypted Backup File</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={{ gap: 14 }}>
                <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>PASTE BACKUP:</Text>
                <TextInput
                  value={importJsonText}
                  onChangeText={setImportJsonText}
                  placeholder="Paste your .nascard backup here..."
                  placeholderTextColor={colors.mutedForeground}
                  multiline
                  numberOfLines={5}
                  accessibilityLabel="Paste backup data"
                  style={[
                    styles.jsonInput,
                    { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border },
                  ]}
                />
                <View style={{ gap: 6 }}>
                  <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>
                    BACKUP PASSWORD (FOR ENCRYPTED BACKUPS)
                  </Text>
                  <TextInput
                    value={restorePassword}
                    onChangeText={setRestorePassword}
                    placeholder="Password you chose when exporting"
                    placeholderTextColor={colors.mutedForeground}
                    secureTextEntry
                    autoCapitalize="none"
                    accessibilityLabel="Backup password for restore"
                    style={passwordInputStyle}
                  />
                </View>

                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <TouchableOpacity
                    style={[styles.actionBtn, { flex: 1, backgroundColor: colors.primary }]}
                    onPress={() => handleRestoreBackup('merge')}
                    disabled={isProcessing}
                    accessibilityLabel="Merge backup cards into vault"
                    accessibilityRole="button"
                    activeOpacity={0.85}
                  >
                    <Text style={styles.actionBtnText}>Merge Cards</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.actionBtn, { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }]}
                    onPress={() => handleRestoreBackup('replace')}
                    disabled={isProcessing}
                    accessibilityLabel="Replace vault with backup cards"
                    accessibilityRole="button"
                    activeOpacity={0.85}
                  >
                    <Text style={[styles.actionBtnText, { color: colors.foreground }]}>Replace Vault</Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: 1,
    paddingHorizontal: 20,
    paddingTop: 18,
    maxHeight: '85%',
    gap: 16,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 18,
    fontFamily: 'Inter_700Bold',
  },
  subtitle: {
    fontSize: 12,
    fontFamily: 'Inter_400Regular',
  },
  closeBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabRow: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: 12,
    borderWidth: 1,
  },
  tabBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 8,
  },
  tabBtnText: {
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
  },
  infoBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
  },
  infoBannerTitle: {
    fontSize: 15,
    fontFamily: 'Inter_700Bold',
  },
  infoBannerSub: {
    fontSize: 12,
    fontFamily: 'Inter_400Regular',
    marginTop: 2,
    lineHeight: 18,
  },
  sectionLabel: {
    fontSize: 11,
    fontFamily: 'Inter_700Bold',
    letterSpacing: 0.8,
  },
  jsonInput: {
    height: 120,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    fontSize: 12,
    fontFamily: 'Inter_400Regular',
    textAlignVertical: 'top',
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
  },
  actionBtnText: {
    fontSize: 14,
    fontFamily: 'Inter_700Bold',
    color: '#FFFFFF',
  },
});
