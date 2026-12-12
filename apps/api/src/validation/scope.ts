import type {
  SubmissionBlocker,
  SubmissionDesignPreviewDto,
  SubmissionKind,
} from '@processia/contracts';
import { MISSION_PHASES, type MissionPhase } from '@processia/contracts';
import {
  deliverableView,
  toBeIssues,
  type BusinessModel,
  type Element,
  type ToBeIssues,
} from '@processia/model';
import { designBlocker } from '../application/design-scope.js';

/**
 * Éléments qui ne sont jamais « validés » par le client : écarts, constats et optimisations
 * (les optimisations sont décidées une à une, WP-23).
 */
const NEVER_VALIDATED = new Set(['discrepancy', 'finding', 'optimisation']);

/**
 * Éléments livrés au validateur dans une version figée : la vue des livrables (`deliverableView`,
 * sans hypothèse ni écart ouvert) privée des types non validables. C'est la seule porte d'entrée
 * du validateur vers le contenu du modèle (PO-52).
 */
export function deliveredElements(model: BusinessModel): Element[] {
  return Object.values(deliveredModel(model).elements).sort((a, b) =>
    a.code.localeCompare(b.code, 'en', { numeric: true }),
  );
}

/**
 * Le modèle que le validateur lit pour une version figée : la vue des livrables privée des types
 * non validables, sans positions (le validateur n'a que les vues simplifiée et textuelle, WP-21).
 * Les références vers un élément retiré ne sont pas nettoyées une seconde fois : un constat ou une
 * optimisation n'est référencé par aucun élément livré.
 */
export function deliveredModel(model: BusinessModel): BusinessModel {
  const view = deliverableView(model);
  return {
    ...view,
    elements: Object.fromEntries(
      Object.entries(view.elements).filter(([, element]) => !NEVER_VALIDATED.has(element.kind)),
    ),
    layout: {},
  };
}

/** Hypothèses non décidées d'une version : exclues des livrables, listées au consultant. */
export function excludedHypotheses(model: BusinessModel): Element[] {
  return Object.values(model.elements)
    .filter((element) => element.status.value === 'hypothesis')
    .sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }));
}

/** Phase de la mission une fois la soumission validée (`null` : pas de changement de phase). */
export const PHASE_AFTER_VALIDATION: Record<SubmissionKind, MissionPhase | null> = {
  analysis_dossier: 'mapping',
  as_is: 'transformation',
  to_be: null,
  // La conception validée ouvre la génération du code (WP-30, ADR 0049).
  app_design: 'generation',
};

/**
 * Phase de la mission une fois la validation du TO-BE close (WP-28, ADR 0038) : la mission entre
 * dans la conception de l'application (incrément 2). Le TO-BE n'est pas « validé » en bloc : la
 * clôture est la fin de sa validation élément par élément.
 */
export const PHASE_AFTER_TOBE_CLOSURE: MissionPhase = 'application';

/** Phase minimale pour soumettre : l'AS-IS suit la cartographie, le TO-BE suit le diagnostic. */
const MIN_PHASE_TO_SUBMIT: Record<SubmissionKind, MissionPhase> = {
  analysis_dossier: 'analysis',
  as_is: 'mapping',
  to_be: 'transformation',
  app_design: 'application',
};

export const phaseRank = (phase: string): number => MISSION_PHASES.indexOf(phase as MissionPhase);

/**
 * Ce qu'une soumission contient : pour l'AS-IS et le dossier, les éléments livrés et les
 * hypothèses exclues ; pour le TO-BE (WP-22), les optimisations confirmées et, exclues, celles qui
 * attendent encore la décision du consultant, avec les contrôles du graphe (cycle, conflits).
 */
export interface SubmissionScope {
  includedCount: number;
  excluded: Element[];
  toBe: ToBeIssues | null;
}

export function submissionScope(
  kind: SubmissionKind,
  model: BusinessModel,
  options: { rejectedIds?: ReadonlySet<string> } = {},
): SubmissionScope {
  if (kind !== 'to_be') {
    return {
      includedCount: deliveredElements(model).length,
      excluded: excludedHypotheses(model),
      toBe: null,
    };
  }
  const toBe = toBeIssues(
    model,
    options.rejectedIds === undefined ? {} : { ignoreIds: options.rejectedIds },
  );
  return {
    includedCount: toBe.confirmedCount,
    excluded: excludedHypotheses(model).filter((element) => element.kind === 'optimisation'),
    toBe,
  };
}

/** Raison d'impossibilité de soumettre, ou `null`. */
export function submissionBlocker(input: {
  kind: SubmissionKind;
  phase: string;
  head: number;
  deliveredCount: number;
  alreadyValidated: boolean;
  /** Contrôles du TO-BE (soumission `to_be`). */
  toBe?: ToBeIssues | null;
  /** Ce que figerait la conception de l'application (soumission `app_design`, WP-30). */
  design?: SubmissionDesignPreviewDto | null;
}): SubmissionBlocker | null {
  if (input.alreadyValidated) return 'ALREADY_VALIDATED';
  if (phaseRank(input.phase) < phaseRank(MIN_PHASE_TO_SUBMIT[input.kind])) return 'WRONG_PHASE';
  if (input.kind === 'app_design') {
    return input.design === undefined || input.design === null
      ? 'EMPTY_MODEL'
      : designBlocker(input.design);
  }
  if (input.head === 0 || (input.kind !== 'to_be' && input.deliveredCount === 0)) {
    return 'EMPTY_MODEL';
  }
  if (input.kind === 'to_be') {
    return input.toBe?.blockers[0] ?? null;
  }
  return null;
}
