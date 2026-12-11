import {
  APP_KIND_ORDER,
  type AppElement,
  type AppElementKind,
  type AppModel,
  type AppModelDiff,
} from '@processia/model';

/** Fonctions pures de la page « Conception » (WP-29). */

export interface KindGroup {
  kind: AppElementKind;
  elements: AppElement[];
}

const byCode = (a: AppElement, b: AppElement): number =>
  a.code.localeCompare(b.code, 'fr', { numeric: true });

/** Les éléments du modèle regroupés par type, dans l'ordre de dépendance, triés par code. */
export function groupByKind(model: AppModel | null): KindGroup[] {
  if (model === null) return [];
  const groups: KindGroup[] = [];
  for (const kind of APP_KIND_ORDER) {
    const elements = Object.values(model.elements)
      .filter((e) => e.kind === kind)
      .sort(byCode);
    if (elements.length > 0) groups.push({ kind, elements });
  }
  return groups;
}

export interface StatusCounts {
  total: number;
  hypothesis: number;
  confirmed: number;
}

export function statusCounts(model: AppModel | null): StatusCounts {
  const counts: StatusCounts = { total: 0, hypothesis: 0, confirmed: 0 };
  if (model === null) return counts;
  for (const element of Object.values(model.elements)) {
    counts.total += 1;
    if (element.status.value === 'hypothesis') counts.hypothesis += 1;
    else counts.confirmed += 1;
  }
  return counts;
}

export interface ItemSummary {
  collection: string;
  labels: string[];
}

/** Libellé d'un sous-élément (champ, état, transition...) : son libellé, son nom ou sa clé. */
function itemLabel(item: unknown): string | null {
  if (typeof item === 'string') return item;
  if (typeof item !== 'object' || item === null) return null;
  const record = item as Record<string, unknown>;
  for (const key of ['label', 'name', 'key', 'code']) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

const SKIPPED_COLLECTIONS: ReadonlySet<string> = new Set(['fromIds', 'tags']);

/** Les sous-éléments d'un élément, par propriété : de quoi lire son contenu sans le JSON. */
export function itemSummaries(element: AppElement): ItemSummary[] {
  const summaries: ItemSummary[] = [];
  for (const [collection, value] of Object.entries(element)) {
    if (SKIPPED_COLLECTIONS.has(collection) || !Array.isArray(value) || value.length === 0) {
      continue;
    }
    const labels = value.flatMap((item) => {
      const label = itemLabel(item);
      return label === null ? [] : [label];
    });
    if (labels.length > 0) summaries.push({ collection, labels });
  }
  return summaries;
}

export type DiffChange = 'added' | 'modified' | 'removed';

export interface DiffLine {
  change: DiffChange;
  kind: AppElementKind;
  code: string;
  label: string;
  /** Propriétés modifiées, pour une modification. */
  fields: string[];
}

/** L'aperçu d'une proposition en lignes : ajoutés, modifiés, supprimés (le texte porte le sens). */
export function diffLines(diff: AppModelDiff | null): DiffLine[] {
  if (diff === null) return [];
  return [
    ...diff.added.map((e) => ({
      change: 'added' as const,
      kind: e.kind,
      code: e.code,
      label: e.label,
      fields: [],
    })),
    ...diff.modified
      .filter((e) => e.content || e.items.length > 0)
      .map((e) => ({
        change: 'modified' as const,
        kind: e.kind,
        code: e.code,
        label: e.label,
        fields: e.fields.filter((f) => f !== 'meta'),
      })),
    ...diff.removed.map((e) => ({
      change: 'removed' as const,
      kind: e.kind,
      code: e.code,
      label: e.label,
      fields: [],
    })),
  ];
}
