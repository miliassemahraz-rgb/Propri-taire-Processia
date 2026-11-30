import {
  gainParametersPipeline,
  listOptimisationMacros,
  optimisationAlternativePipeline,
  optimisationProposePipeline,
  runPipeline,
} from '@processia/ai';
import { buildOptimisationsChangeSet } from '@processia/diagnostic';
import {
  applyDecision,
  composeFinalToBe,
  decisionGraph,
  type BusinessModel,
  type ModelOp,
  type Optimisation,
  type OptimisationDecision,
} from '@processia/model';
import { proposeForMacro, type PipelineCaller } from '../optimisations/propose.js';
import {
  applyPilot,
  buildPilotAsIs,
  confirmFindings,
  diagnosePilot,
  PILOT_AT,
  pilotCtx,
  pilotDeps,
} from './pilot-diagnosed.js';

/**
 * Le TO-BE clos du pilote, sans base de données (WP-28) : diagnostic, optimisations proposées puis
 * confirmées, toutes acceptées par le validateur, clôture et recomposition (`composeFinalToBe`).
 * Fournisseur factice. C'est le TO-BE auquel se rapporte le modèle de l'application du pilote.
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

export async function buildPilotToBe(): Promise<BusinessModel> {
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
  const optimisations = Object.values(model.elements).filter(
    (e): e is Optimisation => e.kind === 'optimisation',
  );
  const confirm: ModelOp[] = optimisations.map((o) => ({
    op: 'set_status',
    id: o.id,
    status: 'confirmed',
  }));
  const submitted = applyPilot(
    model,
    { baseVersion: model.version, ops: confirm, cause: 'hypothesis_decision', summary: 'c' },
    'consultant',
  );
  let decisions: OptimisationDecision[] = [];
  for (const o of optimisations) {
    const r = applyDecision(decisionGraph(submitted), decisions, {
      optimisationId: o.id,
      value: 'accepted',
      submissionId: 'round-1',
      by: 'validator-1',
      at: PILOT_AT,
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    decisions = r.decisions;
  }
  const closed = composeFinalToBe({
    model: submitted,
    decisions,
    submissionId: 'round-1',
    by: 'validator-1',
    at: PILOT_AT,
  });
  if (!closed.ok) throw new Error(JSON.stringify(closed.error));
  return closed.model;
}
