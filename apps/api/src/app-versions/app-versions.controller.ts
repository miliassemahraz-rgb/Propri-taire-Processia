import { Body, Controller, Get, Inject, Param, Post, Put } from '@nestjs/common';
import {
  EditVersionPlanSchema,
  type EditVersionPlanDto,
  type VersionPlanDto,
  type VersionsOverviewDto,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { AppVersionsService } from './app-versions.service.js';

const idParam = new ZodPipe(z.string().uuid());

/**
 * Versions de l'application (WP-39) : correspondance d'états entre la version N et la version N+1,
 * choix par circuit (migration ou fin sur l'ancienne version), script testé. Même verrou que la
 * génération ; lecture pour qui lit l'espace de travail, écriture pour qui peut éditer le modèle.
 */
@Controller('missions/:missionId/application/versions')
export class AppVersionsController {
  constructor(@Inject(AppVersionsService) private readonly versions: AppVersionsService) {}

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<VersionsOverviewDto> {
    return this.versions.overview(ctx);
  }

  /** Propose la correspondance à partir de la différence des deux modèles de l'application. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post('plans')
  create(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
  ): Promise<VersionPlanDto> {
    return this.versions.createPlan(ctx, auth.user.id);
  }

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get('plans/:planId')
  get(
    @CurrentMission() ctx: MissionContext,
    @Param('planId', idParam) planId: string,
  ): Promise<VersionPlanDto> {
    return this.versions.getPlan(ctx, planId);
  }

  @Can('model.edit')
  @RequiresPhase('generation')
  @Put('plans/:planId')
  edit(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('planId', idParam) planId: string,
    @Body(new ZodPipe(EditVersionPlanSchema)) body: EditVersionPlanDto,
  ): Promise<VersionPlanDto> {
    return this.versions.editPlan(ctx, auth.user.id, planId, body);
  }

  /** Relit les tables du code approuvé courant ; le plan repasse en brouillon (à revalider). */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post('plans/:planId/refresh')
  refresh(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('planId', idParam) planId: string,
  ): Promise<VersionPlanDto> {
    return this.versions.refreshPlan(ctx, auth.user.id, planId);
  }

  /** Génère le script, le teste (deux passes) et valide le plan si le test réussit. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post('plans/:planId/validate')
  validate(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('planId', idParam) planId: string,
  ): Promise<VersionPlanDto> {
    return this.versions.validate(ctx, auth.user.id, planId);
  }
}
