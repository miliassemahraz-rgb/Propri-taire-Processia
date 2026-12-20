import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  GenerationDetailDto,
  GenerationDto,
  RecetteDetailDto,
  RecetteOverviewDto,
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

// Intégration WP-37 : exige `pnpm services:up`. Recette du pilote : porte du code approuvé,
// version de recette (scénarios du modèle, données fictives, comptes), résultats, échec qui ouvre
// une correction, correction de la génération, nouvelle version, clôture.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const gen = `/missions/${MISSION}/application/generations`;
const rec = `/missions/${MISSION}/application/recette`;

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultant: TestClient;
let validator: TestClient;
const client = () => new TestClient(() => baseUrl);

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  await admin.query(`delete from app_models where mission_id = $1`, [MISSION]);
  await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [MISSION]);
  await admin.query(
    `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
     values ($1, 1, 0, $2, 'manual_edit', 'Modèle de recette')`,
    [MISSION, JSON.stringify(pilotRecetteModelSnapshot(MISSION))],
  );
  await admin.query(`update missions set phase = 'generation' where id = $1`, [MISSION]);
  const env = loadEnv({
    ...process.env,
    DATABASE_APP_URL: urls.app,
    DATABASE_OWNER_URL: urls.owner,
    AI_PROVIDER_OVERRIDE: 'fake',
    APPGEN_CHECKS: 'simulated',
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
});

async function waitFor(id: string, statuses: string[]): Promise<GenerationDetailDto> {
  for (let i = 0; i < 1500; i += 1) {
    const res = await consultant.call('GET', `${gen}/${id}`);
    const generation = res.body as GenerationDetailDto;
    if (res.status === 200 && statuses.includes(generation.status)) return generation;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Génération ${id} : état attendu ${statuses.join('|')} non atteint.`);
}

const overview = async (): Promise<RecetteOverviewDto> =>
  (await consultant.call('GET', rec)).body as RecetteOverviewDto;

describe('recette de l’application générée (WP-37)', () => {
  let generationId = '';
  let v1: RecetteDetailDto;

  it('sans code approuvé, aucune version de recette ne se crée', async () => {
    expect((await overview()).canCreate).toBe(false);
    const started = await consultant.call('POST', gen, {});
    generationId = (started.body as GenerationDto).id;
    await waitFor(generationId, ['plan_ready']);
    await consultant.call('POST', `${gen}/${generationId}/approve`, {});
    const done = await waitFor(generationId, ['completed', 'failed', 'paused_budget']);
    expect(done.status, done.errorCode ?? '').toBe('completed');

    const before = await overview();
    expect(before.createBlocker).toBe('NOT_APPROVED');
    const refused = await consultant.call('POST', rec, {});
    expect(refused.status).toBe(409);
    expect((refused.body as { details?: unknown }).details).toMatchObject({
      reason: 'RECETTE_NOT_ALLOWED',
      blocker: 'NOT_APPROVED',
    });
  }, 120_000);

  it('le validateur n’a accès à rien', async () => {
    expect((await validator.call('GET', rec)).status).toBe(403);
    expect((await validator.call('POST', rec, {})).status).toBe(403);
  });

  it('le code approuvé ouvre la version 1 : scénarios du modèle, données fictives, comptes', async () => {
    await consultant.call('POST', `${gen}/${generationId}/approve-code`, {});
    const ready = await overview();
    expect(ready.createBlocker).toBeNull();
    const created = await consultant.call('POST', rec, {});
    expect(created.status).toBe(201);
    v1 = created.body as RecetteDetailDto;
    expect(v1.version).toBe(1);
    expect(v1.status).toBe('open');
    expect(v1.envStatus).toBe('simulated');
    expect(v1.scenarios.map((s) => s.kind)).toEqual(['path', 'path', 'exception']);
    expect(v1.scenarios.every((s) => s.status === 'todo')).toBe(true);
    expect(v1.counts.total).toBe(v1.scenarios.length);
    expect(v1.accounts.length).toBeGreaterThan(0);
    for (const account of v1.accounts) {
      expect(account.email).toMatch(/@recette\.example\.test$/);
      expect(account.password.length).toBeGreaterThanOrEqual(12);
    }
    expect(v1.datasets.length).toBeGreaterThan(0);
    for (const dataset of v1.datasets) expect(dataset.records.length).toBeGreaterThan(0);
    // Pas deux versions sur la même révision.
    expect((await consultant.call('POST', rec, {})).status).toBe(409);
    expect((await overview()).createBlocker).toBe('ALREADY_OPEN');
  });

  it('un résultat négatif exige un commentaire ; un échec ouvre une correction', async () => {
    const [first, second] = v1.scenarios;
    expect(first && second).toBeTruthy();
    const url = (id: string) => `${rec}/${v1.id}/scenarios/${id}`;
    expect((await consultant.call('PUT', url(first?.id ?? ''), { status: 'failed' })).status).toBe(
      400,
    );
    expect(
      (await consultant.call('PUT', url(first?.id ?? ''), { status: 'accepted_with_reserve' }))
        .status,
    ).toBe(400);
    const failed = await consultant.call('PUT', url(first?.id ?? ''), {
      status: 'failed',
      comment: 'La relance part sans la pièce jointe.',
    });
    expect(failed.status).toBe(200);
    const afterFail = failed.body as RecetteDetailDto;
    expect(afterFail.corrections).toHaveLength(1);
    expect(afterFail.corrections[0]).toMatchObject({ status: 'open' });
    expect(afterFail.counts.failed).toBe(1);
    // Passer le scénario de échec à réussi annule la demande non traitée.
    const fixed = await consultant.call('PUT', url(first?.id ?? ''), { status: 'passed' });
    expect((fixed.body as RecetteDetailDto).corrections[0]?.status).toBe('dismissed');
    // Un échec de nouveau : une seule demande ouverte.
    await consultant.call('PUT', url(first?.id ?? ''), {
      status: 'failed',
      comment: 'La relance part sans la pièce jointe.',
    });
    await consultant.call('PUT', url(second?.id ?? ''), { status: 'passed' });
    // Un scénario d'une autre recette est introuvable.
    expect(
      (
        await consultant.call('PUT', url('00000000-0000-7000-8000-000000000000'), {
          status: 'passed',
        })
      ).status,
    ).toBe(404);
  });

  it('la clôture est refusée tant qu’un scénario n’est pas réussi ou accepté avec réserve', async () => {
    const refused = await consultant.call('POST', `${rec}/${v1.id}/close`, {});
    expect(refused.status).toBe(409);
    expect((refused.body as { details?: unknown }).details).toMatchObject({
      reason: 'RECETTE_SCENARIOS_PENDING',
    });
  });

  it('une correction restée « en cours » sans nouvelle version revient à ouverte et peut être renvoyée', async () => {
    const statuses = async (): Promise<string[]> =>
      ((await consultant.call('GET', `${rec}/${v1.id}`)).body as RecetteDetailDto).corrections.map(
        (c) => c.status,
      );
    expect(await statuses()).toEqual(['dismissed', 'open']);

    // Révision approuvée identique à celle de la recette : la correction n'a rien changé.
    await admin.query(
      `update app_recette_corrections set status = 'in_progress' where recette_id = $1 and status = 'open'`,
      [v1.id],
    );
    expect(await statuses()).toEqual(['dismissed', 'open']);

    // La génération de correction a échoué : même retour à ouverte, et le renvoi reste possible.
    await admin.query(`update app_generations set status = 'failed' where id = $1`, [generationId]);
    await admin.query(
      `update app_recette_corrections set status = 'in_progress' where recette_id = $1 and status = 'open'`,
      [v1.id],
    );
    expect(await statuses()).toEqual(['dismissed', 'open']);

    // Demande refusée par la génération : les corrections n'ont pas été marquées en cours.
    const refused = await consultant.call('POST', `${rec}/${v1.id}/corrections`, {});
    expect(refused.status).toBe(409);
    expect(await statuses()).toEqual(['dismissed', 'open']);
    await admin.query(`update app_generations set status = 'completed' where id = $1`, [
      generationId,
    ]);
  });

  it('une définition de scénario illisible est écartée et signalée, sans casser la page', async () => {
    const target = v1.scenarios[2];
    expect(target).toBeDefined();
    const before = ((await consultant.call('GET', `${rec}/${v1.id}`)).body as RecetteDetailDto)
      .scenarios.length;
    await admin.query(
      `update app_recette_scenarios set definition = jsonb_set(definition, '{entityLabel}', '""') where id = $1`,
      [target?.id],
    );
    const res = await consultant.call('GET', `${rec}/${v1.id}`);
    expect(res.status).toBe(200);
    const detail = res.body as RecetteDetailDto;
    expect(detail.invalidScenarios).toBe(1);
    expect(detail.scenarios).toHaveLength(before - 1);
    expect((await consultant.call('GET', rec)).status).toBe(200);
    await admin.query(
      `update app_recette_scenarios set definition = jsonb_set(definition, '{entityLabel}', '"Dossier"') where id = $1`,
      [target?.id],
    );
    expect(
      ((await consultant.call('GET', `${rec}/${v1.id}`)).body as RecetteDetailDto).invalidScenarios,
    ).toBe(0);
  });

  it('la correction passe par la génération ; la nouvelle révision approuvée donne la version 2', async () => {
    const handled = await consultant.call('POST', `${rec}/${v1.id}/corrections`, {
      message: 'Joindre la pièce à la relance.',
    });
    expect(handled.status).toBe(201);
    const middle = (await consultant.call('GET', `${rec}/${v1.id}`)).body as RecetteDetailDto;
    expect(middle.corrections.map((c) => c.status)).toEqual(['dismissed', 'in_progress']);
    // Rien d'ouvert à traiter, et une correction à la fois.
    expect((await consultant.call('POST', `${rec}/${v1.id}/corrections`, {})).status).toBe(409);

    const done = await waitFor(generationId, ['completed', 'failed', 'paused_budget']);
    expect(done.status, done.errorCode ?? '').toBe('completed');
    // Pas de nouvelle version avant l'approbation de la révision corrigée.
    expect((await overview()).createBlocker).toBe('NOT_APPROVED');
    expect((await consultant.call('POST', rec, {})).status).toBe(409);
    await consultant.call('POST', `${gen}/${generationId}/approve-code`, {});

    const created = await consultant.call('POST', rec, {});
    expect(created.status).toBe(201);
    const v2 = created.body as RecetteDetailDto;
    expect(v2.version).toBe(2);
    expect(v2.revision).not.toBe(v1.revision);
    expect(v2.scenarios.every((s) => s.status === 'todo')).toBe(true);
    // Le scénario échoué à la version 1 est rejoué et signalé comme tel.
    expect(v2.scenarios.find((s) => s.scenarioId === v1.scenarios[0]?.scenarioId)).toMatchObject({
      previousStatus: 'failed',
    });
    const past = (await consultant.call('GET', `${rec}/${v1.id}`)).body as RecetteDetailDto;
    expect(past.status).toBe('superseded');
    expect(past.corrections.at(-1)).toMatchObject({ status: 'resolved', resolvedInVersion: 2 });
    const current = await overview();
    expect(current.current?.version).toBe(2);
    expect(current.versions.map((v) => v.version)).toEqual([2, 1]);

    // Les résultats de la version remplacée ne se modifient plus.
    expect(
      (
        await consultant.call('PUT', `${rec}/${v1.id}/scenarios/${v1.scenarios[0]?.id ?? ''}`, {
          status: 'passed',
        })
      ).status,
    ).toBe(409);

    // Tous réussis, dont un accepté avec réserve : la recette peut se clore.
    const url2 = (id: string) => `${rec}/${v2.id}/scenarios/${id}`;
    const reserve = {
      status: 'accepted_with_reserve',
      comment: 'Libellé du bouton à revoir, accepté par le PO.',
    };
    let last = v2;
    for (const [index, scenario] of v2.scenarios.entries()) {
      const res = await consultant.call(
        'PUT',
        url2(scenario.id),
        index === 0 ? reserve : { status: 'passed' },
      );
      expect(res.status).toBe(200);
      last = res.body as RecetteDetailDto;
    }
    expect(last.counts).toMatchObject({
      todo: 0,
      failed: 0,
      acceptedWithReserve: 1,
    });

    // Clôture et nouvel échec en même temps : jamais de recette close avec un scénario en échec.
    const [first] = v2.scenarios;
    const [closeRes, failRes] = await Promise.all([
      consultant.call('POST', `${rec}/${v2.id}/close`, { comment: 'Recette du pilote terminée.' }),
      consultant.call('PUT', url2(first?.id ?? ''), {
        status: 'failed',
        comment: 'Régression de dernière minute.',
      }),
    ]);
    const raced = (await consultant.call('GET', `${rec}/${v2.id}`)).body as RecetteDetailDto;
    if (raced.status === 'closed') {
      expect(closeRes.status).toBe(201);
      expect(failRes.status).toBe(409);
      expect(raced.counts.failed).toBe(0);
    } else {
      expect(closeRes.status).toBe(409);
      expect(failRes.status).toBe(200);
      expect(raced.counts.failed).toBe(1);
      expect((await consultant.call('PUT', url2(first?.id ?? ''), reserve)).status).toBe(200);
      expect(
        (
          await consultant.call('POST', `${rec}/${v2.id}/close`, {
            comment: 'Recette du pilote terminée.',
          })
        ).status,
      ).toBe(201);
    }
    const closed = { body: (await consultant.call('GET', `${rec}/${v2.id}`)).body };
    expect(closed.body as RecetteDetailDto).toMatchObject({
      status: 'closed',
      envStatus: 'stopped',
      closureComment: 'Recette du pilote terminée.',
    });
    // Après la clôture, plus aucun résultat ne s'enregistre.
    const late = await consultant.call('PUT', url2(first?.id ?? ''), { status: 'passed' });
    expect(late.status).toBe(409);
    expect((late.body as { details?: unknown }).details).toMatchObject({
      reason: 'RECETTE_NOT_OPEN',
    });
    expect((await consultant.call('POST', `${rec}/${v2.id}/close`, {})).status).toBe(409);
    // Rien de nouveau à recetter sur la même révision.
    expect((await overview()).createBlocker).toBe('UP_TO_DATE');
  }, 120_000);
});
