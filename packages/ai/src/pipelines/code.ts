import { loadPrompt } from '../prompts.js';
import type { PipelineDef } from '../runner.js';
import type { SemanticIssue } from '../errors.js';
import { pathRefusal } from '../appgen/paths.js';
import {
  codeFixSchema,
  codePlanSchema,
  codeReviewSchema,
  codeWriteSchema,
  type CodeFix,
  type CodePlan,
  type CodeReview,
  type CodeWrite,
  type FileChange,
  type PlanTask,
} from '../appgen/schemas.js';

/** Fichier joint au contexte (voisin, fichier en cause) : contenu actuel, déjà borné par l'appelant. */
export interface ContextFile {
  path: string;
  content: string;
}

/** Consignes de réalisation (WP-35) : un bloc `<consignes_metier>` seulement quand il y en a. */
const guidanceBlock = (guidance: string | undefined): string[] =>
  guidance === undefined || guidance === '' ? [] : [block('consignes_metier', guidance)];

const block = (name: string, value: unknown): string =>
  `<${name}>\n${typeof value === 'string' ? value : JSON.stringify(value, null, 1)}\n</${name}>`;

// ------------------------------------------------------------------ code.plan

export interface CodePlanInput {
  /** `diffAppModel(précédent, courant)`. */
  diff: unknown;
  /** Éléments ajoutés ou modifiés, en JSON (réduits aux propriétés utiles). */
  elements: unknown[];
  /** Fichiers actuels du projet (chemins seulement). */
  tree: string[];
  /** CONVENTIONS.md du projet. */
  conventions: string;
  /** Consignes de réalisation des fonctions métier des éléments changés (WP-35). */
  guidance?: string;
}

/** Éléments dont les chemins se rejouent en scénarios de bout en bout (circuits et exceptions). */
const SCENARIO_ELEMENT_KINDS = new Set(['app_workflow', 'app_exception']);

function checkPlan(plan: CodePlan, input: CodePlanInput): SemanticIssue[] {
  const issues: SemanticIssue[] = [];
  const scenarioCodes = new Set(
    input.elements.flatMap((element) => {
      const { kind, code } = element as { kind?: string; code?: string };
      return kind !== undefined && code !== undefined && SCENARIO_ELEMENT_KINDS.has(kind)
        ? [code]
        : [];
    }),
  );
  const coversScenarios = plan.tasks.some((task) =>
    task.covers.some((code) => scenarioCodes.has(code)),
  );
  const writesE2e = plan.tasks.some((task) =>
    task.files.some((file) => file.path.startsWith('e2e/tests/') && file.action === 'create'),
  );
  if (coversScenarios && !writesE2e) {
    issues.push({
      path: 'tasks',
      message:
        'le plan couvre un circuit ou une exception : une tâche doit créer les scénarios de bout en bout (fichiers sous e2e/tests/)',
    });
  }
  const seen = new Set<string>();
  plan.tasks.forEach((task, index) => {
    if (seen.has(task.key)) {
      issues.push({ path: `tasks.${index}.key`, message: `clé de tâche en double : ${task.key}` });
    }
    seen.add(task.key);
    for (const file of task.files) {
      const refusal = pathRefusal(file.path);
      if (refusal !== null) {
        issues.push({
          path: `tasks.${index}.files`,
          message: `${refusal} : ${file.path} ne peut pas être planifié`,
        });
      }
    }
  });
  return issues;
}

export const codePlanPipeline: PipelineDef<CodePlanInput, CodePlan> = {
  name: 'code.plan',
  version: '2',
  schemaName: 'CodePlan',
  outputSchema: codePlanSchema,
  buildRequest: (input) => ({
    system: loadPrompt('code.plan'),
    context: input.conventions,
    messages: [
      {
        role: 'user',
        content: [
          '<donnees>',
          block('difference', input.diff),
          block('elements', input.elements),
          block('arborescence', input.tree.join('\n')),
          ...guidanceBlock(input.guidance),
          '</donnees>',
        ].join('\n'),
      },
    ],
    maxOutputTokens: 12_000,
    effort: 'high',
  }),
  semanticCheck: (output, input) => checkPlan(output, input),
};

// ------------------------------------------------------------------ code.write

export interface CodeWriteInput {
  task: PlanTask;
  /** Éléments du modèle réalisés par la tâche (contexte réduit). */
  elements: unknown[];
  conventions: string;
  /** Fichiers de la tâche (contenu actuel) et fichiers voisins. */
  neighbors: ContextFile[];
  /** Consignes de réalisation des fonctions métier des éléments de la tâche (WP-35). */
  guidance?: string;
  /** Identifiants `@scenario` que les tests de bout en bout de la tâche doivent porter. */
  scenarios?: string[];
}

function checkChanges(changes: readonly FileChange[]): SemanticIssue[] {
  const issues: SemanticIssue[] = [];
  changes.forEach((change, index) => {
    const refusal = pathRefusal(change.path);
    if (refusal !== null) {
      issues.push({ path: `changes.${index}.path`, message: `${refusal} : ${change.path}` });
    }
  });
  return issues;
}

export const codeWritePipeline: PipelineDef<CodeWriteInput, CodeWrite> = {
  name: 'code.write',
  version: '2',
  schemaName: 'CodeWrite',
  outputSchema: codeWriteSchema,
  buildRequest: (input) => ({
    system: loadPrompt('code.write'),
    context: input.conventions,
    messages: [
      {
        role: 'user',
        content: [
          '<donnees>',
          block('tache', input.task),
          block('elements', input.elements),
          ...guidanceBlock(input.guidance),
          ...(input.scenarios === undefined || input.scenarios.length === 0
            ? []
            : [block('scenarios_attendus', input.scenarios)]),
          ...input.neighbors.map(
            (file) => `<fichier chemin="${file.path}">\n${file.content}\n</fichier>`,
          ),
          '</donnees>',
        ].join('\n'),
      },
    ],
    maxOutputTokens: 32_000,
    effort: 'medium',
  }),
  semanticCheck: (output) => checkChanges(output.changes),
};

// ------------------------------------------------------------------ code.fix

export interface CodeFixInput {
  /** Contrôle en échec : commande, état et fin de sa sortie. */
  check: { command: string; script?: string; status: string; output: string };
  files: ContextFile[];
  conventions: string;
  /** Tour de correction, à partir de 1. */
  round: number;
  maxRounds: number;
}

export const codeFixPipeline: PipelineDef<CodeFixInput, CodeFix> = {
  name: 'code.fix',
  version: '1',
  schemaName: 'CodeFix',
  outputSchema: codeFixSchema,
  buildRequest: (input) => ({
    system: loadPrompt('code.fix'),
    context: input.conventions,
    messages: [
      {
        role: 'user',
        content: [
          '<donnees>',
          block('tour', `${input.round} sur ${input.maxRounds}`),
          block('controle', input.check),
          ...input.files.map(
            (file) => `<fichier chemin="${file.path}">\n${file.content}\n</fichier>`,
          ),
          '</donnees>',
        ].join('\n'),
      },
    ],
    maxOutputTokens: 24_000,
    effort: 'medium',
  }),
  semanticCheck: (output) => checkChanges(output.changes),
};

// ------------------------------------------------------------------ code.review

export interface ReviewFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** Différence unifiée du fichier, bornée par l'appelant. */
  patch: string;
  truncated: boolean;
}

export interface CodeReviewInput {
  /** Éléments du modèle de l'application réalisés par la génération (réduits). */
  elements: unknown[];
  /** Différence complète de la génération, fichier par fichier. */
  files: ReviewFile[];
  /** Résultat des contrôles automatiques (catégorie et état), sans leur sortie. */
  checks: { category: string; status: string }[];
}

/**
 * Relecture IA séparée : un appel indépendant, SANS l'historique de l'écriture (ni plan, ni
 * tâches, ni dialogue), qui lit la différence complète et le modèle. Le modèle vient de la
 * configuration du client (`code.review`), jamais du code.
 */
export const codeReviewPipeline: PipelineDef<CodeReviewInput, CodeReview> = {
  name: 'code.review',
  version: '1',
  schemaName: 'CodeReview',
  outputSchema: codeReviewSchema,
  buildRequest: (input) => ({
    system: loadPrompt('code.review'),
    messages: [
      {
        role: 'user',
        content: [
          '<donnees>',
          block('elements', input.elements),
          block('controles', input.checks),
          ...input.files.map(
            (file) =>
              `<diff chemin="${file.path}" etat="${file.status}"${file.truncated ? ' tronque="oui"' : ''}>\n${file.patch}\n</diff>`,
          ),
          '</donnees>',
        ].join('\n'),
      },
    ],
    maxOutputTokens: 12_000,
    effort: 'high',
  }),
  semanticCheck: (output) => {
    const issues: SemanticIssue[] = [];
    const severe = output.findings.some((f) => f.severity === 'critical' || f.severity === 'high');
    if (severe && output.verdict !== 'blocking') {
      issues.push({
        path: 'verdict',
        message: 'un constat critique ou haut impose le verdict « blocking »',
      });
    }
    if (!severe && output.verdict === 'blocking') {
      issues.push({
        path: 'verdict',
        message: 'le verdict « blocking » exige un constat critique ou haut',
      });
    }
    if (output.verdict === 'ok' && output.findings.some((f) => f.severity !== 'info')) {
      issues.push({
        path: 'verdict',
        message: 'le verdict « ok » n’admet que des constats « info »',
      });
    }
    return issues;
  },
};

export const CODE_PIPELINES = {
  plan: codePlanPipeline,
  write: codeWritePipeline,
  fix: codeFixPipeline,
  review: codeReviewPipeline,
} as const;
