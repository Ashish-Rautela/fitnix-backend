import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, ROLE_LIST, ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  decodeCursor,
  encodeCursor,
  formatStaff,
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
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const qs = event?.queryStringParameters || {};

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: ROLE_LIST,
    });

    const canViewSalary = [ROLES.OWNER, ROLES.ADMIN].includes(access.role);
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
    const roleFilter = qs.role ? String(qs.role).trim().toUpperCase() : null;
    const statusFilter = qs.status ? String(qs.status).trim().toUpperCase() : null;
    const includeArchived = qs.includeArchived === 'true';
    const search = qs.search ? String(qs.search).trim().toLowerCase() : null;

    const collected = [];
    let nextKey;

    const matchesFilter = (item) => {
      if (item.entityType && item.entityType !== ENTITY_TYPES.STAFF) return false;
      if (!includeArchived && !statusFilter && item.status === STATUS.ARCHIVED) return false;
      if (statusFilter && item.status !== statusFilter) return false;
      if (roleFilter && item.role !== roleFilter) return false;
      if (search) {
        const hay = `${item.fullName || ''} ${item.phone || ''} ${item.email || ''} ${item.specialization || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    };

    try {
      do {
        const res = await db.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
              ':pk': pk,
              ':prefix': 'STAFF#',
            },
            Limit: Math.min(limit * 2, 100),
            ExclusiveStartKey: exclusiveStartKey,
          })
        );

        const batch = res?.Items || [];
        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i];
          if (!matchesFilter(item)) continue;

          const formatted = formatStaff(item);
          if (!canViewSalary) {
            formatted.salary = null;
          }
          collected.push(formatted);

          if (collected.length === limit) {
            const hasMoreInBatch = batch.slice(i + 1).some(matchesFilter);
            nextKey = hasMoreInBatch ? { PK: item.PK, SK: item.SK } : res?.LastEvaluatedKey;
            break;
          }
        }

        if (collected.length >= limit) break;
        exclusiveStartKey = res?.LastEvaluatedKey;
      } while (exclusiveStartKey);
    } catch (err) {
      throw mapDynamoError(err);
    }

    return ok({
      staff: collected,
      count: collected.length,
      nextCursor: encodeCursor(nextKey),
    });
  });
}

export const handler = createHandler();
