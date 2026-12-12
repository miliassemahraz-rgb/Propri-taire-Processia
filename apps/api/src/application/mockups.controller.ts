import { Controller, Get, Inject, Param, Post } from '@nestjs/common';
import type {
  MockupDocumentDto,
  MockupsOverviewDto,
  StartMockupsResult,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { MockupService } from './mockup.service.js';

const idParam = new ZodPipe(z.string().uuid());

/**
 * Maquettes interactives des écrans de l'application (WP-30). Même verrou que la conception :
 * `@Can` puis `@RequiresPhase('application')` ; 403 pour le validateur, qui ne lit que les
 * maquettes figées de la soumission de la conception (`submissions/:id/mockups`).
 */
@Controller('missions/:missionId/application/mockups')
export class MockupsController {
  constructor(@Inject(MockupService) private readonly mockups: MockupService) {}

  /** État de chaque écran (à jour, obsolète, manquant), dernière production, soumission. */
  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<MockupsOverviewDto> {
    return this.mockups.overview(ctx);
  }

  /** Lance la production des maquettes manquantes ou obsolètes. Suivi : `GET runs/:runId`. */
  @Can('model.edit')
  @RequiresPhase('application')
  @Post('runs')
  start(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
  ): Promise<StartMockupsResult> {
    return this.mockups.start(ctx, auth.user.id);
  }

  /** Maquette à jour d'un écran : un document HTML à afficher dans un cadre isolé. */
  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get(':screenId')
  get(
    @CurrentMission() ctx: MissionContext,
    @Param('screenId', idParam) screenId: string,
  ): Promise<MockupDocumentDto> {
    return this.mockups.current(ctx, screenId);
  }
}
