import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Compose } from './docker.js';
import { tail } from './docker.js';
import { CliError } from './errors.js';
import type { Exec } from './exec.js';
import { redact } from './secrets.js';
import type { BackupRef } from './state.js';

export interface BackupContext {
  exec: Exec;
  root: string;
  project: string;
  compose: Compose;
  /** Image dotée de `sh` et `tar` (celle de PostgreSQL du paquet) pour copier le volume des documents. */
  toolImage: string;
  secrets: readonly string[];
  now: () => Date;
}

interface BackupMeta {
  schema: 1;
  version: string;
  reason: BackupRef['reason'];
  createdAt: string;
  files: { name: string; size: number; sha256: string }[];
}

const DB_DUMP = 'db.dump';
const FILES_ARCHIVE = 'files.tar.gz';

async function sha256File(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
}

/** Identifiant horodaté : jamais de secret ni de nom de dossier client. */
export function backupId(now: Date, reason: string, version: string): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${reason}-v${version}`;
}

const volumeName = (project: string): string => `${project}_minio-data`;

async function volumeExists(ctx: BackupContext, name: string): Promise<boolean> {
  const result = await ctx.exec('docker', ['volume', 'inspect', name]);
  return result.code === 0;
}

function ids(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
  return `${uid}:${gid}`;
}

/**
 * Sauvegarde la base (pg_dump, format personnalisé) et le volume des documents. PostgreSQL doit
 * tourner. Les fichiers sont créés sous `backups/<horodatage>-<motif>-v<version>/`, lisibles par
 * le seul propriétaire ; aucune valeur secrète n'apparaît dans les noms ni dans les messages.
 */
export async function createBackup(
  ctx: BackupContext,
  version: string,
  reason: BackupRef['reason'],
): Promise<BackupRef> {
  const created = ctx.now();
  const id = backupId(created, reason, version);
  const rel = join('backups', id);
  const dir = join(ctx.root, rel);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    const dump = await ctx.compose.run(
      ['exec', '-T', 'postgres', 'pg_dump', '-U', 'app', '-Fc', 'app'],
      {
        stdoutFile: join(dir, DB_DUMP),
      },
    );
    if (dump.code !== 0) throw new CliError('BACKUP_DB_FAILED', tail(dump.stderr));

    const volume = volumeName(ctx.project);
    if (await volumeExists(ctx, volume)) {
      const copy = await ctx.exec('docker', [
        'run',
        '--rm',
        '--mount',
        `type=volume,src=${volume},dst=/data,readonly`,
        '--mount',
        `type=bind,src=${dir},dst=/backup`,
        ctx.toolImage,
        'sh',
        '-c',
        `tar czf /backup/${FILES_ARCHIVE} -C /data . && chown ${ids()} /backup/${FILES_ARCHIVE}`,
      ]);
      if (copy.code !== 0)
        throw new CliError('BACKUP_FILES_FAILED', redact(tail(copy.stderr), ctx.secrets));
    }

    const files: BackupMeta['files'] = [];
    for (const name of [DB_DUMP, FILES_ARCHIVE]) {
      try {
        await stat(join(dir, name));
      } catch {
        continue;
      }
      files.push({ name, ...(await sha256File(join(dir, name))) });
    }
    const meta: BackupMeta = {
      schema: 1,
      version,
      reason,
      createdAt: created.toISOString(),
      files,
    };
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { id, dir: rel, createdAt: created.toISOString(), version, reason };
}

/** Contrôle l'intégrité d'une sauvegarde avant de s'en servir. */
export async function verifyBackup(root: string, ref: BackupRef): Promise<BackupMeta> {
  const dir = join(root, ref.dir);
  let meta: BackupMeta;
  try {
    meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as BackupMeta;
  } catch {
    throw new CliError('NO_BACKUP');
  }
  if (!meta.files.some((f) => f.name === DB_DUMP)) throw new CliError('BACKUP_CORRUPT');
  for (const file of meta.files) {
    if (file.name !== DB_DUMP && file.name !== FILES_ARCHIVE) throw new CliError('BACKUP_CORRUPT');
    let actual;
    try {
      actual = await sha256File(join(dir, file.name));
    } catch {
      throw new CliError('BACKUP_CORRUPT');
    }
    if (actual.sha256 !== file.sha256 || actual.size !== file.size)
      throw new CliError('BACKUP_CORRUPT');
  }
  return meta;
}

/**
 * Restaure la sauvegarde : l'application doit être arrêtée (`down`). Remplace le contenu du volume
 * des documents, redémarre PostgreSQL seul puis recrée la base et recharge le dump.
 */
export async function restoreBackup(ctx: BackupContext, ref: BackupRef): Promise<void> {
  const meta = await verifyBackup(ctx.root, ref);
  const dir = join(ctx.root, ref.dir);
  if (meta.files.some((f) => f.name === FILES_ARCHIVE)) {
    const volume = volumeName(ctx.project);
    const restored = await ctx.exec('docker', [
      'run',
      '--rm',
      '--mount',
      `type=volume,src=${volume},dst=/data`,
      '--mount',
      `type=bind,src=${dir},dst=/backup,readonly`,
      ctx.toolImage,
      'sh',
      '-c',
      `find /data -mindepth 1 -delete && tar xzf /backup/${FILES_ARCHIVE} -C /data`,
    ]);
    if (restored.code !== 0)
      throw new CliError('RESTORE_FAILED', redact(tail(restored.stderr), ctx.secrets));
  }
  await ctx.compose.runOk(
    ['up', '-d', '--wait', '--wait-timeout', '120', 'postgres'],
    'RESTORE_FAILED',
  );
  const sql = (statement: string): string[] => [
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'app',
    '-d',
    'postgres',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    statement,
  ];
  await ctx.compose.runOk(sql('DROP DATABASE IF EXISTS app WITH (FORCE)'), 'RESTORE_FAILED');
  await ctx.compose.runOk(sql('CREATE DATABASE app OWNER app'), 'RESTORE_FAILED');
  await ctx.compose.runOk(
    [
      'exec',
      '-T',
      'postgres',
      'pg_restore',
      '-U',
      'app',
      '-d',
      'app',
      '--no-owner',
      '--exit-on-error',
    ],
    'RESTORE_FAILED',
    { stdinFile: join(dir, DB_DUMP) },
  );
}
