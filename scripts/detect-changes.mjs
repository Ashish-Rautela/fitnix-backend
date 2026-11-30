import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALL_TRUE = Object.freeze({
  dynamodb: true,
  health: true,
  identityservice: true,
});

const ALL_FALSE = Object.freeze({
  dynamodb: false,
  health: false,
  identityservice: false,
});

export function detectChangedServices(changedFiles) {
  const result = { ...ALL_FALSE };

  for (const rawFile of changedFiles) {
    const file = String(rawFile || '').replace(/\\/g, '/').trim();
    if (!file || file.endsWith('.md')) continue;

    if (file === '.github/workflows/deploy.yml') {
      return { ...ALL_TRUE };
    }

    if (file.startsWith('services/_infra/dynamodb/')) {
      result.dynamodb = true;
    }

    if (
      file === 'template.yaml' ||
      file === 'services/_shared/health.mjs' ||
      file === 'services/_shared/package.json'
    ) {
      result.health = true;
    }

    if (
      file.startsWith('services/identityservice/') ||
      file === 'scripts/stage-identity.mjs' ||
      (file.startsWith('services/_shared/') &&
        file !== 'services/_shared/health.mjs' &&
        file !== 'services/_shared/package.json')
    ) {
      result.identityservice = true;
    }
  }

  return result;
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
    // Fallback to deploying all stacks if base commit is unreachable (e.g. force-push)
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
  const services = resolveServicesForRun();
  const any = Object.values(services).some(Boolean);
  const output = { ...services, any };

  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(output)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`);
  }

  console.log('Detected deploy targets:', JSON.stringify(output));
}
