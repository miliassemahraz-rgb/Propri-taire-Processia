import { Controller, Get, Inject, Param, Query, Res, StreamableFile } from '@nestjs/common';
import {
  bpmnQuerySchema,
  bpmnZipQuerySchema,
  diagramIdParamSchema,
  type BpmnDiagramDto,
  type BpmnQuery,
  type BpmnZipQuery,
} from '@processia/contracts';
import type { Response } from 'express';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { CartographyService } from './cartography.service.js';

/**
 * BPMN des diagrammes pour la visionneuse (WP-19). Comme toutes les routes de cartographie :
 * `409 PHASE_LOCKED` tant que le dossier d'analyse n'est pas validé, `403` pour le validateur.
 */
@Controller('missions/:missionId/bpmn')
export class CartographyController {
  constructor(@Inject(CartographyService) private readonly cartography: CartographyService) {}

  /** BPMN 2.0 d'un diagramme (`L0`, `L1:<id>`, `L2:<id>`, `L3:<id>`) ; `?version=` : tête par défaut. */
  @Can('mission.read_workspace')
  @RequiresPhase('mapping')
  @Get(':diagramId')
  diagram(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('diagramId', new ZodPipe(diagramIdParamSchema)) diagramId: string,
    @Query(new ZodPipe(bpmnQuerySchema)) query: BpmnQuery,
  ): Promise<BpmnDiagramDto> {
    return this.cartography.diagram(ctx, auth.user.id, diagramId, query.version);
  }
}

/**
 * Export BPMN de l'AS-IS validé ou du TO-BE recomposé, en ZIP (WP-24). Même verrou de phase que la
 * visionneuse : `409 PHASE_LOCKED` avant la validation du dossier d'analyse, `403` pour le validateur.
 */
@Controller('missions/:missionId/exports')
export class BpmnExportController {
  constructor(@Inject(CartographyService) private readonly cartography: CartographyService) {}

  /** `?scope=as_is|to_be` ; `409` tant que la version demandée n'existe pas (AS-IS non validé, TO-BE non clos). */
  @Can('mission.read_workspace')
  @RequiresPhase('mapping')
  @Get('bpmn.zip')
  async zip(
    @CurrentMission() ctx: MissionContext,
    @Query(new ZodPipe(bpmnZipQuerySchema)) query: BpmnZipQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { zip, filename, version } = await this.cartography.exportZip(ctx, query.scope);
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Model-Version': String(version),
      'Cache-Control': 'private, no-store',
    });
    return new StreamableFile(zip);
  }
}
