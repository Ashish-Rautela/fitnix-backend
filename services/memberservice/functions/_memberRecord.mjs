import { PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_ADMIN_ROLES,
  MEMBERSHIP_STATUS,
  STATUS,
} from '../../_shared/constants/roles.mjs';
import { keys, mapDynamoError } from '../../_shared/database/dynamo.mjs';
import { normalizePhoneKey } from '../../_shared/utils/memberAuth.mjs';
import { AppError } from '../../_shared/utils/response.mjs';
import {
  computeEndDate,
  normalizeEmail,
  validateGender,
  validateIsoDate,
  validateNonEmptyString,
  validatePhone,
} from '../../_shared/validation/common.mjs';

function optionalField(raw, parser) {
  return raw !== undefined && raw !== null && raw !== '' ? parser(raw) : undefined;
}

/**
 * Validates and normalizes member creation payload for single or bulk creation.
 */
export function validateMemberCreateInput(body = {}, { callerRole, todayIso } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Member row must be a JSON object');
  }

  if (body.allowMultipleCheckins !== undefined) {
    if (typeof body.allowMultipleCheckins !== 'boolean') {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'allowMultipleCheckins must be a boolean');
    }
    if (!MEMBER_ADMIN_ROLES.includes(callerRole)) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only gym owners, admins, or managers can enable multiple daily check-ins'
      );
    }
  }

  const planId = optionalField(body.planId, (v) =>
    validateNonEmptyString(v, 'planId', { min: 1, max: 128 })
  );
  const startDate = planId
    ? optionalField(body.startDate, (v) => validateIsoDate(v, 'startDate')) ||
      (todayIso || new Date().toISOString().slice(0, 10))
    : undefined;

  return {
    fullName: validateNonEmptyString(body.fullName, 'fullName', { min: 2, max: 120 }),
    phone: validatePhone(body.phone),
    email: optionalField(body.email, normalizeEmail),
    gender: optionalField(body.gender, validateGender),
    dateOfBirth: optionalField(body.dateOfBirth, (v) => validateIsoDate(v, 'dateOfBirth')),
    address: optionalField(body.address, (v) =>
      validateNonEmptyString(v, 'address', { min: 2, max: 250 })
    ),
    emergencyContact: optionalField(body.emergencyContact, (v) =>
      validateNonEmptyString(v, 'emergencyContact', { min: 2, max: 120 })
    ),
    notes: optionalField(body.notes, (v) => validateNonEmptyString(v, 'notes', { min: 1, max: 500 })),
    planId,
    startDate,
    allowMultipleCheckins: Boolean(body.allowMultipleCheckins),
  };
}

/**
 * Builds DynamoDB member and optional membership items using pre-resolved defaults and plan.
 */
export function buildMemberPersistenceItems({
  gymId,
  authUserId,
  input,
  plan = null,
  defaultCreds = {},
  now = new Date().toISOString(),
  generateId,
}) {
  const memberId = generateId();

  let memberItem = {
    ...keys.member(gymId, memberId),
    GSI1PK: `MEMBER_PHONE#${normalizePhoneKey(input.phone)}`,
    GSI1SK: `GYM#${gymId}`,
    entityType: ENTITY_TYPES.MEMBER,
    memberId,
    gymId,
    fullName: input.fullName,
    phone: input.phone,
    email: input.email,
    gender: input.gender,
    dateOfBirth: input.dateOfBirth,
    address: input.address,
    emergencyContact: input.emergencyContact,
    notes: input.notes,
    status: STATUS.ACTIVE,
    membershipStatus: MEMBERSHIP_STATUS.NONE,
    allowMultipleCheckins: Boolean(input.allowMultipleCheckins),
    passwordHash: defaultCreds?.passwordHash ?? undefined,
    mustChangePassword: true,
    createdBy: authUserId,
    updatedBy: authUserId,
    createdAt: now,
    updatedAt: now,
  };

  let membershipItem = null;
  if (input.planId) {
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

    const endDate = computeEndDate(input.startDate, plan.durationDays);
    const assignmentId = generateId();

    memberItem = {
      ...memberItem,
      currentPlanId: plan.planId,
      currentPlanName: plan.name,
      planPrice: plan.price,
      currency: plan.currency || 'USD',
      membershipStartDate: input.startDate,
      membershipEndDate: endDate,
      membershipStatus: MEMBERSHIP_STATUS.ACTIVE,
    };

    membershipItem = {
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
      startDate: input.startDate,
      endDate,
      assignedBy: authUserId,
      createdAt: now,
    };
  }

  return { memberItem, membershipItem };
}

/**
 * Persists a member record (transactionally with initial membership assignment when applicable).
 */
export async function persistMemberRecord({ db, membersTableName, memberItem, membershipItem }) {
  try {
    if (membershipItem) {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: membersTableName,
                Key: keys.plan(memberItem.gymId, membershipItem.planId),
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
      return;
    }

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
