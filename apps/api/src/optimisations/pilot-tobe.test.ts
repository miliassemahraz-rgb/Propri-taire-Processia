import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  gainParametersPipeline,
  listOptimisationMacros,
  optimisationAlternativePipeline,
  optimisationProposePipeline,
  runPipeline,
} from '@processia/ai';
import { toBpmn, toBpmnCombined } from '@processia/bpmn';
import { buildOptimisationsChangeSet } from '@processia/diagnostic';
import {
  applyDecision,
  composeFinalToBe,
  decisionGraph,
  deliverableView,
  dependentsOf,
  listDiagrams,
  optimisationStates,
  parseModel,
  rejectedOptimisationIds,
  toBeIssues,
  type BusinessModel,
  type ModelOp,
  type Optimisation,
  type OptimisationDecision,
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
import { proposeAlternative, proposeForMacro, type PipelineCaller } from './propose.js';

/**
 * Critères de WP-23 sans base de données, sur le pilote : cascade (accepter C puis refuser A),
 * alternative à A pour le même constat acceptée en manche 2, refus d'une optimisation sans
 * dépendante, clôture qui recompose le TO-BE à partir des seules optimisations acceptées, BPMN du
 * TO-BE valide contre le XSD de l'OMG.
 */

const caller: PipelineCaller = {
  propose: async (input) => ({
    output: await runPipeline(optimisationProposePipeline, input, pilotCtx, pilotDeps),
    callId: 'call-propose',
  }),
  alternative: async (input) => ({
    output: await runPipeline(optimisationAlternativePipeline, input, pilotCtx, pilotDeps),
    callId: 'call-alternative',
  }),
  gain: async (input) => ({
    output: await runPipeline(gainParametersPipeline, input, pilotCtx, pilotDeps),
    callId: 'call-gain',
  }),
};

const VALIDATOR = 'validator-1';
const SUB_1 = 'round-1';
const SUB_2 = 'round-2';

let submitted: BusinessModel;

const list = (model: BusinessModel): Optimisation[] =>
  Object.values(model.elements)
    .filter((e): e is Optimisation => e.kind === 'optimisation')
    .sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }));

/** Chaîne A ← B ← C du pilote : C dépend de B, qui dépend de A. */
function pilotChain(model: BusinessModel): { a: Optimisation; b: Optimisation; c: Optimisation } {
  const all = list(model);
  const c = all.find((o) => {
    const b = all.find((x) => x.id === o.dependsOn[0]);
    return b !== undefined && b.dependsOn.length > 0;
  }) as Optimisation;
  const b = all.find((o) => o.id === c.dependsOn[0]) as Optimisation;
  const a = all.find((o) => o.id === b.dependsOn[0]) as Optimisation;
  return { a, b, c };
}

function decide(
  model: BusinessModel,
  decisions: OptimisationDecision[],
  optimisation: Optimisation,
  value: 'accepted' | 'rejected',
  submissionId: string,
  comment?: string,
): { decisions: OptimisationDecision[]; cascaded: string[] } {
  const r = applyDecision(decisionGraph(model), decisions, {
    optimisationId: optimisation.id,
    value,
    submissionId,
    by: VALIDATOR,
    at: PILOT_AT,
    ...(comment === undefined ? {} : { comment }),
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return { decisions: r.decisions, cascaded: r.cascaded };
}

beforeAll(async () => {
  let model = confirmFindings(await diagnosePilot(await buildPilotAsIs()));
  for (const macro of listOptimisationMacros(model)) {
    const proposal = await proposeForMacro(model, macro.id, caller, PILOT_AT);
    const built = buildOptimisationsChangeSet({
      model,
      candidates: proposal.candidates,
      at: PILOT_AT,
      aiCallId: proposal.proposeCallId,
      summary: `Optimisations de ${macro.code}`,
    });
    if (built.changeSet !== null) model = applyPilot(model, built.changeSet, 'ai');
  }
  const confirm: ModelOp[] = list(model).map((o) => ({
    op: 'set_status',
    id: o.id,
    status: 'confirmed',
  }));
  submitted = applyPilot(
    model,
    { baseVersion: model.version, ops: confirm, cause: 'hypothesis_decision', summary: 'c' },
    'consultant',
  );
}, 240_000);

describe('validation du TO-BE du pilote', () => {
  it('critère 1 : accepter C puis refuser A refuse B et C en cascade depuis A', () => {
    const { a, b, c } = pilotChain(submitted);
    const first = decide(submitted, [], c, 'accepted', SUB_1);
    // C est acceptée sous réserve : ses dépendances ne sont pas encore décidées.
    expect(optimisationStates(decisionGraph(submitted), first.decisions)[c.id]).toBe(
      'accepted_with_reservation',
    );
    const refused = decide(submitted, first.decisions, a, 'rejected', SUB_1, 'Trop lourd');
    expect(new Set(refused.cascaded)).toEqual(new Set([b.id, c.id]));
    const states = optimisationStates(decisionGraph(submitted), refused.decisions);
    expect(states[a.id]).toBe('rejected');
    for (const x of [b, c]) expect(states[x.id]).toBe('rejected');
    const active = refused.decisions.filter((d) => d.supersededAt === undefined);
    for (const x of [b, c]) {
      expect(active.find((d) => d.optimisationId === x.id)).toMatchObject({
        value: 'rejected',
        cause: 'cascade',
        cascadeFrom: a.id,
      });
    }
    // L'acceptation de C a été écrasée (elle reste dans l'historique).
    expect(
      refused.decisions.find(
        (d) => d.optimisationId === c.id && d.value === 'accepted' && d.supersededAt !== undefined,
      ),
    ).toBeDefined();
  });

  it('critère 4 : refuser une optimisation sans dépendante ne touche à rien d’autre', () => {
    const all = list(submitted);
    const graph = decisionGraph(submitted);
    const leaf = all.find((o) => dependentsOf(graph, o.id).length === 0) as Optimisation;
    const r = decide(submitted, [], leaf, 'rejected', SUB_1);
    expect(r.cascaded).toEqual([]);
    expect(r.decisions).toHaveLength(1);
  });

  it('critère 2 et 3 : alternative à A acceptée en manche 2, clôture, TO-BE valide contre le XSD', async () => {
    const { a, b, c } = pilotChain(submitted);
    const all = list(submitted);
    // Manche 1 : A refusé (avec C accepté avant), les autres acceptés.
    let state = decide(submitted, [], c, 'accepted', SUB_1);
    state = decide(submitted, state.decisions, a, 'rejected', SUB_1, 'Trop lourd à déployer');
    for (const o of all) {
      if (rejectedOptimisationIds(state.decisions).has(o.id)) continue;
      if (state.decisions.some((d) => d.optimisationId === o.id && d.supersededAt === undefined)) {
        continue;
      }
      state = decide(submitted, state.decisions, o, 'accepted', SUB_1);
    }

    // Le consultant propose une alternative à A pour le même constat.
    const proposal = await proposeAlternative(
      submitted,
      a,
      'Trop lourd à déployer',
      caller,
      PILOT_AT,
    );
    expect(proposal.candidates).toHaveLength(1);
    const built = buildOptimisationsChangeSet({
      model: submitted,
      candidates: proposal.candidates,
      at: PILOT_AT,
      aiCallId: proposal.proposeCallId,
      summary: `Alternative à ${a.code}`,
    });
    expect(built.changeSet).not.toBeNull();
    let round2 = applyPilot(
      submitted,
      built.changeSet as NonNullable<typeof built.changeSet>,
      'ai',
    );
    const alternative = list(round2).find((o) => o.alternativeOf === a.id) as Optimisation;
    expect(alternative).toBeDefined();
    expect(alternative.findingIds).toEqual(a.findingIds);
    expect(alternative.dependsOn).toEqual([]);
    expect(alternative.label).not.toBe(a.label);
    expect(alternative.status.value).toBe('hypothesis');
    expect(alternative.provenance.rationale).toContain('Trop lourd à déployer');
    // L'alternative ne remplace ni ne modifie l'optimisation refusée.
    expect(round2.elements[a.id]).toEqual(submitted.elements[a.id]);

    // Le consultant la confirme et soumet la manche 2 : les refus en vigueur sont ignorés par les contrôles.
    round2 = applyPilot(
      round2,
      {
        baseVersion: round2.version,
        ops: [{ op: 'set_status', id: alternative.id, status: 'confirmed' }],
        cause: 'hypothesis_decision',
        summary: 'Alternative confirmée',
      },
      'consultant',
    );
    const ignored = rejectedOptimisationIds(state.decisions);
    expect(toBeIssues(round2, { ignoreIds: ignored }).blockers).toEqual([]);

    // Manche 2 : le validateur accepte l'alternative ; la clôture est alors possible.
    state = decide(round2, state.decisions, alternative, 'accepted', SUB_2);
    const closed = composeFinalToBe({
      model: round2,
      decisions: state.decisions,
      submissionId: SUB_2,
      by: VALIDATOR,
      at: PILOT_AT,
    });
    if (!closed.ok) throw new Error(JSON.stringify(closed.error));

    // Seules les optimisations acceptées sont recomposées.
    const accepted = new Set(closed.acceptedIds);
    expect(accepted.has(alternative.id)).toBe(true);
    for (const x of [a, b, c]) expect(accepted.has(x.id)).toBe(false);
    expect(closed.rejectedIds.sort()).toEqual([a.id, b.id, c.id].sort());
    const toBe = closed.model;
    expect(toBe.version).toBe(round2.version + 1);
    expect(parseModel(JSON.parse(JSON.stringify(toBe))).ok).toBe(true);
    expect((toBe.elements[alternative.id] as Optimisation).decision).toMatchObject({
      value: 'accepted',
      submissionId: SUB_2,
    });
    expect((toBe.elements[b.id] as Optimisation).decision).toMatchObject({
      value: 'rejected',
      cause: 'cascade',
      cascadeFrom: a.id,
    });
    // L'alerte de l'alternative est dans le TO-BE ; ce que A aurait ajouté n'y est pas.
    const labels = Object.values(toBe.elements).map((e) => e.label);
    expect(labels).toContain('Alerte de suivi');
    const addedByA = a.changeSet.ops.flatMap((op) => (op.op === 'add' ? [op.element.label] : []));
    for (const label of addedByA) {
      expect(Object.values(round2.elements).filter((e) => e.label === label)).toHaveLength(
        Object.values(toBe.elements).filter((e) => e.label === label).length,
      );
    }
    // Aucun code provisoire ne subsiste, et ce que le validateur a accepté est validé.
    for (const id of closed.changedIds) {
      const el = toBe.elements[id];
      expect(el?.code).not.toMatch(/^~/);
      expect(el?.status.value).toBe('validated');
    }

    // Le BPMN du TO-BE est valide contre le XSD BPMN 2.0.
    const view = deliverableView(toBe);
    const diagrams = listDiagrams(view);
    expect(diagrams.length).toBeGreaterThan(3);
    const xsd = join(
      dirname(
        createRequire(
          fileURLToPath(new URL('../../../../packages/bpmn/package.json', import.meta.url)),
        ).resolve('bpmn-moddle/package.json'),
      ),
      'resources/bpmn/xsd/BPMN20.xsd',
    );
    if (spawnSync('xmllint', ['--version']).status !== 0) return;
    const dir = mkdtempSync(join(tmpdir(), 'tobe-xsd-'));
    try {
      const xmls = [
        ['combine', (await toBpmnCombined(view)).xml],
        ...(await Promise.all(
          diagrams.slice(0, 6).map(async (d) => [d, (await toBpmn(view, d)).xml] as const),
        )),
      ] as const;
      for (const [name, xml] of xmls) {
        const file = join(dir, `${name.replace(/[^a-zA-Z0-9]/g, '_')}.bpmn`);
        writeFileSync(file, xml);
        const r = spawnSync('xmllint', ['--noout', '--schema', xsd, file], { encoding: 'utf8' });
        expect(r.stderr, `${name}\n${r.stderr}`).toContain('validates');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it('la clôture est refusée tant qu’une optimisation reste à décider', () => {
    const closed = composeFinalToBe({
      model: submitted,
      decisions: [],
      submissionId: SUB_1,
      by: VALIDATOR,
      at: PILOT_AT,
    });
    expect(closed).toMatchObject({ ok: false, error: { code: 'CLOSURE_BLOCKED' } });
  });
});
