import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Req } from '@nestjs/common';
import {
  purgeMissionRequestSchema,
  setRetentionRequestSchema,
  uuidSchema,
  type PurgeMissionRequest,
  type PurgeReport,
  type RetentionItem,
  type SetRetentionRequest,
} from '@processia/contracts';
import type { Request } from 'express';
import { CurrentAuth, originOf, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can } from '../policy/decorators.js';
import { RetentionService } from './retention.service.js';

/** Conservation des données (WP-25) : réservée à l'administrateur (`mission.purge`). */
@Controller()
export class RetentionController {
  constructor(@Inject(RetentionService) private readonly retention: RetentionService) {}

  @Can('mission.purge')
  @Get('admin/retention')
  list(): Promise<RetentionItem[]> {
    return this.retention.list();
  }

  @Can('mission.purge')
  @Put('missions/:missionId/retention')
  setRetention(
    @Param('missionId', new ZodPipe(uuidSchema)) missionId: string,
    @Body(new ZodPipe(setRetentionRequestSchema)) body: SetRetentionRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() req: Request,
  ): Promise<RetentionItem> {
    return this.retention.setRetention(missionId, body, auth.userId, originOf(req).ip);
  }

  @Can('mission.purge')
  @HttpCode(200)
  @Post('missions/:missionId/purge')
  purge(
    @Param('missionId', new ZodPipe(uuidSchema)) missionId: string,
    @Body(new ZodPipe(purgeMissionRequestSchema)) body: PurgeMissionRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() req: Request,
  ): Promise<PurgeReport> {
    return this.retention.purge(missionId, body.confirmName, auth.userId, originOf(req).ip);
  }
}
