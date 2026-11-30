import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChangedServices,
  resolveServicesForRun,
} from './detect-changes.mjs';

test('detectChangedServices targets only the changed microservice', () => {
  assert.deepEqual(
    detectChangedServices(['services/identityservice/functions/login/index.mjs']),
    {
      dynamodb: false,
      identityservice: true,
      memberservice: false,
      attendanceservice: false,
      analyticsservice: false,
    }
  );
  assert.deepEqual(
    detectChangedServices(['services/memberservice/functions/createMember/index.mjs']),
    {
      dynamodb: false,
      identityservice: false,
      memberservice: true,
      attendanceservice: false,
      analyticsservice: false,
    }
  );
  assert.deepEqual(
    detectChangedServices(['services/attendanceservice/functions/scanQrCheckIn/index.mjs']),
    {
      dynamodb: false,
      identityservice: false,
      memberservice: false,
      attendanceservice: true,
      analyticsservice: false,
    }
  );
  assert.deepEqual(
    detectChangedServices(['services/analyticsservice/functions/getDashboardAnalytics/index.mjs']),
    {
      dynamodb: false,
      identityservice: false,
      memberservice: false,
      attendanceservice: false,
      analyticsservice: true,
    }
  );
  assert.deepEqual(
    detectChangedServices(['services/_shared/health.mjs']),
    {
      dynamodb: false,
      identityservice: true,
      memberservice: false,
      attendanceservice: false,
      analyticsservice: false,
    }
  );
  assert.deepEqual(
    detectChangedServices(['services/_infra/dynamodb/template.yaml']),
    {
      dynamodb: true,
      identityservice: false,
      memberservice: false,
      attendanceservice: false,
      analyticsservice: false,
    }
  );
});

test('detectChangedServices deploys all service stacks when shared utilities change', () => {
  assert.deepEqual(
    detectChangedServices(['services/_shared/utils/response.mjs']),
    {
      dynamodb: false,
      identityservice: true,
      memberservice: true,
      attendanceservice: true,
      analyticsservice: true,
    }
  );
});

test('detectChangedServices skips all deploys for docs or unbuilt services', () => {
  const res = detectChangedServices([
    'README.md',
    'services/memberservice/README.md',
    'services/attendanceservice/README.md',
    'services/analyticsservice/README.md',
    'services/staffservice/README.md',
  ]);
  assert.deepEqual(res, {
    dynamodb: false,
    identityservice: false,
    memberservice: false,
    attendanceservice: false,
    analyticsservice: false,
  });
});

test('detectChangedServices deploys all stacks when deploy.yml or stage-service.mjs changes', () => {
  const expected = {
    dynamodb: true,
    identityservice: true,
    memberservice: true,
    attendanceservice: true,
    analyticsservice: true,
  };
  assert.deepEqual(detectChangedServices(['.github/workflows/deploy.yml']), expected);
  assert.deepEqual(detectChangedServices(['scripts/stage-service.mjs']), expected);
});

test('resolveServicesForRun handles workflow_dispatch targets and unreachable base SHA', () => {
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'attendanceservice' }),
    {
      dynamodb: false,
      identityservice: false,
      memberservice: false,
      attendanceservice: true,
      analyticsservice: false,
    }
  );
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'all' }),
    {
      dynamodb: true,
      identityservice: true,
      memberservice: true,
      attendanceservice: true,
      analyticsservice: true,
    }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: '0000000000000000000000000000000000000000',
    }),
    {
      dynamodb: true,
      identityservice: true,
      memberservice: true,
      attendanceservice: true,
      analyticsservice: true,
    }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: 'abc123',
      getDiffFiles: () => {
        throw new Error('missing commit');
      },
    }),
    {
      dynamodb: true,
      identityservice: true,
      memberservice: true,
      attendanceservice: true,
      analyticsservice: true,
    }
  );
});
