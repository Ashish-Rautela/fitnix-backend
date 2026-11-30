import { ResendConfirmationCodeCommand } from '@aws-sdk/client-cognito-identity-provider';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getCognitoClient, getCognitoConfig, mapCognitoError } from '../../../_shared/utils/cognito.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import { normalizeEmail, parseJsonBody } from '../../../_shared/validation/common.mjs';

const GENERIC_RESEND_MESSAGE =
  'If an unverified account exists for this email, a verification code has been sent.';

export function createHandler({ cognitoClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const email = normalizeEmail(body.email);

    const client = cognitoClient || getCognitoClient();
    const { clientId } = getCognitoConfig();

    let result;
    try {
      result = await client.send(
        new ResendConfirmationCodeCommand({
          ClientId: clientId,
          Username: email,
        })
      );
    } catch (err) {
      if (err?.name === 'UserNotFoundException' || err?.__type === 'UserNotFoundException') {
        return ok({ sent: true }, GENERIC_RESEND_MESSAGE);
      }
      throw mapCognitoError(err, 'resend');
    }

    return ok(
      {
        sent: true,
        codeDeliveryDetails: result?.CodeDeliveryDetails
          ? {
              deliveryMedium: result.CodeDeliveryDetails.DeliveryMedium || null,
              destination: result.CodeDeliveryDetails.Destination || null,
            }
          : null,
      },
      GENERIC_RESEND_MESSAGE
    );
  });
}

export const handler = createHandler();
