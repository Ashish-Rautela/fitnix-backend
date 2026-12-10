import { createHmac, timingSafeEqual } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ERROR_CODES } from '../constants/errors.mjs';
import { AppError } from './response.mjs';

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';
const SECRET_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedSecretsClient;
let cachedSecretPayload = null;
let cachedSecretFetchedAt = 0;

function cleanSecretValue(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'NONE' || trimmed.startsWith('REPLACE_WITH_')) {
    return '';
  }
  return trimmed;
}

export function clearRazorpayConfigCache() {
  cachedSecretPayload = null;
  cachedSecretFetchedAt = 0;
}

/**
 * Resolves Razorpay credentials from Secrets Manager (with 5-min cache) or env vars.
 * Never exposes secrets to responses or logs.
 */
export async function getRazorpayConfig({ secretsClient, requireWebhookSecret = false } = {}) {
  let secretData = {};

  const secretArn = cleanSecretValue(process.env.RAZORPAY_SECRET_ARN);
  if (secretArn) {
    const nowMs = Date.now();
    if (!cachedSecretPayload || nowMs - cachedSecretFetchedAt > SECRET_CACHE_TTL_MS) {
      const client =
        secretsClient ||
        cachedSecretsClient ||
        (cachedSecretsClient = new SecretsManagerClient({}));
      try {
        const res = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
        cachedSecretPayload = res?.SecretString ? JSON.parse(res.SecretString) : {};
        cachedSecretFetchedAt = nowMs;
      } catch {
        throw new AppError(
          503,
          ERROR_CODES.PAYMENT_GATEWAY_NOT_CONFIGURED,
          'Unable to load payment gateway configuration.'
        );
      }
    }
    secretData = cachedSecretPayload || {};
  }

  const keyId = cleanSecretValue(secretData.keyId) || cleanSecretValue(process.env.RAZORPAY_KEY_ID);
  const keySecret =
    cleanSecretValue(secretData.keySecret) || cleanSecretValue(process.env.RAZORPAY_KEY_SECRET);
  const webhookSecret =
    cleanSecretValue(secretData.webhookSecret) ||
    cleanSecretValue(process.env.RAZORPAY_WEBHOOK_SECRET);
  const basicPlanId =
    cleanSecretValue(secretData.basicPlanId) ||
    cleanSecretValue(process.env.RAZORPAY_BASIC_PLAN_ID);

  if (!keyId || !keySecret) {
    throw new AppError(
      503,
      ERROR_CODES.PAYMENT_GATEWAY_NOT_CONFIGURED,
      'Online payment gateway is currently unavailable. Please contact support.'
    );
  }

  if (requireWebhookSecret && !webhookSecret) {
    throw new AppError(
      503,
      ERROR_CODES.PAYMENT_GATEWAY_NOT_CONFIGURED,
      'Online payment gateway is currently unavailable. Please contact support.'
    );
  }

  return {
    keyId,
    keySecret,
    webhookSecret: webhookSecret || null,
    basicPlanId: basicPlanId || null,
  };
}

function timingSafeHexMatch(expectedHex, providedSignature) {
  if (typeof providedSignature !== 'string') return false;
  const normalized = providedSignature.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized) || normalized.length !== expectedHex.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expectedHex, 'utf8'), Buffer.from(normalized, 'utf8'));
}

export function signHmacSha256Hex(payload, secret) {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyRazorpayOrderSignature({ orderId, paymentId, signature, keySecret }) {
  if (!orderId || !paymentId || !keySecret) return false;
  const expected = signHmacSha256Hex(`${orderId}|${paymentId}`, keySecret);
  return timingSafeHexMatch(expected, signature);
}

export function verifyRazorpaySubscriptionSignature({
  subscriptionId,
  paymentId,
  signature,
  keySecret,
}) {
  if (!subscriptionId || !paymentId || !keySecret) return false;
  const expected = signHmacSha256Hex(`${paymentId}|${subscriptionId}`, keySecret);
  return timingSafeHexMatch(expected, signature);
}

export function verifyRazorpayWebhookSignature({ rawBody, signature, webhookSecret }) {
  if ((typeof rawBody !== 'string' && !Buffer.isBuffer(rawBody)) || !webhookSecret) {
    return false;
  }
  const expected = signHmacSha256Hex(rawBody, webhookSecret);
  return timingSafeHexMatch(expected, signature);
}

/**
 * Lightweight, dependency-free Razorpay REST v1 client using Node 20 fetch & timeouts.
 */
export function createRazorpayClient({ keyId, keySecret, fetchImpl = fetch } = {}) {
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`, 'utf8').toString('base64')}`;

  async function request(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${RAZORPAY_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: authHeader,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new AppError(
        502,
        ERROR_CODES.PAYMENT_GATEWAY_ERROR,
        'Unable to reach Razorpay payment gateway. Please try again.'
      );
    }

    const parsed = await res.json().catch(() => null);
    if (!res.ok) {
      const desc =
        typeof parsed?.error?.description === 'string'
          ? parsed.error.description.slice(0, 180)
          : `Razorpay rejected request (${res.status})`;
      throw new AppError(502, ERROR_CODES.PAYMENT_GATEWAY_ERROR, desc);
    }
    return parsed;
  }

  return {
    createOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
      return request('POST', '/orders', {
        amount: amountPaise,
        currency,
        receipt,
        payment_capture: 1,
        notes,
      });
    },
    createSubscription({ planId, totalCount = 120, notes = {} }) {
      return request('POST', '/subscriptions', {
        plan_id: planId,
        customer_notify: 1,
        total_count: totalCount,
        notes,
      });
    },
    fetchPayment(paymentId) {
      return request('GET', `/payments/${encodeURIComponent(paymentId)}`);
    },
    capturePayment(paymentId, { amountPaise, currency = 'INR' }) {
      return request('POST', `/payments/${encodeURIComponent(paymentId)}/capture`, {
        amount: amountPaise,
        currency,
      });
    },
    fetchSubscription(subscriptionId) {
      return request('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    },
    cancelSubscription(subscriptionId, { cancelAtCycleEnd = true } = {}) {
      return request('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
        cancel_at_cycle_end: cancelAtCycleEnd ? 1 : 0,
      });
    },
  };
}
