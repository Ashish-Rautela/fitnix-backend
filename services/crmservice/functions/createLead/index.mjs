import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  LEAD_SOURCES,
  LEAD_STATUS,
  MEMBER_WRITE_ROLES,
} from '../../../_shared/constants/roles.mjs';
import {
  formatLead,
  getDocClient,
  getLeadsTableName,
  getMembersTableName,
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
} from '../../../_shared/validation/common.mjs';

const VALID_SOURCES = new Set(Object.values(LEAD_SOURCES));
const INITIAL_STATUSES = new Set([LEAD_STATUS.NEW, LEAD_STATUS.CONTACTED, LEAD_STATUS.TRIAL]);

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const leadsTableName = getLeadsTableName();
    const membersTableName = getMembersTableName();
    const staffTableName = getStaffTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    const fullName = validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 });
    const phone = validatePhone(body.phone);
    const email =
      body.email !== undefined && body.email !== null && body.email !== ''
        ? normalizeEmail(body.email)
        : undefined;

    const source = body.source
      ? validateNonEmptyString(body.source, 'source', { min: 2, max: 30 }).toUpperCase()
      : LEAD_SOURCES.WALK_IN;
    if (!VALID_SOURCES.has(source)) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `source must be one of: ${[...VALID_SOURCES].join(', ')}`
      );
    }

    const status = body.status
      ? validateNonEmptyString(body.status, 'status', { min: 2, max: 30 }).toUpperCase()
      : LEAD_STATUS.NEW;
    if (!INITIAL_STATUSES.has(status)) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `initial lead status must be one of: ${[...INITIAL_STATUSES].join(', ')}`
      );
    }

    const interestedPlanId = validateOptionalString(body.interestedPlanId, 'interestedPlanId', {
      min: 1,
      max: 128,
    });
    const assignedStaffId = validateOptionalString(body.assignedStaffId, 'assignedStaffId', {
      min: 1,
      max: 128,
    });
    const referredByMemberId = validateOptionalString(
      body.referredByMemberId,
      'referredByMemberId',
      { min: 1, max: 128 }
    );
    const followUpDate =
      body.followUpDate !== undefined && body.followUpDate !== null && body.followUpDate !== ''
        ? validateIsoDate(body.followUpDate, 'followUpDate')
        : undefined;
    const notes = validateOptionalString(body.notes, 'notes', { min: 1, max: 500 });

    try {
      const checks = [];
      if (interestedPlanId) {
        checks.push(
          db.send(new GetCommand({ TableName: membersTableName, Key: keys.plan(gymId, interestedPlanId) })).then((r) => {
            if (!r?.Item) throw new AppError(404, ERROR_CODES.PLAN_NOT_FOUND, 'Interested plan not found');
          })
        );
      }
      if (assignedStaffId) {
        checks.push(
          db.send(new GetCommand({ TableName: staffTableName, Key: keys.staff(gymId, assignedStaffId) })).then((r) => {
            if (!r?.Item) throw new AppError(404, ERROR_CODES.STAFF_NOT_FOUND, 'Assigned staff member not found');
          })
        );
      }
      if (referredByMemberId) {
        checks.push(
          db.send(new GetCommand({ TableName: membersTableName, Key: keys.member(gymId, referredByMemberId) })).then((r) => {
            if (!r?.Item) throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Referring member not found');
          })
        );
      }
      if (checks.length > 0) {
        await Promise.all(checks);
      }
    } catch (err) {
      throw mapDynamoError(err);
    }

    const leadId = generateId();
    const now = new Date().toISOString();
    const leadItem = {
      ...keys.lead(gymId, leadId),
      entityType: ENTITY_TYPES.LEAD,
      leadId,
      gymId,
      fullName,
      phone,
      email,
      source,
      status,
      interestedPlanId,
      assignedStaffId,
      referredByMemberId,
      followUpDate,
      notes,
      createdBy: auth.userId,
      updatedBy: auth.userId,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await db.send(
        new PutCommand({
          TableName: leadsTableName,
          Item: leadItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Lead created', { gymId, leadId, source });

    return created({ lead: formatLead(leadItem) }, 'Lead created successfully');
  });
}

export const handler = createHandler();
