import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  AppCascadeDto,
  AppDecisionResult,
  AppDesignDto,
  AppDialogueDto,
  AppVersionDto,
  ApplyAppProposalResult,
  RunDto,
  SendAppMessageResult,
  StartAppProposalResult,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import type { AppElement } from '@processia/model';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { TestClient } from '../testing/http-client.js';
import { buildPilotToBe } from '../testing/pilot-tobe.js';

// Intégration WP-29 : exige `pnpm services:up`. Conception de l'application sur HTTP, fournisseur
// IA factice : proposition en hypothèses, décisions, dialogue (aperçu, appliquer), historique.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}/application`;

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
  const env = loadEnv({
    ...process.env,
    DATABASE_APP_URL: urls.app,
    DATABASE_OWNER_URL: urls.owner,
    AI_PROVIDER_OVERRIDE: 'fake',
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
}, 60_000);

afterAll(async () => {
  await app.close();
  await admin.end();
});

async function overview(): Promise<AppDesignDto> {
  const res = await consultant.call('GET', base);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as AppDesignDto;
}

async function waitRun(runId: string): Promise<RunDto> {
  for (let i = 0; i < 1200; i += 1) {
    const res = await consultant.call('GET', `/missions/${MISSION}/runs/${runId}`);
    const run = res.body as RunDto;
    if (res.status === 200 && (run.status === 'succeeded' || run.status === 'failed')) return run;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Exécution non terminée.');
}

const elementsOf = (dto: AppDesignDto): AppElement[] => Object.values(dto.model?.elements ?? {});
const find = (dto: AppDesignDto, kind: string, label: string): AppElement =>
  elementsOf(dto).find((e) => e.kind === kind && e.label === label) as AppElement;

describe('WP-29 : conception de l’application', () => {
  it('route verrouillée avant la phase application : 409 PHASE_LOCKED ; 403 pour le validateur', async () => {
    for (const path of [base, `${base}/dialogue`, `${base}/history`]) {
      const res = await consultant.call('GET', path);
      expect(res.status, path).toBe(409);
      expect((res.body as { code: string }).code).toBe('PHASE_LOCKED');
    }
    expect((await consultant.call('POST', `${base}/runs`, {})).status).toBe(409);
    expect((await validator.call('GET', base)).status).toBe(403);
  });

  it('prépare le TO-BE clos du pilote et ouvre la phase application', async () => {
    const toBe = await buildPilotToBe();
    const snapshot = { ...toBe, missionId: MISSION };
    await admin.query(
      `insert into model_versions (mission_id, version, snapshot, cause) values ($1, $2, $3, 'to_be_composition')`,
      [MISSION, toBe.version, JSON.stringify(snapshot)],
    );
    await admin.query(
      `update missions set head_version = $2, phase = 'application' where id = $1`,
      [MISSION, toBe.version],
    );
    const dto = await overview();
    expect(dto.headVersion).toBe(0);
    expect(dto.model).toBeNull();
    expect(dto.scope).toEqual(['P03', 'P04', 'P05', 'P06', 'P10']);
    expect(dto.currentToBeVersion).toBe(toBe.version);
  }, 120_000);

  it('critère : un modèle cohérent est proposé en hypothèses (fournisseur factice)', async () => {
    expect((await validator.call('POST', `${base}/runs`, {})).status).toBe(403);
    const started = await consultant.call('POST', `${base}/runs`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const run = await waitRun((started.body as StartAppProposalResult).runId);
    expect(run.status, run.error ?? '').toBe('succeeded');
    const dto = await overview();
    expect(dto.headVersion).toBe(1);
    const elements = elementsOf(dto);
    expect(elements.length).toBeGreaterThan(80);
    for (const e of elements) {
      expect(e.status.value).toBe('hypothesis');
      expect(e.provenance.author.type).toBe('ai');
    }
    expect(dto.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(Object.keys(dto.toBeRefs).length).toBeGreaterThan(10);
    expect(dto.lastRun?.status).toBe('succeeded');
    expect(dto.lastRun?.skipped).toEqual([]);
    // Une seconde proposition est refusée : le modèle existe.
    const again = await consultant.call('POST', `${base}/runs`, {});
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('APP_ALREADY_PROPOSED');
  }, 120_000);

  it('critère : confirmer, corriger, rejeter (cascade annoncée), jamais deux fois', async () => {
    let dto = await overview();
    const role = find(dto, 'app_role', 'Assistant administratif');
    const accepted = await consultant.call('POST', `${base}/elements/${role.id}/decision`, {
      decision: 'accept',
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect((accepted.body as AppDecisionResult).outcome).toBe('confirmed');
    const twice = await consultant.call('POST', `${base}/elements/${role.id}/decision`, {
      decision: 'accept',
    });
    expect(twice.status).toBe(409);

    const doc = find(dto, 'app_document_type', 'Lettre de relance');
    const corrected = await consultant.call('POST', `${base}/elements/${doc.id}/decision`, {
      decision: 'correct',
      correction: { label: 'Lettre de relance client' },
    });
    expect(corrected.status).toBe(201);

    // Le type de pièce corrigé (donc confirmé) référence l'objet « Relance client » : rejet bloqué.
    const pinned = find(dto, 'app_entity', 'Relance client');
    const blockedCascade = (await consultant.call('GET', `${base}/elements/${pinned.id}/cascade`))
      .body as AppCascadeDto;
    expect(blockedCascade.blockedBy.map((b) => b.id)).toContain(doc.id);
    expect(
      (
        await consultant.call('POST', `${base}/elements/${pinned.id}/decision`, {
          decision: 'reject',
        })
      ).status,
    ).toBe(400);

    const target = find(dto, 'app_entity', 'Écriture à contrôler');
    const cascade = (await consultant.call('GET', `${base}/elements/${target.id}/cascade`))
      .body as AppCascadeDto;
    expect(cascade.cascade.length).toBeGreaterThan(0);
    expect(cascade.blockedBy).toEqual([]);
    const rejected = await consultant.call('POST', `${base}/elements/${target.id}/decision`, {
      decision: 'reject',
      reason: 'Hors périmètre',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(201);
    const result = rejected.body as AppDecisionResult;
    expect(result.rejectedIds).toHaveLength(cascade.cascade.length + 1);
    dto = await overview();
    expect(dto.model?.elements[target.id]).toBeUndefined();
    expect(dto.rejectedCount).toBe(result.rejectedIds.length);
    // Le rôle confirmé n'est pas touché par la cascade.
    expect(dto.model?.elements[role.id]?.status.value).toBe('confirmed');
    // Un élément confirmé qui référence l'élément visé bloque le rejet.
    const blocked = find(dto, 'app_entity', 'Client du cabinet');
    const confirmedScreen = elementsOf(dto).find(
      (e) => e.kind === 'app_screen' && e.entityId === blocked.id,
    ) as AppElement;
    await consultant.call('POST', `${base}/elements/${confirmedScreen.id}/decision`, {
      decision: 'accept',
    });
    const refused = await consultant.call('POST', `${base}/elements/${blocked.id}/decision`, {
      decision: 'reject',
    });
    expect(refused.status).toBe(400);
  });

  it('critère : une modification par dialogue crée une version, rien sans « Appliquer »', async () => {
    const before = await overview();
    const said = await consultant.call('POST', `${base}/dialogue/messages`, {
      text: 'Ajoute un champ « Numéro de TVA » à l’objet « Client du cabinet »',
    });
    expect(said.status, JSON.stringify(said.body)).toBe(201);
    const { proposal } = said.body as SendAppMessageResult;
    expect(proposal?.status).toBe('pending');
    expect(proposal?.diff?.modified.length).toBe(1);
    expect((await overview()).headVersion).toBe(before.headVersion);

    const applied = await consultant.call('POST', `${base}/proposals/${proposal?.id}/apply`, {});
    expect(applied.status, JSON.stringify(applied.body)).toBe(201);
    expect((applied.body as ApplyAppProposalResult).version).toBe(before.headVersion + 1);
    const after = await overview();
    const entity = find(after, 'app_entity', 'Client du cabinet') as AppElement & {
      fields: { key: string }[];
    };
    expect(entity.fields.some((f) => f.key === 'numero_de_tva')).toBe(true);
    const history = (await consultant.call('GET', `${base}/history`)).body as AppVersionDto[];
    expect(history[0]?.cause).toBe('dialogue_edit');
    const thread = (await consultant.call('GET', `${base}/dialogue`)).body as AppDialogueDto;
    expect(thread.proposals.find((p) => p.id === proposal?.id)?.status).toBe('applied');
    // Appliquer deux fois : refusé.
    expect(
      (await consultant.call('POST', `${base}/proposals/${proposal?.id}/apply`, {})).status,
    ).toBe(409);
  });

  it('abandonner une proposition ne change rien ; une question ne crée pas de proposition', async () => {
    const before = await overview();
    const said = (
      await consultant.call('POST', `${base}/dialogue/messages`, {
        text: 'Retire le champ « Téléphone » de l’objet « Client du cabinet »',
      })
    ).body as SendAppMessageResult;
    const discarded = await consultant.call(
      'POST',
      `${base}/proposals/${said.proposal?.id}/discard`,
      {},
    );
    expect(discarded.status).toBe(201);
    expect(
      (await consultant.call('POST', `${base}/proposals/${said.proposal?.id}/apply`, {})).status,
    ).toBe(409);
    const question = (
      await consultant.call('POST', `${base}/dialogue/messages`, { text: 'Fais quelque chose' })
    ).body as SendAppMessageResult;
    expect(question.proposal).toBeNull();
    expect(question.messages[1]?.role).toBe('assistant');
    expect((await overview()).headVersion).toBe(before.headVersion);
  });

  it('une proposition devenue inapplicable est périmée puis régénérée', async () => {
    const dto = await overview();
    const said = (
      await consultant.call('POST', `${base}/dialogue/messages`, {
        text: 'Retire le champ « Téléphone » de l’objet « Client du cabinet »',
      })
    ).body as SendAppMessageResult;
    // Un autre consultant modifie le même objet entre-temps.
    const entity = find(dto, 'app_entity', 'Client du cabinet');
    const other = await consultant.call('POST', `${base}/elements/${entity.id}/decision`, {
      decision: 'correct',
      correction: { label: 'Client du cabinet (fiche)' },
    });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    const stale = await consultant.call('POST', `${base}/proposals/${said.proposal?.id}/apply`, {});
    expect(stale.status).toBe(409);
    const thread = (await consultant.call('GET', `${base}/dialogue`)).body as AppDialogueDto;
    expect(thread.proposals.find((p) => p.id === said.proposal?.id)?.status).toBe('stale');
    const regenerated = await consultant.call(
      'POST',
      `${base}/dialogue/proposals/${said.proposal?.id}/regenerate`,
      {},
    );
    expect(regenerated.status).toBe(201);
    expect((regenerated.body as SendAppMessageResult).proposal?.status).toBe('pending');
  });

  it('historique et retour arrière : une nouvelle version, jamais une suppression', async () => {
    const history = (await consultant.call('GET', `${base}/history`)).body as AppVersionDto[];
    const headVersion = history[0]?.version ?? 0;
    expect(headVersion).toBeGreaterThan(3);
    const rolled = await consultant.call('POST', `${base}/rollback`, { toVersion: 1 });
    expect(rolled.status, JSON.stringify(rolled.body)).toBe(201);
    const after = await overview();
    expect(after.headVersion).toBe(headVersion + 1);
    expect(after.model?.elements).toBeDefined();
    expect(elementsOf(after).every((e) => e.status.value === 'hypothesis')).toBe(true);
    const next = (await consultant.call('GET', `${base}/history`)).body as AppVersionDto[];
    expect(next[0]?.cause).toBe('rollback');
    expect(next.length).toBe(history.length + 1);
  });
});
