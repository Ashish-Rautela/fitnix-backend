import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_ADMIN_ROLES, MEMBER_WRITE_ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  buildUpdateExpression,
  formatMember,
  getDocClient,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { normalizePhoneKey } from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  normalizeEmail,
  parseJsonBody,
  validateGender,
  validateIsoDate,
  validateNonEmptyString,
  validatePhone,
} from '../../../_shared/validation/common.mjs';

const UPDATABLE_STATUSES = new Set([STATUS.ACTIVE, STATUS.INACTIVE]);

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const memberId = getPathParam(event, 'memberId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();

    const membership = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    const updates = {};

    if (body.fullName !== undefined) {
      updates.fullName = validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 });
    }
    if (body.phone !== undefined) {
      updates.phone = validatePhone(body.phone);
      updates.GSI1PK = `MEMBER_PHONE#${normalizePhoneKey(updates.phone)}`;
      updates.GSI1SK = `GYM#${gymId}`;
    }
    if (body.allowMultipleCheckins !== undefined) {
      if (typeof body.allowMultipleCheckins !== 'boolean') {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'allowMultipleCheckins must be a boolean');
      }
      if (!MEMBER_ADMIN_ROLES.includes(membership.role)) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Only gym owners, admins, or managers can update multiple daily check-in permissions'
        );
      }
      updates.allowMultipleCheckins = body.allowMultipleCheckins;
    }
    if (body.email !== undefined) {
      updates.email = body.email === null || body.email === '' ? null : normalizeEmail(body.email);
    }
    if (body.gender !== undefined) {
      updates.gender = body.gender === null || body.gender === '' ? null : validateGender(body.gender);
    }
    if (body.dateOfBirth !== undefined) {
      updates.dateOfBirth =
        body.dateOfBirth === null || body.dateOfBirth === ''
          ? null
          : validateIsoDate(body.dateOfBirth, 'dateOfBirth');
    }
    if (body.address !== undefined) {
      updates.address =
        body.address === null || body.address === ''
          ? null
          : validateNonEmptyString(body.address, 'address', { min: 2, max: 250 });
    }
    if (body.emergencyContact !== undefined) {
      updates.emergencyContact =
        body.emergencyContact === null || body.emergencyContact === ''
          ? null
          : validateNonEmptyString(body.emergencyContact, 'emergencyContact', {
              min: 2,
              max: 120,
            });
    }
    if (body.notes !== undefined) {
      updates.notes =
        body.notes === null || body.notes === ''
          ? null
          : validateNonEmptyString(body.notes, 'notes', { min: 1, max: 500 });
    }
    if (body.status !== undefined) {
      const nextStatus = String(body.status).trim().toUpperCase();
      if (!UPDATABLE_STATUSES.has(nextStatus)) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'status must be ACTIVE or INACTIVE');
      }
      updates.status = nextStatus;
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'No valid member fields provided to update');
    }

    let existingRes;
    try {
      existingRes = await db.send(
        new GetCommand({
          TableName: membersTableName,
          Key: keys.member(gymId, memberId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = existingRes?.Item;
    if (!existing) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }
    if (existing.status === STATUS.ARCHIVED) {
      throw new AppError(409, ERROR_CODES.MEMBER_ARCHIVED, 'Archived members cannot be modified');
    }

    updates.updatedAt = new Date().toISOString();
    updates.updatedBy = auth.userId;

    const expr = buildUpdateExpression(updates);

    let updatedRes;
    try {
      updatedRes = await db.send(
        new UpdateCommand({
          TableName: membersTableName,
          Key: keys.member(gymId, memberId),
          ...expr,
          ConditionExpression: 'attribute_exists(PK)',
          ReturnValues: 'ALL_NEW',
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    return ok({ member: formatMember(updatedRes.Attributes) }, 'Member updated successfully');
  });
}

export const handler = createHandler();
