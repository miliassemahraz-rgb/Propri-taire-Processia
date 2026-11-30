import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  BpmnDiagramDto,
  CascadePreviewDto,
  CloseToBeResult,
  CommentDto,
  DecideOptimisationResult,
  DecisionResult,
  FlowOverviewDto,
  ProposeAlternativeResult,
  RunDto,
  StartDiagnosticResult,
  StartOptimisationsResult,
  SubmissionDto,
  ToBeReviewDto,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import {
  dependencyChains,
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
import { NotificationsService } from '../notifications/notifications.service.js';
import { TestClient } from '../testing/http-client.js';

// Intégration WP-23 : exige `pnpm services:up` (PostgreSQL, MinIO, Mailpit) et un Chromium pour les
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
let adminC: TestClient;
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
  adminC = await client().signIn('admin@processia.local');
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

let round1: SubmissionDto;
let round2: SubmissionDto;
let chain: { a: Optimisation; b: Optimisation; c: Optimisation };
let leaf: Optimisation;
let alternative: Optimisation;

const review = async (who: TestClient, submission: SubmissionDto): Promise<ToBeReviewDto> => {
  const res = await who.call('GET', `${base}/submissions/${submission.id}/to-be`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ToBeReviewDto;
};
const entry = (r: ToBeReviewDto, o: Optimisation) =>
  r.optimisations.find((x) => x.id === o.id) as ToBeReviewDto['optimisations'][number];
const decide = (
  submission: SubmissionDto,
  o: Optimisation,
  body: Record<string, unknown>,
  who: TestClient = validator,
) =>
  who.call(
    'POST',
    `${base}/submissions/${submission.id}/to-be/optimisations/${o.id}/decision`,
    body,
  );

describe('WP-23 : validation du TO-BE élément par élément', () => {
  it('prépare le pilote : TO-BE soumis (manche 1) avec toutes les optimisations confirmées', async () => {
    await setDescription(PILOT_DESCRIPTION);
    const analysed = await consultantA.call('POST', `${base}/analysis/extractions`, {});
    expect((await waitRun(analysed.body.runId)).status).toBe('succeeded');
    const dossier = await consultantA.call('POST', `${base}/submissions`, {
      kind: 'analysis_dossier',
    });
    expect(
      (
        await validator.call(
          'POST',
          `${base}/submissions/${(dossier.body as SubmissionDto).id}/validate`,
          {},
        )
      ).status,
    ).toBe(200);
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
    expect(
      (
        await validator.call(
          'POST',
          `${base}/submissions/${(asIs.body as SubmissionDto).id}/validate`,
          {},
        )
      ).status,
    ).toBe(200);
    const diagnostic = await consultantA.call('POST', `${base}/diagnostic/runs`, {});
    expect((await waitRun((diagnostic.body as StartDiagnosticResult).runId)).status).toBe(
      'succeeded',
    );
    for (const finding of list(await head()).filter((e) => e.kind === 'finding')) {
      const res = await consultantA.call('POST', `${base}/elements/${finding.id}/decision`, {
        decision: 'accept',
      });
      expect((res.body as DecisionResult).outcome).toBe('confirmed');
    }
    const proposed = await consultantA.call('POST', `${base}/optimisations/runs`, {});
    expect((await waitRun((proposed.body as StartOptimisationsResult).runId)).status).toBe(
      'succeeded',
    );
    for (const o of optimisationsOf(await head())) {
      const res = await consultantA.call('POST', `${base}/optimisations/${o.id}/confirm`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const submitted = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    round1 = submitted.body as SubmissionDto;
    expect(round1).toMatchObject({ kind: 'to_be', round: 1, status: 'submitted' });

    const all = optimisationsOf(await head());
    const chains = dependencyChains(all);
    const c = all.find((o) => (chains.get(o.id) ?? []).length >= 2) as Optimisation;
    const b = all.find((o) => o.id === c.dependsOn[0]) as Optimisation;
    const a = all.find((o) => o.id === b.dependsOn[0]) as Optimisation;
    chain = { a, b, c };
    const dependents = new Set(all.flatMap((o) => o.dependsOn));
    leaf = all.find(
      (o) => o.dependsOn.length === 0 && !dependents.has(o.id) && o.id !== a.id,
    ) as Optimisation;
    expect(leaf).toBeDefined();
  }, 300_000);

  it('seul le validateur décide ; l’équipe lit la même vue ; les dépendances sont visibles', async () => {
    const forbidden = await decide(round1, chain.a, { value: 'accepted' }, consultantA);
    expect(forbidden.status).toBe(403);
    expect(
      (await consultantA.call('POST', `${base}/submissions/${round1.id}/to-be/close`, {})).status,
    ).toBe(403);

    const seen = await review(validator, round1);
    expect(seen.optimisations).toHaveLength(optimisationsOf(await head()).length);
    expect(seen.counts).toMatchObject({ accepted: 0, rejected: 0, reserved: 0 });
    expect(seen.counts.undecided).toBe(seen.optimisations.length);
    expect(entry(seen, chain.c).dependsOn.map((d) => d.code)).toEqual([chain.b.code]);
    expect(
      entry(seen, chain.a)
        .dependents.map((d) => d.code)
        .sort(),
    ).toEqual([chain.b.code, chain.c.code].sort());
    expect(entry(seen, chain.a).gain.score).toBeGreaterThanOrEqual(1);
    expect(entry(seen, chain.a).effort.justification).toBeTruthy();
    // Pas de clôture tant que tout n'est pas décidé.
    const early = await validator.call('POST', `${base}/submissions/${round1.id}/to-be/close`, {});
    expect(early.status).toBe(409);
    expect(early.body.details).toMatchObject({ reason: 'CLOSURE_BLOCKED' });
    // Le détail nomme les optimisations en cause par leur code (message guidé de l'interface, WP-27).
    const blockers = early.body.details.blockers as { code: string; optimisation?: string }[];
    expect(blockers.length).toBeGreaterThan(0);
    expect(blockers.every((b) => typeof b.optimisation === 'string')).toBe(true);
    expect(deepEqualTeam(await review(consultantA, round1), seen)).toBe(true);
  });

  it('critère 1 : accepter C (sous réserve) puis refuser A : la cascade est annoncée, B et C refusées', async () => {
    const accepted = await decide(round1, chain.c, { value: 'accepted', comment: 'Utile' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(entry((accepted.body as DecideOptimisationResult).review, chain.c)).toMatchObject({
      state: 'accepted_with_reservation',
      decision: { value: 'accepted', cause: 'direct', comment: 'Utile' },
    });

    // La cascade est annoncée avant la décision : B et C.
    const preview = await validator.call(
      'GET',
      `${base}/submissions/${round1.id}/to-be/optimisations/${chain.a.id}/cascade`,
    );
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const announced = (preview.body as CascadePreviewDto).affected;
    expect(announced.map((x) => x.code).sort()).toEqual([chain.b.code, chain.c.code].sort());
    expect(announced.find((x) => x.id === chain.c.id)?.state).toBe('accepted_with_reservation');

    // Sans avoir vu la cascade, le refus n'est pas enregistré.
    const blind = await decide(round1, chain.a, { value: 'rejected' });
    expect(blind.status).toBe(409);
    expect(blind.body.details).toMatchObject({ reason: 'CASCADE_CHANGED' });
    const wrong = await decide(round1, chain.a, { value: 'rejected', cascadeIds: [chain.b.id] });
    expect(wrong.status).toBe(409);

    const refused = await decide(round1, chain.a, {
      value: 'rejected',
      comment: 'Trop lourd à déployer',
      cascadeIds: announced.map((x) => x.id),
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(200);
    const result = refused.body as DecideOptimisationResult;
    expect(result.cascaded.map((x) => x.code).sort()).toEqual([chain.b.code, chain.c.code].sort());
    expect(entry(result.review, chain.a)).toMatchObject({
      state: 'rejected',
      decision: { value: 'rejected', cause: 'direct', comment: 'Trop lourd à déployer' },
    });
    for (const o of [chain.b, chain.c]) {
      expect(entry(result.review, o)).toMatchObject({
        state: 'rejected',
        decision: { value: 'rejected', cause: 'cascade', cascadeFrom: { id: chain.a.id } },
      });
    }
    // Base : B et C `rejected` / `cascade` depuis A ; l'acceptation de C est remplacée (historique conservé).
    const rows = await admin.query(
      `select optimisation_id, value, cause, cascade_from, superseded_at is not null as superseded
         from optimisation_decisions where mission_id = $1 order by at, id`,
      [MISSION],
    );
    const active = rows.rows.filter((r) => !r.superseded);
    for (const o of [chain.b, chain.c]) {
      expect(active.find((r) => r.optimisation_id === o.id)).toMatchObject({
        value: 'rejected',
        cause: 'cascade',
        cascade_from: chain.a.id,
      });
    }
    expect(
      rows.rows.find(
        (r) => r.optimisation_id === chain.c.id && r.value === 'accepted' && r.superseded,
      ),
    ).toBeDefined();

    // Accepter B alors que A est refusée est impossible.
    const impossible = await decide(round1, chain.b, { value: 'accepted' });
    expect(impossible.status).toBe(409);
    expect(impossible.body.details).toMatchObject({ reason: 'DEPENDENCY_REJECTED' });
  });

  it('critère 5 : les décisions sont tracées dans audit_log', async () => {
    const res = await admin.query(
      `select payload, actor_id from audit_log where mission_id = $1 and action = 'optimisation.decided' order by at, id`,
      [MISSION],
    );
    // C acceptée, A refusée, puis B et C en cascade.
    expect(res.rows).toHaveLength(4);
    const byKey = (code: string, cause: string, value: string) =>
      res.rows.find(
        (r) => r.payload.code === code && r.payload.cause === cause && r.payload.value === value,
      );
    expect(byKey(chain.c.code, 'direct', 'accepted')).toBeDefined();
    expect(byKey(chain.a.code, 'direct', 'rejected')?.payload.comment).toBe(
      'Trop lourd à déployer',
    );
    expect(byKey(chain.b.code, 'cascade', 'rejected')?.payload).toMatchObject({
      cascadeFromCode: chain.a.code,
    });
    for (const r of res.rows) expect(r.actor_id).toBe(SEED_IDS.validator);
  });

  it('critère 4 : refuser une optimisation sans dépendante ne touche à rien d’autre', async () => {
    const before = await review(validator, round1);
    const preview = await validator.call(
      'GET',
      `${base}/submissions/${round1.id}/to-be/optimisations/${leaf.id}/cascade`,
    );
    expect((preview.body as CascadePreviewDto).affected).toEqual([]);
    const refused = await decide(round1, leaf, { value: 'rejected', cascadeIds: [] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(200);
    const result = refused.body as DecideOptimisationResult;
    expect(result.cascaded).toEqual([]);
    for (const o of before.optimisations) {
      const after = entry(result.review, { id: o.id } as Optimisation);
      if (o.id === leaf.id) expect(after.state).toBe('rejected');
      else
        expect({ state: after.state, decision: after.decision }).toEqual({
          state: o.state,
          decision: o.decision,
        });
    }
    // Revenir sur sa décision reste possible tant que la validation n'est pas close.
    const changed = await decide(round1, leaf, { value: 'accepted' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(entry((changed.body as DecideOptimisationResult).review, leaf).state).toBe('accepted');
  });

  it('le validateur commente une optimisation ; l’équipe est prévenue du refus', async () => {
    const res = await validator.call('POST', `${base}/comments`, {
      targetKind: 'optimisation',
      targetId: chain.a.id,
      submissionId: round1.id,
      body: 'Pouvez-vous proposer plus léger ?',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const listed = await consultantA.call(
      'GET',
      `${base}/comments?targetKind=optimisation&targetId=${chain.a.id}`,
    );
    expect((listed.body as CommentDto[]).map((c) => c.body)).toContain(
      'Pouvez-vous proposer plus léger ?',
    );
    const unknown = await validator.call('POST', `${base}/comments`, {
      targetKind: 'optimisation',
      targetId: SEED_IDS.mission,
      submissionId: round1.id,
      body: 'Inconnue',
    });
    expect(unknown.status).toBe(400);
    const inbox = await app.get(NotificationsService).list(SEED_IDS.consultantA);
    expect(inbox.some((n) => n.kind === 'optimisation.refused')).toBe(true);
  });

  it('critère 2 : le consultant propose une alternative à A (refus direct seulement), une fois', async () => {
    const onCascade = await consultantA.call(
      'POST',
      `${base}/optimisations/${chain.b.id}/alternative`,
      {},
    );
    expect(onCascade.status).toBe(409);
    expect(onCascade.body.details).toMatchObject({ reason: 'NOT_REJECTED_DIRECTLY' });
    const forbidden = await validator.call(
      'POST',
      `${base}/optimisations/${chain.a.id}/alternative`,
      {},
    );
    expect(forbidden.status).toBe(403);

    const res = await consultantA.call(
      'POST',
      `${base}/optimisations/${chain.a.id}/alternative`,
      {},
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const made = res.body as ProposeAlternativeResult;
    const model = await head();
    alternative = model.elements[made.alternative.id] as Optimisation;
    expect(alternative).toMatchObject({
      kind: 'optimisation',
      alternativeOf: chain.a.id,
      findingIds: chain.a.findingIds,
      status: { value: 'hypothesis' },
    });
    expect(alternative.label).not.toBe(chain.a.label);
    expect(alternative.dependsOn).toEqual([]);
    // L'optimisation refusée n'a pas bougé : l'alternative s'ajoute, rien ne la remplace.
    expect(model.elements[chain.a.id]).toEqual(
      optimisationsOf(model).find((o) => o.id === chain.a.id),
    );

    // L'équipe sait qu'une alternative attend ; le validateur ne lit que la version figée.
    expect(entry(await review(consultantA, round1), chain.a).alternativeProposed).toBe(true);
    expect(entry(await review(validator, round1), chain.a)).toMatchObject({
      alternativeProposed: false,
      alternatives: [],
    });

    const again = await consultantA.call(
      'POST',
      `${base}/optimisations/${chain.a.id}/alternative`,
      {},
    );
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ reason: 'ALTERNATIVE_EXISTS' });
  }, 120_000);

  it('critère 2 : l’alternative est confirmée, soumise en manche 2 et acceptée ; la manche 1 est remplacée', async () => {
    const confirm = await consultantA.call(
      'POST',
      `${base}/optimisations/${alternative.id}/confirm`,
      {},
    );
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    const preview = await consultantA.call('GET', `${base}/submissions/preview?kind=to_be`);
    expect(preview.body).toMatchObject({ blocker: null });
    const submitted = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    round2 = submitted.body as SubmissionDto;
    expect(round2).toMatchObject({ round: 2, status: 'submitted' });

    // La manche 1 est remplacée : plus de décision possible dessus.
    const stale = await decide(round1, chain.c, { value: 'accepted' });
    expect(stale.status).toBe(409);
    expect(stale.body.details).toMatchObject({ reason: 'NOT_SUBMITTED' });

    // Les décisions de la manche 1 restent en vigueur ; seule l'alternative est à décider.
    const seen = await review(validator, round2);
    expect(entry(seen, chain.a).state).toBe('rejected');
    expect(entry(seen, chain.a).alternatives.map((x) => x.id)).toEqual([alternative.id]);
    expect(entry(seen, alternative)).toMatchObject({
      state: 'undecided',
      alternativeOf: { id: chain.a.id },
    });
    expect(seen.counts.undecided).toBeGreaterThan(0);

    const accepted = await decide(round2, alternative, {
      value: 'accepted',
      comment: 'Plus léger : oui',
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(entry((accepted.body as DecideOptimisationResult).review, alternative)).toMatchObject({
      state: 'accepted',
      decision: { round: 2 },
    });
    // Accepter A alors que son alternative l'est : exclusif.
    const both = await decide(round2, chain.a, { value: 'accepted' });
    expect(both.status).toBe(409);
    expect(both.body.details).toMatchObject({ reason: 'ALTERNATIVE_EXCLUSIVE' });
  }, 120_000);

  it('critère 3 : la clôture recompose le TO-BE avec les seules optimisations acceptées, BPMN valide', async () => {
    // Le validateur décide ce qui reste.
    for (let pass = 0; pass < 20; pass += 1) {
      const current = await review(validator, round2);
      const next = current.optimisations.find((o) => o.state === 'undecided');
      if (next === undefined) break;
      const res = await validator.call(
        'POST',
        `${base}/submissions/${round2.id}/to-be/optimisations/${next.id}/decision`,
        { value: 'accepted' },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const ready = await review(validator, round2);
    expect(ready.blockers).toEqual([]);
    const acceptedIds = new Set(
      ready.optimisations.filter((o) => o.state === 'accepted').map((o) => o.id),
    );
    const rejectedIds = ready.optimisations.filter((o) => o.state === 'rejected').map((o) => o.id);
    expect(rejectedIds.sort()).toEqual([chain.a.id, chain.b.id, chain.c.id].sort());
    expect(acceptedIds.has(alternative.id)).toBe(true);
    const before = await head();

    const closed = await validator.call('POST', `${base}/submissions/${round2.id}/to-be/close`, {
      comment: 'Merci',
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    const result = closed.body as CloseToBeResult;
    expect(result.version).toBe(before.version + 1);
    expect(result.acceptedCount).toBe(acceptedIds.size);
    expect(result.rejectedCount).toBe(3);
    expect(result.submission).toMatchObject({ status: 'closed', comment: 'Merci' });
    // WP-28 : la clôture du TO-BE fait entrer la mission dans la phase `application`.
    expect(result.phase).toBe('application');
    const phase = await admin.query(`select phase from missions where id = $1`, [MISSION]);
    expect(phase.rows[0]).toMatchObject({ phase: 'application' });
    const regress = await adminC.call('PATCH', `/missions/${MISSION}`, {
      phase: 'transformation',
    });
    expect(regress.status).toBe(409);
    expect(regress.body.code).toBe('PHASE_REGRESSION');

    // Version `to_be_composition`, lisible comme version du modèle.
    const versions = await admin.query(
      `select version, cause from model_versions where mission_id = $1 order by version desc limit 1`,
      [MISSION],
    );
    expect(versions.rows[0]).toMatchObject({ version: result.version, cause: 'to_be_composition' });
    const toBe = await head();
    expect(toBe.version).toBe(result.version);
    for (const o of optimisationsOf(toBe)) {
      expect(o.decision, o.code).toBeDefined();
      expect(o.decision?.value).toBe(acceptedIds.has(o.id) ? 'accepted' : 'rejected');
      expect(o.status.value).toBe(acceptedIds.has(o.id) ? 'validated' : 'confirmed');
    }
    expect((toBe.elements[chain.b.id] as Optimisation).decision).toMatchObject({
      cause: 'cascade',
      cascadeFrom: chain.a.id,
    });
    // L'alternative est dans le TO-BE ; ce que A et ses dépendantes auraient ajouté n'y est pas.
    expect(list(toBe).map((e) => e.label)).toContain('Alerte de suivi');
    for (const o of [chain.a, chain.b, chain.c]) {
      for (const op of o.changeSet.ops) {
        if (op.op !== 'add') continue;
        const wanted = op.element.label;
        const inBefore = list(before).filter((e) => e.label === wanted).length;
        const inToBe = list(toBe).filter((e) => e.label === wanted).length;
        expect(inToBe, `${o.code} ${wanted}`).toBeLessThanOrEqual(inBefore);
      }
    }
    for (const e of list(toBe)) expect(e.code).not.toMatch(/^~/);

    // Les décisions sont figées ; plus de nouvelle soumission ni d'alternative.
    const late = await decide(round2, chain.c, { value: 'accepted' });
    expect(late.status).toBe(409);
    expect(late.body.details).toMatchObject({ reason: 'TOBE_CLOSED' });
    expect(
      (await validator.call('POST', `${base}/submissions/${round2.id}/to-be/close`, {})).body
        .details,
    ).toMatchObject({ reason: 'TOBE_CLOSED' });
    const resubmit = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(resubmit.status).toBe(409);
    expect(resubmit.body.details).toMatchObject({ reason: 'ALREADY_VALIDATED' });
    const closedReview = await review(validator, round2);
    expect(closedReview).toMatchObject({ status: 'closed', compositionVersion: result.version });
    expect(entry(closedReview, chain.a).decision?.locked).toBe(true);

    const audit = await admin.query(
      `select payload from audit_log where mission_id = $1 and action = 'tobe.closed'`,
      [MISSION],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].payload).toMatchObject({ version: result.version, round: 2 });

    // BPMN du TO-BE, valide contre le XSD de l'OMG (version recomposée, disposition enregistrée).
    expect(result.diagrams).toContain('L0');
    const xsd = join(
      dirname(
        createRequire(
          fileURLToPath(new URL('../../../../packages/bpmn/package.json', import.meta.url)),
        ).resolve('bpmn-moddle/package.json'),
      ),
      'resources/bpmn/xsd/BPMN20.xsd',
    );
    const dir = mkdtempSync(join(tmpdir(), 'tobe-int-xsd-'));
    try {
      for (const diagram of result.diagrams.slice(0, 5)) {
        const res = await consultantA.call(
          'GET',
          `${base}/bpmn/${encodeURIComponent(diagram)}?version=${result.version}`,
        );
        expect(res.status, `${diagram} ${JSON.stringify(res.body).slice(0, 200)}`).toBe(200);
        const dto = res.body as BpmnDiagramDto;
        expect(dto.version).toBe(result.version);
        const file = join(dir, `${diagram.replace(/[^a-zA-Z0-9]/g, '_')}.bpmn`);
        writeFileSync(file, dto.xml);
        if (spawnSync('xmllint', ['--version']).status === 0) {
          const lint = spawnSync('xmllint', ['--noout', '--schema', xsd, file], {
            encoding: 'utf8',
          });
          expect(lint.stderr, diagram).toContain('validates');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('une alternative n’est plus possible une fois la validation close', async () => {
    const res = await consultantA.call(
      'POST',
      `${base}/optimisations/${chain.a.id}/alternative`,
      {},
    );
    expect(res.status).toBe(409);
  });
});

/** La vue de l'équipe est celle du validateur (mêmes optimisations, mêmes états). */
function deepEqualTeam(a: ToBeReviewDto, b: ToBeReviewDto): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
