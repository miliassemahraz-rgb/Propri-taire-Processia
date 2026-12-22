import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  appImageRefs,
  assemblePackage,
  generateSigningKeyPair,
  type VersionPlan,
} from '@processia/apppack';
import { generateMigrationScript, type MigrationMap } from '@processia/model';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Acceptation de WP-39 avec Docker réel (APP_PACKAGE_DOCKER_INT=1) : migration des dossiers en cours
 * (script testé sur une copie, échec restauré), versions parallèles (aiguillage, valeur par défaut,
 * nouveaux dossiers sur N+1) et retrait de N après clôture du dernier dossier. Projets Docker
 * `wp39-mig` et `wp39-par`, ports 58391 et 58392, images `processia-app/wp39app-*`. Les images sont
 * celles du squelette (déjà construites) réétiquetées ; aucune clé n'est versionnée.
 */
const enabled = process.env['APP_PACKAGE_DOCKER_INT'] === '1';
const run = promisify(execFile);
const SLUG = 'wp39app';
const SKELETON = resolve(import.meta.dirname, '../../../../templates/app-skeleton');
const TOOL = resolve(import.meta.dirname, '../../../../packages/apppack/dist/cli/main.js');
const SKIP = new Set(['node_modules', '.next', 'dist', '.turbo', 'coverage', '.git']);
const VERSIONS = ['1.0.0', '2.0.0', '3.0.0'];

let work: string;
const keys = generateSigningKeyPair();

/** Environnement minimal : le `.env` du dépôt (S3_*, DATABASE_*) fausserait l'interpolation de compose. */
const CLEAN_ENV: NodeJS.ProcessEnv = {
  PATH: process.env['PATH'],
  HOME: process.env['HOME'],
  ...(process.env['DOCKER_HOST'] === undefined ? {} : { DOCKER_HOST: process.env['DOCKER_HOST'] }),
};

async function sh(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await run(command, args, {
      maxBuffer: 64 * 1024 * 1024,
      ...(env === undefined ? {} : { env }),
    });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      out: `${e.stdout ?? ''}${e.stderr ?? ''}`,
    };
  }
}

const cli = (args: string[]): Promise<{ code: number; out: string }> =>
  sh('node', [TOOL, ...args], CLEAN_ENV);

async function skeletonFiles(): Promise<{ path: string; data: Buffer; executable?: boolean }[]> {
  const out: { path: string; data: Buffer; executable?: boolean }[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const rel = relative(SKELETON, full).split('\\').join('/');
        if (rel === '.env') continue;
        const info = await stat(full);
        out.push({
          path: rel,
          data: await readFile(full),
          ...((info.mode & 0o111) === 0 ? {} : { executable: true }),
        });
      }
    }
  }
  await walk(SKELETON);
  return out;
}

const map: MigrationMap = {
  schema: 1,
  fromModelVersion: 1,
  toModelVersion: 2,
  workflows: [
    {
      workflowId: 'wf1',
      workflowKey: 'cycle',
      workflowLabel: 'Cycle',
      entityKey: 'dossier',
      decision: 'migrate',
      table: 'dossiers',
      stateColumn: 'state',
      removed: false,
      states: [
        { from: 'ouvert', to: 'en_cours', origin: 'manual' },
        { from: 'controle_ancien', to: 'controle', origin: 'manual' },
        { from: 'clos', to: 'clos', origin: 'same' },
      ],
      finalStates: ['clos'],
      addedStates: [],
    },
  ],
  fields: [],
};

function planOf(
  mode: 'migration' | 'parallel',
  from: string,
  to: string,
  script: string,
): VersionPlan {
  return {
    schema: 1,
    mode,
    from,
    to,
    fromModel: 1,
    toModel: 2,
    script: {
      path: 'migration/migrate.sql',
      sha256: createHash('sha256').update(script).digest('hex'),
    },
    registry: {
      versionColumn: 'app_version',
      tables: [{ table: 'dossiers', stateColumn: 'state', finalStates: ['clos'] }],
    },
    workflows: [
      { key: 'cycle', table: 'dossiers', decision: mode === 'parallel' ? 'finish_old' : 'migrate' },
    ],
  };
}

async function makePackage(
  file: string,
  version: string,
  plan: { plan: VersionPlan; script: string } | null,
  project: string,
  model = plan?.plan.toModel ?? 1,
): Promise<void> {
  const source = await skeletonFiles();
  await assemblePackage({
    outFile: file,
    privateKeyPem: keys.privateKeyPem,
    app: { slug: SLUG, name: 'Application WP39', version },
    model: { version: model, revision: 'wp39-int' },
    createdAt: new Date(),
    sourceFiles: source,
    images: null,
    composeProject: project,
    ...(plan === null
      ? {}
      : {
          versionPlan: {
            plan: plan.plan,
            script: plan.script,
            ...(plan.plan.mode === 'parallel' ? { legacy: { sourceFiles: source } } : {}),
          },
        }),
  });
}

async function tagVersion(version: string): Promise<void> {
  const refs = appImageRefs(SLUG, version);
  for (const [name, ref] of Object.entries({ api: refs.api, worker: refs.worker, web: refs.web })) {
    const res = await sh('docker', ['tag', `app-skeleton-${name}:latest`, ref]);
    expect(res.code, res.out).toBe(0);
  }
}

const inst = (name: string): string => join(work, name);

async function pg(project: string, sql: string): Promise<string> {
  const res = await sh('docker', [
    'exec',
    `${project}-postgres-1`,
    'psql',
    '-U',
    'app',
    '-d',
    'app',
    '-v',
    'ON_ERROR_STOP=1',
    '-qAtc',
    sql,
  ]);
  expect(res.code, res.out).toBe(0);
  return res.out.trim();
}

async function cleanup(project: string): Promise<void> {
  const containers = await sh('docker', [
    'ps',
    '-aq',
    '--filter',
    `label=com.docker.compose.project=${project}`,
  ]);
  for (const id of containers.out.split('\n').filter(Boolean)) await sh('docker', ['rm', '-f', id]);
  for (const kind of ['volume', 'network']) {
    const list = await sh('docker', [
      kind,
      'ls',
      '-q',
      '--filter',
      `label=com.docker.compose.project=${project}`,
    ]);
    for (const id of list.out.split('\n').filter(Boolean)) await sh('docker', [kind, 'rm', id]);
  }
}

async function get(
  port: number,
  path: string,
): Promise<{ status: number; version: string | null }> {
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    headers: { accept: 'text/html' },
    redirect: 'manual',
  });
  await res.arrayBuffer();
  return { status: res.status, version: res.headers.get('x-processia-app-version') };
}

describe.skipIf(!enabled)(
  'versions : migration, versions parallèles, retrait (Docker réel)',
  () => {
    beforeAll(async () => {
      work = await mkdtemp(join(tmpdir(), 'wp39-'));
      for (const v of VERSIONS) await tagVersion(v);
      await writeFile(join(work, 'platform.pub'), keys.publicKeyPem);
    }, 300_000);

    afterAll(async () => {
      if (process.env['WP39_KEEP'] === '1') return;
      for (const project of ['wp39-mig', 'wp39-par']) await cleanup(project);
      for (const v of VERSIONS) {
        for (const ref of Object.values(appImageRefs(SLUG, v))) await sh('docker', ['rmi', ref]);
      }
      await rm(work, { recursive: true, force: true });
    }, 300_000);

    describe('migration', () => {
      const project = 'wp39-mig';
      const port = 58391;

      it('un script en échec sur la copie n’est jamais appliqué : l’ancienne version est restaurée', async () => {
        await makePackage(join(work, 'm1.tar'), '1.0.0', null, project);
        const installed = await cli([
          'install',
          join(work, 'm1.tar'),
          '--public-key',
          join(work, 'platform.pub'),
          '--dir',
          inst('mig'),
          '--project',
          project,
          '--web-port',
          String(port),
        ]);
        expect(installed.code, installed.out).toBe(0);
        await pg(
          project,
          `CREATE TABLE dossiers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), state text NOT NULL, app_version text NOT NULL DEFAULT '1.0.0');
         INSERT INTO dossiers (state) VALUES ('ouvert'), ('ouvert'), ('controle_ancien'), ('clos'), ('inconnu_au_modele')`,
        );
        // L'état « inconnu_au_modele » n'est pas dans la correspondance : le script le refuse sur la copie.
        const script = generateMigrationScript(map, { fromVersion: '1.0.0', toVersion: '2.0.0' });
        await makePackage(
          join(work, 'm2-bad.tar'),
          '2.0.0',
          { plan: planOf('migration', '1.0.0', '2.0.0', script), script },
          project,
        );
        const bad = await cli(['update', join(work, 'm2-bad.tar'), '--dir', inst('mig')]);
        expect(bad.code, bad.out).toBe(1);
        expect(bad.out).toContain('MIGRATION_TEST_FAILED');
        expect(bad.out).toContain('Ancienne version 1.0.0 restaurée');
        expect(
          await pg(project, "SELECT string_agg(state, ',' ORDER BY state) FROM dossiers"),
        ).toBe('clos,controle_ancien,inconnu_au_modele,ouvert,ouvert');
        expect(
          await pg(
            project,
            "SELECT count(*) FROM pg_database WHERE datname = 'app_migration_test'",
          ),
        ).toBe('0');
        const state = JSON.parse(
          await readFile(join(inst('mig'), '.processia', 'state.json'), 'utf8'),
        ) as {
          current: { version: string };
          lastOperation: { outcome: string; step: string; code: string };
        };
        expect(state.current.version).toBe('1.0.0');
        expect(state.lastOperation).toMatchObject({
          outcome: 'failed_restored',
          step: 'migration',
          code: 'MIGRATION_TEST_FAILED',
        });
      }, 900_000);

      it('une version N+1 avec migration fait passer les dossiers en cours au bon état', async () => {
        await pg(project, "UPDATE dossiers SET state = 'ouvert' WHERE state = 'inconnu_au_modele'");
        const script = generateMigrationScript(map, { fromVersion: '1.0.0', toVersion: '2.0.0' });
        await makePackage(
          join(work, 'm2.tar'),
          '2.0.0',
          { plan: planOf('migration', '1.0.0', '2.0.0', script), script },
          project,
        );
        const res = await cli(['update', join(work, 'm2.tar'), '--dir', inst('mig')]);
        expect(res.code, res.out).toBe(0);
        expect(res.out).toContain('script testé sur une copie (passe 2/2) : 5 dossier(s)');
        expect(
          await pg(
            project,
            "SELECT state || ':' || count(*) FROM dossiers GROUP BY state ORDER BY state",
          ),
        ).toBe('clos:1\ncontrole:1\nen_cours:3');
        expect(await pg(project, "SELECT count(*) FROM dossiers WHERE app_version = '2.0.0'")).toBe(
          '5',
        );
        expect(await pg(project, "SELECT count(*) FROM dossiers WHERE state <> 'clos'")).toBe('4');
        const page = await fetch(`http://127.0.0.1:${String(port)}/connexion`);
        expect(page.status).toBe(200);
        const status = await cli(['status', '--json', '--dir', inst('mig')]);
        expect(JSON.parse(status.out)).toMatchObject({ version: '2.0.0', legacyVersion: null });
      }, 900_000);
    });

    describe('versions parallèles', () => {
      const project = 'wp39-par';
      const port = 58392;
      const idOpen = randomUUID();
      const idClosed = randomUUID();

      it('N+1 contient les deux applications : les dossiers ouverts restent sur N, les nouveaux s’ouvrent sur N+1', async () => {
        await makePackage(join(work, 'p1.tar'), '1.0.0', null, project);
        const installed = await cli([
          'install',
          join(work, 'p1.tar'),
          '--public-key',
          join(work, 'platform.pub'),
          '--dir',
          inst('par'),
          '--project',
          project,
          '--web-port',
          String(port),
        ]);
        expect(installed.code, installed.out).toBe(0);
        await pg(
          project,
          `CREATE TABLE dossiers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), state text NOT NULL, app_version text NOT NULL DEFAULT '1.0.0');
         INSERT INTO dossiers (id, state) VALUES ('${idOpen}', 'ouvert'), ('${idClosed}', 'clos')`,
        );
        const script = generateMigrationScript(
          {
            ...map,
            workflows: map.workflows.map((w) => ({ ...w, decision: 'finish_old' as const })),
          },
          { fromVersion: '1.0.0', toVersion: '2.0.0' },
        );
        await makePackage(
          join(work, 'p2.tar'),
          '2.0.0',
          { plan: planOf('parallel', '1.0.0', '2.0.0', script), script },
          project,
        );
        const res = await cli(['update', join(work, 'p2.tar'), '--dir', inst('par')]);
        expect(res.code, res.out).toBe(0);

        const health = await fetch(`http://127.0.0.1:${String(port)}/__router/health`);
        const body = (await health.json()) as { ok: boolean; versions: string[] };
        expect({ ...body, versions: [...body.versions].sort() }).toEqual({
          ok: true,
          versions: ['1.0.0', '2.0.0'],
        });
        // Les dossiers existants gardent leur version ; l'état n'a pas été touché.
        expect(await pg(project, "SELECT state FROM dossiers WHERE id = '" + idOpen + "'")).toBe(
          'ouvert',
        );
        expect((await get(port, `/dossiers/${idOpen}`)).version).toBe('1.0.0');
        expect((await get(port, `/dossiers/${idClosed}`)).version).toBe('1.0.0');
        // Un dossier ouvert depuis la mise à jour est étiqueté N+1 et traité par N+1.
        const idNew = await pg(
          project,
          "INSERT INTO dossiers (state) VALUES ('ouvert') RETURNING id",
        );
        expect(await pg(project, `SELECT app_version FROM dossiers WHERE id = '${idNew}'`)).toBe(
          '2.0.0',
        );
        expect((await get(port, `/dossiers/${idNew}`)).version).toBe('2.0.0');
        expect((await get(port, '/connexion')).version).toBe('2.0.0');
        // Un utilisateur connecté à une version l'est aux deux : sessions et utilisateurs sont communs.
        expect(await pg(project, 'SELECT count(*) FROM users')).toBe('1');

        const status = await cli(['status', '--json', '--dir', inst('par')]);
        const report = JSON.parse(status.out) as {
          legacyVersion: string;
          cases: { version: string; open: number; closed: number }[];
        };
        expect(report.legacyVersion).toBe('1.0.0');
        expect(report.cases).toEqual([
          { version: '1.0.0', open: 1, closed: 1 },
          { version: '2.0.0', open: 1, closed: 0 },
        ]);
        const blocked = await cli(['update', join(work, 'p2.tar'), '--dir', inst('par')]);
        expect(blocked.out).toContain('LEGACY_STILL_ACTIVE');
      }, 1_200_000);

      it('le retrait de N est refusé tant qu’un dossier est ouvert, possible après la clôture du dernier', async () => {
        const refused = await cli(['retire', '1.0.0', '--yes', '--dir', inst('par')]);
        expect(refused.code, refused.out).toBe(1);
        expect(refused.out).toContain('OPEN_CASES_REMAIN');
        const ps = await sh('docker', [
          'ps',
          '--format',
          '{{.Names}}',
          '--filter',
          `label=com.docker.compose.project=${project}`,
        ]);
        expect(ps.out).toContain(`${project}-legacy-api-1`);

        await pg(project, `UPDATE dossiers SET state = 'clos' WHERE id = '${idOpen}'`);
        const done = await cli(['retire', '1.0.0', '--yes', '--dir', inst('par')]);
        expect(done.code, done.out).toBe(0);
        const after = await sh('docker', [
          'ps',
          '--format',
          '{{.Names}}',
          '--filter',
          `label=com.docker.compose.project=${project}`,
        ]);
        expect(after.out).not.toContain('legacy');
        expect(after.out).toContain(`${project}-router-1`);
        const health = await fetch(`http://127.0.0.1:${String(port)}/__router/health`);
        expect(await health.json()).toEqual({ ok: true, versions: ['2.0.0'] });
        expect((await get(port, `/dossiers/${idOpen}`)).version).toBe('2.0.0');
        const state = JSON.parse(
          await readFile(join(inst('par'), '.processia', 'state.json'), 'utf8'),
        ) as { legacy: unknown; retired: string[] };
        expect(state.legacy).toBeNull();
        expect(state.retired).toEqual(['1.0.0']);
        // Une mise à jour ordinaire est de nouveau possible.
        await makePackage(join(work, 'p3.tar'), '3.0.0', null, project, 2);
        const next = await cli(['update', join(work, 'p3.tar'), '--dir', inst('par')]);
        expect(next.code, next.out).toBe(0);
      }, 1_200_000);
    });
  },
);
