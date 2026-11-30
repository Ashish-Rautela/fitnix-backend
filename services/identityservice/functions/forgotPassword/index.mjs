import { ForgotPasswordCommand } from '@aws-sdk/client-cognito-identity-provider';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient, getCognitoConfig, mapCognitoError } from '../../../_shared/utils/cognito.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import { normalizeEmail, parseJsonBody } from '../../../_shared/validation/common.mjs';

const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'If an account exists for this email, a password reset code has been sent.';

export function createHandler({ cognitoClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const email = normalizeEmail(body.email);

    const client = cognitoClient || getCognitoClient();
    const { clientId } = getCognitoConfig();

    try {
      await client.send(
        new ForgotPasswordCommand({
          ClientId: clientId,
          Username: email,
        })
      );
    } catch (err) {
      if (err?.name === 'UserNotFoundException' || err?.__type === 'UserNotFoundException') {
        return ok({ sent: true }, GENERIC_FORGOT_PASSWORD_MESSAGE);
      }
      throw mapCognitoError(err, 'forgotPassword');
    }

    return ok({ sent: true }, GENERIC_FORGOT_PASSWORD_MESSAGE);
  });
}

export const handler = createHandler();
