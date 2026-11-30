import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChangedServices,
  resolveServicesForRun,
} from './detect-changes.mjs';

test('detectChangedServices deploys only identityservice when identityservice files change', () => {
  const res = detectChangedServices(['services/identityservice/functions/login/index.mjs']);
  assert.deepEqual(res, { dynamodb: false, health: false, identityservice: true });
});

test('detectChangedServices deploys only health when health.mjs or root template.yaml changes', () => {
  assert.deepEqual(detectChangedServices(['services/_shared/health.mjs']), {
    dynamodb: false,
    health: true,
    identityservice: false,
  });
  assert.deepEqual(detectChangedServices(['template.yaml']), {
    dynamodb: false,
    health: true,
    identityservice: false,
  });
});

test('detectChangedServices deploys identityservice when shared auth/db utilities change', () => {
  const res = detectChangedServices(['services/_shared/utils/response.mjs']);
  assert.deepEqual(res, { dynamodb: false, health: false, identityservice: true });
});

test('detectChangedServices deploys only dynamodb when DynamoDB template changes', () => {
  const res = detectChangedServices(['services/_infra/dynamodb/template.yaml']);
  assert.deepEqual(res, { dynamodb: true, health: false, identityservice: false });
});

test('detectChangedServices skips all deploys for docs or unrelated services', () => {
  const res = detectChangedServices([
    'README.md',
    'services/identityservice/README.md',
    'services/memberservice/README.md',
  ]);
  assert.deepEqual(res, { dynamodb: false, health: false, identityservice: false });
});

test('detectChangedServices deploys all stacks when deploy.yml changes', () => {
  const res = detectChangedServices(['.github/workflows/deploy.yml']);
  assert.deepEqual(res, { dynamodb: true, health: true, identityservice: true });
});

test('resolveServicesForRun handles workflow_dispatch service targets and unreachable base SHA', () => {
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'identityservice' }),
    { dynamodb: false, health: false, identityservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'all' }),
    { dynamodb: true, health: true, identityservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: '0000000000000000000000000000000000000000',
    }),
    { dynamodb: true, health: true, identityservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: 'abc123',
      getDiffFiles: () => {
        throw new Error('missing commit');
      },
    }),
    { dynamodb: true, health: true, identityservice: true }
  );
});
