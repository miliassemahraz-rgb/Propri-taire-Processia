import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FakeScenario, FileChange } from '@processia/ai';
import { pilotCodeScenarios } from '@processia/appgen';
import { loadEnv } from '@processia/config/env';
import type {
  GenerationDetailDto,
  GenerationDiffDto,
  GenerationDto,
  GenerationOverviewDto,
  RecetteGateDto,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiProviderRegistry } from '../ai/ai-provider.registry.js';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TestClient } from '../testing/http-client.js';
import { seedAppModelForGeneration } from '../testing/seed-app-model.js';

// Intégration WP-34 : exige `pnpm services:up`. Génération du pilote (fournisseur factice, contrôles
// simulés), puis relecture IA, vue des différences, approbation et demande de correction du
// consultant. Sans approbation de la dernière révision relue, la recette est impossible.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}/application/generations`;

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
    const res = await consultant.call('GET', `${base}/${id}`);
    const generation = res.body as GenerationDetailDto;
    if (res.status === 200 && statuses.includes(generation.status)) return generation;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Génération ${id} : état attendu ${statuses.join('|')} non atteint.`);
}

const recette = async (id: string): Promise<RecetteGateDto> =>
  (await consultant.call('GET', `${base}/${id}/recette`)).body as RecetteGateDto;

describe('contrôles, relecture IA et relecture du consultant (WP-34)', () => {
  let generationId = '';

  it('génération terminée : contrôles de Processia, relecture IA séparée, différence', async () => {
    const started = await consultant.call('POST', base, {});
    generationId = (started.body as GenerationDto).id;
    await waitFor(generationId, ['plan_ready']);
    await consultant.call('POST', `${base}/${generationId}/approve`, {});
    const done = await waitFor(generationId, ['completed', 'failed', 'paused_budget']);
    expect(done.status, done.errorCode ?? '').toBe('completed');

    // Chaque catégorie de la spécification 3.2 figure au dernier passage.
    const categories = done.checks.at(-1)?.steps.map((s) => s.category) ?? [];
    expect(categories).toEqual(
      expect.arrayContaining([
        'install',
        'typecheck',
        'lint',
        'tests',
        'build',
        'security',
        'control_files',
        'dependencies',
        'secrets',
        'access_control',
        'conformity',
      ]),
    );
    expect(done.checks.at(-1)?.findings).toEqual([]);

    expect(done.review?.verdict).toBe('concerns');
    expect(done.review?.findings.map((f) => f.severity)).toEqual(['medium', 'info']);
    expect(done.review?.blockingFindings).toBe(0);
    expect(done.status).toBe('completed');

    const diff = (await consultant.call('GET', `${base}/${generationId}/diff`))
      .body as GenerationDiffDto;
    expect(diff.files.map((f) => f.path)).toContain(
      'apps/api/src/dossier-clients/dossier-clients.controller.ts',
    );
    expect(diff.files.every((f) => !f.path.startsWith('checks/'))).toBe(true);
    expect(diff.additions).toBeGreaterThan(50);
    const controller = diff.files.find((f) => f.path.endsWith('dossier-clients.controller.ts'));
    expect(controller?.status).toBe('added');
    expect(controller?.patch).toContain("+@Controller('dossier-clients')");
  }, 120_000);

  it('sans approbation, la recette est impossible', async () => {
    expect(await recette(generationId)).toEqual({
      allowed: false,
      reason: 'NOT_APPROVED',
      revision: null,
    });
    const detail = (await consultant.call('GET', `${base}/${generationId}`))
      .body as GenerationDetailDto;
    expect(detail.recette.allowed).toBe(false);
    expect(detail.decisions).toEqual([]);
  });

  it('le validateur ne lit ni la différence ni ne décide ; le consultant approuve', async () => {
    for (const path of ['diff', 'recette']) {
      expect((await validator.call('GET', `${base}/${generationId}/${path}`)).status).toBe(403);
    }
    expect((await validator.call('POST', `${base}/${generationId}/approve-code`, {})).status).toBe(
      403,
    );
    const approved = await consultant.call('POST', `${base}/${generationId}/approve-code`, {});
    expect(approved.status).toBe(201);
    const gate = approved.body as RecetteGateDto;
    expect(gate.allowed).toBe(true);
    expect(gate.reason).toBeNull();
    // Idempotent : une seule décision enregistrée.
    await consultant.call('POST', `${base}/${generationId}/approve-code`, {});
    const detail = (await consultant.call('GET', `${base}/${generationId}`))
      .body as GenerationDetailDto;
    expect(detail.decisions.map((d) => d.decision)).toEqual(['approved']);
    expect((await recette(generationId)).allowed).toBe(true);
  });

  it('une demande de correction crée une nouvelle révision relue : l’approbation précédente ne vaut plus', async () => {
    const empty = await consultant.call('POST', `${base}/${generationId}/request-correction`, {
      message: '   ',
    });
    expect(empty.status).toBe(400);
    const before = (await consultant.call('GET', `${base}/${generationId}`))
      .body as GenerationDetailDto;
    const requested = await consultant.call('POST', `${base}/${generationId}/request-correction`, {
      message: 'Documente le contrôleur des dossiers clients.',
    });
    expect(requested.status).toBe(201);
    // Une correction à la fois, et seulement sur un code terminé.
    expect(
      (
        await consultant.call('POST', `${base}/${generationId}/request-correction`, {
          message: 'Encore',
        })
      ).status,
    ).toBe(409);
    const after = await waitFor(generationId, ['completed', 'failed', 'paused_budget']);
    expect(after.status, after.errorCode ?? '').toBe('completed');
    expect(after.tasks.at(-1)?.title).toBe('Correction demandée par le consultant');
    expect(after.review?.revision).not.toBe(before.review?.revision);
    expect(after.recette).toEqual({ allowed: false, reason: 'NOT_APPROVED', revision: null });
    expect(after.decisions.map((d) => d.decision)).toEqual(['approved', 'correction_requested']);
    expect(after.decisions[1]?.message).toBe('Documente le contrôleur des dossiers clients.');
    const diff = (await consultant.call('GET', `${base}/${generationId}/diff`))
      .body as GenerationDiffDto;
    expect(
      diff.files.find((f) => f.path.endsWith('dossier-clients.controller.ts'))?.patch,
    ).toContain('/** Dossiers clients');
  }, 120_000);

  it('un constat critique ou haut doit être lu avant l’approbation', async () => {
    app.get(AiProviderRegistry).registerFakeScenario('code.review', () => ({
      summary: 'Une route expose des données.',
      verdict: 'blocking',
      findings: [
        {
          severity: 'high',
          category: 'tenant_isolation',
          title: 'Liste sans filtre de portée',
          detail: 'Les dossiers de tous les clients sont renvoyés.',
          recommendation: 'Filtrer sur les affectations.',
        },
      ],
    }));
    await consultant.call('POST', `${base}/${generationId}/request-correction`, {
      message: 'Revois la portée.',
    });
    const done = await waitFor(generationId, ['completed', 'failed', 'paused_budget']);
    expect(done.status, done.errorCode ?? '').toBe('completed');
    expect(done.review?.blockingFindings).toBe(1);
    const refused = await consultant.call('POST', `${base}/${generationId}/approve-code`, {});
    expect(refused.status).toBe(409);
    expect((refused.body as { details?: unknown }).details).toMatchObject({
      reason: 'FINDINGS_NOT_ACKNOWLEDGED',
    });
    expect((await recette(generationId)).allowed).toBe(false);
    const ok = await consultant.call('POST', `${base}/${generationId}/approve-code`, {
      acknowledgeFindings: true,
    });
    expect(ok.status).toBe(201);
    expect((ok.body as RecetteGateDto).allowed).toBe(true);
    const detail = (await consultant.call('GET', `${base}/${generationId}`))
      .body as GenerationDetailDto;
    expect(detail.decisions.at(-1)?.acknowledgedFindings).toBe(true);
  }, 120_000);

  // ------------------------------------------------------------------ après relecture de WP-34

  /** Correction du consultant : modifications posées par le test (rien par défaut), pilote sinon. */
  let consultantChanges: FileChange[] = [];
  const registerConsultantFix = (): void => {
    const base = pilotCodeScenarios()['code.fix'] as FakeScenario;
    app.get(AiProviderRegistry).registerFakeScenario('code.fix', (req) => {
      const text = (req as { messages: { content: string }[] }).messages.at(-1)?.content ?? '';
      if (text.includes('"command": "consultant"')) {
        return { summary: 'Correction.', changes: consultantChanges, missingDependencies: [] };
      }
      return base(req);
    });
  };

  const overview = async (): Promise<GenerationOverviewDto> =>
    (await consultant.call('GET', base)).body as GenerationOverviewDto;

  it('une correction sans effet échoue sans effacer la version générée ni garder l’approbation', async () => {
    registerConsultantFix();
    consultantChanges = [];
    const before = await overview();
    expect(before.generatedVersion).toBeGreaterThan(0);
    const requested = await consultant.call('POST', `${base}/${generationId}/request-correction`, {
      message: 'Ne change rien.',
    });
    expect(requested.status).toBe(201);
    const done = await waitFor(generationId, ['completed', 'failed', 'paused_budget']);
    expect(done.status).toBe('failed');
    expect(done.errorCode).toBe('CORRECTION_NO_CHANGE');
    expect(done.recette.allowed).toBe(false);
    // La ligne n'est plus `completed`, mais la version reste générée : base des générations suivantes.
    const after = await overview();
    expect(after.generatedVersion).toBe(before.generatedVersion);
    expect(after.estimate).toBeNull();
  }, 120_000);

  it('une correction en pause est rejouée à la relance (phase correct), pas perdue', async () => {
    // La ligne en échec est ramenée à une pause du plafond survenue avant la correction.
    const [{ id: approvalId }] = (
      await admin.query<{ id: string }>(
        `select id from app_generation_approvals where generation_id = $1 and decision = 'correction_requested' order by created_at desc, id desc limit 1`,
        [generationId],
      )
    ).rows as [{ id: string }];
    await admin.query(
      `update app_generations set status = 'paused_budget', error_code = null, correction_id = $2 where id = $1`,
      [generationId, approvalId],
    );
    consultantChanges = [
      { op: 'write', path: 'docs/note-de-correction.md', content: '# Correction du consultant\n' },
    ];
    const resumed = await consultant.call('POST', `${base}/${generationId}/resume`, {});
    expect(resumed.status).toBe(201);
    const second = resumed.body as GenerationDto;
    const done = await waitFor(second.id, ['completed', 'failed', 'paused_budget']);
    expect(done.status, done.errorCode ?? '').toBe('completed');
    const correction = done.tasks.find((t) => t.title === 'Correction demandée par le consultant');
    expect(correction?.status).toBe('done');
    expect(correction?.commit).not.toBeNull();
    const diff = (await consultant.call('GET', `${base}/${second.id}/diff`))
      .body as GenerationDiffDto;
    expect(diff.files.map((f) => f.path)).toContain('docs/note-de-correction.md');
    // La demande est appliquée : une nouvelle relance ne la rejoue plus.
    const [row] = (
      await admin.query<{ correction_id: string | null; completed_at: Date | null }>(
        `select correction_id, completed_at from app_generations where id = $1`,
        [second.id],
      )
    ).rows;
    expect(row?.correction_id).toBeNull();
    expect(row?.completed_at).not.toBeNull();
    // Les tours de contrôle ne se mêlent pas : numérotation continue, sans doublon.
    const rounds = done.checks.map((c) => c.round);
    expect(rounds).toEqual(rounds.map((_, i) => i + 1));
  }, 120_000);
});
