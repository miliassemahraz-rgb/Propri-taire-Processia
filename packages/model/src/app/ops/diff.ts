import { deepEqual } from '../../ops/diff.js';
import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import type { AppElementKind } from '../schema/kinds.js';
import { compareAppElements, compareNatural } from './sort.js';

/** Élément ajouté, retiré ou modifié, avec de quoi l'afficher sans relire les deux modèles. */
export interface AppDiffEntry {
  id: string;
  kind: AppElementKind;
  code: string;
  label: string;
}

export interface AppItemChange {
  /** Propriété de l'élément qui porte les sous-éléments (`fields`, `states`, `transitions`...). */
  collection: string;
  /** Clé technique du sous-élément. */
  key: string;
  change: 'added' | 'removed' | 'modified';
  /** Propriétés modifiées (changement `modified` seulement). */
  fields?: string[];
}

export interface AppModifiedEntry extends AppDiffEntry {
  /** Propriétés de premier niveau modifiées (hors `meta`), triées. */
  fields: string[];
  /** Vrai si une propriété qui décrit l'application a changé (pas seulement le statut ou l'origine). */
  content: boolean;
  /** Détail des sous-éléments ajoutés, retirés ou modifiés. */
  items: AppItemChange[];
}

export interface AppModelDiff {
  added: AppDiffEntry[];
  removed: AppDiffEntry[];
  modified: AppModifiedEntry[];
  /** Changement de version du TO-BE de référence ; `null` s'il est resté le même. */
  toBeVersion: { from: number; to: number } | null;
}

/** Propriétés qui ne décrivent pas l'application : leur changement ne demande aucun code. */
const NON_CONTENT_FIELDS: ReadonlySet<string> = new Set([
  'meta',
  'provenance',
  'fieldProvenance',
  'status',
  'tags',
]);

/** Sous-éléments identifiés par une clé, par type d'élément. */
export const APP_ITEM_COLLECTIONS: Record<
  AppElementKind,
  readonly { collection: string; key: string }[]
> = {
  app_entity: [
    { collection: 'fields', key: 'key' },
    { collection: 'constraints', key: 'key' },
  ],
  app_role: [],
  app_screen: [{ collection: 'fields', key: 'fieldKey' }],
  app_workflow: [
    { collection: 'states', key: 'key' },
    { collection: 'transitions', key: 'key' },
  ],
  app_rule: [
    { collection: 'inputs', key: 'key' },
    { collection: 'outputs', key: 'key' },
  ],
  app_permission: [
    { collection: 'fieldRestrictions', key: 'fieldKey' },
    { collection: 'delegations', key: 'toRoleId' },
  ],
  app_notification: [],
  app_document_type: [],
  app_indicator: [],
  app_exception: [],
  app_retention: [],
  app_branding: [],
};

type Obj = Record<string, unknown>;

const entry = (e: AppElement): AppDiffEntry => ({
  id: e.id,
  kind: e.kind,
  code: e.code,
  label: e.label,
});

function itemsOf(value: unknown, key: string): Map<string, Obj> {
  const map = new Map<string, Obj>();
  if (!Array.isArray(value)) return map;
  for (const item of value) {
    const k = (item as Obj)[key];
    if (typeof k === 'string') map.set(k, item as Obj);
  }
  return map;
}

function diffItems(before: AppElement, after: AppElement): AppItemChange[] {
  const out: AppItemChange[] = [];
  for (const { collection, key } of APP_ITEM_COLLECTIONS[after.kind]) {
    const a = itemsOf((before as unknown as Obj)[collection], key);
    const b = itemsOf((after as unknown as Obj)[collection], key);
    for (const [k, item] of b) {
      const old = a.get(k);
      if (old === undefined) {
        out.push({ collection, key: k, change: 'added' });
        continue;
      }
      const props = [...new Set([...Object.keys(old), ...Object.keys(item)])]
        .filter((p) => !deepEqual(old[p], item[p]))
        .sort();
      if (props.length > 0) out.push({ collection, key: k, change: 'modified', fields: props });
    }
    for (const k of a.keys()) if (!b.has(k)) out.push({ collection, key: k, change: 'removed' });
  }
  return out.sort(
    (x, y) =>
      compareNatural(x.collection, y.collection) ||
      compareNatural(x.key, y.key) ||
      compareNatural(x.change, y.change),
  );
}

/**
 * Différence entre deux versions du modèle de l'application : éléments ajoutés, retirés,
 * modifiés (par propriété et par sous-élément). Fonction pure et stable : le même couple de
 * modèles donne toujours la même sortie, dans l'ordre des types (dépendances d'abord), puis des
 * codes, quel que soit l'ordre d'insertion des éléments. C'est l'entrée du plan de génération
 * incrémentale et des correspondances de migration.
 */
export function diffAppModel(a: AppModel, b: AppModel): AppModelDiff {
  const added: AppDiffEntry[] = [];
  const removed: AppDiffEntry[] = [];
  const modified: AppModifiedEntry[] = [];
  for (const el of Object.values(b.elements)) {
    if (!(el.id in a.elements)) added.push(entry(el));
  }
  for (const before of Object.values(a.elements)) {
    const after = b.elements[before.id];
    if (after === undefined) {
      removed.push(entry(before));
      continue;
    }
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const fields = [...keys]
      .filter((k) => k !== 'meta')
      .filter((k) => !deepEqual((before as unknown as Obj)[k], (after as unknown as Obj)[k]))
      .sort();
    if (fields.length === 0) continue;
    modified.push({
      ...entry(after),
      fields,
      content: fields.some((f) => !NON_CONTENT_FIELDS.has(f)),
      items: diffItems(before, after),
    });
  }
  return {
    added: added.sort(compareAppElements),
    removed: removed.sort(compareAppElements),
    modified: modified.sort(compareAppElements),
    toBeVersion:
      a.toBeVersion === b.toBeVersion ? null : { from: a.toBeVersion, to: b.toBeVersion },
  };
}

export const isEmptyAppDiff = (d: AppModelDiff): boolean =>
  d.added.length === 0 &&
  d.removed.length === 0 &&
  d.modified.length === 0 &&
  d.toBeVersion === null;
