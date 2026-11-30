import {
  Controller,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { authOf, type AuthedRequest } from '../auth/auth-context.js';
import { badRequest } from '../common/errors.js';
import { Can } from '../policy/decorators.js';
import { DocumentsService } from './documents.service.js';

/** Plafond dur de multer (mémoire) ; la limite configurable `DOCUMENT_MAX_MB` est vérifiée par le service. */
const HARD_LIMIT_BYTES = 100 * 1024 * 1024;

interface UploadedFileLike {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
}

@Controller()
export class DocumentsController {
  constructor(@Inject(DocumentsService) private readonly documents: DocumentsService) {}

  @Get('cases/:id/documents')
  @Can('document.read')
  async list(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return { documents: await this.documents.list(authOf(request), id) };
  }

  @Post('cases/:id/documents')
  @Can('document.upload')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: HARD_LIMIT_BYTES, files: 1 } }),
  )
  upload(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedFileLike | undefined,
  ) {
    if (file === undefined) throw badRequest('FILE_MISSING');
    return this.documents.upload(authOf(request), id, file);
  }

  @Get('documents/:id/download')
  @Can('document.read')
  async download(
    @Req() request: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() response: Response,
  ) {
    const file = await this.documents.download(authOf(request), id);
    response.setHeader('Content-Type', file.mimeType);
    response.setHeader('Content-Length', String(file.size));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    file.stream.pipe(response);
  }
}
