import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPES, MEMBER_ADMIN_ROLES, STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatPlan,
  getDocClient,
  getGymsTableName,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { created } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateCurrency,
  validateNonEmptyString,
  validatePositiveNumber,
  validateStringArray,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });

    const name = validateNonEmptyString(body.name, 'name', { min: 2, max: 100 });
    const durationDays = validatePositiveNumber(body.durationDays, 'durationDays', {
      min: 1,
      max: 3650,
      integer: true,
    });
    const price = validatePositiveNumber(body.price, 'price', { min: 0, max: 10000000 });
    let resolvedGymCurrency = null;
    if (body.currency === undefined || body.currency === null || body.currency === '') {
      const settingsRes = await db
        .send(new GetCommand({ TableName: getGymsTableName(), Key: keys.gymSettings(gymId) }))
        .catch(() => null);
      if (typeof settingsRes?.Item?.currency === 'string' && settingsRes.Item.currency.trim()) {
        resolvedGymCurrency = settingsRes.Item.currency.trim().toUpperCase();
      }
    }
    const currency =
      body.currency !== undefined && body.currency !== null && body.currency !== ''
        ? validateCurrency(body.currency)
        : resolvedGymCurrency || 'INR';
    const description =
      body.description !== undefined && body.description !== null && body.description !== ''
        ? validateNonEmptyString(body.description, 'description', { min: 1, max: 500 })
        : undefined;
    const features =
      body.features !== undefined && body.features !== null
        ? validateStringArray(body.features, 'features')
        : [];

    const now = new Date().toISOString();
    const planId = generateId();

    const planItem = {
      ...keys.plan(gymId, planId),
      entityType: ENTITY_TYPES.PLAN,
      planId,
      gymId,
      name,
      description,
      durationDays,
      price,
      currency,
      features,
      status: STATUS.ACTIVE,
      createdBy: auth.userId,
      updatedBy: auth.userId,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await db.send(
        new PutCommand({
          TableName: membersTableName,
          Item: planItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    return created({ plan: formatPlan(planItem) }, 'Membership plan created successfully');
  });
}

export const handler = createHandler();
