import { Body, Controller, Get, Inject, Param, Post } from '@nestjs/common';
import {
  appDecisionSchema,
  appRollbackSchema,
  sendAppMessageSchema,
  type AppCascadeDto,
  type AppDecisionRequest,
  type AppDecisionResult,
  type AppDesignDto,
  type AppDialogueDto,
  type AppProposalDto,
  type AppRollbackRequest,
  type AppRollbackResult,
  type AppVersionDto,
  type ApplyAppProposalResult,
  type SendAppMessageRequest,
  type SendAppMessageResult,
  type StartAppProposalResult,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { AppDialogueService } from './app-dialogue.service.js';
import { AppDesignService } from './app-design.service.js';

const idParam = new ZodPipe(z.string().uuid());

/**
 * Conception de l'application (WP-29). Toutes les routes : `@Can` puis `@RequiresPhase('application')`
 * (409 `PHASE_LOCKED` tant que le TO-BE n'est pas clos) ; 403 pour le validateur. Aucune sortie de
 * l'IA ne modifie le modèle sans décision : la proposition écrit des hypothèses, le dialogue passe
 * par `proposals/:id/apply`.
 */
@Controller('missions/:missionId/application')
export class ApplicationController {
  constructor(
    @Inject(AppDesignService) private readonly design: AppDesignService,
    @Inject(AppDialogueService) private readonly dialogue: AppDialogueService,
  ) {}

  /** Modèle de l'application à sa tête, constats de cohérence, liens avec le TO-BE, dernière exécution. */
  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<AppDesignDto> {
    return this.design.overview(ctx);
  }

  /** Lance la tâche `app.propose`. Suivi : `GET runs/:runId`. */
  @Can('model.edit')
  @RequiresPhase('application')
  @Post('runs')
  start(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
  ): Promise<StartAppProposalResult> {
    return this.design.start(ctx, auth.user.id);
  }

  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get('history')
  history(@CurrentMission() ctx: MissionContext): Promise<AppVersionDto[]> {
    return this.design.history(ctx);
  }

  /** Retour arrière : crée une nouvelle version avec le contenu de la version visée. */
  @Can('history.rollback')
  @RequiresPhase('application')
  @Post('rollback')
  rollback(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(appRollbackSchema)) body: AppRollbackRequest,
  ): Promise<AppRollbackResult> {
    return this.design.rollback(ctx, auth.user.id, body.toVersion);
  }

  // ------------------------------------------------------------------ décisions

  /** Éléments rejetés avec l'élément visé (cascade) ou ce qui empêche le rejet. */
  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get('elements/:elementId/cascade')
  cascade(
    @CurrentMission() ctx: MissionContext,
    @Param('elementId', idParam) elementId: string,
  ): Promise<AppCascadeDto> {
    return this.design.cascade(ctx, elementId);
  }

  /** Confirmer, corriger ou rejeter une hypothèse (409 `ALREADY_DECIDED` si déjà décidée). */
  @Can('model.edit')
  @RequiresPhase('application')
  @Post('elements/:elementId/decision')
  decide(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('elementId', idParam) elementId: string,
    @Body(new ZodPipe(appDecisionSchema)) body: AppDecisionRequest,
  ): Promise<AppDecisionResult> {
    return this.design.decide(ctx, auth.user.id, elementId, body);
  }

  // ------------------------------------------------------------------ dialogue

  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get('dialogue')
  dialogueThread(@CurrentMission() ctx: MissionContext): Promise<AppDialogueDto> {
    return this.dialogue.list(ctx);
  }

  /** Une consigne : l'assistant répond par une proposition en aperçu ou une question. */
  @Can('model.edit')
  @RequiresPhase('application')
  @Post('dialogue/messages')
  send(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(sendAppMessageSchema)) body: SendAppMessageRequest,
  ): Promise<SendAppMessageResult> {
    return this.dialogue.send(ctx, auth.user.id, body.text);
  }

  @Can('model.edit')
  @RequiresPhase('application')
  @Post('dialogue/proposals/:proposalId/regenerate')
  regenerate(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('proposalId', idParam) proposalId: string,
  ): Promise<SendAppMessageResult> {
    return this.dialogue.regenerate(ctx, auth.user.id, proposalId);
  }

  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get('proposals/:proposalId')
  preview(
    @CurrentMission() ctx: MissionContext,
    @Param('proposalId', idParam) proposalId: string,
  ): Promise<AppProposalDto> {
    return this.dialogue.preview(ctx, proposalId);
  }

  /** « Appliquer » : la seule voie par laquelle une proposition du dialogue modifie le modèle. */
  @Can('model.edit')
  @RequiresPhase('application')
  @Post('proposals/:proposalId/apply')
  apply(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('proposalId', idParam) proposalId: string,
  ): Promise<ApplyAppProposalResult> {
    return this.dialogue.apply(ctx, auth.user.id, proposalId);
  }

  @Can('model.edit')
  @RequiresPhase('application')
  @Post('proposals/:proposalId/discard')
  discard(
    @CurrentMission() ctx: MissionContext,
    @Param('proposalId', idParam) proposalId: string,
  ): Promise<AppProposalDto> {
    return this.dialogue.discard(ctx, proposalId);
  }
}
