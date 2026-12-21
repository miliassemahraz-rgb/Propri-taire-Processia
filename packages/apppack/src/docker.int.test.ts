import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assemblePackage } from './assemble.js';
import { realExec } from './cli/exec.js';
import { appImageRefs } from './compose.js';
import { generateSigningKeyPair } from './sign.js';
import { buildToolArchive } from './tool.js';

/**
 * Acceptation de WP-38 avec Docker réel (APP_PACKAGE_DOCKER_INT=1) : le paquet s'installe sur une
 * « machine vierge » (un conteneur jetable qui n'a ni Node ni rien d'autre que le client Docker et
 * le socket de l'hôte), une signature altérée est refusée, un échec pendant `update` restaure
 * l'ancienne version. Projet Docker `wp38-vierge`, port 58381, images `processia-app/wp38app-*`.
 * Les clés sont générées pour l'exécution ; rien n'est versionné.
 */
const enabled = process.env['APP_PACKAGE_DOCKER_INT'] === '1';
const run = promisify(execFile);
const PROJECT = 'wp38-vierge';
const SLUG = 'wp38app';
const PORT = 58381;
const SKELETON = resolve(import.meta.dirname, '../../../templates/app-skeleton');
const SKIP = new Set([
  'node_modules',
  '.next',
  'dist',
  '.turbo',
  'coverage',
  'test-results',
  'playwright-report',
  '.git',
]);

let work: string;
const keys = generateSigningKeyPair();

async function sh(command: string, args: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await run(command, args, { maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      out: `${e.stdout ?? ''}${e.stderr ?? ''}`,
    };
  }
}

async function skeletonFiles(): Promise<{ path: string; data: Buffer; executable?: boolean }[]> {
  const out: { path: string; data: Buffer; executable?: boolean }[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const rel = relative(SKELETON, full).split('\\').join('/');
        // Le `.env` éventuel du squelette n'entre jamais dans le paquet.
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

async function tagFrom(source: string, version: string): Promise<void> {
  const refs = appImageRefs(SLUG, version);
  const targets: Record<string, string> = { api: refs.api, worker: refs.worker, web: refs.web };
  for (const [name, ref] of Object.entries(targets)) {
    const from = source === 'skeleton' ? `app-skeleton-${name}:latest` : source;
    const res = await sh('docker', ['tag', from, ref]);
    expect(res.code, res.out).toBe(0);
  }
}

async function makePackage(version: string, includeInfra: boolean, file: string): Promise<void> {
  await assemblePackage({
    outFile: file,
    privateKeyPem: keys.privateKeyPem,
    app: { slug: SLUG, name: 'Application WP38', version },
    model: { version: 1, revision: 'wp38-int' },
    createdAt: new Date(),
    sourceFiles: await skeletonFiles(),
    images: { exec: realExec, workDir: work, includeInfra },
    composeProject: PROJECT,
  });
}

/** Lance une commande dans un conteneur jetable qui n'a que le client Docker (aucun Node). */
async function vierge(script: string): Promise<{ code: number; out: string }> {
  return sh('docker', [
    'run',
    '--rm',
    '--name',
    'wp38-vierge-runner',
    '--entrypoint',
    'sh',
    '-v',
    '/var/run/docker.sock:/var/run/docker.sock',
    '-v',
    '/usr/bin/docker:/usr/bin/docker:ro',
    '-v',
    '/usr/libexec/docker/cli-plugins/docker-compose:/usr/libexec/docker/cli-plugins/docker-compose:ro',
    '-v',
    `${work}:${work}`,
    '-w',
    work,
    'postgres:17',
    '-c',
    script,
  ]);
}

const inst = (name: string): string => join(work, name);
const tool = (): string => join(work, 'tool', 'processia-app', 'bin', 'processia-app');

async function pgScalar(sql: string): Promise<string> {
  const res = await sh('docker', [
    'exec',
    `${PROJECT}-postgres-1`,
    'psql',
    '-U',
    'app',
    '-d',
    'app',
    '-Atc',
    sql,
  ]);
  expect(res.code, res.out).toBe(0);
  return res.out.trim();
}

describe.skipIf(!enabled)('paquet sur machine vierge (Docker réel)', () => {
  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'wp38-vierge-'));
    await tagFrom('skeleton', '1.0.0');
    await tagFrom('skeleton', '1.1.0');
    // Version défaillante : trois images qui s'arrêtent aussitôt (aucune application).
    await tagFrom('node:22-bookworm-slim', '2.0.0');
    await makePackage('1.0.0', true, join(work, 'app-1.0.0.tar'));
    await makePackage('1.1.0', false, join(work, 'app-1.1.0.tar'));
    await makePackage('2.0.0', false, join(work, 'app-2.0.0-defaillant.tar'));
    await writeFile(join(work, 'platform.pub'), keys.publicKeyPem);
    await buildToolArchive({
      outFile: join(work, 'outil.tar'),
      publicKeyPem: keys.publicKeyPem,
      createdAt: new Date(),
    });
    await mkdir(join(work, 'tool'));
    const unpack = await vierge(
      `tar -xf ${work}/outil.tar -C ${work}/tool && command -v node || echo "pas de node"`,
    );
    expect(unpack.code, unpack.out).toBe(0);
    expect(unpack.out).toContain('pas de node');
  }, 600_000);

  afterAll(async () => {
    // Nettoyage limité à ce qui porte le nom du projet ou de l'image de ce test.
    const containers = await sh('docker', [
      'ps',
      '-aq',
      '--filter',
      `label=com.docker.compose.project=${PROJECT}`,
    ]);
    for (const id of containers.out.split('\n').filter(Boolean))
      await sh('docker', ['rm', '-f', id]);
    for (const project of [PROJECT, 'wp38-tamper']) {
      const vols = await sh('docker', [
        'volume',
        'ls',
        '-q',
        '--filter',
        `label=com.docker.compose.project=${project}`,
      ]);
      for (const v of vols.out.split('\n').filter(Boolean)) await sh('docker', ['volume', 'rm', v]);
      const nets = await sh('docker', [
        'network',
        'ls',
        '-q',
        '--filter',
        `label=com.docker.compose.project=${project}`,
      ]);
      for (const n of nets.out.split('\n').filter(Boolean))
        await sh('docker', ['network', 'rm', n]);
    }
    for (const version of ['1.0.0', '1.1.0', '2.0.0']) {
      for (const ref of Object.values(appImageRefs(SLUG, version)))
        await sh('docker', ['rmi', ref]);
    }
    await sh('docker', ['rm', '-f', 'wp38-vierge-runner']);
    await rm(work, { recursive: true, force: true });
  }, 300_000);

  it('une signature altérée est refusée : rien n’est extrait ni démarré', async () => {
    const data = await readFile(join(work, 'app-1.0.0.tar'));
    data[700] = data[700] === 0x41 ? 0x42 : 0x41; // un octet du manifeste signé
    await writeFile(join(work, 'altere.tar'), data);
    const res = await vierge(
      `${tool()} install ${work}/altere.tar --public-key ${work}/platform.pub --dir ${inst('tamper')} --project wp38-tamper --web-port 58382`,
    );
    expect(res.code, res.out).toBe(3);
    expect(res.out).toContain('SIGNATURE_INVALID');
    await expect(stat(join(inst('tamper'), 'releases'))).rejects.toThrow();
    const ps = await sh('docker', [
      'ps',
      '-aq',
      '--filter',
      'label=com.docker.compose.project=wp38-tamper',
    ]);
    expect(ps.out.trim()).toBe('');
  }, 300_000);

  it('installe sur machine vierge, puis sauvegarde et renseigne l’état', async () => {
    const res = await vierge(
      `${tool()} install ${work}/app-1.0.0.tar --public-key ${work}/platform.pub --dir ${inst('app')} --project ${PROJECT} --web-port ${PORT}`,
    );
    expect(res.code, res.out).toBe(0);
    expect(res.out).toContain('Application installée : version 1.0.0');
    // L'application répond depuis l'hôte.
    const page = await fetch(`http://127.0.0.1:${PORT}/connexion`);
    expect(page.status).toBe(200);
    const env = await readFile(join(inst('app'), '.env'), 'utf8');
    expect(env).toContain('SESSION_SECRET=');
    expect((await stat(join(inst('app'), '.env'))).mode & 0o777).toBe(0o600);
    for (const line of env.split('\n')) {
      const value = line.split('=').slice(1).join('=');
      if (/PASSWORD|SECRET|KEY/.test(line.split('=')[0] ?? '') && value.length >= 12) {
        expect(res.out).not.toContain(value);
      }
    }
    await pgScalar("create table wp38_marker(v text); insert into wp38_marker values ('avant')");

    const backup = await vierge(`${tool()} backup --dir ${inst('app')}`);
    expect(backup.code, backup.out).toBe(0);
    const backups = await readdir(join(inst('app'), 'backups'));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^\d{8}T\d{6}Z-manual-v1\.0\.0$/);
    const files = await readdir(join(inst('app'), 'backups', backups[0] as string));
    expect(files.sort()).toEqual(['db.dump', 'files.tar.gz', 'meta.json']);
    for (const name of backups) {
      expect(name).not.toMatch(/secret|password|[A-Za-z0-9_-]{30,}/i);
    }

    const status = await vierge(`${tool()} status --json --dir ${inst('app')}`);
    expect(status.code, status.out).toBe(0);
    const report = JSON.parse(status.out) as {
      version: string;
      services: { service: string; state: string }[];
    };
    expect(report.version).toBe('1.0.0');
    expect(report.services.filter((s) => s.state === 'running').length).toBeGreaterThanOrEqual(5);
    for (const line of env.split('\n')) {
      const value = line.split('=').slice(1).join('=');
      if (/PASSWORD|SECRET/.test(line.split('=')[0] ?? '') && value.length >= 12) {
        expect(status.out).not.toContain(value);
      }
    }
  }, 900_000);

  it('une mise à jour altérée est refusée avant tout arrêt', async () => {
    const data = await readFile(join(work, 'app-1.1.0.tar'));
    data[data.length - 5000] = data[data.length - 5000] === 0x41 ? 0x42 : 0x41;
    await writeFile(join(work, 'maj-altere.tar'), data);
    const res = await vierge(`${tool()} update ${work}/maj-altere.tar --dir ${inst('app')}`);
    expect(res.code, res.out).toBe(3);
    const page = await fetch(`http://127.0.0.1:${PORT}/connexion`);
    expect(page.status).toBe(200);
  }, 300_000);

  it('un échec provoqué pendant update restaure l’ancienne version et ses données', async () => {
    const before = await pgScalar("select oid from pg_database where datname = 'app'");
    const res = await vierge(
      `${tool()} update ${work}/app-2.0.0-defaillant.tar --dir ${inst('app')}`,
    );
    expect(res.code, res.out).toBe(1);
    expect(res.out).toContain('Ancienne version 1.0.0 restaurée');
    const state = JSON.parse(
      await readFile(join(inst('app'), '.processia', 'state.json'), 'utf8'),
    ) as {
      current: { version: string };
      lastOperation: { outcome: string; step: string };
    };
    expect(state.current.version).toBe('1.0.0');
    expect(state.lastOperation.outcome).toBe('failed_restored');
    // La base a bien été recréée puis rechargée depuis la sauvegarde.
    expect(await pgScalar("select oid from pg_database where datname = 'app'")).not.toBe(before);
    expect(await pgScalar('select v from wp38_marker')).toBe('avant');
    const page = await fetch(`http://127.0.0.1:${PORT}/connexion`);
    expect(page.status).toBe(200);
    const health = await sh('docker', [
      'exec',
      `${PROJECT}-api-1`,
      'node',
      '-e',
      "fetch('http://localhost:53001/health').then(async r=>console.log(await r.text()))",
    ]);
    expect(JSON.parse(health.out)).toMatchObject({ db: 'ok', s3: 'ok', version: '1.0.0' });
  }, 900_000);

  it('met à jour vers 1.1.0 puis revient en arrière', async () => {
    const up = await vierge(`${tool()} update ${work}/app-1.1.0.tar --dir ${inst('app')}`);
    expect(up.code, up.out).toBe(0);
    expect(up.out).toContain('Mise à jour terminée : version 1.1.0');
    const health = await sh('docker', [
      'exec',
      `${PROJECT}-api-1`,
      'node',
      '-e',
      "fetch('http://localhost:53001/health').then(async r=>console.log(await r.text()))",
    ]);
    expect(JSON.parse(health.out)).toMatchObject({ db: 'ok', version: '1.1.0' });
    expect(await pgScalar('select v from wp38_marker')).toBe('avant');

    const refused = await vierge(`${tool()} rollback --dir ${inst('app')}`);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('CONFIRM_REQUIRED');

    await pgScalar("insert into wp38_marker values ('apres')");
    const back = await vierge(`${tool()} rollback --yes --dir ${inst('app')}`);
    expect(back.code, back.out).toBe(0);
    expect(await pgScalar("select string_agg(v, ',') from wp38_marker")).toBe('avant');
    const state = JSON.parse(
      await readFile(join(inst('app'), '.processia', 'state.json'), 'utf8'),
    ) as {
      current: { version: string };
    };
    expect(state.current.version).toBe('1.0.0');
    const page = await fetch(`http://127.0.0.1:${PORT}/connexion`);
    expect(page.status).toBe(200);
  }, 1_200_000);

  it('un rollback qui échoue remet la version courante en service', async () => {
    const up = await vierge(`${tool()} update ${work}/app-1.1.0.tar --dir ${inst('app')}`);
    expect(up.code, up.out).toBe(0);
    await pgScalar("insert into wp38_marker values ('courante')");
    // Les images 1.0.0 deviennent défaillantes (elles quittent aussitôt) : le retour arrière échoue.
    await tagFrom('node:22-bookworm-slim', '1.0.0');
    const back = await vierge(`${tool()} rollback --yes --dir ${inst('app')}`);
    expect(back.code, back.out).toBe(1);
    const state = JSON.parse(
      await readFile(join(inst('app'), '.processia', 'state.json'), 'utf8'),
    ) as {
      current: { version: string };
      lastOperation: { kind: string; outcome: string };
      backups: { id: string }[];
    };
    expect(state.current.version).toBe('1.1.0');
    expect(state.lastOperation).toMatchObject({ kind: 'rollback', outcome: 'failed_restored' });
    expect(state.backups.some((b) => b.id.includes('-rollback-'))).toBe(true);
    // Les données de la version courante sont intactes et l'application répond.
    expect(await pgScalar("select string_agg(v, ',' order by v) from wp38_marker")).toContain(
      'courante',
    );
    const page = await fetch(`http://127.0.0.1:${PORT}/connexion`);
    expect(page.status).toBe(200);
  }, 1_200_000);
});
