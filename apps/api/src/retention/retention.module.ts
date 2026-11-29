import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { RetentionController } from './retention.controller.js';
import { RetentionService } from './retention.service.js';

/** Échéances de conservation et purge d'une mission (WP-25). */
@Module({
  imports: [AuthModule, StorageModule],
  controllers: [RetentionController],
  providers: [RetentionService],
})
export class RetentionModule {}
