import { z } from 'zod';
import { enumerateProcessScenarios, type ProcessScenario } from './ops/scenarios.js';
import type { AppModel } from './schema/app-model.js';
import type {
  AppEntity,
  AppException,
  AppFieldType,
  AppRole,
  AppWorkflow,
} from './schema/elements.js';

/**
 * Recette de l'application (WP-37, spécification increment-2 4.2 et 4.3, ADR 0053).
 *
 * Les scénarios de recette sont produits **à partir du modèle** : un par chemin d'un circuit et un
 * par exception (`enumerateProcessScenarios`, même identifiant que le marqueur `@scenario` des
 * tests Playwright générés). Chaque scénario est écrit en étapes structurées et lisibles : le texte
 * français est composé par l'interface (`@processia/i18n`), pas ici, pour que le même scénario
 * serve à la recette humaine et aux tests. Les jeux de données fictifs (`testdata`) décrivent les
 * objets du modèle ; l'IA ne fournit que les valeurs, normalisées ici.
 */

const label = z.string().min(1).max(300);

// ---------------------------------------------------------------------- scénarios lisibles

export const RECETTE_STEP_KINDS = [
  'start',
  'transition',
  'end',
  'trigger',
  'exception_step',
  'resume',
] as const;

export const RecetteStepSchema = z.object({
  kind: z.enum(RECETTE_STEP_KINDS),
  /** Libellé de l'action (transition, étape d'exception) ou de l'événement déclencheur. */
  label: label.optional(),
  fromLabel: label.optional(),
  toLabel: label.optional(),
  /** État concerné (début, fin, reprise). */
  stateLabel: label.optional(),
  /** Libellés des rôles qui jouent l'étape. */
  roles: z.array(label).max(10).default([]),
  /** Condition lisible de la transition (`AppWorkflowTransition.condition`). */
  condition: z.string().max(500).optional(),
  /** Détail : délai en jours, événement, action d'exception. */
  detail: z.string().max(300).optional(),
  days: z.number().int().positive().optional(),
  action: z.string().max(40).optional(),
});
export type RecetteStep = z.infer<typeof RecetteStepSchema>;

export const RECETTE_SCENARIO_KINDS = ['path', 'exception'] as const;

export const RecetteScenarioDefSchema = z.object({
  /** Identifiant stable : celui du marqueur `@scenario`. */
  scenarioId: z.string().min(1).max(300),
  kind: z.enum(RECETTE_SCENARIO_KINDS),
  workflowCode: z.string().max(40),
  workflowLabel: label,
  /** Objet dont le circuit pilote l'état. */
  entityLabel: label,
  /** Pour une exception : son libellé ; sinon vide. */
  exceptionLabel: label.optional(),
  steps: z.array(RecetteStepSchema).min(1).max(80),
  /** Rôles qui interviennent, sans doublon (libellés). */
  roles: z.array(label).max(20),
});
export type RecetteScenarioDef = z.infer<typeof RecetteScenarioDefSchema>;

const byCode = (a: { code: string }, b: { code: string }): number =>
  a.code.localeCompare(b.code, 'fr', { numeric: true });

function roleLabels(model: AppModel, ids: readonly string[]): string[] {
  return ids
    .map((id) => model.elements[id])
    .filter((element): element is AppRole => element?.kind === 'app_role')
    .map((role) => role.label);
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

function pathSteps(
  model: AppModel,
  workflow: AppWorkflow,
  transitionKeys: string[],
): RecetteStep[] {
  const state = (key: string): string =>
    workflow.states.find((candidate) => candidate.key === key)?.label ?? key;
  const initial = workflow.states.find((s) => s.initial === true) ?? workflow.states[0];
  const steps: RecetteStep[] = [];
  if (initial !== undefined) steps.push({ kind: 'start', stateLabel: initial.label, roles: [] });
  let last = initial?.label ?? '';
  for (const key of transitionKeys) {
    const transition = workflow.transitions.find((candidate) => candidate.key === key);
    if (transition === undefined) continue;
    last = state(transition.to);
    steps.push({
      kind: 'transition',
      label: transition.label,
      fromLabel: state(transition.from),
      toLabel: last,
      roles: roleLabels(model, transition.roleIds),
      ...(transition.condition === undefined ? {} : { condition: transition.condition }),
    });
  }
  steps.push({ kind: 'end', stateLabel: last, roles: [] });
  return steps;
}

function exceptionSteps(
  model: AppModel,
  exception: AppException,
  workflow: AppWorkflow | undefined,
): RecetteStep[] {
  const trigger = exception.trigger;
  const steps: RecetteStep[] = [];
  if (trigger.kind === 'state_overdue') {
    const stateLabel =
      workflow?.states.find((s) => s.key === trigger.stateKey)?.label ?? trigger.stateKey;
    steps.push({
      kind: 'trigger',
      action: 'state_overdue',
      stateLabel,
      days: trigger.afterDays,
      roles: [],
    });
  } else if (trigger.kind === 'event') {
    steps.push({
      kind: 'trigger',
      action: 'event',
      detail: trigger.event.slice(0, 300),
      roles: [],
    });
  } else {
    steps.push({ kind: 'trigger', action: 'manual', roles: [] });
  }
  for (const step of exception.circuit) {
    steps.push({
      kind: 'exception_step',
      label: step.label,
      action: step.action,
      roles: roleLabels(model, [step.roleId]),
    });
  }
  if (exception.resumeStateKey !== undefined) {
    const stateLabel =
      workflow?.states.find((s) => s.key === exception.resumeStateKey)?.label ??
      exception.resumeStateKey;
    steps.push({ kind: 'resume', stateLabel, roles: [] });
  }
  return steps;
}

/**
 * Scénarios de recette du modèle, dans l'ordre stable de `enumerateProcessScenarios`. Un circuit
 * sans transition donne un scénario réduit à son état initial (aucun chemin n'est énuméré : il
 * n'apparaît pas).
 */
export function buildRecetteScenarios(model: AppModel): RecetteScenarioDef[] {
  return buildRecetteScenariosReport(model).scenarios;
}

const cut = (value: string, max: number): string =>
  value.length > max ? value.slice(0, max) : value;

function fitStep(step: RecetteStep): RecetteStep {
  const fit = (value: string | undefined, max: number): string | undefined =>
    value === undefined ? undefined : cut(value, max);
  const out: RecetteStep = { ...step, roles: step.roles.slice(0, 10).map((r) => cut(r, 300)) };
  for (const key of ['label', 'fromLabel', 'toLabel', 'stateLabel'] as const) {
    const value = fit(step[key], 300);
    if (value === undefined || value === '') delete out[key];
    else out[key] = value;
  }
  const condition = fit(step.condition, 500);
  if (condition === undefined) delete out.condition;
  else out.condition = condition;
  const detail = fit(step.detail, 300);
  if (detail === undefined) delete out.detail;
  else out.detail = detail;
  const action = fit(step.action, 40);
  if (action === undefined) delete out.action;
  else out.action = action;
  return out;
}

/**
 * Ramène une définition aux limites de `RecetteScenarioDefSchema` (libellés coupés, objet de repli
 * quand le circuit n'a pas d'objet) puis la valide. `undefined` si elle reste invalide : elle est
 * alors écartée et signalée par `buildRecetteScenariosReport`, jamais stockée.
 */
export function fitScenarioDef(def: RecetteScenarioDef): RecetteScenarioDef | undefined {
  const entityLabel = [def.entityLabel, def.workflowLabel, def.workflowCode].find(
    (candidate) => candidate !== '',
  );
  const candidate: RecetteScenarioDef = {
    ...def,
    workflowCode: cut(def.workflowCode, 40),
    workflowLabel: cut(def.workflowLabel, 300),
    entityLabel: cut(entityLabel ?? def.scenarioId, 300),
    steps: def.steps.slice(0, 80).map(fitStep),
    roles: def.roles.slice(0, 20).map((r) => cut(r, 300)),
  };
  if (def.exceptionLabel !== undefined) candidate.exceptionLabel = cut(def.exceptionLabel, 300);
  const parsed = RecetteScenarioDefSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export interface RecetteScenariosReport {
  scenarios: RecetteScenarioDef[];
  /** Identifiants des scénarios du modèle qui n'ont pu être mis en forme (définition invalide). */
  rejected: string[];
}

export function buildRecetteScenariosReport(model: AppModel): RecetteScenariosReport {
  const out: RecetteScenarioDef[] = [];
  const workflows = new Map<string, AppWorkflow>();
  for (const element of Object.values(model.elements)) {
    if (element.kind === 'app_workflow') workflows.set(element.key, element);
  }
  const entityLabel = (workflow: AppWorkflow | undefined): string => {
    const entity = workflow === undefined ? undefined : model.elements[workflow.entityId];
    return entity?.kind === 'app_entity' ? entity.label : (workflow?.label ?? '');
  };
  for (const scenario of enumerateProcessScenarios(model) as ProcessScenario[]) {
    const workflow = workflows.get(scenario.workflowKey);
    if (scenario.kind === 'path') {
      if (workflow === undefined) continue;
      const steps = pathSteps(model, workflow, scenario.transitions);
      out.push({
        scenarioId: scenario.id,
        kind: 'path',
        workflowCode: workflow.code,
        workflowLabel: workflow.label,
        entityLabel: entityLabel(workflow),
        steps,
        roles: unique(steps.flatMap((step) => step.roles)),
      });
      continue;
    }
    const exception = Object.values(model.elements).find(
      (element): element is AppException =>
        element.kind === 'app_exception' && element.key === scenario.exceptionKey,
    );
    if (exception === undefined) continue;
    const steps = exceptionSteps(model, exception, workflow);
    out.push({
      scenarioId: scenario.id,
      kind: 'exception',
      workflowCode: workflow?.code ?? '',
      workflowLabel: workflow?.label ?? exception.label,
      entityLabel: entityLabel(workflow),
      exceptionLabel: exception.label,
      steps,
      roles: unique(steps.flatMap((step) => step.roles)),
    });
  }
  const scenarios: RecetteScenarioDef[] = [];
  const rejected: string[] = [];
  for (const def of out) {
    const fitted = fitScenarioDef(def);
    if (fitted === undefined) rejected.push(def.scenarioId);
    else scenarios.push(fitted);
  }
  return { scenarios, rejected };
}

// ---------------------------------------------------------------------- comptes de test

export interface RecetteAccountDef {
  roleCode: string;
  roleLabel: string;
  /** Identifiant du compte de test : fictif, sur un domaine réservé aux essais. */
  email: string;
  external: boolean;
  authentication: AppRole['authentication'];
  administrator: boolean;
}

/** Un compte de test par rôle du modèle, ordre des codes. */
export function recetteAccounts(model: AppModel): RecetteAccountDef[] {
  return Object.values(model.elements)
    .filter((element): element is AppRole => element.kind === 'app_role')
    .sort(byCode)
    .map((role) => ({
      roleCode: role.code,
      roleLabel: role.label,
      email: `${role.key.replace(/_/g, '-')}@recette.example.test`,
      external: role.external,
      authentication: role.authentication,
      administrator: role.administrator === true,
    }));
}

// ---------------------------------------------------------------------- données fictives

/** Nombre d'enregistrements fictifs demandés par objet. */
export const TESTDATA_RECORDS_PER_ENTITY = 3;
export const TESTDATA_MAX_ENTITIES = 20;

export interface TestdataFieldInput {
  key: string;
  label: string;
  type: AppFieldType;
  required: boolean;
  personalData: boolean;
  enumValues?: { value: string; label: string }[];
  maxLength?: number;
  min?: number;
  max?: number;
}

export interface TestdataEntityInput {
  key: string;
  code: string;
  label: string;
  fields: TestdataFieldInput[];
}

export interface TestdataInput {
  appName: string;
  recordsPerEntity: number;
  entities: TestdataEntityInput[];
}

/** Description des objets pour le pipeline `testdata` : structure seule, aucune donnée. */
export function buildTestdataInput(model: AppModel, appName: string): TestdataInput {
  const entities = Object.values(model.elements)
    .filter((element): element is AppEntity => element.kind === 'app_entity')
    .sort(byCode)
    .slice(0, TESTDATA_MAX_ENTITIES)
    .map((entity) => ({
      key: entity.key,
      code: entity.code,
      label: entity.label,
      fields: entity.fields.slice(0, 30).map((field) => ({
        key: field.key,
        label: field.label,
        type: field.type,
        required: field.required,
        personalData: field.personalData === true,
        ...(field.enumValues === undefined ? {} : { enumValues: field.enumValues }),
        ...(field.maxLength === undefined ? {} : { maxLength: field.maxLength }),
        ...(field.min === undefined ? {} : { min: field.min }),
        ...(field.max === undefined ? {} : { max: field.max }),
      })),
    }));
  return { appName, recordsPerEntity: TESTDATA_RECORDS_PER_ENTITY, entities };
}

export const TestdataRecordSchema = z.object({
  /** Libellé court de l'enregistrement, pour le lire d'un coup d'œil. */
  label: z.string().min(1).max(120),
  values: z.record(z.string(), z.union([z.string().max(300), z.number(), z.boolean()])),
});
export type TestdataRecord = z.infer<typeof TestdataRecordSchema>;

export const TestdataDatasetSchema = z.object({
  /** Clé de l'objet (`AppEntity.key`). */
  entityKey: z.string().min(1).max(80),
  records: z.array(TestdataRecordSchema).min(1).max(10),
});
export type TestdataDataset = z.infer<typeof TestdataDatasetSchema>;

export const TestdataContentSchema = z.object({
  datasets: z.array(TestdataDatasetSchema).min(1).max(TESTDATA_MAX_ENTITIES),
});
export type TestdataContent = z.infer<typeof TestdataContentSchema>;

/**
 * Jeu de données réduit à ce que le modèle accepte : objets et champs inconnus retirés, valeurs
 * coupées à la longueur du champ, un jeu minimal pour un objet que l'IA a omis. Déterministe.
 */
export function normalizeTestdata(
  content: TestdataContent | undefined,
  input: TestdataInput,
): TestdataDataset[] {
  return input.entities.map((entity) => {
    const given = content?.datasets.find((dataset) => dataset.entityKey === entity.key);
    const fields = new Map(entity.fields.map((field) => [field.key, field]));
    const records = (given?.records ?? []).slice(0, input.recordsPerEntity).map((record) => {
      const values: TestdataRecord['values'] = {};
      for (const [key, value] of Object.entries(record.values)) {
        const field = fields.get(key);
        if (field === undefined) continue;
        values[key] =
          typeof value === 'string' && field.maxLength !== undefined
            ? value.slice(0, field.maxLength)
            : value;
      }
      return { label: record.label, values };
    });
    return {
      entityKey: entity.key,
      records: records.length > 0 ? records : [{ label: `${entity.label} 1`, values: {} }],
    };
  });
}
