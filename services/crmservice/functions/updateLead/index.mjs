import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  LEAD_SOURCES,
  LEAD_STATUS,
  MEMBER_WRITE_ROLES,
} from '../../../_shared/constants/roles.mjs';
import {
  buildUpdateExpression,
  formatLead,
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
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  normalizeEmail,
  parseJsonBody,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
  validatePhone,
} from '../../../_shared/validation/common.mjs';

const VALID_SOURCES = new Set(Object.values(LEAD_SOURCES));
const UPDATABLE_STATUSES = new Set([
  LEAD_STATUS.NEW,
  LEAD_STATUS.CONTACTED,
  LEAD_STATUS.TRIAL,
  LEAD_STATUS.LOST,
]);

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const leadId = getPathParam(event, 'leadId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    let existingRes;
    try {
      existingRes = await db.send(
        new GetCommand({ TableName: tableName, Key: keys.lead(gymId, leadId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = existingRes?.Item;
    if (!existing) {
      throw new AppError(404, ERROR_CODES.LEAD_NOT_FOUND, 'Lead was not found');
    }

    const updates = {};

    if (body.fullName !== undefined) {
      updates.fullName = validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 });
    }
    if (body.phone !== undefined) {
      updates.phone = validatePhone(body.phone);
    }
    if (body.email !== undefined) {
      updates.email =
        body.email === null || body.email === '' ? null : normalizeEmail(body.email);
    }
    if (body.source !== undefined) {
      const nextSource = validateNonEmptyString(body.source, 'source', {
        min: 2,
        max: 30,
      }).toUpperCase();
      if (!VALID_SOURCES.has(nextSource)) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          `source must be one of: ${[...VALID_SOURCES].join(', ')}`
        );
      }
      updates.source = nextSource;
    }
    if (body.status !== undefined) {
      if (existing.status === LEAD_STATUS.CONVERTED) {
        throw new AppError(
          400,
          ERROR_CODES.LEAD_ALREADY_CONVERTED,
          'Cannot change status of an already converted lead'
        );
      }
      const nextStatus = validateNonEmptyString(body.status, 'status', {
        min: 2,
        max: 30,
      }).toUpperCase();
      if (nextStatus === LEAD_STATUS.CONVERTED) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          'Use POST /gyms/{gymId}/leads/{leadId}/convert to convert a lead to a member'
        );
      }
      if (!UPDATABLE_STATUSES.has(nextStatus)) {
        throw new AppError(
          400,
          ERROR_CODES.INVALID_INPUT,
          `status must be one of: ${[...UPDATABLE_STATUSES].join(', ')}`
        );
      }
      updates.status = nextStatus;
    }
    if (body.interestedPlanId !== undefined) {
      updates.interestedPlanId =
        body.interestedPlanId === null || body.interestedPlanId === ''
          ? null
          : validateOptionalString(body.interestedPlanId, 'interestedPlanId', { min: 1, max: 128 });
    }
    if (body.assignedStaffId !== undefined) {
      updates.assignedStaffId =
        body.assignedStaffId === null || body.assignedStaffId === ''
          ? null
          : validateOptionalString(body.assignedStaffId, 'assignedStaffId', { min: 1, max: 128 });
    }
    if (body.followUpDate !== undefined) {
      updates.followUpDate =
        body.followUpDate === null || body.followUpDate === ''
          ? null
          : validateIsoDate(body.followUpDate, 'followUpDate');
    }
    if (body.notes !== undefined) {
      updates.notes =
        body.notes === null || body.notes === ''
          ? null
          : validateOptionalString(body.notes, 'notes', { min: 1, max: 500 });
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'At least one field must be provided');
    }

    updates.updatedAt = new Date().toISOString();
    updates.updatedBy = auth.userId;

    const expr = buildUpdateExpression(updates);
    let updatedRes;
    try {
      updatedRes = await db.send(
        new UpdateCommand({
          TableName: tableName,
          Key: keys.lead(gymId, leadId),
          ...expr,
          ConditionExpression: 'attribute_exists(PK)',
          ReturnValues: 'ALL_NEW',
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Lead updated', { gymId, leadId });

    return ok({ lead: formatLead(updatedRes.Attributes) }, 'Lead updated successfully');
  });
}

export const handler = createHandler();
