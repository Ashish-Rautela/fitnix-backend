import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatStaff,
  getDocClient,
  getGymsTableName,
  getStaffTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const staffId = getPathParam(event, 'staffId');

    const db = docClient || getDocClient();
    const staffTableName = getStaffTableName();
    const usersTableName = getUsersTableName();
    const gymsTableName = getGymsTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      usersTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: [ROLES.OWNER, ROLES.ADMIN],
    });

    let staffRes;
    let gymRes;
    try {
      [staffRes, gymRes] = await Promise.all([
        db.send(new GetCommand({ TableName: staffTableName, Key: keys.staff(gymId, staffId) })),
        db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = staffRes?.Item;
    if (!existing) {
      throw new AppError(404, ERROR_CODES.STAFF_NOT_FOUND, 'Staff member not found');
    }

    const ownerId = gymRes?.Item?.ownerId;
    if (existing.role === ROLES.OWNER || (ownerId && existing.linkedUserId === ownerId)) {
      throw new AppError(
        400,
        ERROR_CODES.CANNOT_REMOVE_OWNER,
        'Cannot remove the gym owner'
      );
    }
    if (existing.role === ROLES.ADMIN && access.role !== ROLES.OWNER) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Only the gym owner can remove admin staff');
    }
    if (existing.linkedUserId === auth.userId) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'You cannot remove your own active access');
    }

    const now = new Date().toISOString();
    const transactItems = [
      {
        Update: {
          TableName: staffTableName,
          Key: keys.staff(gymId, staffId),
          UpdateExpression:
            'SET #status = :archived, updatedAt = :updatedAt, updatedBy = :updatedBy',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':archived': STATUS.ARCHIVED,
            ':updatedAt': now,
            ':updatedBy': auth.userId,
          },
        },
      },
    ];

    if (existing.linkedUserId) {
      transactItems.push(
        { Delete: { TableName: usersTableName, Key: keys.userGym(existing.linkedUserId, gymId) } },
        { Delete: { TableName: gymsTableName, Key: keys.gymUser(gymId, existing.linkedUserId) } }
      );
    }
    if (existing.inviteStatus === 'PENDING' && existing.email) {
      transactItems.push({
        Delete: { TableName: staffTableName, Key: keys.staffInvite(gymId, existing.email) },
      });
    }

    try {
      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Staff member removed/archived', { gymId, staffId, removedBy: auth.userId });

    return ok(
      {
        staff: formatStaff({ ...existing, status: STATUS.ARCHIVED, updatedAt: now }),
      },
      'Staff member removed successfully'
    );
  });
}

export const handler = createHandler();
