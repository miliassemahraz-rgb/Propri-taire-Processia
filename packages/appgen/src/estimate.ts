import {
  DEFAULT_PRICE_TABLE,
  estimateCostEur,
  type PlanTask,
  type PriceTable,
  type Usage,
} from '@processia/ai';
import type { AppElementKind, AppModel } from '@processia/model';
import { DEFAULT_CHECK_BATCH } from './types.js';

/**
 * Estimation du coût IA d'une génération, sans appel réel (WP-33). Les coefficients viennent de la
 * mesure du squelette (CONVENTIONS.md ≈ 2 000 jetons, ≈ 12 jetons par ligne de TypeScript) et de la
 * génération enregistrée du pilote ; ils sont publiés ici pour être contestés et recalibrés dès que
 * WP-35 aura mesuré une vraie génération (`pnpm --filter @processia/appgen` n'appelle aucun service).
 */
export const ESTIMATE_COEFFICIENTS = {
  /** Prompt système d'un appel `code.write` ou `code.fix`. */
  systemTokens: 450,
  /** CONVENTIONS.md : relu à chaque appel, lu en cache après le premier. */
  conventionsTokens: 2_000,
  /** Éléments du modèle réduits à la tâche. */
  elementsTokens: 1_500,
  /** Fichiers voisins joints (plafond 12 000 jetons ; moyenne observée sur le squelette). */
  neighborTokens: 5_000,
  /** Fichiers produits par une tâche et jetons de sortie par fichier (≈ 90 lignes). */
  filesPerTask: 3,
  outputTokensPerFile: 1_100,
  /** Un tour de correction : sortie du contrôle, fichiers en cause, remplacements. */
  fixInputTokens: 9_000,
  fixOutputTokens: 2_500,
  /** Tours de correction par lot de tâches : attendu, bas, haut (maximum permis : 3 [PO-318]). */
  fixRoundsPerBatch: { low: 0, expected: 1.5, high: 3 },
  /** Plan : jetons d'entrée par élément du modèle et sortie par tâche. */
  planInputTokensPerElement: 350,
  planOutputTokensPerTask: 220,
  /** Relecture IA séparée (`code.review`) : un appel sur la différence complète, bornée. */
  reviewSystemTokens: 600,
  reviewMaxDiffTokens: 60_000,
  reviewOutputTokens: 3_500,
  /** Dispersion des jetons de sortie autour de l'attendu. */
  outputSpread: { low: 0.75, high: 1.5 },
} as const;

/** Tâches d'écriture que produit chaque type d'élément du modèle (heuristique du plan). */
const TASKS_PER_KIND: Record<AppElementKind, { perElements: number; tasks: number }> = {
  app_entity: { perElements: 1, tasks: 3 }, // migration + service/API + tests
  app_role: { perElements: 6, tasks: 1 },
  app_screen: { perElements: 1, tasks: 1 }, // page + textes
  app_workflow: { perElements: 1, tasks: 3 }, // états/transitions + tâches et délais + tests
  app_rule: { perElements: 1, tasks: 1 },
  app_permission: { perElements: 6, tasks: 1 },
  app_notification: { perElements: 4, tasks: 1 },
  app_document_type: { perElements: 3, tasks: 1 },
  app_indicator: { perElements: 3, tasks: 1 },
  app_exception: { perElements: 1, tasks: 1 },
  app_retention: { perElements: 4, tasks: 1 },
  app_branding: { perElements: 1, tasks: 1 },
};

export interface ModelNames {
  plan: string;
  write: string;
  fix: string;
  /** Modèle de `code.review` ; absent : celui du plan (le plus capable, [PO-317]). */
  review?: string;
}

export interface CostEstimate {
  tasks: number;
  batches: number;
  /** Euros : sans correction et avec peu de sortie / attendu / trois tours par lot. */
  lowEur: number;
  expectedEur: number;
  highEur: number;
  breakdownEur: { plan: number; write: number; fix: number; review: number };
  /** Générations de 20 € qu'il faut enchaîner pour couvrir l'attendu. */
  relaunches: (capEur: number) => number;
  tokens: { input: number; output: number };
}

const cost = (usage: Usage, model: string, prices: PriceTable): number =>
  estimateCostEur(usage, model, prices);

/** Nombre de tâches d'écriture qu'un modèle d'application entraîne (première génération). */
export function taskCountForModel(model: AppModel): number {
  const counts = new Map<AppElementKind, number>();
  for (const el of Object.values(model.elements))
    counts.set(el.kind, (counts.get(el.kind) ?? 0) + 1);
  let tasks = 0;
  for (const [kind, n] of counts) {
    const rule = TASKS_PER_KIND[kind];
    tasks += Math.ceil(n / rule.perElements) * rule.tasks;
  }
  return tasks;
}

interface Workload {
  tasks: number;
  elements: number;
  files?: number;
}

function estimateWorkload(
  work: Workload,
  prices: PriceTable,
  models: ModelNames,
  batchSize: number,
): CostEstimate {
  const c = ESTIMATE_COEFFICIENTS;
  const batches = Math.max(1, Math.ceil(work.tasks / batchSize));
  const filesPerTask =
    work.files === undefined ? c.filesPerTask : work.files / Math.max(1, work.tasks);

  const planUsage: Usage = {
    inputTokens: c.systemTokens + c.conventionsTokens + work.elements * c.planInputTokensPerElement,
    outputTokens: work.tasks * c.planOutputTokensPerTask,
  };
  const plan = cost(planUsage, models.plan, prices);

  const writeAt = (spread: number): number => {
    // Le premier appel lit CONVENTIONS.md en clair, les suivants dans le cache du fournisseur.
    const perTaskInput = c.systemTokens + c.elementsTokens + c.neighborTokens;
    const out = Math.round(filesPerTask * c.outputTokensPerFile * spread);
    const first = cost(
      { inputTokens: perTaskInput + c.conventionsTokens, outputTokens: out },
      models.write,
      prices,
    );
    const next = cost(
      {
        inputTokens: perTaskInput + c.conventionsTokens,
        outputTokens: out,
        cacheReadTokens: c.conventionsTokens,
      },
      models.write,
      prices,
    );
    return first + next * Math.max(0, work.tasks - 1);
  };
  const fixAt = (roundsPerBatch: number, spread: number): number =>
    batches *
    roundsPerBatch *
    cost(
      {
        inputTokens: c.fixInputTokens + c.conventionsTokens + c.systemTokens,
        outputTokens: Math.round(c.fixOutputTokens * spread),
        cacheReadTokens: c.conventionsTokens,
      },
      models.fix,
      prices,
    );

  // Relecture : la différence entière (3 fichiers de 1 100 jetons par tâche), bornée à 60 000 jetons.
  const reviewAt = (spread: number): number =>
    cost(
      {
        inputTokens:
          c.reviewSystemTokens +
          c.elementsTokens +
          Math.min(
            c.reviewMaxDiffTokens,
            Math.round(work.tasks * filesPerTask * c.outputTokensPerFile),
          ),
        outputTokens: Math.round(c.reviewOutputTokens * spread),
      },
      models.review ?? models.plan,
      prices,
    );

  const writeExpected = writeAt(1);
  const fixExpected = fixAt(c.fixRoundsPerBatch.expected, 1);
  const review = reviewAt(1);
  const lowEur = plan + writeAt(c.outputSpread.low) + fixAt(c.fixRoundsPerBatch.low, 1) + review;
  // Haut : deux relectures (une demande de correction du consultant refait la relecture).
  const highEur =
    plan * 1.5 +
    writeAt(c.outputSpread.high) +
    fixAt(c.fixRoundsPerBatch.high, c.outputSpread.high) +
    2 * reviewAt(c.outputSpread.high);
  const expectedEur = plan + writeExpected + fixExpected + review;
  const perTaskTokens = c.systemTokens + c.elementsTokens + c.neighborTokens + c.conventionsTokens;
  return {
    tasks: work.tasks,
    batches,
    lowEur: round2(lowEur),
    expectedEur: round2(expectedEur),
    highEur: round2(highEur),
    breakdownEur: {
      plan: round2(plan),
      write: round2(writeExpected),
      fix: round2(fixExpected),
      review: round2(review),
    },
    relaunches: (capEur) => Math.max(1, Math.ceil(expectedEur / capEur)),
    tokens: {
      input: Math.round(
        planUsage.inputTokens +
          work.tasks * perTaskTokens +
          batches * c.fixInputTokens +
          c.reviewSystemTokens +
          c.elementsTokens +
          Math.min(
            c.reviewMaxDiffTokens,
            Math.round(work.tasks * filesPerTask * c.outputTokensPerFile),
          ),
      ),
      output: Math.round(
        planUsage.outputTokens +
          work.tasks * filesPerTask * c.outputTokensPerFile +
          c.reviewOutputTokens,
      ),
    },
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Estimation affichée avec le plan (tâches réellement planifiées). */
export function estimatePlanCost(
  tasks: readonly PlanTask[],
  elementCount: number,
  prices: PriceTable = DEFAULT_PRICE_TABLE,
  models: ModelNames = { plan: 'default', write: 'default', fix: 'default' },
  batchSize: number = DEFAULT_CHECK_BATCH,
): CostEstimate {
  return estimateWorkload(
    {
      tasks: tasks.length,
      elements: elementCount,
      files: tasks.reduce((n, task) => n + task.files.length, 0),
    },
    prices,
    models,
    batchSize,
  );
}

/** Estimation d'une première génération complète d'un modèle d'application (décision du PO). */
export function estimateFirstGeneration(
  model: AppModel,
  prices: PriceTable = DEFAULT_PRICE_TABLE,
  models: ModelNames = { plan: 'default', write: 'default', fix: 'default' },
  batchSize: number = DEFAULT_CHECK_BATCH,
): CostEstimate {
  return estimateWorkload(
    { tasks: taskCountForModel(model), elements: Object.keys(model.elements).length },
    prices,
    models,
    batchSize,
  );
}
