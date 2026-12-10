import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  buildUpdateExpression,
  formatGymProfile,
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
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateLocation,
  validateNonEmptyString,
  validateOperatingHours,
  validateOptionalString,
  validatePhone,
} from '../../../_shared/validation/common.mjs';

const ALLOWED_GYM_STATUS = new Set([STATUS.ACTIVE, STATUS.INACTIVE]);

async function syncGymNameToMemberships({ db, gymsTableName, usersTableName, gymId, gymName, updatedAt }) {
  const userIds = [];
  let exclusiveStartKey;

  do {
    const res = await db.send(
      new QueryCommand({
        TableName: gymsTableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `GYM#${gymId}`,
          ':prefix': 'USER#',
        },
        ProjectionExpression: 'userId',
        ExclusiveStartKey: exclusiveStartKey,
      })
    );
    for (const item of res?.Items || []) {
      if (item.userId) userIds.push(item.userId);
    }
    exclusiveStartKey = res?.LastEvaluatedKey;
  } while (exclusiveStartKey);

  await Promise.all(
    userIds.map((userId) =>
      db.send(
        new UpdateCommand({
          TableName: usersTableName,
          Key: keys.userGym(userId, gymId),
          UpdateExpression: 'SET gymName = :gymName, updatedAt = :updatedAt',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':gymName': gymName,
            ':updatedAt': updatedAt,
          },
        })
      ).catch((err) => {
        if ((err?.name || err?.__type) !== 'ConditionalCheckFailedException') {
          throw err;
        }
      })
    )
  );
}

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();
    const usersTableName = getUsersTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      usersTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: [ROLES.OWNER, ROLES.ADMIN],
    });

    let existingRes;
    try {
      existingRes = await db.send(
        new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = existingRes?.Item;
    if (!existing) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym not found');
    }

    const updates = {};

    if (body.gymName !== undefined) {
      updates.gymName = validateNonEmptyString(body.gymName, 'gymName', { min: 2, max: 100 });
    }

    if (body.gymLocation !== undefined || body.location !== undefined) {
      updates.location = validateLocation(body.gymLocation ?? body.location);
    }

    if (body.phone !== undefined) {
      updates.phone = body.phone === null || body.phone === ''
        ? null
        : validatePhone(body.phone, 'phone');
    }

    if (body.description !== undefined) {
      updates.description =
        body.description === null || body.description === ''
          ? null
          : validateOptionalString(body.description, 'description', { min: 2, max: 500 });
    }

    if (body.operatingHours !== undefined) {
      updates.operatingHours = validateOperatingHours(body.operatingHours);
    }

    if (body.status !== undefined) {
      if (access.role !== ROLES.OWNER) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Only the gym owner can change gym status');
      }
      const nextStatus = validateNonEmptyString(body.status, 'status', { min: 2, max: 20 }).toUpperCase();
      if (!ALLOWED_GYM_STATUS.has(nextStatus)) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          `status must be one of: ${[...ALLOWED_GYM_STATUS].join(', ')}`
        );
      }
      updates.status = nextStatus;
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'At least one field must be provided for update');
    }

    const now = new Date().toISOString();
    updates.updatedAt = now;

    const expr = buildUpdateExpression(updates);

    let updatedRes;
    try {
      updatedRes = await db.send(
        new UpdateCommand({
          TableName: gymsTableName,
          Key: keys.gymProfile(gymId),
          ...expr,
          ConditionExpression: 'attribute_exists(PK)',
          ReturnValues: 'ALL_NEW',
        })
      );

      if (updates.gymName && updates.gymName !== existing.gymName) {
        await syncGymNameToMemberships({
          db,
          gymsTableName,
          usersTableName,
          gymId,
          gymName: updates.gymName,
          updatedAt: now,
        });
      }
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Gym profile updated', { gymId, updatedBy: auth.userId });

    return ok({ gym: formatGymProfile(updatedRes.Attributes) }, 'Gym updated successfully');
  });
}

export const handler = createHandler();
