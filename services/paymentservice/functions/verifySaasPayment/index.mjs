import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { ROLES } from '../../../_shared/constants/roles.mjs';
import {
  getDocClient,
  getGymsTableName,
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
  BASIC_PLAN_AMOUNT_PAISE,
  commitRazorpayPaymentTransaction,
  findCheckoutByRazorpayEntity,
} from '../../../_shared/utils/billing.mjs';
import {
  acquireIdempotencyLock,
  extractIdempotencyKey,
  releaseIdempotencyLock,
} from '../../../_shared/utils/idempotency.mjs';
import {
  createRazorpayClient,
  getRazorpayConfig,
  verifyRazorpayOrderSignature,
  verifyRazorpaySubscriptionSignature,
} from '../../../_shared/utils/razorpay.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateNonEmptyString,
  validateOptionalString,
} from '../../../_shared/validation/common.mjs';

const BILLING_ADMIN_ROLES = [ROLES.OWNER, ROLES.ADMIN];
const RAZORPAY_PAYMENT_ID_RE = /^pay_[A-Za-z0-9]{6,40}$/;
const RAZORPAY_ORDER_ID_RE = /^order_[A-Za-z0-9]{6,40}$/;
const RAZORPAY_SUB_ID_RE = /^sub_[A-Za-z0-9]{6,40}$/;
const HEX_SIG_RE = /^[a-f0-9]{64}$/i;

export function createHandler({
  docClient,
  secretsClient,
  fetchImpl,
  razorpayClient: injectedRazorpay,
} = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();
    const usersTableName = getUsersTableName();
    const saasTableName = getSaaSBillingTableName();

    await authorizeGymAccess({
      docClient: db,
      usersTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: BILLING_ADMIN_ROLES,
      requireActiveSubscription: false,
    });

    const checkoutId = validateOptionalString(body.checkoutId, 'checkoutId', { min: 4, max: 128 });
    const razorpayPaymentId = validateNonEmptyString(
      body.razorpayPaymentId ?? body.razorpay_payment_id,
      'razorpayPaymentId',
      { min: 8, max: 60 }
    );
    if (!RAZORPAY_PAYMENT_ID_RE.test(razorpayPaymentId)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid razorpayPaymentId format');
    }

    const razorpayOrderId = validateOptionalString(
      body.razorpayOrderId ?? body.razorpay_order_id,
      'razorpayOrderId',
      { min: 8, max: 60 }
    );
    const razorpaySubscriptionId = validateOptionalString(
      body.razorpaySubscriptionId ?? body.razorpay_subscription_id,
      'razorpaySubscriptionId',
      { min: 8, max: 60 }
    );

    if (!razorpayOrderId && !razorpaySubscriptionId) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        'Either razorpayOrderId or razorpaySubscriptionId is required'
      );
    }
    if (razorpayOrderId && !RAZORPAY_ORDER_ID_RE.test(razorpayOrderId)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid razorpayOrderId format');
    }
    if (razorpaySubscriptionId && !RAZORPAY_SUB_ID_RE.test(razorpaySubscriptionId)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid razorpaySubscriptionId format');
    }

    const razorpaySignature = validateNonEmptyString(
      body.razorpaySignature ?? body.razorpay_signature,
      'razorpaySignature',
      { min: 64, max: 128 }
    );
    if (!HEX_SIG_RE.test(razorpaySignature)) {
      throw new AppError(400, ERROR_CODES.PAYMENT_SIGNATURE_INVALID, 'Invalid payment signature format');
    }

    const idempotencyKey = extractIdempotencyKey(event, body, { required: true });
    const now = new Date();
    const lock = await acquireIdempotencyLock({
      docClient: db,
      tableName: saasTableName,
      gymId,
      scope: 'SAAS_VERIFY',
      key: idempotencyKey,
      payload: {
        gymId,
        checkoutId: checkoutId || null,
        razorpayPaymentId,
        razorpayOrderId: razorpayOrderId || null,
        razorpaySubscriptionId: razorpaySubscriptionId || null,
        razorpaySignature: razorpaySignature.toLowerCase(),
      },
      now,
    });

    if (lock.replay) {
      return ok(
        { ...lock.response.data, idempotent: true },
        lock.response.message || 'Payment already verified'
      );
    }

    try {
      let checkoutIntent = null;
      if (checkoutId) {
        const intentRes = await db.send(
          new GetCommand({
            TableName: saasTableName,
            Key: keys.saasCheckout(gymId, checkoutId),
          })
        );
        checkoutIntent = intentRes?.Item || null;
      } else {
        checkoutIntent = await findCheckoutByRazorpayEntity(
          db,
          saasTableName,
          razorpaySubscriptionId || razorpayOrderId,
          gymId
        );
      }

      if (!checkoutIntent || checkoutIntent.gymId !== gymId) {
        throw new AppError(
          404,
          ERROR_CODES.PAYMENT_NOT_FOUND,
          'Checkout session was not found for this gym'
        );
      }

      const config = await getRazorpayConfig({ secretsClient });

      let signatureOk = false;
      if (checkoutIntent.razorpayMode === 'SUBSCRIPTION') {
        if (razorpaySubscriptionId !== checkoutIntent.razorpaySubscriptionId) {
          throw new AppError(
            400,
            ERROR_CODES.PAYMENT_SIGNATURE_INVALID,
            'Subscription ID does not match checkout session'
          );
        }
        signatureOk = verifyRazorpaySubscriptionSignature({
          subscriptionId: checkoutIntent.razorpaySubscriptionId,
          paymentId: razorpayPaymentId,
          signature: razorpaySignature,
          keySecret: config.keySecret,
        });
      } else {
        if (razorpayOrderId !== checkoutIntent.razorpayOrderId) {
          throw new AppError(
            400,
            ERROR_CODES.PAYMENT_SIGNATURE_INVALID,
            'Order ID does not match checkout session'
          );
        }
        signatureOk = verifyRazorpayOrderSignature({
          orderId: checkoutIntent.razorpayOrderId,
          paymentId: razorpayPaymentId,
          signature: razorpaySignature,
          keySecret: config.keySecret,
        });
      }

      if (!signatureOk) {
        throw new AppError(
          400,
          ERROR_CODES.PAYMENT_SIGNATURE_INVALID,
          'Razorpay payment signature verification failed'
        );
      }

      const razorpay =
        injectedRazorpay ||
        createRazorpayClient({
          keyId: config.keyId,
          keySecret: config.keySecret,
          fetchImpl,
        });

      let paymentEntity = await razorpay.fetchPayment(razorpayPaymentId);
      if (!paymentEntity || paymentEntity.id !== razorpayPaymentId) {
        throw new AppError(400, ERROR_CODES.PAYMENT_GATEWAY_ERROR, 'Unable to confirm payment details');
      }

      const expectedAmountPaise = Number(checkoutIntent.amountPaise || BASIC_PLAN_AMOUNT_PAISE);
      const expectedCurrency = String(checkoutIntent.currency || 'INR').toUpperCase();

      if (
        Number(paymentEntity.amount) !== expectedAmountPaise ||
        String(paymentEntity.currency || '').toUpperCase() !== expectedCurrency
      ) {
        throw new AppError(
          400,
          ERROR_CODES.PAYMENT_GATEWAY_ERROR,
          `Captured payment amount or currency does not match checkout total (${expectedAmountPaise / 100} ${expectedCurrency})`
        );
      }

      if (
        checkoutIntent.razorpayMode === 'ORDER' &&
        paymentEntity.order_id &&
        paymentEntity.order_id !== checkoutIntent.razorpayOrderId
      ) {
        throw new AppError(
          400,
          ERROR_CODES.PAYMENT_SIGNATURE_INVALID,
          'Gateway payment does not belong to checkout order'
        );
      }

      if (paymentEntity.status === 'authorized') {
        paymentEntity = await razorpay.capturePayment(razorpayPaymentId, {
          amountPaise: expectedAmountPaise,
          currency: expectedCurrency,
        });
      }

      if (paymentEntity.status !== 'captured') {
        throw new AppError(
          400,
          ERROR_CODES.PAYMENT_GATEWAY_ERROR,
          `Payment status is "${paymentEntity.status}" and has not been captured`
        );
      }

      let subscriptionEntity = null;
      if (checkoutIntent.razorpayMode === 'SUBSCRIPTION' && checkoutIntent.razorpaySubscriptionId) {
        try {
          subscriptionEntity = await razorpay.fetchSubscription(
            checkoutIntent.razorpaySubscriptionId
          );
        } catch {
          subscriptionEntity = null;
        }
      }

      const result = await commitRazorpayPaymentTransaction({
        docClient: db,
        saasTableName,
        gymsTableName,
        usersTableName,
        gymId,
        checkoutIntent,
        paymentEntity,
        subscriptionEntity,
        paidByUserId: auth.userId,
        idempotencyLock: lock,
        now,
      });

      return ok(result, 'Deadlift Basic subscription verified and activated');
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
