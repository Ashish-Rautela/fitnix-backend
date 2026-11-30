import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatUserGym,
  getDocClient,
  getGymCoreTableName,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { getAuthContext, withHandler } from '../../../_shared/middleware/auth.mjs';
import { ok } from '../../../_shared/utils/response.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    let result;
    try {
      result = await db.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
          ExpressionAttributeValues: {
            ':pk': `USER#${auth.userId}`,
            ':skPrefix': 'GYM#',
          },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const gyms = (result?.Items || []).map(formatUserGym);

    return ok(
      {
        gyms,
        count: gyms.length,
      },
      'User gyms retrieved successfully'
    );
  });
}

export const handler = createHandler();
