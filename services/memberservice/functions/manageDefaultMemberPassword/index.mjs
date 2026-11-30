import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPES, MEMBER_ADMIN_ROLES } from '../../../_shared/constants/roles.mjs';
import {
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
import { hashPassword, resolveGymDefaultPassword } from '../../../_shared/utils/memberAuth.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateNonEmptyString,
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
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });

    if (method === 'GET') {
      const info = await resolveGymDefaultPassword({ docClient: db, tableName, gymId });
      return ok(
        {
          gymId,
          gymName: info.gymName,
          usingCustomDefault: info.usingCustomDefault,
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
            TableName: tableName,
            Key: keys.gymSettings(gymId),
            UpdateExpression:
              'REMOVE defaultMemberPasswordHash, defaultMemberPasswordUpdatedAt SET updatedAt = :now, updatedBy = :by',
            ExpressionAttributeValues: {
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
          usingCustomDefault: false,
          updatedAt: now,
        },
        'Default member password reset to gym name'
      );
    }

    const defaultPassword = validateNonEmptyString(body.defaultPassword, 'defaultPassword', {
      min: 2,
      max: 100,
    });
    const passwordHash = hashPassword(defaultPassword);

    try {
      await db.send(
        new UpdateCommand({
          TableName: tableName,
          Key: keys.gymSettings(gymId),
          UpdateExpression:
            'SET entityType = :et, gymId = :gid, defaultMemberPasswordHash = :hash, defaultMemberPasswordUpdatedAt = :now, updatedAt = :now, updatedBy = :by',
          ExpressionAttributeValues: {
            ':et': ENTITY_TYPES.GYM_SETTINGS,
            ':gid': gymId,
            ':hash': passwordHash,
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
        updatedAt: now,
      },
      'Default member password updated successfully'
    );
  });
}

export const handler = createHandler();
