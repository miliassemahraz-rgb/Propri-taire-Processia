import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  GenerationDetailDto,
  GenerationDto,
  GenerationOverviewDto,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TestClient } from '../testing/http-client.js';
import { seedAppModelForGeneration } from '../testing/seed-app-model.js';

// Intégration WP-33 : exige `pnpm services:up`. Application Nest réelle sur HTTP, worker pg-boss
// dans le même processus, fournisseur IA factice rejouant la génération enregistrée du pilote,
// contrôles simulés (`APPGEN_CHECKS=simulated`) : le runner Docker a son propre test (WP-32).

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}/application/generations`;
// Tarif exagéré : quelques appels suffisent à atteindre un plafond bas.
const PRICES = JSON.stringify({
  default: { inputPerMTokEur: 300, outputPerMTokEur: 1500 },
});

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
  await seedAppModelForGeneration(admin, MISSION);
  const env = loadEnv({
    ...process.env,
    DATABASE_APP_URL: urls.app,
    DATABASE_OWNER_URL: urls.owner,
    AI_PROVIDER_OVERRIDE: 'fake',
    AI_PRICE_TABLE: PRICES,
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
  // Le dépôt d'une exécution précédente (même mission de départ) ne doit pas servir.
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
    const res = await consultant.call('GET', `${base}/${id}`);
    const generation = res.body as GenerationDetailDto;
    if (res.status === 200 && statuses.includes(generation.status)) return generation;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Génération ${id} : état attendu ${statuses.join('|')} non atteint.`);
}

describe('génération du code (WP-33)', () => {
  it('refuse le validateur et exige la phase de génération', async () => {
    expect((await validator.call('GET', base)).status).toBe(403);
    await admin.query(`update missions set phase = 'application' where id = $1`, [MISSION]);
    expect((await consultant.call('GET', base)).status).toBe(409);
    await admin.query(`update missions set phase = 'generation' where id = $1`, [MISSION]);
    expect((await consultant.call('GET', base)).status).toBe(200);
  });

  it('plafond bas : plan, pause budget, puis relance qui reprend sans refaire les tâches', async () => {
    const overview = (await consultant.call('GET', base)).body as GenerationOverviewDto;
    expect(overview.headVersion).toBe(1);
    expect(overview.estimate?.expectedEur).toBeGreaterThan(0);
    expect(overview.simulatedChecks).toBe(true);

    const started = await consultant.call('POST', base, { capEur: 3 });
    expect(started.status).toBe(201);
    const first = started.body as GenerationDto;
    // Un seul démarrage à la fois.
    expect((await consultant.call('POST', base, {})).status).toBe(409);

    const planned = await waitFor(first.id, ['plan_ready']);
    expect(planned.tasks.map((t) => t.key)).toEqual(['T01', 'T02', 'T03', 'T04']);
    expect(planned.estimateEur).toBeGreaterThan(0);

    expect((await consultant.call('POST', `${base}/${first.id}/approve`, {})).status).toBe(201);
    const paused = await waitFor(first.id, ['paused_budget', 'completed', 'failed']);
    expect(paused.status).toBe('paused_budget');
    const doneBefore = paused.tasks.filter((t) => t.status === 'done');
    expect(doneBefore.length).toBeGreaterThan(0);
    expect(doneBefore.length).toBeLessThan(5);

    const resumed = await consultant.call('POST', `${base}/${first.id}/resume`, { capEur: 1000 });
    expect(resumed.status).toBe(201);
    const second = resumed.body as GenerationDto;
    expect(second.resumesId).toBe(first.id);
    const finished = await waitFor(second.id, ['completed', 'failed', 'paused_budget']);
    expect(finished.status).toBe('completed');
    // Les tâches faites gardent leur commit : rien n'a été refait.
    for (const task of doneBefore) {
      expect(finished.tasks.find((t) => t.key === task.key)?.commit).toBe(task.commit);
    }
    // Un commit par tâche, correction comprise, et le défaut du pilote corrigé en un tour.
    const fixes = finished.tasks.filter((t) => t.kind === 'fix');
    expect(fixes.length).toBeGreaterThanOrEqual(1);
    expect(finished.fixRounds['typecheck']).toBe(1);
    expect(finished.checks.at(-1)?.status).toBe('passed');
    expect(finished.versionCostEur).toBeCloseTo(paused.spentEur + finished.spentEur, 5);

    // Dépôt dans S3, sous le préfixe de la mission.
    const bundle = await app
      .get(StorageService)
      .getArtifactOrNull(`workspaces/${MISSION}/repo.bundle`);
    expect(bundle?.length ?? 0).toBeGreaterThan(1000);

    const listed = (await consultant.call('GET', base)).body as GenerationOverviewDto;
    expect(listed.generatedVersion).toBe(1);
    expect(listed.versionCosts[0]?.generations).toBe(2);
  }, 120_000);
});
