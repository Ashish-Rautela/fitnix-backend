import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withHandler } from '../../services/_shared/middleware/auth.mjs';
import { ok } from '../../services/_shared/utils/response.mjs';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const IDENTITY_DIR = join(BACKEND_ROOT, 'services', 'identityservice');

test('serverless.yml configures Cognito User Pool, Google OAuth PKCE client, JWT authorizer, and valid handlers', () => {
  const yml = readFileSync(join(IDENTITY_DIR, 'serverless.yml'), 'utf8');

  // Required Cognito + Google OAuth resources
  assert.match(yml, /Type:\s*AWS::Cognito::UserPool\b/);
  assert.match(yml, /Type:\s*AWS::Cognito::UserPoolClient\b/);
  assert.match(yml, /Type:\s*AWS::Cognito::UserPoolDomain\b/);
  assert.match(yml, /Type:\s*AWS::Cognito::UserPoolIdentityProvider\b/);
  assert.match(yml, /ProviderType:\s*Google\b/);

  // Public SPA PKCE settings (never expose client secret)
  assert.match(yml, /GenerateSecret:\s*false\b/);
  assert.match(yml, /AllowedOAuthFlows:\s*\r?\n\s*-\s*code\b/);
  assert.match(yml, /PreventUserExistenceErrors:\s*ENABLED\b/);
  assert.match(yml, /cognitoJwtAuthorizer:/);

  // Google credentials must only be placeholder/env references, never real secrets
  assert.match(yml, /GOOGLE_CLIENT_ID/);
  assert.match(yml, /GOOGLE_CLIENT_SECRET/);
  assert.doesNotMatch(yml, /GOCSPX-[A-Za-z0-9_-]{10,}/);
  assert.doesNotMatch(yml, /\.apps\.googleusercontent\.com/);

  // Every declared Lambda handler file must exist
  const handlerMatches = [...yml.matchAll(/handler:\s*(functions\/[^\s]+)/g)];
  assert.equal(handlerMatches.length, 10);
  for (const [, handlerRef] of handlerMatches) {
    const fileRel = handlerRef.replace(/\.handler$/, '.mjs');
    assert.ok(
      existsSync(join(IDENTITY_DIR, fileRel)),
      `Missing Lambda handler file: ${fileRel}`
    );
  }
});

test('identityservice does not include forbidden root layer directories', () => {
  const forbidden = ['domain', 'repositories', 'schemas', 'services', 'controllers', 'tests'];
  for (const dir of forbidden) {
    assert.equal(
      existsSync(join(IDENTITY_DIR, dir)),
      false,
      `Forbidden directory exists at identityservice root: ${dir}`
    );
  }
});

test('CORS helper echoes only matching allowed origins and never reflects untrusted origins', async () => {
  const prev = process.env.CORS_ALLOWED_ORIGIN;
  process.env.CORS_ALLOWED_ORIGIN = 'http://localhost:5173,https://app.fitnix.in';
  try {
    const handler = withHandler(async () => ok({ ok: true }));

    const localRes = await handler({ headers: { origin: 'http://localhost:5173' } });
    assert.equal(localRes.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(localRes.headers.vary, 'Origin');

    const domainRes = await handler({ headers: { Origin: 'https://app.fitnix.in' } });
    assert.equal(domainRes.headers['access-control-allow-origin'], 'https://app.fitnix.in');
    assert.equal(domainRes.headers.vary, 'Origin');

    const evilRes = await handler({ headers: { origin: 'https://evil.example.com' } });
    assert.notEqual(evilRes.headers['access-control-allow-origin'], 'https://evil.example.com');
    assert.equal(evilRes.headers['access-control-allow-origin'], 'http://localhost:5173');
  } finally {
    if (prev === undefined) {
      delete process.env.CORS_ALLOWED_ORIGIN;
    } else {
      process.env.CORS_ALLOWED_ORIGIN = prev;
    }
  }
});

test('CloudFormation / SAM templates exist and declare all Auth Lambdas, Cognito, and DynamoDB tables', () => {
  const dbTemplate = readFileSync(
    join(BACKEND_ROOT, 'services', '_infra', 'dynamodb', 'template.yaml'),
    'utf8'
  );
  assert.match(dbTemplate, /Type:\s*AWS::DynamoDB::Table\b/);
  assert.match(dbTemplate, /GymCoreTable:/);
  assert.match(dbTemplate, /SaaSBillingTable:/);

  const authTemplate = readFileSync(join(IDENTITY_DIR, 'template.yaml'), 'utf8');
  assert.match(authTemplate, /Type:\s*AWS::Cognito::UserPool\b/);
  assert.match(authTemplate, /Type:\s*AWS::Cognito::UserPoolClient\b/);
  assert.match(authTemplate, /Type:\s*AWS::Cognito::UserPoolDomain\b/);
  assert.match(authTemplate, /Type:\s*AWS::Cognito::UserPoolIdentityProvider\b/);
  assert.match(authTemplate, /GenerateSecret:\s*false\b/);
  assert.match(authTemplate, /NoEcho:\s*true\b/);
  assert.doesNotMatch(authTemplate, /GOCSPX-[A-Za-z0-9_-]{10,}/);
  assert.doesNotMatch(authTemplate, /\.apps\.googleusercontent\.com/);

  // SAM Globals.Function must not define Role (SAM forbids Role in Globals)
  const globalsSection = authTemplate.split(/\r?\nResources:/)[0];
  assert.doesNotMatch(globalsSection, /^\s+Role:/m);

  // Every AWS::Serverless::Function must explicitly attach IdentityLambdaRole
  const fnCount = [...authTemplate.matchAll(/Type:\s*AWS::Serverless::Function\b/g)].length;
  const roleCount = [...authTemplate.matchAll(/Role:\s*!GetAtt IdentityLambdaRole\.Arn\b/g)].length;
  assert.equal(fnCount, 11);
  assert.equal(roleCount, fnCount);

  // Health handler lives on the same IdentityHttpApi stack
  assert.match(authTemplate, /Handler:\s*_shared\/health\.handler\b/);
  assert.ok(existsSync(join(BACKEND_ROOT, 'services', '_shared', 'health.mjs')));

  const cfnHandlers = [...authTemplate.matchAll(/Handler:\s*(identityservice\/functions\/[^\s]+)/g)];
  assert.equal(cfnHandlers.length, 10);
  for (const [, handlerRef] of cfnHandlers) {
    const fileRel = handlerRef.replace(/^identityservice\//, '').replace(/\.handler$/, '.mjs');
    assert.ok(
      existsSync(join(IDENTITY_DIR, fileRel)),
      `Missing CloudFormation handler file: ${fileRel}`
    );
  }
});
