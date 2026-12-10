import { createHash } from 'node:crypto';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, SAAS_SUBSCRIPTION_STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatSaasSubscription,
  getDocClient,
  getGymsTableName,
  getPlansTableName,
  getSaaSBillingTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import {
  BASIC_PLAN_AMOUNT_PAISE,
  buildUserSubscriptionSyncItem,
  commitRazorpayPaymentTransaction,
  findCheckoutByRazorpayEntity,
  getSaasPlanByCode,
} from '../../../_shared/utils/billing.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { getRazorpayConfig, verifyRazorpayWebhookSignature } from '../../../_shared/utils/razorpay.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';

function getHeader(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string') {
      return v.trim();
    }
  }
  return '';
}

function getRawBodyBuffer(event) {
  if (!event || event.body === undefined || event.body === null) {
    return Buffer.from('', 'utf8');
  }
  if (typeof event.body === 'string') {
    return event.isBase64Encoded
      ? Buffer.from(event.body, 'base64')
      : Buffer.from(event.body, 'utf8');
  }
  return Buffer.from(JSON.stringify(event.body), 'utf8');
}

export function createHandler({ docClient, secretsClient } = {}) {
  return withHandler(async (event) => {
    const rawBodyBuf = getRawBodyBuffer(event);
    const signature = getHeader(event?.headers, 'x-razorpay-signature');
    if (!signature) {
      throw new AppError(401, ERROR_CODES.PAYMENT_SIGNATURE_INVALID, 'Missing webhook signature');
    }

    const config = await getRazorpayConfig({ secretsClient, requireWebhookSecret: true });
    if (
      !verifyRazorpayWebhookSignature({
        rawBody: rawBodyBuf,
        signature,
        webhookSecret: config.webhookSecret,
      })
    ) {
      throw new AppError(401, ERROR_CODES.PAYMENT_SIGNATURE_INVALID, 'Invalid webhook signature');
    }

    let payload;
    try {
      payload = JSON.parse(rawBodyBuf.toString('utf8'));
    } catch {
      throw new AppError(400, ERROR_CODES.INVALID_JSON, 'Webhook payload must be valid JSON');
    }

    const db = docClient || getDocClient();
    const saasTableName = getSaaSBillingTableName();
    const gymsTableName = getGymsTableName();
    const usersTableName = process.env.USERS_TABLE || process.env.GYM_CORE_TABLE || null;
    const now = new Date();
    const nowIso = now.toISOString();

    const eventType = String(payload?.event || '').trim();
    const rawEventId = getHeader(event?.headers, 'x-razorpay-event-id');
    const webhookEventKey =
      rawEventId || createHash('sha256').update(rawBodyBuf).digest('hex');

    let existingEventRes;
    try {
      existingEventRes = await db.send(
        new GetCommand({
          TableName: saasTableName,
          Key: keys.razorpayWebhookEvent(webhookEventKey),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (existingEventRes?.Item) {
      return ok({ duplicate: true, event: eventType }, 'Webhook event already processed');
    }

    const paymentEntity = payload?.payload?.payment?.entity || null;
    const orderEntity = payload?.payload?.order?.entity || null;
    const subscriptionEntity = payload?.payload?.subscription?.entity || null;

    const razorpayEntityId =
      subscriptionEntity?.id || orderEntity?.id || paymentEntity?.order_id || null;
    const notesGymId =
      subscriptionEntity?.notes?.gymId ||
      orderEntity?.notes?.gymId ||
      paymentEntity?.notes?.gymId ||
      null;

    const checkoutIntent = razorpayEntityId
      ? await findCheckoutByRazorpayEntity(db, saasTableName, razorpayEntityId, notesGymId)
      : null;
    const gymId = checkoutIntent?.gymId || notesGymId;

    if (
      ['payment.captured', 'order.paid', 'subscription.activated', 'subscription.charged'].includes(
        eventType
      )
    ) {
      if (!gymId || !paymentEntity?.id) {
        logger.warn('Ignoring Razorpay payment webhook without resolvable gymId or payment id', {
          eventType,
        });
        return ok({ ignored: true, event: eventType }, 'Webhook acknowledged');
      }

      let planRecord = null;
      if (!checkoutIntent && subscriptionEntity?.notes?.planCode) {
        try {
          planRecord = await getSaasPlanByCode({
            docClient: db,
            plansTableName: process.env.PLANS_TABLE ? getPlansTableName() : null,
            planCode: subscriptionEntity.notes.planCode,
          });
        } catch {
          planRecord = null;
        }
      }

      const expectedAmountPaise = Number(
        checkoutIntent?.amountPaise ?? planRecord?.amountPaise ?? BASIC_PLAN_AMOUNT_PAISE
      );
      const expectedCurrency = String(
        checkoutIntent?.currency ?? planRecord?.currency ?? 'INR'
      ).toUpperCase();

      if (
        Number(paymentEntity.amount) !== expectedAmountPaise ||
        String(paymentEntity.currency || '').toUpperCase() !== expectedCurrency ||
        (paymentEntity.status && paymentEntity.status !== 'captured')
      ) {
        logger.warn('Ignoring non-matching Razorpay webhook amount or status', {
          eventType,
          gymId,
          paymentId: paymentEntity.id,
          status: paymentEntity.status,
        });
        return ok({ ignored: true, event: eventType }, 'Webhook acknowledged');
      }

      const committed = await commitRazorpayPaymentTransaction({
        docClient: db,
        saasTableName,
        gymsTableName,
        usersTableName,
        gymId,
        checkoutIntent,
        planRecord,
        paymentEntity,
        subscriptionEntity,
        webhookEventKey,
        now,
      });

      return ok({ processed: true, event: eventType, ...committed }, 'Webhook processed');
    }

    if (eventType === 'subscription.halted' || eventType === 'subscription.cancelled') {
      if (!gymId) {
        return ok({ ignored: true, event: eventType }, 'Webhook acknowledged');
      }

      const nextStatus =
        eventType === 'subscription.halted'
          ? SAAS_SUBSCRIPTION_STATUS.HALTED
          : SAAS_SUBSCRIPTION_STATUS.CANCELLED;

      const gymRes = await db.send(
        new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })
      );

      if (!gymRes?.Item) {
        return ok({ ignored: true, event: eventType }, 'No gym profile to update');
      }

      const cancelAtPeriodEnd = nextStatus === SAAS_SUBSCRIPTION_STATUS.CANCELLED;
      const syncedSub = formatSaasSubscription(
        {
          ...gymRes.Item,
          subscriptionStatus: nextStatus,
          subscriptionAutoRenew: false,
          subscriptionCancelAtPeriodEnd: cancelAtPeriodEnd,
        },
        now
      );
      const userSyncItem = await buildUserSubscriptionSyncItem({
        docClient: db,
        usersTableName,
        userId: gymRes.Item.ownerId || gymRes.Item.subscriptionActivatedByUserId,
        subscription: syncedSub,
        nowIso,
      });

      const transactItems = [
        {
          Update: {
            TableName: gymsTableName,
            Key: keys.gymProfile(gymId),
            UpdateExpression:
              'SET subscriptionStatus = :nextStatus, hasSubscription = :hasSub, subscriptionAutoRenew = :falseVal, subscriptionCancelAtPeriodEnd = :cancelAtEnd, updatedAt = :now',
            ...(gymRes.Item.updatedAt !== undefined
              ? {
                  ConditionExpression: 'updatedAt = :prevUpdatedAt',
                  ExpressionAttributeValues: {
                    ':nextStatus': nextStatus,
                    ':hasSub': syncedSub.hasActiveAccess,
                    ':falseVal': false,
                    ':cancelAtEnd': cancelAtPeriodEnd,
                    ':now': nowIso,
                    ':prevUpdatedAt': gymRes.Item.updatedAt,
                  },
                }
              : {
                  ConditionExpression: 'attribute_exists(PK)',
                  ExpressionAttributeValues: {
                    ':nextStatus': nextStatus,
                    ':hasSub': syncedSub.hasActiveAccess,
                    ':falseVal': false,
                    ':cancelAtEnd': cancelAtPeriodEnd,
                    ':now': nowIso,
                  },
                }),
          },
        },
        {
          Put: {
            TableName: saasTableName,
            Item: {
              ...keys.razorpayWebhookEvent(webhookEventKey),
              entityType: ENTITY_TYPES.WEBHOOK_EVENT,
              gymId,
              eventType,
              processedAt: nowIso,
              ttl: Math.floor(now.getTime() / 1000) + 30 * 86400,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ];

      if (userSyncItem) {
        transactItems.push(userSyncItem);
      }

      try {
        await db.send(new TransactWriteCommand({ TransactItems: transactItems }));
      } catch (err) {
        throw mapDynamoError(err);
      }

      return ok({ processed: true, event: eventType, status: nextStatus }, 'Webhook processed');
    }

    return ok({ ignored: true, event: eventType }, 'Webhook acknowledged');
  });
}

export const handler = createHandler();
