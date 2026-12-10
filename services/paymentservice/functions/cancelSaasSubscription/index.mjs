import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES, SAAS_SUBSCRIPTION_STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatSaasSubscription,
  getDocClient,
  getGymsTableName,
  getSaaSBillingTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { buildUserSubscriptionSyncItem } from '../../../_shared/utils/billing.mjs';
import {
  acquireIdempotencyLock,
  buildCompleteIdempotencyTransactItem,
  extractIdempotencyKey,
  releaseIdempotencyLock,
} from '../../../_shared/utils/idempotency.mjs';
import { createRazorpayClient, getRazorpayConfig } from '../../../_shared/utils/razorpay.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';

const BILLING_ADMIN_ROLES = [ROLES.OWNER, ROLES.ADMIN];

export function createHandler({
  docClient,
  secretsClient,
  fetchImpl,
  razorpayClient: injectedRazorpay,
} = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = event?.body ? parseJsonBody(event) : {};

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();
    const usersTableName = getUsersTableName();
    const saasTableName = getSaaSBillingTableName();

    await authorizeGymAccess({
      docClient: db,
      usersTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: BILLING_ADMIN_ROLES,
      requireActiveSubscription: false,
    });

    const idempotencyKey = extractIdempotencyKey(event, body, { required: true });
    const now = new Date();
    const lock = await acquireIdempotencyLock({
      docClient: db,
      tableName: saasTableName,
      gymId,
      scope: 'SAAS_CANCEL',
      key: idempotencyKey,
      payload: { gymId, action: 'CANCEL_AT_PERIOD_END' },
      now,
    });

    if (lock.replay) {
      return ok(
        { ...lock.response.data, idempotent: true },
        lock.response.message || 'Subscription already cancelled'
      );
    }

    try {
      const gymRes = await db.send(
        new GetCommand({
          TableName: gymsTableName,
          Key: keys.gymProfile(gymId),
        })
      );
      const existing = gymRes?.Item;
      const formatted = formatSaasSubscription(existing, now);

      if (!existing || formatted.status !== SAAS_SUBSCRIPTION_STATUS.ACTIVE) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          'No active subscription found to cancel'
        );
      }

      if (formatted.billingMode === 'SUBSCRIPTION' && existing.razorpaySubscriptionId) {
        const config = await getRazorpayConfig({ secretsClient });
        const razorpay =
          injectedRazorpay ||
          createRazorpayClient({
            keyId: config.keyId,
            keySecret: config.keySecret,
            fetchImpl,
          });
        await razorpay.cancelSubscription(existing.razorpaySubscriptionId, {
          cancelAtCycleEnd: true,
        });
      }

      const nowIso = now.toISOString();
      const updatedGymItem = {
        ...existing,
        subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.CANCELLED,
        subscriptionAutoRenew: false,
        subscriptionCancelAtPeriodEnd: true,
        subscriptionCancelledAt: nowIso,
        subscriptionCancelledByUserId: auth.userId,
        updatedAt: nowIso,
      };
      const cancelledSub = formatSaasSubscription(updatedGymItem, now);
      const resultPayload = {
        subscription: cancelledSub,
      };

      const userSyncItem = await buildUserSubscriptionSyncItem({
        docClient: db,
        usersTableName,
        userId: existing.ownerId || existing.subscriptionActivatedByUserId || auth.userId,
        subscription: cancelledSub,
        nowIso,
      });

      const transactItems = [
        {
          Update: {
            TableName: gymsTableName,
            Key: keys.gymProfile(gymId),
            UpdateExpression:
              'SET subscriptionStatus = :cancelled, hasSubscription = :hasSub, subscriptionAutoRenew = :falseVal, subscriptionCancelAtPeriodEnd = :trueVal, subscriptionCancelledAt = :now, subscriptionCancelledByUserId = :by, updatedAt = :now',
            ConditionExpression:
              existing.updatedAt !== undefined
                ? 'updatedAt = :prevUpdatedAt AND subscriptionStatus = :active'
                : 'attribute_exists(PK) AND subscriptionStatus = :active',
            ExpressionAttributeValues: {
              ...(existing.updatedAt !== undefined ? { ':prevUpdatedAt': existing.updatedAt } : {}),
              ':active': SAAS_SUBSCRIPTION_STATUS.ACTIVE,
              ':cancelled': SAAS_SUBSCRIPTION_STATUS.CANCELLED,
              ':hasSub': cancelledSub.hasActiveAccess,
              ':falseVal': false,
              ':trueVal': true,
              ':by': auth.userId,
              ':now': nowIso,
            },
          },
        },
        buildCompleteIdempotencyTransactItem({
          tableName: saasTableName,
          recordKey: lock.recordKey,
          requestHash: lock.requestHash,
          statusCode: 200,
          data: resultPayload,
          message: 'Subscription will cancel at the end of the current billing period',
          nowIso,
        }),
      ];

      if (userSyncItem) {
        transactItems.push(userSyncItem);
      }

      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));

      return ok(
        resultPayload,
        'Subscription will cancel at the end of the current billing period'
      );
    } catch (err) {
      await releaseIdempotencyLock({
        docClient: db,
        tableName: saasTableName,
        recordKey: lock.recordKey,
        requestHash: lock.requestHash,
      });
      throw err instanceof AppError ? err : mapDynamoError(err);
    }
  });
}

export const handler = createHandler();
