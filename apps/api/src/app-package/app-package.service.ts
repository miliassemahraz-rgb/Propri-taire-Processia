import { createHash, createPublicKey } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  BuildError,
  ImagesError,
  SignatureError,
  TarError,
  assemblePackage,
  packageImageUnique,
  buildToolArchive,
  keyIdOf,
  loadPrivateKey,
  publicKeyPemOf,
  realExec,
  TarWriter,
  type SourceFile,
  type VersionPlan,
} from '@processia/apppack';
import {
  DocumentationError,
  generateDocumentation,
  type Documentation,
  type DocumentationSummary,
} from '@processia/appgen';
import { AiError, docsPipeline, type FakeScenario } from '@processia/ai';
import type { Env } from '@processia/config/env';
import {
  PRESIGNED_URL_TTL_SECONDS,
  type AppDocumentationDownloadDto,
  type AppPackageDownloadDto,
  type AppPackageDto,
  type AppPackageErrorCodeDto,
  type AppPackageStatusDto,
  type AppPackageTrustDto,
  type AppPackagesOverviewDto,
} from '@processia/contracts';
import {
  appGenerations,
  appPackages,
  appVersionPlans,
  withMission,
  type Database,
  type MissionTx,
} from '@processia/db';
import {
  MigrationMapSchema,
  VERSION_COLUMN,
  generateMigrationScript,
  mockupBranding,
  versionPlanShape,
  type AppModel,
} from '@processia/model';
import { PILOT_DOCS_SCENARIOS } from '@processia/test-fixtures';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AiProviderRegistry } from '../ai/ai-provider.registry.js';
import { AiService } from '../ai/ai.service.js';
import { readCaptures, scanCaptures } from '../app-docs/captures.js';
import { AppModelService } from '../application/app-model.service.js';
import { AuthError } from '../auth/errors.js';
import { AuditService, CLOCK, type Clock } from '../auth/services.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { GenerationService } from '../generation/generation.service.js';
import { migrationSources, parallelSafe } from '../app-versions/schema-scan.js';
import { readRevisionFiles } from '../app-versions/source.js';
import { APP_JOB_EXPIRY_SECONDS, JOB_QUEUES, JobsService } from '../jobs/jobs.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { StorageService } from '../storage/storage.service.js';

type PackageRow = typeof appPackages.$inferSelect;

const jobDataSchema = z.object({ missionId: z.string().uuid(), packageId: z.string().uuid() });

const slugify = (name: string): string => {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug.length === 0 ? 'application' : slug;
};

export function packageFilename(slug: string, version: string): string {
  return `${slug}-${version}.tar`;
}

/** Version du paquet : version du modèle, puis rang de reconstruction du même modèle (`x.y.0`). */
export function packageVersion(modelVersion: number, existingForModel: number): string {
  return `${String(modelVersion)}.${String(existingForModel)}.0`;
}

/** Colonne `documentation` : le résumé, et de quoi reconnaître des captures nouvelles. */
type StoredDocumentation = DocumentationSummary & {
  /** `<rôle>/<écran>` que la documentation de ce code peut montrer. */
  captureSlots?: string[];
  /** Empreinte de chaque image incluse, par `<rôle>/<écran>`. */
  captureFiles?: Record<string, string>;
};

function documentationDto(row: PackageRow): DocumentationSummary | null {
  const stored = row.documentation as StoredDocumentation | null;
  if (stored === null) return null;
  const { guides, screens, screensMissing, captures, apiRoutes } = stored;
  return { guides, screens, screensMissing, captures, apiRoutes };
}

/**
 * Une image attendue est-elle arrivée ou a-t-elle été remplacée depuis ce paquet ? Seules comptent
 * celles que la documentation peut montrer ; une image retirée ne rouvre pas la construction.
 */
export function hasNewCaptures(row: PackageRow, scan: ReadonlyMap<string, string>): boolean {
  const stored = row.documentation as StoredDocumentation | null;
  if (stored?.captureSlots === undefined) return scan.size > 0;
  return stored.captureSlots.some((slot) => {
    const found = scan.get(slot);
    return found !== undefined && found !== stored.captureFiles?.[slot];
  });
}

export function toPackageDto(row: PackageRow): AppPackageDto {
  return {
    id: row.id,
    version: row.version,
    modelVersion: row.modelVersion,
    revision: row.revision.slice(0, 12),
    status: row.status as AppPackageStatusDto,
    imagesIncluded: row.imagesIncluded,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    signerKeyId: row.signerKeyId,
    errorCode: row.errorCode as AppPackageErrorCodeDto | null,
    documentation: documentationDto(row),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

/** Code d'échec stable d'une erreur de construction : jamais de message (aucun contenu, aucune clé). */
export function errorCodeOf(error: unknown): AppPackageErrorCodeDto {
  if (error instanceof BuildError) {
    if (error.code === 'SECRET_REFUSED') return 'SECRET_REFUSED';
    return error.message.includes('PARALLEL_UNSAFE_SCHEMA') ? 'PARALLEL_UNSAFE_SCHEMA' : 'INTERNAL';
  }
  if (error instanceof ImagesError) return error.code;
  if (error instanceof DocumentationError) return 'DOCUMENTATION_INVALID';
  // Fournisseur, budget ou réponse de l'IA : la prose des guides n'a pas pu être rédigée.
  if (error instanceof AiError) return 'DOCUMENTATION_AI_FAILED';
  if (error instanceof SignatureError) return 'SIGNING_FAILED';
  if (error instanceof TarError) return 'SOURCE_UNAVAILABLE';
  return 'INTERNAL';
}

async function writeTree(dir: string, files: SourceFile[]): Promise<void> {
  for (const file of files) {
    const target = join(dir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.data, { mode: file.executable === true ? 0o755 : 0o644 });
  }
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Paquet signé de l'application générée (WP-38, ADR 0054). L'API crée la ligne et pose le job ;
 * le worker lit le code approuvé dans le dépôt de la mission, assemble et signe le paquet
 * (`@processia/apppack`), l'écrit dans S3, puis marque la ligne prête. La clé privée vient de
 * `APP_PACKAGE_SIGNING_KEY` : elle n'est ni stockée, ni journalisée, ni renvoyée.
 */
@Injectable()
export class AppPackageService implements OnModuleInit {
  private readonly logger = new Logger(AppPackageService.name);
  /** Clé publique et empreinte, dérivées une fois ; `null` : clé absente ou illisible. */
  private readonly signer: { keyId: string; publicKeyPem: string } | null;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(GenerationService) private readonly generation: GenerationService,
    @Inject(AppModelService) private readonly apps: AppModelService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(AiProviderRegistry) private readonly registry: AiProviderRegistry,
  ) {
    this.signer = this.deriveSigner();
  }

  onModuleInit(): void {
    for (const [pipeline, scenario] of Object.entries(PILOT_DOCS_SCENARIOS)) {
      this.registry.registerFakeScenario(pipeline, scenario as FakeScenario);
    }
    this.jobs.addConsumer(JOB_QUEUES.appPackage, (data) => this.process(data));
  }

  private deriveSigner(): { keyId: string; publicKeyPem: string } | null {
    if (this.env.APP_PACKAGE_SIGNING_KEY === undefined) return null;
    try {
      const privateKey = loadPrivateKey(this.env.APP_PACKAGE_SIGNING_KEY);
      return {
        keyId: keyIdOf(createPublicKey(privateKey)),
        publicKeyPem: publicKeyPemOf(privateKey),
      };
    } catch {
      // Jamais la valeur : seulement le fait que la clé est inutilisable.
      this.logger.error(
        'APP_PACKAGE_SIGNING_KEY est illisible : construction de paquets désactivée.',
      );
      return null;
    }
  }

  // ------------------------------------------------------------------ lecture

  /**
   * Reprise : une ligne `building` plus ancienne que l'expiration du job (crash du worker,
   * redéploiement, job expiré) ne sera jamais terminée : elle passe à `failed`
   * (`BUILD_ABANDONED`), sans quoi chaque création répondrait `PACKAGE_BUILDING`.
   */
  private async expireAbandoned(tx: MissionTx): Promise<void> {
    const now = this.clock.now();
    const limit = new Date(now.getTime() - (APP_JOB_EXPIRY_SECONDS + 300) * 1000);
    await tx
      .update(appPackages)
      .set({ status: 'failed', errorCode: 'BUILD_ABANDONED', completedAt: now })
      .where(and(eq(appPackages.status, 'building'), lt(appPackages.createdAt, limit)));
  }

  async overview(ctx: MissionContext): Promise<AppPackagesOverviewDto> {
    return ctx.run(async (tx) => {
      await this.expireAbandoned(tx);
      const latest = await this.generation.latestForRecette(tx);
      const rows = await tx
        .select()
        .from(appPackages)
        .orderBy(desc(appPackages.createdAt), desc(appPackages.id));
      return {
        signingConfigured: this.signer !== null,
        signerKeyId: this.signer?.keyId ?? null,
        imagesMode: this.env.APP_PACKAGE_IMAGES,
        gate: latest?.gate ?? { allowed: false, reason: 'NOT_COMPLETED', revision: null },
        packages: rows.map(toPackageDto),
      };
    });
  }

  async get(ctx: MissionContext, packageId: string): Promise<AppPackageDto> {
    return ctx.run(async (tx) => toPackageDto(await this.load(tx, packageId)));
  }

  private async load(tx: MissionTx, packageId: string): Promise<PackageRow> {
    const [row] = await tx.select().from(appPackages).where(eq(appPackages.id, packageId));
    if (row === undefined) throw new AuthError('NOT_FOUND');
    return row;
  }

  /** Ancre de confiance : clé publique et empreinte (aucun secret). */
  trust(): AppPackageTrustDto {
    if (this.signer === null) {
      throw new AuthError('CONFLICT', { reason: 'SIGNING_KEY_MISSING' });
    }
    return {
      algorithm: 'ed25519',
      keyId: this.signer.keyId,
      publicKeyPem: this.signer.publicKeyPem,
    };
  }

  /** Archive de l'outil `processia-app` (premier téléchargement) avec la clé publique de la plateforme. */
  async toolArchive(): Promise<{ data: Buffer; filename: string; sha256: string }> {
    const trust = this.trust();
    const dir = await mkdtemp(join(this.workRoot(), 'tool-'));
    try {
      const file = join(dir, 'processia-app.tar');
      await buildToolArchive({
        outFile: file,
        publicKeyPem: trust.publicKeyPem,
        createdAt: this.clock.now(),
      });
      const data = await readFile(file);
      return {
        data,
        filename: 'processia-app-outil.tar',
        sha256: createHash('sha256').update(data).digest('hex'),
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async download(
    ctx: MissionContext,
    userId: string,
    packageId: string,
  ): Promise<AppPackageDownloadDto> {
    const row = await ctx.run((tx) => this.load(tx, packageId));
    if (
      row.status !== 'ready' ||
      row.storageKey === null ||
      row.sha256 === null ||
      row.sizeBytes === null
    ) {
      throw new AuthError('CONFLICT', { reason: 'PACKAGE_NOT_READY' });
    }
    const filename = row.storageKey.split('/').pop() ?? `application-${row.version}.tar`;
    const url = await this.storage.presignArtifactDownload(
      row.storageKey,
      filename,
      'application/x-tar',
    );
    await this.audit.record({
      actorId: userId,
      action: 'app_package.downloaded',
      target: ctx.missionId,
      payload: { packageId: row.id, version: row.version },
    });
    return {
      url,
      expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
      filename,
      sha256: row.sha256,
      sizeBytes: row.sizeBytes,
    };
  }

  // ------------------------------------------------------------------ création

  private async lockPackages(tx: MissionTx, missionId: string): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${missionId}:package`}, 0))`,
    );
  }

  /** Crée la ligne (`building`) et pose le job : le code doit être approuvé (ADR 0050). */
  async create(ctx: MissionContext, userId: string): Promise<AppPackageDto> {
    if (this.signer === null) throw new AuthError('CONFLICT', { reason: 'SIGNING_KEY_MISSING' });
    const row = await ctx.run(async (tx) => {
      await this.lockPackages(tx, ctx.missionId);
      await this.expireAbandoned(tx);
      const latest = await this.generation.latestForRecette(tx);
      if (latest === null || !latest.gate.allowed || latest.gate.revision === null) {
        throw new AuthError('CONFLICT', {
          reason: 'PACKAGE_NOT_ALLOWED',
          blocker: latest?.gate.reason ?? 'NO_GENERATION',
        });
      }
      const rows = await tx.select().from(appPackages).orderBy(desc(appPackages.createdAt));
      if (rows.some((r) => r.status === 'building')) {
        throw new AuthError('CONFLICT', { reason: 'PACKAGE_BUILDING' });
      }
      const revision = latest.gate.revision;
      // Même code, même modèle : rien à reconstruire, sauf si des captures d'écran sont arrivées ou
      // ont changé depuis le dernier paquet prêt (inventaire sans lire les images : verrou tenu).
      const [last] = rows.filter(
        (r) =>
          r.status === 'ready' && r.revision === revision && r.modelVersion === latest.modelVersion,
      );
      if (
        last !== undefined &&
        !hasNewCaptures(
          last,
          await scanCaptures(this.env.APP_DOCS_CAPTURES_DIR, ctx.missionId, revision),
        )
      ) {
        throw new AuthError('CONFLICT', { reason: 'PACKAGE_UP_TO_DATE' });
      }
      // Un modèle plus récent que celui d'un paquet déjà prêt exige un plan de version validé :
      // sans lui, les dossiers en cours de la version N n'auraient aucun état d'arrivée (WP-39).
      if (rows.some((r) => r.status === 'ready' && r.modelVersion < latest.modelVersion)) {
        const [plan] = await tx
          .select({
            status: appVersionPlans.status,
            targetRevision: appVersionPlans.targetRevision,
          })
          .from(appVersionPlans)
          .where(eq(appVersionPlans.toModelVersion, latest.modelVersion));
        // Validé pour la révision approuvée courante, pas pour une révision antérieure.
        if (plan?.status !== 'validated' || plan.targetRevision !== revision) {
          throw new AuthError('CONFLICT', { reason: 'VERSION_PLAN_REQUIRED' });
        }
      }
      const sameModel = rows.filter((r) => r.modelVersion === latest.modelVersion).length;
      const [created] = await tx
        .insert(appPackages)
        .values({
          missionId: ctx.missionId,
          generationId: latest.id,
          version: packageVersion(latest.modelVersion, sameModel),
          modelVersion: latest.modelVersion,
          revision,
          imagesIncluded: this.env.APP_PACKAGE_IMAGES === 'build',
          createdBy: userId,
        })
        .returning();
      if (created === undefined) throw new Error('Paquet non créé.');
      return created;
    });
    await this.audit.record({
      actorId: userId,
      action: 'app_package.requested',
      target: ctx.missionId,
      payload: { packageId: row.id, version: row.version },
    });
    try {
      await this.jobs.send(JOB_QUEUES.appPackage, { missionId: ctx.missionId, packageId: row.id });
    } catch (error) {
      await this.fail(ctx.missionId, row.id, 'INTERNAL');
      throw error;
    }
    return toPackageDto(row);
  }

  // ------------------------------------------------------------------ construction (worker)

  private workRoot(): string {
    return this.env.APP_PACKAGE_WORK_DIR ?? tmpdir();
  }

  private async fail(
    missionId: string,
    packageId: string,
    code: AppPackageErrorCodeDto,
  ): Promise<void> {
    await withMission(this.db, missionId, (tx) =>
      tx
        .update(appPackages)
        .set({ status: 'failed', errorCode: code, completedAt: this.clock.now() })
        .where(eq(appPackages.id, packageId)),
    );
  }

  /**
   * Plan de version embarqué dans le paquet (WP-39, ADR 0056) : correspondance validée par le
   * consultant, script régénéré avec les vraies versions du paquet, et, si un circuit finit sur
   * l'ancienne version, le code de la version N pour que le paquet contienne les deux applications.
   * `null` : première version, ou aucun paquet d'un modèle plus ancien.
   */
  private async versionPlanFor(
    missionId: string,
    row: PackageRow,
    nextFiles: SourceFile[],
  ): Promise<{
    plan: VersionPlan;
    script: string | null;
    legacy?: { sourceFiles: SourceFile[] };
  } | null> {
    const found = await withMission(this.db, missionId, async (tx) => {
      const [plan] = await tx
        .select()
        .from(appVersionPlans)
        .where(eq(appVersionPlans.toModelVersion, row.modelVersion));
      if (plan === undefined) return null;
      const [from] = await tx
        .select()
        .from(appPackages)
        .where(eq(appPackages.id, plan.fromPackageId));
      const [fromGen] =
        from === undefined
          ? []
          : await tx.select().from(appGenerations).where(eq(appGenerations.id, from.generationId));
      return { plan, from, fromGen };
    });
    if (found === null) return null;
    const { plan, from, fromGen } = found;
    if (
      plan.status !== 'validated' ||
      plan.targetRevision !== row.revision ||
      from === undefined ||
      fromGen === undefined
    ) {
      throw new BuildError('INPUT_INVALID', 'plan de version absent ou non validé');
    }
    const map = MigrationMapSchema.parse(plan.map);
    const shape = versionPlanShape(map);
    const script = generateMigrationScript(map, {
      fromVersion: from.version,
      toVersion: row.version,
    });
    const versionPlan: VersionPlan = {
      schema: 1,
      mode: shape.mode,
      from: from.version,
      to: row.version,
      fromModel: map.fromModelVersion,
      toModel: map.toModelVersion,
      script: {
        path: 'migration/migrate.sql',
        sha256: createHash('sha256').update(script).digest('hex'),
      },
      registry: { versionColumn: VERSION_COLUMN, tables: shape.registryTables },
      workflows: map.workflows.map((w) => ({
        key: w.workflowKey,
        table: w.table,
        decision: w.decision,
      })),
    };
    if (shape.mode === 'migration') return { plan: versionPlan, script };
    const legacyFiles = await readRevisionFiles(
      this.storage,
      this.env,
      missionId,
      fromGen.branch,
      from.revision,
    );
    // Les deux versions partagent la base : N+1 ne doit rien enlever ni renommer (ADR 0057).
    if (!parallelSafe(migrationSources(legacyFiles), migrationSources(nextFiles)).safe) {
      throw new BuildError('INPUT_INVALID', 'PARALLEL_UNSAFE_SCHEMA');
    }
    return { plan: versionPlan, script, legacy: { sourceFiles: legacyFiles } };
  }

  /**
   * Documentation de l'application (WP-40, ADR 0058) : projection du modèle et du code approuvé,
   * prose du pipeline `docs` (journal et budget du client), captures déposées pour cette révision,
   * vérification avant inclusion. Rien n'est écrit dans le modèle.
   */
  private async documentationFor(
    row: PackageRow,
    model: AppModel,
    appName: string,
    sourceFiles: SourceFile[],
  ): Promise<{ documentation: Documentation; stored: StoredDocumentation }> {
    const captures = await readCaptures(
      this.env.APP_DOCS_CAPTURES_DIR,
      row.missionId,
      row.revision,
    );
    const documentation = await generateDocumentation({
      model,
      appName,
      version: row.version,
      revision: row.revision,
      files: new Map(
        sourceFiles
          .filter((file) => /\.tsx?$/.test(file.path))
          .map((file) => [file.path, file.data.toString('utf8')]),
      ),
      captures: new Map([...captures].map(([slot, capture]) => [slot, capture.data])),
      writeProse: async (input) => {
        const run = await this.ai.run(docsPipeline, input, {
          missionId: row.missionId,
          userId: row.createdBy,
        });
        return run.output;
      },
    });
    const captureFiles = Object.fromEntries(
      documentation.captureSlots.flatMap((slot) => {
        const capture = captures.get(slot);
        return capture === undefined ? [] : [[slot, capture.fingerprint]];
      }),
    );
    return {
      documentation,
      stored: {
        ...documentation.summary,
        captureSlots: documentation.captureSlots,
        captureFiles,
      },
    };
  }

  private async writeDocumentationArchive(file: string, documentation: Documentation) {
    const writer = await TarWriter.create(file, Math.floor(this.clock.now().getTime() / 1000));
    try {
      for (const entry of documentation.files) {
        await writer.addBuffer(`docs/${entry.path}`, entry.data);
      }
      await writer.finish();
    } catch (error) {
      await writer.abort();
      throw error;
    }
  }

  /** URL présignée de la documentation d'un paquet prêt. */
  async documentation(
    ctx: MissionContext,
    userId: string,
    packageId: string,
  ): Promise<AppDocumentationDownloadDto> {
    const row = await ctx.run((tx) => this.load(tx, packageId));
    if (row.status !== 'ready' || row.documentationKey === null) {
      throw new AuthError('CONFLICT', { reason: 'DOCUMENTATION_NOT_AVAILABLE' });
    }
    const filename = row.documentationKey.split('/').pop() ?? 'documentation.tar';
    const url = await this.storage.presignArtifactDownload(
      row.documentationKey,
      filename,
      'application/x-tar',
    );
    await this.audit.record({
      actorId: userId,
      action: 'app_documentation.downloaded',
      target: ctx.missionId,
      payload: { packageId: row.id, version: row.version },
    });
    return { url, expiresInSeconds: PRESIGNED_URL_TTL_SECONDS, filename };
  }

  /** Consommateur de `app.package` : assemble, signe, envoie, marque prêt. */
  async process(data: unknown): Promise<void> {
    const { missionId, packageId } = jobDataSchema.parse(data);
    const row = await withMission(this.db, missionId, async (tx) => {
      const [found] = await tx.select().from(appPackages).where(eq(appPackages.id, packageId));
      return found;
    });
    if (row === undefined || row.status !== 'building') {
      this.logger.warn(`Paquet ${packageId} ignoré : état ${row?.status ?? 'absent'}.`);
      return;
    }
    const key = this.env.APP_PACKAGE_SIGNING_KEY;
    if (key === undefined || this.signer === null) {
      await this.fail(missionId, packageId, 'SIGNING_FAILED');
      return;
    }
    const work = await mkdtemp(join(this.workRoot(), 'app-package-'));
    try {
      const { generation, appModel } = await withMission(this.db, missionId, async (tx) => {
        const [gen] = await tx
          .select()
          .from(appGenerations)
          .where(eq(appGenerations.id, row.generationId));
        const model = await this.apps.loadModel(tx, missionId, row.modelVersion);
        return { generation: gen, appModel: model };
      });
      const appName = mockupBranding(appModel).appName;
      if (generation === undefined) throw new TarError('TAR_TRUNCATED', 'génération absente');

      const sourceFiles: SourceFile[] = await readRevisionFiles(
        this.storage,
        this.env,
        missionId,
        generation.branch,
        row.revision,
      );
      const versioned = await this.versionPlanFor(missionId, row, sourceFiles);
      const { documentation, stored } = await this.documentationFor(
        row,
        appModel,
        appName,
        sourceFiles,
      );

      const slug = slugify(appName);
      const outFile = join(work, packageFilename(slug, row.version));
      const buildImages = this.env.APP_PACKAGE_IMAGES === 'build';
      if (buildImages) {
        await writeTree(join(work, 'source'), sourceFiles);
        if (versioned?.legacy !== undefined) {
          await writeTree(join(work, 'legacy-source'), versioned.legacy.sourceFiles);
        }
      }
      const manifest = await assemblePackage({
        outFile,
        privateKeyPem: key,
        app: { slug, name: appName, version: row.version },
        model: { version: row.modelVersion, revision: row.revision.slice(0, 12) },
        createdAt: this.clock.now(),
        sourceFiles,
        extraFiles: [
          {
            path: 'model/app-model.json',
            data: Buffer.from(`${JSON.stringify(appModel, null, 2)}\n`),
          },
          ...documentation.files.map((file) => ({ path: `docs/${file.path}`, data: file.data })),
        ],
        images: buildImages
          ? {
              exec: realExec,
              workDir: work,
              includeInfra: this.env.APP_PACKAGE_INFRA_IMAGES,
              unique: packageImageUnique(missionId, packageId),
              sourceDir: join(work, 'source'),
              ...(versioned?.legacy === undefined
                ? {}
                : { legacySourceDir: join(work, 'legacy-source') }),
            }
          : null,
        composeProject: `processia-${slug}`.slice(0, 60),
        ...(versioned === null ? {} : { versionPlan: versioned }),
      });
      const info = await stat(outFile);
      const sha256 = await sha256OfFile(outFile);
      const storageKey = `missions/${missionId}/packages/${packageId}/${packageFilename(slug, row.version)}`;
      // Copie de la documentation, consultable sans télécharger le paquet entier.
      const docsFile = join(work, `${slug}-${row.version}-documentation.tar`);
      await this.writeDocumentationArchive(docsFile, documentation);
      const documentationKey = `missions/${missionId}/packages/${packageId}/${slug}-${row.version}-documentation.tar`;
      try {
        await this.storage.putArtifactFile(storageKey, outFile, info.size, 'application/x-tar');
        await this.storage.putArtifactFile(
          documentationKey,
          docsFile,
          (await stat(docsFile)).size,
          'application/x-tar',
        );
      } catch {
        await this.fail(missionId, packageId, 'STORAGE_FAILED');
        return;
      }
      await withMission(this.db, missionId, (tx) =>
        tx
          .update(appPackages)
          .set({
            status: 'ready',
            sha256,
            sizeBytes: info.size,
            storageKey,
            documentationKey,
            documentation: stored as unknown as Record<string, never>,
            signerKeyId: manifest.signer.keyId,
            imagesIncluded: manifest.images.length > 0,
            completedAt: this.clock.now(),
          })
          .where(and(eq(appPackages.id, packageId), eq(appPackages.status, 'building'))),
      );
      this.logger.log(`Paquet ${packageId} prêt (${String(info.size)} octets).`);
    } catch (error) {
      const code = errorCodeOf(error);
      // Le code seulement : le message peut citer un chemin ou, pour une clé, un fragment.
      this.logger.error(`Paquet ${packageId} en échec : ${code}`);
      await this.fail(missionId, packageId, code);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
