import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPES, MEMBER_ADMIN_ROLES, ROLES } from '../../../_shared/constants/roles.mjs';
import {
  getDocClient,
  getGymsTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { hashPassword, resolveGymDefaultPassword } from '../../../_shared/utils/memberAuth.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateDefaultMemberPassword,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const method = (
      event?.requestContext?.http?.method ||
      event?.httpMethod ||
      'GET'
    ).toUpperCase();

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });
    const isOwner = access.role === ROLES.OWNER;

    if (method === 'GET') {
      const info = await resolveGymDefaultPassword({ docClient: db, gymsTableName, gymId });
      return ok(
        {
          gymId,
          gymName: info.gymName,
          usingCustomDefault: info.usingCustomDefault,
          ...(isOwner ? { defaultPassword: info.defaultPassword } : {}),
          updatedAt: info.updatedAt,
        },
        'Default member password settings retrieved successfully'
      );
    }

    const body = parseJsonBody(event);
    const now = new Date().toISOString();

    if (body.resetToGymName === true) {
      try {
        await db.send(
          new UpdateCommand({
            TableName: gymsTableName,
            Key: keys.gymSettings(gymId),
            UpdateExpression:
              'REMOVE defaultMemberPasswordHash, defaultMemberPassword, defaultMemberPasswordUpdatedAt SET updatedAt = :now, updatedBy = :by',
            ExpressionAttributeValues: {
              ':now': now,
              ':by': auth.userId,
            },
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }

      const info = isOwner
        ? await resolveGymDefaultPassword({ docClient: db, gymsTableName, gymId })
        : null;

      return ok(
        {
          gymId,
          usingCustomDefault: false,
          ...(isOwner ? { defaultPassword: info?.gymName || null } : {}),
          updatedAt: now,
        },
        'Default member password reset to gym name'
      );
    }

    const defaultPassword = validateDefaultMemberPassword(
      body.defaultPassword,
      'defaultPassword'
    );
    const passwordHash = hashPassword(defaultPassword);

    try {
      await db.send(
        new UpdateCommand({
          TableName: gymsTableName,
          Key: keys.gymSettings(gymId),
          UpdateExpression:
            'SET entityType = :et, gymId = :gid, defaultMemberPasswordHash = :hash, defaultMemberPassword = :pwd, defaultMemberPasswordUpdatedAt = :now, updatedAt = :now, updatedBy = :by',
          ExpressionAttributeValues: {
            ':et': ENTITY_TYPES.GYM_SETTINGS,
            ':gid': gymId,
            ':hash': passwordHash,
            ':pwd': defaultPassword,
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
        gymId,
        usingCustomDefault: true,
        ...(isOwner ? { defaultPassword } : {}),
        updatedAt: now,
      },
      'Default member password updated successfully'
    );
  });
}

export const handler = createHandler();
