const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'defaultpassword',
  'newpassword',
  'oldpassword',
  'currentpassword',
  'qrsecret',
  'member_jwt_secret',
  'accesstoken',
  'idtoken',
  'refreshtoken',
  'token',
  'authorization',
  'verificationcode',
  'confirmationcode',
  'code',
  'clientsecret',
  'google_client_secret',
  'keysecret',
  'razorpaykeysecret',
  'razorpay_key_secret',
  'webhooksecret',
  'razorpay_webhook_secret',
  'razorpaysignature',
  'x-razorpay-signature',
  'secret',
]);

function redact(value) {
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redact(v);
    }
    return out;
  }
  return value;
}

export const logger = {
  info(message, meta = {}) {
    console.info(JSON.stringify({ level: 'INFO', message, ...redact(meta) }));
  },
  warn(message, meta = {}) {
    console.warn(JSON.stringify({ level: 'WARN', message, ...redact(meta) }));
  },
  error(message, meta = {}) {
    console.error(JSON.stringify({ level: 'ERROR', message, ...redact(meta) }));
  },
};
