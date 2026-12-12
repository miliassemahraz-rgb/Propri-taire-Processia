import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { computeEntries, type ControlEntry } from './control-files.js';
import { parseAllowlist, type Allowlist } from './dependencies.js';
import { parseSecretPatterns, type SecretPatternConfig } from './secrets.js';
import type { FileMap } from './types.js';

/**
 * Configuration de RÉFÉRENCE des contrôles : lue dans le squelette de Processia (jamais dans le
 * projet généré), une fois par exécution. C'est elle qui fait foi (ADR 0041, point 2).
 */
export interface CheckReference {
  controlEntries: ControlEntry[];
  secrets: SecretPatternConfig;
  allowlist: Allowlist;
}

const SKIP = new Set(['node_modules', '.git', '.next', 'dist', '.turbo', 'coverage']);

/** Lit un dossier (squelette) en texte, sans les dossiers générés ni les binaires. */
export async function readDirectory(root: string, prefix = ''): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const name of await readdir(join(root, prefix))) {
    if (SKIP.has(name)) continue;
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    const info = await stat(join(root, relative));
    if (info.isDirectory()) {
      for (const [path, content] of await readDirectory(root, relative)) files.set(path, content);
    } else if (info.size <= 1_000_000) {
      files.set(relative, await readFile(join(root, relative), 'utf8'));
    }
  }
  return files;
}

export function referenceFromFiles(files: FileMap): CheckReference {
  const read = (path: string): string => {
    const text = files.get(path);
    if (text === undefined) throw new Error(`Référence des contrôles incomplète : ${path}`);
    return text;
  };
  return {
    controlEntries: computeEntries(files),
    secrets: parseSecretPatterns(read('checks/secret-patterns.json')),
    allowlist: parseAllowlist(read('allowlist/dependencies.json')),
  };
}

export async function loadReference(skeletonDir: string): Promise<CheckReference> {
  return referenceFromFiles(await readDirectory(skeletonDir));
}
