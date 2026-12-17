import type { PlanTask, ReviewFinding } from '@processia/ai';
import type {
  CheckReport,
  GenerationState,
  GenerationStore,
  GenerationTask,
  ReviewRecord,
} from '@processia/appgen';
import {
  appGenerationChecks,
  appGenerationReviews,
  appGenerations,
  appGenerationTasks,
  withMission,
  type Database,
} from '@processia/db';
import { count, eq, sql } from 'drizzle-orm';

type TaskRow = typeof appGenerationTasks.$inferSelect;
type GenerationRow = typeof appGenerations.$inferSelect;

export function taskFromRow(row: TaskRow): GenerationTask {
  return {
    id: row.id,
    seq: row.seq,
    key: row.key,
    kind: row.kind as GenerationTask['kind'],
    title: row.title,
    status: row.status as GenerationTask['status'],
    plan: (row.plan ?? null) as PlanTask | null,
    commit: row.commitSha,
    costEur: Number(row.costEur),
    aiCallId: row.aiCallId,
    changedPaths: row.changedPaths,
    missingDependencies: row.missingDependencies,
    error: row.error,
  };
}

export function reviewFromRow(row: typeof appGenerationReviews.$inferSelect): ReviewRecord {
  return {
    revision: row.revision,
    verdict: row.verdict as ReviewRecord['verdict'],
    summary: row.summary,
    findings: row.findings as ReviewFinding[],
    costEur: Number(row.costEur),
    aiCallId: row.aiCallId,
  };
}

export function stateFromRow(row: GenerationRow): GenerationState {
  return {
    id: row.id,
    missionId: row.missionId,
    status: row.status as GenerationState['status'],
    capEur: Number(row.capEur),
    spentEur: Number(row.spentEur),
    branch: row.branch,
    modelVersion: row.modelVersion,
    previousModelVersion: row.previousModelVersion,
    fixRounds: row.fixRounds,
    checksDue: row.checksDue,
    planSummary: row.planSummary,
    estimateEur: row.estimateEur === null ? null : Number(row.estimateEur),
    errorCode: row.errorCode as GenerationState['errorCode'],
    errorDetail: row.errorDetail,
    correctionId: row.correctionId,
  };
}

/** Persistance d'une génération sous le contexte RLS de sa mission : chaque écriture est durable. */
export class DbGenerationStore implements GenerationStore {
  state: GenerationState;
  tasks: GenerationTask[];
  reviews: ReviewRecord[];
  checkRounds: number;

  private constructor(
    private readonly db: Database,
    state: GenerationState,
    tasks: GenerationTask[],
    reviews: ReviewRecord[],
    checkRounds: number,
  ) {
    this.state = state;
    this.tasks = tasks;
    this.reviews = reviews;
    this.checkRounds = checkRounds;
  }

  static async load(
    db: Database,
    missionId: string,
    generationId: string,
  ): Promise<DbGenerationStore> {
    return withMission(db, missionId, async (tx) => {
      const [row] = await tx
        .select()
        .from(appGenerations)
        .where(eq(appGenerations.id, generationId));
      if (row === undefined) throw new Error('Génération introuvable.');
      const tasks = await tx
        .select()
        .from(appGenerationTasks)
        .where(eq(appGenerationTasks.generationId, generationId))
        .orderBy(appGenerationTasks.seq);
      const reviews = await tx
        .select()
        .from(appGenerationReviews)
        .where(eq(appGenerationReviews.generationId, generationId))
        .orderBy(appGenerationReviews.createdAt);
      const [checks] = await tx
        .select({ n: count() })
        .from(appGenerationChecks)
        .where(eq(appGenerationChecks.generationId, generationId));
      return new DbGenerationStore(
        db,
        stateFromRow(row),
        tasks.map(taskFromRow),
        reviews.map(reviewFromRow),
        checks?.n ?? 0,
      );
    });
  }

  async patch(change: Partial<Omit<GenerationState, 'id' | 'missionId'>>): Promise<void> {
    const next = { ...this.state, ...change };
    await withMission(this.db, this.state.missionId, (tx) =>
      tx
        .update(appGenerations)
        .set({
          status: next.status,
          spentEur: next.spentEur.toFixed(6),
          estimateEur: next.estimateEur === null ? null : next.estimateEur.toFixed(4),
          planSummary: next.planSummary,
          fixRounds: next.fixRounds,
          checksDue: next.checksDue,
          errorCode: next.errorCode,
          errorDetail: next.errorDetail,
          correctionId: next.correctionId,
          // Marqueur d'achèvement : posé à la première fin réussie, jamais effacé par une correction.
          ...(next.status === 'completed'
            ? { completedAt: sql`coalesce(${appGenerations.completedAt}, now())` }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(appGenerations.id, this.state.id)),
    );
    this.state = next;
  }

  async setPlan(summary: string, plan: PlanTask[], estimateEur: number | null): Promise<void> {
    const rows = await withMission(this.db, this.state.missionId, async (tx) => {
      await tx.delete(appGenerationTasks).where(eq(appGenerationTasks.generationId, this.state.id));
      return tx
        .insert(appGenerationTasks)
        .values(
          plan.map((task, index) => ({
            missionId: this.state.missionId,
            generationId: this.state.id,
            seq: index + 1,
            key: task.key,
            kind: 'write',
            title: task.title,
            plan: task,
          })),
        )
        .returning();
    });
    this.tasks = rows.sort((a, b) => a.seq - b.seq).map(taskFromRow);
    await this.patch({ planSummary: summary, estimateEur });
  }

  async saveTask(task: GenerationTask): Promise<void> {
    await withMission(this.db, this.state.missionId, (tx) =>
      tx
        .update(appGenerationTasks)
        .set({
          status: task.status,
          commitSha: task.commit,
          costEur: task.costEur.toFixed(6),
          aiCallId: task.aiCallId,
          changedPaths: task.changedPaths,
          missingDependencies: task.missingDependencies,
          error: task.error,
          updatedAt: new Date(),
        })
        .where(eq(appGenerationTasks.id, task.id)),
    );
    this.tasks = this.tasks.map((t) => (t.id === task.id ? task : t));
  }

  async addFixTask(title: string): Promise<GenerationTask> {
    const fixes = this.tasks.filter((t) => t.kind === 'fix').length + 1;
    const seq = this.tasks.reduce((max, t) => Math.max(max, t.seq), 0) + 1;
    const [row] = await withMission(this.db, this.state.missionId, (tx) =>
      tx
        .insert(appGenerationTasks)
        .values({
          missionId: this.state.missionId,
          generationId: this.state.id,
          seq,
          key: `F${String(fixes).padStart(2, '0')}`,
          kind: 'fix',
          title,
        })
        .returning(),
    );
    if (row === undefined) throw new Error('Insertion de la correction impossible.');
    const task = taskFromRow(row);
    this.tasks = [...this.tasks, task];
    return task;
  }

  async recordCheck(round: number, report: CheckReport, revision: string): Promise<void> {
    await withMission(this.db, this.state.missionId, (tx) =>
      tx.insert(appGenerationChecks).values({
        missionId: this.state.missionId,
        generationId: this.state.id,
        round,
        status: report.status,
        revision,
        report,
        reportKey: report.reportKey,
        simulated: report.simulated,
      }),
    );
    this.checkRounds += 1;
  }

  async recordReview(review: ReviewRecord): Promise<void> {
    await withMission(this.db, this.state.missionId, (tx) =>
      tx.insert(appGenerationReviews).values({
        missionId: this.state.missionId,
        generationId: this.state.id,
        revision: review.revision,
        verdict: review.verdict,
        summary: review.summary,
        findings: review.findings,
        costEur: review.costEur.toFixed(6),
        aiCallId: review.aiCallId,
      }),
    );
    this.reviews = [...this.reviews, review];
  }
}
