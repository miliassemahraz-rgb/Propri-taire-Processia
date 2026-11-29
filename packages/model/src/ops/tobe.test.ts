import { beforeEach, describe, expect, it } from 'vitest';
import { parseModel } from '../parse.js';
import type { BusinessModel } from '../schema/business-model.js';
import type { ModelOp } from '../schema/change-set.js';
import type { Optimisation } from '../schema/optimisation.js';
import type { OptimisationDecision } from '../schema/validation.js';
import {
  buildActor,
  buildCompleteModel,
  buildOptimisation,
  resetTestIds,
} from '../testing/index.js';
import { applyDecision } from './decision.js';
import { toBeIssues } from './optimisations.js';
import {
  acceptedOptimisations,
  composeFinalToBe,
  decisionGraph,
  exclusiveAcceptedPeer,
  rejectedOptimisationIds,
} from './tobe.js';

const AT = '2026-11-29T10:00:00.000Z';
const BY = 'validator-1';
const SUB = 'submission-1';

describe('composition finale du TO-BE', () => {
  let head: BusinessModel;
  let taskId: string;
  let A: Optimisation;
  let B: Optimisation;
  let C: Optimisation;
  let D: Optimisation;

  const opt = (code: string, ops: ModelOp[], extra: Partial<Optimisation> = {}): Optimisation =>
    buildOptimisation({
      code,
      status: { value: 'confirmed' },
      changeSet: { baseVersion: 1, cause: 'optimisation', summary: code, ops },
      ...extra,
    });
  const robot = (label: string): ModelOp => ({
    op: 'add',
    element: { ...buildActor({ code: '~1', label }), id: 'tmp:1' },
  });
  const withOptimisations = (...list: Optimisation[]): BusinessModel => ({
    ...head,
    elements: { ...head.elements, ...Object.fromEntries(list.map((o) => [o.id, o])) },
  });

  /** Décisions successives (validateur) appliquées par `applyDecision`. */
  const decide = (
    model: BusinessModel,
    steps: [Optimisation, 'accepted' | 'rejected'][],
  ): OptimisationDecision[] => {
    let decisions: OptimisationDecision[] = [];
    for (const [o, value] of steps) {
      const r = applyDecision(decisionGraph(model), decisions, {
        optimisationId: o.id,
        value,
        submissionId: SUB,
        by: BY,
        at: AT,
      });
      if (!r.ok) throw new Error(r.error.code);
      decisions = r.decisions;
    }
    return decisions;
  };

  beforeEach(() => {
    resetTestIds();
    head = buildCompleteModel();
    taskId = Object.values(head.elements).find((e) => e.kind === 'activity' && e.level === 'task')
      ?.id as string;
    A = opt('OPT-1', [robot('Robot de dépôt')]);
    B = opt('OPT-2', [{ op: 'update', id: taskId, set: { label: 'Tâche relancée' } }], {
      dependsOn: [A.id],
    });
    C = opt('OPT-3', [], { dependsOn: [B.id] });
    D = opt('OPT-4', [robot('Robot indépendant')]);
  });

  it('refuse de clore tant qu’une optimisation reste à décider', () => {
    const model = withOptimisations(A, B);
    const r = composeFinalToBe({
      model,
      decisions: decide(model, [[A, 'accepted']]),
      submissionId: SUB,
      by: BY,
      at: AT,
    });
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'CLOSURE_BLOCKED', blockers: [{ code: 'UNDECIDED', optimisationId: B.id }] },
    });
  });

  it('recompose à partir des seules optimisations acceptées', () => {
    const model = withOptimisations(A, B, D);
    const decisions = decide(model, [
      [A, 'accepted'],
      [B, 'rejected'],
      [D, 'rejected'],
    ]);
    const r = composeFinalToBe({ model, decisions, submissionId: SUB, by: BY, at: AT });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.acceptedIds).toEqual([A.id]);
    expect(r.rejectedIds.sort()).toEqual([B.id, D.id].sort());
    expect(r.model.version).toBe(model.version + 1);
    // OPT-1 est appliquée, OPT-2 (refusée) et OPT-4 (refusée) non.
    const labels = Object.values(r.model.elements).map((e) => e.label);
    expect(labels).toContain('Robot de dépôt');
    expect(labels).not.toContain('Robot indépendant');
    expect(r.model.elements[taskId]?.label).toBe(head.elements[taskId]?.label);
  });

  it('promeut les ajouts : code définitif, statut validé, décision tracée', () => {
    const model = withOptimisations(A, D);
    const decisions = decide(model, [
      [A, 'accepted'],
      [D, 'rejected'],
    ]);
    const r = composeFinalToBe({ model, decisions, submissionId: SUB, by: BY, at: AT });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const added = Object.values(r.model.elements).find((e) => e.label === 'Robot de dépôt');
    expect(added?.code).toMatch(/^ACT-\d+$/);
    expect(added?.status).toMatchObject({
      value: 'validated',
      decidedBy: BY,
      validatedInSubmission: SUB,
    });
    expect(r.changedIds).toContain(added?.id);
    const accepted = r.model.elements[A.id] as Optimisation;
    expect(accepted.status.value).toBe('validated');
    expect(accepted.decision).toMatchObject({
      value: 'accepted',
      cause: 'direct',
      submissionId: SUB,
    });
    const refused = r.model.elements[D.id] as Optimisation;
    expect(refused.status.value).toBe('confirmed');
    expect(refused.decision).toMatchObject({ value: 'rejected', cause: 'direct' });
    expect(parseModel(JSON.parse(JSON.stringify(r.model))).ok).toBe(true);
  });

  it('trace la cascade : B et C refusées à cause de A', () => {
    const model = withOptimisations(A, B, C, D);
    const decisions = decide(model, [
      [C, 'accepted'],
      [A, 'rejected'],
      [D, 'accepted'],
    ]);
    const r = composeFinalToBe({ model, decisions, submissionId: SUB, by: BY, at: AT });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    for (const id of [B.id, C.id]) {
      expect((r.model.elements[id] as Optimisation).decision).toMatchObject({
        value: 'rejected',
        cause: 'cascade',
        cascadeFrom: A.id,
      });
    }
    expect(r.acceptedIds).toEqual([D.id]);
  });

  it('refuse une acceptée dont une dépendance n’est pas acceptée', () => {
    const model = withOptimisations(A, B);
    // Décisions posées à la main : B acceptée alors que A est refusée (état que `applyDecision` interdit).
    const decisions: OptimisationDecision[] = [
      {
        id: 'd1',
        submissionId: SUB,
        optimisationId: A.id,
        value: 'rejected',
        cause: 'direct',
        by: BY,
        at: AT,
      },
      {
        id: 'd2',
        submissionId: SUB,
        optimisationId: B.id,
        value: 'accepted',
        cause: 'direct',
        by: BY,
        at: AT,
      },
    ];
    expect(composeFinalToBe({ model, decisions, submissionId: SUB, by: BY, at: AT })).toMatchObject(
      {
        ok: false,
        error: { code: 'CLOSURE_BLOCKED' },
      },
    );
  });

  it('est pur et déterministe', () => {
    const model = withOptimisations(A, D);
    const decisions = decide(model, [
      [A, 'accepted'],
      [D, 'accepted'],
    ]);
    const before = structuredClone(model);
    const once = composeFinalToBe({ model, decisions, submissionId: SUB, by: BY, at: AT });
    const twice = composeFinalToBe({ model, decisions, submissionId: SUB, by: BY, at: AT });
    expect(once).toEqual(twice);
    expect(model).toEqual(before);
  });

  it('acceptedOptimisations et rejectedOptimisationIds suivent les décisions en vigueur', () => {
    const model = withOptimisations(A, B, C);
    const decisions = decide(model, [
      [A, 'accepted'],
      [B, 'rejected'],
    ]);
    expect(acceptedOptimisations(model, decisions).map((o) => o.code)).toEqual(['OPT-1']);
    expect([...rejectedOptimisationIds(decisions)].sort()).toEqual([B.id, C.id].sort());
  });
});

describe('alternatives et nouvelle manche', () => {
  beforeEach(() => resetTestIds());

  it('une alternative et l’optimisation remplacée ne s’acceptent pas ensemble', () => {
    const base = buildCompleteModel();
    const original = buildOptimisation({ code: 'OPT-1', status: { value: 'confirmed' } });
    const alternative = buildOptimisation({
      code: 'OPT-4',
      status: { value: 'confirmed' },
      alternativeOf: original.id,
    });
    const model: BusinessModel = {
      ...base,
      elements: { ...base.elements, [original.id]: original, [alternative.id]: alternative },
    };
    const accepted: OptimisationDecision[] = [
      {
        id: 'd1',
        submissionId: SUB,
        optimisationId: original.id,
        value: 'accepted',
        cause: 'direct',
        by: BY,
        at: AT,
      },
    ];
    expect(exclusiveAcceptedPeer(model, alternative.id, accepted)).toBe(original.id);
    expect(exclusiveAcceptedPeer(model, original.id, accepted)).toBeNull();
    expect(exclusiveAcceptedPeer(model, alternative.id, [])).toBeNull();
  });

  it('les optimisations déjà refusées sont écartées des contrôles de soumission', () => {
    const base = buildCompleteModel();
    const taskId = Object.values(base.elements).find(
      (e) => e.kind === 'activity' && e.level === 'task',
    )?.id as string;
    const touch = (code: string, extra: Partial<Optimisation> = {}): Optimisation =>
      buildOptimisation({
        code,
        status: { value: 'confirmed' },
        touchedElementIds: [taskId],
        ...extra,
      });
    const refused = touch('OPT-1');
    const dependent = touch('OPT-2', { dependsOn: [refused.id] });
    const alternative = touch('OPT-3');
    const model: BusinessModel = {
      ...base,
      elements: Object.fromEntries([
        ...Object.entries(base.elements),
        ...[refused, dependent, alternative].map((o) => [o.id, o] as const),
      ]),
    };
    // OPT-3 touche le même élément qu'OPT-1 sans dépendance (et sans `alternativeOf`) : conflit.
    expect(toBeIssues(model).blockers).toContain('OPTIMISATION_CONFLICT');
    const ignored = new Set([refused.id, dependent.id]);
    expect(toBeIssues(model, { ignoreIds: ignored }).blockers).toEqual([]);
  });
});
