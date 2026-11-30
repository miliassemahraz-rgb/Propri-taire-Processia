import type { AppElement } from '../schema/element.js';
import type { AppElementKind } from '../schema/kinds.js';
import { compareAppElements } from './sort.js';
import type { AppModel } from '../schema/app-model.js';

/**
 * Références d'un élément vers d'autres éléments du modèle de l'application, par type. Un chemin
 * `a[].b` désigne la propriété `b` de chaque entrée du tableau `a`. La valeur visée est un
 * identifiant ou une liste d'identifiants. Les références vers le TO-BE (`fromIds`) n'y figurent
 * pas : elles visent un autre document.
 */
export const APP_REF_PATHS: Record<AppElementKind, readonly string[]> = {
  app_entity: ['fields[].referenceEntityId', 'fields[].documentTypeId'],
  app_role: [],
  app_screen: ['entityId', 'roleIds', 'workflowId', 'indicatorIds'],
  app_workflow: [
    'entityId',
    'states[].task.assigneeRoleIds',
    'states[].task.escalation.toRoleId',
    'transitions[].roleIds',
    'transitions[].ruleId',
  ],
  app_rule: ['attachedTo.workflowId', 'attachedTo.entityId'],
  app_permission: ['roleId', 'entityId', 'delegations[].toRoleId'],
  app_notification: [
    'event.workflowId',
    'event.documentTypeId',
    'recipients[].roleId',
    'recipients[].entityId',
  ],
  app_document_type: ['entityId', 'uploadRoleIds'],
  app_indicator: ['workflowId', 'roleIds'],
  app_exception: ['workflowId', 'circuit[].roleId'],
  app_retention: ['subject.entityId', 'subject.documentTypeId'],
  app_branding: [],
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function walk(node: unknown, parts: readonly string[], visit: (value: unknown) => void): void {
  const [head, ...rest] = parts;
  if (head === undefined || !isObj(node)) return;
  if (head.endsWith('[]')) {
    const arr = node[head.slice(0, -2)];
    if (!Array.isArray(arr)) return;
    for (const item of arr) walk(item, rest, visit);
    return;
  }
  const value = node[head];
  if (rest.length === 0) visit(value);
  else walk(value, rest, visit);
}

export interface AppRefOccurrence {
  path: string;
  targetId: string;
}

/** Toutes les références sortantes d'un élément, dans l'ordre des chemins déclarés. */
export function collectAppRefs(element: AppElement): AppRefOccurrence[] {
  const out: AppRefOccurrence[] = [];
  for (const path of APP_REF_PATHS[element.kind]) {
    walk(element, path.split('.'), (value) => {
      if (typeof value === 'string') out.push({ path, targetId: value });
      else if (Array.isArray(value)) {
        for (const v of value) if (typeof v === 'string') out.push({ path, targetId: v });
      }
    });
  }
  return out;
}

export interface DanglingAppReference {
  elementId: string;
  path: string;
  targetId: string;
}

/** Références vers un identifiant absent du modèle. */
export function danglingAppReferences(model: AppModel): DanglingAppReference[] {
  const out: DanglingAppReference[] = [];
  for (const el of Object.values(model.elements)) {
    for (const r of collectAppRefs(el)) {
      if (!(r.targetId in model.elements)) {
        out.push({ elementId: el.id, path: r.path, targetId: r.targetId });
      }
    }
  }
  return out;
}

/** Éléments qui référencent `id`. */
export function appReferrersOf(model: AppModel, id: string): AppElement[] {
  return Object.values(model.elements).filter((el) =>
    collectAppRefs(el).some((r) => r.targetId === id),
  );
}

/**
 * Éléments du modèle de l'application qui découlent d'au moins un des éléments métier donnés
 * (`fromIds`, y compris ceux de leurs sous-éléments). Sert à signaler les écarts quand le TO-BE
 * évolue. Triés par type puis par code.
 */
export function appElementsAffectedBy(
  model: AppModel,
  businessIds: ReadonlySet<string> | readonly string[],
): AppElement[] {
  const wanted = businessIds instanceof Set ? businessIds : new Set(businessIds);
  const out: AppElement[] = [];
  for (const el of Object.values(model.elements)) {
    if (
      el.fromIds.some((id) => wanted.has(id)) ||
      subItemFromIds(el).some((id) => wanted.has(id))
    ) {
      out.push(el);
    }
  }
  return out.sort(compareAppElements);
}

/** `fromIds` portés par les sous-éléments (champs, états, transitions). */
export function subItemFromIds(el: AppElement): string[] {
  const out: string[] = [];
  const add = (ids: readonly string[] | undefined): void => {
    if (ids !== undefined) out.push(...ids);
  };
  if (el.kind === 'app_entity') for (const f of el.fields) add(f.fromIds);
  if (el.kind === 'app_workflow') {
    for (const s of el.states) add(s.fromIds);
    for (const t of el.transitions) add(t.fromIds);
  }
  return out;
}
