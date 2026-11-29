import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@processia/config/env';
import {
  DOSSIER_PURPOSE,
  EXPORT_FORMATS,
  EXPORT_RUN_KIND,
  PRESIGNED_URL_TTL_SECONDS,
  REPORT_PURPOSE,
  SUBMISSION_PURPOSE,
  type DeliverablesPreviewDto,
  type ExportArtifactDto,
  type ExportFormat,
  type ExportsOverviewDto,
  type PresignedUrlDto,
  type StartExportResult,
} from '@processia/contracts';
import {
  analysisRuns,
  artifacts,
  clients,
  missions,
  modelVersions,
  notifications,
  sources,
  validationSubmissions,
  withMission,
  type Database,
  type MissionTx,
} from '@processia/db';
import {
  asIsDiagramModel,
  buildDossier,
  buildReport,
  EXPORT_FORMAT_META,
  renderDocx,
  renderFigureImages,
  renderPdf,
  renderXlsx,
  sha256Hex,
  type DiagramImage,
  type DossierInput,
  type ReportDecision,
} from '@processia/exports';
import { activeDecisions, deliverableView, type BusinessModel } from '@processia/model';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AuthError } from '../auth/errors.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { JOB_QUEUES, JobsService } from '../jobs/jobs.service.js';
import { ModelService } from '../model/model.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { updateRun } from '../sources/runs.js';
import { artifactKey, StorageService } from '../storage/storage.service.js';
import { loadDecisions } from '../validation/decisions.js';
import { reportVersions } from './versions.js';

const jobDataSchema = z.object({
  missionId: z.string().uuid(),
  runId: z.string().uuid(),
  userId: z.string().uuid(),
  format: z.enum(EXPORT_FORMATS),
  modelVersion: z.number().int().nonnegative(),
  /** Export joint à une soumission : version figée, artefact lié à la soumission (WP-16). */
  submissionId: z.string().uuid().optional(),
  /** Rapport de mission (WP-24) : versions figées de l'AS-IS validé et du TO-BE. */
  report: z
    .object({
      asIsVersion: z.number().int().positive(),
      toBeVersion: z.number().int().positive(),
      closed: z.boolean(),
    })
    .optional(),
});
export type ExportJobData = z.infer<typeof jobDataSchema>;

/** Radical du nom de fichier : le nom de la mission, sans accents ni ponctuation. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug === '' ? 'mission' : slug;
}

/** `dossier-analyse-<mission>-v<version>.<extension>` */
export function exportFilename(missionName: string, version: number, format: ExportFormat): string {
  return `dossier-analyse-${slugify(missionName)}-v${version}.${EXPORT_FORMAT_META[format].extension}`;
}

/** `rapport-mission-<mission>-v<version du TO-BE>.<extension>` */
export function reportFilename(missionName: string, version: number, format: ExportFormat): string {
  return `rapport-mission-${slugify(missionName)}-v${version}.${EXPORT_FORMAT_META[format].extension}`;
}

type ArtifactRow = typeof artifacts.$inferSelect;

export function toExportDto(row: ArtifactRow): ExportArtifactDto {
  return {
    id: row.id,
    format: row.kind as ExportFormat,
    modelVersion: row.modelVersion ?? 0,
    sha256: row.sha256,
    filename: row.storageKey.split('/').at(-1) ?? row.storageKey,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}

/**
 * Livrables de l'étape 1 et exports du dossier d'analyse (WP-15, spécification 6.4). Les contenus
 * passent toujours par `deliverableView` (via `buildDossier`) : aucune hypothèse. Un export est
 * une tâche du worker (`export.create`) qui écrit l'artefact dans S3 et le lie à la version du
 * modèle, avec son empreinte sha256.
 */
@Injectable()
export class ExportsService implements OnModuleInit {
  private readonly logger = new Logger(ExportsService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  onModuleInit(): void {
    this.jobs.addConsumer(JOB_QUEUES.exportCreate, (data) => this.process(data));
  }

  // ------------------------------------------------------------------ entrées du dossier

  /** Mission, client et sources : le contexte commun du dossier et du rapport. */
  private async loadContext(
    tx: MissionTx,
    missionId: string,
    target: number,
  ): Promise<{
    mission: { name: string; clientName: string };
    sources: DossierInput['sources'];
    producedAt: string;
  }> {
    const [mission] = await tx
      .select({ name: missions.name, createdAt: missions.createdAt, clientName: clients.name })
      .from(missions)
      .innerJoin(clients, eq(clients.id, missions.clientId))
      .where(eq(missions.id, missionId))
      .limit(1);
    if (mission === undefined) throw new AuthError('NOT_FOUND');
    const [row] = await tx
      .select({ createdAt: modelVersions.createdAt })
      .from(modelVersions)
      .where(and(eq(modelVersions.missionId, missionId), eq(modelVersions.version, target)))
      .limit(1);
    const rows = await tx.select().from(sources).orderBy(asc(sources.createdAt), asc(sources.id));
    return {
      mission: { name: mission.name, clientName: mission.clientName },
      sources: rows.map((s) => ({
        id: s.id,
        kind: s.kind as 'free_text' | 'answer' | 'document',
        title: s.title,
        revision: s.revision,
      })),
      // Version 0 (modèle vide) : la date de création de la mission.
      producedAt: (row?.createdAt ?? mission.createdAt).toISOString(),
    };
  }

  /** Modèle d'une version (tête par défaut), sources et mission : tout ce que `buildDossier` consomme. */
  private async loadInput(
    tx: MissionTx,
    missionId: string,
    version: number | undefined,
  ): Promise<{ input: DossierInput; version: number; missionName: string }> {
    const { version: target, model } = await this.models.getModel(tx, missionId, version);
    const context = await this.loadContext(tx, missionId, target);
    return {
      version: target,
      missionName: context.mission.name,
      input: { model, ...context },
    };
  }

  // ------------------------------------------------------------------ rapport de mission (WP-24)

  /** Ce que le rapport projettera aujourd'hui : versions et compteurs, pour la page « Exports ». */
  async overview(tx: MissionTx, missionId: string): Promise<ExportsOverviewDto> {
    const versions = await reportVersions(tx, missionId);
    const headVersion = await this.models.headVersion(tx, missionId);
    const source = versions.toBe ?? headVersion;
    let optimisationCount = 0;
    let findingCount = 0;
    if (source > 0) {
      const { model } = await this.models.getModel(tx, missionId, source);
      const view = deliverableView(model);
      optimisationCount = Object.values(view.elements).filter(
        (e) => e.kind === 'optimisation',
      ).length;
      findingCount = Object.values(view.elements).filter((e) => e.kind === 'finding').length;
    }
    return {
      asIsVersion: versions.asIs,
      headVersion,
      toBeVersion: versions.toBe,
      optimisationCount,
      findingCount,
    };
  }

  /**
   * Fige les versions du rapport et met la tâche en file. L'AS-IS est la version de la soumission
   * `as_is` validée ; le TO-BE est la version recomposée à la clôture, sinon la tête (la validation
   * du TO-BE n'est alors pas close : le rapport le dit). Sans AS-IS validé : `PHASE_LOCKED`.
   */
  async startReport(
    ctx: MissionContext,
    userId: string,
    format: ExportFormat,
  ): Promise<StartExportResult> {
    const frozen = await ctx.run(async (tx) => {
      const versions = await reportVersions(tx, ctx.missionId);
      if (versions.asIs === null) throw new AuthError('PHASE_LOCKED');
      const head = await this.models.headVersion(tx, ctx.missionId);
      return {
        asIsVersion: versions.asIs,
        toBeVersion: versions.toBe ?? head,
        closed: versions.toBe !== null,
      };
    });
    return this.start(ctx, userId, format, undefined, frozen);
  }

  /** Aperçu HTML des 4 livrables : le même document que celui des exports. */
  async preview(
    tx: MissionTx,
    missionId: string,
    version?: number,
  ): Promise<DeliverablesPreviewDto> {
    const loaded = await this.loadInput(tx, missionId, version);
    return { version: loaded.version, document: buildDossier(loaded.input) };
  }

  // ------------------------------------------------------------------ artefacts

  async list(tx: MissionTx): Promise<ExportArtifactDto[]> {
    const rows = await tx
      .select()
      .from(artifacts)
      .where(eq(artifacts.purpose, DOSSIER_PURPOSE))
      .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
    return rows.map(toExportDto);
  }

  /** Fichiers du rapport de mission (finalité `mission_report`), du plus récent au plus ancien. */
  async listReports(tx: MissionTx): Promise<ExportArtifactDto[]> {
    const rows = await tx
      .select()
      .from(artifacts)
      .where(eq(artifacts.purpose, REPORT_PURPOSE))
      .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
    return rows.map(toExportDto);
  }

  async downloadUrl(tx: MissionTx, artifactId: string): Promise<PresignedUrlDto> {
    const [row] = await tx.select().from(artifacts).where(eq(artifacts.id, artifactId)).limit(1);
    if (row === undefined) throw new AuthError('NOT_FOUND');
    const dto = toExportDto(row);
    return {
      url: await this.storage.presignArtifactDownload(
        row.storageKey,
        dto.filename,
        EXPORT_FORMAT_META[dto.format].mime,
      ),
      expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
      filename: dto.filename,
    };
  }

  // ------------------------------------------------------------------ lancement

  /** Fige la version de tête et met la tâche en file ; suivi par `run.progress` (kind `export`). */
  async start(
    ctx: MissionContext,
    userId: string,
    format: ExportFormat,
    /** Export d'une version figée jointe à une soumission (WP-16), au lieu de la tête. */
    frozen?: { submissionId: string; modelVersion: number },
    /** Rapport de mission : versions de l'AS-IS validé et du TO-BE (WP-24). */
    report?: { asIsVersion: number; toBeVersion: number; closed: boolean },
  ): Promise<StartExportResult> {
    const created = await ctx.run(async (tx) => {
      const modelVersion =
        report?.toBeVersion ??
        frozen?.modelVersion ??
        (await this.models.headVersion(tx, ctx.missionId));
      const [run] = await tx
        .insert(analysisRuns)
        .values({
          missionId: ctx.missionId,
          kind: EXPORT_RUN_KIND,
          status: 'queued',
          progress: 0,
          startedBy: userId,
        })
        .returning();
      if (run === undefined) throw new Error('Insertion de l’exécution impossible.');
      await updateRun(tx, ctx.missionId, run.id, null, {});
      return { runId: run.id, modelVersion };
    });
    const data: ExportJobData = {
      missionId: ctx.missionId,
      runId: created.runId,
      userId,
      format,
      modelVersion: created.modelVersion,
      ...(frozen === undefined ? {} : { submissionId: frozen.submissionId }),
      ...(report === undefined ? {} : { report }),
    };
    try {
      const jobId = await this.jobs.send(JOB_QUEUES.exportCreate, data);
      await withMission(this.db, ctx.missionId, (tx) =>
        updateRun(tx, ctx.missionId, created.runId, null, { jobId }),
      );
    } catch (error) {
      await withMission(this.db, ctx.missionId, (tx) =>
        updateRun(tx, ctx.missionId, created.runId, null, {
          status: 'failed',
          error: 'JOB_ENQUEUE_FAILED',
        }),
      );
      throw error;
    }
    return created;
  }

  // ------------------------------------------------------------------ traitement (worker)

  async process(raw: unknown): Promise<void> {
    const data = jobDataSchema.parse(raw);
    const { missionId, runId } = data;
    const progress = (value: number): Promise<unknown> =>
      withMission(this.db, missionId, (tx) =>
        updateRun(tx, missionId, runId, null, { status: 'running', progress: value }),
      );
    try {
      await progress(5);
      const produced =
        data.report === undefined
          ? await this.produceDossier(data, progress)
          : await this.produceReport(data, data.report, progress);
      const { bytes, version, filename } = produced;
      await progress(80);
      const artifactId = randomUUID();
      const storageKey = artifactKey(missionId, artifactId, filename);
      await this.storage.putArtifact(storageKey, bytes, EXPORT_FORMAT_META[data.format].mime);
      await withMission(this.db, missionId, async (tx) => {
        await tx.insert(artifacts).values({
          id: artifactId,
          missionId,
          kind: data.format,
          purpose:
            data.report !== undefined
              ? REPORT_PURPOSE
              : data.submissionId === undefined
                ? DOSSIER_PURPOSE
                : SUBMISSION_PURPOSE,
          modelVersion: version,
          storageKey,
          sha256: sha256Hex(bytes),
          createdBy: data.userId,
        });
        if (data.submissionId !== undefined) {
          // Ajout atomique : trois exports d'une même soumission peuvent finir en même temps.
          await tx
            .update(validationSubmissions)
            .set({
              artifactIds: sql`${validationSubmissions.artifactIds} || ${JSON.stringify([artifactId])}::jsonb`,
            })
            .where(eq(validationSubmissions.id, data.submissionId));
        }
        await updateRun(tx, missionId, runId, null, {
          status: 'succeeded',
          progress: 100,
          resultVersion: version,
        });
        if (data.submissionId === undefined) {
          await tx.insert(notifications).values({
            userId: data.userId,
            missionId,
            kind: 'export.done',
            payload: { runId, artifactId, format: data.format, version },
          });
        }
      });
    } catch (error) {
      this.logger.error(`Export ${data.format} ${runId} en échec : ${(error as Error).message}`);
      const message = (error as Error).message.slice(0, 500);
      await withMission(this.db, missionId, async (tx) => {
        await updateRun(tx, missionId, runId, null, {
          status: 'failed',
          progress: 100,
          error: message,
        });
        await tx.insert(notifications).values({
          userId: data.userId,
          missionId,
          kind: 'export.failed',
          payload: { runId, format: data.format, error: message.slice(0, 200) },
        });
      });
    }
  }

  private async produceDossier(
    data: ExportJobData,
    progress: (value: number) => Promise<unknown>,
  ): Promise<{ bytes: Uint8Array; version: number; filename: string }> {
    const loaded = await withMission(this.db, data.missionId, (tx) =>
      this.loadInput(tx, data.missionId, data.modelVersion),
    );
    const doc = buildDossier(loaded.input);
    await progress(30);
    const bytes = await this.render(data.format, doc, loaded.input.producedAt);
    return {
      bytes,
      version: loaded.version,
      filename: exportFilename(loaded.missionName, loaded.version, data.format),
    };
  }

  /**
   * Rapport de mission : AS-IS validé, diagnostic et TO-BE aux versions figées au lancement. Les
   * images des diagrammes (`bpmn-js` puis `resvg`) ne sont produites que pour Word et PDF. Les
   * diagrammes de l'AS-IS reprennent la disposition de la version du TO-BE : ce que voit le consultant.
   */
  private async produceReport(
    data: ExportJobData,
    report: NonNullable<ExportJobData['report']>,
    progress: (value: number) => Promise<unknown>,
  ): Promise<{ bytes: Uint8Array; version: number; filename: string }> {
    const { missionId } = data;
    const loaded = await withMission(this.db, missionId, async (tx) => {
      const asIs = await this.models.getModel(tx, missionId, report.asIsVersion);
      const toBe = await this.models.getModel(tx, missionId, report.toBeVersion);
      const context = await this.loadContext(tx, missionId, report.toBeVersion);
      const decisions = report.closed
        ? undefined
        : new Map<string, ReportDecision>(
            [...activeDecisions(await loadDecisions(tx)).entries()].map(([id, d]) => [
              id,
              {
                value: d.value,
                cause: d.cause,
                cascadeFrom: d.cascadeFrom,
                comment: d.comment,
                at: d.at,
              },
            ]),
          );
      return { asIs: asIs.model, toBe: toBe.model, context, decisions };
    });
    const result = buildReport({
      asIs: loaded.asIs,
      toBe: loaded.toBe,
      toBeClosed: report.closed,
      decisions: loaded.decisions,
      sources: loaded.context.sources,
      mission: loaded.context.mission,
      producedAt: loaded.context.producedAt,
    });
    await progress(20);
    let images: Map<string, DiagramImage> | undefined;
    if (data.format !== 'xlsx') {
      const drawn: BusinessModel = {
        ...asIsDiagramModel(loaded.asIs),
        layout: loaded.toBe.layout,
      };
      images = await renderFigureImages(drawn, result.figures, {
        executablePath: this.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      });
    }
    await progress(60);
    const { producedAt } = loaded.context;
    let bytes: Uint8Array;
    switch (data.format) {
      case 'docx':
        bytes = await renderDocx(result.document, producedAt, { images });
        break;
      case 'xlsx':
        bytes = await renderXlsx(result.document, producedAt, { tables: result.sheets });
        break;
      case 'pdf':
        bytes = await renderPdf(result.document, {
          executablePath: this.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
          images,
        });
        break;
    }
    return {
      bytes,
      version: report.toBeVersion,
      filename: reportFilename(loaded.context.mission.name, report.toBeVersion, data.format),
    };
  }

  private render(
    format: ExportFormat,
    doc: ReturnType<typeof buildDossier>,
    producedAt: string,
  ): Promise<Uint8Array> {
    switch (format) {
      case 'docx':
        return renderDocx(doc, producedAt);
      case 'xlsx':
        return renderXlsx(doc, producedAt);
      case 'pdf':
        return renderPdf(doc, { executablePath: this.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    }
  }
}
