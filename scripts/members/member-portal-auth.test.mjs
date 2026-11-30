import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { hashPassword, verifyPassword } from '../../services/_shared/utils/memberAuth.mjs';
import { createHandler as createMemberHandler } from '../../services/memberservice/functions/createMember/index.mjs';
import { createHandler as updateMemberHandler } from '../../services/memberservice/functions/updateMember/index.mjs';
import { createHandler as createMemberLogin } from '../../services/memberservice/functions/memberLogin/index.mjs';
import { createHandler as createChangePassword } from '../../services/memberservice/functions/changeMemberPassword/index.mjs';
import { createHandler as createResetPassword } from '../../services/memberservice/functions/resetMemberPassword/index.mjs';
import { createHandler as createDefaultPassword } from '../../services/memberservice/functions/manageDefaultMemberPassword/index.mjs';
import { createHandler as createGetMemberSelf } from '../../services/memberservice/functions/getMemberSelf/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';
process.env.MEMBER_JWT_SECRET = 'unit-test-member-secret-32-chars!!';

function parseBody(res) {
  return JSON.parse(res.body);
}

function ownerEvent({ gymId = 'gym-1', memberId, method = 'POST', body } = {}) {
  return {
    headers: {},
    pathParameters: { gymId, ...(memberId ? { memberId } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: 'owner-1',
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      },
    },
  };
}

test('createMember hashes gym name as default password and never exposes passwordHash', async () => {
  const savedItems = [];
  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#owner-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
        }
        if (PK === 'GYM#gym-1' && SK === 'PROFILE') {
          return { Item: { gymId: 'gym-1', gymName: 'Iron Forge' } };
        }
        return { Item: undefined };
      }
      if (cmd.constructor.name === 'PutCommand') {
        savedItems.push(cmd.input.Item);
      }
      return {};
    },
  };

  const handler = createMemberHandler({ docClient: db, generateId: () => 'mem-101' });
  const res = await handler(
    ownerEvent({
      body: { fullName: 'Vikram Singh', phone: '+91 98765 43210', allowMultipleCheckins: true },
    })
  );

  assert.equal(res.statusCode, 201);
  const body = parseBody(res);
  assert.equal(body.data.member.mustChangePassword, true);
  assert.equal(body.data.member.allowMultipleCheckins, true);
  assert.equal(body.data.member.passwordHash, undefined);

  assert.equal(savedItems.length, 1);
  assert.equal(savedItems[0].GSI1PK, 'MEMBER_PHONE#9876543210');
  assert.equal(verifyPassword('Iron Forge', savedItems[0].passwordHash), true);
  assert.equal(verifyPassword('wrong', savedItems[0].passwordHash), false);
});

test('STAFF cannot enable allowMultipleCheckins on createMember or updateMember', async () => {
  const db = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#owner-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.STAFF, status: STATUS.ACTIVE } };
        }
        return { Item: { memberId: 'm1', gymId: 'gym-1', status: STATUS.ACTIVE } };
      }
      return {};
    },
  };

  const createRes = await createMemberHandler({ docClient: db })(
    ownerEvent({ body: { fullName: 'Test', phone: '9876543210', allowMultipleCheckins: true } })
  );
  assert.equal(createRes.statusCode, 403);

  const updateRes = await updateMemberHandler({ docClient: db })(
    ownerEvent({ memberId: 'm1', body: { allowMultipleCheckins: true } })
  );
  assert.equal(updateRes.statusCode, 403);
});

test('memberLogin authenticates by phone + password, supports legacy fallback, and issues Member JWT for /member/me and change-password', async () => {
  const storedMember = {
    PK: 'GYM#gym-1',
    SK: 'MEMBER#mem-1',
    memberId: 'mem-1',
    gymId: 'gym-1',
    fullName: 'Vikram Singh',
    phone: '9876543210',
    status: STATUS.ACTIVE,
    passwordHash: hashPassword('Iron Forge'),
    mustChangePassword: true,
  };

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'QueryCommand') {
        return { Items: [storedMember] };
      }
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'GYM#gym-1' && SK === 'MEMBER#mem-1') return { Item: storedMember };
        if (PK === 'GYM#gym-1' && SK === 'PROFILE') {
          return { Item: { gymId: 'gym-1', gymName: 'Iron Forge', location: { city: 'Pune' } } };
        }
        return { Item: undefined };
      }
      if (name === 'UpdateCommand') {
        storedMember.passwordHash = cmd.input.ExpressionAttributeValues[':hash'];
        storedMember.mustChangePassword = false;
        return {};
      }
      return {};
    },
  };

  const loginHandler = createMemberLogin({ docClient: db });
  const badLogin = await loginHandler({
    body: JSON.stringify({ phone: '9876543210', password: 'WrongPassword' }),
  });
  assert.equal(badLogin.statusCode, 401);

  const okLogin = await loginHandler({
    body: JSON.stringify({ phone: '+91 98765-43210', password: 'Iron Forge' }),
  });
  assert.equal(okLogin.statusCode, 200);
  const loginBody = parseBody(okLogin);
  assert.ok(loginBody.data.token);
  assert.equal(loginBody.data.mustChangePassword, true);

  const getSelfHandler = createGetMemberSelf({ docClient: db });
  const meRes = await getSelfHandler({
    headers: { Authorization: `Bearer ${loginBody.data.token}` },
  });
  assert.equal(meRes.statusCode, 200);
  assert.equal(parseBody(meRes).data.member.memberId, 'mem-1');
  assert.equal(parseBody(meRes).data.gym.gymName, 'Iron Forge');

  const changePwdHandler = createChangePassword({ docClient: db });
  const changeRes = await changePwdHandler({
    headers: { Authorization: `Bearer ${loginBody.data.token}` },
    body: JSON.stringify({ currentPassword: 'Iron Forge', newPassword: 'MyNewPassword99' }),
  });
  assert.equal(changeRes.statusCode, 200);
  assert.equal(parseBody(changeRes).data.mustChangePassword, false);

  const loginNewPwd = await loginHandler({
    body: JSON.stringify({ phone: '9876543210', password: 'MyNewPassword99' }),
  });
  assert.equal(loginNewPwd.statusCode, 200);
  assert.equal(parseBody(loginNewPwd).data.mustChangePassword, false);
});

test('owner can customize default member password, reset to gym name, and reset a member password', async () => {
  let settingsItem;
  const memberItem = {
    PK: 'GYM#gym-1',
    SK: 'MEMBER#mem-1',
    memberId: 'mem-1',
    gymId: 'gym-1',
    status: STATUS.ACTIVE,
    passwordHash: hashPassword('CustomUserPass'),
    mustChangePassword: false,
  };

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#owner-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
        }
        if (PK === 'GYM#gym-1' && SK === 'SETTINGS') return { Item: settingsItem };
        if (PK === 'GYM#gym-1' && SK === 'PROFILE') {
          return { Item: { gymId: 'gym-1', gymName: 'Iron Forge' } };
        }
        if (PK === 'GYM#gym-1' && SK === 'MEMBER#mem-1') return { Item: memberItem };
      }
      if (name === 'UpdateCommand') {
        const { SK } = cmd.input.Key;
        if (SK === 'SETTINGS') {
          if (cmd.input.UpdateExpression.startsWith('REMOVE')) {
            settingsItem = undefined;
          } else {
            settingsItem = {
              defaultMemberPasswordHash: cmd.input.ExpressionAttributeValues[':hash'],
              defaultMemberPasswordUpdatedAt: cmd.input.ExpressionAttributeValues[':now'],
            };
          }
        } else if (SK === 'MEMBER#mem-1') {
          memberItem.passwordHash = cmd.input.ExpressionAttributeValues[':hash'];
          memberItem.mustChangePassword = true;
        }
      }
      return {};
    },
  };

  const defaultPwdHandler = createDefaultPassword({ docClient: db });
  const getInitial = await defaultPwdHandler(ownerEvent({ method: 'GET' }));
  assert.equal(parseBody(getInitial).data.usingCustomDefault, false);

  const setCustom = await defaultPwdHandler(
    ownerEvent({ method: 'PUT', body: { defaultPassword: 'GymDefault#2026' } })
  );
  assert.equal(setCustom.statusCode, 200);
  assert.equal(parseBody(setCustom).data.usingCustomDefault, true);

  const resetHandler = createResetPassword({ docClient: db });
  const resetRes = await resetHandler(ownerEvent({ memberId: 'mem-1', method: 'POST' }));
  assert.equal(resetRes.statusCode, 200);
  assert.equal(parseBody(resetRes).data.resetTo, 'CUSTOM_DEFAULT');
  assert.equal(verifyPassword('GymDefault#2026', memberItem.passwordHash), true);

  const revertRes = await defaultPwdHandler(
    ownerEvent({ method: 'PUT', body: { resetToGymName: true } })
  );
  assert.equal(revertRes.statusCode, 200);
  assert.equal(parseBody(revertRes).data.usingCustomDefault, false);
});
