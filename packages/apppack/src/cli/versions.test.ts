import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildPackage, type PackageInput } from '../build.js';
import { INFRA_IMAGES, appImageRefs, renderPackageCompose } from '../compose.js';
import { generateSigningKeyPair } from '../sign.js';
import type { VersionPlan } from '../plan.js';
import type { CliDeps } from './commands.js';
import type { Exec, ExecOptions, ExecResult } from './exec.js';
import { parseEnvText } from './secrets.js';
import { profilesWith, withEnvValue } from './versions.js';
import { run } from './main.js';

const keys = generateSigningKeyPair();
let base: string;
let keyFile: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'apppack-versions-'));
  keyFile = join(base, 'platform.pub');
  await writeFile(keyFile, keys.publicKeyPem);
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const SCRIPT = `-- migration 1.0.0 -> 2.0.0\nUPDATE dossiers SET state = 'en_cours' WHERE state = 'ouvert';\n`;

function planOf(over: Partial<VersionPlan> = {}): VersionPlan {
  return {
    schema: 1,
    mode: 'migration',
    from: '1.0.0',
    to: '2.0.0',
    fromModel: 1,
    toModel: 2,
    script: {
      path: 'migration/migrate.sql',
      sha256: createHash('sha256').update(SCRIPT).digest('hex'),
    },
    registry: {
      versionColumn: 'app_version',
      tables: [{ table: 'dossiers', stateColumn: 'state', finalStates: ['clos'] }],
    },
    workflows: [{ key: 'cycle', table: 'dossiers', decision: 'migrate' }],
    ...over,
  };
}

async function makePackage(
  version: string,
  plan: VersionPlan | null,
  script = SCRIPT,
  model = plan?.toModel ?? 1,
): Promise<string> {
  const outFile = join(base, `pkg-${version}-${Math.random().toString(16).slice(2)}.tar`);
  const images = { ...appImageRefs('pilote', version), ...INFRA_IMAGES };
  const inputs: PackageInput[] = [
    {
      path: 'compose.yaml',
      data: Buffer.from(
        renderPackageCompose({
          version,
          images,
          ...(plan?.mode === 'parallel'
            ? {
                parallel: {
                  legacyVersion: plan.from,
                  legacyImages: appImageRefs('pilote', plan.from),
                  registryTables: ['dossiers'],
                  versionColumn: 'app_version',
                },
              }
            : {}),
        }),
      ),
    },
    { path: 'source/package.json', data: Buffer.from('{}') },
    { path: 'tool/bin/processia-app', data: Buffer.from('#!/bin/sh\n'), executable: true },
    { path: 'tool/lib/cli/main.js', data: Buffer.from('export {};\n') },
  ];
  if (plan !== null) {
    inputs.push({ path: 'migration/plan.json', data: Buffer.from(JSON.stringify(plan)) });
    if (plan.script !== null)
      inputs.push({ path: 'migration/migrate.sql', data: Buffer.from(script) });
  }
  await buildPackage({
    outFile,
    privateKeyPem: keys.privateKeyPem,
    app: { slug: 'pilote', name: 'Pilote', version },
    model: { version: model, revision: 'rev' },
    createdAt: new Date('2026-12-21T10:00:00Z'),
    composeFile: 'compose.yaml',
    composeProject: 'proc-pilote',
    images: [],
    inputs,
    ...(plan === null
      ? {}
      : {
          migration: {
            strategy: plan.mode === 'parallel' ? 'parallel' : 'script',
            plan: 'migration/plan.json',
          },
        }),
  });
  return outFile;
}

/** Docker simulé : pile en cours, bases (copie incluse), dossiers ouverts par version. */
class FakeDocker {
  calls: string[] = [];
  running: string | null = null;
  databases = new Set(['app']);
  /** Scripts reçus par base. */
  scripts: { database: string; text: string }[] = [];
  failScriptOn: string | null = null;
  failSchema = false;
  /** Dossiers du registre : version -> [ouverts, clos]. */
  registry: Record<string, [number, number]> = { '1.0.0': [3, 1] };
  restoredVersions: string[] = [];
  /** Échec de la requête de comptage du registre (stderr), `null` si elle réussit. */
  registryError: string | null = null;
  /** Réponse de la sonde (`table existe|colonne app_version existe`) ; `null` : la sonde échoue. */
  probe: string | null = 't|t';
  /** Conteneurs `legacy-*` présents ; `rm` les supprime sauf si `rmFails` / `rmKeeps`. */
  legacyContainers: string[] = [];
  rmFails = false;
  rmKeeps = false;

  exec: Exec = async (command, args, options?: ExecOptions): Promise<ExecResult> => {
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    const fail = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr });
    if (command !== 'docker') return fail('commande inconnue');
    const [first, second] = args;
    if (first === 'version') return ok('29.0.0\n');
    if (first === 'load' || first === 'volume') return ok();
    if (first === 'run') return ok();
    if (first !== 'compose') return fail('?');
    if (second === 'version') return ok('2.30.0\n');
    const version = (args[args.indexOf('--project-directory') + 1] as string)
      .split('/')
      .pop() as string;
    const rest = args.slice(args.indexOf('--env-file') + 2);
    const verb = rest[0] as string;
    switch (verb) {
      case 'up': {
        const services = rest.filter((a) => !a.startsWith('-') && a !== 'up' && !/^\d+$/.test(a));
        this.calls.push(`up:${version}${services.length > 0 ? `:${services.join('+')}` : ''}`);
        if (services.length === 0) this.running = version;
        return ok();
      }
      case 'stop':
        this.calls.push(`stop:${version}:${rest.slice(3).join('+')}`);
        return ok();
      case 'down':
        this.calls.push(`down:${version}`);
        this.running = null;
        return ok();
      case 'rm':
        this.calls.push(`rm:${rest.slice(2).join('+')}`);
        if (this.rmFails) return fail('rm impossible');
        if (!this.rmKeeps) this.legacyContainers = [];
        return ok();
      case 'run':
        this.calls.push(`schema:${version}`);
        return this.failSchema ? fail('migration impossible') : ok();
      case 'ps': {
        if (this.running === null) return ok('');
        const names = ['postgres', 'web', 'worker', 'api', 'minio', ...this.legacyContainers];
        return ok(
          names
            .map((s) => JSON.stringify({ Service: s, State: 'running', Health: 'healthy' }))
            .join('\n'),
        );
      }
      case 'exec': {
        const tool = rest[3] as string;
        if (tool === 'pg_dump') {
          this.calls.push(`pg_dump:${version}`);
          await writeFile(options?.stdoutFile as string, `dump de ${version}`);
          return ok();
        }
        if (tool === 'pg_restore') {
          this.calls.push(`pg_restore:${version}`);
          this.restoredVersions.push(version);
          return ok();
        }
        if (tool === 'node') {
          return ok(JSON.stringify({ db: 'ok', s3: 'ok', version: this.running }));
        }
        if (tool === 'psql') return this.psql(rest, options);
      }
    }
    return fail('verbe inconnu');
  };

  private async psql(rest: string[], options?: ExecOptions): Promise<ExecResult> {
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    const database = rest[rest.indexOf('-d') + 1] as string;
    const cIndex = rest.indexOf('-c');
    const statement = cIndex === -1 ? '' : (rest[cIndex + 1] as string);
    if (/^CREATE DATABASE (\w+) TEMPLATE app/.test(statement)) {
      this.databases.add(/^CREATE DATABASE (\w+)/.exec(statement)?.[1] as string);
      this.calls.push('create-copy');
      return ok();
    }
    if (statement.startsWith('DROP DATABASE IF EXISTS app WITH')) return ok();
    if (/^DROP DATABASE IF EXISTS (\w+)/.test(statement)) {
      this.databases.delete(/^DROP DATABASE IF EXISTS (\w+)/.exec(statement)?.[1] as string);
      this.calls.push('drop-copy');
      return ok();
    }
    if (statement.startsWith('CREATE DATABASE app OWNER')) return ok();
    if (statement.startsWith('SELECT to_regclass')) {
      if (this.probe === null) return { code: 1, stdout: '', stderr: 'connexion perdue' };
      return ok(this.probe);
    }
    if (statement.startsWith('SELECT')) {
      if (this.registryError !== null) return { code: 1, stdout: '', stderr: this.registryError };
      const rows = Object.entries(this.registry).flatMap(([v, [open, closed]]) => [
        ...(open > 0 ? [`${v}|f|${String(open)}`] : []),
        ...(closed > 0 ? [`${v}|t|${String(closed)}`] : []),
      ]);
      return ok(rows.join('\n'));
    }
    if (options?.stdinFile !== undefined) {
      const text = await readFile(options.stdinFile, 'utf8');
      this.scripts.push({ database, text });
      this.calls.push(`script:${database}`);
      if (this.failScriptOn === database) {
        return { code: 3, stdout: '', stderr: 'ERROR: MIGRATION_STATE_UNKNOWN' };
      }
    }
    return ok();
  }
}

let docker: FakeDocker;
let logs: string[];
let dir: string;
let clock: number;

const deps = (): CliDeps => ({
  exec: docker.exec,
  log: (line) => logs.push(line),
  now: () => new Date(Date.UTC(2026, 11, 21, 10, 0, clock++)),
  toolRoot: join(base, 'tool-root'),
  sleep: () => Promise.resolve(),
});
const cli = (args: string[]): Promise<number> => run([...args], deps(), { PROCESSIA_APP_DIR: dir });

beforeEach(async () => {
  docker = new FakeDocker();
  logs = [];
  clock = 0;
  dir = join(base, `inst-${Math.random().toString(16).slice(2)}`);
  const code = await cli(['install', await makePackage('1.0.0', null), '--public-key', keyFile]);
  expect(code, logs.join('\n')).toBe(0);
  logs = [];
  docker.calls = [];
});

const readState = async (): Promise<{
  current: { version: string };
  legacy?: { version: string } | null;
  retired?: string[];
  lastOperation: { outcome: string; step?: string; code?: string; kind: string } | null;
}> => JSON.parse(await readFile(join(dir, '.processia', 'state.json'), 'utf8'));

describe('update avec migration', () => {
  it('teste le script sur une copie, l’applique, puis démarre les applications', async () => {
    const code = await cli(['update', await makePackage('2.0.0', planOf())]);
    expect(code, logs.join('\n')).toBe(0);
    expect(docker.calls).toEqual([
      'stop:1.0.0:web+worker+api',
      'pg_dump:1.0.0',
      'up:2.0.0:postgres+minio-init',
      'schema:2.0.0',
      'drop-copy',
      'create-copy',
      'script:app_migration_test',
      'script:app_migration_test',
      'drop-copy',
      'script:app',
      'up:2.0.0',
    ]);
    expect(docker.scripts.every((s) => s.text === SCRIPT)).toBe(true);
    expect([...docker.databases]).toEqual(['app']);
    const state = await readState();
    expect(state.current.version).toBe('2.0.0');
    expect(state.legacy).toBeNull();
    expect(logs.join('\n')).toMatch(/script testé sur une copie \(passe 2\/2\) : 4 dossier/);
  });

  it('un script en échec sur la copie n’est jamais appliqué à la base : l’ancienne version est restaurée', async () => {
    docker.failScriptOn = 'app_migration_test';
    const envBefore = await readFile(join(dir, '.env'), 'utf8');
    const code = await cli(['update', await makePackage('2.0.0', planOf())]);
    expect(code).toBe(1);
    expect(docker.scripts.map((s) => s.database)).toEqual(['app_migration_test']);
    expect(docker.calls).toContain('drop-copy');
    expect([...docker.databases]).toEqual(['app']);
    const state = await readState();
    expect(state.current.version).toBe('1.0.0');
    expect(state.lastOperation).toMatchObject({
      outcome: 'failed_restored',
      step: 'migration',
      code: 'MIGRATION_TEST_FAILED',
    });
    expect(docker.restoredVersions).toEqual(['1.0.0']);
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe(envBefore);
    expect(docker.running).toBe('1.0.0');
  });

  it('un échec du schéma de la nouvelle version restaure l’ancienne', async () => {
    docker.failSchema = true;
    expect(await cli(['update', await makePackage('2.0.0', planOf())])).toBe(1);
    expect(docker.scripts).toEqual([]);
    expect((await readState()).lastOperation).toMatchObject({
      step: 'schema',
      code: 'SCHEMA_FAILED',
    });
  });

  it('refuse un plan qui ne part pas du modèle installé, avant tout arrêt', async () => {
    const code = await cli([
      'update',
      await makePackage('4.0.0', planOf({ to: '4.0.0', fromModel: 3, toModel: 4 })),
    ]);
    expect(code).toBe(1);
    expect(logs.join('\n')).toMatch(/PLAN_BASE_MISMATCH/);
    expect(docker.calls.filter((c) => c.startsWith('stop'))).toEqual([]);
    expect((await readState()).current.version).toBe('1.0.0');
  });

  it('refuse un modèle plus récent sans plan (dossiers en cours non migrés), sauf --allow-model-jump', async () => {
    const pkg = await makePackage('2.0.0', null, SCRIPT, 2);
    expect(await cli(['update', pkg])).toBe(1);
    expect(logs.join('\n')).toMatch(/MIGRATION_MISSING/);
    expect(docker.calls.filter((c) => c.startsWith('stop'))).toEqual([]);
    logs = [];
    expect(await cli(['update', pkg, '--allow-model-jump']), logs.join('\n')).toBe(0);
  });

  it('une reconstruction du modèle déjà installé n’exécute pas le plan', async () => {
    expect(await cli(['update', await makePackage('2.0.0', planOf())])).toBe(0);
    docker.calls = [];
    docker.scripts = [];
    const code = await cli(['update', await makePackage('2.1.0', planOf({ to: '2.1.0' }))]);
    expect(code, logs.join('\n')).toBe(0);
    expect(docker.scripts).toEqual([]);
    expect(docker.calls.filter((c) => c.startsWith('schema'))).toEqual([]);
    expect((await readState()).current.version).toBe('2.1.0');
  });

  it('refuse un script dont l’empreinte ne correspond pas au plan', async () => {
    const code = await cli([
      'update',
      await makePackage('2.0.0', planOf(), `${SCRIPT}-- altéré\n`),
    ]);
    expect(code).toBe(1);
    expect(logs.join('\n')).toMatch(/PLAN_INVALID/);
    expect(docker.calls.filter((c) => c.startsWith('stop'))).toEqual([]);
  });
});

describe('versions parallèles', () => {
  const parallel = (): VersionPlan =>
    planOf({
      mode: 'parallel',
      workflows: [{ key: 'cycle', table: 'dossiers', decision: 'finish_old' }],
    });

  it('active le profil de l’ancienne version et enregistre son retrait à venir', async () => {
    const code = await cli(['update', await makePackage('2.0.0', parallel())]);
    expect(code, logs.join('\n')).toBe(0);
    const env = parseEnvText(await readFile(join(dir, '.env'), 'utf8'));
    expect(env['COMPOSE_PROFILES']).toContain('legacy');
    expect(env['ROUTER_LEGACY_URL']).toBeUndefined();
    expect((await readState()).legacy).toMatchObject({ version: '1.0.0' });
  });

  it('refuse une autre mise à jour tant que l’ancienne version termine ses dossiers', async () => {
    await cli(['update', await makePackage('2.0.0', parallel())]);
    logs = [];
    const code = await cli(['update', await makePackage('3.0.0', null, SCRIPT, 2)]);
    expect(code).toBe(1);
    expect(logs.join('\n')).toMatch(/LEGACY_STILL_ACTIVE/);
    expect((await readState()).current.version).toBe('2.0.0');
  });

  it('status affiche les dossiers par version', async () => {
    docker.registry = { '1.0.0': [2, 1], '2.0.0': [1, 0] };
    await cli(['update', await makePackage('2.0.0', parallel())]);
    logs = [];
    expect(await cli(['status', '--json'])).toBe(0);
    const report = JSON.parse(logs.join('\n')) as {
      legacyVersion: string;
      cases: { version: string; open: number; closed: number }[];
    };
    expect(report.legacyVersion).toBe('1.0.0');
    expect(report.cases).toEqual([
      { version: '1.0.0', open: 2, closed: 1 },
      { version: '2.0.0', open: 1, closed: 0 },
    ]);
  });

  it('le retrait est refusé tant qu’un dossier est ouvert, puis possible une fois clos', async () => {
    await cli(['update', await makePackage('2.0.0', parallel())]);
    docker.registry = { '1.0.0': [1, 3], '2.0.0': [4, 0] };
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/OPEN_CASES_REMAIN/);
    expect(docker.calls.some((c) => c.startsWith('rm:'))).toBe(false);
    expect((await readState()).legacy).toMatchObject({ version: '1.0.0' });

    docker.registry = { '1.0.0': [0, 4], '2.0.0': [4, 0] };
    expect(await cli(['retire', '1.0.0'])).toBe(1);
    expect(logs.join('\n')).toMatch(/CONFIRM_REQUIRED_RETIRE/);
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes']), logs.join('\n')).toBe(0);
    expect(docker.calls).toContain('rm:legacy-api+legacy-worker+legacy-web');
    const state = await readState();
    expect(state.legacy).toBeNull();
    expect(state.retired).toEqual(['1.0.0']);
    const env = parseEnvText(await readFile(join(dir, '.env'), 'utf8'));
    expect(env['COMPOSE_PROFILES']).not.toContain('legacy');
    expect(env['ROUTER_LEGACY_URL']).toBe('');
    // Une mise à jour suivante est de nouveau possible.
    expect(await cli(['update', await makePackage('3.0.0', null, SCRIPT, 2)])).toBe(0);
  });

  it('retire refuse quand le comptage des dossiers échoue (jamais « aucun dossier »)', async () => {
    await cli(['update', await makePackage('2.0.0', parallel())]);
    docker.registryError = 'psql: error: connection to server failed';
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/REGISTRY_UNREADABLE/);
    expect(docker.calls.some((c) => c.startsWith('rm:'))).toBe(false);
    expect((await readState()).legacy).toMatchObject({ version: '1.0.0' });
  });

  it('retire tolère une table absente ou sans colonne de version, quelle que soit la langue de Postgres', async () => {
    for (const probe of ['f|f', 't|f']) {
      docker.probe = 't|t';
      await cli(['update', await makePackage('2.0.0', parallel())]);
      // Message localisé : le comptage ne dépend jamais du texte de l'erreur.
      docker.registryError = 'ERREUR:  la relation « dossiers » n’existe pas';
      docker.probe = probe;
      logs = [];
      expect(await cli(['retire', '1.0.0', '--yes']), `${probe} ${logs.join('\n')}`).toBe(0);
      // Réinitialise l'installation pour le tour suivant.
      dir = join(base, `inst-${Math.random().toString(16).slice(2)}`);
      docker = new FakeDocker();
      await cli(['install', await makePackage('1.0.0', null), '--public-key', keyFile]);
    }
  });

  it('une erreur du comptage (même « n’existe pas » localisé) ou de la sonde refuse le retrait', async () => {
    await cli(['update', await makePackage('2.0.0', parallel())]);
    docker.registryError = 'ERREUR:  la relation « dossiers » n’existe pas';
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/REGISTRY_UNREADABLE/);
    docker.registryError = null;
    docker.probe = null;
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/REGISTRY_UNREADABLE/);
  });

  it('une table sans colonne de version ne bloque pas la mise à jour avec migration', async () => {
    docker.probe = 't|f';
    logs = [];
    expect(await cli(['update', await makePackage('2.0.0', planOf())]), logs.join('\n')).toBe(0);
  });

  it('le test du script échoue si le comptage des dossiers échoue', async () => {
    docker.registryError = 'psql: error: server closed the connection unexpectedly';
    logs = [];
    expect(await cli(['update', await makePackage('2.0.0', planOf())])).toBe(1);
    expect(logs.join('\n')).toMatch(/REGISTRY_UNREADABLE/);
    expect(docker.scripts.some((x) => x.database === 'app')).toBe(false);
  });

  it('retire arrête les services de l’ancienne version AVANT de désactiver son profil', async () => {
    await cli(['update', await makePackage('2.0.0', parallel())]);
    docker.registry = { '1.0.0': [0, 4], '2.0.0': [4, 0] };
    docker.rmFails = true;
    docker.legacyContainers = ['legacy-api', 'legacy-worker', 'legacy-web'];
    const envBefore = await readFile(join(dir, '.env'), 'utf8');
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/LEGACY_STOP_FAILED/);
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe(envBefore);
    expect((await readState()).legacy).toMatchObject({ version: '1.0.0' });
  });

  it('retire refuse si un conteneur legacy-* subsiste après l’arrêt', async () => {
    await cli(['update', await makePackage('2.0.0', parallel())]);
    docker.registry = { '1.0.0': [0, 4], '2.0.0': [4, 0] };
    docker.rmKeeps = true;
    docker.legacyContainers = ['legacy-web'];
    const envBefore = await readFile(join(dir, '.env'), 'utf8');
    logs = [];
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/LEGACY_STOP_FAILED/);
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe(envBefore);
    expect((await readState()).legacy).toMatchObject({ version: '1.0.0' });
  });

  it('retire refuse une version qui n’est pas l’ancienne et une installation sans versions parallèles', async () => {
    expect(await cli(['retire', '1.0.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/NO_LEGACY/);
    await cli(['update', await makePackage('2.0.0', parallel())]);
    logs = [];
    expect(await cli(['retire', '0.9.0', '--yes'])).toBe(1);
    expect(logs.join('\n')).toMatch(/LEGACY_VERSION_MISMATCH/);
  });
});

describe('aide du .env', () => {
  it('profilesWith et withEnvValue ne touchent que leur clé', () => {
    const text = 'A=1\nCOMPOSE_PROFILES=mailpit\nSECRET=abc\n';
    expect(profilesWith(text, true)).toBe('A=1\nCOMPOSE_PROFILES=mailpit,legacy\nSECRET=abc\n');
    expect(profilesWith(profilesWith(text, true), false)).toBe(text);
    expect(profilesWith('A=1\n', true)).toBe('A=1\nCOMPOSE_PROFILES=legacy\n');
    expect(withEnvValue('A=1', 'B', '2')).toBe('A=1\nB=2\n');
    expect(withEnvValue('A=1\nB=0\n', 'B', 'x$&')).toBe('A=1\nB=x$&\n');
  });
});
