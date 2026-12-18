import {
  AiBudgetExceeded,
  codeFixPipeline,
  codePlanPipeline,
  codeReviewPipeline,
  codeWritePipeline,
  featureGuidance,
  type PlanTask,
} from '@processia/ai';
import {
  categoryOfStep,
  isLegacyProject,
  renderFindings,
  runStaticChecks,
  structureFindings,
  type CheckReference,
} from '@processia/checks';
import {
  appCoherenceErrors,
  checkAppCoherence,
  diffAppModel,
  enumerateProcessScenarios,
  type AppModel,
  type AppModelDiff,
} from '@processia/model';
import { firstFailure, runnerSteps } from './checks.js';
import {
  CONTEXT_LIMITS,
  boundedElements,
  elementsForCodes,
  filesFromOutput,
  neighborFiles,
} from './context.js';
import { boundTotal, parseUnifiedDiff, reviewFiles } from './diff.js';
import {
  DEFAULT_CHECK_BATCH,
  MAX_FIX_ROUNDS,
  type AiPort,
  type CheckReport,
  type CheckRunner,
  type CheckStepSummary,
  type DiffFile,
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

/** Contrôles de Processia sur les fichiers du projet (empreinte, secrets, dépendances, accès, conformité). */
export interface StaticChecksConfig {
  /** Configuration de référence lue dans le squelette de Processia (jamais dans le projet). */
  reference: CheckReference;
  /**
   * `planned` : la conformité exige les éléments que les tâches faites couvrent (génération
   * incrémentale) ; `full` : tout le modèle, à la fin seulement [PO-411].
   */
  conformityScope: 'planned' | 'full';
  /** Paquets ajoutés par décision tracée du consultant. */
  allowDependencies?: readonly string[];
}

/** Relecture IA séparée et différence conservée pour le consultant. */
export interface ReviewConfig {
  /** Branche de la version précédente ; `null` : le squelette est la base. */
  baseBranch: string | null;
  /** Enregistre la différence de la révision relue (stockage), lue ensuite par la page. */
  persistDiff: (revision: string, files: DiffFile[]) => Promise<void>;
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
  /** Contrôles de Processia ; absent : seulement ceux du runner (tests de l'agent). */
  staticChecks?: StaticChecksConfig;
  /** Relecture IA ; absente : la génération se termine après les contrôles (tests de l'agent). */
  review?: ReviewConfig;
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
      guidance: featureGuidance(changed.map((el) => el.kind)),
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
  const run: RunContext = { lastReport: null };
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
        if (!(await checkAndFix(deps, run))) return;
        sinceChecks = 0;
      }
    }
    if (stateOf(deps).checksDue || sinceChecks > 0) {
      if (!(await checkAndFix(deps, run))) return;
    }
    if (!(await reviewIfNeeded(deps, run))) return;
    await store.patch({ status: 'completed', checksDue: false });
  } catch (error) {
    await settle(deps, error);
  }
}

/** Fin anormale : plafond atteint (pause) ou échec enregistré avec un code stable. */
async function settle(deps: EngineDeps, error: unknown): Promise<void> {
  if (error instanceof AiBudgetExceeded) return pause(deps);
  const failure =
    error instanceof GenerationError ? error : new GenerationError('INTERNAL', errorName(error));
  await deps.store.patch({
    status: 'failed',
    errorCode: failure.code,
    errorDetail: failure.message,
  });
}

/** État d'une exécution : dernier rapport de contrôles (donné à la relecture IA). */
interface RunContext {
  lastReport: CheckReport | null;
}

/**
 * Demande de correction du consultant après sa relecture : une tâche de correction (`code.fix`)
 * avec sa demande, les contrôles, puis une nouvelle relecture IA de la nouvelle révision. Le
 * consultant n'approuve que le code relu : l'approbation précédente ne vaut plus.
 */
export async function correctGeneration(deps: EngineDeps, request: string): Promise<void> {
  const { store } = deps;
  const run: RunContext = { lastReport: null };
  try {
    await store.patch({ status: 'fixing', errorCode: null, errorDetail: null, fixRounds: {} });
    if (exhausted(deps)) return pause(deps);
    assertInTime(deps);
    const fixed = await fixOnce(
      deps,
      { command: 'consultant', status: 'requested', output: request },
      1,
      1,
      'Correction demandée par le consultant',
    );
    if (fixed !== 'committed') {
      // Sans commit, la révision relue et approuvée reste la même : la demande n'a rien changé.
      // Elle ne se rejoue pas (même résultat) ; l'échec dit au consultant ce qui s'est passé.
      await store.patch({
        status: 'failed',
        errorCode: fixed === 'refused' ? 'CORRECTION_REFUSED' : 'CORRECTION_NO_CHANGE',
        errorDetail: fixed === 'refused' ? 'CORRECTION_REFUSED' : 'CORRECTION_NO_CHANGE',
        correctionId: null,
      });
      return;
    }
    // La demande est appliquée : une pause ou un échec ultérieur reprend aux contrôles, pas ici.
    await store.patch({ correctionId: null, checksDue: true });
    if (!(await checkAndFix(deps, run))) return;
    if (!(await reviewIfNeeded(deps, run))) return;
    await store.patch({ status: 'completed', checksDue: false });
  } catch (error) {
    await settle(deps, error);
  }
}

const hasPendingWrites = (deps: EngineDeps): boolean =>
  deps.store.tasks.some((t) => t.kind === 'write' && t.status !== 'done');

async function pause(deps: EngineDeps): Promise<void> {
  await deps.store.patch({ status: 'paused_budget' });
}

/** Codes couverts par le plan courant (toutes les tâches d'écriture) : périmètre des scénarios. */
function plannedScope(deps: EngineDeps): Set<string> {
  const known = new Set(Object.values(deps.model.elements).map((el) => el.code));
  return new Set(
    deps.store.tasks
      .filter((t) => t.kind === 'write')
      .flatMap((t) => t.plan?.covers ?? [])
      .filter((code) => known.has(code)),
  );
}

/** Scénarios du périmètre de la génération, pour la tâche qui écrit les tests de bout en bout. */
function scenarioIdsFor(deps: EngineDeps, plan: PlanTask): string[] {
  if (!plan.files.some((file) => file.path.startsWith('e2e/tests/'))) return [];
  return enumerateProcessScenarios(deps.model, { codes: plannedScope(deps) }).map(
    (scenario) => scenario.id,
  );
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
    const covered = elementsForCodes(deps.model, plan.covers);
    result = await ai.run(codeWritePipeline, {
      task: plan,
      elements,
      conventions,
      guidance: featureGuidance(covered.map((el) => el.kind)),
      scenarios: scenarioIdsFor(deps, plan),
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
 * Contrôles de Processia sur les fichiers (aucun code du projet n'est exécuté). Renvoie `null`
 * quand ils ne sont pas configurés.
 */
async function processiaChecks(
  deps: EngineDeps,
): Promise<{ steps: CheckStepSummary[]; missing: Record<string, string> } | null> {
  const config = deps.staticChecks;
  if (config === undefined) return null;
  const started = Date.now();
  const files = await deps.workspace.snapshot();
  const done = deps.store.tasks.filter((t) => t.kind === 'write' && t.status === 'done');
  const known = new Set(Object.values(deps.model.elements).map((el) => el.code));
  const planned = new Set(done.flatMap((t) => t.plan?.covers ?? []).filter((c) => known.has(c)));
  // `full` : tout le modèle, évalué seulement quand toutes les tâches du plan sont faites.
  const evaluate = config.conformityScope === 'planned' || !hasPendingWrites(deps);
  const result = runStaticChecks(files, {
    reference: config.reference,
    ...(evaluate ? { model: deps.model } : {}),
    ...(config.conformityScope === 'planned' ? { conformityCodes: planned } : {}),
    // Les scénarios de bout en bout s'écrivent en dernier : exigés quand toutes les tâches sont faites.
    conformityScenarios: evaluate && !hasPendingWrites(deps),
    // Quelle que soit la portée, seuls les scénarios des éléments du plan sont exigés (ceux que
    // la tâche des tests a reçus) : une génération incrémentale ne réclame rien pour le reste.
    conformityScenarioCodes: plannedScope(deps),
    conformityLegacy: isLegacyProject(files, deps.model, plannedScope(deps)),
    ...(config.allowDependencies === undefined
      ? {}
      : { allowDependencies: config.allowDependencies }),
  });
  const elapsed = Math.max(1, Date.now() - started);
  return {
    missing: result.missingDependencies,
    steps: result.outcomes.map((outcome) => ({
      command: outcome.id,
      category: categoryOfStep({ command: outcome.id }),
      status: outcome.status === 'passed' ? 'passed' : 'failed',
      durationMs: elapsed,
      output: renderFindings(outcome.findings),
      findings: structureFindings(outcome.findings),
    })),
  };
}

const skippedRunnerSteps = (): CheckStepSummary[] =>
  runnerSteps().map(({ command, script }) => ({
    command,
    ...(script === undefined ? {} : { script }),
    category: categoryOfStep({ command, script }),
    status: 'skipped' as const,
    durationMs: 0,
    output: '',
  }));

/**
 * Passe les contrôles ; en cas d'échec, corrige (au plus 3 tours par contrôle) puis relance.
 * Les contrôles de Processia passent d'abord (rapides, sans conteneur) : un fichier de contrôle
 * modifié refuse la génération sans correction possible ; un autre échec (secret, dépendance hors
 * liste, route sans politique, élément absent) est corrigé avant de lancer le bac à sable.
 * Renvoie `false` si la génération s'est arrêtée (pause du budget ou échec enregistré).
 */
async function checkAndFix(deps: EngineDeps, run: RunContext): Promise<boolean> {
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
    const statics = await processiaChecks(deps);
    const staticFailed = statics?.steps.some((step) => step.status === 'failed') ?? false;
    const simulated = checks.simulated ?? false;
    const extra =
      statics === null || Object.keys(statics.missing).length === 0
        ? {}
        : { missingDependencies: statics.missing };
    let report: CheckReport;
    if (statics?.steps.find((step) => step.command === 'control_files')?.status === 'failed') {
      // Les fichiers de contrôle sont hors de portée de l'IA : rien à corriger, la génération est refusée.
      report = {
        status: 'refused',
        steps: [...skippedRunnerSteps(), ...statics.steps],
        refusals: [{ code: 'CONTROL_FILES_MODIFIED', subject: 'checks', detail: '' }],
        reportKey: null,
        simulated,
      };
      await store.recordCheck(store.checkRounds + 1, report, revision);
      await store.patch({
        status: 'failed',
        errorCode: 'CONTROL_FILES_MODIFIED',
        errorDetail: 'CONTROL_FILES_MODIFIED',
      });
      return false;
    }
    if (statics !== null && staticFailed) {
      report = {
        status: 'failed',
        steps: [...skippedRunnerSteps(), ...statics.steps],
        refusals: [],
        reportKey: null,
        simulated,
        ...extra,
      };
    } else {
      const raw = await checks.run({ revision, archive: await workspace.archive(revision) });
      const runner: CheckReport = {
        ...raw,
        steps: raw.steps.map((step) => ({
          ...step,
          category: step.category ?? categoryOfStep(step),
        })),
      };
      report =
        statics === null
          ? runner
          : { ...runner, steps: [...runner.steps, ...statics.steps], ...extra };
    }
    await store.recordCheck(store.checkRounds + 1, report, revision);
    run.lastReport = report;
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
    // Un tour sans effet (rien changé, modifications refusées) compte quand même : la boucle reste bornée.
    await fixOnce(deps, failing, used + 1, maxRounds);
  }
  await store.patch({ status: 'failed', errorCode: 'CHECKS_FAILED', errorDetail: 'boucle bornée' });
  return false;
}

/** Issue d'un tour de correction : commit créé, aucun changement, ou modifications refusées. */
type FixOutcome = 'committed' | 'unchanged' | 'refused';

async function fixOnce(
  deps: EngineDeps,
  failing: { command: string; script?: string; status: string; output: string },
  round: number,
  maxRounds: number,
  title?: string,
): Promise<FixOutcome> {
  const { store, ai, workspace } = deps;
  const task = await store.addFixTask(
    title ?? `Correction du contrôle « ${failing.script ?? failing.command} » (tour ${round})`,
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
      // Une correction qui ne change rien n'est pas faite : elle ne crée pas de révision.
      status: commit === null ? 'failed' : 'done',
      commit,
      costEur: result.costEur,
      aiCallId: result.callId,
      changedPaths: changed,
      missingDependencies: result.output.missingDependencies,
      error: commit === null ? 'NO_CHANGE' : null,
    });
    return commit === null ? 'unchanged' : 'committed';
  } catch (error) {
    const code = error instanceof WorkspaceError ? error.code : 'INTERNAL';
    await store.saveTask({
      ...task,
      status: 'failed',
      costEur: result.costEur,
      aiCallId: result.callId,
      error: code,
    });
    return 'refused';
  }
}

/**
 * Relecture IA séparée (`code.review`) de la révision finale : un appel indépendant, sans le plan ni
 * l'historique de l'écriture, sur la différence complète et le modèle. La différence est conservée
 * pour la page du consultant. Renvoie `false` si la génération s'est mise en pause (plafond).
 */
async function reviewIfNeeded(deps: EngineDeps, run: RunContext): Promise<boolean> {
  const { review, store, workspace, ai } = deps;
  if (review === undefined) return true;
  const head = await workspace.head();
  if (store.reviews.some((r) => r.revision === head)) return true;
  if (exhausted(deps)) {
    await pause(deps);
    return false;
  }
  assertInTime(deps);
  await store.patch({ status: 'reviewing' });
  const base = await workspace.baseRevision(review.baseBranch);
  const files = parseUnifiedDiff(await workspace.diff(base, head));
  await review.persistDiff(head, boundTotal(files));
  const covers = store.tasks
    .filter((t) => t.kind === 'write' && t.status === 'done')
    .flatMap((t) => t.plan?.covers ?? []);
  let result;
  try {
    result = await ai.run(codeReviewPipeline, {
      elements: boundedElements(elementsForCodes(deps.model, covers), CONTEXT_LIMITS.elementsChars),
      files: reviewFiles(files),
      checks: (run.lastReport?.steps ?? []).map((step) => ({
        category: step.category ?? categoryOfStep(step),
        status: step.status,
      })),
    });
  } catch (error) {
    if (error instanceof AiBudgetExceeded) throw error;
    throw new GenerationError('REVIEW_FAILED', errorName(error));
  }
  await charge(deps, result.costEur);
  await store.recordReview({
    revision: head,
    verdict: result.output.verdict,
    summary: result.output.summary,
    findings: result.output.findings,
    costEur: result.costEur,
    aiCallId: result.callId,
  });
  return true;
}
