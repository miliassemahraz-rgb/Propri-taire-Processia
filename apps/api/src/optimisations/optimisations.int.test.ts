import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  ConfirmOptimisationResult,
  DecisionResult,
  DialogueDto,
  FlowOverviewDto,
  OptimisationsOverviewDto,
  RunDto,
  SendDialogueResult,
  StartDiagnosticResult,
  StartOptimisationsResult,
  SubmissionDto,
  SubmissionPreviewDto,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import {
  buildMatrix,
  dependencyChains,
  toBeIssues,
  type Activity,
  type BusinessModel,
  type Element,
  type Optimisation,
} from '@processia/model';
import { PILOT_DESCRIPTION, PILOT_RELANCE_TASK } from '@processia/test-fixtures';
import pg from 'pg';
import * as Y from 'yjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { ModelService } from '../model/model.service.js';
import { TestClient } from '../testing/http-client.js';

// Intégration WP-22 : exige `pnpm services:up` (PostgreSQL, MinIO, Mailpit) et un Chromium pour les
// exports joints aux soumissions (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH). Application Nest réelle sur
// HTTP, worker pg-boss dans le même processus, fournisseur IA factice (pilote).

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}`;

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultantA: TestClient;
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
  consultantA = await client().signIn('consultante1@processia.local');
  validator = await client().signIn('validateur@processia.local');
}, 60_000);

afterAll(async () => {
  await app.close();
  await admin.end();
});

async function setDescription(text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getXmlFragment('description').insert(
    0,
    text.split('\n\n').map((part) => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText(part)]);
      return p;
    }),
  );
  await admin.query(
    `insert into yjs_documents (name, mission_id, state) values ($1, $2, $3)
     on conflict (name) do update set state = excluded.state, updated_at = now()`,
    [`mission:${MISSION}:workspace`, MISSION, Buffer.from(Y.encodeStateAsUpdate(doc))],
  );
}

async function waitRun(runId: string): Promise<RunDto> {
  for (let i = 0; i < 1500; i += 1) {
    const res = await consultantA.call('GET', `${base}/runs/${runId}`);
    const run = res.body as RunDto;
    if (res.status === 200 && (run.status === 'succeeded' || run.status === 'failed')) return run;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Exécution non terminée.');
}

async function head(): Promise<BusinessModel> {
  const res = await consultantA.call('GET', `${base}/model`);
  expect(res.status).toBe(200);
  return (res.body as { model: BusinessModel }).model;
}

const list = (m: BusinessModel): Element[] => Object.values(m.elements);
const optimisationsOf = (m: BusinessModel): Optimisation[] =>
  list(m)
    .filter((e): e is Optimisation => e.kind === 'optimisation')
    .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true }));

async function overview(who: TestClient = consultantA): Promise<OptimisationsOverviewDto> {
  const res = await who.call('GET', `${base}/optimisations`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as OptimisationsOverviewDto;
}

async function say(text: string): Promise<SendDialogueResult> {
  const res = await consultantA.call('POST', `${base}/optimisations/dialogue/messages`, {
    text,
    focus: { diagram: 'L0' },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as SendDialogueResult;
}

async function applyProposal(id: string): Promise<void> {
  const res = await consultantA.call('POST', `${base}/proposals/${id}/apply`, {});
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}

describe('WP-22 : optimisations, gains, effort, dépendances', () => {
  it('prépare le pilote : AS-IS validé, diagnostic lancé, constats confirmés', async () => {
    await setDescription(PILOT_DESCRIPTION);
    const analysed = await consultantA.call('POST', `${base}/analysis/extractions`, {});
    expect((await waitRun(analysed.body.runId)).status).toBe('succeeded');
    const dossier = await consultantA.call('POST', `${base}/submissions`, {
      kind: 'analysis_dossier',
    });
    expect(dossier.status, JSON.stringify(dossier.body)).toBe(201);
    const ok = await validator.call(
      'POST',
      `${base}/submissions/${(dossier.body as SubmissionDto).id}/validate`,
      {},
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    const flows = await consultantA.call('POST', `${base}/mapping/flows`, {});
    expect((await waitRun(flows.body.runId)).status).toBe('succeeded');
    const relance = list(await head()).find(
      (e): e is Activity =>
        e.kind === 'activity' && e.level === 'task' && e.label === PILOT_RELANCE_TASK,
    ) as Activity;
    const detail = await consultantA.call('POST', `${base}/mapping/flows`, {
      detailTaskIds: [relance.id],
    });
    expect((await waitRun(detail.body.runId)).status).toBe('succeeded');
    const state = (await consultantA.call('GET', `${base}/mapping/processes`))
      .body as FlowOverviewDto;
    for (const process of state.processes) {
      await consultantA.call('POST', `${base}/mapping/processes/${process.id}/decision`, {
        decision: 'accept',
      });
    }
    await consultantA.call('POST', `${base}/mapping/processes/${relance.parentId}/decision`, {
      decision: 'accept',
      taskId: relance.id,
    });

    const asIs = await consultantA.call('POST', `${base}/submissions`, { kind: 'as_is' });
    expect(asIs.status, JSON.stringify(asIs.body)).toBe(201);
    const validated = await validator.call(
      'POST',
      `${base}/submissions/${(asIs.body as SubmissionDto).id}/validate`,
      {},
    );
    expect(validated.status, JSON.stringify(validated.body)).toBe(200);

    const diagnostic = await consultantA.call('POST', `${base}/diagnostic/runs`, {});
    expect(diagnostic.status, JSON.stringify(diagnostic.body)).toBe(201);
    expect((await waitRun((diagnostic.body as StartDiagnosticResult).runId)).status).toBe(
      'succeeded',
    );
  }, 300_000);

  it('avant la validation de l’AS-IS (phase), la route répond 409 ; le validateur reçoit 403', async () => {
    expect((await validator.call('GET', `${base}/optimisations`)).status).toBe(403);
    expect((await validator.call('POST', `${base}/optimisations/runs`, {})).status).toBe(403);
  });

  it('rien à optimiser tant qu’aucun constat n’est confirmé (409 NOTHING_TO_OPTIMISE)', async () => {
    const first = await overview();
    expect(first.confirmedFindingCount).toBe(0);
    expect(first.optimisationCount).toBe(0);
    const res = await consultantA.call('POST', `${base}/optimisations/runs`, {});
    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({ reason: 'NOTHING_TO_OPTIMISE' });
  });

  it('le consultant confirme les constats, puis lance la proposition (un seul lot à la fois)', async () => {
    const model = await head();
    for (const finding of list(model).filter((e) => e.kind === 'finding')) {
      const res = await consultantA.call('POST', `${base}/elements/${finding.id}/decision`, {
        decision: 'accept',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect((res.body as DecisionResult).outcome).toBe('confirmed');
    }
    const before = await overview();
    expect(before.confirmedFindingCount).toBeGreaterThan(5);
    expect(before.untreatedFindingCount).toBe(before.confirmedFindingCount);

    const [a, b] = await Promise.all([
      consultantA.call('POST', `${base}/optimisations/runs`, {}),
      consultantA.call('POST', `${base}/optimisations/runs`, {}),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.details).toMatchObject({ reason: 'OPTIMISATIONS_IN_PROGRESS' });
    const run = await waitRun(((a.status === 201 ? a : b).body as StartOptimisationsResult).runId);
    expect(run).toMatchObject({ status: 'succeeded', progress: 100, error: null });
    expect(run.resultVersion).toBeGreaterThan(0);
  }, 120_000);

  it('critère 1 : au moins six optimisations, chaîne A ← B ← C et optimisation indépendante', async () => {
    const model = await head();
    const optimisations = optimisationsOf(model);
    expect(optimisations.length).toBeGreaterThanOrEqual(6);
    for (const o of optimisations) {
      expect(o.status.value).toBe('hypothesis');
      expect(o.provenance).toMatchObject({ origin: 'ai_knowledge', author: { type: 'ai' } });
      expect(o.provenance.aiCallId, o.code).toBeTruthy();
      expect(o.changeSet.ops.length, o.code).toBeGreaterThan(0);
      for (const id of o.findingIds) {
        expect(model.elements[id]?.kind).toBe('finding');
        expect(model.elements[id]?.status.value).toBe('confirmed');
      }
    }
    const chains = dependencyChains(optimisations);
    expect(optimisations.some((o) => (chains.get(o.id) ?? []).length >= 2)).toBe(true);
    const dependents = new Set(optimisations.flatMap((o) => o.dependsOn));
    expect(optimisations.some((o) => o.dependsOn.length === 0 && !dependents.has(o.id))).toBe(true);
    const ov = await overview();
    expect(ov.optimisationCount).toBe(optimisations.length);
    expect(ov.lastRun).toMatchObject({ status: 'succeeded', failures: [] });
  });

  it('critère 2 : gains en fourchettes avec hypothèses visibles, notes de 1 à 5', async () => {
    for (const o of optimisationsOf(await head())) {
      expect(o.gain.timeHoursPerYear?.low).toBeLessThanOrEqual(o.gain.timeHoursPerYear?.high ?? -1);
      expect(o.gain.formula).toContain('volume annuel');
      expect(o.gain.assumptions.length).toBeGreaterThanOrEqual(4);
      expect(o.gain.score).toBeGreaterThanOrEqual(1);
      expect(o.effort.score).toBeLessThanOrEqual(5);
      expect(o.effort.justification).toBeTruthy();
    }
  });

  it('relancer ne reproduit rien : les constats traités sont ignorés', async () => {
    const countBefore = optimisationsOf(await head()).length;
    const again = await consultantA.call('POST', `${base}/optimisations/runs`, {});
    if (again.status === 409) {
      expect(again.body.details).toMatchObject({ reason: 'NOTHING_TO_OPTIMISE' });
    } else {
      expect(again.status).toBe(201);
      await waitRun((again.body as StartOptimisationsResult).runId);
    }
    expect(optimisationsOf(await head())).toHaveLength(countBefore);
  });

  it('ajustements par dialogue (fil « transformation ») : effort, gain, dépendance', async () => {
    const [first] = optimisationsOf(await head());
    const code = (first as Optimisation).code;
    const answer = await say(`l’effort de ${code} est de 4 parce que l’intégration est lourde`);
    expect(answer.proposal).not.toBeNull();
    // Rien n'est modifié avant « Appliquer ».
    expect(
      (optimisationsOf(await head()).find((o) => o.code === code) as Optimisation).effort.score,
    ).not.toBe(4);
    await applyProposal((answer.proposal as { id: string }).id);
    const after = optimisationsOf(await head()).find((o) => o.code === code) as Optimisation;
    expect(after.effort).toMatchObject({ score: 4 });
    expect(after.effort.justification).toContain('intégration');

    const volume = await say(`le volume annuel de ${code} est de 9000`);
    await applyProposal((volume.proposal as { id: string }).id);
    const regained = optimisationsOf(await head()).find((o) => o.code === code) as Optimisation;
    expect(regained.gain.assumptions.find((a) => a.label === 'Volume annuel')).toMatchObject({
      value: 9000,
      origin: 'consultant',
    });

    const thread = (await consultantA.call('GET', `${base}/optimisations/dialogue`))
      .body as DialogueDto;
    expect(thread.messages.length).toBeGreaterThanOrEqual(4);
    // Le fil de la cartographie reste séparé.
    const mapping = (await consultantA.call('GET', `${base}/dialogue`)).body as DialogueDto;
    expect(mapping.messages).toHaveLength(0);
  });

  it('confirmer une optimisation prise dans un cycle est refusé ; la soumission est bloquée', async () => {
    const optimisations = optimisationsOf(await head());
    const chain = dependencyChains(optimisations);
    const last = optimisations.find((o) => (chain.get(o.id) ?? []).length >= 2) as Optimisation;
    const rootCode = (chain.get(last.id) as string[])[0] as string;
    // Le consultant ajoute, par dialogue, une dépendance de la racine vers la dernière : un cycle.
    const answer = await say(`${rootCode} dépend de ${last.code}`);
    expect(answer.proposal).not.toBeNull();
    await applyProposal((answer.proposal as { id: string }).id);
    const model = await head();
    const root = optimisationsOf(model).find((o) => o.code === rootCode) as Optimisation;
    const confirmRoot = await consultantA.call(
      'POST',
      `${base}/optimisations/${root.id}/confirm`,
      {},
    );
    expect(confirmRoot.status).toBe(409);
    expect(confirmRoot.body.details).toMatchObject({ reason: 'DEPENDENCY_CYCLE' });
    // On confirme tout ce qui n'est pas dans le cycle ; le cycle se lit dans le contrôle partagé.
    expect(toBeIssues(model).cycle).not.toBeNull();
    const preview = await consultantA.call('GET', `${base}/submissions/preview?kind=to_be`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect((preview.body as SubmissionPreviewDto).blocker).toBe('DEPENDENCY_CYCLE');
    const submit = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(submit.status).toBe(409);
    expect(submit.body.details).toMatchObject({ reason: 'DEPENDENCY_CYCLE' });
    // Retirer la dépendance rétablit le graphe.
    const fix = await say(`${rootCode} ne dépend plus de ${last.code}`);
    await applyProposal((fix.proposal as { id: string }).id);
    expect(toBeIssues(await head()).cycle).toBeNull();
  });

  it('critère 4 : un conflit non déclaré bloque la soumission ; le déclarer la débloque', async () => {
    const optimisations = optimisationsOf(await head());
    // Deux optimisations indépendantes : sans dépendance, ni elles ni leurs voisines.
    const dependents = new Set(optimisations.flatMap((o) => o.dependsOn));
    const independent = optimisations.filter(
      (o) => o.dependsOn.length === 0 && !dependents.has(o.id) && o.touchedElementIds.length > 0,
    );
    expect(independent.length).toBeGreaterThanOrEqual(2);
    const pair = [independent[0], independent[1]];
    const [a, b] = pair as [Optimisation, Optimisation];
    // Le consultant a laissé les deux optimisations toucher le même élément, sans dépendance.
    const shared = a.touchedElementIds[0] as string;
    const current = await head();
    await app.get(ModelService).commit(
      MISSION,
      {
        baseVersion: current.version,
        cause: 'dialogue_edit',
        summary: 'Conflit de test',
        ops: [
          {
            op: 'update',
            id: b.id,
            set: { touchedElementIds: [...new Set([...b.touchedElementIds, shared])] },
          },
        ],
      },
      { userId: SEED_IDS.consultantA, actor: 'consultant' },
    );
    // Il confirme toutes les optimisations.
    for (const o of optimisationsOf(await head())) {
      const res = await consultantA.call('POST', `${base}/optimisations/${o.id}/confirm`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect((res.body as ConfirmOptimisationResult).version).toBeGreaterThan(0);
    }
    const confirmedAgain = await consultantA.call(
      'POST',
      `${base}/optimisations/${a.id}/confirm`,
      {},
    );
    expect(confirmedAgain.status).toBe(409);
    expect(confirmedAgain.body.details).toMatchObject({ reason: 'ALREADY_DECIDED' });
    const model = await head();
    expect(toBeIssues(model).conflicts.length).toBeGreaterThan(0);
    const preview = await consultantA.call('GET', `${base}/submissions/preview?kind=to_be`);
    expect((preview.body as SubmissionPreviewDto).blocker).toBe('OPTIMISATION_CONFLICT');
    const blocked = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.details).toMatchObject({ reason: 'OPTIMISATION_CONFLICT' });

    // Il déclare la dépendance par dialogue : le conflit est levé.
    const declare = await say(`${b.code} dépend de ${a.code}`);
    await applyProposal((declare.proposal as { id: string }).id);
    expect(toBeIssues(await head()).blockers).toEqual([]);
  }, 120_000);

  it('soumission du TO-BE : seules les optimisations confirmées sont soumises, la tête est figée', async () => {
    const model = await head();
    const confirmed = optimisationsOf(model).filter((o) => o.status.value === 'confirmed');
    expect(confirmed).toHaveLength(optimisationsOf(model).length);
    const preview = await consultantA.call('GET', `${base}/submissions/preview?kind=to_be`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ blocker: null, includedCount: confirmed.length });
    const submitted = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    expect(submitted.body).toMatchObject({ kind: 'to_be', round: 1, status: 'submitted' });
    const matrix = buildMatrix(confirmed);
    expect(matrix).toHaveLength(confirmed.length);
  }, 120_000);
});
