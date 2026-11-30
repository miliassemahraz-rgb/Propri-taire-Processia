import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import { authOf, type AuthedRequest } from '../auth/auth-context.js';
import { parse } from '../common/validate.js';
import { Can } from '../policy/decorators.js';
import { RetentionService } from './retention.service.js';

const policySchema = z.object({ months: z.number().int().min(1).max(600) });
const purgeSchema = z.object({ reference: z.string().min(1).max(40) });

@Controller('retention')
export class RetentionController {
  constructor(@Inject(RetentionService) private readonly retention: RetentionService) {}

  @Get()
  @Can('retention.manage')
  async overview() {
    const [policies, dueCases] = await Promise.all([
      this.retention.policies(),
      this.retention.dueCases(),
    ]);
    return { policies, dueCases };
  }

  @Put('policies/:entity')
  @Can('retention.manage')
  @HttpCode(204)
  async setPolicy(
    @Req() request: AuthedRequest,
    @Param('entity') entity: string,
    @Body() body: unknown,
  ) {
    await this.retention.setPolicy(
      authOf(request).userId,
      entity,
      parse(policySchema, body).months,
    );
  }

  /** Purge définitive d'un dossier : la référence du dossier doit être retapée. */
  @Post('cases/:id/purge')
  @Can('retention.manage')
  @HttpCode(200)
  purge(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.retention.purgeCase(authOf(request).userId, id, parse(purgeSchema, body).reference);
  }
}
