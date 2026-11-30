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
import { DelegationsService } from './delegations.service.js';

const createSchema = z.object({
  delegateId: z.string().uuid(),
  roleKey: z.string().min(1).max(40),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  reason: z.string().trim().max(300).optional(),
});

@Controller('delegations')
export class DelegationsController {
  constructor(@Inject(DelegationsService) private readonly delegations: DelegationsService) {}

  @Get()
  @Can('delegation.manage')
  async list(@Req() request: AuthedRequest) {
    return { delegations: await this.delegations.listFor(authOf(request).userId) };
  }

  @Post()
  @Can('delegation.manage')
  create(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.delegations.create(authOf(request), parse(createSchema, body));
  }

  @Delete(':id')
  @Can('delegation.manage')
  @HttpCode(204)
  async revoke(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    await this.delegations.revoke(authOf(request), id);
  }
}
