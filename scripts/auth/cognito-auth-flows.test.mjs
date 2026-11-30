import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler as createRegister } from '../../services/identityservice/functions/register/index.mjs';
import { createHandler as createVerifyEmail } from '../../services/identityservice/functions/verifyEmail/index.mjs';
import { createHandler as createResend } from '../../services/identityservice/functions/resendVerificationCode/index.mjs';
import { createHandler as createLogin } from '../../services/identityservice/functions/login/index.mjs';
import { createHandler as createForgotPassword } from '../../services/identityservice/functions/forgotPassword/index.mjs';
import { createHandler as createResetPassword } from '../../services/identityservice/functions/resetPassword/index.mjs';

process.env.COGNITO_CLIENT_ID = 'test-client-id';
process.env.COGNITO_USER_POOL_ID = 'ap-south-1_TestPool';

function makeError(name, message = name) {
  const err = new Error(message);
  err.name = name;
  return err;
}

function parseBody(res) {
  return JSON.parse(res.body);
}

test('POST /auth/register registers user in Cognito and returns userId', async () => {
  const sentCommands = [];
  const cognitoClient = {
    send: async (cmd) => {
      sentCommands.push(cmd);
      return {
        UserSub: 'sub-user-123',
        UserConfirmed: false,
        CodeDeliveryDetails: { DeliveryMedium: 'EMAIL', Destination: 'a***@fitnix.io' },
      };
    },
  };

  const handler = createRegister({ cognitoClient });
  const res = await handler({
    body: JSON.stringify({
      username: 'Ashish',
      email: '  Ashish@Fitnix.io ',
      password: 'Password@123',
    }),
  });

  assert.equal(res.statusCode, 201);
  const body = parseBody(res);
  assert.equal(body.success, true);
  assert.equal(body.data.userId, 'sub-user-123');
  assert.equal(body.data.userConfirmed, false);

  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].constructor.name, 'SignUpCommand');
  assert.equal(sentCommands[0].input.Username, 'ashish@fitnix.io');
  assert.deepEqual(sentCommands[0].input.UserAttributes, [
    { Name: 'email', Value: 'ashish@fitnix.io' },
    { Name: 'preferred_username', Value: 'Ashish' },
  ]);
});

test('POST /auth/register rejects weak password and duplicate email', async () => {
  const handler = createRegister({
    cognitoClient: {
      send: async () => {
        throw makeError('UsernameExistsException');
      },
    },
  });

  const weakRes = await handler({
    body: JSON.stringify({ username: 'Ashish', email: 'a@b.com', password: 'weak' }),
  });
  assert.equal(weakRes.statusCode, 400);
  assert.equal(parseBody(weakRes).code, 'WEAK_PASSWORD');

  const dupRes = await handler({
    body: JSON.stringify({ username: 'Ashish', email: 'a@b.com', password: 'Password@123' }),
  });
  assert.equal(dupRes.statusCode, 409);
  assert.equal(parseBody(dupRes).code, 'EMAIL_ALREADY_EXISTS');
});

test('POST /auth/verify-email confirms signup and handles invalid/expired codes', async () => {
  const okHandler = createVerifyEmail({
    cognitoClient: { send: async () => ({}) },
  });
  const okRes = await okHandler({
    body: JSON.stringify({ email: 'User@Fitnix.io', verificationCode: '123456' }),
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(parseBody(okRes).data.verified, true);

  const mismatchHandler = createVerifyEmail({
    cognitoClient: {
      send: async () => {
        throw makeError('CodeMismatchException');
      },
    },
  });
  const mismatchRes = await mismatchHandler({
    body: JSON.stringify({ email: 'user@fitnix.io', verificationCode: '000000' }),
  });
  assert.equal(mismatchRes.statusCode, 400);
  assert.equal(parseBody(mismatchRes).code, 'INVALID_CODE');

  const expiredHandler = createVerifyEmail({
    cognitoClient: {
      send: async () => {
        throw makeError('ExpiredCodeException');
      },
    },
  });
  const expiredRes = await expiredHandler({
    body: JSON.stringify({ email: 'user@fitnix.io', verificationCode: '123456' }),
  });
  assert.equal(expiredRes.statusCode, 400);
  assert.equal(parseBody(expiredRes).code, 'EXPIRED_CODE');
});

test('POST /auth/resend-verification handles success, throttling, already verified, and unknown email', async () => {
  const okHandler = createResend({
    cognitoClient: {
      send: async () => ({
        CodeDeliveryDetails: { DeliveryMedium: 'EMAIL', Destination: 'u***@fitnix.io' },
      }),
    },
  });
  const okRes = await okHandler({ body: JSON.stringify({ email: 'user@fitnix.io' }) });
  assert.equal(okRes.statusCode, 200);
  assert.equal(parseBody(okRes).data.sent, true);

  const throttledHandler = createResend({
    cognitoClient: {
      send: async () => {
        throw makeError('LimitExceededException');
      },
    },
  });
  const throttledRes = await throttledHandler({ body: JSON.stringify({ email: 'user@fitnix.io' }) });
  assert.equal(throttledRes.statusCode, 429);
  assert.equal(parseBody(throttledRes).code, 'RATE_LIMITED');

  const verifiedHandler = createResend({
    cognitoClient: {
      send: async () => {
        throw makeError('InvalidParameterException', 'User is already confirmed.');
      },
    },
  });
  const verifiedRes = await verifiedHandler({ body: JSON.stringify({ email: 'user@fitnix.io' }) });
  assert.equal(verifiedRes.statusCode, 409);
  assert.equal(parseBody(verifiedRes).code, 'ALREADY_VERIFIED');

  const unknownHandler = createResend({
    cognitoClient: {
      send: async () => {
        throw makeError('UserNotFoundException');
      },
    },
  });
  const unknownRes = await unknownHandler({ body: JSON.stringify({ email: 'nobody@fitnix.io' }) });
  assert.equal(unknownRes.statusCode, 200);
  assert.equal(parseBody(unknownRes).data.sent, true);
});

test('POST /auth/login returns tokens on valid credentials and prevents email enumeration on errors', async () => {
  const okHandler = createLogin({
    cognitoClient: {
      send: async () => ({
        AuthenticationResult: {
          AccessToken: 'access-jwt',
          IdToken: 'id-jwt',
          RefreshToken: 'refresh-tok',
          ExpiresIn: 3600,
          TokenType: 'Bearer',
        },
      }),
    },
  });
  const okRes = await okHandler({
    body: JSON.stringify({ email: 'user@fitnix.io', password: 'Password@123' }),
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(parseBody(okRes).data.accessToken, 'access-jwt');
  assert.equal(parseBody(okRes).data.idToken, 'id-jwt');

  const unverifiedHandler = createLogin({
    cognitoClient: {
      send: async () => {
        throw makeError('UserNotConfirmedException');
      },
    },
  });
  const unverifiedRes = await unverifiedHandler({
    body: JSON.stringify({ email: 'user@fitnix.io', password: 'Password@123' }),
  });
  assert.equal(unverifiedRes.statusCode, 403);
  assert.equal(parseBody(unverifiedRes).code, 'UNVERIFIED_EMAIL');

  const badPassHandler = createLogin({
    cognitoClient: {
      send: async () => {
        throw makeError('NotAuthorizedException', 'Incorrect username or password.');
      },
    },
  });
  const missingUserHandler = createLogin({
    cognitoClient: {
      send: async () => {
        throw makeError('UserNotFoundException', 'User does not exist.');
      },
    },
  });

  const badPassRes = await badPassHandler({
    body: JSON.stringify({ email: 'user@fitnix.io', password: 'WrongPassword!' }),
  });
  const missingUserRes = await missingUserHandler({
    body: JSON.stringify({ email: 'unknown@fitnix.io', password: 'WrongPassword!' }),
  });
  assert.equal(badPassRes.statusCode, 401);
  assert.equal(missingUserRes.statusCode, 401);
  assert.deepEqual(parseBody(badPassRes), parseBody(missingUserRes));
});

test('POST /auth/forgot-password sends reset code and does not leak missing users', async () => {
  const okHandler = createForgotPassword({
    cognitoClient: { send: async () => ({}) },
  });
  const okRes = await okHandler({ body: JSON.stringify({ email: 'user@fitnix.io' }) });
  assert.equal(okRes.statusCode, 200);

  const missingHandler = createForgotPassword({
    cognitoClient: {
      send: async () => {
        throw makeError('UserNotFoundException');
      },
    },
  });
  const missingRes = await missingHandler({ body: JSON.stringify({ email: 'ghost@fitnix.io' }) });
  assert.equal(missingRes.statusCode, 200);
  assert.deepEqual(parseBody(okRes), parseBody(missingRes));
});

test('POST /auth/reset-password resets password and validates newPassword and code', async () => {
  const sent = [];
  const okHandler = createResetPassword({
    cognitoClient: {
      send: async (cmd) => {
        sent.push(cmd);
        return {};
      },
    },
  });
  const okRes = await okHandler({
    body: JSON.stringify({
      email: 'user@fitnix.io',
      confirmationCode: '654321',
      newPassword: 'NewPassword@123',
    }),
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(parseBody(okRes).data.reset, true);
  assert.equal(sent[0].constructor.name, 'ConfirmForgotPasswordCommand');

  const weakRes = await okHandler({
    body: JSON.stringify({
      email: 'user@fitnix.io',
      confirmationCode: '654321',
      newPassword: '123',
    }),
  });
  assert.equal(weakRes.statusCode, 400);
  assert.equal(parseBody(weakRes).code, 'WEAK_PASSWORD');

  const badCodeHandler = createResetPassword({
    cognitoClient: {
      send: async () => {
        throw makeError('ExpiredCodeException');
      },
    },
  });
  const expiredRes = await badCodeHandler({
    body: JSON.stringify({
      email: 'user@fitnix.io',
      confirmationCode: '654321',
      newPassword: 'NewPassword@123',
    }),
  });
  assert.equal(expiredRes.statusCode, 400);
  assert.equal(parseBody(expiredRes).code, 'EXPIRED_CODE');
});
