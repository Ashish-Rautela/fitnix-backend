import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, STATUS, MEMBERSHIP_STATUS } from '../../services/_shared/constants/roles.mjs';
import { createHandler as createMemberHandler } from '../../services/memberservice/functions/createMember/index.mjs';
import { createHandler as importMembersHandler } from '../../services/memberservice/functions/importMembers/index.mjs';
import { createHandler as listMembersHandler } from '../../services/memberservice/functions/listMembers/index.mjs';
import { createHandler as getMemberHandler } from '../../services/memberservice/functions/getMember/index.mjs';
import { createHandler as updateMemberHandler } from '../../services/memberservice/functions/updateMember/index.mjs';
import { createHandler as deleteMemberHandler } from '../../services/memberservice/functions/deleteMember/index.mjs';
import { createHandler as assignPlanHandler } from '../../services/memberservice/functions/assignMembershipPlan/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

function makeEvent({
  userId = 'user-1',
  gymId = 'gym-1',
  memberId,
  body,
  queryStringParameters,
  withAuth = true,
} = {}) {
  return {
    headers: {},
    pathParameters: {
      ...(gymId ? { gymId } : {}),
      ...(memberId ? { memberId } : {}),
    },
    queryStringParameters,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: withAuth
      ? {
          authorizer: {
            jwt: {
              claims: {
                sub: userId,
                aud: 'test-client-id',
                exp: Math.floor(Date.now() / 1000) + 3600,
              },
            },
          },
        }
      : {},
  };
}

function parseBody(res) {
  return JSON.parse(res.body);
}

test('createMember validates auth, gym access, creates member without plan or with plan transactionally', async () => {
  const sent = [];
  const db = {
    send: async (cmd) => {
      sent.push(cmd);
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#user-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.STAFF, status: STATUS.ACTIVE } };
        }
        if (PK === 'GYM#gym-1' && SK === 'PLAN#plan-monthly') {
          return {
            Item: {
              planId: 'plan-monthly',
              name: 'Monthly Gold',
              durationDays: 30,
              price: 49.99,
              currency: 'USD',
              status: STATUS.ACTIVE,
            },
          };
        }
        return { Item: undefined };
      }
      return {};
    },
  };

  let idSeq = 0;
  const handler = createMemberHandler({
    docClient: db,
    generateId: () => `id-${++idSeq}`,
  });

  // Unauthenticated -> 401
  const noAuthRes = await handler(
    makeEvent({ withAuth: false, body: { fullName: 'Aarav', phone: '+919876543210' } })
  );
  assert.equal(noAuthRes.statusCode, 401);

  // Without plan -> PutCommand
  const basicRes = await handler(
    makeEvent({
      body: {
        fullName: '  Aarav   Sharma ',
        phone: '+91 9876543210',
        email: 'AARAV@EXAMPLE.COM',
        gender: 'male',
      },
    })
  );
  assert.equal(basicRes.statusCode, 201);
  const basicBody = parseBody(basicRes);
  assert.equal(basicBody.data.member.fullName, 'Aarav Sharma');
  assert.equal(basicBody.data.member.email, 'aarav@example.com');
  assert.equal(basicBody.data.member.gender, 'MALE');
  assert.equal(basicBody.data.member.membershipStatus, MEMBERSHIP_STATUS.NONE);
  assert.ok(sent.some((c) => c.constructor.name === 'PutCommand'));

  // With plan -> TransactWriteCommand
  const todayIso = new Date().toISOString().slice(0, 10);
  const expectedEnd = new Date(`${todayIso}T00:00:00.000Z`);
  expectedEnd.setUTCDate(expectedEnd.getUTCDate() + 30);
  const expectedEndIso = expectedEnd.toISOString().slice(0, 10);

  const withPlanRes = await handler(
    makeEvent({
      body: {
        fullName: 'Priya Nair',
        phone: '9876543211',
        planId: 'plan-monthly',
        startDate: todayIso,
      },
    })
  );
  assert.equal(withPlanRes.statusCode, 201);
  const planBody = parseBody(withPlanRes);
  assert.equal(planBody.data.member.membershipStatus, MEMBERSHIP_STATUS.ACTIVE);
  assert.equal(planBody.data.member.membershipStartDate, todayIso);
  assert.equal(planBody.data.member.membershipEndDate, expectedEndIso);
  const tx = sent.find((c) => c.constructor.name === 'TransactWriteCommand');
  assert.ok(tx);
  assert.equal(tx.input.TransactItems.length, 3);
});

test('RBAC enforces TRAINER read-only, STAFF non-delete, and cross-gym denial', async () => {
  const dbWithRole = (role) => ({
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#user-1' && SK === 'GYM#gym-1') {
          return role ? { Item: { gymId: 'gym-1', role, status: STATUS.ACTIVE } } : { Item: undefined };
        }
      }
      return { Items: [] };
    },
  });

  // Trainer can list members
  const trainerList = await listMembersHandler({ docClient: dbWithRole(ROLES.TRAINER) })(
    makeEvent()
  );
  assert.equal(trainerList.statusCode, 200);

  // Trainer cannot create or update members
  const trainerCreate = await createMemberHandler({ docClient: dbWithRole(ROLES.TRAINER) })(
    makeEvent({ body: { fullName: 'Test User', phone: '9876543210' } })
  );
  assert.equal(trainerCreate.statusCode, 403);
  assert.equal(parseBody(trainerCreate).code, 'FORBIDDEN');

  // Staff cannot delete/archive members
  const staffDelete = await deleteMemberHandler({ docClient: dbWithRole(ROLES.STAFF) })(
    makeEvent({ memberId: 'mem-1' })
  );
  assert.equal(staffDelete.statusCode, 403);
  assert.equal(parseBody(staffDelete).code, 'FORBIDDEN');

  // User without gym membership gets GYM_ACCESS_DENIED
  const outsiderGet = await getMemberHandler({ docClient: dbWithRole(null) })(
    makeEvent({ memberId: 'mem-1' })
  );
  assert.equal(outsiderGet.statusCode, 403);
  assert.equal(parseBody(outsiderGet).code, 'GYM_ACCESS_DENIED');
});

test('listMembers filters archived by default, detects expired plans, and supports search', async () => {
  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        return { Item: { gymId: 'gym-1', role: ROLES.MANAGER, status: STATUS.ACTIVE } };
      }
      return {
        Items: [
          {
            memberId: 'm1',
            gymId: 'gym-1',
            fullName: 'Rohan Mehta',
            phone: '9990001111',
            status: STATUS.ACTIVE,
            membershipStatus: MEMBERSHIP_STATUS.ACTIVE,
            membershipEndDate: '2020-01-01', // expired dynamically
          },
          {
            memberId: 'm2',
            gymId: 'gym-1',
            fullName: 'Archived Member',
            phone: '9990002222',
            status: STATUS.ARCHIVED,
            membershipStatus: MEMBERSHIP_STATUS.NONE,
          },
        ],
      };
    },
  };

  const handler = listMembersHandler({ docClient: db });
  const res = await handler(makeEvent({ queryStringParameters: { search: 'rohan' } }));
  assert.equal(res.statusCode, 200);
  const body = parseBody(res);
  assert.equal(body.data.count, 1);
  assert.equal(body.data.members[0].memberId, 'm1');
  assert.equal(body.data.members[0].membershipStatus, MEMBERSHIP_STATUS.EXPIRED);
});

test('updateMember and deleteMember validate existence, archived lock, and soft archive', async () => {
  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#user-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
        }
        if (SK === 'MEMBER#archived-1') {
          return { Item: { memberId: 'archived-1', gymId: 'gym-1', status: STATUS.ARCHIVED } };
        }
        if (SK === 'MEMBER#active-1') {
          return { Item: { memberId: 'active-1', gymId: 'gym-1', fullName: 'Old', phone: '9876543210', status: STATUS.ACTIVE } };
        }
        return { Item: undefined };
      }
      if (name === 'UpdateCommand') {
        if (cmd.input.Key.SK === 'MEMBER#missing-1') {
          const err = new Error('Conditional check failed');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        return {
          Attributes: {
            memberId: 'active-1',
            gymId: 'gym-1',
            fullName: 'Updated Name',
            phone: '9876543210',
            status: STATUS.ACTIVE,
          },
        };
      }
      return {};
    },
  };

  const upd = updateMemberHandler({ docClient: db });
  const archivedRes = await upd(makeEvent({ memberId: 'archived-1', body: { fullName: 'New' } }));
  assert.equal(archivedRes.statusCode, 409);
  assert.equal(parseBody(archivedRes).code, 'MEMBER_ARCHIVED');

  const okUpdRes = await upd(makeEvent({ memberId: 'active-1', body: { fullName: 'Updated Name' } }));
  assert.equal(okUpdRes.statusCode, 200);
  assert.equal(parseBody(okUpdRes).data.member.fullName, 'Updated Name');

  const del = deleteMemberHandler({ docClient: db });
  const missingDel = await del(makeEvent({ memberId: 'missing-1' }));
  assert.equal(missingDel.statusCode, 404);
  assert.equal(parseBody(missingDel).code, 'MEMBER_NOT_FOUND');

  const okDel = await del(makeEvent({ memberId: 'active-1' }));
  assert.equal(okDel.statusCode, 200);
  assert.equal(parseBody(okDel).data.status, STATUS.ARCHIVED);
});

test('assignMembershipPlan validates inactive plans, archived members, and executes 3-item transaction', async () => {
  const sent = [];
  const db = {
    send: async (cmd) => {
      sent.push(cmd);
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#user-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.ADMIN, status: STATUS.ACTIVE } };
        }
        if (SK === 'MEMBER#mem-1') {
          return { Item: { memberId: 'mem-1', gymId: 'gym-1', fullName: 'Kiran', phone: '9876543210', status: STATUS.ACTIVE } };
        }
        if (SK === 'PLAN#inactive-plan') {
          return { Item: { planId: 'inactive-plan', status: STATUS.INACTIVE, durationDays: 30, price: 20 } };
        }
        if (SK === 'PLAN#annual') {
          return { Item: { planId: 'annual', name: 'Annual Pro', durationDays: 365, price: 499, currency: 'INR', status: STATUS.ACTIVE } };
        }
      }
      return {};
    },
  };

  const handler = assignPlanHandler({ docClient: db, generateId: () => 'assign-1' });

  const inactiveRes = await handler(
    makeEvent({ memberId: 'mem-1', body: { planId: 'inactive-plan' } })
  );
  assert.equal(inactiveRes.statusCode, 400);
  assert.equal(parseBody(inactiveRes).code, 'PLAN_INACTIVE');

  const todayIso = new Date().toISOString().slice(0, 10);
  const expectedAnnualEnd = new Date(`${todayIso}T00:00:00.000Z`);
  expectedAnnualEnd.setUTCDate(expectedAnnualEnd.getUTCDate() + 365);

  const okRes = await handler(
    makeEvent({
      memberId: 'mem-1',
      body: { planId: 'annual', startDate: todayIso, notes: 'Paid at desk' },
    })
  );
  assert.equal(okRes.statusCode, 200);
  const body = parseBody(okRes);
  assert.equal(body.data.assignment.endDate, expectedAnnualEnd.toISOString().slice(0, 10));
  assert.equal(body.data.member.currentPlanId, 'annual');
  assert.equal(body.data.member.membershipStatus, MEMBERSHIP_STATUS.ACTIVE);

  const tx = sent.find((c) => c.constructor.name === 'TransactWriteCommand');
  assert.ok(tx);
  assert.equal(tx.input.TransactItems.length, 3);
});

test('listMembers paginates across >limit active members without skipping and rejects foreign cursors', async () => {
  const allItems = [
    { memberId: 'm1', gymId: 'gym-1', fullName: 'A', phone: '9000000001', status: STATUS.ACTIVE },
    { memberId: 'm2', gymId: 'gym-1', fullName: 'B', phone: '9000000002', status: STATUS.ARCHIVED },
    { memberId: 'm3', gymId: 'gym-1', fullName: 'C', phone: '9000000003', status: STATUS.ACTIVE },
    { memberId: 'm4', gymId: 'gym-1', fullName: 'D', phone: '9000000004', status: STATUS.ACTIVE },
  ];

  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
      }
      const startSk = cmd.input.ExclusiveStartKey?.SK;
      const startIdx = startSk ? allItems.findIndex((i) => `MEMBER#${i.memberId}` === startSk) + 1 : 0;
      return { Items: allItems.slice(startIdx) };
    },
  };

  const handler = listMembersHandler({ docClient: db });
  const page1 = await handler(makeEvent({ queryStringParameters: { limit: '2' } }));
  assert.equal(page1.statusCode, 200);
  const body1 = parseBody(page1);
  assert.deepEqual(
    body1.data.members.map((m) => m.memberId),
    ['m1', 'm3']
  );
  assert.ok(body1.data.nextToken);

  const page2 = await handler(
    makeEvent({ queryStringParameters: { limit: '2', nextToken: body1.data.nextToken } })
  );
  assert.equal(page2.statusCode, 200);
  const body2 = parseBody(page2);
  assert.deepEqual(
    body2.data.members.map((m) => m.memberId),
    ['m4']
  );
  assert.equal(body2.data.nextToken, null);

  const foreignCursor = Buffer.from(
    JSON.stringify({ PK: 'GYM#other-gym', SK: 'MEMBER#m1' }),
    'utf8'
  ).toString('base64url');
  const badCursorRes = await handler(
    makeEvent({ queryStringParameters: { nextToken: foreignCursor } })
  );
  assert.equal(badCursorRes.statusCode, 400);
  assert.equal(parseBody(badCursorRes).code, 'INVALID_INPUT');
});

test('getMember includes membershipHistory sorted newest-first alongside formatted member', async () => {
  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.STAFF, status: STATUS.ACTIVE } };
        }
        if (SK === 'MEMBER#mem-1') {
          return { Item: { memberId: 'mem-1', gymId: 'gym-1', fullName: 'Asha', phone: '9876543210', status: STATUS.ACTIVE } };
        }
      }
      if (cmd.constructor.name === 'QueryCommand') {
        return {
          Items: [
            { assignmentId: 'a2', gymId: 'gym-1', memberId: 'mem-1', planId: 'p2', planName: 'Quarterly', durationDays: 90, price: 3000, currency: 'INR', startDate: '2026-12-01', endDate: '2027-03-01' },
            { assignmentId: 'a1', gymId: 'gym-1', memberId: 'mem-1', planId: 'p1', planName: 'Monthly', durationDays: 30, price: 1200, currency: 'INR', startDate: '2026-11-01', endDate: '2026-12-01' },
          ],
        };
      }
      return {};
    },
  };

  const res = await getMemberHandler({ docClient: db })(makeEvent({ memberId: 'mem-1' }));
  assert.equal(res.statusCode, 200);
  const data = parseBody(res).data;
  assert.equal(data.member.memberId, 'mem-1');
  assert.equal(data.membershipHistory.length, 2);
  assert.equal(data.membershipHistory[0].assignmentId, 'a2');
});

test('importMembers enforces RBAC, resolves defaults/plans once, skips duplicates, and isolates row errors', async () => {
  const store = new Map([
    ['USER#staff-1|GYM#gym-1', { PK: 'USER#staff-1', SK: 'GYM#gym-1', gymId: 'gym-1', role: ROLES.STAFF, status: STATUS.ACTIVE }],
    ['USER#owner-1|GYM#gym-1', { PK: 'USER#owner-1', SK: 'GYM#gym-1', gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE }],
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Deadlift Studio' }],
    ['GYM#gym-1|PLAN#plan-monthly', { PK: 'GYM#gym-1', SK: 'PLAN#plan-monthly', planId: 'plan-monthly', name: 'Monthly', durationDays: 30, price: 1500, currency: 'INR', status: STATUS.ACTIVE }],
    ['GYM#gym-1|MEMBER#existing-1', { PK: 'GYM#gym-1', SK: 'MEMBER#existing-1', memberId: 'existing-1', gymId: 'gym-1', fullName: 'Existing', phone: '+91 90000 00001', status: STATUS.ACTIVE }],
  ]);

  let profileReads = 0;
  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const key = `${cmd.input.Key.PK}|${cmd.input.Key.SK}`;
        if (key === 'GYM#gym-1|PROFILE') profileReads += 1;
        return { Item: store.get(key) };
      }
      if (name === 'QueryCommand') {
        return {
          Items: [...store.values()].filter((it) => it.PK === 'GYM#gym-1' && it.SK?.startsWith('MEMBER#')),
        };
      }
      if (name === 'PutCommand') {
        store.set(`${cmd.input.Item.PK}|${cmd.input.Item.SK}`, cmd.input.Item);
        return {};
      }
      if (name === 'TransactWriteCommand') {
        for (const item of cmd.input.TransactItems) {
          if (item.Put) store.set(`${item.Put.Item.PK}|${item.Put.Item.SK}`, item.Put.Item);
        }
        return {};
      }
      return {};
    },
  };

  let idSeq = 0;
  const handler = importMembersHandler({ docClient: db, generateId: () => `imp-${++idSeq}` });

  const emptyRes = await handler(makeEvent({ userId: 'owner-1', body: { members: [] } }));
  assert.equal(emptyRes.statusCode, 400);

  const staffEscalate = await handler(
    makeEvent({
      userId: 'staff-1',
      body: { members: [{ fullName: 'Asha Verma', phone: '9876543210', allowMultipleCheckins: true }] },
    })
  );
  assert.equal(staffEscalate.statusCode, 403);

  const batchRes = await handler(
    makeEvent({
      userId: 'owner-1',
      body: {
        skipDuplicates: true,
        members: [
          { rowIndex: 2, fullName: 'Riya Kapoor', phone: '+91 98111 22334', gender: 'FEMALE', planId: 'plan-monthly', startDate: '2026-12-01' },
          { rowIndex: 3, fullName: 'Existing Dup', phone: '9000000001' },
          { rowIndex: 4, fullName: 'Infile Dup', phone: '9811122334' },
          { rowIndex: 5, fullName: 'Bad Phone Row', phone: '12' },
          { rowIndex: 6, fullName: 'Kabir Gill', phone: '+91 98222 33445', allowMultipleCheckins: true },
        ],
      },
    })
  );
  assert.equal(batchRes.statusCode, 200);
  const summary = parseBody(batchRes).data;
  assert.equal(summary.createdCount, 2);
  assert.equal(summary.skippedCount, 2);
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.errors[0].rowIndex, 5);
  assert.equal(summary.members[0].currentPlanName, 'Monthly');
  assert.equal(summary.members[1].allowMultipleCheckins, true);
  assert.equal(profileReads, 1);
});
