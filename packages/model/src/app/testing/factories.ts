import { sequentialIdGenerator } from '../../ids.js';
import type { ElementStatus, Provenance } from '../../schema/provenance.js';
import { CURRENT_APP_SCHEMA_VERSION, type AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import type {
  AppBranding,
  AppDocumentType,
  AppEntity,
  AppException,
  AppIndicator,
  AppNotification,
  AppPermission,
  AppRetention,
  AppRole,
  AppRule,
  AppScreen,
  AppWorkflow,
} from '../schema/elements.js';

/** Date fixe : les fabriques sont déterministes (pas d'horloge implicite). */
export const APP_TEST_DATE = '2026-12-01T09:00:00.000Z';
export const APP_TEST_MISSION_ID = 'mission-app-test';

let nextId = sequentialIdGenerator(0x28);
const codeCounters = new Map<string, number>();

/** Remet à zéro les identifiants générés par les fabriques (à appeler en `beforeEach`). */
export function resetAppTestIds(): void {
  nextId = sequentialIdGenerator(0x28);
  codeCounters.clear();
}
export function appTestId(): string {
  return nextId();
}

/** Identifiant d'un élément du TO-BE de test (les `fromIds` sont des UUID v7). */
export function businessTestId(n: number): string {
  return `01900000-00b0-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

export function appProvenance(overrides: Partial<Provenance> = {}): Provenance {
  return {
    origin: 'consultant',
    refs: [],
    rationale: 'Décision du consultant à partir du TO-BE validé',
    author: { type: 'user', userId: 'user-1' },
    at: APP_TEST_DATE,
    ...overrides,
  };
}

export interface AppBaseOptions {
  id?: string;
  code?: string;
  label?: string;
  fromIds?: string[];
  status?: ElementStatus;
  rationale?: string | null;
  author?: 'ai' | 'user' | 'system';
  createdInVersion?: number;
}

/** Champs communs d'un élément de test (confirmé par le consultant par défaut). */
export function appBase(prefix: string, options: AppBaseOptions = {}) {
  const n = (codeCounters.get(prefix) ?? 0) + 1;
  codeCounters.set(prefix, n);
  const status = options.status ?? 'confirmed';
  const author = options.author ?? (status === 'hypothesis' ? 'ai' : 'user');
  const rationale =
    options.rationale === null ? undefined : (options.rationale ?? 'Issu du TO-BE validé');
  const version = options.createdInVersion ?? 1;
  return {
    id: options.id ?? appTestId(),
    code: options.code ?? `${prefix}-${String(n).padStart(2, '0')}`,
    label: options.label ?? `${prefix} ${n}`,
    fromIds: options.fromIds ?? [],
    provenance: {
      origin: author === 'ai' ? ('ai_knowledge' as const) : ('consultant' as const),
      refs: [],
      ...(rationale === undefined ? {} : { rationale }),
      author: author === 'user' ? { type: 'user' as const, userId: 'user-1' } : { type: author },
      at: APP_TEST_DATE,
    },
    status: { value: status },
    meta: { createdInVersion: version, updatedInVersion: version },
  };
}

type Over<T> = Partial<Omit<T, keyof AppBaseOptions>> & AppBaseOptions;
const split = <T extends object>(
  over: Over<T>,
): [AppBaseOptions, Partial<Omit<T, keyof AppBaseOptions>>] => {
  const { id, code, label, fromIds, status, rationale, author, createdInVersion, ...rest } =
    over as AppBaseOptions & Record<string, unknown>;
  return [
    {
      ...(id === undefined ? {} : { id }),
      ...(code === undefined ? {} : { code }),
      ...(label === undefined ? {} : { label }),
      ...(fromIds === undefined ? {} : { fromIds }),
      ...(status === undefined ? {} : { status }),
      ...(rationale === undefined ? {} : { rationale }),
      ...(author === undefined ? {} : { author }),
      ...(createdInVersion === undefined ? {} : { createdInVersion }),
    },
    rest as Partial<Omit<T, keyof AppBaseOptions>>,
  ];
};

export function buildAppEntity(over: Over<AppEntity> = {}): AppEntity {
  const [b, rest] = split(over);
  return {
    ...appBase('ENT', b),
    kind: 'app_entity',
    key: 'dossier',
    fields: [{ key: 'nom', label: 'Nom', type: 'text', required: true }],
    constraints: [],
    ...rest,
  };
}

export function buildAppRole(over: Over<AppRole> = {}): AppRole {
  const [b, rest] = split(over);
  return {
    ...appBase('ROL', b),
    kind: 'app_role',
    key: 'collaborateur',
    external: false,
    authentication: 'password_totp',
    ...rest,
  };
}

export function buildAppScreen(over: Over<AppScreen> = {}): AppScreen {
  const [b, rest] = split(over);
  return {
    ...appBase('SCR', b),
    kind: 'app_screen',
    key: 'liste',
    type: 'list',
    roleIds: [],
    fields: [],
    ...rest,
  };
}

export function buildAppWorkflow(over: Over<AppWorkflow> = {}): AppWorkflow {
  const [b, rest] = split(over);
  return {
    ...appBase('WFL', b),
    kind: 'app_workflow',
    key: 'circuit',
    entityId: '',
    states: [
      { key: 'ouvert', label: 'Ouvert', initial: true },
      { key: 'clos', label: 'Clos', final: true },
    ],
    transitions: [{ key: 'clore', label: 'Clore', from: 'ouvert', to: 'clos', roleIds: [] }],
    ...rest,
  };
}

export function buildAppRule(over: Over<AppRule> = {}): AppRule {
  const [b, rest] = split(over);
  return {
    ...appBase('RUL', b),
    kind: 'app_rule',
    key: 'regle',
    attachedTo: { kind: 'entity', entityId: '' },
    hitPolicy: 'first',
    inputs: [{ key: 'montant', label: 'Montant', type: 'number' }],
    outputs: [{ key: 'validation', label: 'Validation requise', type: 'boolean' }],
    rows: [{ when: {}, then: { validation: false } }],
    ...rest,
  };
}

export function buildAppPermission(over: Over<AppPermission> = {}): AppPermission {
  const [b, rest] = split(over);
  return {
    ...appBase('PRM', b),
    kind: 'app_permission',
    roleId: '',
    entityId: '',
    actions: ['read'],
    scope: 'all',
    fieldRestrictions: [],
    delegations: [],
    ...rest,
  };
}

export function buildAppNotification(over: Over<AppNotification> = {}): AppNotification {
  const [b, rest] = split(over);
  return {
    ...appBase('NTF', b),
    kind: 'app_notification',
    key: 'notification',
    event: { kind: 'document_received', documentTypeId: '' },
    recipients: [{ kind: 'assignee' }],
    channels: ['in_app'],
    template: { subject: 'Sujet', body: 'Corps' },
    ...rest,
  };
}

export function buildAppDocumentType(over: Over<AppDocumentType> = {}): AppDocumentType {
  const [b, rest] = split(over);
  return {
    ...appBase('DOC', b),
    kind: 'app_document_type',
    key: 'piece',
    classification: ['Pièces'],
    acceptedMimes: ['application/pdf'],
    maxSizeMb: 20,
    versioned: true,
    ocr: false,
    required: false,
    uploadRoleIds: [],
    ...rest,
  };
}

export function buildAppIndicator(over: Over<AppIndicator> = {}): AppIndicator {
  const [b, rest] = split(over);
  return {
    ...appBase('KPI', b),
    kind: 'app_indicator',
    key: 'indicateur',
    workflowId: '',
    measure: 'load_per_assignee',
    unit: 'count',
    thresholds: {},
    roleIds: [],
    ...rest,
  };
}

export function buildAppException(over: Over<AppException> = {}): AppException {
  const [b, rest] = split(over);
  return {
    ...appBase('EXC', b),
    kind: 'app_exception',
    key: 'exception',
    workflowId: '',
    trigger: { kind: 'manual' },
    circuit: [],
    ...rest,
  };
}

export function buildAppRetention(over: Over<AppRetention> = {}): AppRetention {
  const [b, rest] = split(over);
  return {
    ...appBase('RET', b),
    kind: 'app_retention',
    subject: { kind: 'entity', entityId: '' },
    months: 60,
    legalBasis: 'Code de commerce, article L123-22',
    onExpiry: 'delete',
    ...rest,
  };
}

export function buildAppBranding(over: Over<AppBranding> = {}): AppBranding {
  const [b, rest] = split(over);
  return {
    ...appBase('BRD', b),
    kind: 'app_branding',
    appName: 'Application',
    colors: {
      primary: '#1d3557',
      onPrimary: '#ffffff',
      background: '#ffffff',
      text: '#1a1a1a',
      accent: '#e63946',
    },
    ...rest,
  };
}

/** Assemble un modèle d'application à partir de ses éléments (version 1 par défaut). */
export function buildAppModel(
  elements: readonly AppElement[] = [],
  overrides: Partial<Omit<AppModel, 'elements'>> = {},
): AppModel {
  return {
    schemaVersion: CURRENT_APP_SCHEMA_VERSION,
    missionId: APP_TEST_MISSION_ID,
    version: 1,
    toBeVersion: 1,
    elements: Object.fromEntries(elements.map((e) => [e.id, e])),
    rejectedHypotheses: [],
    ...overrides,
  };
}
