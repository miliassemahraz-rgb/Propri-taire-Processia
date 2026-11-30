import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { toBpmnCombined } from '@processia/bpmn';
import {
  MISSION_MESSAGES_CHANNEL,
  NOTIFICATION_KINDS,
  type CascadePreviewDto,
  type CloseToBeResult,
  type DecideOptimisationRequest,
  type DecideOptimisationResult,
  type MissionPhase,
  type SubmissionStatus,
  type SubmissionUpdatedMessage,
  type ToBeClosureBlockerDto,
  type ToBeConflictReason,
  type ToBeDecisionDto,
  type ToBeOptimisationDto,
  type ToBeRefDto,
  type ToBeReviewDto,
  type ToBeState,
} from '@processia/contracts';
import {
  auditLog,
  missionMembers,
  missions,
  modelVersions,
  optimisationDecisions,
  users,
  validationSubmissions,
  type MissionTx,
} from '@processia/db';
import { t } from '@processia/i18n';
import {
  activeDecisions,
  applyDecision,
  closureBlockers,
  composeFinalToBe,
  decisionGraph,
  dependentsOf,
  exclusiveAcceptedPeer,
  isQuickWin,
  optimisationStates,
  previewCascade,
  touchedIds,
  type BusinessModel,
  type Element,
  type Optimisation,
} from '@processia/model';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { AuthError } from '../auth/errors.js';
import { CLOCK, type Clock } from '../auth/services.js';
import { ModelService } from '../model/model.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { MissionContext } from '../policy/mission-context.js';
import { loadDecisions, type StoredDecision } from './decisions.js';
import { PHASE_AFTER_TOBE_CLOSURE, phaseRank } from './scope.js';
import { SubmissionsService, type Viewer } from './submissions.service.js';

type SubmissionRow = typeof validationSubmissions.$inferSelect;

const EXCERPT = 200;

const ref = (e: { id: string; code: string; label: string }): ToBeRefDto => ({
  id: e.id,
  code: e.code,
  label: e.label,
});

const conflict = (reason: ToBeConflictReason, extra: Record<string, unknown> = {}): AuthError =>
  new AuthError('CONFLICT', { reason, ...extra });

/**
 * Validation du TO-BE élément par élément (WP-23, spécification 2.7). Le validateur lit la version
 * figée de la soumission `to_be` (optimisations confirmées, dépendances comprises) et décide chaque
 * optimisation : `applyDecision` (packages/model) pose la décision et la cascade ; le refus d'une
 * optimisation qui en entraîne d'autres n'est enregistré que si le validateur a vu la cascade
 * (aperçu, puis liste confirmée). Les décisions restent modifiables jusqu'à la clôture ; elles se
 * poursuivent d'une manche à l'autre. La clôture recompose le TO-BE (`composeFinalToBe`) en une
 * version `to_be_composition` avec la disposition des diagrammes, et ferme la soumission.
 */
@Injectable()
export class ToBeService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(SubmissionsService) private readonly submissions: SubmissionsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  // ------------------------------------------------------------------ lecture

  async review(ctx: MissionContext, viewer: Viewer, submissionId: string): Promise<ToBeReviewDto> {
    return ctx.run(async (tx) => {
      const row = await this.toBeSubmission(tx, viewer, submissionId);
      return this.buildReview(tx, ctx.missionId, row, viewer);
    });
  }

  /** Optimisations qui seraient refusées en cascade si `optimisationId` l'est, avec leur état. */
  async cascade(
    ctx: MissionContext,
    viewer: Viewer,
    submissionId: string,
    optimisationId: string,
  ): Promise<CascadePreviewDto> {
    return ctx.run(async (tx) => {
      const row = await this.toBeSubmission(tx, viewer, submissionId);
      const frozen = await this.models.loadModel(tx, ctx.missionId, row.modelVersion);
      const target = this.inScope(frozen, optimisationId);
      const preview = previewCascade(
        decisionGraph(frozen),
        await loadDecisions(tx),
        optimisationId,
      );
      if (!preview.ok) throw new AuthError('NOT_FOUND');
      return {
        optimisation: ref(target),
        affected: preview.preview.affected.map((a) => ({
          ...ref(frozen.elements[a.optimisationId] as Optimisation),
          state: a.current,
        })),
      };
    });
  }

  // ------------------------------------------------------------------ décision

  async decide(
    ctx: MissionContext,
    user: { id: string; name: string },
    submissionId: string,
    optimisationId: string,
    request: DecideOptimisationRequest,
  ): Promise<DecideOptimisationResult> {
    const viewer: Viewer = { userId: user.id, isValidator: true };
    return ctx.run(async (tx) => {
      await this.models.lockHead(tx, ctx.missionId);
      const row = await this.toBeSubmission(tx, viewer, submissionId);
      if (row.status === 'closed') throw conflict('TOBE_CLOSED');
      if (row.status !== 'submitted') throw new AuthError('CONFLICT', { reason: 'NOT_SUBMITTED' });
      const frozen = await this.models.loadModel(tx, ctx.missionId, row.modelVersion);
      const target = this.inScope(frozen, optimisationId);
      const graph = decisionGraph(frozen);
      const before = await loadDecisions(tx);

      if (request.value === 'accepted') {
        const peer = exclusiveAcceptedPeer(frozen, optimisationId, before);
        if (peer !== null) {
          throw conflict('ALTERNATIVE_EXCLUSIVE', {
            code: (frozen.elements[peer] as Optimisation).code,
          });
        }
      } else {
        // Le validateur doit avoir vu la cascade : la liste confirmée est celle d'aujourd'hui.
        const preview = previewCascade(graph, before, optimisationId);
        if (!preview.ok) throw new AuthError('NOT_FOUND');
        const expected = preview.preview.affected.map((a) => a.optimisationId).sort();
        const seen = [...(request.cascadeIds ?? [])].sort();
        if (expected.length !== seen.length || expected.some((id, i) => id !== seen[i])) {
          throw conflict('CASCADE_CHANGED', {
            affected: expected.map((id) => (frozen.elements[id] as Optimisation).code),
          });
        }
      }

      const at = this.clock.now();
      const applied = applyDecision(
        graph,
        before,
        {
          optimisationId,
          value: request.value,
          submissionId: row.id,
          by: user.id,
          at: at.toISOString(),
          ...(request.comment === undefined || request.comment === ''
            ? {}
            : { comment: request.comment }),
        },
        { newId: () => randomUUID() },
      );
      if (!applied.ok) {
        if (applied.error.code === 'DEPENDENCY_REJECTED') {
          throw conflict('DEPENDENCY_REJECTED', {
            dependencies: applied.error.dependencyIds.map(
              (id) => (frozen.elements[id] as Optimisation).code,
            ),
          });
        }
        throw new AuthError('CONFLICT', { reason: applied.error.code });
      }

      // Décisions remplacées : `superseded_at` ; décisions nouvelles : insertion.
      const wasActive = new Set(
        before.filter((b) => b.supersededAt === undefined).map((b) => b.id),
      );
      const replaced = applied.decisions.filter(
        (d) => wasActive.has(d.id) && d.supersededAt !== undefined,
      );
      for (const d of replaced) {
        await tx
          .update(optimisationDecisions)
          .set({ supersededAt: at })
          .where(eq(optimisationDecisions.id, d.id));
      }
      if (applied.created.length > 0) {
        await tx.insert(optimisationDecisions).values(
          applied.created.map((d) => ({
            id: d.id,
            missionId: ctx.missionId,
            submissionId: d.submissionId,
            optimisationId: d.optimisationId,
            value: d.value,
            cause: d.cause,
            cascadeFrom: d.cascadeFrom ?? null,
            comment: d.comment ?? null,
            by: user.id,
            at,
          })),
        );
        await tx.insert(auditLog).values(
          applied.created.map((d) => {
            const o = frozen.elements[d.optimisationId] as Optimisation;
            return {
              actorId: user.id,
              missionId: ctx.missionId,
              action: 'optimisation.decided',
              target: `optimisation:${o.id}`,
              payload: {
                code: o.code,
                value: d.value,
                cause: d.cause,
                ...(d.cascadeFrom === undefined
                  ? {}
                  : {
                      cascadeFrom: d.cascadeFrom,
                      cascadeFromCode: (frozen.elements[d.cascadeFrom] as Optimisation).code,
                    }),
                ...(d.comment === undefined ? {} : { comment: d.comment }),
                submissionId: row.id,
                round: row.round,
              },
            };
          }),
        );
      }

      if (request.value === 'rejected') {
        await this.notifications.create(tx, {
          userIds: await this.teamIds(tx, ctx.missionId),
          missionId: ctx.missionId,
          kind: NOTIFICATION_KINDS.optimisationRefused,
          payload: {
            submissionId: row.id,
            optimisationCode: target.code,
            optimisationLabel: target.label,
            cascadeCount: applied.cascaded.length,
            validatorName: user.name,
            excerpt: (request.comment ?? '').slice(0, EXCERPT),
          },
          email: false,
        });
      }
      await this.broadcast(tx, ctx.missionId, row.id, 'submitted');
      return {
        cascaded: applied.cascaded.map((id) => ref(frozen.elements[id] as Optimisation)),
        review: await this.buildReview(tx, ctx.missionId, row, viewer),
      };
    });
  }

  // ------------------------------------------------------------------ clôture

  /**
   * Clôture la validation du TO-BE : toutes les optimisations sont décidées et toute dépendance
   * d'une optimisation acceptée est acceptée. Le TO-BE est recomposé à partir des seules
   * optimisations acceptées (`to_be_composition`), les diagrammes reçoivent leur disposition, la
   * soumission passe à `closed`. Une seule transaction.
   */
  async close(
    ctx: MissionContext,
    user: { id: string; name: string },
    submissionId: string,
    comment: string | undefined,
  ): Promise<CloseToBeResult> {
    const viewer: Viewer = { userId: user.id, isValidator: true };
    return ctx.run(async (tx) => {
      await this.models.lockHead(tx, ctx.missionId);
      const row = await this.toBeSubmission(tx, viewer, submissionId);
      if (row.status === 'closed') throw conflict('TOBE_CLOSED');
      if (row.status !== 'submitted') throw new AuthError('CONFLICT', { reason: 'NOT_SUBMITTED' });
      const decisions = await loadDecisions(tx);
      const at = this.clock.now();

      const { commit, built } = await this.models.commitComposition(
        tx,
        ctx.missionId,
        async (head) => {
          const composed = composeFinalToBe({
            model: head,
            decisions,
            submissionId: row.id,
            by: user.id,
            at: at.toISOString(),
          });
          if (!composed.ok) {
            const codeOf = (id: string): string | undefined =>
              (head.elements[id] as Optimisation | undefined)?.code;
            if (composed.error.code === 'CLOSURE_BLOCKED') {
              throw conflict('CLOSURE_BLOCKED', {
                blockers: composed.error.blockers.map((b) => ({
                  code: b.code,
                  optimisation: codeOf(b.optimisationId),
                  ...(b.code === 'DEPENDENCY_NOT_ACCEPTED'
                    ? { dependencies: b.dependencyIds.map(codeOf) }
                    : {}),
                })),
              });
            }
            // Recomposition impossible : de quoi guider le validateur (message dans l'interface).
            const failed = composed.error;
            throw conflict('COMPOSITION_FAILED', {
              detail: failed.code,
              ...('optimisationId' in failed
                ? { optimisation: codeOf(failed.optimisationId) }
                : {}),
            });
          }
          // Disposition des diagrammes du TO-BE : les positions se lisent ensuite par version.
          const { layoutOps } = await toBpmnCombined(composed.model);
          const layout = { ...composed.model.layout };
          for (const op of layoutOps) {
            if (op.op === 'set_layout') {
              layout[op.diagram] = { ...(layout[op.diagram] ?? {}), ...op.positions };
            }
          }
          return {
            model: { ...composed.model, layout },
            summary: t('validation.toBe.compositionSummary', {
              round: row.round,
              accepted: composed.acceptedIds.length,
              rejected: composed.rejectedIds.length,
            }),
            acceptedCount: composed.acceptedIds.length,
            rejectedCount: composed.rejectedIds.length,
          };
        },
        { userId: user.id, actor: 'validator' },
      );

      const [updated] = await tx
        .update(validationSubmissions)
        .set({
          status: 'closed',
          decidedBy: user.id,
          decidedAt: at,
          ...(comment === undefined || comment === '' ? {} : { comment }),
        })
        .where(eq(validationSubmissions.id, row.id))
        .returning();
      // La mission entre dans la conception de l'application (jamais de retour en arrière ici).
      const [mission] = await tx
        .select({ phase: missions.phase })
        .from(missions)
        .where(eq(missions.id, ctx.missionId));
      let phase = (mission?.phase ?? ctx.phase) as MissionPhase;
      if (phaseRank(phase) < phaseRank(PHASE_AFTER_TOBE_CLOSURE)) {
        await tx
          .update(missions)
          .set({ phase: PHASE_AFTER_TOBE_CLOSURE })
          .where(eq(missions.id, ctx.missionId));
        phase = PHASE_AFTER_TOBE_CLOSURE;
      }
      await tx.insert(auditLog).values({
        actorId: user.id,
        missionId: ctx.missionId,
        action: 'tobe.closed',
        target: `submission:${row.id}`,
        payload: {
          round: row.round,
          version: commit.version,
          accepted: built.acceptedCount,
          rejected: built.rejectedCount,
          phase,
        },
      });
      await this.notifications.create(tx, {
        userIds: await this.teamIds(tx, ctx.missionId),
        missionId: ctx.missionId,
        kind: NOTIFICATION_KINDS.validated,
        payload: {
          submissionId: row.id,
          kind: 'to_be',
          kindLabel: t('validation.kind.to_be'),
          round: row.round,
          version: commit.version,
          validatorName: user.name,
        },
        email: true,
      });
      await this.broadcast(tx, ctx.missionId, row.id, 'closed');
      const submission = await this.submissions.toDto(tx, ctx.missionId, updated ?? row, viewer);
      return {
        version: commit.version,
        acceptedCount: built.acceptedCount,
        rejectedCount: built.rejectedCount,
        diagrams: Object.keys(built.model.layout).sort(),
        phase,
        submission,
      };
    });
  }

  // ------------------------------------------------------------------ interne

  private async toBeSubmission(
    tx: MissionTx,
    viewer: Viewer,
    submissionId: string,
  ): Promise<SubmissionRow> {
    const row = await this.submissions.load(tx, submissionId, viewer);
    if (row.kind !== 'to_be') throw new AuthError('NOT_FOUND');
    return row;
  }

  private inScope(frozen: BusinessModel, optimisationId: string): Optimisation {
    const element = frozen.elements[optimisationId];
    if (
      element?.kind !== 'optimisation' ||
      !decisionGraph(frozen).some((n) => n.id === optimisationId)
    ) {
      throw new AuthError('NOT_FOUND');
    }
    return element;
  }

  private async teamIds(tx: MissionTx, missionId: string): Promise<string[]> {
    const rows = await tx
      .select({ userId: missionMembers.userId })
      .from(missionMembers)
      .where(
        and(
          eq(missionMembers.missionId, missionId),
          inArray(missionMembers.missionRole, ['manager', 'consultant']),
        ),
      );
    return rows.map((r) => r.userId);
  }

  private async broadcast(
    tx: MissionTx,
    missionId: string,
    submissionId: string,
    status: SubmissionStatus,
  ): Promise<void> {
    const message: SubmissionUpdatedMessage = {
      type: 'submission.updated',
      missionId,
      submissionId,
      status,
    };
    await tx.execute(
      sql`select pg_notify(${MISSION_MESSAGES_CHANNEL}, ${JSON.stringify(message)})`,
    );
  }

  /** Contenu de la version figée, état et décision de chaque optimisation (vue du validateur). */
  private async buildReview(
    tx: MissionTx,
    missionId: string,
    row: SubmissionRow,
    viewer: Viewer,
  ): Promise<ToBeReviewDto> {
    const frozen = await this.models.loadModel(tx, missionId, row.modelVersion);
    // Alternatives déjà proposées dans le travail en cours : l'équipe seulement, jamais le validateur.
    const proposed = new Set<string>();
    if (!viewer.isValidator) {
      const head = await this.models.getModel(tx, missionId);
      for (const e of Object.values(head.model.elements)) {
        if (e.kind === 'optimisation' && e.alternativeOf !== undefined)
          proposed.add(e.alternativeOf);
      }
    }
    const decisions = await loadDecisions(tx);
    const graph = decisionGraph(frozen);
    const inScope = new Set(graph.map((n) => n.id));
    const scoped = decisions.filter((d) => inScope.has(d.optimisationId));
    const active = activeDecisions(scoped) as Map<string, StoredDecision>;
    const states = optimisationStates(graph, scoped);
    const byCode = (a: { code: string }, b: { code: string }): number =>
      a.code.localeCompare(b.code, 'en', { numeric: true });
    const optimisations = graph.map((n) => frozen.elements[n.id] as Optimisation).sort(byCode);
    const refOf = (id: string): ToBeRefDto | null => {
      const e = frozen.elements[id];
      return e === undefined ? null : ref(e);
    };
    const refs = (ids: readonly string[]): ToBeRefDto[] =>
      ids.flatMap((id) => {
        const r = refOf(id);
        return r === null ? [] : [r];
      });

    const userIds = [...new Set([...active.values()].map((d) => d.by))];
    const names = new Map(
      userIds.length === 0
        ? []
        : (
            await tx
              .select({ id: users.id, name: users.displayName })
              .from(users)
              .where(inArray(users.id, userIds))
          ).map((u) => [u.id, u.name]),
    );
    const alternativesOf = new Map<string, ToBeRefDto[]>();
    for (const o of optimisations) {
      if (o.alternativeOf !== undefined) {
        alternativesOf.set(o.alternativeOf, [
          ...(alternativesOf.get(o.alternativeOf) ?? []),
          ref(o),
        ]);
      }
    }

    const dtos: ToBeOptimisationDto[] = optimisations.map((o) => {
      const d = active.get(o.id);
      const decision: ToBeDecisionDto | null =
        d === undefined
          ? null
          : {
              value: d.value,
              cause: d.cause,
              cascadeFrom: d.cascadeFrom === undefined ? null : refOf(d.cascadeFrom),
              comment: d.comment ?? null,
              by: { id: d.by, name: names.get(d.by) ?? '' },
              at: d.at,
              round: d.round,
              locked: d.locked,
            };
      // Le validateur ne voit jamais une hypothèse : constats et éléments non confirmés sont écartés.
      const visible = (e: Element | undefined): e is Element =>
        e !== undefined && e.status.value !== 'hypothesis';
      const touched = [...touchedIds(o)]
        .map((id) => frozen.elements[id])
        .filter(visible)
        .filter((e) => e.kind !== 'finding' && e.kind !== 'optimisation')
        .sort(byCode);
      return {
        id: o.id,
        code: o.code,
        label: o.label,
        description: o.description ?? null,
        findings: o.findingIds
          .map((id) => frozen.elements[id])
          .filter(visible)
          .sort(byCode)
          .map(ref),
        gain: {
          score: o.gain.score,
          costEurPerYear: o.gain.costEurPerYear ?? null,
          timeHoursPerYear: o.gain.timeHoursPerYear ?? null,
          formula: o.gain.formula,
        },
        effort: { score: o.effort.score, justification: o.effort.justification },
        quickWin: isQuickWin(o.gain.score, o.effort.score),
        dependsOn: refs(o.dependsOn).sort(byCode),
        dependents: refs(dependentsOf(graph, o.id)).sort(byCode),
        touched: touched.map(ref),
        addedCount: o.changeSet.ops.filter((op) => op.op === 'add').length,
        alternativeOf: o.alternativeOf === undefined ? null : refOf(o.alternativeOf),
        alternatives: alternativesOf.get(o.id) ?? [],
        alternativeProposed: proposed.has(o.id),
        state: states[o.id] as ToBeState,
        decision,
      };
    });

    const counts = { accepted: 0, reserved: 0, rejected: 0, undecided: 0 };
    for (const o of dtos) {
      if (o.state === 'accepted') counts.accepted += 1;
      else if (o.state === 'accepted_with_reservation') counts.reserved += 1;
      else if (o.state === 'rejected') counts.rejected += 1;
      else counts.undecided += 1;
    }
    const blockers: ToBeClosureBlockerDto[] = closureBlockers(graph, scoped).flatMap((b) => {
      const optimisation = refOf(b.optimisationId);
      if (optimisation === null) return [];
      return [
        {
          code: b.code,
          optimisation,
          dependencies: b.code === 'DEPENDENCY_NOT_ACCEPTED' ? refs(b.dependencyIds) : [],
        },
      ];
    });

    let compositionVersion: number | null = null;
    if (row.status === 'closed') {
      const [composition] = await tx
        .select({ version: modelVersions.version })
        .from(modelVersions)
        .where(
          and(eq(modelVersions.missionId, missionId), eq(modelVersions.cause, 'to_be_composition')),
        )
        .orderBy(desc(modelVersions.version))
        .limit(1);
      compositionVersion = composition?.version ?? null;
    }
    return {
      submissionId: row.id,
      round: row.round,
      status: row.status as SubmissionStatus,
      modelVersion: row.modelVersion,
      optimisations: dtos,
      counts,
      blockers,
      compositionVersion,
    };
  }
}
