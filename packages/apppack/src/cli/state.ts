import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliError } from './errors.js';

export interface ReleaseRef {
  version: string;
  /** Dossier du paquet extrait, relatif à la racine. */
  dir: string;
  installedAt: string;
}

export interface BackupRef {
  id: string;
  /** Dossier de la sauvegarde, relatif à la racine. */
  dir: string;
  createdAt: string;
  /** Version de l'application au moment de la sauvegarde. */
  version: string;
  reason: 'install' | 'update' | 'rollback' | 'manual' | 'retire';
}

export interface OperationRecord {
  kind: 'install' | 'update' | 'rollback' | 'backup' | 'retire';
  at: string;
  outcome: 'ok' | 'failed_restored' | 'failed';
  version?: string;
  /** Étape en échec (code stable, jamais de message libre). */
  step?: string;
  code?: string;
}

export interface AppState {
  schema: 1;
  app: { slug: string; name: string };
  project: string;
  /** Empreinte de la clé publique de confiance (le fichier est `.processia/trusted.pub`). */
  trustedKeyId: string;
  current: ReleaseRef;
  previous: ReleaseRef | null;
  backups: BackupRef[];
  lastOperation: OperationRecord | null;
  webPort: number;
  /**
   * Versions parallèles (WP-39) : l'ancienne version qui termine ses dossiers ouverts. Tant qu'elle
   * est là, ni `update` ni `rollback` ne sont possibles ; `retire` la retire une fois ses dossiers clos.
   */
  legacy?: { version: string; since: string } | null;
  /** Versions retirées (information). */
  retired?: string[];
}

export const STATE_DIR = '.processia';

export const statePath = (root: string): string => join(root, STATE_DIR, 'state.json');
export const trustedKeyPath = (root: string): string => join(root, STATE_DIR, 'trusted.pub');
export const envPath = (root: string): string => join(root, '.env');

export async function readState(root: string): Promise<AppState | null> {
  try {
    return JSON.parse(await readFile(statePath(root), 'utf8')) as AppState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function requireState(root: string): Promise<AppState> {
  const state = await readState(root);
  if (state === null) throw new CliError('NOT_INSTALLED');
  return state;
}

export async function writeState(root: string, state: AppState): Promise<void> {
  await mkdir(join(root, STATE_DIR), { recursive: true, mode: 0o700 });
  const tmp = `${statePath(root)}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, statePath(root));
}

/** Verrou d'exclusion : un seul `install`, `update`, `rollback` ou `backup` à la fois. */
export async function withLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  await mkdir(join(root, STATE_DIR), { recursive: true, mode: 0o700 });
  const lock = join(root, STATE_DIR, 'lock');
  let handle;
  try {
    handle = await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new CliError('LOCKED');
    throw error;
  }
  try {
    await handle.write(String(process.pid));
    await handle.close();
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}
