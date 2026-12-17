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

interface LabelledStep {
  command: string;
  script: string | null;
  category: string | null;
}

/**
 * Libellés lisibles des étapes d'un passage, distincts entre eux : la catégorie (ou, sans catégorie,
 * le script ou la commande) ; si plusieurs étapes partagent un libellé, le script ou la commande
 * est ajouté entre parenthèses, et à défaut un numéro.
 */
export function stepLabels(
  steps: readonly LabelledStep[],
  categoryLabel: (category: string) => string,
): string[] {
  const bases = steps.map((s) =>
    s.category === null ? (s.script ?? s.command) : categoryLabel(s.category),
  );
  const seen = new Map<string, number>();
  for (const base of bases) seen.set(base, (seen.get(base) ?? 0) + 1);
  const withName = bases.map((base, i) => {
    const step = steps[i];
    const name = step === undefined ? base : (step.script ?? step.command);
    return (seen.get(base) ?? 0) > 1 && name !== base ? `${base} (${name})` : base;
  });
  const counts = new Map<string, number>();
  for (const label of withName) counts.set(label, (counts.get(label) ?? 0) + 1);
  const index = new Map<string, number>();
  return withName.map((label) => {
    if ((counts.get(label) ?? 0) <= 1) return label;
    const n = (index.get(label) ?? 0) + 1;
    index.set(label, n);
    return `${label} (${n})`;
  });
}
