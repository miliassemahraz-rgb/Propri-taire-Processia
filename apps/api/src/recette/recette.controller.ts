import { Body, Controller, Get, Inject, Param, Post, Put } from '@nestjs/common';
import {
  closeRecetteSchema,
  handleCorrectionsSchema,
  recordScenarioResultSchema,
  type CloseRecetteRequest,
  type GenerationDto,
  type HandleCorrectionsRequest,
  type RecetteDetailDto,
  type RecetteOverviewDto,
  type RecordScenarioResultRequest,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { RecetteService } from './recette.service.js';

const idParam = new ZodPipe(z.string().uuid());
const resultPipe = new ZodPipe(recordScenarioResultSchema);
const correctionsPipe = new ZodPipe(handleCorrectionsSchema);
const closePipe = new ZodPipe(closeRecetteSchema);

/**
 * Recette de l'application générée (WP-37). Même verrou que la génération : `409 PHASE_LOCKED`
 * avant la phase de génération. Lecture pour les membres de la mission, écriture pour qui peut
 * éditer le modèle ; le validateur et le client externe n'y ont pas accès.
 */
@Controller('missions/:missionId/application/recette')
export class RecetteController {
  constructor(@Inject(RecetteService) private readonly recette: RecetteService) {}

  /** Version courante, versions précédentes, porte de la recette (code approuvé ou non). */
  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<RecetteOverviewDto> {
    return this.recette.overview(ctx);
  }

  /** Crée une version de recette sur le code approuvé : scénarios, données fictives, comptes. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post()
  create(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
  ): Promise<RecetteDetailDto> {
    return this.recette.create(ctx, auth.user.id);
  }

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get(':recetteId')
  get(
    @CurrentMission() ctx: MissionContext,
    @Param('recetteId', idParam) recetteId: string,
  ): Promise<RecetteDetailDto> {
    return this.recette.get(ctx, recetteId);
  }

  /** Note un scénario ; un échec ouvre une demande de correction. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Put(':recetteId/scenarios/:scenarioId')
  record(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('recetteId', idParam) recetteId: string,
    @Param('scenarioId', idParam) scenarioId: string,
    @Body(resultPipe) body: RecordScenarioResultRequest,
  ): Promise<RecetteDetailDto> {
    return this.recette.recordResult(
      ctx,
      auth.user.id,
      recetteId,
      scenarioId,
      body.status,
      body.comment,
    );
  }

  /** Traite les demandes de correction ouvertes : correction de la génération, contrôles, relecture. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post(':recetteId/corrections')
  handleCorrections(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('recetteId', idParam) recetteId: string,
    @Body(correctionsPipe) body: HandleCorrectionsRequest,
  ): Promise<GenerationDto> {
    return this.recette.handleCorrections(ctx, auth.user.id, recetteId, body);
  }

  /** Clôt la recette : tous les scénarios réussis ou acceptés avec réserve. */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post(':recetteId/close')
  close(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('recetteId', idParam) recetteId: string,
    @Body(closePipe) body: CloseRecetteRequest,
  ): Promise<RecetteDetailDto> {
    return this.recette.close(ctx, auth.user.id, recetteId, body.comment);
  }
}
