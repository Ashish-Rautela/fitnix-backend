import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_ADMIN_ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  buildUpdateExpression,
  formatPlan,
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
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateCurrency,
  validateNonEmptyString,
  validatePositiveNumber,
  validateStringArray,
} from '../../../_shared/validation/common.mjs';

const PLAN_STATUSES = new Set([STATUS.ACTIVE, STATUS.INACTIVE]);

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const planId = getPathParam(event, 'planId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });

    const updates = {};

    if (body.name !== undefined) {
      updates.name = validateNonEmptyString(body.name, 'name', { min: 2, max: 100 });
    }
    if (body.description !== undefined) {
      updates.description =
        body.description === null || body.description === ''
          ? null
          : validateNonEmptyString(body.description, 'description', { min: 1, max: 500 });
    }
    if (body.durationDays !== undefined) {
      updates.durationDays = validatePositiveNumber(body.durationDays, 'durationDays', {
        min: 1,
        max: 3650,
        integer: true,
      });
    }
    if (body.price !== undefined) {
      updates.price = validatePositiveNumber(body.price, 'price', { min: 0, max: 10000000 });
    }
    if (body.currency !== undefined) {
      updates.currency = validateCurrency(body.currency);
    }
    if (body.features !== undefined) {
      updates.features = body.features === null ? [] : validateStringArray(body.features, 'features');
    }
    if (body.status !== undefined) {
      const nextStatus = String(body.status).trim().toUpperCase();
      if (!PLAN_STATUSES.has(nextStatus)) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'status must be ACTIVE or INACTIVE');
      }
      updates.status = nextStatus;
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'No valid plan fields provided to update');
    }

    updates.updatedAt = new Date().toISOString();
    updates.updatedBy = auth.userId;

    const expr = buildUpdateExpression(updates);

    let updatedRes;
    try {
      updatedRes = await db.send(
        new UpdateCommand({
          TableName: tableName,
          Key: keys.plan(gymId, planId),
          ...expr,
          ConditionExpression: 'attribute_exists(PK)',
          ReturnValues: 'ALL_NEW',
        })
      );
    } catch (err) {
      const name = err?.name || err?.__type;
      if (name === 'ConditionalCheckFailedException') {
        throw new AppError(404, ERROR_CODES.PLAN_NOT_FOUND, 'Membership plan was not found');
      }
      throw mapDynamoError(err);
    }

    return ok({ plan: formatPlan(updatedRes.Attributes) }, 'Membership plan updated successfully');
  });
}

export const handler = createHandler();
