import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLE_LIST, ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatStaff,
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
    const staffId = getPathParam(event, 'staffId');

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: ROLE_LIST,
    });

    let res;
    try {
      res = await db.send(
        new GetCommand({
          TableName: tableName,
          Key: keys.staff(gymId, staffId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!res?.Item) {
      throw new AppError(404, ERROR_CODES.STAFF_NOT_FOUND, 'Staff member not found');
    }

    const staff = formatStaff(res.Item);
    if (![ROLES.OWNER, ROLES.ADMIN].includes(access.role)) {
      staff.salary = null;
    }

    return ok({ staff });
  });
}

export const handler = createHandler();
