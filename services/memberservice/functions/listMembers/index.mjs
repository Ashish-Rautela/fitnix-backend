import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  MEMBER_READ_ROLES,
  MEMBERSHIP_STATUS,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  decodeCursor,
  encodeCursor,
  formatMember,
  getDocClient,
  getGymCoreTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

const ALLOWED_STATUS_FILTERS = new Set([STATUS.ACTIVE, STATUS.INACTIVE, STATUS.ARCHIVED]);
const ALLOWED_MEMBERSHIP_FILTERS = new Set(Object.values(MEMBERSHIP_STATUS));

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

    const statusFilter = qs.status ? String(qs.status).trim().toUpperCase() : null;
    if (statusFilter && !ALLOWED_STATUS_FILTERS.has(statusFilter)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid status filter');
    }

    const membershipStatusFilter = qs.membershipStatus
      ? String(qs.membershipStatus).trim().toUpperCase()
      : null;
    if (membershipStatusFilter && !ALLOWED_MEMBERSHIP_FILTERS.has(membershipStatusFilter)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid membershipStatus filter');
    }

    const includeArchived = qs.includeArchived === 'true';
    const search = typeof qs.search === 'string' ? qs.search.trim().toLowerCase() : '';
    const pk = `GYM#${gymId}`;
    let cursor = decodeCursor(qs.nextToken, pk);

    let limit = 50;
    if (qs.limit !== undefined) {
      const parsedLimit = Number(qs.limit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'limit must be an integer between 1 and 100');
      }
      limit = parsedLimit;
    }

    const hasFilter = Boolean(statusFilter || membershipStatusFilter || search || !includeArchived);
    const batchSize = hasFilter ? Math.max(limit, 50) : limit;
    const matched = [];
    let hasMoreFromDb = true;

    while (matched.length <= limit && hasMoreFromDb) {
      let result;
      try {
        result = await db.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
            ExpressionAttributeValues: {
              ':pk': pk,
              ':skPrefix': 'MEMBER#',
            },
            Limit: batchSize,
            ...(cursor ? { ExclusiveStartKey: cursor } : {}),
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }

      for (const rawItem of result?.Items || []) {
        const m = formatMember(rawItem);

        if (statusFilter) {
          if (m.status !== statusFilter) continue;
        } else if (!includeArchived && m.status === STATUS.ARCHIVED) {
          continue;
        }

        if (membershipStatusFilter && m.membershipStatus !== membershipStatusFilter) {
          continue;
        }

        if (
          search &&
          !(
            (m.fullName && m.fullName.toLowerCase().includes(search)) ||
            (m.phone && m.phone.toLowerCase().includes(search)) ||
            (m.email && m.email.toLowerCase().includes(search))
          )
        ) {
          continue;
        }

        matched.push(m);
      }

      cursor = result?.LastEvaluatedKey || undefined;
      hasMoreFromDb = Boolean(cursor);
      if (!hasFilter) break;
    }

    const pageItems = matched.slice(0, limit);
    const nextKey =
      matched.length > limit
        ? keys.member(gymId, pageItems[pageItems.length - 1].memberId)
        : cursor;

    return ok(
      {
        members: pageItems,
        count: pageItems.length,
        nextToken: encodeCursor(nextKey),
      },
      'Members retrieved successfully'
    );
  });
}

export const handler = createHandler();
