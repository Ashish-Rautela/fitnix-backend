import { ConfirmSignUpCommand } from '@aws-sdk/client-cognito-identity-provider';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient, getCognitoConfig, mapCognitoError } from '../../../_shared/utils/cognito.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import {
  normalizeEmail,
  parseJsonBody,
  validateVerificationCode,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ cognitoClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const email = normalizeEmail(body.email);
    const verificationCode = validateVerificationCode(body.verificationCode, 'verificationCode');

    const client = cognitoClient || getCognitoClient();
    const { clientId } = getCognitoConfig();

    try {
      await client.send(
        new ConfirmSignUpCommand({
          ClientId: clientId,
          Username: email,
          ConfirmationCode: verificationCode,
        })
      );
    } catch (err) {
      throw mapCognitoError(err, 'verifyEmail');
    }

    return ok(
      {
        verified: true,
        email,
      },
      'Email verified successfully. You can now sign in.'
    );
  });
}

export const handler = createHandler();
