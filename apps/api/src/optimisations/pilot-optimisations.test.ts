import {
  buildEditChangeSet,
  buildEditInput,
  EditPlanError,
  gainParametersPipeline,
  listOptimisationMacros,
  modelEditPipeline,
  optimisationProposePipeline,
  runPipeline,
} from '@processia/ai';
import {
  buildOptimisationsChangeSet,
  applyGainPatch,
  computeGain,
  parseAssumptions,
  type OptimisationCandidate,
} from '@processia/diagnostic';
import {
  buildMatrix,
  dependencyChains,
  deliverableView,
  applyChangeSet,
  toBeIssues,
  tryComposeToBe,
  type BusinessModel,
  type Optimisation,
  type ModelOp,
} from '@processia/model';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyPilot,
  buildPilotAsIs,
  confirmFindings,
  diagnosePilot,
  PILOT_AT,
  pilotCtx,
  pilotDeps,
} from '../testing/pilot-diagnosed.js';
import { proposeForMacro, type PipelineCaller } from './propose.js';

/**
 * Critères 1 et 2 de WP-22, sans base de données : sur le pilote (AS-IS confirmé, constats
 * confirmés), au moins six optimisations dont une chaîne A ← B ← C et une optimisation indépendante ;
 * calcul des gains déterministe, avec fourchettes et hypothèses visibles.
 */

const caller: PipelineCaller = {
  propose: async (input) => ({
    output: await runPipeline(optimisationProposePipeline, input, pilotCtx, pilotDeps),
    callId: 'call-propose',
  }),
  gain: async (input) => ({
    output: await runPipeline(gainParametersPipeline, input, pilotCtx, pilotDeps),
    callId: 'call-gain',
  }),
};

let confirmed: BusinessModel;
let proposed: BusinessModel;
const candidates: OptimisationCandidate[] = [];

beforeAll(async () => {
  confirmed = confirmFindings(await diagnosePilot(await buildPilotAsIs()));
  proposed = confirmed;
  for (const macro of listOptimisationMacros(confirmed)) {
    const proposal = await proposeForMacro(proposed, macro.id, caller, PILOT_AT);
    candidates.push(...proposal.candidates);
    const built = buildOptimisationsChangeSet({
      model: proposed,
      candidates: proposal.candidates,
      at: PILOT_AT,
      aiCallId: proposal.proposeCallId,
      summary: `Optimisations de ${macro.code}`,
    });
    if (built.changeSet !== null) proposed = applyPilot(proposed, built.changeSet, 'ai');
  }
}, 180_000);

const optimisations = (): Optimisation[] =>
  Object.values(proposed.elements).filter((e): e is Optimisation => e.kind === 'optimisation');

describe('optimisations du pilote', () => {
  it('critère 1 : au moins six optimisations, toutes en hypothèse de l’IA', () => {
    expect(optimisations().length).toBeGreaterThanOrEqual(6);
    for (const o of optimisations()) {
      expect(o.status.value).toBe('hypothesis');
      expect(o.provenance.origin).toBe('ai_knowledge');
      expect(o.provenance.rationale).toBeTruthy();
      expect(o.findingIds.length).toBeGreaterThanOrEqual(1);
      for (const id of o.findingIds) expect(proposed.elements[id]?.kind).toBe('finding');
    }
  });

  it('critère 1 : une chaîne de dépendances A ← B ← C et une optimisation indépendante', () => {
    const all = optimisations();
    const chains = dependencyChains(all);
    const longest = all.find((o) => (chains.get(o.id) ?? []).length >= 2);
    expect(longest, 'chaîne A ← B ← C').toBeDefined();
    const dependents = new Set(all.flatMap((o) => o.dependsOn));
    const independent = all.find((o) => o.dependsOn.length === 0 && !dependents.has(o.id));
    expect(independent, 'optimisation indépendante').toBeDefined();
  });

  it('chaque optimisation modifie l’AS-IS, avec un effort justifié et des capacités du moteur', () => {
    for (const o of optimisations()) {
      expect(o.changeSet.ops.length, o.code).toBeGreaterThan(0);
      expect(o.changeSet.cause).toBe('optimisation');
      expect(o.touchedElementIds.length, o.code).toBeGreaterThan(0);
      expect(o.effort.justification.length).toBeGreaterThan(5);
      expect(o.effort.drivers.length).toBeGreaterThan(0);
      for (const op of o.changeSet.ops) {
        if (op.op !== 'add') continue;
        expect(op.element.status.value).toBe('hypothesis');
        expect(op.element.provenance.origin).toBe('ai_knowledge');
      }
    }
  });

  it('critère 2 : gains en fourchettes, hypothèses visibles et recalcul identique', () => {
    expect(candidates.length).toBeGreaterThanOrEqual(6);
    for (const o of optimisations()) {
      const gain = o.gain;
      expect(gain.timeHoursPerYear?.low).toBeLessThanOrEqual(gain.timeHoursPerYear?.high ?? -1);
      expect(gain.costEurPerYear?.low).toBeLessThanOrEqual(gain.costEurPerYear?.high ?? -1);
      expect(gain.formula).toContain('volume annuel');
      expect(gain.assumptions.length).toBeGreaterThanOrEqual(4);
      for (const a of gain.assumptions) {
        expect(['standard_ratio', 'model_indicator', 'ai', 'consultant']).toContain(a.origin);
        if (a.origin === 'standard_ratio') expect(a.ref, a.label).toBeTruthy();
      }
      const parameters = parseAssumptions(gain.assumptions);
      expect(parameters).not.toBeNull();
      expect(computeGain(parameters as NonNullable<typeof parameters>)).toEqual(gain);
    }
  });

  it('la matrice couvre toutes les optimisations, notes de 1 à 5', () => {
    const matrix = buildMatrix(optimisations());
    expect(matrix).toHaveLength(optimisations().length);
    for (const p of matrix) {
      expect(p.gain).toBeGreaterThanOrEqual(1);
      expect(p.gain).toBeLessThanOrEqual(5);
      expect(p.effort).toBeGreaterThanOrEqual(1);
      expect(p.effort).toBeLessThanOrEqual(5);
    }
    expect(new Set(matrix.map((p) => p.gain)).size).toBeGreaterThan(1);
  });

  it('confirmées, elles ne forment ni cycle ni conflit et se recomposent en TO-BE', () => {
    const ops: ModelOp[] = optimisations().map((o) => ({
      op: 'set_status',
      id: o.id,
      status: 'confirmed',
    }));
    const confirmedAll = applyPilot(
      proposed,
      { baseVersion: proposed.version, ops, cause: 'hypothesis_decision', summary: 'Confirmées' },
      'consultant',
    );
    const issues = toBeIssues(confirmedAll);
    expect(issues.blockers, JSON.stringify(issues)).toEqual([]);
    const accepted = Object.values(confirmedAll.elements).filter(
      (e): e is Optimisation => e.kind === 'optimisation',
    );
    const composed = tryComposeToBe(deliverableView(confirmedAll), accepted);
    expect(composed.ok, JSON.stringify(composed)).toBe(true);
  });

  it('relancer la proposition ne reproduit rien (les constats mineurs restent sans optimisation)', async () => {
    let again = proposed;
    for (const macro of listOptimisationMacros(proposed)) {
      const proposal = await proposeForMacro(again, macro.id, caller, PILOT_AT);
      const built = buildOptimisationsChangeSet({
        model: again,
        candidates: proposal.candidates,
        at: PILOT_AT,
        aiCallId: proposal.proposeCallId,
        summary: 'Relance',
      });
      if (built.changeSet !== null) again = applyPilot(again, built.changeSet, 'ai');
    }
    expect(Object.values(again.elements).filter((e) => e.kind === 'optimisation')).toHaveLength(
      optimisations().length,
    );
  });
});

describe('ajustements par dialogue (model.edit étendu aux optimisations)', () => {
  const code = (n: number): string => `OPT-${String(n).padStart(2, '0')}`;
  const byCode = (c: string): Optimisation =>
    optimisations().find((o) => o.code === c) as Optimisation;

  async function edit(instruction: string) {
    const input = buildEditInput({
      model: proposed,
      instruction,
      history: [],
      withOptimisations: true,
    });
    const plan = await runPipeline(modelEditPipeline, input, pilotCtx, pilotDeps);
    if (plan.clarification !== undefined) return { plan, built: null };
    const built = buildEditChangeSet({
      model: proposed,
      plan,
      instruction,
      userId: 'user-1',
      aiCallId: null,
      at: PILOT_AT,
      patchGain: applyGainPatch,
    });
    const applied = applyChangeSet(proposed, built.changeSet, {
      at: PILOT_AT,
      actor: 'consultant',
    });
    if (!applied.ok) throw new Error(JSON.stringify(applied.errors));
    return { plan, built, model: applied.model };
  }

  it('change l’effort d’une optimisation, sans la confirmer', async () => {
    const { model, built } = await edit(
      `l’effort de ${code(2)} est de 4 parce que l’intégration est lourde`,
    );
    expect(built?.changeSet.cause).toBe('dialogue_edit');
    const after = model?.elements[byCode(code(2)).id] as Optimisation;
    expect(after.effort.score).toBe(4);
    expect(after.effort.justification).toContain('intégration');
    expect(after.status.value).toBe('hypothesis');
  });

  it('corrige une hypothèse de gain : recalcul déterministe, valeur du consultant', async () => {
    const before = byCode(code(2));
    const { model } = await edit(`le volume annuel de ${code(2)} est de 5000`);
    const after = model?.elements[before.id] as Optimisation;
    const volume = after.gain.assumptions.find((a) => a.label === 'Volume annuel');
    expect(volume).toMatchObject({ value: 5000, origin: 'consultant' });
    expect(after.gain.score).toBeGreaterThanOrEqual(before.gain.score);
    expect(after.gain.costEurPerYear?.low).toBeGreaterThan(before.gain.costEurPerYear?.low ?? 0);
  });

  it('ajoute et retire une dépendance ; refuse une dépendance déjà là ou une optimisation inconnue', async () => {
    const added = await edit(`${code(4)} dépend de ${code(1)}`);
    expect((added.model?.elements[byCode(code(4)).id] as Optimisation).dependsOn).toEqual([
      byCode(code(1)).id,
    ]);
    const removed = await edit(`${code(3)} ne dépend plus de ${code(2)}`);
    expect((removed.model?.elements[byCode(code(3)).id] as Optimisation).dependsOn).toEqual([]);
    await expect(edit(`${code(3)} dépend de ${code(2)}`)).rejects.toBeInstanceOf(EditPlanError);
    const unknown = await edit('OPT-99 dépend de OPT-01');
    expect(unknown.plan.clarification).toContain('OPT-99');
  });

  it('un cycle créé par dialogue bloque la soumission du TO-BE', async () => {
    const { model } = await edit(`${code(1)} dépend de ${code(3)}`);
    const ops: ModelOp[] = Object.values((model as BusinessModel).elements)
      .filter((e) => e.kind === 'optimisation')
      .map((e) => ({ op: 'set_status', id: e.id, status: 'confirmed' }) as ModelOp);
    const confirmedAll = applyPilot(
      model as BusinessModel,
      {
        baseVersion: (model as BusinessModel).version,
        ops,
        cause: 'hypothesis_decision',
        summary: 'c',
      },
      'consultant',
    );
    expect(toBeIssues(confirmedAll).blockers).toContain('DEPENDENCY_CYCLE');
  });
});
