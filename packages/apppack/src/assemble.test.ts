import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assemblePackage, exportImages, ImagesError } from './assemble.js';
import type { Exec, ExecResult } from './cli/exec.js';
import { appImageRefs, INFRA_IMAGES, packageImageUnique } from './compose.js';
import { generateSigningKeyPair } from './sign.js';

const keys = generateSigningKeyPair();
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'apppack-asm-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const ko = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr });

/** Docker simulé : journal des commandes, images locales, pannes injectables. */
function fakeDocker(options: { local?: string[]; failPull?: boolean; failSave?: boolean } = {}) {
  const calls: string[] = [];
  const local = new Set(options.local ?? []);
  const exec: Exec = async (_cmd, args) => {
    const [verb, sub] = args;
    if (verb === 'build') {
      const tag = args[args.indexOf('-t') + 1] as string;
      calls.push(`build ${tag}`);
      local.add(tag);
      return ok();
    }
    if (verb === 'image' && sub === 'inspect') {
      const ref = args[args.length - 1] as string;
      return local.has(ref) ? ok(`sha256:${ref.length}\n`) : ko('No such image');
    }
    if (verb === 'pull') {
      calls.push(`pull ${args[1]}`);
      if (options.failPull === true) return ko('network down');
      local.add(args[1] as string);
      return ok();
    }
    if (verb === 'save') {
      calls.push('save');
      if (options.failSave === true) return ko('disk full');
      await writeFile(args[2] as string, 'images');
      return ok();
    }
    if (verb === 'rmi') {
      calls.push(`rmi ${args[1]}`);
      local.delete(args[1] as string);
      return ok();
    }
    return ko('?');
  };
  return { exec, calls, local };
}

describe('tags d’images propres au paquet (ADR 0003)', () => {
  const unique = packageImageUnique(
    '11111111-2222-4333-8444-555555555555',
    'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  );

  it('deux missions de même nom et même version n’ont aucun tag commun', () => {
    const a = appImageRefs('gestion', '1.0.0', unique);
    const b = appImageRefs(
      'gestion',
      '1.0.0',
      packageImageUnique(
        '99999999-2222-4333-8444-555555555555',
        'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      ),
    );
    expect(Object.values(a).filter((ref) => Object.values(b).includes(ref))).toEqual([]);
    expect(a.api).toBe(`processia-app/gestion-${unique}-api:1.0.0`);
    expect(unique).toMatch(/^[0-9a-f]{12}-[0-9a-f]{12}$/);
  });

  async function assemble(docker: ReturnType<typeof fakeDocker>, includeInfra: boolean) {
    return assemblePackage({
      outFile: join(dir, `p-${Math.random().toString(16).slice(2)}.tar`),
      privateKeyPem: keys.privateKeyPem,
      app: { slug: 'gestion', name: 'Gestion', version: '1.0.0' },
      model: { version: 1, revision: 'rev' },
      createdAt: new Date('2026-12-21T10:00:00Z'),
      sourceFiles: [{ path: 'package.json', data: Buffer.from('{}') }],
      images: { exec: docker.exec, workDir: dir, includeInfra, unique, sourceDir: dir },
      composeProject: 'processia-gestion',
    });
  }

  it('construit vers les tags uniques, exporte, puis supprime les tags temporaires', async () => {
    const docker = fakeDocker({ local: Object.values(INFRA_IMAGES) });
    const manifest = await assemble(docker, true);
    const refs = appImageRefs('gestion', '1.0.0', unique);
    expect(docker.calls).toEqual([
      `build ${refs.api}`,
      `build ${refs.worker}`,
      `build ${refs.web}`,
      'save',
      `rmi ${refs.api}`,
      `rmi ${refs.worker}`,
      `rmi ${refs.web}`,
    ]);
    expect(manifest.images.map((i) => i.ref)).toContain(refs.api);
    // Le compose du paquet nomme les mêmes images : rien n'est à réétiqueter à l'installation.
    expect(docker.local.size).toBe(3);
  });

  it('supprime aussi les tags quand l’export échoue', async () => {
    const docker = fakeDocker({ local: Object.values(INFRA_IMAGES), failSave: true });
    await expect(assemble(docker, true)).rejects.toMatchObject({ code: 'IMAGE_EXPORT_FAILED' });
    const refs = appImageRefs('gestion', '1.0.0', unique);
    expect(docker.calls.filter((c) => c.startsWith('rmi'))).toEqual([
      `rmi ${refs.api}`,
      `rmi ${refs.worker}`,
      `rmi ${refs.web}`,
    ]);
  });
});

describe('images d’infrastructure absentes en local', () => {
  const infra = Object.entries(INFRA_IMAGES).map(([service, ref]) => ({
    service,
    ref,
    pull: true,
  }));

  it('inspect, puis pull si absente, avant l’export', async () => {
    const docker = fakeDocker({ local: [INFRA_IMAGES.postgres] });
    const out = join(dir, 'images.tar');
    const described = await exportImages(docker.exec, infra, out);
    expect(docker.calls).toEqual([
      `pull ${INFRA_IMAGES.minio}`,
      `pull ${INFRA_IMAGES.mailpit}`,
      'save',
    ]);
    expect(described).toHaveLength(3);
    expect(await readFile(out, 'utf8')).toBe('images');
  });

  it('un pull en échec donne un code clair et rien n’est exporté', async () => {
    const docker = fakeDocker({ failPull: true });
    const error = await exportImages(docker.exec, infra, join(dir, 'x.tar')).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ImagesError);
    expect((error as ImagesError).code).toBe('IMAGE_PULL_FAILED');
    expect(docker.calls).toEqual([`pull ${INFRA_IMAGES.postgres}`]);
  });

  it('une image applicative absente n’est jamais tirée', async () => {
    const docker = fakeDocker();
    await expect(
      exportImages(
        docker.exec,
        [{ service: 'api', ref: 'processia-app/x-api:1' }],
        join(dir, 'y.tar'),
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_EXPORT_FAILED' });
    expect(docker.calls).toEqual([]);
  });
});

describe('plan de version (WP-39)', () => {
  const basePlan = {
    schema: 1 as const,
    from: '1.0.0',
    to: '2.0.0',
    fromModel: 1,
    toModel: 2,
    script: { path: 'migration/migrate.sql' as const, sha256: 'a'.repeat(64) },
    registry: {
      versionColumn: 'app_version',
      tables: [{ table: 'client_files', stateColumn: 'state', finalStates: ['clos'] }],
    },
    workflows: [{ key: 'cycle', table: 'client_files', decision: 'finish_old' as const }],
  };

  async function assemble(
    plan: typeof basePlan & { mode: 'migration' | 'parallel' },
    legacy: boolean,
  ) {
    const out = join(dir, `plan-${Math.random().toString(16).slice(2)}.tar`);
    const manifest = await assemblePackage({
      outFile: out,
      privateKeyPem: keys.privateKeyPem,
      app: { slug: 'gestion', name: 'Gestion', version: '2.0.0' },
      model: { version: 2, revision: 'rev' },
      createdAt: new Date('2026-12-21T10:00:00Z'),
      sourceFiles: [{ path: 'package.json', data: Buffer.from('{"v":2}') }],
      images: null,
      composeProject: 'processia-gestion',
      versionPlan: {
        plan,
        script: '-- script\n',
        ...(legacy
          ? { legacy: { sourceFiles: [{ path: 'package.json', data: Buffer.from('{"v":1}') }] } }
          : {}),
      },
    });
    return { manifest, out };
  }

  it('migration seule : plan et script dans le paquet, stratégie `script`, pas de seconde application', async () => {
    const { manifest } = await assemble({ ...basePlan, mode: 'migration' }, false);
    expect(manifest.migration).toEqual({ strategy: 'script', plan: 'migration/plan.json' });
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toContain('migration/plan.json');
    expect(paths).toContain('migration/migrate.sql');
    expect(paths.some((p) => p.startsWith('previous/'))).toBe(false);
    const compose = manifest.files.find((f) => f.path === 'compose.yaml');
    expect(compose).toBeDefined();
  });

  it('versions parallèles : les deux applications, l’aiguillage et le réseau de l’ancienne version', async () => {
    const { manifest } = await assemble({ ...basePlan, mode: 'parallel' }, true);
    expect(manifest.migration.strategy).toBe('parallel');
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toContain('previous/source/package.json');
    expect(paths).toContain('source/package.json');
    expect(paths).toContain('tool/lib/router/router.js');
  });

  it('versions parallèles sans source de l’ancienne version : refusé', async () => {
    await expect(assemble({ ...basePlan, mode: 'parallel' }, false)).rejects.toMatchObject({
      code: 'INPUT_INVALID',
    });
  });
});
