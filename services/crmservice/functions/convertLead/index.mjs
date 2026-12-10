import { randomUUID } from 'node:crypto';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  LEAD_STATUS,
  MEMBER_ADMIN_ROLES,
  MEMBER_WRITE_ROLES,
  MEMBERSHIP_STATUS,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatLead,
  formatMember,
  getDocClient,
  getGymsTableName,
  getLeadsTableName,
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
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, created } from '../../../_shared/utils/response.mjs';
import {
  computeEndDate,
  getPathParam,
  parseJsonBody,
  validateGender,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const leadId = getPathParam(event, 'leadId');
    const body = event?.body ? parseJsonBody(event) : {};

    const db = docClient || getDocClient();
    const leadsTableName = getLeadsTableName();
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

    let leadRes;
    try {
      leadRes = await db.send(
        new GetCommand({ TableName: leadsTableName, Key: keys.lead(gymId, leadId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const lead = leadRes?.Item;
    if (!lead) {
      throw new AppError(404, ERROR_CODES.LEAD_NOT_FOUND, 'Lead was not found');
    }
    if (lead.status === LEAD_STATUS.CONVERTED) {
      throw new AppError(409, ERROR_CODES.LEAD_ALREADY_CONVERTED, 'Lead has already been converted');
    }

    const gender =
      body.gender !== undefined && body.gender !== null && body.gender !== ''
        ? validateGender(body.gender)
        : undefined;
    const dateOfBirth =
      body.dateOfBirth !== undefined && body.dateOfBirth !== null && body.dateOfBirth !== ''
        ? validateIsoDate(body.dateOfBirth, 'dateOfBirth')
        : undefined;
    const address = validateOptionalString(body.address, 'address', { min: 2, max: 250 });
    const emergencyContact = validateOptionalString(body.emergencyContact, 'emergencyContact', {
      min: 2,
      max: 120,
    });
    const notes =
      validateOptionalString(body.notes, 'notes', { min: 1, max: 500 }) ?? lead.notes;
    const planId =
      body.planId !== undefined && body.planId !== null && body.planId !== ''
        ? validateNonEmptyString(body.planId, 'planId', { min: 1, max: 128 })
        : undefined;

    const now = new Date().toISOString();
    const memberId = generateId();
    const [defaultCreds, planRes] = await Promise.all([
      resolveGymDefaultPassword({ docClient: db, gymsTableName, gymId }),
      planId
        ? db
            .send(new GetCommand({ TableName: membersTableName, Key: keys.plan(gymId, planId) }))
            .catch((err) => {
              throw mapDynamoError(err);
            })
        : Promise.resolve(null),
    ]);

    let memberItem = {
      ...keys.member(gymId, memberId),
      GSI1PK: `MEMBER_PHONE#${normalizePhoneKey(lead.phone)}`,
      GSI1SK: `GYM#${gymId}`,
      entityType: ENTITY_TYPES.MEMBER,
      memberId,
      gymId,
      fullName: lead.fullName,
      phone: lead.phone,
      email: lead.email,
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
      convertedFromLeadId: leadId,
      createdBy: auth.userId,
      updatedBy: auth.userId,
      createdAt: now,
      updatedAt: now,
    };

    const transactItems = [
      {
        Update: {
          TableName: leadsTableName,
          Key: keys.lead(gymId, leadId),
          UpdateExpression:
            'SET #st = :converted, convertedMemberId = :memberId, convertedAt = :now, updatedAt = :now, updatedBy = :uid',
          ConditionExpression: 'attribute_exists(PK) AND #st <> :converted',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: {
            ':converted': LEAD_STATUS.CONVERTED,
            ':memberId': memberId,
            ':now': now,
            ':uid': auth.userId,
          },
        },
      },
    ];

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

      transactItems.push(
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
        }
      );
    } else {
      transactItems.push({
        Put: {
          TableName: membersTableName,
          Item: memberItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      });
    }

    try {
      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));
    } catch (err) {
      throw mapDynamoError(err, {
        firstConditionCode: ERROR_CODES.LEAD_ALREADY_CONVERTED,
        firstConditionMessage: 'Lead has already been converted',
      });
    }

    const updatedLead = {
      ...lead,
      status: LEAD_STATUS.CONVERTED,
      convertedMemberId: memberId,
      convertedAt: now,
      updatedAt: now,
      updatedBy: auth.userId,
    };

    logger.info('Lead converted to member', { gymId, leadId, memberId, withPlan: Boolean(planId) });

    return created(
      {
        lead: formatLead(updatedLead),
        member: formatMember(memberItem),
      },
      'Lead converted to member successfully'
    );
  });
}

export const handler = createHandler();
