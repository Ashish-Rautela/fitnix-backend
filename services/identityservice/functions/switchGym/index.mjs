import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { STATUS } from '../../../_shared/constants/roles.mjs';
import {
  getDocClient,
  getGymsTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { parseJsonBody, validateNonEmptyString } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const body = parseJsonBody(event);
    const gymId = validateNonEmptyString(body.gymId, 'gymId', { min: 1, max: 128 });

    const db = docClient || getDocClient();
    const usersTableName = getUsersTableName();
    const gymsTableName = getGymsTableName();

    const membership = await authorizeGymAccess({
      docClient: db,
      usersTableName,
      userId: auth.userId,
      gymId,
    });

    let gymRes;
    try {
      gymRes = await db.send(
        new GetCommand({
          TableName: gymsTableName,
          Key: keys.gymProfile(gymId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const gym = gymRes?.Item;
    if (!gym || gym.status !== STATUS.ACTIVE) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Requested gym was not found');
    }

    try {
      await db.send(
        new UpdateCommand({
          TableName: usersTableName,
          Key: keys.userProfile(auth.userId),
          UpdateExpression: 'SET defaultGymId = :gymId, updatedAt = :updatedAt',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':gymId': gymId,
            ':updatedAt': new Date().toISOString(),
          },
        })
      );
    } catch (err) {
      const name = err?.name || err?.__type;
      if (name !== 'ConditionalCheckFailedException') {
        throw mapDynamoError(err);
      }
    }

    return ok(
      {
        activeGym: {
          gymId: gym.gymId,
          gymName: gym.gymName,
          role: membership.role,
          status: gym.status,
          location: gym.location || null,
        },
      },
      'Switched active gym successfully'
    );
  });
}

export const handler = createHandler();
