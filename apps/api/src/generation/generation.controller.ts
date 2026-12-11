import { Body, Controller, Get, Inject, Param, Post } from '@nestjs/common';
import {
  startGenerationSchema,
  type GenerationDetailDto,
  type GenerationDto,
  type GenerationOverviewDto,
  type StartGenerationRequest,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { GenerationService } from './generation.service.js';

const idParam = new ZodPipe(z.string().uuid());
const startPipe = new ZodPipe(startGenerationSchema);

/**
 * Génération du code de l'application (WP-33). Verrouillée par la phase : `409 PHASE_LOCKED` avant
 * la phase de génération. Lecture pour les membres de la mission, écriture pour qui peut éditer le
 * modèle ; le validateur et le client externe n'y ont pas accès.
 */
@Controller('missions/:missionId/application/generations')
export class GenerationController {
  constructor(@Inject(GenerationService) private readonly generation: GenerationService) {}

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<GenerationOverviewDto> {
    return this.generation.overview(ctx);
  }

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get(':generationId')
  get(
    @CurrentMission() ctx: MissionContext,
    @Param('generationId', idParam) generationId: string,
  ): Promise<GenerationDetailDto> {
    return this.generation.get(ctx, generationId);
  }

  /** Crée la génération de la version de tête du modèle ; le plan se prépare dans le worker. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post()
  start(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Body(startPipe) body: StartGenerationRequest,
  ): Promise<GenerationDto> {
    return this.generation.start(ctx, auth.user.id, body.capEur);
  }

  /** Valide le plan : l'écriture démarre. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post(':generationId/approve')
  approve(
    @CurrentMission() ctx: MissionContext,
    @Param('generationId', idParam) generationId: string,
  ): Promise<GenerationDto> {
    return this.generation.approve(ctx, generationId);
  }

  /** Relance une génération en pause ou en échec, avec un nouveau plafond (facultatif). */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post(':generationId/resume')
  resume(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('generationId', idParam) generationId: string,
    @Body(startPipe) body: StartGenerationRequest,
  ): Promise<GenerationDto> {
    return this.generation.resume(ctx, auth.user.id, generationId, body.capEur);
  }

  @Can('model.edit')
  @RequiresPhase('generation')
  @Post(':generationId/cancel')
  cancel(
    @CurrentMission() ctx: MissionContext,
    @Param('generationId', idParam) generationId: string,
  ): Promise<GenerationDto> {
    return this.generation.cancel(ctx, generationId);
  }
}
