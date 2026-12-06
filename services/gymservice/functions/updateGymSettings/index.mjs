import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { CHECKIN_MODES, ENTITY_TYPES, ROLES } from '../../../_shared/constants/roles.mjs';
import {
  buildUpdateExpression,
  formatGymSettings,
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
import { hashPassword } from '../../../_shared/utils/memberAuth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateCurrency,
  validateDefaultMemberPassword,
  validateNonEmptyString,
  validatePositiveNumber,
} from '../../../_shared/validation/common.mjs';

const VALID_CHECKIN_MODES = new Set(Object.values(CHECKIN_MODES));

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: [ROLES.OWNER, ROLES.ADMIN],
    });

    let gymRes;
    try {
      gymRes = await db.send(
        new GetCommand({ TableName: tableName, Key: keys.gymProfile(gymId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!gymRes?.Item) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym not found');
    }

    const updates = {};

    if (body.timezone !== undefined) {
      updates.timezone = validateNonEmptyString(body.timezone, 'timezone', { min: 2, max: 60 });
    }

    if (body.currency !== undefined) {
      updates.currency = validateCurrency(body.currency);
    }

    if (body.checkinMode !== undefined) {
      const mode = validateNonEmptyString(body.checkinMode, 'checkinMode', {
        min: 3,
        max: 30,
      }).toUpperCase();
      if (!VALID_CHECKIN_MODES.has(mode)) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          `checkinMode must be one of: ${[...VALID_CHECKIN_MODES].join(', ')}`
        );
      }
      updates.checkinMode = mode;
    }

    if (body.autoRenewReminderDays !== undefined) {
      updates.autoRenewReminderDays = validatePositiveNumber(
        body.autoRenewReminderDays,
        'autoRenewReminderDays',
        { min: 1, max: 60, integer: true }
      );
    }

    if (body.defaultMemberPassword !== undefined) {
      if (body.defaultMemberPassword === null || body.defaultMemberPassword === '') {
        updates.defaultMemberPasswordHash = null;
        updates.defaultMemberPasswordUpdatedAt = null;
      } else {
        const cleanPass = validateDefaultMemberPassword(
          body.defaultMemberPassword,
          'defaultMemberPassword'
        );
        updates.defaultMemberPasswordHash = hashPassword(cleanPass);
        updates.defaultMemberPasswordUpdatedAt = new Date().toISOString();
      }
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        'At least one setting field must be provided'
      );
    }

    const now = new Date().toISOString();
    const expr = buildUpdateExpression({
      entityType: ENTITY_TYPES.GYM_SETTINGS,
      gymId,
      ...updates,
      updatedAt: now,
    });

    let updatedRes;
    try {
      updatedRes = await db.send(
        new UpdateCommand({
          TableName: tableName,
          Key: keys.gymSettings(gymId),
          ...expr,
          ReturnValues: 'ALL_NEW',
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Gym settings updated', { gymId, updatedBy: auth.userId });

    return ok({ settings: formatGymSettings(updatedRes.Attributes) }, 'Gym settings updated successfully');
  });
}

export const handler = createHandler();
