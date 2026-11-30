import { ERROR_CODES } from '../constants/errors.mjs';
import { AppError } from '../utils/response.mjs';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_REGEX = /^[A-Za-z0-9._\-\s]{2,50}$/;

function collapseSpaces(str) {
  return str.trim().replace(/\s+/g, ' ');
}

export function parseJsonBody(event) {
  if (!event || event.body === undefined || event.body === null || event.body === '') {
    throw new AppError(400, ERROR_CODES.INVALID_JSON, 'Request body is required');
  }

  let parsed = event.body;
  if (typeof parsed === 'string') {
    const raw = event.isBase64Encoded
      ? Buffer.from(parsed, 'base64').toString('utf8')
      : parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AppError(400, ERROR_CODES.INVALID_JSON, 'Request body must be valid JSON');
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError(400, ERROR_CODES.INVALID_JSON, 'Request body must be a JSON object');
  }

  return parsed;
}

export function validateNonEmptyString(value, fieldName, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, `${fieldName} must be a string`);
  }
  const normalized = collapseSpaces(value);
  if (normalized.length < min || normalized.length > max) {
    throw new AppError(
      400,
      ERROR_CODES.INVALID_INPUT,
      `${fieldName} must be between ${min} and ${max} characters`
    );
  }
  return normalized;
}

export function normalizeEmail(email) {
  if (typeof email !== 'string') {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'email must be a valid email address');
  }
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !EMAIL_REGEX.test(normalized)) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'email must be a valid email address');
  }
  return normalized;
}

export function validateUsername(username) {
  const normalized = validateNonEmptyString(username, 'username', { min: 2, max: 50 });
  if (!USERNAME_REGEX.test(normalized)) {
    throw new AppError(
      400,
      ERROR_CODES.INVALID_INPUT,
      'username may only contain letters, numbers, spaces, dots, underscores, and hyphens'
    );
  }
  return normalized;
}

export function validatePassword(password, fieldName = 'password') {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new AppError(
      400,
      ERROR_CODES.WEAK_PASSWORD,
      `${fieldName} must be between 8 and 128 characters`
    );
  }
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSymbol = /[^A-Za-z0-9]/.test(password);

  if (!hasLower || !hasUpper || !hasDigit || !hasSymbol) {
    throw new AppError(
      400,
      ERROR_CODES.WEAK_PASSWORD,
      `${fieldName} must include uppercase, lowercase, a number, and a special character`
    );
  }
  return password;
}

export function validateVerificationCode(code, fieldName = 'verificationCode') {
  if (typeof code !== 'string') {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, `${fieldName} must be a string`);
  }
  const trimmed = code.trim();
  if (trimmed.length < 4 || trimmed.length > 12) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, `${fieldName} is invalid`);
  }
  return trimmed;
}

export function validateLocation(location) {
  if (!location || typeof location !== 'object' || Array.isArray(location)) {
    throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'gymLocation must be an object');
  }

  const city = validateNonEmptyString(location.city, 'gymLocation.city', { min: 2, max: 100 });
  const normalized = { city };

  const optionalFields = [
    ['address', 2, 200],
    ['state', 2, 100],
    ['country', 2, 100],
    ['postalCode', 2, 20],
  ];

  for (const [key, min, max] of optionalFields) {
    if (location[key] !== undefined && location[key] !== null && location[key] !== '') {
      normalized[key] = validateNonEmptyString(location[key], `gymLocation.${key}`, { min, max });
    }
  }

  if (normalized.country && normalized.country.length === 2) {
    normalized.country = normalized.country.toUpperCase();
  }

  if (location.coordinates !== undefined && location.coordinates !== null) {
    if (typeof location.coordinates !== 'object' || Array.isArray(location.coordinates)) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'gymLocation.coordinates must be an object');
    }
    const rawLat = location.coordinates.lat ?? location.coordinates.latitude;
    const rawLng = location.coordinates.lng ?? location.coordinates.longitude;

    if (
      typeof rawLat !== 'number' ||
      typeof rawLng !== 'number' ||
      !Number.isFinite(rawLat) ||
      !Number.isFinite(rawLng) ||
      rawLat < -90 ||
      rawLat > 90 ||
      rawLng < -180 ||
      rawLng > 180
    ) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        'gymLocation.coordinates must include valid lat (-90..90) and lng (-180..180)'
      );
    }

    normalized.coordinates = {
      lat: Number(rawLat.toFixed(6)),
      lng: Number(rawLng.toFixed(6)),
    };
  }

  return normalized;
}
