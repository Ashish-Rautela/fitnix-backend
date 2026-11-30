import { ConfirmForgotPasswordCommand } from '@aws-sdk/client-cognito-identity-provider';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient, getCognitoConfig, mapCognitoError } from '../../../_shared/utils/cognito.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import {
  normalizeEmail,
  parseJsonBody,
  validatePassword,
  validateVerificationCode,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ cognitoClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const email = normalizeEmail(body.email);
    const confirmationCode = validateVerificationCode(body.confirmationCode, 'confirmationCode');
    const newPassword = validatePassword(body.newPassword, 'newPassword');

    const client = cognitoClient || getCognitoClient();
    const { clientId } = getCognitoConfig();

    try {
      await client.send(
        new ConfirmForgotPasswordCommand({
          ClientId: clientId,
          Username: email,
          ConfirmationCode: confirmationCode,
          Password: newPassword,
        })
      );
    } catch (err) {
      throw mapCognitoError(err, 'resetPassword');
    }

    return ok(
      { reset: true },
      'Password reset successful. You can now sign in with your new password.'
    );
  });
}

export const handler = createHandler();
