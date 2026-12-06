import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function splitUrls(raw) {
  return [
    ...new Set(
      String(raw || '')
        .split(/[\s,|]+/)
        .map((u) => u.trim().replace(/\/+$/, ''))
        .filter((u) => u && u !== 'NONE')
    ),
  ];
}

export function resolveDeployCorsParams({
  stage = 'dev',
  rawCorsAllowedOrigin = '',
  rawOAuthCallbackUrl = '',
  rawOAuthLogoutUrl = '',
} = {}) {
  const rawOrigins = splitUrls(rawCorsAllowedOrigin);
  const nonLocalOrigins = rawOrigins.filter((u) => u !== 'http://localhost:5173');
  const origins = (nonLocalOrigins.length > 0 ? nonLocalOrigins : rawOrigins).slice(0, 5);
  if (origins.length === 0) {
    origins.push('https://app.example.com');
  }

  const includeLocalhost =
    stage === 'prod' || (origins.length === 1 && origins[0] === 'http://localhost:5173')
      ? 'false'
      : 'true';

  const rawCallbacks = splitUrls(rawOAuthCallbackUrl).filter(
    (u) => u !== 'http://localhost:5173/auth/callback'
  );
  const callbacks = [...new Set([...rawCallbacks, ...origins.map((o) => `${o}/auth/callback`)])].slice(
    0,
    5
  );

  const rawLogouts = splitUrls(rawOAuthLogoutUrl).filter((u) => u !== 'http://localhost:5173');
  const logouts = [...new Set([...rawLogouts, ...origins])].slice(0, 5);

  return {
    FRONTEND_ORIGIN: origins[0],
    EXTRA_ORIGIN_2: origins[1] || 'NONE',
    EXTRA_ORIGIN_3: origins[2] || 'NONE',
    EXTRA_ORIGIN_4: origins[3] || 'NONE',
    EXTRA_ORIGIN_5: origins[4] || 'NONE',
    EXTRA_CORS_ORIGINS: origins.slice(1).join('|') || 'NONE',
    INCLUDE_LOCALHOST: includeLocalhost,
    CALLBACK_URL: callbacks[0],
    CALLBACK_URL_2: callbacks[1] || 'NONE',
    CALLBACK_URL_3: callbacks[2] || 'NONE',
    CALLBACK_URL_4: callbacks[3] || 'NONE',
    CALLBACK_URL_5: callbacks[4] || 'NONE',
    LOGOUT_URL: logouts[0],
    LOGOUT_URL_2: logouts[1] || 'NONE',
    LOGOUT_URL_3: logouts[2] || 'NONE',
    LOGOUT_URL_4: logouts[3] || 'NONE',
    LOGOUT_URL_5: logouts[4] || 'NONE',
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
