/**
 * Chemins de l'espace de travail d'une application générée : ce que l'IA a le droit de toucher.
 * Les fichiers de contrôle (spécification 3.2, ADR 0041) sont hors de sa portée : toute écriture
 * est refusée ici, avant d'atteindre le dépôt, et l'empreinte de WP-34 le vérifiera encore après.
 */

/** Fichiers de contrôle hors de `checks/` (copie de `CONTROL_FILES` du squelette ; un test les compare). */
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

/** Dossiers entièrement protégés. */
export const PROTECTED_PREFIXES: readonly string[] = ['checks/', 'allowlist/', '.git/'];

/** Autres fichiers que l'IA ne modifie jamais : verrou des dépendances et configuration de l'installation. */
export const LOCKED_FILES: readonly string[] = ['pnpm-lock.yaml', '.npmrc'];

const SAFE_PATH = /^[A-Za-z0-9._@()+\-[\]]+(?:\/[A-Za-z0-9._@()+\-[\]]+)*$/;

/** Chemin relatif sûr : sans `..`, ni chemin absolu, ni segment caché de dépôt. */
export function isSafePath(path: string): boolean {
  if (path.length === 0 || path.length > 240 || !SAFE_PATH.test(path)) return false;
  return !path.split('/').some((part) => part === '..' || part === '.' || part === '.git');
}

export function isProtectedPath(path: string): boolean {
  return (
    CONTROL_FILES.includes(path) ||
    LOCKED_FILES.includes(path) ||
    PROTECTED_PREFIXES.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix)) ||
    path.startsWith('node_modules/') ||
    /(^|\/)tsconfig[^/]*\.json$/.test(path)
  );
}

/** Raison du refus d'un chemin, ou `null` s'il est inscriptible. */
export function pathRefusal(path: string): 'UNSAFE_PATH' | 'PROTECTED_PATH' | null {
  if (!isSafePath(path)) return 'UNSAFE_PATH';
  return isProtectedPath(path) ? 'PROTECTED_PATH' : null;
}
