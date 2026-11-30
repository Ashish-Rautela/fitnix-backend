import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChangedServices,
  resolveLastDeployedSha,
  resolveServicesForRun,
} from './detect-changes.mjs';

test('detectChangedServices targets only the changed microservice', () => {
  assert.deepEqual(
    detectChangedServices(['services/identityservice/functions/login/index.mjs']),
    { dynamodb: false, identityservice: true, memberservice: false }
  );
  assert.deepEqual(
    detectChangedServices(['services/memberservice/functions/createMember/index.mjs']),
    { dynamodb: false, identityservice: false, memberservice: true }
  );
  assert.deepEqual(
    detectChangedServices(['services/_shared/health.mjs']),
    { dynamodb: false, identityservice: true, memberservice: false }
  );
  assert.deepEqual(
    detectChangedServices(['services/_infra/dynamodb/template.yaml']),
    { dynamodb: true, identityservice: false, memberservice: false }
  );
});

test('detectChangedServices deploys identityservice and memberservice when shared utilities change', () => {
  assert.deepEqual(
    detectChangedServices(['services/_shared/utils/response.mjs']),
    { dynamodb: false, identityservice: true, memberservice: true }
  );
});

test('detectChangedServices skips all deploys for docs or unbuilt services', () => {
  const res = detectChangedServices([
    'README.md',
    'services/memberservice/README.md',
    'services/staffservice/README.md',
  ]);
  assert.deepEqual(res, { dynamodb: false, identityservice: false, memberservice: false });
});

test('detectChangedServices deploys all stacks when deploy.yml or stage-service.mjs changes', () => {
  assert.deepEqual(detectChangedServices(['.github/workflows/deploy.yml']), {
    dynamodb: true,
    identityservice: true,
    memberservice: true,
  });
  assert.deepEqual(detectChangedServices(['scripts/stage-service.mjs']), {
    dynamodb: true,
    identityservice: true,
    memberservice: true,
  });
});

test('resolveServicesForRun handles workflow_dispatch targets and unreachable base SHA', () => {
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'memberservice' }),
    { dynamodb: false, identityservice: false, memberservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({ eventName: 'workflow_dispatch', targetService: 'all' }),
    { dynamodb: true, identityservice: true, memberservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: '0000000000000000000000000000000000000000',
    }),
    { dynamodb: true, identityservice: true, memberservice: true }
  );
  assert.deepEqual(
    resolveServicesForRun({
      eventName: 'push',
      beforeSha: 'abc123',
      getDiffFiles: () => {
        throw new Error('missing commit');
      },
    }),
    { dynamodb: true, identityservice: true, memberservice: true }
  );
});

test('resolveLastDeployedSha skips failed and skipped-deploy runs and returns latest successful Deploy SHA', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/actions/workflows/deploy.yml/runs')) {
      return {
        ok: true,
        json: async () => ({
          workflow_runs: [
            { id: 104, head_sha: 'sha-current', conclusion: 'success', jobs_url: 'https://api.github.com/runs/104/jobs' },
            { id: 103, head_sha: 'sha-docs-only', conclusion: 'success', jobs_url: 'https://api.github.com/runs/103/jobs' },
            { id: 102, head_sha: 'sha-failed-test', conclusion: 'failure', jobs_url: 'https://api.github.com/runs/102/jobs' },
            { id: 101, head_sha: 'sha-deployed', conclusion: 'success', jobs_url: 'https://api.github.com/runs/101/jobs' },
          ],
        }),
      };
    }
    if (url === 'https://api.github.com/runs/103/jobs') {
      return {
        ok: true,
        json: async () => ({
          jobs: [
            { name: 'Checks', conclusion: 'success' },
            { name: 'Deploy', conclusion: 'skipped' },
          ],
        }),
      };
    }
    if (url === 'https://api.github.com/runs/101/jobs') {
      return {
        ok: true,
        json: async () => ({
          jobs: [
            { name: 'Checks', conclusion: 'success' },
            { name: 'Deploy', conclusion: 'success' },
          ],
        }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const sha = await resolveLastDeployedSha({
    repository: 'Ashish-Rautela/fitnix-backend',
    token: 'gh-token',
    currentSha: 'sha-current',
    fetchImpl,
  });

  assert.equal(sha, 'sha-deployed');
  assert.equal(calls.some((u) => u.includes('104/jobs')), false);
  assert.equal(calls.some((u) => u.includes('102/jobs')), false);
});

test('resolveLastDeployedSha returns null on missing credentials or API failure', async () => {
  assert.equal(await resolveLastDeployedSha({ repository: '', token: '' }), null);
  assert.equal(
    await resolveLastDeployedSha({
      repository: 'org/repo',
      token: 'tok',
      fetchImpl: async () => ({ ok: false, status: 500 }),
    }),
    null
  );
});
