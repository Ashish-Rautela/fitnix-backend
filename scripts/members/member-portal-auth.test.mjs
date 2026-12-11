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
        if (PK === 'USER#admin-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.ADMIN, status: STATUS.ACTIVE } };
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
  assert.equal(loginBody.data.expiresIn, 5 * 365 * 24 * 60 * 60);
  const tokenPayload = JSON.parse(Buffer.from(loginBody.data.token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(tokenPayload.exp - tokenPayload.iat, 5 * 365 * 24 * 60 * 60);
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
        if (PK === 'USER#admin-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.ADMIN, status: STATUS.ACTIVE } };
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
              defaultMemberPassword: cmd.input.ExpressionAttributeValues[':pwd'],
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
  assert.equal(parseBody(getInitial).data.defaultPassword, 'Iron Forge');

  const setCustom = await defaultPwdHandler(
    ownerEvent({ method: 'PUT', body: { defaultPassword: 'GymDefault#2026' } })
  );
  assert.equal(setCustom.statusCode, 200);
  assert.equal(parseBody(setCustom).data.usingCustomDefault, true);
  assert.equal(parseBody(setCustom).data.defaultPassword, 'GymDefault#2026');

  const getCustomOwner = await defaultPwdHandler(ownerEvent({ method: 'GET' }));
  assert.equal(parseBody(getCustomOwner).data.defaultPassword, 'GymDefault#2026');

  const adminEvent = ownerEvent({ method: 'GET' });
  adminEvent.requestContext.authorizer.jwt.claims.sub = 'admin-1';
  const getCustomAdmin = await defaultPwdHandler(adminEvent);
  assert.equal(parseBody(getCustomAdmin).data.usingCustomDefault, true);
  assert.equal(parseBody(getCustomAdmin).data.defaultPassword, undefined);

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
  assert.equal(parseBody(revertRes).data.defaultPassword, 'Iron Forge');
});

test('existing pending member immediately accepts newly updated gym default password and all +91/non-+91 phone formats', async () => {
  let settingsItem;
  const membersByPhoneKey = new Map();
  let seq = 0;

  const db = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#owner-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.OWNER, status: STATUS.ACTIVE } };
        }
        if (PK === 'USER#admin-1' && SK === 'GYM#gym-1') {
          return { Item: { gymId: 'gym-1', role: ROLES.ADMIN, status: STATUS.ACTIVE } };
        }
        if (PK === 'GYM#gym-1' && SK === 'SETTINGS') return { Item: settingsItem };
        if (PK === 'GYM#gym-1' && SK === 'PROFILE') {
          return { Item: { gymId: 'gym-1', gymName: 'Vyayam Club' } };
        }
        if (PK === 'GYM#gym-1' && SK?.startsWith('MEMBER#')) {
          const item = [...membersByPhoneKey.values()].flat().find((m) => m.SK === SK);
          return { Item: item };
        }
        return { Item: undefined };
      }
      if (name === 'PutCommand') {
        const item = cmd.input.Item;
        const list = membersByPhoneKey.get(item.GSI1PK) || [];
        list.push(item);
        membersByPhoneKey.set(item.GSI1PK, list);
        return {};
      }
      if (name === 'QueryCommand') {
        const pk = cmd.input.ExpressionAttributeValues[':pk'];
        return { Items: membersByPhoneKey.get(pk) || [] };
      }
      if (name === 'UpdateCommand') {
        const { SK, PK } = cmd.input.Key;
        if (PK === 'GYM#gym-1' && SK === 'SETTINGS') {
          if (cmd.input.UpdateExpression.startsWith('REMOVE')) {
            settingsItem = undefined;
          } else {
            settingsItem = {
              defaultMemberPasswordHash: cmd.input.ExpressionAttributeValues[':hash'],
              defaultMemberPassword: cmd.input.ExpressionAttributeValues[':pwd'],
              defaultMemberPasswordUpdatedAt: cmd.input.ExpressionAttributeValues[':now'],
            };
          }
        } else if (PK === 'GYM#gym-1' && SK?.startsWith('MEMBER#')) {
          const item = [...membersByPhoneKey.values()].flat().find((m) => m.SK === SK);
          if (item) {
            item.passwordHash = cmd.input.ExpressionAttributeValues[':hash'];
            item.mustChangePassword = false;
          }
        }
      }
      return {};
    },
  };

  // 1. Member created when default was gym name ("Vyayam Club")
  const createRes = await createMemberHandler({ docClient: db, generateId: () => `mem-${++seq}` })(
    ownerEvent({
      body: { fullName: 'Rohan', phone: '+91 63987-27814' },
    })
  );
  assert.equal(createRes.statusCode, 201);

  // 2. Owner sets custom default password "123456" WITHOUT resetting individual member rows
  const defaultPwdHandler = createDefaultPassword({ docClient: db });
  const setRes = await defaultPwdHandler(
    ownerEvent({ method: 'PUT', body: { defaultPassword: '123456' } })
  );
  assert.equal(setRes.statusCode, 200);

  // 3. Member logs in using "123456" across all +91 / non-+91 formats
  const loginHandler = createMemberLogin({ docClient: db });
  const phoneVariants = [
    '6398727814',
    '06398727814',
    '916398727814',
    '91 63987 27814',
    '0091 6398727814',
    '+916398727814',
    '+91 63987 27814',
    '(+91) 63987-27814',
    '+91.63987.27814',
    '+91 - 63987 - 27814',
    '\u202A+91 6398727814\u202C',
  ];

  let token;
  for (const variant of phoneVariants) {
    const res = await loginHandler({
      body: JSON.stringify({ phone: variant, password: '123456' }),
    });
    assert.equal(res.statusCode, 200, `Expected phone format "${variant}" to succeed`);
    token = parseBody(res).data.token;
  }

  // 4. Member changes to personal password using currentPassword="123456"
  const changeRes = await createChangePassword({ docClient: db })({
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ currentPassword: '123456', newPassword: 'MyPersonalPass#1' }),
  });
  assert.equal(changeRes.statusCode, 200);

  // 5. Once member set a personal password, changing gym default again cannot unlock their account
  await defaultPwdHandler(ownerEvent({ method: 'PUT', body: { defaultPassword: '999999' } }));
  const hijackedLogin = await loginHandler({
    body: JSON.stringify({ phone: '6398727814', password: '999999' }),
  });
  assert.equal(hijackedLogin.statusCode, 401);

  const personalLogin = await loginHandler({
    body: JSON.stringify({ phone: '6398727814', password: 'MyPersonalPass#1' }),
  });
  assert.equal(personalLogin.statusCode, 200);
});
