import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AiError, mockupPipeline, normalizeMockupContent } from '@processia/ai';
import {
  APP_MOCKUP_RUN_KIND,
  type AppRunDto,
  type MockupDocumentDto,
  type MockupScreenDto,
  type MockupsOverviewDto,
  type StartMockupsResult,
} from '@processia/contracts';
import {
  analysisRuns,
  appMockups,
  validationSubmissions,
  withMission,
  type Database,
  type MissionTx,
} from '@processia/db';
import { MOCKUP_RENDER_VERSION, mockupHtmlProblems, renderMockupHtml } from '@processia/exports';
import {
  batchMockupScreens,
  buildMockupScreenInput,
  canonicalJson,
  listMockupScreens,
  mockupBranding,
  subItemFromIds,
  type AppModel,
  type BusinessModel,
  type MockupBranding,
  type MockupScreenContent,
  type MockupScreenInput,
} from '@processia/model';
import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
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
export type MockupJobData = z.infer<typeof jobDataSchema>;

/** Une exécution en cours depuis plus longtemps est considérée comme perdue (worker arrêté). */
const STALE_RUN_MS = 30 * 60 * 1000;

/** Écran du modèle avec sa description et l'empreinte de ce qui détermine sa maquette. */
export interface MockupTarget {
  id: string;
  code: string;
  label: string;
  type: string;
  input: MockupScreenInput;
  digest: string;
}

/** Empreinte d'un écran : sa description, la charte et la version du rendu. */
export function mockupDigest(branding: MockupBranding, input: MockupScreenInput): string {
  return createHash('sha256')
    .update(canonicalJson({ render: MOCKUP_RENDER_VERSION, branding, screen: input }))
    .digest('hex');
}

/** Code du macroprocessus (P03...) dont descend un élément du TO-BE ; à défaut, son propre code. */
function macroCodeOf(toBe: BusinessModel, id: string): string | undefined {
  let element = toBe.elements[id];
  const own = element?.code;
  for (
    let depth = 0;
    depth < 10 && element?.kind === 'activity' && element.level !== 'macro';
    depth += 1
  ) {
    const parent: string | null | undefined = element.parentId;
    element = parent === null || parent === undefined ? undefined : toBe.elements[parent];
  }
  return element?.kind === 'activity' && element.level === 'macro' ? element.code : own;
}

export function mockupTargets(app: AppModel): {
  branding: MockupBranding;
  targets: MockupTarget[];
} {
  const branding = mockupBranding(app);
  const targets = listMockupScreens(app).map((screen) => {
    const input = buildMockupScreenInput(app, screen);
    return {
      id: screen.id,
      code: screen.code,
      label: screen.label,
      type: screen.type,
      input,
      digest: mockupDigest(branding, input),
    };
  });
  return { branding, targets };
}

type MockupRow = typeof appMockups.$inferSelect;

/**
 * Maquettes interactives (WP-30, ADR 0048). Un job `app.mockup` suivi dans `analysis_runs` (genre
 * `app_mockup`) décrit par l'IA le contenu illustratif des écrans dont la maquette manque ou est
 * obsolète (empreinte changée) ; le document HTML est produit par le code, sans script. Une
 * maquette dont l'empreinte est inchangée n'est jamais redemandée à l'IA : elle est reprise d'une
 * version du modèle à l'autre (`freeze`).
 */
@Injectable()
export class MockupService implements OnModuleInit {
  private readonly logger = new Logger(MockupService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(AppModelService) private readonly apps: AppModelService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    this.jobs.addConsumer(JOB_QUEUES.appMockup, (data) => this.process(data));
  }

  // ------------------------------------------------------------------ lecture

  /** Écrans dont une maquette à jour existe (quelle que soit la version du modèle). */
  async readyScreenIds(tx: MissionTx, app: AppModel): Promise<Set<string>> {
    const { targets } = mockupTargets(app);
    if (targets.length === 0) return new Set();
    const rows = await tx
      .select({ screenId: appMockups.screenId, digest: appMockups.digest })
      .from(appMockups)
      .where(
        inArray(
          appMockups.screenId,
          targets.map((t) => t.id),
        ),
      );
    const have = new Set(rows.map((r) => `${r.screenId}:${r.digest}`));
    return new Set(targets.filter((t) => have.has(`${t.id}:${t.digest}`)).map((t) => t.id));
  }

  async overview(ctx: MissionContext): Promise<MockupsOverviewDto> {
    return ctx.run(async (tx) => {
      const { version, model } = await this.apps.getModel(tx, ctx.missionId);
      const { model: toBe } = await this.models.getModel(tx, ctx.missionId);
      const { targets } = mockupTargets(model);
      const rows = await tx
        .select({ screenId: appMockups.screenId, digest: appMockups.digest })
        .from(appMockups);
      const byScreen = new Map<string, Set<string>>();
      for (const row of rows) {
        const set = byScreen.get(row.screenId) ?? new Set<string>();
        set.add(row.digest);
        byScreen.set(row.screenId, set);
      }
      const [run] = await tx
        .select()
        .from(analysisRuns)
        .where(eq(analysisRuns.kind, APP_MOCKUP_RUN_KIND))
        .orderBy(desc(analysisRuns.createdAt))
        .limit(1);
      const unsafeCodes = new Set(unsafeCodesOf(run?.error));
      const screens: MockupScreenDto[] = targets.map((target) => {
        const digests = byScreen.get(target.id);
        const element = model.elements[target.id];
        const fromCodes =
          element === undefined
            ? []
            : [...element.fromIds, ...subItemFromIds(element)]
                .map((id) => macroCodeOf(toBe, id))
                .filter((code): code is string => code !== undefined);
        return {
          screenId: target.id,
          code: target.code,
          label: target.label,
          type: target.type,
          roles: target.input.roles.map((r) => r.label),
          fromCodes: [...new Set(fromCodes)].sort((a, b) =>
            a.localeCompare(b, 'fr', { numeric: true }),
          ),
          state: digests?.has(target.digest)
            ? 'ready'
            : unsafeCodes.has(target.code)
              ? 'error'
              : digests === undefined
                ? 'missing'
                : 'outdated',
        };
      });
      const [submission] = await tx
        .select()
        .from(validationSubmissions)
        .where(
          and(
            eq(validationSubmissions.kind, 'app_design'),
            ne(validationSubmissions.status, 'withdrawn'),
          ),
        )
        .orderBy(desc(validationSubmissions.round))
        .limit(1);
      const [validated] = await tx
        .select({ id: validationSubmissions.id })
        .from(validationSubmissions)
        .where(
          and(
            eq(validationSubmissions.kind, 'app_design'),
            inArray(validationSubmissions.status, ['validated', 'closed']),
          ),
        )
        .limit(1);
      return {
        headVersion: version,
        screens,
        lastRun:
          run === undefined
            ? null
            : ({
                runId: run.id,
                status: run.status as AppRunDto['status'],
                progress: run.progress,
                resultVersion: run.resultVersion,
                skipped: [],
                error: run.error,
              } satisfies AppRunDto),
        submission:
          submission === undefined
            ? null
            : {
                id: submission.id,
                round: submission.round,
                status: submission.status,
                modelVersion: submission.modelVersion,
              },
        validated: validated !== undefined,
      };
    });
  }

  /**
   * Maquette d'un écran : la plus récente dont l'empreinte est celle de l'écran ; à défaut (écran
   * modifié depuis), la dernière maquette de l'écran, marquée `outdated`.
   */
  async current(ctx: MissionContext, screenId: string): Promise<MockupDocumentDto> {
    return ctx.run(async (tx) => {
      const { model } = await this.apps.getModel(tx, ctx.missionId);
      const target = mockupTargets(model).targets.find((t) => t.id === screenId);
      if (target === undefined) throw new AuthError('NOT_FOUND');
      const [row] = await tx
        .select()
        .from(appMockups)
        .where(and(eq(appMockups.screenId, screenId), eq(appMockups.digest, target.digest)))
        .orderBy(desc(appMockups.modelVersion))
        .limit(1);
      if (row !== undefined) return toDocument(row, target.label);
      const [latest] = await tx
        .select()
        .from(appMockups)
        .where(eq(appMockups.screenId, screenId))
        .orderBy(desc(appMockups.modelVersion), desc(appMockups.createdAt))
        .limit(1);
      if (latest === undefined) throw new AuthError('NOT_FOUND');
      return { ...toDocument(latest, target.label), outdated: true };
    });
  }

  // ------------------------------------------------------------------ figer pour la soumission

  /**
   * Garantit une maquette à jour de chaque écran pour la version `version` (reprise d'une version
   * antérieure de même empreinte). Rend le nombre d'écrans sans maquette à jour.
   */
  async freeze(tx: MissionTx, missionId: string, version: number, app: AppModel): Promise<number> {
    const { targets } = mockupTargets(app);
    let missing = 0;
    for (const target of targets) {
      const [row] = await tx
        .select()
        .from(appMockups)
        .where(and(eq(appMockups.screenId, target.id), eq(appMockups.digest, target.digest)))
        .orderBy(desc(appMockups.modelVersion))
        .limit(1);
      if (row === undefined) {
        missing += 1;
        continue;
      }
      if (row.modelVersion === version) continue;
      await tx
        .insert(appMockups)
        .values({
          missionId,
          modelVersion: version,
          screenId: row.screenId,
          screenCode: row.screenCode,
          digest: row.digest,
          content: row.content,
          html: row.html,
          aiCallId: row.aiCallId,
          createdBy: row.createdBy,
        })
        .onConflictDoNothing();
    }
    return missing;
  }

  /** Maquettes figées d'une version (lecture du validateur : jamais la tête). */
  async frozen(tx: MissionTx, version: number): Promise<MockupRow[]> {
    return tx
      .select()
      .from(appMockups)
      .where(eq(appMockups.modelVersion, version))
      .orderBy(appMockups.screenCode);
  }

  // ------------------------------------------------------------------ production

  /** Lance la production. Refusée sans écran, ou si une production est déjà en cours. */
  async start(ctx: MissionContext, userId: string): Promise<StartMockupsResult> {
    const runId = await ctx.run(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${ctx.missionId}:app_mockup`}, 0))`,
      );
      const recent = new Date(this.clock.now().getTime() - STALE_RUN_MS);
      const [busy] = await tx
        .select({ id: analysisRuns.id })
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.kind, APP_MOCKUP_RUN_KIND),
            inArray(analysisRuns.status, ['queued', 'running']),
            gt(analysisRuns.createdAt, recent),
          ),
        )
        .limit(1);
      if (busy !== undefined) throw new AuthError('CONFLICT', { reason: 'MOCKUPS_IN_PROGRESS' });
      const { model } = await this.apps.getModel(tx, ctx.missionId);
      if (listMockupScreens(model).length === 0) {
        throw new AuthError('CONFLICT', { reason: 'NO_SCREENS' });
      }
      const [run] = await tx
        .insert(analysisRuns)
        .values({
          missionId: ctx.missionId,
          kind: APP_MOCKUP_RUN_KIND,
          status: 'queued',
          progress: 0,
          startedBy: userId,
        })
        .returning();
      if (run === undefined) throw new Error('Insertion de l’exécution impossible.');
      await updateRun(tx, ctx.missionId, run.id, null, {});
      return run.id;
    });
    const data: MockupJobData = { missionId: ctx.missionId, runId, userId };
    try {
      const jobId = await this.jobs.send(JOB_QUEUES.appMockup, data);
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

  /** Traitement du job (worker) : appels d'IA par lots pour les écrans à produire, puis écriture. */
  async process(raw: unknown): Promise<void> {
    const { missionId, runId, userId } = jobDataSchema.parse(raw);
    const patch = (value: Parameters<typeof updateRun>[4]): Promise<unknown> =>
      withMission(this.db, missionId, (tx) => updateRun(tx, missionId, runId, null, value));
    try {
      await patch({ status: 'running', progress: 5 });
      const { version, model } = await withMission(this.db, missionId, (tx) =>
        this.apps.getModel(tx, missionId),
      );
      const { branding, targets } = mockupTargets(model);
      const known = await withMission(this.db, missionId, (tx) =>
        tx.select({ screenId: appMockups.screenId, digest: appMockups.digest }).from(appMockups),
      );
      const have = new Set(known.map((k) => `${k.screenId}:${k.digest}`));
      const todo = targets.filter((t) => !have.has(`${t.id}:${t.digest}`));

      const produced = new Map<string, { content: MockupScreenContent; aiCallId: string | null }>();
      const batches = batchMockupScreens(todo);
      for (const [index, batch] of batches.entries()) {
        const run = await this.ai.run(
          mockupPipeline,
          { appName: branding.appName, screens: batch.map((t) => t.input) },
          { missionId, userId },
        );
        for (const target of batch) {
          const content = normalizeMockupContent(
            run.output.screens.find((s) => s.code === target.code),
            target.input,
          );
          produced.set(target.id, { content, aiCallId: run.callId });
        }
        await patch({ progress: 5 + Math.round(((index + 1) / batches.length) * 85) });
      }

      const { rendered, unsafe } = renderMockupBatch(branding, todo, produced);
      await withMission(this.db, missionId, async (tx) => {
        for (const { target, made, html } of rendered) {
          await tx
            .insert(appMockups)
            .values({
              missionId,
              modelVersion: version,
              screenId: target.id,
              screenCode: target.code,
              digest: target.digest,
              content: made.content,
              html,
              aiCallId: made.aiCallId,
              createdBy: userId,
            })
            .onConflictDoUpdate({
              target: [appMockups.missionId, appMockups.modelVersion, appMockups.screenId],
              set: { digest: target.digest, content: made.content, html, aiCallId: made.aiCallId },
            });
        }
        await this.freeze(tx, missionId, version, model);
      });
      await patch({
        status: 'succeeded',
        progress: 100,
        resultVersion: version,
        error: unsafe.length === 0 ? null : `${MOCKUP_UNSAFE_PREFIX}${unsafe.join(',')}`,
      });
    } catch (error) {
      const code =
        error instanceof AiError
          ? error.code
          : error instanceof AuthError
            ? error.code
            : 'UNKNOWN';
      this.logger.error(`Maquettes ${runId} en échec : ${code}`);
      await patch({ status: 'failed', progress: 100, error: code });
    }
  }
}

/** Préfixe de l'erreur d'une production qui a écarté des écrans non sûrs (suivi des codes d'écran). */
export const MOCKUP_UNSAFE_PREFIX = 'MOCKUP_UNSAFE:';

/**
 * Rend les écrans produits. Un écran dont le document ne passe pas le contrôle de sûreté est écarté
 * et signalé (`unsafe`, par code) sans empêcher les autres d'être enregistrés.
 */
export function renderMockupBatch(
  branding: MockupBranding,
  todo: MockupTarget[],
  produced: Map<string, { content: MockupScreenContent; aiCallId: string | null }>,
  check: (html: string) => string[] = mockupHtmlProblems,
): {
  rendered: {
    target: MockupTarget;
    made: { content: MockupScreenContent; aiCallId: string | null };
    html: string;
  }[];
  unsafe: string[];
} {
  const rendered: ReturnType<typeof renderMockupBatch>['rendered'] = [];
  const unsafe: string[] = [];
  for (const target of todo) {
    const made = produced.get(target.id);
    if (made === undefined) continue;
    const html = renderMockupHtml({ branding, screen: target.input, content: made.content });
    if (check(html).length > 0) unsafe.push(target.code);
    else rendered.push({ target, made, html });
  }
  return { rendered, unsafe };
}

/** Codes d'écran écartés par la dernière production (voir `MOCKUP_UNSAFE_PREFIX`). */
export function unsafeCodesOf(error: string | null | undefined): string[] {
  return error?.startsWith(MOCKUP_UNSAFE_PREFIX) === true
    ? error.slice(MOCKUP_UNSAFE_PREFIX.length).split(',').filter(Boolean)
    : [];
}

export function toDocument(row: MockupRow, label: string): MockupDocumentDto {
  return {
    screenId: row.screenId,
    code: row.screenCode,
    label,
    modelVersion: row.modelVersion,
    html: row.html,
  };
}
