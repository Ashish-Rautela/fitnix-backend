import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES, SAAS_SUBSCRIPTION_STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatSaasSubscription,
  getDocClient,
  getGymCoreTableName,
  getSaaSBillingTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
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
    const coreTableName = getGymCoreTableName();
    const saasTableName = getSaaSBillingTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName: coreTableName,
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
      const subRes = await db.send(
        new GetCommand({
          TableName: saasTableName,
          Key: keys.saasSubscription(gymId),
        })
      );
      const existing = subRes?.Item;
      const formatted = formatSaasSubscription(existing, now);

      if (!existing || formatted.status !== SAAS_SUBSCRIPTION_STATUS.ACTIVE) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          'No active subscription found to cancel'
        );
      }

      if (existing.billingMode === 'SUBSCRIPTION' && existing.razorpaySubscriptionId) {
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
      const updatedItem = {
        ...existing,
        status: SAAS_SUBSCRIPTION_STATUS.CANCELLED,
        autoRenew: false,
        cancelAtPeriodEnd: true,
        cancelledAt: nowIso,
        cancelledByUserId: auth.userId,
        updatedAt: nowIso,
      };
      const resultPayload = {
        subscription: formatSaasSubscription(updatedItem, now),
      };

      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: saasTableName,
                Item: updatedItem,
                ConditionExpression: 'updatedAt = :prevUpdatedAt AND #st = :active',
                ExpressionAttributeNames: { '#st': 'status' },
                ExpressionAttributeValues: {
                  ':prevUpdatedAt': existing.updatedAt,
                  ':active': SAAS_SUBSCRIPTION_STATUS.ACTIVE,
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
          ],
        })
      );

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
