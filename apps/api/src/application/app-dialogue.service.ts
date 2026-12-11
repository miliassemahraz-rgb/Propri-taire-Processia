import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AiError,
  AppEditError,
  appEditPipeline,
  buildAppEditChangeSet,
  buildAppEditInput,
  type AppEditPlan,
} from '@processia/ai';
import type {
  AppDialogueDto,
  AppDialogueMessageDto,
  AppIssueDto,
  AppProposalDto,
  AppProposalStatus,
  ApplyAppProposalResult,
  SendAppMessageResult,
} from '@processia/contracts';
import { appDialogueMessages, appProposals, type MissionTx } from '@processia/db';
import {
  applyAppChangeSet,
  rebaseAppChangeSet,
  type AppChangeSet,
  type AppCoherenceIssue,
  type AppModelDiff,
  type StatusActor,
} from '@processia/model';
import { and, desc, eq } from 'drizzle-orm';
import { AiService } from '../ai/ai.service.js';
import { AuthError } from '../auth/errors.js';
import { CLOCK, type Clock } from '../auth/services.js';
import { ModelService } from '../model/model.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { AppModelService } from './app-model.service.js';

const LIST_LIMIT = 100;
const HISTORY_LIMIT = 6;
const HISTORY_SCAN = 12;

type ProposalRow = typeof appProposals.$inferSelect;
type MessageRow = typeof appDialogueMessages.$inferSelect;

const toIssues = (issues: AppCoherenceIssue[]): AppIssueDto[] =>
  issues.map((w) => ({
    code: w.code,
    severity: w.severity,
    elementId: w.elementId,
    message: w.message,
    ...(w.path === undefined ? {} : { path: w.path }),
    ...(w.relatedIds === undefined ? {} : { relatedIds: w.relatedIds }),
  }));

const messageDto = (row: MessageRow): AppDialogueMessageDto => ({
  id: row.id,
  role: row.role as AppDialogueMessageDto['role'],
  content: row.content,
  authorId: row.authorId,
  proposalId: row.proposalId,
  createdAt: row.createdAt.toISOString(),
});

/**
 * Dialogue de la page « Conception » (WP-29, `app.edit`) : le consultant écrit une consigne, le
 * pipeline la traduit en actions, `buildAppEditChangeSet` en ChangeSet ; le ChangeSet devient une
 * proposition en aperçu (`app_proposals`). Rien n'est écrit dans le modèle avant « Appliquer ».
 */
@Injectable()
export class AppDialogueService {
  private readonly logger = new Logger(AppDialogueService.name);

  constructor(
    @Inject(AppModelService) private readonly apps: AppModelService,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(AiService) private readonly ai: AiService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ propositions

  private dto(
    row: ProposalRow,
    adaptedToVersion: number | null = null,
    changeSet: unknown = row.changeSet,
  ): AppProposalDto {
    return {
      id: row.id,
      baseVersion: row.baseVersion,
      instruction: row.instruction,
      changeSet: changeSet as AppChangeSet,
      explanation: row.explanation,
      diff: (row.diff ?? null) as AppModelDiff | null,
      warnings: (row.warnings ?? []) as AppIssueDto[],
      status: row.status as AppProposalStatus,
      createdBy: row.createdBy,
      appliedVersion: row.appliedVersion,
      createdAt: row.createdAt.toISOString(),
      adaptedToVersion,
    };
  }

  private async find(tx: MissionTx, missionId: string, id: string): Promise<ProposalRow> {
    const [row] = await tx
      .select()
      .from(appProposals)
      .where(and(eq(appProposals.missionId, missionId), eq(appProposals.id, id)))
      .limit(1);
    if (row === undefined) throw new AuthError('NOT_FOUND');
    return row;
  }

  private async setStatus(
    tx: MissionTx,
    id: string,
    status: AppProposalStatus,
    appliedVersion?: number,
  ): Promise<ProposalRow | undefined> {
    const [row] = await tx
      .update(appProposals)
      .set({ status, ...(appliedVersion === undefined ? {} : { appliedVersion }) })
      .where(eq(appProposals.id, id))
      .returning();
    return row;
  }

  /** Crée une proposition : l'aperçu est calculé sur sa version de départ. */
  private async createProposal(
    tx: MissionTx,
    missionId: string,
    input: {
      baseVersion: number;
      instruction: string;
      changeSet: AppChangeSet;
      explanation: string;
      createdBy: string;
      aiCallId: string | null;
    },
  ): Promise<AppProposalDto> {
    const base = await this.apps.loadModel(tx, missionId, input.baseVersion);
    const preview = applyAppChangeSet(base, input.changeSet, {
      newId: this.apps.newId,
      at: this.clock.now().toISOString(),
      actor: 'consultant',
    });
    if (!preview.ok) throw new AuthError('CHANGESET_INVALID', preview.errors);
    const [row] = await tx
      .insert(appProposals)
      .values({
        missionId,
        baseVersion: input.baseVersion,
        instruction: input.instruction,
        changeSet: input.changeSet,
        explanation: input.explanation,
        diff: preview.diff,
        warnings: toIssues(preview.warnings),
        status: 'pending',
        createdBy: input.createdBy,
        aiCallId: input.aiCallId,
      })
      .returning();
    if (row === undefined) throw new Error('Insertion de la proposition sans retour.');
    return this.dto(row);
  }

  /** Aperçu : recalculé sur la tête si le ChangeSet s'y rebase, sinon la proposition devient périmée. */
  async preview(ctx: MissionContext, id: string): Promise<AppProposalDto> {
    return ctx.run((tx) => this.previewInTx(tx, ctx.missionId, id));
  }

  private async previewInTx(tx: MissionTx, missionId: string, id: string): Promise<AppProposalDto> {
    const row = await this.find(tx, missionId, id);
    if (row.status !== 'pending') return this.dto(row);
    const head = await this.apps.headVersion(tx, missionId);
    if (row.baseVersion === head) return this.dto(row);
    const model = await this.apps.loadModel(tx, missionId, head);
    const diffs = await this.apps.loadDiffs(tx, missionId, row.baseVersion + 1, head);
    const rebased = rebaseAppChangeSet(row.changeSet as AppChangeSet, diffs, head);
    const applied = rebased.ok
      ? applyAppChangeSet(model, rebased.cs, {
          newId: this.apps.newId,
          at: this.clock.now().toISOString(),
          actor: 'consultant',
        })
      : null;
    if (applied === null || !applied.ok) {
      const stale = await this.setStatus(tx, id, 'stale');
      return this.dto(stale ?? row);
    }
    return {
      ...this.dto(row, head, rebased.ok ? rebased.cs : row.changeSet),
      diff: applied.diff,
      warnings: toIssues(applied.warnings),
    };
  }

  /** « Appliquer » : décision humaine. Une proposition devenue inapplicable passe en `stale` (409). */
  async apply(ctx: MissionContext, userId: string, id: string): Promise<ApplyAppProposalResult> {
    const actor: StatusActor = ctx.missionRole === 'manager' ? 'mission_lead' : 'consultant';
    const outcome = await ctx.run(
      async (tx): Promise<{ ok: ApplyAppProposalResult } | { stale: AuthError }> => {
        const row = await this.find(tx, ctx.missionId, id);
        if (row.status !== 'pending') throw new AuthError('CONFLICT', { status: row.status });
        try {
          const result = await tx.transaction(async (inner) =>
            this.apps.commitInTx(
              Object.assign(inner, { missionScoped: true as const }),
              ctx.missionId,
              row.changeSet as AppChangeSet,
              { userId, actor, aiCallId: row.aiCallId },
            ),
          );
          const updated = await this.setStatus(tx, id, 'applied', result.version);
          return { ok: { version: result.version, proposal: this.dto(updated ?? row) } };
        } catch (error) {
          if (
            error instanceof AuthError &&
            (error.code === 'STALE' || error.code === 'CHANGESET_INVALID')
          ) {
            await this.setStatus(tx, id, 'stale');
            return { stale: error };
          }
          throw error;
        }
      },
    );
    if ('stale' in outcome) throw outcome.stale;
    return outcome.ok;
  }

  async discard(ctx: MissionContext, id: string): Promise<AppProposalDto> {
    return ctx.run(async (tx) => {
      const row = await this.find(tx, ctx.missionId, id);
      if (row.status !== 'pending') throw new AuthError('CONFLICT', { status: row.status });
      const updated = await this.setStatus(tx, id, 'discarded');
      return this.dto(updated ?? row);
    });
  }

  // ------------------------------------------------------------------ dialogue

  async list(ctx: MissionContext): Promise<AppDialogueDto> {
    return ctx.run(async (tx) => {
      const rows = await tx
        .select()
        .from(appDialogueMessages)
        .where(eq(appDialogueMessages.missionId, ctx.missionId))
        .orderBy(desc(appDialogueMessages.createdAt), desc(appDialogueMessages.id))
        .limit(LIST_LIMIT);
      const messages = rows.reverse().map(messageDto);
      const ids = [
        ...new Set(messages.flatMap((m) => (m.proposalId === null ? [] : [m.proposalId]))),
      ];
      const proposals: AppProposalDto[] = [];
      for (const id of ids) proposals.push(await this.previewInTx(tx, ctx.missionId, id));
      return { messages, proposals };
    });
  }

  async send(ctx: MissionContext, userId: string, text: string): Promise<SendAppMessageResult> {
    const prepared = await ctx.run(async (tx) => {
      const history = await this.history(tx, ctx.missionId, userId);
      const user = await this.insertMessage(tx, ctx.missionId, {
        role: 'user',
        content: text,
        authorId: userId,
      });
      return { user, history };
    });
    const answer = await this.answer(ctx, userId, text, prepared.history);
    return { messages: [prepared.user, answer.message], proposal: answer.proposal };
  }

  /** « Régénérer » : relance le pipeline avec la consigne d'une proposition périmée. */
  async regenerate(ctx: MissionContext, userId: string, id: string): Promise<SendAppMessageResult> {
    const row = await ctx.run((tx) => this.find(tx, ctx.missionId, id));
    if (row.status !== 'stale') throw new AuthError('CONFLICT', { status: row.status });
    const answer = await this.answer(ctx, userId, row.instruction, []);
    return { messages: [answer.message], proposal: answer.proposal };
  }

  private async answer(
    ctx: MissionContext,
    userId: string,
    instruction: string,
    history: { role: 'user' | 'assistant'; content: string }[],
  ): Promise<{ message: AppDialogueMessageDto; proposal: AppProposalDto | null }> {
    const { app, toBe } = await ctx.run(async (tx) => ({
      app: (await this.apps.getModel(tx, ctx.missionId)).model,
      toBe: (await this.models.getModel(tx, ctx.missionId)).model,
    }));
    if (Object.keys(app.elements).length === 0) {
      return this.say(
        ctx,
        userId,
        'assistant',
        'Le modèle de l’application est vide : lancez d’abord la proposition.',
      );
    }
    let plan: AppEditPlan;
    let aiCallId: string | null;
    try {
      const run = await this.ai.run(
        appEditPipeline,
        buildAppEditInput({ app, toBe, instruction, history }),
        { missionId: ctx.missionId, userId },
      );
      plan = run.output;
      aiCallId = run.callId;
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      this.logger.warn(`app.edit en échec : ${error.code}`);
      return this.say(
        ctx,
        userId,
        'system',
        `L’assistant n’a pas pu traiter la consigne (${error.code}). Réessayez dans un instant.`,
      );
    }
    if (plan.clarification !== undefined || plan.actions.length === 0) {
      return this.say(
        ctx,
        userId,
        'assistant',
        plan.clarification ?? 'Je n’ai trouvé aucune modification à proposer pour cette consigne.',
      );
    }
    return ctx.run(async (tx) => {
      // La tête a pu avancer pendant l'appel : le plan est traduit sur la version actuelle.
      const { model } = await this.apps.getModel(tx, ctx.missionId);
      let changeSet: AppChangeSet;
      try {
        changeSet = buildAppEditChangeSet({
          app: model,
          toBe,
          plan,
          instruction,
          userId,
          aiCallId,
          at: this.clock.now().toISOString(),
        });
      } catch (error) {
        if (!(error instanceof AppEditError)) throw error;
        const reason = error.issues.map((i) => i.message).join(' ');
        const message = await this.insertMessage(tx, ctx.missionId, {
          role: 'assistant',
          content: `Je ne peux pas traduire cette consigne en modification : ${reason}`,
          authorId: userId,
        });
        return { message, proposal: null };
      }
      let proposal: AppProposalDto;
      try {
        proposal = await this.createProposal(tx, ctx.missionId, {
          baseVersion: model.version,
          instruction,
          changeSet,
          explanation: plan.explanation,
          createdBy: userId,
          aiCallId,
        });
      } catch (error) {
        if (!(error instanceof AuthError) || error.code !== 'CHANGESET_INVALID') throw error;
        const details = (error.getResponse() as { details?: { message: string }[] }).details ?? [];
        const message = await this.insertMessage(tx, ctx.missionId, {
          role: 'assistant',
          content: `Le modèle refuserait cette modification : ${details.map((d) => d.message).join(' ')}`,
          authorId: userId,
        });
        return { message, proposal: null };
      }
      const message = await this.insertMessage(tx, ctx.missionId, {
        role: 'assistant',
        content: plan.explanation,
        authorId: userId,
        proposalId: proposal.id,
      });
      return { message, proposal };
    });
  }

  private async say(
    ctx: MissionContext,
    userId: string,
    role: 'assistant' | 'system',
    content: string,
  ): Promise<{ message: AppDialogueMessageDto; proposal: null }> {
    const message = await ctx.run((tx) =>
      this.insertMessage(tx, ctx.missionId, { role, content, authorId: userId }),
    );
    return { message, proposal: null };
  }

  private async insertMessage(
    tx: MissionTx,
    missionId: string,
    value: {
      role: 'user' | 'assistant' | 'system';
      content: string;
      authorId: string;
      proposalId?: string;
    },
  ): Promise<AppDialogueMessageDto> {
    const [row] = await tx
      .insert(appDialogueMessages)
      .values({
        missionId,
        authorId: value.authorId,
        role: value.role,
        content: value.content,
        proposalId: value.proposalId ?? null,
      })
      .returning();
    if (row === undefined) throw new Error('Insertion du message sans retour.');
    return messageDto(row);
  }

  /** Échanges qui précisent la consigne en cours : depuis la dernière proposition ou le dernier incident. */
  private async history(
    tx: MissionTx,
    missionId: string,
    userId: string,
  ): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
    const rows = await tx
      .select()
      .from(appDialogueMessages)
      .where(
        and(eq(appDialogueMessages.missionId, missionId), eq(appDialogueMessages.authorId, userId)),
      )
      .orderBy(desc(appDialogueMessages.createdAt), desc(appDialogueMessages.id))
      .limit(HISTORY_SCAN);
    const kept: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const row of rows) {
      if (row.role === 'system' || row.proposalId !== null) break;
      kept.push({ role: row.role as 'user' | 'assistant', content: row.content });
      if (kept.length >= HISTORY_LIMIT) break;
    }
    return kept.reverse();
  }
}
