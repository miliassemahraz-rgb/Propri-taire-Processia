import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  closeToBeSchema,
  decideOptimisationSchema,
  type CascadePreviewDto,
  type CloseToBeRequest,
  type CloseToBeResult,
  type DecideOptimisationRequest,
  type DecideOptimisationResult,
  type ToBeReviewDto,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission } from '../policy/decorators.js';
import { MissionContext } from '../policy/mission-context.js';
import type { Viewer } from './submissions.service.js';
import { ToBeService } from './tobe.service.js';

const uuidParam = new ZodPipe(z.string().uuid());

const viewerOf = (ctx: MissionContext, auth: AuthContext): Viewer => ({
  userId: auth.user.id,
  isValidator: ctx.missionRole === 'validator',
});
const personOf = (auth: AuthContext): { id: string; name: string } => ({
  id: auth.user.id,
  name: auth.user.displayName,
});

/**
 * Validation du TO-BE, optimisation par optimisation (WP-23). Le validateur lit et décide sur la
 * version figée de sa soumission ; l'équipe lit la même vue (états, décisions, commentaires).
 */
@Controller('missions/:missionId/submissions/:submissionId/to-be')
export class ToBeController {
  constructor(@Inject(ToBeService) private readonly toBe: ToBeService) {}

  @Can('submission.read')
  @Get()
  review(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('submissionId', uuidParam) submissionId: string,
  ): Promise<ToBeReviewDto> {
    return this.toBe.review(ctx, viewerOf(ctx, auth), submissionId);
  }

  /** Aperçu de la cascade d'un refus : à montrer avant de confirmer. */
  @Can('submission.decide')
  @Get('optimisations/:optimisationId/cascade')
  cascade(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('submissionId', uuidParam) submissionId: string,
    @Param('optimisationId', uuidParam) optimisationId: string,
  ): Promise<CascadePreviewDto> {
    return this.toBe.cascade(ctx, viewerOf(ctx, auth), submissionId, optimisationId);
  }

  @Can('submission.decide')
  @HttpCode(200)
  @Post('optimisations/:optimisationId/decision')
  decide(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('submissionId', uuidParam) submissionId: string,
    @Param('optimisationId', uuidParam) optimisationId: string,
    @Body(new ZodPipe(decideOptimisationSchema)) body: DecideOptimisationRequest,
  ): Promise<DecideOptimisationResult> {
    return this.toBe.decide(ctx, personOf(auth), submissionId, optimisationId, body);
  }

  /** Clôture : recompose le TO-BE (version `to_be_composition`) et ferme la soumission. */
  @Can('submission.decide')
  @HttpCode(200)
  @Post('close')
  close(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('submissionId', uuidParam) submissionId: string,
    @Body(new ZodPipe(closeToBeSchema)) body: CloseToBeRequest,
  ): Promise<CloseToBeResult> {
    return this.toBe.close(ctx, personOf(auth), submissionId, body.comment);
  }
}
