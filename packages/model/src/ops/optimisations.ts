import type { BusinessModel } from '../schema/business-model.js';
import type { Optimisation } from '../schema/optimisation.js';
import {
  dependenciesOf,
  detectOptimisationConflicts,
  findDependencyCycle,
  type OptimisationConflict,
} from './graph.js';

/**
 * Seuils de la matrice gain × effort et des « gains rapides » (spécification 2.4, [PO-9]) : un gain
 * rapide a une note de gain d'au moins `GAIN_QUICK_WIN_MIN_GAIN` et une note d'effort d'au plus
 * `GAIN_QUICK_WIN_MAX_EFFORT`.
 */
export const QUICK_WIN_MIN_GAIN = 4;
export const QUICK_WIN_MAX_EFFORT = 2;

export const isQuickWin = (gainScore: number, effortScore: number): boolean =>
  gainScore >= QUICK_WIN_MIN_GAIN && effortScore <= QUICK_WIN_MAX_EFFORT;

export interface MatrixPoint {
  id: string;
  code: string;
  label: string;
  /** Note de gain, 1 à 5. */
  gain: number;
  /** Note d'effort, 1 à 5. */
  effort: number;
  quickWin: boolean;
}

const byCode = (a: { code: string }, b: { code: string }): number =>
  a.code.localeCompare(b.code, 'fr', { numeric: true });

/**
 * Points de la matrice gain × effort : une optimisation par point, ordonnés par gain décroissant,
 * effort croissant, puis code. La matrice graphique et le tableau équivalent lisent cette même
 * liste : leurs positions ne peuvent pas diverger (WP-22, critère 5).
 */
export function buildMatrix(optimisations: readonly Optimisation[]): MatrixPoint[] {
  return optimisations
    .map((o): MatrixPoint => ({
      id: o.id,
      code: o.code,
      label: o.label,
      gain: o.gain.score,
      effort: o.effort.score,
      quickWin: isQuickWin(o.gain.score, o.effort.score),
    }))
    .sort((a, b) => b.gain - a.gain || a.effort - b.effort || byCode(a, b));
}

/** Optimisations retenues pour une soumission : celles que le consultant a confirmées. */
export const confirmedOptimisations = (model: BusinessModel): Optimisation[] =>
  Object.values(model.elements)
    .filter((e): e is Optimisation => e.kind === 'optimisation' && e.status.value === 'confirmed')
    .sort(byCode);

/** Optimisations à examiner (non rejetées) : proposées par l'outil ou confirmées. */
export const liveOptimisations = (model: BusinessModel): Optimisation[] =>
  Object.values(model.elements)
    .filter((e): e is Optimisation => e.kind === 'optimisation')
    .sort(byCode);

export type ToBeIssueCode =
  'NO_OPTIMISATION' | 'DEPENDENCY_CYCLE' | 'OPTIMISATION_CONFLICT' | 'DEPENDENCY_NOT_CONFIRMED';

export interface ToBeIssues {
  /** Nombre d'optimisations confirmées, qui seront soumises. */
  confirmedCount: number;
  /** Nombre d'optimisations encore à décider (hypothèses). */
  pendingCount: number;
  /** Cycle de dépendances (identifiants, le premier répété à la fin), ou `null`. */
  cycle: string[] | null;
  /** Conflits non déclarés entre optimisations confirmées. */
  conflicts: OptimisationConflict[];
  /** Optimisation confirmée dont une dépendance n'est pas confirmée. */
  unconfirmedDependencies: { optimisationId: string; dependencyIds: string[] }[];
  /** Raisons qui bloquent la soumission, la plus utile à lire d'abord ; vide : soumission possible. */
  blockers: ToBeIssueCode[];
}

/**
 * Contrôles de la soumission du TO-BE (spécification 2.7, règles 1 et 7) : au moins une
 * optimisation confirmée, graphe de dépendances acyclique, aucun conflit non déclaré (mêmes
 * éléments touchés sans dépendance), et chaque dépendance d'une optimisation confirmée est
 * elle-même confirmée (sinon le validateur ne la verrait pas). Pur : le serveur et la page
 * appliquent la même règle. `ignoreIds` écarte les optimisations déjà refusées par le validateur
 * (nouvelle manche : elles ne seront pas recomposées, leurs conflits n'ont plus d'objet).
 */
export function toBeIssues(
  model: BusinessModel,
  options: { ignoreIds?: ReadonlySet<string> } = {},
): ToBeIssues {
  const ignored = options.ignoreIds;
  const all = liveOptimisations(model).filter((o) => ignored?.has(o.id) !== true);
  const confirmed = all.filter((o) => o.status.value === 'confirmed');
  const confirmedIds = new Set(confirmed.map((o) => o.id));
  const cycle = findDependencyCycle(
    all.map((o) => ({ id: o.id, code: o.code, dependsOn: o.dependsOn })),
  );
  const conflicts = detectOptimisationConflicts(confirmed);
  const unconfirmedDependencies = confirmed.flatMap((o) => {
    const missing = o.dependsOn.filter((id) => !confirmedIds.has(id));
    return missing.length === 0 ? [] : [{ optimisationId: o.id, dependencyIds: missing }];
  });
  const blockers: ToBeIssueCode[] = [];
  if (cycle !== null) blockers.push('DEPENDENCY_CYCLE');
  if (conflicts.length > 0) blockers.push('OPTIMISATION_CONFLICT');
  if (unconfirmedDependencies.length > 0) blockers.push('DEPENDENCY_NOT_CONFIRMED');
  if (confirmed.length === 0) blockers.push('NO_OPTIMISATION');
  return {
    confirmedCount: confirmed.length,
    pendingCount: all.length - confirmed.length,
    cycle,
    conflicts,
    unconfirmedDependencies,
    blockers,
  };
}

/**
 * Chaînes de dépendances : pour chaque optimisation, les optimisations dont elle dépend, directement
 * ou non, par code. Sert à la liste (« dépend de ») et aux tests de la chaîne A ← B ← C.
 */
export function dependencyChains(optimisations: readonly Optimisation[]): Map<string, string[]> {
  const nodes = optimisations.map((o) => ({ id: o.id, code: o.code, dependsOn: o.dependsOn }));
  const byId = new Map(optimisations.map((o) => [o.id, o]));
  const out = new Map<string, string[]>();
  for (const o of optimisations) {
    out.set(
      o.id,
      dependenciesOf(nodes, o.id)
        .map((id) => byId.get(id)?.code ?? id)
        .sort((a, b) => a.localeCompare(b, 'fr', { numeric: true })),
    );
  }
  return out;
}
