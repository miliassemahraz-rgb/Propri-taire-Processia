import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PurgeReport, RetentionItem, SetRetentionRequest } from '@processia/contracts';
import {
  analysisRuns,
  auditLog,
  clients,
  invitations,
  MISSION_SCOPED_TABLES,
  missionMembers,
  missions,
  notifications,
  withMission,
  withoutMission,
  type Database,
  type MissionScopedTable,
} from '@processia/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Env } from '@processia/config/env';
import { purgeCaptures } from '../app-docs/captures.js';
import { AuthError } from '../auth/errors.js';
import { AuditService, CLOCK, type Clock } from '../auth/services.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { StorageService } from '../storage/storage.service.js';

/**
 * Ordre de suppression des tables cloisonnées : les tables qui en référencent d'autres d'abord
 * (clés étrangères). `MISSION_SCOPED_TABLES` est la liste de référence : un test vérifie que cet
 * ordre la couvre exactement, donc qu'une nouvelle table cloisonnée ne peut pas échapper à la purge.
 */
export const PURGE_ORDER: readonly MissionScopedTable[] = [
  'optimisation_decisions',
  'post_validation_notices',
  'comments',
  'model_version_elements',
  'dialogue_messages',
  'app_dialogue_messages',
  'app_proposals',
  'app_mockups',
  'app_recette_corrections',
  'app_recette_scenarios',
  'app_recettes',
  'app_version_plans',
  'app_packages',
  'questions',
  'source_chunks',
  'validation_submissions',
  'change_proposals',
  'model_versions',
  'app_model_versions',
  'app_models',
  'app_generation_approvals',
  'app_generation_reviews',
  'app_generation_checks',
  'app_generation_tasks',
  'app_generations',
  'analysis_runs',
  'sources',
  'artifacts',
  'yjs_documents',
  'ai_calls',
];

/**
 * Conservation des données (WP-25, ADR 0033) : échéance `retention_until` par mission et purge
 * manuelle par l'administrateur. La purge supprime les lignes cloisonnées, les affectations, les
 * notifications et invitations, les objets S3 (sources et exports), les captures d'écran de la
 * documentation et les documents Yjs ; il ne
 * reste qu'une trace minimale dans `audit_log` (identifiants, échéance, compteurs, jamais le nom ni
 * un contenu).
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Toutes les missions avec leur échéance, les plus proches de l'échéance d'abord. */
  async list(): Promise<RetentionItem[]> {
    const now = this.clock.now();
    const rows = await this.db
      .select({
        id: missions.id,
        name: missions.name,
        clientName: clients.name,
        phase: missions.phase,
        createdAt: missions.createdAt,
        retentionUntil: missions.retentionUntil,
      })
      .from(missions)
      .innerJoin(clients, eq(clients.id, missions.clientId))
      .orderBy(sql`${missions.retentionUntil} asc nulls last`, desc(missions.createdAt));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      clientName: row.clientName,
      phase: row.phase as RetentionItem['phase'],
      createdAt: row.createdAt.toISOString(),
      retentionUntil: row.retentionUntil?.toISOString() ?? null,
      expired: row.retentionUntil !== null && row.retentionUntil.getTime() <= now.getTime(),
    }));
  }

  async setRetention(
    missionId: string,
    input: SetRetentionRequest,
    actorId: string,
    ip: string | null,
  ): Promise<RetentionItem> {
    const retentionUntil = input.retentionUntil === null ? null : new Date(input.retentionUntil);
    await this.db.update(missions).set({ retentionUntil }).where(eq(missions.id, missionId));
    await this.audit.record({
      actorId,
      action: 'mission.retention_changed',
      target: `mission:${missionId}`,
      payload: { retentionUntil: retentionUntil?.toISOString() ?? null },
      ip,
    });
    const item = (await this.list()).find((entry) => entry.id === missionId);
    if (item === undefined) throw new AuthError('NOT_FOUND');
    return item;
  }

  /**
   * Purge définitive d'une mission. Le nom doit être retapé (`VALIDATION_ERROR` sinon) ; une
   * exécution d'analyse ou d'export en cours bloque la purge (`CONFLICT`, `RUNS_IN_PROGRESS`).
   * L'ordre est : objets S3 (idempotent), puis lignes de la base en une transaction, avec la trace
   * d'audit dans la même transaction. Si la base échoue, les objets sont déjà partis : la purge
   * peut être relancée telle quelle.
   */
  async purge(
    missionId: string,
    confirmName: string,
    actorId: string,
    ip: string | null,
  ): Promise<PurgeReport> {
    const mission = await withoutMission(this.db, async (tx) => {
      const [row] = await tx
        .select({
          name: missions.name,
          clientId: missions.clientId,
          retentionUntil: missions.retentionUntil,
        })
        .from(missions)
        .where(eq(missions.id, missionId))
        .limit(1);
      return row;
    });
    if (mission === undefined) throw new AuthError('NOT_FOUND');
    if (confirmName.trim() !== mission.name.trim()) {
      throw new AuthError('VALIDATION_ERROR', { reason: 'CONFIRMATION_MISMATCH' });
    }
    const busy = await withMission(this.db, missionId, async (tx) => {
      const [run] = await tx
        .select({ id: analysisRuns.id })
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.missionId, missionId),
            inArray(analysisRuns.status, ['queued', 'running']),
          ),
        )
        .limit(1);
      return run !== undefined;
    });
    if (busy) throw new AuthError('CONFLICT', { reason: 'RUNS_IN_PROGRESS' });

    const objects = await this.storage.deleteMissionObjects(missionId);
    // Captures d'écran de la documentation (WP-40) : hors base et hors S3. Un dossier impossible à
    // supprimer (droits, occupé) ne laisse pas la mission à moitié purgée : journal et trace.
    const captures = await this.purgeMissionCaptures(missionId);

    const rows = await withMission(this.db, missionId, async (tx) => {
      const counts: Record<string, number> = {};
      for (const table of PURGE_ORDER) {
        const result = await tx.execute(
          sql`delete from ${sql.identifier(table)} where mission_id = ${missionId}`,
        );
        counts[table] = result.rowCount ?? 0;
      }
      const removed = async (name: string, run: Promise<{ rowCount: number | null }>) => {
        counts[name] = (await run).rowCount ?? 0;
      };
      await removed(
        'notifications',
        tx.execute(sql`delete from ${notifications} where mission_id = ${missionId}`),
      );
      await removed(
        'invitations',
        tx.execute(sql`delete from ${invitations} where mission_id = ${missionId}`),
      );
      await removed(
        'mission_members',
        tx.execute(sql`delete from ${missionMembers} where mission_id = ${missionId}`),
      );
      await removed('missions', tx.execute(sql`delete from ${missions} where id = ${missionId}`));
      await tx.insert(auditLog).values({
        actorId,
        missionId,
        action: 'mission.purged',
        target: `mission:${missionId}`,
        payload: {
          clientId: mission.clientId,
          retentionUntil: mission.retentionUntil?.toISOString() ?? null,
          objects,
          captures,
          capturesPurged: captures !== null,
          rows: counts,
        },
        ip,
      });
      return counts;
    });
    return { missionId, rows, objects };
  }

  /** Nombre d'images supprimées ; `null` si la suppression a échoué (à reprendre à la main). */
  private async purgeMissionCaptures(missionId: string): Promise<number | null> {
    try {
      return await purgeCaptures(this.env.APP_DOCS_CAPTURES_DIR, missionId);
    } catch (error) {
      // Le code système seulement : le message cite un chemin.
      const code = (error as { code?: unknown }).code;
      this.logger.error(
        `Captures de la mission ${missionId} non supprimées : ${typeof code === 'string' ? code : 'INTERNAL'}`,
      );
      return null;
    }
  }

  /** Vérification de la purge (tests) : lignes restantes de la mission, toutes tables confondues. */
  async remainingRows(missionId: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    await withMission(this.db, missionId, async (tx) => {
      for (const table of MISSION_SCOPED_TABLES) {
        const result = await tx.execute(
          sql`select count(*)::int as n from ${sql.identifier(table)} where mission_id = ${missionId}`,
        );
        counts[table] = Number((result.rows[0] as { n: number }).n);
      }
    });
    return counts;
  }
}
