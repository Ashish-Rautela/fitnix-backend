import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import {
  MEMBERSHIP_STATUS,
  SAAS_SUBSCRIPTION_STATUS,
  STATUS,
} from '../constants/roles.mjs';
import { AppError } from '../utils/response.mjs';

let cachedDocClient;

export function getDocClient() {
  if (!cachedDocClient) {
    const client = new DynamoDBClient({});
    cachedDocClient = DynamoDBDocumentClient.from(client, {
      marshallOptions: {
        removeUndefinedValues: true,
      },
    });
  }
  return cachedDocClient;
}

function resolveDomainTableName(envVarName) {
  const tableName = process.env[envVarName] || process.env.GYM_CORE_TABLE;
  if (!tableName) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      `${envVarName} environment variable is not configured`
    );
  }
  return tableName;
}

export const getUsersTableName = () => resolveDomainTableName('USERS_TABLE');
export const getGymsTableName = () => resolveDomainTableName('GYMS_TABLE');
export const getMembersTableName = () => resolveDomainTableName('MEMBERS_TABLE');
export const getAttendanceTableName = () => resolveDomainTableName('ATTENDANCE_TABLE');
export const getStaffTableName = () => resolveDomainTableName('STAFF_TABLE');
export const getLeadsTableName = () => resolveDomainTableName('LEADS_TABLE');

export function getGymCoreTableName() {
  const tableName = process.env.GYM_CORE_TABLE;
  if (!tableName) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'GYM_CORE_TABLE environment variable is not configured'
    );
  }
  return tableName;
}

export function getSaaSBillingTableName() {
  const tableName = process.env.SAAS_BILLING_TABLE;
  if (!tableName) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'SAAS_BILLING_TABLE environment variable is not configured'
    );
  }
  return tableName;
}

export function getPlansTableName() {
  const tableName = process.env.PLANS_TABLE;
  if (!tableName) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'PLANS_TABLE environment variable is not configured'
    );
  }
  return tableName;
}

export const keys = {
  userProfile: (userId) => ({ PK: `USER#${userId}`, SK: 'PROFILE' }),
  userGym: (userId, gymId) => ({ PK: `USER#${userId}`, SK: `GYM#${gymId}` }),
  gymUser: (gymId, userId) => ({ PK: `GYM#${gymId}`, SK: `USER#${userId}` }),
  gymProfile: (gymId) => ({ PK: `GYM#${gymId}`, SK: 'PROFILE' }),
  gymSettings: (gymId) => ({ PK: `GYM#${gymId}`, SK: 'SETTINGS' }),
  member: (gymId, memberId) => ({ PK: `GYM#${gymId}`, SK: `MEMBER#${memberId}` }),
  plan: (gymId, planId) => ({ PK: `GYM#${gymId}`, SK: `PLAN#${planId}` }),
  membership: (gymId, memberId, assignmentKey) => ({
    PK: `GYM#${gymId}`,
    SK: `MEMBERSHIP#${memberId}#${assignmentKey}`,
  }),
  attendanceQr: (gymId) => ({ PK: `GYM#${gymId}`, SK: 'ATTENDANCE_QR' }),
  attendance: (gymId, date, memberId, suffix = null) => ({
    PK: `GYM#${gymId}`,
    SK: suffix
      ? `ATTENDANCE#${date}#${memberId}#${suffix}`
      : `ATTENDANCE#${date}#${memberId}`,
  }),
  staff: (gymId, staffId) => ({ PK: `GYM#${gymId}`, SK: `STAFF#${staffId}` }),
  staffInvite: (gymId, email) => ({ PK: `GYM#${gymId}`, SK: `STAFF_INVITE#${email}` }),
  staffAttendance: (gymId, date, staffId) => ({
    PK: `GYM#${gymId}`,
    SK: `STAFF_ATTENDANCE#${date}#${staffId}`,
  }),
  lead: (gymId, leadId) => ({ PK: `GYM#${gymId}`, SK: `LEAD#${leadId}` }),
  saasSubscription: (gymId) => ({ PK: `GYM#${gymId}`, SK: 'SUBSCRIPTION' }),
  saasCheckout: (gymId, checkoutId) => ({ PK: `GYM#${gymId}`, SK: `CHECKOUT#${checkoutId}` }),
  saasPayment: (gymId, paidAt, paymentId) => ({
    PK: `GYM#${gymId}`,
    SK: `SAAS_PAYMENT#${paidAt}#${paymentId}`,
  }),
  memberPayment: (gymId, paidAt, paymentId) => ({
    PK: `GYM#${gymId}`,
    SK: `MEMBER_PAYMENT#${paidAt}#${paymentId}`,
  }),
  idempotencyRecord: (gymId, scope, keyHash) => ({
    PK: `GYM#${gymId}`,
    SK: `IDEMPOTENCY#${scope}#${keyHash}`,
  }),
  razorpayPaymentClaim: (paymentId) => ({
    PK: 'PAYMENT_CLAIM#RAZORPAY',
    SK: `PAYMENT#${paymentId}`,
  }),
  razorpayWebhookEvent: (eventId) => ({
    PK: 'WEBHOOK#RAZORPAY',
    SK: `EVENT#${eventId}`,
  }),
  saasPlan: (planCode) => ({
    planCode: String(planCode || '').trim().toUpperCase(),
  }),
};

export function formatUserProfile(item) {
  if (!item) return null;
  return {
    userId: item.userId,
    email: item.email ?? null,
    username: item.username ?? null,
    name: item.name ?? null,
    authProvider: item.authProvider ?? null,
    onboardingCompleted: Boolean(item.onboardingCompleted),
    defaultGymId: item.defaultGymId ?? null,
    hasSubscription: Boolean(item.hasSubscription),
    subscriptionStatus: item.subscriptionStatus || SAAS_SUBSCRIPTION_STATUS.NONE,
    subscriptionPlanCode: item.subscriptionPlanCode ?? null,
    subscriptionExpiresAt: item.subscriptionExpiresAt ?? null,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatUserGym(item) {
  if (!item) return null;
  return {
    gymId: item.gymId,
    gymName: item.gymName,
    role: item.role,
    status: item.status,
    joinedAt: item.joinedAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatMember(item, now = new Date()) {
  if (!item) return null;
  const endDate = item.membershipEndDate ?? null;
  const todayIso = now.toISOString().slice(0, 10);
  let membershipStatus = item.membershipStatus || MEMBERSHIP_STATUS.NONE;
  if (membershipStatus === MEMBERSHIP_STATUS.ACTIVE && endDate && endDate < todayIso) {
    membershipStatus = MEMBERSHIP_STATUS.EXPIRED;
  }

  return {
    memberId: item.memberId,
    gymId: item.gymId,
    fullName: item.fullName,
    phone: item.phone,
    email: item.email ?? null,
    gender: item.gender ?? null,
    dateOfBirth: item.dateOfBirth ?? null,
    address: item.address ?? null,
    emergencyContact: item.emergencyContact ?? null,
    notes: item.notes ?? null,
    status: item.status || STATUS.ACTIVE,
    currentPlanId: item.currentPlanId ?? null,
    currentPlanName: item.currentPlanName ?? null,
    planPrice: item.planPrice ?? null,
    currency: item.currency ?? null,
    membershipStartDate: item.membershipStartDate ?? null,
    membershipEndDate: endDate,
    membershipStatus,
    allowMultipleCheckins: Boolean(item.allowMultipleCheckins),
    mustChangePassword: Boolean(item.mustChangePassword),
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatAttendance(item) {
  if (!item) return null;
  return {
    checkInId: item.checkInId,
    gymId: item.gymId,
    memberId: item.memberId,
    memberName: item.memberName ?? null,
    date: item.date,
    checkedInAt: item.checkedInAt,
    checkedOutAt: item.checkedOutAt ?? null,
    method: item.method,
    markedBy: item.markedBy ?? null,
    notes: item.notes ?? null,
  };
}

export function formatMembershipRecord(item) {
  if (!item) return null;
  return {
    assignmentId: item.assignmentId,
    gymId: item.gymId,
    memberId: item.memberId,
    planId: item.planId,
    planName: item.planName,
    durationDays: item.durationDays,
    price: item.price,
    currency: item.currency || 'USD',
    startDate: item.startDate,
    endDate: item.endDate,
    notes: item.notes ?? null,
    assignedBy: item.assignedBy ?? null,
    createdAt: item.createdAt ?? null,
  };
}

export function formatGymProfile(item, now = new Date()) {
  if (!item) return null;
  const sub = formatSaasSubscription(item, now);
  return {
    gymId: item.gymId,
    gymName: item.gymName,
    ownerId: item.ownerId,
    location: item.location || null,
    phone: item.phone ?? null,
    description: item.description ?? null,
    operatingHours: item.operatingHours ?? null,
    status: item.status || STATUS.ACTIVE,
    hasSubscription: sub.hasActiveAccess,
    subscriptionStatus: sub.status,
    subscriptionPlanCode: sub.planCode,
    subscriptionExpiresAt: sub.currentPeriodEnd,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatGymSettings(
  item,
  { includeDefaultPassword = false, defaultGymName = null } = {}
) {
  if (!item) return null;
  const usingCustom = Boolean(item.defaultMemberPasswordHash);
  const formatted = {
    gymId: item.gymId,
    timezone: item.timezone || 'UTC',
    currency: item.currency || 'USD',
    checkinMode: item.checkinMode || 'QR_AND_MANUAL',
    autoRenewReminderDays: item.autoRenewReminderDays ?? 7,
    usingCustomDefaultMemberPassword: usingCustom,
    updatedAt: item.updatedAt ?? null,
  };
  if (includeDefaultPassword) {
    formatted.defaultMemberPassword = usingCustom
      ? item.defaultMemberPassword ?? null
      : defaultGymName ?? null;
  }
  return formatted;
}

export function formatStaff(item) {
  if (!item) return null;
  return {
    staffId: item.staffId,
    gymId: item.gymId,
    fullName: item.fullName,
    phone: item.phone,
    email: item.email ?? null,
    role: item.role,
    specialization: item.specialization ?? null,
    salary: item.salary ?? null,
    joiningDate: item.joiningDate ?? null,
    linkedUserId: item.linkedUserId ?? null,
    inviteStatus: item.inviteStatus ?? (item.linkedUserId ? 'LINKED' : 'DIRECTORY_ONLY'),
    status: item.status || STATUS.ACTIVE,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatStaffAttendance(item) {
  if (!item) return null;
  return {
    checkInId: item.checkInId,
    gymId: item.gymId,
    staffId: item.staffId,
    staffName: item.staffName ?? null,
    role: item.role ?? null,
    date: item.date,
    checkedInAt: item.checkedInAt,
    checkedOutAt: item.checkedOutAt ?? null,
    notes: item.notes ?? null,
    markedBy: item.markedBy ?? null,
  };
}

export function formatLead(item) {
  if (!item) return null;
  return {
    leadId: item.leadId,
    gymId: item.gymId,
    fullName: item.fullName,
    phone: item.phone,
    email: item.email ?? null,
    source: item.source || 'OTHER',
    status: item.status || 'NEW',
    interestedPlanId: item.interestedPlanId ?? null,
    assignedStaffId: item.assignedStaffId ?? null,
    referredByMemberId: item.referredByMemberId ?? null,
    followUpDate: item.followUpDate ?? null,
    notes: item.notes ?? null,
    convertedMemberId: item.convertedMemberId ?? null,
    convertedAt: item.convertedAt ?? null,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatPlan(item) {
  if (!item) return null;
  return {
    planId: item.planId,
    gymId: item.gymId,
    name: item.name,
    description: item.description ?? null,
    durationDays: item.durationDays,
    price: item.price,
    currency: item.currency || 'USD',
    features: Array.isArray(item.features) ? item.features : [],
    status: item.status || STATUS.ACTIVE,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

/**
 * Resolves a gym's subscription state directly from its GymsTable PROFILE record
 * (supports manual DynamoDB edits to subscriptionStatus as well as Razorpay billing periods).
 */
export function formatSaasSubscription(item, now = new Date()) {
  if (!item) {
    return {
      planCode: null,
      planName: null,
      status: SAAS_SUBSCRIPTION_STATUS.NONE,
      hasActiveAccess: false,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      billingMode: null,
      amountInr: null,
      currency: 'INR',
      autoRenew: false,
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: null,
      lastPaymentId: null,
      updatedAt: null,
    };
  }

  const nowIso = now.toISOString();
  const rawStatusValue = item.subscriptionStatus ?? item.status;
  const rawStatus =
    typeof rawStatusValue === 'string' && rawStatusValue.trim()
      ? rawStatusValue.trim().toUpperCase()
      : SAAS_SUBSCRIPTION_STATUS.NONE;

  const periodStart = item.subscriptionStartedAt ?? item.currentPeriodStart ?? null;
  const periodEnd = item.subscriptionExpiresAt ?? item.currentPeriodEnd ?? null;
  const hasExpiryDate = typeof periodEnd === 'string' && periodEnd.trim().length > 0;
  const isWithinPeriod = hasExpiryDate && periodEnd > nowIso;
  const cancelAtPeriodEnd = Boolean(item.subscriptionCancelAtPeriodEnd ?? item.cancelAtPeriodEnd);

  let effectiveStatus = rawStatus;
  if (effectiveStatus === SAAS_SUBSCRIPTION_STATUS.ACTIVE && hasExpiryDate && !isWithinPeriod) {
    effectiveStatus = SAAS_SUBSCRIPTION_STATUS.EXPIRED;
  } else if (
    effectiveStatus === SAAS_SUBSCRIPTION_STATUS.CANCELLED &&
    hasExpiryDate &&
    !isWithinPeriod
  ) {
    effectiveStatus = SAAS_SUBSCRIPTION_STATUS.EXPIRED;
  }

  const hasActiveAccess =
    effectiveStatus === SAAS_SUBSCRIPTION_STATUS.ACTIVE ||
    (effectiveStatus === SAAS_SUBSCRIPTION_STATUS.CANCELLED && cancelAtPeriodEnd);

  return {
    planCode: item.subscriptionPlanCode ?? item.planCode ?? null,
    planName: item.subscriptionPlanName ?? item.planName ?? null,
    status: effectiveStatus,
    hasActiveAccess,
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
    billingMode: item.subscriptionBillingMode ?? item.billingMode ?? null,
    amountInr: item.subscriptionAmountInr ?? item.amountInr ?? null,
    currency: item.subscriptionCurrency || item.currency || 'INR',
    autoRenew: Boolean(item.subscriptionAutoRenew ?? item.autoRenew),
    cancelAtPeriodEnd,
    razorpaySubscriptionId: item.razorpaySubscriptionId ?? null,
    lastPaymentId: item.lastPaymentId ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatSaasPayment(item) {
  if (!item) return null;
  return {
    paymentId: item.paymentId,
    gymId: item.gymId,
    checkoutId: item.checkoutId ?? null,
    planCode: item.planCode,
    planName: item.planName ?? 'Basic',
    amount: item.amount,
    amountPaise: item.amountPaise,
    currency: item.currency || 'INR',
    billingMode: item.billingMode ?? null,
    method: item.method ?? null,
    status: item.status,
    receiptNumber: item.receiptNumber ?? null,
    razorpayOrderId: item.razorpayOrderId ?? null,
    razorpaySubscriptionId: item.razorpaySubscriptionId ?? null,
    periodStart: item.periodStart ?? null,
    periodEnd: item.periodEnd ?? null,
    paidByUserId: item.paidByUserId ?? null,
    paidAt: item.paidAt ?? null,
  };
}

export function formatMemberPayment(item) {
  if (!item) return null;
  return {
    paymentId: item.paymentId,
    gymId: item.gymId,
    memberId: item.memberId,
    memberName: item.memberName ?? null,
    planId: item.planId ?? null,
    planName: item.planName ?? null,
    amount: item.amount,
    currency: item.currency || 'INR',
    paymentMethod: item.paymentMethod,
    paymentType: item.paymentType,
    status: item.status,
    referenceNumber: item.referenceNumber ?? null,
    notes: item.notes ?? null,
    paidAt: item.paidAt,
    recordedBy: item.recordedBy ?? null,
    voidedAt: item.voidedAt ?? null,
    voidedBy: item.voidedBy ?? null,
    voidReason: item.voidReason ?? null,
    createdAt: item.createdAt ?? null,
  };
}

/**
 * Formats a SaaS plan item from the dedicated plans table.
 * Coming Soon / non-purchasable plans strictly omit price fields.
 */
export function formatSaasPlan(item) {
  if (!item) return null;
  const comingSoon = Boolean(item.comingSoon);
  const purchasable = !comingSoon && item.purchasable !== false;
  const numericPrice = Number(item.priceInr);
  const hasValidPrice = purchasable && Number.isFinite(numericPrice) && numericPrice >= 1;
  const priceInr = hasValidPrice ? Number(numericPrice.toFixed(2)) : null;

  return {
    planCode: item.planCode,
    name: item.name || item.planCode,
    tagline: item.tagline ?? '',
    priceInr,
    amountPaise: hasValidPrice ? Math.round(priceInr * 100) : null,
    currency: purchasable ? item.currency || 'INR' : null,
    billingPeriodDays: purchasable ? Number(item.billingPeriodDays) || 30 : null,
    intervalLabel: purchasable ? item.intervalLabel || 'month' : null,
    purchasable,
    comingSoon,
    badge: item.badge ?? (comingSoon ? 'Coming Soon' : null),
    razorpayPlanId: purchasable && item.razorpayPlanId ? String(item.razorpayPlanId).trim() : null,
    displayOrder: Number.isFinite(Number(item.displayOrder)) ? Number(item.displayOrder) : 99,
    features: Array.isArray(item.features) ? item.features : [],
    updatedAt: item.updatedAt ?? null,
  };
}

export function encodeCursor(lastEvaluatedKey) {
  if (!lastEvaluatedKey) return null;
  return Buffer.from(JSON.stringify(lastEvaluatedKey), 'utf8').toString('base64url');
}

export function decodeCursor(token, expectedPk = null) {
  if (!token) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.PK !== 'string' ||
      typeof parsed.SK !== 'string' ||
      (expectedPk && parsed.PK !== expectedPk)
    ) {
      throw new Error('Invalid cursor shape');
    }
    return { PK: parsed.PK, SK: parsed.SK };
  } catch {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid pagination cursor');
  }
}

export function buildUpdateExpression(updates) {
  const entries = Object.entries(updates).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'No valid fields provided for update');
  }

  const names = {};
  const values = {};
  const setClauses = [];

  entries.forEach(([field, value], idx) => {
    const nameKey = `#f${idx}`;
    const valKey = `:v${idx}`;
    names[nameKey] = field;
    values[valKey] = value;
    setClauses.push(`${nameKey} = ${valKey}`);
  });

  return {
    UpdateExpression: `SET ${setClauses.join(', ')}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}

export function mapDynamoError(err, { firstConditionCode, firstConditionMessage } = {}) {
  if (err instanceof AppError) {
    return err;
  }

  const name = err?.name || err?.__type || '';

  if (name === 'TransactionCanceledException') {
    const reasons = err?.CancellationReasons || [];
    if (firstConditionCode && reasons[0]?.Code === 'ConditionalCheckFailed') {
      return new AppError(
        409,
        firstConditionCode,
        firstConditionMessage || 'Request conflicted with existing records'
      );
    }
    if (reasons.some((r) => r?.Code === 'ConditionalCheckFailed')) {
      return new AppError(
        409,
        ERROR_CODES.TRANSACTION_FAILED,
        'Request conflicted with existing records'
      );
    }
    return new AppError(
      503,
      ERROR_CODES.TRANSACTION_FAILED,
      'Unable to complete database transaction. Please try again.'
    );
  }

  if (name === 'ConditionalCheckFailedException') {
    return new AppError(
      409,
      ERROR_CODES.TRANSACTION_FAILED,
      'Record state changed concurrently. Please retry.'
    );
  }

  if (
    name === 'ProvisionedThroughputExceededException' ||
    name === 'RequestLimitExceeded' ||
    name === 'ThrottlingException'
  ) {
    return new AppError(
      429,
      ERROR_CODES.RATE_LIMITED,
      'Service is temporarily busy. Please wait and retry.'
    );
  }

  return new AppError(
    503,
    ERROR_CODES.INTERNAL_ERROR,
    'Database operation failed. Please try again later.'
  );
}
