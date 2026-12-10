import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_ADMIN_ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  getDocClient,
  getGymsTableName,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { resolveGymDefaultPassword } from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const memberId = getPathParam(event, 'memberId');

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();
    const gymsTableName = getGymsTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });

    let memberRes;
    try {
      memberRes = await db.send(
        new GetCommand({
          TableName: membersTableName,
          Key: keys.member(gymId, memberId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const member = memberRes?.Item;
    if (!member) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }
    if (member.status === STATUS.ARCHIVED) {
      throw new AppError(409, ERROR_CODES.MEMBER_ARCHIVED, 'Archived members cannot be modified');
    }

    const defaultCreds = await resolveGymDefaultPassword({
      docClient: db,
      gymsTableName,
      gymId,
    });
    if (!defaultCreds.passwordHash) {
      throw new AppError(
        404,
        ERROR_CODES.GYM_NOT_FOUND,
        'Gym profile or default member password is not configured'
      );
    }

    const now = new Date().toISOString();
    try {
      await db.send(
        new UpdateCommand({
          TableName: membersTableName,
          Key: keys.member(gymId, memberId),
          UpdateExpression:
            'SET passwordHash = :hash, mustChangePassword = :true, updatedAt = :now, updatedBy = :by',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':hash': defaultCreds.passwordHash,
            ':true': true,
            ':now': now,
            ':by': auth.userId,
          },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    return ok(
      {
        memberId,
        gymId,
        mustChangePassword: true,
        resetTo: defaultCreds.usingCustomDefault ? 'CUSTOM_DEFAULT' : 'GYM_NAME',
      },
      'Member password reset to gym default successfully'
    );
  });
}

export const handler = createHandler();
