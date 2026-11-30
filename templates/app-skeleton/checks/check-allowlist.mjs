// Contrôle « installation » (spécification 3.2 et 3.4) : seules les dépendances de la liste blanche
// `allowlist/dependencies.json` sont permises, en version exacte. Une dépendance hors liste fait
// échouer le contrôle ; la liste ne s'étend que par une décision tracée (voir checks/README.md).
//
//   node checks/check-allowlist.mjs            vérifie tous les package.json
//   node checks/check-allowlist.mjs --list     affiche les dépendances hors liste (format JSON)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// `--root <dossier>` : contrôle un autre projet (tests des contrôles, bac à sable du runner).
const rootFlag = process.argv.indexOf('--root');
const root =
  rootFlag > 0 && process.argv[rootFlag + 1]
    ? resolve(process.argv[rootFlag + 1])
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const allowlist = JSON.parse(readFileSync(join(root, 'allowlist/dependencies.json'), 'utf8'));
const allowed = allowlist.packages;

function manifests() {
  const files = [join(root, 'package.json'), join(root, 'e2e/package.json')];
  const appsDir = join(root, 'apps');
  if (existsSync(appsDir)) {
    for (const name of readdirSync(appsDir)) files.push(join(appsDir, name, 'package.json'));
  }
  return files.filter((file) => existsSync(file));
}

const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const problems = [];
const missing = {};

for (const file of manifests()) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const label = file.slice(root.length + 1);
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      if (name.startsWith('@processia/')) {
        problems.push(`${label}: ${name} est interdit (le projet est autonome)`);
      } else if (name.startsWith('@app/') && version.startsWith('workspace:')) {
        continue;
      } else if (!(name in allowed)) {
        problems.push(`${label}: ${name}@${version} n'est pas dans la liste blanche`);
        missing[name] = version;
      } else if (!EXACT.test(version)) {
        problems.push(`${label}: ${name} doit avoir une version exacte (reçu « ${version} »)`);
      } else if (allowed[name] !== version) {
        problems.push(
          `${label}: ${name}@${version} diffère de la liste blanche (${allowed[name]})`,
        );
      }
    }
  }
  for (const field of ['overrides', 'resolutions']) {
    if (manifest[field] !== undefined) problems.push(`${label}: « ${field} » est interdit`);
  }
  if (manifest.pnpm?.overrides !== undefined)
    problems.push(`${label}: pnpm.overrides est interdit`);
}

if (process.argv.includes('--list')) {
  console.log(JSON.stringify(missing, null, 2));
  process.exit(0);
}

if (problems.length > 0) {
  console.error('Liste blanche des dépendances : échec');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `Liste blanche des dépendances : conforme (${Object.keys(allowed).length} paquets autorisés).`,
);
