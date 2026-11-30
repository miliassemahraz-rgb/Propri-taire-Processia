import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const run = spawnSync('node', ['--test', '--test-reporter=spec'], { encoding: 'utf8' });
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
const count = (label) => Number(new RegExp(`ℹ ${label} (\\d+)`).exec(run.stdout)?.[1] ?? '0');
mkdirSync('reports', { recursive: true });
writeFileSync(
  'reports/tests.json',
  JSON.stringify({ tests: count('tests'), pass: count('pass'), fail: count('fail') }),
);
process.exit(run.status ?? 1);
