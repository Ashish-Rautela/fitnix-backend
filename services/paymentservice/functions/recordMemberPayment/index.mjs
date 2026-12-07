import { randomUUID } from 'node:crypto';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  ENTITY_TYPES,
  MEMBER_WRITE_ROLES,
  PAYMENT_METHODS,
  PAYMENT_STATUS,
  PAYMENT_TYPES,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatMemberPayment,
  getDocClient,
  getGymCoreTableName,
  getSaaSBillingTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import {
  acquireIdempotencyLock,
  buildCompleteIdempotencyTransactItem,
  extractIdempotencyKey,
  releaseIdempotencyLock,
} from '../../../_shared/utils/idempotency.mjs';
import { AppError, created, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateCurrency,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
  validatePositiveNumber,
} from '../../../_shared/validation/common.mjs';

const VALID_METHODS = new Set(Object.values(PAYMENT_METHODS));
const VALID_TYPES = new Set(Object.values(PAYMENT_TYPES));

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const coreTableName = getGymCoreTableName();
    const saasTableName = getSaaSBillingTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName: coreTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
      saasTableName,
    });

    const memberId = validateNonEmptyString(body.memberId, 'memberId', { min: 1, max: 128 });
    const amount = validatePositiveNumber(body.amount, 'amount', { min: 1, max: 10000000 });
    const currency = body.currency ? validateCurrency(body.currency) : 'INR';

    const paymentMethod = validateNonEmptyString(body.paymentMethod || PAYMENT_METHODS.UPI, 'paymentMethod', {
      min: 2,
      max: 30,
    }).toUpperCase();
    if (!VALID_METHODS.has(paymentMethod)) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `paymentMethod must be one of: ${[...VALID_METHODS].join(', ')}`
      );
    }

    const paymentType = validateNonEmptyString(
      body.paymentType || PAYMENT_TYPES.MEMBERSHIP_FEE,
      'paymentType',
      { min: 2, max: 40 }
    ).toUpperCase();
    if (!VALID_TYPES.has(paymentType)) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `paymentType must be one of: ${[...VALID_TYPES].join(', ')}`
      );
    }

    const planId = validateOptionalString(body.planId, 'planId', { min: 1, max: 128 });
    const referenceNumber = validateOptionalString(body.referenceNumber, 'referenceNumber', {
      min: 1,
      max: 120,
    });
    const notes = validateOptionalString(body.notes, 'notes', { min: 1, max: 500 });
    const now = new Date();
    const nowIso = now.toISOString();
    const paidDate = body.paidAt ? validateIsoDate(body.paidAt, 'paidAt') : nowIso.slice(0, 10);
    const paidAt = `${paidDate}T${nowIso.slice(11)}`;

    const idempotencyKey = extractIdempotencyKey(event, body, { required: true });
    const lock = await acquireIdempotencyLock({
      docClient: db,
      tableName: saasTableName,
      gymId,
      scope: 'MEMBER_PAYMENT',
      key: idempotencyKey,
      payload: {
        gymId,
        memberId,
        planId: planId || null,
        amount,
        currency,
        paymentMethod,
        paymentType,
        paidDate,
        referenceNumber: referenceNumber || null,
        notes: notes || null,
      },
      now,
    });

    if (lock.replay) {
      return ok(
        { ...lock.response.data, idempotent: true },
        lock.response.message || 'Member payment already recorded'
      );
    }

    try {
      const [memberRes, planRes] = await Promise.all([
        db.send(new GetCommand({ TableName: coreTableName, Key: keys.member(gymId, memberId) })),
        planId
          ? db.send(new GetCommand({ TableName: coreTableName, Key: keys.plan(gymId, planId) }))
          : Promise.resolve(null),
      ]);

      const member = memberRes?.Item;
      if (!member) {
        throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
      }
      if (member.status === STATUS.ARCHIVED) {
        throw new AppError(
          409,
          ERROR_CODES.MEMBER_ARCHIVED,
          'Cannot record payment for an archived member'
        );
      }

      if (planId && !planRes?.Item) {
        throw new AppError(404, ERROR_CODES.PLAN_NOT_FOUND, 'Referenced plan was not found');
      }

      const paymentId = generateId();
      const item = {
        ...keys.memberPayment(gymId, paidAt, paymentId),
        GSI1PK: `GYM#${gymId}#MEMBER#${memberId}`,
        GSI1SK: `PAYMENT#${paidAt}#${paymentId}`,
        entityType: ENTITY_TYPES.MEMBER_PAYMENT,
        paymentId,
        gymId,
        memberId,
        memberName: member.fullName,
        planId: planId || null,
        planName: planRes?.Item?.name || null,
        amount,
        currency,
        paymentMethod,
        paymentType,
        status: PAYMENT_STATUS.CAPTURED,
        referenceNumber,
        notes,
        paidAt,
        recordedBy: auth.userId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const responseData = { payment: formatMemberPayment(item) };

      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: saasTableName,
                Item: item,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
            buildCompleteIdempotencyTransactItem({
              tableName: saasTableName,
              recordKey: lock.recordKey,
              requestHash: lock.requestHash,
              statusCode: 201,
              data: responseData,
              message: 'Member fee payment recorded successfully',
              nowIso,
            }),
          ],
        })
      );

      return created(responseData, 'Member fee payment recorded successfully');
    } catch (err) {
      await releaseIdempotencyLock({
        docClient: db,
        tableName: saasTableName,
        recordKey: lock.recordKey,
        requestHash: lock.requestHash,
      });
      throw err instanceof AppError ? err : mapDynamoError(err);
    }
  });
}

export const handler = createHandler();
