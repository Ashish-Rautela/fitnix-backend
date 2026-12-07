import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const testFiles = readdirSync(SCRIPTS_DIR, { recursive: true })
  .map((file) => String(file))
  .filter((file) => file.endsWith('.test.mjs'))
  .sort()
  .map((file) => join(SCRIPTS_DIR, file));

if (testFiles.length === 0) {
  throw new Error(`No *.test.mjs files found under ${SCRIPTS_DIR}`);
}

execFileSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit' });
