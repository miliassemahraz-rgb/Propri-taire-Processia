import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  appModels,
  appModelVersions,
  withMission,
  type Database,
  type MissionTx,
} from '@processia/db';
import {
  applyAppChangeSet,
  buildAppRollback,
  diffAppModel,
  emptyAppModel,
  parseAppModel,
  rebaseAppChangeSet,
  uuidv7,
  type AppChangeSet,
  type AppCoherenceIssue,
  type AppModel,
  type AppModelDiff,
  type StatusActor,
} from '@processia/model';
import { and, asc, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { AuthError } from '../auth/errors.js';
import { CLOCK, type Clock } from '../auth/services.js';
import { DB } from '../db/db.module.js';

/** Auteur d'une version : l'acteur sert aux transitions de statut des opérations du ChangeSet. */
export interface AppCommitAuthor {
  userId: string | null;
  actor: StatusActor;
  aiCallId?: string | null;
}

export interface AppCommitResult {
  version: number;
  diff: AppModelDiff;
  /** Constats de cohérence apparus avec cette version. */
  warnings: AppCoherenceIssue[];
  /** Version de départ du ChangeSet si celui-ci a été ramené sur la tête (éléments disjoints). */
  rebasedFrom: number | null;
}

export interface AppVersionSummary {
  version: number;
  parentVersion: number | null;
  cause: string;
  summary: string | null;
  authorId: string | null;
  createdAt: string;
}

export interface AppModelAtVersion {
  version: number;
  model: AppModel;
}

/**
 * Persistance versionnée du modèle de l'application (WP-28, ADR 0038). Même principe que
 * `ModelService` pour le modèle métier (ADR 0014) : un seul point d'écriture, la ligne
 * `app_models` de la mission verrouillée pendant une écriture, une version = un instantané
 * complet + le ChangeSet appliqué + la différence, le tout dans la transaction de l'appelant
 * (donc sous le contexte RLS de la mission).
 */
@Injectable()
export class AppModelService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Identifiant persistant (UUID v7) : horloge injectable, aléa du système. */
  newId = (): string => uuidv7(this.clock.now().getTime(), randomBytes(10));

  // ------------------------------------------------------------------ lecture

  /** Tête du modèle de l'application ; 0 si la mission n'en a pas encore. */
  async headVersion(tx: MissionTx, missionId: string): Promise<number> {
    const [row] = await tx
      .select({ head: appModels.headVersion })
      .from(appModels)
      .where(eq(appModels.missionId, missionId))
      .limit(1);
    return row?.head ?? 0;
  }

  /** Charge un instantané ; la version 0 est le modèle vide. */
  async loadModel(tx: MissionTx, missionId: string, version: number): Promise<AppModel> {
    if (version === 0) return emptyAppModel(missionId);
    const [row] = await tx
      .select({ snapshot: appModelVersions.snapshot })
      .from(appModelVersions)
      .where(and(eq(appModelVersions.missionId, missionId), eq(appModelVersions.version, version)))
      .limit(1);
    if (row === undefined) throw new AuthError('NOT_FOUND');
    const parsed = parseAppModel(row.snapshot);
    if (!parsed.ok) {
      throw new Error(`Instantané illisible (mission ${missionId}, version ${version}).`);
    }
    return parsed.model;
  }

  async getModel(tx: MissionTx, missionId: string, version?: number): Promise<AppModelAtVersion> {
    const target = version ?? (await this.headVersion(tx, missionId));
    return { version: target, model: await this.loadModel(tx, missionId, target) };
  }

  async listVersions(tx: MissionTx, missionId: string): Promise<AppVersionSummary[]> {
    const rows = await tx
      .select({
        version: appModelVersions.version,
        parentVersion: appModelVersions.parentVersion,
        cause: appModelVersions.cause,
        summary: appModelVersions.summary,
        authorId: appModelVersions.authorId,
        createdAt: appModelVersions.createdAt,
      })
      .from(appModelVersions)
      .where(eq(appModelVersions.missionId, missionId))
      .orderBy(desc(appModelVersions.version));
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  /** Différence entre deux versions (0 = modèle vide). */
  async diff(tx: MissionTx, missionId: string, from: number, to: number): Promise<AppModelDiff> {
    const head = await this.headVersion(tx, missionId);
    if (from > head || to > head) throw new AuthError('NOT_FOUND');
    const [a, b] = [
      await this.loadModel(tx, missionId, from),
      await this.loadModel(tx, missionId, to),
    ];
    return diffAppModel(a, b);
  }

  // ------------------------------------------------------------------ écriture

  /** Enregistre un ChangeSet dans sa propre transaction (tâches de fond, tests). */
  commit(
    missionId: string,
    cs: AppChangeSet,
    author: AppCommitAuthor,
    options: { submissionId?: string } = {},
  ): Promise<AppCommitResult> {
    return withMission(this.db, missionId, (tx) =>
      this.commitInTx(tx, missionId, cs, author, options),
    );
  }

  /**
   * Enregistre un ChangeSet dans la transaction de l'appelant. La ligne `app_models` est
   * verrouillée ; en retard sur la tête, le ChangeSet est ramené dessus s'il ne touche aucun
   * élément modifié depuis (`rebaseAppChangeSet`), sinon `409 STALE` avec les éléments en
   * conflit. Refusé par `applyAppChangeSet` : `422 CHANGESET_INVALID`.
   */
  async commitInTx(
    tx: MissionTx,
    missionId: string,
    cs: AppChangeSet,
    author: AppCommitAuthor,
    options: { submissionId?: string } = {},
  ): Promise<AppCommitResult> {
    const headVersion = await this.lockHead(tx, missionId);
    const head = await this.loadModel(tx, missionId, headVersion);
    const { cs: effective, rebasedFrom } = await this.rebaseOnHead(tx, missionId, cs, head);
    const at = this.clock.now().toISOString();
    const applied = applyAppChangeSet(head, effective, {
      newId: this.newId,
      at,
      ...(author.userId === null ? {} : { userId: author.userId }),
      actor: author.actor,
      ...(options.submissionId === undefined ? {} : { submissionId: options.submissionId }),
    });
    if (!applied.ok) throw new AuthError('CHANGESET_INVALID', applied.errors);
    await this.persist(tx, {
      missionId,
      prev: head,
      next: applied.model,
      changeSet: effective,
      cause: effective.cause,
      summary: effective.summary,
      diff: applied.diff,
      author,
    });
    return {
      version: applied.model.version,
      diff: applied.diff,
      warnings: applied.warnings,
      rebasedFrom,
    };
  }

  /**
   * Retour arrière vers la version `toVersion` : crée la version N+1 avec son contenu
   * (jamais de suppression d'historique).
   */
  async rollback(
    tx: MissionTx,
    missionId: string,
    toVersion: number,
    author: AppCommitAuthor,
  ): Promise<AppCommitResult> {
    const headVersion = await this.lockHead(tx, missionId);
    if (toVersion < 1 || toVersion >= headVersion) {
      throw new AuthError('VALIDATION_ERROR', [
        { path: 'toVersion', message: 'La version cible doit précéder la version courante.' },
      ]);
    }
    const [head, target] = [
      await this.loadModel(tx, missionId, headVersion),
      await this.loadModel(tx, missionId, toVersion),
    ];
    const built = buildAppRollback(head, target, { at: this.clock.now().toISOString() });
    const changeSet = {
      baseVersion: headVersion,
      ops: [],
      cause: 'rollback' as const,
      summary: `Retour à la version ${toVersion}`,
      rollbackTo: toVersion,
    };
    await this.persist(tx, {
      missionId,
      prev: head,
      next: built.model,
      changeSet,
      cause: 'rollback',
      summary: changeSet.summary,
      diff: built.diff,
      author,
    });
    return { version: built.model.version, diff: built.diff, warnings: [], rebasedFrom: null };
  }

  // ------------------------------------------------------------------ interne

  /** Crée la ligne de la mission si besoin, la verrouille (sérialise les commits), rend la tête. */
  async lockHead(tx: MissionTx, missionId: string): Promise<number> {
    await tx.insert(appModels).values({ missionId }).onConflictDoNothing();
    const [row] = await tx
      .select({ head: appModels.headVersion })
      .from(appModels)
      .where(eq(appModels.missionId, missionId))
      .for('update')
      .limit(1);
    if (row === undefined) throw new AuthError('NOT_FOUND');
    return row.head;
  }

  private async loadDiffs(
    tx: MissionTx,
    missionId: string,
    from: number,
    to: number,
  ): Promise<AppModelDiff[]> {
    const rows = await tx
      .select({ version: appModelVersions.version, diff: appModelVersions.diff })
      .from(appModelVersions)
      .where(
        and(
          eq(appModelVersions.missionId, missionId),
          gte(appModelVersions.version, from),
          lte(appModelVersions.version, to),
        ),
      )
      .orderBy(asc(appModelVersions.version));
    const out: AppModelDiff[] = [];
    for (const row of rows) {
      if (row.diff !== null && row.diff !== undefined) {
        out.push(row.diff as unknown as AppModelDiff);
      } else {
        const [before, after] = [
          await this.loadModel(tx, missionId, row.version - 1),
          await this.loadModel(tx, missionId, row.version),
        ];
        out.push(diffAppModel(before, after));
      }
    }
    return out;
  }

  private async rebaseOnHead(
    tx: MissionTx,
    missionId: string,
    cs: AppChangeSet,
    head: AppModel,
  ): Promise<{ cs: AppChangeSet; rebasedFrom: number | null }> {
    if (cs.baseVersion === head.version) return { cs, rebasedFrom: null };
    if (cs.baseVersion > head.version) {
      throw new AuthError('STALE', { headVersion: head.version, conflicts: [] });
    }
    const diffs = await this.loadDiffs(tx, missionId, cs.baseVersion + 1, head.version);
    const r = rebaseAppChangeSet(cs, diffs, head.version);
    if (!r.ok) {
      throw new AuthError('STALE', { headVersion: head.version, conflicts: r.conflicts });
    }
    return { cs: r.cs, rebasedFrom: cs.baseVersion };
  }

  private async persist(
    tx: MissionTx,
    input: {
      missionId: string;
      prev: AppModel;
      next: AppModel;
      changeSet: unknown;
      cause: string;
      summary: string;
      diff: AppModelDiff;
      author: AppCommitAuthor;
    },
  ): Promise<void> {
    const { missionId, prev, next } = input;
    await tx.insert(appModelVersions).values({
      missionId,
      version: next.version,
      parentVersion: prev.version > 0 ? prev.version : null,
      snapshot: next,
      changeSet: input.changeSet,
      diff: input.diff,
      cause: input.cause,
      summary: input.summary,
      authorId: input.author.userId,
      aiCallId: input.author.aiCallId ?? null,
    });
    await tx
      .update(appModels)
      .set({
        headVersion: next.version,
        toBeVersion: next.toBeVersion,
        updatedAt: sql`now()`,
      })
      .where(eq(appModels.missionId, missionId));
  }
}
