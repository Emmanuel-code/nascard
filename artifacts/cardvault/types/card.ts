export type CardType = 'id' | 'health' | 'loyalty' | 'membership';
export type ProfileType = 'personal' | 'work' | 'student';
export type BarcodeFormat = 'qr' | 'code128' | 'code39';

export interface Card {
  id: string;
  profileId: ProfileType;
  cardType: CardType;
  title: string;
  nameOnCard: string;
  idNumber: string;
  expiryDate: string;
  frontImageUri: string | null;
  backImageUri: string | null;
  barcodeFormat: BarcodeFormat;
  barcodeValue: string;
  notes: string;
  isPartnerIssued: boolean;
  isSample?: boolean;
  isPinned?: boolean;
  orgId?: string;
  orgName?: string;
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
  logoUri?: string;
  cardPattern?: string;
  cardLayout?: 'corporate_blue' | 'medical_green' | 'executive_gold' | 'creative_purple' | 'academic_navy' | 'event_orange';
  visibleFieldLimit?: number;
  customFields?: Record<string, string>;
  verificationToken?: string;
  memberId?: string;
  status?: 'active' | 'revoked' | 'expired' | 'pending' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface CustomFieldSchema {
  key: string;
  label: string;
  type: 'text' | 'number' | 'email' | 'phone' | 'date';
  required: boolean;
  placeholder?: string;
}

export interface OrganizationPayoutRecord {
  id: string;
  amount: number;
  status: 'completed' | 'pending' | 'failed';
  bankName: string;
  accountNumber: string;
  accountName: string;
  requestedAt: string;
  reference: string;
}

export interface Organization {
  id: string;
  name: string;
  category: 'gym' | 'school' | 'club' | 'corporate' | 'community' | 'church' | 'event';
  description: string;
  location: string;
  managerName: string;
  managerEmail: string;
  primaryColor: string;
  secondaryColor?: string;
  accentColor: string;
  logoUri?: string;
  cardPattern?: string;
  cardLayout?: 'corporate_blue' | 'medical_green' | 'executive_gold' | 'creative_purple' | 'academic_navy' | 'event_orange';
  visibleFieldLimit?: number;
  badgeStyle: 'holographic' | 'gold' | 'minimal' | 'modern';
  customFields: CustomFieldSchema[];
  membershipFee: number;
  membershipFeeInterval: 'one_time' | 'monthly' | 'yearly' | 'free';
  membershipFeeDescription: string;
  tier: 'starter' | 'pro' | 'enterprise';
  billingCycle?: 'monthly' | 'yearly';
  requirePhoto?: boolean;
  idGenerationMode?: 'member_provided' | 'auto_generated';
  memberLimit: number;
  activeMemberCount: number;
  // Only present on manager/creator DTOs and when fetched by invite code;
  // the public org DTO omits it.
  inviteCode?: string;
  inviteExpiresAt?: string | null;
  createdAt: string;
  managerPin?: string;
  createIdempotencyKey?: string;
  totalGrossRevenue?: number;
  platformFeeCollected?: number;
  netBalance?: number;
  totalWithdrawn?: number;
  payoutBankDetails?: {
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
  };
  payoutHistory?: OrganizationPayoutRecord[];
  coAdmins?: { email: string; name: string; role: 'admin' | 'co_owner'; addedAt: string }[];
  country?: string;        // ISO 3166-1 alpha-2, e.g. 'GH', 'NG', 'US', 'GB'
  currency?: string;       // ISO 4217, e.g. 'GHS', 'NGN', 'USD', 'GBP'
  withdrawalRegion?: 'gh' | 'ng' | 'manual';
  // Server verification of the organization itself. Anything other than
  // 'verified' must be shown to members as not verified — an org can be
  // created by anyone, so absence of this field is NOT a trust signal.
  verificationStatus?: 'unverified' | 'pending' | 'verified' | 'rejected' | (string & {});
  // When true, joining (free or paid) only creates a pending application;
  // a manager must approve before a pass is issued.
  joinApprovalRequired?: boolean;
}

export interface OrgMember {
  id: string;
  orgId: string;
  memberName: string;
  memberEmail?: string;
  customFieldsData: Record<string, string>;
  photoUri?: string | null;
  cardId?: string;
  status: 'active' | 'expired' | 'revoked' | 'pending' | 'rejected';
  // Consent / minor declarations captured at join (manager DTO only).
  consentAccepted?: boolean;
  consentAcceptedAt?: string;
  isMinor?: boolean;
  guardianName?: string;
  guardianContact?: string;
  guardianConsent?: boolean;
  revokedAt?: string | null;
  // Server-issued only; manager roster DTOs/exports must not carry it.
  verificationToken?: string;
  joinedAt: string;
  expiresAt?: string;
}

export interface UserProfile {
  displayName: string;
  email: string;
  phone: string;
  activeProfile: ProfileType;
  hasCompletedOnboarding: boolean;
  appLockEnabled: boolean;
  notificationsEnabled: boolean;
  pinHash?: string;
  lockTimeoutMinutes?: number;
  geminiApiKey?: string;
}

export type ExpiryStatus = 'valid' | 'expiring' | 'expired';

export function getExpiryStatus(expiryDate: string): ExpiryStatus {
  if (!expiryDate) return 'valid';
  const expiry = new Date(expiryDate);
  const now = new Date();
  const diff = expiry.getTime() - now.getTime();
  const days = diff / (1000 * 60 * 60 * 24);
  if (days < 0) return 'expired';
  if (days < 7) return 'expiring';
  return 'valid';
}

export function getDaysUntilExpiry(expiryDate: string): number {
  if (!expiryDate) return 9999;
  const expiry = new Date(expiryDate);
  const diff = expiry.getTime() - Date.now();
  if (isNaN(diff)) return 9999;
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

export function formatExpiry(expiryDate: string): string {
  if (!expiryDate) return '';
  const d = new Date(expiryDate);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear()).slice(2);
  return `${month}/${year}`;
}
