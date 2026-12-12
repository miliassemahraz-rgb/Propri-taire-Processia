import type { SubmissionBlocker, SubmissionDesignPreviewDto } from '@processia/contracts';
import {
  checkAppCoherence,
  listMockupScreens,
  type AppModel,
  type BusinessModel,
} from '@processia/model';

/**
 * Ce que la soumission de la conception (`app_design`, WP-30) figerait : le modèle de
 * l'application à sa tête et les maquettes de ses écrans. Fonction pure, testée sans base.
 */
export function appDesignScope(
  app: AppModel,
  toBe: BusinessModel,
  readyScreenIds: ReadonlySet<string>,
): SubmissionDesignPreviewDto {
  const elements = Object.values(app.elements);
  const screens = listMockupScreens(app);
  return {
    elementCount: elements.length,
    screenCount: screens.length,
    mockupCount: screens.filter((s) => readyScreenIds.has(s.id)).length,
    hypothesisCount: elements.filter((e) => e.status.value === 'hypothesis').length,
    errorCount: checkAppCoherence(app, { toBe }).filter((i) => i.severity === 'error').length,
  };
}

/** Raison pour laquelle la conception ne peut pas être soumise, ou `null` (ordre : du plus fondamental au plus fin). */
export function designBlocker(scope: SubmissionDesignPreviewDto): SubmissionBlocker | null {
  if (scope.elementCount === 0) return 'EMPTY_MODEL';
  if (scope.hypothesisCount > 0) return 'HYPOTHESES_PENDING';
  if (scope.errorCount > 0) return 'APP_INCOHERENT';
  if (scope.screenCount === 0 || scope.mockupCount < scope.screenCount) return 'MOCKUPS_MISSING';
  return null;
}
