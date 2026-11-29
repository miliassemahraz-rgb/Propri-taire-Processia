import {
  buildMatrix,
  confirmedOptimisations,
  diagramOfElement,
  liveOptimisations,
  toBeIssues,
  type BusinessModel,
  type CalcAssumption,
  type MatrixPoint,
  type Optimisation,
  type Range,
  type ToBeIssues,
} from '@processia/model';
import { buildPreview, type DialoguePreview } from './dialogue';

/** TO-BE (préparation, WP-22) : fonctions pures de la page. */

export { buildMatrix, confirmedOptimisations, liveOptimisations, toBeIssues };
export type { MatrixPoint, ToBeIssues };

/** Optimisations du modèle, par code (`OPT-2` avant `OPT-10`). */
export const optimisationsOf = (model: BusinessModel | null): Optimisation[] =>
  model === null ? [] : liveOptimisations(model);

const number = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
export const formatNumber = (value: number): string => number.format(value);

/** « 720 – 4 320 €/an » : une fourchette lisible, ou la valeur seule si les bornes se rejoignent. */
export function formatRange(range: Range | undefined): string | null {
  if (range === undefined) return null;
  const unit = ` ${range.unit}`;
  return range.low === range.high
    ? `${formatNumber(range.low)}${unit}`
    : `${formatNumber(range.low)} – ${formatNumber(range.high)}${unit}`;
}

/** Valeur d'une hypothèse de calcul avec son unité (« 240 occurrences/an », « 0,5 part »). */
export const formatAssumption = (assumption: CalcAssumption): string =>
  `${formatNumber(assumption.value)}${assumption.unit === '' ? '' : ` ${assumption.unit}`}`;

export interface OptimisationRelations {
  /** Codes des optimisations dont elle dépend. */
  dependsOn: string[];
  /** Codes des optimisations qui dépendent d'elle. */
  requiredBy: string[];
}

export function relationsOf(
  all: readonly Optimisation[],
  optimisation: Optimisation,
): OptimisationRelations {
  const code = (id: string): string => all.find((o) => o.id === id)?.code ?? id;
  const byCode = (a: string, b: string): number => a.localeCompare(b, 'fr', { numeric: true });
  return {
    dependsOn: optimisation.dependsOn.map(code).sort(byCode),
    requiredBy: all
      .filter((o) => o.dependsOn.includes(optimisation.id))
      .map((o) => o.code)
      .sort(byCode),
  };
}

export interface TouchedElement {
  id: string;
  code: string;
  label: string;
  /** Lien vers l'élément sur la cartographie, `null` s'il n'y est pas dessiné. */
  href: string | null;
}

/** Éléments de l'AS-IS qu'une optimisation modifie ou retire, avec le lien qui les montre. */
export function touchedElements(
  model: BusinessModel,
  missionId: string,
  optimisation: Optimisation,
): TouchedElement[] {
  return optimisation.touchedElementIds.flatMap((id) => {
    const element = model.elements[id];
    if (element === undefined) return [];
    const diagram = diagramOfElement(model, id);
    return [
      {
        id,
        code: element.code,
        label: element.label,
        href:
          diagram === undefined
            ? null
            : `/missions/${missionId}/cartographie?element=${encodeURIComponent(id)}`,
      },
    ];
  });
}

/** Nombre d'éléments que l'optimisation ajoute à l'AS-IS. */
export const addedCount = (optimisation: Optimisation): number =>
  optimisation.changeSet.ops.filter((op) => op.op === 'add').length;

/**
 * Aperçu avant/après d'une optimisation sur la version affichée : son ChangeSet est appliqué à une
 * copie (fonction pure du paquet modèle), rien n'est enregistré. `null` si elle ne s'applique pas.
 */
export function optimisationPreview(
  model: BusinessModel,
  optimisation: Optimisation,
): DialoguePreview | null {
  return buildPreview(
    { id: optimisation.id, changeSet: { ...optimisation.changeSet, baseVersion: model.version } },
    model,
  );
}

/** Constats confirmés sans optimisation : de quoi lancer la proposition. */
export function untreatedConfirmedFindings(model: BusinessModel | null): number {
  if (model === null) return 0;
  const covered = new Set<string>();
  for (const e of Object.values(model.elements)) {
    if (e.kind === 'optimisation') for (const id of e.findingIds) covered.add(id);
  }
  return Object.values(model.elements).filter(
    (e) => e.kind === 'finding' && e.status.value === 'confirmed' && !covered.has(e.id),
  ).length;
}

export const confirmedFindingCount = (model: BusinessModel | null): number =>
  model === null
    ? 0
    : Object.values(model.elements).filter(
        (e) => e.kind === 'finding' && e.status.value === 'confirmed',
      ).length;

// ------------------------------------------------------------------ matrice

export const MATRIX_SCALE = [1, 2, 3, 4, 5] as const;

export const MATRIX_BOX = { width: 560, height: 380, left: 64, right: 540, top: 20, bottom: 320 };

export interface PlacedPoint extends MatrixPoint {
  cx: number;
  cy: number;
}

/** Décalages des points qui partagent une case : une grille serrée autour du centre. */
function cellOffset(index: number, count: number): { dx: number; dy: number } {
  if (count <= 1) return { dx: 0, dy: 0 };
  const perRow = Math.min(count, 3);
  const row = Math.floor(index / perRow);
  const col = index % perRow;
  const rows = Math.ceil(count / perRow);
  return { dx: (col - (perRow - 1) / 2) * 26, dy: (row - (rows - 1) / 2) * 26 };
}

/**
 * Position de chaque point de la matrice (SVG) : la colonne est l'effort, la ligne est le gain
 * (le gain augmente vers le haut). Les points d'une même case se répartissent autour de son centre.
 * Les positions viennent des mêmes notes que le tableau équivalent.
 */
export function placePoints(points: readonly MatrixPoint[]): PlacedPoint[] {
  const { left, right, top, bottom } = MATRIX_BOX;
  const cellW = (right - left) / 5;
  const cellH = (bottom - top) / 5;
  const seen = new Map<string, number>();
  const total = new Map<string, number>();
  for (const p of points) {
    const key = `${p.gain}:${p.effort}`;
    total.set(key, (total.get(key) ?? 0) + 1);
  }
  return points.map((p) => {
    const key = `${p.gain}:${p.effort}`;
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    const { dx, dy } = cellOffset(index, total.get(key) ?? 1);
    return {
      ...p,
      cx: left + (p.effort - 0.5) * cellW + dx,
      cy: bottom - (p.gain - 0.5) * cellH + dy,
    };
  });
}

/** Numéro court d'un code (`OPT-07` donne `07`) pour l'étiquette d'un point. */
export const shortCode = (code: string): string => code.replace(/^[A-Za-z]+-?/, '');
