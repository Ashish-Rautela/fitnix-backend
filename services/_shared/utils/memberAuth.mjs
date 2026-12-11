import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../constants/errors.mjs';
import { getGymsTableName, keys, mapDynamoError } from '../database/dynamo.mjs';
import { AppError } from './response.mjs';

const SCRYPT_KEYLEN = 64;
// Keep member sessions valid long-term (5 years by default) so daily QR check-ins stay frictionless.
// Status/active checks still hit DynamoDB on each request.
const DEFAULT_TOKEN_TTL_SECONDS = 5 * 365 * 24 * 60 * 60;

function resolveTokenTtlSeconds() {
  const configured = Number(process.env.MEMBER_TOKEN_TTL_SECONDS);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  return DEFAULT_TOKEN_TTL_SECONDS;
}

let cachedSecretsClient;
let cachedJwtSecret;

export function normalizePhoneKey(phone) {
  if (typeof phone !== 'string') return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return digits;
}

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'Password cannot be empty');
  }
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(derived, expected);
}

export async function getMemberJwtSecret(secretsClient) {
  if (process.env.MEMBER_JWT_SECRET) {
    return process.env.MEMBER_JWT_SECRET;
  }
  if (cachedJwtSecret) {
    return cachedJwtSecret;
  }

  const secretArn = process.env.MEMBER_JWT_SECRET_ARN;
  if (!secretArn) {
    throw new AppError(
      500,
      ERROR_CODES.CONFIGURATION_ERROR,
      'MEMBER_JWT_SECRET or MEMBER_JWT_SECRET_ARN is not configured'
    );
  }

  const client = secretsClient || (cachedSecretsClient ||= new SecretsManagerClient({}));
  const res = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const raw = res?.SecretString;
  if (!raw) {
    throw new AppError(500, ERROR_CODES.CONFIGURATION_ERROR, 'Member JWT secret value is empty');
  }

  try {
    const parsed = JSON.parse(raw);
    cachedJwtSecret = parsed.secret || parsed.MEMBER_JWT_SECRET || raw;
  } catch {
    cachedJwtSecret = raw;
  }
  return cachedJwtSecret;
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

export async function signMemberToken(
  { memberId, gymId, phone },
  { ttlSeconds = resolveTokenTtlSeconds(), secretsClient } = {}
) {
  const secret = await getMemberJwtSecret(secretsClient);
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: memberId,
      gymId,
      phone,
      type: 'MEMBER',
      iat: now,
      exp: now + ttlSeconds,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return {
    token: `${signingInput}.${signature}`,
    expiresIn: ttlSeconds,
  };
}

export async function verifyMemberToken(token, { secretsClient } = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication required');
  }

  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Invalid authentication token');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const secret = await getMemberJwtSecret(secretsClient);
  const expectedSig = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  const actualBuf = Buffer.from(sigB64);
  const expectedBuf = Buffer.from(expectedSig);
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Invalid authentication token signature');
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Malformed authentication token');
  }

  if (!payload || payload.type !== 'MEMBER' || typeof payload.sub !== 'string' || !payload.gymId) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Invalid member token claims');
  }

  if (typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
    throw new AppError(401, ERROR_CODES.INVALID_TOKEN, 'Authentication token has expired');
  }

  return {
    memberId: payload.sub,
    gymId: payload.gymId,
    phone: payload.phone || null,
  };
}

export async function getMemberAuthContext(event, { secretsClient } = {}) {
  const header = event?.headers?.authorization || event?.headers?.Authorization;
  if (typeof header !== 'string') {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication required');
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Bearer token required');
  }
  return verifyMemberToken(match[1], { secretsClient });
}

export function resetMemberJwtSecretCache() {
  cachedJwtSecret = undefined;
}

/**
 * Resolves a gym's default member password hash:
 * uses custom SETTINGS.defaultMemberPasswordHash if set, else hashes GYM#PROFILE.gymName.
 */
export async function resolveGymDefaultPassword({
  docClient,
  tableName,
  gymsTableName = tableName || getGymsTableName(),
  gymId,
}) {
  let settingsRes;
  let profileRes;
  try {
    [settingsRes, profileRes] = await Promise.all([
      docClient.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymSettings(gymId) })),
      docClient.send(new GetCommand({ TableName: gymsTableName, Key: keys.gymProfile(gymId) })),
    ]);
  } catch (err) {
    throw mapDynamoError(err);
  }

  const settings = settingsRes?.Item;
  const profile = profileRes?.Item;

  if (settings?.defaultMemberPasswordHash) {
    return {
      passwordHash: settings.defaultMemberPasswordHash,
      defaultPassword: settings.defaultMemberPassword ?? null,
      usingCustomDefault: true,
      gymName: profile?.gymName || null,
      updatedAt: settings.defaultMemberPasswordUpdatedAt || settings.updatedAt || null,
    };
  }

  if (profile?.gymName) {
    return {
      passwordHash: hashPassword(profile.gymName),
      defaultPassword: profile.gymName,
      usingCustomDefault: false,
      gymName: profile.gymName,
      updatedAt: null,
    };
  }

  return {
    passwordHash: null,
    defaultPassword: null,
    usingCustomDefault: false,
    gymName: null,
    updatedAt: null,
  };
}

/**
 * Verifies a member's password against either their personal password (once changed)
 * or the gym's current active default password when mustChangePassword is true.
 */
export async function verifyMemberPassword({
  docClient,
  tableName,
  gymsTableName = tableName || getGymsTableName(),
  member,
  password,
}) {
  if (!member || typeof password !== 'string' || password.length === 0) {
    return false;
  }

  if (member.mustChangePassword === false) {
    return verifyPassword(password, member.passwordHash);
  }

  const defaultCreds = await resolveGymDefaultPassword({
    docClient,
    gymsTableName,
    gymId: member.gymId,
  });

  if (defaultCreds.passwordHash) {
    return verifyPassword(password, defaultCreds.passwordHash);
  }

  return member.passwordHash ? verifyPassword(password, member.passwordHash) : false;
}
