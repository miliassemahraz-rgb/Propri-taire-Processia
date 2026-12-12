import type { ReviewFile } from '@processia/ai';
import type { DiffFile } from './types.js';

/** Plafonds de la différence : par fichier, par génération (stockage) et pour la relecture IA. */
export const DIFF_LIMITS = {
  patchChars: 40_000,
  totalChars: 600_000,
  reviewChars: 240_000,
  /** Fichier supprimé : son contenu entier est en `-`, le relecteur n'a besoin que du début. */
  deletedPatchChars: 4_000,
} as const;

/**
 * Lit la sortie de `git diff --no-color -M` : un fichier par section `diff --git`. Les fichiers
 * binaires n'ont pas de différence ; une différence trop longue est coupée (`truncated`).
 */
export function parseUnifiedDiff(
  text: string,
  patchChars: number = DIFF_LIMITS.patchChars,
): DiffFile[] {
  const files: DiffFile[] = [];
  const sections = text.split(/^diff --git /m).slice(1);
  for (const section of sections) {
    const lines = section.split('\n');
    const header = /^a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '');
    if (header === null) continue;
    let status: DiffFile['status'] = 'modified';
    let oldPath: string | undefined;
    let binary = false;
    let body = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (line.startsWith('new file mode')) status = 'added';
      else if (line.startsWith('deleted file mode')) status = 'deleted';
      else if (line.startsWith('rename from ')) {
        status = 'renamed';
        oldPath = line.slice('rename from '.length);
      } else if (line.startsWith('Binary files')) binary = true;
      else if (line.startsWith('@@')) {
        body = i;
        break;
      }
    }
    const patchLines = body < 0 ? [] : lines.slice(body);
    // La dernière « ligne » vide vient du saut de ligne final.
    if (patchLines.at(-1) === '') patchLines.pop();
    let additions = 0;
    let deletions = 0;
    for (const line of patchLines) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
    const full = patchLines.join('\n');
    const path = status === 'deleted' ? (header[1] ?? '') : (header[2] ?? '');
    files.push({
      path,
      ...(oldPath === undefined ? {} : { oldPath }),
      status,
      additions,
      deletions,
      binary,
      patch: full.length > patchChars ? full.slice(0, patchChars) : full,
      truncated: full.length > patchChars,
    });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** Borne le total stocké : au-delà, les derniers fichiers perdent leur différence (marqués). */
export function boundTotal(
  files: readonly DiffFile[],
  totalChars: number = DIFF_LIMITS.totalChars,
): DiffFile[] {
  let used = 0;
  return files.map((file) => {
    if (used + file.patch.length <= totalChars) {
      used += file.patch.length;
      return file;
    }
    return { ...file, patch: '', truncated: file.patch.length > 0 };
  });
}

/**
 * Différence soumise à la relecture IA : les fichiers de sécurité d'abord (contrôleurs, services,
 * schémas, migrations), puis le reste, dans la limite du plafond. Un fichier qui ne tient plus est
 * signalé coupé : le relecteur sait ce qu'il n'a pas vu. Les fichiers supprimés restent dans
 * l'entrée (une garde, une politique, une migration RLS ou un test de sécurité qui disparaît est
 * un constat) : chemin et état toujours, début du contenu supprimé dans la limite du plafond.
 */
export function reviewFiles(
  files: readonly DiffFile[],
  maxChars: number = DIFF_LIMITS.reviewChars,
): ReviewFile[] {
  const weight = (path: string): number =>
    /\.(controller|service|module|schema)\.ts$|migrations?\.ts$|permissions\.ts$/.test(path)
      ? 0
      : /\.test\.tsx?$/.test(path)
        ? 2
        : 1;
  const ordered = files
    .filter((file) => !file.binary || file.status === 'deleted')
    .sort((a, b) => weight(a.path) - weight(b.path) || a.path.localeCompare(b.path));
  let used = 0;
  return ordered.map((file) => {
    const room = Math.max(
      0,
      Math.min(
        maxChars - used,
        file.status === 'deleted' ? DIFF_LIMITS.deletedPatchChars : maxChars,
      ),
    );
    const patch = file.patch.length <= room ? file.patch : file.patch.slice(0, room);
    used += patch.length;
    return {
      path: file.path,
      status: file.status,
      patch,
      truncated: file.truncated || patch.length < file.patch.length,
    };
  });
}
