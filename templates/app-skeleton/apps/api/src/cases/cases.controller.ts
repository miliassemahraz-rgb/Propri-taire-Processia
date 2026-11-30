import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import { authOf, type AuthedRequest } from '../auth/auth-context.js';
import { parse } from '../common/validate.js';
import { Can } from '../policy/decorators.js';
import { CasesService } from './cases.service.js';

const createSchema = z.object({
  title: z.string().trim().min(1).max(200),
  processKey: z.string().trim().min(1).max(60).optional(),
});
const assignSchema = z.object({ userId: z.string().uuid() });

@Controller('cases')
export class CasesController {
  constructor(@Inject(CasesService) private readonly cases: CasesService) {}

  @Get()
  @Can('case.read')
  async list(@Req() request: AuthedRequest) {
    return { cases: await this.cases.list(authOf(request)) };
  }

  /** Dossiers par version de l'application (préparation des versions parallèles, spécification 5.3). */
  @Get('registry')
  @Can('registry.read')
  async registry() {
    return { versions: await this.cases.registry() };
  }

  @Post()
  @Can('case.create')
  create(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.cases.create(authOf(request), parse(createSchema, body));
  }

  @Get(':id')
  @Can('case.read')
  async get(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const ctx = authOf(request);
    const found = await this.cases.get(ctx, id);
    return { case: found };
  }

  @Post(':id/close')
  @Can('case.close')
  @HttpCode(200)
  close(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.cases.close(authOf(request), id);
  }

  @Get(':id/assignments')
  @Can('case.assign')
  async assignments(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    await this.cases.get(authOf(request), id);
    return { users: await this.cases.assignees(id) };
  }

  @Post(':id/assignments')
  @Can('case.assign')
  @HttpCode(204)
  async assign(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    await this.cases.assign(authOf(request), id, parse(assignSchema, body).userId);
  }

  @Delete(':id/assignments/:userId')
  @Can('case.assign')
  @HttpCode(204)
  async unassign(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    await this.cases.unassign(authOf(request), id, userId);
  }
}
