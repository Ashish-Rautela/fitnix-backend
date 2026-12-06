import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_READ_ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatLead,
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

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const leadId = getPathParam(event, 'leadId');

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    let res;
    try {
      res = await db.send(
        new GetCommand({ TableName: tableName, Key: keys.lead(gymId, leadId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!res?.Item) {
      throw new AppError(404, ERROR_CODES.LEAD_NOT_FOUND, 'Lead was not found');
    }

    return ok({ lead: formatLead(res.Item) });
  });
}

export const handler = createHandler();
