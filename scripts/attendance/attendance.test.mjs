import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { signMemberToken } from '../../services/_shared/utils/memberAuth.mjs';
import { createHandler as createSetupQr } from '../../services/attendanceservice/functions/setupQrAttendance/index.mjs';
import { createHandler as createScanQr } from '../../services/attendanceservice/functions/scanQrCheckIn/index.mjs';
import { createHandler as createMarkAttendance } from '../../services/attendanceservice/functions/markAttendance/index.mjs';
import { createHandler as createGetDaily } from '../../services/attendanceservice/functions/getDailyAttendance/index.mjs';
import { createHandler as createGetMemberAtt } from '../../services/attendanceservice/functions/getMemberAttendance/index.mjs';
import { createHandler as createGetMyProgress } from '../../services/attendanceservice/functions/getMyAttendanceProgress/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';
process.env.MEMBER_JWT_SECRET = 'unit-test-member-secret-32-chars!!';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ATT_DIR = join(BACKEND_ROOT, 'services', 'attendanceservice');

function parseBody(res) {
  return JSON.parse(res.body);
}

function staffEvent({ role = ROLES.OWNER, gymId = 'gym-1', memberId, method = 'POST', body, qs } = {}) {
  return {
    headers: {},
    pathParameters: { gymId, ...(memberId ? { memberId } : {}) },
    queryStringParameters: qs,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: `staff-${role}`,
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

test('setupQrAttendance creates/rotates QR secret and scanQrCheckIn enforces QR validation & once-per-day unless allowMultipleCheckins', async () => {
  let qrConfig;
  const records = new Map();
  let allowMultiMember = false;

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
        }
        if (SK === 'ATTENDANCE_QR') return { Item: qrConfig };
        if (SK === 'MEMBER#mem-1') {
          return {
            Item: {
              memberId: 'mem-1',
              gymId: 'gym-1',
              fullName: 'Neha',
              status: STATUS.ACTIVE,
              allowMultipleCheckins: allowMultiMember,
            },
          };
        }
        return { Item: undefined };
      }
      if (name === 'PutCommand') {
        const item = cmd.input.Item;
        if (item.SK === 'ATTENDANCE_QR') {
          qrConfig = item;
          return {};
        }
        const key = `${item.PK}|${item.SK}`;
        if (cmd.input.ConditionExpression && records.has(key)) {
          const err = new Error('Duplicate');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        records.set(key, item);
        return {};
      }
      return {};
    },
  };

  let seq = 0;
  const setupHandler = createSetupQr({
    docClient: db,
    generateSecret: () => `qr-secret-${++seq}`,
  });

  const setupRes = await setupHandler(staffEvent({ method: 'POST', body: { enabled: true } }));
  assert.equal(setupRes.statusCode, 200);
  const qrCode = parseBody(setupRes).data.qrCode;
  assert.equal(qrCode, 'qr-secret-1');

  const { token } = await signMemberToken({
    memberId: 'mem-1',
    gymId: 'gym-1',
    phone: '9876543210',
  });

  const scanHandler = createScanQr({ docClient: db, generateId: () => `chk-${++seq}` });

  // Wrong code -> 400
  const badScan = await scanHandler({
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: 'wrong-code' }),
  });
  assert.equal(badScan.statusCode, 400);
  assert.equal(parseBody(badScan).code, 'INVALID_QR_CODE');

  // First scan -> 201
  const okScan1 = await scanHandler({
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: qrCode }),
  });
  assert.equal(okScan1.statusCode, 201);
  assert.equal(parseBody(okScan1).data.checkIn.method, 'QR');

  // Second scan same day (default) -> 409 ALREADY_CHECKED_IN
  const dupScan = await scanHandler({
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: qrCode }),
  });
  assert.equal(dupScan.statusCode, 409);
  assert.equal(parseBody(dupScan).code, 'ALREADY_CHECKED_IN');

  // Enable allowMultipleCheckins for this member -> second scan succeeds!
  allowMultiMember = true;
  const okScan2 = await scanHandler({
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: qrCode }),
  });
  assert.equal(okScan2.statusCode, 201);
});

test('markAttendance allows manual multiple check-ins for OWNER and restricts STAFF override', async () => {
  const records = new Map();
  const dbWithRole = (role) => ({
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role, status: STATUS.ACTIVE } };
        }
        if (SK === 'MEMBER#mem-1') {
          return {
            Item: {
              memberId: 'mem-1',
              gymId: 'gym-1',
              fullName: 'Neha',
              status: STATUS.ACTIVE,
              allowMultipleCheckins: false,
            },
          };
        }
      }
      if (cmd.constructor.name === 'PutCommand') {
        const key = `${cmd.input.Item.PK}|${cmd.input.Item.SK}`;
        records.set(key, cmd.input.Item);
      }
      return {};
    },
  });

  let id = 0;
  const staffAttempt = await createMarkAttendance({
    docClient: dbWithRole(ROLES.STAFF),
    generateId: () => `chk-${++id}`,
  })(
    staffEvent({
      role: ROLES.STAFF,
      body: { memberId: 'mem-1', date: '2026-12-01', allowMultiple: true },
    })
  );
  assert.equal(staffAttempt.statusCode, 403);

  const ownerAttempt = await createMarkAttendance({
    docClient: dbWithRole(ROLES.OWNER),
    generateId: () => `chk-${++id}`,
  })(
    staffEvent({
      role: ROLES.OWNER,
      body: { memberId: 'mem-1', date: '2026-12-01', allowMultiple: true },
    })
  );
  assert.equal(ownerAttempt.statusCode, 201);
});

test('getDailyAttendance, getMemberAttendance, and getMyAttendanceProgress return daily logs and GitHub/LeetCode heatmap + streaks', async () => {
  const attendanceItems = [
    {
      checkInId: 'c1',
      gymId: 'gym-1',
      memberId: 'mem-1',
      memberName: 'Neha',
      date: '2026-11-28',
      checkedInAt: '2026-11-28T07:00:00.000Z',
      method: 'QR',
    },
    {
      checkInId: 'c2',
      gymId: 'gym-1',
      memberId: 'mem-1',
      memberName: 'Neha',
      date: '2026-11-29',
      checkedInAt: '2026-11-29T07:00:00.000Z',
      method: 'QR',
    },
    {
      checkInId: 'c3',
      gymId: 'gym-1',
      memberId: 'mem-1',
      memberName: 'Neha',
      date: '2026-11-30',
      checkedInAt: '2026-11-30T07:00:00.000Z',
      method: 'QR',
    },
    {
      checkInId: 'c4',
      gymId: 'gym-1',
      memberId: 'mem-1',
      memberName: 'Neha',
      date: '2026-11-30',
      checkedInAt: '2026-11-30T18:00:00.000Z',
      method: 'MANUAL',
    },
  ];

  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.TRAINER, status: STATUS.ACTIVE } };
        }
        if (SK === 'MEMBER#mem-1') {
          return { Item: { memberId: 'mem-1', gymId: 'gym-1', status: STATUS.ACTIVE } };
        }
      }
      if (cmd.constructor.name === 'QueryCommand') {
        return { Items: attendanceItems };
      }
      return {};
    },
  };

  const dailyRes = await createGetDaily({ docClient: db })(
    staffEvent({ role: ROLES.TRAINER, method: 'GET', qs: { date: '2026-11-30' } })
  );
  assert.equal(dailyRes.statusCode, 200);
  assert.equal(parseBody(dailyRes).data.count, 4);

  const memberAttRes = await createGetMemberAtt({ docClient: db })(
    staffEvent({
      role: ROLES.TRAINER,
      method: 'GET',
      memberId: 'mem-1',
      qs: { startDate: '2026-11-25', endDate: '2026-11-30' },
    })
  );
  assert.equal(memberAttRes.statusCode, 200);
  const attBody = parseBody(memberAttRes).data;
  assert.equal(attBody.stats.totalCheckIns, 4);
  assert.equal(attBody.stats.activeDays, 3);
  assert.equal(attBody.stats.currentStreak, 3);
  assert.equal(attBody.stats.longestStreak, 3);
  assert.equal(attBody.heatmap.length, 6);
  const nov30 = attBody.heatmap.find((h) => h.date === '2026-11-30');
  assert.equal(nov30.count, 2);
  assert.equal(nov30.level, 2);

  const { token } = await signMemberToken({
    memberId: 'mem-1',
    gymId: 'gym-1',
    phone: '9876543210',
  });
  const myRes = await createGetMyProgress({ docClient: db })({
    headers: { Authorization: `Bearer ${token}` },
    queryStringParameters: { startDate: '2026-11-28', endDate: '2026-11-30' },
  });
  assert.equal(myRes.statusCode, 200);
  assert.equal(parseBody(myRes).data.heatmap.length, 3);
  assert.equal(parseBody(myRes).data.stats.currentStreak, 3);
});

test('attendanceservice template.yaml is valid SAM structure with all 6 functions and 7 routes', () => {
  const tpl = readFileSync(join(ATT_DIR, 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);

  assert.match(tpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);
  assert.match(tpl, /fitnix-memberservice-\$\{Stage\}-MemberJwtSecretArn/);

  const fnCount = [...tpl.matchAll(/Type:\s*AWS::Serverless::Function\b/g)].length;
  const roleCount = [...tpl.matchAll(/Role:\s*!GetAtt AttendanceLambdaRole\.Arn\b/g)].length;
  const routeCount = [...tpl.matchAll(/Type:\s*AWS::ApiGatewayV2::Route\b/g)].length;
  assert.equal(fnCount, 6);
  assert.equal(roleCount, 6);
  assert.equal(routeCount, 7);

  const handlers = [...tpl.matchAll(/Handler:\s*(attendanceservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 6);
  for (const [, handlerRef] of handlers) {
    const fileRel = handlerRef.replace(/^attendanceservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(existsSync(join(ATT_DIR, fileRel)), `Missing handler file: ${fileRel}`);
  }
});
