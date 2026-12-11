import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ENTITY_TYPES, PAYMENT_STATUS, ROLES, SAAS_PLANS, SAAS_SUBSCRIPTION_STATUS, STATUS } from '../../services/_shared/constants/roles.mjs';
import { authorizeGymAccess } from '../../services/_shared/middleware/auth.mjs';
import { clearRazorpayConfigCache } from '../../services/_shared/utils/razorpay.mjs';
import { createHandler as getPublicPlansHandler } from '../../services/paymentservice/functions/getPublicPlans/index.mjs';
import { createHandler as getBillingHandler } from '../../services/paymentservice/functions/getBillingOverview/index.mjs';
import { createHandler as createCheckoutHandler } from '../../services/paymentservice/functions/createSaasCheckout/index.mjs';
import { createHandler as verifyPaymentHandler } from '../../services/paymentservice/functions/verifySaasPayment/index.mjs';
import { createHandler as cancelSubHandler } from '../../services/paymentservice/functions/cancelSaasSubscription/index.mjs';
import { createHandler as webhookHandler } from '../../services/paymentservice/functions/razorpayWebhook/index.mjs';
import { createHandler as recordMemberPaymentHandler } from '../../services/paymentservice/functions/recordMemberPayment/index.mjs';
import { createHandler as listMemberPaymentsHandler } from '../../services/paymentservice/functions/listMemberPayments/index.mjs';
import { createHandler as voidMemberPaymentHandler } from '../../services/paymentservice/functions/voidMemberPayment/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.SAAS_BILLING_TABLE = 'fitnix-test-saas-billing';
process.env.PLANS_TABLE = 'fitnix-test-plans';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

function parseBody(res) {
  return JSON.parse(res.body);
}

function hmacHex(text, secret) {
  return createHmac('sha256', secret).update(text).digest('hex');
}

function authEvent({ role = ROLES.OWNER, gymId = 'gym-1', paymentId, headers = {}, body, qs } = {}) {
  return {
    headers,
    pathParameters: { gymId, ...(paymentId ? { paymentId } : {}) },
    queryStringParameters: qs,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            sub: `user-${role}`,
            email: `${role.toLowerCase()}@fitnix.test`,
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

function createTransactionalDb(seed = []) {
  const store = new Map(seed);

  function clone(v) {
    return v === undefined ? undefined : structuredClone(v);
  }

  function applyUpdate(cur, input) {
    const names = input.ExpressionAttributeNames || {};
    const vals = input.ExpressionAttributeValues || {};
    const expr = input.UpdateExpression || '';
    const next = { ...(cur || {}) };
    const setBody = expr.replace(/^SET\s+/i, '');
    for (const part of setBody.split(',')) {
      const m = part.trim().match(/^(.+?)\s*=\s*(.+)$/);
      if (!m) continue;
      const rawField = m[1].trim();
      const rawVal = m[2].trim();
      const field = names[rawField] || rawField;
      if (rawVal in vals) {
        next[field] = clone(vals[rawVal]);
      }
    }
    return next;
  }

  function checkCondition(cur, input) {
    const cond = input.ConditionExpression || '';
    if (!cond) return true;
    const vals = input.ExpressionAttributeValues || {};
    const names = input.ExpressionAttributeNames || {};
    if (cond === 'attribute_not_exists(PK)') {
      return !cur;
    }
    if (cond === '#st = :inProg AND requestHash = :rh' || cond === 'requestHash = :rh AND #st = :inProg') {
      return Boolean(cur && cur.status === vals[':inProg'] && cur.requestHash === vals[':rh']);
    }
    if (cond === '#st = :created OR #st = :attempted') {
      return Boolean(cur && (cur.status === vals[':created'] || cur.status === vals[':attempted']));
    }
    if (cond === '#st = :captured') {
      return Boolean(cur && cur.status === vals[':captured']);
    }
    if (cond.includes('updatedAt = :prevUpdatedAt')) {
      if (!cur || cur.updatedAt !== vals[':prevUpdatedAt']) return false;
      if (cond.includes('subscriptionStatus = :active')) {
        return cur.subscriptionStatus === vals[':active'];
      }
      if (cond.includes('#st = :active')) {
        return cur[names['#st'] || 'status'] === vals[':active'];
      }
      return true;
    }
    if (cond === 'attribute_exists(PK) AND (attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :active)') {
      return Boolean(cur && cur.subscriptionStatus !== vals[':active']);
    }
    if (cond === 'attribute_exists(PK) AND subscriptionStatus = :active') {
      return Boolean(cur && cur.subscriptionStatus === vals[':active']);
    }
    if (cond.includes('lockExpiresAt <= :now')) {
      return Boolean(
        cur &&
          cur.requestHash === vals[':rh'] &&
          cur.status === vals[':inProg'] &&
          cur.lockExpiresAt <= vals[':now']
      );
    }
    return true;
  }

  function keyOf(keyObj) {
    if (keyObj.PK !== undefined) return `${keyObj.PK}|${keyObj.SK}`;
    return `PLAN#${keyObj.planCode}`;
  }

  return {
    store,
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const keyObj = cmd.input.Key;
        if (keyObj.PK?.startsWith('USER#') && keyObj.SK === 'GYM#gym-1') {
          const role = keyObj.PK.replace('USER#user-', '');
          return { Item: { userId: keyObj.PK, gymId: 'gym-1', role, status: STATUS.ACTIVE } };
        }
        return { Item: clone(store.get(keyOf(keyObj))) };
      }

      if (name === 'PutCommand') {
        const item = cmd.input.Item;
        const mapKey = keyOf(item);
        const cur = store.get(mapKey);
        if (cmd.input.ConditionExpression === 'attribute_not_exists(planCode)' ? Boolean(cur) : !checkCondition(cur, cmd.input)) {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        store.set(mapKey, clone(item));
        return {};
      }

      if (name === 'ScanCommand') {
        return {
          Items: clone([...store.values()].filter((item) => Boolean(item.planCode && !item.PK))),
        };
      }

      if (name === 'UpdateCommand') {
        const { PK, SK } = cmd.input.Key;
        const mapKey = `${PK}|${SK}`;
        const cur = store.get(mapKey);
        if (!checkCondition(cur, cmd.input)) {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        const next = applyUpdate(cur, cmd.input);
        store.set(mapKey, next);
        return { Attributes: clone(next) };
      }

      if (name === 'DeleteCommand') {
        const { PK, SK } = cmd.input.Key;
        const mapKey = `${PK}|${SK}`;
        const cur = store.get(mapKey);
        if (!checkCondition(cur, cmd.input)) {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        store.delete(mapKey);
        return {};
      }

      if (name === 'QueryCommand') {
        const vals = cmd.input.ExpressionAttributeValues || {};
        if (cmd.input.IndexName === 'GSI1') {
          const pk = vals[':pk'];
          const sk = vals[':sk'];
          const prefix = vals[':prefix'];
          let items = [...store.values()].filter((item) => item.GSI1PK === pk);
          if (sk) items = items.filter((item) => item.GSI1SK === sk);
          if (prefix) items = items.filter((item) => String(item.GSI1SK || '').startsWith(prefix));
          if (cmd.input.ScanIndexForward === false) items.reverse();
          return { Items: clone(items) };
        }
        const pk = vals[':pk'];
        const prefix = vals[':prefix'];
        let items = [...store.values()].filter(
          (item) => item.PK === pk && (!prefix || String(item.SK).startsWith(prefix))
        );
        if (vals[':pid']) {
          items = items.filter((item) => item.paymentId === vals[':pid']);
        }
        if (cmd.input.ScanIndexForward === false) items.reverse();
        return { Items: clone(items) };
      }

      if (name === 'TransactWriteCommand') {
        const items = cmd.input.TransactItems || [];
        const reasons = [];
        let hasFailure = false;
        const staged = [];

        for (const op of items) {
          if (op.Put) {
            const k = `${op.Put.Item.PK}|${op.Put.Item.SK}`;
            const cur = store.get(k);
            if (!checkCondition(cur, op.Put)) {
              reasons.push({ Code: 'ConditionalCheckFailed' });
              hasFailure = true;
            } else {
              reasons.push({ Code: 'None' });
              staged.push([k, clone(op.Put.Item)]);
            }
          } else if (op.Update) {
            const k = `${op.Update.Key.PK}|${op.Update.Key.SK}`;
            const cur = store.get(k);
            if (!checkCondition(cur, op.Update)) {
              reasons.push({ Code: 'ConditionalCheckFailed' });
              hasFailure = true;
            } else {
              reasons.push({ Code: 'None' });
              staged.push([k, applyUpdate(cur, op.Update)]);
            }
          }
        }

        if (hasFailure) {
          const err = new Error('TransactionCanceledException');
          err.name = 'TransactionCanceledException';
          err.CancellationReasons = reasons;
          throw err;
        }

        for (const [k, v] of staged) {
          store.set(k, v);
        }
        return {};
      }

      throw new Error(`Unexpected DB command: ${name}`);
    },
  };
}

test('plan catalog prices Basic at INR 499 and strictly hides price on Premium Coming Soon', async () => {
  clearRazorpayConfigCache();
  process.env.RAZORPAY_KEY_ID = 'rzp_test_abc';
  process.env.RAZORPAY_KEY_SECRET = 'sec_test_123456';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_sec_123456';
  delete process.env.RAZORPAY_BASIC_PLAN_ID;

  const db = createTransactionalDb([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Iron Forge', phone: '9876543210' }],
    ['USER#user-OWNER|PROFILE', { PK: 'USER#user-OWNER', SK: 'PROFILE', userId: 'user-OWNER', name: 'Ashish', email: 'owner@fitnix.test' }],
  ]);

  const overviewRes = await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }));
  assert.equal(overviewRes.statusCode, 200);
  const overview = parseBody(overviewRes).data;
  assert.equal(overview.subscription.hasActiveAccess, false);
  assert.equal(overview.plans.length, 2);
  const basic = overview.plans.find((p) => p.planCode === SAAS_PLANS.BASIC);
  const premium = overview.plans.find((p) => p.planCode === SAAS_PLANS.PREMIUM);
  assert.equal(basic.priceInr, 499);
  assert.equal(basic.amountPaise, 49900);
  assert.equal(basic.purchasable, true);
  assert.equal(premium.comingSoon, true);
  assert.equal(premium.purchasable, false);
  assert.equal(premium.priceInr, null);
  assert.equal(premium.amountPaise, null);
  assert.equal(premium.currency, null);

  // Attempting to purchase Coming Soon Premium plan must fail
  const premCheckoutRes = await createCheckoutHandler({ docClient: db })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'idem-key-0001' },
      body: { planCode: 'PREMIUM' },
    })
  );
  assert.equal(premCheckoutRes.statusCode, 400);
  assert.equal(parseBody(premCheckoutRes).code, 'PLAN_COMING_SOON');
});

test('ACID SaaS checkout, HMAC verification, idempotency replay, payload mismatch conflict, webhook dedup & 402 paywall enforcement', async () => {
  clearRazorpayConfigCache();
  process.env.RAZORPAY_KEY_ID = 'rzp_test_abc';
  process.env.RAZORPAY_KEY_SECRET = 'sec_test_123456';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_sec_123456';
  delete process.env.RAZORPAY_BASIC_PLAN_ID;

  const db = createTransactionalDb([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Iron Forge', phone: '9876543210' }],
  ]);

  // Paywall enforcement blocks workspace access with 402 before payment
  process.env.ENFORCE_SAAS_SUBSCRIPTION = 'true';
  await assert.rejects(
    () => authorizeGymAccess({ docClient: db, userId: 'user-OWNER', gymId: 'gym-1' }),
    (err) => err.statusCode === 402 && err.code === 'SUBSCRIPTION_REQUIRED'
  );

  // Missing Idempotency-Key fails cleanly
  const missingKeyRes = await createCheckoutHandler({ docClient: db })(
    authEvent({ role: ROLES.OWNER, body: { planCode: 'BASIC' } })
  );
  assert.equal(missingKeyRes.statusCode, 400);
  assert.equal(parseBody(missingKeyRes).code, 'IDEMPOTENCY_KEY_REQUIRED');

  let gatewayOrderCalls = 0;
  let capturedFetchCalls = 0;
  const mockRazorpay = {
    createOrder: async ({ amountPaise, currency }) => {
      gatewayOrderCalls += 1;
      assert.equal(amountPaise, 49900);
      assert.equal(currency, 'INR');
      return { id: 'order_TestOrder1' };
    },
    fetchPayment: async (paymentId) => {
      capturedFetchCalls += 1;
      return {
        id: paymentId,
        amount: 49900,
        currency: 'INR',
        status: 'captured',
        order_id: 'order_TestOrder1',
        method: 'upi',
      };
    },
  };

  // Staff role cannot purchase gym SaaS plan (RBAC 403)
  const staffCheckout = await createCheckoutHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.STAFF,
      headers: { 'Idempotency-Key': 'chk-key-staff-01' },
      body: { planCode: 'BASIC' },
    })
  );
  assert.equal(staffCheckout.statusCode, 403);

  // Owner creates order once
  const chk1 = await createCheckoutHandler({
    docClient: db,
    razorpayClient: mockRazorpay,
    generateId: () => 'chk-uuid-1',
  })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'chk-key-owner-01' },
      body: { planCode: 'BASIC' },
    })
  );
  assert.equal(chk1.statusCode, 201);
  assert.equal(parseBody(chk1).data.checkout.razorpayOrderId, 'order_TestOrder1');
  assert.equal(parseBody(chk1).data.checkout.amountInr, 499);
  assert.equal(gatewayOrderCalls, 1);

  // Replaying same Idempotency-Key & payload returns cached response with zero second Razorpay call
  const chkReplay = await createCheckoutHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'chk-key-owner-01' },
      body: { planCode: 'BASIC' },
    })
  );
  assert.equal(chkReplay.statusCode, 200);
  assert.equal(parseBody(chkReplay).data.idempotent, true);
  assert.equal(gatewayOrderCalls, 1);

  // Reusing same Idempotency-Key with DIFFERENT payload is rejected (409)
  const chkConflict = await createCheckoutHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'chk-key-owner-01' },
      body: { planCode: 'BASIC', billingType: 'ORDER' },
    })
  );
  assert.equal(chkConflict.statusCode, 409);
  assert.equal(parseBody(chkConflict).code, 'IDEMPOTENCY_CONFLICT');

  // Verify rejects invalid HMAC signature cleanly and releases lock so retry succeeds
  const badSig = 'a'.repeat(64);
  const badVerifyRes = await verifyPaymentHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'ver-key-0001' },
      body: {
        checkoutId: 'chk-uuid-1',
        razorpayOrderId: 'order_TestOrder1',
        razorpayPaymentId: 'pay_Razorpay123',
        razorpaySignature: badSig,
      },
    })
  );
  assert.equal(badVerifyRes.statusCode, 400);
  assert.equal(parseBody(badVerifyRes).code, 'PAYMENT_SIGNATURE_INVALID');
  assert.equal(capturedFetchCalls, 0);

  // Valid signature activates subscription atomically
  const validSig = hmacHex('order_TestOrder1|pay_Razorpay123', process.env.RAZORPAY_KEY_SECRET);
  const verRes = await verifyPaymentHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'ver-key-valid-01' },
      body: {
        checkoutId: 'chk-uuid-1',
        razorpayOrderId: 'order_TestOrder1',
        razorpayPaymentId: 'pay_Razorpay123',
        razorpaySignature: validSig,
      },
    })
  );
  assert.equal(verRes.statusCode, 200);
  const verData = parseBody(verRes).data;
  assert.equal(verData.subscription.hasActiveAccess, true);
  assert.equal(verData.subscription.status, SAAS_SUBSCRIPTION_STATUS.ACTIVE);
  const originalPeriodEnd = verData.subscription.currentPeriodEnd;

  // Paywall now permits workspace access
  const accessAfterPay = await authorizeGymAccess({ docClient: db, userId: 'user-OWNER', gymId: 'gym-1' });
  assert.equal(accessAfterPay.role, ROLES.OWNER);

  // Webhook delivery for the SAME payment ID must NOT extend subscription twice (PAYMENT_CLAIM dedup)
  const rawWebhookBody = JSON.stringify({
    event: 'order.paid',
    payload: {
      order: { entity: { id: 'order_TestOrder1', notes: { gymId: 'gym-1' } } },
      payment: {
        entity: {
          id: 'pay_Razorpay123',
          order_id: 'order_TestOrder1',
          amount: 49900,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
        },
      },
    },
  });

  const whRes = await webhookHandler({ docClient: db })({
    headers: {
      'x-razorpay-signature': hmacHex(rawWebhookBody, process.env.RAZORPAY_WEBHOOK_SECRET),
      'x-razorpay-event-id': 'evt_1',
    },
    body: rawWebhookBody,
  });
  assert.equal(whRes.statusCode, 200);
  assert.equal(parseBody(whRes).data.alreadyCommitted, true);
  assert.equal(parseBody(whRes).data.subscription.currentPeriodEnd, originalPeriodEnd);

  // Webhook with tampered signature fails 401
  const badWh = await webhookHandler({ docClient: db })({
    headers: { 'x-razorpay-signature': '0'.repeat(64) },
    body: rawWebhookBody,
  });
  assert.equal(badWh.statusCode, 401);

  delete process.env.ENFORCE_SAAS_SUBSCRIPTION;
});

test('Razorpay Subscriptions mode, recurring Month 2 renewal webhook, cancellation, and Member Fee Ledger ACID lifecycle', async () => {
  clearRazorpayConfigCache();
  process.env.RAZORPAY_KEY_ID = 'rzp_test_sub';
  process.env.RAZORPAY_KEY_SECRET = 'sec_sub_789';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_sub_789';
  process.env.RAZORPAY_BASIC_PLAN_ID = 'plan_Basic499';

  const db = createTransactionalDb([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', entityType: ENTITY_TYPES.GYM, gymId: 'gym-1', ownerId: 'user-OWNER', gymName: 'Iron Forge' }],
    ['GYM#gym-1|MEMBER#mem-1', { PK: 'GYM#gym-1', SK: 'MEMBER#mem-1', memberId: 'mem-1', gymId: 'gym-1', fullName: 'Rohan Sharma', status: STATUS.ACTIVE }],
    ['GYM#gym-1|PLAN#p-1', { PK: 'GYM#gym-1', SK: 'PLAN#p-1', planId: 'p-1', gymId: 'gym-1', name: 'Monthly Gold', price: 1500, currency: 'INR', status: STATUS.ACTIVE }],
  ]);

  const mockRazorpay = {
    createSubscription: async ({ planId }) => {
      assert.equal(planId, 'plan_Basic499');
      return { id: 'sub_Sub123' };
    },
    fetchPayment: async (paymentId) => ({
      id: paymentId,
      amount: 49900,
      currency: 'INR',
      status: 'captured',
      method: 'card',
    }),
    fetchSubscription: async (subId) => ({
      id: subId,
      current_start: Math.floor(Date.now() / 1000),
      current_end: Math.floor(Date.now() / 1000) + 30 * 86400,
    }),
    cancelSubscription: async (subId, { cancelAtCycleEnd }) => {
      assert.equal(subId, 'sub_Sub123');
      assert.equal(cancelAtCycleEnd, true);
      return { id: subId, status: 'active' };
    },
  };

  const chk = await createCheckoutHandler({
    docClient: db,
    razorpayClient: mockRazorpay,
    generateId: () => 'chk-sub-1',
  })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'sub-chk-0001' },
      body: { planCode: 'BASIC' },
    })
  );
  assert.equal(chk.statusCode, 201);
  assert.equal(parseBody(chk).data.checkout.mode, 'SUBSCRIPTION');
  assert.equal(parseBody(chk).data.checkout.razorpaySubscriptionId, 'sub_Sub123');

  const subSig = hmacHex('pay_SubPay1|sub_Sub123', process.env.RAZORPAY_KEY_SECRET);
  const ver = await verifyPaymentHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'sub-ver-0001' },
      body: {
        checkoutId: 'chk-sub-1',
        razorpaySubscriptionId: 'sub_Sub123',
        razorpayPaymentId: 'pay_SubPay1',
        razorpaySignature: subSig,
      },
    })
  );
  assert.equal(ver.statusCode, 200);
  const periodEnd1 = parseBody(ver).data.subscription.currentPeriodEnd;

  // Month 2 subscription.charged webhook with a new paymentId extends period cleanly (no checkout status conflict)
  const month2Body = JSON.stringify({
    event: 'subscription.charged',
    payload: {
      subscription: { entity: { id: 'sub_Sub123', notes: { gymId: 'gym-1' } } },
      payment: {
        entity: {
          id: 'pay_SubPay2_Month2',
          amount: 49900,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
        },
      },
    },
  });
  const m2Res = await webhookHandler({ docClient: db })({
    headers: {
      'x-razorpay-signature': hmacHex(month2Body, process.env.RAZORPAY_WEBHOOK_SECRET),
      'x-razorpay-event-id': 'evt_month2_01',
    },
    body: month2Body,
  });
  assert.equal(m2Res.statusCode, 200);
  assert.equal(parseBody(m2Res).data.alreadyCommitted, false);
  assert.ok(parseBody(m2Res).data.subscription.currentPeriodEnd > periodEnd1);

  // Cancel auto-renewal preserves active access through period end
  const canRes = await cancelSubHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'sub-cancel-0001' },
      body: {},
    })
  );
  assert.equal(canRes.statusCode, 200);
  assert.equal(parseBody(canRes).data.subscription.status, SAAS_SUBSCRIPTION_STATUS.CANCELLED);
  assert.equal(parseBody(canRes).data.subscription.hasActiveAccess, true);
  assert.equal(parseBody(canRes).data.subscription.autoRenew, false);

  // Member Fee Payment Ledger + Idempotency + Void RBAC
  let feeSeq = 1;
  const recFee = await recordMemberPaymentHandler({ docClient: db, generateId: () => `mp-${feeSeq++}` })(
    authEvent({
      role: ROLES.STAFF,
      headers: { 'Idempotency-Key': 'fee-key-0001' },
      body: {
        memberId: 'mem-1',
        planId: 'p-1',
        amount: 1500,
        currency: 'INR',
        paymentMethod: 'UPI',
        paymentType: 'MEMBERSHIP_FEE',
        referenceNumber: 'UTR998877',
      },
    })
  );
  assert.equal(recFee.statusCode, 201);
  const feeId = parseBody(recFee).data.payment.paymentId;

  // Staff cannot void payment (403); Manager voids cleanly
  const staffVoid = await voidMemberPaymentHandler({ docClient: db })(
    authEvent({
      role: ROLES.STAFF,
      paymentId: feeId,
      headers: { 'Idempotency-Key': 'void-key-0001' },
      body: { reason: 'Entered twice' },
    })
  );
  assert.equal(staffVoid.statusCode, 403);

  const mgrVoid = await voidMemberPaymentHandler({ docClient: db })(
    authEvent({
      role: ROLES.MANAGER,
      paymentId: feeId,
      headers: { 'Idempotency-Key': 'void-key-0002' },
      body: { reason: 'Entered twice' },
    })
  );
  assert.equal(mgrVoid.statusCode, 200);
  assert.equal(parseBody(mgrVoid).data.payment.status, PAYMENT_STATUS.VOIDED);

  const listedFees = await listMemberPaymentsHandler({ docClient: db })(
    authEvent({ role: ROLES.OWNER, qs: { memberId: 'mem-1' } })
  );
  assert.equal(listedFees.statusCode, 200);
  assert.equal(parseBody(listedFees).data.summary.voidedCount, 1);
  assert.equal(parseBody(listedFees).data.summary.collectedTotal, 0);

  delete process.env.RAZORPAY_BASIC_PLAN_ID;
});

test('lowering Basic plan price in DynamoDB PlansTable (e.g. Rs. 1 testing) updates catalog, switches checkout to Rs. 1 Order, and verifies Rs. 1 payment', async () => {
  clearRazorpayConfigCache();
  process.env.RAZORPAY_KEY_ID = 'rzp_test_dyn';
  process.env.RAZORPAY_KEY_SECRET = 'sec_dyn_111';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_dyn_111';
  // Even when a Rs. 499 Razorpay Subscription Plan ID is configured, Rs. 1 test price uses Orders API
  process.env.RAZORPAY_BASIC_PLAN_ID = 'plan_Fixed499';

  const db = createTransactionalDb([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', entityType: ENTITY_TYPES.GYM, gymId: 'gym-1', ownerId: 'user-OWNER', gymName: 'Iron Forge' }],
    ['PLAN#BASIC', {
      planCode: 'BASIC',
      name: 'Basic',
      priceInr: 1,
      currency: 'INR',
      billingPeriodDays: 30,
      purchasable: true,
      comingSoon: false,
      displayOrder: 1,
    }],
    ['PLAN#PREMIUM', {
      planCode: 'PREMIUM',
      name: 'Premium',
      priceInr: 999, // Verify Coming Soon strips any accidentally entered price strictly
      comingSoon: true,
      purchasable: false,
      displayOrder: 2,
    }],
  ]);

  const pubRes = await getPublicPlansHandler({ docClient: db })({});
  assert.equal(pubRes.statusCode, 200);
  const pubPlans = parseBody(pubRes).data.plans;
  const basic = pubPlans.find((p) => p.planCode === 'BASIC');
  const premium = pubPlans.find((p) => p.planCode === 'PREMIUM');
  assert.equal(basic.priceInr, 1);
  assert.equal(basic.amountPaise, 100);
  assert.equal(premium.comingSoon, true);
  assert.equal(premium.priceInr, null);
  assert.equal(premium.amountPaise, null);

  const mockRazorpay = {
    createOrder: async ({ amountPaise, currency }) => {
      assert.equal(amountPaise, 100);
      assert.equal(currency, 'INR');
      return { id: 'order_TestRs1' };
    },
    fetchPayment: async (pid) => ({
      id: pid,
      amount: 100,
      currency: 'INR',
      status: 'captured',
      order_id: 'order_TestRs1',
      method: 'upi',
    }),
  };

  const chkRes = await createCheckoutHandler({
    docClient: db,
    razorpayClient: mockRazorpay,
    generateId: () => 'chk-rs1',
  })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'idem-rs1-chk-01' },
      body: { planCode: 'BASIC' },
    })
  );
  assert.equal(chkRes.statusCode, 201);
  const checkout = parseBody(chkRes).data.checkout;
  assert.equal(checkout.mode, 'ORDER');
  assert.equal(checkout.amountInr, 1);
  assert.equal(checkout.amountPaise, 100);

  const sig = hmacHex('order_TestRs1|pay_Rs1TestPay', process.env.RAZORPAY_KEY_SECRET);
  const verRes = await verifyPaymentHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'idem-rs1-ver-01' },
      body: {
        checkoutId: 'chk-rs1',
        razorpayOrderId: 'order_TestRs1',
        razorpayPaymentId: 'pay_Rs1TestPay',
        razorpaySignature: sig,
      },
    })
  );
  assert.equal(verRes.statusCode, 200);
  const verData = parseBody(verRes).data;
  assert.equal(verData.subscription.hasActiveAccess, true);
  assert.equal(verData.subscription.amountInr, 1);
  assert.equal(verData.payment.amount, 1);

  delete process.env.RAZORPAY_BASIC_PLAN_ID;
});

test('payment activation, cancellation, and halted webhook atomically sync hasSubscription onto Gyms and Users tables', async () => {
  clearRazorpayConfigCache();
  process.env.RAZORPAY_KEY_ID = 'rzp_test_sync';
  process.env.RAZORPAY_KEY_SECRET = 'sec_sync_111';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_sync_111';
  delete process.env.RAZORPAY_BASIC_PLAN_ID;

  const db = createTransactionalDb([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', entityType: ENTITY_TYPES.GYM, gymId: 'gym-1', ownerId: 'user-OWNER', gymName: 'Iron Forge', hasSubscription: false, subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.NONE }],
    ['USER#user-OWNER|PROFILE', { PK: 'USER#user-OWNER', SK: 'PROFILE', entityType: ENTITY_TYPES.USER, userId: 'user-OWNER', name: 'Ashish', hasSubscription: false, subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.NONE }],
  ]);

  const mockRazorpay = {
    createOrder: async ({ amountPaise }) => ({ id: 'order_Sync01', amount: amountPaise }),
    fetchPayment: async (pid) => ({
      id: pid,
      amount: 49900,
      currency: 'INR',
      status: 'captured',
      order_id: 'order_Sync01',
      method: 'upi',
    }),
  };

  await createCheckoutHandler({ docClient: db, razorpayClient: mockRazorpay, generateId: () => 'chk-sync-1' })(
    authEvent({ role: ROLES.OWNER, headers: { 'Idempotency-Key': 'sync-chk-1' }, body: { planCode: SAAS_PLANS.BASIC } })
  );
  assert.equal(db.store.get('GYM#gym-1|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.PENDING);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').hasSubscription, false);

  const verSig = hmacHex('order_Sync01|pay_Sync01', process.env.RAZORPAY_KEY_SECRET);
  const verRes = await verifyPaymentHandler({ docClient: db, razorpayClient: mockRazorpay })(
    authEvent({
      role: ROLES.OWNER,
      headers: { 'Idempotency-Key': 'sync-ver-1' },
      body: { checkoutId: 'chk-sync-1', razorpayOrderId: 'order_Sync01', razorpayPaymentId: 'pay_Sync01', razorpaySignature: verSig },
    })
  );
  assert.equal(verRes.statusCode, 200);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').hasSubscription, true);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.ACTIVE);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').subscriptionPlanCode, SAAS_PLANS.BASIC);
  assert.equal(db.store.get('USER#user-OWNER|PROFILE').hasSubscription, true);
  assert.equal(db.store.get('USER#user-OWNER|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.ACTIVE);

  const cancelRes = await cancelSubHandler({ docClient: db })(
    authEvent({ role: ROLES.OWNER, headers: { 'Idempotency-Key': 'sync-can-1' }, body: {} })
  );
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').hasSubscription, true);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.CANCELLED);
  assert.equal(db.store.get('USER#user-OWNER|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.CANCELLED);

  const haltBody = JSON.stringify({
    event: 'subscription.halted',
    payload: { subscription: { entity: { id: 'sub_HaltSync', notes: { gymId: 'gym-1' } } } },
  });
  const haltRes = await webhookHandler({ docClient: db })({
    headers: { 'x-razorpay-signature': hmacHex(haltBody, process.env.RAZORPAY_WEBHOOK_SECRET), 'x-razorpay-event-id': 'evt_halt_1' },
    body: haltBody,
  });
  assert.equal(haltRes.statusCode, 200);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').hasSubscription, false);
  assert.equal(db.store.get('GYM#gym-1|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.HALTED);
  assert.equal(db.store.get('USER#user-OWNER|PROFILE').hasSubscription, false);
  assert.equal(db.store.get('USER#user-OWNER|PROFILE').subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.HALTED);
});

test('editing subscriptionStatus directly on GymsTable (ACTIVE, PENDING, EXPIRED, NONE) immediately controls access without touching any other table', async () => {
  process.env.ENFORCE_SAAS_SUBSCRIPTION = 'true';
  try {
    const db = createTransactionalDb([
      ['GYM#gym-1|PROFILE', {
        PK: 'GYM#gym-1',
        SK: 'PROFILE',
        entityType: ENTITY_TYPES.GYM,
        gymId: 'gym-1',
        gymName: 'Iron Forge',
        subscriptionStatus: 'PENDING',
      }],
    ]);

    // PENDING -> blocked with 402 and reported as PENDING in billing overview
    await assert.rejects(
      () => authorizeGymAccess({ docClient: db, userId: 'user-OWNER', gymId: 'gym-1' }),
      (err) => err.statusCode === 402
    );
    const pendingOverview = parseBody(await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }))).data;
    assert.equal(pendingOverview.subscription.status, SAAS_SUBSCRIPTION_STATUS.PENDING);
    assert.equal(pendingOverview.subscription.hasActiveAccess, false);

    // Owner switches subscriptionStatus directly in GymsTable to ACTIVE (even with no expiry date)
    db.store.get('GYM#gym-1|PROFILE').subscriptionStatus = 'ACTIVE';
    const allowed = await authorizeGymAccess({ docClient: db, userId: 'user-OWNER', gymId: 'gym-1' });
    assert.equal(allowed.role, ROLES.OWNER);
    const activeOverview = parseBody(await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }))).data;
    assert.equal(activeOverview.subscription.status, SAAS_SUBSCRIPTION_STATUS.ACTIVE);
    assert.equal(activeOverview.subscription.hasActiveAccess, true);

    // Owner switches subscriptionStatus directly in GymsTable to EXPIRED (or NONE)
    db.store.get('GYM#gym-1|PROFILE').subscriptionStatus = 'EXPIRED';
    await assert.rejects(
      () => authorizeGymAccess({ docClient: db, userId: 'user-OWNER', gymId: 'gym-1' }),
      (err) => err.statusCode === 402
    );
    const expiredOverview = parseBody(await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }))).data;
    assert.equal(expiredOverview.subscription.status, SAAS_SUBSCRIPTION_STATUS.EXPIRED);
    assert.equal(expiredOverview.subscription.hasActiveAccess, false);
  } finally {
    delete process.env.ENFORCE_SAAS_SUBSCRIPTION;
  }
});

test('authorizeGymAccess fetches user membership and gym profile concurrently and enforces 403 before 402', async () => {
  process.env.ENFORCE_SAAS_SUBSCRIPTION = 'true';
  try {
    const startedReads = [];
    let releaseReads;
    const gate = new Promise((resolve) => {
      releaseReads = resolve;
    });

    const concurrentDb = {
      async send(command) {
        if (command?.constructor?.name === 'GetCommand') {
          const key = `${command.input.Key.PK}|${command.input.Key.SK}`;
          startedReads.push(key);
          if (startedReads.length === 2) {
            releaseReads();
          }
          // Wait until both GetCommands are dispatched before resolving either
          await gate;
          if (key === 'USER#user-1|GYM#gym-1') {
            return {
              Item: {
                PK: 'USER#user-1',
                SK: 'GYM#gym-1',
                userId: 'user-1',
                gymId: 'gym-1',
                role: ROLES.OWNER,
                status: 'ACTIVE',
              },
            };
          }
          if (key === 'GYM#gym-1|PROFILE') {
            return {
              Item: {
                PK: 'GYM#gym-1',
                SK: 'PROFILE',
                gymId: 'gym-1',
                subscriptionStatus: 'ACTIVE',
              },
            };
          }
        }
        return {};
      },
    };

    let timeoutId;
    const access = await Promise.race([
      authorizeGymAccess({ docClient: concurrentDb, userId: 'user-1', gymId: 'gym-1' }),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Sequential reads detected')), 250);
      }),
    ]).finally(() => clearTimeout(timeoutId));
    assert.equal(access.role, ROLES.OWNER);
    assert.deepEqual(startedReads.sort(), ['GYM#gym-1|PROFILE', 'USER#user-1|GYM#gym-1']);

    const unauthorizedDb = {
      async send(command) {
        if (command?.constructor?.name === 'GetCommand') {
          const key = `${command.input.Key.PK}|${command.input.Key.SK}`;
          if (key === 'GYM#gym-1|PROFILE') {
            return { Item: { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', subscriptionStatus: 'NONE' } };
          }
          return { Item: undefined };
        }
        return {};
      },
    };
    await assert.rejects(
      () => authorizeGymAccess({ docClient: unauthorizedDb, userId: 'stranger', gymId: 'gym-1' }),
      (err) => err.statusCode === 403
    );
  } finally {
    delete process.env.ENFORCE_SAAS_SUBSCRIPTION;
  }
});

test('getBillingOverview reports TEST vs LIVE gatewayMode without exposing keyId or secrets', async () => {
  clearRazorpayConfigCache();
  const db = createTransactionalDb([
    ['USER#user-OWNER|GYM#gym-1', { PK: 'USER#user-OWNER', SK: 'GYM#gym-1', userId: 'user-OWNER', gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE }],
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', entityType: ENTITY_TYPES.GYM, gymId: 'gym-1', subscriptionStatus: SAAS_SUBSCRIPTION_STATUS.NONE }],
  ]);

  process.env.RAZORPAY_KEY_ID = 'rzp_test_demo123';
  process.env.RAZORPAY_KEY_SECRET = 'sec_demo123';
  try {
    const testOverview = parseBody(await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }))).data;
    assert.equal(testOverview.gatewayConfigured, true);
    assert.equal(testOverview.gatewayMode, 'TEST');
    assert.equal(JSON.stringify(testOverview).includes('rzp_test_demo123'), false);

    clearRazorpayConfigCache();
    process.env.RAZORPAY_KEY_ID = 'rzp_live_demo123';
    const liveOverview = parseBody(await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }))).data;
    assert.equal(liveOverview.gatewayConfigured, true);
    assert.equal(liveOverview.gatewayMode, 'LIVE');

    clearRazorpayConfigCache();
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    const unconfiguredOverview = parseBody(await getBillingHandler({ docClient: db })(authEvent({ role: ROLES.OWNER }))).data;
    assert.equal(unconfiguredOverview.gatewayConfigured, false);
    assert.equal(unconfiguredOverview.gatewayMode, null);
  } finally {
    clearRazorpayConfigCache();
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
  }
});
