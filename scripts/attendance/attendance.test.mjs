import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKIN_MODES, ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { signMemberToken } from '../../services/_shared/utils/memberAuth.mjs';
import { createHandler as createSetupQr } from '../../services/attendanceservice/functions/setupQrAttendance/index.mjs';
import { createHandler as createScanQr } from '../../services/attendanceservice/functions/scanQrCheckIn/index.mjs';
import { createHandler as createMarkAttendance } from '../../services/attendanceservice/functions/markAttendance/index.mjs';
import { createHandler as createGetDaily } from '../../services/attendanceservice/functions/getDailyAttendance/index.mjs';
import { createHandler as createGetMemberAtt } from '../../services/attendanceservice/functions/getMemberAttendance/index.mjs';
import { createHandler as createGetMyProgress } from '../../services/attendanceservice/functions/getMyAttendanceProgress/index.mjs';
import { createHandler as createVerifyQr } from '../../services/attendanceservice/functions/verifyQrCode/index.mjs';
import { createHandler as createCheckOut } from '../../services/attendanceservice/functions/checkOutAttendance/index.mjs';
import { createHandler as createStaffAttendance } from '../../services/attendanceservice/functions/staffAttendance/index.mjs';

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

test('verifyQrCode, checkOutAttendance, staffAttendance, and checkinMode settings work properly', async () => {
  const store = new Map([
    ['GYM#gym-1|PROFILE', { PK: 'GYM#gym-1', SK: 'PROFILE', gymId: 'gym-1', gymName: 'Fitnix Core', status: STATUS.ACTIVE }],
    ['GYM#gym-1|ATTENDANCE_QR', { PK: 'GYM#gym-1', SK: 'ATTENDANCE_QR', gymId: 'gym-1', qrSecret: 'valid-secret-123', enabled: true }],
    ['GYM#gym-1|SETTINGS', { PK: 'GYM#gym-1', SK: 'SETTINGS', gymId: 'gym-1', checkinMode: CHECKIN_MODES.QR_AND_MANUAL }],
    ['GYM#gym-1|MEMBER#mem-1', { PK: 'GYM#gym-1', SK: 'MEMBER#mem-1', memberId: 'mem-1', gymId: 'gym-1', fullName: 'Neha', status: STATUS.ACTIVE }],
    ['GYM#gym-1|STAFF#st-1', { PK: 'GYM#gym-1', SK: 'STAFF#st-1', staffId: 'st-1', gymId: 'gym-1', fullName: 'Coach Kabir', role: ROLES.TRAINER, linkedUserId: 'staff-TRAINER', status: STATUS.ACTIVE }],
    ['GYM#gym-1|ATTENDANCE#2026-12-06#mem-1', { PK: 'GYM#gym-1', SK: 'ATTENDANCE#2026-12-06#mem-1', GSI1PK: 'MEMBER_ATTENDANCE#gym-1#mem-1', GSI1SK: '2026-12-06#09:00', checkInId: 'chk-1', gymId: 'gym-1', memberId: 'mem-1', memberName: 'Neha', date: '2026-12-06', checkedInAt: '2026-12-06T09:00:00.000Z', method: 'QR' }],
  ]);

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK.startsWith('USER#') && SK === 'GYM#gym-1') {
          const role = PK.replace('USER#staff-', '');
          return { Item: { gymId: 'gym-1', role, status: STATUS.ACTIVE } };
        }
        return { Item: store.get(`${PK}|${SK}`) };
      }
      if (name === 'PutCommand') {
        const item = cmd.input.Item;
        const key = `${item.PK}|${item.SK}`;
        if (cmd.input.ConditionExpression && store.has(key)) {
          const err = new Error('Duplicate');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        store.set(key, item);
        return {};
      }
      if (name === 'QueryCommand') {
        if (cmd.input.IndexName === 'GSI1') {
          const gpk = cmd.input.ExpressionAttributeValues[':gpk'];
          const pfx = cmd.input.ExpressionAttributeValues[':datePrefix'];
          return { Items: [...store.values()].filter((it) => it.GSI1PK === gpk && it.GSI1SK.startsWith(pfx)) };
        }
        const pk = cmd.input.ExpressionAttributeValues[':pk'];
        const pfx = cmd.input.ExpressionAttributeValues[':prefix'];
        return { Items: [...store.values()].filter((it) => it.PK === pk && it.SK.startsWith(pfx)) };
      }
      if (name === 'UpdateCommand') {
        const { PK, SK } = cmd.input.Key;
        const cur = store.get(`${PK}|${SK}`);
        if (!cur || cur.checkedOutAt) {
          const err = new Error('Cond');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        const vals = cmd.input.ExpressionAttributeValues;
        const next = { ...cur, checkedOutAt: vals[':now'], ...(vals[':uid'] ? { checkedOutBy: vals[':uid'] } : {}) };
        store.set(`${PK}|${SK}`, next);
        return { Attributes: next };
      }
      return {};
    },
  };

  // Public QR verify
  const verifyOk = await createVerifyQr({ docClient: db })({
    queryStringParameters: { gymId: 'gym-1', code: 'valid-secret-123' },
  });
  assert.equal(verifyOk.statusCode, 200);
  assert.equal(parseBody(verifyOk).data.valid, true);
  assert.equal(parseBody(verifyOk).data.gymName, 'Fitnix Core');

  const verifyWrong = await createVerifyQr({ docClient: db })({
    queryStringParameters: { gymId: 'gym-1', code: 'stale-secret' },
  });
  assert.equal(verifyWrong.statusCode, 200);
  assert.equal(parseBody(verifyWrong).data.valid, false);

  // Check-out attendance
  const coRes = await createCheckOut({ docClient: db })(
    staffEvent({ role: ROLES.STAFF, method: 'POST', body: { memberId: 'mem-1', date: '2026-12-06' } })
  );
  assert.equal(coRes.statusCode, 200);
  assert.ok(parseBody(coRes).data.checkIn.checkedOutAt);

  // Staff attendance: Trainer checks self in + out + listed
  const stIn = await createStaffAttendance({ docClient: db, generateId: () => 'stchk-1' })(
    staffEvent({ role: ROLES.TRAINER, method: 'POST', body: { staffId: 'st-1', date: '2026-12-06' } })
  );
  assert.equal(stIn.statusCode, 201);

  const stOut = await createStaffAttendance({ docClient: db })(
    staffEvent({ role: ROLES.TRAINER, method: 'POST', body: { staffId: 'st-1', date: '2026-12-06', action: 'CHECK_OUT' } })
  );
  assert.equal(stOut.statusCode, 200);
  assert.ok(parseBody(stOut).data.checkIn.checkedOutAt);

  const stList = await createStaffAttendance({ docClient: db })(
    staffEvent({ role: ROLES.OWNER, method: 'GET', qs: { date: '2026-12-06' } })
  );
  assert.equal(stList.statusCode, 200);
  assert.equal(parseBody(stList).data.count, 1);

  // checkinMode enforcement: QR_ONLY blocks markAttendance; MANUAL_ONLY blocks scanQrCheckIn
  store.set('GYM#gym-1|SETTINGS', { PK: 'GYM#gym-1', SK: 'SETTINGS', gymId: 'gym-1', checkinMode: CHECKIN_MODES.QR_ONLY });
  const manualBlocked = await createMarkAttendance({ docClient: db })(
    staffEvent({ role: ROLES.OWNER, method: 'POST', body: { memberId: 'mem-1' } })
  );
  assert.equal(manualBlocked.statusCode, 403);
  assert.equal(parseBody(manualBlocked).code, 'CHECKIN_MODE_DISABLED');

  store.set('GYM#gym-1|SETTINGS', { PK: 'GYM#gym-1', SK: 'SETTINGS', gymId: 'gym-1', checkinMode: CHECKIN_MODES.MANUAL_ONLY });
  const { token } = await signMemberToken({ memberId: 'mem-1', gymId: 'gym-1', phone: '9876543210' });
  const qrBlocked = await createScanQr({ docClient: db })({
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: 'valid-secret-123' }),
  });
  assert.equal(qrBlocked.statusCode, 403);
  assert.equal(parseBody(qrBlocked).code, 'CHECKIN_MODE_DISABLED');
});

test('attendanceservice template.yaml is valid SAM structure with all 9 functions and 11 routes', () => {
  const tpl = readFileSync(join(ATT_DIR, 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);

  assert.match(tpl, /fitnix-identityservice-\$\{Stage\}-HttpApiId/);
  assert.match(tpl, /fitnix-memberservice-\$\{Stage\}-MemberJwtSecretArn/);

  const fnCount = [...tpl.matchAll(/Type:\s*AWS::Serverless::Function\b/g)].length;
  const roleCount = [...tpl.matchAll(/Role:\s*!GetAtt AttendanceLambdaRole\.Arn\b/g)].length;
  const routeCount = [...tpl.matchAll(/Type:\s*AWS::ApiGatewayV2::Route\b/g)].length;
  assert.equal(fnCount, 9);
  assert.equal(roleCount, 9);
  assert.equal(routeCount, 11);

  const handlers = [...tpl.matchAll(/Handler:\s*(attendanceservice\/functions\/[^\s]+)/g)];
  assert.equal(handlers.length, 9);
  for (const [, handlerRef] of handlers) {
    const fileRel = handlerRef.replace(/^attendanceservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(existsSync(join(ATT_DIR, fileRel)), `Missing handler file: ${fileRel}`);
  }
});
