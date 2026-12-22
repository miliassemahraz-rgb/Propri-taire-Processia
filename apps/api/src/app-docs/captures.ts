import { open, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

/**
 * Captures d'écran de l'application générée (WP-40, ADR 0058), déposées par la commande
 * `capture-docs` dans `<dossier>/<mission>/<révision>/<clé de rôle>/<SCR-xx>.png`. Le worker ne fait
 * que lire ces images : il n'exécute jamais l'application. Rattachement à la mission et à la
 * révision du code : une capture d'une autre application ou d'une version antérieure n'est jamais
 * reprise.
 */
const FILE_NAME = /^(SCR-\d+)\.png$/;
const ROLE_DIR = /^[a-z][a-z0-9_]*$/;
const MISSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const CAPTURE_MAX_BYTES = 3 * 1024 * 1024;
export const CAPTURE_MAX_FILES = 400;

export const captureDirOf = (root: string, missionId: string, revision: string): string =>
  join(root, missionId, revision.slice(0, 12));

export interface Capture {
  data: Buffer;
  /** Taille et date de modification : change quand l'image est remplacée. */
  fingerprint: string;
}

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

/** Parcourt les images valides : taille et signature sont lues, le contenu seulement si demandé. */
async function walk<T>(
  root: string | undefined,
  missionId: string,
  revision: string,
  take: (handle: Awaited<ReturnType<typeof open>>, fingerprint: string) => Promise<T>,
): Promise<Map<string, T>> {
  const found = new Map<string, T>();
  if (root === undefined) return found;
  if (!MISSION_DIR.test(missionId) || !/^[0-9a-f]+$/i.test(revision)) return found;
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
      const { size, mtimeMs } = await handle.stat();
      if (size < PNG_SIGNATURE.length || size > CAPTURE_MAX_BYTES) continue;
      const head = Buffer.alloc(PNG_SIGNATURE.length);
      await handle.read(head, 0, head.length, 0);
      if (!head.equals(PNG_SIGNATURE)) continue;
      const fingerprint = `${String(size)}:${String(mtimeMs)}`;
      found.set(`${role}/${FILE_NAME.exec(file)?.[1] as string}`, await take(handle, fingerprint));
    } finally {
      await handle.close();
    }
  }
  return found;
}

/** Inventaire sans contenu (empreinte par `<clé de rôle>/<code d'écran>`) : pour la vérification. */
export const scanCaptures = (
  root: string | undefined,
  missionId: string,
  revision: string,
): Promise<Map<string, string>> =>
  walk(root, missionId, revision, (_handle, fingerprint) => Promise.resolve(fingerprint));

/** Captures valides d'une révision, avec leur contenu : pour la construction, hors transaction. */
export const readCaptures = (
  root: string | undefined,
  missionId: string,
  revision: string,
): Promise<Map<string, Capture>> =>
  walk(root, missionId, revision, async (handle, fingerprint) => ({
    // `read` positionnel ci-dessus : la lecture complète part bien du début.
    data: await handle.readFile(),
    fingerprint,
  }));

/**
 * Purge d'une mission (ADR 0033) : son dossier de captures, et lui seul. Rend le nombre d'images
 * supprimées. Un identifiant qui n'est pas un UUID ne désigne rien ; un lien symbolique est retiré
 * sans suivre sa cible.
 */
export async function purgeCaptures(root: string | undefined, missionId: string): Promise<number> {
  if (root === undefined || !MISSION_DIR.test(missionId)) return 0;
  const base = resolve(root);
  const dir = resolve(base, missionId);
  if (!dir.startsWith(`${base}${sep}`)) return 0;
  let images = 0;
  for (const revision of await entriesOf(dir, 'directory', /./)) {
    for (const role of await entriesOf(join(dir, revision), 'directory', /./)) {
      images += (await entriesOf(join(dir, revision, role), 'file', /\.png$/)).length;
    }
  }
  await rm(dir, { recursive: true, force: true });
  return images;
}
