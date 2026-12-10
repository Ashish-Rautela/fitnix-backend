import { GetUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, SAAS_SUBSCRIPTION_STATUS, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatUserGym,
  getDocClient,
  getGymsTableName,
  getStaffTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { getAuthContext, withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient } from '../../../_shared/utils/cognito.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, normalizeEmail } from '../../../_shared/validation/common.mjs';

function extractBearerToken(event) {
  const header = event?.headers?.authorization || event?.headers?.Authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function resolveCallerEmail(auth, event, db, usersTableName, getClient) {
  if (auth.email) {
    return { email: normalizeEmail(auth.email), userProfile: null };
  }

  let profileRes;
  try {
    profileRes = await db.send(
      new GetCommand({ TableName: usersTableName, Key: keys.userProfile(auth.userId) })
    );
  } catch (err) {
    throw mapDynamoError(err);
  }

  if (profileRes?.Item?.email) {
    return { email: normalizeEmail(profileRes.Item.email), userProfile: profileRes.Item };
  }

  const accessToken = auth.tokenUse === 'access' ? extractBearerToken(event) : null;
  const client = accessToken ? getClient() : null;
  if (accessToken && client) {
    try {
      const userRes = await client.send(new GetUserCommand({ AccessToken: accessToken }));
      const emailAttr = (userRes?.UserAttributes || []).find((a) => a.Name === 'email')?.Value;
      if (emailAttr) {
        return { email: normalizeEmail(emailAttr), userProfile: profileRes?.Item || null };
      }
    } catch {
      // Fallback handled below
    }
  }

  throw new AppError(
    400,
    ERROR_CODES.INVALID_INPUT,
    'Unable to resolve verified email for your account'
  );
}

export function createHandler({ docClient, cognitoClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const db = docClient || getDocClient();
    const staffTableName = getStaffTableName();
    const usersTableName = getUsersTableName();
    const gymsTableName = getGymsTableName();

    const { email, userProfile: loadedProfile } = await resolveCallerEmail(
      auth,
      event,
      db,
      usersTableName,
      () => (cognitoClient !== undefined ? cognitoClient : getCognitoClient())
    );

    const method = event?.requestContext?.http?.method?.toUpperCase() || 'GET';
    const gymId = event?.pathParameters?.gymId;

    if (method === 'GET' && !gymId) {
      let queryRes;
      try {
        queryRes = await db.send(
          new QueryCommand({
            TableName: staffTableName,
            IndexName: 'GSI1',
            KeyConditionExpression: 'GSI1PK = :pk',
            ExpressionAttributeValues: {
              ':pk': `STAFF_INVITE_EMAIL#${email}`,
            },
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }

      const invites = (queryRes?.Items || []).map((item) => ({
        gymId: item.gymId,
        gymName: item.gymName,
        staffId: item.staffId,
        email: item.email,
        fullName: item.fullName,
        role: item.role,
        status: item.status || 'PENDING',
        createdAt: item.createdAt ?? null,
      }));

      return ok({ invites, count: invites.length });
    }

    const targetGymId = getPathParam(event, 'gymId');
    let inviteRes;
    let gymRes;
    let userProfile = loadedProfile;

    try {
      const reads = [
        db.send(new GetCommand({ TableName: staffTableName, Key: keys.staffInvite(targetGymId, email) })),
        db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(targetGymId) })),
      ];
      if (!userProfile) {
        reads.push(db.send(new GetCommand({ TableName: usersTableName, Key: keys.userProfile(auth.userId) })));
      }
      const results = await Promise.all(reads);
      inviteRes = results[0];
      gymRes = results[1];
      if (!userProfile) userProfile = results[2]?.Item || null;
    } catch (err) {
      throw mapDynamoError(err);
    }

    const invite = inviteRes?.Item;
    if (!invite) {
      throw new AppError(404, ERROR_CODES.INVITE_NOT_FOUND, 'Staff invitation was not found');
    }
    if (!gymRes?.Item) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym was not found');
    }

    const now = new Date().toISOString();
    const userGymItem = {
      ...keys.userGym(auth.userId, targetGymId),
      entityType: ENTITY_TYPES.USER_GYM,
      userId: auth.userId,
      gymId: targetGymId,
      gymName: gymRes.Item.gymName,
      role: invite.role,
      status: STATUS.ACTIVE,
      joinedAt: now,
      updatedAt: now,
    };

    const gymUserItem = {
      ...keys.gymUser(targetGymId, auth.userId),
      entityType: ENTITY_TYPES.GYM_USER,
      gymId: targetGymId,
      userId: auth.userId,
      role: invite.role,
      status: STATUS.ACTIVE,
      joinedAt: now,
      updatedAt: now,
    };

    const transactItems = [
      {
        Put: {
          TableName: usersTableName,
          Item: userGymItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      {
        Put: {
          TableName: gymsTableName,
          Item: gymUserItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      {
        Update: {
          TableName: staffTableName,
          Key: keys.staff(targetGymId, invite.staffId),
          UpdateExpression: 'SET linkedUserId = :uid, inviteStatus = :linked, updatedAt = :updatedAt',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':uid': auth.userId,
            ':linked': 'LINKED',
            ':updatedAt': now,
          },
        },
      },
      {
        Delete: {
          TableName: staffTableName,
          Key: keys.staffInvite(targetGymId, email),
          ConditionExpression: 'attribute_exists(PK)',
        },
      },
    ];

    if (!userProfile) {
      transactItems.push({
        Put: {
          TableName: usersTableName,
          Item: {
            ...keys.userProfile(auth.userId),
            entityType: ENTITY_TYPES.USER,
            userId: auth.userId,
            email,
            username: auth.username ?? invite.fullName,
            name: auth.name ?? invite.fullName,
            authProvider: 'COGNITO',
            onboardingCompleted: true,
            defaultGymId: targetGymId,
            hasSubscription: false,
            subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.NONE,
            subscriptionPlanCode: null,
            subscriptionExpiresAt: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
    } else if (!userProfile.onboardingCompleted || !userProfile.defaultGymId) {
      transactItems.push({
        Update: {
          TableName: usersTableName,
          Key: keys.userProfile(auth.userId),
          UpdateExpression:
            'SET onboardingCompleted = :true, defaultGymId = :gymId, updatedAt = :updatedAt',
          ExpressionAttributeValues: {
            ':true': true,
            ':gymId': userProfile.defaultGymId || targetGymId,
            ':updatedAt': now,
          },
        },
      });
    }

    try {
      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));
    } catch (err) {
      throw mapDynamoError(err, {
        firstConditionCode: ERROR_CODES.TRANSACTION_FAILED,
        firstConditionMessage: 'You already have active access to this gym',
      });
    }

    logger.info('Staff invite accepted', { userId: auth.userId, gymId: targetGymId, role: invite.role });

    return ok(
      {
        membership: formatUserGym(userGymItem),
        staffId: invite.staffId,
      },
      'Staff invitation accepted successfully'
    );
  });
}

export const handler = createHandler();
