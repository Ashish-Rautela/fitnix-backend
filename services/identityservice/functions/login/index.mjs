import { InitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient, getCognitoConfig, mapCognitoError } from '../../../_shared/utils/cognito.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { normalizeEmail, parseJsonBody } from '../../../_shared/validation/common.mjs';

export function createHandler({ cognitoClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const email = normalizeEmail(body.email);

    if (typeof body.password !== 'string' || body.password.length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'password is required');
    }

    const client = cognitoClient || getCognitoClient();
    const { clientId } = getCognitoConfig();

    let result;
    try {
      result = await client.send(
        new InitiateAuthCommand({
          AuthFlow: 'USER_PASSWORD_AUTH',
          ClientId: clientId,
          AuthParameters: {
            USERNAME: email,
            PASSWORD: body.password,
          },
        })
      );
    } catch (err) {
      throw mapCognitoError(err, 'login');
    }

    if (result?.ChallengeName) {
      throw new AppError(
        403,
        ERROR_CODES.AUTH_CHALLENGE_REQUIRED,
        `Authentication challenge required: ${result.ChallengeName}`
      );
    }

    const authResult = result?.AuthenticationResult;
    if (!authResult?.AccessToken || !authResult?.IdToken) {
      throw new AppError(
        503,
        ERROR_CODES.AUTH_SERVICE_ERROR,
        'Authentication response was incomplete'
      );
    }

    return ok(
      {
        accessToken: authResult.AccessToken,
        idToken: authResult.IdToken,
        refreshToken: authResult.RefreshToken || null,
        expiresIn: authResult.ExpiresIn || 3600,
        tokenType: authResult.TokenType || 'Bearer',
      },
      'Login successful'
    );
  });
}

export const handler = createHandler();
