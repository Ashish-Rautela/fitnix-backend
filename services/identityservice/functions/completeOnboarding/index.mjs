import { randomUUID } from 'node:crypto';
import { GetUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, ROLES, SAAS_SUBSCRIPTION_STATUS, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatUserGym,
  formatUserProfile,
  getDocClient,
  getGymsTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { getAuthContext, withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient } from '../../../_shared/utils/cognito.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, created, ok } from '../../../_shared/utils/response.mjs';
import {
  parseJsonBody,
  validateLocation,
  validateNonEmptyString,
} from '../../../_shared/validation/common.mjs';

function extractBearerToken(event) {
  const header = event?.headers?.authorization || event?.headers?.Authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function resolveUserAttributes(auth, event, getClient) {
  let { email, username, name } = auth;
  if (email) {
    return { email, username, name };
  }

  const accessToken = auth.tokenUse === 'access' ? extractBearerToken(event) : null;
  const cognitoClient = accessToken ? getClient() : null;
  if (!accessToken || !cognitoClient) {
    return { email, username, name };
  }

  try {
    const userRes = await cognitoClient.send(new GetUserCommand({ AccessToken: accessToken }));
    const attrs = Object.fromEntries(
      (userRes?.UserAttributes || []).map((a) => [a.Name, a.Value])
    );
    return {
      email: attrs.email ? attrs.email.toLowerCase() : email,
      username: attrs.preferred_username || username,
      name: attrs.name || name,
    };
  } catch {
    return { email, username, name };
  }
}

export function createHandler({ docClient, cognitoClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const body = parseJsonBody(event);

    if (body.userId !== undefined && body.userId !== auth.userId) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'You cannot complete onboarding on behalf of another user'
      );
    }

    const gymName = validateNonEmptyString(body.gymName, 'gymName', { min: 2, max: 100 });
    const gymLocation = validateLocation(body.gymLocation);

    const phone =
      body.phone !== undefined && body.phone !== null && body.phone !== ''
        ? validateNonEmptyString(body.phone, 'phone', { min: 6, max: 25 })
        : undefined;
    const timezone =
      body.timezone !== undefined && body.timezone !== null && body.timezone !== ''
        ? validateNonEmptyString(body.timezone, 'timezone', { min: 2, max: 60 })
        : 'UTC';
    const currency =
      body.currency !== undefined && body.currency !== null && body.currency !== ''
        ? validateNonEmptyString(body.currency, 'currency', { min: 3, max: 3 }).toUpperCase()
        : 'USD';

    const rawIdempotencyKey =
      body.idempotencyKey ??
      event?.headers?.['idempotency-key'] ??
      event?.headers?.['Idempotency-Key'];
    const idempotencyKey =
      typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim().length > 0
        ? validateNonEmptyString(rawIdempotencyKey, 'idempotencyKey', { min: 1, max: 128 })
        : undefined;

    const db = docClient || getDocClient();
    const usersTableName = getUsersTableName();
    const gymsTableName = getGymsTableName();

    let existingProfileRes;
    try {
      existingProfileRes = await db.send(
        new GetCommand({
          TableName: usersTableName,
          Key: keys.userProfile(auth.userId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existingProfile = existingProfileRes?.Item;

    if (existingProfile?.onboardingCompleted === true) {
      if (idempotencyKey && existingProfile.onboardingIdempotencyKey === idempotencyKey) {
        const defaultGymId = existingProfile.defaultGymId;
        let gymProfileRes;
        let membershipRes;
        try {
          [gymProfileRes, membershipRes] = await Promise.all([
            db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(defaultGymId) })),
            db.send(
              new GetCommand({
                TableName: usersTableName,
                Key: keys.userGym(auth.userId, defaultGymId),
              })
            ),
          ]);
        } catch (err) {
          throw mapDynamoError(err);
        }

        return ok(
          {
            idempotent: true,
            user: formatUserProfile(existingProfile),
            gym: gymProfileRes?.Item || null,
            membership: formatUserGym(membershipRes?.Item),
          },
          'Onboarding already completed'
        );
      }

      throw new AppError(
        409,
        ERROR_CODES.DUPLICATE_ONBOARDING,
        'Onboarding has already been completed for this account'
      );
    }

    const resolvedAttrs = await resolveUserAttributes(
      auth,
      event,
      () => (cognitoClient !== undefined ? cognitoClient : getCognitoClient())
    );

    const gymId = generateId();
    const now = new Date().toISOString();
    const authProvider =
      typeof auth.claims?.identities === 'string' || Array.isArray(auth.claims?.identities)
        ? 'GOOGLE'
        : 'COGNITO';

    const userProfileItem = {
      ...keys.userProfile(auth.userId),
      entityType: ENTITY_TYPES.USER,
      userId: auth.userId,
      email: existingProfile?.email ?? resolvedAttrs.email,
      username: existingProfile?.username ?? resolvedAttrs.username,
      name: existingProfile?.name ?? resolvedAttrs.name,
      authProvider: existingProfile?.authProvider ?? authProvider,
      onboardingCompleted: true,
      onboardingIdempotencyKey: idempotencyKey,
      defaultGymId: gymId,
      hasSubscription: existingProfile?.hasSubscription ?? false,
      subscriptionStatus: existingProfile?.subscriptionStatus ?? SAAS_SUBSCRIPTION_STATUS.NONE,
      subscriptionPlanCode: existingProfile?.subscriptionPlanCode ?? null,
      subscriptionExpiresAt: existingProfile?.subscriptionExpiresAt ?? null,
      createdAt: existingProfile?.createdAt || now,
      updatedAt: now,
    };

    const gymProfileItem = {
      ...keys.gymProfile(gymId),
      entityType: ENTITY_TYPES.GYM,
      gymId,
      gymName,
      ownerId: auth.userId,
      location: gymLocation,
      phone,
      status: STATUS.ACTIVE,
      hasSubscription: false,
      subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.NONE,
      subscriptionPlanCode: null,
      subscriptionExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const userGymItem = {
      ...keys.userGym(auth.userId, gymId),
      entityType: ENTITY_TYPES.USER_GYM,
      userId: auth.userId,
      gymId,
      gymName,
      role: ROLES.OWNER,
      status: STATUS.ACTIVE,
      joinedAt: now,
      updatedAt: now,
    };

    const gymUserItem = {
      ...keys.gymUser(gymId, auth.userId),
      entityType: ENTITY_TYPES.GYM_USER,
      gymId,
      userId: auth.userId,
      role: ROLES.OWNER,
      status: STATUS.ACTIVE,
      joinedAt: now,
      updatedAt: now,
    };

    const gymSettingsItem = {
      ...keys.gymSettings(gymId),
      entityType: ENTITY_TYPES.GYM_SETTINGS,
      gymId,
      timezone,
      currency,
      checkinMode: 'QR_AND_MANUAL',
      createdAt: now,
      updatedAt: now,
    };

    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: usersTableName,
                Item: userProfileItem,
                ConditionExpression: 'attribute_not_exists(PK) OR onboardingCompleted = :false',
                ExpressionAttributeValues: {
                  ':false': false,
                },
              },
            },
            {
              Put: {
                TableName: gymsTableName,
                Item: gymProfileItem,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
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
              Put: {
                TableName: gymsTableName,
                Item: gymSettingsItem,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
          ],
        })
      );
    } catch (err) {
      throw mapDynamoError(err, {
        firstConditionCode: ERROR_CODES.DUPLICATE_ONBOARDING,
        firstConditionMessage: 'Onboarding has already been completed for this account',
      });
    }

    logger.info('Onboarding completed', {
      userId: auth.userId,
      gymId,
      role: ROLES.OWNER,
    });

    return created(
      {
        user: formatUserProfile(userProfileItem),
        gym: {
          gymId,
          gymName,
          ownerId: auth.userId,
          location: gymLocation,
          phone: phone ?? null,
          status: STATUS.ACTIVE,
          createdAt: now,
        },
        membership: formatUserGym(userGymItem),
        settings: {
          gymId,
          timezone,
          currency,
          checkinMode: gymSettingsItem.checkinMode,
        },
      },
      'Onboarding completed successfully'
    );
  });
}

export const handler = createHandler();
