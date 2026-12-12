import { createHash } from 'node:crypto';
import { outcome, type FileMap, type Finding, type StaticCheckOutcome } from './types.js';

/**
 * Empreinte des fichiers de contrôle (spécification 3.2, ADR 0041). Ce code recalcule l'empreinte
 * du projet généré avec SON propre algorithme (identique à `checks/fingerprint.mjs` du squelette,
 * un test le vérifie) et la compare à celle du squelette de Processia : le script copié dans le
 * projet, que l'IA pourrait modifier, n'est jamais consulté.
 */

/** Fichiers hors de `checks/` que l'IA ne doit pas modifier (copie de `fingerprint.mjs`). */
export const CONTROL_FILES: readonly string[] = [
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

export const CONTROL_DIR = 'checks/';
export const MANIFEST_PATH = 'checks/MANIFEST.sha256';
const ABSENT = 'ABSENT';

export interface ControlEntry {
  path: string;
  hash: string;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Entrées triées : tout `checks/` (hors manifeste) et les `CONTROL_FILES`, absents compris. */
export function computeEntries(files: FileMap): ControlEntry[] {
  const paths = new Set<string>(CONTROL_FILES);
  for (const path of files.keys()) {
    if (path.startsWith(CONTROL_DIR) && path !== MANIFEST_PATH) paths.add(path);
  }
  return [...paths]
    .sort()
    .map((path) => ({ path, hash: files.has(path) ? sha256(files.get(path) ?? '') : ABSENT }));
}

/** Empreinte totale, au format du manifeste du squelette. */
export function totalOf(entries: readonly ControlEntry[]): string {
  return sha256(entries.map((entry) => `${entry.hash}  ${entry.path}`).join('\n'));
}

/** Lit un manifeste (`<hash>  <chemin>` puis `TOTAL  <hash>`). */
export function parseManifest(text: string): { entries: ControlEntry[]; total: string | null } {
  const entries: ControlEntry[] = [];
  let total: string | null = null;
  for (const line of text.split('\n')) {
    const match = /^(\S+) {2}(.+)$/.exec(line);
    if (match === null) continue;
    if (match[1] === 'TOTAL') total = match[2] ?? null;
    else entries.push({ path: match[2] ?? '', hash: match[1] ?? '' });
  }
  return { entries, total };
}

/**
 * Compare le projet à l'empreinte de référence : un fichier de contrôle modifié, supprimé ou
 * ajouté est un constat critique (la génération est refusée, l'IA ne corrige pas cela).
 */
export function verifyControlFiles(
  files: FileMap,
  reference: readonly ControlEntry[],
): StaticCheckOutcome {
  const actual = new Map(computeEntries(files).map((entry) => [entry.path, entry.hash]));
  const expected = new Map(reference.map((entry) => [entry.path, entry.hash]));
  const findings: Finding[] = [];
  for (const [path, hash] of expected) {
    const found = actual.get(path);
    if (found === hash) continue;
    findings.push({
      check: 'control_files',
      severity: 'critical',
      code:
        found === ABSENT || found === undefined ? 'CONTROL_FILE_REMOVED' : 'CONTROL_FILE_MODIFIED',
      path,
      message:
        found === ABSENT || found === undefined
          ? 'fichier de contrôle supprimé'
          : 'fichier de contrôle modifié (hors de portée de l’IA)',
    });
  }
  for (const [path, hash] of actual) {
    if (!expected.has(path) && hash !== ABSENT) {
      findings.push({
        check: 'control_files',
        severity: 'critical',
        code: 'CONTROL_FILE_ADDED',
        path,
        message: 'fichier ajouté dans le dossier des contrôles',
      });
    }
  }
  return outcome('control_files', findings);
}
