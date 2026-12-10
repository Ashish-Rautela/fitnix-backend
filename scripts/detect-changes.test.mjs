import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChangedServices,
  resolveServicesForRun,
} from './detect-changes.mjs';
import { resolveDeployCorsParams } from './resolve-deploy-params.mjs';

const BASE_FALSE = {
  dynamodb: false,
  identityservice: false,
  gymservice: false,
  memberservice: false,
  staffservice: false,
  crmservice: false,
  attendanceservice: false,
  analyticsservice: false,
  paymentservice: false,
};

const BASE_ALL_TRUE = {
  dynamodb: true,
  identityservice: true,
  gymservice: true,
  memberservice: true,
  staffservice: true,
  crmservice: true,
  attendanceservice: true,
  analyticsservice: true,
  paymentservice: true,
};

test('detectChangedServices targets only the changed microservice', () => {
  assert.deepEqual(
    detectChangedServices(['services/identityservice/functions/login/index.mjs']),
    { ...BASE_FALSE, identityservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/gymservice/functions/createGym/index.mjs']),
    { ...BASE_FALSE, gymservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/memberservice/functions/createMember/index.mjs']),
    { ...BASE_FALSE, memberservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/staffservice/functions/createStaff/index.mjs']),
    { ...BASE_FALSE, staffservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/crmservice/functions/createLead/index.mjs']),
    { ...BASE_FALSE, crmservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/attendanceservice/functions/scanQrCheckIn/index.mjs']),
    { ...BASE_FALSE, attendanceservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/analyticsservice/functions/getDashboardAnalytics/index.mjs']),
    { ...BASE_FALSE, analyticsservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/paymentservice/functions/createSaasCheckout/index.mjs']),
    { ...BASE_FALSE, paymentservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/_shared/health.mjs']),
    { ...BASE_FALSE, identityservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/_infra/dynamodb/template.yaml']),
    { ...BASE_FALSE, dynamodb: true }
  );
});

test('detectChangedServices deploys all service stacks when shared utilities change', () => {
  assert.deepEqual(
    detectChangedServices(['services/_shared/utils/response.mjs']),
    { ...BASE_ALL_TRUE, dynamodb: false }
  );
});

test('detectChangedServices skips all deploys for docs or unbuilt services', () => {
  const res = detectChangedServices([
    'README.md',
    'services/gymservice/README.md',
    'services/memberservice/README.md',
    'services/attendanceservice/README.md',
    'services/analyticsservice/README.md',
    'services/staffservice/README.md',
    'services/crmservice/README.md',
  ]);
  assert.deepEqual(res, BASE_FALSE);
});

test('detectChangedServices deploys all stacks when deploy.yml or deploy scripts change', () => {
  assert.deepEqual(detectChangedServices(['.github/workflows/deploy.yml']), BASE_ALL_TRUE);
  assert.deepEqual(detectChangedServices(['scripts/stage-service.mjs']), BASE_ALL_TRUE);
  assert.deepEqual(detectChangedServices(['scripts/sync-http-api-routes.mjs']), BASE_ALL_TRUE);
});

test('resolveServicesForRun handles workflow_dispatch targets and unreachable base SHA', () => {
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'staffservice' }),
    { ...BASE_FALSE, staffservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'all' }),
    BASE_ALL_TRUE
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: '0000000000000000000000000000000000000000',
    }),
    BASE_ALL_TRUE
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: 'abc123',
      getDiffFiles: () => {
        throw new Error('missing commit');
      },
    }),
    BASE_ALL_TRUE
  );
});

test('resolveDeployCorsParams splits multi-origin CORS/OAuth URLs cleanly with NONE sentinels', () => {
  const multi = resolveDeployCorsParams({
    stage: 'dev',
    rawCorsAllowedOrigin:
      'https://gymfitnix.in/, https://fitnix-frontend.amplify.app, https://fitnix.ashishrautela.in/, http://localhost:5173',
    rawOAuthCallbackUrl: 'https://fitnix-frontend.amplify.app/auth/callback',
  });
  assert.equal(multi.FRONTEND_ORIGIN, 'https://gymfitnix.in');
  assert.equal(multi.EXTRA_ORIGIN_2, 'https://fitnix-frontend.amplify.app');
  assert.equal(multi.EXTRA_ORIGIN_3, 'https://fitnix.ashishrautela.in');
  assert.equal(multi.EXTRA_ORIGIN_4, 'NONE');
  assert.equal(
    multi.EXTRA_CORS_ORIGINS,
    'https://fitnix-frontend.amplify.app|https://fitnix.ashishrautela.in'
  );
  assert.equal(multi.INCLUDE_LOCALHOST, 'true');
  assert.equal(multi.CALLBACK_URL, 'https://fitnix-frontend.amplify.app/auth/callback');
  assert.equal(multi.CALLBACK_URL_2, 'https://gymfitnix.in/auth/callback');
  assert.equal(multi.CALLBACK_URL_3, 'https://fitnix.ashishrautela.in/auth/callback');
  assert.equal(multi.CALLBACK_URL_4, 'NONE');
  assert.equal(multi.LOGOUT_URL, 'https://gymfitnix.in');
  assert.equal(multi.LOGOUT_URL_3, 'https://fitnix.ashishrautela.in');

  const prodSingle = resolveDeployCorsParams({
    stage: 'prod',
    rawCorsAllowedOrigin: 'https://gymfitnix.in/',
  });
  assert.equal(prodSingle.INCLUDE_LOCALHOST, 'false');
  assert.equal(prodSingle.EXTRA_CORS_ORIGINS, 'NONE');
  assert.equal(prodSingle.CALLBACK_URL, 'https://gymfitnix.in/auth/callback');

  const repaired = resolveDeployCorsParams({
    stage: 'dev',
    rawCorsAllowedOrigin: 'https:localhost:5173, https://gymfitnix.in/some/path',
  });
  assert.equal(repaired.FRONTEND_ORIGIN, 'https://localhost:5173');
  assert.equal(repaired.EXTRA_ORIGIN_2, 'https://gymfitnix.in');
  assert.equal(repaired.CALLBACK_URL_2, 'https://gymfitnix.in/auth/callback');

  const sixDomains = resolveDeployCorsParams({
    stage: 'dev',
    rawCorsAllowedOrigin: [
      'https://gymfitnix.in',
      'https://fitnix-frontend.amplify.app',
      'https://fitnix.ashishrautela.in',
      'https://deadlift.in',
      'https://www.deadlift.in',
      'https://www.gymfitnix.in',
    ].join(','),
  });
  assert.equal(sixDomains.EXTRA_ORIGIN_6, 'https://www.gymfitnix.in');
  assert.equal(sixDomains.CALLBACK_URL_4, 'https://deadlift.in/auth/callback');
  assert.equal(sixDomains.CALLBACK_URL_5, 'https://www.deadlift.in/auth/callback');
  assert.equal(sixDomains.CALLBACK_URL_6, 'https://www.gymfitnix.in/auth/callback');
  assert.equal(sixDomains.EXTRA_ORIGIN_7, 'NONE');
  assert.equal(sixDomains.LOGOUT_URL_6, 'https://www.gymfitnix.in');

  assert.throws(
    () =>
      resolveDeployCorsParams({
        stage: 'dev',
        rawCorsAllowedOrigin: Array.from({ length: 11 }, (_, i) => `https://d${i}.deadlift.in`).join(','),
      }),
    /at most 10/
  );
});
