import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import { appKindRank, type AppElementKind } from '../schema/kinds.js';

/** Comparaison naturelle et indépendante de la langue de la machine (« ENT-2 » avant « ENT-10 »). */
export function compareNatural(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g;
  const pa = a.match(re) ?? [];
  const pb = b.match(re) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i] as string;
    const y = pb[i] as string;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

export interface Sortable {
  kind: AppElementKind;
  code: string;
  id: string;
}

/** Ordre stable : type (ordre de dépendance), code (naturel), identifiant. */
export function compareAppElements(a: Sortable, b: Sortable): number {
  return (
    appKindRank(a.kind) - appKindRank(b.kind) ||
    compareNatural(a.code, b.code) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Éléments d'un type, dans l'ordre stable. */
export function appElementsOfKind<K extends AppElementKind>(
  model: AppModel,
  kind: K,
): Extract<AppElement, { kind: K }>[] {
  return Object.values(model.elements)
    .filter((e): e is Extract<AppElement, { kind: K }> => e.kind === kind)
    .sort(compareAppElements);
}

/** Tous les éléments, dans l'ordre stable. */
export function sortedAppElements(model: AppModel): AppElement[] {
  return Object.values(model.elements).sort(compareAppElements);
}
