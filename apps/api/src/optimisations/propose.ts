import {
  buildAlternativeInput,
  buildGainInput,
  buildOptimisationInput,
  gainParametersPipeline,
  optimisationAlternativePipeline,
  optimisationProposePipeline,
  resolveGainOutput,
  resolveOptimisationOutput,
  type GainInput,
  type GainOutput,
  type OptimisationAlternativeInput,
  type OptimisationInput,
  type OptimisationOutput,
  type SkippedOptimisation,
} from '@processia/ai';
import {
  buildEffort,
  computeGain,
  GainError,
  RATIOS,
  type GainParameters,
  type OptimisationCandidate,
} from '@processia/diagnostic';
import type { BusinessModel, Optimisation } from '@processia/model';

/** Appel d'un pipeline : l'API passe par `AiService.run` (journal, budget), les tests par `runPipeline`. */
export interface PipelineCaller {
  propose(input: OptimisationInput): Promise<{ output: OptimisationOutput; callId: string | null }>;
  alternative?(
    input: OptimisationAlternativeInput,
  ): Promise<{ output: OptimisationOutput; callId: string | null }>;
  gain(input: GainInput): Promise<{ output: GainOutput; callId: string | null }>;
}

export interface MacroProposal {
  candidates: OptimisationCandidate[];
  /** Appel `optimisation.propose` (provenance des optimisations). */
  proposeCallId: string | null;
  skipped: SkippedOptimisation[];
}

/**
 * Une manche pour un macroprocessus : `optimisation.propose`, traduction des actions en ChangeSets
 * (code), un appel `gain.parameters` par optimisation, puis le calcul déterministe des gains et de
 * l'effort. Rien n'est écrit : l'appelant écrit le ChangeSet `optimisation`.
 */
export async function proposeForMacro(
  head: BusinessModel,
  macroId: string,
  caller: PipelineCaller,
  at: string,
): Promise<MacroProposal> {
  const input = buildOptimisationInput(head, macroId);
  if (input.findings.length === 0) return { candidates: [], proposeCallId: null, skipped: [] };
  const proposed = await caller.propose(input);
  return chargeCandidates(head, macroId, proposed, caller, at, undefined);
}

/**
 * Alternative à une optimisation refusée par le validateur (WP-23) : `optimisation.alternative`
 * (mêmes constats, sans l'optimisation refusée ni ses dépendantes), puis le même chiffrage que
 * `proposeForMacro`. Le candidat porte `alternativeOf`. Rien n'est écrit.
 */
export async function proposeAlternative(
  head: BusinessModel,
  rejected: Optimisation,
  validatorComment: string | undefined,
  caller: PipelineCaller,
  at: string,
): Promise<MacroProposal> {
  const built = buildAlternativeInput(head, rejected, validatorComment);
  if (built === null || caller.alternative === undefined) {
    return { candidates: [], proposeCallId: null, skipped: [] };
  }
  const proposed = await caller.alternative(built.input);
  return chargeCandidates(head, built.macro.id, proposed, caller, at, rejected.id);
}

async function chargeCandidates(
  head: BusinessModel,
  macroId: string,
  proposed: { output: OptimisationOutput; callId: string | null },
  caller: PipelineCaller,
  at: string,
  alternativeOf: string | undefined,
): Promise<MacroProposal> {
  const { resolved, skipped } = resolveOptimisationOutput({
    head,
    output: proposed.output,
    aiCallId: proposed.callId,
    at,
  });
  const candidates: OptimisationCandidate[] = [];
  const dropped = new Set<string>();
  for (const r of resolved) {
    try {
      const run = await caller.gain(buildGainInput(head, macroId, r, RATIOS));
      const parameters: GainParameters = resolveGainOutput(head, run.output);
      candidates.push({
        key: r.key,
        label: r.label,
        ...(r.description === undefined ? {} : { description: r.description }),
        findingIds: r.findingIds,
        ...(alternativeOf === undefined ? {} : { alternativeOf }),
        ...(r.automationType === undefined ? {} : { automationType: r.automationType }),
        changeSet: r.changeSet,
        touchedElementIds: r.touchedElementIds,
        dependsOnIds: r.dependsOnIds,
        dependsOnKeys: r.dependsOnKeys,
        gain: computeGain(parameters),
        effort: buildEffort(r.effort.drivers, r.capabilityIds, r.effort.justification),
        rationale: r.rationale,
      });
    } catch (error) {
      if (!(error instanceof GainError)) throw error;
      dropped.add(r.key);
      skipped.push({ key: r.key, reason: error.message });
    }
  }
  // Une optimisation écartée ne peut plus être une dépendance.
  for (const c of candidates) c.dependsOnKeys = c.dependsOnKeys.filter((k) => !dropped.has(k));
  return { candidates, proposeCallId: proposed.callId, skipped };
}

export { optimisationProposePipeline, optimisationAlternativePipeline, gainParametersPipeline };
