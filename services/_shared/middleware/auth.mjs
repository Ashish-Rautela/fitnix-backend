import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import { STATUS } from '../constants/roles.mjs';
import {
  formatSaasSubscription,
  getDocClient,
  getGymsTableName,
  getUsersTableName,
  keys,
  mapDynamoError,
} from '../database/dynamo.mjs';
import { logger } from '../utils/logger.mjs';
import { AppError, fail, getCorsHeaders } from '../utils/response.mjs';

/**
 * Extracts and validates verified Cognito JWT claims injected by API Gateway HTTP API.
 * Never reads identity fields from the request body.
 */
export function getAuthContext(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims;
  if (!claims || typeof claims !== 'object') {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication required');
  }

  const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
  if (!sub) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Invalid or missing token subject');
  }

  if (claims.exp !== undefined) {
    const expSeconds = Number(claims.exp);
    if (!Number.isFinite(expSeconds) || expSeconds * 1000 <= Date.now()) {
      throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Authentication token has expired');
    }
  }

  const expectedClientId = process.env.COGNITO_CLIENT_ID;
  const tokenClientId = claims.aud || claims.client_id;
  if (expectedClientId && tokenClientId && tokenClientId !== expectedClientId) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Invalid token audience');
  }

  return {
    userId: sub,
    email: typeof claims.email === 'string' ? claims.email.toLowerCase() : null,
    username:
      typeof claims.preferred_username === 'string'
        ? claims.preferred_username
        : typeof claims['cognito:username'] === 'string'
          ? claims['cognito:username']
          : typeof claims.username === 'string'
            ? claims.username
            : null,
    name: typeof claims.name === 'string' ? claims.name : null,
    tokenUse: typeof claims.token_use === 'string' ? claims.token_use : null,
    claims,
  };
}

/**
 * Verifies a gym holds an active Deadlift SaaS subscription in GymsTable before accessing gated workspace endpoints.
 */
export async function authorizeActiveSubscription({
  docClient = getDocClient(),
  gymsTableName = getGymsTableName(),
  gymId,
  now = new Date(),
}) {
  let gymRes;
  try {
    gymRes = await docClient.send(
      new GetCommand({
        TableName: gymsTableName,
        Key: keys.gymProfile(gymId),
      })
    );
  } catch (err) {
    throw mapDynamoError(err);
  }

  const subscription = formatSaasSubscription(gymRes?.Item, now);
  if (!subscription.hasActiveAccess) {
    throw new AppError(
      402,
      ERROR_CODES.SUBSCRIPTION_REQUIRED,
      'Active Deadlift Basic subscription (Rs. 499/mo) required to access workspace features.'
    );
  }
  return subscription;
}

/**
 * Verifies user membership and optional role authorization for a specific gym in DynamoDB.
 */
export async function authorizeGymAccess({
  docClient = getDocClient(),
  tableName,
  usersTableName = tableName || getUsersTableName(),
  gymsTableName = tableName || getGymsTableName(),
  userId,
  gymId,
  allowedRoles = null,
  requireActiveSubscription = true,
}) {
  if (!userId || !gymId) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'userId and gymId are required');
  }

  const shouldCheckSubscription =
    requireActiveSubscription && process.env.ENFORCE_SAAS_SUBSCRIPTION === 'true';

  let result;
  let gymRes;
  try {
    [result, gymRes] = await Promise.all([
      docClient.send(
        new GetCommand({
          TableName: usersTableName,
          Key: keys.userGym(userId, gymId),
        })
      ),
      shouldCheckSubscription
        ? docClient.send(
            new GetCommand({
              TableName: gymsTableName,
              Key: keys.gymProfile(gymId),
            })
          )
        : Promise.resolve(null),
    ]);
  } catch (err) {
    throw mapDynamoError(err);
  }

  const membership = result?.Item;
  if (!membership || membership.status !== STATUS.ACTIVE) {
    throw new AppError(
      403,
      ERROR_CODES.GYM_ACCESS_DENIED,
      'You do not have access to the requested gym'
    );
  }

  if (Array.isArray(allowedRoles) && allowedRoles.length > 0 && !allowedRoles.includes(membership.role)) {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'You do not have permission to perform this action for this gym'
    );
  }

  if (shouldCheckSubscription) {
    const subscription = formatSaasSubscription(gymRes?.Item);
    if (!subscription.hasActiveAccess) {
      throw new AppError(
        402,
        ERROR_CODES.SUBSCRIPTION_REQUIRED,
        'Active Deadlift Basic subscription (Rs. 499/mo) required to access workspace features.'
      );
    }
  }

  return membership;
}

function withCorsOrigin(response, event) {
  if (!response || typeof response !== 'object') {
    return response;
  }
  const requestOrigin = event?.headers?.origin || event?.headers?.Origin;
  const corsHeaders = getCorsHeaders(requestOrigin);
  return {
    ...response,
    headers: {
      ...(response.headers || {}),
      'access-control-allow-origin': corsHeaders['access-control-allow-origin'],
      ...(corsHeaders.vary ? { vary: corsHeaders.vary } : {}),
    },
  };
}

/**
 * Standard Lambda wrapper for consistent JSON error handling and safe redacted logging.
 */
export function withHandler(fn) {
  return async (event, context) => {
    try {
      const response = await fn(event, context);
      return withCorsOrigin(response, event);
    } catch (err) {
      if (err instanceof AppError) {
        return withCorsOrigin(fail(err.statusCode, err.code, err.message), event);
      }

      logger.error('Unhandled Lambda error', {
        requestId: context?.awsRequestId || event?.requestContext?.requestId || null,
        errorName: err?.name || 'Error',
        errorMessage: err?.message || 'Unknown error',
      });

      return withCorsOrigin(
        fail(500, ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'),
        event
      );
    }
  };
}
