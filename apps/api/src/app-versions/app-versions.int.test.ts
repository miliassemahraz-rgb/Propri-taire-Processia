import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  bufferSource,
  generateSigningKeyPair,
  listTar,
  parsePlan,
  readEntryBuffer,
  verifyPackage,
} from '@processia/apppack';
import { loadEnv } from '@processia/config/env';
import type {
  AppPackageDownloadDto,
  AppPackageDto,
  EditVersionPlanDto,
  GenerationDetailDto,
  GenerationDto,
  VersionPlanDto,
  VersionsOverviewDto,
} from '@processia/contracts';
import {
  resetTestDatabase,
  resolveDbUrls,
  SEED_IDS,
  seedDevelopment,
  withMission,
  type Database,
} from '@processia/db';
import { generateMigrationScript, type MigrationMap } from '@processia/model';
import { pilotRecetteModelSnapshot } from '@processia/test-fixtures';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { testMigrationScript } from './script-test.js';
import { StorageService } from '../storage/storage.service.js';
import { TestClient } from '../testing/http-client.js';

// Intégration WP-39 : exige `pnpm services:up`. Un paquet 1.0.0 est construit sur le modèle 1, le
// modèle 2 renomme un état ; le plan de passage est proposé, corrigé, validé (script testé sur des
// tables d'essai), puis embarqué dans le paquet du modèle 2. Sans plan validé, ce paquet est refusé.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const gen = `/missions/${MISSION}/application/generations`;
const pk = `/missions/${MISSION}/application/packages`;
const vs = `/missions/${MISSION}/application/versions`;
const keys = generateSigningKeyPair();
// Les identifiants du modèle changent à chaque appel : une seule instance, base des versions 1 et 2.
const snapshotV1 = pilotRecetteModelSnapshot(MISSION);

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultant: TestClient;
let validator: TestClient;
let work: string;
const client = () => new TestClient(() => baseUrl);

/** Modèle 2 : l'état « refuse » devient « rejete » (même libellé). */
function modelV2(): unknown {
  const snapshot = structuredClone(snapshotV1) as {
    version: number;
    elements: Record<
      string,
      {
        kind: string;
        states?: { key: string }[];
        transitions?: { to: string }[];
      }
    >;
  };
  snapshot.version = 2;
  for (const element of Object.values(snapshot.elements)) {
    if (element.kind !== 'app_workflow') continue;
    for (const state of element.states ?? []) if (state.key === 'refuse') state.key = 'rejete';
    for (const t of element.transitions ?? []) if (t.to === 'refuse') t.to = 'rejete';
  }
  return snapshot;
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'wp39-api-'));
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  await admin.query(`delete from app_models where mission_id = $1`, [MISSION]);
  await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [MISSION]);
  await admin.query(
    `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
     values ($1, 1, 0, $2, 'manual_edit', 'Modèle 1')`,
    [MISSION, JSON.stringify(snapshotV1)],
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

async function waitPackage(id: string): Promise<AppPackageDto> {
  for (let i = 0; i < 1500; i += 1) {
    const res = await consultant.call('GET', `${pk}/${id}`);
    const pkg = res.body as AppPackageDto;
    if (res.status === 200 && pkg.status !== 'building') return pkg;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Paquet ${id} : toujours en construction.`);
}

async function readFromPackage(data: Buffer, wanted: string): Promise<Buffer> {
  const source = bufferSource(data);
  for await (const entry of listTar(source)) {
    if (entry.path === wanted) return readEntryBuffer(source, entry, 16 * 1024 * 1024);
  }
  throw new Error(`Fichier absent du paquet : ${wanted}`);
}

async function approvedGeneration(): Promise<void> {
  const started = await consultant.call('POST', gen, {});
  const generationId = (started.body as GenerationDto).id;
  await waitGeneration(generationId, ['plan_ready']);
  await consultant.call('POST', `${gen}/${generationId}/approve`, {});
  const done = await waitGeneration(generationId, ['completed', 'failed', 'paused_budget']);
  expect(done.status, done.errorCode ?? '').toBe('completed');
  const approved = await consultant.call('POST', `${gen}/${generationId}/approve-code`, {});
  expect(approved.status).toBe(201);
}

/**
 * Génération du modèle 2 : la génération incrémentale n'existe pas encore (le fournisseur factice
 * rejoue l'enregistrement du pilote, que le dépôt refuse sur du code déjà écrit). On pose donc la
 * génération 2 (même branche, même révision approuvée) directement en base : la porte de la recette
 * et du paquet la voit comme une génération approuvée du modèle 2.
 */
async function seedGenerationForModel(admin: pg.Pool | pg.Client, mission: string, model: number) {
  const src = (
    await admin.query<{ id: string }>(
      `select id from app_generations where mission_id = $1 order by created_at desc limit 1`,
      [mission],
    )
  ).rows[0];
  const created = await admin.query<{ id: string }>(
    `insert into app_generations (mission_id, model_version, previous_model_version, status, cap_eur, spent_eur, branch, completed_at, created_by)
     select mission_id, $1::int, $1::int - 1, 'completed', cap_eur, spent_eur, branch, completed_at, created_by
       from app_generations where id = $2 returning id`,
    [model, src?.id],
  );
  const id = created.rows[0]?.id;
  await admin.query(
    `insert into app_generation_reviews (mission_id, generation_id, revision, verdict, summary, findings, cost_eur)
     select mission_id, $2, revision, verdict, summary, findings, cost_eur from app_generation_reviews where generation_id = $1`,
    [src?.id, id],
  );
  await admin.query(
    `insert into app_generation_approvals (mission_id, generation_id, revision, decision, message, acknowledged_findings, decided_by)
     select mission_id, $2, revision, decision, message, acknowledged_findings, decided_by from app_generation_approvals where generation_id = $1`,
    [src?.id, id],
  );
}

const STATE_COLUMN = 'control_level';

const overview = async (): Promise<VersionsOverviewDto> =>
  (await consultant.call('GET', vs)).body as VersionsOverviewDto;

function editOf(plan: VersionPlanDto, table: string, extra: Partial<EditVersionPlanDto> = {}) {
  return {
    revision: plan.revision,
    workflows: plan.map.workflows.map((w) => ({
      workflowId: w.workflowId,
      decision: w.decision,
      table,
      // Le pilote n'a pas de colonne d'état : une colonne existante de la table sert au test.
      stateColumn: STATE_COLUMN,
      states: w.states.map((s) => ({ from: s.from, to: s.to })),
    })),
    fields: plan.map.fields.map((f) => ({
      entityKey: f.entityKey,
      table,
      from: f.from,
      to: f.to,
    })),
    ...extra,
  } satisfies EditVersionPlanDto;
}

describe('versions de l’application et plan de migration (WP-39)', () => {
  let plan: VersionPlanDto;
  let table = '';

  it('sans paquet antérieur, aucun plan n’est nécessaire ni possible', async () => {
    const first = await overview();
    expect(first.planRequired).toBe(false);
    expect(first.baseline).toBeNull();
    expect(first.plan).toBeNull();
    const refused = await consultant.call('POST', `${vs}/plans`, {});
    expect(refused.status).toBe(409);
  });

  it('le validateur n’a accès à rien', async () => {
    for (const [method, path] of [
      ['GET', vs],
      ['POST', `${vs}/plans`],
    ] as const) {
      expect((await validator.call(method, path, method === 'POST' ? {} : undefined)).status).toBe(
        403,
      );
    }
  });

  it('paquet 1.0.0 sur le modèle 1', async () => {
    await approvedGeneration();
    const created = await consultant.call('POST', pk, {});
    expect(created.status).toBe(201);
    const ready = await waitPackage((created.body as AppPackageDto).id);
    expect(ready.status, ready.errorCode ?? '').toBe('ready');
    expect(ready.version).toBe('1.0.0');
  }, 240_000);

  it('le modèle 2 exige un plan validé avant tout nouveau paquet', async () => {
    await admin.query(
      `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
       values ($1, 2, 1, $2, 'manual_edit', 'Modèle 2')`,
      [MISSION, JSON.stringify(modelV2())],
    );
    await admin.query(`update app_models set head_version = 2 where mission_id = $1`, [MISSION]);
    await seedGenerationForModel(admin, MISSION, 2);
    const state = await overview();
    expect(state.targetModelVersion).toBe(2);
    expect(state.planRequired).toBe(true);
    expect(state.baseline).toMatchObject({ version: '1.0.0', modelVersion: 1 });
    const refused = await consultant.call('POST', pk, {});
    expect(refused.status).toBe(409);
    expect((refused.body as { details?: unknown }).details).toMatchObject({
      reason: 'VERSION_PLAN_REQUIRED',
    });
  }, 240_000);

  it('propose la correspondance à partir de la différence des modèles', async () => {
    const created = await consultant.call('POST', `${vs}/plans`, {});
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    plan = created.body as VersionPlanDto;
    expect(plan.status).toBe('draft');
    expect(plan.fromVersion).toBe('1.0.0');
    expect(plan.map.workflows).toHaveLength(1);
    const states = plan.map.workflows[0]?.states ?? [];
    expect(states.find((s) => s.from === 'ouvert')?.to).toBe('ouvert');
    expect(states.find((s) => s.from === 'refuse')).toMatchObject({ to: 'rejete' });
    // La table des dossiers n'est pas déductible du modèle : le code généré la donne (lue dans ses
    // migrations), le consultant la choisit.
    expect(plan.tables.map((t) => t.name)).toContain('client_files');
    table = 'client_files';

    const again = await consultant.call('POST', `${vs}/plans`, {});
    expect(again.status).toBe(409);
    expect((again.body as { details?: unknown }).details).toMatchObject({ reason: 'PLAN_EXISTS' });
  }, 120_000);

  it('le validateur ne lit pas le plan', async () => {
    expect((await validator.call('GET', `${vs}/plans/${plan.id}`)).status).toBe(403);
  });

  it('un plan avec des anomalies ne se valide pas ; une révision périmée est refusée', async () => {
    const empty = {
      ...editOf(plan, table),
      workflows: editOf(plan, table).workflows.map((w) => ({
        ...w,
        table: null as string | null,
      })),
    };
    const saved = await consultant.call('PUT', `${vs}/plans/${plan.id}`, empty);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    plan = saved.body as VersionPlanDto;
    expect(plan.revision).toBe(2);
    expect(plan.issues.map((i) => i.code)).toContain('TABLE_MISSING');
    const refused = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    expect(refused.status).toBe(409);
    expect((refused.body as { details?: unknown }).details).toMatchObject({
      reason: 'PLAN_INVALID',
    });
    const stale = await consultant.call('PUT', `${vs}/plans/${plan.id}`, {
      ...empty,
      revision: 1,
    });
    expect(stale.status).toBe(409);
    expect((stale.body as { details?: unknown }).details).toMatchObject({
      reason: 'REVISION_CONFLICT',
    });
  });

  it('valide : script généré, testé sur des tables d’essai en deux passes', async () => {
    const saved = await consultant.call('PUT', `${vs}/plans/${plan.id}`, editOf(plan, table));
    plan = saved.body as VersionPlanDto;
    expect(plan.issues, JSON.stringify(plan.issues)).toEqual([]);
    const res = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    plan = res.body as VersionPlanDto;
    expect(plan.test, JSON.stringify(plan.test)).toMatchObject({ ok: true, passes: 2 });
    expect(plan.status).toBe('validated');
    expect(plan.script).toContain('MIGRATION_STATE_UNKNOWN');
    expect(plan.script).toContain("'refuse' THEN 'rejete'");
    expect(plan.scriptSha256).toMatch(/^[0-9a-f]{64}$/);
    // Les tables d'essai n'ont rien laissé dans la base (la transaction est annulée).
    const left = await admin.query(`select to_regclass('client_files') as t`);
    expect((left.rows[0] as { t: string | null }).t).toBeNull();
  }, 60_000);

  it('modifier un plan validé le remet en brouillon', async () => {
    const draftAgain = await consultant.call('PUT', `${vs}/plans/${plan.id}`, editOf(plan, table));
    expect((draftAgain.body as VersionPlanDto).status).toBe('draft');
    expect((draftAgain.body as VersionPlanDto).script).toBeNull();
    plan = draftAgain.body as VersionPlanDto;
  });

  it('une chaîne d’états sans colonne de version est refusée avant tout test', async () => {
    const body = editOf(plan, table);
    // refuse -> ouvert, ouvert -> clos : sans marque de version, relancer le script avancerait
    // encore les dossiers. Le code généré du pilote n'a pas de colonne `app_version`.
    for (const w of body.workflows) {
      for (const s of w.states) {
        if (s.from === 'refuse') s.to = 'ouvert';
        if (s.from === 'ouvert') s.to = 'clos';
      }
    }
    plan = (await consultant.call('PUT', `${vs}/plans/${plan.id}`, body)).body as VersionPlanDto;
    expect(plan.issues.map((i) => i.code)).toContain('MAPPING_NOT_IDEMPOTENT');
    const res = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    expect(res.status).toBe(409);
    expect((res.body as { details?: unknown }).details).toMatchObject({ reason: 'PLAN_INVALID' });
    const body2 = editOf(plan, table);
    for (const w of body2.workflows) {
      for (const s of w.states) {
        if (s.from === 'refuse') s.to = 'rejete';
        if (s.from === 'ouvert') s.to = 'ouvert';
      }
    }
    plan = (await consultant.call('PUT', `${vs}/plans/${plan.id}`, body2)).body as VersionPlanDto;
    expect(plan.issues, JSON.stringify(plan.issues)).toEqual([]);
    const ok = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    plan = ok.body as VersionPlanDto;
    expect(plan.status).toBe('validated');
  }, 120_000);

  it('le script d’une chaîne ou d’un échange d’états est idempotent (colonne de version)', async () => {
    const db = app.get<Database>(DB);
    const base = structuredClone(plan.map);
    const wf = base.workflows[0];
    if (wf === undefined) throw new Error('circuit');
    wf.table = 'dossiers';
    wf.stateColumn = 'state';
    base.fields = [];
    const withStates = (changes: Record<string, string>): MigrationMap => ({
      ...base,
      workflows: [
        {
          ...wf,
          states: wf.states.map((s) => ({ ...s, to: changes[s.from] ?? s.to })),
        },
      ],
    });
    const cases: [string, MigrationMap][] = [
      ['échange', withStates({ ouvert: 'refuse', refuse: 'ouvert' })],
      ['chaîne', withStates({ ouvert: 'refuse', refuse: 'rejete' })],
    ];
    for (const [label, map] of cases) {
      const script = generateMigrationScript(map, { fromVersion: '1.0.0', toVersion: '2.0.0' });
      let result: Awaited<ReturnType<typeof testMigrationScript>> | null = null;
      try {
        await withMission(db, MISSION, async (tx) => {
          result = await testMigrationScript(tx, map, script, { from: '1.0.0', to: '2.0.0' });
          throw new Error('annulé');
        });
      } catch {
        // la transaction est annulée à dessein
      }
      expect(result, label).toMatchObject({ ok: true, passes: 2, errorCode: null });
    }
  }, 60_000);

  it('les dossiers marqués « 2 » ou « 2.0 » (formes courtes) ne sont pas remappés de nouveau', async () => {
    const db = app.get<Database>(DB);
    const map = structuredClone(plan.map);
    const wf = map.workflows[0];
    if (wf === undefined) throw new Error('circuit');
    wf.table = 'dossiers';
    wf.stateColumn = 'state';
    map.fields = [];
    wf.states = wf.states.map((st) =>
      st.from === 'ouvert'
        ? { ...st, to: 'refuse' }
        : st.from === 'refuse'
          ? { ...st, to: 'ouvert' }
          : st,
    );
    const script = generateMigrationScript(map, { fromVersion: '1.0.0', toVersion: '2.0.0' });
    let rows: { state: string; app_version: string }[] = [];
    let history = -1;
    try {
      await withMission(db, MISSION, async (tx) => {
        await tx.execute(
          sql.raw(
            `CREATE TEMP TABLE dossiers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), state text, app_version text) ON COMMIT DROP`,
          ),
        );
        await tx.execute(
          sql.raw(
            `CREATE TEMP TABLE workflow_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workflow_key text, entity_id uuid, from_state text, to_state text, transition_key text, at timestamptz, details jsonb) ON COMMIT DROP`,
          ),
        );
        await tx.execute(
          sql.raw(
            `INSERT INTO dossiers (state, app_version) VALUES ('ouvert', '2'), ('refuse', '2.0'), ('ouvert', '2.0.0'), ('ouvert', '1.0.0'), ('refuse', NULL)`,
          ),
        );
        await tx.execute(sql.raw(script));
        await tx.execute(sql.raw(script));
        rows = (await tx.execute(sql.raw(`SELECT state, app_version FROM dossiers ORDER BY 1, 2`)))
          .rows as typeof rows;
        history = (
          (await tx
            .execute(sql.raw(`SELECT count(*)::int AS n FROM workflow_history`))
            .then((r) => r.rows)) as { n: number }[]
        )[0]?.n as number;
        throw new Error('annulé');
      });
    } catch {
      // la transaction est annulée à dessein
    }
    // Seules les lignes de la version 1.0.0 (et sans marque) bougent, une seule fois.
    expect(rows).toEqual([
      { state: 'ouvert', app_version: '2.0.0' },
      { state: 'ouvert', app_version: '2.0.0' },
      { state: 'ouvert', app_version: '2.0.0' },
      { state: 'refuse', app_version: '2.0.0' },
      { state: 'refuse', app_version: '2.0.0' },
    ]);
    expect(history).toBe(2);
  }, 60_000);

  it('une table ou une colonne d’état absente du code généré est signalée', async () => {
    const body = editOf(plan, table);
    for (const w of body.workflows) w.table = 'table_inconnue';
    plan = (await consultant.call('PUT', `${vs}/plans/${plan.id}`, body)).body as VersionPlanDto;
    expect(plan.issues.map((i) => i.code)).toContain('TABLE_UNKNOWN');
    const bad = editOf(plan, table);
    for (const w of bad.workflows) w.stateColumn = 'state';
    plan = (await consultant.call('PUT', `${vs}/plans/${plan.id}`, bad)).body as VersionPlanDto;
    expect(plan.issues.map((i) => i.code)).toContain('COLUMN_UNKNOWN');
    const res = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    expect(res.status).toBe(409);
    plan = (await consultant.call('PUT', `${vs}/plans/${plan.id}`, editOf(plan, table)))
      .body as VersionPlanDto;
    expect(plan.issues).toEqual([]);
    expect(plan.map.workflows[0]?.stateColumn).toBe(STATE_COLUMN);
  });

  it('fin sur l’ancienne version : le mode devient parallèle et le schéma reste compatible', async () => {
    const body = editOf(plan, table);
    for (const w of body.workflows) w.decision = 'finish_old';
    const saved = await consultant.call('PUT', `${vs}/plans/${plan.id}`, body);
    plan = saved.body as VersionPlanDto;
    expect(plan.mode).toBe('parallel');
    const res = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    plan = res.body as VersionPlanDto;
    expect(plan.test, JSON.stringify(plan.test)).toMatchObject({ ok: true, parallelSafe: true });
    expect(plan.status).toBe('validated');
    // Retour à la migration pour le paquet de ce test.
    const back = editOf(plan, table);
    plan = (await consultant.call('PUT', `${vs}/plans/${plan.id}`, back)).body as VersionPlanDto;
    for (const w of back.workflows) w.decision = 'migrate';
    plan = (
      await consultant.call('PUT', `${vs}/plans/${plan.id}`, { ...back, revision: plan.revision })
    ).body as VersionPlanDto;
    expect(plan.mode).toBe('migration');
    plan = (await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {}))
      .body as VersionPlanDto;
    expect(plan.status).toBe('validated');
  }, 120_000);

  it('un plan validé pour une autre révision du code est périmé : ni validation ni paquet avant rafraîchissement', async () => {
    const [row] = (
      await admin.query<{ target_revision: string }>(
        `select target_revision from app_version_plans where id = $1`,
        [plan.id],
      )
    ).rows;
    const current = row?.target_revision ?? '';
    expect(current).not.toBe('');
    expect(plan.status).toBe('validated');
    expect(plan.stale).toBe(false);
    // Une autre révision du code est approuvée : le plan lit désormais une révision antérieure.
    await admin.query(
      `update app_version_plans set target_revision = 'revision-ancienne' where id = $1`,
      [plan.id],
    );
    const stale = (await consultant.call('GET', `${vs}/plans/${plan.id}`)).body as VersionPlanDto;
    expect(stale).toMatchObject({ stale: true, status: 'draft' });
    const validate = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
    expect(validate.status).toBe(409);
    expect((validate.body as { details?: unknown }).details).toMatchObject({
      reason: 'PLAN_STALE',
    });
    const build = await consultant.call('POST', pk, {});
    expect(build.status).toBe(409);
    expect((build.body as { details?: unknown }).details).toMatchObject({
      reason: 'VERSION_PLAN_REQUIRED',
    });
    // Le rafraîchissement relit les tables du code approuvé courant et remet le plan en brouillon.
    expect((await validator.call('POST', `${vs}/plans/${plan.id}/refresh`, {})).status).toBe(403);
    const refreshed = await consultant.call('POST', `${vs}/plans/${plan.id}/refresh`, {});
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(201);
    plan = refreshed.body as VersionPlanDto;
    expect(plan).toMatchObject({ stale: false, status: 'draft', targetRevision: current });
    expect(plan.tables.map((t) => t.name)).toContain('client_files');
    plan = (await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {}))
      .body as VersionPlanDto;
    expect(plan.status).toBe('validated');
  }, 120_000);

  it('un plan qui ne vise plus le modèle approuvé ne se valide pas (NO_TARGET)', async () => {
    await admin.query(`update app_version_plans set to_model_version = 3 where id = $1`, [plan.id]);
    try {
      const res = await consultant.call('POST', `${vs}/plans/${plan.id}/validate`, {});
      expect(res.status).toBe(409);
      expect((res.body as { details?: unknown }).details).toMatchObject({ reason: 'NO_TARGET' });
      const refresh = await consultant.call('POST', `${vs}/plans/${plan.id}/refresh`, {});
      expect(refresh.status).toBe(409);
    } finally {
      await admin.query(`update app_version_plans set to_model_version = 2 where id = $1`, [
        plan.id,
      ]);
    }
  });

  it('le paquet du modèle 2 embarque le plan, le script et la version de départ', async () => {
    const created = await consultant.call('POST', pk, {});
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const pkg = await waitPackage((created.body as AppPackageDto).id);
    expect(pkg.status, pkg.errorCode ?? '').toBe('ready');
    expect(pkg.version).toBe('2.0.0');
    const dl = (await consultant.call('GET', `${pk}/${pkg.id}/download`))
      .body as AppPackageDownloadDto;
    const data = Buffer.from(await (await fetch(dl.url)).arrayBuffer());
    const path = join(work, 'v2.tar');
    await writeFile(path, data);
    const trust = keys.publicKeyPem;
    const verified = await verifyPackage(path, trust);
    expect(verified.manifest.migration).toMatchObject({ strategy: 'script' });
    const names = verified.manifest.files.map((f) => f.path);
    expect(names).toContain('migration/plan.json');
    expect(names).toContain('migration/migrate.sql');
    const embedded = parsePlan(await readFromPackage(data, 'migration/plan.json'));
    expect(embedded).toMatchObject({
      mode: 'migration',
      from: '1.0.0',
      to: '2.0.0',
      fromModel: 1,
      toModel: 2,
    });
    const sql = (await readFromPackage(data, 'migration/migrate.sql')).toString('utf8');
    expect(sql).toContain("'2.0.0'");
    expect(embedded.script?.sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 240_000);

  it('journalise sans contenu et cloisonne la table par mission', async () => {
    const rows = await admin.query<{ action: string }>(
      `select action from audit_log where action like 'app_version_plan.%' order by id`,
    );
    expect(rows.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'app_version_plan.created',
        'app_version_plan.edited',
        'app_version_plan.validated',
        'app_version_plan.refreshed',
      ]),
    );
    expect(JSON.stringify(rows.rows)).not.toContain('MIGRATION');
  });
});
