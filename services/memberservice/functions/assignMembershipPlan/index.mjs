import { randomUUID } from 'node:crypto';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_WRITE_ROLES,
  MEMBERSHIP_STATUS,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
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
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  computeEndDate,
  getPathParam,
  parseJsonBody,
  validateIsoDate,
  validateNonEmptyString,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const memberId = getPathParam(event, 'memberId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    const planId = validateNonEmptyString(body.planId, 'planId', { min: 1, max: 128 });
    const now = new Date().toISOString();
    const startDate =
      body.startDate !== undefined && body.startDate !== null && body.startDate !== ''
        ? validateIsoDate(body.startDate, 'startDate')
        : now.slice(0, 10);
    const notes =
      body.notes !== undefined && body.notes !== null && body.notes !== ''
        ? validateNonEmptyString(body.notes, 'notes', { min: 1, max: 500 })
        : undefined;

    let memberRes;
    let planRes;
    try {
      [memberRes, planRes] = await Promise.all([
        db.send(new GetCommand({ TableName: membersTableName, Key: keys.member(gymId, memberId) })),
        db.send(new GetCommand({ TableName: membersTableName, Key: keys.plan(gymId, planId) })),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    const member = memberRes?.Item;
    if (!member) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }
    if (member.status === STATUS.ARCHIVED) {
      throw new AppError(
        409,
        ERROR_CODES.MEMBER_ARCHIVED,
        'Cannot assign a plan to an archived member'
      );
    }

    const plan = planRes?.Item;
    if (!plan) {
      throw new AppError(404, ERROR_CODES.PLAN_NOT_FOUND, 'Membership plan was not found');
    }
    if (plan.status !== STATUS.ACTIVE) {
      throw new AppError(
        400,
        ERROR_CODES.PLAN_INACTIVE,
        'Cannot assign an inactive membership plan'
      );
    }

    const endDate = computeEndDate(startDate, plan.durationDays);
    const assignmentId = generateId();
    const currency = plan.currency || 'USD';

    const membershipItem = {
      ...keys.membership(gymId, memberId, `${now}#${assignmentId}`),
      entityType: ENTITY_TYPES.MEMBERSHIP,
      assignmentId,
      gymId,
      memberId,
      planId: plan.planId,
      planName: plan.name,
      durationDays: plan.durationDays,
      price: plan.price,
      currency,
      startDate,
      endDate,
      notes,
      assignedBy: auth.userId,
      createdAt: now,
    };

    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: membersTableName,
                Key: keys.plan(gymId, planId),
                ConditionExpression: '#st = :active',
                ExpressionAttributeNames: { '#st': 'status' },
                ExpressionAttributeValues: { ':active': STATUS.ACTIVE },
              },
            },
            {
              Update: {
                TableName: membersTableName,
                Key: keys.member(gymId, memberId),
                UpdateExpression:
                  'SET currentPlanId = :planId, currentPlanName = :planName, planPrice = :price, currency = :currency, membershipStartDate = :startDate, membershipEndDate = :endDate, membershipStatus = :mStatus, updatedAt = :now, updatedBy = :by',
                ConditionExpression: 'attribute_exists(PK) AND #st <> :archived',
                ExpressionAttributeNames: { '#st': 'status' },
                ExpressionAttributeValues: {
                  ':planId': plan.planId,
                  ':planName': plan.name,
                  ':price': plan.price,
                  ':currency': currency,
                  ':startDate': startDate,
                  ':endDate': endDate,
                  ':mStatus': MEMBERSHIP_STATUS.ACTIVE,
                  ':now': now,
                  ':by': auth.userId,
                  ':archived': STATUS.ARCHIVED,
                },
              },
            },
            {
              Put: {
                TableName: membersTableName,
                Item: membershipItem,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
          ],
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const updatedMember = formatMember({
      ...member,
      currentPlanId: plan.planId,
      currentPlanName: plan.name,
      planPrice: plan.price,
      currency,
      membershipStartDate: startDate,
      membershipEndDate: endDate,
      membershipStatus: MEMBERSHIP_STATUS.ACTIVE,
      updatedAt: now,
    });

    return ok(
      {
        member: updatedMember,
        assignment: {
          assignmentId,
          planId: plan.planId,
          planName: plan.name,
          durationDays: plan.durationDays,
          price: plan.price,
          currency,
          startDate,
          endDate,
          notes: notes ?? null,
        },
      },
      'Membership plan assigned successfully'
    );
  });
}

export const handler = createHandler();
