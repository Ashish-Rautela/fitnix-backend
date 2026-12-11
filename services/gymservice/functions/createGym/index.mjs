import { randomUUID } from 'node:crypto';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  CHECKIN_MODES,
  ENTITY_TYPES,
  ROLES,
  SAAS_SUBSCRIPTION_STATUS,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatGymProfile,
  formatGymSettings,
  formatUserGym,
  getDocClient,
  getGymsTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { getAuthContext, withHandler } from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import {
  parseJsonBody,
  validateCurrency,
  validateLocation,
  validateNonEmptyString,
  validateOperatingHours,
  validateOptionalString,
  validatePhone,
  validatePositiveNumber,
} from '../../../_shared/validation/common.mjs';

const VALID_CHECKIN_MODES = new Set(Object.values(CHECKIN_MODES));

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const body = parseJsonBody(event);

    const gymName = validateNonEmptyString(body.gymName, 'gymName', { min: 2, max: 100 });
    const gymLocation = validateLocation(body.gymLocation ?? body.location);
    const phone =
      body.phone !== undefined && body.phone !== null && body.phone !== ''
        ? validatePhone(body.phone, 'phone')
        : undefined;
    const description = validateOptionalString(body.description, 'description', {
      min: 2,
      max: 500,
    });
    const operatingHours = validateOperatingHours(body.operatingHours);
    const timezone =
      validateOptionalString(body.timezone, 'timezone', { min: 2, max: 60 }) || 'UTC';
    const currency =
      body.currency !== undefined && body.currency !== null && body.currency !== ''
        ? validateCurrency(body.currency)
        : 'USD';

    const checkinMode = body.checkinMode
      ? String(body.checkinMode).trim().toUpperCase()
      : CHECKIN_MODES.QR_AND_MANUAL;
    if (!VALID_CHECKIN_MODES.has(checkinMode)) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `checkinMode must be one of: ${[...VALID_CHECKIN_MODES].join(', ')}`
      );
    }

    const autoRenewReminderDays =
      body.autoRenewReminderDays !== undefined
        ? validatePositiveNumber(body.autoRenewReminderDays, 'autoRenewReminderDays', {
            min: 1,
            max: 60,
            integer: true,
          })
        : 7;

    if (body.setAsDefault !== undefined && typeof body.setAsDefault !== 'boolean') {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'setAsDefault must be a boolean');
    }
    const setAsDefault = Boolean(body.setAsDefault);

    const db = docClient || getDocClient();
    const usersTableName = getUsersTableName();
    const gymsTableName = getGymsTableName();

    let userRes;
    try {
      userRes = await db.send(
        new GetCommand({
          TableName: usersTableName,
          Key: keys.userProfile(auth.userId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!userRes?.Item?.onboardingCompleted) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        'Complete onboarding before creating an additional gym'
      );
    }

    const gymId = generateId();
    const now = new Date().toISOString();

    const gymProfileItem = {
      ...keys.gymProfile(gymId),
      entityType: ENTITY_TYPES.GYM,
      gymId,
      gymName,
      ownerId: auth.userId,
      location: gymLocation,
      phone,
      description,
      operatingHours: operatingHours ?? undefined,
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
      checkinMode,
      autoRenewReminderDays,
      createdAt: now,
      updatedAt: now,
    };

    const transactItems = [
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
    ];

    if (setAsDefault) {
      transactItems.push({
        Update: {
          TableName: usersTableName,
          Key: keys.userProfile(auth.userId),
          UpdateExpression: 'SET defaultGymId = :gymId, updatedAt = :updatedAt',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':gymId': gymId,
            ':updatedAt': now,
          },
        },
      });
    }

    try {
      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Additional gym created', { userId: auth.userId, gymId });

    return created(
      {
        gym: formatGymProfile(gymProfileItem),
        membership: formatUserGym(userGymItem),
        settings: formatGymSettings(gymSettingsItem, {
          includeDefaultPassword: true,
          defaultGymName: gymName,
        }),
      },
      'Gym created successfully'
    );
  });
}

export const handler = createHandler();
