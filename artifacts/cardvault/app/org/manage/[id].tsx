import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useOrg } from '@/contexts/OrgContext';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';
import type { Organization, OrgMember, OrganizationPayoutRecord } from '@/types/card';

import {
  GH_MOMO_PROVIDERS,
  GH_BANKS,
  NG_BANKS,
  FLW_PROVIDERS,
  formatAmount,
  getCurrencyCode,
  getWithdrawalRegion,
  getRegionLabel,
  getProvidersForRegion,
  type WithdrawalProvider,
} from '@/lib/currency';

// Manager-authenticated dashboard figures. These come ONLY from a
// manager-authorized response (GET /organizations/:id/members returns
// the manager DTO + roster stats; a dashboard object with the same
// fields is also accepted). The public org DTO omits balances, so when
// manager data has not loaded the UI shows '—', never a stale GH₵0.
type ManagerDashboard = {
  netBalance: number | null;
  gross: number | null;
  platformFee: number | null;
  totalWithdrawn: number | null;
  activeMemberCount: number | null;
  totalMemberCount: number | null;
  // undefined = server did not say; null = legacy invite, no expiry set
  inviteExpiresAt: string | null | undefined;
  withdrawalsEnabled: boolean | null;
};

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseManagerDashboard(data: any): ManagerDashboard | null {
  if (!data || typeof data !== 'object') return null;
  const org = data.organization && typeof data.organization === 'object' ? data.organization : {};
  const dash = data.dashboard && typeof data.dashboard === 'object' ? data.dashboard : {};
  const stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
  const pick = (...keys: string[]) => {
    for (const src of [dash, org, stats, data]) {
      for (const k of keys) if (src[k] !== undefined) return src[k];
    }
    return undefined;
  };
  const inviteRaw = pick('inviteExpiresAt', 'inviteCodeExpiresAt', 'inviteExpiry');
  const withdrawalsRaw = pick('withdrawalsEnabled', 'withdrawEnabled', 'payoutsEnabled', 'withdrawals_disabled');
  const parsed: ManagerDashboard = {
    netBalance: numOrNull(pick('netBalance', 'availableBalance', 'balance', 'net')),
    gross: numOrNull(pick('totalGrossRevenue', 'grossRevenue', 'grossCollected', 'gross')),
    platformFee: numOrNull(pick('platformFeeCollected', 'platformFees', 'platformFee')),
    totalWithdrawn: numOrNull(pick('totalWithdrawn', 'withdrawn')),
    activeMemberCount: numOrNull(pick('activeMemberCount', 'activeMembers', 'memberCount', 'active')),
    totalMemberCount: numOrNull(pick('totalMemberCount', 'totalMembers', 'total')),
    inviteExpiresAt:
      inviteRaw === undefined ? undefined : inviteRaw ? String(inviteRaw) : null,
    withdrawalsEnabled:
      typeof withdrawalsRaw === 'boolean'
        ? withdrawalsRaw
        : withdrawalsRaw === undefined
          ? null
          : !withdrawalsRaw,
  };
  const hasAny =
    parsed.netBalance !== null ||
    parsed.gross !== null ||
    parsed.activeMemberCount !== null ||
    parsed.inviteExpiresAt !== undefined ||
    parsed.withdrawalsEnabled !== null;
  return hasAny ? parsed : null;
}

export default function OrgManagerDashboardScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { session, user } = useAuth();
  const {
    managedOrgs,
    getOrgDetails,
    bulkAddOrgMembers,
    resetManagerPin,
    rotateInviteCode,
    approveMember,
    rejectMember,
    revokeMember,
    createStaffCode,
    requestOrgVerification,
    updateOrgSettings,
  } = useOrg();

  const [org, setOrg] = useState<Organization | null>(null);
  const [members, setMembers] = useState<OrgMember[]>([]);
  // Set when the roster fetch fails: the list on screen is then labelled
  // as possibly out of date, never presented as live.
  const [membersError, setMembersError] = useState<string | null>(null);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showPosterModal, setShowPosterModal] = useState(false);

  // Payout / Withdrawal Modal State
  const [showWithdrawModal, setShowWithdrawModal] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [showCoAdminModal, setShowCoAdminModal] = useState(false);
  const [showHandoverModal, setShowHandoverModal] = useState(false);
  const [showCsvModal, setShowCsvModal] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [isImportingCsv, setIsImportingCsv] = useState(false);

  const [coAdminEmail, setCoAdminEmail] = useState('');
  const [coAdminName, setCoAdminName] = useState('');
  const [handoverEmail, setHandoverEmail] = useState('');
  const [handoverName, setHandoverName] = useState('');
  const [handoverPin, setHandoverPin] = useState('');
  const [upgradeBillingCycle, setUpgradeBillingCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [isUpgrading, setIsUpgrading] = useState(false);
  const [payoutMethod, setPayoutMethod] = useState<'momo' | 'bank'>('momo');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [selectedProvider, setSelectedProvider] = useState<WithdrawalProvider>(GH_MOMO_PROVIDERS[0]!);
  const [accountNumber, setAccountNumber] = useState('');
  const [accountName, setAccountName] = useState('');
  const [managerPinInput, setManagerPinInput] = useState('');
  const [isSubmittingPayout, setIsSubmittingPayout] = useState(false);

  // Security PIN Reset Modal (email-code flow; the code is only ever sent
  // to the manager email by the server and is never shown in the app)
  const [showPinResetModal, setShowPinResetModal] = useState(false);
  const [pinResetStep, setPinResetStep] = useState<'request' | 'confirm'>('request');
  const [pinResetEmail, setPinResetEmail] = useState('');
  const [pinResetCode, setPinResetCode] = useState('');
  const [pinResetNewPin, setPinResetNewPin] = useState('');
  const [pinResetConfirmPin, setPinResetConfirmPin] = useState('');
  const [pinResetBusy, setPinResetBusy] = useState(false);
  const [pinResetError, setPinResetError] = useState<string | null>(null);
  const [pinResetNotice, setPinResetNotice] = useState<string | null>(null);

  // Claim ownership (signed-in manager links this org to their account;
  // JWT only — the server rejects legacy PIN claims and rotates the PIN)
  const [claimBusy, setClaimBusy] = useState(false);
  // Pending join approvals / member decisions / org settings / staff codes
  const [memberDecisionBusyId, setMemberDecisionBusyId] = useState<string | null>(null);
  const [approvalToggleBusy, setApprovalToggleBusy] = useState(false);
  const [verificationBusy, setVerificationBusy] = useState(false);
  const [staffLabel, setStaffLabel] = useState('');
  const [staffCodeBusy, setStaffCodeBusy] = useState(false);
  // Plaintext scanner code, shown once after creation and cleared on
  // dismiss — never persisted on this device.
  const [newStaffCode, setNewStaffCode] = useState<{ code: string; label: string } | null>(null);
  // Manager-authenticated figures (null until a manager-authorized
  // response loads — public DTO zeros are never shown as balances).
  const [dashboard, setDashboard] = useState<ManagerDashboard | null>(null);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  // null = server has not said yet; false = withdrawals disabled.
  const [withdrawalsEnabled, setWithdrawalsEnabled] = useState<boolean | null>(null);
  const withdrawIdempotencyRef = useRef<{ key: string; fingerprint: string } | null>(null);

  // Danger Zone Org Deletion Modal
  const [showDeleteOrgModal, setShowDeleteOrgModal] = useState(false);
  const [deleteConfirmationText, setDeleteConfirmationText] = useState('');
  const [deletePinInput, setDeletePinInput] = useState('');
  const [isDeletingOrg, setIsDeletingOrg] = useState(false);

  const handleBulkCsvImport = () => {
    if (!csvText.trim()) {
      Alert.alert('CSV Text Required', 'Please paste CSV rows (e.g., Name, Email, MemberID or custom columns).');
      return;
    }
    // Paid org: bulk import grants complimentary passes (members do not
    // pay). The server requires explicit confirmation of that.
    if (org && org.membershipFee > 0) {
      Alert.alert(
        'Complimentary Passes?',
        `This organization charges a membership fee. Importing gives these members complimentary passes without payment. Continue?`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Import as Complimentary', onPress: () => void performBulkCsvImport(true) },
        ],
      );
      return;
    }
    void performBulkCsvImport(false);
  };

  const performBulkCsvImport = async (confirmComp: boolean) => {
    if (!csvText.trim()) {
      Alert.alert('CSV Text Required', 'Please paste CSV rows (e.g., Name, Email, MemberID or custom columns).');
      return;
    }
    setIsImportingCsv(true);
    try {
      const lines = csvText.trim().split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      if (lines.length === 0) {
        Alert.alert('Empty CSV', 'No data found.');
        return;
      }

      // Helper function to split CSV line safely handling quotes
      const parseCsvLine = (line: string): string[] => {
        const result: string[] = [];
        let current = '';
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const char = line[i];
          if (char === '"') {
            inQuotes = !inQuotes;
          } else if (char === ',' && !inQuotes) {
            result.push(current.trim().replace(/^"|"$/g, ''));
            current = '';
          } else {
            current += char;
          }
        }
        result.push(current.trim().replace(/^"|"$/g, ''));
        return result;
      };

      const firstLineParts = parseCsvLine(lines[0]!);
      
      // Determine if the first line is a header
      const headerCandidates = firstLineParts.map((h) => h.toLowerCase());
      const hasHeader = headerCandidates.some((h) =>
        ['name', 'full name', 'fullname', 'first name', 'firstname', 'email', 'e-mail', 'id', 'member id', 'student id', 'index number', 'matric'].some(
          (k) => h.includes(k)
        )
      );

      let headers: string[] = [];
      let dataRowsStartIndex = 0;

      if (hasHeader) {
        headers = firstLineParts;
        dataRowsStartIndex = 1;
      } else {
        // Default positional headers if no header detected
        headers = ['Name', 'Email', 'Member ID'];
        dataRowsStartIndex = 0;
      }

      // Map headers to standard fields vs custom fields
      let nameIndex = -1;
      let emailIndex = -1;
      let idIndex = -1;
      const customFieldIndices: { index: number; key: string }[] = [];

      headers.forEach((hdr, idx) => {
        const norm = hdr.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (nameIndex === -1 && (norm.includes('name') || norm === 'member' || norm === 'student')) {
          nameIndex = idx;
        } else if (emailIndex === -1 && (norm.includes('email') || norm.includes('mail'))) {
          emailIndex = idx;
        } else if (idIndex === -1 && (norm.includes('id') || norm.includes('index') || norm.includes('matric') || norm.includes('number') || norm.includes('code'))) {
          idIndex = idx;
        } else {
          customFieldIndices.push({ index: idx, key: hdr });
        }
      });

      // Fallbacks if not auto-detected
      if (nameIndex === -1 && headers.length > 0) nameIndex = 0;
      if (emailIndex === -1 && headers.length > 1) emailIndex = 1;
      if (idIndex === -1 && headers.length > 2) idIndex = 2;

      const newMembers: OrgMember[] = [];
      let importedCount = 0;

      for (let i = dataRowsStartIndex; i < lines.length; i++) {
        const parts = parseCsvLine(lines[i]!);
        if (parts.length === 0 || !parts[nameIndex]?.trim()) continue;

        const mName = parts[nameIndex]!.trim();
        const mEmail = (emailIndex !== -1 && parts[emailIndex]?.trim())
          ? parts[emailIndex]!.trim()
          : `${mName.toLowerCase().replace(/[^a-z0-9]/g, '')}@nascard.app`;
        const mId = (idIndex !== -1 && parts[idIndex]?.trim())
          ? parts[idIndex]!.trim()
          : `M-${1000 + i}`;

        // Populate all custom / unmapped columns dynamically
        const customData: Record<string, string> = {
          'Member ID': mId,
        };

        // Link with org.customFields schemas if matched
        customFieldIndices.forEach(({ index, key }) => {
          if (parts[index] && parts[index]?.trim()) {
            customData[key] = parts[index]!.trim();
          }
        });

        // Also check if any org custom fields can be populated by header name
        if (org?.customFields) {
          org.customFields.forEach((cf) => {
            const matchHdr = headers.findIndex((h) => h.toLowerCase() === cf.label.toLowerCase() || h.toLowerCase() === cf.key.toLowerCase());
            if (matchHdr !== -1 && parts[matchHdr]) {
              customData[cf.label] = parts[matchHdr]!.trim();
              customData[cf.key] = parts[matchHdr]!.trim();
            }
          });
        }

        newMembers.push({
          id: `mem_csv_${Date.now()}_${i}`,
          orgId: org?.id || id || 'org',
          memberName: mName,
          memberEmail: mEmail,
          customFieldsData: customData,
          status: 'active',
          // No client-minted verificationToken: only the server issues
          // member credentials.
          joinedAt: new Date().toISOString(),
        });
        importedCount++;
      }

      if (importedCount > 0) {
        const targetOrgId = org?.id || id || 'org';
        // Server dedupes and returns the members it kept; only those are
        // shown/cached — the parsed CSV rows themselves never are.
        const serverMembers = await bulkAddOrgMembers(targetOrgId, newMembers, { confirmComp });
        const mergedById = new Map(members.map((m) => [m.id, m]));
        serverMembers.forEach((m) => mergedById.set(m.id, m));
        const mergedMembers = Array.from(mergedById.values());
        setMembers(mergedMembers);
        setMembersError(null);
        if (org) {
          setOrg({ ...org, activeMemberCount: mergedMembers.filter((m) => m.status === 'active').length });
        }
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        const joinLink = org?.inviteCode
          ? `nascard://org/join/${encodeURIComponent(org.inviteCode)}`
          : 'Ask the manager for the invite code';

        Alert.alert(
          'Smart Import Complete! 🎉',
          `The server accepted ${serverMembers.length} member records${serverMembers.length < importedCount ? ` (${importedCount - serverMembers.length} duplicate rows were skipped)` : ''}.\n\nDetected Fields: ${headers.join(', ')}\n\nMembers can claim their cards via the invite code or join link.\n\nJoin Link: ${joinLink}`,
          [
            {
              text: 'Copy Join Link',
              onPress: async () => {
                try {
                  const Clipboard = await import('expo-clipboard');
                  await Clipboard.setStringAsync(joinLink);
                  Alert.alert('Copied', 'Join link copied to your clipboard.');
                } catch {
                  Alert.alert('Copy Failed', `Copy was not available. The join link is: ${joinLink}`);
                }
              },
            },
            { text: 'Done', style: 'cancel' },
          ]
        );
        setShowCsvModal(false);
        setCsvText('');
      } else {
        Alert.alert('No Valid Rows', 'Could not parse any member rows. Please check your CSV data.');
      }
    } catch (e: any) {
      console.warn('Import error:', e);
      Alert.alert('Import Failed', e?.message || 'Failed to process CSV import. No passes were issued.');
    } finally {
      setIsImportingCsv(false);
    }
  };

  // Co-admins and ownership handover have no server endpoint yet. Changing
  // them only on this phone and announcing success would leave the real
  // organization unchanged, so refuse honestly until the server supports it.
  const handleAddCoAdmin = async () => {
    setShowCoAdminModal(false);
    Alert.alert(
      'Not Available Yet',
      'Adding a co-admin needs a server update before it can be done safely, so no co-admin was added.',
    );
  };

  const handleRemoveCoAdmin = (_emailToRemove: string) => {
    Alert.alert(
      'Not Available Yet',
      'Removing a co-admin needs a server update before it can be done safely, so nothing was changed.',
    );
  };

  const handleHandoverOwnership = async () => {
    setShowHandoverModal(false);
    Alert.alert(
      'Not Available Yet',
      'Transferring ownership needs a server update before it can be done safely, so ownership was not transferred.',
    );
  };

  const [showDbExportModal, setShowDbExportModal] = useState(false);
  const [dbExportFormat, setDbExportFormat] = useState<'csv' | 'json' | 'sql'>('sql');
  const [showPvcPrintModal, setShowPvcPrintModal] = useState(false);
  const [selectedMemberToPrint, setSelectedMemberToPrint] = useState<OrgMember | null>(null);

  const handleExportCSV = async () => {
    if (!org || members.length === 0) {
      Alert.alert('No Members', 'There are no member records to export.');
      return;
    }
    // Exports never carry verificationToken — it is a live credential.
    const headers = ['Member ID', 'Member Name', 'Email', 'Status', 'Joined Date', 'Expires Date'];
    const rows = members.map((m) => [
      `"${m.id}"`,
      `"${m.memberName}"`,
      `"${m.memberEmail || ''}"`,
      `"${m.status}"`,
      `"${new Date(m.joinedAt).toLocaleDateString()}"`,
      `"${m.expiresAt ? new Date(m.expiresAt).toLocaleDateString() : 'Permanent'}"`,
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    try {
      await Share.share({ message: csvContent, title: `${org.name}_Roster.csv` });
    } catch (e) {
      console.warn('CSV share error:', e);
    }
  };

  const handleExportJSON = async () => {
    if (!org || members.length === 0) return;
    const jsonContent = JSON.stringify(
      {
        organizationId: org.id,
        organizationName: org.name,
        exportedAt: new Date().toISOString(),
        totalMembers: members.length,
        members: members.map((m) => ({
          id: m.id,
          name: m.memberName,
          email: m.memberEmail || null,
          status: m.status,
          joinedAt: m.joinedAt,
          expiresAt: m.expiresAt || null,
          customFields: m.customFieldsData || {},
        })),
      },
      null,
      2,
    );
    try {
      await Share.share({ message: jsonContent, title: `${org.name}_Database_Schema.json` });
    } catch (e) {
      console.warn('JSON share error:', e);
    }
  };

  const handleExportSQL = async () => {
    if (!org || members.length === 0) return;
    const sqlHeader = `-- nascard School / Org Database Import Script\n-- Target: PostgreSQL / MySQL / SQLite\n-- Organization: ${org.name}\n-- Total Roster: ${members.length} records\n\n`;
    const sqlInserts = members
      .map(
        (m) =>
          `INSERT INTO members (id, org_id, member_name, email, status, joined_at) VALUES ('${m.id}', '${org.id}', '${m.memberName.replace(/'/g, "''")}', '${(m.memberEmail || '').replace(/'/g, "''")}', '${m.status}', '${m.joinedAt}');`,
      )
      .join('\n');
    const fullSql = sqlHeader + sqlInserts;
    try {
      await Share.share({ message: fullSql, title: `${org.name}_Roster_Import.sql` });
    } catch (e) {
      console.warn('SQL share error:', e);
    }
  };

  const [isRefreshing, setIsRefreshing] = useState(false);

  const loadDashboardData = React.useCallback(async (showRefreshingSpinner = false) => {
    if (!id) return;
    if (showRefreshingSpinner) setIsRefreshing(true);
    try {
      let baseOrg: Organization | null = null;
      try {
        baseOrg = await getOrgDetails(id);
      } catch {
        baseOrg = null;
      }
      if (baseOrg) {
        setOrg((prev) =>
          prev && prev.id === baseOrg!.id
            ? { ...baseOrg!, managerPin: prev.managerPin || baseOrg!.managerPin, inviteCode: baseOrg!.inviteCode || prev.inviteCode }
            : baseOrg,
        );
        setLoadFailed(false);
      } else if (!showRefreshingSpinner) {
        setLoadFailed(true);
      }

      // Manager-authenticated data: the members endpoint returns the
      // manager DTO (balance/gross/net/inviteExpiresAt) plus roster
      // stats when the manager PIN and/or signed-in manager JWT is
      // presented. Balances are taken from THIS response only — the
      // public DTO above omits them and must not render as GH₵0.
      const pin =
        (baseOrg as any)?.managerPin ||
        managedOrgs.find((o) => o.id === id)?.managerPin;
      const apiBase = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(/\/+$/, '');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      try {
        const resp = await fetch(
          `${apiBase}/api/organizations/${encodeURIComponent(id)}/members`,
          {
            headers: {
              ...(pin ? { 'x-manager-pin': pin } : {}),
              ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
            },
            signal: controller.signal,
          },
        );
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          throw new Error(
            data?.error ||
              'Manager data could not be loaded. Sign in as the manager (or use a device with the manager PIN saved) and refresh.',
          );
        }
        if (Array.isArray(data?.members)) {
          setMembers(data.members);
          setMembersError(null);
        }
        const parsed = parseManagerDashboard(data);
        if (parsed) {
          setDashboard(parsed);
          setDashboardError(null);
          if (parsed.withdrawalsEnabled !== null) {
            setWithdrawalsEnabled(parsed.withdrawalsEnabled);
          }
          if (data?.organization) {
            setOrg((prev) =>
              prev
                ? {
                    ...prev,
                    ...data.organization,
                    managerPin: prev.managerPin || pin,
                    inviteCode: data.organization.inviteCode || prev.inviteCode,
                  }
                : data.organization,
            );
          }
        } else {
          setDashboardError('The server did not return manager figures for this organization.');
        }
      } catch (e: any) {
        const msg =
          e?.name === 'AbortError'
            ? 'The nascard server took too long to respond (it can take up to a minute to wake up).'
            : e?.message || 'The member roster could not be loaded from the server.';
        // Keep any list/figures on screen but label them possibly stale.
        setMembersError(msg);
        setDashboardError(msg);
        if (showRefreshingSpinner) Alert.alert('Dashboard Not Refreshed', msg);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.warn('[Org Dashboard] Refresh error:', err);
      if (!showRefreshingSpinner) setLoadFailed(true);
    } finally {
      setIsLoading(false);
      if (showRefreshingSpinner) setIsRefreshing(false);
    }
  }, [id, getOrgDetails, managedOrgs, session?.access_token]);

  // Initial load
  useEffect(() => {
    setIsLoading(true);
    loadDashboardData(false);
  }, [loadDashboardData]);

  // Real-time automatic background polling every 12 seconds
  useEffect(() => {
    if (!id) return;
    const interval = setInterval(() => {
      loadDashboardData(false);
    }, 12000);
    return () => clearInterval(interval);
  }, [id, loadDashboardData]);

  const handleShareInvite = async () => {
    if (!org) return;
    if (!org.inviteCode) {
      Alert.alert(
        'Invite Code Unavailable',
        'This device does not have the invite code (it is only shown to the signed-in manager). Sign in as the manager and refresh, then share again.',
      );
      return;
    }
    const inviteLink = `nascard://org/join/${encodeURIComponent(org.inviteCode)}`;
    const expiryNote = dashboard?.inviteExpiresAt
      ? `\nThis invite expires on ${new Date(dashboard.inviteExpiresAt).toLocaleDateString()}.`
      : '';
    const msg = `Join ${org.name} on nascard to claim your digital pass! Invite Code: ${org.inviteCode}\nLink: ${inviteLink}${expiryNote}`;
    try {
      await Share.share({ message: msg });
    } catch (e) {
      console.warn('Share error:', e);
    }
  };

  // Individual revoke: DELETE /organizations/:id/members/:memberId with
  // manager authorization (OrgContext sends PIN header and/or JWT).
  // Roster state only changes after the server confirms.
  const handleRevoke = (member: OrgMember) => {
    if (!org || memberDecisionBusyId) return;
    Alert.alert(
      'Revoke Pass?',
      `Revoke ${member.memberName}'s pass? Their QR code will stop working at check-in immediately.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Revoke Pass',
          style: 'destructive',
          onPress: async () => {
            setMemberDecisionBusyId(member.id);
            try {
              await revokeMember(org.id, member.id);
              setMembers((prev) =>
                prev.map((m) => (m.id === member.id ? { ...m, status: 'revoked' as const } : m)),
              );
              await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              Alert.alert('Pass Revoked', `${member.memberName}'s pass has been revoked and will no longer verify.`);
            } catch (e: any) {
              Alert.alert('Revoke Failed', e?.message || 'The server did not revoke this member, so their pass is still active.');
            } finally {
              setMemberDecisionBusyId(null);
            }
          },
        },
      ],
    );
  };

  const handleMemberDecision = (member: OrgMember, decision: 'approve' | 'reject') => {
    if (!org || memberDecisionBusyId) return;
    const run = async () => {
      setMemberDecisionBusyId(member.id);
      try {
        const updated =
          decision === 'approve'
            ? await approveMember(org.id, member.id)
            : await rejectMember(org.id, member.id);
        setMembers((prev) =>
          prev.map((m) =>
            m.id === member.id
              ? {
                  ...m,
                  ...(updated ?? {}),
                  status: updated?.status ?? (decision === 'approve' ? ('active' as const) : ('rejected' as const)),
                }
              : m,
          ),
        );
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        Alert.alert(
          decision === 'approve' ? 'Member Approved' : 'Application Rejected',
          decision === 'approve'
            ? `${member.memberName} is now an active member and their pass has been issued.`
            : `${member.memberName}'s application was rejected. No pass was issued.`,
        );
        void loadDashboardData(false);
      } catch (e: any) {
        Alert.alert(
          decision === 'approve' ? 'Approval Failed' : 'Rejection Failed',
          e?.message || 'The server did not record this decision, so the application is unchanged.',
        );
      } finally {
        setMemberDecisionBusyId(null);
      }
    };
    if (decision === 'reject') {
      Alert.alert(
        'Reject Application?',
        `Reject ${member.memberName}'s application to join ${org.name}? No pass will be issued.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Reject', style: 'destructive', onPress: () => void run() },
        ],
      );
      return;
    }
    void run();
  };

  const handleToggleJoinApproval = async (next: boolean) => {
    if (!org || approvalToggleBusy) return;
    setApprovalToggleBusy(true);
    try {
      const updated = await updateOrgSettings(org.id, { joinApprovalRequired: next });
      setOrg((prev) =>
        prev
          ? {
              ...prev,
              ...(updated ?? {}),
              joinApprovalRequired: updated?.joinApprovalRequired ?? next,
              managerPin: prev.managerPin,
              inviteCode: updated?.inviteCode || prev.inviteCode,
            }
          : prev,
      );
      Alert.alert(
        next ? 'Approval Required' : 'Approval Off',
        next
          ? 'New members (free or paid) will wait for your approval before a pass is issued.'
          : 'New members will receive their pass immediately after joining or paying.',
      );
    } catch (e: any) {
      Alert.alert('Setting Not Saved', e?.message || 'The setting is unchanged. Please try again.');
    } finally {
      setApprovalToggleBusy(false);
    }
  };

  const handleRequestVerification = async () => {
    if (!org || verificationBusy) return;
    setVerificationBusy(true);
    try {
      const updated = await requestOrgVerification(org.id);
      setOrg((prev) =>
        prev
          ? {
              ...prev,
              ...(updated ?? {}),
              verificationStatus: updated?.verificationStatus ?? 'pending',
              managerPin: prev.managerPin,
              inviteCode: updated?.inviteCode || prev.inviteCode,
            }
          : prev,
      );
      Alert.alert(
        'Verification Requested',
        'Your request was sent. This organization stays shown as unverified until nascard approves it.',
      );
    } catch (e: any) {
      Alert.alert('Request Not Sent', e?.message || 'This organization is still unverified. Please try again.');
    } finally {
      setVerificationBusy(false);
    }
  };

  const handleCreateStaffCode = async () => {
    if (!org || staffCodeBusy) return;
    if (!staffLabel.trim()) {
      Alert.alert('Label Required', 'Give the scanner code a label, e.g. "Front gate" or "Ama — entrance".');
      return;
    }
    setStaffCodeBusy(true);
    try {
      const created = await createStaffCode(org.id, { role: 'scanner', label: staffLabel.trim() });
      setNewStaffCode({ code: created.code, label: created.label || staffLabel.trim() });
      setStaffLabel('');
    } catch (e: any) {
      Alert.alert('Code Not Created', e?.message || 'No usable staff code was created. Please try again.');
    } finally {
      setStaffCodeBusy(false);
    }
  };

  const handleProcessWithdrawal = async () => {
    if (!org) return;
    const currency = org.currency || getCurrencyCode(org.country);
    const region = org.withdrawalRegion || getWithdrawalRegion(org.country);

    // Withdrawals-disabled is surfaced before any PIN entry/submit.
    if (withdrawalsEnabled === false) {
      Alert.alert(
        'Withdrawals Disabled',
        'Withdrawals are currently disabled on the server, so no payout request was submitted and no money was moved.',
      );
      return;
    }
    if (region === 'manual') {
      Alert.alert(
        'Payouts Not Available Yet',
        'Withdrawals are not available for this region yet, so no payout request was submitted and no money was moved.',
      );
      return;
    }
    // Balance must come from manager-authenticated data, not public DTO.
    const available = dashboard?.netBalance;
    if (available === null || available === undefined) {
      Alert.alert(
        'Balance Unavailable',
        'Your manager balance has not loaded yet, so no payout was submitted. Refresh the dashboard as the manager and try again.',
      );
      return;
    }
    const amt = Number(withdrawAmount);
    if (!amt || amt <= 0) {
      Alert.alert('Invalid Amount', 'Please enter a valid withdrawal amount.');
      return;
    }
    if (amt > available) {
      Alert.alert('Insufficient Balance', `You can only withdraw up to ${formatAmount(available, currency)}.`);
      return;
    }
    const rawNum = accountNumber.replace(/[\s\-\+]/g, '');
    if (rawNum.length < 9 || rawNum.length > 15) {
      Alert.alert(
        'Invalid Phone / Account Number',
        region === 'gh' && payoutMethod === 'momo'
          ? 'Please enter a valid Mobile Money phone number (e.g. 0241234567 or +233241234567).'
          : 'Please enter a valid account number.',
      );
      return;
    }
    if (!managerPinInput.trim()) {
      Alert.alert('Security PIN Required', 'Enter your manager PIN to request a withdrawal.');
      return;
    }
    if (org.managerPin && managerPinInput.trim() !== org.managerPin) {
      Alert.alert('Incorrect PIN', 'The manager PIN you entered is incorrect.');
      return;
    }

    // Idempotency key: stable across retries of the same request
    // (same amount/destination), regenerated when the request changes,
    // so a retry after a network failure cannot double-pay.
    const fingerprint = [amt, selectedProvider.code, accountNumber.trim()].join('|');
    if (!withdrawIdempotencyRef.current || withdrawIdempotencyRef.current.fingerprint !== fingerprint) {
      withdrawIdempotencyRef.current = {
        key: `wd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`,
        fingerprint,
      };
    }
    const idempotencyKey = withdrawIdempotencyRef.current.key;

    setIsSubmittingPayout(true);
    try {
      const apiBase = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(/\/+$/, '');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      let resp: Response;
      try {
        resp = await fetch(`${apiBase}/api/organizations/${encodeURIComponent(org.id)}/withdraw`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-manager-pin': managerPinInput.trim(),
            'Idempotency-Key': idempotencyKey,
            ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
          },
          signal: controller.signal,
          body: JSON.stringify({
            amount: amt,
            bankCode: selectedProvider.code,
            bankName: selectedProvider.name,
            accountNumber: accountNumber.trim(),
            accountName: accountName.trim() || org.managerName,
            managerPin: managerPinInput.trim(),
            idempotencyKey,
          }),
        });
      } finally {
        clearTimeout(timer);
      }
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        const code = String(data?.code || '').toUpperCase();
        const message = data?.error || 'Withdrawal request failed. No money was moved; please try again.';
        if (code === 'WITHDRAWALS_DISABLED' || /withdrawals are disabled/i.test(message)) {
          // Learn the disabled state so the UI shows it upfront from
          // now on, and clear the PIN that was just entered.
          setWithdrawalsEnabled(false);
          setManagerPinInput('');
          Alert.alert('Withdrawals Disabled', 'Withdrawals are currently disabled on the server. No money was moved.');
          return;
        }
        throw new Error(message);
      }
      if (data?.organization) {
        setOrg((prev) => (prev ? { ...prev, ...data.organization, managerPin: prev.managerPin } : data.organization));
        const parsed = parseManagerDashboard(data);
        if (parsed) setDashboard(parsed);
      }
      withdrawIdempotencyRef.current = null;
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setShowWithdrawModal(false);
      setWithdrawAmount('');
      setAccountNumber('');
      setAccountName('');
      setManagerPinInput('');
      Alert.alert(
        'Payout Requested! 💸',
        `${formatAmount(amt, currency)} withdrawal to ${selectedProvider.name} (${accountNumber.trim()}) has been submitted.`,
      );
    } catch (e: any) {
      Alert.alert(
        'Payout Failed',
        e?.name === 'AbortError'
          ? 'The server took too long to respond. The request may or may not have been received — retrying with the same details is safe (same idempotency key) and will not double-pay.'
          : e?.message || 'Failed to process payout. Please try again.',
      );
    } finally {
      setIsSubmittingPayout(false);
    }
  };

  // Bulk expire/revoke have no server endpoint yet: honest
  // 'not available yet', never a local-only fake success.
  const handleBulkExpire = () => {
    Alert.alert(
      'Not Available Yet',
      'Expiring all passes at once needs a server update before it can be done safely, so no passes were expired.',
    );
  };

  const handleBulkRevoke = () => {
    Alert.alert(
      'Not Available Yet',
      'Revoking all passes at once needs a server update before it can be done safely, so no passes were revoked.',
    );
  };

  const orgApiPost = async (
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<any> => {
    const apiBase = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const resp = await fetch(`${apiBase}/api/organizations/${encodeURIComponent(org?.id ?? '')}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        throw new Error(data?.error || data?.message || `The server refused this request (${resp.status}). Nothing was changed.`);
      }
      return data;
    } catch (e: any) {
      if (e?.name === 'AbortError') {
        throw new Error('The nascard server took too long to respond (it can take up to a minute to wake up). Nothing was changed — please try again.');
      }
      throw e instanceof Error ? e : new Error('Could not reach the nascard server. Nothing was changed.');
    } finally {
      clearTimeout(timer);
    }
  };

  const openPinReset = () => {
    setPinResetStep('request');
    setPinResetEmail(org?.managerEmail || '');
    setPinResetCode('');
    setPinResetNewPin('');
    setPinResetConfirmPin('');
    setPinResetError(null);
    setPinResetNotice(null);
    setShowPinResetModal(true);
  };

  const closePinReset = () => {
    if (pinResetBusy) return;
    setShowPinResetModal(false);
    setPinResetCode('');
    setPinResetNewPin('');
    setPinResetConfirmPin('');
    setPinResetError(null);
    setPinResetNotice(null);
  };

  const handleRequestPinReset = async () => {
    const email = pinResetEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setPinResetError('Enter the manager email address for this organization.');
      return;
    }
    setPinResetBusy(true);
    setPinResetError(null);
    try {
      // Server emails a one-time code to the manager email if it matches.
      // The app never receives or displays the code.
      await orgApiPost('/manager-pin/reset-request', { email });
      setPinResetStep('confirm');
      setPinResetNotice(
        'If that email is the manager email for this organization, a reset code has been sent to it. Enter the code below — it is never shown in this app.',
      );
    } catch (e: any) {
      setPinResetError(e?.message || 'The reset code could not be requested. Your PIN was not changed.');
    } finally {
      setPinResetBusy(false);
    }
  };

  const handleConfirmPinReset = async () => {
    const email = pinResetEmail.trim();
    const code = pinResetCode.trim();
    const newPin = pinResetNewPin.trim();
    if (!code) {
      setPinResetError('Enter the code that was emailed to the manager.');
      return;
    }
    if (!/^\d{6,8}$/.test(newPin)) {
      setPinResetError('Choose a new PIN of 6 to 8 digits.');
      return;
    }
    if (newPin !== pinResetConfirmPin.trim()) {
      setPinResetError('The new PINs do not match.');
      return;
    }
    setPinResetBusy(true);
    setPinResetError(null);
    try {
      await orgApiPost('/manager-pin/reset-confirm', { email, code, newPin });
      // Keep this screen's copy current so PIN-gated actions here use the
      // new PIN. (OrgContext's stored copy still needs a refresh — see
      // phase-2 notes; the server is the authority either way.)
      setOrg((prev) => (prev ? { ...prev, managerPin: newPin } : prev));
      await resetManagerPin(String(id), newPin).catch(() => {});
      setShowPinResetModal(false);
      setPinResetCode('');
      setPinResetNewPin('');
      setPinResetConfirmPin('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Alert.alert(
        'PIN Reset',
        'Your manager PIN has been changed. Use the new PIN from now on. For security, the account ownership link was cleared — sign in as the manager and claim ownership again.',
      );
    } catch (e: any) {
      setPinResetError(e?.message || 'The PIN could not be reset. Your current PIN is unchanged.');
    } finally {
      setPinResetBusy(false);
    }
  };

  const handleClaimOwnership = async () => {
    if (!org || claimBusy) return;
    if (!session?.access_token) {
      Alert.alert(
        'Sign In Required',
        'Sign in with the manager email first, then come back here to claim ownership of this organization.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Sign In', onPress: () => router.push('/auth' as any) },
        ],
      );
      return;
    }
    // Claim requires the signed-in email to be the manager email. Legacy
    // PIN claims are rejected by the server, so no PIN is sent.
    const signedInEmail = user?.email?.trim().toLowerCase();
    if (signedInEmail && org.managerEmail && signedInEmail !== org.managerEmail.trim().toLowerCase()) {
      Alert.alert(
        'Wrong Account',
        `You are signed in as ${user?.email}, but this organization's manager email is ${org.managerEmail}. Sign in with the manager account to claim ownership. Nothing was changed.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Sign In', onPress: () => router.push('/auth' as any) },
        ],
      );
      return;
    }
    setClaimBusy(true);
    try {
      const data = await orgApiPost(
        '/claim-ownership',
        {},
        { Authorization: `Bearer ${session.access_token}` },
      );
      // The server auto-rotates the manager PIN on claim and returns the
      // new one exactly once — store it on this device immediately.
      const newPin: string | undefined = data?.managerPin;
      if (newPin) {
        await resetManagerPin(org.id, newPin).catch(() => {});
      }
      setOrg((prev) =>
        prev
          ? {
              ...prev,
              ...(data?.organization || {}),
              managerPin: newPin || prev.managerPin,
              inviteCode: data?.organization?.inviteCode || prev.inviteCode,
              payoutBankDetails: data?.organization?.payoutBankDetails || prev.payoutBankDetails,
            }
          : prev,
      );
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Alert.alert(
        'Ownership Claimed',
        newPin
          ? `"${org.name}" is now linked to your signed-in account.\n\nYour manager PIN was rotated for security. New manager PIN: ${newPin}\nSave it now — it is shown only once and the old PIN no longer works.`
          : `"${org.name}" is now linked to your signed-in account.`,
      );
    } catch (e: any) {
      Alert.alert('Claim Failed', e?.message || 'Ownership was not claimed. Nothing was changed.');
    } finally {
      setClaimBusy(false);
    }
  };

  const handleRotateInvite = () => {
    if (!org || rotateBusy) return;
    Alert.alert(
      'Rotate Invite Code?',
      'A new invite code and join link will be created. The current code and every link/QR poster using it will stop working immediately.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Rotate Code',
          style: 'destructive',
          onPress: async () => {
            setRotateBusy(true);
            try {
              const updated = await rotateInviteCode(org.id);
              setOrg((prev) =>
                prev
                  ? { ...prev, ...updated, managerPin: prev.managerPin || updated.managerPin }
                  : updated,
              );
              const rotatedExpiry = (updated as any)?.inviteExpiresAt;
              if (rotatedExpiry !== undefined) {
                setDashboard((prev) =>
                  prev ? { ...prev, inviteExpiresAt: rotatedExpiry ? String(rotatedExpiry) : null } : prev,
                );
              }
              await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              Alert.alert(
                'Invite Code Rotated',
                `New invite code: ${updated.inviteCode}${rotatedExpiry ? `\nExpires: ${new Date(rotatedExpiry).toLocaleDateString()}` : ''}\nShare the new join link/QR poster — the old one no longer works.`,
              );
            } catch (e: any) {
              Alert.alert('Rotate Failed', e?.message || 'The invite code was not rotated.');
            } finally {
              setRotateBusy(false);
            }
          },
        },
      ],
    );
  };

  // Deleting an organization has no server endpoint yet.
  const handleDeleteOrg = async () => {
    setShowDeleteOrgModal(false);
    Alert.alert(
      'Not Available Yet',
      'Deleting an organization needs a server update before it can be done safely, so nothing was deleted.',
    );
  };

  const handleUpgrade = async (targetTier: 'pro' | 'enterprise') => {
    if (!org) return;
    if (!org.managerEmail) {
      Alert.alert('Manager Email Required', 'This organization has no manager email for payment receipts, so the upgrade was not started.');
      return;
    }
    if (!org.managerPin && !session?.access_token) {
      Alert.alert(
        'Manager Sign-In Required',
        'Upgrading requires manager authorization: sign in as the manager (or use a device with the manager PIN saved), then try again. You have not been charged.',
      );
      return;
    }
    setIsUpgrading(true);
    try {
      // Server price table: Pro GH₵149/mo or GH₵1,430/yr;
      // Enterprise GH₵499/mo or GH₵4,790/yr.
      const amountGhs = targetTier === 'pro'
        ? (upgradeBillingCycle === 'monthly' ? 149 : 1430)
        : (upgradeBillingCycle === 'monthly' ? 499 : 4790);

      const apiBase = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(/\/+$/, '');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      let data: any = null;
      try {
        const resp = await fetch(`${apiBase}/api/paystack/org-checkout`, {
          method: 'POST',
          // Manager auth: PIN header and/or signed-in JWT; email must be
          // the manager email (sent below).
          headers: {
            'Content-Type': 'application/json',
            ...(org.managerPin ? { 'x-manager-pin': org.managerPin } : {}),
            ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
          },
          signal: controller.signal,
          body: JSON.stringify({
            email: org.managerEmail,
            orgId: org.id,
            tier: targetTier,
            billingCycle: upgradeBillingCycle,
            amount: amountGhs,
          }),
        });
        data = await resp.json().catch(() => null);
        if (!resp.ok) {
          throw new Error(data?.error || 'Checkout could not be started.');
        }
      } catch (e: any) {
        throw new Error(
          e?.name === 'AbortError'
            ? 'The payment server took too long to respond (it can take up to a minute to wake up). You have not been charged; please try again.'
            : e?.message || 'Checkout could not be started. You have not been charged.',
        );
      } finally {
        clearTimeout(timer);
      }

      if (!data?.authorizationUrl || !data?.reference) {
        throw new Error('Checkout did not return a payment link. You have not been charged; please try again.');
      }

      setShowUpgradeModal(false);
      // Tier changes only after the payment screen verifies with the
      // server — never optimistically here.
      router.push({
        pathname: '/org/payment',
        params: {
          authorizationUrl: data.authorizationUrl,
          orgId: `org_plan_${org.id}`,
          orgTier: targetTier,
          billingCycle: upgradeBillingCycle,
          reference: data.reference,
          memberName: `${org.name} (${targetTier.toUpperCase()} ${upgradeBillingCycle.toUpperCase()} Tier)`,
          memberEmail: org.managerEmail,
        },
      } as any);
    } catch (e: any) {
      Alert.alert('Upgrade Not Started', e?.message || 'Upgrade failed. You have not been charged.');
    } finally {
      setIsUpgrading(false);
    }
  };

  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  if (isLoading || !org) {
    return (
      <View style={[styles.root, styles.center, { backgroundColor: colors.background, paddingHorizontal: 32 }]}>
        {loadFailed && !isLoading ? (
          <>
            <Ionicons name="alert-circle-outline" size={40} color={colors.primary} />
            <Text style={[styles.loadingText, { color: colors.foreground, textAlign: 'center' }]}>
              Could not load this organization
            </Text>
            <Text style={{ color: colors.mutedForeground, textAlign: 'center' }}>
              It may not exist, or the server could not be reached (it can take up to a minute to
              wake up).
            </Text>
            <TouchableOpacity
              onPress={() => { setIsLoading(true); setLoadFailed(false); loadDashboardData(false); }}
              accessibilityLabel="Try loading the dashboard again"
              accessibilityRole="button"
              style={{ backgroundColor: colors.primary, paddingHorizontal: 24, paddingVertical: 12, borderRadius: 12 }}
            >
              <Text style={{ color: colors.primaryForeground, fontFamily: 'Inter_700Bold' }}>Try Again</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => router.back()} accessibilityLabel="Go back" accessibilityRole="button">
              <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}>Go Back</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={[styles.loadingText, { color: colors.foreground }]}>Loading Dashboard...</Text>
            <Text style={{ color: colors.mutedForeground, textAlign: 'center' }}>
              This can take up to a minute while the server wakes up.
            </Text>
          </>
        )}
      </View>
    );
  }

  const primaryColor = org.primaryColor || colors.primary;
  // Financial figures come from manager-authenticated dashboard data
  // only. Null = not loaded / not authorized -> shown as '—'.
  const gross = dashboard?.gross ?? null;
  const platformCut = dashboard?.platformFee ?? null;
  const netBalance = dashboard?.netBalance ?? null;
  const totalWithdrawn = dashboard?.totalWithdrawn ?? null;
  const activeMemberCount =
    dashboard?.activeMemberCount ?? members.filter((m) => m.status === 'active').length;
  const inviteExpiresAt = dashboard?.inviteExpiresAt;
  const inviteExpiryDate = inviteExpiresAt ? new Date(inviteExpiresAt) : null;
  const inviteExpired = Boolean(inviteExpiryDate && inviteExpiryDate.getTime() < Date.now());
  const orgCurrency = org.currency || getCurrencyCode(org.country);
  const money = (v: number | null) => (v === null ? '—' : formatAmount(v, orgCurrency));
  const pendingMembers = members.filter((m) => m.status === 'pending');
  const isOrgVerified = org.verificationStatus === 'verified';
  const orgRegion = org.withdrawalRegion || getWithdrawalRegion(org.country);
  const hasMomoOption = orgRegion === 'gh';
  const currentProviders = getProvidersForRegion(orgRegion, payoutMethod);

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      {/* Top Bar */}
      <View style={[styles.topBar, { paddingTop: topPad + 8, borderColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} accessibilityLabel="Go back" accessibilityRole="button">
          <Ionicons name="arrow-back" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.topTitle, { color: colors.foreground }]} numberOfLines={1}>
          {org.name} Dashboard
        </Text>
        <TouchableOpacity onPress={handleShareInvite} style={styles.shareHeaderBtn} accessibilityLabel="Share invite" accessibilityRole="button">
          <Ionicons name="share-social-outline" size={22} color={colors.primary} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 40 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={() => loadDashboardData(true)}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        {/* Org Banner Card */}
        <View style={[styles.dashboardBanner, { backgroundColor: primaryColor }]}>
          <View style={styles.dashboardBannerHeader}>
            <View>
              <Text style={styles.dashBannerTag}>{org.category.toUpperCase()}</Text>
              <Text style={styles.dashBannerName}>{org.name}</Text>
              <Text style={styles.dashBannerLoc}>
                <Ionicons name="location-outline" size={12} color="rgba(255,255,255,0.8)" />{' '}
                {org.location || 'Digital Pass'}
              </Text>
            </View>
            <View style={styles.inviteBadgeBox}>
              <Text style={styles.inviteBadgeTitle}>INVITE CODE</Text>
              <Text style={styles.inviteBadgeCode}>{org.inviteCode || '—'}</Text>
            </View>
          </View>

          {/* Quick Actions Row */}
          <View style={styles.bannerActions}>
            <TouchableOpacity
              style={[styles.bannerActionBtn, { backgroundColor: 'rgba(255,255,255,0.2)' }]}
              onPress={() => setShowPosterModal(!showPosterModal)}
            >
              <Ionicons name="qr-code" size={16} color="#FFFFFF" />
              <Text style={styles.bannerActionText}>Front Desk QR Poster</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.bannerActionBtn, { backgroundColor: 'rgba(255,255,255,0.2)' }]}
              onPress={() => router.push({ pathname: '/org/scan-verify', params: { orgId: org.id } } as any)}
            >
              <Ionicons name="scan" size={16} color="#FFFFFF" />
              <Text style={styles.bannerActionText}>Check-in Scanner</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.bannerActionBtn, { backgroundColor: 'rgba(255,255,255,0.2)', opacity: rotateBusy ? 0.6 : 1 }]}
              onPress={handleRotateInvite}
              disabled={rotateBusy}
              accessibilityLabel="Rotate invite code"
              accessibilityRole="button"
            >
              <Ionicons name="refresh" size={16} color="#FFFFFF" />
              <Text style={styles.bannerActionText}>{rotateBusy ? 'Rotating…' : 'Rotate Invite Code'}</Text>
            </TouchableOpacity>
          </View>

          {/* Invite expiry (manager data) */}
          <Text style={{ color: 'rgba(255,255,255,0.9)', fontSize: 12, fontFamily: 'Inter_500Medium', lineHeight: 17 }}>
            {inviteExpiryDate
              ? inviteExpired
                ? `⚠️ This invite expired on ${inviteExpiryDate.toLocaleDateString()} — rotate the invite code to issue a new one. Old links/QR posters no longer work.`
                : `Invite expires on ${inviteExpiryDate.toLocaleDateString()}. Rotate the code any time to invalidate old links/QR posters immediately.`
              : dashboard && inviteExpiresAt === null
                ? '⚠️ Legacy invite with no expiry date — rotate the invite code to set an expiry and invalidate old links/QR posters.'
                : 'Invite expiry will show here once manager data loads. Rotate the code any time to invalidate old links/QR posters.'}
          </Text>
        </View>

        {/* ── Organization Quota & Upgrade Card ── */}
        <View style={[styles.tierQuotnascard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.tierQuotaRow}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Text style={[styles.tierQuotaTitle, { color: colors.foreground }]}>
                    {(org.tier || 'starter').toUpperCase()} TIER PLAN
                  </Text>
                  <View style={{ backgroundColor: (org.tier || 'starter') === 'starter' ? '#10B98122' : '#3B82F622', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 }}>
                    <Text style={{ fontSize: 9, fontFamily: 'Inter_700Bold', color: (org.tier || 'starter') === 'starter' ? '#10B981' : '#3B82F6' }}>
                      {(org.tier || 'starter') === 'starter' ? 'FREE' : 'PRO'}
                    </Text>
                  </View>
                </View>
                <Text style={[styles.tierQuotaSub, { color: colors.mutedForeground, marginTop: 2 }]}>
                  {activeMemberCount} active members of {org.memberLimit || 25} slots
                  {members.length !== activeMemberCount ? ` · ${members.length} total on roster` : ''}
                </Text>
              </View>
              {(org.tier || 'starter') === 'enterprise' ? (
                <View style={[styles.upgradeBtn, { backgroundColor: '#8B5CF622', borderColor: '#8B5CF6', borderWidth: 1 }]}>
                  <Ionicons name="shield-checkmark" size={16} color="#8B5CF6" />
                  <Text style={[styles.upgradeBtnText, { color: '#8B5CF6' }]}>Enterprise Active</Text>
                </View>
              ) : (
                <TouchableOpacity
                  style={[styles.upgradeBtn, { backgroundColor: colors.primary }]}
                  onPress={() => setShowUpgradeModal(true)}
                  activeOpacity={0.85}
                >
                  <Ionicons name="arrow-up-circle-outline" size={16} color={colors.primaryForeground} />
                  <Text style={[styles.upgradeBtnText, { color: colors.primaryForeground }]}>Upgrade Tier</Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Member usage progress bar */}
            <View style={[styles.progressBarBg, { backgroundColor: colors.border }]}>
              <View
                style={[
                  styles.progressBarFill,
                  {
                    backgroundColor: (activeMemberCount / (org.memberLimit || 25)) >= 0.8 ? '#EF4444' : colors.primary,
                    width: `${Math.min(100, Math.round((activeMemberCount / (org.memberLimit || 25)) * 100))}%`,
                  },
                ]}
              />
            </View>
          </View>

          {/* Financial & Revenue Ledger */}
          <View style={[styles.ledgerCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.ledgerHeader}>
              <View style={styles.ledgerTitleBox}>
                <Ionicons name="wallet-outline" size={20} color={colors.primary} />
                <Text style={[styles.ledgerTitle, { color: colors.foreground }]}>Financial & Payout Ledger</Text>
              </View>
              <View style={[styles.feeCutTag, { backgroundColor: colors.primary + '15' }]}>
                <Text style={[styles.feeCutText, { color: colors.primary }]}>3% Dev Commission</Text>
              </View>
            </View>

            {/* Net Available Highlight */}
            <View style={[styles.balanceBanner, { backgroundColor: primaryColor + '10', borderColor: primaryColor + '30' }]}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.balanceSubLabel, { color: colors.mutedForeground }]}>Available Net Balance</Text>
                <Text style={[styles.balanceBigText, { color: colors.primary }]}>
                  {money(netBalance)}
                </Text>
                {netBalance === null ? (
                  <Text style={{ color: colors.mutedForeground, fontSize: 11, fontFamily: 'Inter_400Regular', marginTop: 2 }}>
                    Manager balance not loaded yet — refresh as the signed-in manager.
                  </Text>
                ) : null}
              </View>
              <TouchableOpacity
                style={[
                  styles.withdrawActionBtn,
                  {
                    backgroundColor: colors.primary,
                    opacity:
                      withdrawalsEnabled === false || netBalance === null || netBalance <= 0 ? 0.55 : 1,
                  },
                ]}
                onPress={() => setShowWithdrawModal(true)}
                disabled={withdrawalsEnabled === false || netBalance === null || netBalance <= 0}
                accessibilityLabel={
                  withdrawalsEnabled === false
                    ? 'Payouts disabled on the server'
                    : netBalance === null
                      ? 'Payout unavailable until manager balance loads'
                      : 'Request payout'
                }
                accessibilityRole="button"
                accessibilityState={{
                  disabled: withdrawalsEnabled === false || netBalance === null || netBalance <= 0,
                }}
              >
                <Ionicons name="cash-outline" size={16} color={colors.primaryForeground} />
                <Text style={[styles.withdrawActionText, { color: colors.primaryForeground }]}>
                  {withdrawalsEnabled === false
                    ? 'Payouts Disabled'
                    : netBalance === null
                      ? 'Balance Unavailable'
                      : netBalance > 0
                        ? `Payout (${getRegionLabel(orgRegion)})`
                        : 'No Funds'}
                </Text>
              </TouchableOpacity>
            </View>

            {withdrawalsEnabled === false ? (
              <View style={{ backgroundColor: '#F59E0B18', borderColor: '#F59E0B40', borderWidth: 1, borderRadius: 12, padding: 12 }}>
                <Text style={{ color: '#F59E0B', fontSize: 13, fontFamily: 'Inter_700Bold' }}>
                  Withdrawals are currently disabled on the server.
                </Text>
                <Text style={{ color: colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 2, lineHeight: 17 }}>
                  Your balance above is real and stays in the organization account, but no
                  payout can be submitted until withdrawals are enabled. No money has been moved.
                </Text>
              </View>
            ) : dashboard && withdrawalsEnabled === null ? (
              <Text style={{ color: colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_400Regular', lineHeight: 17 }}>
                Payout availability is confirmed by the server when you submit — if
                withdrawals are disabled you will be told before any money moves, and
                this screen will then show payouts as disabled.
              </Text>
            ) : dashboardError && !dashboard ? (
              <View style={{ backgroundColor: '#EF444418', borderColor: '#EF444440', borderWidth: 1, borderRadius: 12, padding: 12 }}>
                <Text style={{ color: '#EF4444', fontSize: 13, fontFamily: 'Inter_600SemiBold' }}>
                  Manager figures could not be loaded, so balances are hidden rather than shown as GH₵0.
                </Text>
                <Text style={{ color: colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 2 }}>
                  {dashboardError}
                </Text>
              </View>
            ) : null}

            {/* 3 Grid Financial Breakdowns */}
            <View style={styles.ledgerGrid}>
              <View style={[styles.gridBox, { backgroundColor: colors.secondary }]}>
                <Text style={[styles.gridLabel, { color: colors.mutedForeground }]}>Gross Collected</Text>
                <Text style={[styles.gridVal, { color: colors.foreground }]}>
                  {money(gross)}
                </Text>
              </View>

              <View style={[styles.gridBox, { backgroundColor: colors.secondary }]}>
                <Text style={[styles.gridLabel, { color: colors.mutedForeground }]}>3% Platform Fee</Text>
                <Text style={[styles.gridVal, { color: '#F59E0B' }]}>
                  {money(platformCut)}
                </Text>
              </View>

              <View style={[styles.gridBox, { backgroundColor: colors.secondary }]}>
                <Text style={[styles.gridLabel, { color: colors.mutedForeground }]}>Total Withdrawn</Text>
                <Text style={[styles.gridVal, { color: colors.foreground }]}>
                  {money(totalWithdrawn)}
                </Text>
              </View>
            </View>

            {/* Recent Payouts List */}
            {org.payoutHistory && org.payoutHistory.length > 0 ? (
              <View style={styles.payoutHistoryBox}>
                <Text style={[styles.payoutHistoryTitle, { color: colors.mutedForeground }]}>Recent Payout Transfers</Text>
                {org.payoutHistory.slice(0, 3).map((p) => (
                  <View key={p.id} style={[styles.payoutItem, { borderColor: colors.border }]}>
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.payoutBank, { color: colors.foreground }]}>
                        {p.bankName} ({p.accountNumber})
                      </Text>
                      <Text style={[styles.payoutRef, { color: colors.mutedForeground }]}>
                        Ref: {p.reference} • {new Date(p.requestedAt).toLocaleDateString()}
                      </Text>
                    </View>
                    <Text style={[styles.payoutAmount, { color: '#10B981' }]}>
                      +{formatAmount(p.amount, orgCurrency)}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          {/* Printable Front Desk QR Poster Modal View */}
          {showPosterModal && (
            <View style={[styles.posterCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.posterHeader}>
                <Ionicons name="print" size={20} color={colors.primary} />
                <Text style={[styles.posterTitle, { color: colors.foreground }]}>Printable Front Desk QR Poster</Text>
              </View>
              <Text style={[styles.posterSub, { color: colors.mutedForeground }]}>
                Display this QR code at your front desk or gym entrance so members can scan and download their pass!
              </Text>

              <View style={styles.qrCenter}>
                <View style={styles.qrBorderBox}>
                  {org.inviteCode ? (
                    <QRCode value={`nascard://org/join/${encodeURIComponent(org.inviteCode)}`} size={160} color="#000000" backgroundColor="#FFFFFF" />
                  ) : (
                    <Text style={{ color: colors.mutedForeground, textAlign: 'center', padding: 16 }}>
                      Sign in as the manager to show the invite QR code.
                    </Text>
                  )}
                </View>
                <Text style={[styles.qrCodeText, { color: colors.foreground }]}>Code: {org.inviteCode || '—'}</Text>
                <Text style={{ color: inviteExpired ? '#EF4444' : colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_500Medium', textAlign: 'center' }}>
                  {inviteExpiryDate
                    ? inviteExpired
                      ? `Expired ${inviteExpiryDate.toLocaleDateString()} — rotate the invite code and reprint this poster.`
                      : `Invite expires ${inviteExpiryDate.toLocaleDateString()} — reprint after rotating.`
                    : dashboard && inviteExpiresAt === null
                      ? 'Legacy invite with no expiry — rotate the invite code to set one.'
                      : 'Invite expiry not loaded yet.'}
                </Text>
              </View>

              <TouchableOpacity
                style={[styles.sharePosterBtn, { backgroundColor: colors.primary }]}
                onPress={handleShareInvite}
              >
                <Ionicons name="share-outline" size={18} color={colors.primaryForeground} />
                <Text style={[styles.sharePosterBtnText, { color: colors.primaryForeground }]}>Share Poster Link</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Enterprise Team Governance & Handover Card */}
          <View style={[styles.ledgerCard, { backgroundColor: colors.card, borderColor: colors.border, marginTop: 14 }]}>
            <View style={styles.ledgerHeader}>
              <View style={styles.ledgerTitleBox}>
                <Ionicons name="people-circle-outline" size={20} color={colors.primary} />
                <Text style={[styles.ledgerTitle, { color: colors.foreground }]}>Team Admins & Ownership</Text>
              </View>
              <View style={[styles.feeCutTag, { backgroundColor: colors.primary + '15' }]}>
                <Text style={[styles.feeCutText, { color: colors.primary }]}>
                  {org.coAdmins?.length || 0} Co-Admins
                </Text>
              </View>
            </View>

            <Text style={[styles.activeInfoSub, { color: colors.mutedForeground, marginVertical: 6 }]}>
              Primary Owner: <Text style={{ fontFamily: 'Inter_700Bold', color: colors.foreground }}>{org.managerName}</Text> ({org.managerEmail})
            </Text>

            {/* List of Co-Admins */}
            {org.coAdmins && org.coAdmins.length > 0 ? (
              <View style={{ gap: 8, marginVertical: 10 }}>
                {org.coAdmins.map((admin) => (
                  <View
                    key={admin.email}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: 10,
                      borderRadius: 10,
                      backgroundColor: colors.background,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 14, fontFamily: 'Inter_600SemiBold', color: colors.foreground }}>
                        {admin.name}
                      </Text>
                      <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.mutedForeground }}>
                        {admin.email} · {admin.role.toUpperCase()}
                      </Text>
                    </View>
                    <TouchableOpacity
                      disabled
                      accessibilityLabel="Remove co-admin, not available yet"
                      accessibilityRole="button"
                      accessibilityState={{ disabled: true }}
                      style={{ padding: 6, opacity: 0.4 }}
                    >
                      <Ionicons name="trash-outline" size={16} color="#FF6B6B" />
                    </TouchableOpacity>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Action Buttons: Add Co-Admin & Handover Ownership */}
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
              <TouchableOpacity
                disabled
                accessibilityLabel="Add co-admin, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: colors.primary, opacity: 0.5 }]}
              >
                <Ionicons name="person-add-outline" size={15} color={colors.primaryForeground} />
                <Text style={[styles.withdrawActionBtnText, { color: colors.primaryForeground }]}>Add Co-Admin</Text>
              </TouchableOpacity>

              <TouchableOpacity
                disabled
                accessibilityLabel="Handover ownership, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, opacity: 0.5 }]}
              >
                <Ionicons name="swap-horizontal-outline" size={15} color={colors.foreground} />
                <Text style={[styles.withdrawActionBtnText, { color: colors.foreground }]}>Handover Pass</Text>
              </TouchableOpacity>
            </View>
            <Text style={[styles.activeInfoSub, { color: colors.mutedForeground, fontSize: 12 }]}>
              Co-admins and ownership handover are not available yet — they need a server
              update before they can be done safely.
            </Text>
          </View>

          {/* Gate & membership controls */}
          <View style={[styles.ledgerCard, { backgroundColor: colors.card, borderColor: colors.border, marginTop: 14 }]}>
            <View style={styles.ledgerHeader}>
              <View style={styles.ledgerTitleBox}>
                <Ionicons name="shield-checkmark-outline" size={20} color={colors.primary} />
                <Text style={[styles.ledgerTitle, { color: colors.foreground }]}>Gate & Membership Controls</Text>
              </View>
              <View style={[styles.feeCutTag, { backgroundColor: isOrgVerified ? '#10B98122' : '#F59E0B22' }]}>
                <Text style={[styles.feeCutText, { color: isOrgVerified ? '#10B981' : '#F59E0B' }]}>
                  {isOrgVerified
                    ? 'VERIFIED'
                    : org.verificationStatus === 'pending'
                      ? 'VERIFICATION PENDING'
                      : 'UNVERIFIED'}
                </Text>
              </View>
            </View>

            <Text style={[styles.activeInfoSub, { color: colors.mutedForeground }]}>
              {isOrgVerified
                ? 'This organization is verified — members see a verified badge before joining.'
                : 'Members see this organization as unverified before joining or paying. Request verification so nascard can check the organization.'}
            </Text>
            {!isOrgVerified ? (
              <TouchableOpacity
                style={[styles.withdrawActionBtn, { backgroundColor: colors.primary, opacity: verificationBusy || org.verificationStatus === 'pending' ? 0.6 : 1 }]}
                onPress={handleRequestVerification}
                disabled={verificationBusy || org.verificationStatus === 'pending'}
                accessibilityLabel="Request organization verification"
                accessibilityRole="button"
                accessibilityState={{ disabled: verificationBusy || org.verificationStatus === 'pending' }}
              >
                <Ionicons name="shield-checkmark-outline" size={15} color={colors.primaryForeground} />
                <Text style={[styles.withdrawActionBtnText, { color: colors.primaryForeground }]}>
                  {verificationBusy
                    ? 'Sending Request…'
                    : org.verificationStatus === 'pending'
                      ? 'Verification Request Pending'
                      : 'Request Verification'}
                </Text>
              </TouchableOpacity>
            ) : null}

            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, fontFamily: 'Inter_600SemiBold', color: colors.foreground }}>
                  Require approval to join
                </Text>
                <Text style={[styles.activeInfoSub, { color: colors.mutedForeground, fontSize: 12 }]}>
                  When on, free and paid joins wait below for your approval before a pass is issued.
                </Text>
              </View>
              <Switch
                value={Boolean(org.joinApprovalRequired)}
                onValueChange={handleToggleJoinApproval}
                disabled={approvalToggleBusy}
                accessibilityLabel="Require manager approval for new members"
              />
            </View>

            <View style={{ gap: 8, marginTop: 8 }}>
              <Text style={{ fontSize: 14, fontFamily: 'Inter_600SemiBold', color: colors.foreground }}>
                Gate scanner code
              </Text>
              <Text style={[styles.activeInfoSub, { color: colors.mutedForeground, fontSize: 12 }]}>
                Create a code for gate staff who are not managers. They enter it in the
                scanner on their device to verify passes and download the offline gate
                snapshot. The code is shown once — share it only with that staff member.
              </Text>
              {newStaffCode ? (
                <View style={{ backgroundColor: '#10B98118', borderColor: '#10B98140', borderWidth: 1, borderRadius: 12, padding: 12, gap: 6 }}>
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: '#10B981' }}>
                    Scanner code for “{newStaffCode.label}” — shown once
                  </Text>
                  <Text selectable style={{ fontSize: 18, fontFamily: 'Inter_700Bold', color: colors.foreground, letterSpacing: 1 }}>
                    {newStaffCode.code}
                  </Text>
                  <Text style={[styles.activeInfoSub, { color: colors.mutedForeground, fontSize: 12 }]}>
                    Copy or write it down now. It will not be shown again on this device.
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 10 }}>
                    <TouchableOpacity
                      style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: colors.primary }]}
                      accessibilityLabel="Copy scanner code"
                      accessibilityRole="button"
                      onPress={async () => {
                        try {
                          const Clipboard = await import('expo-clipboard');
                          await Clipboard.setStringAsync(newStaffCode.code);
                          Alert.alert('Copied', 'Scanner code copied. Share it only with that staff member.');
                        } catch {
                          Alert.alert('Copy Failed', 'Copy was not available — write the code down before dismissing it.');
                        }
                      }}
                    >
                      <Text style={[styles.withdrawActionBtnText, { color: colors.primaryForeground }]}>Copy Code</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }]}
                      accessibilityLabel="Dismiss scanner code"
                      accessibilityRole="button"
                      onPress={() => setNewStaffCode(null)}
                    >
                      <Text style={[styles.withdrawActionBtnText, { color: colors.foreground }]}>Done — Hide Code</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <TextInput
                    style={[styles.input, { flex: 1, backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                    placeholder='Label, e.g. "Front gate"'
                    placeholderTextColor={colors.mutedForeground}
                    value={staffLabel}
                    onChangeText={setStaffLabel}
                    accessibilityLabel="Scanner code label"
                  />
                  <TouchableOpacity
                    style={[styles.withdrawActionBtn, { backgroundColor: colors.primary, opacity: staffCodeBusy ? 0.6 : 1 }]}
                    onPress={handleCreateStaffCode}
                    disabled={staffCodeBusy}
                    accessibilityLabel="Create scanner code"
                    accessibilityRole="button"
                  >
                    <Text style={[styles.withdrawActionBtnText, { color: colors.primaryForeground }]}>
                      {staffCodeBusy ? 'Creating…' : 'Create Code'}
                    </Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
          </View>

          {/* Pending join approvals */}
          {pendingMembers.length > 0 ? (
            <View style={[styles.ledgerCard, { backgroundColor: colors.card, borderColor: '#F59E0B60', marginTop: 14 }]}>
              <View style={styles.ledgerHeader}>
                <View style={styles.ledgerTitleBox}>
                  <Ionicons name="hourglass-outline" size={20} color="#F59E0B" />
                  <Text style={[styles.ledgerTitle, { color: colors.foreground }]}>
                    Pending Approvals ({pendingMembers.length})
                  </Text>
                </View>
              </View>
              <Text style={[styles.activeInfoSub, { color: colors.mutedForeground, fontSize: 12 }]}>
                These applicants have no pass yet. Approving issues their pass; rejecting
                closes the application.
              </Text>
              {pendingMembers.map((member) => (
                <View
                  key={member.id}
                  style={{
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 12,
                    padding: 12,
                    gap: 6,
                    backgroundColor: colors.background,
                  }}
                >
                  <Text style={{ fontSize: 15, fontFamily: 'Inter_700Bold', color: colors.foreground }}>
                    {member.memberName}
                  </Text>
                  {member.memberEmail ? (
                    <Text style={[styles.memberSubText, { color: colors.mutedForeground }]}>{member.memberEmail}</Text>
                  ) : null}
                  <Text style={[styles.memberSubText, { color: colors.mutedForeground }]}>
                    Applied: {new Date(member.joinedAt).toLocaleDateString()}
                    {member.isMinor ? ' · Under 18' : ''}
                  </Text>
                  {member.isMinor ? (
                    <Text style={[styles.memberSubText, { color: colors.mutedForeground }]}>
                      Guardian: {member.guardianName || '—'}
                      {member.guardianContact ? ` · ${member.guardianContact}` : ''}
                      {member.guardianConsent ? ' · Guardian consent given' : ' · Guardian consent NOT recorded'}
                    </Text>
                  ) : null}
                  <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
                    <TouchableOpacity
                      style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: '#10B981', opacity: memberDecisionBusyId === member.id ? 0.6 : 1 }]}
                      onPress={() => handleMemberDecision(member, 'approve')}
                      disabled={memberDecisionBusyId !== null}
                      accessibilityLabel={`Approve ${member.memberName}`}
                      accessibilityRole="button"
                    >
                      <Ionicons name="checkmark" size={15} color="#FFFFFF" />
                      <Text style={[styles.withdrawActionBtnText, { color: '#FFFFFF' }]}>
                        {memberDecisionBusyId === member.id ? 'Working…' : 'Approve'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: '#EF4444', opacity: memberDecisionBusyId === member.id ? 0.6 : 1 }]}
                      onPress={() => handleMemberDecision(member, 'reject')}
                      disabled={memberDecisionBusyId !== null}
                      accessibilityLabel={`Reject ${member.memberName}`}
                      accessibilityRole="button"
                    >
                      <Ionicons name="close" size={15} color="#EF4444" />
                      <Text style={[styles.withdrawActionBtnText, { color: '#EF4444' }]}>Reject</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {/* Member Roster Section */}
          <View style={styles.rosterHeader}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Member Roster</Text>
              <TouchableOpacity
                disabled
                accessibilityLabel="Bulk CSV import, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.exportCsvBtn, { backgroundColor: colors.primary + '18', opacity: 0.5 }]}
              >
                <Ionicons name="cloud-upload-outline" size={14} color={colors.mutedForeground} />
                <Text style={[styles.exportCsvText, { color: colors.mutedForeground }]}>Bulk CSV Import (not available yet)</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setShowDbExportModal(true)} style={[styles.exportCsvBtn, { backgroundColor: colors.primary + '15' }]}>
                <Ionicons name="server-outline" size={14} color={colors.primary} />
                <Text style={[styles.exportCsvText, { color: colors.primary }]}>DB Export</Text>
              </TouchableOpacity>
              {members.length > 0 && (
                <>
                  <TouchableOpacity disabled accessibilityLabel="Bulk expire passes, not available yet" accessibilityRole="button" accessibilityState={{ disabled: true }} style={[styles.exportCsvBtn, { backgroundColor: '#F59E0B20', opacity: 0.5 }]}>
                    <Ionicons name="time-outline" size={14} color="#F59E0B" />
                    <Text style={[styles.exportCsvText, { color: '#F59E0B' }]}>Expire All (not available yet)</Text>
                  </TouchableOpacity>
                  <TouchableOpacity disabled accessibilityLabel="Bulk revoke passes, not available yet" accessibilityRole="button" accessibilityState={{ disabled: true }} style={[styles.exportCsvBtn, { backgroundColor: '#EF444420', opacity: 0.5 }]}>
                    <Ionicons name="ban-outline" size={14} color="#EF4444" />
                    <Text style={[styles.exportCsvText, { color: '#EF4444' }]}>Revoke All (not available yet)</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
            <Text style={[styles.rosterCount, { color: colors.mutedForeground }]}>
              {activeMemberCount} active · {members.length} total / {org.memberLimit}
            </Text>
          </View>

          <Text style={{ color: colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_400Regular', marginBottom: 10 }}>
            CSV import and bulk expire/revoke are not available yet. Individual revoke
            works: tap the ban icon on an active member and confirm.
          </Text>

          {membersError ? (
            <View style={{ backgroundColor: '#EF444418', borderColor: '#EF444440', borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 10 }}>
              <Text style={{ color: '#EF4444', fontSize: 13, fontFamily: 'Inter_600SemiBold' }}>
                Roster could not be refreshed — {members.length > 0 ? 'the list below may be out of date.' : 'no member list is shown.'}
              </Text>
              <Text style={{ color: colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 2 }}>
                {membersError}
              </Text>
            </View>
          ) : null}

          {members.length === 0 ? (
            <View style={[styles.emptyRoster, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="people-outline" size={36} color={colors.mutedForeground} />
              <Text style={[styles.emptyRosterTitle, { color: colors.foreground }]}>No members joined yet</Text>
              <Text style={[styles.emptyRosterSub, { color: colors.mutedForeground }]}>
                Share your invite code <Text style={{ fontFamily: 'Inter_700Bold' }}>{org.inviteCode || '—'}</Text> or display your front desk QR poster!
              </Text>
            </View>
          ) : (
            members.map((member) => (
              <View key={member.id} style={[styles.memberCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <View style={[styles.avatarBox, { backgroundColor: primaryColor + '20' }]}>
                  <Ionicons name="person" size={20} color={primaryColor} />
                </View>

                <View style={{ flex: 1 }}>
                  <View style={styles.memberCardTop}>
                    <Text style={[styles.memberName, { color: colors.foreground }]}>{member.memberName}</Text>
                    <View
                      style={[
                        styles.statusPill,
                        {
                          backgroundColor:
                            member.status === 'active'
                              ? '#10B98120'
                              : member.status === 'revoked'
                                ? '#EF444420'
                                : '#F59E0B20',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusPillText,
                          {
                            color:
                              member.status === 'active'
                                ? '#10B981'
                                : member.status === 'revoked'
                                  ? '#EF4444'
                                  : '#F59E0B',
                          },
                        ]}
                      >
                        {member.status.toUpperCase()}
                      </Text>
                    </View>
                  </View>

                  <Text style={[styles.memberSubText, { color: colors.mutedForeground }]}>
                    Joined: {new Date(member.joinedAt).toLocaleDateString()}
                  </Text>
                  {member.customFieldsData['member_id'] ? (
                    <Text style={[styles.memberSubText, { color: colors.mutedForeground }]}>
                      ID: {member.customFieldsData['member_id']}
                    </Text>
                  ) : null}
                </View>

                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <TouchableOpacity
                    onPress={() => {
                      setSelectedMemberToPrint(member);
                      setShowPvcPrintModal(true);
                    }}
                    style={{ padding: 6 }}
                  >
                    <Ionicons name="print-outline" size={18} color={colors.primary} />
                  </TouchableOpacity>

                  {member.status === 'active' && (
                    <TouchableOpacity
                      onPress={() => handleRevoke(member)}
                      disabled={memberDecisionBusyId !== null}
                      accessibilityLabel={`Revoke ${member.memberName}'s pass`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: memberDecisionBusyId !== null }}
                      style={[styles.revokeBtn, { opacity: memberDecisionBusyId === member.id ? 0.4 : 1 }]}
                    >
                      <Ionicons name="ban-outline" size={18} color="#EF4444" />
                    </TouchableOpacity>
                  )}
                </View>
              </View>
            ))
          )}

          {/* Danger Zone: Permanent Organization Shutdown */}
          <View style={[styles.ledgerCard, { backgroundColor: '#EF444410', borderColor: '#EF444440', marginTop: 24, marginBottom: 40 }]}>
            <View style={styles.ledgerHeader}>
              <View style={styles.ledgerTitleBox}>
                <Ionicons name="warning-outline" size={20} color="#EF4444" />
                <Text style={[styles.ledgerTitle, { color: '#EF4444' }]}>Danger Zone</Text>
              </View>
              <View style={[styles.feeCutTag, { backgroundColor: '#EF444420' }]}>
                <Text style={[styles.feeCutText, { color: '#EF4444' }]}>Permanent</Text>
              </View>
            </View>

            <Text style={[styles.activeInfoSub, { color: colors.mutedForeground }]}>
              Deleting an organization is not available yet — it needs a server update before it can be done safely. Nothing here deletes your organization or member passes.
            </Text>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 6 }}>
              <TouchableOpacity
                style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1 }]}
                onPress={openPinReset}
              >
                <Ionicons name="key-outline" size={15} color={colors.foreground} />
                <Text style={[styles.withdrawActionBtnText, { color: colors.foreground }]}>Reset Security PIN</Text>
              </TouchableOpacity>

              <TouchableOpacity
                disabled
                accessibilityLabel="Delete organization, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.withdrawActionBtn, { flex: 1, backgroundColor: '#EF4444', opacity: 0.5 }]}
              >
                <Ionicons name="trash-outline" size={15} color="#FFFFFF" />
                <Text style={[styles.withdrawActionBtnText, { color: '#FFFFFF' }]}>Delete Organization (not available yet)</Text>
              </TouchableOpacity>
            </View>

            {!session?.access_token ? (
              <View style={{ gap: 8, marginTop: 6 }}>
                <Text style={[styles.activeInfoSub, { color: colors.mutedForeground }]}>
                  Claim ownership by signing in with the manager email ({org.managerEmail}).
                  Claiming links this organization to your account and rotates the manager PIN;
                  the new PIN is shown once.
                </Text>
                <TouchableOpacity
                  style={[styles.withdrawActionBtn, { backgroundColor: colors.primary }]}
                  onPress={() => router.push('/auth' as any)}
                  accessibilityLabel="Sign in to claim ownership"
                  accessibilityRole="button"
                >
                  <Ionicons name="log-in-outline" size={15} color={colors.primaryForeground} />
                  <Text style={[styles.withdrawActionBtnText, { color: colors.primaryForeground }]}>
                    Sign In to Claim Ownership
                  </Text>
                </TouchableOpacity>
              </View>
            ) : session?.access_token ? (
              <View style={{ gap: 8, marginTop: 6 }}>
                <Text style={[styles.activeInfoSub, { color: colors.mutedForeground }]}>
                  Signed in — link this organization to your account so ownership does not depend
                  only on the manager PIN. Your signed-in email must be the manager email
                  ({org.managerEmail}). Claiming rotates the manager PIN; the new PIN is shown once.
                </Text>
                <TouchableOpacity
                  style={[styles.withdrawActionBtn, { backgroundColor: colors.primary, opacity: claimBusy ? 0.6 : 1 }]}
                  onPress={handleClaimOwnership}
                  disabled={claimBusy}
                  accessibilityLabel="Claim ownership of this organization"
                  accessibilityRole="button"
                >
                  <Ionicons name="person-add-outline" size={15} color={colors.primaryForeground} />
                  <Text style={[styles.withdrawActionBtnText, { color: colors.primaryForeground }]}>
                    {claimBusy ? 'Claiming…' : 'Claim Ownership'}
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}
          </View>
      </ScrollView>

      {/* Withdrawal / Payout Modal */}
      <Modal visible={showWithdrawModal} animationType="slide" transparent>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalBox, { backgroundColor: colors.card }]}>
            <View style={styles.modalHeader}>
              <Ionicons name="cash-outline" size={24} color={colors.primary} />
              <Text style={[styles.modalTitle, { color: colors.foreground }]}>Request Revenue Payout</Text>
              <TouchableOpacity onPress={() => setShowWithdrawModal(false)}>
                <Ionicons name="close" size={22} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>

            {withdrawalsEnabled === false ? (
              <View style={[styles.availBox, { backgroundColor: '#F59E0B18', borderColor: '#F59E0B40', borderWidth: 1, flexDirection: 'column', alignItems: 'flex-start', gap: 4 }]}>
                <Text style={{ fontFamily: 'Inter_700Bold', color: '#F59E0B', fontSize: 13 }}>
                  Withdrawals are currently disabled on the server.
                </Text>
                <Text style={{ fontFamily: 'Inter_400Regular', color: colors.mutedForeground, fontSize: 12, lineHeight: 18 }}>
                  No payout can be submitted right now and no money will be moved. Your
                  balance stays in the organization account until withdrawals are enabled.
                </Text>
              </View>
            ) : withdrawalsEnabled === null ? (
              <View style={[styles.availBox, { backgroundColor: colors.primary + '10', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }]}>
                <Text style={{ fontFamily: 'Inter_400Regular', color: colors.mutedForeground, fontSize: 12, lineHeight: 18 }}>
                  Payout availability is confirmed by the server when you submit. If
                  withdrawals are disabled, you will be told immediately and no money moves.
                </Text>
              </View>
            ) : null}

            {/* Region badge */}
            <View style={[styles.availBox, { backgroundColor: colors.primary + '12', marginBottom: 4 }]}>
              <Ionicons name="globe-outline" size={14} color={colors.primary} />
              <Text style={[styles.availLabel, { color: colors.primary, flex: 1 }]}>
                Payout Region: <Text style={{ fontFamily: 'Inter_700Bold' }}>{getRegionLabel(orgRegion)}</Text>
              </Text>
            </View>

            {/* Manual info banner */}
            {orgRegion === 'manual' ? (
              <View style={[styles.availBox, { backgroundColor: '#F59E0B18', borderColor: '#F59E0B40', borderWidth: 1, flexDirection: 'column', alignItems: 'flex-start', gap: 4 }]}>
                <Text style={{ fontFamily: 'Inter_700Bold', color: '#F59E0B', fontSize: 13 }}>
                  📞 Contact Nascard Office / Dev
                </Text>
                <Text style={{ fontFamily: 'Inter_400Regular', color: colors.mutedForeground, fontSize: 12, lineHeight: 18 }}>
                  Automated payouts currently run via Paystack (Ghana & Nigeria). Payouts for this region are not available yet, so no request can be submitted here.
                </Text>
              </View>
            ) : null}

            {/* Method Tabs: only show MoMo tab for Ghana */}
            {hasMomoOption ? (
              <View style={[styles.tabToggleRow, { backgroundColor: colors.background }]}>
                <TouchableOpacity
                  style={[styles.tabToggleBtn, payoutMethod === 'momo' && { backgroundColor: colors.primary }]}
                  onPress={() => { setPayoutMethod('momo'); setSelectedProvider(GH_MOMO_PROVIDERS[0]!); }}
                >
                  <Ionicons name="phone-portrait-outline" size={16} color={payoutMethod === 'momo' ? colors.primaryForeground : colors.foreground} />
                  <Text style={[styles.tabToggleText, { color: payoutMethod === 'momo' ? colors.primaryForeground : colors.foreground }]}>
                    Mobile Money
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.tabToggleBtn, payoutMethod === 'bank' && { backgroundColor: colors.primary }]}
                  onPress={() => { setPayoutMethod('bank'); setSelectedProvider(GH_BANKS[0]!); }}
                >
                  <Ionicons name="business-outline" size={16} color={payoutMethod === 'bank' ? colors.primaryForeground : colors.foreground} />
                  <Text style={[styles.tabToggleText, { color: payoutMethod === 'bank' ? colors.primaryForeground : colors.foreground }]}>
                    Ghana Bank
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}

            <View style={[styles.availBox, { backgroundColor: colors.primary + '10' }]}>
              <Text style={[styles.availLabel, { color: colors.mutedForeground }]}>Available Balance:</Text>
              <Text style={[styles.availVal, { color: colors.primary }]}>
                {money(netBalance)}
              </Text>
            </View>

            {/* Amount */}
            <View style={styles.inputGroup}>
              <Text style={[styles.inputLabel, { color: colors.foreground }]}>Amount to Withdraw ({orgCurrency})</Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                placeholder={netBalance === null ? 'Balance unavailable' : `Max ${formatAmount(netBalance, orgCurrency)}`}
                editable={withdrawalsEnabled !== false && orgRegion !== 'manual'}
                placeholderTextColor={colors.mutedForeground}
                value={withdrawAmount}
                onChangeText={setWithdrawAmount}
                keyboardType="numeric"
              />
            </View>

            {/* Provider Selector — only show chips when providers exist for region */}
            {currentProviders.length > 0 ? (
              <View style={styles.inputGroup}>
                <Text style={[styles.inputLabel, { color: colors.foreground }]}>
                  {hasMomoOption && payoutMethod === 'momo' ? 'Select MoMo Network' : 'Select Bank / Provider'}
                </Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                  {currentProviders.map((b) => {
                    const isSelected = selectedProvider.code === b.code;
                    return (
                      <TouchableOpacity
                        key={b.code}
                        style={[styles.bankChip, { backgroundColor: isSelected ? colors.primary : colors.background, borderColor: isSelected ? colors.primary : colors.border }]}
                        onPress={() => setSelectedProvider(b)}
                      >
                        <Text style={[styles.bankChipText, { color: isSelected ? colors.primaryForeground : colors.foreground }]}>
                          {b.name}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {/* Account / Phone Number */}
            <View style={styles.inputGroup}>
              <Text style={[styles.inputLabel, { color: colors.foreground }]}>
                {orgRegion === 'gh' && payoutMethod === 'momo'
                  ? 'MoMo Phone Number'
                  : orgRegion === 'manual'
                  ? 'Account / SWIFT / IBAN Number'
                  : 'Bank Account Number'}
              </Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                placeholder={
                  orgRegion === 'gh' && payoutMethod === 'momo'
                    ? 'e.g. 0241234567 or +233241234567'
                    : 'e.g. 10123456789'
                }
                placeholderTextColor={colors.mutedForeground}
                value={accountNumber}
                onChangeText={setAccountNumber}
                keyboardType="numeric"
                maxLength={orgRegion === 'manual' ? 64 : 20}
                autoCapitalize="none"
              />
            </View>

            {/* Account Name */}
            <View style={styles.inputGroup}>
              <Text style={[styles.inputLabel, { color: colors.foreground }]}>Account Holder Name (Optional)</Text>
              <TextInput
                style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                placeholder={org.managerName || 'Account Holder Name'}
                placeholderTextColor={colors.mutedForeground}
                value={accountName}
                onChangeText={setAccountName}
              />
            </View>

            {/* Security PIN */}
            <View style={styles.inputGroup}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <Text style={[styles.inputLabel, { color: colors.foreground }]}>Manager Security PIN *</Text>
                <TouchableOpacity onPress={openPinReset} accessibilityLabel="Forgot manager PIN, reset by email code" accessibilityRole="button">
                  <Text style={{ fontSize: 11, fontFamily: 'Inter_600SemiBold', color: colors.primary }}>
                    Forgot PIN?
                  </Text>
                </TouchableOpacity>
              </View>
              <TextInput
                style={[styles.input, { backgroundColor: colors.background, color: colors.foreground, borderColor: colors.border }]}
                placeholder="Enter manager PIN (6–8 digits)"
                placeholderTextColor={colors.mutedForeground}
                value={managerPinInput}
                onChangeText={(v) => setManagerPinInput(v.replace(/[^0-9]/g, '').slice(0, 8))}
                keyboardType="numeric"
                maxLength={8}
                secureTextEntry
                editable={withdrawalsEnabled !== false && orgRegion !== 'manual'}
                accessibilityLabel="Manager security PIN"
              />
            </View>

            {/* Submit */}
            <TouchableOpacity
              style={[
                styles.modalSubmitBtn,
                {
                  backgroundColor: colors.primary,
                  opacity:
                    isSubmittingPayout || withdrawalsEnabled === false || orgRegion === 'manual' || netBalance === null
                      ? 0.55
                      : 1,
                },
              ]}
              onPress={handleProcessWithdrawal}
              disabled={isSubmittingPayout || withdrawalsEnabled === false || orgRegion === 'manual' || netBalance === null}
              accessibilityLabel={
                withdrawalsEnabled === false
                  ? 'Withdrawals disabled on the server'
                  : 'Confirm payout request'
              }
              accessibilityRole="button"
              accessibilityState={{
                disabled:
                  isSubmittingPayout || withdrawalsEnabled === false || orgRegion === 'manual' || netBalance === null,
              }}
            >
              <Ionicons name="send" size={18} color={colors.primaryForeground} />
              <Text style={[styles.modalSubmitText, { color: colors.primaryForeground }]}>
                {withdrawalsEnabled === false
                  ? 'Withdrawals Disabled'
                  : orgRegion === 'manual'
                    ? 'Payouts Not Available Yet'
                    : isSubmittingPayout
                      ? 'Processing Payout...'
                      : 'Confirm Payout Request'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Upgrade Organization Plan Modal */}
      <Modal visible={showUpgradeModal} animationType="slide" transparent>
          <View style={styles.modalBackdrop}>
            <View style={[styles.modalBox, { backgroundColor: colors.card }]}>
              <View style={styles.modalHeader}>
                <Ionicons name="arrow-up-circle-outline" size={24} color={colors.primary} />
                <Text style={[styles.modalTitle, { color: colors.foreground }]}>Upgrade Organization Tier</Text>
                <TouchableOpacity onPress={() => setShowUpgradeModal(false)}>
                  <Ionicons name="close" size={22} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
                Current Plan: <Text style={{ fontFamily: 'Inter_700Bold', color: colors.foreground }}>{(org.tier || 'starter').toUpperCase()}</Text> ({activeMemberCount} active / {org.memberLimit || 25} slots). Upgrade your plan to increase active member capacity.
              </Text>

              {/* Billing Cycle Selector */}
              <View style={{ flexDirection: 'row', backgroundColor: colors.background, padding: 4, borderRadius: 10, borderWidth: 1, borderColor: colors.border, marginBottom: 14 }}>
                <TouchableOpacity
                  style={{
                    flex: 1,
                    paddingVertical: 8,
                    alignItems: 'center',
                    borderRadius: 8,
                    backgroundColor: upgradeBillingCycle === 'monthly' ? colors.primary : 'transparent',
                  }}
                  onPress={() => setUpgradeBillingCycle('monthly')}
                >
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: upgradeBillingCycle === 'monthly' ? colors.primaryForeground : colors.foreground }}>
                    Monthly Billing
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    flex: 1,
                    paddingVertical: 8,
                    alignItems: 'center',
                    borderRadius: 8,
                    backgroundColor: upgradeBillingCycle === 'yearly' ? colors.primary : 'transparent',
                  }}
                  onPress={() => setUpgradeBillingCycle('yearly')}
                >
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: upgradeBillingCycle === 'yearly' ? colors.primaryForeground : colors.foreground }}>
                    Yearly (Save ~30%)
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={{ gap: 10 }}>
                {/* Pro Tier Option */}
                {(() => {
                  const isCurrentExact = (org.tier || 'starter') === 'pro' && (org.billingCycle || 'monthly') === upgradeBillingCycle;
                  return (
                    <TouchableOpacity
                      style={[
                        styles.tierOptionBox,
                        {
                          backgroundColor: isCurrentExact ? colors.primary + '18' : colors.background,
                          borderColor: colors.primary,
                          borderWidth: isCurrentExact ? 2 : 1,
                        },
                      ]}
                      onPress={() => handleUpgrade('pro')}
                      accessibilityLabel="Upgrade to Pro tier"
                      accessibilityRole="button"
                      disabled={isUpgrading || isCurrentExact}
                    >
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={[styles.tierOptionTitle, { color: colors.foreground }]}>
                          Pro Tier {isCurrentExact ? '✓ (Active)' : org.tier === 'pro' ? '🔄 (Switch Cycle)' : ''}
                        </Text>
                        <Text style={[styles.tierOptionPrice, { color: colors.primary }]}>
                          {upgradeBillingCycle === 'monthly' ? 'GH₵ 149 / mo' : 'GH₵ 1,430 / yr'}
                        </Text>
                      </View>
                      <Text style={[styles.tierOptionSub, { color: colors.mutedForeground }]}>
                        Up to 500 active members + fee collection + custom card themes + door scanner
                      </Text>
                    </TouchableOpacity>
                  );
                })()}

                {/* Enterprise Tier Option */}
                {(() => {
                  const isCurrentExact = (org.tier || 'starter') === 'enterprise' && (org.billingCycle || 'monthly') === upgradeBillingCycle;
                  return (
                    <TouchableOpacity
                      style={[
                        styles.tierOptionBox,
                        {
                          backgroundColor: isCurrentExact ? '#8B5CF618' : colors.background,
                          borderColor: '#8B5CF6',
                          borderWidth: isCurrentExact ? 2 : 1,
                        },
                      ]}
                      onPress={() => handleUpgrade('enterprise')}
                      accessibilityLabel="Upgrade to Enterprise tier"
                      accessibilityRole="button"
                      disabled={isUpgrading || isCurrentExact}
                    >
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={[styles.tierOptionTitle, { color: colors.foreground }]}>
                          Enterprise Tier {isCurrentExact ? '✓ (Active)' : org.tier === 'enterprise' ? '🔄 (Switch Cycle)' : ''}
                        </Text>
                        <Text style={[styles.tierOptionPrice, { color: '#8B5CF6' }]}>
                          {upgradeBillingCycle === 'monthly' ? 'GH₵ 499 / mo' : 'GH₵ 4,790 / yr'}
                        </Text>
                      </View>
                      <Text style={[styles.tierOptionSub, { color: colors.mutedForeground }]}>
                        Up to 10,000 active members + fee collection + custom card themes + door scanner
                      </Text>
                    </TouchableOpacity>
                  );
                })()}
              </View>
            </View>
          </View>
        </Modal>

        {/* ── Add Co-Admin Modal ── */}
        <Modal
          visible={showCoAdminModal}
          transparent
          animationType="slide"
          onRequestClose={() => setShowCoAdminModal(false)}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.withdrawModalHeader}>
                <Text style={[styles.withdrawModalTitle, { color: colors.foreground }]}>Add Team Co-Admin</Text>
                <TouchableOpacity onPress={() => setShowCoAdminModal(false)}>
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 12 }]}>
                Grant administrative management access for {org.name} to a colleague.
              </Text>

              <View style={{ gap: 10 }}>
                <TextInput
                  value={coAdminName}
                  onChangeText={setCoAdminName}
                  placeholder="Co-Admin Name (e.g. Sarah Connor)"
                  placeholderTextColor={colors.mutedForeground}
                  style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                />
                <TextInput
                  value={coAdminEmail}
                  onChangeText={setCoAdminEmail}
                  placeholder="Co-Admin Email (e.g. sarah@org.com)"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                />
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground }]}>
                Adding a co-admin is not available yet — it needs a server update.
              </Text>
              <TouchableOpacity
                disabled
                accessibilityLabel="Confirm add admin, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.submitWithdrawBtn, { backgroundColor: colors.primary, marginTop: 14, opacity: 0.5 }]}
              >
                <Text style={[styles.submitWithdrawBtnText, { color: colors.primaryForeground }]}>Not Available Yet</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>

        {/* ── Bulk CSV Import Modal ── */}
        <Modal
          visible={showCsvModal}
          transparent
          animationType="slide"
          onRequestClose={() => setShowCsvModal(false)}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.withdrawModalHeader}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Ionicons name="cloud-upload-outline" size={20} color={colors.primary} />
                  <Text style={[styles.withdrawModalTitle, { color: colors.foreground }]}>Bulk CSV Member Import</Text>
                </View>
                <TouchableOpacity onPress={() => setShowCsvModal(false)}>
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 10 }]}>
                Paste CSV data with any column layout. Headers are auto-detected (e.g. <Text style={{ fontFamily: 'Inter_700Bold', color: colors.foreground }}>Name, Email, Student ID, Department, Phone</Text>). All custom fields are preserved on digital passes!
              </Text>

              <TextInput
                value={csvText}
                onChangeText={setCsvText}
                placeholder={`Name, Email, Student ID, Department\nKwame Asante, kwame@school.edu.gh, ASH-2026-001, Computer Science\nAma Serwaa, ama@school.edu.gh, ASH-2026-002, Business Admin`}
                placeholderTextColor={colors.mutedForeground}
                multiline
                numberOfLines={6}
                style={[
                  styles.withdrawInput,
                  {
                    height: 120,
                    textAlignVertical: 'top',
                    paddingTop: 10,
                    color: colors.foreground,
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                    fontSize: 12,
                  },
                ]}
              />

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground }]}>
                Bulk CSV import is temporarily disabled on the server for security
                maintenance, so no passes can be imported right now.
              </Text>
              <TouchableOpacity
                disabled
                accessibilityLabel="Import and issue passes, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.submitWithdrawBtn, { backgroundColor: colors.primary, marginTop: 14, opacity: 0.5 }]}
              >
                <Text style={[styles.submitWithdrawBtnText, { color: colors.primaryForeground }]}>
                  Not Available Yet
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>

        {/* ── Handover Ownership Modal ── */}
        <Modal
          visible={showHandoverModal}
          transparent
          animationType="slide"
          onRequestClose={() => setShowHandoverModal(false)}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.withdrawModalHeader}>
                <Text style={[styles.withdrawModalTitle, { color: colors.foreground }]}>Transfer Pass Ownership</Text>
                <TouchableOpacity onPress={() => setShowHandoverModal(false)}>
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 12 }]}>
                Handover full control, financial payout authority, and manager privileges for {org.name} to a new owner.
              </Text>

              <View style={{ gap: 10 }}>
                <TextInput
                  value={handoverName}
                  onChangeText={setHandoverName}
                  placeholder="New Primary Owner Name"
                  placeholderTextColor={colors.mutedForeground}
                  style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                />
                <TextInput
                  value={handoverEmail}
                  onChangeText={setHandoverEmail}
                  placeholder="New Owner Email Address"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                />
                {org.managerPin ? (
                  <TextInput
                    value={handoverPin}
                    onChangeText={setHandoverPin}
                    placeholder="Enter Current Manager PIN to confirm"
                    placeholderTextColor={colors.mutedForeground}
                    keyboardType="number-pad"
                    secureTextEntry
                    style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                  />
                ) : null}
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground }]}>
                Ownership handover is not available yet — it needs a server update.
              </Text>
              <TouchableOpacity
                disabled
                accessibilityLabel="Confirm transfer ownership, not available yet"
                accessibilityRole="button"
                accessibilityState={{ disabled: true }}
                style={[styles.submitWithdrawBtn, { backgroundColor: '#FF6B6B', marginTop: 14, opacity: 0.5 }]}
              >
                <Text style={[styles.submitWithdrawBtnText, { color: '#FFFFFF' }]}>Not Available Yet</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>

        {/* ── Database Export Studio Modal ── */}
        <Modal
          visible={showDbExportModal}
          transparent
          animationType="slide"
          onRequestClose={() => setShowDbExportModal(false)}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.withdrawModalHeader}>
                <Text style={[styles.withdrawModalTitle, { color: colors.foreground }]}>Database Export Studio</Text>
                <TouchableOpacity onPress={() => setShowDbExportModal(false)}>
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 12 }]}>
                Export {members.length} member records for school management systems (SIS), PostgreSQL, MySQL, or Excel.
              </Text>

              {/* Format Switcher Pills */}
              <View style={{ flexDirection: 'row', gap: 6, marginBottom: 14 }}>
                {[
                  { id: 'sql', label: '🗄️ SQL Inserts' },
                  { id: 'csv', label: '📊 CSV / Excel' },
                  { id: 'json', label: '{ } JSON Schema' },
                ].map((fmt) => (
                  <TouchableOpacity
                    key={fmt.id}
                    style={{
                      flex: 1,
                      paddingVertical: 10,
                      borderRadius: 10,
                      alignItems: 'center',
                      backgroundColor: dbExportFormat === fmt.id ? colors.primary + '20' : colors.background,
                      borderColor: dbExportFormat === fmt.id ? colors.primary : colors.border,
                      borderWidth: 1,
                    }}
                    onPress={() => setDbExportFormat(fmt.id as any)}
                  >
                    <Text style={{ fontSize: 11, fontFamily: 'Inter_700Bold', color: dbExportFormat === fmt.id ? colors.primary : colors.foreground }}>
                      {fmt.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              {/* Description box per format */}
              <View style={{ padding: 12, borderRadius: 12, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border, marginBottom: 14 }}>
                {dbExportFormat === 'sql' ? (
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.foreground, lineHeight: 18 }}>
                    • <Text style={{ fontFamily: 'Inter_700Bold' }}>SQL Script</Text>: Generates ready-to-run <Text style={{ fontFamily: 'Inter_600SemiBold' }}>INSERT INTO members (...)</Text> statements for PostgreSQL, MySQL, or SQLite.
                  </Text>
                ) : dbExportFormat === 'csv' ? (
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.foreground, lineHeight: 18 }}>
                    • <Text style={{ fontFamily: 'Inter_700Bold' }}>CSV Roster</Text>: Clean spreadsheet file ready for Microsoft Excel, Google Sheets, or School Admin import.
                  </Text>
                ) : (
                  <Text style={{ fontSize: 12, fontFamily: 'Inter_400Regular', color: colors.foreground, lineHeight: 18 }}>
                    • <Text style={{ fontFamily: 'Inter_700Bold' }}>JSON Array</Text>: Formatted raw payload with custom field schemas for MongoDB, Firebase, or custom school APIs.
                  </Text>
                )}
              </View>

              <TouchableOpacity
                style={[styles.submitWithdrawBtn, { backgroundColor: colors.primary }]}
                onPress={() => {
                  setShowDbExportModal(false);
                  if (dbExportFormat === 'sql') handleExportSQL();
                  else if (dbExportFormat === 'json') handleExportJSON();
                  else handleExportCSV();
                }}
                activeOpacity={0.85}
              >
                <Ionicons name="download-outline" size={16} color={colors.primaryForeground} />
                <Text style={[styles.submitWithdrawBtnText, { color: colors.primaryForeground }]}>
                  Generate & Share {dbExportFormat.toUpperCase()} File
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>

        {/* ── Printable Physical PVC ID Card Studio Modal ── */}
        <Modal
          visible={showPvcPrintModal}
          transparent
          animationType="slide"
          onRequestClose={() => setShowPvcPrintModal(false)}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.withdrawModalHeader}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Ionicons name="card-outline" size={20} color={colors.primary} />
                  <Text style={[styles.withdrawModalTitle, { color: colors.foreground }]}>Physical PVC Card Studio</Text>
                </View>
                <TouchableOpacity onPress={() => setShowPvcPrintModal(false)}>
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 10 }]}>
                Standard CR80 Credit-Card Format (85.6mm x 53.98mm) for physical PVC ID printer.
              </Text>

              {/* Physical CR80 Card Preview */}
              {selectedMemberToPrint && (
                <View
                  style={{
                    width: '100%',
                    height: 180,
                    borderRadius: 14,
                    backgroundColor: primaryColor,
                    padding: 14,
                    justifyContent: 'space-between',
                    borderWidth: 1,
                    borderColor: 'rgba(255,255,255,0.3)',
                    position: 'relative',
                    overflow: 'hidden',
                  }}
                >
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text style={{ fontSize: 14, fontFamily: 'Inter_700Bold', color: '#FFFFFF' }}>{org.name}</Text>
                    <Text style={{ fontSize: 9, fontFamily: 'Inter_700Bold', color: org.cardLayout === 'executive_gold' ? '#FFD700' : '#F59E0B', backgroundColor: 'rgba(0,0,0,0.5)', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 }}>
                      {(org.cardLayout || 'OFFICIAL ID').toUpperCase().replace('_', ' ')}
                    </Text>
                  </View>

                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginVertical: 8 }}>
                    {selectedMemberToPrint.photoUri ? (
                      <Image source={{ uri: selectedMemberToPrint.photoUri }} style={{ width: 44, height: 54, borderRadius: 6, borderWidth: 1, borderColor: '#F59E0B' }} contentFit="cover" />
                    ) : (
                      <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.2)', borderWidth: 1.5, borderColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ fontSize: 16, fontFamily: 'Inter_700Bold', color: '#FFFFFF' }}>
                          {selectedMemberToPrint.memberName.slice(0, 2).toUpperCase()}
                        </Text>
                      </View>
                    )}
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 16, fontFamily: 'Inter_700Bold', color: '#FFFFFF' }}>{selectedMemberToPrint.memberName}</Text>
                      <Text style={{ fontSize: 11, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.85)' }}>
                        {selectedMemberToPrint.memberEmail || 'Member'}
                      </Text>
                      <Text style={{ fontSize: 11, fontFamily: 'Inter_700Bold', color: org.cardLayout === 'executive_gold' ? '#FFD700' : '#F59E0B', marginTop: 4 }}>
                        Member ID: {selectedMemberToPrint.id}
                      </Text>
                    </View>
                  </View>

                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text style={{ fontSize: 10, fontFamily: 'Inter_500Medium', color: 'rgba(255,255,255,0.7)' }}>
                      CR80 PVC High-Res Printable Pass (300 DPI)
                    </Text>
                    <Ionicons name="qr-code-outline" size={20} color={org.cardLayout === 'executive_gold' ? '#FFD700' : '#F59E0B'} />
                  </View>
                </View>
              )}

              <TouchableOpacity
                style={[styles.submitWithdrawBtn, { backgroundColor: colors.primary, marginTop: 14 }]}
                onPress={async () => {
                  if (!selectedMemberToPrint) return;
                  const printPayload = `nascard Physical PVC ID Card Spec:\nOrganization: ${org.name}\nName: ${selectedMemberToPrint.memberName}\nEmail: ${selectedMemberToPrint.memberEmail || 'N/A'}\nMember ID: ${selectedMemberToPrint.id}\nFormat: CR80 Standard (85.6mm x 53.98mm)\nPrint Resolution: 300 DPI`;
                  try {
                    await Share.share({ message: printPayload, title: `${selectedMemberToPrint.memberName}_PVC_Card.txt` });
                  } catch (e) {
                    console.warn('Print share error:', e);
                  }
                }}
                activeOpacity={0.85}
              >
                <Ionicons name="print-outline" size={16} color={colors.primaryForeground} />
                <Text style={[styles.submitWithdrawBtnText, { color: colors.primaryForeground }]}>Print / Export CR80 Physical Card Spec</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>

        {/* ── Security PIN Reset Modal (email code; code never shown here) ── */}
        <Modal
          visible={showPinResetModal}
          transparent
          animationType="slide"
          onRequestClose={closePinReset}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.withdrawModalHeader}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Ionicons name="key-outline" size={20} color={colors.primary} />
                  <Text style={[styles.withdrawModalTitle, { color: colors.foreground }]}>Reset Manager PIN</Text>
                </View>
                <TouchableOpacity onPress={closePinReset} accessibilityLabel="Close PIN reset" accessibilityRole="button">
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              {pinResetStep === 'request' ? (
                <>
                  <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 10 }]}>
                    A one-time code will be emailed to the manager email for this organization.
                    The code is never shown in this app — only whoever controls that inbox can reset the PIN.
                  </Text>
                  <Text style={[styles.inputLabel, { color: colors.foreground }]}>Manager email</Text>
                  <TextInput
                    style={[styles.withdrawInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                    placeholder="manager@example.com"
                    placeholderTextColor={colors.mutedForeground}
                    value={pinResetEmail}
                    onChangeText={setPinResetEmail}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!pinResetBusy}
                    accessibilityLabel="Manager email for PIN reset code"
                  />
                  {pinResetError ? (
                    <Text style={{ color: '#EF4444', fontSize: 13, fontFamily: 'Inter_500Medium' }}>{pinResetError}</Text>
                  ) : null}
                  <TouchableOpacity
                    style={[styles.submitWithdrawBtn, { backgroundColor: colors.primary, marginTop: 8, opacity: pinResetBusy ? 0.6 : 1 }]}
                    onPress={handleRequestPinReset}
                    disabled={pinResetBusy}
                    activeOpacity={0.85}
                    accessibilityLabel="Email me a PIN reset code"
                    accessibilityRole="button"
                  >
                    <Text style={[styles.submitWithdrawBtnText, { color: colors.primaryForeground }]}>
                      {pinResetBusy ? 'Sending…' : 'Email Reset Code'}
                    </Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  {pinResetNotice ? (
                    <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 10 }]}>
                      {pinResetNotice}
                    </Text>
                  ) : null}
                  <Text style={[styles.inputLabel, { color: colors.foreground }]}>Code from email</Text>
                  <TextInput
                    style={[styles.withdrawInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                    placeholder="Enter the emailed code"
                    placeholderTextColor={colors.mutedForeground}
                    value={pinResetCode}
                    onChangeText={setPinResetCode}
                    keyboardType="number-pad"
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!pinResetBusy}
                    accessibilityLabel="PIN reset code from email"
                  />
                  <Text style={[styles.inputLabel, { color: colors.foreground }]}>New PIN (6–8 digits)</Text>
                  <TextInput
                    style={[styles.withdrawInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                    placeholder="New manager PIN"
                    placeholderTextColor={colors.mutedForeground}
                    value={pinResetNewPin}
                    onChangeText={setPinResetNewPin}
                    keyboardType="number-pad"
                    secureTextEntry
                    editable={!pinResetBusy}
                    accessibilityLabel="New manager PIN"
                  />
                  <Text style={[styles.inputLabel, { color: colors.foreground }]}>Confirm new PIN</Text>
                  <TextInput
                    style={[styles.withdrawInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                    placeholder="Repeat new PIN"
                    placeholderTextColor={colors.mutedForeground}
                    value={pinResetConfirmPin}
                    onChangeText={setPinResetConfirmPin}
                    keyboardType="number-pad"
                    secureTextEntry
                    editable={!pinResetBusy}
                    accessibilityLabel="Confirm new manager PIN"
                  />
                  {pinResetError ? (
                    <Text style={{ color: '#EF4444', fontSize: 13, fontFamily: 'Inter_500Medium' }}>{pinResetError}</Text>
                  ) : null}
                  <TouchableOpacity
                    style={[styles.submitWithdrawBtn, { backgroundColor: colors.primary, marginTop: 8, opacity: pinResetBusy ? 0.6 : 1 }]}
                    onPress={handleConfirmPinReset}
                    disabled={pinResetBusy}
                    activeOpacity={0.85}
                    accessibilityLabel="Confirm PIN reset"
                    accessibilityRole="button"
                  >
                    <Text style={[styles.submitWithdrawBtnText, { color: colors.primaryForeground }]}>
                      {pinResetBusy ? 'Resetting…' : 'Reset PIN'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => { setPinResetStep('request'); setPinResetError(null); setPinResetNotice(null); }}
                    disabled={pinResetBusy}
                    accessibilityLabel="Request a new reset code"
                    accessibilityRole="button"
                    style={{ alignItems: 'center', paddingVertical: 6 }}
                  >
                    <Text style={{ color: colors.primary, fontSize: 13, fontFamily: 'Inter_600SemiBold' }}>
                      Didn&apos;t get a code? Request another
                    </Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </View>
        </Modal>

        {/* ── Danger Zone: Delete Organization Modal ── */}
        <Modal
          visible={showDeleteOrgModal}
          transparent
          animationType="slide"
          onRequestClose={() => setShowDeleteOrgModal(false)}
        >
          <View style={styles.withdrawModalOverlay}>
            <View style={[styles.withdrawModalCard, { backgroundColor: colors.card, borderColor: '#EF4444' }]}>
              <View style={styles.withdrawModalHeader}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Ionicons name="alert-circle" size={20} color="#EF4444" />
                  <Text style={[styles.withdrawModalTitle, { color: '#EF4444' }]}>Delete Organization</Text>
                </View>
                <TouchableOpacity onPress={() => setShowDeleteOrgModal(false)}>
                  <Ionicons name="close" size={20} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.withdrawModalSub, { color: colors.mutedForeground, marginBottom: 8 }]}>
                This action is IRREVERSIBLE. To confirm, type the full organization name: <Text style={{ fontFamily: 'Inter_700Bold', color: colors.foreground }}>{org.name}</Text>
              </Text>

              <View style={{ gap: 10 }}>
                <TextInput
                  value={deleteConfirmationText}
                  onChangeText={setDeleteConfirmationText}
                  placeholder={`Type "${org.name}"`}
                  placeholderTextColor={colors.mutedForeground}
                  autoCapitalize="none"
                  style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                />
                <TextInput
                  value={deletePinInput}
                  onChangeText={setDeletePinInput}
                  placeholder="Manager Security PIN"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="number-pad"
                  maxLength={6}
                  secureTextEntry
                  style={[styles.withdrawInput, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
                />

                <TouchableOpacity
                  style={[
                    styles.submitWithdrawBtn,
                    {
                      backgroundColor:
                        deleteConfirmationText.trim().toLowerCase() === org.name.trim().toLowerCase()
                          ? '#EF4444'
                          : colors.muted,
                      marginTop: 6,
                    },
                  ]}
                  disabled
                  accessibilityLabel="Permanently delete organization, not available yet"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: true }}
                  activeOpacity={0.85}
                >
                  <Ionicons name="trash" size={18} color="#FFFFFF" />
                  <Text style={[styles.submitWithdrawBtnText, { color: '#FFFFFF' }]}>
                    {'Delete Organization — Not Available Yet'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
    </View>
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
  topTitle: { fontSize: 17, fontFamily: 'Inter_700Bold', flex: 1, textAlign: 'center', marginHorizontal: 8 },
  shareHeaderBtn: { padding: 4 },
  scroll: { padding: 16, gap: 16 },
  dashboardBanner: {
    padding: 18,
    borderRadius: 20,
    gap: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 6,
  },
  dashboardBannerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  dashBannerTag: { fontSize: 10, fontFamily: 'Inter_700Bold', color: 'rgba(255,255,255,0.8)' },
  dashBannerName: { fontSize: 20, fontFamily: 'Inter_700Bold', color: '#FFFFFF', marginTop: 2 },
  dashBannerLoc: { fontSize: 12, fontFamily: 'Inter_400Regular', color: 'rgba(255,255,255,0.85)', marginTop: 2 },
  inviteBadgeBox: { backgroundColor: 'rgba(255,255,255,0.2)', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, alignItems: 'center' },
  inviteBadgeTitle: { fontSize: 9, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  inviteBadgeCode: { fontSize: 15, fontFamily: 'Inter_700Bold', color: '#FFFFFF', marginTop: 2 },
  bannerActions: { flexDirection: 'row', gap: 10 },
  bannerActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 12,
  },
  bannerActionText: { fontSize: 12, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
  ledgerCard: { padding: 16, borderRadius: 18, borderWidth: 1, gap: 14 },
  ledgerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  ledgerTitleBox: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  ledgerTitle: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  feeCutTag: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  feeCutText: { fontSize: 10, fontFamily: 'Inter_700Bold' },
  balanceBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 14, borderRadius: 14, borderWidth: 1 },
  balanceSubLabel: { fontSize: 11, fontFamily: 'Inter_600SemiBold' },
  balanceBigText: { fontSize: 22, fontFamily: 'Inter_700Bold', marginTop: 2 },
  withdrawActionBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10 },
  withdrawActionText: { fontSize: 12, fontFamily: 'Inter_700Bold' },
  ledgerGrid: { flexDirection: 'row', gap: 8 },
  gridBox: { flex: 1, padding: 10, borderRadius: 12, gap: 4 },
  gridLabel: { fontSize: 10, fontFamily: 'Inter_600SemiBold' },
  gridVal: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  payoutHistoryBox: { gap: 8, marginTop: 4 },
  payoutHistoryTitle: { fontSize: 11, fontFamily: 'Inter_700Bold' },
  payoutItem: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8, borderTopWidth: 1 },
  payoutBank: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  payoutRef: { fontSize: 10, fontFamily: 'Inter_400Regular', marginTop: 2 },
  payoutAmount: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  posterCard: { padding: 16, borderRadius: 16, borderWidth: 1, gap: 12 },
  posterHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  posterTitle: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  posterSub: { fontSize: 13, fontFamily: 'Inter_400Regular' },
  qrCenter: { alignItems: 'center', gap: 8, marginVertical: 8 },
  qrBorderBox: { padding: 16, backgroundColor: '#FFFFFF', borderRadius: 16 },
  qrCodeText: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  sharePosterBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 44, borderRadius: 10 },
  sharePosterBtnText: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  rosterHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 },
  sectionTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  rosterCount: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  emptyRoster: { padding: 24, borderRadius: 16, borderWidth: 1, alignItems: 'center', gap: 8 },
  emptyRosterTitle: { fontSize: 15, fontFamily: 'Inter_600SemiBold' },
  emptyRosterSub: { fontSize: 13, fontFamily: 'Inter_400Regular', textAlign: 'center' },
  memberCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: 12, borderWidth: 1 },
  avatarBox: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  memberCardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  memberName: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  statusPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6 },
  statusPillText: { fontSize: 9, fontFamily: 'Inter_700Bold' },
  memberSubText: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 1 },
  revokeBtn: { padding: 8 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  modalBox: { padding: 20, borderTopLeftRadius: 24, borderTopRightRadius: 24, gap: 14 },
  modalHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  modalTitle: { fontSize: 17, fontFamily: 'Inter_700Bold', flex: 1, marginLeft: 8 },
  modalSub: { fontSize: 12, fontFamily: 'Inter_400Regular', lineHeight: 18 },
  tabToggleRow: { flexDirection: 'row', padding: 4, borderRadius: 12, gap: 4 },
  tabToggleBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10, borderRadius: 10 },
  tabToggleText: { fontSize: 12, fontFamily: 'Inter_700Bold' },
  availBox: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 12, borderRadius: 10 },
  availLabel: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  availVal: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  inputGroup: { gap: 6 },
  inputLabel: { fontSize: 12, fontFamily: 'Inter_700Bold' },
  input: { height: 46, borderWidth: 1, borderRadius: 10, paddingHorizontal: 14, fontSize: 14, fontFamily: 'Inter_500Medium' },
  bankChip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1 },
  bankChipText: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  modalSubmitBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 48, borderRadius: 12, marginTop: 8 },
  modalSubmitText: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  exportCsvBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  exportCsvText: { fontSize: 11, fontFamily: 'Inter_700Bold' },
  tierQuotnascard: { padding: 16, borderRadius: 16, borderWidth: 1, gap: 10 },
  tierQuotaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  tierQuotaTitle: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  tierQuotaSub: { fontSize: 12, fontFamily: 'Inter_400Regular' },
  upgradeBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
  upgradeBtnText: { fontSize: 12, fontFamily: 'Inter_700Bold' },
  progressBarBg: { height: 6, borderRadius: 3, width: '100%', overflow: 'hidden' },
  progressBarFill: { height: '100%', borderRadius: 3 },
  tierOptionBox: { padding: 14, borderRadius: 12, borderWidth: 1.5, gap: 4 },
  tierOptionTitle: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  tierOptionPrice: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  tierOptionSub: { fontSize: 12, fontFamily: 'Inter_400Regular', lineHeight: 16 },
  withdrawModalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  withdrawModalCard: { width: '100%', maxWidth: 440, borderRadius: 20, borderWidth: 1, padding: 20, gap: 10 },
  withdrawModalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  withdrawModalTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  withdrawModalSub: { fontSize: 13, fontFamily: 'Inter_400Regular', lineHeight: 18 },
  withdrawInput: { height: 46, borderRadius: 10, borderWidth: 1, paddingHorizontal: 14, fontSize: 14, fontFamily: 'Inter_500Medium' },
  submitWithdrawBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 48, borderRadius: 12 },
  submitWithdrawBtnText: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  activeInfoSub: { fontSize: 13, fontFamily: 'Inter_400Regular' },
  withdrawActionBtnText: { fontSize: 12, fontFamily: 'Inter_700Bold' },
});
