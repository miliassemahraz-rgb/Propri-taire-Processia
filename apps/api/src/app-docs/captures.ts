import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Captures d'écran de l'application générée (WP-40, ADR 0058), déposées par la commande
 * `capture-docs` dans `<dossier>/<mission>/<révision>/<clé de rôle>/<SCR-xx>.png`. Le worker ne fait que lire ces
 * images : il n'exécute jamais l'application. Rattachement à la mission et à la révision du code :
 * une capture d'une autre application ou d'une version antérieure n'est jamais reprise.
 */
const FILE_NAME = /^(SCR-\d+)\.png$/;
const ROLE_DIR = /^[a-z][a-z0-9_]*$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const CAPTURE_MAX_BYTES = 3 * 1024 * 1024;
export const CAPTURE_MAX_FILES = 400;

export const captureDirOf = (root: string, missionId: string, revision: string): string =>
  join(root, missionId, revision.slice(0, 12));

/** Entrées d'un dossier, triées ; dossier absent : aucune. Les liens symboliques sont ignorés. */
async function entriesOf(dir: string, kind: 'file' | 'directory', name: RegExp) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => (kind === 'file' ? e.isFile() : e.isDirectory()) && name.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Captures valides d'une révision, par `<clé de rôle>/<code d'écran>`. */
export async function readCaptures(
  root: string | undefined,
  missionId: string,
  revision: string,
): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  if (root === undefined) return found;
  if (!/^[0-9a-f-]+$/i.test(missionId) || !/^[0-9a-f]+$/i.test(revision)) return found;
  const dir = captureDirOf(root, missionId, revision);
  const names: [string, string][] = [];
  for (const role of await entriesOf(dir, 'directory', ROLE_DIR)) {
    for (const file of await entriesOf(join(dir, role), 'file', FILE_NAME)) {
      names.push([role, file]);
    }
  }
  for (const [role, file] of names.slice(0, CAPTURE_MAX_FILES)) {
    const handle = await open(join(dir, role, file), 'r');
    try {
      const { size } = await handle.stat();
      if (size < PNG_SIGNATURE.length || size > CAPTURE_MAX_BYTES) continue;
      const data = await handle.readFile();
      if (!data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) continue;
      found.set(`${role}/${FILE_NAME.exec(file)?.[1] as string}`, data);
    } finally {
      await handle.close();
    }
  }
  return found;
}
