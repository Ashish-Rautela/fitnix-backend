import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { ERROR_CODES } from '../constants/errors.mjs';
import { AppError } from '../utils/response.mjs';

let cachedCognitoClient;

export function getCognitoClient() {
  if (!cachedCognitoClient) {
    cachedCognitoClient = new CognitoIdentityProviderClient({});
  }
  return cachedCognitoClient;
}

export function getCognitoConfig() {
  const clientId = process.env.COGNITO_CLIENT_ID;
  if (!clientId) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'COGNITO_CLIENT_ID environment variable is not configured'
    );
  }
  return {
    clientId,
    userPoolId: process.env.COGNITO_USER_POOL_ID || null,
  };
}

/**
 * Maps AWS Cognito errors into safe client-facing AppError instances
 * without leaking internal AWS details or user existence on sensitive routes.
 * @param {unknown} err
 * @param {'register'|'verifyEmail'|'resend'|'login'|'forgotPassword'|'resetPassword'} operation
 */
export function mapCognitoError(err, operation = 'login') {
  if (err instanceof AppError) {
    return err;
  }

  const name = err?.name || err?.__type || '';
  const msg = String(err?.message || '');

  switch (name) {
    case 'UsernameExistsException':
    case 'AliasExistsException':
      return new AppError(
        409,
        ERROR_CODES.EMAIL_ALREADY_EXISTS,
        'An account with this email already exists'
      );

    case 'InvalidPasswordException':
      return new AppError(
        400,
        ERROR_CODES.WEAK_PASSWORD,
        'Password does not meet security policy requirements'
      );

    case 'UserNotConfirmedException':
      return new AppError(
        403,
        ERROR_CODES.UNVERIFIED_EMAIL,
        'Email address is not verified. Please verify your email first.'
      );

    case 'CodeMismatchException':
      return new AppError(
        400,
        ERROR_CODES.INVALID_CODE,
        'The verification or confirmation code is incorrect'
      );

    case 'ExpiredCodeException':
      return new AppError(
        400,
        ERROR_CODES.EXPIRED_CODE,
        'The code has expired. Please request a new one.'
      );

    case 'LimitExceededException':
    case 'TooManyRequestsException':
      return new AppError(
        429,
        ERROR_CODES.RATE_LIMITED,
        'Too many requests. Please wait a moment and try again.'
      );

    case 'TooManyFailedAttemptsException':
      return new AppError(
        429,
        ERROR_CODES.TOO_MANY_ATTEMPTS,
        'Too many failed attempts. Please request a new code or try again later.'
      );

    case 'NotAuthorizedException':
      if (operation === 'login') {
        return new AppError(
          401,
          ERROR_CODES.INVALID_CREDENTIALS,
          'Invalid email or password'
        );
      }
      if ((operation === 'verifyEmail' || operation === 'resend') && /confirm/i.test(msg)) {
        return new AppError(
          409,
          ERROR_CODES.ALREADY_VERIFIED,
          'This email address is already verified'
        );
      }
      return new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication failed');

    case 'UserNotFoundException':
      if (operation === 'login') {
        return new AppError(
          401,
          ERROR_CODES.INVALID_CREDENTIALS,
          'Invalid email or password'
        );
      }
      if (operation === 'verifyEmail') {
        return new AppError(
          400,
          ERROR_CODES.INVALID_CODE,
          'Invalid verification request or code'
        );
      }
      if (operation === 'resetPassword') {
        return new AppError(
          400,
          ERROR_CODES.PASSWORD_RESET_FAILED,
          'Unable to reset password with the provided details'
        );
      }
      return new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid authentication request');

    case 'InvalidParameterException':
      if ((operation === 'verifyEmail' || operation === 'resend') && /already confirmed/i.test(msg)) {
        return new AppError(
          409,
          ERROR_CODES.ALREADY_VERIFIED,
          'This email address is already verified'
        );
      }
      if (operation === 'forgotPassword' && /verified|no registered/i.test(msg)) {
        return new AppError(
          400,
          ERROR_CODES.UNVERIFIED_EMAIL,
          'Cannot reset password because the account email is not verified'
        );
      }
      return new AppError(400, ERROR_CODES.INVALID_INPUT, 'Invalid request parameters');

    case 'PasswordResetRequiredException':
      return new AppError(
        403,
        ERROR_CODES.PASSWORD_RESET_FAILED,
        'A password reset is required before signing in'
      );

    default:
      return new AppError(
        503,
        ERROR_CODES.AUTH_SERVICE_ERROR,
        'Authentication service is temporarily unavailable'
      );
  }
}
