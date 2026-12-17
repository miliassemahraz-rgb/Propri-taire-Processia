import type { GenerationCheckFindingDto } from '@processia/contracts';
import { t } from '@processia/i18n';

/**
 * Clé de la révision relue : la page ne garde une différence ouverte ou un acquittement des
 * constats que pour cette révision. Un rafraîchissement qui apporte une autre génération ou une
 * autre révision (correction terminée, relance) les remet à zéro.
 */
export function reviewKey(
  current: { id: string; review: { revision: string } | null } | null,
): string | null {
  return current === null ? null : `${current.id}:${current.review?.revision ?? ''}`;
}

/** Valeur gardée pour une clé précise. */
export interface Keyed<T> {
  key: string | null;
  value: T;
}

/** Valeur de l'état si elle a été posée pour la clé courante, sinon la valeur vide. */
export function keyedValue<T>(state: Keyed<T> | null, key: string | null, empty: T): T {
  return state !== null && state.key === key ? state.value : empty;
}

/** Texte d'un constat des contrôles de Processia, construit côté interface à partir de son code. */
export function findingText(finding: Pick<GenerationCheckFindingDto, 'code' | 'params'>): string {
  const key = `generation.finding.${finding.code}` as 'generation.finding.UNKNOWN';
  try {
    return t(key, finding.params);
  } catch {
    return t('generation.finding.UNKNOWN', { code: finding.code });
  }
}

/** Emplacement d'un constat (fichier, et ligne quand elle est connue) ; `null` sans fichier. */
export function findingWhere(
  finding: Pick<GenerationCheckFindingDto, 'path' | 'line'>,
): string | null {
  if (finding.path === null) return null;
  return finding.line === null
    ? t('generation.finding.atFile', { path: finding.path })
    : t('generation.finding.atLine', { path: finding.path, line: finding.line });
}
