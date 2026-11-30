import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import { AppError } from '../utils/response.mjs';

let cachedDocClient;

export function getDocClient() {
  if (!cachedDocClient) {
    const client = new DynamoDBClient({});
    cachedDocClient = DynamoDBDocumentClient.from(client, {
      marshallOptions: {
        removeUndefinedValues: true,
      },
    });
  }
  return cachedDocClient;
}

export function getGymCoreTableName() {
  const tableName = process.env.GYM_CORE_TABLE;
  if (!tableName) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'GYM_CORE_TABLE environment variable is not configured'
    );
  }
  return tableName;
}

export function getSaaSBillingTableName() {
  const tableName = process.env.SAAS_BILLING_TABLE;
  if (!tableName) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'SAAS_BILLING_TABLE environment variable is not configured'
    );
  }
  return tableName;
}

export const keys = {
  userProfile: (userId) => ({ PK: `USER#${userId}`, SK: 'PROFILE' }),
  userGym: (userId, gymId) => ({ PK: `USER#${userId}`, SK: `GYM#${gymId}` }),
  gymUser: (gymId, userId) => ({ PK: `GYM#${gymId}`, SK: `USER#${userId}` }),
  gymProfile: (gymId) => ({ PK: `GYM#${gymId}`, SK: 'PROFILE' }),
  gymSettings: (gymId) => ({ PK: `GYM#${gymId}`, SK: 'SETTINGS' }),
};

export function formatUserProfile(item) {
  if (!item) return null;
  return {
    userId: item.userId,
    email: item.email ?? null,
    username: item.username ?? null,
    name: item.name ?? null,
    authProvider: item.authProvider ?? null,
    onboardingCompleted: Boolean(item.onboardingCompleted),
    defaultGymId: item.defaultGymId ?? null,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function formatUserGym(item) {
  if (!item) return null;
  return {
    gymId: item.gymId,
    gymName: item.gymName,
    role: item.role,
    status: item.status,
    joinedAt: item.joinedAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function mapDynamoError(err) {
  if (err instanceof AppError) {
    return err;
  }

  const name = err?.name || err?.__type || '';

  if (name === 'TransactionCanceledException') {
    const reasons = err?.CancellationReasons || [];
    if (reasons[0]?.Code === 'ConditionalCheckFailed') {
      return new AppError(
        409,
        ERROR_CODES.DUPLICATE_ONBOARDING,
        'Onboarding has already been completed for this account'
      );
    }
    if (reasons.some((r) => r?.Code === 'ConditionalCheckFailed')) {
      return new AppError(
        409,
        ERROR_CODES.TRANSACTION_FAILED,
        'Request conflicted with existing records'
      );
    }
    return new AppError(
      503,
      ERROR_CODES.TRANSACTION_FAILED,
      'Unable to complete database transaction. Please try again.'
    );
  }

  if (name === 'ConditionalCheckFailedException') {
    return new AppError(
      409,
      ERROR_CODES.TRANSACTION_FAILED,
      'Record state changed concurrently. Please retry.'
    );
  }

  if (
    name === 'ProvisionedThroughputExceededException' ||
    name === 'RequestLimitExceeded' ||
    name === 'ThrottlingException'
  ) {
    return new AppError(
      429,
      ERROR_CODES.RATE_LIMITED,
      'Service is temporarily busy. Please wait and retry.'
    );
  }

  return new AppError(
    503,
    ERROR_CODES.INTERNAL_ERROR,
    'Database operation failed. Please try again later.'
  );
}
