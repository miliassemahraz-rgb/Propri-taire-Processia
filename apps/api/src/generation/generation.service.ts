import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  estimateCostEur,
  parsePriceTable,
  type PipelineDef,
  type PlanTask,
  type PriceTable,
} from '@processia/ai';
import {
  ACTIVE_STATUSES,
  GenerationError,
  SimulatedCheckRunner,
  estimateFirstGeneration,
  estimatePlanCost,
  pilotCodeScenarios,
  planGeneration,
  prepareDiff,
  runGeneration,
  type AiPort,
  type CheckRunner,
  type GitWorkspace,
} from '@processia/appgen';
import type { Env } from '@processia/config/env';
import {
  DEFAULT_GENERATION_BUDGET_EUR,
  type GenerationCheckDto,
  type GenerationDetailDto,
  type GenerationDto,
  type GenerationOverviewDto,
  type GenerationStatusDto,
  type GenerationTaskDto,
} from '@processia/contracts';
import {
  appGenerationChecks,
  appGenerations,
  appGenerationTasks,
  missions,
  withMission,
  withoutMission,
  type Database,
  type MissionTx,
} from '@processia/db';
import { checkAppCoherence, appCoherenceErrors, type AppModel } from '@processia/model';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AiProviderRegistry } from '../ai/ai-provider.registry.js';
import { AiService } from '../ai/ai.service.js';
import { AppModelService } from '../application/app-model.service.js';
import { AuthError } from '../auth/errors.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { JOB_QUEUES, JobsService } from '../jobs/jobs.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { StorageService } from '../storage/storage.service.js';
import { DbGenerationStore, taskFromRow } from './db-store.js';
import { QueueCheckRunner } from './runner-client.js';
import { generationStaleSeconds } from './timing.js';
import { openMissionWorkspace, saveMissionWorkspace } from './workspace-store.js';

const jobDataSchema = z.object({
  missionId: z.string().uuid(),
  generationId: z.string().uuid(),
  phase: z.enum(['plan', 'run']),
});
export type GenerationJobData = z.infer<typeof jobDataSchema>;

type GenerationRow = typeof appGenerations.$inferSelect;
type TaskRow = typeof appGenerationTasks.$inferSelect;

/** États où un worker travaille (hors `plan_ready`, qui attend le consultant). */
const RUNNING_STATUSES = ['planning', 'writing', 'checking', 'fixing'] as const;
/** Délai après lequel l'absence d'identifiant de tâche ou une tâche terminée trahit un abandon. */
const JOB_GRACE_MS = 60_000;

const num = (value: string | null): number => (value === null ? 0 : Number(value));

function toDto(row: GenerationRow): GenerationDto {
  return {
    id: row.id,
    modelVersion: row.modelVersion,
    previousModelVersion: row.previousModelVersion,
    resumesId: row.resumesId,
    status: row.status as GenerationStatusDto,
    capEur: num(row.capEur),
    spentEur: num(row.spentEur),
    estimateEur: row.estimateEur === null ? null : num(row.estimateEur),
    planSummary: row.planSummary,
    branch: row.branch,
    fixRounds: row.fixRounds,
    errorCode: row.errorCode,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function taskToDto(row: TaskRow): GenerationTaskDto {
  const task = taskFromRow(row);
  return {
    id: task.id,
    seq: task.seq,
    key: task.key,
    kind: task.kind,
    title: task.title,
    status: task.status,
    plannedFiles: task.plan?.files.map((file) => file.path) ?? [],
    covers: task.plan?.covers ?? [],
    commit: task.commit,
    costEur: task.costEur,
    changedPaths: task.changedPaths,
    missingDependencies: task.missingDependencies,
    error: task.error,
  };
}

export function generationSkeletonDir(env: Env): string {
  if (env.APPGEN_SKELETON_DIR !== undefined) return resolve(env.APPGEN_SKELETON_DIR);
  // apps/api/{src,dist}/generation -> racine du dépôt.
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../templates/app-skeleton');
}

/**
 * Génération du code d'une application (WP-33, ADR 0046 et 0047). L'API crée la génération et
 * pose le job ; le worker exécute l'agent (`@processia/appgen`) : plan, validation du consultant,
 * écriture tâche par tâche, contrôles du runner, correction bornée. Une relance reprend au point
 * d'arrêt (nouvelle ligne chaînée par `resumes_id`).
 */
@Injectable()
export class GenerationService implements OnModuleInit {
  private readonly logger = new Logger(GenerationService.name);
  private readonly prices: PriceTable;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(AiProviderRegistry) private readonly registry: AiProviderRegistry,
    @Inject(AppModelService) private readonly appModels: AppModelService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {
    this.prices = parsePriceTable(env.AI_PRICE_TABLE);
  }

  onModuleInit(): void {
    for (const [pipeline, scenario] of Object.entries(pilotCodeScenarios())) {
      this.registry.registerFakeScenario(pipeline, scenario);
    }
    this.jobs.addConsumer(JOB_QUEUES.appgenGenerate, (data) => this.process(data));
  }

  // ------------------------------------------------------------------ lecture

  async overview(ctx: MissionContext): Promise<GenerationOverviewDto> {
    await this.reapStale(ctx);
    return ctx.run(async (tx) => {
      const head = await this.appModels.headVersion(tx, ctx.missionId);
      const rows = await tx
        .select()
        .from(appGenerations)
        .orderBy(desc(appGenerations.createdAt), desc(appGenerations.id));
      const generatedVersion = rows
        .filter((row) => row.status === 'completed')
        .reduce((max, row) => Math.max(max, row.modelVersion), 0);
      let coherenceErrors = 0;
      let estimate: GenerationOverviewDto['estimate'] = null;
      if (head > 0) {
        const model = await this.appModels.loadModel(tx, ctx.missionId, head);
        coherenceErrors = appCoherenceErrors(checkAppCoherence(model)).length;
        if (generatedVersion === 0) {
          const models = await this.modelNames(ctx.clientId);
          const first = estimateFirstGeneration(model, this.prices, models);
          estimate = {
            tasks: first.tasks,
            lowEur: first.lowEur,
            expectedEur: first.expectedEur,
            highEur: first.highEur,
            relaunches: first.relaunches(this.env.APPGEN_BUDGET_EUR),
          };
        }
      }
      const byVersion = new Map<number, { costEur: number; generations: number }>();
      for (const row of rows) {
        const entry = byVersion.get(row.modelVersion) ?? { costEur: 0, generations: 0 };
        entry.costEur += num(row.spentEur);
        entry.generations += 1;
        byVersion.set(row.modelVersion, entry);
      }
      return {
        headVersion: head,
        generatedVersion,
        coherenceErrors,
        capEurDefault: this.env.APPGEN_BUDGET_EUR ?? DEFAULT_GENERATION_BUDGET_EUR,
        estimate,
        simulatedChecks: this.env.APPGEN_CHECKS === 'simulated',
        versionCosts: [...byVersion.entries()]
          .map(([modelVersion, v]) => ({ modelVersion, ...v }))
          .sort((a, b) => b.modelVersion - a.modelVersion),
        generations: rows.map(toDto),
      };
    });
  }

  async get(ctx: MissionContext, generationId: string): Promise<GenerationDetailDto> {
    return ctx.run(async (tx) => {
      const row = await this.load(tx, generationId);
      const tasks = await tx
        .select()
        .from(appGenerationTasks)
        .where(eq(appGenerationTasks.generationId, generationId))
        .orderBy(appGenerationTasks.seq);
      const checks = await tx
        .select()
        .from(appGenerationChecks)
        .where(eq(appGenerationChecks.generationId, generationId))
        .orderBy(appGenerationChecks.round);
      const sameVersion = await tx
        .select({ spent: appGenerations.spentEur })
        .from(appGenerations)
        .where(eq(appGenerations.modelVersion, row.modelVersion));
      return {
        ...toDto(row),
        tasks: tasks.map(taskToDto),
        checks: checks.map(checkToDto),
        versionCostEur: sameVersion.reduce((sum, r) => sum + num(r.spent), 0),
      };
    });
  }

  // ------------------------------------------------------------------ écriture

  /** Crée une génération pour la tête du modèle de l'application et pose le job du plan. */
  async start(
    ctx: MissionContext,
    userId: string,
    capEur: number | undefined,
  ): Promise<GenerationDto> {
    await this.reapStale(ctx);
    const created = await ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:generation`}, 0))`,
      );
      await this.assertNoActive(tx);
      const head = await this.appModels.headVersion(tx, ctx.missionId);
      if (head === 0) throw new AuthError('CONFLICT', { reason: 'NO_APP_MODEL' });
      const previous = await this.generatedVersion(tx);
      const model = await this.appModels.loadModel(tx, ctx.missionId, head);
      const before = await this.appModels.loadModel(tx, ctx.missionId, previous);
      this.assertGeneratable(before, model);
      const [row] = await tx
        .insert(appGenerations)
        .values({
          missionId: ctx.missionId,
          modelVersion: head,
          previousModelVersion: previous,
          status: 'planning',
          capEur: String(capEur ?? this.env.APPGEN_BUDGET_EUR),
          branch: `gen/v${head}`,
          createdBy: userId,
        })
        .returning();
      if (row === undefined) throw new Error('Insertion de la génération impossible.');
      return row;
    });
    await this.enqueue(ctx.missionId, created.id, 'plan');
    return toDto(created);
  }

  /** Le consultant valide le plan : l'écriture démarre. */
  async approve(ctx: MissionContext, generationId: string): Promise<GenerationDto> {
    const row = await ctx.run(async (tx) => {
      // La condition d'état est dans le WHERE : deux clics, ou une annulation simultanée, ne
      // passent pas tous les deux.
      const [updated] = await tx
        .update(appGenerations)
        .set({ status: 'writing', jobId: null, updatedAt: new Date() })
        .where(and(eq(appGenerations.id, generationId), eq(appGenerations.status, 'plan_ready')))
        .returning();
      if (updated === undefined) {
        await this.load(tx, generationId);
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_AWAITING_PLAN' });
      }
      return updated;
    });
    await this.enqueue(ctx.missionId, generationId, 'run');
    return toDto(row);
  }

  /**
   * Abandonne un plan non validé ou une génération arrêtée ; le code déjà écrit reste dans le
   * dépôt. Une génération « active » dont la tâche n'existe plus ou n'a plus bougé s'abandonne
   * aussi : sinon elle bloquerait toute nouvelle génération.
   */
  async cancel(ctx: MissionContext, generationId: string): Promise<GenerationDto> {
    const current = await ctx.run((tx) => this.load(tx, generationId));
    let allowed: string[] = ['plan_ready', 'paused_budget', 'failed'];
    if ((RUNNING_STATUSES as readonly string[]).includes(current.status)) {
      if (!(await this.isAbandoned(current))) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_CANCELLABLE' });
      }
      allowed = [current.status];
    }
    return ctx.run(async (tx) => {
      const [updated] = await tx
        .update(appGenerations)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(and(eq(appGenerations.id, generationId), inArray(appGenerations.status, allowed)))
        .returning();
      if (updated === undefined) {
        await this.load(tx, generationId);
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_CANCELLABLE' });
      }
      return toDto(updated);
    });
  }

  /**
   * Relance une génération en pause (budget) ou en échec : nouvelle ligne, mêmes tâches (les tâches
   * faites restent faites), nouveau plafond. Après un échec des contrôles, les tours de correction
   * repartent de zéro : c'est la décision de relancer qui les redonne.
   */
  async resume(
    ctx: MissionContext,
    userId: string,
    generationId: string,
    capEur: number | undefined,
  ): Promise<GenerationDto> {
    await this.reapStale(ctx);
    const created = await ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:generation`}, 0))`,
      );
      await this.assertNoActive(tx);
      const source = await this.load(tx, generationId);
      if (!['paused_budget', 'failed'].includes(source.status)) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_RESUMABLE' });
      }
      // Une source ne se relance qu'une fois : la suite se reprend depuis la ligne qui en est issue.
      const [child] = await tx
        .select({ id: appGenerations.id })
        .from(appGenerations)
        .where(eq(appGenerations.resumesId, source.id))
        .limit(1);
      if (child !== undefined) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_ALREADY_RESUMED' });
      }
      const tasks = await tx
        .select()
        .from(appGenerationTasks)
        .where(eq(appGenerationTasks.generationId, generationId))
        .orderBy(appGenerationTasks.seq);
      if (!tasks.some((task) => task.kind === 'write')) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_HAS_NO_PLAN' });
      }
      const [row] = await tx
        .insert(appGenerations)
        .values({
          missionId: ctx.missionId,
          modelVersion: source.modelVersion,
          previousModelVersion: source.previousModelVersion,
          resumesId: source.id,
          status: 'writing',
          capEur: String(capEur ?? this.env.APPGEN_BUDGET_EUR),
          estimateEur: source.estimateEur,
          branch: source.branch,
          planSummary: source.planSummary,
          fixRounds: source.status === 'failed' ? {} : source.fixRounds,
          checksDue: source.checksDue,
          createdBy: userId,
        })
        .returning();
      if (row === undefined) throw new Error('Insertion de la génération impossible.');
      // Les corrections non terminées ne sont pas reprises : le moteur n'exécute que les tâches
      // d'écriture, il en rouvrirait de nouvelles si besoin.
      const carried = tasks.filter((task) => task.kind === 'write' || task.status === 'done');
      await tx.insert(appGenerationTasks).values(
        carried.map((task) => ({
          missionId: ctx.missionId,
          generationId: row.id,
          seq: task.seq,
          key: task.key,
          kind: task.kind,
          title: task.title,
          // Une tâche interrompue ou refusée est reprise ; une tâche faite ne se refait pas.
          status: task.status === 'done' ? 'done' : 'pending',
          plan: task.plan,
          commitSha: task.commitSha,
          costEur: task.status === 'done' ? task.costEur : '0',
          aiCallId: task.status === 'done' ? task.aiCallId : null,
          changedPaths: task.status === 'done' ? task.changedPaths : [],
          missingDependencies: task.status === 'done' ? task.missingDependencies : [],
          error: null,
        })),
      );
      return row;
    });
    await this.enqueue(ctx.missionId, created.id, 'run');
    return toDto(created);
  }

  // ------------------------------------------------------------------ worker

  /** Consommateur de `appgen.generate` : plan ou écriture, selon la phase du job. */
  async process(data: unknown): Promise<void> {
    const job = jobDataSchema.parse(data);
    const { missionId, generationId } = job;
    const store = await DbGenerationStore.load(this.db, missionId, generationId);
    const expected = job.phase === 'plan' ? 'planning' : 'writing';
    if (store.state.status !== expected) {
      this.logger.warn(`Génération ${generationId} ignorée : état ${store.state.status}.`);
      return;
    }
    let workspace: GitWorkspace | undefined;
    try {
      const { createdBy, resumesId, current, previous } = await withMission(
        this.db,
        missionId,
        async (tx) => {
          const [row] = await tx
            .select()
            .from(appGenerations)
            .where(eq(appGenerations.id, generationId));
          return {
            createdBy: row?.createdBy ?? null,
            resumesId: row?.resumesId ?? null,
            current: await this.appModels.loadModel(tx, missionId, store.state.modelVersion),
            previous: await this.appModels.loadModel(
              tx,
              missionId,
              store.state.previousModelVersion,
            ),
          };
        },
      );
      const clientId = await this.clientOf(missionId);
      workspace = await openMissionWorkspace(this.storage, missionId, {
        branch: store.state.branch,
        baseBranch:
          store.state.previousModelVersion > 0 ? `gen/v${store.state.previousModelVersion}` : null,
        skeletonDir: generationSkeletonDir(this.env),
        // Une génération neuve ne continue pas la branche d'une génération annulée avant elle.
        fresh: resumesId === null && store.tasks.every((task) => task.commit === null),
      });
      const deps = {
        store,
        ai: this.aiPort(missionId, createdBy),
        workspace,
        checks: this.checkRunner(missionId, workspace),
        model: current,
        previousModel: previous,
        persist: (ws: GitWorkspace) => saveMissionWorkspace(this.storage, missionId, ws),
        deadlineMs: Date.now() + this.env.APPGEN_MAX_RUN_SECONDS * 1000,
      };
      if (job.phase === 'plan') {
        const models = await this.modelNames(clientId);
        const elementCount = Object.keys(current.elements).length;
        await planGeneration(
          deps,
          (tasks: PlanTask[]) =>
            estimatePlanCost(tasks, elementCount, this.prices, models).expectedEur,
        );
      } else {
        await runGeneration(deps);
      }
    } catch (error) {
      const failure =
        error instanceof GenerationError
          ? error
          : new GenerationError('INTERNAL', errorName(error));
      this.logger.error(`Génération ${generationId} en échec : ${failure.code}`);
      await store.patch({
        status: 'failed',
        errorCode: failure.code,
        errorDetail: failure.message,
      });
    } finally {
      await workspace?.dispose();
    }
  }

  // ------------------------------------------------------------------ interne

  private async clientOf(missionId: string): Promise<string> {
    const [row] = await withoutMission(this.db, (tx) =>
      tx.select({ clientId: missions.clientId }).from(missions).where(eq(missions.id, missionId)),
    );
    if (row === undefined) throw new GenerationError('INTERNAL', 'mission introuvable');
    return row.clientId;
  }

  private aiPort(missionId: string, userId: string | null): AiPort {
    return {
      run: async <I, O>(def: PipelineDef<I, O>, input: I) => {
        const result = await this.ai.run(def, input, { missionId, userId });
        // Le fournisseur factice ne facture rien : le coût suit la tarification configurée.
        const costEur =
          result.costEstimateEur > 0
            ? result.costEstimateEur
            : estimateCostEur(result.usage, result.model, this.prices);
        return { output: result.output, costEur, callId: result.callId, model: result.model };
      },
    };
  }

  private checkRunner(missionId: string, workspace: GitWorkspace): CheckRunner {
    if (this.env.APPGEN_CHECKS === 'simulated') {
      const simulated = new SimulatedCheckRunner((path) => workspace.read(path));
      return { run: () => simulated.check() };
    }
    return new QueueCheckRunner(
      missionId,
      this.jobs,
      this.storage,
      this.env.APPGEN_CHECK_WAIT_SECONDS,
    );
  }

  private async modelNames(clientId: string) {
    const { models } = await this.registry.forClient(clientId);
    const pick = (pipeline: string): string => models[pipeline] ?? models['default'] ?? 'default';
    return { plan: pick('code.plan'), write: pick('code.write'), fix: pick('code.fix') };
  }

  private async enqueue(
    missionId: string,
    generationId: string,
    phase: GenerationJobData['phase'],
  ): Promise<void> {
    try {
      const jobId = await this.jobs.send(
        JOB_QUEUES.appgenGenerate,
        { missionId, generationId, phase } satisfies GenerationJobData,
        { retryLimit: 0 },
      );
      if (jobId === null) throw new Error('JOB_ENQUEUE_FAILED');
      await withMission(this.db, missionId, (tx) =>
        tx
          .update(appGenerations)
          .set({ jobId, updatedAt: new Date() })
          .where(eq(appGenerations.id, generationId)),
      );
    } catch (error) {
      // La ligne ne reste pas « active » sans tâche : elle passe en échec, relançable ou abandonnable.
      this.logger.error(`Génération ${generationId} : mise en file impossible.`);
      await withMission(this.db, missionId, (tx) =>
        tx
          .update(appGenerations)
          .set({
            status: 'failed',
            errorCode: 'JOB_ENQUEUE_FAILED',
            errorDetail: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(appGenerations.id, generationId),
              inArray(appGenerations.status, [...RUNNING_STATUSES]),
            ),
          ),
      );
      throw error;
    }
  }

  /**
   * Une génération active est abandonnée si sa tâche n'existe plus, a échoué, a expiré ou s'est
   * terminée sans statut terminal, ou si elle n'a plus bougé depuis le seuil configuré.
   */
  private async isAbandoned(row: GenerationRow): Promise<boolean> {
    const idleMs = Date.now() - row.updatedAt.getTime();
    if (idleMs > generationStaleSeconds(this.env) * 1000) return true;
    if (idleMs < JOB_GRACE_MS) return false;
    if (row.jobId === null) return true;
    try {
      const job = await this.jobs.getJob(JOB_QUEUES.appgenGenerate, row.jobId);
      return job === null || !['created', 'retry', 'active'].includes(job.state);
    } catch {
      // File injoignable : on ne tranche pas sur ce seul signal.
      return false;
    }
  }

  /** Passe en échec (`STALE`) les générations actives abandonnées : elles ne bloquent plus. */
  private async reapStale(ctx: MissionContext): Promise<void> {
    const active = await ctx.run((tx) =>
      tx
        .select()
        .from(appGenerations)
        .where(inArray(appGenerations.status, [...RUNNING_STATUSES])),
    );
    for (const row of active) {
      if (!(await this.isAbandoned(row))) continue;
      this.logger.warn(`Génération ${row.id} abandonnée : marquée en échec.`);
      await ctx.run((tx) =>
        tx
          .update(appGenerations)
          .set({ status: 'failed', errorCode: 'STALE', errorDetail: null, updatedAt: new Date() })
          .where(and(eq(appGenerations.id, row.id), eq(appGenerations.status, row.status))),
      );
    }
  }

  private async load(tx: MissionTx, generationId: string): Promise<GenerationRow> {
    const [row] = await tx.select().from(appGenerations).where(eq(appGenerations.id, generationId));
    if (row === undefined) throw new AuthError('NOT_FOUND');
    return row;
  }

  private async assertNoActive(tx: MissionTx): Promise<void> {
    const [active] = await tx
      .select({ id: appGenerations.id })
      .from(appGenerations)
      .where(inArray(appGenerations.status, [...ACTIVE_STATUSES]))
      .limit(1);
    if (active !== undefined) throw new AuthError('CONFLICT', { reason: 'GENERATION_IN_PROGRESS' });
  }

  /** Dernière version du modèle dont la génération est terminée (base d'une génération incrémentale). */
  private async generatedVersion(tx: MissionTx): Promise<number> {
    const rows = await tx
      .select({ version: appGenerations.modelVersion })
      .from(appGenerations)
      .where(and(eq(appGenerations.status, 'completed')))
      .orderBy(desc(appGenerations.modelVersion))
      .limit(1);
    return rows[0]?.version ?? 0;
  }

  private assertGeneratable(previous: AppModel, current: AppModel): void {
    try {
      prepareDiff(previous, current);
    } catch (error) {
      if (error instanceof GenerationError) {
        throw new AuthError('CONFLICT', { reason: error.code });
      }
      throw error;
    }
  }
}

function checkToDto(row: typeof appGenerationChecks.$inferSelect): GenerationCheckDto {
  const report = row.report as {
    steps?: { command: string; script?: string; status: string; durationMs: number }[];
  };
  return {
    round: row.round,
    status: row.status as GenerationCheckDto['status'],
    revision: row.revision.slice(0, 12),
    simulated: row.simulated,
    steps: (report.steps ?? []).map((step) => ({
      command: step.command,
      script: step.script ?? null,
      status: step.status as GenerationCheckDto['steps'][number]['status'],
      durationMs: step.durationMs,
    })),
    createdAt: row.createdAt.toISOString(),
  };
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Error');
