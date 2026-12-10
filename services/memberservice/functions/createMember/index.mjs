import { randomUUID } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_ADMIN_ROLES,
  MEMBER_WRITE_ROLES,
  MEMBERSHIP_STATUS,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatMember,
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
import {
  normalizePhoneKey,
  resolveGymDefaultPassword,
} from '../../../_shared/utils/memberAuth.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import {
  computeEndDate,
  getPathParam,
  normalizeEmail,
  parseJsonBody,
  validateGender,
  validateIsoDate,
  validateNonEmptyString,
  validatePhone,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();
    const gymsTableName = getGymsTableName();

    const membership = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    if (body.allowMultipleCheckins !== undefined) {
      if (typeof body.allowMultipleCheckins !== 'boolean') {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'allowMultipleCheckins must be a boolean');
      }
      if (!MEMBER_ADMIN_ROLES.includes(membership.role)) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Only gym owners, admins, or managers can enable multiple daily check-ins'
        );
      }
    }

    const fullName = validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 });
    const phone = validatePhone(body.phone);
    const email =
      body.email !== undefined && body.email !== null && body.email !== ''
        ? normalizeEmail(body.email)
        : undefined;
    const gender =
      body.gender !== undefined && body.gender !== null && body.gender !== ''
        ? validateGender(body.gender)
        : undefined;
    const dateOfBirth =
      body.dateOfBirth !== undefined && body.dateOfBirth !== null && body.dateOfBirth !== ''
        ? validateIsoDate(body.dateOfBirth, 'dateOfBirth')
        : undefined;
    const address =
      body.address !== undefined && body.address !== null && body.address !== ''
        ? validateNonEmptyString(body.address, 'address', { min: 2, max: 250 })
        : undefined;
    const emergencyContact =
      body.emergencyContact !== undefined &&
      body.emergencyContact !== null &&
      body.emergencyContact !== ''
        ? validateNonEmptyString(body.emergencyContact, 'emergencyContact', { min: 2, max: 120 })
        : undefined;
    const notes =
      body.notes !== undefined && body.notes !== null && body.notes !== ''
        ? validateNonEmptyString(body.notes, 'notes', { min: 1, max: 500 })
        : undefined;
    const planId =
      body.planId !== undefined && body.planId !== null && body.planId !== ''
        ? validateNonEmptyString(body.planId, 'planId', { min: 1, max: 128 })
        : undefined;

    const now = new Date().toISOString();
    const memberId = generateId();
    const defaultCredsPromise = resolveGymDefaultPassword({
      docClient: db,
      gymsTableName,
      gymId,
    });
    const planPromise = planId
      ? db
          .send(
            new GetCommand({
              TableName: membersTableName,
              Key: keys.plan(gymId, planId),
            })
          )
          .catch((err) => {
            throw mapDynamoError(err);
          })
      : Promise.resolve(null);

    const [defaultCreds, planRes] = await Promise.all([defaultCredsPromise, planPromise]);

    let memberItem = {
      ...keys.member(gymId, memberId),
      GSI1PK: `MEMBER_PHONE#${normalizePhoneKey(phone)}`,
      GSI1SK: `GYM#${gymId}`,
      entityType: ENTITY_TYPES.MEMBER,
      memberId,
      gymId,
      fullName,
      phone,
      email,
      gender,
      dateOfBirth,
      address,
      emergencyContact,
      notes,
      status: STATUS.ACTIVE,
      membershipStatus: MEMBERSHIP_STATUS.NONE,
      allowMultipleCheckins: Boolean(body.allowMultipleCheckins),
      passwordHash: defaultCreds.passwordHash ?? undefined,
      mustChangePassword: true,
      createdBy: auth.userId,
      updatedBy: auth.userId,
      createdAt: now,
      updatedAt: now,
    };

    if (planId) {
      const startDate =
        body.startDate !== undefined && body.startDate !== null && body.startDate !== ''
          ? validateIsoDate(body.startDate, 'startDate')
          : now.slice(0, 10);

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

      memberItem = {
        ...memberItem,
        currentPlanId: plan.planId,
        currentPlanName: plan.name,
        planPrice: plan.price,
        currency: plan.currency || 'USD',
        membershipStartDate: startDate,
        membershipEndDate: endDate,
        membershipStatus: MEMBERSHIP_STATUS.ACTIVE,
      };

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
        currency: plan.currency || 'USD',
        startDate,
        endDate,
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
                Put: {
                  TableName: membersTableName,
                  Item: memberItem,
                  ConditionExpression: 'attribute_not_exists(PK)',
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
    } else {
      try {
        await db.send(
          new PutCommand({
            TableName: membersTableName,
            Item: memberItem,
            ConditionExpression: 'attribute_not_exists(PK)',
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }
    }

    return created({ member: formatMember(memberItem) }, 'Member created successfully');
  });
}

export const handler = createHandler();
