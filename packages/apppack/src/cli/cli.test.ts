import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildPackage } from '../build.js';
import { INFRA_IMAGES, appImageRefs, renderPackageCompose } from '../compose.js';
import { generateSigningKeyPair } from '../sign.js';
import { parseArgs, run } from './main.js';
import type { CliDeps } from './commands.js';
import type { Exec, ExecOptions, ExecResult } from './exec.js';
import { parseEnvText } from './secrets.js';

const keys = generateSigningKeyPair();
const wrongKeys = generateSigningKeyPair();
let base: string;
let keyFile: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'apppack-cli-'));
  keyFile = join(base, 'platform.pub');
  await writeFile(keyFile, keys.publicKeyPem);
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

async function makePackage(
  version: string,
  privateKeyPem = keys.privateKeyPem,
  slug = 'pilote',
): Promise<string> {
  const outFile = join(base, `pkg-${slug}-${version}-${Math.random().toString(16).slice(2)}.tar`);
  const images = { ...appImageRefs(slug, version), ...INFRA_IMAGES };
  await buildPackage({
    outFile,
    privateKeyPem,
    app: { slug, name: 'Pilote', version },
    model: { version: 1, revision: 'rev' },
    createdAt: new Date('2026-12-21T10:00:00Z'),
    composeFile: 'compose.yaml',
    composeProject: `proc-${slug}`,
    images: Object.entries(images).map(([service, ref]) => ({ service, ref, id: '' })),
    inputs: [
      { path: 'compose.yaml', data: Buffer.from(renderPackageCompose({ version, images })) },
      { path: 'images/images.tar', data: Buffer.from(`images ${version}`) },
      { path: 'source/package.json', data: Buffer.from('{}') },
      { path: 'tool/bin/processia-app', data: Buffer.from('#!/bin/sh\n'), executable: true },
      { path: 'tool/lib/cli/main.js', data: Buffer.from('export {};\n') },
    ],
  });
  return outFile;
}

/** Docker simulé : conteneurs, version en cours, sauvegardes ; pannes injectables par version. */
class FakeDocker {
  calls: string[] = [];
  running: string | null = null;
  failUp = new Set<string>();
  failHealthFor = new Set<string>();
  failRestore = false;
  restored: string[] = [];

  exec: Exec = async (
    command: string,
    args: string[],
    options?: ExecOptions,
  ): Promise<ExecResult> => {
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    const fail = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr });
    if (command !== 'docker') return fail('commande inconnue');
    const [first, second] = args;
    if (first === 'version') return ok('29.0.0\n');
    if (first === 'load') {
      this.calls.push('load');
      return ok();
    }
    if (first === 'volume') return ok();
    if (first === 'run') {
      this.calls.push('run-volume');
      const mount = args.find((a) => a.startsWith('type=bind,') && a.endsWith('dst=/backup'));
      if (mount !== undefined) {
        const src = /src=([^,]+)/.exec(mount)?.[1] ?? '';
        await writeFile(join(src, 'files.tar.gz'), 'documents');
      }
      return ok();
    }
    if (first !== 'compose') return fail('?');
    if (second === 'version') return ok('2.30.0\n');
    const dirIndex = args.indexOf('--project-directory');
    const version = (args[dirIndex + 1] as string).split('/').pop() as string;
    const rest = args.slice(args.indexOf('--env-file') + 2);
    const verb = rest[0] as string;
    if (verb === 'up') {
      this.calls.push(`up:${version}${rest.includes('postgres') ? ':postgres' : ''}`);
      if (rest.includes('postgres')) return ok();
      if (this.failUp.has(version)) return fail('container api exited (1)');
      this.running = version;
      return ok();
    }
    if (verb === 'stop') {
      this.calls.push(`stop:${version}`);
      return ok();
    }
    if (verb === 'down') {
      this.calls.push(`down:${version}`);
      this.running = null;
      return ok();
    }
    if (verb === 'ps') {
      if (this.running === null) return ok('');
      const rows = ['postgres', 'api', 'web', 'worker', 'minio'].map((s) =>
        JSON.stringify({ Service: s, State: 'running', Health: 'healthy' }),
      );
      return ok(rows.join('\n'));
    }
    if (verb === 'exec') {
      const tool = rest[3] as string;
      if (tool === 'pg_dump') {
        this.calls.push(`pg_dump:${version}`);
        await writeFile(options?.stdoutFile as string, `dump de ${version}`);
        return ok();
      }
      if (tool === 'pg_restore') {
        this.calls.push(`pg_restore:${version}`);
        if (this.failRestore) return fail('restore error');
        this.restored.push(await readFile(options?.stdinFile as string, 'utf8'));
        return ok();
      }
      if (tool === 'psql') {
        this.calls.push('psql');
        return ok();
      }
      if (tool === 'node') {
        const expected = this.running as string;
        const reported = this.failHealthFor.has(expected) ? 'db-down' : 'ok';
        return ok(JSON.stringify({ db: reported, s3: 'ok', version: expected }));
      }
    }
    return fail('verbe inconnu');
  };
}

let docker: FakeDocker;
let logs: string[];
let dir: string;
let clock: number;

function deps(): CliDeps {
  return {
    exec: docker.exec,
    log: (line) => logs.push(line),
    now: () => new Date(Date.UTC(2026, 11, 21, 10, 0, clock++)),
    toolRoot: join(base, 'tool-root'),
    sleep: () => Promise.resolve(),
  };
}

const cli = (args: string[]): Promise<number> => run([...args], deps(), { PROCESSIA_APP_DIR: dir });

beforeEach(async () => {
  docker = new FakeDocker();
  logs = [];
  clock = 0;
  dir = join(base, `inst-${Math.random().toString(16).slice(2)}`);
});

async function installed(version = '1.0.0'): Promise<void> {
  const code = await cli(['install', await makePackage(version), '--public-key', keyFile]);
  expect(code, logs.join('\n')).toBe(0);
  logs = [];
}

const readState = async (): Promise<{
  current: { version: string };
  previous: { version: string } | null;
  backups: { id: string; dir: string }[];
  lastOperation: { outcome: string; step?: string } | null;
}> => JSON.parse(await readFile(join(dir, '.processia', 'state.json'), 'utf8'));

describe('arguments', () => {
  it('lit options et indicateurs', () => {
    const parsed = parseArgs(['install', 'p.tar', '--dir', '/x', '--yes', '--web-port=8080']);
    expect(parsed.command).toBe('install');
    expect(parsed.positional).toEqual(['p.tar']);
    expect(parsed.options.get('dir')).toBe('/x');
    expect(parsed.options.get('yes')).toBe(true);
    expect(parsed.options.get('web-port')).toBe('8080');
  });
  it('refuse une commande inconnue (code 64)', async () => {
    docker = new FakeDocker();
    expect(await cli(['detruire'])).toBe(64);
  });
});

describe('install', () => {
  it('vérifie, extrait, crée des secrets locaux (0600), démarre et écrit l’état', async () => {
    await installed();
    const state = await readState();
    expect(state.current.version).toBe('1.0.0');
    expect(docker.calls).toContain('load');
    expect(docker.calls).toContain('up:1.0.0');
    const envStat = await stat(join(dir, '.env'));
    expect(envStat.mode & 0o777).toBe(0o600);
    const env = parseEnvText(await readFile(join(dir, '.env'), 'utf8'));
    expect(env['SESSION_SECRET']?.length).toBeGreaterThanOrEqual(32);
    expect(env['MASTER_KEY']).not.toBe(env['SESSION_SECRET']);
    expect(env['BOOTSTRAP_ADMIN_PASSWORD']?.length).toBeGreaterThanOrEqual(12);
    expect(env['DATABASE_URL']).toContain(env['POSTGRES_PASSWORD']);
    // L'outil et la clé de confiance sont installés.
    expect(await readFile(join(dir, '.processia', 'trusted.pub'), 'utf8')).toBe(keys.publicKeyPem);
    expect((await stat(join(dir, 'tool', 'bin', 'processia-app'))).mode & 0o111).not.toBe(0);
  });

  it('n’écrit aucun secret dans la sortie', async () => {
    const code = await cli(['install', await makePackage('1.0.0'), '--public-key', keyFile]);
    expect(code).toBe(0);
    const env = parseEnvText(await readFile(join(dir, '.env'), 'utf8'));
    const output = logs.join('\n');
    for (const key of [
      'POSTGRES_PASSWORD',
      'SESSION_SECRET',
      'MASTER_KEY',
      'S3_SECRET_KEY',
      'BOOTSTRAP_ADMIN_PASSWORD',
    ]) {
      expect(output).not.toContain(env[key] as string);
    }
  });

  it('refuse une signature altérée sans rien extraire ni démarrer (code 3)', async () => {
    const pkg = await makePackage('1.0.0');
    const data = await readFile(pkg);
    data[600] = data[600] === 0x41 ? 0x42 : 0x41; // dans le manifeste
    const altered = `${pkg}.altered`;
    await writeFile(altered, data);
    const code = await cli(['install', altered, '--public-key', keyFile]);
    expect(code).toBe(3);
    expect(logs.join('\n')).toMatch(/SIGNATURE_INVALID/);
    expect(docker.calls).toEqual([]);
    await expect(stat(join(dir, 'releases'))).rejects.toThrow();
    await expect(stat(join(dir, '.env'))).rejects.toThrow();
  });

  it('refuse un paquet signé par une autre clé (code 3)', async () => {
    const pkg = await makePackage('1.0.0', wrongKeys.privateKeyPem);
    expect(await cli(['install', pkg, '--public-key', keyFile])).toBe(3);
    expect(docker.calls).toEqual([]);
  });

  it('refuse une seconde installation', async () => {
    await installed();
    expect(await cli(['install', await makePackage('1.0.0'), '--public-key', keyFile])).toBe(1);
    expect(logs.join('\n')).toMatch(/ALREADY_INSTALLED/);
  });

  it('démarrage en échec : arrête la pile et n’écrit pas d’état', async () => {
    docker.failUp.add('1.0.0');
    const code = await cli(['install', await makePackage('1.0.0'), '--public-key', keyFile]);
    expect(code).toBe(1);
    expect(docker.calls).toContain('down:1.0.0');
    await expect(stat(join(dir, '.processia', 'state.json'))).rejects.toThrow();
  });
});

describe('update', () => {
  it('sauvegarde, démarre la nouvelle version et vérifie sa santé', async () => {
    await installed();
    docker.calls = [];
    const code = await cli(['update', await makePackage('1.1.0')]);
    expect(code, logs.join('\n')).toBe(0);
    const state = await readState();
    expect(state.current.version).toBe('1.1.0');
    expect(state.previous?.version).toBe('1.0.0');
    expect(state.backups).toHaveLength(1);
    const order = docker.calls.filter((c) => /^(stop|pg_dump|up):/.test(c));
    expect(order).toEqual(['stop:1.0.0', 'pg_dump:1.0.0', 'up:1.1.0']);
    const meta = JSON.parse(
      await readFile(join(dir, state.backups[0]!.dir, 'meta.json'), 'utf8'),
    ) as {
      files: { name: string }[];
    };
    expect(meta.files.map((f) => f.name).sort()).toEqual(['db.dump', 'files.tar.gz']);
    expect(state.backups[0]!.id).toMatch(/^\d{8}T\d{6}Z-update-v1\.0\.0$/);
  });

  it('un échec au démarrage restaure l’ancienne version (sauvegarde rechargée)', async () => {
    await installed();
    docker.failUp.add('1.1.0');
    const code = await cli(['update', await makePackage('1.1.0')]);
    expect(code).toBe(1);
    const state = await readState();
    expect(state.current.version).toBe('1.0.0');
    expect(state.previous).toBeNull();
    expect(state.lastOperation).toMatchObject({ outcome: 'failed_restored', step: 'start' });
    expect(docker.restored).toEqual(['dump de 1.0.0']);
    expect(docker.calls.slice(-2)).toEqual(['pg_restore:1.0.0', 'up:1.0.0']);
    expect(docker.running).toBe('1.0.0');
    expect(logs.join('\n')).toMatch(/restaurée/);
  });

  it('une santé dégradée après démarrage restaure aussi l’ancienne version', async () => {
    await installed();
    docker.failHealthFor.add('1.1.0');
    const code = await cli(['update', await makePackage('1.1.0')]);
    expect(code).toBe(1);
    expect((await readState()).current.version).toBe('1.0.0');
    expect((await readState()).lastOperation).toMatchObject({
      outcome: 'failed_restored',
      step: 'health',
    });
    expect(docker.running).toBe('1.0.0');
  });

  it('si la restauration échoue aussi, sort en code 2 et garde la sauvegarde', async () => {
    await installed();
    docker.failUp.add('1.1.0');
    docker.failRestore = true;
    const code = await cli(['update', await makePackage('1.1.0')]);
    expect(code).toBe(2);
    expect((await readState()).lastOperation).toMatchObject({ outcome: 'failed' });
    const kept = await readdir(join(dir, 'backups'));
    expect(kept).toHaveLength(1);
    expect(logs.join('\n')).toMatch(/Sauvegarde conservée/);
  });

  it('refuse un paquet altéré avant d’arrêter quoi que ce soit', async () => {
    await installed();
    docker.calls = [];
    const pkg = await makePackage('1.1.0');
    const data = await readFile(pkg);
    data[data.length - 3000] = 0x58;
    await writeFile(`${pkg}.x`, data);
    const code = await cli(['update', `${pkg}.x`]);
    expect([3]).toContain(code);
    expect(docker.calls).toEqual([]);
    expect((await readState()).current.version).toBe('1.0.0');
  });

  it('refuse un paquet signé par une autre clé, une autre application, une version non plus récente', async () => {
    await installed();
    docker.calls = [];
    expect(await cli(['update', await makePackage('1.1.0', wrongKeys.privateKeyPem)])).toBe(3);
    expect(await cli(['update', await makePackage('1.1.0', keys.privateKeyPem, 'autre')])).toBe(1);
    expect(logs.join('\n')).toMatch(/WRONG_APP/);
    expect(await cli(['update', await makePackage('1.0.0')])).toBe(1);
    expect(logs.join('\n')).toMatch(/NOT_NEWER/);
    expect(docker.calls).toEqual([]);
  });
});

describe('update --allow-downgrade : la version précédente n’est jamais perdue', () => {
  it('un paquet altéré de la version précédente est refusé et laisse releases/<précédente> intact', async () => {
    await installed();
    await cli(['update', await makePackage('1.1.0')]);
    const state0 = await readState();
    expect(state0.previous?.version).toBe('1.0.0');
    const pkg = await makePackage('1.0.0');
    const data = await readFile(pkg);
    data[data.length - 3000] = 0x58;
    await writeFile(`${pkg}.x`, data);
    logs = [];
    expect(await cli(['update', `${pkg}.x`, '--allow-downgrade'])).toBe(3);
    await expect(stat(join(dir, 'releases', '1.0.0', 'compose.yaml'))).resolves.toBeDefined();
    await expect(readdir(join(dir, 'releases'))).resolves.toEqual(['1.0.0', '1.1.0']);
    // La version précédente reste utilisable : le retour arrière fonctionne.
    expect(await cli(['rollback', '--yes']), logs.join('\n')).toBe(0);
    expect((await readState()).current.version).toBe('1.0.0');
  });

  it('un paquet valide de la version précédente la remplace après extraction réussie', async () => {
    await installed();
    await cli(['update', await makePackage('1.1.0')]);
    logs = [];
    expect(await cli(['update', await makePackage('1.0.0'), '--allow-downgrade'])).toBe(0);
    const state = await readState();
    expect(state.current.version).toBe('1.0.0');
    expect(await readdir(join(dir, 'releases'))).toEqual(['1.0.0', '1.1.0']);
  });
});

describe('rollback, backup, status', () => {
  it('un rollback qui échoue remet la version courante en service et garde la sauvegarde de sécurité', async () => {
    await installed();
    await cli(['update', await makePackage('1.1.0')]);
    logs = [];
    docker.failUp.add('1.0.0');
    expect(await cli(['rollback', '--yes'])).toBe(1);
    const state = await readState();
    expect(state.current.version).toBe('1.1.0');
    expect(state.previous?.version).toBe('1.0.0');
    expect(state.lastOperation).toMatchObject({
      kind: 'rollback',
      outcome: 'failed_restored',
      step: 'start',
    });
    // La sauvegarde de sécurité est inscrite dans l'état et a servi à la restauration.
    expect(state.backups.map((b) => b.id.split('-')[1])).toEqual(['update', 'rollback']);
    expect(docker.restored).toEqual(['dump de 1.0.0', 'dump de 1.1.0']);
    expect(docker.running).toBe('1.1.0');
    expect(docker.calls.slice(-2)).toEqual(['pg_restore:1.1.0', 'up:1.1.0']);
  });

  it('si la reprise du rollback échoue aussi : code 2, état failed, sauvegardes conservées', async () => {
    await installed();
    await cli(['update', await makePackage('1.1.0')]);
    docker.failUp.add('1.0.0');
    docker.failUp.add('1.1.0');
    expect(await cli(['rollback', '--yes'])).toBe(2);
    expect((await readState()).lastOperation).toMatchObject({
      kind: 'rollback',
      outcome: 'failed',
    });
    expect((await readdir(join(dir, 'backups'))).length).toBe(2);
  });

  it('rollback exige --yes puis restaure la sauvegarde précédant la mise à jour', async () => {
    await installed();
    await cli(['update', await makePackage('1.1.0')]);
    logs = [];
    docker.calls = [];
    expect(await cli(['rollback'])).toBe(1);
    expect(logs.join('\n')).toMatch(/CONFIRM_REQUIRED/);
    expect(docker.calls).toEqual([]);

    expect(await cli(['rollback', '--yes']), logs.join('\n')).toBe(0);
    const state = await readState();
    expect(state.current.version).toBe('1.0.0');
    expect(state.previous).toBeNull();
    expect(docker.restored).toEqual(['dump de 1.0.0']);
    // filet de sécurité : l'état de 1.1.0 est sauvegardé avant d'être remplacé
    expect(state.backups.map((b) => b.id.split('-')[1])).toEqual(['update', 'rollback']);
    expect(docker.running).toBe('1.0.0');
  });

  it('rollback sans version précédente', async () => {
    await installed();
    expect(await cli(['rollback', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/NO_PREVIOUS/);
  });

  it('refuse de restaurer une sauvegarde altérée', async () => {
    await installed();
    await cli(['update', await makePackage('1.1.0')]);
    const state = await readState();
    await writeFile(join(dir, state.backups[0]!.dir, 'db.dump'), 'corrompu');
    logs = [];
    expect(await cli(['rollback', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/BACKUP_CORRUPT/);
    expect(docker.restored).toEqual([]);
  });

  it('backup horodate la base et les documents, sans secret dans le nom ni la sortie', async () => {
    await installed();
    docker.running = '1.0.0';
    expect(await cli(['backup'])).toBe(0);
    const state = await readState();
    expect(state.backups).toHaveLength(1);
    expect(state.backups[0]!.id).toMatch(/^\d{8}T\d{6}Z-manual-v1\.0\.0$/);
    const env = parseEnvText(await readFile(join(dir, '.env'), 'utf8'));
    const text = logs.join('\n') + JSON.stringify(state);
    for (const value of Object.values(env)) {
      if (value.length >= 8) expect(text).not.toContain(value);
    }
    expect((await stat(join(dir, state.backups[0]!.dir))).mode & 0o777).toBe(0o700);
  });

  it('status affiche la version, les services et les sauvegardes (JSON sans secret)', async () => {
    await installed();
    docker.running = '1.0.0';
    expect(await cli(['status', '--json'])).toBe(0);
    const report = JSON.parse(logs.join('\n')) as { version: string; services: unknown[] };
    expect(report.version).toBe('1.0.0');
    expect(report.services).toHaveLength(5);
    const env = parseEnvText(await readFile(join(dir, '.env'), 'utf8'));
    expect(logs.join('\n')).not.toContain(env['MASTER_KEY'] as string);
  });

  it('status sans installation', async () => {
    expect(await cli(['status'])).toBe(1);
    expect(logs.join('\n')).toMatch(/NOT_INSTALLED/);
  });
});
