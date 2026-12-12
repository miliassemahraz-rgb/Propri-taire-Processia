import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type { GenerationDto, GenerationOverviewDto } from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { TestClient } from '../testing/http-client.js';
import { seedAppModelForGeneration } from '../testing/seed-app-model.js';

// Reprise sur incident et concurrence de la génération (revue de WP-33). Aucun worker : les tâches
// restent en file, les états sont posés directement en base pour les cas que le moteur ne produit pas.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}/application/generations`;

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultant: TestClient;
let jobs: JobsService;

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  await seedAppModelForGeneration(admin, MISSION);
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
  jobs = app.get(JobsService);
  consultant = await new TestClient(() => baseUrl).signIn('consultante1@processia.local');
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
  await admin.end();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await admin.query('delete from app_generation_tasks');
  await admin.query('delete from app_generations');
});

async function insertGeneration(
  status: string,
  extra: { resumesId?: string; jobId?: string | null; ageSeconds?: number } = {},
): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `insert into app_generations
       (mission_id, model_version, status, cap_eur, branch, plan_summary, resumes_id, job_id, updated_at)
     values ($1, 1, $2, 5, 'gen/v1', 'plan', $3, $4, now() - ($5 || ' seconds')::interval)
     returning id`,
    [MISSION, status, extra.resumesId ?? null, extra.jobId ?? null, String(extra.ageSeconds ?? 0)],
  );
  return rows[0]?.id ?? '';
}

async function insertTask(
  generationId: string,
  seq: number,
  key: string,
  kind: string,
  status: string,
) {
  await admin.query(
    `insert into app_generation_tasks (mission_id, generation_id, seq, key, kind, title, status, plan)
     values ($1, $2, $3, $4, $5, $4, $6, $7)`,
    [
      MISSION,
      generationId,
      seq,
      key,
      kind,
      status,
      kind === 'write' ? JSON.stringify({ key }) : null,
    ],
  );
}

async function statusOf(id: string): Promise<{ status: string; error_code: string | null }> {
  const { rows } = await admin.query<{ status: string; error_code: string | null }>(
    'select status, error_code from app_generations where id = $1',
    [id],
  );
  return rows[0] ?? { status: '?', error_code: null };
}

const post = (path: string, body: object = {}) => consultant.call('POST', `${base}${path}`, body);

describe('mise en file (défaut 1a)', () => {
  it('start : un échec de mise en file passe la ligne en échec, une nouvelle génération reste possible', async () => {
    vi.spyOn(jobs, 'send').mockRejectedValueOnce(new Error('boss indisponible'));
    const failed = await post('');
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const overview = (await consultant.call('GET', base)).body as GenerationOverviewDto;
    expect(overview.generations[0]).toMatchObject({
      status: 'failed',
      errorCode: 'JOB_ENQUEUE_FAILED',
    });
    // L'index des générations actives ne bloque plus.
    vi.spyOn(jobs, 'send').mockResolvedValueOnce('job-1');
    expect((await post('')).status).toBe(201);
  });

  it('start : un identifiant de tâche nul est un échec', async () => {
    vi.spyOn(jobs, 'send').mockResolvedValueOnce(null);
    expect((await post('')).status).toBeGreaterThanOrEqual(500);
    const overview = (await consultant.call('GET', base)).body as GenerationOverviewDto;
    expect(overview.generations[0]?.errorCode).toBe('JOB_ENQUEUE_FAILED');
  });

  it('approve et resume : échec de mise en file → échec relançable', async () => {
    const plan = await insertGeneration('plan_ready');
    await insertTask(plan, 1, 'T01', 'write', 'pending');
    vi.spyOn(jobs, 'send').mockRejectedValue(new Error('boss indisponible'));
    expect((await post(`/${plan}/approve`)).status).toBeGreaterThanOrEqual(500);
    expect(await statusOf(plan)).toEqual({ status: 'failed', error_code: 'JOB_ENQUEUE_FAILED' });
    expect((await post(`/${plan}/resume`, { capEur: 5 })).status).toBeGreaterThanOrEqual(500);
    const { rows } = await admin.query<{ id: string; status: string }>(
      'select id, status from app_generations where resumes_id = $1',
      [plan],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('failed');
    // La ligne issue de la relance se relance à son tour.
    vi.spyOn(jobs, 'send').mockReset().mockResolvedValue('job-2');
    expect((await post(`/${rows[0]?.id}/resume`, { capEur: 5 })).status).toBe(201);
  });
});

describe('génération abandonnée (défaut 1b)', () => {
  it('une tâche vivante bloque ; une tâche disparue libère et la ligne devient STALE', async () => {
    const stuck = await insertGeneration('writing', { jobId: 'job-mort', ageSeconds: 600 });
    const alive = vi.spyOn(jobs, 'getJob').mockResolvedValue({ state: 'active', output: null });
    vi.spyOn(jobs, 'send').mockResolvedValue('job-3');
    expect((await post('')).status).toBe(409);
    alive.mockResolvedValue(null);
    expect((await post('')).status).toBe(201);
    expect(await statusOf(stuck)).toEqual({ status: 'failed', error_code: 'STALE' });
  });

  it('une tâche expirée ou échouée est abandonnée, une tâche récente jamais', async () => {
    const recent = await insertGeneration('checking', { jobId: 'j', ageSeconds: 5 });
    const spy = vi.spyOn(jobs, 'getJob').mockResolvedValue({ state: 'failed', output: null });
    expect((await consultant.call('GET', base)).status).toBe(200);
    expect((await statusOf(recent)).status).toBe('checking');
    await admin.query(`update app_generations set updated_at = now() - interval '5 minutes'`);
    expect((await consultant.call('GET', base)).status).toBe(200);
    expect((await statusOf(recent)).status).toBe('failed');
    spy.mockRestore();
  });

  it('sans signe de vie au-delà du seuil, la ligne est abandonnée même sans interroger la file', async () => {
    const old = await insertGeneration('fixing', { jobId: 'j', ageSeconds: 3 * 24 * 3600 });
    const spy = vi.spyOn(jobs, 'getJob');
    expect((await consultant.call('GET', base)).status).toBe(200);
    expect((await statusOf(old)).error_code).toBe('STALE');
    expect(spy).not.toHaveBeenCalled();
  });

  it('cancel : une génération active abandonnée s’annule, une vivante non', async () => {
    const id = await insertGeneration('writing', { jobId: 'j', ageSeconds: 600 });
    const spy = vi.spyOn(jobs, 'getJob').mockResolvedValue({ state: 'active', output: null });
    expect((await post(`/${id}/cancel`)).status).toBe(409);
    spy.mockResolvedValue(null);
    const res = await post(`/${id}/cancel`);
    expect(res.status).toBe(201);
    expect((res.body as GenerationDto).status).toBe('cancelled');
  });
});

describe('concurrence (défauts 2 et 3)', () => {
  it('approve : deux appels simultanés, un seul passe, un seul job', async () => {
    const id = await insertGeneration('plan_ready');
    await insertTask(id, 1, 'T01', 'write', 'pending');
    const send = vi.spyOn(jobs, 'send').mockResolvedValue('job-a');
    const results = await Promise.all([post(`/${id}/approve`), post(`/${id}/approve`)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('approve et cancel simultanés : un seul gagne, l’état final est cohérent', async () => {
    const id = await insertGeneration('plan_ready');
    await insertTask(id, 1, 'T01', 'write', 'pending');
    const send = vi.spyOn(jobs, 'send').mockResolvedValue('job-b');
    const [approve, cancel] = await Promise.all([post(`/${id}/approve`), post(`/${id}/cancel`)]);
    expect([approve.status, cancel.status].sort()).toEqual([201, 409]);
    const { status } = await statusOf(id);
    expect(status).toBe(approve.status === 201 ? 'writing' : 'cancelled');
    expect(send).toHaveBeenCalledTimes(approve.status === 201 ? 1 : 0);
  });

  it('resume : une même source ne se relance qu’une fois', async () => {
    const id = await insertGeneration('paused_budget');
    await insertTask(id, 1, 'T01', 'write', 'done');
    vi.spyOn(jobs, 'send').mockResolvedValue('job-c');
    const results = await Promise.all([
      post(`/${id}/resume`, { capEur: 5 }),
      post(`/${id}/resume`, { capEur: 5 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const { rows } = await admin.query('select 1 from app_generations where resumes_id = $1', [id]);
    expect(rows).toHaveLength(1);
    // Même sans course : la source déjà relancée reste refusée, même si la suite est terminée.
    await admin.query(`update app_generations set status = 'cancelled' where resumes_id = $1`, [
      id,
    ]);
    expect((await post(`/${id}/resume`, { capEur: 5 })).status).toBe(409);
  });
});

describe('reprise : tâches copiées (défaut 7)', () => {
  it('ne copie que les écritures et les corrections terminées', async () => {
    const id = await insertGeneration('failed');
    await insertTask(id, 1, 'T01', 'write', 'done');
    await insertTask(id, 2, 'T02', 'write', 'failed');
    await insertTask(id, 3, 'F01', 'fix', 'done');
    await insertTask(id, 4, 'F02', 'fix', 'failed');
    await insertTask(id, 5, 'F03', 'fix', 'pending');
    vi.spyOn(jobs, 'send').mockResolvedValue('job-d');
    const res = await post(`/${id}/resume`, { capEur: 5 });
    expect(res.status).toBe(201);
    const { rows } = await admin.query<{ key: string; status: string }>(
      'select key, status from app_generation_tasks where generation_id = $1 order by seq',
      [(res.body as GenerationDto).id],
    );
    expect(rows).toEqual([
      { key: 'T01', status: 'done' },
      { key: 'T02', status: 'pending' },
      { key: 'F01', status: 'done' },
    ]);
  });
});
