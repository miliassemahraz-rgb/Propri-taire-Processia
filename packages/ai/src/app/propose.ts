import {
  APP_ELEMENT_KINDS,
  APP_ELEMENT_SCHEMAS,
  applyAppChangeSet,
  collectAppRefs,
  isTempId,
  type Activity,
  type AppChangeSet,
  type AppElement,
  type AppModel,
  type BusinessModel,
  type Element,
  type IntegrityError,
} from '@processia/model';
import { z } from 'zod';
import { loadPrompt } from '../prompts.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from '../pipelines/extraction.js';
import type { PipelineDef } from '../runner.js';

const text = z.string().min(1);

/** Processus de l'application du pilote [PO-300] : le périmètre par défaut quand ils existent. */
export const DEFAULT_APP_PROCESS_CODES = ['P03', 'P04', 'P05', 'P06', 'P10'] as const;

// ------------------------------------------------------------------ entrée

export interface AppProposeInput {
  /** Codes des processus du périmètre de l'application. */
  scope: string[];
  actors: {
    code: string;
    label: string;
    category: string;
    responsibilities: string[];
  }[];
  processes: {
    code: string;
    label: string;
    macro?: string;
    description?: string;
    tasks: {
      code: string;
      label: string;
      description?: string;
      actor?: string;
      execution: string;
      trigger?: string;
      rules: string[];
    }[];
  }[];
  rules: {
    code: string;
    label: string;
    type: string;
    text: string;
    when?: string;
    then?: string;
    otherwise?: string;
    legalReference?: string;
  }[];
  /** Optimisations acceptées du TO-BE (aucune n'est refusée par le validateur). */
  optimisations: { code: string; label: string; description?: string }[];
  dataObjects: {
    code: string;
    label: string;
    nature: string;
    personalData?: boolean;
    fields: { name: string; type: string; required?: boolean; personalData?: boolean }[];
  }[];
  indicators: {
    code: string;
    label: string;
    target: string;
    measure: string;
    unit: string;
  }[];
}

const codeOrder = (a: string, b: string): number => a.localeCompare(b, 'fr', { numeric: true });
const byCode = (a: { code: string }, b: { code: string }): number => codeOrder(a.code, b.code);

const MAX_RULES = 80;
const MAX_OBJECTS = 40;

/**
 * Périmètre par défaut : les macroprocessus du pilote (P03, P04...) s'ils existent, sinon tous les
 * macroprocessus. Un code de périmètre désigne un macroprocessus ou un processus.
 */
export function defaultAppScope(toBe: BusinessModel): string[] {
  const macros = Object.values(toBe.elements).filter(
    (e): e is Activity => e.kind === 'activity' && e.level === 'macro',
  );
  const pilot = macros.filter((m) =>
    (DEFAULT_APP_PROCESS_CODES as readonly string[]).includes(m.code),
  );
  return (pilot.length > 0 ? pilot : macros).map((m) => m.code).sort(codeOrder);
}

/** Description compacte du TO-BE clos pour `app.propose` (contexte réduit au périmètre). */
export function buildAppProposeInput(toBe: BusinessModel, scope?: string[]): AppProposeInput {
  const all = Object.values(toBe.elements);
  const codes = scope ?? defaultAppScope(toBe);
  const label = (id: string | undefined): string | undefined => {
    const e = id === undefined ? undefined : toBe.elements[id];
    return e?.label;
  };
  const macroOf = (a: Activity): Activity | undefined => {
    const parent = a.parentId === undefined ? undefined : toBe.elements[a.parentId];
    return parent?.kind === 'activity' ? parent : undefined;
  };
  const processes = all
    .filter(
      (e): e is Activity =>
        e.kind === 'activity' &&
        e.level === 'process' &&
        (codes.includes(e.code) || codes.includes(macroOf(e)?.code ?? '')),
    )
    .sort(byCode);
  const taskIds = new Set<string>();
  const processDtos: AppProposeInput['processes'] = processes.map((p) => {
    const tasks = all
      .filter(
        (e): e is Activity => e.kind === 'activity' && e.level === 'task' && e.parentId === p.id,
      )
      .sort(
        (a, b) =>
          (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) ||
          byCode(a, b),
      );
    for (const t of tasks) taskIds.add(t.id);
    const macro = macroOf(p);
    return {
      code: p.code,
      label: p.label,
      ...(macro === undefined ? {} : { macro: `${macro.code} ${macro.label}` }),
      ...(p.description === undefined ? {} : { description: p.description }),
      tasks: tasks.map((t) => {
        const actor = label(t.responsibleActorId);
        return {
          code: t.code,
          label: t.label,
          ...(t.description === undefined ? {} : { description: t.description }),
          ...(actor === undefined ? {} : { actor }),
          execution: t.execution,
          ...(t.trigger === undefined ? {} : { trigger: t.trigger }),
          rules: t.ruleIds.flatMap((id) => {
            const r = toBe.elements[id];
            return r === undefined ? [] : [r.code];
          }),
        };
      }),
    };
  });
  const inScope = new Set<string>([...taskIds, ...processes.map((p) => p.id)]);
  const actorIds = new Set(
    all.flatMap((e) =>
      e.kind === 'activity' && taskIds.has(e.id) && e.responsibleActorId !== undefined
        ? [e.responsibleActorId]
        : [],
    ),
  );
  const rules = all
    .filter((e): e is Extract<Element, { kind: 'rule' }> => e.kind === 'rule')
    .filter((r) => r.appliesTo.length === 0 || r.appliesTo.some((id) => inScope.has(id)))
    .sort(byCode)
    .slice(0, MAX_RULES);
  return {
    scope: codes,
    actors: all
      .filter((e): e is Extract<Element, { kind: 'actor' }> => e.kind === 'actor')
      .filter((a) => actorIds.has(a.id) || a.appRole === true || a.category === 'external')
      .sort(byCode)
      .map((a) => ({
        code: a.code,
        label: a.label,
        category: a.category,
        responsibilities: a.responsibilities,
      })),
    processes: processDtos,
    rules: rules.map((r) => ({
      code: r.code,
      label: r.label,
      type: r.type,
      text: r.statement.text,
      ...(r.statement.when === undefined ? {} : { when: r.statement.when }),
      ...(r.statement.then === undefined ? {} : { then: r.statement.then }),
      ...(r.statement.otherwise === undefined ? {} : { otherwise: r.statement.otherwise }),
      ...(r.legalReference === undefined ? {} : { legalReference: r.legalReference }),
    })),
    optimisations: all
      .filter(
        (e): e is Extract<Element, { kind: 'optimisation' }> =>
          e.kind === 'optimisation' && e.decision?.value !== 'rejected',
      )
      .sort(byCode)
      .map((o) => ({
        code: o.code,
        label: o.label,
        ...(o.description === undefined ? {} : { description: o.description }),
      })),
    dataObjects: all
      .filter((e): e is Extract<Element, { kind: 'data_object' }> => e.kind === 'data_object')
      .sort(byCode)
      .slice(0, MAX_OBJECTS)
      .map((o) => ({
        code: o.code,
        label: o.label,
        nature: o.nature,
        ...(o.personalData === true ? { personalData: true } : {}),
        fields: o.fields.map((f) => ({
          name: f.name,
          type: f.type,
          ...(f.required === undefined ? {} : { required: f.required }),
          ...(f.personalData === true ? { personalData: true } : {}),
        })),
      })),
    indicators: all
      .filter((e): e is Extract<Element, { kind: 'indicator' }> => e.kind === 'indicator')
      .filter((i) => inScope.has(i.targetId))
      .sort(byCode)
      .map((i) => ({
        code: i.code,
        label: i.label,
        target: toBe.elements[i.targetId]?.code ?? i.targetId,
        measure: i.measure,
        unit: i.unit,
      })),
  };
}

// ------------------------------------------------------------------ sortie

/** Un élément proposé : ce que l'IA décrit ; l'identité, la provenance et le statut sont posés par le code. */
export const appProposedElementSchema = z.object({
  /** Identifiant temporaire (`tmp:1`...) : les références entre éléments le citent. */
  tmpId: z.string().regex(/^tmp:\d+$/),
  kind: z.enum(APP_ELEMENT_KINDS),
  /** Pourquoi cet élément : la justification de l'hypothèse. */
  rationale: text.max(600),
  /** Codes des éléments du TO-BE dont il découle (`P04.2`, `ACT-02`, `RG-029`, `OPT-03`...). */
  fromCodes: z.array(text).max(30),
  /** Propriétés de l'élément propres à son type (sans `id`, `code`, `provenance`, `status`, `meta`, `fromIds`). */
  content: z.record(z.string(), z.unknown()),
});
export type AppProposedElement = z.infer<typeof appProposedElementSchema>;

export const appProposalSchema = z.object({
  /** Ce que contient la proposition, en une ou deux phrases pour le consultant. */
  summary: text.max(600),
  elements: z.array(appProposedElementSchema).min(1).max(400),
});
export type AppProposal = z.infer<typeof appProposalSchema>;

const BASE_PROPERTIES = new Set([
  'id',
  'code',
  'kind',
  'fromIds',
  'provenance',
  'fieldProvenance',
  'status',
  'meta',
]);

/** Description des propriétés de chaque type d'élément (JSON Schema), jointe au prompt. */
export function describeAppKinds(): string {
  const out: Record<string, unknown> = {};
  for (const kind of APP_ELEMENT_KINDS) {
    const schema = z.toJSONSchema(APP_ELEMENT_SCHEMAS[kind], {
      unrepresentable: 'any',
      io: 'input',
    }) as { properties?: Record<string, unknown>; required?: string[] };
    out[kind] = {
      properties: Object.fromEntries(
        Object.entries(schema.properties ?? {}).filter(([name]) => !BASE_PROPERTIES.has(name)),
      ),
      required: (schema.required ?? []).filter((name) => !BASE_PROPERTIES.has(name)),
    };
  }
  return JSON.stringify(out);
}

const donnees = (value: unknown): string =>
  `${DONNEES_OPEN}\n${JSON.stringify(value)}\n${DONNEES_CLOSE}`;

/** `app.propose` (spécification increment-2, 4.1) : le TO-BE clos devient un modèle d'application en hypothèses. */
export const appProposePipeline: PipelineDef<AppProposeInput, AppProposal> = {
  name: 'app.propose',
  version: '1',
  schemaName: 'AppProposal',
  outputSchema: appProposalSchema,
  buildRequest: (input) => ({
    system: `${loadPrompt('app.propose')}\n\nPropriétés de chaque type d'élément (JSON Schema) :\n${describeAppKinds()}`,
    context: `Application des processus ${input.scope.join(', ')}.`,
    messages: [{ role: 'user', content: donnees(input) }],
    maxOutputTokens: 32_000,
    effort: 'medium',
  }),
  semanticCheck: (output) => {
    const seen = new Set<string>();
    const issues: { path: string; message: string }[] = [];
    output.elements.forEach((e, i) => {
      if (seen.has(e.tmpId)) {
        issues.push({
          path: `elements.${i}.tmpId`,
          message: `Identifiant temporaire dupliqué : ${e.tmpId}.`,
        });
      }
      seen.add(e.tmpId);
    });
    return issues;
  },
};

// ------------------------------------------------------------------ traduction en ChangeSet

export class AppProposalError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super(`APP_PROPOSAL_INVALID : ${issues.map((i) => i.message).join(' ')}`.slice(0, 500));
    this.name = 'AppProposalError';
  }
}

export interface SkippedAppElement {
  tmpId: string;
  kind: string;
  label: string;
  reason: string;
}

/**
 * Les sous-éléments (champs, états, transitions) portent leurs propres `fromIds` : l'IA les écrit
 * en codes du TO-BE, remplacés ici par les identifiants ; un code inconnu est retiré.
 */
function mapNestedFromIds(value: unknown, idByCode: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => mapNestedFromIds(v, idByCode));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      k === 'fromIds' && Array.isArray(v)
        ? v.flatMap((c) => (typeof c === 'string' && idByCode.has(c) ? [idByCode.get(c)] : []))
        : mapNestedFromIds(v, idByCode),
    ]),
  );
}

export interface MaterialiseArgs {
  elements: readonly AppProposedElement[];
  toBe: BusinessModel;
  /** Éléments déjà présents (ajout par dialogue) : leurs identifiants sont des références valides. */
  existing?: Record<string, AppElement>;
  at: string;
  aiCallId: string | null;
  /** `ai` : hypothèses de l'IA ; `consultant` : éléments demandés par le consultant (confirmés). */
  as: 'ai' | 'consultant';
  userId?: string | null;
}

/**
 * Éléments complets à partir de la description de l'IA : `fromIds` retrouvés par code (un code
 * inconnu est écarté), provenance et statut posés, schéma vérifié. Un élément invalide, ou qui
 * référence un élément écarté, est retiré et signalé : une proposition partielle vaut mieux
 * qu'une proposition refusée en bloc.
 */
export function materialiseAppElements(args: MaterialiseArgs): {
  elements: AppElement[];
  skipped: SkippedAppElement[];
} {
  const idByCode = new Map(Object.values(args.toBe.elements).map((e) => [e.code, e.id]));
  const skipped: SkippedAppElement[] = [];
  const built = new Map<string, AppElement>();
  const nameOf = (p: AppProposedElement): string => {
    const label = p.content['label'] ?? p.content['appName'];
    return typeof label === 'string' ? label : p.tmpId;
  };
  args.elements.forEach((p, index) => {
    const unknown = p.fromCodes.filter((c) => !idByCode.has(c));
    const fromIds = p.fromCodes.flatMap((c) => {
      const id = idByCode.get(c);
      return id === undefined ? [] : [id];
    });
    const candidate = {
      ...(mapNestedFromIds(p.content, idByCode) as Record<string, unknown>),
      id: p.tmpId,
      code: `~${index + 1}`,
      kind: p.kind,
      fromIds: [...new Set(fromIds)],
      provenance:
        args.as === 'ai'
          ? {
              origin: 'ai_knowledge' as const,
              refs: [],
              rationale: p.rationale,
              ...(args.aiCallId === null ? {} : { aiCallId: args.aiCallId }),
              author: { type: 'ai' as const },
              at: args.at,
            }
          : {
              origin: 'consultant' as const,
              refs: [],
              rationale: p.rationale,
              author: { type: 'user' as const, ...(args.userId ? { userId: args.userId } : {}) },
              at: args.at,
            },
      status:
        args.as === 'ai'
          ? { value: 'hypothesis' as const }
          : {
              value: 'confirmed' as const,
              ...(args.userId ? { decidedBy: args.userId } : {}),
              decidedAt: args.at,
            },
      meta: { createdInVersion: 0, updatedInVersion: 0 },
    };
    const parsed = APP_ELEMENT_SCHEMAS[p.kind].safeParse(candidate);
    if (!parsed.success) {
      skipped.push({
        tmpId: p.tmpId,
        kind: p.kind,
        label: nameOf(p),
        reason: parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join('.') || 'élément'} : ${i.message}`)
          .join(' ; '),
      });
      return;
    }
    if (unknown.length > 0 && fromIds.length === 0 && p.fromCodes.length > 0) {
      // Tous les codes sont inconnus : l'élément reste, sans lien (la cohérence le signale).
    }
    built.set(p.tmpId, candidate as unknown as AppElement);
  });
  // Point fixe : un élément qui référence un élément écarté ou inconnu est écarté à son tour.
  for (let changed = true; changed;) {
    changed = false;
    for (const [tmpId, el] of [...built]) {
      const broken = collectAppRefs(el).find(
        (r) =>
          r.targetId !== tmpId &&
          !(isTempId(r.targetId)
            ? built.has(r.targetId)
            : args.existing?.[r.targetId] !== undefined),
      );
      if (broken === undefined) continue;
      built.delete(tmpId);
      skipped.push({
        tmpId,
        kind: el.kind,
        label: el.label ?? tmpId,
        reason: `Référence inconnue ou écartée : ${broken.targetId} (${broken.path}).`,
      });
      changed = true;
    }
  }
  return { elements: [...built.values()], skipped };
}

export interface BuildAppProposalArgs {
  toBe: BusinessModel;
  /** Modèle de l'application à sa version de tête (vide à la première proposition). */
  app: AppModel;
  proposal: AppProposal;
  userId: string;
  aiCallId: string | null;
  at: string;
  newId?: () => string;
}

export interface AppProposalBuild {
  changeSet: AppChangeSet;
  skipped: SkippedAppElement[];
  count: number;
}

/** ChangeSet `proposal` : tous les éléments en `hypothesis`, auteur `ai`, avec leur justification. */
export function buildAppProposalChangeSet(args: BuildAppProposalArgs): AppProposalBuild {
  const { elements, skipped } = materialiseAppElements({
    elements: args.proposal.elements,
    toBe: args.toBe,
    at: args.at,
    aiCallId: args.aiCallId,
    as: 'ai',
  });
  if (elements.length === 0) {
    throw new AppProposalError([
      { path: 'elements', message: 'Aucun élément valide dans la proposition.' },
    ]);
  }
  const changeSet: AppChangeSet = {
    baseVersion: args.app.version,
    ops: [
      ...(args.app.toBeVersion === args.toBe.version
        ? []
        : [{ op: 'set_to_be_version' as const, version: args.toBe.version }]),
      ...elements.map((element) => ({ op: 'add' as const, element })),
    ],
    cause: 'proposal',
    summary: `Proposition du modèle de l’application (${elements.length} éléments)`,
  };
  const check = applyAppChangeSet(args.app, changeSet, {
    actor: 'ai',
    at: args.at,
    ...(args.newId === undefined ? {} : { newId: args.newId }),
  });
  if (!check.ok) {
    throw new AppProposalError(
      check.errors.map((e: IntegrityError) => ({ path: e.path ?? e.code, message: e.message })),
    );
  }
  return { changeSet, skipped, count: elements.length };
}
