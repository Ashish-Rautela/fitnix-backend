import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.serverless',
  '.aws-sam',
  '.build',
  'dist',
  'coverage',
]);

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walk(fullPath, files);
    } else {
      files.push(fullPath);
    }
  }
  return files;
}

const allFiles = walk(ROOT);
const mjsFiles = allFiles.filter((f) => f.endsWith('.mjs'));
const jsonFiles = allFiles.filter((f) => f.endsWith('.json'));

for (const file of mjsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

for (const file of jsonFiles) {
  JSON.parse(readFileSync(file, 'utf8'));
}

// Guard against accidentally committing Google OAuth client secrets/IDs
const SECRET_PATTERNS = [/GOCSPX-[A-Za-z0-9_-]{10,}/, /\.apps\.googleusercontent\.com/];
for (const file of allFiles) {
  if (file.endsWith('lint.mjs') || file.endsWith('.md')) continue;
  const content = readFileSync(file, 'utf8');
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(content)) {
      throw new Error(`Potential hardcoded OAuth credential detected in ${file}`);
    }
  }
}

console.log(`Lint passed: checked ${mjsFiles.length} ESM files and ${jsonFiles.length} JSON files.`);
