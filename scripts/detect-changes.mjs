import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALL_TRUE = Object.freeze({
  dynamodb: true,
  identityservice: true,
  memberservice: true,
});

const ALL_FALSE = Object.freeze({
  dynamodb: false,
  identityservice: false,
  memberservice: false,
});

export function detectChangedServices(changedFiles) {
  const result = { ...ALL_FALSE };

  for (const rawFile of changedFiles) {
    const file = String(rawFile || '').replace(/\\/g, '/').trim();
    if (!file || file.endsWith('.md')) continue;

    if (file === '.github/workflows/deploy.yml' || file === 'scripts/stage-service.mjs') {
      return { ...ALL_TRUE };
    }

    if (file.startsWith('services/_infra/dynamodb/')) {
      result.dynamodb = true;
    }

    if (
      file.startsWith('services/identityservice/') ||
      file === 'scripts/stage-identity.mjs' ||
      file === 'services/_shared/health.mjs'
    ) {
      result.identityservice = true;
    }

    if (file.startsWith('services/memberservice/')) {
      result.memberservice = true;
    }

    if (
      file.startsWith('services/_shared/') &&
      file !== 'services/_shared/health.mjs' &&
      file !== 'services/_shared/package.json'
    ) {
      result.identityservice = true;
      result.memberservice = true;
    }
  }

  return result;
}

export async function resolveLastDeployedSha({
  apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com',
  repository = process.env.GITHUB_REPOSITORY || '',
  token = process.env.GITHUB_TOKEN || '',
  branch = process.env.GITHUB_REF_NAME || 'main',
  currentSha = process.env.CURRENT_SHA || '',
  workflowFile = 'deploy.yml',
  deployJobName = 'Deploy',
  fetchImpl = fetch,
} = {}) {
  if (!repository || !token) return null;

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'fitnix-backend-ci',
  };

  try {
    const base = apiUrl.replace(/\/+$/, '');
    const runsUrl =
      `${base}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
      `?branch=${encodeURIComponent(branch)}&event=push&status=completed&per_page=20`;

    const runsRes = await fetchImpl(runsUrl, { headers });
    if (!runsRes.ok) return null;
    const runsJson = await runsRes.json();

    for (const run of runsJson?.workflow_runs || []) {
      if (!run?.head_sha || run.head_sha === currentSha || run.conclusion !== 'success') {
        continue;
      }
      const jobsUrl = run.jobs_url || `${base}/repos/${repository}/actions/runs/${run.id}/jobs?per_page=20`;
      const jobsRes = await fetchImpl(jobsUrl, { headers });
      if (!jobsRes.ok) return null;
      const jobsJson = await jobsRes.json();

      const deployed = (jobsJson?.jobs || []).some(
        (job) => job.name === deployJobName && job.conclusion === 'success'
      );
      if (deployed) {
        return run.head_sha;
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function resolveServicesForRun({
  eventName = process.env.GITHUB_EVENT_NAME || 'push',
  targetService = process.env.TARGET_SERVICE || '',
  beforeSha = process.env.BEFORE_SHA || '',
  currentSha = process.env.CURRENT_SHA || 'HEAD',
  getDiffFiles = defaultGetDiffFiles,
} = {}) {
  if (eventName === 'workflow_dispatch') {
    if (!targetService || targetService === 'all') {
      return { ...ALL_TRUE };
    }
    if (targetService !== 'auto' && targetService in ALL_FALSE) {
      return { ...ALL_FALSE, [targetService]: true };
    }
  }

  if (!beforeSha || /^0+$/.test(beforeSha)) {
    return { ...ALL_TRUE };
  }

  let files;
  try {
    files = getDiffFiles(beforeSha, currentSha);
  } catch {
    return { ...ALL_TRUE };
  }

  return detectChangedServices(files);
}

function defaultGetDiffFiles(beforeSha, currentSha) {
  execFileSync('git', ['cat-file', '-e', `${beforeSha}^{commit}`], { stdio: 'ignore' });
  const out = execFileSync('git', ['diff', '--name-only', beforeSha, currentSha], {
    encoding: 'utf8',
  });
  return out.split(/\r?\n/).filter(Boolean);
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const eventName = process.env.GITHUB_EVENT_NAME || 'push';
  let beforeSha = process.env.BEFORE_SHA || '';

  if (eventName === 'push' && process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
    beforeSha = (await resolveLastDeployedSha()) || '';
  }

  const services = resolveServicesForRun({ eventName, beforeSha });
  const any = Object.values(services).some(Boolean);
  const output = { ...services, any };

  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(output)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`);
  }

  console.log(
    'Detected deploy targets:',
    JSON.stringify({ ...output, baseSha: beforeSha || 'none' })
  );
}
