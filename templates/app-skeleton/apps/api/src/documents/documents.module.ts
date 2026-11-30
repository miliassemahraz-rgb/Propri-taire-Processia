import { Global, Module } from '@nestjs/common';
import { CasesModule } from '../cases/cases.module.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';
import { StorageService } from './storage.service.js';

@Global()
@Module({
  imports: [CasesModule],
  controllers: [DocumentsController],
  providers: [DocumentsService, StorageService],
  exports: [StorageService],
})
export class DocumentsModule {}
