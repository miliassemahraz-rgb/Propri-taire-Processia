import { createHmac } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { testdataPipeline, type FakeScenario } from '@processia/ai';
import type { Env } from '@processia/config/env';
import {
  RECETTE_SCENARIO_STATUSES,
  type GenerationDto,
  type HandleCorrectionsRequest,
  type RecetteAccountDto,
  type RecetteCorrectionDto,
  type RecetteCountsDto,
  type RecetteCreateBlockerDto,
  type RecetteDatasetDto,
  type RecetteDetailDto,
  type RecetteOverviewDto,
  type RecetteScenarioDto,
  type RecetteScenarioStatusDto,
  type RecetteVersionDto,
} from '@processia/contracts';
import {
  appRecetteCorrections,
  appRecetteScenarios,
  appRecettes,
  type MissionTx,
} from '@processia/db';
import {
  RecetteScenarioDefSchema,
  buildRecetteScenariosReport,
  buildTestdataInput,
  mockupBranding,
  normalizeTestdata,
  recetteAccounts,
  type AppModel,
  type RecetteScenarioDef,
  type TestdataDataset,
} from '@processia/model';
import { PILOT_RECETTE_SCENARIOS } from '@processia/test-fixtures';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { AiProviderRegistry } from '../ai/ai-provider.registry.js';
import { AiService } from '../ai/ai.service.js';
import { AppModelService } from '../application/app-model.service.js';
import { AuthError } from '../auth/errors.js';
import { CLOCK, type Clock } from '../auth/services.js';
import { ENV } from '../env.js';
import { GenerationService } from '../generation/generation.service.js';
import type { MissionContext } from '../policy/mission-context.js';

type RecetteRow = typeof appRecettes.$inferSelect;
type ScenarioRow = typeof appRecetteScenarios.$inferSelect;
type CorrectionRow = typeof appRecetteCorrections.$inferSelect;

const isStatus = (value: string): value is RecetteScenarioStatusDto =>
  (RECETTE_SCENARIO_STATUSES as readonly string[]).includes(value);

/** Mot de passe fictif d'un compte de recette : dérivé de la clé maîtresse, jamais stocké. */
export function recettePassword(masterKey: string, recetteId: string, roleCode: string): string {
  return createHmac('sha256', masterKey)
    .update(`recette:${recetteId}:${roleCode}`)
    .digest('base64url')
    .slice(0, 16);
}

export function countScenarios(rows: readonly { status: string }[]): RecetteCountsDto {
  const count = (status: RecetteScenarioStatusDto): number =>
    rows.filter((row) => row.status === status).length;
  return {
    total: rows.length,
    todo: count('todo'),
    passed: count('passed'),
    failed: count('failed'),
    blocked: count('blocked'),
    acceptedWithReserve: count('accepted_with_reserve'),
  };
}

/** Les scénarios sont-ils tous réussis ou acceptés avec réserve ? (clôture de la recette) */
export function isRecetteComplete(counts: RecetteCountsDto): boolean {
  return counts.todo + counts.failed + counts.blocked === 0;
}

/**
 * Recette de l'application générée (WP-37, ADR 0053). Une version de recette porte sur le code
 * approuvé (porte de WP-34) : scénarios dérivés du modèle, jeux de données fictifs (`testdata`),
 * comptes de test par rôle, environnement local ou simulé. Un échec ouvre une demande de
 * correction que le consultant traite par la correction de la génération ; la correction approuvée
 * donne une nouvelle version de recette. Aucune donnée réelle ne passe ici.
 */
@Injectable()
export class RecetteService implements OnModuleInit {
  private readonly logger = new Logger(RecetteService.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(AiProviderRegistry) private readonly registry: AiProviderRegistry,
    @Inject(AppModelService) private readonly apps: AppModelService,
    @Inject(GenerationService) private readonly generation: GenerationService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    for (const [pipeline, scenario] of Object.entries(PILOT_RECETTE_SCENARIOS)) {
      this.registry.registerFakeScenario(pipeline, scenario as FakeScenario);
    }
  }

  private async lockRecette(tx: MissionTx, missionId: string): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${missionId}:recette`}, 0))`,
    );
  }

  /**
   * Remet à `open` les corrections `in_progress` que la génération n'a pas menées à une nouvelle
   * version : la génération de correction a échoué, ou la révision approuvée est celle de la
   * recette (rien n'a changé). Elles peuvent alors être renvoyées.
   */
  private async reconcileCorrections(tx: MissionTx, missionId: string): Promise<void> {
    const pending = await tx
      .select({
        id: appRecetteCorrections.id,
        recetteId: appRecetteCorrections.recetteId,
        revision: appRecettes.revision,
      })
      .from(appRecetteCorrections)
      .innerJoin(appRecettes, eq(appRecettes.id, appRecetteCorrections.recetteId))
      .where(and(eq(appRecetteCorrections.status, 'in_progress'), eq(appRecettes.status, 'open')));
    if (pending.length === 0) return;
    const latest = await this.generation.latestForRecette(tx);
    if (latest === null || latest.active) return;
    const stale = pending.filter(
      (row) =>
        latest.status !== 'completed' ||
        (latest.gate.allowed && latest.gate.revision === row.revision),
    );
    if (stale.length === 0) return;
    await this.lockRecette(tx, missionId);
    await tx
      .update(appRecetteCorrections)
      .set({ status: 'open', handledBy: null, handledAt: null })
      .where(
        and(
          inArray(
            appRecetteCorrections.id,
            stale.map((row) => row.id),
          ),
          eq(appRecetteCorrections.status, 'in_progress'),
        ),
      );
  }

  // ------------------------------------------------------------------ lecture

  async overview(ctx: MissionContext): Promise<RecetteOverviewDto> {
    return ctx.run(async (tx) => {
      await this.reconcileCorrections(tx, ctx.missionId);
      const latest = await this.generation.latestForRecette(tx);
      const rows = await tx.select().from(appRecettes).orderBy(desc(appRecettes.version));
      const open = rows.find((row) => row.status === 'open');
      const current = open ?? rows[0];
      const versions: RecetteVersionDto[] = [];
      for (const row of rows) versions.push(await this.versionDto(tx, row));
      const blocker = this.createBlocker(latest, rows);
      return {
        generationId: latest?.id ?? null,
        gate: latest?.gate ?? { allowed: false, reason: 'NOT_COMPLETED', revision: null },
        canCreate: blocker === null,
        createBlocker: blocker,
        correctionRunning: latest?.active === true,
        versions,
        current: current === undefined ? null : await this.detail(tx, ctx.missionId, current),
      };
    });
  }

  async get(ctx: MissionContext, recetteId: string): Promise<RecetteDetailDto> {
    return ctx.run(async (tx) => {
      await this.reconcileCorrections(tx, ctx.missionId);
      return this.detail(tx, ctx.missionId, await this.load(tx, recetteId));
    });
  }

  private createBlocker(
    latest: Awaited<ReturnType<GenerationService['latestForRecette']>>,
    rows: readonly RecetteRow[],
  ): RecetteCreateBlockerDto | null {
    if (latest === null) return 'NO_GENERATION';
    if (!latest.gate.allowed) return latest.gate.reason ?? 'NOT_APPROVED';
    const newest = rows[0];
    if (newest !== undefined && newest.revision === latest.gate.revision) {
      return newest.status === 'open' ? 'ALREADY_OPEN' : 'UP_TO_DATE';
    }
    return null;
  }

  private async load(tx: MissionTx, recetteId: string): Promise<RecetteRow> {
    const [row] = await tx.select().from(appRecettes).where(eq(appRecettes.id, recetteId));
    if (row === undefined) throw new AuthError('NOT_FOUND');
    return row;
  }

  private async versionDto(tx: MissionTx, row: RecetteRow): Promise<RecetteVersionDto> {
    const scenarios = await tx
      .select({ status: appRecetteScenarios.status })
      .from(appRecetteScenarios)
      .where(eq(appRecetteScenarios.recetteId, row.id));
    return {
      id: row.id,
      version: row.version,
      revision: row.revision,
      modelVersion: row.modelVersion,
      status: row.status as RecetteVersionDto['status'],
      envStatus: row.envStatus as RecetteVersionDto['envStatus'],
      createdAt: row.createdAt.toISOString(),
      closedAt: row.closedAt?.toISOString() ?? null,
      closureComment: row.closureComment,
      counts: countScenarios(scenarios),
    };
  }

  private async detail(
    tx: MissionTx,
    missionId: string,
    row: RecetteRow,
  ): Promise<RecetteDetailDto> {
    const scenarios = await tx
      .select()
      .from(appRecetteScenarios)
      .where(eq(appRecetteScenarios.recetteId, row.id))
      .orderBy(asc(appRecetteScenarios.seq));
    const corrections = await tx
      .select()
      .from(appRecetteCorrections)
      .where(eq(appRecetteCorrections.recetteId, row.id))
      .orderBy(asc(appRecetteCorrections.createdAt), asc(appRecetteCorrections.id));
    const [previous] =
      row.version > 1
        ? await tx
            .select({ id: appRecettes.id })
            .from(appRecettes)
            .where(eq(appRecettes.version, row.version - 1))
        : [];
    const previousStatuses = new Map<string, RecetteScenarioStatusDto>();
    if (previous !== undefined) {
      const rows = await tx
        .select({ scenarioId: appRecetteScenarios.scenarioId, status: appRecetteScenarios.status })
        .from(appRecetteScenarios)
        .where(eq(appRecetteScenarios.recetteId, previous.id));
      for (const r of rows) if (isStatus(r.status)) previousStatuses.set(r.scenarioId, r.status);
    }
    const versionByRecette = new Map<string, number>();
    const resolvedIds = corrections.flatMap((c) =>
      c.resolvedInRecetteId === null ? [] : [c.resolvedInRecetteId],
    );
    if (resolvedIds.length > 0) {
      const found = await tx
        .select({ id: appRecettes.id, version: appRecettes.version })
        .from(appRecettes)
        .where(inArray(appRecettes.id, resolvedIds));
      for (const f of found) versionByRecette.set(f.id, f.version);
    }
    const model = await this.apps.loadModel(tx, missionId, row.modelVersion);

    const scenarioDtos: RecetteScenarioDto[] = [];
    let invalidScenarios = 0;
    for (const s of scenarios) {
      const definition = parseDefinition(s);
      if (definition === undefined) {
        invalidScenarios += 1;
        continue;
      }
      const open = corrections.find(
        (c) => c.scenarioRowId === s.id && (c.status === 'open' || c.status === 'in_progress'),
      );
      scenarioDtos.push({
        id: s.id,
        seq: s.seq,
        scenarioId: s.scenarioId,
        kind: s.kind as RecetteScenarioDto['kind'],
        definition,
        status: isStatus(s.status) ? s.status : 'todo',
        comment: s.comment,
        decidedAt: s.decidedAt?.toISOString() ?? null,
        previousStatus: previousStatuses.get(s.scenarioId) ?? null,
        correctionId: open?.id ?? null,
      });
    }
    if (invalidScenarios > 0) {
      this.logger.warn(
        `Recette ${row.id} : ${String(invalidScenarios)} scénario(s) à définition illisible écarté(s).`,
      );
    }
    const titleOf = new Map(
      scenarioDtos.map((s) => [s.id, scenarioTitle(s.definition, s.scenarioId)]),
    );
    return {
      ...(await this.versionDto(tx, row)),
      accounts: recetteAccounts(model).map((account): RecetteAccountDto => ({
        ...account,
        password: recettePassword(this.env.MASTER_KEY, row.id, account.roleCode),
      })),
      scenarios: scenarioDtos,
      invalidScenarios,
      datasets: datasetsDto(row.datasets, model),
      corrections: corrections.map((c: CorrectionRow): RecetteCorrectionDto => ({
        id: c.id,
        scenarioId: c.scenarioRowId,
        scenarioTitle: titleOf.get(c.scenarioRowId) ?? '',
        message: c.message,
        status: c.status as RecetteCorrectionDto['status'],
        createdAt: c.createdAt.toISOString(),
        handledAt: c.handledAt?.toISOString() ?? null,
        resolvedInVersion:
          c.resolvedInRecetteId === null
            ? null
            : (versionByRecette.get(c.resolvedInRecetteId) ?? null),
      })),
    };
  }

  // ------------------------------------------------------------------ création d'une version

  /**
   * Crée une version de recette sur la génération de tête. Le code doit être terminé, relu et
   * approuvé (ADR 0050). Les scénarios viennent du modèle ; les données fictives, du pipeline
   * `testdata` (fournisseur factice par défaut, aucune donnée de mission).
   */
  async create(ctx: MissionContext, userId: string): Promise<RecetteDetailDto> {
    // 1. Vérification et lecture du modèle (sans verrou : l'appel d'IA suit).
    const prepared = await ctx.run(async (tx) => {
      const latest = await this.generation.latestForRecette(tx);
      const rows = await tx.select().from(appRecettes).orderBy(desc(appRecettes.version)).limit(1);
      const blocker = this.createBlocker(latest, rows);
      if (blocker !== null || latest === null) {
        throw new AuthError('CONFLICT', { reason: 'RECETTE_NOT_ALLOWED', blocker });
      }
      const model = await this.apps.loadModel(tx, ctx.missionId, latest.modelVersion);
      return {
        generationId: latest.id,
        modelVersion: latest.modelVersion,
        model,
        revision: latest.gate.revision ?? '',
      };
    });
    const input = buildTestdataInput(prepared.model, mockupBranding(prepared.model).appName);
    // Un modèle sans objet n'a aucun jeu de données à produire : pas d'appel à l'IA.
    const run =
      input.entities.length === 0
        ? null
        : await this.ai.run(testdataPipeline, input, { missionId: ctx.missionId, userId });
    const datasets = normalizeTestdata(run?.output, input);
    const { scenarios, rejected } = buildRecetteScenariosReport(prepared.model);
    if (rejected.length > 0) {
      this.logger.warn(
        `Recette : ${String(rejected.length)} scénario(s) du modèle écarté(s) (définition invalide).`,
      );
    }

    // 2. Écriture, la porte étant revérifiée sous verrou.
    return ctx.run(async (tx) => {
      await this.lockRecette(tx, ctx.missionId);
      const latest = await this.generation.latestForRecette(tx);
      const rows = await tx.select().from(appRecettes).orderBy(desc(appRecettes.version));
      const blocker = this.createBlocker(latest, rows.slice(0, 1));
      if (blocker !== null || latest === null || latest.id !== prepared.generationId) {
        throw new AuthError('CONFLICT', { reason: 'RECETTE_NOT_ALLOWED', blocker });
      }
      const version = (rows[0]?.version ?? 0) + 1;
      const [created] = await tx
        .insert(appRecettes)
        .values({
          missionId: ctx.missionId,
          generationId: prepared.generationId,
          version,
          revision: prepared.revision,
          modelVersion: prepared.modelVersion,
          envStatus: this.env.APPGEN_CHECKS === 'simulated' ? 'simulated' : 'unavailable',
          datasets: datasets as unknown as Record<string, never>[],
          testdataCallId: run?.callId ?? null,
          createdBy: userId,
        })
        .returning();
      if (created === undefined) throw new Error('Version de recette non créée.');
      if (scenarios.length > 0) {
        await tx.insert(appRecetteScenarios).values(
          scenarios.map((definition, index) => ({
            missionId: ctx.missionId,
            recetteId: created.id,
            seq: index + 1,
            scenarioId: definition.scenarioId,
            kind: definition.kind,
            definition: definition as unknown as Record<string, never>,
          })),
        );
      }
      // La version précédente est remplacée ; ses corrections en cours sont reprises ici.
      const previousOpen = rows.filter((row) => row.status === 'open').map((row) => row.id);
      if (previousOpen.length > 0) {
        await tx
          .update(appRecettes)
          .set({ status: 'superseded', envStatus: 'stopped' })
          .where(inArray(appRecettes.id, previousOpen));
        await tx
          .update(appRecetteCorrections)
          .set({ status: 'resolved', resolvedInRecetteId: created.id })
          .where(
            and(
              inArray(appRecetteCorrections.recetteId, previousOpen),
              eq(appRecetteCorrections.status, 'in_progress'),
            ),
          );
      }
      return this.detail(tx, ctx.missionId, created);
    });
  }

  // ------------------------------------------------------------------ résultats

  /** Le recetteur note un scénario. Un échec ouvre (ou met à jour) la demande de correction. */
  async recordResult(
    ctx: MissionContext,
    userId: string,
    recetteId: string,
    scenarioRowId: string,
    status: RecetteScenarioStatusDto,
    comment: string | undefined,
  ): Promise<RecetteDetailDto> {
    return ctx.run(async (tx) => {
      // Même verrou que `create` et `close` : on ne note pas sur une version close ou remplacée.
      await this.lockRecette(tx, ctx.missionId);
      const recette = await this.load(tx, recetteId);
      if (recette.status !== 'open')
        throw new AuthError('CONFLICT', { reason: 'RECETTE_NOT_OPEN' });
      const [scenario] = await tx
        .select()
        .from(appRecetteScenarios)
        .where(
          and(
            eq(appRecetteScenarios.id, scenarioRowId),
            eq(appRecetteScenarios.recetteId, recetteId),
          ),
        );
      if (scenario === undefined) throw new AuthError('NOT_FOUND');
      await tx
        .update(appRecetteScenarios)
        .set({
          status,
          comment: status === 'todo' ? null : (comment ?? null),
          decidedBy: userId,
          decidedAt: status === 'todo' ? null : this.clock.now(),
        })
        .where(eq(appRecetteScenarios.id, scenarioRowId));

      const [pending] = await tx
        .select()
        .from(appRecetteCorrections)
        .where(
          and(
            eq(appRecetteCorrections.scenarioRowId, scenarioRowId),
            eq(appRecetteCorrections.status, 'open'),
          ),
        );
      if (status === 'failed') {
        if (pending !== undefined) {
          await tx
            .update(appRecetteCorrections)
            .set({ message: comment ?? '' })
            .where(eq(appRecetteCorrections.id, pending.id));
        } else {
          await tx.insert(appRecetteCorrections).values({
            missionId: ctx.missionId,
            recetteId,
            scenarioRowId,
            message: comment ?? '',
            createdBy: userId,
          });
        }
      } else if (pending !== undefined) {
        await tx
          .update(appRecetteCorrections)
          .set({ status: 'dismissed' })
          .where(eq(appRecetteCorrections.id, pending.id));
      }
      return this.detail(tx, ctx.missionId, recette);
    });
  }

  // ------------------------------------------------------------------ corrections

  /**
   * Le consultant traite les demandes de correction ouvertes : leur texte (avec sa consigne
   * éventuelle) devient la demande de correction de la génération (`code.fix`, contrôles, relecture).
   * Il approuve ensuite la révision corrigée, puis crée la nouvelle version de recette.
   */
  async handleCorrections(
    ctx: MissionContext,
    userId: string,
    recetteId: string,
    body: HandleCorrectionsRequest,
  ): Promise<GenerationDto> {
    const prepared = await ctx.run(async (tx) => {
      await this.lockRecette(tx, ctx.missionId);
      await this.reconcileCorrections(tx, ctx.missionId);
      const recette = await this.load(tx, recetteId);
      if (recette.status !== 'open')
        throw new AuthError('CONFLICT', { reason: 'RECETTE_NOT_OPEN' });
      const latest = await this.generation.latestForRecette(tx);
      if (latest === null) throw new AuthError('CONFLICT', { reason: 'NO_GENERATION' });
      const open = await tx
        .select()
        .from(appRecetteCorrections)
        .where(
          and(
            eq(appRecetteCorrections.recetteId, recetteId),
            eq(appRecetteCorrections.status, 'open'),
          ),
        )
        .orderBy(asc(appRecetteCorrections.createdAt), asc(appRecetteCorrections.id));
      if (open.length === 0) throw new AuthError('CONFLICT', { reason: 'NO_OPEN_CORRECTION' });
      const scenarios = await tx
        .select()
        .from(appRecetteScenarios)
        .where(
          inArray(
            appRecetteScenarios.id,
            open.map((c) => c.scenarioRowId),
          ),
        );
      const byId = new Map(scenarios.map((s) => [s.id, s]));
      return { recette, open, byId, generationId: latest.id };
    });
    const { message, sent } = composeCorrectionMessage(
      prepared.recette.version,
      prepared.open.map((c) => ({
        id: c.id,
        text: `- Scénario ${prepared.byId.get(c.scenarioRowId)?.scenarioId ?? ''} : ${c.message}`,
      })),
      body.message,
    );
    // Seules les corrections réellement transmises passent en cours ; les autres restent ouvertes.
    const sentIds = new Set(sent);
    await ctx.run(async (tx) => {
      await tx
        .update(appRecetteCorrections)
        .set({ status: 'in_progress', handledBy: userId, handledAt: this.clock.now() })
        .where(inArray(appRecetteCorrections.id, [...sentIds]));
    });
    try {
      return await this.generation.requestCorrection(
        ctx,
        userId,
        prepared.generationId,
        message,
        body.capEur,
      );
    } catch (error) {
      await ctx.run(async (tx) => {
        await tx
          .update(appRecetteCorrections)
          .set({ status: 'open', handledBy: null, handledAt: null })
          .where(
            and(
              inArray(appRecetteCorrections.id, [...sentIds]),
              eq(appRecetteCorrections.status, 'in_progress'),
            ),
          );
      });
      throw error;
    }
  }

  // ------------------------------------------------------------------ clôture

  /** La recette est close quand tous les scénarios sont réussis ou acceptés avec réserve. */
  async close(
    ctx: MissionContext,
    userId: string,
    recetteId: string,
    comment: string | undefined,
  ): Promise<RecetteDetailDto> {
    return ctx.run(async (tx) => {
      await this.lockRecette(tx, ctx.missionId);
      const recette = await this.load(tx, recetteId);
      if (recette.status !== 'open')
        throw new AuthError('CONFLICT', { reason: 'RECETTE_NOT_OPEN' });
      const scenarios = await tx
        .select({ status: appRecetteScenarios.status })
        .from(appRecetteScenarios)
        .where(eq(appRecetteScenarios.recetteId, recetteId));
      const counts = countScenarios(scenarios);
      if (!isRecetteComplete(counts)) {
        throw new AuthError('CONFLICT', {
          reason: 'RECETTE_SCENARIOS_PENDING',
          pending: counts.todo + counts.failed + counts.blocked,
        });
      }
      const [closed] = await tx
        .update(appRecettes)
        .set({
          status: 'closed',
          envStatus: 'stopped',
          closedAt: this.clock.now(),
          closedBy: userId,
          closureComment: comment === undefined || comment === '' ? null : comment,
        })
        .where(eq(appRecettes.id, recetteId))
        .returning();
      await tx
        .update(appRecetteCorrections)
        .set({ status: 'dismissed' })
        .where(
          and(
            eq(appRecetteCorrections.recetteId, recetteId),
            eq(appRecetteCorrections.status, 'open'),
          ),
        );
      return this.detail(tx, ctx.missionId, closed ?? recette);
    });
  }
}

/** Taille maximale du message de correction transmis à la génération. */
export const CORRECTION_MESSAGE_MAX = 2_000;
/** Longueur maximale d'une ligne de correction transmise. */
export const CORRECTION_LINE_MAX = 300;

/**
 * Message de correction de la génération : en-tête, consigne du consultant (toujours conservée,
 * 1 000 caractères au plus par contrat) puis une ligne bornée par correction, tant que la place le
 * permet. Renvoie les identifiants des corrections effectivement transmises.
 */
export function composeCorrectionMessage(
  version: number,
  corrections: readonly { id: string; text: string }[],
  instruction: string | undefined,
): { message: string; sent: string[] } {
  const head = `Corrections issues de la recette (version ${String(version)}) :`;
  const tail = instruction === undefined || instruction === '' ? '' : `\n${instruction}`;
  let message = head;
  const sent: string[] = [];
  for (const correction of corrections) {
    const line = correction.text.slice(0, CORRECTION_LINE_MAX);
    if (message.length + 1 + line.length + tail.length > CORRECTION_MESSAGE_MAX) break;
    message += `\n${line}`;
    sent.push(correction.id);
  }
  return { message: message + tail, sent };
}

function parseDefinition(row: ScenarioRow): RecetteScenarioDef | undefined {
  const parsed = RecetteScenarioDefSchema.safeParse(row.definition);
  return parsed.success ? parsed.data : undefined;
}

/** Titre court d'un scénario pour les listes : circuit, ou exception. */
export function scenarioTitle(definition: RecetteScenarioDef, fallback: string): string {
  if (definition.kind === 'exception') {
    return definition.exceptionLabel ?? definition.workflowLabel;
  }
  return definition.workflowLabel === '' ? fallback : definition.workflowLabel;
}

function datasetsDto(raw: unknown, model: AppModel): RecetteDatasetDto[] {
  const datasets = Array.isArray(raw) ? (raw as TestdataDataset[]) : [];
  const entities = new Map(
    Object.values(model.elements).flatMap((element) =>
      element.kind === 'app_entity' ? [[element.key, element] as const] : [],
    ),
  );
  return datasets.flatMap((dataset) => {
    const entity = entities.get(dataset.entityKey);
    if (entity === undefined) return [];
    return [
      {
        entityKey: entity.key,
        entityLabel: entity.label,
        fields: entity.fields.map((field) => ({ key: field.key, label: field.label })),
        records: dataset.records,
      },
    ];
  });
}
