import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChangedServices,
  resolveServicesForRun,
} from './detect-changes.mjs';

test('detectChangedServices deploys only identityservice when identityservice or _shared files change', () => {
  assert.deepEqual(
    detectChangedServices(['services/identityservice/functions/login/index.mjs']),
    { dynamodb: false, identityservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/_shared/health.mjs']),
    { dynamodb: false, identityservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/_shared/utils/response.mjs']),
    { dynamodb: false, identityservice: true }
  );
});

test('detectChangedServices deploys only dynamodb when DynamoDB template changes', () => {
  assert.deepEqual(detectChangedServices(['services/_infra/dynamodb/template.yaml']), {
    dynamodb: true,
    identityservice: false,
  });
});

test('detectChangedServices skips all deploys for docs or unrelated services', () => {
  const res = detectChangedServices([
    'README.md',
    'services/identityservice/README.md',
    'services/memberservice/README.md',
  ]);
  assert.deepEqual(res, { dynamodb: false, identityservice: false });
});

test('detectChangedServices deploys all stacks when deploy.yml changes', () => {
  const res = detectChangedServices(['.github/workflows/deploy.yml']);
  assert.deepEqual(res, { dynamodb: true, identityservice: true });
});

test('resolveServicesForRun handles workflow_dispatch service targets and unreachable base SHA', () => {
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'identityservice' }),
    { dynamodb: false, identityservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'all' }),
    { dynamodb: true, identityservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: '0000000000000000000000000000000000000000',
    }),
    { dynamodb: true, identityservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: 'abc123',
      getDiffFiles: () => {
        throw new Error('missing commit');
      },
    }),
    { dynamodb: true, identityservice: true }
  );
});
