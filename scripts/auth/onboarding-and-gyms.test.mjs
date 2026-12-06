import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, STATUS } from '../../services/_shared/constants/roles.mjs';
import { authorizeGymAccess } from '../../services/_shared/middleware/auth.mjs';
import { getCorsHeaders, resolveAllowedOrigin } from '../../services/_shared/utils/response.mjs';
import { createHandler as createGetCurrentUser } from '../../services/identityservice/functions/getCurrentUser/index.mjs';
import { createHandler as createCompleteOnboarding } from '../../services/identityservice/functions/completeOnboarding/index.mjs';
import { createHandler as createGetUserGyms } from '../../services/identityservice/functions/getUserGyms/index.mjs';
import { createHandler as createSwitchGym } from '../../services/identityservice/functions/switchGym/index.mjs';

process.env.GYM_CORE_TABLE = 'fitnix-test-gym-core';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

function authEvent(claims = {}, overrides = {}) {
  return {
    headers: {},
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            sub: 'cognito-sub-1',
            email: 'owner@fitnix.io',
            preferred_username: 'owner',
            aud: 'test-client-id',
            exp: Math.floor(Date.now() / 1000) + 3600,
            ...claims,
          },
        },
      },
    },
    ...overrides,
  };
}

function parseBody(res) {
  return JSON.parse(res.body);
}

test('Protected endpoints reject missing, invalid, or expired JWT claims', async () => {
  const getMe = createGetCurrentUser({ docClient: { send: async () => ({ Items: [] }) } });

  const missingRes = await getMe({});
  assert.equal(missingRes.statusCode, 401);
  assert.equal(parseBody(missingRes).code, 'UNAUTHORIZED');

  const noSubRes = await getMe(authEvent({ sub: '' }));
  assert.equal(noSubRes.statusCode, 401);
  assert.equal(parseBody(noSubRes).code, 'INVALID_TOKEN');

  const expiredRes = await getMe(authEvent({ exp: Math.floor(Date.now() / 1000) - 60 }));
  assert.equal(expiredRes.statusCode, 401);
  assert.equal(parseBody(expiredRes).code, 'INVALID_TOKEN');

  const wrongAudRes = await getMe(authEvent({ aud: 'other-client' }));
  assert.equal(wrongAudRes.statusCode, 401);
  assert.equal(parseBody(wrongAudRes).code, 'INVALID_TOKEN');
});

test('GET /auth/me returns profile + gyms when onboarded, and requiresOnboarding for new user', async () => {
  const newUserHandler = createGetCurrentUser({
    docClient: { send: async () => ({ Items: [] }) },
  });
  const newRes = await newUserHandler(authEvent());
  assert.equal(newRes.statusCode, 200);
  const newBody = parseBody(newRes);
  assert.equal(newBody.data.user.userId, 'cognito-sub-1');
  assert.equal(newBody.data.user.onboardingCompleted, false);
  assert.equal(newBody.data.requiresOnboarding, true);
  assert.deepEqual(newBody.data.gyms, []);

  const onboardedHandler = createGetCurrentUser({
    docClient: {
      send: async () => ({
        Items: [
          {
            PK: 'USER#cognito-sub-1',
            SK: 'PROFILE',
            userId: 'cognito-sub-1',
            email: 'owner@fitnix.io',
            username: 'owner',
            onboardingCompleted: true,
            defaultGymId: 'gym-1',
          },
          {
            PK: 'USER#cognito-sub-1',
            SK: 'GYM#gym-1',
            gymId: 'gym-1',
            gymName: 'Iron Forge',
            role: ROLES.OWNER,
            status: STATUS.ACTIVE,
          },
        ],
      }),
    },
  });
  const existingRes = await onboardedHandler(authEvent());
  assert.equal(existingRes.statusCode, 200);
  const existingBody = parseBody(existingRes);
  assert.equal(existingBody.data.requiresOnboarding, false);
  assert.equal(existingBody.data.gyms.length, 1);
  assert.equal(existingBody.data.gyms[0].role, ROLES.OWNER);
});

test('POST /auth/onboarding/complete writes 5 items transactionally with OWNER role and normalized location', async () => {
  const commands = [];
  const docClient = {
    send: async (cmd) => {
      commands.push(cmd);
      if (cmd.constructor.name === 'GetCommand') {
        return { Item: undefined };
      }
      return {};
    },
  };

  const handler = createCompleteOnboarding({
    docClient,
    generateId: () => 'gym-uuid-1',
  });

  const res = await handler(
    authEvent(
      {},
      {
        body: JSON.stringify({
          gymName: '  Iron   Forge  ',
          gymLocation: {
            address: ' 12 MG Road ',
            city: ' Bengaluru ',
            country: 'in',
            coordinates: { lat: 12.9715987, lng: 77.5945627 },
          },
          role: 'STAFF', // must be ignored; creator always receives OWNER
        }),
      }
    )
  );

  assert.equal(res.statusCode, 201);
  const body = parseBody(res);
  assert.equal(body.data.gym.gymId, 'gym-uuid-1');
  assert.equal(body.data.gym.gymName, 'Iron Forge');
  assert.equal(body.data.gym.location.country, 'IN');
  assert.deepEqual(body.data.gym.location.coordinates, { lat: 12.971599, lng: 77.594563 });
  assert.equal(body.data.membership.role, ROLES.OWNER);

  const txCmd = commands.find((c) => c.constructor.name === 'TransactWriteCommand');
  assert.ok(txCmd);
  assert.equal(txCmd.input.TransactItems.length, 5);
  const keysWritten = txCmd.input.TransactItems.map((t) => `${t.Put.Item.PK}|${t.Put.Item.SK}`);
  assert.deepEqual(keysWritten, [
    'USER#cognito-sub-1|PROFILE',
    'GYM#gym-uuid-1|PROFILE',
    'USER#cognito-sub-1|GYM#gym-uuid-1',
    'GYM#gym-uuid-1|USER#cognito-sub-1',
    'GYM#gym-uuid-1|SETTINGS',
  ]);
});

test('POST /auth/onboarding/complete rejects impersonating another userId and allows close coordinates for separate users', async () => {
  const docClient = {
    send: async (cmd) => (cmd.constructor.name === 'GetCommand' ? { Item: undefined } : {}),
  };
  const handler = createCompleteOnboarding({ docClient, generateId: () => 'gym-near-1' });

  const impersonateRes = await handler(
    authEvent({}, { body: JSON.stringify({ userId: 'other-user', gymName: 'X', gymLocation: { city: 'Pune' } }) })
  );
  assert.equal(impersonateRes.statusCode, 403);
  assert.equal(parseBody(impersonateRes).code, 'FORBIDDEN');

  const closeCoordsRes = await handler(
    authEvent(
      { sub: 'cognito-sub-2' },
      {
        body: JSON.stringify({
          gymName: 'Next Door Gym',
          gymLocation: { city: 'Bengaluru', coordinates: { lat: 12.9716, lng: 77.594563 } },
        }),
      }
    )
  );
  assert.equal(closeCoordsRes.statusCode, 201);
});

test('POST /auth/onboarding/complete prevents duplicate onboarding and supports idempotencyKey replay', async () => {
  let txCount = 0;
  const docClient = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'TransactWriteCommand') {
        txCount += 1;
        return {};
      }
      const { PK, SK } = cmd.input.Key;
      if (PK === 'USER#cognito-sub-1' && SK === 'PROFILE') {
        return {
          Item: {
            PK,
            SK,
            userId: 'cognito-sub-1',
            onboardingCompleted: true,
            onboardingIdempotencyKey: 'idem-123',
            defaultGymId: 'gym-1',
          },
        };
      }
      if (PK === 'GYM#gym-1' && SK === 'PROFILE') {
        return { Item: { gymId: 'gym-1', gymName: 'Iron Forge' } };
      }
      return { Item: { gymId: 'gym-1', gymName: 'Iron Forge', role: ROLES.OWNER, status: STATUS.ACTIVE } };
    },
  };

  const handler = createCompleteOnboarding({ docClient });

  const dupRes = await handler(
    authEvent({}, { body: JSON.stringify({ gymName: 'Another Gym', gymLocation: { city: 'Mumbai' } }) })
  );
  assert.equal(dupRes.statusCode, 409);
  assert.equal(parseBody(dupRes).code, 'DUPLICATE_ONBOARDING');
  assert.equal(txCount, 0);

  const replayRes = await handler(
    authEvent(
      {},
      {
        headers: { 'Idempotency-Key': 'idem-123' },
        body: JSON.stringify({ gymName: 'Iron Forge', gymLocation: { city: 'Mumbai' } }),
      }
    )
  );
  assert.equal(replayRes.statusCode, 200);
  assert.equal(parseBody(replayRes).data.idempotent, true);
  assert.equal(txCount, 0);
});

test('POST /auth/onboarding/complete handles DynamoDB TransactionCanceledException cleanly', async () => {
  const raceHandler = createCompleteOnboarding({
    docClient: {
      send: async (cmd) => {
        if (cmd.constructor.name === 'GetCommand') return { Item: undefined };
        const err = new Error('Transaction cancelled');
        err.name = 'TransactionCanceledException';
        err.CancellationReasons = [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }];
        throw err;
      },
    },
  });
  const raceRes = await raceHandler(
    authEvent({}, { body: JSON.stringify({ gymName: 'Iron Forge', gymLocation: { city: 'Delhi' } }) })
  );
  assert.equal(raceRes.statusCode, 409);
  assert.equal(parseBody(raceRes).code, 'DUPLICATE_ONBOARDING');

  const txFailureHandler = createCompleteOnboarding({
    docClient: {
      send: async (cmd) => {
        if (cmd.constructor.name === 'GetCommand') return { Item: undefined };
        const err = new Error('Internal conflict');
        err.name = 'TransactionCanceledException';
        err.CancellationReasons = [{ Code: 'None' }, { Code: 'TransactionConflict' }];
        throw err;
      },
    },
  });
  const txFailRes = await txFailureHandler(
    authEvent({}, { body: JSON.stringify({ gymName: 'Iron Forge', gymLocation: { city: 'Delhi' } }) })
  );
  assert.equal(txFailRes.statusCode, 503);
  assert.equal(parseBody(txFailRes).code, 'TRANSACTION_FAILED');
});

test('GET /auth/gyms retrieves multiple gyms with independent roles', async () => {
  const handler = createGetUserGyms({
    docClient: {
      send: async () => ({
        Items: [
          { gymId: 'gym-1', gymName: 'Gym One', role: ROLES.OWNER, status: STATUS.ACTIVE },
          { gymId: 'gym-2', gymName: 'Gym Two', role: ROLES.TRAINER, status: STATUS.ACTIVE },
        ],
      }),
    },
  });

  const res = await handler(authEvent());
  assert.equal(res.statusCode, 200);
  const body = parseBody(res);
  assert.equal(body.data.count, 2);
  assert.equal(body.data.gyms[0].role, ROLES.OWNER);
  assert.equal(body.data.gyms[1].role, ROLES.TRAINER);
});

test('POST /auth/gyms/switch and authorizeGymAccess enforce gym membership and role permissions', async () => {
  const dbWithAccess = {
    send: async (cmd) => {
      if (cmd.constructor.name === 'GetCommand') {
        const { PK, SK } = cmd.input.Key;
        if (PK === 'USER#cognito-sub-1' && SK === 'GYM#gym-allowed') {
          return { Item: { gymId: 'gym-allowed', role: ROLES.MANAGER, status: STATUS.ACTIVE } };
        }
        if (PK === 'GYM#gym-allowed' && SK === 'PROFILE') {
          return { Item: { gymId: 'gym-allowed', gymName: 'Fit Club', status: STATUS.ACTIVE, location: { city: 'Pune' } } };
        }
        return { Item: undefined };
      }
      return {};
    },
  };

  const switchHandler = createSwitchGym({ docClient: dbWithAccess });

  const allowedRes = await switchHandler(
    authEvent({}, { body: JSON.stringify({ gymId: 'gym-allowed' }) })
  );
  assert.equal(allowedRes.statusCode, 200);
  assert.equal(parseBody(allowedRes).data.activeGym.role, ROLES.MANAGER);

  const deniedRes = await switchHandler(
    authEvent({}, { body: JSON.stringify({ gymId: 'gym-unauthorized' }) })
  );
  assert.equal(deniedRes.statusCode, 403);
  assert.equal(parseBody(deniedRes).code, 'GYM_ACCESS_DENIED');

  await assert.rejects(
    () =>
      authorizeGymAccess({
        docClient: dbWithAccess,
        tableName: 'fitnix-test-gym-core',
        userId: 'cognito-sub-1',
        gymId: 'gym-allowed',
        allowedRoles: [ROLES.OWNER],
      }),
    (err) => err.statusCode === 403 && err.code === 'FORBIDDEN'
  );
});

test('CORS helper supports multiple pipe/comma-separated origins while ignoring NONE sentinel', () => {
  const prevOrigin = process.env.CORS_ALLOWED_ORIGIN;
  process.env.CORS_ALLOWED_ORIGIN =
    'http://localhost:5173,https://gymfitnix.in,https://fitnix-frontend.amplify.app|https://fitnix.ashishrautela.in,NONE';
  try {
    assert.equal(resolveAllowedOrigin('https://gymfitnix.in'), 'https://gymfitnix.in');
    assert.equal(
      resolveAllowedOrigin('https://fitnix.ashishrautela.in'),
      'https://fitnix.ashishrautela.in'
    );
    assert.equal(
      resolveAllowedOrigin('https://fitnix-frontend.amplify.app'),
      'https://fitnix-frontend.amplify.app'
    );
    assert.equal(resolveAllowedOrigin('https://evil.example.com'), 'http://localhost:5173');
    assert.equal(getCorsHeaders('https://gymfitnix.in').vary, 'Origin');
  } finally {
    if (prevOrigin === undefined) {
      delete process.env.CORS_ALLOWED_ORIGIN;
    } else {
      process.env.CORS_ALLOWED_ORIGIN = prevOrigin;
    }
  }
});

test('identityservice template.yaml supports multiple frontend origins, OAuth callbacks, and logout URLs', () => {
  const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const tpl = readFileSync(join(backendRoot, 'services', 'identityservice', 'template.yaml'), 'utf8');
  const globalsSection = tpl.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);
  assert.match(tpl, /ExtraOrigin2:/);
  assert.match(tpl, /OAuthCallbackUrl2:/);
  assert.match(tpl, /OAuthLogoutUrl2:/);
  assert.match(tpl, /HasExtraCorsOrigins:/);
});
