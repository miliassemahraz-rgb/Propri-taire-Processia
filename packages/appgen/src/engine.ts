import {
  AiBudgetExceeded,
  codeFixPipeline,
  codePlanPipeline,
  codeWritePipeline,
  type PlanTask,
} from '@processia/ai';
import {
  appCoherenceErrors,
  checkAppCoherence,
  diffAppModel,
  type AppModel,
  type AppModelDiff,
} from '@processia/model';
import { firstFailure } from './checks.js';
import {
  CONTEXT_LIMITS,
  boundedElements,
  elementsForCodes,
  filesFromOutput,
  neighborFiles,
} from './context.js';
import {
  DEFAULT_CHECK_BATCH,
  MAX_FIX_ROUNDS,
  type AiPort,
  type CheckReport,
  type CheckRunner,
  type GenerationErrorCode,
  type GenerationStore,
  type GenerationTask,
} from './types.js';
import { type GitWorkspace, WorkspaceError } from './workspace.js';

/** Erreur d'une génération : code stable, jamais de contenu du projet. */
export class GenerationError extends Error {
  constructor(
    readonly code: GenerationErrorCode,
    detail = '',
  ) {
    super(detail === '' ? code : `${code} : ${detail}`);
    this.name = 'GenerationError';
  }
}

export interface EngineDeps {
  store: GenerationStore;
  ai: AiPort;
  workspace: GitWorkspace;
  /** Contrôles du runner (ou simulés) ; absent : aucun contrôle (non utilisé en production). */
  checks: CheckRunner | null;
  /** Modèle de l'application de cette version et de la précédente (`emptyAppModel` au départ). */
  model: AppModel;
  previousModel: AppModel;
  /** Enregistre le dépôt (bundle) dans le stockage après chaque commit : point de reprise. */
  persist: (workspace: GitWorkspace) => Promise<void>;
  checkBatch?: number;
  maxFixRounds?: number;
  /**
   * Échéance (ms depuis l'époque) : passée, l'agent n'entame plus rien et enregistre l'échec
   * `TIMEOUT` (relançable) avant que la tâche pg-boss n'expire.
   */
  deadlineMs?: number;
  now?: () => number;
}

function assertInTime(deps: EngineDeps): void {
  if (deps.deadlineMs !== undefined && (deps.now ?? Date.now)() >= deps.deadlineMs) {
    throw new GenerationError('TIMEOUT', 'durée maximale d’exécution atteinte');
  }
}

/** Contrôle d'entrée d'une génération : modèle cohérent (PO-344) et différence non vide. */
export function prepareDiff(previous: AppModel, current: AppModel): AppModelDiff {
  if (appCoherenceErrors(checkAppCoherence(current)).length > 0) {
    throw new GenerationError('MODEL_INCOHERENT');
  }
  const diff = diffAppModel(previous, current);
  const content =
    diff.added.length > 0 ||
    diff.removed.length > 0 ||
    diff.modified.some((entry) => entry.content);
  if (!content) throw new GenerationError('NOTHING_TO_GENERATE');
  return diff;
}

const stateOf = (deps: EngineDeps) => deps.store.state;

/** Le plafond est atteint : plus aucun appel IA ne démarre ; la tâche en cours s'est terminée. */
function exhausted(deps: EngineDeps): boolean {
  const { spentEur, capEur } = stateOf(deps);
  return spentEur >= capEur;
}

async function charge(deps: EngineDeps, costEur: number): Promise<void> {
  const spent = Math.round((stateOf(deps).spentEur + costEur) * 1e6) / 1e6;
  await deps.store.patch({ spentEur: spent });
}

/** Phase 1 : le plan (`code.plan`), affiché au consultant avec l'estimation de coût. */
export async function planGeneration(
  deps: EngineDeps,
  estimate: (tasks: PlanTask[]) => number | null,
): Promise<void> {
  const { store, ai, workspace } = deps;
  const diff = prepareDiff(deps.previousModel, deps.model);
  await store.patch({ status: 'planning', errorCode: null, errorDetail: null });
  const changedCodes = new Set([...diff.added, ...diff.modified].map((entry) => entry.code));
  const changed = Object.values(deps.model.elements).filter((el) => changedCodes.has(el.code));
  const conventions = (await workspace.read('CONVENTIONS.md')) ?? '';
  try {
    const result = await ai.run(codePlanPipeline, {
      diff,
      elements: boundedElements(changed, CONTEXT_LIMITS.planElementsChars),
      tree: await workspace.files(),
      conventions,
    });
    await charge(deps, result.costEur);
    await store.setPlan(result.output.summary, result.output.tasks, estimate(result.output.tasks));
    await store.patch({ status: 'plan_ready' });
  } catch (error) {
    // Plafond atteint avant même le plan : rien à reprendre, le consultant relance avec un autre plafond.
    if (error instanceof AiBudgetExceeded) throw new GenerationError('BUDGET_EXCEEDED');
    throw new GenerationError('PLAN_FAILED', errorName(error));
  }
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Error');

/**
 * Phase 2 : écriture tâche par tâche (un commit chacune), contrôles après chaque lot, boucle de
 * correction bornée, arrêt propre au plafond. Reprenable : seules les tâches non terminées
 * s'exécutent, sur la branche où le dépôt s'était arrêté.
 */
export async function runGeneration(deps: EngineDeps): Promise<void> {
  const { store } = deps;
  const batch = deps.checkBatch ?? DEFAULT_CHECK_BATCH;
  try {
    await store.patch({ status: 'writing', errorCode: null, errorDetail: null });
    let sinceChecks = 0;
    for (const task of store.tasks.filter((t) => t.kind === 'write' && t.status !== 'done')) {
      if (exhausted(deps)) return pause(deps);
      assertInTime(deps);
      await writeTask(deps, task);
      sinceChecks += 1;
      await store.patch({ checksDue: true });
      if (sinceChecks >= batch && hasPendingWrites(deps)) {
        if (!(await checkAndFix(deps))) return;
        sinceChecks = 0;
      }
    }
    if (stateOf(deps).checksDue || sinceChecks > 0) {
      if (!(await checkAndFix(deps))) return;
    }
    await store.patch({ status: 'completed', checksDue: false });
  } catch (error) {
    if (error instanceof AiBudgetExceeded) return pause(deps);
    const failure =
      error instanceof GenerationError ? error : new GenerationError('INTERNAL', errorName(error));
    await store.patch({ status: 'failed', errorCode: failure.code, errorDetail: failure.message });
  }
}

const hasPendingWrites = (deps: EngineDeps): boolean =>
  deps.store.tasks.some((t) => t.kind === 'write' && t.status !== 'done');

async function pause(deps: EngineDeps): Promise<void> {
  await deps.store.patch({ status: 'paused_budget' });
}

async function writeTask(deps: EngineDeps, task: GenerationTask): Promise<void> {
  const { store, ai, workspace } = deps;
  const plan = task.plan;
  if (plan === null) throw new GenerationError('INTERNAL', 'tâche sans plan');
  await store.saveTask({ ...task, status: 'running', error: null });
  const conventions = (await workspace.read('CONVENTIONS.md')) ?? '';
  const elements = boundedElements(
    elementsForCodes(deps.model, plan.covers),
    CONTEXT_LIMITS.elementsChars,
  );
  let result;
  try {
    result = await ai.run(codeWritePipeline, {
      task: plan,
      elements,
      conventions,
      neighbors: await neighborFiles(workspace, plan),
    });
  } catch (error) {
    await store.saveTask({ ...task, status: 'pending', error: null });
    throw error;
  }
  await charge(deps, result.costEur);
  let changed: string[];
  try {
    changed = await workspace.apply(result.output.changes);
  } catch (error) {
    const code = error instanceof WorkspaceError ? error.code : 'INTERNAL';
    await store.saveTask({
      ...task,
      status: 'failed',
      costEur: task.costEur + result.costEur,
      aiCallId: result.callId,
      error: code,
    });
    throw new GenerationError('CHANGES_REFUSED', `${task.key} ${code}`);
  }
  const commit = await workspace.commit(`${task.key} : ${task.title}`);
  await deps.persist(workspace);
  await store.saveTask({
    ...task,
    status: 'done',
    commit,
    costEur: task.costEur + result.costEur,
    aiCallId: result.callId,
    changedPaths: changed,
    missingDependencies: result.output.missingDependencies,
    error: null,
  });
}

/**
 * Passe les contrôles ; en cas d'échec, corrige (au plus 3 tours par contrôle) puis relance.
 * Renvoie `false` si la génération s'est arrêtée (pause du budget ou échec enregistré).
 */
async function checkAndFix(deps: EngineDeps): Promise<boolean> {
  const { store, workspace, checks } = deps;
  const maxRounds = deps.maxFixRounds ?? MAX_FIX_ROUNDS;
  if (checks === null) {
    await store.patch({ checksDue: false });
    return true;
  }
  for (let attempt = 0; attempt < 3 * (maxRounds + 1) + 1; attempt += 1) {
    assertInTime(deps);
    await store.patch({ status: 'checking' });
    const revision = await workspace.head();
    const report = await checks.run({ revision, archive: await workspace.archive(revision) });
    await store.recordCheck(attempt + 1, report, revision);
    if (report.status === 'passed') {
      await store.patch({ checksDue: false });
      return true;
    }
    if (report.status === 'refused' || report.status === 'error' || report.status === 'timeout') {
      const code = report.status === 'refused' ? 'CHECKS_REFUSED' : 'CHECKS_ERROR';
      await store.patch({ status: 'failed', errorCode: code, errorDetail: report.status });
      return false;
    }
    const failing = firstFailure(report);
    if (failing === undefined) {
      await store.patch({ checksDue: false });
      return true;
    }
    const key = failing.script ?? failing.command;
    const used = stateOf(deps).fixRounds[key] ?? 0;
    if (used >= maxRounds) {
      await store.patch({
        status: 'failed',
        errorCode: 'CHECKS_FAILED',
        errorDetail: `${key} : ${maxRounds} tours de correction sans succès`,
      });
      return false;
    }
    if (exhausted(deps)) {
      await pause(deps);
      return false;
    }
    await store.patch({
      status: 'fixing',
      fixRounds: { ...stateOf(deps).fixRounds, [key]: used + 1 },
    });
    const fixed = await fixOnce(deps, failing, report, used + 1, maxRounds);
    if (!fixed) return false;
  }
  await store.patch({ status: 'failed', errorCode: 'CHECKS_FAILED', errorDetail: 'boucle bornée' });
  return false;
}

async function fixOnce(
  deps: EngineDeps,
  failing: { command: string; script?: string; status: string; output: string },
  _report: CheckReport,
  round: number,
  maxRounds: number,
): Promise<boolean> {
  const { store, ai, workspace } = deps;
  const task = await store.addFixTask(
    `Correction du contrôle « ${failing.script ?? failing.command} » (tour ${round})`,
  );
  await store.saveTask({ ...task, status: 'running' });
  const conventions = (await workspace.read('CONVENTIONS.md')) ?? '';
  const changedBefore = store.tasks
    .filter((t) => t.status === 'done')
    .flatMap((t) => t.changedPaths);
  let result;
  try {
    result = await ai.run(codeFixPipeline, {
      check: {
        command: failing.command,
        ...(failing.script === undefined ? {} : { script: failing.script }),
        status: failing.status,
        output: failing.output,
      },
      files: await filesFromOutput(workspace, failing.output, changedBefore.slice(-4)),
      conventions,
      round,
      maxRounds,
    });
  } catch (error) {
    await store.saveTask({ ...task, status: 'pending' });
    throw error;
  }
  await charge(deps, result.costEur);
  try {
    const changed = await workspace.apply(result.output.changes);
    const commit = await workspace.commit(`${task.key} : ${task.title}`);
    await deps.persist(workspace);
    await store.saveTask({
      ...task,
      status: 'done',
      commit,
      costEur: result.costEur,
      aiCallId: result.callId,
      changedPaths: changed,
      missingDependencies: result.output.missingDependencies,
    });
  } catch (error) {
    // Un tour dont les modifications sont refusées compte quand même : la boucle reste bornée.
    const code = error instanceof WorkspaceError ? error.code : 'INTERNAL';
    await store.saveTask({
      ...task,
      status: 'failed',
      costEur: result.costEur,
      aiCallId: result.callId,
      error: code,
    });
  }
  return true;
}
