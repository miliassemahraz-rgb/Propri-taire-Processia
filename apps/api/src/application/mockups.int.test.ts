import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  CommentDto,
  GenerationOverviewDto,
  MockupDocumentDto,
  MockupsOverviewDto,
  RunDto,
  StartMockupsResult,
  SubmissionDto,
  SubmissionMockupDto,
  SubmissionPreviewDto,
  ValidateSubmissionResult,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import { mockupHtmlProblems } from '@processia/exports';
import type { AppModel } from '@processia/model';
import { buildPilotAppModel } from '@processia/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { TestClient } from '../testing/http-client.js';
import { buildPilotToBe } from '../testing/pilot-tobe.js';

// Intégration WP-30 : exige `pnpm services:up`. Maquettes du pilote (fournisseur factice), soumission
// de la conception au validateur (commentaires, refus, nouvelle soumission, validation) et verrou
// de la génération tant que la conception n'est pas validée.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}`;
const mockups = `${base}/application/mockups`;
const generation = `${base}/application/generations`;

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultant: TestClient;
let validator: TestClient;
let manager: TestClient;
const client = () => new TestClient(() => baseUrl);

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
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
  await app.get(JobsService).startConsuming();
  consultant = await client().signIn('consultante1@processia.local');
  validator = await client().signIn('validateur@processia.local');
  manager = await client().signIn('responsable@processia.local');
}, 60_000);

afterAll(async () => {
  await app.close();
  await admin.end();
});

async function waitRun(runId: string): Promise<RunDto> {
  for (let i = 0; i < 1500; i += 1) {
    const res = await consultant.call('GET', `${base}/runs/${runId}`);
    const run = res.body as RunDto;
    if (res.status === 200 && (run.status === 'succeeded' || run.status === 'failed')) return run;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Exécution non terminée.');
}

const overview = async (): Promise<MockupsOverviewDto> => {
  const res = await consultant.call('GET', mockups);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as MockupsOverviewDto;
};

let pilotApp: AppModel;
let round1: SubmissionDto;
let round2: SubmissionDto;

describe('WP-30 : maquettes, validation de la conception, verrou de la génération', () => {
  it('prépare le TO-BE clos du pilote et un modèle de l’application confirmé', async () => {
    const toBe = await buildPilotToBe();
    await admin.query(
      `insert into model_versions (mission_id, version, snapshot, cause) values ($1, $2, $3, 'to_be_composition')`,
      [MISSION, toBe.version, JSON.stringify({ ...toBe, missionId: MISSION })],
    );
    await admin.query(
      `update missions set head_version = $2, phase = 'application' where id = $1`,
      [MISSION, toBe.version],
    );
    pilotApp = { ...buildPilotAppModel(toBe), missionId: MISSION, version: 1 };
    await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [
      MISSION,
    ]);
    await admin.query(
      `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
       values ($1, 1, 0, $2, 'manual_edit', 'Modèle du pilote')`,
      [MISSION, JSON.stringify(pilotApp)],
    );
  }, 180_000);

  it('génération verrouillée : 409 avant la validation, y compris par la phase posée à la main', async () => {
    const locked = await consultant.call('GET', generation);
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('PHASE_LOCKED');
    const manual = await manager.call('PATCH', base, { phase: 'generation' });
    expect(manual.status).toBe(409);
    expect(manual.body.code).toBe('PHASE_LOCKED');
  });

  it('droits : le validateur ne touche pas aux routes de maquettes de l’équipe', async () => {
    expect((await validator.call('GET', mockups)).status).toBe(403);
    expect((await validator.call('POST', `${mockups}/runs`, {})).status).toBe(403);
  });

  it('aucune maquette au départ ; la soumission est bloquée (MOCKUPS_MISSING)', async () => {
    const dto = await overview();
    expect(dto.headVersion).toBe(1);
    expect(dto.screens.length).toBeGreaterThan(5);
    expect(dto.screens.every((s) => s.state === 'missing')).toBe(true);
    expect(dto.validated).toBe(false);
    const preview = await consultant.call('GET', `${base}/submissions/preview?kind=app_design`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect((preview.body as SubmissionPreviewDto).blocker).toBe('MOCKUPS_MISSING');
    const refused = await consultant.call('POST', `${base}/submissions`, { kind: 'app_design' });
    expect(refused.status).toBe(409);
  });

  it('critère : les maquettes des écrans de P03 à P06 et P10 sont produites (fournisseur factice)', async () => {
    const started = await consultant.call('POST', `${mockups}/runs`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const run = await waitRun((started.body as StartMockupsResult).runId);
    expect(run.status, run.error ?? '').toBe('succeeded');
    const dto = await overview();
    expect(dto.screens.every((s) => s.state === 'ready')).toBe(true);
    const origins = new Set(dto.screens.flatMap((s) => s.fromCodes));
    for (const code of ['P03', 'P04', 'P05', 'P06', 'P10']) {
      expect(origins.has(code), code).toBe(true);
    }
    const one = dto.screens[0]!;
    const res = await consultant.call('GET', `${mockups}/${one.screenId}`);
    expect(res.status).toBe(200);
    const doc = res.body as MockupDocumentDto;
    expect(doc.html.toLowerCase()).not.toContain('<script');
    expect(mockupHtmlProblems(doc.html)).toEqual([]);
  }, 120_000);

  it('une seconde génération ne rappelle pas l’IA : les maquettes à jour sont conservées', async () => {
    const before = await admin.query(
      `select count(*)::int as n from ai_calls where pipeline = 'mockup'`,
    );
    const started = await consultant.call('POST', `${mockups}/runs`, {});
    expect(started.status).toBe(201);
    expect((await waitRun((started.body as StartMockupsResult).runId)).status).toBe('succeeded');
    const after = await admin.query(
      `select count(*)::int as n from ai_calls where pipeline = 'mockup'`,
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  }, 60_000);

  it('« Voir » un écran modifié depuis : la dernière maquette est servie, marquée périmée', async () => {
    const screen = (await overview()).screens[0]!;
    const rename = (label: string) =>
      admin.query(
        `update app_model_versions set snapshot = jsonb_set(snapshot, array['elements', $2::text, 'label'], to_jsonb($3::text))
         where mission_id = $1 and version = 1`,
        [MISSION, screen.screenId, label],
      );
    await rename('Écran modifié depuis');
    try {
      const dto = await overview();
      expect(dto.screens.find((s) => s.screenId === screen.screenId)?.state).toBe('outdated');
      const res = await consultant.call('GET', `${mockups}/${screen.screenId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const doc = res.body as MockupDocumentDto;
      expect(doc.outdated).toBe(true);
      expect(doc.html).toContain('<html');
    } finally {
      await rename(screen.label);
    }
    const back = await consultant.call('GET', `${mockups}/${screen.screenId}`);
    expect((back.body as MockupDocumentDto).outdated).toBeUndefined();
  });

  it('soumet la conception : version figée, maquettes jointes', async () => {
    const preview = (await consultant.call('GET', `${base}/submissions/preview?kind=app_design`))
      .body as SubmissionPreviewDto;
    expect(preview.blocker).toBeNull();
    expect(preview.design?.hypothesisCount).toBe(0);
    const res = await consultant.call('POST', `${base}/submissions`, {
      kind: 'app_design',
      comment: 'Maquettes du pilote.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    round1 = res.body as SubmissionDto;
    expect(round1.kind).toBe('app_design');
    expect(round1.modelVersion).toBe(1);
    // La génération reste fermée tant que le validateur n'a pas décidé.
    expect((await consultant.call('GET', generation)).status).toBe(409);
  });

  it('le validateur consulte les maquettes figées et les commente', async () => {
    const list = await validator.call('GET', `${base}/submissions/${round1.id}/mockups`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const screens = list.body as SubmissionMockupDto[];
    expect(screens.length).toBeGreaterThan(5);
    const doc = await validator.call(
      'GET',
      `${base}/submissions/${round1.id}/mockups/${screens[0]!.screenId}`,
    );
    expect(doc.status).toBe(200);
    expect((doc.body as MockupDocumentDto).html).toContain('<html');
    const comment = await validator.call('POST', `${base}/comments`, {
      targetKind: 'element',
      targetId: screens[0]!.screenId,
      submissionId: round1.id,
      body: 'Le bouton principal doit être plus visible.',
    });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    const listed = await consultant.call('GET', `${base}/comments`);
    expect((listed.body as CommentDto[]).some((c) => c.targetId === screens[0]!.screenId)).toBe(
      true,
    );
    // Un élément inconnu de la version figée est refusé.
    const unknown = await validator.call('POST', `${base}/comments`, {
      targetKind: 'element',
      targetId: 'inconnu',
      submissionId: round1.id,
      body: 'Ne doit pas passer.',
    });
    expect(unknown.status).toBe(400);
  });

  it('exports : une soumission de la conception ne produit aucun export', async () => {
    const res = await consultant.call('POST', `${base}/submissions/${round1.id}/exports`, {
      format: 'docx',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(JSON.stringify(res.body)).toContain('EXPORT_UNSUPPORTED');
  });

  it('refus : commentaire obligatoire, réservé au validateur, génération toujours fermée', async () => {
    const path = `${base}/submissions/${round1.id}/refuse`;
    expect((await consultant.call('POST', path, { comment: 'Non.' })).status).toBe(403);
    expect((await validator.call('POST', path, {})).status).toBe(400);
    expect((await validator.call('POST', path, { comment: '   ' })).status).toBe(400);
    const res = await validator.call('POST', path, { comment: 'Revoir le tableau de bord.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as SubmissionDto).status).toBe('refused');
    // Le motif a sa colonne : la note du consultant n'est pas écrasée.
    expect((res.body as SubmissionDto).comment).toBe('Maquettes du pilote.');
    expect((res.body as SubmissionDto).refusalReason).toBe('Revoir le tableau de bord.');
    expect((await consultant.call('GET', generation)).status).toBe(409);
    expect((await validator.call('POST', path, { comment: 'Encore.' })).status).toBe(409);
    expect((await overview()).submission?.status).toBe('refused');
  });

  it('nouvelle soumission après refus, puis validation : les éléments passent à validé', async () => {
    const res = await consultant.call('POST', `${base}/submissions`, { kind: 'app_design' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    round2 = res.body as SubmissionDto;
    expect(round2.round).toBe(2);
    const validated = await validator.call('POST', `${base}/submissions/${round2.id}/validate`, {});
    expect(validated.status, JSON.stringify(validated.body)).toBe(200);
    const result = validated.body as ValidateSubmissionResult;
    expect(result.validatedCount).toBeGreaterThan(80);
    expect(result.phase).toBe('generation');
    const head = await admin.query(
      `select snapshot from app_model_versions where mission_id = $1 order by version desc limit 1`,
      [MISSION],
    );
    const elements = Object.values((head.rows[0].snapshot as AppModel).elements);
    expect(elements.every((e) => e.status.value === 'validated')).toBe(true);
    expect((await overview()).validated).toBe(true);
  });

  it('critère : la génération est ouverte après la validation', async () => {
    const res = await consultant.call('GET', generation);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as GenerationOverviewDto).headVersion).toBeGreaterThan(0);
    const manual = await manager.call('PATCH', base, { phase: 'generation' });
    expect(manual.status).toBe(200);
  });

  it('décisions concurrentes sur une même soumission : une seule l’emporte, sans interblocage', async () => {
    const user = await admin.query(
      `select id from users where email = 'consultante1@processia.local'`,
    );
    for (let i = 0; i < 6; i += 1) {
      const inserted = await admin.query(
        `insert into validation_submissions (mission_id, kind, round, model_version, status, submitted_by)
         values ($1, 'app_design', $2, 1, 'submitted', $3) returning id`,
        [MISSION, 100 + i, user.rows[0].id],
      );
      const path = `${base}/submissions/${inserted.rows[0].id}`;
      const [refused, validated] = await Promise.all([
        validator.call('POST', `${path}/refuse`, { comment: 'Refus concurrent.' }),
        validator.call('POST', `${path}/validate`, {}),
      ]);
      const statuses = [refused.status, validated.status].sort();
      expect(statuses, JSON.stringify([refused.body, validated.body])).toEqual([200, 409]);
      const row = await admin.query(`select status from validation_submissions where id = $1`, [
        inserted.rows[0].id,
      ]);
      expect(row.rows[0].status).toBe(refused.status === 200 ? 'refused' : 'validated');
    }
  }, 60_000);

  it('le consultant retire une soumission de la conception en cours ; elle n’est plus décidable', async () => {
    const user = await admin.query(
      `select id from users where email = 'consultante1@processia.local'`,
    );
    const inserted = await admin.query(
      `insert into validation_submissions (mission_id, kind, round, model_version, status, submitted_by)
       values ($1, 'app_design', 200, 1, 'submitted', $2) returning id`,
      [MISSION, user.rows[0].id],
    );
    const path = `${base}/submissions/${inserted.rows[0].id}`;
    expect((await consultant.call('POST', `${path}/withdraw`, {})).status).toBe(200);
    expect((await consultant.call('POST', `${path}/withdraw`, {})).status).toBe(409);
    expect((await validator.call('POST', `${path}/validate`, {})).status).toBe(404);
  });
});
