import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_READ_ROLES,
  PAYMENT_STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  decodeCursor,
  encodeCursor,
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
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, validateIsoDate } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const query = event?.queryStringParameters || {};

    const db = docClient || getDocClient();
    const coreTableName = getGymCoreTableName();
    const saasTableName = getSaaSBillingTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName: coreTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
      saasTableName,
    });

    const memberId = typeof query.memberId === 'string' && query.memberId.trim() ? query.memberId.trim() : null;
    const statusFilter = typeof query.status === 'string' && query.status.trim()
      ? query.status.trim().toUpperCase()
      : null;
    if (statusFilter && !Object.values(PAYMENT_STATUS).includes(statusFilter)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'status filter must be CAPTURED or VOIDED');
    }

    const startDate = query.startDate ? validateIsoDate(query.startDate, 'startDate') : null;
    const endDate = query.endDate ? validateIsoDate(query.endDate, 'endDate') : null;

    let limit = 50;
    if (query.limit !== undefined && query.limit !== '') {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'limit must be an integer between 1 and 100');
      }
      limit = parsed;
    }

    const expectedPk = memberId ? `GYM#${gymId}#MEMBER#${memberId}` : `GYM#${gymId}`;
    const exclusiveStartKey = query.nextToken
      ? memberId
        ? undefined
        : decodeCursor(query.nextToken, expectedPk)
      : undefined;

    const keyPrefix = memberId ? 'PAYMENT#' : 'MEMBER_PAYMENT#';
    const commandInput = memberId
      ? {
          TableName: saasTableName,
          IndexName: 'GSI1',
          KeyConditionExpression:
            startDate && endDate
              ? 'GSI1PK = :pk AND GSI1SK BETWEEN :startSk AND :endSk'
              : 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
          ExpressionAttributeValues: {
            ':pk': `GYM#${gymId}#MEMBER#${memberId}`,
            ...(startDate && endDate
              ? {
                  ':startSk': `PAYMENT#${startDate}`,
                  ':endSk': `PAYMENT#${endDate}~`,
                }
              : { ':prefix': keyPrefix }),
          },
          ScanIndexForward: false,
          Limit: limit,
        }
      : {
          TableName: saasTableName,
          KeyConditionExpression:
            startDate && endDate
              ? 'PK = :pk AND SK BETWEEN :startSk AND :endSk'
              : 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: {
            ':pk': `GYM#${gymId}`,
            ...(startDate && endDate
              ? {
                  ':startSk': `MEMBER_PAYMENT#${startDate}`,
                  ':endSk': `MEMBER_PAYMENT#${endDate}~`,
                }
              : { ':prefix': keyPrefix }),
          },
          ScanIndexForward: false,
          Limit: limit,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        };

    let res;
    try {
      res = await db.send(new QueryCommand(commandInput));
    } catch (err) {
      throw mapDynamoError(err);
    }

    let payments = (res?.Items || [])
      .filter((item) => item.entityType === ENTITY_TYPES.MEMBER_PAYMENT)
      .map(formatMemberPayment);

    if (statusFilter) {
      payments = payments.filter((item) => item.status === statusFilter);
    }

    const currentMonth = new Date().toISOString().slice(0, 7);
    let collectedTotal = 0;
    let collectedThisMonth = 0;
    let capturedCount = 0;
    let voidedCount = 0;

    for (const p of payments) {
      if (p.status === PAYMENT_STATUS.VOIDED) {
        voidedCount += 1;
        continue;
      }
      capturedCount += 1;
      collectedTotal += Number(p.amount) || 0;
      if (typeof p.paidAt === 'string' && p.paidAt.startsWith(currentMonth)) {
        collectedThisMonth += Number(p.amount) || 0;
      }
    }

    return ok({
      gymId,
      payments,
      count: payments.length,
      nextToken: !memberId ? encodeCursor(res?.LastEvaluatedKey) : null,
      summary: {
        collectedTotal: Number(collectedTotal.toFixed(2)),
        collectedThisMonth: Number(collectedThisMonth.toFixed(2)),
        capturedCount,
        voidedCount,
        currency: payments[0]?.currency || 'INR',
      },
    });
  });
}

export const handler = createHandler();
