import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizeUrlEntry(rawEntry, { originOnly = false } = {}) {
  let candidate = String(rawEntry || '').trim().replace(/\/+$/, '');
  if (!candidate || candidate === 'NONE') return null;

  // Repair common scheme typo missing slashes (e.g. "https:localhost:5173" or "https:/example.com").
  candidate = candidate.replace(/^(https?):\/{0,2}([^/])/i, '$1://$2');
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid URL in deploy configuration: "${rawEntry}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol in deploy configuration: "${rawEntry}"`);
  }

  if (originOnly) {
    return parsed.origin;
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}${parsed.search}`;
}

function splitUrls(raw, options = {}) {
  return [
    ...new Set(
      String(raw || '')
        .split(/[\s,|]+/)
        .map((entry) => normalizeUrlEntry(entry, options))
        .filter(Boolean)
    ),
  ];
}

const MAX_DEPLOY_DOMAINS = 10;

function mapExtraSlots(values, prefix) {
  const result = {};
  for (let slot = 2; slot <= MAX_DEPLOY_DOMAINS; slot += 1) {
    result[`${prefix}_${slot}`] = values[slot - 1] || 'NONE';
  }
  return result;
}

export function resolveDeployCorsParams({
  stage = 'dev',
  rawCorsAllowedOrigin = '',
  rawOAuthCallbackUrl = '',
  rawOAuthLogoutUrl = '',
} = {}) {
  const rawOrigins = splitUrls(rawCorsAllowedOrigin, { originOnly: true });
  const nonLocalOrigins = rawOrigins.filter((u) => u !== 'http://localhost:5173');
  const origins = nonLocalOrigins.length > 0 ? nonLocalOrigins : rawOrigins;
  if (origins.length === 0) {
    origins.push('https://app.example.com');
  }
  if (origins.length > MAX_DEPLOY_DOMAINS) {
    throw new Error(
      `CORS_ALLOWED_ORIGIN supports at most ${MAX_DEPLOY_DOMAINS} non-localhost origins (got ${origins.length}).`
    );
  }

  const includeLocalhost =
    stage === 'prod' || (origins.length === 1 && origins[0] === 'http://localhost:5173')
      ? 'false'
      : 'true';

  const rawCallbacks = splitUrls(rawOAuthCallbackUrl).filter(
    (u) => u !== 'http://localhost:5173/auth/callback'
  );
  const callbacks = [...new Set([...rawCallbacks, ...origins.map((o) => `${o}/auth/callback`)])];
  if (callbacks.length > MAX_DEPLOY_DOMAINS) {
    throw new Error(
      `OAuth callback URLs support at most ${MAX_DEPLOY_DOMAINS} entries (got ${callbacks.length}).`
    );
  }

  const rawLogouts = splitUrls(rawOAuthLogoutUrl, { originOnly: true }).filter(
    (u) => u !== 'http://localhost:5173'
  );
  const logouts = [...new Set([...rawLogouts, ...origins])];
  if (logouts.length > MAX_DEPLOY_DOMAINS) {
    throw new Error(
      `OAuth logout URLs support at most ${MAX_DEPLOY_DOMAINS} entries (got ${logouts.length}).`
    );
  }

  return {
    FRONTEND_ORIGIN: origins[0],
    ...mapExtraSlots(origins, 'EXTRA_ORIGIN'),
    EXTRA_CORS_ORIGINS: origins.slice(1).join('|') || 'NONE',
    INCLUDE_LOCALHOST: includeLocalhost,
    CALLBACK_URL: callbacks[0],
    ...mapExtraSlots(callbacks, 'CALLBACK_URL'),
    LOGOUT_URL: logouts[0],
    ...mapExtraSlots(logouts, 'LOGOUT_URL'),
  };
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const params = resolveDeployCorsParams({
    stage: process.env.DEPLOY_STAGE || 'dev',
    rawCorsAllowedOrigin: process.env.RAW_CORS_ALLOWED_ORIGIN || '',
    rawOAuthCallbackUrl: process.env.RAW_OAUTH_CALLBACK_URL || '',
    rawOAuthLogoutUrl: process.env.RAW_OAUTH_LOGOUT_URL || '',
  });

  if (process.env.GITHUB_ENV) {
    const lines = Object.entries(params)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    appendFileSync(process.env.GITHUB_ENV, `${lines}\n`);
  }

  console.log('Resolved CORS/OAuth params:', JSON.stringify(params));
}
