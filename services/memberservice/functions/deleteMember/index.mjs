import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_ADMIN_ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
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
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const memberId = getPathParam(event, 'memberId');

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });

    const now = new Date().toISOString();

    try {
      await db.send(
        new UpdateCommand({
          TableName: tableName,
          Key: keys.member(gymId, memberId),
          UpdateExpression:
            'SET #st = :archived, archivedAt = :now, archivedBy = :by, updatedAt = :now, updatedBy = :by',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeNames: {
            '#st': 'status',
          },
          ExpressionAttributeValues: {
            ':archived': STATUS.ARCHIVED,
            ':now': now,
            ':by': auth.userId,
          },
        })
      );
    } catch (err) {
      const name = err?.name || err?.__type;
      if (name === 'ConditionalCheckFailedException') {
        throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
      }
      throw mapDynamoError(err);
    }

    return ok(
      {
        memberId,
        gymId,
        status: STATUS.ARCHIVED,
      },
      'Member archived successfully'
    );
  });
}

export const handler = createHandler();
