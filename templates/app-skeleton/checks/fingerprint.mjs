// Empreinte des fichiers de contrôle (spécification 3.2) : « les fichiers de configuration des
// contrôles sont hors de portée de l'IA ». L'empreinte couvre `checks/` et les fichiers listés dans
// CONTROL_FILES.
//
//   node checks/fingerprint.mjs --print    affiche l'empreinte totale
//   node checks/fingerprint.mjs --write    écrit checks/MANIFEST.sha256 (réservé à Processia)
//   node checks/fingerprint.mjs --verify   compare à checks/MANIFEST.sha256 ; échoue au moindre écart
//
// La référence qui fait foi est celle de Processia, calculée par SON propre code sur les fichiers du
// projet généré : ce script ne sert qu'au contrôle local. Voir ADR 0041.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// `--root <dossier>` : contrôle un autre projet (tests des contrôles, bac à sable du runner).
const rootFlag = process.argv.indexOf('--root');
const root =
  rootFlag > 0 && process.argv[rootFlag + 1]
    ? resolve(process.argv[rootFlag + 1])
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = 'checks/MANIFEST.sha256';

/** Fichiers hors de `checks/` que l'IA ne doit pas modifier. */
export const CONTROL_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'eslint.config.mjs',
  'prettier.config.mjs',
  'vitest.config.ts',
  'vitest.int.config.ts',
  'allowlist/dependencies.json',
  'apps/api/tsconfig.json',
  'apps/api/tsconfig.build.json',
  'apps/web/tsconfig.json',
  'e2e/tsconfig.json',
  'e2e/playwright.config.ts',
];

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function listChecks(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...listChecks(full));
    else files.push(relative(root, full).split('\\').join('/'));
  }
  return files;
}

export function computeEntries() {
  const paths = [...new Set([...listChecks(join(root, 'checks')), ...CONTROL_FILES])]
    .filter((path) => path !== MANIFEST)
    .sort();
  return paths.map((path) => ({
    path,
    // Un fichier de contrôle absent compte : sa suppression change l'empreinte.
    hash: existsSync(join(root, path)) ? sha256(readFileSync(join(root, path))) : 'ABSENT',
  }));
}

export function render(entries) {
  const body = entries.map((entry) => `${entry.hash}  ${entry.path}`).join('\n');
  return `${body}\nTOTAL  ${sha256(body)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rendered = render(computeEntries());
  const total = rendered.trim().split('\n').pop().split('  ')[1];
  if (process.argv.includes('--write')) {
    writeFileSync(join(root, MANIFEST), rendered);
    console.log(`Empreinte écrite : ${total}`);
  } else if (process.argv.includes('--verify')) {
    const expected = existsSync(join(root, MANIFEST))
      ? readFileSync(join(root, MANIFEST), 'utf8')
      : '';
    if (expected === rendered) {
      console.log(`Empreinte des fichiers de contrôle : conforme (${total.slice(0, 12)}…).`);
    } else {
      console.error('Empreinte des fichiers de contrôle : écart détecté');
      const before = new Map(
        expected
          .split('\n')
          .filter(Boolean)
          .map((line) => [line.split('  ')[1], line.split('  ')[0]]),
      );
      for (const entry of computeEntries()) {
        if (before.get(entry.path) !== entry.hash) {
          console.error(`  - modifié, ajouté ou absent : ${entry.path}`);
        }
      }
      process.exit(1);
    }
  } else {
    console.log(total);
  }
}
