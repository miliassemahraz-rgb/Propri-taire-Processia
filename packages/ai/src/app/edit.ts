import {
  appReferrersOf,
  type AppChangeSet,
  type AppElement,
  type AppField,
  type AppModel,
  type AppModelOp,
  type BusinessModel,
} from '@processia/model';
import { z } from 'zod';
import { normalizeForMatch } from '../extraction/text.js';
import { loadPrompt } from '../prompts.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from '../pipelines/extraction.js';
import type { PipelineDef } from '../runner.js';
import { appProposedElementSchema, describeAppKinds, materialiseAppElements } from './propose.js';

const text = z.string().min(1);

// ------------------------------------------------------------------ entrée

export interface AppEditInput {
  instruction: string;
  /** Derniers échanges du fil (consigne précédente, question de clarification). */
  history: { role: 'user' | 'assistant'; content: string }[];
  /**
   * Éléments du modèle de l'application, désignés par leur code ; leurs références vers d'autres
   * éléments sont remplacées par le code de l'élément visé.
   */
  elements: Record<string, unknown>[];
  /** Éléments du TO-BE (code, libellé) : pour `fromCodes` d'un élément ajouté. */
  toBe: { code: string; label: string }[];
}

// ------------------------------------------------------------------ sortie

const fieldPatch = z.object({
  label: text.optional(),
  type: z.enum(['text', 'number', 'amount', 'date', 'enum', 'reference', 'document']).optional(),
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  personalData: z.boolean().optional(),
  maxLength: z.number().int().positive().optional(),
  enumValues: z.array(z.object({ value: text, label: text })).optional(),
  /** Code de l'objet visé (type `reference`) ou du type de pièce (type `document`). */
  referenceEntity: text.optional(),
  documentType: text.optional(),
});

export const appEditActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add_field'),
    /** Code de l'objet (`ENT-02`). */
    target: text,
    /** Clé technique du champ : minuscules, chiffres et soulignés. */
    key: text,
    label: text,
    type: z.enum(['text', 'number', 'amount', 'date', 'enum', 'reference', 'document']),
    required: z.boolean().optional(),
    personalData: z.boolean().optional(),
    enumValues: z.array(z.object({ value: text, label: text })).optional(),
    referenceEntity: text.optional(),
    documentType: text.optional(),
  }),
  z.object({
    action: z.literal('update_field'),
    target: text,
    fieldKey: text,
    patch: fieldPatch,
  }),
  z.object({ action: z.literal('remove_field'), target: text, fieldKey: text }),
  z.object({
    action: z.literal('rename'),
    target: text,
    label: text.optional(),
    description: text.optional(),
  }),
  z.object({
    action: z.literal('update'),
    target: text,
    /** Propriétés de premier niveau à remplacer (tableau complet pour un tableau). */
    set: z.record(z.string(), z.unknown()),
  }),
  z.object({ action: z.literal('add'), element: appProposedElementSchema }),
  z.object({ action: z.literal('remove'), target: text }),
]);
export type AppEditAction = z.infer<typeof appEditActionSchema>;

export const appEditPlanSchema = z.object({
  /** Question de clarification : quand elle est posée, `actions` est vide. */
  clarification: text.optional(),
  /** Ce que la modification fait, en une ou deux phrases. */
  explanation: text,
  actions: z.array(appEditActionSchema).max(15),
  /** Codes des éléments existants touchés. */
  touched: z.array(text).max(40),
});
export type AppEditPlan = z.infer<typeof appEditPlanSchema>;

const donnees = (value: unknown): string =>
  `${DONNEES_OPEN}\n${JSON.stringify(value)}\n${DONNEES_CLOSE}`;

/** `app.edit` : une consigne en langage naturel devient un plan d'édition du modèle de l'application. */
export const appEditPipeline: PipelineDef<AppEditInput, AppEditPlan> = {
  name: 'app.edit',
  version: '1',
  schemaName: 'AppEditPlan',
  outputSchema: appEditPlanSchema,
  buildRequest: (input) => ({
    system: `${loadPrompt('app.edit')}\n\nPropriétés de chaque type d'élément (JSON Schema) :\n${describeAppKinds()}`,
    context: 'Conception de l’application.',
    messages: [{ role: 'user', content: donnees(input) }],
    maxOutputTokens: 8_000,
    effort: 'low',
  }),
};

// ------------------------------------------------------------------ contexte

/** Remplace les identifiants d'éléments par leurs codes dans une valeur JSON. */
function toCodes(value: unknown, codeById: Map<string, string>): unknown {
  if (typeof value === 'string') return codeById.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => toCodes(v, codeById));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toCodes(v, codeById)]));
  }
  return value;
}

/** Inverse : les codes d'éléments redeviennent des identifiants (les autres chaînes sont inchangées). */
function toIds(value: unknown, idByCode: Map<string, string>): unknown {
  if (typeof value === 'string') return idByCode.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => toIds(v, idByCode));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toIds(v, idByCode)]));
  }
  return value;
}

const OMITTED = new Set(['id', 'provenance', 'fieldProvenance', 'status', 'meta', 'fromIds']);
const MAX_HISTORY = 6;
const MAX_TO_BE = 150;

export function buildAppEditInput(args: {
  app: AppModel;
  toBe?: BusinessModel;
  instruction: string;
  history: { role: 'user' | 'assistant'; content: string }[];
}): AppEditInput {
  const codeById = new Map(Object.values(args.app.elements).map((e) => [e.id, e.code]));
  const elements = Object.values(args.app.elements)
    .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true }))
    .map((e) => {
      const kept = Object.fromEntries(Object.entries(e).filter(([k]) => !OMITTED.has(k))) as Record<
        string,
        unknown
      >;
      return toCodes(kept, codeById) as Record<string, unknown>;
    });
  return {
    instruction: args.instruction,
    history: args.history.slice(-MAX_HISTORY),
    elements,
    toBe:
      args.toBe === undefined
        ? []
        : Object.values(args.toBe.elements)
            .filter((e) => e.kind === 'activity' || e.kind === 'actor' || e.kind === 'rule')
            .slice(0, MAX_TO_BE)
            .map((e) => ({ code: e.code, label: e.label })),
  };
}

// ------------------------------------------------------------------ traduction en ChangeSet

export type AppEditErrorCode = 'APP_EDIT_UNKNOWN_TARGET' | 'APP_EDIT_INVALID';

export class AppEditError extends Error {
  constructor(
    readonly code: AppEditErrorCode,
    readonly issues: { path: string; message: string }[],
  ) {
    super(`${code} : ${issues.map((i) => i.message).join(' ')}`.slice(0, 500));
    this.name = 'AppEditError';
  }
}

const IMMUTABLE = new Set(['id', 'kind', 'code', 'status', 'meta', 'provenance', 'fromIds']);
const KEY_RE = /^[a-z][a-z0-9_]*$/;

export interface BuildAppEditArgs {
  app: AppModel;
  toBe?: BusinessModel;
  plan: AppEditPlan;
  instruction: string;
  userId: string;
  aiCallId: string | null;
  at: string;
}

export function buildAppEditChangeSet(args: BuildAppEditArgs): AppChangeSet {
  const { app, plan } = args;
  const fail = (code: AppEditErrorCode, path: string, message: string): never => {
    throw new AppEditError(code, [{ path, message }]);
  };
  if (plan.actions.length === 0) fail('APP_EDIT_INVALID', 'actions', 'Aucune action à appliquer.');
  const elementByCode = new Map(Object.values(app.elements).map((e) => [e.code, e]));
  const idByCode = new Map(Object.values(app.elements).map((e) => [e.code, e.id]));
  const find = (code: string, path: string): AppElement => {
    const e = elementByCode.get(code);
    if (e === undefined) return fail('APP_EDIT_UNKNOWN_TARGET', path, `Élément inconnu : ${code}.`);
    return e;
  };
  /** Copie de travail : plusieurs actions sur un même élément se cumulent en un seul `update`. */
  const work = new Map<string, Record<string, unknown>>();
  const edit = (el: AppElement): Record<string, unknown> => {
    let copy = work.get(el.id);
    if (copy === undefined) {
      copy = structuredClone(el) as unknown as Record<string, unknown>;
      work.set(el.id, copy);
    }
    return copy;
  };
  const entityOf = (code: string, path: string): AppElement & { kind: 'app_entity' } => {
    const e = find(code, path);
    if (e.kind !== 'app_entity') {
      return fail('APP_EDIT_INVALID', path, `${code} n’est pas un objet de l’application.`);
    }
    return e;
  };
  const resolveRef = (code: string | undefined, path: string): string | undefined => {
    if (code === undefined) return undefined;
    const id = idByCode.get(code);
    if (id === undefined)
      return fail('APP_EDIT_UNKNOWN_TARGET', path, `Élément inconnu : ${code}.`);
    return id;
  };
  const adds: AppModelOp[] = [];
  const removals: AppElement[] = [];

  plan.actions.forEach((action, index) => {
    const path = `actions.${index}`;
    switch (action.action) {
      case 'add_field': {
        const entity = entityOf(action.target, `${path}.target`);
        if (!KEY_RE.test(action.key)) {
          fail('APP_EDIT_INVALID', `${path}.key`, `Clé technique invalide : « ${action.key} ».`);
        }
        const fields = edit(entity)['fields'] as AppField[];
        if (fields.some((f) => f.key === action.key)) {
          fail('APP_EDIT_INVALID', `${path}.key`, `Le champ « ${action.key} » existe déjà.`);
        }
        const referenceEntityId = resolveRef(action.referenceEntity, `${path}.referenceEntity`);
        const documentTypeId = resolveRef(action.documentType, `${path}.documentType`);
        fields.push({
          key: action.key,
          label: action.label,
          type: action.type,
          required: action.required ?? false,
          ...(action.personalData === true ? { personalData: true } : {}),
          ...(action.enumValues === undefined ? {} : { enumValues: action.enumValues }),
          ...(referenceEntityId === undefined ? {} : { referenceEntityId }),
          ...(documentTypeId === undefined ? {} : { documentTypeId }),
        });
        return;
      }
      case 'update_field': {
        const entity = entityOf(action.target, `${path}.target`);
        const fields = edit(entity)['fields'] as AppField[];
        const at = fields.findIndex((f) => f.key === action.fieldKey);
        const current = fields[at];
        if (current === undefined) {
          fail(
            'APP_EDIT_UNKNOWN_TARGET',
            `${path}.fieldKey`,
            `Champ inconnu : ${action.fieldKey}.`,
          );
          return;
        }
        const { referenceEntity, documentType, ...rest } = action.patch;
        const referenceEntityId = resolveRef(referenceEntity, `${path}.patch.referenceEntity`);
        const documentTypeId = resolveRef(documentType, `${path}.patch.documentType`);
        fields[at] = {
          ...current,
          ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
          ...(referenceEntityId === undefined ? {} : { referenceEntityId }),
          ...(documentTypeId === undefined ? {} : { documentTypeId }),
        } as AppField;
        return;
      }
      case 'remove_field': {
        const entity = entityOf(action.target, `${path}.target`);
        const copy = edit(entity);
        const fields = copy['fields'] as AppField[];
        if (!fields.some((f) => f.key === action.fieldKey)) {
          fail(
            'APP_EDIT_UNKNOWN_TARGET',
            `${path}.fieldKey`,
            `Champ inconnu : ${action.fieldKey}.`,
          );
        }
        copy['fields'] = fields.filter((f) => f.key !== action.fieldKey);
        return;
      }
      case 'rename': {
        const copy = edit(find(action.target, `${path}.target`));
        if (action.label === undefined && action.description === undefined) {
          fail('APP_EDIT_INVALID', path, 'Rien à renommer.');
        }
        if (action.label !== undefined) copy['label'] = action.label;
        if (action.description !== undefined) copy['description'] = action.description;
        return;
      }
      case 'update': {
        const copy = edit(find(action.target, `${path}.target`));
        for (const [name, value] of Object.entries(action.set)) {
          if (IMMUTABLE.has(name)) {
            fail('APP_EDIT_INVALID', `${path}.set.${name}`, `« ${name} » ne se modifie pas.`);
          }
          copy[name] = toIds(value, idByCode);
        }
        return;
      }
      case 'add': {
        const { elements } = materialiseAppElements({
          elements: [toIds(action.element, idByCode) as typeof action.element],
          toBe: args.toBe ?? ({ elements: {} } as unknown as BusinessModel),
          existing: app.elements,
          at: args.at,
          aiCallId: args.aiCallId,
          as: 'consultant',
          userId: args.userId,
        });
        const [element] = elements;
        if (element === undefined) {
          fail(
            'APP_EDIT_INVALID',
            `${path}.element`,
            'Élément ajouté invalide ou référence inconnue.',
          );
          return;
        }
        // Un `tmpId` distinct par action : plusieurs ajouts d'une même consigne ne se confondent pas.
        adds.push({ op: 'add', element });
        return;
      }
      case 'remove': {
        const el = find(action.target, `${path}.target`);
        if (!removals.some((r) => r.id === el.id)) removals.push(el);
        return;
      }
    }
  });

  // Retirer un élément encore référencé hors du lot est refusé, avec la liste des éléments à traiter.
  const removedIds = new Set(removals.map((r) => r.id));
  for (const removed of removals) {
    const blockers = appReferrersOf(app, removed.id).filter((r) => !removedIds.has(r.id));
    if (blockers.length > 0) {
      fail(
        'APP_EDIT_INVALID',
        'actions',
        `${removed.code} est encore utilisé par ${blockers.map((b) => b.code).join(', ')} : retirez-les d’abord ou modifiez-les.`,
      );
    }
  }
  const updates: AppModelOp[] = [];
  for (const [id, copy] of work) {
    if (removedIds.has(id)) continue;
    const before = app.elements[id] as unknown as Record<string, unknown>;
    const set = Object.fromEntries(
      Object.entries(copy).filter(
        ([k, v]) => !IMMUTABLE.has(k) && JSON.stringify(v) !== JSON.stringify(before[k]),
      ),
    );
    if (Object.keys(set).length > 0) updates.push({ op: 'update', id, set });
  }
  const ops: AppModelOp[] = [
    ...updates,
    ...adds,
    ...removals.map((r) => ({ op: 'remove' as const, id: r.id })),
  ];
  if (ops.length === 0)
    fail('APP_EDIT_INVALID', 'actions', 'La consigne ne change rien au modèle.');
  return {
    baseVersion: app.version,
    ops,
    cause: 'dialogue_edit',
    summary:
      plan.explanation.slice(0, 200) ||
      `Consigne : ${normalizeForMatch(args.instruction).slice(0, 120)}`,
  };
}
