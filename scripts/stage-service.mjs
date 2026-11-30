import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function stageService(serviceName) {
  if (!serviceName || !/^[a-z0-9_-]+$/i.test(serviceName)) {
    throw new Error(`Invalid service name: ${serviceName}`);
  }

  const serviceDir = join(BACKEND_ROOT, 'services', serviceName);
  const templatePath = join(serviceDir, 'template.yaml');
  if (!existsSync(templatePath)) {
    throw new Error(`Service template not found: ${templatePath}`);
  }

  const outDir = join(BACKEND_ROOT, '.build', serviceName);
  const srcDir = join(outDir, 'src');

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(srcDir, { recursive: true });

  cpSync(templatePath, join(outDir, 'template.yaml'));

  cpSync(join(serviceDir, 'functions'), join(srcDir, serviceName, 'functions'), {
    recursive: true,
    filter: (src) => !src.endsWith('.test.mjs') && !src.endsWith('.gitkeep'),
  });

  cpSync(join(BACKEND_ROOT, 'services', '_shared'), join(srcDir, '_shared'), {
    recursive: true,
    filter: (src) =>
      !src.endsWith('package.json') &&
      !src.endsWith('.gitkeep') &&
      !src.includes('node_modules'),
  });

  writeFileSync(
    join(srcDir, 'package.json'),
    JSON.stringify(
      {
        name: `fitnix-${serviceName}-runtime`,
        version: '0.1.0',
        private: true,
        type: 'module',
      },
      null,
      2
    ) + '\n'
  );

  console.log(`Staged ${serviceName} CloudFormation bundle at ${outDir}`);
  return outDir;
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const serviceName = process.argv[2];
  if (!serviceName) {
    throw new Error('Usage: node scripts/stage-service.mjs <serviceName>');
  }
  stageService(serviceName);
}
