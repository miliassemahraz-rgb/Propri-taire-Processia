import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../common/validate.js';
import { Can } from '../policy/decorators.js';
import { AuditService } from './audit.service.js';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().regex(/^\d+$/).optional(),
});

@Controller('audit')
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  @Get()
  @Can('audit.read')
  async list(@Query() query: unknown) {
    const { limit, before } = parse(querySchema, query);
    const rows = await this.audit.list(limit, before);
    return { entries: rows, next: rows.length === limit ? rows[rows.length - 1]?.id : null };
  }
}
