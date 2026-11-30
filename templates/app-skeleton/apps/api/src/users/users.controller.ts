import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import { authOf, type AuthedRequest } from '../auth/auth-context.js';
import { parse } from '../common/validate.js';
import { forbidden } from '../common/errors.js';
import { Can } from '../policy/decorators.js';
import { allows } from '../policy/permissions.js';
import { UsersService } from './users.service.js';

const roleList = z.array(z.string().min(1).max(40)).min(1).max(4);

const createSchema = z.object({
  email: z.string().email().max(254),
  displayName: z.string().trim().min(1).max(120),
  kind: z.enum(['internal', 'external']),
  roles: roleList,
  password: z.string().min(1).max(200),
});

const updateSchema = z.object({
  displayName: z.string().trim().min(1).max(120).optional(),
  active: z.boolean().optional(),
  roles: roleList.optional(),
});

const passwordSchema = z.object({ password: z.string().min(1).max(200) });

@Controller('users')
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get()
  @Can('user.read')
  async list() {
    return { users: await this.users.list() };
  }

  /**
   * Annuaire réduit pour choisir une personne : les collègues (délégation) ou, pour qui peut
   * affecter des dossiers, les clients externes. Jamais ouvert aux clients externes.
   */
  @Get('directory')
  @Can('delegation.manage')
  async directory(@Req() request: AuthedRequest, @Query('kind') kind?: string) {
    const wanted = kind === 'external' ? 'external' : 'internal';
    if (wanted === 'external' && !allows(authOf(request).roles, 'case.assign')) throw forbidden();
    return { users: await this.users.directory(wanted) };
  }

  @Post()
  @Can('user.manage')
  async create(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.users.create(authOf(request).userId, parse(createSchema, body));
  }

  @Patch(':id')
  @Can('user.manage')
  update(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.users.update(authOf(request).userId, id, parse(updateSchema, body));
  }

  @Post(':id/totp-reset')
  @Can('user.manage')
  @HttpCode(204)
  async resetTotp(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    await this.users.resetTotp(authOf(request).userId, id);
  }

  @Post(':id/password-reset')
  @Can('user.manage')
  @HttpCode(204)
  async resetPassword(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    await this.users.resetPassword(
      authOf(request).userId,
      id,
      parse(passwordSchema, body).password,
    );
  }
}
