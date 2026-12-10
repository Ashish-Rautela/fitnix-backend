import { PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, ROLES, STATUS } from '../../_shared/constants/roles.mjs';
import { keys, mapDynamoError } from '../../_shared/database/dynamo.mjs';
import { AppError } from '../../_shared/utils/response.mjs';
import {
  normalizeEmail,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
  validatePhone,
  validatePositiveNumber,
} from '../../_shared/validation/common.mjs';

export const ASSIGNABLE_STAFF_ROLES = new Set([
  ROLES.ADMIN,
  ROLES.MANAGER,
  ROLES.TRAINER,
  ROLES.STAFF,
]);

/**
 * Validates and normalizes staff creation input for single or bulk creation.
 */
export function validateStaffCreateInput(body = {}, { callerRole, todayIso } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Staff row must be a JSON object');
  }

  const fullName = validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 });
  const phone = validatePhone(body.phone);
  const role = validateNonEmptyString(body.role, 'role', { min: 2, max: 30 }).toUpperCase();

  if (role === ROLES.OWNER) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Cannot assign OWNER role via staff management');
  }
  if (!ASSIGNABLE_STAFF_ROLES.has(role)) {
    throw new AppError(
      400,
      ERROR_CODES.INVALID_INPUT,
      `role must be one of: ${[...ASSIGNABLE_STAFF_ROLES].join(', ')}`
    );
  }
  if (role === ROLES.ADMIN && callerRole !== ROLES.OWNER) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Only the gym owner can add admin staff');
  }

  const email =
    body.email !== undefined && body.email !== null && body.email !== ''
      ? normalizeEmail(body.email)
      : undefined;

  if (body.grantAccess !== undefined && typeof body.grantAccess !== 'boolean') {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'grantAccess must be a boolean');
  }
  const grantAccess = body.grantAccess !== undefined ? body.grantAccess : Boolean(email);
  if (grantAccess && !email) {
    throw new AppError(
      400,
      ERROR_CODES.INVALID_INPUT,
      'email is required when grantAccess is enabled'
    );
  }

  const specialization = validateOptionalString(body.specialization, 'specialization', {
    min: 2,
    max: 120,
  });
  const salary =
    body.salary !== undefined && body.salary !== null
      ? validatePositiveNumber(body.salary, 'salary', { min: 0, max: 10000000 })
      : undefined;
  const joiningDate =
    body.joiningDate !== undefined && body.joiningDate !== null && body.joiningDate !== ''
      ? validateIsoDate(body.joiningDate, 'joiningDate')
      : todayIso || new Date().toISOString().slice(0, 10);

  return {
    fullName,
    phone,
    role,
    email,
    grantAccess,
    specialization,
    salary,
    joiningDate,
  };
}

/**
 * Builds DynamoDB staff profile and optional pending invite items.
 */
export function buildStaffPersistenceItems({
  gymId,
  gymName,
  authUserId,
  input,
  now = new Date().toISOString(),
  generateId,
}) {
  const staffId = generateId();

  const staffItem = {
    ...keys.staff(gymId, staffId),
    entityType: ENTITY_TYPES.STAFF,
    staffId,
    gymId,
    fullName: input.fullName,
    phone: input.phone,
    email: input.email,
    role: input.role,
    specialization: input.specialization,
    salary: input.salary,
    joiningDate: input.joiningDate,
    inviteStatus: input.grantAccess ? 'PENDING' : 'DIRECTORY_ONLY',
    status: STATUS.ACTIVE,
    createdBy: authUserId,
    updatedBy: authUserId,
    createdAt: now,
    updatedAt: now,
  };

  const inviteItem = input.grantAccess
    ? {
        ...keys.staffInvite(gymId, input.email),
        GSI1PK: `STAFF_INVITE_EMAIL#${input.email}`,
        GSI1SK: `GYM#${gymId}`,
        entityType: ENTITY_TYPES.STAFF_INVITE,
        gymId,
        gymName,
        staffId,
        email: input.email,
        fullName: input.fullName,
        role: input.role,
        status: 'PENDING',
        invitedBy: authUserId,
        createdAt: now,
        updatedAt: now,
      }
    : null;

  return { staffItem, inviteItem };
}

/**
 * Persists a staff record and optional invite atomically.
 */
export async function persistStaffRecord({ db, staffTableName, staffItem, inviteItem }) {
  try {
    if (inviteItem) {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: staffTableName,
                Item: inviteItem,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
            {
              Put: {
                TableName: staffTableName,
                Item: staffItem,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
          ],
        })
      );
      return;
    }

    await db.send(
      new PutCommand({
        TableName: staffTableName,
        Item: staffItem,
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );
  } catch (err) {
    throw mapDynamoError(err, {
      firstConditionCode: ERROR_CODES.EMAIL_ALREADY_EXISTS,
      firstConditionMessage: 'An active staff invitation already exists for this email in this gym',
    });
  }
}
