import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import {
  ENTITY_TYPES,
  PAYMENT_STATUS,
  SAAS_PLANS,
  SAAS_SUBSCRIPTION_STATUS,
} from '../constants/roles.mjs';
import {
  formatSaasPayment,
  formatSaasSubscription,
  keys,
  mapDynamoError,
} from '../database/dynamo.mjs';
import { buildCompleteIdempotencyTransactItem } from './idempotency.mjs';
import { AppError } from './response.mjs';

export const BASIC_PLAN_PRICE_INR = 499;
export const BASIC_PLAN_AMOUNT_PAISE = 49900;
export const BASIC_PLAN_PERIOD_DAYS = 30;

/**
 * Authoritative Fitnix SaaS catalog. Prices are never read from client input.
 * Premium intentionally omits all price fields while Coming Soon.
 */
export const BILLING_PLANS = Object.freeze({
  BASIC: Object.freeze({
    planCode: SAAS_PLANS.BASIC,
    name: 'Basic',
    tagline: 'Everything your gym needs to operate digitally in one workspace',
    priceInr: BASIC_PLAN_PRICE_INR,
    amountPaise: BASIC_PLAN_AMOUNT_PAISE,
    currency: 'INR',
    billingPeriodDays: BASIC_PLAN_PERIOD_DAYS,
    intervalLabel: 'month',
    purchasable: true,
    comingSoon: false,
    badge: 'Most Popular',
    features: Object.freeze([
      'Unlimited members, plans & renewal tracking',
      'Permanent gym QR check-in & manual attendance',
      'Staff directory, invites & attendance tracking',
      'CRM leads pipeline & 1-click member conversion',
      'Business analytics dashboard & member fee ledger',
    ]),
  }),
  PREMIUM: Object.freeze({
    planCode: SAAS_PLANS.PREMIUM,
    name: 'Premium',
    tagline: 'Automated WhatsApp messaging, branded mobile apps & growth automation',
    priceInr: null,
    amountPaise: null,
    currency: null,
    billingPeriodDays: null,
    intervalLabel: null,
    purchasable: false,
    comingSoon: true,
    badge: 'Coming Soon',
    features: Object.freeze([
      'WhatsApp Automation (expiry alerts, dues & digital receipts)',
      'Dedicated Android & iOS Mobile Apps for owners & members',
      'Automated Lead Follow-ups & Smart Retention Campaigns',
      'Priority Onboarding & Dedicated Growth Support',
    ]),
  }),
});

export function getPublicPlanCatalog() {
  return [BILLING_PLANS.BASIC, BILLING_PLANS.PREMIUM];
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

/**
 * Executes a single ACID DynamoDB transaction activating/extending a gym's Basic plan,
 * writing the payment claim lock, recording the immutable SaaS ledger entry, updating the
 * checkout intent, and optionally completing the idempotency & webhook dedup records.
 */
export async function commitRazorpayPaymentTransaction({
  docClient,
  saasTableName,
  gymId,
  checkoutIntent = null,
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
  let existingSubRes;
  try {
    [existingClaimRes, existingSubRes] = await Promise.all([
      docClient.send(new GetCommand({ TableName: saasTableName, Key: claimKey })),
      docClient.send(new GetCommand({ TableName: saasTableName, Key: keys.saasSubscription(gymId) })),
    ]);
  } catch (err) {
    throw mapDynamoError(err);
  }

  const existingSub = existingSubRes?.Item || null;
  if (existingClaimRes?.Item) {
    const currentFormattedSub = formatSaasSubscription(existingSub, now);
    const snapshot = {
      alreadyCommitted: true,
      subscription: currentFormattedSub,
      payment: existingSub?.lastPaymentSnapshot || {
        paymentId: paymentEntity.id,
        gymId,
        planCode: SAAS_PLANS.BASIC,
        amount: BASIC_PLAN_PRICE_INR,
        currency: 'INR',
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
    periodDays: BASIC_PLAN_PERIOD_DAYS,
    subscriptionEntity,
    now,
  });

  const billingMode =
    checkoutIntent?.razorpayMode ||
    (subscriptionEntity || paymentEntity.invoice_id ? 'SUBSCRIPTION' : 'ORDER');
  const razorpaySubscriptionId =
    checkoutIntent?.razorpaySubscriptionId ||
    subscriptionEntity?.id ||
    existingSub?.razorpaySubscriptionId ||
    null;
  const razorpayOrderId = checkoutIntent?.razorpayOrderId || paymentEntity.order_id || null;
  const receiptNumber =
    checkoutIntent?.receipt || `FITNIX-${gymId.slice(0, 8).toUpperCase()}-${nowIso.slice(0, 10)}`;

  const paymentRecord = {
    ...keys.saasPayment(gymId, nowIso, paymentEntity.id),
    GSI1PK: 'SAAS_PAYMENT',
    GSI1SK: `${nowIso}#${gymId}`,
    entityType: ENTITY_TYPES.SAAS_PAYMENT,
    paymentId: paymentEntity.id,
    gymId,
    checkoutId: checkoutIntent?.checkoutId ?? null,
    planCode: SAAS_PLANS.BASIC,
    planName: BILLING_PLANS.BASIC.name,
    amount: BASIC_PLAN_PRICE_INR,
    amountPaise: BASIC_PLAN_AMOUNT_PAISE,
    currency: 'INR',
    billingMode,
    method: paymentEntity.method ? String(paymentEntity.method).toUpperCase() : 'RAZORPAY',
    status: PAYMENT_STATUS.CAPTURED,
    receiptNumber,
    razorpayOrderId,
    razorpaySubscriptionId,
    periodStart,
    periodEnd,
    paidByUserId: paidByUserId || checkoutIntent?.userId || existingSub?.activatedByUserId || null,
    paidAt: nowIso,
    createdAt: nowIso,
  };

  const formattedPayment = formatSaasPayment(paymentRecord);

  const nextSubscriptionItem = {
    ...keys.saasSubscription(gymId),
    entityType: ENTITY_TYPES.SAAS_SUBSCRIPTION,
    gymId,
    planCode: SAAS_PLANS.BASIC,
    planName: BILLING_PLANS.BASIC.name,
    status: SAAS_SUBSCRIPTION_STATUS.ACTIVE,
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
    billingMode,
    amountInr: BASIC_PLAN_PRICE_INR,
    amountPaise: BASIC_PLAN_AMOUNT_PAISE,
    currency: 'INR',
    autoRenew: billingMode === 'SUBSCRIPTION',
    cancelAtPeriodEnd: false,
    razorpaySubscriptionId,
    razorpayPlanId: checkoutIntent?.razorpayPlanId || existingSub?.razorpayPlanId || null,
    lastPaymentId: paymentEntity.id,
    lastPaymentSnapshot: formattedPayment,
    activatedByUserId:
      paidByUserId || checkoutIntent?.userId || existingSub?.activatedByUserId || null,
    createdAt: existingSub?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const formattedSub = formatSaasSubscription(nextSubscriptionItem, now);
  const resultPayload = {
    alreadyCommitted: false,
    subscription: formattedSub,
    payment: formattedPayment,
  };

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
          amountPaise: BASIC_PLAN_AMOUNT_PAISE,
          currency: 'INR',
          committedAt: nowIso,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Put: {
        TableName: saasTableName,
        Item: nextSubscriptionItem,
        ...(existingSub
          ? {
              ConditionExpression: 'updatedAt = :prevUpdatedAt',
              ExpressionAttributeValues: { ':prevUpdatedAt': existingSub.updatedAt },
            }
          : { ConditionExpression: 'attribute_not_exists(PK)' }),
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
        message: 'Fitnix Basic subscription activated successfully',
        nowIso,
      })
    );
  }

  try {
    await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
    return resultPayload;
  } catch (err) {
    if (err?.name === 'TransactionCanceledException') {
      const reasons = err?.CancellationReasons || [];
      if (reasons[0]?.Code === 'ConditionalCheckFailed') {
        const latestSubRes = await docClient.send(
          new GetCommand({ TableName: saasTableName, Key: keys.saasSubscription(gymId) })
        );
        return {
          alreadyCommitted: true,
          subscription: formatSaasSubscription(latestSubRes?.Item || null, now),
          payment: latestSubRes?.Item?.lastPaymentSnapshot || formattedPayment,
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
