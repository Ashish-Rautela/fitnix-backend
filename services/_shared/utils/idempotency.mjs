import { createHash } from 'node:crypto';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import { ENTITY_TYPES } from '../constants/roles.mjs';
import { keys, mapDynamoError } from '../database/dynamo.mjs';
import { AppError } from './response.mjs';

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_.:-]{8,128}$/;

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalize(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function hashRequestPayload(payload) {
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}

export function hashIdempotencyKey(key) {
  return createHash('sha256').update(String(key)).digest('hex');
}

/**
 * Extracts and strictly validates an Idempotency-Key from HTTP headers or request body.
 */
export function extractIdempotencyKey(event, body = {}, { required = false } = {}) {
  const raw =
    event?.headers?.['idempotency-key'] ??
    event?.headers?.['Idempotency-Key'] ??
    event?.headers?.['IDEMPOTENCY-KEY'] ??
    body?.idempotencyKey;

  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (required) {
      throw new AppError(
        400,
        ERROR_CODES.IDEMPOTENCY_KEY_REQUIRED,
        'Idempotency-Key header is required for payment mutations'
      );
    }
    return null;
  }

  const normalized = String(raw).trim();
  if (!IDEMPOTENCY_KEY_REGEX.test(normalized)) {
    throw new AppError(
      400,
      ERROR_CODES.INVALID_INPUT,
      'Idempotency-Key must be 8–128 characters using letters, numbers, or . _ : -'
    );
  }
  return normalized;
}

/**
 * Acquires a distributed DynamoDB idempotency lock before calling external payment APIs.
 * Replays stored results for identical completed requests and rejects key reuse with mismatched payloads.
 */
export async function acquireIdempotencyLock({
  docClient,
  tableName,
  gymId,
  scope,
  key,
  payload,
  lockTtlSeconds = 60,
  recordTtlDays = 7,
  now = new Date(),
}) {
  const keyHash = hashIdempotencyKey(key);
  const requestHash = hashRequestPayload(payload);
  const recordKey = keys.idempotencyRecord(gymId, scope, keyHash);
  const nowIso = now.toISOString();
  const lockExpiresAt = new Date(now.getTime() + lockTtlSeconds * 1000).toISOString();
  const ttl = Math.floor(now.getTime() / 1000) + recordTtlDays * 86400;

  const lockItem = {
    ...recordKey,
    entityType: ENTITY_TYPES.IDEMPOTENCY,
    scope,
    gymId,
    idempotencyKeyHash: keyHash,
    requestHash,
    status: 'IN_PROGRESS',
    lockExpiresAt,
    ttl,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: lockItem,
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );
    return { replay: false, recordKey, requestHash, lockExpiresAt, ttl };
  } catch (err) {
    if (err?.name !== 'ConditionalCheckFailedException') {
      throw mapDynamoError(err);
    }
  }

  let existingRes;
  try {
    existingRes = await docClient.send(
      new GetCommand({
        TableName: tableName,
        Key: recordKey,
      })
    );
  } catch (err) {
    throw mapDynamoError(err);
  }

  const existing = existingRes?.Item;
  if (!existing) {
    throw new AppError(
      409,
      ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'Concurrent idempotent request detected. Please retry cleanly.'
    );
  }

  if (existing.requestHash !== requestHash) {
    throw new AppError(
      409,
      ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'Idempotency-Key was already used with a different request payload'
    );
  }

  if (existing.status === 'COMPLETED' && existing.responseSnapshot) {
    return {
      replay: true,
      response: existing.responseSnapshot,
      recordKey,
      requestHash,
    };
  }

  if (existing.lockExpiresAt && existing.lockExpiresAt > nowIso) {
    throw new AppError(
      409,
      ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'A request with this Idempotency-Key is already in progress. Please wait and retry.'
    );
  }

  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: recordKey,
        UpdateExpression:
          'SET #st = :inProg, lockExpiresAt = :lockExp, updatedAt = :now, #ttl = :ttl',
        ConditionExpression: 'requestHash = :rh AND #st = :inProg AND lockExpiresAt <= :now',
        ExpressionAttributeNames: {
          '#st': 'status',
          '#ttl': 'ttl',
        },
        ExpressionAttributeValues: {
          ':rh': requestHash,
          ':inProg': 'IN_PROGRESS',
          ':lockExp': lockExpiresAt,
          ':now': nowIso,
          ':ttl': ttl,
        },
      })
    );
  } catch (err) {
    if (err?.name === 'ConditionalCheckFailedException') {
      throw new AppError(
        409,
        ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'A request with this Idempotency-Key is already being processed.'
      );
    }
    throw mapDynamoError(err);
  }

  return { replay: false, recordKey, requestHash, lockExpiresAt, ttl };
}

/**
 * Builds an atomic TransactWrite Update item marking an idempotency record COMPLETED.
 */
export function buildCompleteIdempotencyTransactItem({
  tableName,
  recordKey,
  requestHash,
  statusCode,
  data,
  message,
  nowIso,
}) {
  return {
    Update: {
      TableName: tableName,
      Key: recordKey,
      UpdateExpression:
        'SET #st = :completed, responseSnapshot = :snap, completedAt = :now, updatedAt = :now',
      ConditionExpression: 'requestHash = :rh AND #st = :inProg',
      ExpressionAttributeNames: {
        '#st': 'status',
      },
      ExpressionAttributeValues: {
        ':completed': 'COMPLETED',
        ':inProg': 'IN_PROGRESS',
        ':rh': requestHash,
        ':snap': { statusCode, data, message },
        ':now': nowIso,
      },
    },
  };
}

/**
 * Best-effort release of an IN_PROGRESS lock when a transient pre-commit failure occurs.
 */
export async function releaseIdempotencyLock({ docClient, tableName, recordKey, requestHash }) {
  if (!recordKey || !requestHash) return;
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: tableName,
        Key: recordKey,
        ConditionExpression: 'requestHash = :rh AND #st = :inProg',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':rh': requestHash,
          ':inProg': 'IN_PROGRESS',
        },
      })
    );
  } catch {
    // Ignore cleanup errors so original failure is preserved.
  }
}
