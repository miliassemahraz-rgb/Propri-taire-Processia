import type {
  CascadePreviewDto,
  ToBeOptimisationDto,
  ToBeRefDto,
  ToBeReviewDto,
  ToBeState,
} from '@processia/contracts';
import { t } from '@processia/i18n';
import { formatNumber } from './optimisations';

/** Validation du TO-BE (WP-23) : fonctions pures de l'interface, testées sans navigateur. */

/** Une liste de références lisible : « OPT-02, OPT-03 ». */
export const refList = (refs: readonly ToBeRefDto[]): string => refs.map((r) => r.code).join(', ');

/** Dépendances directes d'une optimisation qui ne sont pas (encore) acceptées. */
export function pendingDependencies(
  review: Pick<ToBeReviewDto, 'optimisations'>,
  optimisation: ToBeOptimisationDto,
): ToBeRefDto[] {
  const state = new Map(review.optimisations.map((o) => [o.id, o.state] as const));
  return optimisation.dependsOn.filter((d) => state.get(d.id) !== 'accepted');
}

/** Dépendances directes refusées : l'optimisation ne peut pas être acceptée (le serveur le refuse). */
export function rejectedDependencies(
  review: Pick<ToBeReviewDto, 'optimisations'>,
  optimisation: ToBeOptimisationDto,
): ToBeRefDto[] {
  const state = new Map(review.optimisations.map((o) => [o.id, o.state] as const));
  return optimisation.dependsOn.filter((d) => state.get(d.id) === 'rejected');
}

/** Texte de l'état : « À décider », « Acceptée sous réserve de OPT-01 », « Refusée en cascade (dépend de OPT-01) ». */
export function stateText(
  review: Pick<ToBeReviewDto, 'optimisations'>,
  optimisation: ToBeOptimisationDto,
): string {
  switch (optimisation.state) {
    case 'undecided':
      return t('validation.toBe.state.undecided');
    case 'accepted':
      return t('validation.toBe.state.accepted');
    case 'accepted_with_reservation':
      return t('validation.toBe.state.reserved', {
        dependencies: refList(pendingDependencies(review, optimisation)),
      });
    case 'rejected':
      return optimisation.decision?.cause === 'cascade'
        ? t('validation.toBe.state.cascade', {
            code: optimisation.decision.cascadeFrom?.code ?? '',
          })
        : t('validation.toBe.state.rejected');
  }
}

/** Ton visuel de l'état (classe CSS : couleur et pas la couleur seule, le texte reste affiché). */
export const stateTone = (state: ToBeState): 'neutral' | 'success' | 'warning' | 'danger' =>
  state === 'accepted'
    ? 'success'
    : state === 'accepted_with_reservation'
      ? 'warning'
      : state === 'rejected'
        ? 'danger'
        : 'neutral';

/** Texte d'état d'une optimisation de l'aperçu de cascade (liste de la boîte de confirmation). */
export function cascadeItemText(item: CascadePreviewDto['affected'][number]): string {
  const state: Record<ToBeState, string> = {
    undecided: t('validation.toBe.state.undecided'),
    accepted: t('validation.toBe.state.accepted'),
    accepted_with_reservation: t('validation.toBe.state.reservedShort'),
    rejected: t('validation.toBe.state.rejected'),
  };
  return t('validation.toBe.cascade.item', {
    code: item.code,
    label: item.label,
    state: state[item.state],
  });
}

/** « de 720 à 4 320 €/an » à partir d'une fourchette, ou `null`. */
export function rangeText(
  key: 'validation.toBe.card.cost' | 'validation.toBe.card.time',
  range: { low: number; high: number; unit: string } | null,
): string | null {
  if (range === null) return null;
  return t(key, {
    low: formatNumber(range.low),
    high: formatNumber(range.high),
    unit: range.unit,
  });
}

/**
 * Optimisations refusées directement et sans alternative : le consultant peut en proposer une
 * (spécification 2.7, règle 6). Vide une fois la validation close.
 */
export function needsAlternative(
  review: Pick<ToBeReviewDto, 'optimisations' | 'status' | 'compositionVersion'>,
): ToBeOptimisationDto[] {
  if (review.status === 'closed' || review.compositionVersion !== null) return [];
  return review.optimisations.filter(
    (o) =>
      o.state === 'rejected' &&
      o.decision?.cause === 'direct' &&
      !o.decision.locked &&
      o.alternatives.length === 0 &&
      !o.alternativeProposed,
  );
}

/** Texte d'un blocage de clôture (liste lue sous le bouton « Clore »). */
export function blockerText(blocker: ToBeReviewDto['blockers'][number]): string {
  return blocker.code === 'UNDECIDED'
    ? t('validation.toBe.close.blockerUndecided', { code: blocker.optimisation.code })
    : t('validation.toBe.close.blockerDependency', {
        code: blocker.optimisation.code,
        dependencies: refList(blocker.dependencies),
      });
}
