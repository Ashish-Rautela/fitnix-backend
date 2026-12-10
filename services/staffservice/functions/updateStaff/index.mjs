import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  buildUpdateExpression,
  formatStaff,
  getDocClient,
  getGymsTableName,
  getStaffTableName,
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
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
  validatePhone,
  validatePositiveNumber,
} from '../../../_shared/validation/common.mjs';

const UPDATABLE_ROLES = new Set([ROLES.ADMIN, ROLES.MANAGER, ROLES.TRAINER, ROLES.STAFF]);
const UPDATABLE_STATUSES = new Set([STATUS.ACTIVE, STATUS.INACTIVE, STATUS.SUSPENDED]);

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const staffId = getPathParam(event, 'staffId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const staffTableName = getStaffTableName();
    const usersTableName = getUsersTableName();
    const gymsTableName = getGymsTableName();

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
        new GetCommand({ TableName: staffTableName, Key: keys.staff(gymId, staffId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = existingRes?.Item;
    if (!existing) {
      throw new AppError(404, ERROR_CODES.STAFF_NOT_FOUND, 'Staff member not found');
    }
    if (existing.status === STATUS.ARCHIVED) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Cannot update an archived staff member');
    }
    if (existing.role === ROLES.OWNER) {
      throw new AppError(403, ERROR_CODES.CANNOT_REMOVE_OWNER, 'Cannot modify the gym owner record here');
    }
    if (existing.role === ROLES.ADMIN && access.role !== ROLES.OWNER) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Only the gym owner can modify admin staff');
    }

    const updates = {};

    if (body.fullName !== undefined) {
      updates.fullName = validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 });
    }
    if (body.phone !== undefined) {
      updates.phone = validatePhone(body.phone);
    }
    if (body.specialization !== undefined) {
      updates.specialization =
        body.specialization === null || body.specialization === ''
          ? null
          : validateOptionalString(body.specialization, 'specialization', { min: 2, max: 120 });
    }
    if (body.salary !== undefined) {
      updates.salary =
        body.salary === null
          ? null
          : validatePositiveNumber(body.salary, 'salary', { min: 0, max: 10000000 });
    }
    if (body.joiningDate !== undefined) {
      updates.joiningDate = validateIsoDate(body.joiningDate, 'joiningDate');
    }
    if (body.role !== undefined) {
      const nextRole = validateNonEmptyString(body.role, 'role', { min: 2, max: 30 }).toUpperCase();
      if (nextRole === ROLES.OWNER) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Cannot promote staff to OWNER');
      }
      if (!UPDATABLE_ROLES.has(nextRole)) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          `role must be one of: ${[...UPDATABLE_ROLES].join(', ')}`
        );
      }
      if (nextRole === ROLES.ADMIN && access.role !== ROLES.OWNER) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Only the gym owner can assign ADMIN role');
      }
      updates.role = nextRole;
    }
    if (body.status !== undefined) {
      const nextStatus = validateNonEmptyString(body.status, 'status', {
        min: 2,
        max: 20,
      }).toUpperCase();
      if (!UPDATABLE_STATUSES.has(nextStatus)) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          `status must be one of: ${[...UPDATABLE_STATUSES].join(', ')}`
        );
      }
      updates.status = nextStatus;
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'At least one field must be provided');
    }

    const now = new Date().toISOString();
    updates.updatedAt = now;
    updates.updatedBy = auth.userId;

    const accessChanged = updates.role !== undefined || updates.status !== undefined;
    const expr = buildUpdateExpression(updates);

    try {
      if (existing.linkedUserId && accessChanged) {
        const nextRole = updates.role || existing.role;
        const nextStatus = updates.status || existing.status;
        await db.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: staffTableName,
                  Key: keys.staff(gymId, staffId),
                  ...expr,
                  ConditionExpression: 'attribute_exists(PK)',
                },
              },
              {
                Update: {
                  TableName: usersTableName,
                  Key: keys.userGym(existing.linkedUserId, gymId),
                  UpdateExpression: 'SET #role = :role, #status = :status, updatedAt = :updatedAt',
                  ConditionExpression: 'attribute_exists(PK)',
                  ExpressionAttributeNames: { '#role': 'role', '#status': 'status' },
                  ExpressionAttributeValues: {
                    ':role': nextRole,
                    ':status': nextStatus,
                    ':updatedAt': now,
                  },
                },
              },
              {
                Update: {
                  TableName: gymsTableName,
                  Key: keys.gymUser(gymId, existing.linkedUserId),
                  UpdateExpression: 'SET #role = :role, #status = :status, updatedAt = :updatedAt',
                  ConditionExpression: 'attribute_exists(PK)',
                  ExpressionAttributeNames: { '#role': 'role', '#status': 'status' },
                  ExpressionAttributeValues: {
                    ':role': nextRole,
                    ':status': nextStatus,
                    ':updatedAt': now,
                  },
                },
              },
            ],
          })
        );
        const merged = { ...existing, ...updates };
        logger.info('Staff and linked access updated', { gymId, staffId });
        return ok({ staff: formatStaff(merged) }, 'Staff member updated successfully');
      }

      const updatedRes = await db.send(
        new UpdateCommand({
          TableName: staffTableName,
          Key: keys.staff(gymId, staffId),
          ...expr,
          ConditionExpression: 'attribute_exists(PK)',
          ReturnValues: 'ALL_NEW',
        })
      );

      if (existing.inviteStatus === 'PENDING' && existing.email && updates.role) {
        await db
          .send(
            new UpdateCommand({
              TableName: staffTableName,
              Key: keys.staffInvite(gymId, existing.email),
              UpdateExpression: 'SET #role = :role, updatedAt = :updatedAt',
              ConditionExpression: 'attribute_exists(PK)',
              ExpressionAttributeNames: { '#role': 'role' },
              ExpressionAttributeValues: { ':role': updates.role, ':updatedAt': now },
            })
          )
          .catch(() => {});
      }

      logger.info('Staff member updated', { gymId, staffId });
      return ok({ staff: formatStaff(updatedRes.Attributes) }, 'Staff member updated successfully');
    } catch (err) {
      throw mapDynamoError(err);
    }
  });
}

export const handler = createHandler();
