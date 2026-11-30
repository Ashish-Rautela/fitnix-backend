import { SignUpCommand } from '@aws-sdk/client-cognito-identity-provider';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient, getCognitoConfig, mapCognitoError } from '../../../_shared/utils/cognito.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { created } from '../../../_shared/utils/response.mjs';
import {
  normalizeEmail,
  parseJsonBody,
  validatePassword,
  validateUsername,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ cognitoClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const username = validateUsername(body.username);
    const email = normalizeEmail(body.email);
    const password = validatePassword(body.password);

    const client = cognitoClient || getCognitoClient();
    const { clientId } = getCognitoConfig();

    let result;
    try {
      result = await client.send(
        new SignUpCommand({
          ClientId: clientId,
          Username: email,
          Password: password,
          UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'preferred_username', Value: username },
          ],
        })
      );
    } catch (err) {
      throw mapCognitoError(err, 'register');
    }

    logger.info('User registered in Cognito', {
      userId: result?.UserSub || null,
      userConfirmed: Boolean(result?.UserConfirmed),
    });

    return created(
      {
        userId: result?.UserSub || null,
        userConfirmed: Boolean(result?.UserConfirmed),
        codeDeliveryDetails: result?.CodeDeliveryDetails
          ? {
              deliveryMedium: result.CodeDeliveryDetails.DeliveryMedium || null,
              destination: result.CodeDeliveryDetails.Destination || null,
            }
          : null,
      },
      'Registration successful. Please verify your email with the code sent to your inbox.'
    );
  });
}

export const handler = createHandler();
