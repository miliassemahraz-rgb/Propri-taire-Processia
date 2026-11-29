import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  AiError,
  gainParametersPipeline,
  listOptimisationMacros,
  optimisationAlternativePipeline,
  optimisationProposePipeline,
  untreatedFindings,
  type FakeScenario,
} from '@processia/ai';
import {
  OPTIMISATION_RUN_KIND,
  type ConfirmOptimisationResult,
  type OptimisationFailureDto,
  type OptimisationsOverviewDto,
  type ProposeAlternativeResult,
  type StartOptimisationsResult,
  type ToBeConflictReason,
} from '@processia/contracts';
import { analysisRuns, withMission, type Database } from '@processia/db';
import { buildOptimisationsChangeSet } from '@processia/diagnostic';
import {
  activeDecisions,
  findDependencyCycle,
  liveOptimisations,
  type BusinessModel,
  type Optimisation,
} from '@processia/model';
import { PILOT_OPTIMISATION_SCENARIOS } from '@processia/test-fixtures';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { validationSubmissions } from '@processia/db';
import { z } from 'zod';
import { AiProviderRegistry } from '../ai/ai-provider.registry.js';
import { AiService } from '../ai/ai.service.js';
import { AuthError } from '../auth/errors.js';
import { CLOCK, type Clock } from '../auth/services.js';
import { DB } from '../db/db.module.js';
import { JOB_QUEUES, JobsService } from '../jobs/jobs.service.js';
import { ModelService } from '../model/model.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { updateRun } from '../sources/runs.js';
import { loadDecisions } from '../validation/decisions.js';
import {
  proposeAlternative,
  proposeForMacro,
  type MacroProposal,
  type PipelineCaller,
} from './propose.js';

const jobDataSchema = z.object({
  missionId: z.string().uuid(),
  runId: z.string().uuid(),
  userId: z.string().uuid(),
});
export type OptimisationsJobData = z.infer<typeof jobDataSchema>;

/** Une exécution en cours depuis plus longtemps est considérée comme perdue (worker arrêté). */
const STALE_RUN_MS = 30 * 60 * 1000;
const MAX_COMMIT_ATTEMPTS = 3;

/** Issue d'une exécution, relue par la page : `{"failures":[{"code":"P04","error":"…"}]}`. */
function parseFailures(error: string | null): OptimisationFailureDto[] {
  if (error === null) return [];
  try {
    const parsed = z
      .object({ failures: z.array(z.object({ code: z.string(), error: z.string() })) })
      .safeParse(JSON.parse(error));
    return parsed.success ? parsed.data.failures : [{ code: '', error }];
  } catch {
    return [{ code: '', error }];
  }
}

/**
 * Optimisations du TO-BE (WP-22, spécification 4.4). Le job prend les constats confirmés par le
 * consultant, macroprocessus par macroprocessus : `optimisation.propose` (actions, dépendances,
 * effort), traduction en ChangeSet par du code, `gain.parameters` (un appel par optimisation), puis
 * calcul déterministe des gains. Chaque lot écrit un ChangeSet `optimisation` : des optimisations
 * `hypothesis` que le consultant confirme ou rejette. Rien n'est reproposé : un constat déjà traité
 * est ignoré, donc relancer est sans danger.
 */
@Injectable()
export class OptimisationsService implements OnModuleInit {
  private readonly logger = new Logger(OptimisationsService.name);
  /** Alternatives en cours de production (mission, optimisation) : une à la fois. */
  private readonly alternativesRunning = new Set<string>();

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(AiProviderRegistry) private readonly registry: AiProviderRegistry,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    for (const [pipeline, scenario] of Object.entries(PILOT_OPTIMISATION_SCENARIOS)) {
      this.registry.registerFakeScenario(pipeline, scenario as FakeScenario);
    }
    this.jobs.addConsumer(JOB_QUEUES.analysisOptimisations, (data) => this.process(data));
  }

  // ------------------------------------------------------------------ lecture

  async overview(ctx: MissionContext): Promise<OptimisationsOverviewDto> {
    return ctx.run(async (tx) => {
      const { model } = await this.models.getModel(tx, ctx.missionId);
      const [run] = await tx
        .select()
        .from(analysisRuns)
        .where(eq(analysisRuns.kind, OPTIMISATION_RUN_KIND))
        .orderBy(desc(analysisRuns.createdAt))
        .limit(1);
      const decisions = [...activeDecisions(await loadDecisions(tx)).values()];
      const confirmedFindings = Object.values(model.elements).filter(
        (e) => e.kind === 'finding' && e.status.value === 'confirmed',
      ).length;
      return {
        confirmedFindingCount: confirmedFindings,
        untreatedFindingCount: untreatedFindings(model).length,
        macroCount: listOptimisationMacros(model).length,
        optimisationCount: liveOptimisations(model).length,
        validatorDecisions: decisions.map((d) => ({
          optimisationId: d.optimisationId,
          value: d.value,
          cause: d.cause,
        })),
        lastRun:
          run === undefined
            ? null
            : {
                runId: run.id,
                status: run.status as 'queued' | 'running' | 'succeeded' | 'failed',
                progress: run.progress,
                resultVersion: run.resultVersion,
                failures: parseFailures(run.error),
              },
      };
    });
  }

  // ------------------------------------------------------------------ lancement

  /** Lance la proposition. Une seule exécution à la fois par mission (409 `OPTIMISATIONS_IN_PROGRESS`). */
  async start(ctx: MissionContext, userId: string): Promise<StartOptimisationsResult> {
    const runId = await ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:optimisations`}, 0))`,
      );
      const recent = new Date(this.clock.now().getTime() - STALE_RUN_MS);
      const [busy] = await tx
        .select({ id: analysisRuns.id })
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.kind, OPTIMISATION_RUN_KIND),
            inArray(analysisRuns.status, ['queued', 'running']),
            gt(analysisRuns.createdAt, recent),
          ),
        )
        .limit(1);
      if (busy !== undefined) {
        throw new AuthError('CONFLICT', { reason: 'OPTIMISATIONS_IN_PROGRESS' });
      }
      const { model } = await this.models.getModel(tx, ctx.missionId);
      if (listOptimisationMacros(model).length === 0) {
        throw new AuthError('CONFLICT', { reason: 'NOTHING_TO_OPTIMISE' });
      }
      const [run] = await tx
        .insert(analysisRuns)
        .values({
          missionId: ctx.missionId,
          kind: OPTIMISATION_RUN_KIND,
          status: 'queued',
          progress: 0,
          startedBy: userId,
        })
        .returning();
      if (run === undefined) throw new Error('Insertion de l’exécution impossible.');
      await updateRun(tx, ctx.missionId, run.id, null, {});
      return run.id;
    });
    const data: OptimisationsJobData = { missionId: ctx.missionId, runId, userId };
    try {
      const jobId = await this.jobs.send(JOB_QUEUES.analysisOptimisations, data);
      await withMission(this.db, ctx.missionId, (tx) =>
        updateRun(tx, ctx.missionId, runId, null, { jobId }),
      );
    } catch (error) {
      await withMission(this.db, ctx.missionId, (tx) =>
        updateRun(tx, ctx.missionId, runId, null, {
          status: 'failed',
          error: 'JOB_ENQUEUE_FAILED',
        }),
      );
      throw error;
    }
    return { runId };
  }

  // ------------------------------------------------------------------ traitement (worker)

  async process(raw: unknown): Promise<void> {
    const { missionId, runId, userId } = jobDataSchema.parse(raw);
    const patch = (value: Parameters<typeof updateRun>[4]): Promise<unknown> =>
      withMission(this.db, missionId, (tx) => updateRun(tx, missionId, runId, null, value));
    const failures: OptimisationFailureDto[] = [];
    let lastVersion: number | null = null;
    try {
      await patch({ status: 'running', progress: 2 });
      const macros = listOptimisationMacros(await this.head(missionId));
      for (const [index, macro] of macros.entries()) {
        try {
          const written = await this.optimiseMacro(
            missionId,
            userId,
            macro.id,
            macro.code,
            failures,
          );
          if (written !== null) lastVersion = written;
        } catch (error) {
          const message = this.describe(error);
          this.logger.warn(`Optimisations de ${macro.code} en échec : ${message}`);
          failures.push({ code: macro.code, error: message });
        }
        await patch({
          status: 'running',
          progress: Math.min(99, Math.round(((index + 1) / macros.length) * 100)),
        });
      }
      const allFailed = macros.length > 0 && failures.length >= macros.length;
      await patch({
        status: allFailed ? 'failed' : 'succeeded',
        progress: 100,
        resultVersion: lastVersion,
        error: failures.length === 0 ? null : JSON.stringify({ failures }).slice(0, 4_000),
      });
    } catch (error) {
      this.logger.error(`Optimisations ${runId} en échec : ${(error as Error).message}`);
      await patch({ status: 'failed', progress: 100, error: this.describe(error).slice(0, 500) });
    }
  }

  private describe(error: unknown): string {
    if (error instanceof AiError) return error.code;
    return error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN';
  }

  private async head(missionId: string): Promise<BusinessModel> {
    const { model } = await withMission(this.db, missionId, (tx) =>
      this.models.getModel(tx, missionId),
    );
    return model;
  }

  /** Un macroprocessus : propositions, gains, puis un ChangeSet d'optimisations `hypothesis`. */
  private async optimiseMacro(
    missionId: string,
    userId: string,
    macroId: string,
    macroCode: string,
    failures: OptimisationFailureDto[],
  ): Promise<number | null> {
    const head = await this.head(missionId);
    const context = { missionId, userId };
    const caller: PipelineCaller = {
      propose: async (input) => {
        const run = await this.ai.run(optimisationProposePipeline, input, context);
        return { output: run.output, callId: run.callId };
      },
      gain: async (input) => {
        const run = await this.ai.run(gainParametersPipeline, input, context);
        return { output: run.output, callId: run.callId };
      },
    };
    const proposal: MacroProposal = await proposeForMacro(
      head,
      macroId,
      caller,
      this.clock.now().toISOString(),
    );
    for (const skipped of proposal.skipped) {
      failures.push({
        code: macroCode,
        error: `Optimisation « ${skipped.key} » écartée : ${skipped.reason}`,
      });
    }
    if (proposal.candidates.length === 0) return null;
    for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const current = await this.head(missionId);
      const built = buildOptimisationsChangeSet({
        model: current,
        candidates: proposal.candidates,
        at: this.clock.now().toISOString(),
        aiCallId: proposal.proposeCallId,
        summary: `Optimisations de ${macroCode} (${proposal.candidates.length} proposées)`,
      });
      if (built.changeSet === null) return null;
      try {
        const committed = await this.models.commit(missionId, built.changeSet, {
          userId,
          actor: 'ai',
          aiCallId: proposal.proposeCallId,
        });
        return committed.version;
      } catch (error) {
        const stale = error instanceof AuthError && error.code === 'STALE';
        if (!stale || attempt === MAX_COMMIT_ATTEMPTS) throw error;
        this.logger.warn(`Modèle modifié pendant l'écriture (tentative ${attempt}) : reprise.`);
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ alternative (WP-23)

  /**
   * Après un refus direct du validateur : une alternative pour le même constat (pipeline
   * `optimisation.alternative`, spécification 2.7 règle 6). L'alternative est une hypothèse du
   * modèle, `alternativeOf` pointe l'optimisation refusée ; le consultant la confirme puis soumet une
   * nouvelle manche. Appel IA synchrone : une seule optimisation à produire.
   */
  async proposeAlternative(
    ctx: MissionContext,
    userId: string,
    optimisationId: string,
  ): Promise<ProposeAlternativeResult> {
    const lockKey = `${ctx.missionId}:${optimisationId}`;
    if (this.alternativesRunning.has(lockKey)) {
      throw new AuthError('CONFLICT', {
        reason: 'ALTERNATIVE_IN_PROGRESS' satisfies ToBeConflictReason,
      });
    }
    this.alternativesRunning.add(lockKey);
    try {
      const { head, comment } = await ctx.run(async (tx) => {
        const { model } = await this.models.getModel(tx, ctx.missionId);
        const element = model.elements[optimisationId];
        if (element?.kind !== 'optimisation') throw new AuthError('NOT_FOUND');
        const [closed] = await tx
          .select({ id: validationSubmissions.id })
          .from(validationSubmissions)
          .where(
            and(
              eq(validationSubmissions.kind, 'to_be'),
              eq(validationSubmissions.status, 'closed'),
            ),
          )
          .limit(1);
        if (closed !== undefined) {
          throw new AuthError('CONFLICT', { reason: 'TOBE_CLOSED' satisfies ToBeConflictReason });
        }
        const decision = activeDecisions(await loadDecisions(tx)).get(optimisationId);
        if (decision?.value !== 'rejected' || decision.cause !== 'direct') {
          throw new AuthError('CONFLICT', {
            reason: 'NOT_REJECTED_DIRECTLY' satisfies ToBeConflictReason,
          });
        }
        if (
          Object.values(model.elements).some(
            (e) => e.kind === 'optimisation' && e.alternativeOf === optimisationId,
          )
        ) {
          throw new AuthError('CONFLICT', {
            reason: 'ALTERNATIVE_EXISTS' satisfies ToBeConflictReason,
          });
        }
        return { head: model, comment: decision.comment };
      });
      const rejected = head.elements[optimisationId] as Optimisation;
      const context = { missionId: ctx.missionId, userId };
      const caller: PipelineCaller = {
        propose: () => Promise.reject(new Error('Non utilisé par l’alternative.')),
        alternative: async (input) => {
          const run = await this.ai.run(optimisationAlternativePipeline, input, context);
          return { output: run.output, callId: run.callId };
        },
        gain: async (input) => {
          const run = await this.ai.run(gainParametersPipeline, input, context);
          return { output: run.output, callId: run.callId };
        },
      };
      const proposal = await proposeAlternative(
        head,
        rejected,
        comment,
        caller,
        this.clock.now().toISOString(),
      );
      if (proposal.candidates.length === 0) {
        throw new AuthError('CONFLICT', { reason: 'NOTHING_TO_OPTIMISE' });
      }
      for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
        const current = await this.head(ctx.missionId);
        const built = buildOptimisationsChangeSet({
          model: current,
          candidates: proposal.candidates,
          at: this.clock.now().toISOString(),
          aiCallId: proposal.proposeCallId,
          summary: `Alternative à ${rejected.code} « ${rejected.label} »`,
        });
        if (built.changeSet === null) {
          throw new AuthError('CONFLICT', {
            reason: 'ALTERNATIVE_EXISTS' satisfies ToBeConflictReason,
          });
        }
        try {
          const committed = await this.models.commit(ctx.missionId, built.changeSet, {
            userId,
            actor: 'ai',
            aiCallId: proposal.proposeCallId,
          });
          const after = await this.head(ctx.missionId);
          const alternative = Object.values(after.elements).find(
            (e): e is Optimisation =>
              e.kind === 'optimisation' && e.alternativeOf === optimisationId,
          );
          if (alternative === undefined) throw new Error('Alternative introuvable après écriture.');
          return {
            version: committed.version,
            alternative: { id: alternative.id, code: alternative.code, label: alternative.label },
          };
        } catch (error) {
          const stale = error instanceof AuthError && error.code === 'STALE';
          if (!stale || attempt === MAX_COMMIT_ATTEMPTS) throw error;
        }
      }
      throw new AuthError('STALE');
    } finally {
      this.alternativesRunning.delete(lockKey);
    }
  }

  // ------------------------------------------------------------------ confirmation

  /**
   * Le consultant confirme une optimisation (statut `confirmed`). Le graphe des dépendances est
   * vérifié : une optimisation prise dans un cycle ne se confirme pas (409 `DEPENDENCY_CYCLE`).
   */
  async confirm(
    ctx: MissionContext,
    userId: string,
    optimisationId: string,
  ): Promise<ConfirmOptimisationResult> {
    for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
      try {
        return await ctx.run(async (tx) => {
          const { model } = await this.models.getModel(tx, ctx.missionId);
          const element = model.elements[optimisationId];
          if (element?.kind !== 'optimisation') throw new AuthError('NOT_FOUND');
          if (element.status.value !== 'hypothesis') {
            throw new AuthError('CONFLICT', { reason: 'ALREADY_DECIDED' });
          }
          const cycle = findDependencyCycle(
            liveOptimisations(model).map((o: Optimisation) => ({
              id: o.id,
              code: o.code,
              dependsOn: o.dependsOn,
            })),
          );
          if (cycle?.includes(optimisationId) === true) {
            throw new AuthError('CONFLICT', {
              reason: 'DEPENDENCY_CYCLE',
              cycle: cycle.map((id) => model.elements[id]?.code ?? id),
            });
          }
          const committed = await this.models.commitInTx(
            tx,
            ctx.missionId,
            {
              baseVersion: model.version,
              ops: [{ op: 'set_status', id: optimisationId, status: 'confirmed' }],
              cause: 'hypothesis_decision',
              summary: `Confirmation de ${element.code} « ${element.label} »`,
            },
            { userId, actor: ctx.missionRole === 'manager' ? 'mission_lead' : 'consultant' },
          );
          return { version: committed.version };
        });
      } catch (error) {
        const retry = error instanceof AuthError && error.code === 'STALE';
        if (!retry || attempt === MAX_COMMIT_ATTEMPTS) throw error;
      }
    }
    throw new AuthError('CONFLICT', { reason: 'ALREADY_DECIDED' });
  }
}
