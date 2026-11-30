// Contrôle « recherche de secrets » (spécification 3.2) : parcourt l'arbre du projet à la recherche
// de clés, jetons, clés privées et fichiers `.env`. Aucun accès réseau, aucune dépendance.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// `--root <dossier>` : contrôle un autre projet (tests des contrôles, bac à sable du runner).
const rootFlag = process.argv.indexOf('--root');
const root =
  rootFlag > 0 && process.argv[rootFlag + 1]
    ? resolve(process.argv[rootFlag + 1])
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'secret-patterns.json'), 'utf8'),
);
const patterns = config.patterns.map((p) => ({
  name: p.name,
  regex: new RegExp(p.regex, p.flags ?? ''),
  // Chemins où le motif ne s'applique pas (identifiants factices des tests).
  skip: (p.skipPaths ?? []).map((source) => new RegExp(source)),
}));
const forbidden = config.forbiddenFiles.map((source) => new RegExp(source));

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  'coverage',
  'playwright-report',
  'test-results',
]);
const BINARY = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|pdf|zip|gz|tar)$/i;
const MAX_BYTES = 1_000_000;

const findings = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = relative(root, full).split('\\').join('/');
    const info = statSync(full);
    if (info.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(full);
      continue;
    }
    if (forbidden.some((re) => re.test(entry))) {
      findings.push(`${rel}: fichier sensible (ne doit pas être dans le projet)`);
      continue;
    }
    if (config.allowPaths.includes(rel) || BINARY.test(entry) || info.size > MAX_BYTES) continue;
    const lines = readFileSync(full, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (line.includes('secret-scan:allow')) return;
      for (const { name, regex, skip } of patterns) {
        if (skip.some((re) => re.test(rel))) continue;
        if (regex.test(line)) findings.push(`${rel}:${index + 1}: ${name}`);
      }
    });
  }
}

walk(root);

if (findings.length > 0) {
  // Jamais la valeur : seulement l'emplacement et la catégorie.
  console.error('Recherche de secrets : échec');
  for (const finding of findings) console.error(`  - ${finding}`);
  process.exit(1);
}
console.log('Recherche de secrets : aucun secret détecté.');
