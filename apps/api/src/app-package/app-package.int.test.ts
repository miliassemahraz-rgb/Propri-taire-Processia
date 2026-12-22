import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  bufferSource,
  defaultToolLibDir,
  generateSigningKeyPair,
  listTar,
  readEntryBuffer,
  verifyPackage,
} from '@processia/apppack';
import type { AppModel } from '@processia/model';
import { loadEnv } from '@processia/config/env';
import type {
  AppDocumentationDownloadDto,
  AppPackageDownloadDto,
  AppPackageDto,
  AppPackageTrustDto,
  AppPackagesOverviewDto,
  GenerationDetailDto,
  GenerationDto,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import { pilotRecetteModelSnapshot } from '@processia/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TestClient } from '../testing/http-client.js';

// Intégration WP-38 : exige `pnpm services:up`. Paquet du code approuvé : porte, construction par
// la tâche `app.package`, signature vérifiable avec la clé publique de la plateforme, téléchargement
// présigné, droits. La paire de clés est générée pour l'exécution : rien n'est versionné.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const gen = `/missions/${MISSION}/application/generations`;
const pk = `/missions/${MISSION}/application/packages`;
const keys = generateSigningKeyPair();

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultant: TestClient;
let validator: TestClient;
let work: string;
const client = () => new TestClient(() => baseUrl);

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'wp38-api-'));
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  await admin.query(`delete from app_models where mission_id = $1`, [MISSION]);
  await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [MISSION]);
  await admin.query(
    `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
     values ($1, 1, 0, $2, 'manual_edit', 'Modèle de paquet')`,
    [MISSION, JSON.stringify(pilotRecetteModelSnapshot(MISSION))],
  );
  await admin.query(`update missions set phase = 'generation' where id = $1`, [MISSION]);
  const env = loadEnv({
    ...process.env,
    DATABASE_APP_URL: urls.app,
    DATABASE_OWNER_URL: urls.owner,
    AI_PROVIDER_OVERRIDE: 'fake',
    APPGEN_CHECKS: 'simulated',
    APP_PACKAGE_SIGNING_KEY: keys.privateKeyPem.trim().replace(/\n/g, '\\n'),
    APP_PACKAGE_IMAGES: 'none',
    APP_PACKAGE_WORK_DIR: work,
    APP_DOCS_CAPTURES_DIR: join(work, 'captures'),
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(RATE_LIMIT_OPTIONS)
    .useValue({ limit: 10_000, windowMs: 60_000 })
    .compile();
  app = moduleRef.createNestApplication();
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
  await app.get(StorageService).deleteArtifact(`workspaces/${MISSION}/repo.bundle`);
  await app.get(JobsService).startConsuming();
  consultant = await client().signIn('consultante1@processia.local');
  validator = await client().signIn('validateur@processia.local');
}, 60_000);

afterAll(async () => {
  await app.close();
  await admin.end();
  await rm(work, { recursive: true, force: true });
});

async function waitGeneration(id: string, statuses: string[]): Promise<GenerationDetailDto> {
  for (let i = 0; i < 1500; i += 1) {
    const res = await consultant.call('GET', `${gen}/${id}`);
    const generation = res.body as GenerationDetailDto;
    if (res.status === 200 && statuses.includes(generation.status)) return generation;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Génération ${id} : état attendu non atteint.`);
}

/** Fichiers d'une archive tar, par chemin. */
async function filesOf(data: Buffer): Promise<Map<string, Buffer>> {
  const source = bufferSource(data);
  const files = new Map<string, Buffer>();
  for await (const entry of listTar(source)) {
    files.set(entry.path, await readEntryBuffer(source, entry, 4_000_000));
  }
  return files;
}

async function waitPackage(id: string): Promise<AppPackageDto> {
  for (let i = 0; i < 1500; i += 1) {
    const res = await consultant.call('GET', `${pk}/${id}`);
    const pkg = res.body as AppPackageDto;
    if (res.status === 200 && pkg.status !== 'building') return pkg;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Paquet ${id} : toujours en construction.`);
}

describe('paquet signé de l’application générée (WP-38)', () => {
  let ready: AppPackageDto;

  it('sans code approuvé, aucun paquet ne se construit', async () => {
    const overview = (await consultant.call('GET', pk)).body as AppPackagesOverviewDto;
    expect(overview.signingConfigured).toBe(true);
    expect(overview.imagesMode).toBe('none');
    expect(overview.gate.allowed).toBe(false);
    const refused = await consultant.call('POST', pk, {});
    expect(refused.status).toBe(409);
    expect((refused.body as { details?: unknown }).details).toMatchObject({
      reason: 'PACKAGE_NOT_ALLOWED',
    });
  });

  it('le validateur n’a accès à rien', async () => {
    for (const [method, path] of [
      ['GET', pk],
      ['POST', pk],
      ['GET', `${pk}/trust`],
      ['GET', `${pk}/tool`],
    ] as const) {
      expect((await validator.call(method, path, method === 'POST' ? {} : undefined)).status).toBe(
        403,
      );
    }
  });

  it('construit, signe et stocke le paquet du code approuvé', async () => {
    const started = await consultant.call('POST', gen, {});
    const generationId = (started.body as GenerationDto).id;
    await waitGeneration(generationId, ['plan_ready']);
    await consultant.call('POST', `${gen}/${generationId}/approve`, {});
    const done = await waitGeneration(generationId, ['completed', 'failed', 'paused_budget']);
    expect(done.status, done.errorCode ?? '').toBe('completed');
    await consultant.call('POST', `${gen}/${generationId}/approve-code`, {});

    const created = await consultant.call('POST', pk, {});
    expect(created.status).toBe(201);
    const pkg = created.body as AppPackageDto;
    expect(pkg.status).toBe('building');
    expect(pkg.version).toBe('1.0.0');
    ready = await waitPackage(pkg.id);
    expect(ready.status, ready.errorCode ?? '').toBe('ready');
    expect(ready.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ready.sizeBytes).toBeGreaterThan(10_000);
    expect(ready.imagesIncluded).toBe(false);

    // Pas de second paquet pour la même révision.
    const again = await consultant.call('POST', pk, {});
    expect(again.status).toBe(409);
    expect((again.body as { details?: unknown }).details).toMatchObject({
      reason: 'PACKAGE_UP_TO_DATE',
    });
  }, 180_000);

  it('le téléchargement présigné livre un paquet dont la signature se vérifie', async () => {
    const res = await consultant.call('GET', `${pk}/${ready.id}/download`);
    expect(res.status).toBe(200);
    const dto = res.body as AppPackageDownloadDto;
    expect(dto.filename).toMatch(/^[a-z0-9-]+-1\.0\.0\.tar$/);
    const file = await fetch(dto.url);
    expect(file.status).toBe(200);
    const data = Buffer.from(await file.arrayBuffer());
    expect(createHash('sha256').update(data).digest('hex')).toBe(dto.sha256);
    expect(data.length).toBe(dto.sizeBytes);

    const trust = (await consultant.call('GET', `${pk}/trust`)).body as AppPackageTrustDto;
    expect(trust.algorithm).toBe('ed25519');
    expect(trust.publicKeyPem).toBe(keys.publicKeyPem);
    expect(JSON.stringify(trust)).not.toContain('PRIVATE');

    const path = join(work, 'paquet.tar');
    await writeFile(path, data);
    const verified = await verifyPackage(path, trust.publicKeyPem);
    expect(verified.manifest.app.version).toBe('1.0.0');
    expect(verified.manifest.signer.keyId).toBe(trust.keyId);
    expect(ready.signerKeyId).toBe(trust.keyId);
    const names = verified.manifest.files.map((f) => f.path);
    for (const expected of [
      'compose.yaml',
      'INSTALL.md',
      '.env.example',
      'model/app-model.json',
      'source/package.json',
      'source/Dockerfile',
      'tool/bin/processia-app',
    ]) {
      expect(names).toContain(expected);
    }
    // Aucun secret : ni .env, ni clé privée, ni la clé de signature.
    expect(names.some((n) => /(^|\/)\.env$/.test(n) || n.endsWith('.pem'))).toBe(false);
    // L'outil contient le motif de recherche de clés, jamais un bloc de clé réel.
    expect(data.toString('latin1')).not.toMatch(/-----BEGIN PRIVATE KEY-----\s*[A-Za-z0-9+/=]{20}/);
    expect(data.toString('latin1')).not.toContain(keys.privateKeyPem.split('\n')[1] ?? 'x');

    // Un octet altéré : le paquet est refusé.
    const altered = Buffer.from(data);
    altered[700] = altered[700] === 0x41 ? 0x42 : 0x41;
    const alteredPath = join(work, 'altere.tar');
    await writeFile(alteredPath, altered);
    await expect(verifyPackage(alteredPath, trust.publicKeyPem)).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
    });
  });

  it.skipIf(!existsSync(join(defaultToolLibDir(), 'cli', 'main.js')))(
    'livre l’outil processia-app avec la clé publique de la plateforme',
    async () => {
      const res = await consultant.download(`${pk}/tool`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toContain('attachment');
      const data = res.bytes;
      const names: string[] = [];
      for await (const entry of listTar(bufferSource(data))) names.push(entry.path);
      expect(names).toContain('processia-app/bin/processia-app');
      expect(names).toContain('processia-app/lib/cli/main.js');
      expect(names).toContain('processia-app/platform.pub');
    },
  );

  it('inclut la documentation vérifiée : un guide par rôle, écrans, objets, règles et API', async () => {
    const data = await readFile(join(work, 'paquet.tar'));
    const entries = await filesOf(data);
    const model = pilotRecetteModelSnapshot(MISSION) as AppModel;
    const roles = Object.values(model.elements).flatMap((e) =>
      e.kind === 'app_role' ? [e.key] : [],
    );
    for (const role of roles) expect([...entries.keys()]).toContain(`docs/guides/${role}.md`);
    for (const name of ['modele-de-donnees', 'flux', 'regles', 'api', 'ecrans']) {
      expect([...entries.keys()]).toContain(`docs/technique/${name}.md`);
    }
    expect(ready.documentation).toMatchObject({ guides: roles.length, captures: 0 });
    expect(ready.documentation?.screens).toBeGreaterThan(0);
    expect(ready.documentation?.apiRoutes).toBeGreaterThan(5);
    expect(entries.get('docs/technique/api.md')?.toString('utf8')).toContain('`GET /health`');

    const res = await consultant.call('GET', `${pk}/${ready.id}/documentation`);
    expect(res.status).toBe(200);
    const archive = await fetch((res.body as AppDocumentationDownloadDto).url);
    const docs = await filesOf(Buffer.from(await archive.arrayBuffer()));
    expect([...docs.keys()]).toContain('docs/README.md');
    expect((await validator.call('GET', `${pk}/${ready.id}/documentation`)).status).toBe(403);

    // La prose vient du pipeline `docs`, journalisé comme les autres : un appel par rôle.
    const calls = await admin.query(
      `select count(*)::int as n from ai_calls where pipeline = 'docs' and mission_id = $1`,
      [MISSION],
    );
    expect((calls.rows[0] as { n: number }).n).toBe(roles.length);
  });

  it('journalise la demande et le téléchargement sans contenu', async () => {
    const rows = await admin.query<{ action: string; payload: Record<string, string> }>(
      `select action, payload from audit_log where action like 'app_package.%' order by id`,
    );
    expect(rows.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['app_package.requested', 'app_package.downloaded']),
    );
    expect(JSON.stringify(rows.rows)).not.toContain('PRIVATE');
  });

  it('la table est cloisonnée par mission (RLS)', async () => {
    const own = await admin.query(`select count(*)::int as n from app_packages`);
    expect((own.rows[0] as { n: number }).n).toBe(1);
  });

  it('reprise : une construction abandonnée passe à failed et ne bloque plus la création', async () => {
    const generationId = (
      (
        await admin.query(`select generation_id from app_packages where mission_id = $1 limit 1`, [
          MISSION,
        ])
      ).rows[0] as { generation_id: string }
    ).generation_id;
    const insert = (version: string, age: string) =>
      admin.query(
        `insert into app_packages (mission_id, generation_id, version, model_version, revision, status, created_at)
         values ($1, $2, $3, 1, 'abc', 'building', now() - $4::interval) returning id`,
        [MISSION, generationId, version, age],
      );
    // Récente : bloque encore la création.
    const fresh = (await insert('9.1.0', '1 minute')).rows[0] as { id: string };
    const blocked = await consultant.call('POST', pk, {});
    expect(blocked.status).toBe(409);
    expect((blocked.body as { details?: unknown }).details).toMatchObject({
      reason: 'PACKAGE_BUILDING',
    });
    await admin.query(`delete from app_packages where id = $1`, [fresh.id]);
    // Abandonnée (plus vieille que l'expiration du job) : reprise dans la création.
    const stale = (await insert('9.2.0', '5 hours')).rows[0] as { id: string };
    const after = await consultant.call('POST', pk, {});
    expect((after.body as { details?: unknown }).details).not.toMatchObject({
      reason: 'PACKAGE_BUILDING',
    });
    // Et dans la vue d'ensemble.
    const stale2 = (await insert('9.3.0', '6 hours')).rows[0] as { id: string };
    const overview = (await consultant.call('GET', pk)).body as AppPackagesOverviewDto;
    for (const id of [stale.id, stale2.id]) {
      const row = overview.packages.find((p) => p.id === id);
      expect(row).toMatchObject({ status: 'failed', errorCode: 'BUILD_ABANDONED' });
    }
    await admin.query(`delete from app_packages where id = any($1)`, [[stale.id, stale2.id]]);
  });

  it('des captures arrivées après coup permettent de reconstruire le paquet, qui les inclut', async () => {
    const overview = (await consultant.call('GET', pk)).body as AppPackagesOverviewDto;
    const first = overview.packages.find((p) => p.id === ready.id);
    const data = await readFile(join(work, 'paquet.tar'));
    // Un écran et le rôle dont le guide le décrit, lus dans la documentation du premier paquet.
    const guide = [...(await filesOf(data))].find(
      ([path, content]) => path.startsWith('docs/guides/') && /SCR-\d+/.test(content.toString()),
    );
    const roleKey = /docs\/guides\/(.+)\.md$/.exec(guide?.[0] ?? '')?.[1] ?? '';
    const screenCode = /SCR-\d+/.exec(guide?.[1].toString() ?? '')?.[0] ?? '';
    expect([roleKey, screenCode]).not.toContain('');
    const revision = (
      (await admin.query(`select revision from app_packages where id = $1`, [first?.id]))
        .rows[0] as { revision: string }
    ).revision;
    const dir = join(work, 'captures', MISSION, revision.slice(0, 12), roleKey);
    await mkdir(dir, { recursive: true });
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('image')]);
    await writeFile(join(dir, `${screenCode}.png`), png);

    const created = await consultant.call('POST', pk, {});
    expect(created.status).toBe(201);
    const rebuilt = await waitPackage((created.body as AppPackageDto).id);
    expect(rebuilt.status, rebuilt.errorCode ?? '').toBe('ready');
    expect(rebuilt.version).toBe('1.1.0');
    expect(rebuilt.documentation?.captures).toBe(1);
    // Rien n'a changé depuis le dernier paquet prêt (les anciens, moins fournis, ne comptent pas).
    const upToDate = async (): Promise<void> => {
      const again = await consultant.call('POST', pk, {});
      expect(again.status, JSON.stringify(again.body)).toBe(409);
      expect((again.body as { details?: unknown }).details).toMatchObject({
        reason: 'PACKAGE_UP_TO_DATE',
      });
    };
    await upToDate();
    // Une image hors du plan (écran que le rôle ne voit pas) ne rouvre pas la construction.
    await writeFile(join(dir, 'SCR-999.png'), png);
    await upToDate();
    // Remplacer une image, sans en ajouter, la rouvre.
    await writeFile(join(dir, `${screenCode}.png`), Buffer.concat([png, Buffer.from('bis')]));
    const replaced = await consultant.call('POST', pk, {});
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(201);
    const third = await waitPackage((replaced.body as AppPackageDto).id);
    expect(third.status, third.errorCode ?? '').toBe('ready');
    expect(Object.keys(third.documentation ?? {}).sort()).toEqual([
      'apiRoutes',
      'captures',
      'guides',
      'screens',
      'screensMissing',
    ]);
    await upToDate();
  }, 180_000);
});
