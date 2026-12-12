import { z } from 'zod';
import type { AppModel } from './schema/app-model.js';
import type { AppElement } from './schema/element.js';
import type {
  AppAction,
  AppEntity,
  AppFieldType,
  AppIndicator,
  AppPermission,
  AppRole,
  AppScreen,
  AppScreenType,
  AppWorkflow,
} from './schema/elements.js';

/**
 * Maquettes interactives (WP-30, spécification increment-2 4.1, ADR 0048).
 *
 * Une maquette est une projection déterministe du modèle de l'application : la structure de
 * l'écran (colonnes, champs, rôles, actions permises, états du circuit, indicateurs) vient du
 * modèle ; l'IA ne fournit que du contenu illustratif (phrase d'aide, libellés d'actions,
 * lignes d'exemple fictives), décrit par `MockupScreenContent` et toujours échappé au rendu.
 */

/** Nombre maximal de lignes d'exemple par écran. */
export const MOCKUP_MAX_ROWS = 4;
/** Nombre d'écrans décrits par un appel d'IA (au-delà, les écrans sont répartis en lots). */
export const MOCKUP_BATCH_SIZE = 8;

const text = z.string().min(1);

/** Contenu illustratif d'un écran, tel que l'IA le décrit. */
export const MockupScreenContentSchema = z.object({
  /** Code de l'écran du modèle (`SCR-03`). */
  code: text,
  /** Phrase d'aide affichée sous le titre. */
  intro: text.max(300),
  /** Message affiché quand la liste est vide. */
  emptyMessage: text.max(200),
  /** Libellés des actions de l'écran (par ex. « Nouveau dossier »). */
  actions: z.array(z.object({ label: text.max(40), primary: z.boolean() })).max(4),
  /** Lignes d'exemple fictives : clé de champ vers valeur affichée. */
  rows: z.array(z.record(z.string(), z.string().max(80))).max(MOCKUP_MAX_ROWS),
});
export type MockupScreenContent = z.infer<typeof MockupScreenContentSchema>;

export const MockupContentSchema = z.object({
  screens: z
    .array(MockupScreenContentSchema)
    .min(1)
    .max(MOCKUP_BATCH_SIZE * 4),
});
export type MockupContent = z.infer<typeof MockupContentSchema>;

// ------------------------------------------------------------------ entrée décrite à l'IA

export interface MockupFieldInput {
  key: string;
  label: string;
  type: AppFieldType;
  required: boolean;
  /** Mode sur cet écran : `shown` (modifiable) ou `readonly`. */
  mode: 'shown' | 'readonly';
  enumValues?: { value: string; label: string }[];
  personalData?: boolean;
}

export interface MockupRoleInput {
  key: string;
  label: string;
  external: boolean;
  /** Actions permises à ce rôle sur l'objet de l'écran. */
  actions: AppAction[];
  /** Champs que ce rôle ne voit pas, ou voit en lecture seule (droits par champ). */
  hiddenFieldKeys: string[];
  readonlyFieldKeys: string[];
}

export interface MockupScreenInput {
  code: string;
  label: string;
  type: AppScreenType;
  description?: string;
  entity?: { label: string; fields: MockupFieldInput[] };
  roles: MockupRoleInput[];
  workflow?: {
    label: string;
    states: {
      key: string;
      label: string;
      final: boolean;
      task?: { label: string; assignees: string[] };
    }[];
    transitions: { key: string; label: string; from: string; to: string; roles: string[] }[];
  };
  indicators?: {
    key: string;
    label: string;
    unit: 'days' | 'percent' | 'count';
    warning?: number;
    critical?: number;
  }[];
}

export interface MockupBranding {
  appName: string;
  colors: { primary: string; onPrimary: string; background: string; text: string; accent: string };
}

/** Charte par défaut quand le modèle n'en a pas encore (contrastes vérifiés au rendu). */
export const DEFAULT_MOCKUP_BRANDING: MockupBranding = {
  appName: 'Application',
  colors: {
    primary: '#1f3a5f',
    onPrimary: '#ffffff',
    background: '#ffffff',
    text: '#1a1a1a',
    accent: '#0b6b5d',
  },
};

const byCode = (a: { code: string }, b: { code: string }): number =>
  a.code.localeCompare(b.code, 'fr', { numeric: true });

/** Écrans du modèle, dans l'ordre des codes : un appel de maquette par écran. */
export function listMockupScreens(app: AppModel): AppScreen[] {
  return Object.values(app.elements)
    .filter((e): e is AppScreen => e.kind === 'app_screen')
    .sort(byCode);
}

export function mockupBranding(app: AppModel): MockupBranding {
  const branding = Object.values(app.elements).find((e) => e.kind === 'app_branding');
  if (branding === undefined || branding.kind !== 'app_branding') return DEFAULT_MOCKUP_BRANDING;
  return { appName: branding.appName, colors: { ...branding.colors } };
}

const isKind = <K extends AppElement['kind']>(
  element: AppElement | undefined,
  kind: K,
): element is Extract<AppElement, { kind: K }> => element?.kind === kind;

/**
 * Description réduite d'un écran pour l'IA et le rendu. Elle ne contient ni statut, ni version,
 * ni provenance : un changement de statut ne rend donc pas la maquette obsolète.
 */
export function buildMockupScreenInput(app: AppModel, screen: AppScreen): MockupScreenInput {
  const el = app.elements;
  const entityEl = screen.entityId === undefined ? undefined : el[screen.entityId];
  const entity = isKind(entityEl, 'app_entity') ? entityEl : undefined;
  const permissions = Object.values(el).filter(
    (e): e is AppPermission => e.kind === 'app_permission',
  );
  const modeOf = new Map(screen.fields.map((f) => [f.fieldKey, f.mode]));

  const roles: MockupRoleInput[] = screen.roleIds
    .map((id) => el[id])
    .filter((e): e is AppRole => isKind(e, 'app_role'))
    .sort(byCode)
    .map((role) => {
      const grants = permissions.filter(
        (p) => p.roleId === role.id && entity !== undefined && p.entityId === entity.id,
      );
      const restrictions = grants.flatMap((p) => p.fieldRestrictions);
      return {
        key: role.key,
        label: role.label,
        external: role.external,
        actions: [...new Set(grants.flatMap((p) => p.actions))].sort(),
        hiddenFieldKeys: restrictions.filter((r) => r.access === 'hidden').map((r) => r.fieldKey),
        readonlyFieldKeys: restrictions
          .filter((r) => r.access === 'readonly')
          .map((r) => r.fieldKey),
      };
    });

  const input: MockupScreenInput = {
    code: screen.code,
    label: screen.label,
    type: screen.type,
    ...(screen.description === undefined ? {} : { description: screen.description }),
    roles,
  };
  if (entity !== undefined) {
    input.entity = {
      label: entity.label,
      fields: entity.fields
        .filter((f) => modeOf.get(f.key) !== 'hidden')
        .map((f) => ({
          key: f.key,
          label: f.label,
          type: f.type,
          required: f.required,
          mode: modeOf.get(f.key) === 'readonly' ? ('readonly' as const) : ('shown' as const),
          ...(f.enumValues === undefined ? {} : { enumValues: f.enumValues }),
          ...(f.personalData === true ? { personalData: true } : {}),
        })),
    };
  }
  const roleLabel = (id: string): string => (el[id] as AppRole | undefined)?.label ?? '';
  const workflowId =
    screen.workflowId ?? (entity === undefined ? undefined : workflowOf(app, entity));
  const workflow = workflowId === undefined ? undefined : el[workflowId];
  if (isKind(workflow, 'app_workflow')) {
    const wf: AppWorkflow = workflow;
    input.workflow = {
      label: wf.label,
      states: wf.states.map((s) => ({
        key: s.key,
        label: s.label,
        final: s.final === true,
        ...(s.task === undefined
          ? {}
          : {
              task: { label: s.task.label, assignees: s.task.assigneeRoleIds.map(roleLabel) },
            }),
      })),
      transitions: wf.transitions.map((tr) => ({
        key: tr.key,
        label: tr.label,
        from: tr.from,
        to: tr.to,
        roles: tr.roleIds.map(roleLabel),
      })),
    };
  }
  if (screen.indicatorIds !== undefined && screen.indicatorIds.length > 0) {
    input.indicators = screen.indicatorIds
      .map((id) => el[id])
      .filter((e): e is AppIndicator => isKind(e, 'app_indicator'))
      .sort(byCode)
      .map((k) => ({
        key: k.key,
        label: k.label,
        unit: k.unit,
        ...(k.thresholds.warning === undefined ? {} : { warning: k.thresholds.warning }),
        ...(k.thresholds.critical === undefined ? {} : { critical: k.thresholds.critical }),
      }));
  }
  return input;
}

function workflowOf(app: AppModel, entity: AppEntity): string | undefined {
  return Object.values(app.elements)
    .filter((e): e is AppWorkflow => e.kind === 'app_workflow')
    .sort(byCode)
    .find((w) => w.entityId === entity.id)?.id;
}

/** Entrée complète d'un appel d'IA : la charte et un lot d'écrans. */
export interface MockupInput {
  appName: string;
  screens: MockupScreenInput[];
}

/** Répartit les écrans en lots d'un même appel d'IA. */
export function batchMockupScreens<T>(items: readonly T[], size = MOCKUP_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/**
 * Représentation canonique (clés triées) d'une valeur JSON : base de l'empreinte d'un écran.
 * L'empreinte elle-même (SHA-256) est calculée côté serveur : ce paquet reste pur.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
