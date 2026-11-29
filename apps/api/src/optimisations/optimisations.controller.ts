import { Body, Controller, Get, Inject, Param, Post } from '@nestjs/common';
import {
  sendDialogueMessageSchema,
  type ConfirmOptimisationResult,
  type DialogueDto,
  type OptimisationsOverviewDto,
  type ProposeAlternativeResult,
  type RegenerateProposalResult,
  type SendDialogueMessageRequest,
  type SendDialogueResult,
  type StartOptimisationsResult,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { DialogueService } from '../dialogue/dialogue.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { OptimisationsService } from './optimisations.service.js';

const idParam = new ZodPipe(z.string().uuid());
const regenerateSchema = sendDialogueMessageSchema.pick({ focus: true });

/** Fil du dialogue de la phase de transformation (colonne `thread`, spécification 3). */
const THREAD = 'transformation';

/**
 * Optimisations du TO-BE (WP-22). Verrouillé par la phase : `409 PHASE_LOCKED` tant que le
 * validateur n'a pas validé l'AS-IS ; `403` pour le validateur. Les optimisations se rejettent par
 * `POST elements/:elementId/decision` (WP-14) ; elles se confirment ici, car le graphe de
 * dépendances est vérifié. Les ajustements passent par le dialogue de la phase, appliqués par
 * `proposals/:id/apply` (WP-08).
 */
@Controller('missions/:missionId/optimisations')
export class OptimisationsController {
  constructor(
    @Inject(OptimisationsService) private readonly optimisations: OptimisationsService,
    @Inject(DialogueService) private readonly dialogue: DialogueService,
  ) {}

  /** Constats à traiter, nombre d'optimisations et dernière exécution. */
  @Can('mission.read_workspace')
  @RequiresPhase('transformation')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<OptimisationsOverviewDto> {
    return this.optimisations.overview(ctx);
  }

  /** Lance le job `optimisations` (un appel par macroprocessus). Suivi : `GET runs/:runId`. */
  @Can('model.edit')
  @RequiresPhase('transformation')
  @Post('runs')
  start(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
  ): Promise<StartOptimisationsResult> {
    return this.optimisations.start(ctx, auth.user.id);
  }

  /** Confirme une optimisation : refusé (409 `DEPENDENCY_CYCLE`) si elle est prise dans un cycle. */
  @Can('model.edit')
  @RequiresPhase('transformation')
  @Post(':optimisationId/confirm')
  confirm(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('optimisationId', idParam) optimisationId: string,
  ): Promise<ConfirmOptimisationResult> {
    return this.optimisations.confirm(ctx, auth.user.id, optimisationId);
  }

  /** Alternative à une optimisation refusée par le validateur (WP-23) : pipeline `optimisation.alternative`. */
  @Can('model.edit')
  @RequiresPhase('transformation')
  @Post(':optimisationId/alternative')
  alternative(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('optimisationId', idParam) optimisationId: string,
  ): Promise<ProposeAlternativeResult> {
    return this.optimisations.proposeAlternative(ctx, auth.user.id, optimisationId);
  }

  // ------------------------------------------------------------------ dialogue de la phase

  @Can('mission.read_workspace')
  @RequiresPhase('transformation')
  @Get('dialogue')
  dialogueThread(@CurrentMission() ctx: MissionContext): Promise<DialogueDto> {
    return this.dialogue.list(ctx, THREAD);
  }

  /** Une consigne sur les attributs des optimisations : effort, hypothèse de gain, dépendance. */
  @Can('model.edit')
  @RequiresPhase('transformation')
  @Post('dialogue/messages')
  send(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(sendDialogueMessageSchema)) body: SendDialogueMessageRequest,
  ): Promise<SendDialogueResult> {
    return this.dialogue.send(ctx, auth.user.id, body, THREAD);
  }

  @Can('model.edit')
  @RequiresPhase('transformation')
  @Post('dialogue/proposals/:proposalId/regenerate')
  regenerate(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('proposalId', idParam) proposalId: string,
    @Body(new ZodPipe(regenerateSchema)) body: Pick<SendDialogueMessageRequest, 'focus'>,
  ): Promise<RegenerateProposalResult> {
    return this.dialogue.regenerate(ctx, auth.user.id, proposalId, body.focus, THREAD);
  }
}
