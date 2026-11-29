import type { BusinessModel } from '../schema/business-model.js';
import type { Element } from '../schema/element.js';
import type { Optimisation } from '../schema/optimisation.js';
import type { OptimisationDecision } from '../schema/validation.js';
import { tryComposeToBe, type ComposeError } from './compose.js';
import { type ClosureBlocker, activeDecisions, closureBlockers } from './decision.js';
import { diffModels } from './diff.js';
import type { DependencyNode } from './graph.js';
import { confirmedOptimisations } from './optimisations.js';

/** Types d'éléments que la clôture ne « valide » pas : le diagnostic reste tel quel. */
const NOT_PROMOTED = new Set(['finding', 'optimisation', 'discrepancy']);

/** Nœuds du graphe de décision : les optimisations soumises (confirmées), avec leurs dépendances. */
export function decisionGraph(model: BusinessModel): DependencyNode[] {
  return confirmedOptimisations(model).map((o) => ({
    id: o.id,
    code: o.code,
    dependsOn: o.dependsOn,
  }));
}

/** Optimisations acceptées (décision en vigueur), dans l'ordre des codes. */
export function acceptedOptimisations(
  model: BusinessModel,
  decisions: readonly OptimisationDecision[],
): Optimisation[] {
  const active = activeDecisions(decisions);
  return confirmedOptimisations(model).filter((o) => active.get(o.id)?.value === 'accepted');
}

/** Identifiants des optimisations refusées (directement ou en cascade) par une décision en vigueur. */
export function rejectedOptimisationIds(decisions: readonly OptimisationDecision[]): Set<string> {
  const out = new Set<string>();
  for (const [id, d] of activeDecisions(decisions)) if (d.value === 'rejected') out.add(id);
  return out;
}

/**
 * Une alternative et l'optimisation qu'elle remplace s'excluent : accepter l'une alors que l'autre
 * est acceptée est refusé. Renvoie l'identifiant de l'optimisation acceptée en conflit, ou `null`.
 */
export function exclusiveAcceptedPeer(
  model: BusinessModel,
  optimisationId: string,
  decisions: readonly OptimisationDecision[],
): string | null {
  const active = activeDecisions(decisions);
  const self = model.elements[optimisationId];
  if (self?.kind !== 'optimisation') return null;
  for (const other of confirmedOptimisations(model)) {
    if (other.id === optimisationId) continue;
    const linked = other.alternativeOf === optimisationId || self.alternativeOf === other.id;
    if (linked && active.get(other.id)?.value === 'accepted') return other.id;
  }
  return null;
}

export type FinalComposeError =
  { code: 'CLOSURE_BLOCKED'; blockers: ClosureBlocker[] } | ComposeError;

export type FinalComposeResult =
  | {
      ok: true;
      model: BusinessModel;
      order: string[];
      acceptedIds: string[];
      rejectedIds: string[];
      /** Éléments dont le contenu change dans le TO-BE (ajoutés ou modifiés par une optimisation acceptée). */
      changedIds: string[];
    }
  | { ok: false; error: FinalComposeError };

/**
 * Recomposition du TO-BE à la clôture (spécification 2.7, règle 7). Part du modèle de tête, y
 * applique les seules optimisations acceptées (`tryComposeToBe` : ordre topologique, puis code), puis :
 *  - les éléments ajoutés ou modifiés par une optimisation acceptée passent à `validated` : le
 *    validateur a accepté l'optimisation, et leurs codes provisoires (`~n`) sont déjà remplacés ;
 *  - chaque optimisation décidée reçoit le reflet de la décision (`decision`), les acceptées
 *    passent à `validated`.
 * Pure et déterministe. Échoue si une optimisation reste à décider ou si une acceptée dépend d'une
 * optimisation non acceptée.
 */
export function composeFinalToBe(input: {
  model: BusinessModel;
  decisions: readonly OptimisationDecision[];
  submissionId: string;
  by: string;
  at: string;
}): FinalComposeResult {
  const { model, decisions, submissionId, by, at } = input;
  const scope = confirmedOptimisations(model);
  const blockers = closureBlockers(decisionGraph(model), decisions);
  if (blockers.length > 0) return { ok: false, error: { code: 'CLOSURE_BLOCKED', blockers } };

  const active = activeDecisions(decisions);
  const accepted = scope.filter((o) => active.get(o.id)?.value === 'accepted');
  const composed = tryComposeToBe(model, accepted);
  if (!composed.ok) return { ok: false, error: composed.error };

  const version = composed.model.version;
  const next: BusinessModel = { ...composed.model, elements: { ...composed.model.elements } };
  // Validation par le client : `changedAfterValidation` ne survit pas à la validation du TO-BE.
  const validated = (status: Element['status']): Element['status'] => {
    const { changedAfterValidation: _dropped, ...rest } = status;
    return {
      ...rest,
      value: 'validated',
      decidedBy: by,
      decidedAt: at,
      validatedInSubmission: submissionId,
    };
  };

  const drift = diffModels(model, composed.model);
  const changedIds = [...drift.added, ...drift.modified.map((m) => m.id)]
    .filter((id) => {
      const el = next.elements[id];
      return el !== undefined && !NOT_PROMOTED.has(el.kind);
    })
    .sort();
  for (const id of changedIds) {
    const el = next.elements[id] as Element;
    next.elements[id] = {
      ...el,
      status: validated(el.status),
      meta: { ...el.meta, updatedInVersion: version },
    } as Element;
  }

  for (const o of scope) {
    const d = active.get(o.id);
    if (d === undefined) continue;
    const current = next.elements[o.id] as Optimisation;
    next.elements[o.id] = {
      ...current,
      status: d.value === 'accepted' ? validated(current.status) : current.status,
      decision: {
        value: d.value,
        cause: d.cause,
        ...(d.cascadeFrom === undefined ? {} : { cascadeFrom: d.cascadeFrom }),
        submissionId,
        ...(d.comment === undefined ? {} : { comment: d.comment }),
        at: d.at,
        by: d.by,
      },
      meta: { ...current.meta, updatedInVersion: version },
    } as Optimisation;
  }

  return {
    ok: true,
    model: next,
    order: composed.order,
    acceptedIds: accepted.map((o) => o.id),
    rejectedIds: scope.filter((o) => active.get(o.id)?.value === 'rejected').map((o) => o.id),
    changedIds,
  };
}
