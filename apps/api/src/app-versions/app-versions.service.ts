import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Env } from '@processia/config/env';
import {
  type AppPackageDto,
  type EditVersionPlanDto,
  type VersionPlanDto,
  type VersionPlanTestDto,
  type VersionsOverviewDto,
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
  generateMigrationScript,
  proposeMigrationMap,
  validateMigrationMap,
  versionPlanShape,
  type MigrationMap,
  type TableCandidate,
} from '@processia/model';
import { and, desc, eq, lt } from 'drizzle-orm';
import { AppModelService } from '../application/app-model.service.js';
import { toPackageDto } from '../app-package/app-package.service.js';
import { AuthError } from '../auth/errors.js';
import { AuditService, CLOCK, type Clock } from '../auth/services.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { GenerationService } from '../generation/generation.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { StorageService } from '../storage/storage.service.js';
import { testMigrationScript } from './script-test.js';
import { migrationSources, parallelSafe, scanTables } from './schema-scan.js';
import { readRevisionFiles } from './source.js';

type PlanRow = typeof appVersionPlans.$inferSelect;
type PackageRow = typeof appPackages.$inferSelect;

class Rollback extends Error {}

/** Version d'application des dossiers après la migration : `<modèle>.0.0` (le paquet précise le rang). */
export const targetTag = (modelVersion: number): string => `${String(modelVersion)}.0.0`;

/**
 * Versions de l'application, correspondance d'états et plan de migration (WP-39, ADR 0056). Le
 * plan est proposé à partir de la différence des deux modèles de l'application, corrigé par le
 * consultant puis validé : la validation génère le script SQL et le teste. Rien n'est appliqué ici :
 * le plan est embarqué dans le paquet N+1 et exécuté chez le client par `processia-app update`.
 */
@Injectable()
export class AppVersionsService {
  private readonly logger = new Logger(AppVersionsService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(ENV) private readonly env: Env,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(GenerationService) private readonly generation: GenerationService,
    @Inject(AppModelService) private readonly apps: AppModelService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ lecture

  /** Cible : dernière génération dont le code est approuvé. */
  private async targetOf(
    tx: MissionTx,
  ): Promise<{ id: string; modelVersion: number; revision: string } | null> {
    const latest = await this.generation.latestForRecette(tx);
    if (latest === null || !latest.gate.allowed || latest.gate.revision === null) return null;
    return { id: latest.id, modelVersion: latest.modelVersion, revision: latest.gate.revision };
  }

  /** Paquet de la version N : le plus récent prêt d'un modèle strictement inférieur à la cible. */
  private async baselineOf(tx: MissionTx, targetModel: number): Promise<PackageRow | null> {
    const [row] = await tx
      .select()
      .from(appPackages)
      .where(and(eq(appPackages.status, 'ready'), lt(appPackages.modelVersion, targetModel)))
      .orderBy(desc(appPackages.modelVersion), desc(appPackages.createdAt))
      .limit(1);
    return row ?? null;
  }

  private async planRow(tx: MissionTx, modelVersion: number): Promise<PlanRow | null> {
    const [row] = await tx
      .select()
      .from(appVersionPlans)
      .where(eq(appVersionPlans.toModelVersion, modelVersion));
    return row ?? null;
  }

  private async toDto(ctx: MissionContext, tx: MissionTx, row: PlanRow): Promise<VersionPlanDto> {
    const [from] = await tx.select().from(appPackages).where(eq(appPackages.id, row.fromPackageId));
    if (from === undefined) throw new AuthError('NOT_FOUND');
    const map = MigrationMapSchema.parse(row.map);
    const tables = row.tables as TableCandidate[];
    const target = await this.targetOf(tx);
    // Le plan a été construit (et validé) pour une révision précise du code N+1 : si une autre
    // révision, ou un autre modèle, est approuvée depuis, il doit être rafraîchi puis revalidé.
    const stale =
      target === null ||
      target.modelVersion !== row.toModelVersion ||
      target.revision !== row.targetRevision;
    const [modelFrom, modelTo] = [
      await this.apps.loadModel(tx, ctx.missionId, map.fromModelVersion),
      await this.apps.loadModel(tx, ctx.missionId, map.toModelVersion),
    ];
    return {
      id: row.id,
      fromPackageId: row.fromPackageId,
      fromVersion: from.version,
      fromModelVersion: map.fromModelVersion,
      toModelVersion: row.toModelVersion,
      status: row.status === 'validated' && !stale ? 'validated' : 'draft',
      stale,
      targetRevision: row.targetRevision,
      revision: row.revision,
      mode: versionPlanShape(map).mode,
      map,
      issues: validateMigrationMap(map, modelFrom, modelTo, tables),
      tables,
      script: row.script,
      scriptSha256: row.scriptSha256,
      test: (row.test as VersionPlanTestDto | null) ?? null,
      updatedAt: row.updatedAt.toISOString(),
      validatedAt: row.validatedAt?.toISOString() ?? null,
    };
  }

  async overview(ctx: MissionContext): Promise<VersionsOverviewDto> {
    return ctx.run(async (tx) => {
      const rows = await tx
        .select()
        .from(appPackages)
        .orderBy(desc(appPackages.createdAt), desc(appPackages.id));
      const latest = await this.generation.latestForRecette(tx);
      const target = latest?.modelVersion ?? null;
      const baseline = target === null ? null : await this.baselineOf(tx, target);
      const plan = target === null ? null : await this.planRow(tx, target);
      return {
        signingConfigured: this.env.APP_PACKAGE_SIGNING_KEY !== undefined,
        packages: rows.map((r): AppPackageDto => toPackageDto(r)),
        baseline:
          baseline === null
            ? null
            : {
                packageId: baseline.id,
                version: baseline.version,
                modelVersion: baseline.modelVersion,
              },
        targetModelVersion: target,
        planRequired: baseline !== null,
        plan: plan === null ? null : await this.toDto(ctx, tx, plan),
      };
    });
  }

  async getPlan(ctx: MissionContext, planId: string): Promise<VersionPlanDto> {
    return ctx.run(async (tx) => {
      const [row] = await tx.select().from(appVersionPlans).where(eq(appVersionPlans.id, planId));
      if (row === undefined) throw new AuthError('NOT_FOUND');
      return this.toDto(ctx, tx, row);
    });
  }

  // ------------------------------------------------------------------ création

  /** Propose la correspondance N → N+1 à partir de la différence des modèles (brouillon). */
  async createPlan(ctx: MissionContext, userId: string): Promise<VersionPlanDto> {
    const start = await ctx.run(async (tx) => {
      const target = await this.targetOf(tx);
      if (target === null) throw new AuthError('CONFLICT', { reason: 'NO_TARGET' });
      const baseline = await this.baselineOf(tx, target.modelVersion);
      if (baseline === null) throw new AuthError('CONFLICT', { reason: 'NO_BASELINE' });
      if ((await this.planRow(tx, target.modelVersion)) !== null) {
        throw new AuthError('CONFLICT', { reason: 'PLAN_EXISTS' });
      }
      const [gen] = await tx.select().from(appGenerations).where(eq(appGenerations.id, target.id));
      if (gen === undefined) throw new AuthError('NOT_FOUND');
      return { target, baseline, branch: gen.branch };
    });
    // La lecture du code (dépôt Git) se fait hors transaction : elle peut durer.
    const files = await readRevisionFiles(
      this.storage,
      this.env,
      ctx.missionId,
      start.branch,
      start.target.revision,
    );
    const tables = scanTables(migrationSources(files));

    const row = await ctx.run(async (tx) => {
      if ((await this.planRow(tx, start.target.modelVersion)) !== null) {
        throw new AuthError('CONFLICT', { reason: 'PLAN_EXISTS' });
      }
      const [from, to] = [
        await this.apps.loadModel(tx, ctx.missionId, start.baseline.modelVersion),
        await this.apps.loadModel(tx, ctx.missionId, start.target.modelVersion),
      ];
      const map = proposeMigrationMap(from, to, { tables });
      const [created] = await tx
        .insert(appVersionPlans)
        .values({
          missionId: ctx.missionId,
          fromPackageId: start.baseline.id,
          toModelVersion: start.target.modelVersion,
          map,
          tables,
          targetRevision: start.target.revision,
          createdBy: userId,
          updatedBy: userId,
        })
        .returning();
      if (created === undefined) throw new Error('Plan non créé.');
      return created;
    });
    await this.audit.record({
      actorId: userId,
      action: 'app_version_plan.created',
      target: ctx.missionId,
      payload: { planId: row.id, toModelVersion: row.toModelVersion },
    });
    return ctx.run((tx) => this.toDto(ctx, tx, row));
  }

  // ------------------------------------------------------------------ édition

  private applyEdit(map: MigrationMap, edit: EditVersionPlanDto): MigrationMap {
    const next: MigrationMap = structuredClone(map);
    for (const e of edit.workflows) {
      const w = next.workflows.find((x) => x.workflowId === e.workflowId);
      if (w === undefined) throw new AuthError('CONFLICT', { reason: 'PLAN_INVALID' });
      w.decision = e.decision;
      w.table = e.table;
      if (e.stateColumn !== undefined) w.stateColumn = e.stateColumn;
      for (const s of e.states) {
        const mapping = w.states.find((x) => x.from === s.from);
        if (mapping === undefined) throw new AuthError('CONFLICT', { reason: 'PLAN_INVALID' });
        if (mapping.to !== s.to) {
          mapping.to = s.to;
          mapping.origin = 'manual';
        }
      }
    }
    next.fields = edit.fields.map((f) => {
      const known = map.fields.find(
        (x) => x.entityKey === f.entityKey && x.from === f.from && x.to === f.to,
      );
      return {
        entityKey: f.entityKey,
        table: f.table,
        from: f.from,
        to: f.to,
        origin: known !== undefined && known.table === f.table ? known.origin : 'manual',
      };
    });
    return next;
  }

  async editPlan(
    ctx: MissionContext,
    userId: string,
    planId: string,
    edit: EditVersionPlanDto,
  ): Promise<VersionPlanDto> {
    const dto = await ctx.run(async (tx) => {
      const [row] = await tx.select().from(appVersionPlans).where(eq(appVersionPlans.id, planId));
      if (row === undefined) throw new AuthError('NOT_FOUND');
      if (row.revision !== edit.revision) {
        throw new AuthError('CONFLICT', { reason: 'REVISION_CONFLICT' });
      }
      const map = this.applyEdit(MigrationMapSchema.parse(row.map), edit);
      const [updated] = await tx
        .update(appVersionPlans)
        .set({
          map,
          status: 'draft',
          script: null,
          scriptSha256: null,
          test: null,
          validatedAt: null,
          validatedBy: null,
          revision: row.revision + 1,
          updatedBy: userId,
          updatedAt: this.clock.now(),
        })
        .where(and(eq(appVersionPlans.id, planId), eq(appVersionPlans.revision, edit.revision)))
        .returning();
      if (updated === undefined) throw new AuthError('CONFLICT', { reason: 'REVISION_CONFLICT' });
      return this.toDto(ctx, tx, updated);
    });
    await this.audit.record({
      actorId: userId,
      action: 'app_version_plan.edited',
      target: ctx.missionId,
      payload: { planId, revision: dto.revision },
    });
    return dto;
  }

  // ------------------------------------------------------------------ rafraîchissement

  /**
   * Relit les tables du code approuvé courant (une nouvelle révision a pu être approuvée depuis la
   * création du plan). La correspondance du consultant est conservée ; le plan repasse en brouillon
   * et doit être revalidé : ses anomalies sont recalculées contre les nouvelles tables.
   */
  async refreshPlan(ctx: MissionContext, userId: string, planId: string): Promise<VersionPlanDto> {
    const start = await ctx.run(async (tx) => {
      const [row] = await tx.select().from(appVersionPlans).where(eq(appVersionPlans.id, planId));
      if (row === undefined) throw new AuthError('NOT_FOUND');
      const target = await this.targetOf(tx);
      if (target === null || target.modelVersion !== row.toModelVersion) {
        throw new AuthError('CONFLICT', { reason: 'NO_TARGET' });
      }
      const [gen] = await tx.select().from(appGenerations).where(eq(appGenerations.id, target.id));
      if (gen === undefined) throw new AuthError('NOT_FOUND');
      return { revision: row.revision, target, branch: gen.branch };
    });
    const files = await readRevisionFiles(
      this.storage,
      this.env,
      ctx.missionId,
      start.branch,
      start.target.revision,
    );
    const tables = scanTables(migrationSources(files));
    const dto = await ctx.run(async (tx) => {
      const [updated] = await tx
        .update(appVersionPlans)
        .set({
          tables,
          targetRevision: start.target.revision,
          status: 'draft',
          script: null,
          scriptSha256: null,
          test: null,
          validatedAt: null,
          validatedBy: null,
          revision: start.revision + 1,
          updatedBy: userId,
          updatedAt: this.clock.now(),
        })
        .where(and(eq(appVersionPlans.id, planId), eq(appVersionPlans.revision, start.revision)))
        .returning();
      if (updated === undefined) throw new AuthError('CONFLICT', { reason: 'REVISION_CONFLICT' });
      return this.toDto(ctx, tx, updated);
    });
    await this.audit.record({
      actorId: userId,
      action: 'app_version_plan.refreshed',
      target: ctx.missionId,
      payload: { planId, revision: dto.revision },
    });
    return dto;
  }

  // ------------------------------------------------------------------ validation

  /**
   * Valide le plan : aucune anomalie, script généré, testé sur des tables d'essai (deux passes) ;
   * en mode parallèle, les migrations de schéma de N+1 ne doivent rien enlever ni renommer. Un test
   * en échec est enregistré et laisse le plan en brouillon.
   */
  async validate(ctx: MissionContext, userId: string, planId: string): Promise<VersionPlanDto> {
    const prep = await ctx.run(async (tx) => {
      const [row] = await tx.select().from(appVersionPlans).where(eq(appVersionPlans.id, planId));
      if (row === undefined) throw new AuthError('NOT_FOUND');
      const target = await this.targetOf(tx);
      // Le plan vise la génération approuvée courante, et la révision dont les tables ont été lues.
      if (target === null || target.modelVersion !== row.toModelVersion) {
        throw new AuthError('CONFLICT', { reason: 'NO_TARGET' });
      }
      if (target.revision !== row.targetRevision) {
        throw new AuthError('CONFLICT', { reason: 'PLAN_STALE' });
      }
      const dto = await this.toDto(ctx, tx, row);
      if (dto.issues.length > 0) {
        throw new AuthError('CONFLICT', { reason: 'PLAN_INVALID', issues: dto.issues });
      }
      const [from] = await tx
        .select()
        .from(appPackages)
        .where(eq(appPackages.id, row.fromPackageId));
      if (from === undefined) throw new AuthError('NOT_FOUND');
      const [fromGen] = await tx
        .select()
        .from(appGenerations)
        .where(eq(appGenerations.id, from.generationId));
      const [toGen] = await tx
        .select()
        .from(appGenerations)
        .where(eq(appGenerations.id, target.id));
      return { row, dto, from, fromGen, toGen, target };
    });
    const { row, dto, from, fromGen, toGen, target } = prep;
    const map = dto.map;
    const script = generateMigrationScript(map, {
      fromVersion: from.version,
      toVersion: targetTag(row.toModelVersion),
    });
    const scriptSha256 = createHash('sha256').update(script).digest('hex');

    let safe = true;
    if (dto.mode === 'parallel') {
      if (fromGen === undefined || toGen === undefined) {
        throw new AuthError('CONFLICT', { reason: 'NO_TARGET' });
      }
      const [before, after] = [
        await readRevisionFiles(
          this.storage,
          this.env,
          ctx.missionId,
          fromGen.branch,
          from.revision,
        ),
        await readRevisionFiles(
          this.storage,
          this.env,
          ctx.missionId,
          toGen.branch,
          target.revision,
        ),
      ];
      safe = parallelSafe(migrationSources(before), migrationSources(after)).safe;
    }

    let outcome: Awaited<ReturnType<typeof testMigrationScript>> | null = null;
    try {
      await withMission(this.db, ctx.missionId, async (tx) => {
        outcome = await testMigrationScript(tx, map, script, {
          from: from.version,
          to: targetTag(row.toModelVersion),
        });
        throw new Rollback('annulé');
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    const result = outcome as Awaited<ReturnType<typeof testMigrationScript>> | null;
    const ok = result?.ok === true && safe;
    const test: VersionPlanTestDto = {
      ok,
      passes: result?.passes ?? 0,
      rows: result?.rows ?? 0,
      at: this.clock.now().toISOString(),
      errorCode: !safe ? 'PARALLEL_UNSAFE_SCHEMA' : (result?.errorCode ?? 'SCRIPT_FAILED'),
      parallelSafe: safe,
    };
    if (ok) test.errorCode = null;
    const saved = await ctx.run(async (tx) => {
      const [updated] = await tx
        .update(appVersionPlans)
        .set({
          script,
          scriptSha256,
          test,
          status: ok ? 'validated' : 'draft',
          validatedAt: ok ? this.clock.now() : null,
          validatedBy: ok ? userId : null,
          updatedAt: this.clock.now(),
        })
        .where(and(eq(appVersionPlans.id, planId), eq(appVersionPlans.revision, row.revision)))
        .returning();
      if (updated === undefined) throw new AuthError('CONFLICT', { reason: 'REVISION_CONFLICT' });
      return this.toDto(ctx, tx, updated);
    });
    await this.audit.record({
      actorId: userId,
      action: ok ? 'app_version_plan.validated' : 'app_version_plan.test_failed',
      target: ctx.missionId,
      payload: { planId, errorCode: test.errorCode },
    });
    this.logger.log(`Plan ${planId} : test ${ok ? 'réussi' : (test.errorCode ?? 'échec')}.`);
    return saved;
  }
}
