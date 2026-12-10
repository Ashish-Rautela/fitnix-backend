import { randomUUID } from 'node:crypto';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatStaff,
  getDocClient,
  getGymsTableName,
  getStaffTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';
import {
  buildStaffPersistenceItems,
  persistStaffRecord,
  validateStaffCreateInput,
} from '../_staffRecord.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const staffTableName = getStaffTableName();
    const gymsTableName = getGymsTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: [ROLES.OWNER, ROLES.ADMIN],
    });

    const now = new Date().toISOString();
    const input = validateStaffCreateInput(body, {
      callerRole: access.role,
      todayIso: now.slice(0, 10),
    });

    let gymRes;
    try {
      gymRes = await db.send(
        new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!gymRes?.Item) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym not found');
    }

    const { staffItem, inviteItem } = buildStaffPersistenceItems({
      gymId,
      gymName: gymRes.Item.gymName,
      authUserId: auth.userId,
      input,
      now,
      generateId,
    });

    await persistStaffRecord({ db, staffTableName, staffItem, inviteItem });

    logger.info('Staff member created', {
      gymId,
      staffId: staffItem.staffId,
      role: staffItem.role,
      grantAccess: input.grantAccess,
    });

    return created(
      {
        staff: formatStaff(staffItem),
        invite: inviteItem
          ? {
              gymId,
              email: inviteItem.email,
              role: inviteItem.role,
              status: inviteItem.status,
            }
          : null,
      },
      'Staff member created successfully'
    );
  });
}

export const handler = createHandler();
