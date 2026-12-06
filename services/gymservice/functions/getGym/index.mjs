import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLE_LIST } from '../../../_shared/constants/roles.mjs';
import {
  formatGymProfile,
  formatGymSettings,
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

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: ROLE_LIST,
    });

    let profileRes;
    let settingsRes;
    try {
      [profileRes, settingsRes] = await Promise.all([
        db.send(new GetCommand({ TableName: tableName, Key: keys.gymProfile(gymId) })),
        db.send(new GetCommand({ TableName: tableName, Key: keys.gymSettings(gymId) })),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!profileRes?.Item) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym not found');
    }

    return ok({
      gym: formatGymProfile(profileRes.Item),
      settings: formatGymSettings(settingsRes?.Item || { gymId }),
      role: access.role,
    });
  });
}

export const handler = createHandler();
