import { z } from 'zod';
import { appElementsOfKind } from './ops/sort.js';
import type { AppModel } from './schema/app-model.js';
import type {
  AppAction,
  AppPermission,
  AppRole,
  AppScreen,
  AppScreenType,
} from './schema/elements.js';

/**
 * Documentation de l'application (WP-40, spécification increment-2 6, ADR 0058).
 *
 * Projection déterministe du modèle pour la prose des guides : pour chaque rôle, ses écrans, ses
 * droits, ses décisions et ses notifications. L'IA ne rédige que la phrase d'introduction et le
 * mode d'emploi de chaque écran (`DocsProseSchema`) ; la structure, les droits et les règles sont
 * écrits par le code à partir du modèle.
 */

export const DOCS_INTRO_MAX = 1200;
export const DOCS_USAGE_MAX = 800;

export const DocsProseSchema = z.object({
  introduction: z.string().min(1).max(DOCS_INTRO_MAX),
  screens: z.array(
    z.object({ code: z.string().min(1).max(20), usage: z.string().min(1).max(DOCS_USAGE_MAX) }),
  ),
});
export type DocsProse = z.infer<typeof DocsProseSchema>;

export interface DocsScreenInput {
  code: string;
  key: string;
  label: string;
  type: AppScreenType;
  entityLabel?: string;
  /** Actions permises au rôle sur l'objet de l'écran. */
  actions: AppAction[];
  hiddenFields: string[];
  readonlyFields: string[];
}

export interface DocsRoleInput {
  appName: string;
  role: { key: string; label: string; external: boolean; administrator: boolean };
  screens: DocsScreenInput[];
  /** Tâches affectées au rôle (états des circuits). */
  tasks: { workflow: string; state: string; label: string; dueDays?: number }[];
  /** Décisions que le rôle peut déclencher. */
  transitions: {
    workflow: string;
    label: string;
    from: string;
    to: string;
    condition?: string;
  }[];
  notifications: string[];
}

/** Droits d'un rôle sur un objet : union des permissions, restriction la plus forte. */
export function roleRights(
  model: AppModel,
  roleId: string,
  entityId: string,
): { actions: AppAction[]; hidden: string[]; readonly: string[]; scopes: string[] } {
  const own: AppPermission[] = appElementsOfKind(model, 'app_permission').filter(
    (p) => p.roleId === roleId && p.entityId === entityId,
  );
  const restricted = (access: 'hidden' | 'readonly'): string[] => [
    ...new Set(
      own.flatMap((p) =>
        p.fieldRestrictions.filter((r) => r.access === access).map((r) => r.fieldKey),
      ),
    ),
  ];
  const hidden = restricted('hidden');
  return {
    actions: [...new Set(own.flatMap((p) => p.actions))],
    hidden,
    readonly: restricted('readonly').filter((key) => !hidden.includes(key)),
    scopes: [...new Set(own.map((p) => p.scope))],
  };
}

function fieldLabels(model: AppModel, entityId: string, keys: readonly string[]): string[] {
  const entity = model.elements[entityId];
  if (entity?.kind !== 'app_entity') return [];
  return keys.map((key) => entity.fields.find((f) => f.key === key)?.label ?? key);
}

function screenInput(model: AppModel, role: AppRole, screen: AppScreen): DocsScreenInput {
  const entity = screen.entityId === undefined ? undefined : model.elements[screen.entityId];
  const rights =
    screen.entityId === undefined
      ? { actions: [] as AppAction[], hidden: [] as string[], readonly: [] as string[] }
      : roleRights(model, role.id, screen.entityId);
  const modes = (mode: 'hidden' | 'readonly'): string[] =>
    screen.fields.filter((f) => f.mode === mode).map((f) => f.fieldKey);
  const hidden = [...new Set([...modes('hidden'), ...rights.hidden])];
  const readonly = [...new Set([...modes('readonly'), ...rights.readonly])].filter(
    (key) => !hidden.includes(key),
  );
  return {
    code: screen.code,
    key: screen.key,
    label: screen.label,
    type: screen.type,
    ...(entity?.kind === 'app_entity' ? { entityLabel: entity.label } : {}),
    actions: rights.actions,
    hiddenFields: screen.entityId === undefined ? [] : fieldLabels(model, screen.entityId, hidden),
    readonlyFields:
      screen.entityId === undefined ? [] : fieldLabels(model, screen.entityId, readonly),
  };
}

/**
 * Entrée de la prose d'un guide. `screenIds` : les écrans à citer (ceux que l'application réalise) ;
 * absent, tous les écrans du rôle.
 */
export function buildDocsRoleInput(
  model: AppModel,
  role: AppRole,
  appName: string,
  screenIds?: ReadonlySet<string>,
): DocsRoleInput {
  const workflows = appElementsOfKind(model, 'app_workflow');
  return {
    appName,
    role: {
      key: role.key,
      label: role.label,
      external: role.external,
      administrator: role.administrator === true,
    },
    screens: appElementsOfKind(model, 'app_screen')
      .filter((s) => s.roleIds.includes(role.id))
      .filter((s) => screenIds === undefined || screenIds.has(s.id))
      .map((s) => screenInput(model, role, s)),
    tasks: workflows.flatMap((w) =>
      w.states
        .filter((s) => s.task?.assigneeRoleIds.includes(role.id) === true)
        .map((s) => ({
          workflow: w.label,
          state: s.label,
          label: s.task?.label ?? s.label,
          ...(s.task?.dueDays === undefined ? {} : { dueDays: s.task.dueDays }),
        })),
    ),
    transitions: workflows.flatMap((w) =>
      w.transitions
        .filter((t) => t.roleIds.includes(role.id))
        .map((t) => ({
          workflow: w.label,
          label: t.label,
          from: w.states.find((s) => s.key === t.from)?.label ?? t.from,
          to: w.states.find((s) => s.key === t.to)?.label ?? t.to,
          ...(t.condition === undefined ? {} : { condition: t.condition }),
        })),
    ),
    notifications: appElementsOfKind(model, 'app_notification')
      .filter((n) => n.recipients.some((r) => r.kind === 'role' && r.roleId === role.id))
      .map((n) => n.label),
  };
}
