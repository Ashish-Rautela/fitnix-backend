import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { createHandler as createStaffHandler } from '../../services/staffservice/functions/createStaff/index.mjs';
import { createHandler as importStaffHandler } from '../../services/staffservice/functions/importStaff/index.mjs';
import { createHandler as listStaffHandler } from '../../services/staffservice/functions/listStaff/index.mjs';
import { createHandler as getStaffHandler } from '../../services/staffservice/functions/getStaff/index.mjs';
import { createHandler as updateStaffHandler } from '../../services/staffservice/functions/updateStaff/index.mjs';
import { createHandler as deleteStaffHandler } from '../../services/staffservice/functions/deleteStaff/index.mjs';
import { createHandler as manageInvitesHandler } from '../../services/staffservice/functions/manageStaffInvites/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAFF_DIR = join(BACKEND_ROOT, 'services', 'staffservice');

function parseBody(res) {
  return JSON.parse(res.body);
}

function authEvent({ userId = 'owner-1', email, gymId, staffId, method = 'GET', body, qs } = {}) {
  return {
    headers: {},
    pathParameters: {
      ...(gymId ? { gymId } : {}),
      ...(staffId ? { staffId } : {}),
    },
    queryStringParameters: qs,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: userId,
            ...(email ? { email } : {}),
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

test('createStaff, invite listing/acceptance, listStaff salary masking, updateStaff, and deleteStaff end-to-end', async () => {
  const store = new Map([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Fitnix Core', ownerId: 'owner-1', status: STATUS.ACTIVE }],
    ['USER#owner-1|GYM#gym-1', { PK: 'USER#owner-1', SK: 'GYM#gym-1', userId: 'owner-1', gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE }],
    ['USER#admin-1|GYM#gym-1', { PK: 'USER#admin-1', SK: 'GYM#gym-1', userId: 'admin-1', gymId: 'gym-1', role: ROLES.ADMIN, status: STATUS.ACTIVE }],
  ]);

  let seq = 0;
  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        return { Item: store.get(`${PK}|${SK}`) };
      }
      if (name === 'PutCommand') {
        const item = cmd.input.Item;
        store.set(`${item.PK}|${item.SK}`, item);
        return {};
      }
      if (name === 'UpdateCommand') {
        const { PK, SK } = cmd.input.Key;
        const cur = store.get(`${PK}|${SK}`);
        if (!cur && cmd.input.ConditionExpression === 'attribute_exists(PK)') {
          const err = new Error('Missing');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        const names = cmd.input.ExpressionAttributeNames || {};
        const vals = cmd.input.ExpressionAttributeValues || {};
        const next = { ...(cur || { PK, SK }) };
        for (const [k, field] of Object.entries(names)) {
          const vKey = k.startsWith('#f') ? k.replace('#f', ':v') : `:${field}`;
          next[field] = vals[vKey];
        }
        store.set(`${PK}|${SK}`, next);
        return { Attributes: next };
      }
      if (name === 'QueryCommand') {
        if (cmd.input.IndexName === 'GSI1') {
          const pk = cmd.input.ExpressionAttributeValues[':pk'];
          return {
            Items: [...store.values()].filter((it) => it.GSI1PK === pk),
          };
        }
        const pk = cmd.input.ExpressionAttributeValues[':pk'];
        const prefix = cmd.input.ExpressionAttributeValues[':prefix'];
        return {
          Items: [...store.values()].filter(
            (it) => it.PK === pk && typeof it.SK === 'string' && it.SK.startsWith(prefix)
          ),
        };
      }
      if (name === 'TransactWriteCommand') {
        for (const t of cmd.input.TransactItems) {
          if (t.Put) {
            const k = `${t.Put.Item.PK}|${t.Put.Item.SK}`;
            if (t.Put.ConditionExpression === 'attribute_not_exists(PK)' && store.has(k)) {
              const err = new Error('Tx fail');
              err.name = 'TransactionCanceledException';
              err.CancellationReasons = [{ Code: 'ConditionalCheckFailed' }];
              throw err;
            }
            store.set(k, t.Put.Item);
          }
          if (t.Update) {
            const k = `${t.Update.Key.PK}|${t.Update.Key.SK}`;
            const cur = store.get(k) || { ...t.Update.Key };
            const names = t.Update.ExpressionAttributeNames || {};
            const vals = t.Update.ExpressionAttributeValues || {};
            for (const [nKey, field] of Object.entries(names)) {
              const vKey = nKey.startsWith('#f') ? nKey.replace('#f', ':v') : `:${field}`;
              cur[field] = vals[vKey];
            }
            if (vals[':uid']) cur.linkedUserId = vals[':uid'];
            if (vals[':linked']) cur.inviteStatus = vals[':linked'];
            if (vals[':archived']) cur.status = vals[':archived'];
            if (vals[':updatedAt']) cur.updatedAt = vals[':updatedAt'];
            store.set(k, cur);
          }
          if (t.Delete) {
            store.delete(`${t.Delete.Key.PK}|${t.Delete.Key.SK}`);
          }
        }
        return {};
      }
      return {};
    },
  };

  // Admin cannot create ADMIN
  const adminEscalate = await createStaffHandler({ docClient: db, generateId: () => `st-${++seq}` })(
    authEvent({
      userId: 'admin-1',
      gymId: 'gym-1',
      method: 'POST',
      body: { fullName: 'Eve', phone: '+91 9876543211', role: ROLES.ADMIN, email: 'eve@fitnix.com' },
    })
  );
  assert.equal(adminEscalate.statusCode, 403);

  // Owner creates trainer with invite
  const createRes = await createStaffHandler({ docClient: db, generateId: () => 'staff-1' })(
    authEvent({
      userId: 'owner-1',
      gymId: 'gym-1',
      method: 'POST',
      body: {
        fullName: 'Coach Kabir',
        phone: '+91 9811122233',
        email: 'kabir@fitnix.com',
        role: ROLES.TRAINER,
        specialization: 'CrossFit',
        salary: 45000,
      },
    })
  );
  assert.equal(createRes.statusCode, 201);
  assert.equal(parseBody(createRes).data.staff.inviteStatus, 'PENDING');
  assert.equal(parseBody(createRes).data.invite.email, 'kabir@fitnix.com');

  // Kabir lists and accepts his invite
  const listInvRes = await manageInvitesHandler({ docClient: db })(
    authEvent({ userId: 'kabir-uid', email: 'kabir@fitnix.com', method: 'GET' })
  );
  assert.equal(listInvRes.statusCode, 200);
  assert.equal(parseBody(listInvRes).data.count, 1);

  const acceptRes = await manageInvitesHandler({ docClient: db })(
    authEvent({ userId: 'kabir-uid', email: 'kabir@fitnix.com', gymId: 'gym-1', method: 'POST' })
  );
  assert.equal(acceptRes.statusCode, 200);
  assert.equal(parseBody(acceptRes).data.membership.role, ROLES.TRAINER);
  assert.equal(store.get('GYM#gym-1|STAFF#staff-1').linkedUserId, 'kabir-uid');
  assert.equal(store.get('USER#kabir-uid|PROFILE').onboardingCompleted, true);

  // Kabir can list/get staff, but salary is masked as null; owner sees salary
  const kabirListRes = await listStaffHandler({ docClient: db })(
    authEvent({ userId: 'kabir-uid', gymId: 'gym-1', method: 'GET' })
  );
  assert.equal(kabirListRes.statusCode, 200);
  assert.equal(parseBody(kabirListRes).data.staff[0].salary, null);

  const ownerGetRes = await getStaffHandler({ docClient: db })(
    authEvent({ userId: 'owner-1', gymId: 'gym-1', staffId: 'staff-1', method: 'GET' })
  );
  assert.equal(ownerGetRes.statusCode, 200);
  assert.equal(parseBody(ownerGetRes).data.staff.salary, 45000);

  // Owner promotes Kabir to MANAGER -> linked USER_GYM & GYM_USER updated
  const updateRes = await updateStaffHandler({ docClient: db })(
    authEvent({
      userId: 'owner-1',
      gymId: 'gym-1',
      staffId: 'staff-1',
      method: 'PATCH',
      body: { role: ROLES.MANAGER, specialization: 'Head Coach' },
    })
  );
  assert.equal(updateRes.statusCode, 200);
  assert.equal(parseBody(updateRes).data.staff.role, ROLES.MANAGER);
  assert.equal(store.get('USER#kabir-uid|GYM#gym-1').role, ROLES.MANAGER);
  assert.equal(store.get('GYM#gym-1|USER#kabir-uid').role, ROLES.MANAGER);

  // Delete revokes access immediately
  const delRes = await deleteStaffHandler({ docClient: db })(
    authEvent({ userId: 'owner-1', gymId: 'gym-1', staffId: 'staff-1', method: 'DELETE' })
  );
  assert.equal(delRes.statusCode, 200);
  assert.equal(parseBody(delRes).data.staff.status, STATUS.ARCHIVED);
  assert.equal(store.has('USER#kabir-uid|GYM#gym-1'), false);
  assert.equal(store.has('GYM#gym-1|USER#kabir-uid'), false);
});

test('staffservice template.yaml has valid SAM structure and no forbidden folders', () => {
  const tpl = readFileSync(join(STAFF_DIR, 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);
  assert.match(tpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);

  const handlers = [...tpl.matchAll(/Handler:\s*(staffservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 7);
  const routeCount = [...tpl.matchAll(/Type:\s*AWS::ApiGatewayV2::Route\b/g)].length;
  assert.equal(routeCount, 8);

  for (const [, ref] of handlers) {
    const fileRel = ref.replace(/^staffservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(existsSync(join(STAFF_DIR, fileRel)), `Missing handler file: ${fileRel}`);
  }
  for (const forbidden of ['domain', 'repositories', 'schemas', 'services', 'controllers', 'tests']) {
    assert.equal(existsSync(join(STAFF_DIR, forbidden)), false, `Forbidden folder: ${forbidden}`);
  }
});

test('importStaff validates role escalation, deduplicates phones/invites, and stores valid records atomically', async () => {
  const store = new Map([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Deadlift Core', status: STATUS.ACTIVE }],
    ['USER#owner-1|GYM#gym-1', { PK: 'USER#owner-1', SK: 'GYM#gym-1', userId: 'owner-1', gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE }],
    ['USER#admin-1|GYM#gym-1', { PK: 'USER#admin-1', SK: 'GYM#gym-1', userId: 'admin-1', gymId: 'gym-1', role: ROLES.ADMIN, status: STATUS.ACTIVE }],
    ['USER#mgr-1|GYM#gym-1', { PK: 'USER#mgr-1', SK: 'GYM#gym-1', userId: 'mgr-1', gymId: 'gym-1', role: ROLES.MANAGER, status: STATUS.ACTIVE }],
    ['GYM#gym-1|STAFF_INVITE#existing@fitnix.com', { PK: 'GYM#gym-1', SK: 'STAFF_INVITE#existing@fitnix.com', entityType: 'STAFF_INVITE', email: 'existing@fitnix.com', status: 'PENDING' }],
  ]);

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        return { Item: store.get(`${cmd.input.Key.PK}|${cmd.input.Key.SK}`) };
      }
      if (name === 'QueryCommand') {
        const prefix = cmd.input.ExpressionAttributeValues[':prefix'];
        return {
          Items: [...store.values()].filter((it) => it.PK === 'GYM#gym-1' && it.SK?.startsWith(prefix)),
        };
      }
      if (name === 'PutCommand') {
        store.set(`${cmd.input.Item.PK}|${cmd.input.Item.SK}`, cmd.input.Item);
        return {};
      }
      if (name === 'TransactWriteCommand') {
        for (const t of cmd.input.TransactItems) {
          if (t.Put) store.set(`${t.Put.Item.PK}|${t.Put.Item.SK}`, t.Put.Item);
        }
        return {};
      }
      return {};
    },
  };

  let seq = 0;
  const handler = importStaffHandler({ docClient: db, generateId: () => `st-${++seq}` });

  const mgrRes = await handler(
    authEvent({
      userId: 'mgr-1',
      gymId: 'gym-1',
      method: 'POST',
      body: { staff: [{ fullName: 'Coach Raj', phone: '9876543210', role: 'TRAINER', grantAccess: false }] },
    })
  );
  assert.equal(mgrRes.statusCode, 403);

  const adminRes = await handler(
    authEvent({
      userId: 'admin-1',
      gymId: 'gym-1',
      method: 'POST',
      body: {
        skipDuplicates: true,
        staff: [
          { rowIndex: 2, fullName: 'Admin Escalate', phone: '9800000001', role: 'ADMIN', email: 'a@fitnix.com' },
          { rowIndex: 3, fullName: 'Coach Arjun', phone: '9800000002', role: 'TRAINER', email: 'arjun@fitnix.com', salary: 30000 },
          { rowIndex: 4, fullName: 'Existing Invite', phone: '9800000003', role: 'STAFF', email: 'existing@fitnix.com' },
          { rowIndex: 5, fullName: 'Front Desk Maya', phone: '9800000004', role: 'STAFF', grantAccess: false },
          { rowIndex: 6, fullName: 'Dup Phone', phone: '9800000002', role: 'STAFF', grantAccess: false },
        ],
      },
    })
  );
  assert.equal(adminRes.statusCode, 200);
  const summary = parseBody(adminRes).data;
  assert.equal(summary.createdCount, 2);
  assert.equal(summary.skippedCount, 2);
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.errors[0].rowIndex, 2);
  assert.equal(store.get('GYM#gym-1|STAFF_INVITE#arjun@fitnix.com')?.staffId, 'st-1');
  assert.equal(summary.staff[1].inviteStatus, 'DIRECTORY_ONLY');
});
