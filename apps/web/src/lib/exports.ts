import type { BpmnZipScope, ExportsOverviewDto } from '@processia/contracts';

/** Page « Exports » (WP-24) : fonctions pures de l'interface. */

/** Raison pour laquelle un export n'est pas encore possible, ou `null`. */
export type ExportBlock = 'locked' | 'asIsNotValidated' | 'toBeNotClosed' | null;

/** La cartographie, donc l'export BPMN, est ouverte à partir de la phase « mapping ». */
const mappingOpen = (phase: string): boolean => phase !== 'analysis';

/**
 * Le rapport de mission se produit dès que le client a validé l'AS-IS : le TO-BE y figure avec les
 * décisions déjà prises, ou comme « non clos » tant que sa validation n'est pas close.
 */
export function reportBlock(phase: string, overview: ExportsOverviewDto | null): ExportBlock {
  if (!mappingOpen(phase)) return 'locked';
  if (overview !== null && overview.asIsVersion === null) return 'asIsNotValidated';
  return null;
}

/** L'export BPMN d'une version : l'AS-IS validé, ou le TO-BE recomposé à la clôture. */
export function bpmnBlock(
  scope: BpmnZipScope,
  phase: string,
  overview: ExportsOverviewDto | null,
): ExportBlock {
  if (!mappingOpen(phase)) return 'locked';
  if (overview === null) return null;
  if (scope === 'as_is') return overview.asIsVersion === null ? 'asIsNotValidated' : null;
  return overview.toBeVersion === null ? 'toBeNotClosed' : null;
}

/** Version du modèle qu'exportera chaque portée, quand elle existe. */
export function bpmnVersion(
  scope: BpmnZipScope,
  overview: ExportsOverviewDto | null,
): number | null {
  if (overview === null) return null;
  return scope === 'as_is' ? overview.asIsVersion : overview.toBeVersion;
}

/** Nom de fichier proposé par l'en-tête `Content-Disposition`, à défaut `fallback`. */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  const match = header === null ? null : /filename="?([^";]+)"?/.exec(header);
  return match?.[1] ?? fallback;
}
