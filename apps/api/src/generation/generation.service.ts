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
  correctGeneration,
  estimateFirstGeneration,
  estimatePlanCost,
  pilotCodeScenarios,
  planGeneration,
  prepareDiff,
  runGeneration,
  type AiPort,
  type CheckRunner,
  type DiffFile,
  type GitWorkspace,
} from '@processia/appgen';
import { categoryOfStep, loadReference, type CheckReference } from '@processia/checks';
import type { Env } from '@processia/config/env';
import {
  DEFAULT_GENERATION_BUDGET_EUR,
  type GenerationCheckDto,
  type GenerationCheckFindingDto,
  type GenerationDecisionDto,
  type GenerationDetailDto,
  type GenerationDiffDto,
  type GenerationDto,
  type GenerationReviewDto,
  type RecetteBlockerDto,
  type RecetteGateDto,
  type GenerationOverviewDto,
  type GenerationStatusDto,
  type GenerationTaskDto,
} from '@processia/contracts';
import {
  appGenerationApprovals,
  appGenerationChecks,
  appGenerationReviews,
  appGenerations,
  appGenerationTasks,
  missions,
  withMission,
  withoutMission,
  type Database,
  type MissionTx,
} from '@processia/db';
import { checkAppCoherence, appCoherenceErrors, type AppModel } from '@processia/model';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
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
import { diffKey, openMissionWorkspace, saveMissionWorkspace } from './workspace-store.js';

const jobDataSchema = z.object({
  missionId: z.string().uuid(),
  generationId: z.string().uuid(),
  phase: z.enum(['plan', 'run', 'correct']),
  /** Demande de correction du consultant (phase `correct`) : son message est lu en base, jamais dans le job. */
  approvalId: z.string().uuid().optional(),
});
export type GenerationJobData = z.infer<typeof jobDataSchema>;

type GenerationRow = typeof appGenerations.$inferSelect;
type TaskRow = typeof appGenerationTasks.$inferSelect;

/** États où un worker travaille (hors `plan_ready`, qui attend le consultant). */
const RUNNING_STATUSES = ['planning', 'writing', 'checking', 'fixing', 'reviewing'] as const;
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
  private reference: Promise<CheckReference> | null = null;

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
      // « Générée » : la génération a abouti une fois (marqueur d'achèvement), même si une
      // correction demandée ensuite l'a mise en pause, annulée ou en échec.
      const generatedVersion = rows
        .filter((row) => row.completedAt !== null)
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
        .orderBy(appGenerationChecks.createdAt, appGenerationChecks.id);
      const sameVersion = await tx
        .select({ spent: appGenerations.spentEur })
        .from(appGenerations)
        .where(eq(appGenerations.modelVersion, row.modelVersion));
      const { reviews, approvals } = await this.reviewState(tx, generationId);
      const latest = reviews.at(-1);
      return {
        ...toDto(row),
        tasks: tasks.map(taskToDto),
        checks: checks.map(checkToDto),
        review: latest === undefined ? null : reviewToDto(latest),
        decisions: approvals.map(decisionToDto),
        recette: recetteGate(row, reviews, approvals),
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
          // Une correction du consultant interrompue (plafond, délai) se rejoue : phase `correct`.
          status: source.correctionId === null ? 'writing' : 'fixing',
          correctionId: source.correctionId,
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
      // Les corrections non terminées ne sont pas reprises telles quelles : le moteur rouvre une
      // tâche neuve si besoin, et rejoue la demande du consultant (`correctionId`) en phase `correct`.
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
    if (created.correctionId === null) {
      await this.enqueue(ctx.missionId, created.id, 'run');
    } else {
      await this.enqueue(ctx.missionId, created.id, 'correct', created.correctionId);
    }
    return toDto(created);
  }

  // ------------------------------------------------------------------ relecture et approbation

  /** Différence du code relu, fichier par fichier (conservée par le worker à la relecture). */
  async diff(ctx: MissionContext, generationId: string): Promise<GenerationDiffDto> {
    const { revision } = await ctx.run(async (tx) => {
      await this.load(tx, generationId);
      const { reviews } = await this.reviewState(tx, generationId);
      const latest = reviews.at(-1);
      if (latest === undefined) throw new AuthError('NOT_FOUND');
      return { revision: latest.revision };
    });
    const raw = await this.storage.getArtifactOrNull(
      diffKey(ctx.missionId, generationId, revision),
    );
    if (raw === null) throw new AuthError('NOT_FOUND');
    const files = JSON.parse(raw.toString('utf8')) as DiffFile[];
    return {
      revision: revision.slice(0, 12),
      files: files.map((file) => ({
        path: file.path,
        oldPath: file.oldPath ?? null,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        binary: file.binary,
        patch: file.patch,
        truncated: file.truncated,
      })),
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    };
  }

  /** Recette : possible seulement pour un code terminé, relu et approuvé par le consultant. */
  async recette(ctx: MissionContext, generationId: string): Promise<RecetteGateDto> {
    return ctx.run(async (tx) => {
      const row = await this.load(tx, generationId);
      const { reviews, approvals } = await this.reviewState(tx, generationId);
      return recetteGate(row, reviews, approvals);
    });
  }

  /**
   * Génération la plus récente de la mission avec la porte de la recette (WP-37) : la recette
   * porte toujours sur la génération de tête. `active` : un worker travaille encore dessus.
   */
  async latestForRecette(tx: MissionTx): Promise<{
    id: string;
    modelVersion: number;
    status: string;
    active: boolean;
    gate: RecetteGateDto;
  } | null> {
    const [row] = await tx
      .select()
      .from(appGenerations)
      .orderBy(desc(appGenerations.createdAt), desc(appGenerations.id))
      .limit(1);
    if (row === undefined) return null;
    const { reviews, approvals } = await this.reviewState(tx, row.id);
    return {
      id: row.id,
      modelVersion: row.modelVersion,
      status: row.status,
      active: (ACTIVE_STATUSES as readonly string[]).includes(row.status),
      gate: recetteGate(row, reviews, approvals),
    };
  }

  /**
   * Garde de la recette (WP-37) : à appeler avant toute création d'environnement de recette. Sans
   * l'approbation du consultant sur la dernière révision relue, rien ne part en recette.
   */
  async assertApprovedForRecette(ctx: MissionContext, generationId: string): Promise<void> {
    const gate = await this.recette(ctx, generationId);
    if (!gate.allowed) {
      throw new AuthError('CONFLICT', { reason: 'CODE_NOT_APPROVED', blocker: gate.reason });
    }
  }

  /** Le consultant approuve le code relu (dernière révision). Les constats hauts se lisent d'abord. */
  async approveCode(
    ctx: MissionContext,
    userId: string,
    generationId: string,
    acknowledgeFindings: boolean,
  ): Promise<RecetteGateDto> {
    return ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:generation`}, 0))`,
      );
      const row = await this.load(tx, generationId);
      if (row.status !== 'completed') {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_REVIEWABLE' });
      }
      const { reviews, approvals } = await this.reviewState(tx, generationId);
      const latest = reviews.at(-1);
      if (latest === undefined) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_REVIEWABLE' });
      }
      const blocking = blockingCount(latest.findings);
      if (blocking > 0 && !acknowledgeFindings) {
        throw new AuthError('CONFLICT', { reason: 'FINDINGS_NOT_ACKNOWLEDGED' });
      }
      if (!isApproved(approvals, latest.revision)) {
        const [inserted] = await tx
          .insert(appGenerationApprovals)
          .values({
            missionId: ctx.missionId,
            generationId,
            revision: latest.revision,
            decision: 'approved',
            acknowledgedFindings: blocking > 0,
            decidedBy: userId,
          })
          .returning();
        if (inserted !== undefined) approvals.push(inserted);
      }
      return recetteGate(row, reviews, approvals);
    });
  }

  /**
   * Le consultant demande une correction : une tâche de correction (`code.fix`) avec sa demande,
   * les contrôles, une nouvelle relecture. L'approbation éventuelle de la révision précédente ne
   * vaut plus ; le plafond repart de la dépense actuelle.
   */
  async requestCorrection(
    ctx: MissionContext,
    userId: string,
    generationId: string,
    message: string,
    capEur: number | undefined,
  ): Promise<GenerationDto> {
    await this.reapStale(ctx);
    const { row, approvalId } = await ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:generation`}, 0))`,
      );
      await this.assertNoActive(tx);
      const current = await this.load(tx, generationId);
      const [newest] = await tx
        .select({ id: appGenerations.id })
        .from(appGenerations)
        .orderBy(desc(appGenerations.createdAt), desc(appGenerations.id))
        .limit(1);
      if (current.status !== 'completed' || newest?.id !== current.id) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_CORRECTABLE' });
      }
      const { reviews } = await this.reviewState(tx, generationId);
      const latest = reviews.at(-1);
      if (latest === undefined) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_CORRECTABLE' });
      }
      const [decision] = await tx
        .insert(appGenerationApprovals)
        .values({
          missionId: ctx.missionId,
          generationId,
          revision: latest.revision,
          decision: 'correction_requested',
          message,
          decidedBy: userId,
        })
        .returning({ id: appGenerationApprovals.id });
      const cap = num(current.spentEur) + (capEur ?? this.env.APPGEN_BUDGET_EUR);
      const [updated] = await tx
        .update(appGenerations)
        .set({
          status: 'fixing',
          capEur: String(cap),
          errorCode: null,
          errorDetail: null,
          fixRounds: {},
          correctionId: decision?.id ?? null,
          jobId: null,
          updatedAt: new Date(),
        })
        .where(and(eq(appGenerations.id, generationId), eq(appGenerations.status, 'completed')))
        .returning();
      if (updated === undefined || decision === undefined) {
        throw new AuthError('CONFLICT', { reason: 'GENERATION_NOT_CORRECTABLE' });
      }
      return { row: updated, approvalId: decision.id };
    });
    await this.enqueue(ctx.missionId, generationId, 'correct', approvalId);
    return toDto(row);
  }

  private async reviewState(tx: MissionTx, generationId: string) {
    const reviews = await tx
      .select()
      .from(appGenerationReviews)
      .where(eq(appGenerationReviews.generationId, generationId))
      .orderBy(appGenerationReviews.createdAt, appGenerationReviews.id);
    const approvals = await tx
      .select()
      .from(appGenerationApprovals)
      .where(eq(appGenerationApprovals.generationId, generationId))
      .orderBy(appGenerationApprovals.createdAt, appGenerationApprovals.id);
    return { reviews, approvals };
  }

  // ------------------------------------------------------------------ worker

  /** Consommateur de `appgen.generate` : plan ou écriture, selon la phase du job. */
  async process(data: unknown): Promise<void> {
    const job = jobDataSchema.parse(data);
    const { missionId, generationId } = job;
    const store = await DbGenerationStore.load(this.db, missionId, generationId);
    const expected = { plan: 'planning', run: 'writing', correct: 'fixing' }[job.phase];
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
      const baseBranch =
        store.state.previousModelVersion > 0 ? `gen/v${store.state.previousModelVersion}` : null;
      const deps = {
        store,
        ai: this.aiPort(missionId, createdBy),
        workspace,
        checks: this.checkRunner(missionId, workspace),
        model: current,
        previousModel: previous,
        persist: (ws: GitWorkspace) => saveMissionWorkspace(this.storage, missionId, ws),
        deadlineMs: Date.now() + this.env.APPGEN_MAX_RUN_SECONDS * 1000,
        // Contrôles de Processia : leur référence est celle du squelette, jamais celle du projet.
        staticChecks: {
          reference: await this.checkReference(),
          conformityScope: this.env.APPGEN_CONFORMITY_SCOPE,
        },
        review: {
          baseBranch,
          persistDiff: (revision: string, files: DiffFile[]) =>
            this.storage.putArtifact(
              diffKey(missionId, generationId, revision),
              Buffer.from(JSON.stringify(files)),
              'application/json',
            ),
        },
      };
      if (job.phase === 'plan') {
        const models = await this.modelNames(clientId);
        const elementCount = Object.keys(current.elements).length;
        await planGeneration(
          deps,
          (tasks: PlanTask[]) =>
            estimatePlanCost(tasks, elementCount, this.prices, models).expectedEur,
        );
      } else if (job.phase === 'correct') {
        await correctGeneration(deps, await this.correctionMessage(missionId, job.approvalId));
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

  private checkReference(): Promise<CheckReference> {
    const loading = this.reference ?? loadReference(generationSkeletonDir(this.env));
    this.reference = loading;
    // Un échec de lecture ne reste pas en mémoire : le prochain appel recommence.
    loading.catch(() => {
      if (this.reference === loading) this.reference = null;
    });
    return loading;
  }

  /** Demande du consultant (contenu de mission) : lue en base, jamais portée par le job ni journalisée. */
  private async correctionMessage(
    missionId: string,
    approvalId: string | undefined,
  ): Promise<string> {
    if (approvalId === undefined)
      throw new GenerationError('INTERNAL', 'demande de correction absente');
    const [row] = await withMission(this.db, missionId, (tx) =>
      tx.select().from(appGenerationApprovals).where(eq(appGenerationApprovals.id, approvalId)),
    );
    if (row?.message === undefined || row.message === null)
      throw new GenerationError('INTERNAL', 'demande de correction absente');
    return row.message;
  }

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
      return { simulated: true, run: () => simulated.check() };
    }
    return new QueueCheckRunner(
      missionId,
      this.jobs,
      this.storage,
      this.env.APPGEN_CHECK_WAIT_SECONDS,
      { e2e: this.env.APPGEN_CHECKS_E2E },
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
    approvalId?: string,
  ): Promise<void> {
    try {
      const jobId = await this.jobs.send(
        JOB_QUEUES.appgenGenerate,
        {
          missionId,
          generationId,
          phase,
          ...(approvalId === undefined ? {} : { approvalId }),
        } satisfies GenerationJobData,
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
      .where(isNotNull(appGenerations.completedAt))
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

const STATIC_CHECKS: readonly string[] = [
  'control_files',
  'dependencies',
  'secrets',
  'access_control',
  'conformity',
];

function checkToDto(row: typeof appGenerationChecks.$inferSelect): GenerationCheckDto {
  const report = row.report as {
    steps?: {
      command: string;
      script?: string;
      category?: string;
      status: string;
      durationMs: number;
      findings?: {
        severity: GenerationCheckFindingDto['severity'];
        code: string;
        path?: string;
        line?: number;
        params?: Record<string, string | number>;
      }[];
    }[];
    missingDependencies?: Record<string, string>;
  };
  const steps = report.steps ?? [];
  return {
    round: row.round,
    status: row.status as GenerationCheckDto['status'],
    revision: row.revision.slice(0, 12),
    simulated: row.simulated,
    steps: steps.map((step) => ({
      command: step.command,
      script: step.script ?? null,
      category: step.category ?? categoryOfStep(step),
      status: step.status as GenerationCheckDto['steps'][number]['status'],
      durationMs: step.durationMs,
    })),
    // Constats des contrôles de Processia : emplacement, règle et message, jamais une valeur ni du code.
    findings: steps
      .filter((step) => STATIC_CHECKS.includes(step.command) && step.status === 'failed')
      .flatMap((step) =>
        (step.findings ?? []).map((finding) => ({
          check: step.command,
          code: finding.code,
          severity: finding.severity,
          path: finding.path ?? null,
          line: finding.line ?? null,
          params: finding.params ?? {},
        })),
      ),
    missingDependencies: Object.entries(report.missingDependencies ?? {}).map(
      ([name, version]) => ({ name, version }),
    ),
    createdAt: row.createdAt.toISOString(),
  };
}

type ReviewRow = typeof appGenerationReviews.$inferSelect;
type ApprovalRow = typeof appGenerationApprovals.$inferSelect;

const blockingCount = (findings: unknown): number =>
  (findings as { severity: string }[]).filter(
    (f) => f.severity === 'critical' || f.severity === 'high',
  ).length;

function reviewToDto(row: ReviewRow): GenerationReviewDto {
  const findings = row.findings as {
    severity: GenerationReviewDto['findings'][number]['severity'];
    category: string;
    path?: string;
    title: string;
    detail: string;
    recommendation: string;
  }[];
  return {
    revision: row.revision.slice(0, 12),
    verdict: row.verdict as GenerationReviewDto['verdict'],
    summary: row.summary,
    findings: findings.map((f) => ({
      severity: f.severity,
      category: f.category,
      path: f.path ?? null,
      title: f.title,
      detail: f.detail,
      recommendation: f.recommendation,
    })),
    blockingFindings: blockingCount(findings),
    costEur: num(row.costEur),
    createdAt: row.createdAt.toISOString(),
  };
}

function decisionToDto(row: ApprovalRow): GenerationDecisionDto {
  return {
    decision: row.decision as GenerationDecisionDto['decision'],
    revision: row.revision.slice(0, 12),
    message: row.message,
    acknowledgedFindings: row.acknowledgedFindings,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * La révision est approuvée si une approbation la porte ET qu'aucune demande de correction ne
 * l'a suivie : une correction demandée sur cette révision annule l'approbation donnée avant elle,
 * même quand la correction n'a rien changé (même révision). `approvals` est dans l'ordre de
 * création.
 */
export function isApproved(
  approvals: readonly Pick<ApprovalRow, 'decision' | 'revision'>[],
  revision: string,
): boolean {
  let lastCorrection = -1;
  approvals.forEach((a, index) => {
    if (a.decision === 'correction_requested' && a.revision === revision) lastCorrection = index;
  });
  return approvals.some(
    (a, index) => a.decision === 'approved' && a.revision === revision && index > lastCorrection,
  );
}

/**
 * Porte de la recette : le code doit être terminé (contrôles passés), relu par l'IA et approuvé
 * par le consultant sur LA révision relue. Une correction change la révision : l'approbation
 * précédente ne vaut plus.
 */
export function recetteGate(
  row: GenerationRow,
  reviews: ReviewRow[],
  approvals: ApprovalRow[],
): RecetteGateDto {
  const blocked = (reason: RecetteBlockerDto): RecetteGateDto => ({
    allowed: false,
    reason,
    revision: null,
  });
  if (row.status !== 'completed') return blocked('NOT_COMPLETED');
  const latest = reviews.at(-1);
  if (latest === undefined) return blocked('NOT_REVIEWED');
  if (!isApproved(approvals, latest.revision)) return blocked('NOT_APPROVED');
  return { allowed: true, reason: null, revision: latest.revision.slice(0, 12) };
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Error');
