import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatStaff,
  getDocClient,
  getGymsTableName,
  getStaffTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  normalizeEmail,
  parseJsonBody,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
  validatePhone,
  validatePositiveNumber,
} from '../../../_shared/validation/common.mjs';

const ASSIGNABLE_STAFF_ROLES = new Set([
  ROLES.ADMIN,
  ROLES.MANAGER,
  ROLES.TRAINER,
  ROLES.STAFF,
]);

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const staffTableName = getStaffTableName();
    const gymsTableName = getGymsTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: [ROLES.OWNER, ROLES.ADMIN],
    });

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
    if (role === ROLES.ADMIN && access.role !== ROLES.OWNER) {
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
        : new Date().toISOString().slice(0, 10);

    let gymRes;
    try {
      gymRes = await db.send(
        new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!gymRes?.Item) {
      throw new AppError(404, ERROR_CODES.GYM_NOT_FOUND, 'Gym not found');
    }

    const staffId = generateId();
    const now = new Date().toISOString();

    const staffItem = {
      ...keys.staff(gymId, staffId),
      entityType: ENTITY_TYPES.STAFF,
      staffId,
      gymId,
      fullName,
      phone,
      email,
      role,
      specialization,
      salary,
      joiningDate,
      inviteStatus: grantAccess ? 'PENDING' : 'DIRECTORY_ONLY',
      status: STATUS.ACTIVE,
      createdBy: auth.userId,
      updatedBy: auth.userId,
      createdAt: now,
      updatedAt: now,
    };

    let inviteItem = null;
    try {
      if (grantAccess) {
        inviteItem = {
          ...keys.staffInvite(gymId, email),
          GSI1PK: `STAFF_INVITE_EMAIL#${email}`,
          GSI1SK: `GYM#${gymId}`,
          entityType: ENTITY_TYPES.STAFF_INVITE,
          gymId,
          gymName: gymRes.Item.gymName,
          staffId,
          email,
          fullName,
          role,
          status: 'PENDING',
          invitedBy: auth.userId,
          createdAt: now,
          updatedAt: now,
        };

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
      } else {
        await db.send(
          new PutCommand({
            TableName: staffTableName,
            Item: staffItem,
            ConditionExpression: 'attribute_not_exists(PK)',
          })
        );
      }
    } catch (err) {
      throw mapDynamoError(err, {
        firstConditionCode: ERROR_CODES.EMAIL_ALREADY_EXISTS,
        firstConditionMessage: 'An active staff invitation already exists for this email in this gym',
      });
    }

    logger.info('Staff member created', { gymId, staffId, role, grantAccess });

    return created(
      {
        staff: formatStaff(staffItem),
        invite: inviteItem
          ? {
              gymId,
              email: inviteItem.email,
              role: inviteItem.role,
              status: inviteItem.status,
            }
          : null,
      },
      'Staff member created successfully'
    );
  });
}

export const handler = createHandler();
