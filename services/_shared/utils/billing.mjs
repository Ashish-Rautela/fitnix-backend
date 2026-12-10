import { GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import {
  ENTITY_TYPES,
  PAYMENT_STATUS,
  SAAS_PLANS,
  SAAS_SUBSCRIPTION_STATUS,
} from '../constants/roles.mjs';
import {
  formatSaasPayment,
  formatSaasPlan,
  formatSaasSubscription,
  getGymsTableName,
  keys,
  mapDynamoError,
} from '../database/dynamo.mjs';
import { buildCompleteIdempotencyTransactItem } from './idempotency.mjs';
import { AppError } from './response.mjs';

export const BASIC_PLAN_PRICE_INR = 499;
export const BASIC_PLAN_AMOUNT_PAISE = 49900;
export const BASIC_PLAN_PERIOD_DAYS = 30;

/**
 * Default seed records written once (attribute_not_exists) to PlansTable.
 * Owners can edit priceInr directly in DynamoDB PlansTable (e.g., to 1 for live INR 1 testing)
 * without redeploying; Premium omits price fields strictly while Coming Soon.
 */
export const DEFAULT_PLAN_SEEDS = Object.freeze({
  BASIC: Object.freeze({
    planCode: SAAS_PLANS.BASIC,
    name: 'Basic',
    tagline: 'Everything your gym needs to operate digitally in one workspace',
    priceInr: BASIC_PLAN_PRICE_INR,
    currency: 'INR',
    billingPeriodDays: BASIC_PLAN_PERIOD_DAYS,
    intervalLabel: 'month',
    purchasable: true,
    comingSoon: false,
    badge: 'Most Popular',
    displayOrder: 1,
    features: [
      'Unlimited members, plans & renewal tracking',
      'Permanent gym QR check-in & manual attendance',
      'Staff directory, invites & attendance tracking',
      'CRM leads pipeline & 1-click member conversion',
      'Business analytics dashboard & member fee ledger',
    ],
  }),
  PREMIUM: Object.freeze({
    planCode: SAAS_PLANS.PREMIUM,
    name: 'Premium',
    tagline: 'Automated WhatsApp messaging, branded mobile apps & growth automation',
    comingSoon: true,
    purchasable: false,
    badge: 'Coming Soon',
    displayOrder: 2,
    features: [
      'WhatsApp Automation (expiry alerts, dues & digital receipts)',
      'Dedicated Android & iOS Mobile Apps for owners & members',
      'Automated Lead Follow-ups & Smart Retention Campaigns',
      'Priority Onboarding & Dedicated Growth Support',
    ],
  }),
});

export const BILLING_PLANS = Object.freeze({
  BASIC: Object.freeze(formatSaasPlan(DEFAULT_PLAN_SEEDS.BASIC)),
  PREMIUM: Object.freeze(formatSaasPlan(DEFAULT_PLAN_SEEDS.PREMIUM)),
});

export function getPublicPlanCatalog() {
  return [BILLING_PLANS.BASIC, BILLING_PLANS.PREMIUM];
}

/**
 * Idempotently seeds missing default plans into DynamoDB PlansTable using attribute_not_exists
 * so manual price edits (e.g. lowering Basic to Rs. 1 for testing) are never overwritten.
 */
export async function seedMissingPlans({
  docClient,
  plansTableName,
  onlyCodes = null,
  now = new Date(),
}) {
  if (!plansTableName) return [];
  const nowIso = now.toISOString();
  const targets = onlyCodes
    ? onlyCodes.map((c) => DEFAULT_PLAN_SEEDS[c]).filter(Boolean)
    : Object.values(DEFAULT_PLAN_SEEDS);

  const seeded = [];
  for (const seed of targets) {
    const item = {
      ...seed,
      features: [...seed.features],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    try {
      await docClient.send(
        new PutCommand({
          TableName: plansTableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(planCode)',
        })
      );
      seeded.push(item);
    } catch (err) {
      if (err?.name !== 'ConditionalCheckFailedException') {
        throw mapDynamoError(err);
      }
    }
  }
  return seeded;
}

/**
 * Fetches all active SaaS plans from DynamoDB PlansTable, auto-seeding defaults if missing.
 */
export async function getPlansCatalog({ docClient, plansTableName, now = new Date() } = {}) {
  if (!plansTableName) {
    return getPublicPlanCatalog();
  }

  let res;
  try {
    res = await docClient.send(new ScanCommand({ TableName: plansTableName }));
  } catch (err) {
    throw mapDynamoError(err);
  }

  let rawItems = (res?.Items || []).filter((item) => item && item.status !== 'ARCHIVED');
  const existingCodes = new Set(rawItems.map((i) => i.planCode));
  const missingDefaults = Object.keys(DEFAULT_PLAN_SEEDS).filter((c) => !existingCodes.has(c));

  if (missingDefaults.length > 0) {
    await seedMissingPlans({ docClient, plansTableName, onlyCodes: missingDefaults, now });
    try {
      const refetch = await docClient.send(new ScanCommand({ TableName: plansTableName }));
      rawItems = (refetch?.Items || []).filter((item) => item && item.status !== 'ARCHIVED');
    } catch (err) {
      throw mapDynamoError(err);
    }
  }

  return rawItems
    .map(formatSaasPlan)
    .filter(Boolean)
    .sort((a, b) => a.displayOrder - b.displayOrder || a.planCode.localeCompare(b.planCode));
}

/**
 * Fetches one authoritative plan definition directly from DynamoDB PlansTable.
 */
export async function getSaasPlanByCode({ docClient, plansTableName, planCode, now = new Date() }) {
  const code = String(planCode || '').trim().toUpperCase();
  if (!code) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'planCode is required');
  }

  if (!plansTableName) {
    const fallback = BILLING_PLANS[code];
    if (!fallback) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Unsupported subscription planCode');
    }
    return fallback;
  }

  let res;
  try {
    res = await docClient.send(
      new GetCommand({
        TableName: plansTableName,
        Key: keys.saasPlan(code),
      })
    );
  } catch (err) {
    throw mapDynamoError(err);
  }

  let item = res?.Item;
  if (!item && DEFAULT_PLAN_SEEDS[code]) {
    await seedMissingPlans({ docClient, plansTableName, onlyCodes: [code], now });
    try {
      const refetch = await docClient.send(
        new GetCommand({
          TableName: plansTableName,
          Key: keys.saasPlan(code),
        })
      );
      item = refetch?.Item;
    } catch (err) {
      throw mapDynamoError(err);
    }
  }

  if (!item || item.status === 'ARCHIVED') {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Unsupported subscription planCode');
  }

  return formatSaasPlan(item);
}

export function addDaysToIso(isoString, days) {
  const dt = new Date(isoString);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString();
}

export function computeSubscriptionPeriod({
  existingSubscription,
  periodDays = BASIC_PLAN_PERIOD_DAYS,
  subscriptionEntity = null,
  now = new Date(),
}) {
  const nowIso = now.toISOString();
  if (
    subscriptionEntity &&
    typeof subscriptionEntity.current_end === 'number' &&
    subscriptionEntity.current_end > Math.floor(now.getTime() / 1000)
  ) {
    const startSec = subscriptionEntity.current_start || Math.floor(now.getTime() / 1000);
    return {
      periodStart: new Date(startSec * 1000).toISOString(),
      periodEnd: new Date(subscriptionEntity.current_end * 1000).toISOString(),
    };
  }

  const existingEnd = existingSubscription?.currentPeriodEnd;
  if (
    existingSubscription?.status === SAAS_SUBSCRIPTION_STATUS.ACTIVE &&
    existingEnd &&
    existingEnd > nowIso
  ) {
    return {
      periodStart: existingSubscription.currentPeriodStart || nowIso,
      periodEnd: addDaysToIso(existingEnd, periodDays),
    };
  }

  return {
    periodStart: nowIso,
    periodEnd: addDaysToIso(nowIso, periodDays),
  };
}

export async function findCheckoutByRazorpayEntity(db, saasTableName, razorpayEntityId, expectedGymId = null) {
  if (!razorpayEntityId) return null;
  let res;
  try {
    res = await db.send(
      new QueryCommand({
        TableName: saasTableName,
        IndexName: 'GSI1',
        KeyConditionExpression:
          expectedGymId
            ? 'GSI1PK = :pk AND GSI1SK = :sk'
            : 'GSI1PK = :pk',
        ExpressionAttributeValues: {
          ':pk': `RAZORPAY#${razorpayEntityId}`,
          ...(expectedGymId ? { ':sk': `GYM#${expectedGymId}` } : {}),
        },
        Limit: 5,
      })
    );
  } catch (err) {
    throw mapDynamoError(err);
  }
  return (res?.Items || []).find((item) => item.entityType === ENTITY_TYPES.SAAS_CHECKOUT) || null;
}

export async function buildUserSubscriptionSyncItem({
  docClient,
  usersTableName = process.env.USERS_TABLE || process.env.GYM_CORE_TABLE || null,
  userId,
  subscription,
  nowIso,
}) {
  if (!usersTableName || !userId) return null;

  let userProfile = null;
  try {
    const userRes = await docClient.send(
      new GetCommand({ TableName: usersTableName, Key: keys.userProfile(userId) })
    );
    userProfile = userRes?.Item || null;
  } catch {
    userProfile = null;
  }

  if (!userProfile) return null;

  return {
    Update: {
      TableName: usersTableName,
      Key: keys.userProfile(userId),
      UpdateExpression:
        'SET hasSubscription = :hasSub, subscriptionStatus = :subStatus, subscriptionPlanCode = :subPlan, subscriptionExpiresAt = :subExp, updatedAt = :now',
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: {
        ':hasSub': Boolean(subscription?.hasActiveAccess),
        ':subStatus': subscription?.status || SAAS_SUBSCRIPTION_STATUS.NONE,
        ':subPlan': subscription?.planCode ?? null,
        ':subExp': subscription?.currentPeriodEnd ?? null,
        ':now': nowIso,
      },
    },
  };
}

/**
 * Executes a single ACID DynamoDB transaction activating/extending a gym's subscription
 * directly on GymsTable (PK: GYM#<gymId>, SK: PROFILE), recording the ledger in SaaSBillingTable,
 * and syncing owner visibility fields onto UsersTable.
 */
export async function commitRazorpayPaymentTransaction({
  docClient,
  saasTableName,
  gymsTableName = getGymsTableName(),
  usersTableName = process.env.USERS_TABLE || process.env.GYM_CORE_TABLE || null,
  gymId,
  checkoutIntent = null,
  planRecord = null,
  paymentEntity,
  subscriptionEntity = null,
  paidByUserId = null,
  idempotencyLock = null,
  webhookEventKey = null,
  now = new Date(),
}) {
  const nowIso = now.toISOString();
  const claimKey = keys.razorpayPaymentClaim(paymentEntity.id);

  let existingClaimRes;
  let gymProfileRes;
  try {
    [existingClaimRes, gymProfileRes] = await Promise.all([
      docClient.send(new GetCommand({ TableName: saasTableName, Key: claimKey })),
      docClient.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })),
    ]);
  } catch (err) {
    throw mapDynamoError(err);
  }

  const gymProfile = gymProfileRes?.Item || null;
  const existingSub = formatSaasSubscription(gymProfile, now);
  const planCode =
    checkoutIntent?.planCode || planRecord?.planCode || existingSub.planCode || SAAS_PLANS.BASIC;
  const planName =
    checkoutIntent?.planName || planRecord?.name || existingSub.planName || BILLING_PLANS.BASIC.name;
  const currency =
    checkoutIntent?.currency || planRecord?.currency || existingSub.currency || 'INR';
  const expectedAmountPaise = Number(
    checkoutIntent?.amountPaise ??
      planRecord?.amountPaise ??
      gymProfile?.subscriptionAmountPaise ??
      BASIC_PLAN_AMOUNT_PAISE
  );
  const expectedPriceInr = Number(
    checkoutIntent?.amountInr ??
      planRecord?.priceInr ??
      existingSub.amountInr ??
      expectedAmountPaise / 100
  );
  const periodDays = Number(
    checkoutIntent?.billingPeriodDays ?? planRecord?.billingPeriodDays ?? BASIC_PLAN_PERIOD_DAYS
  );

  if (existingClaimRes?.Item) {
    const snapshot = {
      alreadyCommitted: true,
      subscription: existingSub,
      payment: gymProfile?.lastPaymentSnapshot || {
        paymentId: paymentEntity.id,
        gymId,
        planCode,
        amount: expectedPriceInr,
        currency,
        status: PAYMENT_STATUS.CAPTURED,
      },
    };

    if (idempotencyLock?.recordKey && !idempotencyLock.replay) {
      try {
        await docClient.send(
          new TransactWriteCommand({
            TransactItems: [
              buildCompleteIdempotencyTransactItem({
                tableName: saasTableName,
                recordKey: idempotencyLock.recordKey,
                requestHash: idempotencyLock.requestHash,
                statusCode: 200,
                data: snapshot,
                message: 'Subscription already activated for this payment',
                nowIso,
              }),
            ],
          })
        );
      } catch {
        // Best-effort completion of replay snapshot.
      }
    }

    return snapshot;
  }

  const { periodStart, periodEnd } = computeSubscriptionPeriod({
    existingSubscription: existingSub,
    periodDays,
    subscriptionEntity,
    now,
  });

  const billingMode =
    checkoutIntent?.razorpayMode ||
    (subscriptionEntity || paymentEntity.invoice_id ? 'SUBSCRIPTION' : 'ORDER');
  const razorpaySubscriptionId =
    checkoutIntent?.razorpaySubscriptionId ||
    subscriptionEntity?.id ||
    existingSub.razorpaySubscriptionId ||
    null;
  const razorpayPlanId =
    checkoutIntent?.razorpayPlanId || gymProfile?.razorpayPlanId || null;
  const razorpayOrderId = checkoutIntent?.razorpayOrderId || paymentEntity.order_id || null;
  const receiptNumber =
    checkoutIntent?.receipt || `DEADLIFT-${gymId.slice(0, 8).toUpperCase()}-${nowIso.slice(0, 10)}`;
  const activatedByUserId =
    paidByUserId ||
    checkoutIntent?.userId ||
    gymProfile?.subscriptionActivatedByUserId ||
    gymProfile?.ownerId ||
    null;

  const paymentRecord = {
    ...keys.saasPayment(gymId, nowIso, paymentEntity.id),
    GSI1PK: 'SAAS_PAYMENT',
    GSI1SK: `${nowIso}#${gymId}`,
    entityType: ENTITY_TYPES.SAAS_PAYMENT,
    paymentId: paymentEntity.id,
    gymId,
    checkoutId: checkoutIntent?.checkoutId ?? null,
    planCode,
    planName,
    amount: expectedPriceInr,
    amountPaise: expectedAmountPaise,
    currency,
    billingMode,
    method: paymentEntity.method ? String(paymentEntity.method).toUpperCase() : 'RAZORPAY',
    status: PAYMENT_STATUS.CAPTURED,
    receiptNumber,
    razorpayOrderId,
    razorpaySubscriptionId,
    periodStart,
    periodEnd,
    paidByUserId: activatedByUserId,
    paidAt: nowIso,
    createdAt: nowIso,
  };

  const formattedPayment = formatSaasPayment(paymentRecord);

  const nextGymSubFields = {
    hasSubscription: true,
    subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.ACTIVE,
    subscriptionPlanCode: planCode,
    subscriptionPlanName: planName,
    subscriptionStartedAt: periodStart,
    subscriptionExpiresAt: periodEnd,
    subscriptionBillingMode: billingMode,
    subscriptionAmountInr: expectedPriceInr,
    subscriptionAmountPaise: expectedAmountPaise,
    subscriptionCurrency: currency,
    subscriptionAutoRenew: billingMode === 'SUBSCRIPTION',
    subscriptionCancelAtPeriodEnd: false,
    razorpaySubscriptionId,
    razorpayPlanId,
    lastPaymentId: paymentEntity.id,
    lastPaymentSnapshot: formattedPayment,
    subscriptionActivatedByUserId: activatedByUserId,
    updatedAt: nowIso,
  };

  const formattedSub = formatSaasSubscription(
    {
      ...(gymProfile || { gymId }),
      ...nextGymSubFields,
    },
    now
  );
  const resultPayload = {
    alreadyCommitted: false,
    subscription: formattedSub,
    payment: formattedPayment,
  };

  const targetOwnerId = gymProfile?.ownerId || activatedByUserId;
  const userSyncItem = await buildUserSubscriptionSyncItem({
    docClient,
    usersTableName,
    userId: targetOwnerId,
    subscription: formattedSub,
    nowIso,
  });

  const transactItems = [
    {
      Put: {
        TableName: saasTableName,
        Item: {
          ...claimKey,
          entityType: ENTITY_TYPES.PAYMENT_CLAIM,
          gymId,
          paymentId: paymentEntity.id,
          checkoutId: checkoutIntent?.checkoutId ?? null,
          amountPaise: expectedAmountPaise,
          currency,
          committedAt: nowIso,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Update: {
        TableName: gymsTableName,
        Key: keys.gymProfile(gymId),
        UpdateExpression:
          'SET hasSubscription = :hasSub, subscriptionStatus = :subStatus, subscriptionPlanCode = :planCode, subscriptionPlanName = :planName, subscriptionStartedAt = :pStart, subscriptionExpiresAt = :pEnd, subscriptionBillingMode = :bMode, subscriptionAmountInr = :amtInr, subscriptionAmountPaise = :amtPaise, subscriptionCurrency = :curr, subscriptionAutoRenew = :autoRenew, subscriptionCancelAtPeriodEnd = :cancelAtEnd, razorpaySubscriptionId = :rzpSubId, razorpayPlanId = :rzpPlanId, lastPaymentId = :lastPayId, lastPaymentSnapshot = :lastPaySnap, subscriptionActivatedByUserId = :actBy, updatedAt = :now',
        ...(gymProfile ? { ConditionExpression: 'attribute_exists(PK)' } : {}),
        ExpressionAttributeValues: {
          ':hasSub': true,
          ':subStatus': SAAS_SUBSCRIPTION_STATUS.ACTIVE,
          ':planCode': planCode,
          ':planName': planName,
          ':pStart': periodStart,
          ':pEnd': periodEnd,
          ':bMode': billingMode,
          ':amtInr': expectedPriceInr,
          ':amtPaise': expectedAmountPaise,
          ':curr': currency,
          ':autoRenew': billingMode === 'SUBSCRIPTION',
          ':cancelAtEnd': false,
          ':rzpSubId': razorpaySubscriptionId,
          ':rzpPlanId': razorpayPlanId,
          ':lastPayId': paymentEntity.id,
          ':lastPaySnap': formattedPayment,
          ':actBy': activatedByUserId,
          ':now': nowIso,
        },
      },
    },
    {
      Put: {
        TableName: saasTableName,
        Item: paymentRecord,
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
  ];

  if (
    checkoutIntent &&
    (checkoutIntent.status === 'CREATED' || checkoutIntent.status === 'ATTEMPTED')
  ) {
    transactItems.push({
      Update: {
        TableName: saasTableName,
        Key: keys.saasCheckout(gymId, checkoutIntent.checkoutId),
        UpdateExpression:
          'SET #st = :paid, razorpayPaymentId = :pid, paidAt = :now, updatedAt = :now',
        ConditionExpression: '#st = :created OR #st = :attempted',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':paid': 'PAID',
          ':created': 'CREATED',
          ':attempted': 'ATTEMPTED',
          ':pid': paymentEntity.id,
          ':now': nowIso,
        },
      },
    });
  }

  if (webhookEventKey) {
    transactItems.push({
      Put: {
        TableName: saasTableName,
        Item: {
          ...keys.razorpayWebhookEvent(webhookEventKey),
          entityType: ENTITY_TYPES.WEBHOOK_EVENT,
          gymId,
          paymentId: paymentEntity.id,
          processedAt: nowIso,
          ttl: Math.floor(now.getTime() / 1000) + 30 * 86400,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    });
  }

  if (idempotencyLock?.recordKey) {
    transactItems.push(
      buildCompleteIdempotencyTransactItem({
        tableName: saasTableName,
        recordKey: idempotencyLock.recordKey,
        requestHash: idempotencyLock.requestHash,
        statusCode: 200,
        data: resultPayload,
        message: 'Deadlift subscription activated successfully',
        nowIso,
      })
    );
  }

  if (userSyncItem) {
    transactItems.push(userSyncItem);
  }

  try {
    await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
    return resultPayload;
  } catch (err) {
    if (err?.name === 'TransactionCanceledException') {
      const reasons = err?.CancellationReasons || [];
      if (reasons[0]?.Code === 'ConditionalCheckFailed') {
        const latestGymRes = await docClient.send(
          new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })
        );
        return {
          alreadyCommitted: true,
          subscription: formatSaasSubscription(latestGymRes?.Item || null, now),
          payment: latestGymRes?.Item?.lastPaymentSnapshot || formattedPayment,
        };
      }
      throw new AppError(
        409,
        ERROR_CODES.TRANSACTION_FAILED,
        'Subscription payment conflicted with a concurrent update. Please refresh and verify status.'
      );
    }
    throw mapDynamoError(err);
  }
}
