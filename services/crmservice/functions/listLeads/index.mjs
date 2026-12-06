import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  LEAD_STATUS,
  MEMBER_READ_ROLES,
} from '../../../_shared/constants/roles.mjs';
import {
  decodeCursor,
  encodeCursor,
  formatLead,
  getDocClient,
  getGymCoreTableName,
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
    const qs = event?.queryStringParameters || {};

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    const pk = `GYM#${gymId}`;
    let limit = 25;
    if (qs.limit !== undefined) {
      const parsed = Number(qs.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'limit must be an integer between 1 and 100');
      }
      limit = parsed;
    }

    let exclusiveStartKey = decodeCursor(qs.cursor, pk);
    const statusFilter = qs.status ? String(qs.status).trim().toUpperCase() : null;
    const sourceFilter = qs.source ? String(qs.source).trim().toUpperCase() : null;
    const assignedStaffId = qs.assignedStaffId ? String(qs.assignedStaffId).trim() : null;
    const followUpBefore = qs.followUpBefore
      ? validateIsoDate(qs.followUpBefore, 'followUpBefore')
      : null;
    const search = qs.search ? String(qs.search).trim().toLowerCase() : null;

    const collected = [];
    const byStatus = Object.fromEntries(Object.values(LEAD_STATUS).map((s) => [s, 0]));
    let totalLeads = 0;
    let nextKey;
    const shouldComputePipelineSummary = !qs.cursor;

    const matchesFilter = (item) => {
      if (statusFilter && item.status !== statusFilter) return false;
      if (sourceFilter && item.source !== sourceFilter) return false;
      if (assignedStaffId && item.assignedStaffId !== assignedStaffId) return false;
      if (followUpBefore && (!item.followUpDate || item.followUpDate > followUpBefore)) {
        return false;
      }
      if (search) {
        const hay = `${item.fullName || ''} ${item.phone || ''} ${item.email || ''} ${item.notes || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    };

    try {
      let currentKey = exclusiveStartKey;
      do {
        const res = await db.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
              ':pk': pk,
              ':prefix': 'LEAD#',
            },
            Limit: Math.min(limit * 2, 100),
            ExclusiveStartKey: currentKey,
          })
        );

        const batch = res?.Items || [];
        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i];
          if (item.entityType && item.entityType !== ENTITY_TYPES.LEAD) continue;

          if (shouldComputePipelineSummary) {
            totalLeads += 1;
            const st = item.status || LEAD_STATUS.NEW;
            byStatus[st] = (byStatus[st] || 0) + 1;
          }

          if (!matchesFilter(item)) continue;

          if (collected.length < limit) {
            collected.push(formatLead(item));
            if (collected.length === limit) {
              const hasMoreInBatch = batch
                .slice(i + 1)
                .some(
                  (nextItem) =>
                    (!nextItem.entityType || nextItem.entityType === ENTITY_TYPES.LEAD) &&
                    matchesFilter(nextItem)
                );
              nextKey = hasMoreInBatch ? { PK: item.PK, SK: item.SK } : res?.LastEvaluatedKey;
            }
          }
        }

        currentKey = res?.LastEvaluatedKey;
        if (collected.length >= limit && !shouldComputePipelineSummary) break;
        if (collected.length >= limit && !currentKey) break;
      } while (currentKey);
    } catch (err) {
      throw mapDynamoError(err);
    }

    return ok({
      leads: collected,
      count: collected.length,
      nextCursor: encodeCursor(nextKey),
      ...(shouldComputePipelineSummary
        ? {
            pipelineSummary: {
              total: totalLeads,
              byStatus,
            },
          }
        : {}),
    });
  });
}

export const handler = createHandler();
