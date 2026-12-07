import { QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_ADMIN_ROLES,
  PAYMENT_STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatMemberPayment,
  getDocClient,
  getGymCoreTableName,
  getSaaSBillingTableName,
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
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateNonEmptyString,
} from '../../../_shared/validation/common.mjs';

async function findMemberPaymentById(db, saasTableName, gymId, paymentId) {
  let cursor;
  do {
    const res = await db.send(
      new QueryCommand({
        TableName: saasTableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        FilterExpression: 'paymentId = :pid',
        ExpressionAttributeValues: {
          ':pk': `GYM#${gymId}`,
          ':prefix': 'MEMBER_PAYMENT#',
          ':pid': paymentId,
        },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      })
    );
    const match = (res?.Items || []).find(
      (item) => item.entityType === ENTITY_TYPES.MEMBER_PAYMENT && item.paymentId === paymentId
    );
    if (match) return match;
    cursor = res?.LastEvaluatedKey;
  } while (cursor);

  return null;
}

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const paymentId = getPathParam(event, 'paymentId');
    const body = event?.body ? parseJsonBody(event) : {};

    const db = docClient || getDocClient();
    const coreTableName = getGymCoreTableName();
    const saasTableName = getSaaSBillingTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName: coreTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
      saasTableName,
    });

    const reason = validateNonEmptyString(
      body.reason || 'Voided by gym administrator',
      'reason',
      { min: 2, max: 300 }
    );

    const idempotencyKey = extractIdempotencyKey(event, body, { required: true });
    const now = new Date();
    const lock = await acquireIdempotencyLock({
      docClient: db,
      tableName: saasTableName,
      gymId,
      scope: 'MEMBER_PAYMENT_VOID',
      key: idempotencyKey,
      payload: { gymId, paymentId, reason },
      now,
    });

    if (lock.replay) {
      return ok(
        { ...lock.response.data, idempotent: true },
        lock.response.message || 'Member payment already voided'
      );
    }

    try {
      const existing = await findMemberPaymentById(db, saasTableName, gymId, paymentId);
      if (!existing) {
        throw new AppError(404, ERROR_CODES.PAYMENT_NOT_FOUND, 'Member payment record was not found');
      }
      if (existing.status === PAYMENT_STATUS.VOIDED) {
        throw new AppError(
          409,
          ERROR_CODES.PAYMENT_ALREADY_VOIDED,
          'This payment record has already been voided'
        );
      }

      const nowIso = now.toISOString();
      const updated = {
        ...existing,
        status: PAYMENT_STATUS.VOIDED,
        voidedAt: nowIso,
        voidedBy: auth.userId,
        voidReason: reason,
        updatedAt: nowIso,
      };
      const responseData = { payment: formatMemberPayment(updated) };

      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: saasTableName,
                Key: { PK: existing.PK, SK: existing.SK },
                UpdateExpression:
                  'SET #st = :voided, voidedAt = :now, voidedBy = :by, voidReason = :reason, updatedAt = :now',
                ConditionExpression: '#st = :captured',
                ExpressionAttributeNames: { '#st': 'status' },
                ExpressionAttributeValues: {
                  ':voided': PAYMENT_STATUS.VOIDED,
                  ':captured': PAYMENT_STATUS.CAPTURED,
                  ':now': nowIso,
                  ':by': auth.userId,
                  ':reason': reason,
                },
              },
            },
            buildCompleteIdempotencyTransactItem({
              tableName: saasTableName,
              recordKey: lock.recordKey,
              requestHash: lock.requestHash,
              statusCode: 200,
              data: responseData,
              message: 'Member payment voided cleanly',
              nowIso,
            }),
          ],
        })
      );

      return ok(responseData, 'Member payment voided cleanly');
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
