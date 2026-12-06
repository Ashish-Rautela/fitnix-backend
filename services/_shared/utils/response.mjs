export class AppError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   */
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function resolveAllowedOrigin(requestOrigin) {
  const raw = process.env.CORS_ALLOWED_ORIGIN || '*';
  const allowed = raw
    .split(/[\s,|]+/)
    .map((origin) => origin.trim())
    .filter((origin) => origin && origin !== 'NONE');

  if (allowed.length === 0 || allowed.includes('*')) {
    return '*';
  }
  if (allowed.length === 1) {
    return allowed[0];
  }
  if (typeof requestOrigin === 'string') {
    const normalizedReq = requestOrigin.trim().toLowerCase();
    const match = allowed.find((origin) => origin.toLowerCase() === normalizedReq);
    if (match) {
      return match;
    }
  }
  return allowed[0];
}

export function getCorsHeaders(requestOrigin) {
  const headers = {
    'content-type': 'application/json',
    'access-control-allow-origin': resolveAllowedOrigin(requestOrigin),
    'access-control-allow-headers': 'Content-Type,Authorization,Idempotency-Key',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'cache-control': 'no-store',
  };
  if ((process.env.CORS_ALLOWED_ORIGIN || '').split(/[\s,|]+/).filter((o) => o && o !== 'NONE').length > 1) {
    headers.vary = 'Origin';
  }
  return headers;
}

export function ok(data = {}, message = 'Operation completed successfully', statusCode = 200) {
  return {
    statusCode,
    headers: getCorsHeaders(),
    body: JSON.stringify({
      success: true,
      message,
      data,
    }),
  };
}

export function created(data = {}, message = 'Resource created successfully') {
  return ok(data, message, 201);
}

export function fail(statusCode, code, message, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      ...getCorsHeaders(),
      ...extraHeaders,
    },
    body: JSON.stringify({
      success: false,
      message,
      code,
    }),
  };
}
