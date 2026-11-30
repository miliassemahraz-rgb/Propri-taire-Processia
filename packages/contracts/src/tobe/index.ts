import { z } from 'zod';
import type { MissionPhase } from '../admin/index.js';
import type { SubmissionDto } from '../validation/index.js';

/**
 * Contrats de la validation du TO-BE élément par élément (WP-23, spécification 2.7) : décisions du
 * validateur, aperçu de la cascade, clôture et alternative proposée par le consultant.
 */

/** État d'une optimisation dans la validation (voir `optimisationStates`, `packages/model`). */
export const TOBE_STATES = [
  'undecided',
  'accepted',
  'accepted_with_reservation',
  'rejected',
] as const;
export type ToBeState = (typeof TOBE_STATES)[number];

/** Raisons précises d'un conflit (409) de la validation du TO-BE. */
export const TOBE_CONFLICT_REASONS = [
  /** La cascade a changé depuis l'aperçu montré au validateur : il doit la relire. */
  'CASCADE_CHANGED',
  /** Accepter une optimisation dont une dépendance est refusée. */
  'DEPENDENCY_REJECTED',
  /** Accepter une alternative et l'optimisation qu'elle remplace. */
  'ALTERNATIVE_EXCLUSIVE',
  /** Clôture impossible : optimisation à décider, ou dépendance non acceptée. */
  'CLOSURE_BLOCKED',
  /** La décision n'est plus modifiable : la validation du TO-BE est close. */
  'TOBE_CLOSED',
  /** L'optimisation n'a pas de refus direct en vigueur : pas d'alternative à proposer. */
  'NOT_REJECTED_DIRECTLY',
  /** Une alternative existe déjà pour cette optimisation. */
  'ALTERNATIVE_EXISTS',
  /** La recomposition du TO-BE a échoué (ChangeSet inapplicable). */
  'COMPOSITION_FAILED',
  'ALTERNATIVE_IN_PROGRESS',
] as const;
export type ToBeConflictReason = (typeof TOBE_CONFLICT_REASONS)[number];

/** Référence lisible à une optimisation, un constat ou un élément. */
export interface ToBeRefDto {
  id: string;
  code: string;
  label: string;
}

export interface ToBeRangeDto {
  low: number;
  high: number;
  unit: string;
}

/** Décision en vigueur d'une optimisation. */
export interface ToBeDecisionDto {
  value: 'accepted' | 'rejected';
  cause: 'direct' | 'cascade';
  /** Optimisation dont le refus a entraîné celui-ci (cause `cascade`). */
  cascadeFrom: ToBeRefDto | null;
  comment: string | null;
  by: { id: string; name: string };
  at: string;
  /** Manche (soumission) dans laquelle la décision a été prise. */
  round: number;
  /** La soumission de la décision est close : elle n'est plus modifiable. */
  locked: boolean;
}

export interface ToBeOptimisationDto {
  id: string;
  code: string;
  label: string;
  description: string | null;
  findings: ToBeRefDto[];
  gain: {
    score: number;
    costEurPerYear: ToBeRangeDto | null;
    timeHoursPerYear: ToBeRangeDto | null;
    formula: string;
  };
  effort: { score: number; justification: string };
  quickWin: boolean;
  /** Dépendances directes (la validation les affiche avant la décision). */
  dependsOn: ToBeRefDto[];
  /** Optimisations qui seraient refusées en cascade si celle-ci l'est (transitives, hors refusées). */
  dependents: ToBeRefDto[];
  /** Éléments existants que l'optimisation modifie (version figée de l'AS-IS). */
  touched: ToBeRefDto[];
  addedCount: number;
  /** Optimisation remplacée par celle-ci (alternative), ou `null`. */
  alternativeOf: ToBeRefDto | null;
  /** Alternatives de la version figée (celles que le validateur voit). */
  alternatives: ToBeRefDto[];
  /**
   * Une alternative existe dans le travail en cours des consultants (pas encore soumise) : pour ne
   * pas en proposer une seconde. Toujours `false` pour le validateur, qui ne lit que la version figée.
   */
  alternativeProposed: boolean;
  state: ToBeState;
  decision: ToBeDecisionDto | null;
}

export const TOBE_CLOSURE_BLOCKERS = ['UNDECIDED', 'DEPENDENCY_NOT_ACCEPTED'] as const;
export interface ToBeClosureBlockerDto {
  code: (typeof TOBE_CLOSURE_BLOCKERS)[number];
  optimisation: ToBeRefDto;
  dependencies: ToBeRefDto[];
}

/** Vue de la soumission `to_be` : le contenu que le validateur décide, optimisation par optimisation. */
export interface ToBeReviewDto {
  submissionId: string;
  round: number;
  status: SubmissionDto['status'];
  modelVersion: number;
  optimisations: ToBeOptimisationDto[];
  counts: { accepted: number; reserved: number; rejected: number; undecided: number };
  /** Raisons pour lesquelles la clôture est impossible (vide : possible). */
  blockers: ToBeClosureBlockerDto[];
  /** Version du TO-BE recomposé, quand la soumission est close. */
  compositionVersion: number | null;
}

export const decideOptimisationSchema = z.object({
  value: z.enum(['accepted', 'rejected']),
  comment: z.string().trim().max(2000).optional(),
  /**
   * Identifiants des optimisations que le validateur a vues dans l'aperçu de la cascade : le refus
   * n'est enregistré que si la cascade du moment est la même (sinon 409 `CASCADE_CHANGED`).
   */
  cascadeIds: z.array(z.string().min(1)).max(200).optional(),
});
export type DecideOptimisationRequest = z.infer<typeof decideOptimisationSchema>;

export interface CascadePreviewDto {
  optimisation: ToBeRefDto;
  /** Optimisations refusées en plus, avec leur état actuel. */
  affected: (ToBeRefDto & { state: ToBeState })[];
}

export interface DecideOptimisationResult {
  /** Optimisations refusées en cascade par cette décision. */
  cascaded: ToBeRefDto[];
  review: ToBeReviewDto;
}

export const closeToBeSchema = z.object({
  comment: z.string().trim().max(2000).optional(),
});
export type CloseToBeRequest = z.infer<typeof closeToBeSchema>;

export interface CloseToBeResult {
  /** Version du TO-BE recomposé (cause `to_be_composition`). */
  version: number;
  acceptedCount: number;
  rejectedCount: number;
  /** Diagrammes BPMN du TO-BE (L0, L1…, L2…), lisibles par `GET bpmn/:id?version=`. */
  diagrams: string[];
  /** Phase de la mission après la clôture : `application` (WP-28, ADR 0038). */
  phase: MissionPhase;
  submission: SubmissionDto;
}

export interface ProposeAlternativeResult {
  /** Version qui contient l'alternative (hypothèse à confirmer par le consultant). */
  version: number;
  alternative: ToBeRefDto;
}
