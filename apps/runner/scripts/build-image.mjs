// Construit l'image de construction du runner (voir image/Dockerfile).
//   pnpm --filter @processia/runner image:build
// Variables : RUNNER_IMAGE (nom de l'image), RUNNER_EXTRA_CA_DIR (dossier de certificats *.crt
// d'un proxy d'entreprise, fourni comme contexte `extra-ca`).
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const image = process.env.RUNNER_IMAGE ?? 'processia-runner-build:1';
const args = ['build', '-t', image, '-f', join(root, 'image', 'Dockerfile')];
if (process.env.RUNNER_EXTRA_CA_DIR) {
  args.push('--build-context', `extra-ca=${process.env.RUNNER_EXTRA_CA_DIR}`);
}
args.push(join(root, 'image'));
const result = spawnSync('docker', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
