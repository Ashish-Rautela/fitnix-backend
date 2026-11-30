import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { MEMBER_READ_ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatPlan,
  getDocClient,
  getGymCoreTableName,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const includeInactive = event?.queryStringParameters?.includeInactive === 'true';

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    let result;
    try {
      result = await db.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
          ExpressionAttributeValues: {
            ':pk': `GYM#${gymId}`,
            ':skPrefix': 'PLAN#',
          },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    let plans = (result?.Items || []).map(formatPlan);
    if (!includeInactive) {
      plans = plans.filter((p) => p.status === STATUS.ACTIVE);
    }

    return ok({ plans, count: plans.length }, 'Membership plans retrieved successfully');
  });
}

export const handler = createHandler();
