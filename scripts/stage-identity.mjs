import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(BACKEND_ROOT, '.build', 'identityservice');
const SRC_DIR = join(OUT_DIR, 'src');

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(SRC_DIR, { recursive: true });

cpSync(
  join(BACKEND_ROOT, 'services', 'identityservice', 'template.yaml'),
  join(OUT_DIR, 'template.yaml')
);

cpSync(
  join(BACKEND_ROOT, 'services', 'identityservice', 'functions'),
  join(SRC_DIR, 'identityservice', 'functions'),
  {
    recursive: true,
    filter: (src) => !src.endsWith('.test.mjs') && !src.endsWith('.gitkeep'),
  }
);

cpSync(
  join(BACKEND_ROOT, 'services', '_shared'),
  join(SRC_DIR, '_shared'),
  {
    recursive: true,
    filter: (src) =>
      !src.endsWith('package.json') &&
      !src.endsWith('health.mjs') &&
      !src.endsWith('.gitkeep') &&
      !src.includes('node_modules'),
  }
);

writeFileSync(
  join(SRC_DIR, 'package.json'),
  JSON.stringify(
    {
      name: 'fitnix-identityservice-runtime',
      version: '0.1.0',
      private: true,
      type: 'module',
    },
    null,
    2
  ) + '\n'
);

console.log(`Staged identityservice CloudFormation bundle at ${OUT_DIR}`);
