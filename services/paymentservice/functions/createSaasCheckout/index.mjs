import { randomUUID } from 'node:crypto';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ENTITY_TYPES, ROLES, SAAS_PLANS, SAAS_SUBSCRIPTION_STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatSaasSubscription,
  getDocClient,
  getGymsTableName,
  getPlansTableName,
  getSaaSBillingTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import {
  BASIC_PLAN_PRICE_INR,
  getSaasPlanByCode,
} from '../../../_shared/utils/billing.mjs';
import {
  acquireIdempotencyLock,
  buildCompleteIdempotencyTransactItem,
  extractIdempotencyKey,
  releaseIdempotencyLock,
} from '../../../_shared/utils/idempotency.mjs';
import { createRazorpayClient, getRazorpayConfig } from '../../../_shared/utils/razorpay.mjs';
import { AppError, created, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';

const BILLING_ADMIN_ROLES = [ROLES.OWNER, ROLES.ADMIN];
const EARLY_RENEWAL_WINDOW_DAYS = 7;

export function createHandler({
  docClient,
  secretsClient,
  fetchImpl,
  razorpayClient: injectedRazorpay,
  generateId = randomUUID,
} = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();
    const usersTableName = getUsersTableName();
    const saasTableName = getSaaSBillingTableName();
    const plansTableName = getPlansTableName();

    await authorizeGymAccess({
      docClient: db,
      usersTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: BILLING_ADMIN_ROLES,
      requireActiveSubscription: false,
    });

    const planCode = String(body.planCode || SAAS_PLANS.BASIC)
      .trim()
      .toUpperCase();

    const planRecord = await getSaasPlanByCode({
      docClient: db,
      plansTableName,
      planCode,
    });

    if (planRecord.comingSoon || !planRecord.purchasable) {
      throw new AppError(
        400,
        ERROR_CODES.PLAN_COMING_SOON,
        `${planRecord.name} (WhatsApp automation & upcoming services) is coming soon and cannot be purchased yet.`
      );
    }

    if (!planRecord.amountPaise || planRecord.amountPaise < 100) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        `Configured price for ${planRecord.name} must be at least 1 ${planRecord.currency || 'INR'}`
      );
    }

    const billingType = body.billingType
      ? String(body.billingType).trim().toUpperCase()
      : 'AUTO';
    if (!['AUTO', 'ORDER', 'SUBSCRIPTION'].includes(billingType)) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        'billingType must be AUTO, ORDER, or SUBSCRIPTION'
      );
    }

    const idempotencyKey = extractIdempotencyKey(event, body, { required: true });
    const now = new Date();
    const lock = await acquireIdempotencyLock({
      docClient: db,
      tableName: saasTableName,
      gymId,
      scope: 'SAAS_CHECKOUT',
      key: idempotencyKey,
      payload: {
        gymId,
        userId: auth.userId,
        planCode,
        billingType,
        amountPaise: planRecord.amountPaise,
      },
      now,
    });

    if (lock.replay) {
      return ok(
        { ...lock.response.data, idempotent: true },
        lock.response.message || 'Checkout already created'
      );
    }

    try {
      const [gymRes, userRes] = await Promise.all([
        db.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })),
        db.send(new GetCommand({ TableName: usersTableName, Key: keys.userProfile(auth.userId) })),
      ]);

      const currentSub = formatSaasSubscription(gymRes?.Item, now);
      if (currentSub.hasActiveAccess && currentSub.currentPeriodEnd) {
        const msRemaining = new Date(currentSub.currentPeriodEnd).getTime() - now.getTime();
        if (msRemaining > EARLY_RENEWAL_WINDOW_DAYS * 86400 * 1000) {
          throw new AppError(
            409,
            ERROR_CODES.SUBSCRIPTION_ALREADY_ACTIVE,
            `Deadlift ${currentSub.planName || 'Basic'} is already active until ${currentSub.currentPeriodEnd.slice(0, 10)}.`
          );
        }
      }

      const config = await getRazorpayConfig({ secretsClient });

      // Only bind env RAZORPAY_BASIC_PLAN_ID when price equals the Rs. 499 plan price;
      // lowered test prices in DynamoDB PlansTable (e.g. Rs. 1) automatically use Razorpay Orders.
      const candidateRazorpayPlanId =
        planRecord.razorpayPlanId ||
        (planCode === SAAS_PLANS.BASIC && planRecord.priceInr === BASIC_PLAN_PRICE_INR
          ? config.basicPlanId
          : null);

      const resolvedMode =
        billingType === 'ORDER'
          ? 'ORDER'
          : billingType === 'SUBSCRIPTION' || Boolean(candidateRazorpayPlanId)
            ? 'SUBSCRIPTION'
            : 'ORDER';

      if (resolvedMode === 'SUBSCRIPTION' && !candidateRazorpayPlanId) {
        throw new AppError(
          400,
          ERROR_CODES.PAYMENT_GATEWAY_NOT_CONFIGURED,
          'RAZORPAY_BASIC_PLAN_ID (or plan.razorpayPlanId) is required for Subscriptions mode.'
        );
      }

      const razorpay =
        injectedRazorpay ||
        createRazorpayClient({
          keyId: config.keyId,
          keySecret: config.keySecret,
          fetchImpl,
        });

      const checkoutId = generateId();
      const nowIso = now.toISOString();
      const shortGym = gymId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
      const shortCheckout = checkoutId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
      const receipt = `fnx_${shortGym}_${shortCheckout}`;

      let razorpayOrderId = null;
      let razorpaySubscriptionId = null;
      let razorpayPlanId = null;

      if (resolvedMode === 'SUBSCRIPTION') {
        const sub = await razorpay.createSubscription({
          planId: candidateRazorpayPlanId,
          totalCount: 120,
          notes: { gymId, checkoutId, userId: auth.userId, planCode },
        });
        razorpaySubscriptionId = sub.id;
        razorpayPlanId = candidateRazorpayPlanId;
      } else {
        const order = await razorpay.createOrder({
          amountPaise: planRecord.amountPaise,
          currency: planRecord.currency || 'INR',
          receipt,
          notes: { gymId, checkoutId, userId: auth.userId, planCode },
        });
        razorpayOrderId = order.id;
      }

      const razorpayEntityId = razorpaySubscriptionId || razorpayOrderId;
      const checkoutResponse = {
        checkout: {
          checkoutId,
          gymId,
          planCode,
          planName: planRecord.name,
          mode: resolvedMode,
          keyId: config.keyId,
          amountPaise: planRecord.amountPaise,
          amountInr: planRecord.priceInr,
          currency: planRecord.currency || 'INR',
          billingPeriodDays: planRecord.billingPeriodDays || 30,
          razorpayOrderId,
          razorpaySubscriptionId,
          receipt,
          description: `${planRecord.name} Plan (Rs. ${planRecord.priceInr}/${planRecord.intervalLabel || 'month'})`,
          prefill: {
            name: userRes?.Item?.name || gymRes?.Item?.gymName || auth.username || '',
            email: userRes?.Item?.email || auth.email || '',
            contact: gymRes?.Item?.phone || '',
          },
          notes: {
            gymId,
            checkoutId,
            planCode,
          },
        },
      };

      const checkoutItem = {
        ...keys.saasCheckout(gymId, checkoutId),
        GSI1PK: `RAZORPAY#${razorpayEntityId}`,
        GSI1SK: `GYM#${gymId}`,
        entityType: ENTITY_TYPES.SAAS_CHECKOUT,
        checkoutId,
        gymId,
        userId: auth.userId,
        planCode,
        planName: planRecord.name,
        amountPaise: planRecord.amountPaise,
        amountInr: planRecord.priceInr,
        currency: planRecord.currency || 'INR',
        billingPeriodDays: planRecord.billingPeriodDays || 30,
        razorpayMode: resolvedMode,
        razorpayOrderId,
        razorpaySubscriptionId,
        razorpayPlanId,
        receipt,
        status: 'CREATED',
        createdAt: nowIso,
        updatedAt: nowIso,
        ttl: Math.floor(now.getTime() / 1000) + 7 * 86400,
      };

      const transactItems = [
        {
          Put: {
            TableName: saasTableName,
            Item: checkoutItem,
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        buildCompleteIdempotencyTransactItem({
          tableName: saasTableName,
          recordKey: lock.recordKey,
          requestHash: lock.requestHash,
          statusCode: 201,
          data: checkoutResponse,
          message: 'Razorpay checkout created successfully',
          nowIso,
        }),
      ];

      if (gymRes?.Item && !currentSub.hasActiveAccess) {
        transactItems.push({
          Update: {
            TableName: gymsTableName,
            Key: keys.gymProfile(gymId),
            UpdateExpression:
              'SET subscriptionStatus = :pending, hasSubscription = :falseVal, subscriptionPlanCode = :planCode, subscriptionPlanName = :planName, updatedAt = :now',
            ConditionExpression:
              'attribute_exists(PK) AND (attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :active)',
            ExpressionAttributeValues: {
              ':pending': SAAS_SUBSCRIPTION_STATUS.PENDING,
              ':falseVal': false,
              ':planCode': planCode,
              ':planName': planRecord.name,
              ':active': SAAS_SUBSCRIPTION_STATUS.ACTIVE,
              ':now': nowIso,
            },
          },
        });
      }

      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));

      return created(checkoutResponse, 'Razorpay checkout created successfully');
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
