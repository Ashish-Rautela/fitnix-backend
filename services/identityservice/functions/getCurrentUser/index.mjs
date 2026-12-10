import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { SAAS_SUBSCRIPTION_STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatUserGym,
  formatUserProfile,
  getDocClient,
  getUsersTableName,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { getAuthContext, withHandler } from '../../../_shared/middleware/auth.mjs';
import { ok } from '../../../_shared/utils/response.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const db = docClient || getDocClient();
    const usersTableName = getUsersTableName();

    let result;
    try {
      result = await db.send(
        new QueryCommand({
          TableName: usersTableName,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: {
            ':pk': `USER#${auth.userId}`,
          },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const items = result?.Items || [];
    const profileItem = items.find((item) => item.SK === 'PROFILE');
    const gyms = items
      .filter((item) => typeof item.SK === 'string' && item.SK.startsWith('GYM#'))
      .map(formatUserGym);

    const user = profileItem
      ? formatUserProfile(profileItem)
      : {
          userId: auth.userId,
          email: auth.email,
          username: auth.username,
          name: auth.name,
          authProvider: null,
          onboardingCompleted: false,
          defaultGymId: null,
          hasSubscription: false,
          subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.NONE,
          subscriptionPlanCode: null,
          subscriptionExpiresAt: null,
          createdAt: null,
          updatedAt: null,
        };

    return ok(
      {
        user,
        gyms,
        requiresOnboarding: !user.onboardingCompleted,
      },
      'User profile retrieved successfully'
    );
  });
}

export const handler = createHandler();
