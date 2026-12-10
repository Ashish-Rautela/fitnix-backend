import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENTITY_TYPES,
  LEAD_SOURCES,
  LEAD_STATUS,
  ROLES,
  SAAS_PLANS,
  SAAS_SUBSCRIPTION_STATUS,
  STATUS,
} from '../services/_shared/constants/roles.mjs';
import { createHandler as completeOnboardingHandler } from '../services/identityservice/functions/completeOnboarding/index.mjs';
import { createHandler as getCurrentUserHandler } from '../services/identityservice/functions/getCurrentUser/index.mjs';
import { createHandler as createGymHandler } from '../services/gymservice/functions/createGym/index.mjs';
import { createHandler as getGymHandler } from '../services/gymservice/functions/getGym/index.mjs';
import { createHandler as createPlanHandler } from '../services/memberservice/functions/createPlan/index.mjs';
import { createHandler as createMemberHandler } from '../services/memberservice/functions/createMember/index.mjs';
import { createHandler as createStaffHandler } from '../services/staffservice/functions/createStaff/index.mjs';
import { createHandler as manageInvitesHandler } from '../services/staffservice/functions/manageStaffInvites/index.mjs';
import { createHandler as createLeadHandler } from '../services/crmservice/functions/createLead/index.mjs';
import { createHandler as convertLeadHandler } from '../services/crmservice/functions/convertLead/index.mjs';
import { createHandler as setupQrHandler } from '../services/attendanceservice/functions/setupQrAttendance/index.mjs';
import { createHandler as markAttendanceHandler } from '../services/attendanceservice/functions/markAttendance/index.mjs';
import { createHandler as staffAttendanceHandler } from '../services/attendanceservice/functions/staffAttendance/index.mjs';
import { createHandler as getDashboardHandler } from '../services/analyticsservice/functions/getDashboardAnalytics/index.mjs';
import { migrateToDomainTables } from './migrate-to-domain-tables.mjs';

const TABLE_ENV_KEYS = [
  'GYM_CORE_TABLE',
  'USERS_TABLE',
  'GYMS_TABLE',
  'MEMBERS_TABLE',
  'ATTENDANCE_TABLE',
  'STAFF_TABLE',
  'LEADS_TABLE',
  'SAAS_BILLING_TABLE',
  'PLANS_TABLE',
  'COGNITO_CLIENT_ID',
];

function snapshotEnv() {
  return Object.fromEntries(TABLE_ENV_KEYS.map((k) => [k, process.env[k]]));
}

function restoreEnv(prev) {
  for (const key of TABLE_ENV_KEYS) {
    if (prev[key] === undefined) delete process.env[key];
    else process.env[key] = prev[key];
  }
}

function createTableIsolatedDb(initialTables = {}) {
  const tables = new Map();
  for (const [name, entries] of Object.entries(initialTables)) {
    tables.set(name, new Map(entries));
  }

  function getTableStore(tableName) {
    if (!tableName) throw new Error('Missing TableName on DynamoDB command');
    if (!tables.has(tableName)) {
      tables.set(tableName, new Map());
    }
    return tables.get(tableName);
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
      const field = names[m[1].trim()] || m[1].trim();
      const rawVal = m[2].trim();
      if (rawVal in vals) next[field] = structuredClone(vals[rawVal]);
    }
    return next;
  }

  function checkCondition(cur, cond, input) {
    if (!cond) return true;
    const vals = input.ExpressionAttributeValues || {};
    const names = input.ExpressionAttributeNames || {};
    if (cond === 'attribute_not_exists(PK)') return !cur;
    if (cond === 'attribute_exists(PK)') return Boolean(cur);
    if (cond === 'attribute_not_exists(PK) OR onboardingCompleted = :false') {
      return !cur || cur.onboardingCompleted === false;
    }
    if (cond === 'attribute_exists(PK) AND #st <> :converted') {
      return Boolean(cur && cur[names['#st'] || 'status'] !== vals[':converted']);
    }
    if (cond === '#st = :active') {
      return Boolean(cur && cur[names['#st'] || 'status'] === vals[':active']);
    }
    return true;
  }

  function throwConditional() {
    const err = new Error('ConditionalCheckFailedException');
    err.name = 'ConditionalCheckFailedException';
    throw err;
  }

  return {
    tables,
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const store = getTableStore(cmd.input.TableName);
        const { PK, SK } = cmd.input.Key;
        return { Item: structuredClone(store.get(`${PK}|${SK}`)) };
      }

      if (name === 'PutCommand') {
        const store = getTableStore(cmd.input.TableName);
        const item = cmd.input.Item;
        const mapKey = `${item.PK}|${item.SK}`;
        if (!checkCondition(store.get(mapKey), cmd.input.ConditionExpression, cmd.input)) {
          throwConditional();
        }
        store.set(mapKey, structuredClone(item));
        return {};
      }

      if (name === 'UpdateCommand') {
        const store = getTableStore(cmd.input.TableName);
        const { PK, SK } = cmd.input.Key;
        const mapKey = `${PK}|${SK}`;
        const cur = store.get(mapKey);
        if (!checkCondition(cur, cmd.input.ConditionExpression, cmd.input)) {
          throwConditional();
        }
        const next = applyUpdate(cur, cmd.input);
        store.set(mapKey, next);
        return { Attributes: structuredClone(next) };
      }

      if (name === 'DeleteCommand') {
        const store = getTableStore(cmd.input.TableName);
        const { PK, SK } = cmd.input.Key;
        store.delete(`${PK}|${SK}`);
        return {};
      }

      if (name === 'QueryCommand') {
        const store = getTableStore(cmd.input.TableName);
        const vals = cmd.input.ExpressionAttributeValues || {};
        if (cmd.input.IndexName === 'GSI1') {
          const gpk = vals[':pk'] || vals[':gpk'];
          return {
            Items: structuredClone([...store.values()].filter((it) => it.GSI1PK === gpk)),
          };
        }
        const pk = vals[':pk'];
        const prefix = vals[':prefix'] || vals[':skPrefix'];
        const startSk = vals[':startSk'];
        const endSk = vals[':endSk'];
        const items = [...store.values()].filter((it) => {
          if (it.PK !== pk) return false;
          if (prefix && !String(it.SK).startsWith(prefix)) return false;
          if (startSk && endSk && (it.SK < startSk || it.SK > endSk)) return false;
          return true;
        });
        return { Items: structuredClone(items) };
      }

      if (name === 'ScanCommand') {
        const store = tables.get(cmd.input.TableName);
        if (!store) {
          const err = new Error('Requested resource not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        return { Items: structuredClone([...store.values()]) };
      }

      if (name === 'TransactWriteCommand') {
        const items = cmd.input.TransactItems || [];
        const staged = [];
        for (const op of items) {
          if (op.ConditionCheck) {
            const store = getTableStore(op.ConditionCheck.TableName);
            const cur = store.get(`${op.ConditionCheck.Key.PK}|${op.ConditionCheck.Key.SK}`);
            if (!checkCondition(cur, op.ConditionCheck.ConditionExpression, op.ConditionCheck)) {
              throwConditional();
            }
          } else if (op.Put) {
            const store = getTableStore(op.Put.TableName);
            const k = `${op.Put.Item.PK}|${op.Put.Item.SK}`;
            if (!checkCondition(store.get(k), op.Put.ConditionExpression, op.Put)) {
              throwConditional();
            }
            staged.push([store, 'set', k, structuredClone(op.Put.Item)]);
          } else if (op.Update) {
            const store = getTableStore(op.Update.TableName);
            const k = `${op.Update.Key.PK}|${op.Update.Key.SK}`;
            const cur = store.get(k);
            if (!checkCondition(cur, op.Update.ConditionExpression, op.Update)) {
              throwConditional();
            }
            staged.push([store, 'set', k, applyUpdate(cur, op.Update)]);
          } else if (op.Delete) {
            const store = getTableStore(op.Delete.TableName);
            staged.push([store, 'delete', `${op.Delete.Key.PK}|${op.Delete.Key.SK}`]);
          }
        }
        for (const [store, action, key, val] of staged) {
          if (action === 'set') store.set(key, val);
          else store.delete(key);
        }
        return {};
      }

      throw new Error(`Unsupported command: ${name}`);
    },
  };
}

function authEvt({ userId = 'owner-1', email = 'owner@ironforge.in', gymId, leadId, staffId, method = 'POST', body, qs } = {}) {
  return {
    headers: {},
    pathParameters: {
      ...(gymId ? { gymId } : {}),
      ...(leadId ? { leadId } : {}),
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
            email,
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

test('all domain handlers isolate data into Users, Gyms, Members, Attendance, Staff, and Leads tables with GYM_CORE_TABLE unset', async (t) => {
  const saved = snapshotEnv();
  t.after(() => restoreEnv(saved));

  delete process.env.GYM_CORE_TABLE;
  process.env.USERS_TABLE = 'fitnix-test-users';
  process.env.GYMS_TABLE = 'fitnix-test-gyms';
  process.env.MEMBERS_TABLE = 'fitnix-test-members';
  process.env.ATTENDANCE_TABLE = 'fitnix-test-attendance';
  process.env.STAFF_TABLE = 'fitnix-test-staff';
  process.env.LEADS_TABLE = 'fitnix-test-leads';
  process.env.SAAS_BILLING_TABLE = 'fitnix-test-saas-billing';
  process.env.PLANS_TABLE = 'fitnix-test-plans';
  process.env.COGNITO_CLIENT_ID = 'test-client-id';

  const db = createTableIsolatedDb();

  // 1. Onboarding writes user+link ONLY to Users table, gym+gymUser+settings ONLY to Gyms table
  const onboardRes = await completeOnboardingHandler({ docClient: db, generateId: () => 'gym-iron' })(
    authEvt({
      body: {
        gymName: 'iron forge',
        gymLocation: { city: 'Bengaluru', state: 'KA' },
        currency: 'INR',
      },
    })
  );
  assert.equal(onboardRes.statusCode, 201);
  const onboardData = JSON.parse(onboardRes.body).data;
  assert.equal(onboardData.user.hasSubscription, false);
  assert.equal(onboardData.user.subscriptionStatus, SAAS_SUBSCRIPTION_STATUS.NONE);
  assert.ok(db.tables.get('fitnix-test-users').has('USER#owner-1|PROFILE'));
  assert.ok(db.tables.get('fitnix-test-users').has('USER#owner-1|GYM#gym-iron'));
  assert.ok(db.tables.get('fitnix-test-gyms').has('GYM#gym-iron|PROFILE'));
  assert.ok(db.tables.get('fitnix-test-gyms').has('GYM#gym-iron|SETTINGS'));
  assert.ok(db.tables.get('fitnix-test-gyms').has('GYM#gym-iron|USER#owner-1'));
  assert.equal(db.tables.get('fitnix-test-users').has('GYM#gym-iron|PROFILE'), false);
  assert.equal(db.tables.get('fitnix-test-gyms').has('USER#owner-1|PROFILE'), false);

  // Additional branch also splits cleanly + getCurrentUser / getGym return expected fields
  const branchRes = await createGymHandler({ docClient: db, generateId: () => 'gym-2' })(
    authEvt({ body: { gymName: 'Iron South', gymLocation: { city: 'Pune' } } })
  );
  assert.equal(branchRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-gyms').has('GYM#gym-2|PROFILE'));
  assert.ok(db.tables.get('fitnix-test-users').has('USER#owner-1|GYM#gym-2'));

  const meRes = await getCurrentUserHandler({ docClient: db })(authEvt({ method: 'GET' }));
  assert.equal(meRes.statusCode, 200);
  assert.equal(JSON.parse(meRes.body).data.gyms.length, 2);

  const getGymRes = await getGymHandler({ docClient: db })(authEvt({ gymId: 'gym-iron', method: 'GET' }));
  assert.equal(getGymRes.statusCode, 200);
  assert.equal(JSON.parse(getGymRes.body).data.gym.hasSubscription, false);

  // 2. Plan + Member -> Members table
  const planRes = await createPlanHandler({ docClient: db, generateId: () => 'plan-1' })(
    authEvt({
      gymId: 'gym-iron',
      body: { name: 'Monthly', durationDays: 30, price: 1500, currency: 'INR' },
    })
  );
  assert.equal(planRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-members').has('GYM#gym-iron|PLAN#plan-1'));

  const memRes = await createMemberHandler({ docClient: db, generateId: () => 'mem-1' })(
    authEvt({
      gymId: 'gym-iron',
      body: { fullName: 'Rohan Sharma', phone: '9876543210', planId: 'plan-1' },
    })
  );
  assert.equal(memRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-members').has('GYM#gym-iron|MEMBER#mem-1'));
  assert.equal(db.tables.get('fitnix-test-gyms').has('GYM#gym-iron|MEMBER#mem-1'), false);

  // 3. Staff + Invite accept -> Staff, Users, Gyms
  const staffRes = await createStaffHandler({ docClient: db, generateId: () => 'st-1' })(
    authEvt({
      gymId: 'gym-iron',
      body: { fullName: 'Coach Vikram', phone: '9811122233', email: 'vikram@ironforge.in', role: ROLES.TRAINER },
    })
  );
  assert.equal(staffRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-staff').has('GYM#gym-iron|STAFF#st-1'));
  assert.ok(db.tables.get('fitnix-test-staff').has('GYM#gym-iron|STAFF_INVITE#vikram@ironforge.in'));

  const invAcceptRes = await manageInvitesHandler({ docClient: db })(
    authEvt({ userId: 'vikram-1', email: 'vikram@ironforge.in', gymId: 'gym-iron', method: 'POST' })
  );
  assert.equal(invAcceptRes.statusCode, 200);
  assert.ok(db.tables.get('fitnix-test-users').has('USER#vikram-1|GYM#gym-iron'));
  assert.ok(db.tables.get('fitnix-test-gyms').has('GYM#gym-iron|USER#vikram-1'));

  // 4. Leads + Lead convert -> Leads + Members
  const leadRes = await createLeadHandler({ docClient: db, generateId: () => 'lead-1' })(
    authEvt({
      gymId: 'gym-iron',
      body: { fullName: 'Aditi Verma', phone: '9822233344', source: LEAD_SOURCES.WALK_IN },
    })
  );
  assert.equal(leadRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-leads').has('GYM#gym-iron|LEAD#lead-1'));

  const convRes = await convertLeadHandler({ docClient: db, generateId: () => 'mem-conv-1' })(
    authEvt({ gymId: 'gym-iron', leadId: 'lead-1', body: {} })
  );
  assert.equal(convRes.statusCode, 201);
  assert.equal(db.tables.get('fitnix-test-leads').get('GYM#gym-iron|LEAD#lead-1').status, LEAD_STATUS.CONVERTED);
  assert.ok(db.tables.get('fitnix-test-members').has('GYM#gym-iron|MEMBER#mem-conv-1'));

  // 5. Attendance (QR + Member + Staff) -> Attendance table
  const qrRes = await setupQrHandler({ docClient: db, generateSecret: () => 'qr-sec-123' })(
    authEvt({ gymId: 'gym-iron', method: 'PUT', body: { enabled: true } })
  );
  assert.equal(qrRes.statusCode, 200);
  assert.ok(db.tables.get('fitnix-test-attendance').has('GYM#gym-iron|ATTENDANCE_QR'));

  const checkInRes = await markAttendanceHandler({ docClient: db, generateId: () => 'chk-1' })(
    authEvt({ gymId: 'gym-iron', body: { memberId: 'mem-1', date: '2026-12-10' } })
  );
  assert.equal(checkInRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-attendance').has('GYM#gym-iron|ATTENDANCE#2026-12-10#mem-1'));

  const staffChkRes = await staffAttendanceHandler({ docClient: db, generateId: () => 'schk-1' })(
    authEvt({ gymId: 'gym-iron', body: { staffId: 'st-1', date: '2026-12-10' } })
  );
  assert.equal(staffChkRes.statusCode, 201);
  assert.ok(db.tables.get('fitnix-test-attendance').has('GYM#gym-iron|STAFF_ATTENDANCE#2026-12-10#st-1'));

  // 6. Analytics aggregates cleanly across Members, Attendance, Staff, Leads
  const dashRes = await getDashboardHandler({
    docClient: db,
    getNow: () => new Date('2026-12-10T10:00:00.000Z'),
  })(authEvt({ gymId: 'gym-iron', method: 'GET', qs: { days: '30' } }));
  assert.equal(dashRes.statusCode, 200);
  const dash = JSON.parse(dashRes.body).data;
  assert.equal(dash.summary.totalMembers, 2);
  assert.equal(dash.summary.todayCheckIns, 1);
  assert.equal(dash.staff.totalStaff, 1);
  assert.equal(dash.crm.totalLeads, 1);
});

test('migrateToDomainTables copies legacy gym-core items into 6 domain tables idempotently and syncs subscription status', async () => {
  const db = createTableIsolatedDb({
    'legacy-gym-core': [
      ['USER#u-1|PROFILE', { PK: 'USER#u-1', SK: 'PROFILE', entityType: ENTITY_TYPES.USER, userId: 'u-1', email: 'a@b.in', onboardingCompleted: true }],
      ['USER#u-1|GYM#g-1', { PK: 'USER#u-1', SK: 'GYM#g-1', entityType: ENTITY_TYPES.USER_GYM, userId: 'u-1', gymId: 'g-1', gymName: 'iron forge', role: ROLES.OWNER, status: STATUS.ACTIVE }],
      ['GYM#g-1|PROFILE', { PK: 'GYM#g-1', SK: 'PROFILE', entityType: ENTITY_TYPES.GYM, gymId: 'g-1', gymName: 'iron forge', ownerId: 'u-1', status: STATUS.ACTIVE }],
      ['GYM#g-1|SETTINGS', { PK: 'GYM#g-1', SK: 'SETTINGS', entityType: ENTITY_TYPES.GYM_SETTINGS, gymId: 'g-1', currency: 'INR' }],
      ['GYM#g-1|USER#u-1', { PK: 'GYM#g-1', SK: 'USER#u-1', entityType: ENTITY_TYPES.GYM_USER, gymId: 'g-1', userId: 'u-1', role: ROLES.OWNER, status: STATUS.ACTIVE }],
      ['GYM#g-1|MEMBER#m-1', { PK: 'GYM#g-1', SK: 'MEMBER#m-1', entityType: ENTITY_TYPES.MEMBER, gymId: 'g-1', memberId: 'm-1', fullName: 'Rohan' }],
      ['GYM#g-1|PLAN#p-1', { PK: 'GYM#g-1', SK: 'PLAN#p-1', entityType: ENTITY_TYPES.PLAN, gymId: 'g-1', planId: 'p-1', name: 'Monthly' }],
      ['GYM#g-1|ATTENDANCE#2026-12-10#m-1', { PK: 'GYM#g-1', SK: 'ATTENDANCE#2026-12-10#m-1', entityType: ENTITY_TYPES.ATTENDANCE, gymId: 'g-1', memberId: 'm-1', date: '2026-12-10' }],
      ['GYM#g-1|STAFF#s-1', { PK: 'GYM#g-1', SK: 'STAFF#s-1', entityType: ENTITY_TYPES.STAFF, gymId: 'g-1', staffId: 's-1', fullName: 'Vikram' }],
      ['GYM#g-1|LEAD#l-1', { PK: 'GYM#g-1', SK: 'LEAD#l-1', entityType: ENTITY_TYPES.LEAD, gymId: 'g-1', leadId: 'l-1', fullName: 'Aditi' }],
    ],
    'mig-saas-billing': [
      [
        'GYM#g-1|SUBSCRIPTION',
        {
          PK: 'GYM#g-1',
          SK: 'SUBSCRIPTION',
          entityType: ENTITY_TYPES.SAAS_SUBSCRIPTION,
          gymId: 'g-1',
          planCode: SAAS_PLANS.BASIC,
          planName: 'Basic',
          status: SAAS_SUBSCRIPTION_STATUS.ACTIVE,
          currentPeriodStart: '2026-12-01T00:00:00.000Z',
          currentPeriodEnd: '2099-01-01T00:00:00.000Z',
          activatedByUserId: 'u-1',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    ],
  });

  const tables = {
    gymCore: 'legacy-gym-core',
    users: 'mig-users',
    gyms: 'mig-gyms',
    members: 'mig-members',
    attendance: 'mig-attendance',
    staff: 'mig-staff',
    leads: 'mig-leads',
    saasBilling: 'mig-saas-billing',
  };

  const silentLogger = { log: () => {} };
  const firstRun = await migrateToDomainTables({
    docClient: db,
    tables,
    now: new Date('2026-12-10T00:00:00.000Z'),
    logger: silentLogger,
  });

  assert.equal(firstRun.scannedCore, 10);
  assert.deepEqual(firstRun.copied, {
    users: 2,
    gyms: 3,
    members: 2,
    attendance: 1,
    staff: 1,
    leads: 1,
  });
  assert.equal(firstRun.subscriptionsSynced, 1);

  assert.equal(db.tables.get('mig-gyms').get('GYM#g-1|PROFILE').hasSubscription, true);
  assert.equal(db.tables.get('mig-gyms').get('GYM#g-1|PROFILE').subscriptionStatus, 'ACTIVE');
  assert.equal(db.tables.get('mig-gyms').get('GYM#g-1|PROFILE').subscriptionPlanCode, 'BASIC');
  assert.equal(db.tables.get('mig-gyms').get('GYM#g-1|PROFILE').subscriptionExpiresAt, '2099-01-01T00:00:00.000Z');
  assert.equal(db.tables.get('mig-users').get('USER#u-1|PROFILE').hasSubscription, true);
  assert.equal(db.tables.get('mig-users').get('USER#u-1|PROFILE').subscriptionPlanCode, 'BASIC');

  // Re-run must be 100% idempotent and never overwrite existing records
  db.tables.get('mig-gyms').get('GYM#g-1|PROFILE').gymName = 'iron forge updated';
  const secondRun = await migrateToDomainTables({
    docClient: db,
    tables,
    now: new Date('2026-12-10T00:00:00.000Z'),
    logger: silentLogger,
  });
  assert.equal(secondRun.alreadyExists, 10);
  assert.deepEqual(secondRun.copied, {
    users: 0,
    gyms: 0,
    members: 0,
    attendance: 0,
    staff: 0,
    leads: 0,
  });
  assert.equal(db.tables.get('mig-gyms').get('GYM#g-1|PROFILE').gymName, 'iron forge updated');
});
