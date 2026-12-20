import type { RecetteScenarioDef, RecetteStep } from '@processia/model';
import { t } from '@processia/i18n';

/**
 * Texte lisible des scénarios de recette (WP-37). Les scénarios sont stockés en étapes
 * structurées (déduites du modèle) ; ce module les écrit en français par le catalogue i18n, pour
 * la page « Recette » comme pour tout rendu destiné au client.
 */

const ACTIONS = ['notify', 'escalate', 'reassign', 'block', 'resume'] as const;
type Action = (typeof ACTIONS)[number];

const isAction = (value: string | undefined): value is Action =>
  ACTIONS.some((candidate) => candidate === value);

function roles(step: RecetteStep): string {
  return step.roles.length === 0 ? t('recette.step.anyone') : step.roles.join(' ou ');
}

/** Une étape écrite en une phrase. */
export function stepText(step: RecetteStep, entity: string): string {
  switch (step.kind) {
    case 'start':
      return t('recette.step.start', { entity, state: step.stateLabel ?? '' });
    case 'transition': {
      const base = t('recette.step.transition', {
        roles: roles(step),
        label: step.label ?? '',
        entity,
        from: step.fromLabel ?? '',
        to: step.toLabel ?? '',
      });
      return step.condition === undefined
        ? base
        : `${base}${t('recette.step.transitionCondition', { condition: step.condition })}`;
    }
    case 'end':
      return t('recette.step.end', { state: step.stateLabel ?? '' });
    case 'trigger':
      if (step.action === 'state_overdue') {
        return t('recette.step.triggerOverdue', {
          state: step.stateLabel ?? '',
          days: step.days ?? 0,
        });
      }
      if (step.action === 'event') {
        return t('recette.step.triggerEvent', { event: step.detail ?? '' });
      }
      return t('recette.step.triggerManual', { entity });
    case 'exception_step':
      return t('recette.step.exceptionStep', {
        roles: roles(step),
        label: step.label ?? '',
        action: isAction(step.action) ? t(`recette.action.${step.action}`) : (step.action ?? ''),
      });
    case 'resume':
      return t('recette.step.resume', { state: step.stateLabel ?? '' });
  }
}

/** Les états traversés par un chemin, du premier au dernier. */
export function pathRoute(definition: RecetteScenarioDef): string[] {
  const route: string[] = [];
  for (const step of definition.steps) {
    if (step.kind === 'start' && step.stateLabel !== undefined) route.push(step.stateLabel);
    if (step.kind === 'transition' && step.toLabel !== undefined) route.push(step.toLabel);
  }
  return route;
}

/** Titre d'un scénario : le chemin parcouru, ou l'exception jouée. */
export function scenarioHeading(definition: RecetteScenarioDef): string {
  if (definition.kind === 'exception') {
    return t('recette.scenarios.exception', {
      workflow: definition.workflowLabel,
      exception: definition.exceptionLabel ?? '',
    });
  }
  return t('recette.scenarios.path', {
    workflow: definition.workflowLabel,
    route: pathRoute(definition).join(' → '),
  });
}
