import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  AiError,
  appProposePipeline,
  AppProposalError,
  buildAppProposalChangeSet,
  buildAppProposeInput,
  defaultAppScope,
  type FakeScenario,
  type SkippedAppElement,
} from '@processia/ai';
import {
  APP_PROPOSE_RUN_KIND,
  type AppCascadeDto,
  type AppDecisionRequest,
  type AppDecisionResult,
  type AppDesignDto,
  type AppIssueDto,
  type AppRollbackResult,
  type AppRunDto,
  type AppToBeRefDto,
  type AppVersionDto,
  type StartAppProposalResult,
} from '@processia/contracts';
import { analysisRuns, withMission, type Database } from '@processia/db';
import {
  appReferrersOf,
  checkAppCoherence,
  subItemFromIds,
  type AppChangeSet,
  type AppElement,
  type AppModel,
  type AppModelOp,
  type BusinessModel,
  type StatusActor,
} from '@processia/model';
import { PILOT_APP_SCENARIOS } from '@processia/test-fixtures';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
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
import { AppModelService } from './app-model.service.js';

const jobDataSchema = z.object({
  missionId: z.string().uuid(),
  runId: z.string().uuid(),
  userId: z.string().uuid(),
});
export type AppProposeJobData = z.infer<typeof jobDataSchema>;

/** Une exécution en cours depuis plus longtemps est considérée comme perdue (worker arrêté). */
const STALE_RUN_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;

const codeOrder = (a: string, b: string): number => a.localeCompare(b, 'fr', { numeric: true });

/** Constats de cohérence, erreurs d'abord puis par code d'élément. */
export function sortedIssues(model: AppModel, toBe: BusinessModel): AppIssueDto[] {
  const rank = (s: string): number => (s === 'error' ? 0 : 1);
  return checkAppCoherence(model, { toBe })
    .map((i) => ({
      code: i.code,
      severity: i.severity,
      elementId: i.elementId,
      message: i.message,
      ...(i.path === undefined ? {} : { path: i.path }),
      ...(i.relatedIds === undefined ? {} : { relatedIds: i.relatedIds }),
    }))
    .sort(
      (a, b) =>
        rank(a.severity) - rank(b.severity) ||
        codeOrder(
          model.elements[a.elementId]?.code ?? '',
          model.elements[b.elementId]?.code ?? '',
        ) ||
        codeOrder(a.code, b.code),
    );
}

/** Éléments qui ne survivent pas au rejet de `id` : ceux qui le référencent, de proche en proche. */
export function planAppRejection(
  model: AppModel,
  id: string,
): { reject: AppElement[]; blockedBy: AppElement[] } {
  const reject: AppElement[] = [];
  const blockedBy: AppElement[] = [];
  const seen = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const referrer of appReferrersOf(model, current)) {
      if (seen.has(referrer.id)) continue;
      seen.add(referrer.id);
      if (referrer.status.value === 'hypothesis') {
        reject.push(referrer);
        queue.push(referrer.id);
      } else {
        blockedBy.push(referrer);
      }
    }
  }
  const byCode = (a: AppElement, b: AppElement): number => codeOrder(a.code, b.code);
  return { reject: reject.sort(byCode), blockedBy: blockedBy.sort(byCode) };
}

const brief = (e: AppElement): { id: string; code: string; label: string; kind: string } => ({
  id: e.id,
  code: e.code,
  label: e.label,
  kind: e.kind,
});

/** Issue d'une exécution : `{"skipped":[…]}` (éléments écartés) ou un code d'erreur. */
function parseRunError(error: string | null): {
  skipped: SkippedAppElement[];
  error: string | null;
} {
  if (error === null) return { skipped: [], error: null };
  try {
    const parsed = z
      .object({
        skipped: z.array(
          z.object({ tmpId: z.string(), kind: z.string(), label: z.string(), reason: z.string() }),
        ),
      })
      .safeParse(JSON.parse(error));
    if (parsed.success) return { skipped: parsed.data.skipped, error: null };
  } catch {
    // Pas du JSON : un code d'erreur.
  }
  return { skipped: [], error };
}

/**
 * Conception de l'application (WP-29, spécification increment-2 4.1) : proposition du modèle par
 * l'IA (tâche `app.propose`, tout en `hypothesis`), décisions du consultant, historique. Le modèle
 * ne s'écrit que par `AppModelService` ; une proposition de l'IA n'est qu'une hypothèse à décider.
 */
@Injectable()
export class AppDesignService implements OnModuleInit {
  private readonly logger = new Logger(AppDesignService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(AiProviderRegistry) private readonly registry: AiProviderRegistry,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(AppModelService) private readonly apps: AppModelService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    for (const [pipeline, scenario] of Object.entries(PILOT_APP_SCENARIOS)) {
      this.registry.registerFakeScenario(pipeline, scenario as FakeScenario);
    }
    this.jobs.addConsumer(JOB_QUEUES.appPropose, (data) => this.process(data));
  }

  // ------------------------------------------------------------------ lecture

  async overview(ctx: MissionContext): Promise<AppDesignDto> {
    return ctx.run(async (tx) => {
      const { model: toBe } = await this.models.getModel(tx, ctx.missionId);
      const { version, model } = await this.apps.getModel(tx, ctx.missionId);
      const [run] = await tx
        .select()
        .from(analysisRuns)
        .where(eq(analysisRuns.kind, APP_PROPOSE_RUN_KIND))
        .orderBy(desc(analysisRuns.createdAt))
        .limit(1);
      const present = version > 0;
      const toBeRefs: Record<string, AppToBeRefDto> = {};
      if (present) {
        for (const el of Object.values(model.elements)) {
          for (const id of [...el.fromIds, ...subItemFromIds(el)]) {
            const ref = toBe.elements[id];
            if (ref !== undefined && toBeRefs[id] === undefined) {
              toBeRefs[id] = { code: ref.code, label: ref.label, kind: ref.kind };
            }
          }
        }
      }
      const runIssue = run === undefined ? null : parseRunError(run.error);
      return {
        headVersion: version,
        toBeVersion: present ? model.toBeVersion : toBe.version,
        currentToBeVersion: toBe.version,
        scope: defaultAppScope(toBe),
        model: present ? model : null,
        issues: present ? sortedIssues(model, toBe) : [],
        toBeRefs,
        rejectedCount: model.rejectedHypotheses.length,
        lastRun:
          run === undefined || runIssue === null
            ? null
            : ({
                runId: run.id,
                status: run.status as AppRunDto['status'],
                progress: run.progress,
                resultVersion: run.resultVersion,
                skipped: runIssue.skipped,
                error: runIssue.error,
              } satisfies AppRunDto),
      };
    });
  }

  async history(ctx: MissionContext): Promise<AppVersionDto[]> {
    return ctx.run((tx) => this.apps.listVersions(tx, ctx.missionId));
  }

  // ------------------------------------------------------------------ proposition

  /** Lance la proposition. Refusée si le modèle existe déjà ou si une exécution est en cours. */
  async start(ctx: MissionContext, userId: string): Promise<StartAppProposalResult> {
    const runId = await ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:app_propose`}, 0))`,
      );
      const recent = new Date(this.clock.now().getTime() - STALE_RUN_MS);
      const [busy] = await tx
        .select({ id: analysisRuns.id })
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.kind, APP_PROPOSE_RUN_KIND),
            inArray(analysisRuns.status, ['queued', 'running']),
            gt(analysisRuns.createdAt, recent),
          ),
        )
        .limit(1);
      if (busy !== undefined)
        throw new AuthError('CONFLICT', { reason: 'APP_PROPOSAL_IN_PROGRESS' });
      const { model } = await this.apps.getModel(tx, ctx.missionId);
      if (Object.keys(model.elements).length > 0 || model.rejectedHypotheses.length > 0) {
        throw new AuthError('CONFLICT', { reason: 'APP_ALREADY_PROPOSED' });
      }
      const [run] = await tx
        .insert(analysisRuns)
        .values({
          missionId: ctx.missionId,
          kind: APP_PROPOSE_RUN_KIND,
          status: 'queued',
          progress: 0,
          startedBy: userId,
        })
        .returning();
      if (run === undefined) throw new Error('Insertion de l’exécution impossible.');
      await updateRun(tx, ctx.missionId, run.id, null, {});
      return run.id;
    });
    const data: AppProposeJobData = { missionId: ctx.missionId, runId, userId };
    try {
      const jobId = await this.jobs.send(JOB_QUEUES.appPropose, data);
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

  /** Traitement du job (worker) : `app.propose`, traduction en ChangeSet, écriture en hypothèses. */
  async process(raw: unknown): Promise<void> {
    const { missionId, runId, userId } = jobDataSchema.parse(raw);
    const patch = (value: Parameters<typeof updateRun>[4]): Promise<unknown> =>
      withMission(this.db, missionId, (tx) => updateRun(tx, missionId, runId, null, value));
    try {
      await patch({ status: 'running', progress: 5 });
      const toBe = (
        await withMission(this.db, missionId, (tx) => this.models.getModel(tx, missionId))
      ).model;
      const run = await this.ai.run(appProposePipeline, buildAppProposeInput(toBe), {
        missionId,
        userId,
      });
      await patch({ progress: 70 });
      let skipped: SkippedAppElement[] = [];
      let version: number | null = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS && version === null; attempt += 1) {
        const app = (
          await withMission(this.db, missionId, (tx) => this.apps.getModel(tx, missionId))
        ).model;
        if (Object.keys(app.elements).length > 0) {
          throw new AuthError('CONFLICT', { reason: 'APP_ALREADY_PROPOSED' });
        }
        const built = buildAppProposalChangeSet({
          toBe,
          app,
          proposal: run.output,
          userId,
          aiCallId: run.callId,
          at: this.clock.now().toISOString(),
          newId: this.apps.newId,
        });
        skipped = built.skipped;
        try {
          const committed = await this.apps.commit(missionId, built.changeSet, {
            userId,
            actor: 'ai',
            aiCallId: run.callId,
          });
          version = committed.version;
        } catch (error) {
          const stale = error instanceof AuthError && error.code === 'STALE';
          if (!stale || attempt === MAX_ATTEMPTS) throw error;
        }
      }
      await patch({
        status: 'succeeded',
        progress: 100,
        resultVersion: version,
        error: skipped.length === 0 ? null : JSON.stringify({ skipped }).slice(0, 8_000),
      });
    } catch (error) {
      const code =
        error instanceof AiError
          ? error.code
          : error instanceof AppProposalError
            ? 'APP_PROPOSAL_INVALID'
            : error instanceof AuthError
              ? ((error.getResponse() as { details?: { reason?: string } }).details?.reason ??
                error.code)
              : 'UNKNOWN';
      this.logger.error(appProposeFailureLog(runId, code));
      await patch({ status: 'failed', progress: 100, error: code });
    }
  }

  // ------------------------------------------------------------------ décisions

  /** Rejet : les éléments qui ne survivent pas au rejet, ou ceux (déjà décidés) qui l'empêchent. */
  async cascade(ctx: MissionContext, elementId: string): Promise<AppCascadeDto> {
    return ctx.run(async (tx) => {
      const { model } = await this.apps.getModel(tx, ctx.missionId);
      if (model.elements[elementId] === undefined) throw new AuthError('NOT_FOUND');
      const plan = planAppRejection(model, elementId);
      return {
        elementId,
        cascade: plan.reject.map(brief),
        blockedBy: plan.blockedBy.map(brief),
      };
    });
  }

  async decide(
    ctx: MissionContext,
    userId: string,
    elementId: string,
    request: AppDecisionRequest,
  ): Promise<AppDecisionResult> {
    const actor: StatusActor = ctx.missionRole === 'manager' ? 'mission_lead' : 'consultant';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        return await ctx.run(async (tx) => {
          const { model } = await this.apps.getModel(tx, ctx.missionId);
          const built = this.buildDecision(model, elementId, request);
          const committed = await this.apps.commitInTx(tx, ctx.missionId, built.changeSet, {
            userId,
            actor,
          });
          return {
            version: committed.version,
            outcome: request.decision === 'reject' ? 'rejected' : 'confirmed',
            rejectedIds: built.rejectedIds,
          } satisfies AppDecisionResult;
        });
      } catch (error) {
        const retry =
          error instanceof AuthError &&
          (error.code === 'STALE' || error.code === 'CHANGESET_INVALID');
        if (!retry || attempt === MAX_ATTEMPTS) throw error;
      }
    }
    throw new AuthError('CONFLICT', { reason: 'ALREADY_DECIDED' });
  }

  private buildDecision(
    model: AppModel,
    elementId: string,
    request: AppDecisionRequest,
  ): { changeSet: AppChangeSet; rejectedIds: string[] } {
    const element = model.elements[elementId];
    if (element === undefined) {
      if (model.rejectedHypotheses.some((r) => r.element.id === elementId)) {
        throw new AuthError('CONFLICT', { reason: 'ALREADY_DECIDED' });
      }
      throw new AuthError('NOT_FOUND');
    }
    if (element.status.value !== 'hypothesis' && element.status.value !== 'extracted') {
      throw new AuthError('CONFLICT', { reason: 'ALREADY_DECIDED' });
    }
    const label = `${element.code} « ${element.label} »`;
    const ops: AppModelOp[] = [];
    let summary: string;
    let rejectedIds: string[] = [];
    switch (request.decision) {
      case 'accept':
        ops.push({ op: 'set_status', id: elementId, status: 'confirmed' });
        summary = `Confirmation de ${label}`;
        break;
      case 'correct': {
        const current = element as unknown as Record<string, unknown>;
        const set: Record<string, unknown> = {};
        const unset: string[] = [];
        const previous: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(request.correction)) {
          if (value === undefined || JSON.stringify(current[field]) === JSON.stringify(value)) {
            continue;
          }
          if (value === '') unset.push(field);
          else set[field] = value;
          previous[field] = current[field] ?? null;
        }
        if (Object.keys(set).length === 0 && unset.length === 0) {
          throw new AuthError('VALIDATION_ERROR', [
            {
              path: 'correction',
              message: 'Aucune valeur n’a changé : confirmez plutôt l’élément.',
            },
          ]);
        }
        ops.push({ op: 'update', id: elementId, set, ...(unset.length === 0 ? {} : { unset }) });
        ops.push({ op: 'set_status', id: elementId, status: 'confirmed', correction: previous });
        summary = `Correction et confirmation de ${label}`;
        break;
      }
      case 'reject': {
        if (element.status.value !== 'hypothesis') {
          throw new AuthError('VALIDATION_ERROR', [
            { path: 'decision', message: 'Seule une hypothèse peut être rejetée.' },
          ]);
        }
        const plan = planAppRejection(model, elementId);
        if (plan.blockedBy.length > 0) {
          throw new AuthError(
            'VALIDATION_ERROR',
            plan.blockedBy.map((b) => ({
              path: 'decision',
              message: `« ${b.code} ${b.label} » est déjà décidé et référence cet élément.`,
            })),
          );
        }
        const reason =
          request.reason === undefined || request.reason === '' ? {} : { reason: request.reason };
        for (const e of [...plan.reject, element]) {
          ops.push({ op: 'reject_hypothesis', id: e.id, ...(e.id === elementId ? reason : {}) });
        }
        rejectedIds = [elementId, ...plan.reject.map((e) => e.id)];
        summary =
          plan.reject.length > 0
            ? `Rejet de l’hypothèse ${label} et de ${plan.reject.length} élément(s) liés`
            : `Rejet de l’hypothèse ${label}`;
        break;
      }
    }
    return {
      changeSet: { baseVersion: model.version, ops, cause: 'hypothesis_decision', summary },
      rejectedIds,
    };
  }

  // ------------------------------------------------------------------ retour arrière

  async rollback(
    ctx: MissionContext,
    userId: string,
    toVersion: number,
  ): Promise<AppRollbackResult> {
    const actor: StatusActor = ctx.missionRole === 'manager' ? 'mission_lead' : 'consultant';
    const result = await ctx.run((tx) =>
      this.apps.rollback(tx, ctx.missionId, toVersion, { userId, actor }),
    );
    return { version: result.version };
  }
}

/** Journal d'échec de `app.propose` : l'identifiant et le code seulement (jamais un message, qui peut citer la mission). */
export function appProposeFailureLog(runId: string, code: string): string {
  return `Proposition de l'application ${runId} en échec : ${code}`;
}
